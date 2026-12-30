import { syntheticQueries } from "./chat-queries";
// Explicit PostgreSQL rehearsal. Never use an existing cluster or run a legacy worker.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { Client } from "pg";
import type { WeekSource } from "../lib/conversations";
import { normalize, sourceKey, type RecordRow } from "../lib/feishu";
import { reconcileLogCreation } from "../lib/log-created-times";
import { applyMigrations } from "../lib/migrations";
import { calculateCoverage, fridayRuleVersion } from "../lib/okr-coverage";
import { writeSnapshot } from "../lib/okr-snapshot";
import { readReportPage } from "../lib/report-page";
import { generate, projectSelection } from "../lib/reports";
import { defaultReportSchedule } from "../lib/schedule-time";
import { digest, encrypt } from "../lib/security";
import { defaultSystemInstruction } from "../lib/system-instruction";
import { queryWeekRange, queryWeeks, queryWeekSource } from "../lib/week-query";
import { weekSourcePath } from "../public/report-format.js";
import {
  expectedCoverage,
  fridayPeriods,
  weeklySnapshot,
  weeklySource,
} from "./database-fixtures";
import { mockModel, run } from "./fixtures";
import { checksums, recoveryDatabase } from "./recovery-db";
import { seedV21 } from "./v21";

const hour = 3600000;
const lastFriday = Date.parse("2026-12-25T07:00:00+08:00");
const at = (week: number) => lastFriday + (74 + week * 168) * hour;
const key = sourceKey(weeklySource, "test");
const config = randomUUID();
const token = randomUUID();
const member = randomUUID();
const chat = randomUUID();
const origin = "http://localhost:3000";
const imported = Array.from({ length: 501 }, (_, i) => ({
  record_id: "import-" + i,
  fields: { date: lastFriday - 300 * hour + i, krIds: [], body: "" },
}));

async function transaction<T>(db: Client, work: () => Promise<T>) {
  await db.query("BEGIN");
  try {
    const result = await work();
    await db.query("COMMIT");
    return result;
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  }
}

function connection(db: Client) {
  return { query: db.query.bind(db), exec: (sql: string) => db.query(sql) };
}

async function migrate(db: Client) {
  const files: string[] = [];
  await transaction(db, () =>
    applyMigrations(connection(db), (name) => files.push(name)),
  );
  return files;
}

async function seed020(db: Client) {
  const c = connection(db);
  const old = await seedV21({
    ...c,
    transaction: (fn) => fn(c),
  });
  const files = (await readdir("migrations"))
    .filter((f) => /^\d{3}_.*\.sql$/.test(f) && f >= "005" && f < "021")
    .sort();
  assert.equal(files.length, 16);
  for (const name of files) {
    await db.query(await readFile("migrations/" + name, "utf8"));
    await db.query("INSERT INTO schema_migrations VALUES($1)", [name]);
  }
  const source = structuredClone(weeklySource);
  source.encryptedSecret = encrypt("local");
  source.tables.logs.fields.filledAt = {
    id: "date",
    type: 5,
    verifiedFirstFill: true,
  };
  const model = {
    name: "模拟",
    model: "mock",
    baseUrl: "https://weekly.invalid/v1",
    encryptedKey: encrypt("local"),
  };
  await db.query(
    `INSERT INTO configurations(id,kind,name,version,data) VALUES
      ($1,'source','模拟',1,$2),($3,'model','模拟',1,$4),($5,'workflow','模拟',1,$6)`,
    [
      config,
      source,
      run.modelId,
      model,
      run.workflowId,
      defaultSystemInstruction,
    ],
  );
  await db.query("INSERT INTO sessions VALUES($1,$2,'infinity')", [
    digest(token),
    old.adminId,
  ]);
  await db.query(
    `WITH account AS (
    INSERT INTO admins(id,username,password_hash,role) VALUES(gen_random_uuid(),'member','unused','member') RETURNING id
    ) INSERT INTO sessions SELECT $1,id,'infinity' FROM account`,
    [digest(member)],
  );
  await db.query(
    "INSERT INTO friday_report_settings(model_id,workflow_id) VALUES($1,$2)",
    [run.modelId, run.workflowId],
  );
  await db.query("INSERT INTO report_schedule(id,config) VALUES(1,$1)", [
    { ...defaultReportSchedule, frequency: "daily" },
  ]);
  await db.query(
    "INSERT INTO sync_schedule(purpose,source_key,config_id,next_run_at) VALUES('friday',$1,$2,$3)",
    [key, config, new Date(lastFriday)],
  );

  // Use only columns available at 020. The current archive writer requires 024.
  async function friday(i: 1 | 2) {
    const { start, end, readEnd } =
      i === 1 ? fridayPeriods.first : fridayPeriods.second;
    const cutoffDate = end.slice(0, 10);
    const raw = weeklySnapshot(i).raw as Record<string, RecordRow[]>;
    if (i === 2) raw.logs.push(...imported);
    for (const r of raw.logs) r.fields.filledAt = r.fields.date;
    const data = normalize(source, raw, {});
    data.sourceKey = key;
    data.graph.snapshot.readStartedAt = end;
    data.graph.snapshot.extractedAt = data.extractedAt = readEnd;
    const snapshotId = randomUUID(),
      weekVersionId = randomUUID(),
      syncRunId = randomUUID();
    const reportId = randomUUID(),
      job = randomUUID(),
      sync = randomUUID();
    await writeSnapshot(db, snapshotId, data, config);
    const result = await calculateCoverage(db, {
      sourceKey: key,
      dueSnapshotId: snapshotId,
      logSnapshotId: snapshotId,
      period: { kind: "friday", cutoffDate },
    });
    assert.equal(result.status, "complete");
    const expected = i === 1 ? expectedCoverage.first : expectedCoverage.second;
    assert.deepEqual(result.stats, expected.stats);
    assert.deepEqual(
      result.logs.map((l) => l.recordId),
      expected.logs,
    );
    await db.query(
      `INSERT INTO okr_week_versions(id,source_key,period_start,period_end,rule_version,statuses,kind,
        due_snapshot_id,log_snapshot_id,read_started_at,observed_at,stats,gaps)
      VALUES($1,$2,$3,$4,$5,'["进行中"]','regular',$6,$6,$4,$7,$8,'[]')`,
      [
        weekVersionId,
        key,
        start,
        end,
        fridayRuleVersion,
        snapshotId,
        readEnd,
        result.stats,
      ],
    );
    await db.query(
      "INSERT INTO okr_week_krs(version_id,kr_id,due_snapshot_id) SELECT $1,unnest($2::text[]),$3",
      [weekVersionId, result.rows.map((r) => r.id), snapshotId],
    );
    await db.query(
      `INSERT INTO okr_week_logs SELECT $1,$2,id,$3,n-1 FROM unnest($4::text[]) WITH ORDINALITY AS t(id,n)`,
      [weekVersionId, key, snapshotId, expected.logs],
    );
    await db.query(
      `INSERT INTO okr_week_hits SELECT w.version_id,k.kr_id,w.log_id,w.log_snapshot_id
      FROM okr_week_logs w JOIN okr_log_krs k ON k.snapshot_id=w.log_snapshot_id AND k.log_id=w.log_id
      JOIN okr_week_krs d ON d.version_id=w.version_id AND d.kr_id=k.kr_id WHERE w.version_id=$1`,
      [weekVersionId],
    );
    const input = {
      ...run,
      start,
      end,
      weekVersionId,
      snapshotId,
      syncRunId,
      sourceKey: key,
      logSnapshotId: snapshotId,
      ruleVersion: fridayRuleVersion,
      weekKind: "regular",
      scheduledAt: new Date(end).toISOString(),
      modelVersion: 1,
      instructionVersion: 1,
    };
    const logs = result.logs.map((l) => ({ ...l, snapshotId }));
    const report = await generate(
      {
        ...data,
        weeklyStats: projectSelection(
          data.graph.nodes,
          { ...result, logs },
          true,
        ),
      },
      input,
      model,
      defaultSystemInstruction,
      1,
      async () => {},
      mockModel(),
    );
    await db.query(
      `INSERT INTO jobs(id,kind,status,input,output) VALUES
      ($1,'sync','succeeded',$2,$3),($4,'report','succeeded',$5,$6)`,
      [
        sync,
        { configId: config, syncRunId },
        { snapshotId, weekVersionId },
        job,
        input,
        { reportId },
      ],
    );
    await db.query(
      `INSERT INTO sync_runs(id,purpose,source_key,config_id,scheduled_at,job_id,snapshot_id,week_version_id)
      VALUES($1,'friday',$2,$3,$4,$5,$6,$7)`,
      [syncRunId, key, config, end, sync, snapshotId, weekVersionId],
    );
    await db.query("INSERT INTO friday_drafts VALUES($1,$2,$3,$4,$5,$6)", [
      weekVersionId,
      syncRunId,
      snapshotId,
      run.modelId,
      run.workflowId,
      job,
    ]);
    await db.query(
      "INSERT INTO reports(id,job_id,snapshot_id,week_version_id,data) VALUES($1,$2,$3,$4,$5)",
      [reportId, job, snapshotId, weekVersionId, report],
    );
    return { reportId, weekVersionId, cutoffDate, snapshotId };
  }
  const first = await friday(1);
  const pending = await friday(2);
  const foreign = weeklySnapshot(1);
  foreign.sourceKey = sourceKey(weeklySource, "other");
  await writeSnapshot(db, randomUUID(), foreign);
  await db.query(
    `INSERT INTO publications(id,report_id,admin_id,reviewer_id,created_at,reviewed_at,week_version_id,publication_order,preview_hash)
      VALUES($1,$2,$3,$3,$4,$4,$5,1,'mock')`,
    [
      randomUUID(),
      first.reportId,
      old.adminId,
      fridayPeriods.first.readEnd,
      first.weekVersionId,
    ],
  );
  await db.query("UPDATE app_state SET snapshot_id=$1", [pending.snapshotId]);
  const [week] = (
    await queryWeeks(db, { count: 1, cutoffDate: first.cutoffDate })
  ).weeks;
  assert.equal(week.status, "published");
  const citation: WeekSource = {
    type: "week",
    cutoffDate: first.cutoffDate,
    reportId: first.reportId,
    weekVersionId: first.weekVersionId,
    versionId: first.reportId,
    period: { start: week.start, end: week.end },
    observedAt: week.observedAt,
    publishedAt: week.publishedAt,
    kind: "logs",
    krId: "A",
    logId: "shared",
    target: { type: "kr", id: "A" },
  };
  await db.query(
    "INSERT INTO conversations(id,account_id,title) VALUES($1,$2,'上周填写率')",
    [chat, old.adminId],
  );
  await db.query(
    `INSERT INTO chat_messages(id,account_id,conversation_id,request_id,role,content,status,sources)
    VALUES($1,$2,$3,$4,'assistant','两项已填，66.7%','completed',$5)`,
    [randomUUID(), old.adminId, chat, randomUUID(), JSON.stringify([citation])],
  );
  return {
    admin: old.adminId,
    daily: old.revisedId,
    foreignLogs: foreign.logs.length,
    first,
    pending,
    citation,
    link: weekSourcePath(citation),
  };
}

type Legacy = Awaited<ReturnType<typeof seed020>>;

async function history(db: Client, old: Legacy) {
  const [week, draft] = (
    await queryWeeks(db, { count: 2, cutoffDate: old.pending.cutoffDate })
  ).weeks;
  assert.equal(week.status, "published");
  assert.equal(week.reportId, old.first.reportId);
  assert.deepEqual(week.stats, expectedCoverage.first.stats);
  assert.equal(draft.status, "unavailable");
  const { rows } = await db.query(
    `SELECT r.id,r.data,s.review_status,v.stats,v.rule_version,p.id AS event,p.publication_order
    FROM reports r JOIN report_review_state s ON s.id=r.id
    LEFT JOIN okr_week_versions v ON v.id=r.week_version_id LEFT JOIN publications p ON p.report_id=r.id
    WHERE r.id=ANY($1) ORDER BY r.id`,
    [[old.daily, old.pending.reportId, old.first.reportId]],
  );
  assert.equal(
    rows.find((r) => r.id === old.pending.reportId).review_status,
    "pending",
  );
  const { rows: daily } = await db.query(
    "SELECT a.report_id,a.report_epoch,r.* FROM app_state a CROSS JOIN report_schedule r",
  );
  assert.equal(daily[0].report_id, old.daily);
  return {
    week,
    rows,
    daily,
    chat: (await db.query("SELECT sources FROM chat_messages")).rows,
  };
}

async function backfill(db: Client, old: Legacy) {
  const data = weeklySnapshot(2);
  const raw = data.raw as Record<string, RecordRow[]>;
  raw.logs = [
    ...raw.logs.filter((r) => r.record_id !== "previous"),
    ...imported,
  ].map((r) => ({ ...r, created_time: Number(r.fields.date) - hour }));
  raw.logs.push({
    record_id: "new",
    created_time: lastFriday - 3 * hour,
    fields: { body: "新增" },
  });
  const snapshot = normalize(weeklySource, raw, {});
  snapshot.sourceKey = key;
  snapshot.graph.snapshot.readStartedAt =
    snapshot.graph.snapshot.extractedAt =
    snapshot.extractedAt =
      new Date().toISOString();
  const id = randomUUID();
  await transaction(db, () => writeSnapshot(db, id, snapshot, config));
  const counts = await reconcileLogCreation(db, id, "check");
  assert.equal(counts.valid, 510);
  assert.equal(counts.absent, 2);
  assert.equal(counts.new, 1);
  assert.equal(counts.source_changed, old.foreignLogs);
  const apply = () =>
    transaction(db, () => reconcileLogCreation(db, id, "apply"));
  assert.deepEqual(await apply(), counts);
  const foreign = await db.query(
    "SELECT FROM okr_log_creation_evidence WHERE source_key<>$1 AND issue='missing' AND created_at IS NULL",
    [key],
  );
  assert.equal(foreign.rowCount, old.foreignLogs);
  const saved = await checksums(db);
  assert.deepEqual(await apply(), counts);
  assert.deepEqual(await checksums(db), saved);
  await transaction(db, () =>
    writeSnapshot(db, randomUUID(), snapshot, config),
  );
  assert.equal(
    (await db.query("SELECT 1 FROM okr_log_created_times")).rowCount,
    510,
  );
  const { rows } = await db.query(
    `SELECT e.record_id,e.issue,e.created_at,l.filled_at
    FROM okr_log_creation_evidence e JOIN okr_logs l USING(snapshot_id,record_id) WHERE e.snapshot_id=$1`,
    [old.pending.snapshotId],
  );
  assert.equal(rows.length, 510);
  for (const r of rows) {
    if (r.record_id === "previous") {
      assert.equal(r.issue, "missing");
      assert.equal(r.created_at, null);
    } else {
      assert.equal(r.issue, null);
      assert.equal(+r.created_at, +r.filled_at - hour);
    }
  }
}

test("S13 · 020 升级、双 Worker 争用与两份停机备份恢复", async (t) => {
  assert.ok(process.env.OKR_D18_PG_BIN, "请指定 PostgreSQL 18 的 bin 绝对路径");
  process.env.APP_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  process.env.APP_ORIGIN = origin;
  const open = await recoveryDatabase(t);
  t.mock.timers.enable({ apis: ["Date"], now: lastFriday - hour });
  const original = await open("v020", null, async (db) => {
    const old = await transaction(db, () => seed020(db));
    return { old, rows: await history(db, old), all: await checksums(db) };
  });
  const { old } = original;
  const after = await open("upgrade", "v020", async (db) => {
    assert.deepEqual(await checksums(db), original.all);
    assert.deepEqual(
      (await migrate(db)).slice(0, 7).map((f) => f.slice(0, 3)),
      ["021", "022", "023", "024", "025", "026", "027"],
    );
    const upgraded = await checksums(db);
    assert.deepEqual(await migrate(db), []);
    assert.deepEqual(await checksums(db), upgraded);
    assert.deepEqual(await history(db, old), original.rows);
    await backfill(db, old);
    assert.deepEqual(await history(db, old), original.rows);
    assert.equal((await db.query("SELECT FROM okr_week_rules")).rowCount, 0);
    t.diagnostic("补全旧观测 509 条，异源隔离，消失记录留缺，重复回填无变动");
    const { pool } = await import("../lib/db");
    try {
      await rehearse(db, old, t);
    } finally {
      await pool.end();
    }
    assert.deepEqual(await history(db, old), original.rows);
    return checksums(db);
  });
  await open("retained", "upgrade", async (db) => {
    assert.deepEqual(await checksums(db), after);
    assert.deepEqual(await migrate(db), []);
    assert.deepEqual(await history(db, old), original.rows);
    const [current] = (await db.query("SELECT report_id FROM okr_week_current"))
      .rows;
    const report = await readReportPage(db, current.report_id, "member");
    assert.equal(report?.data.entries[0].logs[0].body, "复核后补充");
  });
  await open("rollback", "v020-backup", async (db) => {
    await db.query("SET default_transaction_read_only=on");
    assert.deepEqual(await checksums(db), original.all);
    assert.deepEqual(await history(db, old), original.rows);
    assert.equal(
      (await db.query("SELECT to_regclass('okr_week_rules') AS rules")).rows[0]
        .rules,
      null,
    );
    assert.equal(
      +(
        await db.query(
          "SELECT next_run_at FROM sync_schedule WHERE purpose='friday'",
        )
      ).rows[0].next_run_at,
      lastFriday,
    );
  });
  t.diagnostic(
    "逐表核对旧库 " +
      Object.keys(original.all).length +
      " 张，升级库 " +
      Object.keys(after).length +
      " 张",
  );
});

async function verifyLegacy(db: Client, old: Legacy) {
  const { getConversation } = await import("../lib/conversations");
  const [m] = (await getConversation(old.admin, chat)).messages;
  assert.deepEqual(m.sources, [old.citation]);
  assert.equal(weekSourcePath(m.sources[0]), old.link);
  const { snapshotId, ...ref } = old.first;
  const pinned = await queryWeekSource(db, ref);
  assert.deepEqual(pinned?.report.data.stats, expectedCoverage.first.stats);
  const kr = pinned?.report.data.entries.find(
    (e) => e.node.id === old.citation.krId,
  );
  assert.equal(
    kr?.logs.find((l) => l.recordId === old.citation.logId)?.body,
    "联合验证仍需测试环境",
  );
  assert.equal((await readReportPage(db, null, "member"))?.id, old.daily);
  assert.equal(await readReportPage(db, old.pending.reportId, "member"), null);
}

// Wait for both production schedulers to block on app_state, then for both
// claimers to block on the queue lock. Includes a real scheduler pass on restart.
async function workers(
  db: Client,
  logs: RecordRow[],
  reads: number,
  jobs: number,
  race: (() => Promise<Response>)[] = [],
) {
  const done = async () => {
    const { rows } = await db.query("SELECT status,error FROM jobs");
    for (const job of rows) assert.notEqual(job.status, "failed", job.error);
    return rows.filter((j) => j.status === "succeeded").length;
  };
  const target = (await done()) + jobs;
  const calls: string[] = [];
  await db.query(
    "BEGIN; SELECT pg_advisory_xact_lock(726453); SAVEPOINT start; SELECT id FROM app_state WHERE id=1 FOR UPDATE",
  );
  const pair = [1, 2].map((n) => {
    const child = fork("tests/weekly-worker.ts", [], {
      execArgv: ["--import", "tsx"],
      env: {
        ...process.env,
        PGAPPNAME: "s13-" + n,
        OKR_TEST_SYNC_NOW: new Date().toISOString(),
        OKR_TEST_DRAFT_ROWS: JSON.stringify({ logs }),
      },
    });
    child.on("message", (m) => {
      if (typeof m === "string" && m.endsWith("/records")) calls.push(m);
    });
    return { child, exit: once(child, "exit") };
  });
  const until = async (check: () => Promise<boolean>, label: string) => {
    for (let i = 0; i < 300; i++) {
      if (await check()) return;
      if (pair.some(({ child }) => child.exitCode !== null)) break;
      await wait(40);
    }
    assert.fail(
      label +
        "超时 " +
        JSON.stringify(
          (
            await db.query(
              "SELECT application_name,query,wait_event FROM pg_stat_activity WHERE backend_type='client backend'",
            )
          ).rows,
        ),
    );
  };
  const blocked = async (sql: string, n: number) => {
    await db.query("SELECT pg_stat_clear_snapshot()");
    return (
      (
        await db.query(
          "SELECT FROM pg_stat_activity WHERE wait_event_type='Lock' AND query=$1",
          [sql],
        )
      ).rowCount === n
    );
  };
  const pending = Promise.all(race.map((fn) => fn()));
  let released = false;
  try {
    await until(
      () =>
        blocked(
          "SELECT id FROM app_state WHERE id=1 FOR UPDATE",
          2 + race.length,
        ),
      "争用调度",
    );
    await db.query("ROLLBACK TO start");
    await until(
      () => blocked("SELECT pg_advisory_xact_lock(726453)", 2),
      "争用队列",
    );
    await db.query("COMMIT");
    released = true;
    await until(async () => (await done()) === target, "执行");
  } finally {
    if (!released) await db.query("ROLLBACK");
    for (const { child } of pair) child.kill("SIGTERM");
    await Promise.all(pair.map((p) => p.exit));
  }
  assert.equal(calls.length, reads * 4);
  for (const table of Object.values(weeklySource.tables))
    assert.equal(
      calls.filter((path) => path.endsWith("/" + table.id + "/records")).length,
      reads,
    );
  assert.equal(await done(), target);
  assert.equal(
    (await db.query("SELECT FROM jobs WHERE status<>'succeeded'")).rowCount,
    0,
  );
  return (await pending).map((r) => r.status).sort();
}

function log(
  record_id: string,
  created_time: number,
  kr: string,
  body: string,
  date = created_time,
) {
  return { record_id, created_time, fields: { date, krIds: [kr], body } };
}

async function rehearse(db: Client, old: Legacy, t: TestContext) {
  const { handle } = await import("../lib/api");
  syntheticQueries(t);
  const { answerCalendarWeeks } = await import("../lib/chat-weekly");
  const call = (path: string, body?: object, cookie: string = token) =>
    handle(
      new Request(origin + "/api/admin/" + path, {
        method: body ? "POST" : "GET",
        headers: { origin, cookie: "okr_session=" + cookie },
        body: body ? JSON.stringify(body) : undefined,
      }),
      ["admin", ...path.split("/")],
    );
  const ok = async (path: string, body?: object) => {
    const response = await call(path, body);
    const result = await response.json();
    assert.ok(response.ok, JSON.stringify(result));
    return result;
  };
  const plan = async (
    weekday: number,
    time: string,
    baseVersion: string | null,
  ) => {
    const input = { sourceKey: key, weekday, time, baseVersion };
    const preview = await ok("week-rules/preview", input);
    return {
      ...input,
      effectiveAt: preview.effectiveAt,
      firstCutoff: preview.candidates[0].firstCutoff,
    };
  };
  const report = (id: string) => "reports/" + id;
  const proof = async (id: string) => ({
    baseId: id,
    previewToken: (await ok(report(id))).review.previewToken,
  });
  const publish = async (id: string) => {
    const body = { ...(await proof(id)), confirmed: true };
    await Promise.all(
      Array.from({ length: 3 }, () => ok(report(id) + "/publish", body)),
    );
    assert.equal(
      (await db.query("SELECT FROM publications WHERE report_id=$1", [id]))
        .rowCount,
      1,
    );
  };
  const slot = async (ms: number) => {
    const { rows } = await db.query(
      `SELECT r.id,r.snapshot_id,r.scheduled_at,v.*,p.id AS report_id,p.data
      FROM sync_runs r JOIN okr_week_versions v ON v.id=r.week_version_id JOIN friday_drafts d ON d.sync_run_id=r.id
      JOIN reports p ON p.job_id=d.job_id WHERE r.purpose='friday' AND r.scheduled_at=$1`,
      [new Date(ms)],
    );
    assert.equal(rows.length, 1);
    return rows[0];
  };
  await verifyLegacy(db, old);
  const first = await plan(1, "09:00", null);
  assert.equal((await call("week-rules", first, member)).status, 403);
  const saves = await Promise.all(
    Array.from({ length: 4 }, () => call("week-rules", first)),
  );
  assert.deepEqual(saves.map((r) => r.status).sort(), [200, 409, 409, 409]);
  const state = await ok("week-rules");
  assert.equal(state.history.length, 1);
  assert.equal(state.current.ruleNumber, 0);
  assert.equal(state.history[0].actorId, old.admin);
  assert.equal(Date.parse(state.latest.effectiveAt), lastFriday);
  assert.equal(Date.parse(state.latest.firstCutoff), at(0));
  assert.equal(
    Date.parse((await ok("week-tasks")).weekly.nextRunAt),
    lastFriday,
  );
  const stale = await plan(3, "10:00", state.baseVersion);
  t.mock.timers.setTime(lastFriday);
  const staleResult = await workers(
    db,
    [
      log(
        "legacy",
        lastFriday - 170 * hour,
        "A",
        "按首次有效填写",
        lastFriday - hour,
      ),
      log("old-blank", lastFriday - hour, "B", ""),
    ],
    1,
    2,
    [() => call("week-rules", stale)],
  );
  assert.deepEqual(staleResult, [409]);
  assert.equal((await ok("week-rules")).history.length, 1);
  const tail = await slot(lastFriday);
  assert.equal(tail.rule_version, fridayRuleVersion);
  assert.equal(tail.stats.rate, 33.3);
  assert.equal(tail.data.entries[0].logs[0].recordId, "legacy");
  assert.equal(Date.parse((await ok("week-tasks")).weekly.nextRunAt), at(0));
  t.diagnostic("旧期收尾，配置 4 取 1，过期预览拦截");
  const before = [
    log("alpha", lastFriday, "A", "当期进度"),
    log("beta", lastFriday + hour, "B", ""),
  ];
  t.mock.timers.setTime(at(0) - hour);
  await ok("week-tasks/run", { sourceKey: key, task: "daily" });
  await workers(db, before, 1, 1);
  t.mock.timers.setTime(at(1) + 2 * hour);
  const after = [...before, log("late", at(0) + hour, "C", "截止后")];
  await workers(db, after, 2, 4);
  const transition = await slot(at(0)),
    gap = await slot(at(1));
  assert.equal(+transition.period_start, lastFriday);
  assert.equal(+transition.period_end, at(0));
  assert.equal(transition.rule_version, state.baseVersion);
  assert.equal(transition.kind, "delayed");
  assert.equal(transition.stats.rate, 66.7);
  assert.equal(transition.data.run.durationMinutes, 74 * 60);
  assert.equal(+transition.read_started_at, Date.now());
  assert.equal(+transition.observed_at, Date.now());
  assert.equal(gap.kind, "gap");
  assert.equal(gap.stats, null);
  assert.match(gap.gaps[0].reason, /截止前/);
  assert.equal((await db.query("SELECT FROM week_releases")).rowCount, 1);
  const edit = (
    await ok(report(transition.report_id) + "/revisions", {
      ...(await proof(transition.report_id)),
      entries: [{ krId: "A", summary: "人工保留" }],
    })
  ).id;
  const baseline = await checksums(db);
  await workers(db, after, 0, 0);
  assert.deepEqual(await checksums(db), baseline);
  assert.equal(
    (await ok(report(edit))).data.entries[0].analysis.summary,
    "人工保留",
  );
  t.diagnostic("两期延迟采集、重新启动、人工编辑保护通过");
  const setTask = (task: string, enabled: boolean) =>
    ok("week-tasks", {
      sourceKey: key,
      task,
      enabled,
      time: task === "daily" ? "09:00" : undefined,
    });
  t.mock.timers.setTime(at(2) - hour);
  await setTask("daily", true);
  t.mock.timers.setTime(at(2));
  const now = [...after, log("latest", at(2) - hour, "A", "原文")];
  await workers(db, now, 1, 2);
  const latest = await slot(at(2));
  const day = (
    await db.query(
      "SELECT snapshot_id FROM sync_runs WHERE purpose='daily' AND scheduled_at=$1",
      [new Date(at(2))],
    )
  ).rows;
  assert.deepEqual(day, [{ snapshot_id: latest.snapshot_id }]);
  await setTask("daily", false);
  const pointer = async () => (await ok("week-publications")).currentReportId;
  await publish(latest.report_id);
  for (const prior of [gap.report_id, edit, tail.report_id]) {
    await publish(prior);
    assert.equal(await pointer(), latest.report_id);
    assert.equal(
      (
        await call(report(prior) + "/update", {
          ...(await proof(prior)),
          requestId: randomUUID(),
        })
      ).status,
      409,
    );
  }
  const { weeks } = await queryWeekRange(db, { count: 4 });
  assert.deepEqual(
    weeks.map((w) => w.stats?.rate),
    [33.3, 66.7, undefined, 33.3],
  );
  assert.equal(weeks[1].change, null);
  assert.match(weeks[1].changeReason!, /不可直接比较/);
  const answer = await answerCalendarWeeks("近四周填写率的变化", new Date());
  assert.match(answer!.content, /不可直接比较/);
  assert.match(answer!.content, /数据不足/);
  assert.deepEqual(
    answer!.sources.map((s) => s.reportId),
    [tail.report_id, edit, gap.report_id, latest.report_id],
  );
  const prior = answer!.sources.at(-1)!;
  const input = { ...(await proof(latest.report_id)), requestId: randomUUID() };
  const replies = await Promise.all(
    [1, 2, 3].map(() => ok(report(latest.report_id) + "/update", input)),
  );
  assert.ok(replies.every((r) => r.jobId === input.requestId));
  t.mock.timers.setTime(at(2) + hour);
  await workers(
    db,
    [...after, log("latest", at(2) - hour, "A", "复核后补充")],
    1,
    1,
  );
  const updated = (await ok("jobs/" + input.requestId)).output.reportId;
  assert.ok(updated);
  assert.equal(await pointer(), latest.report_id);
  await publish(updated);
  assert.equal(await pointer(), updated);
  const pinned = await queryWeekSource(db, {
    reportId: prior.reportId,
    weekVersionId: prior.weekVersionId,
    cutoffDate: prior.cutoffDate,
  });
  assert.equal(pinned?.hasUpdate, true);
  assert.equal(pinned?.report.data.entries[0].logs[0].body, "原文");
  assert.deepEqual(pinned?.week.stats, latest.stats);
  assert.equal(
    (await answerCalendarWeeks("最新一期填写率", new Date()))?.sources[0]
      .reportId,
    updated,
  );
  t.diagnostic("日周同刻只读一次、先新后旧、不可比、更新和旧引用通过");
  await setTask("weekly", false);
  t.mock.timers.setTime(at(4) + hour);
  await setTask("weekly", true);
  const missed = (await ok("week-tasks")).runs.slice(0, 2);
  assert.deepEqual(
    missed.map((r: { missedReason: string }) => r.missedReason),
    ["disabled", "disabled"],
  );
  const manual = {
    sourceKey: key,
    task: "weekly",
    cutoffDate: missed[1].period.cutoffDate,
  };
  assert.equal((await call("week-tasks/run", manual, member)).status, 403);
  // Contend for a disabled slot while another automatic slot is due.
  t.mock.timers.setTime(at(5));
  const results = await workers(
    db,
    now,
    2,
    4,
    [1, 2, 3].map(() => () => call("week-tasks/run", manual)),
  );
  assert.deepEqual(results, [202, 409, 409]);
  assert.equal(+(await slot(at(3))).period_end, at(3));
  assert.equal(+(await slot(at(5))).period_end, at(5));
  assert.equal((await ok("week-tasks")).runs[1].status, "missed");
  assert.equal(await pointer(), updated);
  assert.equal(
    (await call("week-tasks/run", { ...manual, cutoffDate: prior.cutoffDate }))
      .status,
    409,
  );
  const frozen = await db.query(
    `SELECT v.period_end,count(*)::int AS versions,count(d.job_id)::int AS drafts
    FROM okr_week_versions v LEFT JOIN friday_drafts d ON d.week_version_id=v.id
    WHERE v.source_key=$1 GROUP BY v.period_end ORDER BY v.period_end`,
    [key],
  );
  assert.deepEqual(
    frozen.rows.map((r) => +r.period_end),
    [
      Date.parse(fridayPeriods.first.end),
      Date.parse(fridayPeriods.second.end),
      lastFriday,
      at(0),
      at(1),
      at(2),
      at(3),
      at(5),
    ],
  );
  assert.ok(frozen.rows.every((r) => r.versions === 1 && r.drafts === 1));
  const audit = await db.query(
    "SELECT action,actor_id,occurred_at,before_value,after_value FROM okr_week_audit ORDER BY id",
  );
  assert.equal(audit.rows.filter((r) => r.action === "publish").length, 5);
  assert.equal(audit.rows.filter((r) => r.action === "task-update").length, 1);
  for (const row of audit.rows) {
    assert.equal(row.actor_id, old.admin);
    assert.ok(row.occurred_at && row.before_value && row.after_value);
  }
  await verifyLegacy(db, old);
  t.diagnostic(
    "周任务关闭两期、手动补采 3 取 1，核对 " + audit.rowCount + " 条审计",
  );
}
