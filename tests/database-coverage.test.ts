import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { normalize, sourceKey, type RecordRow } from "../lib/feishu";
import { applyMigrations } from "../lib/migrations";
import { calculateCoverage, type CoverageInput } from "../lib/okr-coverage";
import { writeSnapshot } from "../lib/okr-snapshot";
import { statistics } from "../lib/reports";
import { fridayPeriod, reportPeriod } from "../lib/schedule-time";
import {
  expectedCoverage,
  fridayPeriods,
  timingExamples,
  weeklySnapshot,
  weeklySource,
} from "./database-fixtures";

const { first, second, newYear } = fridayPeriods;
const source = structuredClone(weeklySource);
source.tables.logs.fields.filledAt = {
  id: "filledAt",
  type: 5,
  verifiedFirstFill: true,
};
const key = sourceKey(source, "mock");
let db: PGlite;
before(async () => {
  db = await PGlite.create();
  await db.transaction(applyMigrations);
  await db.exec("SET TIME ZONE 'America/New_York'");
});
after(() => db.close());

function sample(week: 1 | 2) {
  const raw = weeklySnapshot(week).raw as Record<string, RecordRow[]>;
  for (const { fields } of raw.logs) fields.filledAt = fields.date;
  return raw;
}

async function save(
  raw: ReturnType<typeof sample>,
  period = first,
  sourceKey = key,
): Promise<CoverageInput> {
  const snapshot = normalize(source, raw, {});
  snapshot.sourceKey = sourceKey;
  snapshot.graph.snapshot.readStartedAt = period.end;
  snapshot.extractedAt = snapshot.graph.snapshot.extractedAt = period.readEnd;
  const id = randomUUID();
  await db.transaction((tx) => writeSnapshot(tx, id, snapshot));
  return {
    sourceKey,
    dueSnapshotId: id,
    logSnapshotId: id,
    period: { kind: "friday", cutoffDate: period.end.slice(0, 10) },
  };
}

async function complete(input: CoverageInput) {
  const result = await calculateCoverage(db, input);
  assert.equal(result.status, "complete", JSON.stringify(result.gaps));
  return result;
}

test("D05 · 周五计划截止不随重试和时区变化，跨年仍为连续 168 小时", () => {
  for (const { start, end } of Object.values(fridayPeriods)) {
    const period = fridayPeriod(end.slice(0, 10));
    assert.deepEqual(period, { start, end });
    assert.equal(
      Date.parse(period.end) - Date.parse(period.start),
      168 * 3600000,
    );
  }
  assert.throws(() => fridayPeriod("2026-12-10"));
  assert.throws(() => fridayPeriod("2026-02-30"));
});

test("D05 · 两期 D01 人工预期与旧算法对照，截止和周末日志无遗漏、无重复", async () => {
  const a = await save(sample(1));
  const b = await save(sample(2), second);
  const one = await complete(a);
  const two = await complete(b);
  for (const [actual, expected, snapshot] of [
    [one, expectedCoverage.first, weeklySnapshot(1)],
    [two, expectedCoverage.second, weeklySnapshot(2)],
  ] as const) {
    const logs = snapshot.logs.filter((l) =>
      expected.logs.includes(l.recordId),
    );
    assert.deepEqual(
      actual.stats,
      statistics(
        { ...snapshot, logs },
        {
          start: "2026-12-04",
          end: "2026-12-18",
          statuses: ["进行中"],
        },
      ).stats,
    );
    assert.deepEqual(actual.stats, expected.stats);
    assert.deepEqual(
      actual.logs.map((l) => l.recordId),
      expected.logs,
    );
    assert.deepEqual(actual.filled, expected.filled);
    assert.deepEqual(actual.missing, expected.missing);
    assert.equal(
      new Set(actual.rows.flatMap((r) => r.logIds)).size,
      expected.stats.logCount,
    );
  }
  assert.deepEqual(
    one.rows.map((r) => [r.id, r.logIds]),
    [
      ["A", ["start", "sunday", "shared"]],
      ["B", ["shared"]],
      ["C", []],
    ],
  );
  assert.equal(one.logs[1].body, "无进展");
  assert.equal(one.logs[2].author, "协助人");
  assert.deepEqual(one.logs[2].krIds, ["A", "B"]);
  assert.deepEqual(
    one.rows[0].owners.map((o) => o.personId),
    ["p1", "p3"],
  );
  assert.deepEqual(
    two.rows[0].owners.map((o) => o.personId),
    ["p2"],
  );
  assert.equal(
    Math.round(
      (two.stats.filled / two.stats.total -
        one.stats.filled / one.stats.total) *
        1000,
    ) / 10,
    33.3,
  );
  const fixed = await complete({ ...a, logSnapshotId: b.logSnapshotId });
  assert.deepEqual(fixed.rows, one.rows);
  assert.deepEqual(fixed.stats, one.stats);
});

test("D05 · 只含零点数据可复算 1/3，截止前的快照不能证明整周", async () => {
  const raw = sample(1);
  const midnight = "2026-12-11T00:00:00+08:00";
  raw.logs = raw.logs.filter(
    (l) => Number(l.fields.date) < Date.parse(midnight),
  );
  const trial = await save(raw);
  assert.deepEqual(
    (await complete(trial)).stats,
    expectedCoverage.midnight.stats,
  );
  const stale = await save(raw, { ...first, readEnd: midnight, end: midnight });
  for (const input of [
    { ...trial, dueSnapshotId: stale.dueSnapshotId },
    { ...trial, logSnapshotId: stale.logSnapshotId },
  ]) {
    const result = await calculateCoverage(db, input);
    assert.equal(result.status, "gap");
    assert.equal(result.stats, null);
    assert.match(result.gaps[0].reason, /截止/);
  }
});

test("D05 · 跨年含首不含尾，保留微秒，建空行后补正文按首次有效填写时刻归期", async () => {
  const raw = sample(2);
  const before = "2027-01-01T06:59:59.999999+08:00";
  raw.logs = [newYear.start, before, newYear.end].map((filledAt, i) => ({
    record_id: "L" + i,
    fields: { ...raw.logs[1].fields, filledAt },
  }));
  const input = await save(raw, newYear);
  const actual = await complete(input);
  assert.deepEqual(
    actual.logs.map((l) => l.recordId),
    ["L0", "L1"],
  );
  assert.equal(actual.logs[1].filledAtRaw, before);
  assert.equal(actual.logs[1].filledAt, "2026-12-31T22:59:59.999999Z");
  assert.equal(actual.logs[1].filledAtPrecision, "microsecond");

  const late = sample(2);
  late.logs = [
    {
      record_id: "late",
      fields: {
        ...late.logs[1].fields,
        ...timingExamples.blank,
        date: timingExamples.blank.businessDate,
      },
    },
  ];
  const old = await complete(await save(late));
  const next = await complete(await save(late, second));
  assert.deepEqual(old.stats, expectedCoverage.empty.stats);
  assert.deepEqual(
    next.logs.map((l) => l.recordId),
    ["late"],
  );
});

test("D05 · 团队按 KR 去重，同名按 ID 分组，多部门、多人、未分配与身份未核实分别处理", async () => {
  const raw = sample(1);
  raw.keyResults[0].fields.dept = "研发；测试";
  const input = await save(raw);
  const result = await complete(input);
  assert.deepEqual(
    result.owners.map((o) => [
      o.personId,
      o.name,
      o.stats.total,
      o.stats.filled,
    ]),
    [
      ["p1", "同名", 1, 1],
      ["p3", "联合负责人", 1, 1],
      ["p2", "同名", 1, 1],
      [null, "未分配", 1, 0],
    ],
  );
  assert.deepEqual(result.stats, expectedCoverage.first.stats);
  assert.deepEqual((await complete({ ...input, dept: "测试" })).stats, {
    total: 2,
    filled: 2,
    missing: 0,
    rate: 100,
    logCount: 3,
  });
  assert.deepEqual((await complete({ ...input, dept: "研发" })).stats, {
    total: 2,
    filled: 1,
    missing: 1,
    rate: 50,
    logCount: 3,
  });
  assert.deepEqual(
    (await complete({ ...input, owner: { kind: "person", personId: "p2" } }))
      .stats,
    { total: 1, filled: 1, missing: 0, rate: 100, logCount: 1 },
  );
  assert.deepEqual(
    (await complete({ ...input, owner: { kind: "unassigned" } })).missing,
    ["C"],
  );
  raw.keyResults[0].fields.owner = "同名";
  const unknown = await save(raw);
  const unidentified = await complete({
    ...unknown,
    owner: { kind: "unknown" },
  });
  assert.deepEqual(unidentified.filled, ["A"]);
  assert.equal(unidentified.rows[0].owners[0].name, "同名");
  assert.equal(unidentified.owners[0].name, "身份未核实");
  assert.deepEqual(
    (await complete({ ...unknown, owner: { kind: "person", personId: "p1" } }))
      .stats,
    expectedCoverage.none.stats,
  );
});

test("D05 · 缺时间仅阻止受影响范围，不用业务日期冒充填写时间，跨来源或缺快照不出数", async () => {
  const raw = sample(1);
  raw.logs.find((l) => l.record_id === "cutoff")!.fields.filledAt =
    "2026-12-11";
  raw.logs.find((l) => l.record_id === "blank")!.fields.filledAt = null;
  const input = await save(raw);
  const gap = await calculateCoverage(db, input);
  assert.equal(gap.status, "gap");
  assert.equal(gap.stats, null);
  assert.equal(gap.gaps.length, 1);
  assert.equal(gap.gaps[0].logId, "cutoff");
  assert.deepEqual(gap.gaps[0].krIds, ["C"]);
  assert.match(gap.gaps[0].reason, /精度/);
  assert.equal((await complete({ ...input, dept: "测试" })).stats.rate, 100);
  const other = await save(sample(1), first, sourceKey(source, "other"));
  for (const logSnapshotId of [other.logSnapshotId, randomUUID()]) {
    const invalid = await calculateCoverage(db, { ...input, logSnapshotId });
    assert.equal(invalid.status, "gap");
    assert.equal(invalid.stats, null);
    assert.match(invalid.gaps[0].reason, /来源|快照/);
  }
});

test("D05 · 同来源旧快照在起点前已有正文才可排除未知时间，不靠业务日期猜测", async () => {
  const binding = sourceKey(source, "history");
  const raw = sample(1);
  const fields = { ...raw.logs[1].fields, date: "2025-01-01", filledAt: null };
  const log = (record_id: string, body = "已有正文") => ({
    record_id,
    fields: { ...fields, body },
  });
  const prior = {
    ...first,
    end: "2026-12-04T06:59:00+08:00",
    readEnd: "2026-12-04T06:59:59.999+08:00",
  };
  await save(
    { ...raw, logs: [log("old"), log("blank", " \n\u00a0")] },
    prior,
    binding,
  );
  await save(
    { ...raw, logs: [log("other")] },
    prior,
    sourceKey(source, "unrelated"),
  );
  await save(
    { ...raw, logs: [log("boundary")] },
    { ...prior, readEnd: first.start },
    binding,
  );
  const known = await save(
    { ...raw, logs: [log("old", "编辑后")] },
    first,
    binding,
  );
  assert.deepEqual((await complete(known)).stats, expectedCoverage.empty.stats);
  const uncertain = ["blank", "other", "boundary", "dateOnly"];
  raw.logs = ["old", ...uncertain].map((id) => log(id));
  const result = await calculateCoverage(db, await save(raw, first, binding));
  assert.equal(result.status, "gap");
  assert.deepEqual(
    result.gaps.map((g) => g.logId),
    uncertain,
  );
});

test("D05 · 自定义日期、自然周及近七天按旧日期双端包含，状态可选，空分母保留空值", async () => {
  const raw = sample(1);
  for (const l of raw.logs) delete l.fields.filledAt;
  const input = await save(raw);
  assert.equal((await calculateCoverage(db, input)).status, "gap");
  const period = {
    kind: "dates" as const,
    start: "2026-12-05",
    end: "2026-12-06",
  };
  for (const dates of [
    period,
    ...(["currentWeek", "previousWeek", "last7days"] as const).map((p) =>
      reportPeriod(p, new Date(first.readEnd)),
    ),
  ]) {
    for (const statuses of [
      ["进行中"],
      ["已结束"],
      ["暂停"],
      ["进行中", "已结束"],
    ]) {
      const expected = statistics(weeklySnapshot(1), { ...dates, statuses });
      const actual = await complete({
        ...input,
        period: { ...period, ...dates },
        statuses,
      });
      assert.deepEqual(actual.stats, expected.stats);
    }
  }
  assert.equal(
    (await complete({ ...input, period, statuses: "all" })).stats.total,
    4,
  );
  assert.deepEqual(
    (await complete({ ...input, statuses: ["暂停"] })).stats,
    expectedCoverage.none.stats,
  );
  await assert.rejects(
    calculateCoverage(db, {
      ...input,
      period: { ...period, end: "2026-12-04" },
    }),
  );
});
