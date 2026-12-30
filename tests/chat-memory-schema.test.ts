import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { applyMigrations } from "../lib/migrations";
import { recoveryDatabase } from "./recovery-db";

test("独立模式迁移和记忆引用只使用本模式、本账号的记录", async (t) => {
  const open = await recoveryDatabase(t);
  await open("memory", null, async (db) => {
    const schema = '"Memory-' + randomBytes(10).toString("hex") + '"';
    await db.query(`CREATE SCHEMA ${schema}; SET search_path=${schema}`);
    const connection = {
      query: db.query.bind(db),
      exec: (sql: string) => db.query(sql),
    };
    await db.query("BEGIN");
    await applyMigrations(connection);
    await applyMigrations(connection, (name) => assert.fail(name));
    await db.query("COMMIT");
    assert.deepEqual(
      (
        await db.query(`SELECT to_regclass('public.memories') AS memories,
        to_regprocedure('public.chat_memory_matches(uuid,text[])') AS lookup`)
      ).rows,
      [{ memories: null, lookup: null }],
    );

    const owner = randomUUID(),
      id = randomUUID();
    await db.query(
      "INSERT INTO admins(id,username,password_hash) VALUES($1,'owner','unused')",
      [owner],
    );
    await db.query(
      "INSERT INTO memories(id,account_id,content) VALUES($1,$2,'记忆样例')",
      [id, owner],
    );
    process.env.PGOPTIONS = "-c search_path=" + schema;
    const { pool } = await import("../lib/db");
    try {
      const { quotationScope, scopeFor } = await import("../lib/chat-history");
      const { readPublishedChatPolicy } = await import("../lib/chat-policy");
      const policy = await readPublishedChatPolicy();
      await pool.query("CREATE TEMP TABLE memories(id uuid)");
      const quote = (account: string) =>
        quotationScope(account, "引用记忆样例", policy);
      assert.deepEqual(await quote(randomUUID()), scopeFor(policy));
      const result = await quote(owner);
      assert.ok(typeof result !== "string" && result.unknown);
      assert.deepEqual(Object.keys(result.preferences), [id]);
    } finally {
      await pool.end();
    }
  });
});
