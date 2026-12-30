import { syntheticQueries } from "./chat-queries";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { applyMigrations } from "../lib/migrations";
import { writeObservations } from "../lib/okr-snapshot";
import { generate } from "../lib/reports";
import { renderReport } from "../lib/render";
import { encrypt } from "../lib/security";
import { defaultSystemInstruction } from "../lib/system-instruction";
import { mockModel, run, snapshot } from "./fixtures";

test("只读问答分别限定当前图和当前已发布报告，按报告口径计算范围内的统计", async (t) => {
  const db = await PGlite.create();
  const server = new PGLiteSocketServer({ db, port: 0 });
  await server.start();
  process.env.OKR_PGLITE = "1";
  process.env.DATABASE_URL = `postgres://postgres:postgres@${server.getServerConn()}/postgres`;
  syntheticQueries(t);
  process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
  const { query, pool } = await import("../lib/db");
  t.after(async () => {
    await pool.end();
    await server.stop();
    await db.close();
  });
  await db.transaction(applyMigrations);
  const { queryRelations, queryPublished } = await import("../lib/chat-data");
  assert.equal((await queryRelations({ node: "k1" })).status, "no-graph");
  assert.equal((await queryPublished({ kind: "stats" })).status, "no-report");
  await assert.rejects(queryRelations({}));
  await assert.rejects(
    queryPublished({ kind: "logs", ...{ reportId: randomUUID() } }),
  );

  const old = snapshot(),
    current = snapshot();
  (old.raw.people as unknown[]).push(
    { record_id: "p2", fields: { name: "负责人" } },
    { record_id: "p3", fields: { name: "协作人" } },
  );
  old.graph.nodes.k1.owner = "负责人；协作人";
  old.graph.nodes.k1.ownerIds = ["p1", "p3"];
  (old.raw.keyResults as { fields: { owner: string[] } }[])[0].fields.owner = [
    "p1",
    "p3",
  ];
  const graphId = randomUUID(),
    reportId = randomUUID();
  const period = { start: run.start, end: run.end };
  const syncedAt = "2026-11-04T12:00:00Z";
  current.graph.snapshot.extractedAt = current.extractedAt = syncedAt;
  current.graph.nodes.k1.title = "当前共享 KR";
  current.graph.nodes.k1.description = "无关节点字段";
  current.graph.nodes.k3.owner = "负责人";
  current.raw = {
    people: [
      { record_id: "p1", fields: { name: "负责人", account: "原始整表" } },
    ],
  };
  current.logs[0].body = "未发布填报";
  for (const id of ["k4", "k5"]) {
    old.graph.nodes[id] = {
      ...old.graph.nodes.k1,
      id,
      title: "同名 KR",
      ownerIds: ["p2"],
      children: [],
      objectiveIds: ["o2"],
    };
  }
  old.logs.push({
    recordId: "l4",
    author: "协助人",
    date: run.end,
    body: "到期日说明",
    krIds: ["k1"],
  });
  const adminId = randomUUID();
  await query(
    "INSERT INTO admins(id,username,password_hash,role) VALUES($1,'admin','unused','admin')",
    [adminId],
  );
  const publish = async (id: string, statuses = run.statuses) => {
    const report = await generate(
      old,
      { ...run, statuses },
      {
        name: "test",
        model: "test",
        baseUrl: "https://model.invalid/v1",
        encryptedKey: encrypt("test"),
      },
      defaultSystemInstruction,
      1,
      async () => {},
      mockModel(),
    );
    await query("INSERT INTO reports(id,snapshot_id,data) VALUES($1,$2,$3)", [
      id,
      run.snapshotId,
      report,
    ]);
    await query(
      "INSERT INTO publications(id,report_id,admin_id) VALUES($1,$2,$3)",
      [randomUUID(), id, adminId],
    );
    await query("UPDATE app_state SET report_id=$1 WHERE id=1", [id]);
    return report;
  };
  await query("INSERT INTO snapshots(id,data) VALUES($1,$2),($3,$4)", [
    run.snapshotId,
    old,
    graphId,
    current,
  ]);
  await db.transaction((tx) => writeObservations(tx, run.snapshotId, old));
  await query("UPDATE app_state SET snapshot_id=$1 WHERE id=1", [graphId]);
  const published = await publish(reportId);
  const draft = structuredClone(published);
  draft.entries[0].logs[0].body = "草稿填报";
  await query("INSERT INTO reports(id,snapshot_id,data) VALUES($1,$2,$3)", [
    randomUUID(),
    graphId,
    draft,
  ]);

  const graph = await queryRelations({ node: "当前共享" });
  assert.equal(graph.status, "ok");
  const [kr] = graph.nodes;
  assert.deepEqual(kr.source, {
    type: "graph",
    versionId: graphId,
    syncedAt,
    target: { type: "node", id: "k1" },
  });
  assert.deepEqual(kr.paths.map((path) => path.map((n) => n.id)).sort(), [
    ["o1", "k1"],
    ["o2", "k1"],
  ]);
  assert.equal(kr.children[0].id, "k2");
  const objective = await queryRelations({ node: "o1" });
  assert.equal(objective.status, "ok");
  assert.equal(objective.nodes[0].children[0].title, kr.title);
  const owner = await queryRelations({ owner: "p1" });
  assert.equal(owner.status, "ok");
  assert.equal(owner.nodes.length, 2);
  assert.equal((await queryRelations({ owner: "负责人" })).status, "ambiguous");
  assert.equal((await queryRelations({ node: "不存在" })).status, "no-match");

  const stats = await queryPublished({ kind: "stats", period });
  assert.equal(stats.status, "ok");
  assert.equal(stats.kind, "stats");
  assert.deepEqual(stats.stats, {
    total: 4,
    filled: 2,
    missing: 2,
    logCount: 2,
    rate: 50,
  });
  assert.deepEqual(stats.owners, published.owners);
  assert.deepEqual(stats.statuses, run.statuses);
  assert.equal(stats.missingOwnerCount, 1);
  assert.deepEqual(
    stats.missing.map((n) => n.id),
    ["k4", "k5"],
  );
  assert.deepEqual(stats.missingSource, {
    type: "report",
    versionId: reportId,
    period,
    target: { type: "missing" },
  });
  assert.match(renderReport(published), /2 条独立日志/);
  const scoped = await queryPublished({ kind: "stats", objectiveId: "o1" });
  assert.equal(scoped.status, "ok");
  assert.equal(scoped.kind, "stats");
  assert.deepEqual(scoped.stats, {
    total: 2,
    filled: 2,
    missing: 0,
    logCount: 2,
    rate: 100,
  });
  const missing = await queryPublished({ kind: "stats", owner: "p2" });
  assert.equal(missing.status, "ok");
  assert.equal(missing.kind, "stats");
  assert.equal(missing.stats.rate, 0);
  assert.equal(
    (await queryPublished({ kind: "stats", owner: "负责人" })).status,
    "ambiguous",
  );
  assert.equal(
    (await queryPublished({ kind: "logs", node: "同名 KR" })).status,
    "ambiguous",
  );
  assert.equal(
    (await queryPublished({ kind: "stats", node: "k3" })).status,
    "no-match",
  );
  const mismatch = await queryPublished({
    kind: "logs",
    period: { start: "2026-11-02", end: "2026-11-08" },
  });
  assert.equal(mismatch.status, "period-mismatch");
  assert.deepEqual(mismatch.period, period);

  const logs = await queryPublished({ kind: "logs", node: "k1" });
  assert.equal(logs.status, "ok");
  assert.equal(logs.kind, "logs");
  const [entry] = logs.entries;
  assert.deepEqual(entry.source, {
    type: "report",
    versionId: reportId,
    period,
    target: { type: "kr", id: "k1" },
  });
  assert.equal(entry.title, "共享 KR");
  assert.equal(entry.progress, "0");
  assert.equal(entry.reportedProgress, 0);
  assert.deepEqual(entry.logs?.[0], {
    date: run.start,
    author: "协助人",
    body: "本周无进展",
  });
  assert.equal(entry.logs?.[1].body, "到期日说明");
  assert.equal(entry.signals.delay, "未提及");
  const overview = await queryPublished({ kind: "logs" });
  await query(
    "ALTER VIEW published_reports RENAME COLUMN data TO archived_data",
  );
  try {
    assert.deepEqual(await queryPublished({ kind: "stats", period }), stats);
    assert.deepEqual(await queryPublished({ kind: "logs", node: "k1" }), logs);
  } finally {
    await query(
      "ALTER VIEW published_reports RENAME COLUMN archived_data TO data",
    );
  }
  assert.doesNotMatch(
    JSON.stringify([overview, stats, mismatch]),
    /本周无进展|到期日说明/,
  );
  assert.doesNotMatch(
    JSON.stringify([graph, stats, overview, logs]),
    /原始整表|未发布填报|草稿填报|无关节点字段|上周内容|workflowId|modelId|https:|baseline/,
  );

  await query("UPDATE app_state SET snapshot_id=NULL WHERE id=1");
  assert.equal((await queryRelations({ node: "k1" })).status, "no-graph");
  assert.equal((await queryPublished({ kind: "stats" })).status, "ok");
  delete old.logs[0].reportedProgress;
  await publish(randomUUID());
  const noPercent = await queryPublished({ kind: "logs", owner: "p1" });
  assert.equal(noPercent.status, "ok");
  assert.equal(noPercent.kind, "logs");
  assert.equal(noPercent.entries[0].reportedProgress, undefined);
  old.logs = [];
  await publish(randomUUID(), ["进行中", ""]);
  const empty = await queryPublished({ kind: "stats" });
  assert.equal(empty.status, "ok");
  assert.equal(empty.kind, "stats");
  assert.deepEqual(empty.stats, {
    total: 5,
    filled: 0,
    missing: 5,
    logCount: 0,
    rate: 0,
  });
  assert.equal(empty.missingOwnerCount, 3);
  await publish(randomUUID(), ["无符合项"]);
  const none = await queryPublished({ kind: "stats" });
  assert.equal(none.status, "ok");
  assert.equal(none.kind, "stats");
  assert.equal(none.stats.rate, null);
});
