import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { Client } from "pg";
import { applyMigrations } from "../lib/migrations";
import { backfillSnapshots } from "../lib/okr-backfill";
import { readSnapshotGraph } from "../lib/okr-graph";
import { readWeek } from "../lib/okr-week";
import { backfillReports } from "../lib/report-backfill";
import { readReportPage } from "../lib/report-page";
import { defaultReportSchedule } from "../lib/schedule-time";
import { decrypt, encrypt, verifyPassword } from "../lib/security";
import { defaultSystemInstruction } from "../lib/system-instruction";
import {
  querySourceReports,
  queryWeekDetails,
  queryWeeks,
} from "../lib/week-query";
import {
  expectedCoverage,
  fridayPeriods,
  weeklySource,
} from "./database-fixtures";
import { seedV10 } from "./database-v10";
import { run } from "./fixtures";
import { checksums, recoveryDatabase } from "./recovery-db";
import { seedV21, type FixtureDatabase } from "./v21";

const year = fridayPeriods.newYear;
const viewAt = () =>
  new Date(Math.max(Date.parse(year.readEnd), Date.now()) + 3600000);

function connection(db: Client) {
  const tx = { query: db.query.bind(db), exec: (sql: string) => db.query(sql) };
  return {
    ...tx,
    async transaction(fn: Parameters<FixtureDatabase["transaction"]>[0]) {
      await db.query("BEGIN");
      try {
        await fn(tx);
        await db.query("COMMIT");
      } catch (err) {
        await db.query("ROLLBACK");
        throw err;
      }
    },
  };
}

async function migrate(db: Client) {
  const applied: string[] = [];
  const c = connection(db);
  await c.transaction(() => applyMigrations(c, (name) => applied.push(name)));
  return applied;
}

async function backfill(db: Client, snapshots: number) {
  const pointers = () =>
    db.query("SELECT * FROM app_state").then((r) => r.rows);
  const before = await pointers();
  const check = await backfillSnapshots(db, { mode: "check" });
  assert.equal(check.dateOnly, 3);
  assert.equal(check.otherMissing, snapshots === 3 ? 16 : 0);
  let after = "";
  await assert.rejects(
    backfillSnapshots(db, { mode: "apply" }, ({ id, status }) => {
      assert.equal(status, "success");
      after = id;
      throw new Error("已提交后中断");
    }),
    /已提交后中断/,
  );
  assert.equal(
    (await backfillSnapshots(db, { mode: "apply", after })).success,
    snapshots - 1,
  );
  assert.equal(
    (await backfillSnapshots(db, { mode: "apply" })).skipped,
    snapshots,
  );

  // A classified gap is not a CLI error. Block the switch even on exit code 0.
  const [draft] = (
    await db.query(
      "SELECT id,data FROM reports WHERE data->>'model'='未发布草稿'",
    )
  ).rows;
  await db.query(
    "UPDATE reports SET data=jsonb_set(data,'{stats,filled}','99') WHERE id=$1",
    [draft.id],
  );
  const failed = await backfillReports(
    db,
    { mode: "check", report: draft.id },
    (e) => {
      assert.equal(e.reason, "statistics-mismatch");
    },
  );
  assert.equal(failed.gap, 1);
  assert.equal(failed.error, 0);
  await db.query("UPDATE reports SET data=$1 WHERE id=$2", [
    draft.data,
    draft.id,
  ]);
  const clean = await backfillReports(db, { mode: "check" });
  assert.deepEqual(
    [clean.error, clean.gap, clean.dates, clean.draft, clean.friday],
    [0, 0, 2, 1, 0],
  );
  const batch = await backfillReports(db, { mode: "apply", limit: 1 });
  assert.equal(
    (await backfillReports(db, { mode: "apply", after: batch.after! })).success,
    2,
  );
  assert.equal((await backfillReports(db, { mode: "apply" })).skipped, 3);
  assert.deepEqual(await pointers(), before);
  await switchReads(db, before[0].snapshot_id);
  assert.equal(await readReportPage(db, draft.id, "member"), null);
  assert.equal(
    (await readReportPage(db, null, "member"))?.id,
    before[0].report_id,
  );
}

// Only the test transport handles the mock four-table and model requests.
async function worker(db: Client, at: string, jobs: number) {
  const child = fork("tests/friday-worker.ts", [], {
    execArgv: ["--import", "tsx"],
    env: {
      ...process.env,
      OKR_TEST_SYNC_MODE: "new-year",
      OKR_TEST_SYNC_NOW: at,
      OKR_TEST_DRAFT_MODE: "ok",
    },
  });
  const exit = once(child, "exit");
  try {
    for (let i = 0; i < 300 && child.exitCode === null; i++) {
      const { rows } = await db.query("SELECT status,error FROM jobs");
      for (const job of rows) assert.notEqual(job.status, "failed", job.error);
      if (rows.length === jobs && rows.every((j) => j.status === "succeeded"))
        return;
      await wait(50);
    }
    assert.fail("任务未完成 " + at);
  } finally {
    child.kill("SIGTERM");
    await exit;
  }
}

async function switchReads(db: Client, id: string) {
  process.env.OKR_GRAPH_READ = "legacy";
  const old = await readSnapshotGraph(db, id, "member");
  assert.ok(old);
  old.snapshot.extractedAt = new Date(old.snapshot.extractedAt).toISOString();
  delete process.env.OKR_GRAPH_READ;
  const current = await readSnapshotGraph(db, id, "member");
  assert.ok(current);
  // The canvas uses membership for filters. Keep roots and child order exact.
  for (const f of [...old.filters, ...current.filters]) f.ids.sort();
  assert.deepEqual(current, old);
}

async function release(db: Client, admin: string) {
  const { pool } = await import("../lib/db");
  try {
    const { saveSyncSchedule, dispatchScheduledSync } =
      await import("../lib/sync-schedule");
    const { saveFridayReportSettings, dispatchFridayReport } =
      await import("../lib/friday-reports");
    const { dispatchScheduledReport } = await import("../lib/report-schedule");
    const { reviewReport, updateReport } = await import("../lib/report-review");
    const configId = randomUUID();
    const source = structuredClone(weeklySource);
    source.encryptedSecret = encrypt("mock");
    source.tables.logs.fields.filledAt = {
      id: "filledAt",
      type: 5,
      verifiedFirstFill: true,
    };
    await db.query(
      "INSERT INTO configurations(id,kind,name,version,data) VALUES ($1,'source','模拟',2,$2)",
      [configId, source],
    );
    await db.query(
      "INSERT INTO jobs(id,kind,status,input) VALUES ($1,'sync','queued',$2)",
      [randomUUID(), { configId }],
    );
    const start = "2026-12-31T23:50:00+08:00";
    await worker(db, start, 1);
    await saveFridayReportSettings({
      modelId: run.modelId,
      workflowId: run.workflowId,
    });
    for (const purpose of ["daily", "friday"] as const)
      await saveSyncSchedule(
        { enabled: true, configId },
        new Date(start),
        purpose,
      );
    await worker(db, "2027-01-01T00:00:00+08:00", 2);
    await worker(db, year.end, 4);
    for (const purpose of ["daily", "friday"] as const)
      assert.equal(
        await dispatchScheduledSync(new Date(year.readEnd), purpose),
        null,
      );
    assert.equal(await dispatchFridayReport(), null);
    assert.equal(await dispatchScheduledReport(new Date(year.end)), null);
    const { rows } = await db.query(
      "SELECT id,week_version_id FROM reports WHERE week_version_id IS NOT NULL",
    );
    assert.equal(rows.length, 1);
    const first = rows[0].id;
    const token = randomUUID();
    await db.query("INSERT INTO sessions VALUES($1,$2,'infinity')", [
      token,
      admin,
    ]);
    const preview = async (baseId: string) => ({
      baseId,
      previewToken: (await reviewReport(baseId, admin)).review.previewToken,
    });
    const edit = async (id: string, label: string) =>
      (
        await updateReport(
          "revisions",
          id,
          {
            ...(await preview(id)),
            entries: [
              {
                krId: "A",
                summary: label + "摘要",
                signals: { risk: label + "分析" },
              },
            ],
            meetingFocus: { risks: [label + "重点"] },
          },
          admin,
          token,
        )
      ).id;
    const published = await edit(first, "已核");
    const body = { ...(await preview(published)), confirmed: true };
    for (let i = 0; i < 2; i++)
      await updateReport("publish", published, body, admin, token);
    const pending = await edit(published, "待核");
    const week = await readWeek(db, rows[0].week_version_id);
    assert.equal(week.status, "complete");
    assert.deepEqual(week.stats, expectedCoverage.first.stats);
    assert.deepEqual(
      week.logs.map((l) => l.recordId),
      expectedCoverage.first.logs,
    );
    assert.deepEqual([week.start, week.end], [year.start, year.end]);
    assert.ok(week.dueSnapshotId);
    const now = new Date(year.readEnd);
    for (const purpose of ["daily", "friday"] as const)
      await saveSyncSchedule({ enabled: false }, now, purpose);
    assert.equal(
      (await db.query("SELECT 1 FROM sync_schedule WHERE next_run_at IS NULL"))
        .rowCount,
      2,
    );
    await switchReads(db, week.dueSnapshotId);
    const selected = { count: 1, cutoffDate: week.cutoffDate };
    const [visible] = (await queryWeeks(db, selected, viewAt())).weeks;
    assert.equal(visible.status, "published");
    assert.equal(visible.reportId, published);
    for (const purpose of ["daily", "friday"] as const)
      await saveSyncSchedule({ enabled: true, configId }, now, purpose);
    return { published, pending, week };
  } finally {
    await pool.end();
  }
}

async function restored(
  db: Client,
  { published, pending, week }: Awaited<ReturnType<typeof release>>,
) {
  const schedule = (
    await db.query(
      `SELECT purpose,next_run_at FROM sync_schedule ORDER BY purpose`,
    )
  ).rows;
  assert.deepEqual(schedule, [
    { purpose: "daily", next_run_at: new Date("2027-01-02T00:00:00+08:00") },
    { purpose: "friday", next_run_at: new Date("2027-01-08T07:00:00+08:00") },
  ]);
  assert.equal(
    (await db.query("SELECT chat_model_id FROM app_state")).rows[0]
      .chat_model_id,
    run.modelId,
  );
  assert.deepEqual(await readWeek(db, week.id), week);
  const pair = (
    await db.query(
      `SELECT filled_at_source,filled_at_precision,filled_at_raw,filled_at
    FROM okr_logs WHERE snapshot_id=$1 AND record_id IN ('shared','cutoff') ORDER BY filled_at`,
      [week.dueSnapshotId],
    )
  ).rows;
  assert.deepEqual(
    pair,
    [Date.parse(year.end) - 1, Date.parse(year.end)].map((at) => ({
      filled_at_source: "filledAt",
      filled_at_precision: "millisecond",
      filled_at_raw: String(at),
      filled_at: new Date(at),
    })),
  );
  const ref = {
    cutoffDate: week.cutoffDate,
    weekVersionId: week.id,
    kind: "logs",
  };
  const detail = await queryWeekDetails(
    db,
    { ...ref, reportId: published },
    viewAt(),
  );
  assert.deepEqual(detail?.week.stats, expectedCoverage.first.stats);
  assert.equal(
    await queryWeekDetails(db, { ...ref, reportId: pending }, viewAt()),
    null,
  );
  assert.equal(await readReportPage(db, pending, "member"), null);
  assert.equal(
    (
      await db.query(
        "SELECT review_status FROM report_review_state WHERE id=$1",
        [pending],
      )
    ).rows[0].review_status,
    "pending",
  );
  for (const [id, label] of [
    [published, "已核"],
    [pending, "待核"],
  ]) {
    const page = await readReportPage(
      db,
      id,
      id === published ? "member" : "preview",
    );
    assert.ok(page);
    const entry = page.data.entries.find((e) => e.node.id === "A")!;
    assert.equal(entry.analysis.summary, label + "摘要");
    assert.equal(entry.analysis.signals.risk, label + "分析");
    assert.equal(page.data.meetingFocus!.risks[0].text, label + "重点");
    assert.equal(
      entry.logs.find((l) => l.recordId === "shared")?.body,
      "联合验证仍需测试环境",
    );
  }
  const [old] = (
    await db.query(`SELECT m.content,h.sources->0->>'versionId' AS id FROM chat_messages h
    JOIN memories m USING(account_id) JOIN conversations c ON c.id=h.conversation_id AND c.account_id=h.account_id
    WHERE h.role='assistant'`)
  ).rows;
  assert.equal(old.content, "模拟偏好");
  assert.equal(
    (await querySourceReports(db, [old.id])).get(old.id)?.start,
    run.start,
  );
  await worker(db, "2027-01-02T00:00:00+08:00", 5);
  const [state] = (
    await db.query(`SELECT report_id,(SELECT count(*)::int FROM publications) AS releases,
    (SELECT count(*)::int FROM friday_drafts) AS drafts,(SELECT count(*)::int FROM sync_runs) AS captures
    FROM app_state`)
  ).rows;
  assert.deepEqual(state, {
    report_id: published,
    releases: 2,
    drafts: 1,
    captures: 3,
  });
  const [{ snapshot_id }] = (
    await db.query("SELECT snapshot_id FROM app_state")
  ).rows;
  assert.notEqual(snapshot_id, week.dueSnapshotId);
  await switchReads(db, snapshot_id);
  assert.equal((await backfillSnapshots(db, { mode: "check" })).skipped, 7);
  assert.equal((await backfillReports(db, { mode: "check" })).skipped, 3);
}

for (const [version, seed] of [
  [4, seedV21],
  [10, seedV10],
] as const)
  test(
    "D18 · " +
      (version === 4 ? "V2.1 (004)" : "010") +
      " 冷备、增量升级、两阶段回填及恢复",
    async (t) => {
      process.env.APP_ENCRYPTION_KEY = randomBytes(32).toString("hex");
      const open = await recoveryDatabase(t);
      const password = randomUUID(),
        modelKey = randomUUID();
      const original = await open("original", null, async (db) => {
        const ids = await seed(connection(db), password);
        await db.query(
          `INSERT INTO configurations(id,kind,name,version,data) VALUES
        ($1,'model','模拟',1,$2),($3,'workflow','模拟',1,$4)`,
          [
            run.modelId,
            {
              name: "模拟",
              model: "test",
              baseUrl: "https://weekly.invalid/v1",
              encryptedKey: encrypt(modelKey),
            },
            run.workflowId,
            defaultSystemInstruction,
          ],
        );
        await db.query(
          "INSERT INTO report_schedule(id,config,next_run_at) VALUES(1,$1,$2)",
          [
            {
              ...defaultReportSchedule,
              weekday: 5,
              time: "07:00",
              enabled: true,
              modelId: run.modelId,
            },
            year.end,
          ],
        );
        if ("member_id" in ids) {
          await db.query("UPDATE app_state SET chat_model_id=$1", [
            run.modelId,
          ]);
          await db.query(
            `INSERT INTO chat_messages(id,account_id,conversation_id,request_id,role,content,status,sources)
          SELECT $1,account_id,conversation_id,request_id,'assistant','已核对','completed',$2 FROM chat_messages`,
            [
              randomUUID(),
              JSON.stringify([
                {
                  type: "report",
                  versionId: ids.current_id,
                  period: { start: run.start, end: run.end },
                  target: { type: "summary" },
                },
              ]),
            ],
          );
        }
        return checksums(db);
      });
      const updated = await open("upgrade", "original", async (db) => {
        assert.deepEqual(await checksums(db), original);
        const migrations = await migrate(db);
        assert.equal(migrations[0].slice(0, 3), version === 4 ? "005" : "011");
        assert.ok(migrations.some((m) => m.startsWith("020_")));
        await db.query(
          "UPDATE report_schedule SET config=jsonb_set(config,'{enabled}','false'),next_run_at=NULL",
        );
        await backfill(db, version === 4 ? 1 : 3);
        const admin = (
          await db.query("SELECT id FROM admins WHERE role='admin'")
        ).rows[0].id;
        const released = version === 10 ? await release(db, admin) : null;
        return { released, hashes: await checksums(db) };
      });
      await open("restore", "upgrade", async (db) => {
        assert.deepEqual(await migrate(db), []);
        assert.deepEqual(await checksums(db), updated.hashes);
        const [user] = (
          await db.query(
            "SELECT password_hash FROM admins WHERE role='admin' AND enabled",
          )
        ).rows;
        assert.ok(verifyPassword(password, user.password_hash));
        const [model] = (
          await db.query("SELECT data FROM configurations WHERE id=$1", [
            run.modelId,
          ])
        ).rows;
        assert.ok(decrypt(model.data.encryptedKey) === modelKey);
        if (updated.released) await restored(db, updated.released);
        t.diagnostic(Object.keys(updated.hashes).length + " 张业务表逐行一致");
      });
    },
  );
