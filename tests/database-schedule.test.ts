import { syntheticQueries } from "./chat-queries";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { sourceKey } from "../lib/feishu";
import { applyMigrations } from "../lib/migrations";
import { writeSnapshot } from "../lib/okr-snapshot";
import { digest } from "../lib/security";
import { defaultReportSchedule } from "../lib/schedule-time";
import { scheduledSource } from "./scheduled-feishu";
import { run, snapshot } from "./fixtures";

const day = 86400000;
const midnight = Date.parse("2026-12-26T00:00:00+08:00");
const at = (offset: number) => new Date(midnight + offset * day);

test("D07 · 每日任务使用独立队列时点和已核对的飞书四表", async (t) => {
  const db = await PGlite.create();
  await db.transaction(applyMigrations);
  const server = new PGLiteSocketServer({ db, port: 0, maxConnections: 20 });
  await server.start();
  const origin = "http://localhost:3000";
  process.env.OKR_PGLITE = "1";
  process.env.DATABASE_URL = `postgres://postgres:postgres@${server.getServerConn()}/postgres`;
  syntheticQueries(t);
  process.env.APP_ORIGIN = origin;
  process.env.APP_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  const { pool, query, transaction } = await import("../lib/db");
  t.after(async () => {
    await pool.end();
    await server.stop();
    await db.close();
  });
  const { handle } = await import("../lib/api");
  const { dispatchScheduledSync } = await import("../lib/sync-schedule");
  const schedule = "admin/sync-schedule";
  const tokens = { admin: randomUUID(), member: randomUUID() };
  for (const [role, token] of Object.entries(tokens)) {
    const id = randomUUID();
    await query(
      "INSERT INTO admins(id,username,role,password_hash) VALUES ($1,$2,$2,'unused')",
      [id, role],
    );
    await query("INSERT INTO sessions VALUES ($1,$2,'infinity')", [
      digest(token),
      id,
    ]);
  }
  const request = (path: string, body?: unknown, token = tokens.admin) =>
    handle(
      new Request(origin + "/api/" + path, {
        method: body ? "POST" : "GET",
        headers: { origin, cookie: "okr_session=" + token },
        body: body ? JSON.stringify(body) : undefined,
      }),
      path.split("/"),
    );
  const state = async () => (await request(schedule)).json();
  const worker = async (date: Date, mode = "ok") => {
    const calls: string[] = [];
    const child = fork("tests/daily-worker.ts", [], {
      execArgv: ["--import", "tsx"],
      env: {
        ...process.env,
        TZ: "America/Los_Angeles",
        OKR_TEST_SYNC_NOW: date.toISOString(),
        OKR_TEST_SYNC_MODE: mode,
      },
    });
    child.on("message", (s: string) => calls.push(s));
    const exited = once(child, "exit");
    try {
      for (let count = 0; count < 250 && child.exitCode === null; count++) {
        const [job] = await query(
          `SELECT j.*,r.snapshot_id FROM sync_runs r JOIN jobs j ON j.id=r.job_id
          WHERE scheduled_at=$1 AND j.status IN ('failed','succeeded')`,
          [date],
        );
        if (job) return { job, calls };
        await wait(40);
      }
      assert.fail("定时 worker 未完成");
    } finally {
      child.kill("SIGTERM");
      await exited;
    }
  };
  const source = structuredClone(scheduledSource);
  source.url = "https://example.feishu.cn/wiki/target";
  source.tables.logs.fields.filledAt = {
    id: "filledAt",
    type: 5,
    verifiedFirstFill: true,
  };
  const key = sourceKey(source, "test");
  const save = async (data = source) =>
    (
      await (
        await request("admin/data-source", { ...data, secret: "test" })
      ).json()
    ).id;
  const activate = async (configId: string, sourceKey: string) => {
    const snap = { ...snapshot(), source: source.url, sourceKey };
    const id = randomUUID();
    await transaction(async (tx) => {
      await writeSnapshot(tx, id, snap, configId);
      await tx.query("UPDATE app_state SET snapshot_id=$1", [id]);
    });
  };
  const enable = (configId: string) =>
    request(schedule, { enabled: true, configId });
  const retry = (id: string) => request(schedule + "/" + id + "/retry", {});
  t.mock.timers.enable({ apis: ["Date"], now: midnight - 1000 });
  assert.equal((await state()).next_run_at, null);
  assert.equal((await enable(randomUUID())).status, 400);
  const configId = await save();
  assert.equal((await enable(configId)).status, 400);
  await activate(configId, key);
  assert.equal((await enable(configId)).status, 200);
  assert.equal((await state()).next_run_at, at(0).toISOString());
  assert.equal(await dispatchScheduledSync(), null);
  const legacy = {
    ...defaultReportSchedule,
    enabled: true,
    modelId: randomUUID(),
  };
  await query(
    "INSERT INTO report_schedule(id,config,next_run_at) VALUES(1,$1,$2)",
    [legacy, at(6)],
  );

  await t.test(
    "跨年连续七次零点，周末保留原始时间，未设置模型和系统指令",
    async () => {
      for (let i = 0; i < 7; i++) {
        const date = at(i);
        t.mock.timers.setTime(+date);
        if (i === 0) {
          const ids = await Promise.all([
            dispatchScheduledSync(),
            dispatchScheduledSync(),
          ]);
          assert.equal(ids.filter(Boolean).length, 1);
        }
        const { job, calls } = await worker(date);
        assert.equal(job.status, "succeeded", job.error);
        assert.equal(job.input.configId, configId);
        assert.equal(job.input.sourceKey, key);
        assert.equal(job.input.scheduledAt, date.toISOString());
        assert.equal(job.snapshot_id, job.output.snapshotId);
        assert.equal(
          calls.filter((path) => path.endsWith("/records")).length,
          4,
        );
        assert.ok(calls.every((path) => path.startsWith("/open-apis/")));
        assert.equal(await dispatchScheduledSync(), null);
        assert.equal((await state()).next_run_at, at(i + 1).toISOString());
        const [current] =
          await query(`SELECT s.snapshot_id,o.observed_at,o.read_started_at,s.report_id
        FROM app_state s JOIN okr_snapshots o ON o.snapshot_id=s.snapshot_id`);
        assert.deepEqual(current, {
          snapshot_id: job.snapshot_id,
          observed_at: date,
          read_started_at: date,
          report_id: null,
        });
      }
      assert.deepEqual(
        await query(`SELECT count(*)::int AS n,count(DISTINCT filled_at)::int AS times,
      min(filled_at) AS first FROM okr_logs WHERE record_id='sunday'`),
        [{ n: 5, times: 1, first: new Date("2026-12-27T09:00:00.123+08:00") }],
      );
      for (const table of ["reports", "publications", "okr_week_versions"])
        assert.deepEqual(await query("SELECT * FROM " + table), []);
      assert.deepEqual(
        await query("SELECT config,next_run_at FROM report_schedule"),
        [{ config: legacy, next_run_at: at(6) }],
      );
      assert.deepEqual(
        await query("SELECT kind,count(*)::int AS n FROM jobs GROUP BY kind"),
        [{ kind: "sync", n: 7 }],
      );
      await query("UPDATE report_schedule SET next_run_at=NULL");
    },
  );

  await t.test(
    "手工同步占用时保留时点，错误来源未读四表，断网重试留档",
    async () => {
      const date = at(7);
      t.mock.timers.setTime(+date);
      const manual = (await (await request("admin/syncs", {})).json()).id;
      assert.equal(await dispatchScheduledSync(), null);
      assert.deepEqual(
        await query(
          "SELECT job_id,config_id FROM sync_runs WHERE scheduled_at=$1",
          [date],
        ),
        [{ job_id: null, config_id: configId }],
      );
      assert.equal((await request(schedule, { enabled: false })).status, 200);
      await query("UPDATE jobs SET status='succeeded' WHERE id=$1", [manual]);
      assert.equal(await dispatchScheduledSync(), null);
      assert.equal((await state()).runs[0].status, "pending");
      assert.equal((await enable(configId)).status, 200);
      const id = await dispatchScheduledSync();
      assert.ok(id);
      assert.equal((await request("admin/syncs", {})).status, 409);
      const updated = await save({ ...source, name: "同源更新" });
      await activate(updated, key);
      assert.equal((await enable(updated)).status, 200);
      assert.equal((await state()).config_id, updated);
      const before = await query("SELECT id FROM snapshots ORDER BY id");
      const graph = await query("SELECT snapshot_id FROM app_state");
      const drift = await worker(date, "drift");
      assert.match(drift.job.error, /来源/);
      assert.ok(!drift.calls.some((path) => path.includes("/bitable/")));
      const sharing = () =>
        query(
          "SELECT snapshot_id,share_check->>'status' AS verification FROM app_state",
        );
      const changed = [{ ...graph[0], verification: "changed" }];
      assert.deepEqual(await sharing(), changed);
      const responses = await Promise.all([retry(id), retry(id)]);
      assert.deepEqual(responses.map((r) => r.status).sort(), [202, 409]);
      const offline = await worker(date, "offline");
      assert.match(offline.job.error, /断网/);
      assert.deepEqual(
        await query("SELECT id FROM snapshots ORDER BY id"),
        before,
      );
      assert.deepEqual(await query("SELECT snapshot_id FROM app_state"), graph);
      await query(
        "ALTER TABLE sync_runs ADD CONSTRAINT simulate_last_write_failure CHECK (snapshot_id IS NULL) NOT VALID",
      );
      assert.equal((await retry(offline.job.id)).status, 202);
      const failed = await worker(date);
      assert.equal(failed.job.status, "failed");
      assert.deepEqual(
        await query("SELECT id FROM snapshots ORDER BY id"),
        before,
      );
      assert.deepEqual(await query("SELECT snapshot_id FROM app_state"), graph);
      await query(
        "ALTER TABLE sync_runs DROP CONSTRAINT simulate_last_write_failure",
      );
      assert.equal((await retry(failed.job.id)).status, 202);
      const { job } = await worker(date);
      assert.equal(job.status, "succeeded");
      assert.equal(job.input.configId, configId);
      assert.deepEqual(await sharing(), changed);
      assert.equal((await retry(job.id)).status, 409);
      assert.equal((await retry(id)).status, 409);
      assert.equal(
        (
          await query(
            "SELECT count(*)::int AS n FROM jobs WHERE input->>'syncRunId'=$1",
            [job.input.syncRunId],
          )
        )[0].n,
        4,
      );
    },
  );

  await t.test("重启恢复过期心跳，停机跨日跳过旧队列，停用不补", async () => {
    t.mock.timers.setTime(+at(8));
    const interrupted = await dispatchScheduledSync();
    await query(
      "UPDATE jobs SET status='running',heartbeat_at=now()-interval '3 minutes' WHERE id=$1",
      [interrupted],
    );
    const resumed = await worker(at(8));
    assert.equal(resumed.job.status, "succeeded");
    assert.notEqual(resumed.job.id, interrupted);
    assert.notEqual(resumed.job.input.configId, configId);
    assert.equal(resumed.job.input.configId, (await state()).config_id);
    assert.equal(
      (await query("SELECT status FROM jobs WHERE id=$1", [interrupted]))[0]
        .status,
      "interrupted",
    );
    t.mock.timers.setTime(+at(9));
    assert.ok(await dispatchScheduledSync());
    t.mock.timers.setTime(+at(12));
    assert.equal((await worker(at(12))).job.status, "succeeded");
    const missed = await query(
      "SELECT scheduled_at,snapshot_id FROM sync_runs WHERE missed_at IS NOT NULL ORDER BY scheduled_at",
    );
    assert.deepEqual(
      missed,
      [9, 10, 11].map((i) => ({ scheduled_at: at(i), snapshot_id: null })),
    );
    assert.equal((await request(schedule, { enabled: false })).status, 200);
    t.mock.timers.setTime(+at(13));
    assert.equal(await dispatchScheduledSync(), null);
    assert.equal((await state()).next_run_at, null);
  });

  await t.test(
    "成员看图和已发布日志，不见任务、原表、报错和新入库正文",
    async () => {
      const old = {
        source: source.url,
        run,
        entries: [
          {
            node: snapshot().graph.nodes.k1,
            logs: [{ date: run.start, body: "上次发布", author: "作者" }],
            analysis: { signals: {} },
          },
        ],
        missing: [],
      };
      const reportId = randomUUID();
      await query("INSERT INTO reports(id,data) VALUES($1,$2)", [
        reportId,
        old,
      ]);
      await query(
        "INSERT INTO publications(id,report_id,admin_id) SELECT $1,$2,id FROM admins WHERE role='admin' LIMIT 1",
        [randomUUID(), reportId],
      );
      await query("UPDATE app_state SET report_id=$1", [reportId]);
      t.mock.timers.setTime(+at(13));
      assert.equal((await enable((await state()).config_id)).status, 200);
      t.mock.timers.setTime(+at(14));
      assert.equal((await worker(at(14))).job.status, "succeeded");
      assert.deepEqual(
        await query(
          `SELECT a.report_id,l.body FROM app_state a JOIN okr_logs l ON l.snapshot_id=a.snapshot_id`,
        ),
        [{ report_id: reportId, body: "周末未发布内容" }],
      );
      await query(
        "INSERT INTO jobs(id,kind,status,input,error,created_at) VALUES($1,'sync','failed','{}','仅管理员故障',now()+interval '1 second')",
        [randomUUID()],
      );
      assert.equal(
        (await (await request("dashboard")).json()).sync.error,
        "仅管理员故障",
      );
      for (const path of [
        schedule,
        "admin/jobs",
        "admin/snapshots",
        "admin/data-source",
        schedule + "/" + randomUUID() + "/retry",
      ])
        assert.equal(
          (
            await request(
              path,
              path.endsWith("retry") ? {} : undefined,
              tokens.member,
            )
          ).status,
          403,
        );
      assert.equal(
        (await request(schedule, { enabled: false }, tokens.member)).status,
        403,
      );
      for (const path of ["dashboard", "reports/current"]) {
        const body = await (
          await request(path, undefined, tokens.member)
        ).text();
        assert.doesNotMatch(
          body,
          /仅管理员故障|周末未发布内容|example\.feishu|syncRunId/,
        );
        assert.match(body, /上次发布/);
      }
      const { queryPublished } = await import("../lib/chat-data");
      const answer = JSON.stringify(
        await queryPublished({ kind: "logs", node: "k1" }),
      );
      assert.match(answer, /上次发布/);
      assert.doesNotMatch(answer, /周末未发布内容/);
    },
  );
  await t.test("停用并重新开启仍不能切换到同名异源", async () => {
    assert.equal((await request(schedule, { enabled: false })).status, 200);
    const other = structuredClone(source);
    other.tables.logs.id = "tblOther";
    const wrongId = await save(other);
    await activate(wrongId, sourceKey(other, "test"));
    assert.equal((await enable(wrongId)).status, 409);
    assert.equal((await state()).next_run_at, null);
  });
});
