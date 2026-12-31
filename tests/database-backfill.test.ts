import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { promisify } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import type { RecordRow } from "../lib/feishu";
import { applyMigrations } from "../lib/migrations";
import { backfillSnapshots, type BackfillEntry } from "../lib/okr-backfill";
import { writeSnapshot } from "../lib/okr-snapshot";
import { weeklySnapshot, weeklySource } from "./database-fixtures";
import { seedV10 } from "./database-v10";
import { run } from "./fixtures";

async function dump(db: PGlite, tables: string[]) {
  return Promise.all(
    tables.map(
      async (table) =>
        (await db.query(`SELECT to_jsonb(t) FROM ${table} t ORDER BY 1`)).rows,
    ),
  );
}

test("D04 · 010 副本只检查、提交后中断、按游标续跑与重头执行完全一致", async (t) => {
  process.env.APP_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  const db = await PGlite.create();
  t.after(() => db.close());
  const ids = await seedV10(db);
  const legacy = [
    "snapshots",
    "configurations",
    "reports",
    "publications",
    "report_focus_edits",
    "app_state",
    "admins",
    "conversations",
    "chat_messages",
    "memories",
  ];
  const business = [
    "okr_snapshots",
    "okr_entities",
    "okr_people",
    "okr_nodes",
    "okr_edges",
    "okr_node_people",
    "okr_logs",
    "okr_log_authors",
    "okr_log_krs",
  ];
  const before = await dump(db, legacy);
  // Keep every 010 value and assert the exact migration defaults on both copies.
  const categories = {
    nodes: true,
    relations: true,
    people: true,
    statistics: true,
    logs: true,
    analysis: true,
    progress: true,
  };
  for (const [table, defaults] of Object.entries({
    reports: { week_version_id: null },
    publications: {
      reviewer_id: null,
      reviewed_at: null,
      week_version_id: null,
      publication_order: null,
      preview_hash: null,
    },
    report_focus_edits: { original_report_id: null, revision_number: null },
    app_state: {
      report_epoch: 0,
      chat_policy: { version: 1, categories, rules: [] },
      chat_draft: { revision: 1, categories, rules: [] },
      chat_policy_trials: null,
      chat_policy_preview: null,
      shared_source: null,
      share_revision: 0,
      share_preview: null,
      share_check: null,
    },
    chat_messages: { week_context: null, chat_route: null, reuse_scope: null },
    memories: { direct_input: false, reuse_scope: null },
  })) {
    for (const row of before[legacy.indexOf(table)])
      Object.assign((row as { to_jsonb: object }).to_jsonb, defaults);
  }
  const backup = await db.dumpDataDir("none");
  await db.transaction(applyMigrations);
  const entries: BackfillEntry[] = [];
  const preview = await backfillSnapshots(db, { mode: "check" }, (e) => {
    entries.push(e);
  });
  assert.equal(preview.success, 3);
  assert.equal(preview.recovered, 0);
  assert.equal(preview.dateOnly, 3);
  assert.equal(preview.otherMissing, 16);
  assert.deepEqual(
    await dump(db, business),
    business.map(() => []),
  );
  assert.deepEqual(
    entries.map((e) => e.id),
    [run.snapshotId, ...[ids.first_id, ids.graph_id].sort()],
  );
  let cursor = "";
  await assert.rejects(
    backfillSnapshots(db, { mode: "apply" }, (e) => {
      cursor = e.id;
      throw new Error("中断");
    }),
    /中断/,
  );
  assert.equal(cursor, run.snapshotId);
  assert.deepEqual(
    (await db.query("SELECT snapshot_id FROM okr_snapshots")).rows,
    [{ snapshot_id: cursor }],
  );
  const next = await backfillSnapshots(db, {
    mode: "apply",
    after: cursor,
    limit: 1,
  });
  assert.equal(next.success, 1);
  assert.equal(next.after, entries[1].id);
  const last = await backfillSnapshots(db, {
    mode: "apply",
    after: next.after!,
  });
  assert.equal(last.success, 1);
  const result = await dump(db, business);
  for (const mode of ["apply", "check"] as const) {
    const replay = await backfillSnapshots(db, { mode });
    assert.equal(replay.skipped, 3);
    assert.equal(replay.success + replay.error, 0);
  }
  assert.deepEqual(await dump(db, business), result);
  assert.deepEqual(await dump(db, legacy), before);
  const restored = await PGlite.create({ loadDataDir: backup });
  t.after(() => restored.close());
  await restored.transaction(applyMigrations);
  const fresh = await backfillSnapshots(restored, { mode: "apply" });
  assert.equal(fresh.success, 3);
  assert.deepEqual(await dump(restored, business), result);
  assert.deepEqual(await dump(restored, legacy), before);
});

test("D04 · 只用快照原配置恢复有证据的时刻，日期和最后修改时间保留缺口，回填不覆盖同步", async (t) => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await db.transaction(applyMigrations);
  const id = randomUUID(),
    config = randomUUID(),
    current = randomUUID();
  const source = structuredClone(weeklySource);
  source.tables.logs.fields.filledAt = {
    ...source.tables.logs.fields.date,
    verifiedFirstFill: true,
  };
  await db.query(
    "INSERT INTO configurations(id,kind,name,version,data) VALUES($1,'source','old',1,$2),($3,'source','new',2,$4)",
    [config, source, randomUUID(), weeklySource],
  );
  const data = weeklySnapshot(1);
  const raw = data.raw.logs as RecordRow[];
  delete raw[0].fields.date;
  raw[1].fields.date = data.logs[1].date;
  raw[2].fields.editedAt = data.extractedAt;
  delete raw[2].fields.date;
  raw[5].fields.date = "2026-12-11T06:59:59.999999+08:00";
  await db.query(
    "INSERT INTO snapshots(id,source_config_id,data) VALUES($1,$2,$3)",
    [id, config, data],
  );
  await db.query("INSERT INTO snapshots(id,data) VALUES($1,$2)", [
    randomUUID(),
    weeklySnapshot(2),
  ]);
  const entries: BackfillEntry[] = [];
  const summary = await backfillSnapshots(db, { mode: "apply" }, async (e) => {
    entries.push(e);
    if (entries.length === 1) {
      await db.transaction(async (tx) => {
        await writeSnapshot(tx, current, weeklySnapshot(2));
        await tx.query("UPDATE app_state SET snapshot_id=$1", [current]);
      });
    }
  });
  assert.equal(summary.success, 2);
  assert.equal(summary.recovered, 4);
  assert.equal(summary.dateOnly, 2);
  assert.equal(summary.modifiedOnly, 1);
  assert.equal(summary.otherMissing, 9);
  assert.equal(entries.length, 2);
  assert.deepEqual((await db.query("SELECT snapshot_id FROM app_state")).rows, [
    { snapshot_id: current },
  ]);
  assert.deepEqual(
    (
      await db.query(
        `SELECT record_id, business_date::text AS date, filled_at IS NULL AND time_missing_reason IS NOT NULL AS missing,
  to_char(filled_at AT TIME ZONE 'Asia/Shanghai','HH24:MI:SS.US') AS instant FROM okr_logs WHERE snapshot_id=$1 AND position IN(0,1,2,5,6) ORDER BY position`,
        [id],
      )
    ).rows,
    [0, 1, 2, 5, 6].map((i) => ({
      record_id: data.logs[i].recordId,
      date: data.logs[i].date,
      missing: i < 3,
      instant: i < 3 ? null : i === 5 ? "06:59:59.999999" : "07:00:00.000000",
    })),
  );
  assert.equal(
    (await backfillSnapshots(db, { mode: "check", snapshot: current })).skipped,
    1,
  );
});

test("D04 · 损坏项分因报告，失败项原子回滚后可单独复跑，已写入快照逐项核对", async (t) => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await db.transaction(applyMigrations);
  const missing = weeklySnapshot(1),
    noTable = weeklySnapshot(1),
    invalid = weeklySnapshot(1),
    conflict = weeklySnapshot(1);
  (missing.raw.people as RecordRow[])[0].record_id = "";
  delete noTable.raw.logs;
  Reflect.deleteProperty(invalid, "graph");
  conflict.logs[0].body = "敏感原文";
  const source = randomUUID();
  await db.query(
    "INSERT INTO configurations(id,kind,name,version,data) VALUES($1,'source','test',1,$2)",
    [source, { ...weeklySource, encryptedSecret: "敏感凭据" }],
  );
  const ids = [];
  for (const data of [
    missing,
    noTable,
    invalid,
    conflict,
    weeklySnapshot(1),
    weeklySnapshot(2),
  ]) {
    const id = randomUUID();
    ids.push(id);
    await db.query(
      "INSERT INTO snapshots(id,source_config_id,data) VALUES($1,$2,$3)",
      [id, source, data],
    );
  }
  await db.exec(`CREATE FUNCTION stop_links() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN RAISE EXCEPTION '敏感异常'; END $$;
  CREATE TRIGGER stop_links BEFORE INSERT ON okr_log_krs FOR EACH ROW WHEN (NEW.snapshot_id='${ids[4]}') EXECUTE FUNCTION stop_links()`);
  const entries: BackfillEntry[] = [];
  const result = await backfillSnapshots(db, { mode: "apply" }, (e) => {
    entries.push(e);
  });
  assert.equal(result.success, 1);
  assert.equal(result.error, 5);
  assert.deepEqual(
    entries.map((e) => e.id),
    ids,
  );
  assert.deepEqual(
    entries.map((e) => e.reason),
    [
      "missing-id:people",
      "missing-table:logs",
      "invalid-format",
      "raw-mismatch:logs",
      "database:P0001",
      undefined,
    ],
  );
  assert.doesNotMatch(JSON.stringify(entries), /敏感|结果 A|协助人|联合验证/);
  assert.deepEqual(
    (await db.query("SELECT snapshot_id FROM okr_snapshots")).rows,
    [{ snapshot_id: ids[5] }],
  );
  await db.exec("DROP TRIGGER stop_links ON okr_log_krs");
  assert.equal(
    (await backfillSnapshots(db, { mode: "apply", snapshot: ids[4] })).success,
    1,
  );
  const mutations = [
    [
      "okr_nodes",
      "UPDATE okr_nodes SET title='不同' WHERE snapshot_id=$1 AND record_id='A'",
    ],
    [
      "okr_logs",
      "UPDATE okr_logs SET business_date='2026-11-01' WHERE snapshot_id=$1",
    ],
    [
      "okr_log_krs",
      "UPDATE okr_log_krs SET kr_id='A' WHERE snapshot_id=$1 AND log_id='previous'",
    ],
    ["okr_edges", "DELETE FROM okr_edges WHERE snapshot_id=$1"],
  ];
  for (const [table, sql] of mutations) {
    const id = randomUUID();
    await db.transaction((tx) => writeSnapshot(tx, id, weeklySnapshot(1)));
    await db.query(sql, [id]);
    for (const mode of ["check", "apply"] as const) {
      const audit = await backfillSnapshots(db, { mode, snapshot: id }, (e) =>
        assert.equal(e.reason, "mismatch:" + table),
      );
      assert.equal(audit.error, 1);
    }
  }
});

test("D04 · 缺原配置时仍校验时间、节点、关联、图边与环路", async (t) => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await db.transaction(applyMigrations);
  const orphan = weeklySnapshot(1),
    date = weeklySnapshot(1),
    node = weeklySnapshot(1),
    cycle = weeklySnapshot(1),
    rawCycle = weeklySnapshot(1),
    edge = weeklySnapshot(1);
  orphan.logs[0].krIds = ["absent"];
  (orphan.raw.logs as RecordRow[])[0].fields.krIds = ["absent"];
  date.logs[0].date = "2026-10-21";
  node.graph.nodes.A.id = "B";
  cycle.graph.nodes.A.children = ["B"];
  cycle.graph.nodes.B.children = ["A"];
  (rawCycle.raw.keyResults as RecordRow[])[0].fields.parentResultIds = ["B"];
  (rawCycle.raw.keyResults as RecordRow[])[1].fields.parentResultIds = ["A"];
  edge.graph.nodes.o1.children.pop();
  const metadata = weeklySnapshot(1),
    progress = weeklySnapshot(1),
    key = weeklySnapshot(1);
  metadata.graph.snapshot.readStartedAt = "invalid";
  progress.logs[0].reportedProgress = 200;
  key.sourceKey = "snapshot:" + randomUUID();
  for (const data of [
    orphan,
    date,
    node,
    cycle,
    rawCycle,
    edge,
    metadata,
    progress,
    key,
  ]) {
    await db.query("INSERT INTO snapshots(id,data) VALUES($1,$2)", [
      randomUUID(),
      data,
    ]);
  }
  for (const mode of ["check", "apply"] as const) {
    const result = await backfillSnapshots(db, { mode });
    assert.equal(result.error, 9);
    assert.equal(result.success + result.skipped, 0);
  }
  assert.deepEqual((await db.query("SELECT * FROM okr_snapshots")).rows, []);
});

test("D04 · 命令必须指明独立连接和模式，JSONL 只输出脱敏清单与汇总", async (t) => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await db.transaction(applyMigrations);
  const id = randomUUID();
  await db.query("INSERT INTO snapshots(id,data) VALUES($1,$2)", [
    id,
    weeklySnapshot(1),
  ]);
  const server = new PGLiteSocketServer({ db, port: 0 });
  await server.start();
  const url = `postgres://postgres:postgres@${server.getServerConn()}/postgres`;
  const invoke = (args: string[], target?: string) =>
    promisify(execFile)(
      process.execPath,
      ["--import", "tsx", "scripts/backfill-snapshots.ts", ...args],
      {
        env: {
          PATH: process.env.PATH,
          NODE_ENV: "test",
          DATABASE_URL: url,
          OKR_BACKFILL_DATABASE_URL: target,
        },
      },
    );
  try {
    await assert.rejects(invoke(["--apply"]), /OKR_BACKFILL_DATABASE_URL/);
    await assert.rejects(invoke([], url));
    await assert.rejects(invoke(["--apply", "--limit", "0"], url));
    for (const mode of ["--check", "--apply", "--check"]) {
      const { stdout, stderr } = await invoke([mode, "--snapshot", id], url);
      assert.doesNotMatch(stdout + stderr, /postgres|联合验证|example.feishu/);
      const [entry, summary] = stdout
        .trim()
        .split("\n")
        .map((s) => JSON.parse(s));
      assert.equal(entry.id, id);
      assert.equal(summary.error, 0);
      if (mode === "--check" && summary.success === 1)
        assert.deepEqual(
          (await db.query("SELECT * FROM okr_snapshots")).rows,
          [],
        );
    }
    assert.equal(
      (await db.query("SELECT * FROM okr_snapshots")).rows.length,
      1,
    );
  } finally {
    await server.stop();
  }
});
