import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { promisify } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { Feishu, normalize, sourceKey, type RecordRow } from "../lib/feishu";
import { applyMigrations } from "../lib/migrations";
import { backfillSnapshots } from "../lib/okr-backfill";
import { writeObservations, writeSnapshot } from "../lib/okr-snapshot";
import { archiveWeek, readWeek } from "../lib/okr-week";
import { roles } from "../lib/types";
import {
  fridayPeriods,
  weeklySnapshot,
  weeklySource,
} from "./database-fixtures";

const source = structuredClone(weeklySource);
source.tables.logs.fields.filledAt = {
  id: "fill",
  type: 5,
  verifiedFirstFill: true,
};
const first = fridayPeriods.first;
const ms = Date.parse(first.start) - 1;
const fields = {
  date: Date.parse(first.end),
  filledAt: Date.parse(first.start),
  krIds: ["A"],
  author: ["p1"],
  body: "旧正文",
};
const logs = Array.from({ length: 501 }, (_, i) => ({
  record_id: "L" + i,
  fields: { ...fields, body: i ? "新正文" : "", created_time: ms + 100000 },
  created_time: i % 2 ? String(ms + i) : ms + i,
}));
const sample = [
  ...logs,
  { record_id: "new", fields, created_time: ms },
  { record_id: "missing", fields: { ...fields, created_time: ms } },
  { record_id: "seconds", fields, created_time: Math.floor(ms / 1000) },
  { record_id: "iso", fields, created_time: first.start },
  { record_id: "fraction", fields, created_time: ms + 0.5 },
  {
    record_id: "future",
    fields,
    created_time: Date.parse(first.readEnd) + 60000,
  },
];

// Exercise the production paginated GET path, including renamed fields.
async function sync(records = sample, offset = 1) {
  const config = structuredClone(source);
  config.tables.logs.fields.body.id = "newBody";
  const raw = weeklySnapshot(1).raw as Record<string, RecordRow[]>;
  raw.logs = records;
  let pages = 0;
  const transport: typeof fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(String(url));
    const ok = (data: unknown) => Response.json({ code: 0, data });
    if (pathname.includes("/auth/"))
      return Response.json({
        code: 0,
        tenant_access_token: "mock",
        expire: 300,
      });
    assert.equal(init?.method, "GET");
    if (pathname.endsWith("/tables"))
      return ok({
        items: roles.map((r) => ({
          table_id: config.tables[r].id,
          revision: 1,
        })),
      });
    const role = roles.find((r) =>
      pathname.includes("/" + config.tables[r].id + "/"),
    )!;
    const table = config.tables[role];
    if (pathname.endsWith("/fields"))
      return ok({
        items: Object.entries(table.fields).map(([key, b]) => ({
          field_id: b.id,
          field_name: key,
          type: b.type,
          property: { table_id: b.targetTable },
        })),
      });
    assert.equal(
      searchParams.get("automatic_fields"),
      role === "logs" ? "true" : null,
    );
    assert.deepEqual(
      JSON.parse(searchParams.get("field_names")!),
      Object.keys(table.fields),
    );
    if (role === "logs") pages++;
    const start = Number(searchParams.get("page_token"));
    const end = start + Number(searchParams.get("page_size"));
    const items = raw[role].slice(start, end).map((r) => ({
      created_by: "private",
      last_modified_by: "private",
      last_modified_time: ms + 1,
      ...(role !== "logs" ? { created_time: ms } : {}),
      ...r,
    }));
    return ok({
      items,
      has_more: end < raw[role].length,
      page_token: String(end),
    });
  };
  const snapshot = await new Feishu("mock", "mock", transport).sync(
    config,
    async () => {},
  );
  assert.equal(pages, Math.ceil(records.length / 100));
  snapshot.graph.snapshot.readStartedAt = first.readEnd;
  snapshot.graph.snapshot.extractedAt = snapshot.extractedAt = new Date(
    Date.parse(first.readEnd) + offset * 1000,
  ).toISOString();
  return snapshot;
}

test("W01 · 六页记录只保留日志顶层创建时间，首次有效填写仍使用旧映射", async () => {
  const snapshot = await sync();
  assert.doesNotMatch(JSON.stringify(snapshot.raw), /private|last_modified/);
  const raw = snapshot.raw as Record<string, RecordRow[]>;
  for (const role of roles.slice(0, 3))
    assert.ok(!("created_time" in raw[role][0]));
  assert.deepEqual(
    raw.logs.slice(0, 2).map((r) => r.created_time),
    [ms, String(ms + 1)],
  );
  assert.equal(raw.logs[0].fields.filledAt, fields.filledAt);
  assert.equal(raw.logs[0].fields.body, "");
  assert.equal(raw.logs[0].fields.created_time, undefined);
});

test("W01 / W16 · 同源历史补全、差异与冲突、原子回滚和旧发布保护", async (t) => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await db.transaction(applyMigrations);
  await db.exec("SET TIME ZONE 'America/New_York'");
  const rows = async (sql: string, values: unknown[] = []) =>
    (await db.query(sql, values)).rows;
  const key = sourceKey(source, "test");
  const raw = weeklySnapshot(1).raw as Record<string, RecordRow[]>;
  raw.logs = [...logs, { record_id: "missing" }, { record_id: "deleted" }].map(
    ({ record_id }) => ({ record_id, fields }),
  );
  const old = normalize(source, raw, {});
  old.graph.snapshot.readStartedAt = first.end;
  old.graph.snapshot.extractedAt = old.extractedAt = first.readEnd;
  const history = randomUUID(),
    unbound = randomUUID(),
    changed = randomUUID();
  const version = await db.transaction(async (tx) => {
    await writeSnapshot(tx, history, { ...old, sourceKey: key });
    const single = {
      ...old,
      logs: old.logs.slice(0, 1),
      raw: { ...raw, logs: raw.logs.slice(0, 1) },
    };
    await writeSnapshot(tx, changed, {
      ...single,
      sourceKey: sourceKey(source, "different"),
    });
    await writeSnapshot(tx, unbound, single);
    return archiveWeek(
      tx,
      { sourceKey: key, cutoffDate: "2026-12-11", snapshotId: history },
      new Date(first.readEnd),
    );
  });
  assert.equal(version.status, "complete");
  const admin = randomUUID(),
    report = randomUUID();
  await db.query(
    "INSERT INTO admins(id,username,password_hash) VALUES ($1,'test','mock')",
    [admin],
  );
  await db.query(
    "INSERT INTO reports(id,snapshot_id,week_version_id,data) VALUES ($1,$2,$3,'{}')",
    [report, history, version.id],
  );
  await db.query(
    `INSERT INTO publications(id,report_id,admin_id,reviewer_id,created_at,reviewed_at,week_version_id,publication_order,preview_hash)
    VALUES ($1,$2,$3,$3,now(),now(),$4,1,'mock')`,
    [randomUUID(), report, admin, version.id],
  );
  const published = () =>
    rows(`SELECT w.*,r.data,v.stats,s.data AS snapshot FROM week_releases w JOIN reports r ON r.id=w.report_id
    JOIN okr_week_versions v ON v.id=w.week_version_id JOIN snapshots s ON s.id=r.snapshot_id`);
  const before = await published();
  assert.equal(before.length, 1);

  // A persisted sync observation whose independent creation index has not yet been built.
  const evidence = randomUUID(),
    data = await sync();
  await db.transaction(async (tx) => {
    await tx.query("INSERT INTO snapshots(id,data) VALUES ($1,$2)", [
      evidence,
      data,
    ]);
    await writeObservations(tx, evidence, data);
  });
  const server = new PGLiteSocketServer({ db, port: 0 });
  await server.start();
  const cli = async (id: string, ...args: string[]) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        "tsx",
        "scripts/backfill-log-created-times.ts",
        "--evidence",
        id,
        ...args,
      ],
      {
        env: {
          NODE_ENV: "test",
          PATH: process.env.PATH,
          OKR_BACKFILL_DATABASE_URL:
            "postgres://postgres:postgres@" +
            server.getServerConn() +
            "/postgres",
        },
      },
    );
    return JSON.parse(stdout);
  };
  const counts = () =>
    rows(
      "SELECT (SELECT count(*)::int FROM okr_log_created_times) AS times, (SELECT count(*)::int FROM okr_log_creation_diffs) AS diffs",
    );
  try {
    await assert.rejects(cli(unbound, "--apply"), /补全未完成/);
    const check = await cli(evidence);
    assert.equal(check.mode, "check");
    assert.deepEqual(await counts(), [{ times: 0, diffs: 0 }]);
    const applied = await cli(evidence, "--apply");
    assert.deepEqual(applied, { ...check, mode: "apply" });
    assert.deepEqual(await cli(evidence, "--apply"), applied);
  } finally {
    await server.stop();
  }
  assert.deepEqual(
    await rows(
      "SELECT reason,count(*)::int AS n FROM okr_log_creation_diffs GROUP BY reason ORDER BY reason",
    ),
    [
      { reason: "absent", n: 1 },
      { reason: "invalid", n: 4 },
      { reason: "missing", n: 1 },
      { reason: "new", n: 5 },
      { reason: "source_changed", n: 1 },
      { reason: "unverified_source", n: 1 },
    ],
  );
  const matched = await rows(
    `SELECT (extract(epoch FROM e.created_at)*1000)::bigint::text AS ms,e.evidence_snapshot_id
    FROM okr_log_creation_evidence e JOIN okr_logs l USING(snapshot_id,record_id)
    WHERE e.snapshot_id=$1 AND e.issue IS NULL ORDER BY l.position`,
    [history],
  );
  assert.deepEqual(
    matched,
    logs.map((l) => ({
      ms: String(l.created_time),
      evidence_snapshot_id: evidence,
    })),
  );
  assert.deepEqual(
    await rows(
      `SELECT record_id,created_at FROM okr_log_creation_evidence
    WHERE snapshot_id<>$1 AND issue IS NOT NULL ORDER BY record_id`,
      [evidence],
    ),
    ["L0", "L0", "deleted", "missing"].map((record_id) => ({
      record_id,
      created_at: null,
    })),
  );
  const copy = await sync(sample, 2);
  await db.transaction((tx) => writeSnapshot(tx, randomUUID(), copy));
  assert.deepEqual(
    await rows("SELECT count(*)::int AS n FROM okr_log_created_times"),
    [{ n: 502 }],
  );
  const conflict = await sync(
    [
      { ...logs[0], created_time: ms + 5000 },
      { ...logs[1], record_id: "added" },
      ...sample.slice(2),
    ],
    3,
  );
  const checkpoint = await counts();
  await assert.rejects(
    db.transaction(async (tx) => {
      await writeSnapshot(tx, randomUUID(), conflict);
      throw new Error("模拟任务回滚");
    }),
    /模拟任务回滚/,
  );
  assert.deepEqual(await counts(), checkpoint);
  const mismatch = randomUUID();
  await db.transaction((tx) => writeSnapshot(tx, mismatch, conflict));
  assert.deepEqual(
    await rows(
      `SELECT d.reason,c.record_id,c.created_at,c.evidence_snapshot_id FROM okr_log_creation_diffs d
       JOIN okr_log_created_times c USING(source_key,record_id)
       WHERE d.evidence_snapshot_id=$1 AND d.reason IN ('new','absent') ORDER BY reason`,
      [mismatch],
    ),
    [
      {
        reason: "absent",
        record_id: "L1",
        created_at: new Date(ms + 1),
        evidence_snapshot_id: evidence,
      },
      {
        reason: "new",
        record_id: "added",
        created_at: new Date(ms + 1),
        evidence_snapshot_id: mismatch,
      },
    ],
  );
  assert.deepEqual(
    await rows(
      `SELECT c.created_at,c.evidence_snapshot_id,d.observed_created_at,e.created_at AS usable,e.issue
    FROM okr_log_created_times c JOIN okr_log_creation_diffs d USING(source_key,record_id)
    JOIN okr_log_creation_evidence e USING(source_key,record_id)
    WHERE d.evidence_snapshot_id=$1 AND d.reason='conflict' AND e.snapshot_id=$2`,
      [mismatch, history],
    ),
    [
      {
        created_at: new Date(ms),
        evidence_snapshot_id: evidence,
        observed_created_at: new Date(ms + 5000),
        usable: null,
        issue: "conflict",
      },
    ],
  );
  assert.deepEqual(await published(), before);
  assert.deepEqual(await readWeek(db, version.id), version);
  assert.equal((await backfillSnapshots(db, { mode: "check" })).error, 0);
});
