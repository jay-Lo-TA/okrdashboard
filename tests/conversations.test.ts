import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { applyMigrations } from "../lib/migrations";
import { hashPassword } from "../lib/security";
import type { ChatMessage, ChatSource } from "../lib/conversations";

test("个人会话的归属、请求去重、重试与持久化", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "okr-conversations-"));
  let db = await PGlite.create(dir);
  const server = new PGLiteSocketServer({ db, port: 0, maxConnections: 8 });
  await server.start();
  process.env.OKR_PGLITE = "1";
  process.env.DATABASE_URL = `postgres://postgres:postgres@${server.getServerConn()}/postgres`;
  const origin = (process.env.APP_ORIGIN = "http://localhost:3000");
  const { query, pool } = await import("../lib/db");
  t.after(async () => {
    if (!pool.ended) await pool.end();
    await server.stop();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });
  await db.transaction(applyMigrations);
  const { handle } = await import("../lib/api");
  const { startQuestion, finishAnswer } = await import("../lib/conversations");
  const request = (
    cookie: string,
    path: string,
    method = "GET",
    body?: unknown,
    from = origin,
  ) =>
    handle(
      new Request(origin + "/api/" + path, {
        method,
        headers: { origin: from, cookie },
        body: JSON.stringify(body),
      }),
      path.split("/"),
    );
  async function account(role = "member") {
    const id = randomUUID(),
      password = randomUUID();
    await query(
      "INSERT INTO admins(id,username,password_hash,role) VALUES($1,$2,$3,$4)",
      [id, id, hashPassword(password), role],
    );
    const login = await request("", "session", "POST", {
      username: id,
      password,
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    return {
      id,
      token: cookie.slice("okr_session=".length),
      call: request.bind(null, cookie),
    };
  }
  const a = await account(),
    b = await account(),
    admin = await account("admin");
  const list = "conversations";
  assert.equal((await request("", list)).status, 401);
  const input = { requestId: randomUUID(), content: "谁还没填？" };
  await assert.rejects(startQuestion(a.id, { ...input, content: " \n " }));
  assert.equal((await a.call(list, "POST", input)).status, 404);
  // Force the second insert to fail after the conversation row was created.
  await query(
    "ALTER TABLE chat_messages ADD CONSTRAINT block_answer CHECK (role <> 'assistant')",
  );
  await assert.rejects(startQuestion(a.id, input), { code: "23514" });
  await query("ALTER TABLE chat_messages DROP CONSTRAINT block_answer");
  assert.deepEqual(await (await a.call(list)).json(), []);

  const attempts = await Promise.all(
    [a, a, b].map(({ id }) => startQuestion(id, input)),
  );
  assert.equal(attempts.filter((x) => x.started).length, 2);
  const [first, duplicate, other] = attempts;
  assert.equal(first.answerId, duplicate.answerId);
  assert.notEqual(first.conversationId, other.conversationId);
  await t.test(
    "PGlite 并发查询登录身份和历史时保持各自的参数与结果",
    async (t) => {
      const { getSession } = await import("../lib/auth");
      const { listConversations } = await import("../lib/conversations");
      // Hold the first socket message until another connection has queued one.
      const blocked = db.runExclusive(() =>
        t.waitFor(() => assert.ok(server.getStats().queuedQueries > 0)),
      );
      const [session, history] = await Promise.all([
        getSession(a.token),
        listConversations(b.id),
        blocked,
      ]);
      assert.equal(session?.id, a.id);
      assert.deepEqual(
        history.map(({ id, title }) => ({ id, title })),
        [{ id: other.conversationId, title: input.content }],
      );
    },
  );
  assert.equal((await (await a.call(list)).json()).length, 1);
  const conversationId = first.conversationId;
  const path = list + "/" + conversationId;
  for (const method of ["GET", "PATCH", "DELETE"])
    assert.equal((await request("", path, method)).status, 401);
  await assert.rejects(startQuestion(a.id, { ...input, content: "换个问题" }), {
    status: 409,
  });
  const follow = {
    requestId: randomUUID(),
    conversationId,
    content: "支撑哪个目标？",
  };
  const sources: ChatSource[] = [
    {
      type: "report",
      versionId: randomUUID(),
      period: { start: "2026-12-14", end: "2026-12-20" },
      target: { type: "missing" },
    },
    {
      type: "graph",
      versionId: randomUUID(),
      syncedAt: "2026-12-20T00:00:00Z",
      target: { type: "node", id: "k1" },
    },
  ];
  await query("INSERT INTO reports(id,data) VALUES($1,$2)", [
    sources[0].versionId,
    { run: { start: "2026-12-14", end: "2026-12-20" } },
  ]);
  await query(
    "INSERT INTO publications(id,report_id,admin_id) VALUES($1,$2,$3)",
    [randomUUID(), sources[0].versionId, admin.id],
  );
  const answer = { status: "completed" as const, content: "合成回答", sources };
  assert.equal(
    (await a.call(path + "/messages", "POST", { role: "assistant", ...answer }))
      .status,
    404,
  );
  for (const user of [b, admin]) {
    assert.ok(!(await (await user.call(list)).text()).includes(conversationId));
    assert.equal((await user.call(path)).status, 404);
    assert.equal(
      (await user.call(path, "PATCH", { title: "替换" })).status,
      404,
    );
    assert.equal((await user.call(path, "DELETE")).status, 404);
    await assert.rejects(startQuestion(user.id, follow), { status: 404 });
    assert.equal(await finishAnswer(user.id, first, answer), false);
  }
  for (const extra of [
    { accountId: b.id },
    { role: "assistant", content: "伪造" },
    { sources },
  ]) {
    assert.equal(
      (await a.call(path, "PATCH", { title: "其他", ...extra })).status,
      400,
    );
  }
  assert.equal(
    (await a.call(path, "DELETE", undefined, "https://other.example")).status,
    403,
  );

  assert.equal(await finishAnswer(a.id, first, { status: "stopped" }), true);
  const stopped = await startQuestion(a.id, input);
  assert.equal(stopped.started, false);
  assert.equal(stopped.status, "stopped");
  const retry = { ...input, conversationId, retryAttempt: first.attempt };
  const second = await startQuestion(a.id, retry);
  assert.equal(second.started, true);
  assert.equal(await finishAnswer(a.id, first, answer), false);
  assert.equal(await finishAnswer(a.id, second, { status: "failed" }), true);
  const failed = await startQuestion(a.id, retry);
  assert.equal(failed.started, false);
  assert.equal(failed.status, "failed");
  const third = await startQuestion(a.id, {
    ...retry,
    retryAttempt: second.attempt,
  });
  assert.equal(await finishAnswer(a.id, third, answer), true);
  assert.equal(await finishAnswer(a.id, second, { status: "stopped" }), false);
  assert.equal(
    (await startQuestion(a.id, { ...retry, retryAttempt: third.attempt }))
      .started,
    false,
  );

  const later = await startQuestion(a.id, {
    ...input,
    requestId: randomUUID(),
  });
  assert.equal((await (await a.call(list)).json())[0].id, later.conversationId);
  const next = await startQuestion(a.id, follow);
  assert.equal(
    await finishAnswer(a.id, next, { status: "completed", content: "目标一" }),
    true,
  );
  assert.equal((await (await a.call(list)).json())[0].id, conversationId);
  assert.equal(
    (await a.call(path, "PATCH", { title: "  本期  " })).status,
    200,
  );
  const detail: { title: string; messages: ChatMessage[] } = await (
    await a.call(path)
  ).json();
  assert.equal(detail.title, "本期");
  assert.deepEqual(
    detail.messages.map((m) => m.content),
    [input.content, answer.content, follow.content, "目标一"],
  );
  assert.equal(detail.messages[1].id, first.answerId);
  assert.equal(detail.messages[1].status, "completed");
  assert.deepEqual(detail.messages[1].sources, sources);

  const doomed = await startQuestion(a.id, {
    ...follow,
    requestId: randomUUID(),
    conversationId: later.conversationId,
  });
  assert.equal(await finishAnswer(a.id, later, answer), true);
  const deleted = list + "/" + later.conversationId;
  assert.equal((await a.call(deleted, "DELETE")).status, 200);
  assert.equal(await finishAnswer(a.id, doomed, answer), false);
  assert.equal((await a.call(deleted)).status, 404);
  assert.deepEqual(
    await query("SELECT id FROM chat_messages WHERE conversation_id=$1", [
      later.conversationId,
    ]),
    [],
  );

  await pool.end();
  await server.stop();
  await db.close();
  db = await PGlite.create(dir);
  const { rows } = await db.query(
    "SELECT id,role,content,sources FROM chat_messages WHERE conversation_id=$1 ORDER BY position",
    [conversationId],
  );
  assert.deepEqual(
    rows,
    detail.messages.map(({ id, role, content, sources }) => ({
      id,
      role,
      content,
      sources,
    })),
  );
});
