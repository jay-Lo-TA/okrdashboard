import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { normalize, sourceKey, type RecordRow } from "../lib/feishu";
import { applyMigrations } from "../lib/migrations";
import { fridayRuleVersion } from "../lib/okr-coverage";
import { writeSnapshot } from "../lib/okr-snapshot";
import { digest, encrypt } from "../lib/security";
import type { Report } from "../lib/types";
import { defaultSystemInstruction } from "../lib/system-instruction";
import { renderReport } from "../lib/render";
import { weeklySnapshot, weeklySource } from "./database-fixtures";

const friday = { weekday: 5, time: "07:00" };
const monday = { weekday: 1, time: "09:00" };
const t0 = "2027-01-01T07:00:00+08:00";
const short = "2027-01-04T09:00:00+08:00";
const long = "2027-01-11T09:00:00+08:00";
const oldEnd = "2026-12-25T07:00:00+08:00";
const base = "admin/week-rules";

test("统计周日历与配置", async (t) => {
  const db = await PGlite.create();
  await db.transaction(applyMigrations);
  const server = new PGLiteSocketServer({ db, port: 0, maxConnections: 10 });
  await server.start();
  const origin = "http://localhost:3000";
  process.env.OKR_PGLITE = "1";
  process.env.APP_ORIGIN = origin;
  process.env.DATABASE_URL = `postgres://postgres:postgres@${server.getServerConn()}/postgres`;
  const { pool, query, transaction } = await import("../lib/db");
  t.after(async () => {
    await pool.end();
    await server.stop();
    await db.close();
  });
  const { handle } = await import("../lib/api");
  const { readWeekCalendar } = await import("../lib/week-calendar");
  const calendar = (key: string) =>
    transaction((c) => readWeekCalendar(c, key));
  const token = { admin: randomUUID(), member: randomUUID() };
  const actorId = randomUUID();
  for (const [role, value] of Object.entries(token)) {
    const id = role === "admin" ? actorId : randomUUID();
    await query(
      "INSERT INTO admins(id,username,role,password_hash) VALUES($1,$2,$2,'test')",
      [id, role],
    );
    await query("INSERT INTO sessions VALUES ($1,$2,'infinity')", [
      digest(value),
      id,
    ]);
  }
  const request = (
    path: string,
    body?: unknown,
    session: string = token.admin,
  ) =>
    handle(
      new Request(origin + "/api/" + path, {
        method: body ? "POST" : "GET",
        headers: { origin, cookie: "okr_session=" + session },
        body: body ? JSON.stringify(body) : undefined,
      }),
      path.split("/"),
    );
  const ok = async (path: string, body?: unknown) => {
    const response = await request(path, body);
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  };
  const preview = (input: unknown) => ok(base + "/preview", input);
  const source = async (name: string) => {
    const config = randomUUID(),
      snapshot = randomUUID(),
      key = sourceKey(weeklySource, name);
    await transaction(async (c) => {
      await c.query(
        "INSERT INTO configurations SELECT $1,'source',$2,coalesce(max(version),0)+1,'{}' FROM configurations",
        [config, name],
      );
      await writeSnapshot(
        c,
        snapshot,
        { ...weeklySnapshot(1), sourceKey: key },
        config,
      );
      await c.query("UPDATE app_state SET snapshot_id=$1", [snapshot]);
    });
    return { config, key };
  };
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-12-28T10:00:00+08:00"),
  });
  await t.test("W21 · 管理员检查、来源隔离和严格输入校验", async () => {
    assert.equal((await ok(base)).sourceKey, null);
    const { key } = await source("first");
    assert.equal((await calendar(key)).at(new Date()), null);
    const input = { sourceKey: key, baseVersion: null, ...friday };
    for (const [path, body] of [
      [base, undefined],
      [base, input],
      [base + "/preview", input],
    ] as const) {
      assert.equal((await request(path, body, token.member)).status, 403);
      assert.equal((await request(path, body, "")).status, 401);
    }
    for (const invalid of [
      ...["24:00", "9:30", "09:60", "09:00 ", "09:00:00", "10:00\n"].map(
        (time) => ({ time }),
      ),
      { weekday: -1 },
      { weekday: 7 },
      { weekday: 1.5 },
      { statuses: [] },
      { statuses: [" "] },
      { actorId },
    ])
      assert.equal(
        (await request(base + "/preview", { ...input, ...invalid })).status,
        400,
      );
    assert.equal(
      (
        await request(base + "/preview", {
          ...input,
          sourceKey: sourceKey(weeklySource, "other"),
        })
      ).status,
      409,
    );
    assert.deepEqual((await ok(base)).history, []);
  });
  await t.test(
    "进度查询按当前看板原始日期归期，草稿固定查询时的快照与区间",
    async () => {
      const { key } = await source("progress");
      const path = "admin/instructions/coverage";
      const current = { progressWeek: "currentWeek" };
      const previous = { progressWeek: "previousWeek" };
      assert.equal((await request(path, current)).status, 409);
      const raw = weeklySnapshot(1).raw as Record<string, RecordRow[]>;
      function log(id: string, date: string, kr = "A", body = id) {
        return {
          record_id: id,
          created_time: Date.parse("2026-12-28T08:00:00+08:00"),
          fields: {
            date: date ? Date.parse(date + "+08:00") : null,
            krIds: [kr],
            body,
          },
        };
      }
      raw.logs = [
        log("midnight", "2026-12-25T00:00:00"),
        log("backfill", "2026-12-25T06:59:59", "B"),
        log("start", "2026-12-25T07:00:00"),
        log("before", "2027-01-01T06:59:59", "C"),
        log("end", "2027-01-01T07:00:00", "B"),
        log("empty", "", "B"),
        log("blank", "2026-12-28T09:00:00", "B", "  "),
        log("closed", "2026-12-28T09:00:00", "X"),
      ];
      const snapshotId = randomUUID();
      await transaction(async (c) => {
        const old = [...raw.logs, log("removed", "2026-12-28T10:00:00", "B")];
        for (const [id, source, logs] of [
          [randomUUID(), key, old],
          [snapshotId, key, raw.logs],
          [randomUUID(), sourceKey(weeklySource, "other-progress"), old],
        ] as const) {
          const snapshot = normalize(weeklySource, { ...raw, logs }, {});
          snapshot.sourceKey = source;
          await writeSnapshot(c, id, snapshot);
        }
        await c.query("UPDATE app_state SET snapshot_id=$1", [snapshotId]);
      });
      await query(
        `INSERT INTO okr_week_rules VALUES
      ($1,1,'progress-friday',5,'07:00','"all"','v1','v1',$2,$3,NULL),
      ($1,2,'progress-monday',1,'09:00','"all"','v1','v1',$4,$5,NULL)`,
        [key, "2026-12-18T07:00:00+08:00", oldEnd, t0, short],
      );
      const periods = await ok("admin/instructions/progress-weeks");
      const { data } = await ok(path, current);
      assert.equal(data.refreshInMs, Date.parse(t0) - Date.now());
      assert.deepEqual(periods.currentWeek, { start: oldEnd, end: t0 });
      assert.deepEqual(
        [data.start, data.end, data.snapshotId, data.progressWeek],
        [oldEnd, t0, snapshotId, "currentWeek"],
      );
      assert.deepEqual(data.stats, {
        total: 3,
        filled: 2,
        missing: 1,
        rate: 66.7,
        logCount: 2,
      });
      const prior = (await ok(path, previous)).data;
      assert.deepEqual(
        [prior.start, prior.end, prior.stats.logCount],
        ["2026-12-18T07:00:00+08:00", oldEnd, 2],
      );
      const days = (await ok(path, { period: "last7days" })).data;
      assert.deepEqual(
        [days.start, days.end, days.stats.logCount],
        ["2026-12-22", "2026-12-28", 3],
      );
      const natural = (await ok(path, { period: "currentWeek" })).data;
      assert.deepEqual(
        [natural.start, natural.end],
        ["2026-12-28", "2027-01-03"],
      );
      const now = Date.now();
      t.mock.timers.setTime(Date.parse(oldEnd) - 1);
      assert.equal((await request(path, previous)).status, 409);
      t.mock.timers.setTime(Date.parse(t0));
      assert.deepEqual(
        (await ok("admin/instructions/progress-weeks")).currentWeek,
        { start: t0, end: short },
      );
      assert.equal((await ok(path, current)).data.stats.logCount, 1);
      t.mock.timers.setTime(Date.parse(short));
      const transition = (await ok(path, previous)).data;
      assert.deepEqual(
        [transition.start, transition.end, transition.stats.logCount],
        [t0, short, 1],
      );
      t.mock.timers.setTime(now);
      await source("other-progress");
      assert.equal((await request(path, current)).status, 409);
      const modelId = randomUUID(),
        workflowId = randomUUID();
      process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
      const model = {
        name: "test",
        model: "test",
        baseUrl: "https://weekly.invalid/v1",
        encryptedKey: encrypt("mock"),
      };
      await query(
        "INSERT INTO configurations VALUES ($1,'model','test',1,$3), ($2,'workflow','test',1,$4)",
        [modelId, workflowId, model, defaultSystemInstruction],
      );
      const form = {
        mode: "report",
        requestId: randomUUID(),
        modelId,
        workflowId,
        ...current,
        snapshotId,
        start: data.start,
        end: data.end,
        statuses: data.statuses,
      };
      assert.equal(
        (
          await request("admin/manual-runs", {
            ...form,
            start: "2026-12-25",
            end: "2027-01-01",
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await request("admin/manual-runs", {
            ...form,
            end: "2027-01-01T00:00:00+08:00",
          })
        ).status,
        409,
      );
      const queued = await request("admin/manual-runs", form);
      assert.equal(queued.status, 202);
      const child = fork("tests/weekly-worker.ts", [], {
        execArgv: ["--import", "tsx"],
        env: {
          ...process.env,
          OKR_TEST_SYNC_NOW: short,
          OKR_TEST_SYNC_MODE: "offline",
          OKR_TEST_DRAFT_ROWS: "{}",
        },
      });
      const exit = once(child, "exit");
      let reportId: string | undefined;
      try {
        for (let i = 0; i < 250 && child.exitCode === null; i++) {
          const job = await ok("admin/jobs/" + form.requestId);
          assert.notEqual(job.status, "failed", job.error);
          reportId = job.output?.reportId;
          if (reportId) break;
          await wait(40);
        }
        assert.ok(reportId);
      } finally {
        child.kill("SIGTERM");
        await exit;
      }
      const { data: report, page } = await ok("admin/reports/" + reportId);
      const { run, entries }: Report = report;
      assert.deepEqual(
        entries.flatMap((e) => e.logs.map((l) => l.recordId)).sort(),
        ["before", "start"],
      );
      assert.deepEqual(
        [run.start, run.end, run.snapshotId],
        [oldEnd, t0, snapshotId],
      );
      assert.deepEqual(report.stats, data.stats);
      assert.equal(report.run.weekVersionId, undefined);
      const preview = renderReport(report, false, page);
      assert.match(preview, /2026-12-25 07:00（含）/);
      assert.match(preview, /2027-01-01 07:00（不含）/);
      assert.doesNotMatch(preview, /含首尾日期/);
    },
  );
  await t.test(
    "W02 / W06 · 截止整点首次启用，零点过渡中只改应填状态保留原选择",
    async () => {
      const { key } = await source("midnight");
      const initial = {
        sourceKey: key,
        baseVersion: null,
        weekday: 1,
        time: "10:00",
      };
      const first = await preview(initial);
      assert.equal(Date.parse(first.effectiveAt), Date.now());
      assert.equal(first.defaultCutoff, "2027-01-04T10:00:00+08:00");
      const { rule } = await ok(base, {
        ...initial,
        effectiveAt: first.effectiveAt,
        firstCutoff: first.defaultCutoff,
      });
      const sunday = {
        sourceKey: key,
        baseVersion: rule.ruleVersion,
        weekday: 0,
        time: "00:00",
      };
      const plan = await preview(sunday);
      const early = plan.candidates[0].firstCutoff;
      assert.equal(early, "2027-01-10T00:00:00+08:00");
      const scheduled = await ok(base, {
        ...sunday,
        effectiveAt: plan.effectiveAt,
        firstCutoff: early,
      });
      const change = {
        ...sunday,
        baseVersion: scheduled.rule.ruleVersion,
        statuses: "all",
      };
      const onlyStatus = await preview(change);
      assert.equal(onlyStatus.defaultCutoff, early);
      assert.equal(onlyStatus.candidates.length, 1);
      const updated = await ok(base, {
        ...change,
        effectiveAt: plan.effectiveAt,
        firstCutoff: early,
      });
      const cal = await calendar(key);
      const transition = cal.byCutoff("2027-01-10")!;
      assert.deepEqual((await ok(base)).latest, updated.rule);
      assert.equal(transition.ruleNumber, 3);
      assert.equal(transition.statuses, "all");
      assert.equal(transition.end, early);
      assert.deepEqual(cal.previous(transition)?.statuses, ["进行中"]);
      assert.equal(cal.at(Date.parse(early))?.cutoffDate, "2027-01-17");
      assert.equal(cal.byCutoff("2027-02-29"), null);
    },
  );
  await t.test(
    "W02 / W06 · 首期、两端边界和长短过渡，时区不依赖宿主",
    async () => {
      for (const firstCutoff of [short, long]) {
        const { key } = await source(firstCutoff);
        const input = { sourceKey: key, baseVersion: null, ...friday };
        const first = await preview(input);
        assert.equal(first.effectiveAt, oldEnd);
        assert.equal(first.defaultCutoff, t0);
        assert.equal(first.candidates.length, 1);
        assert.equal(first.candidates[0].transition, false);
        const { rule } = await ok(base, {
          ...input,
          effectiveAt: oldEnd,
          firstCutoff: t0,
        });
        assert.equal(rule.ruleNumber, 1);
        const update = { ...input, ...monday, baseVersion: rule.ruleVersion };
        const plan = await preview(update);
        assert.equal(plan.effectiveAt, t0);
        assert.equal(plan.defaultCutoff, long);
        assert.deepEqual(
          plan.candidates.map(
            (x: { firstCutoff: string; durationMinutes: number }) => [
              x.firstCutoff,
              x.durationMinutes,
            ],
          ),
          [
            [short, 74 * 60],
            [long, 242 * 60],
          ],
        );
        const saved = await ok(base, {
          ...update,
          effectiveAt: t0,
          firstCutoff,
        });
        const cal = await calendar(key);
        const current = cal.at(new Date())!;
        assert.equal(current.ruleVersion, rule.ruleVersion);
        assert.equal(current.start, oldEnd);
        assert.equal(current.end, t0);
        assert.equal(cal.previous(current), null);
        assert.equal(cal.latestClosed(new Date()), null);
        const transition = cal.next(current)!;
        assert.equal(transition.ruleVersion, saved.rule.ruleVersion);
        assert.equal(transition.start, t0);
        assert.equal(transition.end, firstCutoff);
        assert.equal(transition.transition, true);
        const next = cal.next(transition)!;
        assert.equal(next.transition, false);
        assert.equal(next.durationMinutes, 7 * 1440);
        assert.equal(next.start, transition.end);
        for (const p of [current, transition, next]) {
          assert.deepEqual(cal.byCutoff(p.cutoffDate), p);
          assert.deepEqual(cal.at(Date.parse(p.start) - 1000), cal.previous(p));
          assert.deepEqual(cal.at(Date.parse(p.start)), p);
          assert.deepEqual(cal.at(Date.parse(p.end) - 1), p);
          assert.deepEqual(cal.at(Date.parse(p.end)), cal.next(p));
          assert.deepEqual(cal.latestClosed(new Date(p.end)), p);
        }
        assert.equal(cal.byCutoff("2027-01-02"), null);
        assert.deepEqual(cal.axis(next, 52), [current, transition, next]);
        assert.equal(cal.axis(cal.at(new Date("2029-08-20"))!, 60).length, 60);
        const state = await ok(base);
        assert.equal(state.history.length, 2);
        assert.equal(state.history[0].actorId, actorId);
        assert.equal(state.history[0].actorName, "admin");
        assert.equal(state.history[0].before.ruleVersion, rule.ruleVersion);
        assert.equal(state.history[0].after.firstCutoff, firstCutoff);
        assert.equal(Date.parse(state.history[0].at), Date.now());
      }
    },
  );
  await t.test(
    "W06 / W17 · 同一生效点多次保存、最短 24 小时、幂等、并发和事务回滚",
    async () => {
      const { key } = await source("revision");
      const input = {
        sourceKey: key,
        baseVersion: null,
        ...friday,
        effectiveAt: oldEnd,
        firstCutoff: t0,
      };
      const both = await Promise.all([
        request(base, input),
        request(base, input),
      ]);
      assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
      const state = await ok(base);
      const common = {
        sourceKey: key,
        baseVersion: state.baseVersion,
        weekday: 6,
      };
      const early = { ...common, time: "06:59" };
      assert.deepEqual(
        (await preview(early)).candidates.map(
          (c: { firstCutoff: string }) => c.firstCutoff,
        ),
        ["2027-01-09T06:59:00+08:00"],
      );
      assert.equal(
        (
          await request(base, {
            ...early,
            effectiveAt: t0,
            firstCutoff: "2027-01-02T06:59:00+08:00",
          })
        ).status,
        400,
      );
      const exact = { ...common, time: "07:00" };
      const plan = await preview(exact);
      assert.equal(plan.candidates[0].durationMinutes, 1440);
      const saved = await ok(base, {
        ...exact,
        effectiveAt: t0,
        firstCutoff: plan.defaultCutoff,
      });
      const change = {
        ...common,
        ...monday,
        baseVersion: saved.rule.ruleVersion,
        effectiveAt: t0,
        firstCutoff: long,
      };
      const replacement = await ok(base, change);
      const same = await ok(base, {
        ...change,
        baseVersion: replacement.rule.ruleVersion,
        statuses: ["进行中", "进行中"],
      });
      assert.equal(same.changed, false);
      const cal = await calendar(key);
      assert.equal(cal.at(new Date(t0))?.end, long);
      assert.equal(cal.at(new Date(long))?.ruleNumber, 3);
      assert.equal((await ok(base)).history.length, 3);
      await assert.rejects(query("UPDATE okr_week_rules SET weekday=0"));
      await assert.rejects(query("DELETE FROM okr_week_audit"));
      const { saveWeekRule } = await import("../lib/week-rules");
      const status = {
        ...change,
        baseVersion: replacement.rule.ruleVersion,
        statuses: ["待开始", "进行中"],
      };
      const pending = await preview({
        sourceKey: key,
        baseVersion: status.baseVersion,
        ...monday,
        statuses: status.statuses,
      });
      await assert.rejects(
        saveWeekRule(
          { ...status, firstCutoff: pending.defaultCutoff },
          { id: randomUUID(), username: "ghost" },
        ),
        /foreign key/i,
      );
      assert.equal((await calendar(key)).rules.length, 3);
      assert.equal((await ok(base)).history.length, 3);
    },
  );
  await t.test(
    "W15 · 无旧任务也可查真实旧档，首期不得覆盖已冻结旧期",
    async () => {
      const { key } = await source("archived");
      await query(
        `INSERT INTO okr_week_versions(source_key,period_start,period_end,rule_version,statuses,kind,gaps)
      VALUES($1,$2::timestamptz-interval '168 hours',$2,$3,'["进行中"]','gap','[{"reason":"缺口"}]')`,
        [key, oldEnd, fridayRuleVersion],
      );
      const input = {
        sourceKey: key,
        baseVersion: null,
        weekday: 2,
        time: "10:00",
      };
      const plan = await preview(input);
      assert.equal(plan.effectiveAt, oldEnd);
      await ok(base, {
        ...input,
        effectiveAt: oldEnd,
        firstCutoff: plan.defaultCutoff,
      });
      const cal = await calendar(key);
      assert.equal(
        cal.previous(cal.at(new Date())!)?.ruleVersion,
        fridayRuleVersion,
      );
      assert.equal(cal.byCutoff("2026-12-25")?.end, oldEnd);

      const archived = await source("separate-archive");
      await query(
        `INSERT INTO okr_week_versions(source_key,period_start,period_end,rule_version,statuses,kind,gaps)
         SELECT $1,period_start-interval '168 hours',period_start,rule_version,statuses,kind,gaps
           FROM okr_week_versions WHERE source_key=$2`,
        [archived.key, key],
      );
      await ok(base, {
        sourceKey: archived.key,
        baseVersion: null,
        ...friday,
        effectiveAt: oldEnd,
        firstCutoff: t0,
      });
      const distinct = await calendar(archived.key);
      assert.equal(distinct.at(Date.parse("2026-12-24T12:00:00+08:00")), null);
      const history = distinct.latestClosed(Date.now())!;
      assert.equal(history.cutoffDate, "2026-12-18");
      assert.deepEqual(distinct.next(history), distinct.at(Date.now()));
    },
  );
  await t.test(
    "W15 / W17 · 旧计划、旧队列及日报不动，过期预览拒绝，过渡期内改回原规则",
    async () => {
      const { key, config } = await source("legacy");
      await query("INSERT INTO sync_schedule VALUES ('friday',$1,$2,$3)", [
        key,
        config,
        t0,
      ]);
      await query(
        "INSERT INTO sync_runs(purpose,source_key,config_id,scheduled_at) VALUES('friday',$1,$2,$3)",
        [key, config, oldEnd],
      );
      const queue = await query("SELECT * FROM sync_runs");
      await source("different-snapshot");
      assert.equal((await ok(base)).sourceKey, key);
      const input = { sourceKey: key, baseVersion: null, ...monday };
      const plan = await preview(input);
      assert.equal(plan.current.ruleVersion, fridayRuleVersion);
      assert.equal(plan.effectiveAt, t0);
      const legacy = await preview({ ...input, ...friday });
      assert.equal(legacy.candidates.length, 1);
      assert.equal(legacy.candidates[0].transition, false);
      const saved = await ok(base, {
        ...input,
        effectiveAt: t0,
        firstCutoff: long,
      });
      assert.deepEqual(await query("SELECT * FROM sync_runs"), queue);
      assert.deepEqual(await query("SELECT next_run_at FROM sync_schedule"), [
        { next_run_at: new Date(t0) },
      ]);
      assert.deepEqual(await query("SELECT * FROM report_schedule"), []);
      const back = { ...input, ...friday, baseVersion: saved.rule.ruleVersion };
      const stale = await preview(back);
      await query("UPDATE sync_schedule SET next_run_at=NULL");
      t.mock.timers.setTime(Date.parse(t0));
      assert.equal(
        (
          await request(base, {
            ...back,
            effectiveAt: stale.effectiveAt,
            firstCutoff: stale.defaultCutoff,
          })
        ).status,
        409,
      );
      const again = await preview(back);
      assert.equal(again.current.transition, true);
      assert.equal(again.effectiveAt, long);
      const selected = again.candidates[0].firstCutoff;
      await ok(base, { ...back, effectiveAt: long, firstCutoff: selected });
      const cal = await calendar(key);
      assert.deepEqual(
        cal
          .axis(cal.at(Date.parse(selected))!, 4)
          .map((p) => [p.cutoffDate, p.ruleNumber, p.transition]),
        [
          ["2027-01-01", 0, false],
          ["2027-01-11", 1, true],
          ["2027-01-15", 2, true],
          ["2027-01-22", 2, false],
        ],
      );
      assert.equal(cal.byCutoff("2027-01-08"), null);
      assert.equal(
        (await ok(base)).history[1].before.ruleVersion,
        fridayRuleVersion,
      );
    },
  );
});
