import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { Feishu, normalize, type RecordRow } from "../lib/feishu";
import { applyMigrations } from "../lib/migrations";
import {
  snapshotRows,
  writeObservations,
  writeSnapshot,
} from "../lib/okr-snapshot";
import { encrypt } from "../lib/security";
import { roles, sourceSchema } from "../lib/types";
import { demoGraph, seedPreview } from "../scripts/seed-preview";
import { mockModel, run, snapshot } from "./fixtures";
import {
  fridayPeriods,
  timingExamples,
  weeklySnapshot,
  weeklySource,
} from "./database-fixtures";

const first = fridayPeriods.first;
const marker = { id: "fldFirst", type: 5, verifiedFirstFill: true };
function sample() {
  const source = structuredClone(weeklySource);
  source.url = "https://example.feishu.cn/wiki/node";
  source.tables.logs.fields.filledAt = marker;
  source.tables.objectives.fields.parentIds = {
    id: "parentIds",
    type: 18,
    targetTable: source.tables.objectives.id,
  };
  source.tables.people.fields.account = { id: "account", type: 11 };
  const raw = structuredClone(weeklySnapshot(1).raw) as Record<
    string,
    RecordRow[]
  >;
  raw.people[0].fields.account = [{ id: "ou_a", name: "账号一" }];
  raw.objectives[1].fields.parentIds = ["o1"];
  raw.keyResults[0].fields.objectiveIds = ["o2", "o1"];
  raw.keyResults[3].fields.objectiveIds = [];
  for (const l of raw.logs) l.fields.filledAt = l.fields.date;
  return { source, raw };
}

// 模拟 Wiki 解析与四表取数，使用字段名返回原值。
async function readSample(
  { source, raw }: ReturnType<typeof sample>,
  changing = false,
) {
  let revision = 1;
  const transport: typeof fetch = async (url) => {
    const path = new URL(String(url));
    const ok = (data: unknown) => Response.json({ code: 0, data });
    if (path.pathname.includes("/auth/"))
      return Response.json({
        code: 0,
        tenant_access_token: "test",
        expire: 300,
      });
    if (path.pathname.includes("/wiki/"))
      return ok({ node: { obj_type: "bitable", obj_token: "test" } });
    if (path.pathname.endsWith("/tables")) {
      if (changing) revision++;
      return ok({
        items: roles.map((r) => ({ table_id: source.tables[r].id, revision })),
      });
    }
    const role = roles.find((r) =>
      path.pathname.includes("/" + source.tables[r].id + "/"),
    )!;
    if (path.pathname.endsWith("/fields"))
      return ok({
        items: Object.entries(source.tables[role].fields).map(([key, b]) => ({
          field_id: b.id,
          field_name: key,
          type: b.type,
          property: { table_id: b.targetTable },
        })),
      });
    assert.deepEqual(
      JSON.parse(path.searchParams.get("field_names")!),
      Object.keys(source.tables[role].fields),
    );
    return ok({ items: raw[role] });
  };
  return new Feishu("test", "test", transport).sync(source, async () => {});
}

test("D03 · 四表来源、顺序、同名多人和代填均能追溯，重放与版本变动不影响旧记录", async (t) => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await db.transaction(applyMigrations);
  const data = sample(),
    id = randomUUID();
  const s = await readSample(data);
  const key =
    "feishu:" +
    createHash("sha256")
      .update(
        JSON.stringify(["test", ...roles.map((r) => data.source.tables[r].id)]),
      )
      .digest("hex");
  assert.equal(s.sourceKey, key);
  assert.ok(s.graph.nodes["unlinked-results"]);
  await db.transaction((tx) => writeSnapshot(tx, id, s));
  const rows = async (sql: string) => (await db.query(sql)).rows;
  const counts = () =>
    rows(`SELECT
    (SELECT count(*)::int FROM okr_entities) entities,
    (SELECT count(*)::int FROM okr_nodes) nodes,
    (SELECT count(*)::int FROM okr_people) people,
    (SELECT count(*)::int FROM okr_edges) edges,
    (SELECT count(*)::int FROM okr_node_people) owners,
    (SELECT count(*)::int FROM okr_logs) logs,
    (SELECT count(*)::int FROM okr_log_authors) authors,
    (SELECT count(*)::int FROM okr_log_krs) links`);
  const expected = [
    {
      entities: 17,
      nodes: 6,
      people: 4,
      edges: 5,
      owners: 5,
      logs: 7,
      authors: 7,
      links: 8,
    },
  ];
  assert.deepEqual(await counts(), expected);
  assert.deepEqual(
    await rows(
      "SELECT record_id,name,account_ids FROM okr_people ORDER BY position LIMIT 2",
    ),
    [
      { record_id: "p1", name: "同名", account_ids: ["ou_a"] },
      { record_id: "p2", name: "同名", account_ids: [] },
    ],
  );
  assert.deepEqual(
    await rows(
      "SELECT parent_id FROM okr_edges WHERE child_id='A' ORDER BY parent_position",
    ),
    [{ parent_id: "o2" }, { parent_id: "o1" }],
  );
  assert.deepEqual(
    await rows(
      "SELECT child_id FROM okr_edges WHERE parent_id='o1' ORDER BY child_position",
    ),
    ["o2", "A", "B", "C"].map((child_id) => ({ child_id })),
  );
  assert.deepEqual(
    await rows(
      "SELECT person_id FROM okr_node_people WHERE node_id='A' ORDER BY position",
    ),
    [{ person_id: "p1" }, { person_id: "p3" }],
  );
  assert.deepEqual(
    await rows(
      "SELECT person_id FROM okr_node_people WHERE role='assistant' AND node_id='B'",
    ),
    [{ person_id: "p4" }],
  );
  assert.deepEqual(
    await rows(
      "SELECT person_id,display_name FROM okr_log_authors WHERE log_id='shared'",
    ),
    [{ person_id: "p4", display_name: "协助人" }],
  );
  assert.deepEqual(
    await rows(
      "SELECT kr_id FROM okr_log_krs WHERE log_id='shared' ORDER BY position",
    ),
    [{ kr_id: "A" }, { kr_id: "B" }],
  );
  assert.deepEqual(
    await rows("SELECT record_id,body FROM okr_logs ORDER BY position"),
    s.logs.map((l) => ({ record_id: l.recordId, body: l.body })),
  );
  assert.deepEqual(
    await rows(`SELECT l.record_id, l.business_date::text AS date, l.filled_at_precision AS precision, l.filled_at_source AS field,
    (extract(epoch FROM l.filled_at)*1000)::bigint::text AS ms,
    s.data->'raw'->'logs'->l.position->'fields'->>'filledAt' AS raw
    FROM okr_logs l JOIN snapshots s ON s.id=l.snapshot_id WHERE l.record_id IN ('shared','cutoff') ORDER BY l.position`),
    ["shared", "cutoff"].map((record_id, i) => {
      const ms = String(Date.parse(first.end) + i - 1);
      return {
        record_id,
        date: "2026-12-11",
        precision: "millisecond",
        field: marker.id,
        ms,
        raw: ms,
      };
    }),
  );
  const [{ data: replay }] = (
    await db.query<{ data: typeof s }>("SELECT data FROM snapshots")
  ).rows;
  await db.transaction((tx) => writeObservations(tx, id, replay));
  await db.transaction((tx) => writeSnapshot(tx, id, replay));
  assert.deepEqual(await counts(), expected);
  data.source.appId = "rotated";
  data.raw.keyResults.pop();
  data.raw.logs = data.raw.logs.filter((l) => l.record_id !== "closed");
  Object.assign(data.raw.keyResults[0].fields, {
    title: "改名",
    owner: ["p2"],
  });
  const next = await readSample(data);
  assert.equal(next.sourceKey, key);
  await db.transaction((tx) => writeSnapshot(tx, randomUUID(), next));
  assert.deepEqual(
    await rows(
      `SELECT n.title, p.person_id FROM okr_nodes n JOIN okr_node_people p ON n.snapshot_id=p.snapshot_id AND n.record_id=p.node_id WHERE n.record_id='A' ORDER BY p.person_id`,
    ),
    [
      { title: "结果 A", person_id: "p1" },
      { title: "改名", person_id: "p2" },
      { title: "结果 A", person_id: "p3" },
    ],
  );
  assert.deepEqual(
    await rows("SELECT snapshot_id FROM okr_nodes WHERE record_id='X'"),
    [{ snapshot_id: id }],
  );
  assert.deepEqual(await rows("SELECT count(*)::int AS n FROM okr_entities"), [
    { n: 17 },
  ]);
  data.source.tables.logs.id = "tblOtherLogs";
  assert.notEqual((await readSample(data)).sourceKey, key);
});

test("D03 · 只采信核实的首次有效填写字段，保留精度、缺口及旧日期", async (t) => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await db.transaction(applyMigrations);
  const data = sample();
  const { blank, edited } = timingExamples;
  const fields = {
    date: blank.businessDate,
    krIds: ["A"],
    body: "正文",
    author: ["p1"],
  };
  data.raw.logs = [
    { ...blank },
    { ...edited },
    { filledAt: "2026-12-11T06:59:59.999999+08:00" },
    { filledAt: "2026-12-11" },
    { filledAt: "2026-12-11T06:59:00" },
    { filledAt: "2026-02-30T01:00:00Z" },
    { filledAt: null },
    { filledAt: "2026-12-11T07:00:00.0000001+08:00" },
    { filledAt: ["2026-12-11T07:00:00Z"] },
    { filledAt: "0000-12-11T07:00:00Z" },
    { filledAt: "2026-12-11T07:00:00+14:10" },
  ].map((e, i) => ({ record_id: "L" + i, fields: { ...fields, ...e } }));
  assert.deepEqual(
    sourceSchema.parse(data.source).tables.logs.fields.filledAt,
    marker,
  );
  const id = randomUUID(),
    s = await readSample(data);
  await db.transaction((tx) => writeSnapshot(tx, id, s));
  const times = async (id: string) =>
    (
      await db.query<{
        date: string;
        before: boolean | null;
        missing: boolean;
      }>(
        `SELECT business_date::text AS date, filled_at_raw AS raw, filled_at_timezone AS zone, filled_at_precision AS precision, time_missing_reason IS NOT NULL AS missing,
    filled_at < $2::timestamptz AS before, to_char(filled_at AT TIME ZONE 'UTC','US') AS micros FROM okr_logs WHERE snapshot_id=$1 ORDER BY position`,
        [id, first.end],
      )
    ).rows;
  const result = await times(id);
  assert.deepEqual(
    result.slice(0, 3),
    [blank.filledAt, edited.filledAt, "2026-12-11T06:59:59.999999+08:00"].map(
      (raw, i) => ({
        date: blank.businessDate,
        raw,
        zone: "+08:00",
        precision: i === 2 ? "microsecond" : "second",
        missing: false,
        before: i !== 0,
        micros: i === 2 ? "999999" : "000000",
      }),
    ),
  );
  for (const row of result.slice(3))
    assert.ok(
      row.missing && row.before === null && row.date === blank.businessDate,
    );
  data.raw.logs[1].fields.body = "改过文字";
  const later = await readSample(data);
  await db.transaction((tx) => writeSnapshot(tx, randomUUID(), later));
  assert.deepEqual(
    (
      await db.query(
        "SELECT count(DISTINCT filled_at)::int AS times,count(DISTINCT body)::int AS bodies FROM okr_logs WHERE record_id='L1'",
      )
    ).rows,
    [{ times: 1, bodies: 2 }],
  );
  for (const verified of [false, undefined]) {
    if (verified === false)
      data.source.tables.logs.fields.filledAt = {
        ...marker,
        verifiedFirstFill: false,
      };
    else delete data.source.tables.logs.fields.filledAt;
    const incomplete = await readSample(data),
      key = randomUUID();
    await db.transaction((tx) => writeSnapshot(tx, key, incomplete));
    assert.ok(
      (await times(key)).every(
        (row) =>
          row.missing && row.before === null && row.date === blank.businessDate,
      ),
    );
  }
});

test("D03 · 显示名和外部用户不推断业务人员，缺来源时按快照隔离", () => {
  const { source, raw } = sample();
  raw.logs[0].fields.author = ["同名", "同名"];
  raw.logs[1].fields.author = { id: "ou_b", name: "同名" };
  raw.logs[2].fields.author = "同名；协助人";
  raw.people[1].fields.account = "显示账号";
  const s = normalize(source, raw, {});
  const id = randomUUID();
  const rows = snapshotRows(id, s, source);
  assert.equal(rows.snapshot.source_key, "snapshot:" + id);
  assert.deepEqual(
    rows.okr_log_authors
      .slice(0, 5)
      .map((p) => [p.display_name, p.person_id, p.source_ref]),
    [
      ["同名", null, null],
      ["同名", null, null],
      ["同名", null, "ou_b"],
      ["同名", null, null],
      ["协助人", null, null],
    ],
  );
  assert.deepEqual(rows.okr_people[1].account_ids, []);
  const mapped = structuredClone(weeklySource);
  mapped.tables.logs.fields.filledAt = {
    ...mapped.tables.logs.fields.date,
    verifiedFirstFill: true,
  };
  const historical = snapshotRows(id, weeklySnapshot(1), mapped);
  assert.equal(
    historical.okr_logs.find((l) => l.record_id === "shared")?.filled_at,
    "2026-12-10T22:59:59.999Z",
  );
});

test("D03 · 版本变化、填报字段类型错误、悬空关联及环路仍由同步校验阻止", async () => {
  await assert.rejects(readSample(sample(), true), /持续变化/);
  const invalid = sample();
  invalid.source.tables.logs.fields.filledAt = { ...marker, type: 1002 };
  await assert.rejects(readSample(invalid), /类型/);
  const orphan = sample();
  orphan.raw.logs[0].fields.krIds = ["does-not-exist"];
  await assert.rejects(readSample(orphan), /不存在/);
  const cycle = sample();
  cycle.raw.objectives[0].fields.parentIds = ["o2"];
  await assert.rejects(readSample(cycle), /循环/);
});

test("D03 · 旧快照可用原始配置重放，混合演示分别保留图和报告的快照与全部日志", async (t) => {
  process.env.APP_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  const db = await PGlite.create();
  t.after(() => db.close());
  await db.transaction(applyMigrations);
  const historic = weeklySnapshot(1),
    id = randomUUID();
  await db.query("INSERT INTO snapshots(id,data) VALUES($1,$2)", [
    id,
    historic,
  ]);
  await db.transaction((tx) =>
    writeObservations(tx, id, historic, weeklySource),
  );
  assert.deepEqual(
    (
      await db.query(
        "SELECT count(*)::int AS n FROM okr_logs WHERE filled_at IS NULL AND source_key LIKE 'feishu:%'",
      )
    ).rows,
    [{ n: 7 }],
  );
  const graph = await demoGraph(),
    logs = snapshot(),
    model = {
      name: "测试",
      model: "test",
      baseUrl: "https://model.invalid/v1",
      encryptedKey: encrypt("test"),
    };
  const graphOnly = { ...logs, graph, raw: {}, logs: [] };
  await seedPreview(db, graphOnly, model, run, mockModel(), logs);
  assert.deepEqual(
    (
      await db.query(`SELECT state.snapshot_id=(SELECT id FROM snapshots ORDER BY created_at DESC LIMIT 1) AS newest,
    state.snapshot_id<>r.snapshot_id AS separate,r.snapshot_id::text=r.data->>'snapshotId' AS linked,
    (SELECT count(*)::int FROM okr_logs WHERE snapshot_id=r.snapshot_id) AS logs,
    (SELECT count(*)::int FROM okr_log_krs WHERE snapshot_id=r.snapshot_id) AS links,
    (SELECT count(*)::int FROM okr_nodes WHERE snapshot_id=state.snapshot_id) AS nodes
    FROM app_state state JOIN reports r ON r.id=state.report_id`)
    ).rows,
    [
      {
        newest: true,
        separate: true,
        linked: true,
        logs: 3,
        links: 4,
        nodes: Object.values(graph.nodes).filter((n) => n.type !== "a").length,
      },
    ],
  );
  assert.deepEqual(
    (
      await db.query(
        "SELECT person_id,source_ref,display_name FROM okr_log_authors WHERE log_id='l1'",
      )
    ).rows,
    [{ person_id: null, source_ref: "ou_helper", display_name: "协助人" }],
  );
  const { source, raw } = sample();
  const local = normalize(source, raw, {});
  await seedPreview(
    db,
    local,
    model,
    { ...run, start: "2026-12-01", end: "2026-12-13" },
    mockModel(),
  );
  assert.deepEqual(
    (
      await db.query(
        "SELECT s.snapshot_id=r.snapshot_id AS linked FROM app_state s JOIN reports r ON r.id=s.report_id",
      )
    ).rows,
    [{ linked: true }],
  );
});
