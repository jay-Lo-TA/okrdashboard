import { randomUUID } from "node:crypto";
import { query, transaction, pool, configuration } from "../lib/db";
import { client } from "../lib/feishu";
import { generate, type ReportCheckpoint } from "../lib/reports";
import { runTrial } from "../lib/trial-engine";
import type { TrialJob } from "../lib/trial-types";
import { instructionFromConfig } from "../lib/system-instruction";
import { dispatchScheduledReport } from "../lib/report-schedule";
import { redact } from "../lib/security";
import { runSchema } from "../lib/types";
import type { PoolClient } from "pg";
let stop = false;
process.on("SIGTERM", () => (stop = true));
process.on("SIGINT", () => (stop = true));
let scheduling = false;
async function checkSchedule() {
  if (scheduling || stop) return;
  scheduling = true;
  try {
    await dispatchScheduledReport();
  } catch (e) {
    console.error(
      "定时调度失败",
      redact(e instanceof Error ? e.message : "未知错误"),
    );
  } finally {
    scheduling = false;
  }
}
const scheduler = setInterval(checkSchedule, 15000);
await checkSchedule();

async function syncSnapshot(
  job: { id: string; kind: string; lease: string; input: { configId: string } },
  stage: (s: string) => Promise<void>,
) {
  const cfg = await configuration(job.input.configId, "source");
  const snapshot = await client(cfg.data).sync(cfg.data, stage);
  const id = randomUUID();
  await transaction(async (c) => {
    await lockClaim(c, job);
    await c.query(
      "INSERT INTO snapshots(id,source_config_id,data) VALUES($1,$2,$3)",
      [id, cfg.id, snapshot],
    );
    await c.query("UPDATE app_state SET snapshot_id=$1 WHERE id=1", [id]);
    if (job.kind === "report") {
      const input = { ...job.input, snapshotId: id };
      await c.query("UPDATE jobs SET input=$2 WHERE id=$1", [job.id, input]);
    } else await finish(c, job.id, { snapshotId: id });
  });
  return id;
}

const activeClaim = "id=$1 AND status='running' AND started_at=$2";
async function lockClaim(c: PoolClient, job: { id: string; lease: string }) {
  const result = await c.query(
    `SELECT id FROM jobs WHERE ${activeClaim} FOR UPDATE`,
    [job.id, job.lease],
  );
  if (!result.rowCount) throw new Error("任务已中断，请在工作台继续");
}
async function finish(c: PoolClient, id: string, output: object) {
  await c.query(
    "UPDATE jobs SET status='succeeded',stage='完成',output=$2,finished_at=now() WHERE id=$1",
    [id, output],
  );
}
function checkpoint(
  job: { id: string; lease: string },
  prefix = "",
): ReportCheckpoint {
  return {
    read: async (key) =>
      (
        await query(
          "SELECT data FROM report_batches WHERE job_id=$1 AND batch_key=$2",
          [job.id, prefix + key],
        )
      )[0]?.data || null,
    save: async (key, data) => {
      await transaction(async (c) => {
        await lockClaim(c, { id: job.id, lease: job.lease });
        await c.query(
          "INSERT INTO report_batches(job_id,batch_key,data) VALUES($1,$2,$3) ON CONFLICT(job_id,batch_key) DO UPDATE SET data=EXCLUDED.data",
          [job.id, prefix + key, data],
        );
      });
    },
  };
}

const needsSync = (row: "waiting" | "running") =>
  `(${row}.kind='sync' OR (${row}.input @> '{"syncBefore":true}' AND NOT (${row}.input ? 'snapshotId')))`;

while (!stop) {
  await query(
    "UPDATE jobs SET status='interrupted',error='Worker 中断，请重新运行',finished_at=now() WHERE status='running' AND heartbeat_at < now()-interval '2 minutes'",
  );
  const job = await transaction(async (c) => {
    // Serialize claiming sync stages across manual, combined and scheduled jobs.
    await c.query("SELECT pg_advisory_xact_lock(726453)");
    return (
      await c.query(
        `UPDATE jobs SET status='running',started_at=clock_timestamp(),heartbeat_at=now()
       WHERE id=(SELECT waiting.id FROM jobs waiting WHERE waiting.status='queued'
         AND (NOT ${needsSync("waiting")} OR NOT EXISTS (
           SELECT 1 FROM jobs running WHERE running.status='running' AND ${needsSync("running")}
         ))
         ORDER BY waiting.created_at FOR UPDATE SKIP LOCKED LIMIT 1)
       RETURNING *,started_at::text AS lease`,
      )
    ).rows[0];
  });
  if (!job) {
    await new Promise((r) => setTimeout(r, 1500));
    continue;
  }
  const heartbeat = setInterval(() => {
    query(`UPDATE jobs SET heartbeat_at=now() WHERE ${activeClaim}`, [
      job.id,
      job.lease,
    ]).catch(() => {});
  }, 15000);
  const stage = async (s: string) => {
    const rows = await query(
      `UPDATE jobs SET stage=$3 WHERE ${activeClaim} RETURNING id`,
      [job.id, job.lease, s],
    );
    if (!rows.length) throw new Error("任务已中断，请在工作台继续");
  };
  try {
    if (job.kind === "sync") {
      await syncSnapshot(
        { id: job.id, kind: job.kind, lease: job.lease, input: job.input },
        stage,
      );
    } else if (job.kind === "trial") {
      const [snapshot] = await query("SELECT data FROM snapshots WHERE id=$1", [
        job.input.snapshotId,
      ]);
      if (!snapshot) throw new Error("测试快照不存在");
      const model = await configuration(job.input.modelId, "model");
      const results: TrialJob["results"] = job.output.results;
      const persist = async () => {
        if (
          !(
            await query(
              `UPDATE jobs SET output=$3 WHERE ${activeClaim} RETURNING id`,
              [job.id, job.lease, { results }],
            )
          ).length
        )
          throw new Error("测试已中断");
      };
      for (const [index, result] of results.entries()) {
        if (result.report) continue;
        delete result.error;
        const variant = job.input.variants[index];
        const run = runSchema.parse({ ...job.input, workflowId: variant.id });
        try {
          result.report = await runTrial(
            snapshot.data,
            run,
            model.data,
            variant.instruction,
            variant.version,
            {
              scope: job.input.scope,
              target: job.input.target,
              stage: (s) => stage(result.label + " · " + s),
              checkpoint: checkpoint(job, index + ":"),
              onCall: async (call) => {
                result.calls.push(call);
                await persist();
              },
            },
          );
          await persist();
        } catch (e) {
          result.error = redact(e instanceof Error ? e.message : "测试失败");
          await persist();
          throw e;
        }
      }
      await transaction(async (c) => {
        await lockClaim(c, job);
        await finish(c, job.id, { results });
      });
    } else {
      if (job.input.syncBefore && !job.input.snapshotId) {
        await stage("同步飞书数据");
        job.input.snapshotId = await syncSnapshot(
          { id: job.id, kind: job.kind, lease: job.lease, input: job.input },
          stage,
        );
      }
      const run = runSchema.parse(job.input);
      const [s] = await query("SELECT * FROM snapshots WHERE id=$1", [
        job.input.snapshotId,
      ]);
      if (!s) throw new Error("输入快照不存在");
      const m = await configuration(job.input.modelId, "model"),
        w = await configuration(job.input.workflowId, "workflow");
      const report = await generate(
          s.data,
          run,
          m.data,
          instructionFromConfig(w.data),
          w.version,
          stage,
          fetch,
          checkpoint(job),
        ),
        id = randomUUID();
      await transaction(async (c) => {
        await lockClaim(c, { id: job.id, lease: job.lease });
        await c.query(
          "INSERT INTO reports(id,job_id,snapshot_id,data) VALUES($1,$2,$3,$4)",
          [id, job.id, s.id, report],
        );
        await finish(c, job.id, { reportId: id });
      });
    }
  } catch (e) {
    const message = redact(e instanceof Error ? e.message : "任务失败");
    await query(
      `UPDATE jobs SET status='failed',error=$3,finished_at=now() WHERE ${activeClaim}`,
      [job.id, job.lease, message],
    );
    console.error("任务失败", job.id, message);
  } finally {
    clearInterval(heartbeat);
  }
}
clearInterval(scheduler);
await pool.end();
