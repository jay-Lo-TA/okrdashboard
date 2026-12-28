import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { validateFields } from "../lib/feishu";
import { statistics } from "../lib/reports";
import { reportPeriod } from "../lib/schedule-time";
import { run } from "./fixtures";
import {
  expectedCoverage,
  fridayPeriods,
  logEvidence,
  timingExamples,
  weeklySnapshot,
  weeklySource,
} from "./database-fixtures";
import { seedV10, v10Links, v10Migrations } from "./database-v10";

const { first, second, newYear } = fridayPeriods;
const active = { start: "2026-12-04", end: "2026-12-18", statuses: ["进行中"] };

// 只在测试中按模拟时刻筛选。旧函数只负责对入选记录计数。
type Period = Pick<typeof first, "start" | "end">;
function within({ start, end }: Period, at: string) {
  return (
    Date.parse(start) <= Date.parse(at) && Date.parse(at) < Date.parse(end)
  );
}
function ids(period: Period) {
  return logEvidence.filter((l) => within(period, l.filledAt)).map((l) => l.id);
}

test("D01 · 168 小时、相邻周、跨年与 07:05 读完均按计划时点归属", () => {
  for (const period of Object.values(fridayPeriods)) {
    const { start, end } = period;
    assert.equal(Date.parse(end) - Date.parse(start), 168 * 3600000);
    assert.ok(within(period, start));
    assert.ok(!within(period, end));
  }
  assert.equal(first.end, second.start);
  assert.ok(within(newYear, "2027-01-01T06:59:59.999+08:00"));
  assert.equal(Date.parse(first.readEnd) - Date.parse(first.end), 300000);
  assert.deepEqual(ids(first), [
    "start",
    "blank",
    "closed",
    "sunday",
    "shared",
  ]);
  assert.deepEqual(ids(second), ["cutoff", "saturday", "next"]);
  assert.deepEqual(ids({ ...first, end: first.readEnd }), [
    ...ids(first),
    "cutoff",
  ]);
});

test("D01 · 手工预期对照旧计数，日志数、有效 KR、未填和空分母分别核对", () => {
  const one = weeklySnapshot(1),
    two = weeklySnapshot(2);
  const midnight = { ...first, end: "2026-12-11T00:00:00+08:00" };
  const saturday = {
    start: "2026-12-05T00:00:00+08:00",
    end: "2026-12-06T00:00:00+08:00",
  };
  const paused = { ...active, statuses: ["暂停"] };
  const cases = [
    [one, midnight, active, expectedCoverage.midnight],
    [one, first, active, expectedCoverage.first],
    [two, second, active, expectedCoverage.second],
    [one, saturday, active, expectedCoverage.empty],
    [one, first, paused, expectedCoverage.none],
  ] as const;
  for (const [snapshot, period, filter, expected] of cases) {
    const selected = ids(period);
    const logs = snapshot.logs.filter((l) => selected.includes(l.recordId));
    const { stats, filled, missing, grouped } = statistics(
      { graph: snapshot.graph, logs },
      filter,
    );
    const logIds = [...grouped.values()].flat().map((l) => l.recordId);
    assert.deepEqual(stats, expected.stats);
    assert.deepEqual(
      filled.map((n) => n.id),
      expected.filled,
    );
    assert.deepEqual(
      missing.map((n) => n.id),
      expected.missing,
    );
    assert.deepEqual(new Set(logIds), new Set(expected.logs));
  }
  assert.deepEqual(one.graph.nodes.A.objectiveIds, ["o1", "o2"]);
  assert.deepEqual(one.graph.nodes.A.ownerIds, ["p1", "p3"]);
  assert.equal(one.logs.find((l) => l.recordId === "shared")?.author, "协助人");
});

test("D01 · 用今天的应填范围回算上周会误删 B、增加 D 并改写 A 的负责人", () => {
  const one = weeklySnapshot(1),
    two = weeklySnapshot(2);
  const logs = one.logs.filter((l) =>
    expectedCoverage.first.logs.includes(l.recordId),
  );
  const wrong = statistics({ graph: two.graph, logs }, active);
  assert.deepEqual(
    wrong.nodes.map((n) => n.id),
    ["A", "C", "D"],
  );
  assert.deepEqual(
    wrong.missing.map((n) => n.id),
    ["C", "D"],
  );
  assert.equal(wrong.stats.rate, 33.3);
  assert.deepEqual(wrong.filled[0].ownerIds, ["p2"]);
  const right = statistics({ graph: one.graph, logs }, active);
  assert.deepEqual(right.stats, expectedCoverage.first.stats);
  assert.deepEqual(right.filled[0].ownerIds, ["p1", "p3"]);
});

test("D01 · 飞书映射的毫秒原值保留，但旧进度日志只剩同一个北京时间日期", () => {
  const table = weeklySource.tables.logs;
  validateFields(
    weeklySource,
    "logs",
    Object.entries(table.fields).map(([key, field]) => ({
      field_id: field.id,
      field_name: key,
      type: field.type,
      property: { table_id: field.targetTable },
    })),
  );
  assert.equal(table.fields.date.type, 5);
  const one = weeklySnapshot(1);
  const raw = one.raw.logs as { record_id: string; fields: { date: number } }[];
  const pair = raw.filter((l) => ["shared", "cutoff"].includes(l.record_id));
  assert.deepEqual(
    pair.map((l) => new Date(l.fields.date).toISOString()),
    ["2026-12-10T22:59:59.999Z", "2026-12-10T23:00:00.000Z"],
  );
  assert.deepEqual(
    one.logs
      .filter((l) => ["shared", "cutoff"].includes(l.recordId))
      .map((l) => l.date),
    ["2026-12-11", "2026-12-11"],
  );
  const { dateOnly, blank, omitted, edited } = timingExamples;
  assert.equal(dateOnly.filledAt, null);
  assert.ok(within(first, blank.createdAt));
  assert.ok(within(second, blank.filledAt));
  assert.ok(within(first, omitted.filledAt));
  assert.ok(within(second, omitted.observedAt));
  assert.ok(within(first, edited.filledAt));
  assert.ok(within(second, edited.editedAt));
});

test("D01 · 自然周、按日近七天、手工范围和状态筛选保持首尾日均含", () => {
  const at = new Date(first.readEnd),
    one = weeklySnapshot(1);
  for (const [mode, start, end, filled, logCount] of [
    ["previousWeek", "2026-11-30", "2026-12-06", 2, 3],
    ["currentWeek", "2026-12-07", "2026-12-13", 3, 2],
    ["last7days", "2026-12-05", "2026-12-11", 3, 3],
  ] as const) {
    assert.deepEqual(reportPeriod(mode, at), { start, end });
    const { stats } = statistics(one, { ...active, start, end });
    assert.equal(stats.filled, filled);
    assert.equal(stats.logCount, logCount);
  }
  const manual = { ...active, start: "2026-12-05", end: "2026-12-06" };
  assert.deepEqual(
    statistics(one, manual).filled.map((n) => n.id),
    ["A"],
  );
  assert.deepEqual(
    statistics(one, { ...manual, statuses: ["已结束"] }).filled.map(
      (n) => n.id,
    ),
    ["X"],
  );
});

test("D01 · 001–010 冷备复制与恢复保留图、旧修订直接生效、草稿和私有会话", async () => {
  process.env.APP_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  const root = await mkdtemp(join(tmpdir(), "okr-d01-"));
  const source = join(root, "source"),
    copy = join(root, "copy"),
    restored = join(root, "restored");
  let db: PGlite | undefined;
  try {
    db = await PGlite.create(source);
    const ids = await seedV10(db);
    const links = await v10Links(db);
    assert.deepEqual(links, [
      {
        ...ids,
        report_snapshot_id: run.snapshotId,
        changes: { risks: { before: [], after: ["人工核对"] } },
        role: "member",
        content: "模拟私有提问",
        memory: "模拟偏好",
      },
    ]);
    await db.close();
    await cp(source, copy, { recursive: true });
    await cp(copy, restored, { recursive: true });
    for (const dir of [copy, restored]) {
      db = await PGlite.create(dir);
      assert.deepEqual(
        (await db.query("SELECT name FROM schema_migrations ORDER BY name"))
          .rows,
        v10Migrations.map((name) => ({ name })),
      );
      assert.deepEqual(await v10Links(db), links);
      await db.close();
    }
  } finally {
    if (db && !db.closed) await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
