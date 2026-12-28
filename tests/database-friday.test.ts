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
import { readWeek } from "../lib/okr-week";
import { digest } from "../lib/security";
import { defaultReportSchedule } from "../lib/schedule-time";
import {
  expectedCoverage,
  fridayPeriods,
  weeklySource,
} from "./database-fixtures";
import { snapshot } from "./fixtures";

const hour = 3600000;
const friday = (i: number, offset = 0) =>
  new Date(Date.parse(fridayPeriods.first.end) + (168 * i + offset) * hour);
const daily = "admin/sync-schedule";
const weekly = "admin/friday-schedule";

test("D07A · 周五独立读取，按计划时点固定周版本", async (t) => {
  const db = await PGlite.create();
  await db.transaction(applyMigrations);
  const server = new PGLiteSocketServer({ db, port: 0, maxConnections: 20 });
  await server.start();
  const origin = "http://localhost:3000";
  process.env.OKR_PGLITE = "1";
  process.env.DATABASE_URL = `postgres://postgres:postgres@${server.getServerConn()}/postgres`;
  process.env.APP_ORIGIN = origin;
  process.env.APP_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  const { pool, query, transaction } = await import("../lib/db");
  t.after(async () => {
    await pool.end();
    await server.stop();
    await db.close();
  });
  const { handle } = await import("../lib/api");
  const { dispatchScheduledSync, dispatchFridaySync } =
    await import("../lib/sync-schedule");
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
  const state = async () => (await request(weekly)).json();
  const retry = (id: string) => request(weekly + "/" + id + "/retry", {});
  const slot = async (at: Date) =>
    (
      await query(
        `SELECT r.*,j.input,j.output,j.status,j.error FROM sync_runs r
       LEFT JOIN jobs j ON r.job_id=j.id WHERE r.scheduled_at=$1`,
        [at],
      )
    )[0];
  const read = (versionId: string) =>
    transaction((c) => readWeek(c, versionId));
  const worker = async (at: Date, mode = "ok", now = at) => {
    t.mock.timers.setTime(+now);
    const calls: string[] = [];
    const child = fork("tests/friday-worker.ts", [], {
      execArgv: ["--import", "tsx"],
      env: {
        ...process.env,
        TZ: "America/Los_Angeles",
        OKR_TEST_SYNC_NOW: now.toISOString(),
        OKR_TEST_SYNC_MODE: mode,
      },
    });
    child.on("message", (s: string) => calls.push(s));
    const exited = once(child, "exit");
    try {
      for (let i = 0; i < 250 && child.exitCode === null; i++) {
        const run = await slot(at);
        if (["failed", "succeeded"].includes(run?.status)) {
          return Object.assign(run, {
            records: calls.filter((p) => p.endsWith("/records")),
            calls,
          });
        }
        await wait(40);
      }
      assert.fail("周五 worker 未完成");
    } finally {
      child.kill("SIGTERM");
      await exited;
    }
  };
  t.mock.timers.enable({ apis: ["Date"], now: +friday(0, -7) - 1000 });
  const source = structuredClone(weeklySource);
  source.tables.logs.fields.filledAt = {
    id: "filledAt",
    type: 5,
    verifiedFirstFill: true,
  };
  const configId = (
    await (
      await request("admin/data-source", { ...source, secret: "test" })
    ).json()
  ).id;
  const key = sourceKey(source, "test");
  const activate = async (sourceKey: string) => {
    const id = randomUUID();
    await transaction(async (tx) => {
      await writeSnapshot(tx, id, { ...snapshot(), sourceKey }, configId);
      await tx.query("UPDATE app_state SET snapshot_id=$1", [id]);
    });
  };
  const enable = { enabled: true, configId };
  assert.equal((await state()).next_run_at, null);
  assert.equal((await request(weekly, enable)).status, 400);
  await activate(key);
  assert.equal((await request(daily, enable)).status, 200);
  await activate(sourceKey(source, "other"));
  assert.equal((await request(weekly, enable)).status, 409);
  await activate(key);
  assert.equal((await request(weekly, enable)).status, 200);
  assert.equal((await state()).next_run_at, friday(0).toISOString());
  assert.equal(await dispatchFridaySync(), null);
  const legacy = {
    ...defaultReportSchedule,
    enabled: true,
    weekday: 5,
    time: "07:00",
    period: "last7days",
    modelId: randomUUID(),
  };
  await query(
    "INSERT INTO report_schedule(id,config,next_run_at) VALUES(1,$1,$2)",
    [legacy, friday(0)],
  );

  await t.test(
    "三周双时点，周末补填、毫秒边界、延迟读完和零点失败",
    async () => {
      for (let i = 0; i < 3; i++) {
        const midnight = friday(i, -7);
        const day = await worker(midnight, i === 2 ? "offline" : "ok");
        assert.equal(day.purpose, "daily");
        assert.equal(day.status, i === 2 ? "failed" : "succeeded", day.error);
        if (i === 0) {
          assert.equal(day.records.length, 4);
          assert.deepEqual(
            await query(
              `SELECT n.record_id,array_remove(array_agg(l.record_id ORDER BY l.record_id),NULL) AS hits
               FROM okr_nodes n LEFT JOIN okr_log_krs k ON n.snapshot_id=k.snapshot_id AND n.record_id=k.kr_id
               LEFT JOIN okr_logs l ON l.snapshot_id=k.snapshot_id AND l.record_id=k.log_id
                 AND l.body ~ '[^[:space:]]' AND l.filled_at >= $2 AND l.filled_at < $3
               WHERE n.snapshot_id=$1 AND n.kind='k' AND n.status='进行中'
               GROUP BY n.record_id ORDER BY n.record_id`,
              [
                day.snapshot_id,
                fridayPeriods.first.start,
                fridayPeriods.first.end,
              ],
            ),
            [
              { record_id: "A", hits: ["start", "sunday"] },
              { record_id: "B", hits: [] },
              { record_id: "C", hits: [] },
            ],
          );
        }
        t.mock.timers.setTime(+friday(i));
        const ids = await Promise.all([
          dispatchFridaySync(),
          dispatchFridaySync(),
        ]);
        assert.equal(ids.filter(Boolean).length, 1);
        if (i === 1)
          await query(
            "UPDATE jobs SET status='running',heartbeat_at=now()-interval '3 minutes' WHERE id=$1",
            [ids.find(Boolean)],
          );
        const run = await worker(friday(i), i === 0 ? "slow" : "ok");
        assert.equal(run.status, "succeeded", run.error);
        if (i === 1) assert.notEqual(run.job_id, ids.find(Boolean));
        assert.equal(run.records.length, 4);
        assert.equal(run.purpose, "friday");
        assert.equal(run.input.syncRunId, run.id);
        assert.equal(run.input.scheduledAt, friday(i).toISOString());
        assert.equal(run.source_key, key);
        assert.notEqual(run.snapshot_id, day.snapshot_id);
        assert.equal(run.output.weekVersionId, run.week_version_id);
        const version = await read(run.week_version_id);
        assert.equal(version.status, "complete");
        assert.equal(version.kind, "regular");
        assert.equal(version.dueSnapshotId, run.snapshot_id);
        assert.equal(version.logSnapshotId, run.snapshot_id);
        assert.equal(Date.parse(version.readStartedAt!), +friday(i));
        assert.equal(
          Date.parse(version.observedAt!),
          +friday(i) + (i === 0 ? 300000 : 0),
        );
        const expected = [
          expectedCoverage.first,
          expectedCoverage.second,
          expectedCoverage.empty,
        ][i];
        assert.deepEqual(version.stats, expected.stats);
        assert.deepEqual(
          version.logs.map((l) => l.recordId),
          expected.logs,
        );
        assert.equal(await dispatchFridaySync(), null);
        assert.equal((await retry(run.job_id)).status, 409);
        assert.equal((await state()).next_run_at, friday(i + 1).toISOString());
      }
      assert.deepEqual(
        await query("SELECT config,next_run_at FROM report_schedule"),
        [{ config: legacy, next_run_at: friday(0) }],
      );
      await query("UPDATE report_schedule SET next_run_at=NULL");
      assert.equal((await request(daily, { enabled: false })).status, 200);
      assert.equal(await dispatchScheduledSync(), null);
      assert.equal((await state()).runs.length, 3);
      assert.deepEqual(
        (await read((await slot(friday(0))).week_version_id)).stats,
        expectedCoverage.first.stats,
      );
    },
  );

  await t.test("数据库拒绝非周五七点的计划、跨期版本和日同步误绑", async () => {
    const first = await slot(friday(0));
    await assert.rejects(
      query("UPDATE sync_schedule SET next_run_at=$1 WHERE purpose='friday'", [
        friday(3, -7),
      ]),
      { code: "23514" },
    );
    await assert.rejects(
      query("UPDATE sync_runs SET week_version_id=$1 WHERE scheduled_at=$2", [
        first.week_version_id,
        friday(1),
      ]),
      { code: "23503" },
    );
    await assert.rejects(
      query("UPDATE sync_runs SET week_version_id=$1 WHERE scheduled_at=$2", [
        first.week_version_id,
        friday(0, -7),
      ]),
      { code: "23514" },
    );
  });

  await t.test(
    "跨年时 one_sync 忙、停用、断网与延迟重试均保持原区间",
    async () => {
      const at = friday(3);
      t.mock.timers.setTime(+at);
      const manual = (await (await request("admin/syncs", {})).json()).id;
      assert.equal(await dispatchFridaySync(), null);
      assert.equal((await slot(at)).job_id, null);
      await request(weekly, { enabled: false });
      await query("UPDATE jobs SET status='succeeded' WHERE id=$1", [manual]);
      assert.equal(await dispatchFridaySync(), null);
      await request(weekly, enable);
      const failed = await worker(at, "offline");
      assert.equal(failed.status, "failed");
      assert.equal(failed.snapshot_id, null);
      assert.equal(failed.week_version_id, null);
      assert.equal(
        (await request(daily + "/" + failed.job_id + "/retry", {})).status,
        409,
      );
      const responses = await Promise.all([
        retry(failed.job_id),
        retry(failed.job_id),
      ]);
      assert.deepEqual(responses.map((r) => r.status).sort(), [202, 409]);
      const run = await worker(
        at,
        "ok",
        new Date(fridayPeriods.newYear.readEnd),
      );
      const version = await read(run.week_version_id);
      assert.equal(version.kind, "delayed");
      assert.equal(version.start, fridayPeriods.newYear.start);
      assert.equal(version.end, fridayPeriods.newYear.end);
      assert.equal(run.records.length, 4);
    },
  );

  await t.test(
    "缺少时刻时后台列明原因，成员无权查看，模型和发布指针不变",
    async () => {
      const run = await worker(friday(4), "date-only");
      const version = await read(run.week_version_id);
      assert.equal(version.status, "gap");
      assert.equal(version.stats, null);
      const latest = (await state()).runs[0];
      assert.equal(latest.status, "gap");
      assert.equal(latest.gaps[0].logId, "uncertain");
      assert.match(latest.gaps[0].reason, /填写时间/);
      assert.equal(
        (await request(weekly, undefined, tokens.member)).status,
        403,
      );
      assert.equal((await request(weekly, enable, tokens.member)).status, 403);
      assert.equal(
        (await request(weekly + "/" + run.job_id + "/retry", {}, tokens.member))
          .status,
        403,
      );
      for (const path of ["dashboard", "reports/current"]) {
        const data = await (
          await request(path, undefined, tokens.member)
        ).text();
        assert.doesNotMatch(
          data,
          /只有业务日期|七点后开始复测|week_version_id|uncertain|填写时间/,
        );
      }
      for (const table of ["reports", "publications"])
        assert.deepEqual(await query("SELECT * FROM " + table), []);
      assert.deepEqual(await query("SELECT report_id FROM app_state"), [
        { report_id: null },
      ]);
    },
  );

  await t.test(
    "已绑定快照后留档故障，跨期仍可接续，过期心跳不重抓",
    async () => {
      const at = friday(5);
      await query(
        "ALTER TABLE sync_runs ADD CONSTRAINT fail_binding CHECK (week_version_id IS NULL) NOT VALID",
      );
      const failed = await worker(at);
      assert.equal(failed.status, "failed");
      assert.ok(failed.snapshot_id);
      assert.equal(failed.week_version_id, null);
      assert.deepEqual(
        await query("SELECT id FROM okr_week_versions WHERE period_end=$1", [
          at,
        ]),
        [],
      );
      await query("ALTER TABLE sync_runs DROP CONSTRAINT fail_binding");
      await request(weekly, { enabled: false });
      t.mock.timers.setTime(+friday(6));
      await dispatchFridaySync();
      assert.equal((await slot(at)).missed_at, null);
      await request(weekly, enable);
      const manual = (await (await request("admin/syncs", {})).json()).id;
      assert.equal((await retry(failed.job_id)).status, 202);
      assert.equal((await retry(failed.job_id)).status, 409);
      assert.equal((await state()).runs[0].status, "pending");
      assert.equal((await slot(at)).snapshot_id, failed.snapshot_id);
      await activate(key);
      const current = await query("SELECT snapshot_id FROM app_state");
      await query("UPDATE jobs SET status='succeeded' WHERE id=$1", [manual]);
      assert.ok(await dispatchFridaySync());
      await query(
        "UPDATE jobs SET status='running',heartbeat_at=now()-interval '3 minutes' WHERE id=$1",
        [(await slot(at)).job_id],
      );
      const resumed = await worker(at, "offline", friday(6));
      assert.equal(resumed.status, "succeeded", resumed.error);
      assert.equal(resumed.snapshot_id, failed.snapshot_id);
      assert.deepEqual(resumed.calls, []);
      assert.deepEqual(
        await query("SELECT snapshot_id FROM app_state"),
        current,
      );
      assert.equal(
        (await read(resumed.week_version_id)).dueSnapshotId,
        failed.snapshot_id,
      );
    },
  );

  await t.test("停机跨期，过期队列与失败期均只记缺口，不拼周", async () => {
    const failed = await worker(friday(7), "offline");
    assert.equal(failed.status, "failed");
    t.mock.timers.setTime(+friday(8));
    assert.ok(await dispatchFridaySync());
    t.mock.timers.setTime(+friday(11));
    assert.ok(await dispatchFridaySync());
    assert.equal(await dispatchFridaySync(), null);
    for (const i of [7, 8, 9, 10]) {
      const run = await slot(friday(i));
      assert.ok(run.missed_at);
      assert.equal(run.snapshot_id, null);
      const version = await read(run.week_version_id);
      assert.equal(version.kind, "gap");
      assert.equal(Date.parse(version.start), +friday(i - 1));
      assert.equal(Date.parse(version.end), +friday(i));
      assert.equal(version.stats, null);
    }
    assert.equal((await retry(failed.job_id)).status, 409);
    const latest = await worker(friday(11));
    assert.equal(latest.status, "succeeded", latest.error);
    assert.equal(latest.records.length, 4);
    assert.deepEqual(
      await query(
        "SELECT period_end FROM okr_week_versions GROUP BY period_end HAVING count(*)>1",
      ),
      [],
    );
  });
});
