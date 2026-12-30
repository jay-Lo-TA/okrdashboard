import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { Client } from "pg";
import { applyMigrations } from "../lib/migrations";
import { checksums, recoveryDatabase } from "./recovery-db";

async function migrate(db: Client, interrupt = false) {
  const applied: string[] = [];
  await db.query("BEGIN");
  try {
    await applyMigrations(
      {
        query: db.query.bind(db),
        exec: (sql) =>
          db.query(interrupt && applied.length === 4 ? "SELECT 1/0" : sql),
      },
      (name) => applied.push(name),
    );
    await db.query("COMMIT");
    return applied;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}

test("旧会话升级中断、两次冷备恢复及检索权限保持", async (t) => {
  assert.ok(process.env.OKR_D18_PG_BIN && process.getuid?.());
  const open = await recoveryDatabase(t);
  const files = (await readdir("migrations"))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  const legacy = files.filter((name) => name < "029");
  assert.equal(legacy.length, 28);
  assert.ok(!files.some((name) => name.startsWith("029")));
  const before = await open("legacy", null, async (db) => {
    await db.query(`CREATE ROLE migrator LOGIN; CREATE ROLE runtime LOGIN;
      GRANT CREATE ON SCHEMA public TO migrator; SET ROLE migrator;
      CREATE TABLE schema_migrations(name text PRIMARY KEY)`);
    for (const name of legacy) {
      await db.query(await readFile("migrations/" + name, "utf8"));
      await db.query("INSERT INTO schema_migrations VALUES($1)", [name]);
    }
    await db.query(`INSERT INTO admins(id,username,password_hash,role) VALUES(gen_random_uuid(),'reader','unused','member');
      INSERT INTO conversations(id,account_id,title) SELECT gen_random_uuid(),id,'旧会话' FROM admins;
      INSERT INTO chat_messages(id,account_id,conversation_id,request_id,role,content,status)
        SELECT gen_random_uuid(),account_id,id,gen_random_uuid(),'assistant','旧回答','completed' FROM conversations;
      INSERT INTO memories(id,account_id,content) SELECT gen_random_uuid(),id,'旧记忆' FROM admins;
      GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO runtime;
      GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO runtime`);
    return checksums(db);
  });

  const provision = await readFile("scripts/provision-query.sql", "utf8");
  async function supply(db: Client) {
    await db.query(
      "SET okr.application_role='runtime'; SET okr.dedicated_database='postgres'",
    );
    await db.query(provision);
  }
  async function permissions() {
    const reader = new Client({ user: "okr_query" });
    await reader.connect();
    try {
      assert.deepEqual(
        (
          await reader.query(
            "SELECT session_user,current_user,ok FROM query_api.isolated",
          )
        ).rows,
        [{ session_user: "okr_query", current_user: "okr_query", ok: true }],
      );
      await reader.query("SELECT record_id FROM query_api.nodes");
      for (const sql of [
        "SELECT * FROM public.memories",
        "SELECT * FROM public.chat_messages",
        "DELETE FROM public.memories",
      ])
        await assert.rejects(reader.query(sql), { code: "42501" });
    } finally {
      await reader.end();
    }
  }

  const after = await open("upgraded", "legacy", async (db) => {
    assert.deepEqual(await checksums(db), before);
    await db.query("SET ROLE migrator");
    await assert.rejects(migrate(db, true), { code: "22012" });
    assert.deepEqual(await checksums(db), before);
    assert.deepEqual(await migrate(db), files.slice(legacy.length));
    await db.query(
      "GRANT SELECT,INSERT,DELETE ON chat_input_checks TO runtime; RESET ROLE",
    );
    await supply(db);
    await db.query("ALTER ROLE okr_query LOGIN; SET ROLE runtime");
    assert.deepEqual(
      (
        await db.query(
          "SELECT content,chat_route,reuse_scope FROM chat_messages",
        )
      ).rows,
      [{ content: "旧回答", chat_route: null, reuse_scope: null }],
    );
    assert.deepEqual(
      (await db.query("SELECT content,direct_input,reuse_scope FROM memories"))
        .rows,
      [{ content: "旧记忆", direct_input: false, reuse_scope: null }],
    );
    await db.query(`UPDATE app_state SET
      chat_policy=jsonb_set(chat_policy,'{categories,logs}','false') || '{"version":2}',
      chat_draft=chat_draft || '{"revision":3}'`);
    await permissions();
    return checksums(db);
  });

  await open("restored", "upgraded", async (db) => {
    assert.deepEqual(await checksums(db), after);
    await permissions();
    await db.query("SET ROLE migrator");
    assert.deepEqual(await migrate(db), []);
    await db.query("RESET ROLE");
    await supply(db);
    await permissions();
    assert.deepEqual(await checksums(db), after);
  });
});
