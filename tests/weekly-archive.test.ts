import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { normalize, sourceKey, type RecordRow } from "../lib/feishu";
import { applyMigrations } from "../lib/migrations";
import { writeSnapshot } from "../lib/okr-snapshot";
import { archiveWeek, correctWeek, readWeek } from "../lib/okr-week";
import { archivePeriod } from "../lib/week-archive";
import { readWeekCalendar } from "../lib/week-calendar";
import { weeklySnapshot, weeklySource } from "./database-fixtures";

let db: PGlite;
before(async () => {
  db = await PGlite.create();
  await db.transaction(applyMigrations);
  await db.exec("SET TIME ZONE 'America/New_York'");
});
after(() => db.close());

const minute = 60000;
const week = 7 * 24 * 60 * minute;
const end = Date.parse("2027-01-01T07:00:00+08:00");
const start = end - week;
const cutoffDate = "2027-01-01";
const iso = (ms: number) => new Date(ms).toISOString();
const key = () => sourceKey(weeklySource, randomUUID());

async function rule(
  source = key(),
  first = end,
  from = first - week,
  statuses: string[] | "all" = ["进行中"],
) {
  const local = new Date(first + 8 * 60 * minute);
  await db.query(
    `INSERT INTO okr_week_rules(source_key,rule_number,rule_version,weekday,cutoff_time,statuses,
      boundary_version,coverage_version,effective_at,first_cutoff)
     SELECT $1,coalesce(max(rule_number),0)+1,$2,$3,$4,$5,'shanghai-week-v1','log-created-v1',$6,$7
       FROM okr_week_rules WHERE source_key=$1`,
    [
      source,
      "weekly:" + randomUUID(),
      local.getUTCDay(),
      local.toISOString().slice(11, 16),
      JSON.stringify(statuses),
      iso(from),
      iso(first),
    ],
  );
  return source;
}

function log(
  id: string,
  created: number | null,
  links = ["A"],
  body = "",
): RecordRow {
  return {
    record_id: id,
    created_time: created,
    fields: { krIds: links, body, filledAt: end + week },
  };
}

async function snapshot(
  source: string,
  logs: RecordRow[],
  started: number | null = end,
  observed = end + minute,
  edit?: (raw: Record<string, RecordRow[]>) => void,
) {
  const raw = weeklySnapshot(1).raw as Record<string, RecordRow[]>;
  raw.logs = logs;
  edit?.(raw);
  const data = normalize(weeklySource, raw, {});
  data.sourceKey = source;
  data.graph.snapshot.readStartedAt =
    started === null ? undefined : iso(started);
  data.graph.snapshot.extractedAt = data.extractedAt = iso(observed);
  const id = randomUUID();
  await db.transaction((tx) => writeSnapshot(tx, id, data));
  return id;
}

function save(
  sourceKey: string,
  snapshotId?: string,
  date = cutoffDate,
  now = end + 4 * week,
) {
  return db.transaction((tx) =>
    archivePeriod(
      tx,
      { sourceKey, cutoffDate: date, snapshotId },
      new Date(now),
    ),
  );
}
function complete(result: Awaited<ReturnType<typeof readWeek>>) {
  assert.equal(result.status, "complete", JSON.stringify(result.gaps));
  return result;
}
function gap(result: Awaited<ReturnType<typeof readWeek>>, reason: RegExp) {
  assert.equal(result.status, "gap");
  assert.equal(result.stats, null);
  assert.match(result.gaps.map((g) => g.reason).join(" "), reason);
}

test("W02 / W03 · 两种截止、空白正文、半开边界、KR 和关联去重", async () => {
  for (const finish of [end, Date.parse("2027-01-04T09:00:00+08:00")]) {
    const source = await rule(key(), finish);
    const calendar = await readWeekCalendar(db, source);
    const p = calendar.at(finish - 1)!;
    const logs = [
      log("old", finish - week - 1000, ["C"]),
      log("at-start", finish - week, ["A", "A", "X"], "有效"),
      log("empty", finish - 1000),
      log("only-blank", finish - 1, ["B"], " \n\t"),
      log("unlinked", null, []),
      log("cutoff", finish, ["C"]),
    ];
    const id = await snapshot(
      source,
      logs,
      finish + 10 * minute,
      finish + 30 * minute,
    );
    const one = complete(await save(source, id, p.cutoffDate));
    assert.equal(one.kind, "regular");
    assert.equal(one.timing, "regular");
    assert.equal(one.captureSnapshotId, id);
    assert.equal(one.afterSnapshotId, id);
    assert.equal(one.ruleVersion, p.ruleVersion);
    assert.equal(one.start, p.start);
    assert.equal(one.end, p.end);
    assert.deepEqual(one.stats, {
      total: 3,
      filled: 2,
      missing: 1,
      logCount: 3,
      rate: 66.7,
    });
    assert.deepEqual(one.missing, ["C"]);
    assert.deepEqual(
      one.logs.map((l) => [l.recordId, l.krIds]),
      [
        ["at-start", ["A"]],
        ["empty", ["A"]],
        ["only-blank", ["B"]],
      ],
    );
    assert.equal(one.logs[0].createdAt, iso(finish - week));
    assert.equal(one.logs[0].creationSnapshotId, id);
    const next = await snapshot(
      source,
      logs,
      finish + week,
      finish + week + minute,
    );
    const two = complete(
      await save(source, next, calendar.at(finish)!.cutoffDate),
    );
    assert.deepEqual(two.filled, ["C"]);
    assert.deepEqual(
      two.logs.map((l) => l.recordId),
      ["cutoff"],
    );
    assert.equal(two.logs[0].creationSnapshotId, id);
  }
});

test("W05 · 无应填、有应填但无人填、缺失时间、期前已见和冲突分开处理", async () => {
  const none = await rule(key(), end, start, ["已取消"]);
  assert.equal(
    complete(await save(none, await snapshot(none, [log("no", null)]))).stats
      .rate,
    null,
  );
  const zero = await rule();
  await snapshot(zero, [log("old", null)], start - 2 * minute, start - minute);
  const empty = complete(
    await save(
      zero,
      await snapshot(zero, [log("old", null), log("other", null, ["X"])]),
    ),
  );
  assert.equal(empty.stats.rate, 0);
  const source = await rule();
  const id = await snapshot(source, [
    log("ok", start),
    log("unknown", null, ["C"]),
  ]);
  const missing = await save(source, id);
  gap(missing, /创建时间/);
  assert.equal(missing.gaps[0].logId, "unknown");
  assert.equal(missing.dueSnapshotId, id);
  assert.equal(missing.timing, "regular");
  const conflict = await rule();
  await snapshot(
    conflict,
    [log("edited", start)],
    end - 2 * minute,
    end - minute,
  );
  gap(
    await save(conflict, await snapshot(conflict, [log("edited", start + 1)])),
    /矛盾/,
  );
  const impossible = await rule();
  await snapshot(impossible, [log("exists", null)], start, start + minute);
  gap(
    await save(
      impossible,
      await snapshot(impossible, [log("exists", start + 2 * minute)]),
    ),
    /矛盾/,
  );
});

test("W08 · 07:00 错过截止，09:00 补采，08:00 新建的日志只计入下一期", async () => {
  for (const daily of [true, false]) {
    const source = await rule();
    const previous = [log("previous", start)];
    const midnight = end - 7 * 60 * minute;
    const before = daily
      ? await snapshot(source, previous, midnight, midnight + minute)
      : null;
    const logs = [...previous, log("new", end + 60 * minute, ["C"])];
    const recovered = end + 120 * minute;
    const capture = await snapshot(source, logs, recovered, recovered + minute);
    const result = await save(source, capture, cutoffDate, recovered + minute);
    assert.equal(Date.parse(result.end), end);
    assert.equal(result.timing, "delayed");
    assert.equal(result.beforeSnapshotId, before);
    assert.equal(result.afterSnapshotId, capture);
    assert.equal(Date.parse(result.readStartedAt!), recovered);
    assert.equal(Date.parse(result.observedAt!), recovered + minute);
    if (daily) assert.deepEqual(complete(result).filled, ["A"]);
    else gap(result, /缺少.*截止前/);
    const next = await snapshot(source, logs, end + week, end + week + minute);
    const following = complete(await save(source, next, "2027-01-08"));
    assert.deepEqual(following.filled, ["C"]);
    assert.deepEqual(
      following.logs.map((l) => l.recordId),
      ["new"],
    );
  }
});

test("W08 / W09 · 只比对本期最后和截止后首次完整同源观测，保留原正文及实际采集时刻", async () => {
  const source = await rule();
  const original = log("original", start, ["A", "B"], "截止前原文");
  await snapshot(source, [], end - 5 * minute, end - 4 * minute);
  const before = await snapshot(
    source,
    [original],
    end - 3 * minute,
    end - 2 * minute,
  );
  await snapshot(source, [], end - 1, end + 1);
  await snapshot(await rule(), [], end, end + 5);
  const after = await snapshot(
    source,
    [
      log("new", end + 60 * minute, ["C"]),
      log("original", start, ["B", "A"], "改写"),
    ],
    end + 120 * minute,
    end + 121 * minute,
    (raw) => {
      raw.keyResults[0].fields.owner = ["p3", "p1"];
      raw.people[0].fields.name = "改名";
      raw.keyResults.reverse();
    },
  );
  const recovered = end + 2 * week + 120 * minute;
  const capture = await snapshot(source, [], recovered, recovered + minute);
  const result = complete(await save(source, capture));
  assert.equal(result.kind, "delayed");
  assert.equal(result.timing, "delayed");
  assert.equal(result.captureSnapshotId, capture);
  assert.equal(result.beforeSnapshotId, before);
  assert.equal(result.afterSnapshotId, after);
  assert.equal(result.dueSnapshotId, before);
  assert.equal(Date.parse(result.readStartedAt!), recovered);
  assert.equal(Date.parse(result.observedAt!), recovered + minute);
  assert.equal(result.logs[0].body, "截止前原文");
  assert.equal(result.logs[0].snapshotId, before);
  assert.deepEqual(result.filled, ["A", "B"]);
  const later = await save(source, capture, "2027-01-15");
  gap(later, /缺少.*截止前/);
  assert.equal(later.timing, "delayed");
  assert.equal(later.captureSnapshotId, capture);
  assert.equal(later.dueSnapshotId, capture);
});

test("W04 / W17 · 并发仅冻结一次，后续删除、修改正文和关联、创建时间冲突或更正都不重算", async () => {
  const source = await rule();
  const logs = [
    log("A1", start),
    log("A2", start + 1),
    log("B1", start, ["B"]),
  ];
  const first = await snapshot(source, logs);
  const second = await snapshot(source, logs, end + minute, end + 2 * minute);
  const attempts = await Promise.all(
    [first, second, first, second].map((id) => save(source, id)),
  );
  assert.equal(new Set(attempts.map((item) => item.id)).size, 1);
  const frozen = complete(attempts[0]);
  assert.equal(frozen.stats.rate, 66.7);
  const later = await snapshot(
    source,
    [log("A1", start + 2, ["C"]), log("B1", start, ["B"], "修改")],
    end + week,
    end + week + minute,
  );
  assert.deepEqual(await save(source, later), frozen);
  await assert.rejects(
    db.transaction((tx) =>
      correctWeek(tx, { versionId: frozen.id, evidenceSnapshotId: later }),
    ),
    /同口径/,
  );
  await assert.rejects(
    db.query("UPDATE okr_week_versions SET stats='{}' WHERE id=$1", [
      frozen.id,
    ]),
    /只可追加/,
  );
  await assert.rejects(
    db.query("DELETE FROM okr_week_hits WHERE version_id=$1", [frozen.id]),
    /不可改写/,
  );
  assert.deepEqual(await readWeek(db, frozen.id), frozen);
});

test("W04 · 待核实、否定与确认补填均排除，补填候选不混入按时明细", async () => {
  const source = await rule();
  const logs = ["pending", "reject", "confirm"].map((id) => {
    const item = log(id, start);
    item.fields.date = "2026-12-23";
    return item;
  });
  const id = await snapshot(source, [...logs, log("normal", start, ["B"])]);
  const actor = randomUUID();
  await db.query(
    "INSERT INTO admins(id,username,password_hash) VALUES ($1,'test-s04','test')",
    [actor],
  );
  await db.query(
    `UPDATE okr_week_supplements SET decision=record_id,reviewer_id=$2,reviewed_at=$3,
    target_rule_version=CASE WHEN record_id='confirm' THEN 'friday-first-fill-v1' END,
    target_start=CASE WHEN record_id='confirm' THEN period_start-interval '168 hours' END,
    target_end=CASE WHEN record_id='confirm' THEN period_start END
    WHERE source_key=$1 AND record_id IN ('confirm','reject')`,
    [source, actor, iso(start + minute)],
  );
  const result = complete(await save(source, id));
  assert.equal(result.stats.rate, 33.3);
  assert.deepEqual(
    result.logs.map((l) => l.recordId),
    ["normal"],
  );
});

test("W04 · 首次启用前已观测的补填在后续改写填报日期后仍排除", async () => {
  const source = key();
  const original = log("early", start);
  original.fields.date = "2026-12-23";
  const proof = await snapshot(source, [original], start, start + minute);
  await rule(source);
  const current = await snapshot(source, [log("early", start)]);
  const result = complete(await save(source, current));
  assert.equal(result.stats.rate, 0);
  assert.deepEqual(
    (
      await db.query(
        "SELECT snapshot_id FROM okr_week_supplements WHERE source_key=$1",
        [source],
      )
    ).rows,
    [{ snapshot_id: proof }],
  );
});

test("W05 / W08 · 同名负责人、部门、范围或日志关联变化均使整期缺证，不能换用更晚一致快照", async () => {
  for (const [reason, edit] of [
    [
      /负责人/,
      (raw) => {
        raw.keyResults[0].fields.owner = ["p2", "p3"];
      },
    ],
    [
      /部门/,
      (raw) => {
        raw.keyResults[0].fields.dept = "财务";
      },
    ],
    [
      /应填 KR/,
      (raw) => {
        raw.keyResults[2].fields.status = "已结束";
      },
    ],
    [
      /关联/,
      (raw) => {
        raw.logs[0].fields.krIds = ["B"];
      },
    ],
    [
      /关联/,
      (raw) => {
        raw.logs = [];
      },
    ],
    [
      /关联/,
      (raw) => {
        raw.logs.push(log("unseen", end - 1));
      },
    ],
  ] as [RegExp, (raw: Record<string, RecordRow[]>) => void][]) {
    const source = await rule();
    const records = () => [log("A", start)];
    const prior = await snapshot(
      source,
      records(),
      end - 3 * minute,
      end - 2 * minute,
    );
    const initial = await snapshot(
      source,
      records(),
      end + 11 * minute,
      end + 12 * minute,
      edit,
    );
    const latest = await snapshot(
      source,
      records(),
      end + 13 * minute,
      end + 14 * minute,
    );
    const result = await save(source, latest);
    gap(result, reason);
    assert.equal(result.timing, "delayed");
    assert.equal(result.beforeSnapshotId, prior);
    assert.equal(result.afterSnapshotId, initial);
    assert.equal(result.captureSnapshotId, latest);
    assert.equal(result.logSnapshotId, null);
    assert.equal(result.dueSnapshotId, prior);
    assert.deepEqual(await save(source, initial), result);
  }
});

test("W05 / W08 · 容差一毫秒外需双观测，拒绝跨截止读源、未完成、异源与部分快照", async () => {
  for (const [begin, finish] of [
    [10 * minute + 1, 11 * minute],
    [10 * minute, 30 * minute + 1],
  ]) {
    const source = await rule();
    const id = await snapshot(source, [], end + begin, end + finish);
    const result = await save(source, id);
    gap(result, /截止前/);
    assert.equal(result.timing, "delayed");
  }
  for (const begin of [end - 1, null, end + 2 * minute]) {
    const source = await rule();
    gap(await save(source, await snapshot(source, [], begin)), /起止时间/);
  }
  const source = await rule();
  const id = await snapshot(source, []);
  await assert.rejects(save(source, id, cutoffDate, end - 1), /尚未到/);
  await assert.rejects(save(source, id, cutoffDate, end + 1), /尚未完成/);
  await assert.rejects(save(await rule(), id), /来源不一致/);
  await assert.rejects(save(source, id, "2027-01-02"), /没有对应/);
  const partial = await snapshot(
    source,
    [],
    end + 2 * minute,
    end + 3 * minute,
  );
  await db.query(
    "UPDATE okr_snapshots SET source_scope='partial' WHERE snapshot_id=$1",
    [partial],
  );
  gap(await save(source, partial), /全量/);
  const absent = await rule();
  gap(await save(absent), /采集快照/);
  const collected = await snapshot(absent, [log("missing", null)]);
  const anchored = await save(absent, collected);
  gap(anchored, /创建时间/);
  assert.equal(anchored.dueSnapshotId, collected);
  assert.deepEqual(await save(absent, collected), anchored);
});

test("W05 / W17 · 未发布缺口可补证，同快照补证成功只增一个完整版本，已发布缺口保留", async () => {
  for (const publish of [false, true]) {
    const source = await rule();
    const id = await snapshot(source, [log("lost", null)]);
    const missing = await save(source, id);
    gap(missing, /创建时间/);
    if (publish) {
      const actor = randomUUID(),
        report = randomUUID();
      await db.query(
        "INSERT INTO admins(id,username,password_hash) VALUES ($1,'s04-publish','test')",
        [actor],
      );
      await db.query(
        "INSERT INTO reports(id,snapshot_id,week_version_id,data) VALUES ($1,$2,$3,'{}')",
        [report, id, missing.id],
      );
      await db.query(
        `INSERT INTO publications(id,report_id,admin_id,reviewer_id,created_at,reviewed_at,
         week_version_id,publication_order,preview_hash)
         VALUES ($1,$2,$3,$3,$4,$4,$5,1,'test')`,
        [randomUUID(), report, actor, iso(end + minute), missing.id],
      );
    }
    const proof = await snapshot(
      source,
      [log("lost", start, ["A"], "后续编辑")],
      end + week,
      end + week + minute,
    );
    const results = await Promise.all([save(source, id), save(source, id)]);
    assert.deepEqual(results[0], results[1]);
    assert.deepEqual(await readWeek(db, missing.id), missing);
    if (publish) assert.deepEqual(results[0], missing);
    else {
      const restored = complete(results[0]);
      assert.equal(restored.logs[0].body, "");
      assert.equal(restored.logs[0].creationSnapshotId, proof);
      assert.equal(restored.logs[0].createdAt, iso(start));
      assert.equal(restored.stats.rate, 33.3);
    }
    assert.equal(
      (
        await db.query("SELECT 1 FROM okr_week_versions WHERE source_key=$1", [
          source,
        ])
      ).rows.length,
      publish ? 1 : 2,
    );
  }
});

test("W15 · 旧期收尾不重算，新规则走真实过渡期和应填状态，禁止旧入口重建或放松旧约束", async () => {
  for (const hours of [74, 242]) {
    const source = await rule();
    const changedEnd = end + hours * 60 * minute;
    await rule(source, changedEnd, end, hours === 74 ? ["已结束"] : "all");
    const period = (await readWeekCalendar(db, source)).at(end)!;
    const id = await snapshot(
      source,
      [log("X", end, ["X"])],
      changedEnd,
      changedEnd + minute,
    );
    const result = complete(await save(source, id, period.cutoffDate));
    assert.equal(result.ruleNumber, 2);
    assert.equal(result.transition, true);
    assert.equal(result.durationMinutes, hours * 60);
    assert.deepEqual(result.statuses, period.statuses);
    assert.equal(result.stats.total, hours === 74 ? 1 : 4);
    assert.deepEqual(result.filled, ["X"]);
    await assert.rejects(
      db.transaction((tx) =>
        archiveWeek(
          tx,
          { sourceKey: source, cutoffDate, snapshotId: id },
          new Date(end + week),
        ),
      ),
      /旧周五规则/,
    );
    await assert.rejects(
      db.query(
        `INSERT INTO okr_week_versions(source_key,rule_version,period_start,period_end,statuses,kind,gaps)
      VALUES ($1,'friday-first-fill-v1',$2,$3,'"all"','gap','[{}]')`,
        [source, period.start, period.end],
      ),
      { code: "23514" },
    );
    const oldCapture = await snapshot(source, [], start, start + minute);
    const old = await db.transaction((tx) =>
      archiveWeek(
        tx,
        { sourceKey: source, cutoffDate: "2026-12-25", snapshotId: oldCapture },
        new Date(start + minute),
      ),
    );
    assert.equal(old.ruleNumber, 0);
    assert.equal(old.ruleVersion, "friday-first-fill-v1");
    assert.deepEqual(await readWeek(db, old.id), old);
  }
});
