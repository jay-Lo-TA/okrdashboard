import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { query, transaction, pool, configuration } from "../lib/db";
import { client, sourceKey } from "../lib/feishu";
import {
  beginWikiCheck,
  invalidateWikiTarget,
  activateSnapshot,
} from "../lib/shared-source";
import { writeSnapshot } from "../lib/okr-snapshot";
import { generate, type ReportCheckpoint } from "../lib/reports";
import { readReportEvidence } from "../lib/report-evidence";
import { captureWeekUpdate, generateUpdate } from "../lib/week-update-content";
import {
  prepareWeekUpdate,
  saveWeekUpdate,
  validateWeekUpdate,
} from "../lib/week-updates";
import { runTrial } from "../lib/trial-engine";
import type { TrialJob } from "../lib/trial-types";
import { instructionFromConfig } from "../lib/system-instruction";
import { dispatchScheduledReport } from "../lib/report-schedule";
import {
  dispatchFridayReport,
  loadFridayReport,
  verifyDraftBinding,
} from "../lib/friday-reports";
import {
  archiveFridayRun,
  dispatchFridaySync,
  dispatchScheduledSync,
  scheduledCapture,
} from "../lib/sync-schedule";
import { redact } from "../lib/security";
import { draftRunSchema } from "../lib/types";
import type { PoolClient } from "pg";
let stop = false;
process.on("SIGTERM", () => (stop = true));
process.on("SIGINT", () => (stop = true));
let scheduling = false;
async function checkSchedule(recover = false) {
  if (scheduling || stop) return;
  scheduling = true;
  try {
    for (const dispatch of [
      () => dispatchFridaySync(undefined, recover),
      dispatchScheduledSync,
      dispatchFridayReport,
      dispatchScheduledReport,
    ]) {
      try {
        await dispatch();
      } catch (e) {
        console.error(
          "定时调度失败",
          redact(e instanceof Error ? e.message : "未知错误"),
        );
      }
    }
  } finally {
    scheduling = false;
  }
}
const scheduler = setInterval(checkSchedule, 15000);
await checkSchedule(true);

async function syncSnapshot(
  job: {
    id: string;
    kind: string;
    lease: string;
    input: {
      configId: string;
      syncRunId?: string;
      weekUpdate?: boolean;
      sourceKey?: string;
    };
  },
  stage: (s: string) => Promise<void>,
) {
  const runId = job.input.syncRunId;
  const run = runId
    ? await scheduledCapture(runId, job.id, job.input.configId)
    : null;
  async function archive(id: string, snapshotId: string) {
    await stage("留存统计周填写情况");
    await transaction(async (c) => {
      await c.query("SELECT id FROM app_state WHERE id=1 FOR UPDATE");
      await lockClaim(c, job);
      const week = await archiveFridayRun(c, id);
      await finish(c, job.id, {
        snapshotId,
        weekVersionId: week.id,
        weekStatus: week.status,
      });
    });
    return snapshotId;
  }
  if (runId && run?.snapshot_id) return archive(runId, run.snapshot_id);
  const cfg = await configuration(job.input.configId, "source");
  // Commit Wiki resolution independently of table reads and snapshot writes.
  // A worker which lost its lease cannot invalidate a newer decision.
  const wiki = new URL(cfg.data.url).pathname.startsWith("/wiki/")
    ? await transaction(async (c) => {
        await c.query("SELECT id FROM app_state WHERE id=1 FOR UPDATE");
        await lockClaim(c, job);
        return beginWikiCheck(c, cfg.id);
      })
    : undefined;
  const snapshot = await client(cfg.data).sync(
    cfg.data,
    stage,
    job.input.weekUpdate ? job.input.sourceKey : run?.source_key,
    wiki
      ? async (base) => {
          // Compare Base targets using the active mapping, not the job's old table IDs.
          const key =
            base === null ? null : sourceKey(wiki.historical ?? cfg.data, base);
          if (key === wiki.sourceKey) return;
          await transaction(async (c) => {
            await c.query("SELECT id FROM app_state WHERE id=1 FOR UPDATE");
            await lockClaim(c, job);
            if (wiki.historical) {
              const valid = await c.query(
                `SELECT 1 FROM jobs WHERE id=$1 AND input->>'configId'=$2
                 AND heartbeat_at >= clock_timestamp()-interval '2 minutes'
                 AND (NOT (input ? 'confirmed') OR EXISTS (
                   SELECT 1 FROM admins a WHERE a.id::text=jobs.input#>>'{confirmed,adminId}'
                   AND a.enabled AND a.role='admin' AND NOT a.must_change_password FOR SHARE))`,
                [job.id, cfg.id],
              );
              if (!valid.rowCount)
                throw new Error("历史同步任务已过期或授权已失效");
            }
            await invalidateWikiTarget(c, wiki, key);
          });
        }
      : undefined,
  );
  const id = randomUUID();
  await transaction(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(726452)");
    await c.query("SELECT id FROM app_state WHERE id=1 FOR UPDATE");
    await lockClaim(c, job);
    const update = job.input.weekUpdate
      ? await validateWeekUpdate(c, job.id, job.input)
      : null;
    await writeSnapshot(c, id, snapshot, cfg.id);
    if (update) await captureWeekUpdate(c, job.id, id);
    if (runId) {
      const result = await c.query(
        "UPDATE sync_runs SET snapshot_id=$2 WHERE job_id=$1 AND snapshot_id IS NULL AND missed_at IS NULL RETURNING id",
        [job.id, id],
      );
      if (!result.rows.some((r) => r.id === runId))
        throw new Error("同步时点已处理，请检查同步记录");
    }
    await activateSnapshot(c, id, wiki);
    if (job.kind === "report") {
      const input = { ...job.input, snapshotId: id };
      await c.query("UPDATE jobs SET input=$2 WHERE id=$1", [job.id, input]);
    } else if (run?.purpose !== "friday")
      await finish(c, job.id, { snapshotId: id });
    update?.checkCutoff();
  });
  // Persist the capture before computing coverage so recovery never reads Feishu twice.
  if (runId && run?.purpose === "friday") return archive(runId, id);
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

async function loadDateReport(input: unknown) {
  const run = draftRunSchema.parse(input);
  const { snapshot } = await transaction((c) => readReportEvidence(c, run));
  const m = await configuration(run.modelId, "model"),
    w = await configuration(run.workflowId, "workflow");
  return {
    snapshot,
    run,
    model: m.data,
    instruction: instructionFromConfig(w.data),
    version: w.version,
  };
}

while (!stop) {
  const interrupted = await query(
    "UPDATE jobs SET status='interrupted',error='Worker 中断，请重新运行',finished_at=now() WHERE status='running' AND heartbeat_at < now()-interval '2 minutes' RETURNING id",
  );
  if (interrupted.length) await checkSchedule();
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
       RETURNING *,started_at::text AS lease,
         EXISTS(SELECT FROM friday_drafts WHERE job_id=jobs.id) AS weekly,
         EXISTS(SELECT FROM okr_week_updates WHERE job_id=jobs.id) AS week_update`,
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
    } else if (job.week_update || job.input.weekUpdate) {
      if (!job.input.snapshotId) {
        await prepareWeekUpdate(job.id, job.input);
        await stage("同步飞书数据");
        job.input.snapshotId = await syncSnapshot(job, stage);
      }
      const { base, baseId, manual, delta, config } = await prepareWeekUpdate(
        job.id,
        job.input,
      );
      const result =
        delta && config
          ? await generateUpdate(
              base,
              baseId,
              delta,
              manual,
              config,
              stage,
              checkpoint(job),
            )
          : null;
      await transaction(async (c) => {
        await c.query("SELECT id FROM app_state WHERE id=1 FOR UPDATE");
        await lockClaim(c, job);
        const { output, checkCutoff } = await saveWeekUpdate(
          c,
          job.id,
          job.input,
          result,
        );
        await finish(c, job.id, output);
        checkCutoff();
      });
    } else if (job.kind === "trial") {
      const input: TrialJob["input"] = job.input;
      const { snapshot, period } = await transaction((c) =>
        readReportEvidence(c, input, input),
      );
      if (
        Object.entries(period).some(
          ([key, value]) => !isDeepStrictEqual(value, job.input[key]),
        )
      )
        throw new Error("测试与原快照或留档版本不一致");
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
        const run = {
          ...period,
          modelId: input.modelId,
          workflowId: variant.id,
        };
        try {
          result.report = await runTrial(
            snapshot,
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
      const weekly = job.weekly || job.input.weekVersionId;
      if (!weekly && job.input.syncBefore && !job.input.snapshotId) {
        await stage("同步飞书数据");
        job.input.snapshotId = await syncSnapshot(
          { id: job.id, kind: job.kind, lease: job.lease, input: job.input },
          stage,
        );
      }
      const { snapshot, run, model, instruction, version } = weekly
        ? await loadFridayReport(job.id, job.input)
        : await loadDateReport(job.input);
      const report = await generate(
          snapshot,
          run,
          model,
          instruction,
          version,
          stage,
          fetch,
          checkpoint(job),
        ),
        id = randomUUID();
      await transaction(async (c) => {
        if (job.input.ruleNumber)
          await c.query("SELECT id FROM app_state WHERE id=1 FOR UPDATE");
        await lockClaim(c, { id: job.id, lease: job.lease });
        if (job.input.ruleNumber)
          await verifyDraftBinding(c, job.id, job.input);
        await c.query(
          "INSERT INTO reports(id,job_id,snapshot_id,data,week_version_id) VALUES($1,$2,$3,$4,$5)",
          [id, job.id, run.snapshotId, report, job.input.weekVersionId],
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
  if (job.kind === "sync") await checkSchedule();
}
clearInterval(scheduler);
await pool.end();
