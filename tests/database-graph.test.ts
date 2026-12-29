import { syntheticQueries } from "./chat-queries";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { normalize, type RecordRow } from "../lib/feishu";
import { applyMigrations } from "../lib/migrations";
import { writeSnapshot } from "../lib/okr-snapshot";
import { digest, encrypt } from "../lib/security";
import { defaultSystemInstruction } from "../lib/system-instruction";
import { generate } from "../lib/reports";
import { mockModel, run, snapshot } from "./fixtures";
import { weeklySnapshot, weeklySource } from "./database-fixtures";

function sample() {
  const raw = weeklySnapshot(1).raw as Record<string, RecordRow[]>;
  raw.objectives.reverse();
  raw.objectives.push({
    record_id: "sub",
    fields: { title: "子目标", parentIds: ["o2"], krIds: ["B", "A"] },
  });
  raw.keyResults[0].fields.objectiveIds = ["o1", "sub"];
  raw.keyResults[1].fields.objectiveIds = [];
  raw.keyResults[2].fields.objectiveIds = [];
  raw.keyResults[2].fields.parentResultIds = ["B", "A"];
  raw.keyResults[3].fields.objectiveIds = [];
  raw.keyResults.push({
    record_id: "orphan",
    fields: { title: "结果 X", owner: ["p2"] },
  });
  const data = normalize(weeklySource, raw, { logs: 12345 });
  data.graph.snapshot.extractedAt = data.extractedAt =
    "2026-12-10T23:05:00.000Z";
  return data;
}

test("D10 · 图、看板、问答和预览只读各自绑定的版本", async (t) => {
  const db = await PGlite.create();
  await db.transaction(applyMigrations);
  const server = new PGLiteSocketServer({ db, port: 0, maxConnections: 20 });
  await server.start();
  process.env.OKR_PGLITE = "1";
  process.env.DATABASE_URL = `postgres://postgres:postgres@${server.getServerConn()}/postgres`;
  syntheticQueries(t);
  process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
  const { pool, query, transaction } = await import("../lib/db");
  t.after(async () => {
    await pool.end();
    await server.stop();
    await db.close();
  });
  const { dashboard, handle } = await import("../lib/api");
  const { queryRelations, queryPublished } = await import("../lib/chat-data");
  const { GET: page } = await import("../app/dashboard/route");
  const { GET: preview } = await import("../app/preview/[id]/route");
  const admin = randomUUID(),
    member = randomUUID();
  for (const [role, id] of Object.entries({ admin, member })) {
    await query(
      "INSERT INTO admins(id,username,role,password_hash) VALUES($1,$2,$2,'unused')",
      [id, role],
    );
    await query("INSERT INTO sessions VALUES ($1,$2,'infinity')", [
      digest(id),
      id,
    ]);
  }
  const request = (user = "") =>
    new Request("http://localhost/dashboard", {
      headers: { cookie: "okr_session=" + user },
    });
  const api = (user?: string) => handle(request(user), ["dashboard"]);
  const dataset = async (res: Response) => {
    assert.equal(res.status, 200);
    const html = await res.text();
    return JSON.parse(
      html.match(/<script id="dataset"[^>]*>(.*?)<\/script>/s)![1],
    );
  };
  assert.equal((await api()).status, 401);
  assert.equal((await page(request())).status, 307);
  assert.equal((await dashboard("member")).snapshot, null);

  const old = snapshot(),
    data = sample();
  old.extractedAt = old.graph.snapshot.extractedAt = "2026-12-10T16:00:00.000Z";
  const currentId = randomUUID(),
    publishedId = randomUUID();
  const published = await generate(
    old,
    run,
    {
      name: "测试",
      model: "test",
      baseUrl: "https://model.invalid",
      encryptedKey: encrypt("test"),
    },
    defaultSystemInstruction,
    1,
    async () => {},
    mockModel(),
  );
  published.entries = structuredClone(published.entries);
  Object.assign(published.entries[0].node, {
    ownerIds: ["p1", "external-private"],
    config: "内部节点属性",
  });
  Object.assign(published.entries[0].logs[0], {
    filledAtRaw: "飞书原始值",
    config: "内部采集属性",
  });
  Object.assign(published.entries[0].analysis, { config: "内部分析属性" });
  Object.assign(published.owners[0], { config: "内部归属属性" });
  Object.assign(published.stats, { config: "内部统计属性" });
  await transaction(async (c) => {
    await writeSnapshot(c, run.snapshotId, old);
    await writeSnapshot(c, currentId, data);
    await c.query(
      "INSERT INTO reports(id,snapshot_id,data) VALUES($1,$2,$3),($4,$5,$6)",
      [
        publishedId,
        run.snapshotId,
        published,
        randomUUID(),
        currentId,
        { ...published, stats: { rate: 66.7 }, focus: ["本期草稿"] },
      ],
    );
    await c.query(
      "INSERT INTO publications(id,report_id,admin_id) VALUES($1,$2,$3)",
      [randomUUID(), publishedId, admin],
    );
    await c.query("UPDATE app_state SET snapshot_id=$1,report_id=$2", [
      run.snapshotId,
      publishedId,
    ]);
  });

  await t.test(
    "当前指针从零点切到七点，发布版与管理员预览不变，读取不依赖原始 JSON",
    async (t) => {
      const context = { params: Promise.resolve({ id: publishedId }) };
      assert.equal((await preview(request(member), context)).status, 403);
      assert.equal((await preview(request(), context)).status, 307);
      assert.equal((await dashboard("member")).snapshot?.id, run.snapshotId);
      await query("UPDATE app_state SET snapshot_id=$1", [currentId]);
      await query("ALTER TABLE snapshots RENAME COLUMN data TO archived_data");
      t.after(async () => {
        await query(
          "ALTER TABLE snapshots RENAME COLUMN archived_data TO data",
        );
      });
      const result = await (await api(member)).json();
      assert.equal(result.snapshot.id, currentId);
      assert.equal(result.report.id, publishedId);
      assert.match(JSON.stringify(result.report), /本周无进展/);
      assert.doesNotMatch(
        JSON.stringify(result.report),
        /external-private|内部.*属性|飞书原始值/,
      );
      assert.deepEqual(result.report.data.entries[0].node.ownerIds, ["p1"]);
      assert.doesNotMatch(
        JSON.stringify(result),
        /本期草稿|66\.7|七点后开始复测|联合验证|06:59:59|modelId|workflowId|sourceKey|feishu\.cn|"logs":12345/,
      );
      for (const path of ["current", publishedId]) {
        const res = await handle(request(member), ["reports", path]);
        assert.deepEqual((await res.json()).report, result.report);
      }
      assert.deepEqual(
        await dataset(await page(request(member))),
        result.snapshot.graph,
      );
      const fixed = await dataset(await preview(request(admin), context));
      assert.deepEqual(fixed.nodes, old.graph.nodes);
      assert.equal(fixed.snapshot.source, old.source);
      assert.equal(
        (await dashboard("admin")).snapshot?.graph.snapshot.source,
        data.source,
      );
      const report = await queryPublished({ kind: "logs", node: "k1" });
      assert.equal(report.status, "ok");
      assert.equal(report.versionId, publishedId);
    },
  );

  await t.test(
    "目标、KR、双向顺序、负责人、未挂靠分组与含祖先的状态筛选一致",
    async () => {
      const result = await dashboard("member");
      const graph = result.snapshot!.graph;
      assert.deepEqual(graph.snapshot, { extractedAt: data.extractedAt });
      assert.deepEqual(Object.keys(graph.nodes), Object.keys(data.graph.nodes));
      assert.deepEqual(graph.nodes, data.graph.nodes);
      assert.deepEqual(graph.roots, ["o2", "o1", "unlinked-results"]);
      assert.equal(graph.edgeCount, data.graph.edgeCount);
      assert.equal(graph.sharedCount, data.graph.sharedCount);
      assert.deepEqual(
        graph.filters.map(({ status, count, ids }) => [
          status,
          count,
          ids.slice().sort(),
        ]),
        [
          ["", 4, ["o1", "o2", "orphan", "sub", "unlinked-results"]],
          ["已结束", 1, ["X", "unlinked-results"]],
          ["进行中", 3, ["A", "B", "C", "o1", "o2", "sub"]],
        ],
      );
      const answer = await queryRelations({ node: "C" });
      assert.equal(answer.status, "ok");
      assert.equal(answer.versionId, currentId);
      assert.equal(answer.syncedAt, data.extractedAt);
      assert.deepEqual(
        answer.nodes[0].paths.map((path) => path.map((n) => n.id)).sort(),
        [
          ["o1", "A", "C"],
          ["o2", "sub", "A", "C"],
          ["o2", "sub", "B", "C"],
        ],
      );
      const loose = await queryRelations({ node: "orphan" });
      assert.equal(loose.status, "ok");
      assert.deepEqual(
        loose.nodes[0].paths.map((path) => path.map((n) => n.id)),
        [["orphan"]],
      );
      assert.equal(
        (await queryRelations({ node: "结果 X" })).status,
        "ambiguous",
      );
      assert.equal(
        (await queryRelations({ owner: "同名" })).status,
        "ambiguous",
      );
      const person = await queryRelations({ owner: "p2" });
      assert.equal(person.status, "ok");
      assert.deepEqual(
        person.nodes.map((n) => n.id),
        ["B", "orphan"],
      );
      assert.doesNotMatch(
        JSON.stringify([answer, person, loose]),
        /联合验证|七点后|本期草稿|66\.7|filledAt|feishu\.cn|logs/,
      );
    },
  );

  await t.test("未回填和显式切回都使用相同的图字段白名单", async () => {
    const legacyId = randomUUID();
    const extra = {
      logs: [{ body: "隐藏日志", filledAt: "隐藏时间" }],
      stats: { rate: 66.7 },
      config: "后台配置",
    };
    Object.assign(data.graph, extra);
    Object.assign(data.graph.snapshot, extra);
    Object.assign(data.graph.nodes.A, extra, { title: "旧图 A" });
    await query("INSERT INTO snapshots(id,data) VALUES($1,$2)", [
      legacyId,
      data,
    ]);
    await query("UPDATE snapshots SET data=$1 WHERE id=$2", [data, currentId]);
    await query("UPDATE app_state SET snapshot_id=$1", [legacyId]);
    const checkLegacy = async () => {
      const result = await dashboard("member");
      assert.equal(result.snapshot?.graph.nodes.A.title, "旧图 A");
      const relation = await queryRelations({ node: "A" });
      assert.equal(relation.status, "ok");
      assert.equal(relation.nodes[0].title, "旧图 A");
      assert.doesNotMatch(
        JSON.stringify([result.snapshot, relation]),
        /隐藏|66\.7|后台配置|"logs":12345|feishu\.cn/,
      );
    };
    await checkLegacy();
    await query("UPDATE app_state SET snapshot_id=$1", [currentId]);
    assert.equal(
      (await dashboard("member")).snapshot?.graph.nodes.A.title,
      "结果 A",
    );
    process.env.OKR_GRAPH_READ = "legacy";
    try {
      await checkLegacy();
    } finally {
      delete process.env.OKR_GRAPH_READ;
    }
    assert.equal(
      (await dashboard("member")).snapshot?.graph.nodes.A.title,
      "结果 A",
    );
  });

  await t.test(
    "同名文本、外部联系人和真实负责人分开，旧图也不暴露外部用户标识",
    async () => {
      const raw = weeklySnapshot(1).raw as Record<string, RecordRow[]>;
      raw.keyResults[0].fields.owner = ["p1", "p1"];
      raw.keyResults[1].fields.owner = "同名";
      raw.keyResults[2].fields.owner = { id: "ou_private", name: "同名" };
      raw.keyResults[3].fields.owner = [
        { id: "external-private", name: "同名" },
      ];
      const data = normalize(weeklySource, raw, {});
      const id = randomUUID();
      await transaction(async (c) => {
        await writeSnapshot(c, id, data);
        await c.query("UPDATE app_state SET snapshot_id=$1", [id]);
      });
      const check = async () => {
        const graph = (await dashboard("member")).snapshot!.graph;
        assert.deepEqual(graph.nodes.A.ownerIds, ["p1"]);
        for (const id of ["B", "C", "X"]) {
          assert.deepEqual(graph.nodes[id].ownerIds, []);
          assert.equal(graph.nodes[id].owner, "同名");
        }
        const match = await queryRelations({ owner: "同名" });
        assert.equal(match.status, "ambiguous");
        assert.deepEqual(match.choices.map((n) => n.id).sort(), [
          "A",
          "B",
          "C",
          "X",
        ]);
        const picked = await queryRelations({ owner: "同名", node: "C" });
        assert.equal(picked.status, "ok");
        assert.deepEqual(
          picked.nodes.map((n) => n.id),
          ["C"],
        );
        const owner = await queryRelations({ owner: "p1" });
        assert.equal(owner.status, "ok");
        assert.deepEqual(
          owner.nodes.map((n) => n.id),
          ["A"],
        );
        assert.doesNotMatch(
          JSON.stringify([graph, match, owner]),
          /ou_private|external-private/,
        );
      };
      await check();
      process.env.OKR_GRAPH_READ = "legacy";
      try {
        await check();
        await query("UPDATE snapshots SET data=data-'raw' WHERE id=$1", [id]);
        const graph = (await dashboard("member")).snapshot!.graph;
        assert.equal(graph.nodes.X.owner, "同名");
        assert.deepEqual(graph.nodes.X.ownerIds, []);
        for (const owner of ["p1", "ou_private", "external-private"])
          assert.equal((await queryRelations({ owner })).status, "no-match");
        assert.equal(
          (await queryRelations({ owner: "同名", node: "X" })).status,
          "ok",
        );
      } finally {
        delete process.env.OKR_GRAPH_READ;
      }
    },
  );
});
