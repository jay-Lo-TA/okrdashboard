import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { normalize, sourceKey, type RecordRow } from "../lib/feishu";
import { applyMigrations } from "../lib/migrations";
import { writeSnapshot } from "../lib/okr-snapshot";
import { archiveWeek, correctWeek, readWeek } from "../lib/okr-week";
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
const newSource = () => sourceKey(source, randomUUID());
let db: PGlite;
before(async () => {
  db = await PGlite.create();
  await db.transaction(applyMigrations);
  await db.exec("SET TIME ZONE 'America/New_York'");
});
after(() => db.close());

function sample(week: 1 | 2 = 1) {
  const raw = weeklySnapshot(week).raw as Record<string, RecordRow[]>;
  for (const { fields } of raw.logs) fields.filledAt = fields.date;
  return raw;
}

async function snapshot(
  key: string,
  raw = sample(),
  started: string | null = first.end,
  observed = first.readEnd,
) {
  const data = normalize(source, raw, {});
  data.sourceKey = key;
  data.graph.snapshot.readStartedAt = started ?? undefined;
  data.extractedAt = data.graph.snapshot.extractedAt = observed;
  const snapshotId = randomUUID();
  await db.transaction((tx) => writeSnapshot(tx, snapshotId, data));
  return { sourceKey: key, snapshotId, cutoffDate: first.end.slice(0, 10) };
}

function save(input: Parameters<typeof archiveWeek>[1], now = first.readEnd) {
  return db.transaction((tx) => archiveWeek(tx, input, new Date(now)));
}

function correct(versionId: string, evidenceSnapshotId: string) {
  return db.transaction((tx) =>
    correctWeek(
      tx,
      { versionId, evidenceSnapshotId },
      new Date(timingExamples.omitted.observedAt),
    ),
  );
}

function complete(week: Awaited<ReturnType<typeof readWeek>>) {
  assert.equal(week.status, "complete", JSON.stringify(week.gaps));
  return week;
}

test("D06 · 两期归属独立，周末补写和截止整点只进下期；改名、调岗、改正文及删除不改写原版", async () => {
  const key = newSource();
  const input = await snapshot(key);
  const one = complete(await save(input));
  assert.equal(one.kind, "regular");
  assert.equal(one.ruleVersion, "friday-first-fill-v1");
  assert.equal(one.start, first.start);
  assert.equal(one.end, first.end);
  assert.equal(Date.parse(one.readStartedAt!), Date.parse(first.end));
  assert.equal(Date.parse(one.observedAt!), Date.parse(first.readEnd));
  assert.deepEqual(one.stats, expectedCoverage.first.stats);
  assert.deepEqual(
    one.rows.map((r) => [r.id, r.logIds]),
    [
      ["A", ["start", "sunday", "shared"]],
      ["B", ["shared"]],
      ["C", []],
    ],
  );
  assert.deepEqual(
    one.rows[0].owners.map((o) => o.personId),
    ["p1", "p3"],
  );
  assert.equal(one.logs[2].author, "协助人");

  const later = sample(2);
  later.keyResults[0].fields.title = "新标题";
  later.logs = later.logs.filter((l) => l.record_id !== "shared");
  later.logs.find((l) => l.record_id === "start")!.fields.body = "已修改";
  later.logs.find((l) => l.record_id === "cutoff")!.fields.date = "2026-12-03";
  later.logs.find((l) => l.record_id === "saturday")!.fields.date =
    "2026-12-01";
  const next = await snapshot(key, later, second.end, second.readEnd);
  const two = complete(
    await save(
      { ...next, cutoffDate: second.end.slice(0, 10) },
      second.readEnd,
    ),
  );
  assert.deepEqual(two.stats, expectedCoverage.second.stats);
  assert.deepEqual(
    two.logs.map((l) => l.recordId),
    expectedCoverage.second.logs,
  );
  assert.deepEqual(
    two.rows[0].owners.map((o) => o.personId),
    ["p2"],
  );
  assert.equal(two.rows[0].title, "新标题");
  assert.deepEqual(await readWeek(db, one.id), one);
  assert.deepEqual(await save(input, second.readEnd), one);
});

test("D06 · 后补截止前原观察，保留原清单、全部命中与作者，另存待复核更正及逐条差异", async () => {
  const key = newSource();
  const one = complete(await save(await snapshot(key)));
  const evidence = sample(2);
  evidence.logs = [
    {
      record_id: "omitted",
      fields: {
        ...evidence.logs[0].fields,
        body: "原始提交",
        filledAt: timingExamples.omitted.filledAt,
      },
    },
    {
      record_id: "start",
      fields: { ...evidence.logs[1].fields, body: "不同正文" },
    },
  ];
  const proof = await snapshot(
    key,
    evidence,
    "2026-12-11T06:58:10+08:00",
    "2026-12-11T06:59:00+08:00",
  );
  const [a, b] = await Promise.all([
    correct(one.id, proof.snapshotId),
    correct(one.id, proof.snapshotId),
  ]);
  const fixed = complete(a);
  assert.deepEqual(a, b);
  assert.equal(fixed.kind, "correction");
  assert.equal(fixed.parentId, one.id);
  assert.equal(fixed.dueSnapshotId, one.dueSnapshotId);
  assert.equal(fixed.logSnapshotId, proof.snapshotId);
  assert.deepEqual(fixed.stats, {
    total: 3,
    filled: 3,
    missing: 0,
    logCount: 4,
    rate: 100,
  });
  assert.deepEqual(fixed.addedLogIds, ["omitted"]);
  assert.deepEqual(fixed.newlyFilled, ["C"]);
  assert.deepEqual(fixed.rows.slice(0, 2), one.rows.slice(0, 2));
  assert.deepEqual(fixed.logs.slice(0, 3), one.logs);
  assert.equal(fixed.logs[3].snapshotId, proof.snapshotId);
  assert.equal(fixed.logs[3].body, "原始提交");
  assert.deepEqual(await readWeek(db, one.id), one);
  assert.deepEqual(await readWeek(db, fixed.id), fixed);
  assert.deepEqual((await db.query("SELECT * FROM publications")).rows, []);
  assert.deepEqual((await db.query("SELECT * FROM reports")).rows, []);
  const other = await snapshot(newSource(), evidence);
  await assert.rejects(correct(one.id, other.snapshotId), /来源/);
  await assert.rejects(
    db.query("UPDATE okr_week_versions SET log_snapshot_id=$1 WHERE id=$2", [
      other.snapshotId,
      fixed.id,
    ]),
  );
});

test("D06 · 仅见事后正文、缺时、时间矛盾或把整点新填改早，均不证明已漏采", async () => {
  const key = newSource();
  const one = complete(await save(await snapshot(key)));
  for (const [record_id, filledAt, observed] of [
    [
      "omitted",
      timingExamples.omitted.filledAt,
      timingExamples.omitted.observedAt,
    ],
    ["dateOnly", "2026-12-10", "2026-12-11T06:59:00+08:00"],
    ["cutoff", timingExamples.omitted.filledAt, "2026-12-11T06:59:00+08:00"],
    ["blank", timingExamples.omitted.filledAt, "2026-12-11T06:59:00+08:00"],
    [
      "impossible",
      timingExamples.omitted.filledAt,
      "2026-12-11T06:57:00+08:00",
    ],
  ]) {
    const raw = sample();
    raw.logs = [
      {
        record_id,
        fields: { ...raw.logs[0].fields, filledAt, body: "后来看到的正文" },
      },
    ];
    const proof = await snapshot(key, raw, observed, observed);
    const result = await correct(one.id, proof.snapshotId);
    assert.equal(result.kind, "gap");
    assert.equal(result.status, "gap");
    assert.equal(result.stats, null);
    assert.ok(result.gaps[0].reason);
    assert.deepEqual(await readWeek(db, result.id), result);
  }
  assert.deepEqual(await readWeek(db, one.id), one);
});

test("D06 · 未来不归档；缺采集、零点、跨期才采、缺时均留缺口，与真实零及无应填分开", async () => {
  const key = newSource();
  const missing = { sourceKey: key, cutoffDate: "2026-12-11" };
  await assert.rejects(save(missing, "2026-12-11T06:59:59.999+08:00"), /截止/);
  assert.deepEqual(
    (
      await db.query("SELECT * FROM okr_week_versions WHERE source_key=$1", [
        key,
      ])
    ).rows,
    [],
  );
  const raw = sample();
  raw.logs = [];
  const dateOnly = sample();
  dateOnly.logs[1].fields.filledAt = "2026-12-04";
  const midnight = "2026-12-11T00:00:00+08:00";
  for (const input of [
    missing,
    await snapshot(key, raw, midnight, midnight),
    await snapshot(key, raw, null),
    await snapshot(key, raw, second.end, second.readEnd),
    await snapshot(key, dateOnly),
  ]) {
    const gap = await save(input, second.readEnd);
    assert.equal(gap.kind, "gap");
    assert.equal(gap.stats, null);
    assert.ok(gap.gaps[0].reason);
    assert.deepEqual(await save(input, second.readEnd), gap);
  }
  const input = await snapshot(key, raw);
  assert.deepEqual(
    complete(await save(input)).stats,
    expectedCoverage.empty.stats,
  );
  assert.deepEqual(
    complete(await save({ ...input, statuses: ["暂停"] })).stats,
    expectedCoverage.none.stats,
  );
});

test("D06 · 跨年延迟补采仍为 168 小时；相同输入、等价状态只生成一份，明细独立复算", async () => {
  const key = newSource();
  const raw = sample();
  raw.logs = [
    newYear.start,
    "2027-01-01T06:59:59.999999+08:00",
    newYear.end,
  ].map((filledAt, i) => ({
    record_id: "L" + i,
    fields: { ...raw.logs[5].fields, filledAt },
  }));
  const observed = "2027-01-01T07:06:00+08:00";
  const input = {
    ...(await snapshot(key, raw, newYear.readEnd, observed)),
    cutoffDate: "2027-01-01",
  };
  const attempts = await Promise.all(
    [
      ["进行中", "暂停"],
      ["暂停", "进行中", "进行中"],
      ["暂停", "进行中"],
    ].map((statuses) => save({ ...input, statuses }, observed)),
  );
  assert.equal(new Set(attempts.map((x) => x.id)).size, 1);
  const value = complete(attempts[0]);
  assert.equal(value.kind, "delayed");
  assert.equal(Date.parse(value.end) - Date.parse(value.start), 168 * 3600000);
  assert.equal(value.start, newYear.start);
  assert.equal(value.end, newYear.end);
  assert.deepEqual(
    value.logs.map((l) => l.recordId),
    ["L0", "L1"],
  );
  assert.equal(value.logs[1].filledAt, "2026-12-31T22:59:59.999999Z");
  assert.deepEqual(
    (
      await db.query(
        `SELECT count(DISTINCT k.kr_id)::int AS total,
    count(DISTINCT h.kr_id)::int AS filled, count(DISTINCT h.log_id)::int AS logs
    FROM okr_week_krs k LEFT JOIN okr_week_hits h USING(version_id,kr_id)
    WHERE version_id=$1`,
        [value.id],
      )
    ).rows,
    [
      {
        total: value.stats.total,
        filled: value.stats.filled,
        logs: value.stats.logCount,
      },
    ],
  );
});

test("D06 · 末张命中表失败时版本、应填和日志一起回滚，再试可恢复", async () => {
  const input = await snapshot(newSource());
  await db.exec(
    `ALTER TABLE okr_week_hits ADD CONSTRAINT fail_week CHECK (false) NOT VALID`,
  );
  try {
    await assert.rejects(save(input), { code: "23514" });
  } finally {
    await db.exec("ALTER TABLE okr_week_hits DROP CONSTRAINT fail_week");
  }
  assert.deepEqual(
    (
      await db.query("SELECT id FROM okr_week_versions WHERE source_key=$1", [
        input.sourceKey,
      ])
    ).rows,
    [],
  );
  assert.deepEqual(
    complete(await save(input)).stats,
    expectedCoverage.first.stats,
  );
});

test("D06 · 同源已归档日志的填写时间移到下期时保留冲突，不能重复计入", async () => {
  const key = newSource();
  const one = complete(await save(await snapshot(key)));
  const moved = sample(2);
  moved.logs.find((l) => l.record_id === "start")!.fields.filledAt =
    second.start;
  const later = await snapshot(key, moved, second.end, second.readEnd);
  const two = await save(
    { ...later, cutoffDate: second.end.slice(0, 10) },
    second.readEnd,
  );
  assert.equal(two.status, "gap");
  assert.equal(two.stats, null);
  assert.equal(two.gaps[0].logId, "start");
  assert.deepEqual(await readWeek(db, one.id), one);
  await assert.rejects(save(await snapshot(key)), /固定应填快照/);
  await assert.rejects(
    db.query("UPDATE okr_week_krs SET due_snapshot_id=$1 WHERE version_id=$2", [
      later.snapshotId,
      one.id,
    ]),
    { code: "23503" },
  );
  await assert.rejects(
    db.query(
      "UPDATE okr_week_hits SET log_snapshot_id=$1 WHERE version_id=$2",
      [later.snapshotId, one.id],
    ),
    { code: "23503" },
  );
});

test("D06 · 原版漏采但另有同源观察证明填写时刻矛盾时不能更正", async () => {
  const key = newSource();
  const one = complete(await save(await snapshot(key)));
  const raw = sample();
  raw.logs = [
    {
      record_id: "omitted",
      fields: { ...raw.logs[0].fields, body: "疑似遗漏", filledAt: first.end },
    },
  ];
  await snapshot(key, raw, first.readEnd, timingExamples.omitted.observedAt);
  raw.logs[0].fields.filledAt = timingExamples.omitted.filledAt;
  const time = "2026-12-11T06:59:00+08:00";
  const proof = await snapshot(key, raw, time, time);
  const conflict = await correct(one.id, proof.snapshotId);
  assert.equal(conflict.status, "gap");
  assert.equal(conflict.stats, null);
  assert.deepEqual(await readWeek(db, one.id), one);
});

test("D06 · 更正不可早于原采集完成，原观察的微秒不截断", async () => {
  const key = newSource();
  const completed = "2026-12-11T07:05:00.000001+08:00";
  const after = "2026-12-11T07:05:00.001+08:00";
  const parent = complete(
    await save(await snapshot(key, sample(), first.end, completed), after),
  );
  const raw = sample();
  raw.logs = [
    {
      record_id: "omitted",
      fields: {
        ...raw.logs[0].fields,
        filledAt: timingExamples.omitted.filledAt,
      },
    },
  ];
  const time = "2026-12-11T06:59:00+08:00";
  const proof = await snapshot(key, raw, time, time);
  const retry = (now: string) =>
    db.transaction((tx) =>
      correctWeek(
        tx,
        { versionId: parent.id, evidenceSnapshotId: proof.snapshotId },
        new Date(now),
      ),
    );
  for (const early of ["2026-12-11T07:01:00+08:00", first.readEnd])
    await assert.rejects(retry(early), /采集.*完成/);
  assert.equal(complete(await retry(after)).stats.filled, 3);
});
