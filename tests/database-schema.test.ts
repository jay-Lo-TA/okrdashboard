import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { applyMigrations } from "../lib/migrations";
import { fridayPeriods, logEvidence } from "./database-fixtures";
import { seedV10, v10Links } from "./database-v10";

const migration = "011_okr_observations.sql";

test("010 升级保留原快照与所有关联，迁移不回填，重启不重复执行", async (t) => {
  process.env.APP_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  const db = await PGlite.create();
  t.after(() => db.close());
  await seedV10(db);
  const snapshots = () => db.query("SELECT * FROM snapshots ORDER BY id");
  const before = (await snapshots()).rows;
  const links = await v10Links(db);
  const applied: string[] = [];
  await db.transaction((tx) =>
    applyMigrations(tx, (name) => applied.push(name)),
  );
  assert.equal(applied[0], migration);
  assert.deepEqual((await snapshots()).rows, before);
  assert.deepEqual(await v10Links(db), links);
  assert.deepEqual((await db.query("SELECT * FROM okr_snapshots")).rows, []);
  await db.transaction((tx) =>
    applyMigrations(tx, (name) => assert.fail(`重复迁移 ${name}`)),
  );
});

test("空库升级后，来源、实体、版本与各类关系受同快照约束", async (t) => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await db.transaction(applyMigrations);
  const first = randomUUID(),
    next = randomUUID(),
    other = randomUUID();
  const a = "feishu:" + "a".repeat(64),
    b = "feishu:" + "b".repeat(64);
  const reject = (sql: string, code: string) =>
    assert.rejects(db.query(sql), { code });
  const rows = async (sql: string) => (await db.query(sql)).rows;
  await db.exec(`
    INSERT INTO snapshots(id,data) VALUES ('${first}','{}'),('${next}','{}'),('${other}','{}');
    INSERT INTO okr_snapshots(snapshot_id,source_key,source_url,observed_at) VALUES
      ('${first}','${a}','test','${fridayPeriods.first.readEnd}'),
      ('${next}','${a}','test','${fridayPeriods.second.readEnd}'),
      ('${other}','${b}','test','${fridayPeriods.first.readEnd}');
    INSERT INTO okr_entities(source_key,kind,record_id) VALUES
      ('${a}','o','O'),('${a}','o','P'),('${a}','k','A'),('${a}','k','B'),
      ('${a}','person','p1'),('${a}','person','p2'),('${a}','log','shared'),
      ('${b}','k','A'),('${b}','k','X');
    INSERT INTO okr_nodes(snapshot_id,source_key,kind,record_id,position,title) VALUES
      ('${first}','${a}','o','O',0,'目标'),('${first}','${a}','o','P',1,'子目标'),
      ('${first}','${a}','k','A',2,'原名'),('${first}','${a}','k','B',3,'另一项'),
      ('${next}','${a}','k','A',0,'改名'),('${other}','${b}','k','A',0,'异源');
    INSERT INTO okr_people(snapshot_id,source_key,record_id,position,name) VALUES
      ('${first}','${a}','p1',0,'同名'),('${first}','${a}','p2',1,'同名');
    INSERT INTO okr_edges(snapshot_id,parent_id,parent_kind,child_id,child_kind,child_position,parent_position) VALUES
      ('${first}','O','o','P','o',0,0),('${first}','O','o','A','k',1,1),
      ('${first}','P','o','A','k',0,0),('${first}','A','k','B','k',0,0);
    INSERT INTO okr_node_people(snapshot_id,node_id,role,position,person_id,display_name) VALUES
      ('${first}','A','owner',0,'p2','同名'),('${first}','A','owner',1,'p1','同名'),
      ('${first}','B','assistant',0,'p1','同名'),('${next}','A','owner',0,NULL,'同名');
    INSERT INTO okr_logs(snapshot_id,source_key,record_id,position,author,body,time_missing_reason)
      VALUES ('${first}','${a}','shared',0,'同名','联合验证','仅日期');
    INSERT INTO okr_log_krs(snapshot_id,log_id,kr_id,position) VALUES
      ('${first}','shared','B',0),('${first}','shared','A',1);
  `);
  assert.deepEqual(
    await rows(
      `SELECT title FROM okr_nodes WHERE record_id='A' ORDER BY source_key,title`,
    ),
    [{ title: "原名" }, { title: "改名" }, { title: "异源" }],
  );
  assert.deepEqual(
    await rows(
      "SELECT parent_id FROM okr_edges WHERE child_id='A' ORDER BY parent_position",
    ),
    [{ parent_id: "P" }, { parent_id: "O" }],
  );
  assert.deepEqual(
    await rows(
      "SELECT person_id FROM okr_node_people WHERE role='owner' AND person_id IS NOT NULL ORDER BY position",
    ),
    [{ person_id: "p2" }, { person_id: "p1" }],
  );
  assert.deepEqual(
    await rows("SELECT kr_id FROM okr_log_krs ORDER BY position"),
    [{ kr_id: "B" }, { kr_id: "A" }],
  );
  assert.deepEqual(await rows("SELECT * FROM okr_log_authors"), []);
  assert.deepEqual(await rows("SELECT * FROM admins"), []);
  await reject(
    `UPDATE okr_snapshots SET source_key='snapshot:${first}' WHERE snapshot_id='${other}'`,
    "23514",
  );
  await reject(`INSERT INTO okr_entities VALUES ('${a}','k','A')`, "23505");
  await reject(
    `INSERT INTO okr_entities VALUES ('${a}','a','unlinked-results')`,
    "23514",
  );
  const node =
    "INSERT INTO okr_nodes(snapshot_id,source_key,kind,record_id,position,title) VALUES";
  await reject(`${node} ('${first}','${b}','k','X',4,'异源')`, "23503");
  await reject(`${node} ('${first}','${a}','k','X',4,'错实体')`, "23503");
  const edge =
    "INSERT INTO okr_edges(snapshot_id,parent_id,parent_kind,child_id,child_kind,child_position,parent_position) VALUES";
  await reject(`${edge} ('${first}','O','o','A','k',2,2)`, "23505");
  await reject(`${edge} ('${first}','O','o','X','k',2,0)`, "23503");
  await reject(`${edge} ('${next}','A','k','B','k',0,0)`, "23503");
  await reject(`${edge} ('${first}','A','k','O','o',1,0)`, "23514");
  await reject(
    `UPDATE okr_node_people SET person_id='p1' WHERE snapshot_id='${next}'`,
    "23503",
  );
  const link =
    "INSERT INTO okr_log_krs(snapshot_id,log_id,kr_id,position) VALUES";
  await reject(`${link} ('${first}','shared','A',2)`, "23505");
  await reject(`${link} ('${first}','shared','O',2)`, "23503");
  await reject(`${link} ('${next}','shared','A',0)`, "23503");
});

test("北京时间七点前后相差一毫秒，换时区不改归期，日期与观察时间不能代填", async (t) => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await db.transaction(applyMigrations);
  const id = randomUUID();
  const source = "snapshot:" + id;
  await db.query("INSERT INTO snapshots(id,data) VALUES ($1,'{}')", [id]);
  await db.query(
    "INSERT INTO okr_snapshots(snapshot_id,source_key,source_url,observed_at) VALUES ($1,$2,'test',$3)",
    [id, source, fridayPeriods.first.readEnd],
  );
  const logs = logEvidence.filter((l) => ["shared", "cutoff"].includes(l.id));
  for (const [position, log] of logs.entries()) {
    await db.query("INSERT INTO okr_entities VALUES ($1,'log',$2)", [
      source,
      log.id,
    ]);
    await db.query(
      `INSERT INTO okr_logs(snapshot_id,source_key,record_id,position,business_date,
      author,body,filled_at,filled_at_source,filled_at_raw,filled_at_precision,filled_at_timezone)
      VALUES ($1,$2,$3,$4,'2026-12-11',$5,$6,$7,'test-field',$8,'millisecond','Asia/Shanghai')`,
      [
        id,
        source,
        log.id,
        position,
        log.author,
        log.body,
        log.filledAt,
        log.filledAt,
      ],
    );
  }
  await db.exec(`
    INSERT INTO okr_entities VALUES ('${source}','log','dateOnly');
    INSERT INTO okr_logs(snapshot_id,source_key,record_id,position,business_date,author,body,time_missing_reason)
      VALUES ('${id}','${source}','dateOnly',2,'2026-12-11','未识别','仅日期','缺少可信时间映射');
  `);
  for (const zone of ["Asia/Shanghai", "America/New_York", "UTC"]) {
    await db.transaction(async (tx) => {
      await tx.exec(`SET LOCAL TIME ZONE '${zone}'`);
      const { rows } = await tx.query(
        `SELECT record_id, business_date::text AS date,
        (extract(epoch FROM filled_at)*1000)::bigint::text AS ms,
        filled_at < $1::timestamptz AS before_cutoff FROM okr_logs ORDER BY position`,
        [fridayPeriods.first.end],
      );
      assert.deepEqual(rows, [
        {
          record_id: "shared",
          date: "2026-12-11",
          ms: String(Date.parse(fridayPeriods.first.end) - 1),
          before_cutoff: true,
        },
        {
          record_id: "cutoff",
          date: "2026-12-11",
          ms: String(Date.parse(fridayPeriods.first.end)),
          before_cutoff: false,
        },
        {
          record_id: "dateOnly",
          date: "2026-12-11",
          ms: null,
          before_cutoff: null,
        },
      ]);
    });
  }
  await assert.rejects(
    db.query(
      "UPDATE okr_logs SET filled_at_source=NULL WHERE record_id='shared'",
    ),
    { code: "23514" },
  );
});
