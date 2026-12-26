import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { applyMigrations } from "../lib/migrations";
import { seedV21, v21Migrations } from "./v21";

test("V2.1 升级保留管理员和发布修订，重启与恢复后会话、记忆及模型选择仍在", async () => {
  process.env.APP_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  const root = await mkdtemp(join(tmpdir(), "okr-v21-"));
  const source = join(root, "source");
  const copy = join(root, "copy");
  let db = await PGlite.create(source);
  try {
    const legacy = await seedV21(db);
    const { adminId, passwordHash, publishedId, revisedId, draftId } = legacy;
    await db.close();
    await cp(source, copy, { recursive: true });
    db = await PGlite.create(copy);
    const rows = async (sql: string) => (await db.query(sql)).rows;
    assert.deepEqual(
      await rows("SELECT name FROM schema_migrations ORDER BY name"),
      v21Migrations.map((name) => ({ name })),
    );
    assert.deepEqual(await rows("SELECT id, password_hash FROM admins"), [
      { id: adminId, password_hash: passwordHash },
    ]);
    await db.transaction((tx) =>
      applyMigrations(tx, (name) => assert.ok(!v21Migrations.includes(name))),
    );
    assert.deepEqual(
      await rows("SELECT id, password_hash, role, enabled FROM admins"),
      [
        {
          id: adminId,
          password_hash: passwordHash,
          role: "admin",
          enabled: true,
        },
      ],
    );
    assert.deepEqual(await rows("SELECT report_id FROM app_state"), [
      { report_id: revisedId },
    ]);
    assert.deepEqual(
      await rows("SELECT report_id, admin_id FROM publications"),
      [{ report_id: publishedId, admin_id: adminId }],
    );
    assert.deepEqual(
      await rows(`SELECT before_report_id, after_report_id, admin_id, changes
        FROM report_focus_edits`),
      [
        {
          before_report_id: publishedId,
          after_report_id: revisedId,
          admin_id: adminId,
          changes: { risks: { before: [], after: ["人工核对"] } },
        },
      ],
    );
    assert.deepEqual(
      await rows(`SELECT id FROM reports WHERE NOT data ? 'editedAt'
        AND id NOT IN (SELECT report_id FROM publications)`),
      [{ id: draftId }],
    );
    const server = new PGLiteSocketServer({ db, port: 0 });
    await server.start();
    process.env.OKR_PGLITE = "1";
    process.env.DATABASE_URL = `postgres://postgres:postgres@${server.getServerConn()}/postgres`;
    const { pool } = await import("../lib/db");
    let conversationId: string, modelId: string;
    try {
      const { login, admin } = await import("../lib/auth");
      const origin = (process.env.APP_ORIGIN = "http://localhost:3000");
      const req = new Request(origin, { headers: { origin } });
      const token = await login(req, legacy.username, legacy.password, "admin");
      req.headers.set("cookie", `okr_session=${token}`);
      assert.deepEqual(await admin(req), {
        id: adminId,
        username: legacy.username,
        role: "admin",
      });
      const { handle } = await import("../lib/api");
      async function post(path: string, data: unknown) {
        const response = await handle(
          new Request(origin + "/api/" + path, {
            method: "POST",
            headers: req.headers,
            body: JSON.stringify(data),
          }),
          path.split("/"),
        );
        assert.ok(response.ok, path);
        return response.json();
      }
      const model = await post("admin/models", {
        name: "隔离模型",
        baseUrl: "https://model.invalid/v1",
        model: "test",
        apiKey: randomUUID(),
      });
      modelId = model.id;
      await post("admin/models/default-chat", { id: modelId });
      await post("memories", { content: "先列风险" });
      const { startQuestion, finishAnswer } =
        await import("../lib/conversations");
      const turn = await startQuestion(adminId, {
        content: "本期风险",
        requestId: randomUUID(),
      });
      conversationId = turn.conversationId;
      await finishAnswer(adminId, turn, {
        status: "completed",
        content: "已人工核对",
      });
    } finally {
      await pool.end();
      await server.stop();
    }
    await db.close();
    const restored = join(root, "restored");
    await cp(copy, restored, { recursive: true });
    for (const dir of [copy, restored]) {
      db = await PGlite.create(dir);
      await db.transaction((tx) =>
        applyMigrations(tx, (name) => assert.fail(`重复迁移 ${name}`)),
      );
      assert.deepEqual(
        await rows(`SELECT s.report_id, c.id AS model_id, c.version
          FROM app_state s JOIN configurations c ON c.id=s.chat_model_id`),
        [{ report_id: revisedId, model_id: modelId, version: 1 }],
      );
      assert.deepEqual(await rows("SELECT account_id, content FROM memories"), [
        { account_id: adminId, content: "先列风险" },
      ]);
      assert.deepEqual(
        await rows(`SELECT account_id, conversation_id, content FROM chat_messages
          WHERE status='completed' ORDER BY position`),
        ["本期风险", "已人工核对"].map((content) => ({
          account_id: adminId,
          conversation_id: conversationId,
          content,
        })),
      );
      await db.close();
    }
  } finally {
    if (!db.closed) await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
