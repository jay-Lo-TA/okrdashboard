import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { normalize, sourceKey, type RecordRow } from "../lib/feishu";
import { applyMigrations } from "../lib/migrations";
import { writeSnapshot } from "../lib/okr-snapshot";
import { archiveWeek, correctWeek } from "../lib/okr-week";
import { digest } from "../lib/security";
import { queryWeekDetails, queryWeeks } from "../lib/week-query";
import {
  expectedCoverage,
  fridayPeriods,
  weeklySnapshot,
  weeklySource,
} from "./database-fixtures";

const { first, second, newYear } = fridayPeriods;
const weekMs = 168 * 3600000;
const now = new Date("2027-01-01T09:00:00+08:00");
const cutoff = (i: number) =>
  new Date(Date.UTC(2027, 0, 1) - i * weekMs).toISOString().slice(0, 10);
const source = structuredClone(weeklySource);
source.tables.logs.fields.filledAt = {
  id: "filledAt",
  type: 5,
  verifiedFirstFill: true,
};
const key = sourceKey(source, "team");
type Reference = {
  cutoffDate: string;
  reportId: string;
  weekVersionId: string;
};

test("D13 · 已授权周、历史归属、稳定分页与逐条证据", async (t) => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await db.transaction(applyMigrations);
  await db.exec("SET TIME ZONE 'America/New_York'");
  const admin = randomUUID(),
    member = randomUUID(),
    configId = randomUUID();
  await db.query(
    "INSERT INTO configurations(id,kind,name,version,data) VALUES ($1,'source','模拟',1,'{}')",
    [configId],
  );
  for (const id of [admin, member]) {
    await db.query(
      "INSERT INTO admins(id,username,password_hash,role) VALUES ($1,$2,'unused',$3)",
      [id, id, id === member ? "member" : "admin"],
    );
    await db.query("INSERT INTO sessions VALUES ($1,$2,'infinity')", [
      digest(id),
      id,
    ]);
  }
  let order = 0;
  async function draft(weekVersionId: string, cutoffDate: string) {
    const reportId = randomUUID();
    await db.query(
      "INSERT INTO reports(id,snapshot_id,week_version_id,data) SELECT $1,due_snapshot_id,id,'{}' FROM okr_week_versions WHERE id=$2",
      [reportId, weekVersionId],
    );
    return { cutoffDate, reportId, weekVersionId };
  }
  async function publish(ref: Reference, time = "08:00:00") {
    await db.query(
      `INSERT INTO publications(id,report_id,admin_id,reviewer_id,created_at,reviewed_at,week_version_id,publication_order,preview_hash)
       VALUES ($1,$2,$3,$3,$4,$4,$5,$6,'mock')`,
      [
        randomUUID(),
        ref.reportId,
        admin,
        ref.cutoffDate + "T" + time + "+08:00",
        ref.weekVersionId,
        ++order,
      ],
    );
  }
  const refs: Reference[] = [];
  for (let i = 0; i < 52; i++) {
    const raw = weeklySnapshot(i === 2 ? 2 : 1).raw as Record<
      string,
      RecordRow[]
    >;
    for (const row of raw.logs) {
      row.fields.filledAt =
        Number(row.fields.date) + (i === 2 ? 0 : (3 - i) * weekMs);
      if (i !== 2 && i !== 3) row.record_id += "-" + i;
    }
    if (i === 3) raw.keyResults[0].fields.dept = "研发；测试";
    if (i === 4) raw.logs = [];
    if (i === 5) for (const row of raw.keyResults) row.fields.status = "结束";
    if (i === 6 || i === 8)
      raw.logs = raw.logs.filter((row) => row.record_id.startsWith("start"));
    if (i === 0) {
      raw.keyResults[1].fields.owner = "同名";
      raw.keyResults[1].fields.dept = "";
    }
    const snapshot = normalize(source, raw, {});
    const snapshotId = randomUUID();
    const sourceId = i === 11 ? sourceKey(source, "other") : key;
    snapshot.sourceKey = sourceId;
    snapshot.graph.snapshot.readStartedAt =
      cutoff(i) + (i === 0 ? "T07:02:00" : "T07:00:00") + "+08:00";
    snapshot.graph.snapshot.extractedAt = snapshot.extractedAt =
      cutoff(i) + "T07:05:00.000001+08:00";
    const version = await db.transaction(async (tx) => {
      await writeSnapshot(tx, snapshotId, snapshot, configId);
      return archiveWeek(
        tx,
        {
          sourceKey: sourceId,
          snapshotId,
          cutoffDate: cutoff(i),
          statuses: i === 10 ? ["已结束"] : undefined,
        },
        now,
      );
    });
    assert.equal(version.status, "complete");
    if (i === 12)
      await db.query(
        "UPDATE okr_week_versions SET rule_version='other' WHERE id=$1",
        [version.id],
      );
    const ref = await draft(version.id, cutoff(i));
    refs.push(ref);
    if (i !== 1) await publish(ref);
  }
  const one = refs[3],
    two = refs[2];
  assert.ok(
    (await queryWeeks(db, { count: 52 }, now)).weeks.every(
      (w) => w.status === "unavailable",
    ),
  );
  await db.query(
    "INSERT INTO sync_schedule(purpose,source_key,config_id) VALUES ('friday',$1,$2)",
    [key, configId],
  );

  await t.test(
    "最近 12/52 个截止点保留缺口，按原始比例比较，并列降幅全部保留，单次查询",
    async () => {
      for (const count of [12, 52]) {
        const calls: { sql: string; values?: unknown[] }[] = [];
        const result = await queryWeeks(
          {
            query(sql, values) {
              calls.push({ sql, values });
              return db.query(sql, values);
            },
          },
          { count },
          now,
        );
        assert.equal(calls.length, 1);
        assert.equal(result.weeks.length, count);
        assert.deepEqual(result.largestDrops, [cutoff(8), cutoff(6)]);
        for (const [j, w] of result.weeks.entries()) {
          const i = count - 1 - j;
          assert.equal(w.cutoffDate, cutoff(i));
          assert.equal(w.bounds, "[)");
          assert.equal(Date.parse(w.end) - Date.parse(w.start), weekMs);
          if (j) assert.equal(w.start, result.weeks[j - 1].end);
          if ([1, 10, 11, 12].includes(i)) {
            assert.deepEqual(w, {
              cutoffDate: cutoff(i),
              start: w.start,
              end: w.end,
              bounds: "[)",
              status: "unavailable",
              stats: null,
              change: null,
            });
          }
        }
        assert.deepEqual(
          result.weeks.slice(-10).map((w) => [w.stats?.rate, w.change]),
          [
            [66.7, null],
            [33.3, -33.3],
            [66.7, 33.3],
            [33.3, -33.3],
            [null, null],
            [0, null],
            [66.7, 66.7],
            [100, 33.3],
            [undefined, null],
            [66.7, null],
          ],
        );
        const last = result.weeks.at(-1)!;
        assert.equal(last.status, "published");
        assert.equal(last.start, newYear.start);
        assert.equal(last.kind, "delayed");
        assert.equal(last.observedAt, "2026-12-31T23:05:00.000001Z");
        assert.equal(Date.parse(last.publishedAt), +now - 3600000);
        const [{ sql, values }] = calls;
        const plan = await db.query(
          "EXPLAIN (ANALYZE,FORMAT JSON) " + sql,
          values,
        );
        assert.doesNotMatch(
          JSON.stringify(plan.rows),
          /"Relation Name":"(?:snapshots|okr_logs|okr_week_hits|okr_week_krs)"/,
        );
      }
      const early = new Date(Date.parse(newYear.end) - 1);
      assert.equal(
        (await queryWeeks(db, { count: 1 }, early)).weeks[0].cutoffDate,
        cutoff(1),
      );
      assert.equal(
        (await queryWeeks(db, { count: 1 }, new Date(newYear.end))).weeks[0]
          .cutoffDate,
        cutoff(0),
      );
      for (const at of [
        early,
        new Date(newYear.end),
        new Date("2027-01-01T07:59:59+08:00"),
      ]) {
        const [w] = (
          await queryWeeks(db, { count: 1, cutoffDate: cutoff(0) }, at)
        ).weeks;
        assert.equal(w.status, "unavailable");
        assert.equal(await queryWeekDetails(db, refs[0], at), null);
      }
    },
  );

  const details = async (
    ref: Reference,
    input: Partial<Parameters<typeof queryWeekDetails>[1]> = {},
  ) => {
    const result = await queryWeekDetails(db, { ...ref, ...input }, now);
    assert.ok(result);
    return result;
  };
  await t.test(
    "不同期同名、联合负责人、多部门、未分配、仅名称与空部门均按旧归属复核",
    async () => {
      const a = await details(one, { kind: "owners" });
      assert.equal(a.kind, "owners");
      assert.deepEqual(a.week.stats, expectedCoverage.first.stats);
      assert.deepEqual(a.items.map((o) => o.owner).sort(), [
        "person:p1",
        "person:p2",
        "person:p3",
        "unassigned",
      ]);
      assert.deepEqual(
        a.items
          .filter((o) => o.name === "同名")
          .map((o) => o.personId)
          .sort(),
        ["p1", "p2"],
      );
      const b = await details(one, { kind: "departments" });
      assert.equal(b.kind, "departments");
      assert.deepEqual(b.items.map((o) => o.dept).sort(), ["测试", "研发"]);
      for (const group of [...a.items, ...b.items]) {
        const scope =
          "dept" in group ? { dept: group.dept } : { owner: group.owner };
        const scoped = await details(one, {
          ...scope,
          kind: "dept" in group ? "departments" : "owners",
        });
        assert.deepEqual(scoped.items, [group]);
        const trend = await queryWeeks(
          db,
          { ...scope, count: 2, cutoffDate: two.cutoffDate },
          now,
        );
        assert.deepEqual(trend.weeks[0].stats, group.stats);
        for (const kind of ["all", "filled", "missing", "logs"] as const) {
          const page = await details(one, { ...scope, kind });
          assert.deepEqual(page.week.stats, group.stats);
          assert.equal(
            page.total,
            group.stats[
              kind === "all" ? "total" : kind === "logs" ? "logCount" : kind
            ],
          );
        }
      }
      assert.equal(
        (await details(one, { dept: "测试" })).week.stats.logCount,
        3,
      );
      assert.equal(
        (await details(one, { dept: "研发", owner: "unassigned" })).week.stats
          .rate,
        0,
      );
      assert.deepEqual(
        (await details(two, { owner: "person:p1" })).week.stats,
        expectedCoverage.none.stats,
      );
      for (const [ref, expected] of [
        [one, "B"],
        [two, "A"],
      ] as const) {
        const owner = await details(ref, { owner: "person:p2" });
        assert.equal(owner.kind, "all");
        assert.deepEqual(
          owner.items.map((row) => row.id),
          [expected],
        );
      }
      const empty = await details(refs[0], { owner: "unknown", dept: "" });
      assert.equal(empty.kind, "all");
      assert.deepEqual(
        empty.items.map((row) => row.id),
        ["B"],
      );
    },
  );
  await t.test(
    "周末、边界、共享日志与按 KR 查证，逐页读完无重复、无遗漏",
    async () => {
      for (const [ref, expected] of [
        [one, expectedCoverage.first],
        [two, expectedCoverage.second],
      ] as const) {
        const ids: string[] = [];
        for (let offset = 0; offset <= 3; offset++) {
          const page = await details(ref, { kind: "logs", limit: 1, offset });
          assert.equal(page.kind, "logs");
          assert.equal(page.total, 3);
          assert.equal(page.items.length, offset === 3 ? 0 : 1);
          for (const item of page.items) {
            ids.push(item.recordId);
            assert.ok(Date.parse(item.filledAt) >= Date.parse(page.week.start));
            assert.ok(Date.parse(item.filledAt) < Date.parse(page.week.end));
            if (item.recordId === "shared") {
              assert.equal(item.author, "协助人");
              assert.deepEqual(item.krIds, ["A", "B"]);
              assert.equal(
                Date.parse(item.filledAt),
                Date.parse(first.end) - 1,
              );
            }
            if (item.recordId === "cutoff")
              assert.equal(Date.parse(item.filledAt), Date.parse(second.start));
          }
        }
        assert.deepEqual(ids, expected.logs);
        assert.equal(
          (await details(ref, { kind: "logs", krId: "C", logId: "cutoff" }))
            .total,
          ref === one ? 0 : 1,
        );
        const kr = await details(ref, { kind: "all", krId: "A" });
        assert.equal(kr.kind, "all");
        assert.deepEqual(
          kr.items[0].logIds,
          ref === one ? expected.logs : ["next"],
        );
      }
    },
  );

  await t.test(
    "重发与漏采更正先验时点再按发布序选版，旧版翻页始终固定",
    async () => {
      const before = await details(one, { kind: "missing", limit: 1 });
      const rerelease = await draft(one.weekVersionId, one.cutoffDate);
      await publish(rerelease, "08:40:00");
      const raw = weeklySnapshot(1).raw as Record<string, RecordRow[]>;
      raw.logs = [
        {
          record_id: "omitted",
          fields: {
            date: "2026-12-09",
            filledAt: "2026-12-11T06:58:00+08:00",
            krIds: ["C"],
            body: "漏采原文",
          },
        },
      ];
      const snapshot = normalize(source, raw, {});
      snapshot.sourceKey = key;
      snapshot.graph.snapshot.readStartedAt =
        snapshot.extractedAt =
        snapshot.graph.snapshot.extractedAt =
          "2026-12-11T06:59:00+08:00";
      const proof = randomUUID();
      const corrected = await db.transaction(async (tx) => {
        await writeSnapshot(tx, proof, snapshot, configId);
        return correctWeek(
          tx,
          { versionId: one.weekVersionId, evidenceSnapshotId: proof },
          now,
        );
      });
      assert.equal(corrected.status, "complete");
      const fix = await draft(corrected.id, one.cutoffDate);
      assert.equal(await queryWeekDetails(db, fix, now), null);
      const current = async (at = now) => {
        const [result] = (
          await queryWeeks(db, { cutoffDate: one.cutoffDate, count: 1 }, at)
        ).weeks;
        assert.equal(result.status, "published");
        return result;
      };
      assert.equal((await current()).reportId, rerelease.reportId);
      // Simulate clocks out of order. The later review wins by publication_order.
      await publish(fix, "08:30:00");
      assert.equal(
        (await current(new Date("2026-12-11T08:20:00+08:00"))).reportId,
        one.reportId,
      );
      assert.equal((await current()).reportId, fix.reportId);
      assert.equal((await current()).kind, "correction");
      assert.deepEqual((await current()).stats, {
        total: 3,
        filled: 3,
        missing: 0,
        rate: 100,
        logCount: 4,
      });
      const correctedLogs = await details(fix, { kind: "logs" });
      assert.equal(correctedLogs.kind, "logs");
      assert.deepEqual(
        correctedLogs.items.filter((l) => l.corrected).map((l) => l.recordId),
        ["omitted"],
      );
      assert.deepEqual(
        await details(one, { kind: "missing", limit: 1 }),
        before,
      );
      assert.equal((await details(one, { kind: "logs", offset: 1 })).total, 3);
      assert.deepEqual(
        (await details(rerelease)).week.stats,
        expectedCoverage.first.stats,
      );
      assert.equal(
        await queryWeekDetails(db, { ...fix, reportId: one.reportId }, now),
        null,
      );
      await db.query("DELETE FROM publications WHERE report_id=$1", [
        fix.reportId,
      ]);
      assert.equal(await queryWeekDetails(db, fix, now), null);
      assert.equal((await current()).reportId, rerelease.reportId);
    },
  );
  await t.test(
    "旧周须同时有对账结果和发布依据，历史发布、即时修订分别鉴权",
    async () => {
      const { weekVersionId, cutoffDate } = refs[1];
      const before = { weekVersionId, cutoffDate, reportId: randomUUID() };
      const edit = { ...before, reportId: randomUUID() };
      for (const ref of [before, edit]) {
        await db.query(
          `INSERT INTO reports(id,snapshot_id,data)
        SELECT $1,due_snapshot_id,$2 FROM okr_week_versions WHERE id=$3`,
          [
            ref.reportId,
            ref === before ? {} : { sourceReportId: before.reportId },
            weekVersionId,
          ],
        );
        await db.query(
          `INSERT INTO report_reconciliations(report_id,source_key,classification,visibility,reason,week_version_id,original_stats,recomputed_stats)
        SELECT $1,source_key,'friday',$2,'mock',id,stats,stats FROM okr_week_versions WHERE id=$3`,
          [
            ref.reportId,
            ref === before ? "legacy-publication" : "legacy-edit",
            weekVersionId,
          ],
        );
      }
      await db.query(
        `INSERT INTO report_focus_edits(id,before_report_id,after_report_id,admin_id,changes,created_at)
      VALUES($1,$2,$3,$4,'{}','2026-12-25T09:00:00+08:00')`,
        [randomUUID(), before.reportId, edit.reportId, admin],
      );
      assert.equal(await queryWeekDetails(db, edit, now), null);
      await db.query(
        `INSERT INTO publications(id,admin_id,report_id,created_at)
      VALUES($1,$2,$3,'2026-12-25T08:00:00+08:00')`,
        [randomUUID(), admin, before.reportId],
      );
      for (const [time, ref] of [
        ["08:00", before],
        ["09:00", edit],
      ] as const) {
        const [w] = (
          await queryWeeks(
            db,
            { count: 1, cutoffDate },
            new Date(cutoffDate + "T" + time + ":00+08:00"),
          )
        ).weeks;
        assert.equal(w.status, "published");
        assert.equal(w.reportId, ref.reportId);
        assert.equal(w.edited, ref === edit);
        assert.equal((await details(ref)).week.reportId, ref.reportId);
      }
      await db.query("DELETE FROM publications WHERE report_id=$1", [
        before.reportId,
      ]);
      for (const ref of [before, edit])
        assert.equal(await queryWeekDetails(db, ref, now), null);
    },
  );
  await t.test(
    "成员和管理员相同可见集，拒绝伪造、草稿、撤权、重复参数和超范围",
    async (t) => {
      const server = new PGLiteSocketServer({ db, port: 0 });
      await server.start();
      process.env.OKR_PGLITE = "1";
      process.env.DATABASE_URL = `postgres://postgres:postgres@${server.getServerConn()}/postgres`;
      const { pool } = await import("../lib/db");
      t.after(async () => {
        await pool.end();
        await server.stop();
      });
      const { handle } = await import("../lib/api");
      t.mock.timers.enable({ apis: ["Date"], now: +now });
      const request = (
        params: string,
        user: string = member,
        detail = false,
      ) => {
        const path = detail ? "weeks/details" : "weeks";
        return handle(
          new Request("http://localhost/api/" + path + "?" + params, {
            headers: { cookie: "okr_session=" + user },
          }),
          path.split("/"),
        );
      };
      const detail = (ref: Reference, user?: string, extra = "") =>
        request(new URLSearchParams(ref).toString() + extra, user, true);
      assert.equal((await request("", "")).status, 401);
      assert.equal((await detail(one, "")).status, 401);
      const page = await detail(one);
      assert.equal(page.status, 200);
      assert.deepEqual(await page.json(), await details(one));
      const team = await request("count=12");
      assert.equal(team.status, 200);
      assert.deepEqual(
        await team.json(),
        await queryWeeks(db, { count: 12 }, now),
      );
      for (const user of [member, admin]) {
        for (const ref of [
          refs[1],
          refs[10],
          refs[11],
          refs[12],
          { ...one, cutoffDate: two.cutoffDate },
          { ...one, weekVersionId: two.weekVersionId },
          { ...one, reportId: randomUUID() },
        ]) {
          const response = await detail(ref, user);
          assert.equal(response.status, 404);
          assert.deepEqual(await response.json(), {
            error: "该期暂无可用的已发布数据",
          });
        }
      }
      for (const invalid of [
        "count=53",
        "count=0",
        "count=2.5",
        "count=1e1",
        "count=01",
        "count=",
        "count=2&count=3",
        "cutoffDate=2026-12-10",
        "cutoffDate=2026-02-30",
        "sourceKey=team",
        "statuses=all",
        "owner=同名",
        "owner=person:",
        "owner=person:p1%00",
        "role=admin",
        "now=2028-01-01",
        "start=2026-12-11",
        "dept=" + "x".repeat(201),
      ]) {
        assert.equal((await request(invalid)).status, 400, invalid);
      }
      for (const invalid of [
        "kind=other",
        "limit=0",
        "limit=101",
        "offset=-1",
        "offset=2147483648",
        "logId=shared",
        "krId=C&kind=departments",
        "snapshotId=other",
        "weekVersionId=" + one.weekVersionId,
      ]) {
        assert.equal(
          (await detail(one, member, "&" + invalid)).status,
          400,
          invalid,
        );
      }
      assert.equal(
        (await request("cutoffDate=2026-12-11", member, true)).status,
        400,
      );
      await db.query("UPDATE admins SET enabled=false WHERE id=$1", [member]);
      assert.equal((await detail(one)).status, 401);
      assert.equal((await request("")).status, 401);
    },
  );
});
