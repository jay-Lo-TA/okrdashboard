import { syntheticQueries } from "./chat-queries";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { applyMigrations } from "../lib/migrations";
import { digest, encrypt, hashPassword } from "../lib/security";
import { modelInput, modelResponse, run, snapshot } from "./fixtures";

test("发送接口按账号去重和限流，停止、断开、超时与失败后可重试", async (t) => {
  const db = await PGlite.create();
  const server = new PGLiteSocketServer({ db, port: 0, maxConnections: 8 });
  await server.start();
  process.env.OKR_PGLITE = "1";
  process.env.DATABASE_URL = `postgres://postgres:postgres@${server.getServerConn()}/postgres`;
  syntheticQueries(t);
  process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
  const origin = (process.env.APP_ORIGIN = "http://localhost:3000");
  const { query, pool } = await import("../lib/db");
  const { handle } = await import("../lib/api");
  t.after(async () => {
    await pool.end();
    await server.stop();
    await db.close();
  });
  await db.transaction(applyMigrations);
  const member = randomUUID(),
    admin = randomUUID(),
    password = randomUUID();
  for (const id of [member, admin]) {
    await query(
      "INSERT INTO admins(id,username,password_hash,role) VALUES($1,$2,$3,$4)",
      [id, id, hashPassword(password), id === member ? "member" : "admin"],
    );
    await query(
      "INSERT INTO sessions(token_hash,admin_id,expires_at) VALUES($1,$2,now()+interval '1 hour')",
      [digest(id), id],
    );
  }
  const call = (
    id: string,
    body?: unknown,
    path = "chat",
    method = "POST",
    from = origin,
    signal?: AbortSignal,
  ) =>
    handle(
      new Request(origin + "/api/" + path, {
        headers: { origin: from, cookie: "okr_session=" + id },
        body: JSON.stringify(body),
        method,
        signal,
      }),
      path.split("/"),
    );
  async function events(response: Response) {
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type")!, /ndjson/);
    const raw = await response.text();
    assert.doesNotMatch(
      raw,
      /私密|调试|system|phase|relations|encryptedKey|reasoning|只读 OKR/,
    );
    return raw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  }
  const input = { requestId: randomUUID(), content: "共享 KR 支撑哪些目标？" };
  let calls = 0,
    mode = "stream";
  let signal: AbortSignal;
  const data =
    'data: {"choices":[{"delta":{"reasoning_content":"私密推理"}}]}\n\ndata: {"choices":[{"delta":{"content":"目标一"}}]}\n\n';
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      calls++;
      if (modelInput(init).phase === "plan")
        return modelResponse({ kind: "relations", node: "共享 KR" });
      signal = init.signal!;
      if (mode === "wait")
        return new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)),
        );
      if (mode === "timeout") throw new DOMException("调试", "TimeoutError");
      if (mode === "error") return new Response("调试信息", { status: 502 });
      if (mode === "json") return modelResponse("目标二");
      return new Response(
        data + (mode === "stream" ? "data: [DONE]\n\n" : ""),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  );
  assert.equal((await call("", input)).status, 401);
  assert.equal(
    (await call(member, input, "chat", "POST", "https://other.invalid")).status,
    403,
  );
  for (const extra of [
    { accountId: admin },
    { content: " " },
    { sources: [] },
    { role: "assistant" },
  ])
    assert.equal((await call(member, { ...input, ...extra })).status, 400);
  const initial = await Promise.all(
    [call(member, input), call(member, input)].map(async (r) =>
      events(await r),
    ),
  );
  assert.equal(initial.filter(([event]) => event.started).length, 1);
  assert.equal(initial[0][0].conversationId, initial[1][0].conversationId);
  const [first, unconfigured] = initial.find(([event]) => event.started)!;
  assert.equal(unconfigured.status, "failed");
  assert.equal(unconfigured.code, "unconfigured");
  assert.equal(
    (await call(admin, { ...input, conversationId: first.conversationId }))
      .status,
    404,
  );
  assert.equal(calls, 0);
  await query(
    "INSERT INTO configurations(id,kind,name,version,data) VALUES($1,'model','首页',1,$2)",
    [
      run.modelId,
      {
        name: "首页",
        baseUrl: "https://model.invalid/v1",
        model: "chat",
        encryptedKey: encrypt("私密密钥"),
      },
    ],
  );
  await query("INSERT INTO snapshots(id,data) VALUES($1,$2)", [
    run.snapshotId,
    snapshot(),
  ]);
  await query("UPDATE app_state SET snapshot_id=$1,chat_model_id=$2", [
    run.snapshotId,
    run.modelId,
  ]);
  const retry = (attempt: number) => ({
    ...input,
    conversationId: first.conversationId,
    retryAttempt: attempt,
  });
  const both = await Promise.all(
    [call(member, retry(1)), call(member, retry(1))].map(async (r) =>
      events(await r),
    ),
  );
  assert.equal(calls, 2);
  assert.equal(both.filter((x) => x[0].started).length, 1);
  const [start, prefix, delta, done] = both.find((x) => x[0].started)!;
  assert.equal(start.attempt, 2);
  assert.match(prefix.content, /关系图同步时间.*\nAI 分析：$/);
  assert.deepEqual(delta, { type: "delta", content: "目标一" });
  assert.equal(done.status, "completed");
  assert.equal(done.content, prefix.content + delta.content);
  assert.equal(done.sources[0].versionId, run.snapshotId);
  assert.deepEqual(
    (await events(await call(member, input))).at(-1).content,
    done.content,
  );
  assert.equal(calls, 2);

  const follow = {
    ...input,
    requestId: randomUUID(),
    conversationId: first.conversationId,
  };
  const sendFollow = (retryAttempt?: number) =>
    call(member, { ...follow, retryAttempt });
  async function pending(
    id: string = member,
    body: unknown = follow,
    requestSignal?: AbortSignal,
  ) {
    mode = "wait";
    const reply = await call(id, body, "chat", "POST", origin, requestSignal);
    assert.equal(reply.status, 200);
    const reader = reply.body!.getReader();
    const read = async () =>
      JSON.parse(new TextDecoder().decode((await reader.read()).value));
    const event = await read();
    assert.equal(event.type, "start");
    assert.equal((await read()).type, "delta");
    assert.ok(signal! && !signal.aborted);
    return {
      reader,
      read,
      stop: {
        conversationId: event.conversationId,
        answerId: event.answerId,
        attempt: event.attempt,
      },
      upstream: signal,
    };
  }
  const current = await pending();
  assert.equal(
    (await call(member, { ...input, requestId: randomUUID() })).status,
    429,
  );
  assert.equal((await call(admin, current.stop, "chat/stop")).status, 404);
  assert.equal((await call(member, current.stop, "chat/stop")).status, 200);
  assert.equal((await current.read()).status, "stopped");
  assert.ok(current.upstream.aborted);
  assert.equal(calls, 4);
  const second = await pending(member, { ...follow, retryAttempt: 1 });
  assert.equal((await call(member, current.stop, "chat/stop")).status, 404);
  assert.ok(!second.upstream.aborted);
  await second.reader.cancel();
  assert.ok(second.upstream.aborted);
  const controller = new AbortController();
  const third = await pending(
    member,
    { ...follow, retryAttempt: 2 },
    controller.signal,
  );
  controller.abort();
  assert.equal((await third.read()).status, "stopped");
  assert.ok(third.upstream.aborted);
  for (const [index, failure] of ["timeout", "truncated", "error"].entries()) {
    mode = failure;
    const failed = (await events(await sendFollow(3 + index))).at(-1);
    assert.equal(failed.status, "failed");
    assert.equal(failed.code, failure === "timeout" ? "timeout" : "upstream");
    assert.deepEqual(failed.sources, []);
  }
  mode = "json";
  const final = (await events(await sendFollow(6))).at(-1);
  assert.match(final.content, /目标二/);
  const detail = await (
    await call(
      member,
      undefined,
      "conversations/" + first.conversationId,
      "GET",
    )
  ).json();
  assert.equal(detail.messages.length, 4);
  assert.equal(detail.messages[3].content, final.content);
  assert.equal(detail.messages[3].attempt, 7);
  const another = await pending(member, { ...input, requestId: randomUUID() });
  assert.equal(
    (
      await call(
        member,
        undefined,
        "conversations/" + another.stop.conversationId,
        "DELETE",
      )
    ).status,
    200,
  );
  assert.equal((await another.read()).status, "stopped");
  assert.ok(another.upstream.aborted);
  assert.deepEqual(
    await query("SELECT id FROM chat_messages WHERE conversation_id=$1", [
      another.stop.conversationId,
    ]),
    [],
  );
  const before = calls;
  assert.equal(
    (await call(member, { ...input, requestId: randomUUID() })).status,
    429,
  );
  assert.equal(calls, before);
  const separate = await pending(admin, input);
  assert.notEqual(separate.stop.conversationId, first.conversationId);
  const login = await call(admin, { username: member, password }, "session");
  assert.equal(login.status, 200);
  const swapped = login.headers.get("set-cookie")!.split(";")[0].slice(12);
  assert.equal((await separate.read()).status, "stopped");
  assert.ok(separate.upstream.aborted);
  assert.equal(
    (
      await call(
        swapped,
        undefined,
        "conversations/" + separate.stop.conversationId,
        "GET",
      )
    ).status,
    404,
  );
  const last = await pending(admin, { ...input, requestId: randomUUID() });
  await query(
    "UPDATE chat_limits SET since=now()-interval '1 minute' WHERE account_id=$1",
    [member],
  );
  const remote = await pending(member, { ...input, requestId: randomUUID() });
  const newPassword = randomUUID();
  const changed = await call(
    "",
    { username: member, password, newPassword },
    "session",
  );
  assert.equal(changed.status, 200);
  assert.ok(remote.upstream.aborted);
  assert.deepEqual(await remote.read(), {
    type: "done",
    status: "stopped",
    content: "",
    sources: [],
  });
  assert.ok(!last.upstream.aborted);

  const shortToken = changed.headers.get("set-cookie")!.split(";")[0].slice(12);
  await query(
    "UPDATE sessions SET expires_at=now()+interval '2 seconds' WHERE token_hash=$1",
    [digest(shortToken)],
  );
  const expiring = await pending(shortToken, {
    ...input,
    requestId: randomUUID(),
  });
  assert.equal((await expiring.read()).status, "stopped");
  assert.ok(expiring.upstream.aborted);
  assert.ok(!last.upstream.aborted);

  const again = await call(
    "",
    { username: member, password: newPassword },
    "session",
  );
  const token = again.headers.get("set-cookie")!.split(";")[0].slice(12);
  const disabled = await pending(token, { ...input, requestId: randomUUID() });
  assert.equal(
    (await call(admin, undefined, "admin/members/" + member + "/disable"))
      .status,
    200,
  );
  assert.ok(disabled.upstream.aborted);
  assert.deepEqual(await disabled.read(), {
    type: "done",
    status: "stopped",
    content: "",
    sources: [],
  });
  assert.ok(!last.upstream.aborted);
  assert.equal((await call(admin, undefined, "session", "DELETE")).status, 200);
  const loggedOut = await last.read();
  assert.equal(loggedOut.status, "stopped");
  assert.equal(loggedOut.content, "");
  assert.ok(last.upstream.aborted);
  assert.deepEqual(
    await query("SELECT id FROM chat_messages WHERE status='pending'"),
    [],
  );
});
