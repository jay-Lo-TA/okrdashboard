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
import { weeklySnapshot, weeklySource } from "./database-fixtures";

const minute = 60000;
const hour = 60 * minute;
const week = 168 * hour;
const legacy = Date.parse("2027-01-01T07:00:00+08:00");
const at = (n: number) => Date.parse("2027-01-04T09:00:00+08:00") + n * week;
const cutoff = (n: number) => new Date(at(n)).toISOString().slice(0, 10);
const tasks = "admin/week-tasks";
const rules = "admin/week-rules";

test("S05 · 按统计期调度、补采和独立任务管理", async (t) => {
  const db = await PGlite.create();
  await db.transaction(applyMigrations);
  const server = new PGLiteSocketServer({ db, port: 0, maxConnections: 20 });
  await server.start();
  const origin = "http://localhost:3000";
  process.env.DATABASE_URL = `postgres://postgres:postgres@${server.getServerConn()}/postgres`;
  process.env.OKR_PGLITE = "1";
  process.env.APP_ORIGIN = origin;
  process.env.APP_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  const { pool, query, transaction } = await import("../lib/db");
  t.after(async () => {
    await pool.end();
    await server.stop();
    await db.close();
  });
  const { handle } = await import("../lib/api");
  const { dispatchFridaySync, dispatchScheduledSync } =
    await import("../lib/sync-schedule");
  const { dispatchFridayReport } = await import("../lib/friday-reports");
  const tokens = { admin: randomUUID(), member: randomUUID() };
  const actor = randomUUID();
  for (const [role, token] of Object.entries(tokens)) {
    const id = role === "admin" ? actor : randomUUID();
    await query(
      "INSERT INTO admins(id,username,role,password_hash) VALUES($1,$2,$2,'unused')",
      [id, role],
    );
    await query("INSERT INTO sessions VALUES($1,$2,'infinity')", [
      digest(token),
      id,
    ]);
  }
  const request = (path: string, body?: object, token: string = tokens.admin) =>
    handle(
      new Request(origin + "/api/" + path, {
        method: body ? "POST" : "GET",
        headers: { origin, cookie: "okr_session=" + token },
        body: body ? JSON.stringify(body) : undefined,
      }),
      path.split("/"),
    );
  const ok = async (path: string, body?: object) => {
    const response = await request(path, body);
    const result = await response.json();
    assert.ok(response.ok, JSON.stringify(result));
    return result;
  };
  const key = sourceKey(weeklySource, "test");
  const configure = (task: string, enabled: boolean, time?: string) =>
    ok(tasks, { sourceKey: key, task, enabled, time });
  const run = (task: string, n?: number) =>
    ok(tasks + "/run", {
      sourceKey: key,
      task,
      cutoffDate: n === undefined ? undefined : cutoff(n),
    });
  const retry = (jobId: string) =>
    ok(tasks + "/retry", { sourceKey: key, jobId });
  const slot = async (n: number) =>
    (
      await query(
        `SELECT r.*,j.status,j.error,j.input,v.kind,v.stats,v.due_snapshot_id,v.capture_timing,d.previous_report_id
      FROM sync_runs r LEFT JOIN jobs j ON j.id=r.job_id LEFT JOIN okr_week_versions v ON v.id=r.week_version_id
      LEFT JOIN friday_drafts d ON d.week_version_id=v.id WHERE r.purpose='friday' AND r.scheduled_at=$1`,
        [new Date(at(n))],
      )
    )[0];
  t.mock.timers.enable({ apis: ["Date"], now: legacy - hour });
  const set = (ms: number) => t.mock.timers.setTime(ms);
  const worker = async (mode = "ok") => {
    const child = fork("tests/weekly-worker.ts", [], {
      execArgv: ["--import", "tsx"],
      env: {
        ...process.env,
        OKR_TEST_SYNC_NOW: new Date().toISOString(),
        OKR_TEST_SYNC_MODE: mode,
      },
    });
    const calls: string[] = [];
    child.on("message", (s: string) => calls.push(s));
    const exit = once(child, "exit");
    try {
      for (let i = 0; i < 220 && child.exitCode === null; i++) {
        const [busy] =
          await query(`SELECT FROM sync_runs r LEFT JOIN jobs j ON j.id=r.job_id WHERE r.missed_at IS NULL
          AND (r.job_id IS NULL OR r.retry_requested OR j.status IN ('queued','running','interrupted'))`);
        if (!busy) return calls;
        await wait(40);
      }
      assert.fail("等待采集队列完成超时");
    } finally {
      child.kill("SIGTERM");
      await exit;
    }
  };
  const records = (calls: string[]) =>
    calls.filter((s) => s.endsWith("/records")).length;
  const configId = (
    await ok("admin/data-source", { ...weeklySource, secret: "test" })
  ).id;
  await transaction(async (c) => {
    const id = randomUUID();
    await writeSnapshot(
      c,
      id,
      { ...weeklySnapshot(1), sourceKey: key },
      configId,
    );
    await c.query("UPDATE app_state SET snapshot_id=$1", [id]);
  });
  await ok("admin/friday-schedule", { enabled: true, configId });
  const initial = {
    sourceKey: key,
    weekday: 1,
    time: "09:00",
    baseVersion: null,
  };
  const preview = await ok(rules + "/preview", initial);
  await ok(rules, {
    ...initial,
    effectiveAt: preview.effectiveAt,
    firstCutoff: preview.candidates[0].firstCutoff,
  });
  await t.test("W06 / W13 / W21 · 旧期收尾、权限、严格输入与审计", async () => {
    const settings = {
      sourceKey: key,
      task: "daily",
      enabled: true,
      time: "07:00",
    };
    for (const [path, body] of [
      [tasks, undefined],
      [tasks, settings],
      [tasks + "/run", { sourceKey: key, task: "daily" }],
      [tasks + "/retry", { sourceKey: key, jobId: randomUUID() }],
    ] as const) {
      assert.equal((await request(path, body, tokens.member)).status, 403);
      assert.equal((await request(path, body, "")).status, 401);
    }
    for (const time of ["7:00", "24:00", "09:60", "09:30:00"])
      assert.equal((await request(tasks, { ...settings, time })).status, 400);
    assert.equal(
      (
        await request(tasks, {
          ...settings,
          sourceKey: sourceKey(weeklySource, "other"),
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await request(tasks + "/run", {
          sourceKey: key,
          task: "weekly",
          cutoffDate: cutoff(0),
        })
      ).status,
      409,
    );
    assert.equal(
      (await request("admin/friday-schedule", { enabled: false })).status,
      409,
    );
    assert.equal(
      (await ok(tasks)).weekly.nextRunAt,
      new Date(legacy).toISOString(),
    );
    assert.deepEqual((await ok(tasks)).history, []);
    await configure("ai", false);
    set(legacy);
    assert.ok(await dispatchFridaySync());
    assert.equal(records(await worker()), 4);
    const plan = await ok(tasks);
    assert.equal(plan.runs[0].period.ruleNumber, 0);
    assert.equal(plan.runs[0].status, "succeeded", plan.runs[0].error);
    assert.equal(plan.weekly.nextRunAt, new Date(at(0)).toISOString());
    assert.equal(plan.history[0].actorId, actor);
    assert.equal(plan.history[0].before.ai.enabled, true);
    assert.equal(plan.history[0].after.ai.enabled, false);
  });
  await t.test(
    "W07–W09 / W17 · 两周停机，第一期采用截止前证据，第二期缺证，双调度只各采一次",
    async () => {
      set(at(0) - 3 * hour);
      await configure("daily", true, "07:00");
      set(at(0) - 2 * hour);
      assert.ok(await dispatchScheduledSync());
      assert.equal(records(await worker()), 4);
      const before = (await ok(tasks)).runs[0];
      assert.equal(before.task, "daily");
      assert.equal(before.draftJobId, null);
      await configure("daily", false);
      set(at(1) + 2 * hour);
      const ids = await Promise.all([
        dispatchFridaySync(),
        dispatchFridaySync(),
        dispatchScheduledSync(),
      ]);
      assert.equal(ids.filter(Boolean).length, 1);
      assert.ok((await slot(0)).job_id);
      assert.equal((await slot(1)).job_id, null);
      assert.equal(records(await worker()), 8);
      const first = await slot(0),
        second = await slot(1);
      assert.equal(first.status, "succeeded", first.error);
      assert.equal(first.kind, "delayed");
      assert.equal(first.due_snapshot_id, before.snapshotId);
      assert.notEqual(first.snapshot_id, first.due_snapshot_id);
      assert.deepEqual(first.stats, {
        total: 3,
        filled: 1,
        missing: 2,
        logCount: 1,
        rate: 33.3,
      });
      assert.equal(second.status, "succeeded", second.error);
      assert.equal(second.kind, "gap");
      assert.equal(second.capture_timing, "delayed");
      assert.equal(second.stats, null);
      assert.equal(
        (
          await query(
            "SELECT FROM friday_drafts WHERE capture_snapshot_id IS NOT NULL",
          )
        ).length,
        2,
      );
      assert.equal(await dispatchFridaySync(), null);
      assert.equal(await dispatchFridayReport(), null);
      assert.equal(
        (
          await request(tasks + "/run", {
            sourceKey: key,
            task: "weekly",
            cutoffDate: cutoff(0),
          })
        ).status,
        409,
      );
    },
  );
  const bind = async (name: string) => {
    const modelId = (
      await ok("admin/models", {
        name,
        model: name,
        apiKey: "test-only",
        baseUrl: "https://weekly.invalid/v1",
      })
    ).id;
    const workflowId = (
      await ok("admin/system-instruction", {
        systemPrompt: name,
        baseId: (
          await query(
            "SELECT id FROM configurations WHERE kind='workflow' ORDER BY version DESC LIMIT 1",
          )
        )[0]?.id,
      })
    ).id;
    await ok("admin/friday-report-settings", { modelId, workflowId });
    return { modelId, workflowId };
  };
  const draft = async (n: number) => {
    const run = await slot(n);
    return (
      await query(
        `SELECT d.*,j.input FROM friday_drafts d LEFT JOIN jobs j ON j.id=d.job_id WHERE d.week_version_id=$1`,
        [run.week_version_id],
      )
    )[0];
  };
  async function generated(n: number) {
    const d = await draft(n);
    const id = randomUUID();
    await query(
      `INSERT INTO reports(id,job_id,snapshot_id,week_version_id,data) VALUES($1,$2,$3,$4,'{}')`,
      [id, d.job_id, d.snapshot_id, d.week_version_id],
    );
    await query("UPDATE jobs SET status='succeeded',output=$1 WHERE id=$2", [
      { reportId: id },
      d.job_id,
    ]);
    return id;
  }
  await t.test(
    "W07 / W09 · 独立 AI 开关、失败重试固定配置，补证后沿用最近编辑",
    async () => {
      const original = await bind("原周报");
      assert.equal(await dispatchFridayReport(), null);
      const { jobId } = await run("ai", 1);
      const d = await draft(1);
      assert.equal(d.input.weekKind, "gap");
      assert.equal(d.input.start, "2027-01-04T09:00:00+08:00");
      assert.equal(d.input.logSnapshotId, null);
      assert.equal(d.input.modelId, original.modelId);
      await query(
        "UPDATE jobs SET status='failed',error='模拟模型失败' WHERE id=$1",
        [jobId],
      );
      const newer = await bind("后续周报");
      assert.equal(
        (await request("admin/jobs/" + jobId + "/retry", {})).status,
        409,
      );
      assert.equal(
        (
          await request(
            "admin/friday-schedule/" + d.sync_run_id + "/generate",
            { weekVersionId: d.week_version_id },
          )
        ).status,
        409,
      );
      const results = await Promise.all(
        [1, 2].map(() => request(tasks + "/retry", { sourceKey: key, jobId })),
      );
      assert.deepEqual(results.map((r) => r.status).sort(), [202, 409]);
      assert.deepEqual((await draft(1)).input, d.input);
      assert.equal((await ok(tasks)).history[0].before.error, "模拟模型失败");
      const report = await generated(1),
        edit = randomUUID();
      await query(
        `INSERT INTO reports(id,snapshot_id,week_version_id,data) VALUES($1,$2,$3,'{"text":"人工编辑"}')`,
        [edit, d.snapshot_id, d.week_version_id],
      );
      await query(
        `INSERT INTO report_focus_edits(id,before_report_id,after_report_id,admin_id,changes,original_report_id,revision_number)
      VALUES($1,$2,$3,$4,'{}',$2,1)`,
        [randomUUID(), report, edit, actor],
      );
      const { data } = (
        await query("SELECT data FROM snapshots WHERE id=$1", [
          d.capture_snapshot_id,
        ])
      )[0];
      data.graph.snapshot.readStartedAt =
        data.extractedAt =
        data.graph.snapshot.extractedAt =
          new Date(at(1) - hour).toISOString();
      await transaction((c) => writeSnapshot(c, randomUUID(), data, configId));
      await run("weekly", 1);
      assert.deepEqual(await worker("offline"), []);
      assert.equal((await slot(1)).kind, "delayed");
      const improved = await draft(1);
      assert.equal(improved.previous_report_id, edit);
      assert.equal(
        (
          await request("admin/reports/" + edit + "/revisions", {
            baseId: edit,
            previewToken: "superseded",
          })
        ).status,
        409,
      );
      assert.equal(improved.model_id, original.modelId);
      assert.notEqual(improved.week_version_id, d.week_version_id);
      assert.equal(
        (
          await query(
            "SELECT FROM friday_drafts WHERE sync_run_id=$1 AND NOT superseded",
            [d.sync_run_id],
          )
        ).length,
        1,
      );
      assert.equal(
        (await query("SELECT data FROM reports WHERE id=$1", [edit]))[0].data
          .text,
        "人工编辑",
      );
      await configure("ai", true);
      await Promise.all([
        dispatchFridayReport(),
        dispatchFridayReport(),
        dispatchFridayReport(),
      ]);
      const first = await draft(0),
        second = await draft(1);
      assert.equal(first.input.transition, true);
      assert.equal(first.input.durationMinutes, 74 * 60);
      assert.notEqual(first.input.snapshotId, first.input.captureSnapshotId);
      assert.equal(first.input.modelId, newer.modelId);
      assert.equal(second.input.previousReportId, edit);
      assert.equal(second.input.workflowId, original.workflowId);
      assert.equal(await dispatchFridayReport(), null);
      await configure("ai", false);
      await generated(0);
      const replacement = await generated(1);
      assert.deepEqual(
        await query(
          "SELECT id FROM report_review_state WHERE id=ANY($1::uuid[]) AND review_status='pending'",
          [[edit, report, replacement]],
        ),
        [{ id: replacement }],
      );
      assert.deepEqual(await query("SELECT FROM publications"), []);
      assert.doesNotMatch(
        JSON.stringify(await ok(tasks)),
        /encryptedKey|test-only|systemPrompt/,
      );
    },
  );
  await t.test(
    "W07 / W17 · 日周同刻和双向相邻一分钟，断网重试和入库后恢复",
    async () => {
      for (const [i, time, offset] of [
        [2, "09:00", 0],
        [3, "08:59", -1],
        [4, "09:01", 1],
      ] as const) {
        set(at(i) - 2 * minute);
        await configure("daily", true, time);
        if (offset) {
          set(at(i) + Math.min(0, offset) * minute);
          assert.equal(await dispatchScheduledSync(), null);
          assert.equal(await dispatchFridaySync(), null);
        }
        set(at(i) + Math.max(0, offset) * minute);
        const ids = await Promise.all([
          dispatchScheduledSync(),
          dispatchFridaySync(),
          dispatchFridaySync(),
        ]);
        assert.equal(ids.filter(Boolean).length, 1);
        const id = ids.find(Boolean);
        assert.equal(
          (await query("SELECT FROM sync_runs WHERE job_id=$1", [id])).length,
          2,
        );
        if (i === 2)
          await query(
            "ALTER TABLE sync_runs ADD CONSTRAINT fail_task_binding CHECK(week_version_id IS NULL) NOT VALID",
          );
        const calls = await worker(i === 3 ? "offline" : "ok");
        assert.equal(records(calls), i === 3 ? 0 : 4);
        if (i !== 4) {
          const failed = await slot(i);
          assert.equal(failed.status, "failed");
          assert.equal(failed.week_version_id, null);
          assert.equal(await draft(i), undefined);
          assert.match(failed.error, i === 2 ? /fail_task_binding/ : /断网/);
          if (i === 2) {
            assert.ok(failed.snapshot_id);
            await query(
              "ALTER TABLE sync_runs DROP CONSTRAINT fail_task_binding",
            );
          }
          const resumed = await retry(failed.job_id);
          assert.notEqual(resumed.jobId, failed.job_id);
          const recovered = await worker(i === 2 ? "offline" : "ok");
          if (i === 2) assert.deepEqual(recovered, []);
          else assert.equal(records(recovered), 4);
        }
        const done = await slot(i);
        assert.equal(done.kind, "regular", done.error);
        assert.equal(
          (
            await query("SELECT FROM sync_runs WHERE snapshot_id=$1", [
              done.snapshot_id,
            ])
          ).length,
          2,
        );
        assert.equal(
          (
            await query("SELECT FROM okr_week_versions WHERE period_end=$1", [
              new Date(at(i)),
            ])
          ).length,
          1,
        );
        const captures = (
          (await ok("admin/snapshots")) as { id: string; weeks: unknown }[]
        ).filter((s) => s.id === done.snapshot_id);
        assert.equal(captures.length, 1);
        assert.equal(captures[0].weeks, null, "新规则的统计期不进入旧版试跑");
        await configure("daily", false);
      }
    },
  );
  await t.test(
    "W07 / W17 · 共用任务中断或失败跨日，只继续尚未完成的周采集",
    async () => {
      for (const i of [5, 6]) {
        set(at(i) - 2 * minute);
        await configure("daily", true, "09:00");
        set(at(i));
        const job = await dispatchFridaySync();
        assert.ok(job);
        await configure("daily", false);
        if (i === 5)
          await query("UPDATE jobs SET status='running' WHERE id=$1", [job]);
        else await worker("offline");
        set(at(i) + 25 * hour);
        if (i === 5) {
          assert.equal(await dispatchFridaySync(), null);
          assert.equal(
            (
              await query(
                "SELECT FROM sync_runs WHERE job_id=$1 AND missed_at IS NULL",
                [job],
              )
            ).length,
            2,
          );
          await query("UPDATE jobs SET status='interrupted' WHERE id=$1", [
            job,
          ]);
          assert.ok(await dispatchFridaySync());
        } else {
          await configure("weekly", false);
          assert.equal(await dispatchFridaySync(undefined, true), null);
          await configure("weekly", true);
          const attempts = await Promise.all([
            dispatchFridaySync(undefined, true),
            dispatchFridaySync(undefined, true),
          ]);
          assert.equal(attempts.filter(Boolean).length, 1);
          await worker("offline");
          assert.equal(await dispatchFridaySync(undefined, true), null);
          const failed = await slot(i);
          assert.equal(failed.status, "failed");
          assert.equal(
            (
              await query(
                "SELECT FROM jobs WHERE status='failed' AND input->>'syncRunId'=$1",
                [failed.id],
              )
            ).length,
            2,
          );
          await retry(failed.job_id);
        }
        const [day] = await query(
          "SELECT missed_reason FROM sync_runs WHERE job_id=$1 AND purpose='daily'",
          [job],
        );
        assert.equal(day.missed_reason, "expired");
        assert.notEqual((await slot(i)).job_id, job);
        assert.equal(records(await worker()), 4);
        const done = await slot(i);
        assert.equal(done.status, "succeeded", done.error);
        assert.equal(done.capture_timing, "delayed");
      }
    },
  );
  await t.test(
    "W13 / W19 / W21 · 停用两期，重启提示，停用中手动执行与发布后拦截",
    async () => {
      await configure("weekly", false);
      set(at(8) + 2 * hour);
      const disabled = async () =>
        (await ok(tasks)).runs.filter(
          (r: { status: string; missedReason: string }) =>
            r.status === "missed" && r.missedReason === "disabled",
        );
      assert.equal((await disabled()).length, 2);
      await configure("weekly", true);
      assert.equal((await disabled()).length, 2);
      assert.equal(await dispatchFridaySync(), null);
      await configure("weekly", false);
      const body = { sourceKey: key, task: "weekly", cutoffDate: cutoff(8) };
      const responses = await Promise.all(
        [1, 2, 3].map(() => request(tasks + "/run", body)),
      );
      assert.deepEqual(responses.map((r) => r.status).sort(), [202, 409, 409]);
      const immediate = await run("daily");
      assert.equal(immediate.jobId, null);
      assert.equal(records(await worker()), 8);
      assert.equal((await slot(8)).kind, "gap");
      assert.equal((await disabled()).length, 1);
      assert.equal((await ok(tasks)).daily.enabled, false);
      assert.equal((await ok(tasks)).weekly.enabled, false);
      await run("ai", 8);
      const report = await generated(8);
      const v = (await slot(8)).week_version_id;
      await query(
        `INSERT INTO publications(id,report_id,admin_id,reviewer_id,created_at,reviewed_at,week_version_id,publication_order,preview_hash)
       VALUES($1,$2,$3,$3,$4,$4,$5,1,'reviewed')`,
        [randomUUID(), report, actor, new Date(), v],
      );
      assert.equal((await request(tasks + "/run", body)).status, 409);
      assert.equal(
        (
          await request(tasks + "/retry", {
            sourceKey: key,
            jobId: (await slot(8)).job_id,
          })
        ).status,
        409,
      );
      assert.equal((await slot(8)).week_version_id, v);
      await configure("weekly", true);
      const { manageWeekTask } = await import("../lib/week-tasks");
      await assert.rejects(
        manageWeekTask(
          "settings",
          { sourceKey: key, task: "weekly", enabled: false },
          { id: randomUUID(), username: "unknown" },
        ),
        { code: "23503" },
      );
      assert.equal((await ok(tasks)).weekly.enabled, true);
    },
  );
  await t.test(
    "W09 / W17 · 最多自动恢复最近 52 期，过早的僵死队列改为按期手动",
    async () => {
      set(at(9));
      const stale = await dispatchFridaySync();
      await query("UPDATE jobs SET status='running' WHERE id=$1", [stale]);
      set(at(62) + 2 * hour);
      assert.equal(await dispatchFridaySync(), null);
      await query("UPDATE jobs SET status='interrupted' WHERE id=$1", [stale]);
      const automatic = await dispatchFridaySync();
      assert.equal((await slot(9)).missed_reason, "limit");
      assert.equal((await slot(10)).missed_reason, "limit");
      assert.equal((await slot(11)).job_id, automatic);
      assert.equal(
        (
          await query(
            `SELECT FROM sync_runs WHERE purpose='friday' AND scheduled_at>=$1 AND missed_at IS NULL`,
            [new Date(at(9))],
          )
        ).length,
        52,
      );
      const manual = await run("weekly", 9);
      assert.equal(manual.jobId, null);
      await query("UPDATE jobs SET status='failed' WHERE id=$1", [automatic]);
      const id = await dispatchFridaySync();
      assert.ok(id);
      assert.equal((await slot(9)).job_id, id);
      assert.equal((await slot(9)).missed_at, null);
      assert.equal((await slot(9)).missed_reason, "limit");
      assert.equal((await slot(10)).job_id, null);
    },
  );
});
