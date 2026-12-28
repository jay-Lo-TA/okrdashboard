import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { promisify } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { normalize, sourceKey, type RecordRow } from "../lib/feishu";
import { editFocus, focusChanges } from "../lib/meeting-focus";
import { applyMigrations } from "../lib/migrations";
import { backfillSnapshots } from "../lib/okr-backfill";
import { calculateCoverage, fridayRuleVersion } from "../lib/okr-coverage";
import { correctWeek, readWeek } from "../lib/okr-week";
import {
  backfillReports,
  type ReportBackfillEntry,
} from "../lib/report-backfill";
import { generate } from "../lib/reports";
import { readReportPage } from "../lib/report-page";
import { renderReport } from "../lib/render";
import { encrypt } from "../lib/security";
import { defaultSystemInstruction } from "../lib/system-instruction";
import type { Report } from "../lib/types";
import {
  expectedCoverage,
  fridayPeriods,
  weeklySnapshot,
  weeklySource,
} from "./database-fixtures";
import { seedV10 } from "./database-v10";
import { mockModel, run } from "./fixtures";

async function dump(db: PGlite) {
  return Promise.all(
    [
      "reports",
      "snapshots",
      "configurations",
      "publications",
      "report_focus_edits",
      "admins",
      "sessions",
      "app_state",
      "conversations",
      "chat_messages",
      "memories",
      "jobs",
    ].map(
      async (table) =>
        (await db.query(`SELECT to_jsonb(t) FROM ${table} t ORDER BY 1`)).rows,
    ),
  );
}

async function one(
  db: PGlite,
  report: string,
  mode: "check" | "apply" = "apply",
) {
  const entries: ReportBackfillEntry[] = [];
  const summary = await backfillReports(db, { mode, report }, (entry) => {
    entries.push(entry);
  });
  assert.equal(summary.error, 0, JSON.stringify(entries));
  assert.equal(entries.length, 1);
  return entries[0];
}

test("D09 · 010 的旧发布、即时修订、孤立编辑和新流程人工稿，原权限和指针均不变", async (t) => {
  process.env.APP_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  const db = await PGlite.create();
  t.after(() => db.close());
  const ids = await seedV10(db);
  const orphan = randomUUID(),
    draft = randomUUID(),
    missing = randomUUID();
  await db.query(
    `INSERT INTO reports(id,snapshot_id,data)
    SELECT $1,snapshot_id,data FROM reports WHERE id=$2`,
    [orphan, ids.current_id],
  );
  await db.query(
    `INSERT INTO reports(id,data) SELECT $1,data FROM reports WHERE id=$2`,
    [missing, ids.published_id],
  );
  await db.transaction(applyMigrations);
  await db.query(
    `INSERT INTO reports(id,snapshot_id,data)
    SELECT $1,snapshot_id,data FROM reports WHERE id=$2`,
    [draft, ids.published_id],
  );
  await db.query(
    `INSERT INTO report_focus_edits(id,before_report_id,after_report_id,admin_id,changes,original_report_id,revision_number)
    VALUES ($1,$2,$3,$4,'{}',$2,1)`,
    [randomUUID(), ids.published_id, draft, ids.admin_id],
  );
  await db.query("INSERT INTO sessions VALUES ('test',$1,'infinity')", [
    ids.member_id,
  ]);
  assert.equal((await backfillSnapshots(db, { mode: "apply" })).success, 3);
  const before = await dump(db);
  const preview = await backfillReports(db, { mode: "check" });
  assert.equal(preview.success, 6);
  assert.deepEqual(
    (await db.query("SELECT * FROM report_reconciliations")).rows,
    [],
  );
  let after = "";
  await assert.rejects(
    backfillReports(db, { mode: "apply" }, (entry) => {
      after = entry.id;
      throw new Error("中断");
    }),
    /中断/,
  );
  const next = await backfillReports(db, { mode: "apply", after, limit: 2 });
  assert.equal(next.success, 2);
  assert.equal(
    (await backfillReports(db, { mode: "apply", after: next.after! })).success,
    3,
  );
  for (const mode of ["apply", "check"] as const) {
    const replay = await backfillReports(db, { mode });
    assert.equal(replay.skipped, 6);
    assert.equal(replay.error, 0);
  }
  const original = await one(db, ids.published_id);
  assert.equal(original.classification, "dates");
  assert.equal(original.visibility, "legacy-publication");
  assert.deepEqual(original.recomputedStats, {
    total: 2,
    filled: 2,
    missing: 0,
    logCount: 1,
    rate: 100,
  });
  assert.deepEqual(original.originalStats, original.recomputedStats);
  const edited = await one(db, ids.current_id);
  assert.equal(edited.visibility, "legacy-edit");
  assert.equal(edited.classification, "dates");
  assert.equal((await one(db, ids.draft_id)).classification, "draft");
  assert.equal((await one(db, draft)).reason, "unpublished-revision");
  assert.equal((await one(db, orphan)).reason, "orphan-edit");
  assert.equal((await one(db, missing)).reason, "missing-snapshot");
  assert.deepEqual(
    (await db.query("SELECT id FROM published_reports ORDER BY id")).rows,
    [ids.published_id, ids.current_id].sort().map((id) => ({ id })),
  );
  assert.deepEqual((await db.query("SELECT * FROM reconciled_weeks")).rows, []);
  assert.deepEqual(await dump(db), before);

  const server = new PGLiteSocketServer({ db, port: 0 });
  await server.start();
  try {
    const url = `postgres://postgres:postgres@${server.getServerConn()}/postgres`;
    const invoke = (args: string[], target?: string) =>
      promisify(execFile)(
        process.execPath,
        ["--import", "tsx", "scripts/backfill-reports.ts", ...args],
        {
          env: {
            PATH: process.env.PATH,
            NODE_ENV: "test",
            DATABASE_URL: url,
            OKR_BACKFILL_DATABASE_URL: target,
          },
        },
      );
    await assert.rejects(invoke(["--apply"]), /OKR_BACKFILL_DATABASE_URL/);
    await assert.rejects(invoke(["--apply", "--check"], url));
    await assert.rejects(
      invoke(["--apply", "--report", orphan, "--limit", "1"], url),
    );
    const { stdout, stderr } = await invoke(
      ["--check", "--report", ids.current_id],
      url,
    );
    assert.doesNotMatch(
      stdout + stderr,
      /postgres|分析|人工核对|example.feishu/,
    );
    assert.deepEqual(JSON.parse(stdout.split("\n")[0]), edited);
  } finally {
    await server.stop();
  }
});

const source = structuredClone(weeklySource);
source.tables.logs.fields.filledAt = {
  id: "filledAt",
  type: 5,
  verifiedFirstFill: true,
};
const key = sourceKey(source, "test");
const { first, newYear } = fridayPeriods;

async function sample(
  db: PGlite,
  period = first,
  change?: (logs: RecordRow[]) => void,
) {
  const raw = weeklySnapshot(1).raw as Record<string, RecordRow[]>;
  for (const row of raw.logs) {
    const shift = Date.parse(period.end) - Date.parse(first.end);
    row.fields.filledAt = Number(row.fields.date) + shift;
    if (row.record_id === "cutoff") row.fields.date = "2026-12-09";
    if (row.record_id === "start") {
      delete row.fields.date;
      row.fields.reportedProgress = "0%";
    }
    if (shift) row.record_id += "-cross";
  }
  change?.(raw.logs);
  const data = normalize(source, raw, {});
  data.sourceKey = key;
  data.graph.snapshot.readStartedAt = period.end;
  data.graph.snapshot.extractedAt = data.extractedAt = period.readEnd;
  const snapshotId = randomUUID();
  await db.query("INSERT INTO snapshots(id,data) VALUES($1,$2)", [
    snapshotId,
    data,
  ]);
  assert.equal(
    (await backfillSnapshots(db, { mode: "apply", snapshot: snapshotId }))
      .success,
    1,
  );
  return { snapshotId, data };
}

async function reportFor(db: PGlite, period = first) {
  const { snapshotId, data } = await sample(db, period);
  const coverage = await calculateCoverage(db, {
    sourceKey: key,
    dueSnapshotId: snapshotId,
    logSnapshotId: snapshotId,
    period: { kind: "friday", cutoffDate: period.end.slice(0, 10) },
  });
  assert.equal(coverage.status, "complete");
  assert.deepEqual(coverage.stats, expectedCoverage.first.stats);
  const weeklyStats = {
    stats: coverage.stats,
    owners: coverage.owners.map(({ stats, ...owner }) => ({
      ...owner,
      ...stats,
    })),
    missing: coverage.missing.map((id) => data.graph.nodes[id]),
    filled: coverage.filled.map((id) => data.graph.nodes[id]),
    grouped: new Map(
      coverage.rows.map((row) => [
        row.id,
        coverage.logs
          .filter((l) => row.logIds.includes(l.recordId))
          .map((l) => ({
            ...l,
            snapshotId,
            date: l.date ?? "",
            reportedProgress: l.reportedProgress ?? undefined,
          })),
      ]),
    ),
  };
  const input = {
    ...run,
    snapshotId,
    sourceKey: key,
    ruleVersion: fridayRuleVersion,
    start: period.start,
    end: period.end,
  };
  const report = await generate(
    { ...data, weeklyStats },
    input,
    {
      name: "模拟",
      model: "mock",
      encryptedKey: encrypt("unused"),
      baseUrl: "https://model.invalid",
    },
    defaultSystemInstruction,
    1,
    async () => {},
    mockModel(),
  );
  report.generatedAt = period.readEnd;
  return report;
}

async function insert(
  db: PGlite,
  data: Report,
  admin?: string,
  at = first.readEnd,
  id = randomUUID(),
) {
  await db.query(
    "INSERT INTO reports(id,snapshot_id,data,created_at) VALUES($1,$2,$3,$4)",
    [id, data.snapshotId, data, data.generatedAt],
  );
  if (admin)
    await db.query(
      "INSERT INTO publications(id,admin_id,report_id,created_at) VALUES ($1,$2,$3,$4)",
      [randomUUID(), admin, id, at],
    );
  return id;
}

async function setup() {
  process.env.APP_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  const db = await PGlite.create();
  await db.transaction(applyMigrations);
  const admin = randomUUID();
  await db.query(
    "INSERT INTO admins(id,username,password_hash,role) VALUES($1,'mock','unused','admin')",
    [admin],
  );
  return { db, admin };
}

test("D09 · 真实七天证据、跨年、同周重发和已复核更正，按发布选版并可从周记录复算", async (t) => {
  const { db, admin } = await setup();
  t.after(() => db.close());
  const data = await reportFor(db);
  const draft = await insert(db, data);
  const current = await insert(db, data, admin, "2026-12-11T09:00:00+08:00");
  const older = await insert(db, data, admin);
  const edited = editFocus(
    data,
    {
      risks: ["旧人工修订"],
      resources: [],
      missing: data.meetingFocus!.missing.map((m) => m.text),
      changes: [],
    },
    older,
  );
  const revision = await insert(db, edited);
  await db.query(
    `INSERT INTO report_focus_edits(id,before_report_id,after_report_id,admin_id,changes,created_at) VALUES($1,$2,$3,$4,$5,$6)`,
    [
      randomUUID(),
      older,
      revision,
      admin,
      focusChanges(data, edited),
      "2026-12-11T08:00:00+08:00",
    ],
  );
  const year = await insert(
    db,
    await reportFor(db, newYear),
    admin,
    newYear.readEnd,
  );
  const before = await dump(db);
  const selected = async () =>
    (
      await db.query(
        "SELECT report_id FROM reconciled_weeks WHERE source_key=$1 AND rule_version=$2 AND statuses=$3 ORDER BY period_end",
        [key, fridayRuleVersion, JSON.stringify(["进行中"])],
      )
    ).rows;
  assert.equal((await one(db, draft)).classification, "draft");
  assert.equal((await one(db, current, "check")).classification, "friday");
  assert.deepEqual(
    (await db.query("SELECT * FROM okr_week_versions")).rows,
    [],
  );
  await db.exec(`CREATE FUNCTION stop_backfill() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION '敏感原文'; END $$;
    CREATE TRIGGER stop_backfill BEFORE INSERT ON report_reconciliations FOR EACH ROW EXECUTE FUNCTION stop_backfill()`);
  const errors: ReportBackfillEntry[] = [];
  assert.equal(
    (
      await backfillReports(db, { mode: "apply", report: current }, (e) => {
        errors.push(e);
      })
    ).error,
    1,
  );
  assert.doesNotMatch(JSON.stringify(errors), /敏感/);
  assert.deepEqual(
    (await db.query("SELECT * FROM okr_week_versions")).rows,
    [],
  );
  await db.exec("DROP TRIGGER stop_backfill ON report_reconciliations");
  assert.equal((await one(db, revision)).classification, "friday");
  assert.deepEqual(await selected(), [{ report_id: revision }]);
  const latest = await one(db, current);
  assert.equal(latest.classification, "friday");
  assert.equal((await one(db, older)).weekVersionId, latest.weekVersionId);
  assert.equal((await one(db, year)).classification, "friday");
  assert.deepEqual(await selected(), [
    { report_id: current },
    { report_id: year },
  ]);
  assert.equal((await backfillReports(db, { mode: "apply" })).skipped, 5);
  assert.deepEqual(await dump(db), before);
  assert.equal(
    (await db.query("SELECT * FROM okr_week_versions")).rows.length,
    2,
  );
  const week = await readWeek(db, latest.weekVersionId!);
  assert.equal(week.status, "complete");
  assert.deepEqual(week.stats, expectedCoverage.first.stats);
  assert.deepEqual(week.missing, ["C"]);
  assert.deepEqual(
    week.rows[0].owners.map((o) => o.personId),
    ["p1", "p3"],
  );
  assert.deepEqual(
    week.logs.map((l) => l.recordId),
    ["start", "sunday", "shared"],
  );
  assert.equal(week.logs[2].author, "协助人");
  assert.deepEqual(week.logs[2].krIds, ["A", "B"]);

  await t.test(
    "D11 · 按确切旧发布和即时修订事件显示对账周，不借当前指针或新发布时间",
    async () => {
      assert.equal(await readReportPage(db, draft, "member"), null);
      for (const [id, hour] of [
        [older, "07:05"],
        [revision, "08:00"],
        [current, "09:00"],
      ] as const) {
        const report = await readReportPage(db, id, "member");
        assert.ok(report);
        assert.equal(report.page.weekVersionId, week.id);
        assert.equal(report.data.run.weekVersionId, week.id);
        assert.deepEqual(report.data.stats, expectedCoverage.first.stats);
        const html = renderReport(report.data, false, report.page);
        assert.match(html, /2026-12-04 07:00（含）/);
        assert.match(html, /2026-12-11 07:00（不含）/);
        assert.match(html, new RegExp("发布时间 2026-12-11 " + hour));
        assert.equal(html.includes("旧人工修订"), id === revision);
        assert.doesNotMatch(html, /按日志日期|七点后开始复测/);
      }
    },
  );

  const proof = await sample(
    db,
    {
      ...first,
      end: "2026-12-11T06:58:00+08:00",
      readEnd: "2026-12-11T06:59:00+08:00",
    },
    (logs) =>
      logs.splice(0, logs.length, {
        record_id: "omitted",
        fields: {
          krIds: ["C"],
          body: "截止前漏采",
          date: "2026-12-10",
          filledAt: "2026-12-11T06:58:00+08:00",
        },
      }),
  );
  const corrected = await db.transaction((tx) =>
    correctWeek(
      tx,
      { versionId: week.id, evidenceSnapshotId: proof.snapshotId },
      new Date(first.readEnd),
    ),
  );
  assert.equal(corrected.stats?.filled, 3);
  const correctedReport = randomUUID();
  await db.query(
    "INSERT INTO reports(id,snapshot_id,week_version_id,data) VALUES($1,$2,$3,$4)",
    [
      correctedReport,
      data.snapshotId,
      corrected.id,
      { ...data, stats: corrected.stats },
    ],
  );
  assert.deepEqual(await selected(), [
    { report_id: current },
    { report_id: year },
  ]);
  await db.query(
    `INSERT INTO publications(id,report_id,admin_id,reviewer_id,reviewed_at,week_version_id,publication_order,preview_hash) VALUES($1,$2,$3,$3,now(),$4,1,'mock')`,
    [randomUUID(), correctedReport, admin, corrected.id],
  );
  assert.equal((await backfillReports(db, { mode: "apply" })).skipped, 5);
  assert.deepEqual(await selected(), [
    { report_id: correctedReport },
    { report_id: year },
  ]);
});

test("D09 · 缺证据、错关联、晚填和比例相同的报告均不能占用或伪造已发布周", async (t) => {
  const { db, admin } = await setup();
  t.after(() => db.close());
  const data = await reportFor(db);
  const ids: string[] = [];
  const invalid = async (reason: string, change: (r: Report) => void) => {
    const copy = structuredClone(data);
    change(copy);
    const id = await insert(db, copy, admin);
    ids.push(id);
    const item = await one(db, id);
    assert.equal(item.classification, "gap");
    assert.equal(item.reason, reason);
    assert.equal(item.weekVersionId, null);
    return item;
  };
  await invalid("invalid-period", (r) => {
    r.run.start = "2026-12-04T07:00:00.000001+08:00";
  });
  await invalid("invalid-period", (r) => {
    r.run.end = "2026-12-11T06:59:59.999999+08:00";
  });
  await invalid("invalid-period", (r) => {
    Object.assign(r.run, { endInclusive: true });
  });
  await invalid("unsupported-rule", (r) => {
    Reflect.deleteProperty(r.run, "ruleVersion");
  });
  await invalid("source-mismatch", (r) => {
    Object.assign(r.run, { sourceKey: sourceKey(source, "other") });
  });
  await invalid("snapshot-mismatch", (r) => {
    r.run.snapshotId = randomUUID();
  });
  await invalid("invalid-period", (r) => {
    Object.assign(r.run, { endExclusive: false });
  });
  await invalid("evidence-mismatch", (r) => {
    r.entries[0].logs[0].reportedProgress = 20;
  });
  await invalid("owners-mismatch", (r) => {
    r.owners[0].name = "不同归属";
  });
  await invalid("roster-mismatch", (r) => {
    r.missing[0].id = "X";
  });
  await invalid("evidence-mismatch", (r) => {
    r.entries[0].analysis.evidenceIds = ["cutoff"];
  });
  await invalid("evidence-mismatch", (r) => {
    r.entries[0].logs[0].body = "同一条错误正文";
  });
  await invalid("evidence-mismatch", (r) => {
    r.entries[0].logs[0].krIds = ["B"];
  });
  await invalid("evidence-mismatch", (r) => {
    r.entries[1].logs[0].filledAt = "2026-12-10T23:00:00.000000Z";
  });
  await invalid("evidence-mismatch", (r) => {
    r.meetingFocus!.risks = [
      { text: "错误引用", krIds: ["B"], evidenceIds: ["sunday"] },
    ];
  });
  await invalid("unsupported-correction", (r) => {
    Object.assign(r.run, {
      weekKind: "correction",
      logSnapshotId: randomUUID(),
    });
  });
  const diff = await invalid("statistics-mismatch", (r) => {
    Object.assign(r.stats, { filled: 3, missing: 0, rate: 100 });
  });
  assert.equal(diff.originalStats?.filled, 3);
  assert.deepEqual(diff.recomputedStats, expectedCoverage.first.stats);
  const unavailable = await sample(db, first, (logs) => {
    logs[1].fields.filledAt = "2026-12-04";
  });
  await invalid("unverified-fill-time", (r) => {
    r.run.snapshotId = r.snapshotId = unavailable.snapshotId;
  });
  await invalid("invalid-capture", (r) => {
    Object.assign(r.run, {
      start: "2026-11-20T07:00:00+08:00",
      end: "2026-11-27T07:00:00+08:00",
    });
  });
  const dates = structuredClone(data);
  dates.run = {
    ...run,
    snapshotId: dates.snapshotId,
    start: "2026-12-05",
    end: "2026-12-11",
  };
  const dateMismatch = await one(db, await insert(db, dates, admin));
  assert.equal(dateMismatch.classification, "gap");
  assert.equal(dateMismatch.reason, "statistics-mismatch");
  assert.equal(
    (await db.query("SELECT id FROM published_reports")).rows.length,
    ids.length + 1,
  );
  assert.deepEqual((await db.query("SELECT * FROM reconciled_weeks")).rows, []);
  assert.deepEqual(
    (await db.query("SELECT * FROM okr_week_versions")).rows,
    [],
  );
  const good = await insert(db, data, admin);
  assert.equal((await one(db, good)).classification, "friday");
  await db.query(
    "UPDATE okr_logs SET filled_at=filled_at + interval '1 microsecond' WHERE snapshot_id=$1 AND record_id='start'",
    [data.snapshotId],
  );
  assert.equal((await one(db, good)).reason, "snapshot-mismatch");
  assert.deepEqual((await db.query("SELECT * FROM reconciled_weeks")).rows, []);
});

test("D09 · 业务日期缺失、0 进度及微秒采集保真，归档异常不能产生周记录", async (t) => {
  const { db, admin } = await setup();
  t.after(() => db.close());
  const period = { ...first, readEnd: "2026-12-11T07:05:00.000001+08:00" };
  const data = await reportFor(db, period);
  const id = await insert(db, data, admin, period.readEnd);
  const invalid = await insert(db, data, admin, first.readEnd);
  assert.equal((await one(db, invalid)).reason, "invalid-capture");
  const old = await one(db, id, "check");
  assert.equal(old.classification, "friday");
  await db.exec(`CREATE FUNCTION lose_links() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.log_id='shared' AND NEW.kr_id='A' THEN RETURN NULL; END IF; RETURN NEW; END $$;
    CREATE TRIGGER lose_links BEFORE INSERT ON okr_week_hits FOR EACH ROW EXECUTE FUNCTION lose_links()`);
  assert.equal((await one(db, id)).reason, "archive-mismatch");
  assert.deepEqual(
    (await db.query("SELECT * FROM okr_week_versions")).rows,
    [],
  );
  await db.exec("DROP TRIGGER lose_links ON okr_week_hits");
  const result = await one(db, id);
  assert.equal(result.classification, "friday");
  const week = await readWeek(db, result.weekVersionId!);
  assert.equal(week.status, "complete");
  assert.equal(week.logs[0].reportedProgress, 0);
  assert.equal(week.logs[0].date, null);
  assert.equal(week.observedAt, "2026-12-10T23:05:00.000001Z");
  assert.equal((await one(db, id, "check")).status, "skipped");
  await db.exec(
    "UPDATE okr_week_versions SET observed_at=observed_at+interval '1 microsecond'",
  );
  assert.equal((await one(db, id, "check")).reason, "archive-mismatch");
  await db.exec(
    "UPDATE okr_week_versions SET observed_at=observed_at-interval '1 microsecond'",
  );
  await db.exec(
    "DELETE FROM okr_week_hits WHERE log_id='shared' AND kr_id='A'",
  );
  assert.deepEqual((await readWeek(db, week.id)).stats, week.stats);
  assert.equal((await one(db, id)).reason, "archive-mismatch");
  assert.deepEqual((await db.query("SELECT * FROM reconciled_weeks")).rows, []);
});
