import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { encrypt } from "../lib/security";
import { agentFixture, agentNow } from "./agent-fixtures";

test("受限更新只在明确要求排序时出站，途中停止、撤权和旧尝试都不能泄露", async (t) => {
  const { db, admin } = await agentFixture(t, true);
  const { token, accountId, conversationId } = admin;
  t.mock.timers.enable({ apis: ["Date"], now: +agentNow });
  process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
  const origin = (process.env.APP_ORIGIN = "http://localhost");
  const { handle } = await import("../lib/api");
  const { finishAnswer } = await import("../lib/conversations");
  const model = {
    id: randomUUID(),
    version: 1,
    model: "mock",
    baseUrl: "https://model.invalid",
  };
  await db.query(
    "INSERT INTO configurations(id,name,kind,version,data) VALUES($1,'test','model',1,$2)",
    [model.id, { ...model, encryptedKey: encrypt("test") }],
  );
  await db.query("UPDATE app_state SET chat_model_id=$1", [model.id]);
  await db.query(
    "INSERT INTO memories(id,account_id,content) VALUES($1,$2,'PRIVATE_MEMORY')",
    [randomUUID(), accountId],
  );
  const call = (path: string, body?: unknown) =>
    handle(
      new Request(origin + "/api/" + path, {
        method: body ? "POST" : "GET",
        headers: { cookie: "okr_session=" + token, origin },
        body: JSON.stringify(body),
      }),
      path.split("/"),
    );
  const requests: Request[] = [];
  const ready = Promise.withResolvers<void>();
  let release!: () => void;
  let mode = "unapproved";
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push(new Request(url, init));
    if (mode === "block")
      await new Promise<void>((r) => {
        release = r;
        ready.resolve();
      });
    if (mode === "retry") {
      mode = "success";
      return new Response("PRIVATE_ERROR", { status: 503 });
    }
    return Response.json({
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: { role: "assistant", content: '{"order":[2,1]}' },
        },
      ],
    });
  });
  const done = async (response: Response) =>
    JSON.parse((await response.text()).trim().split("\n").at(-1)!);
  const ask = (content: string) =>
    call("chat", { requestId: randomUUID(), conversationId, content });
  const first = await done(
    await ask("比较两期风险，结合本周进度按优先级排序 PRIVATE_QUESTION"),
  );
  assert.equal(first.agent.previews.length, 2);
  process.env.OKR_AGENT_MODEL_APPROVAL = JSON.stringify(model);
  assert.equal(
    (await done(await ask("PRIVATE_FREE 解释一下"))).agent.previews.length,
    2,
  );
  assert.equal(requests.length, 0);
  mode = "retry";
  const sorted = await done(await ask("PRIVATE_SORT 按优先级排序"));
  assert.deepEqual(
    sorted.agent.previews.map((p: { krId: string }) => p.krId),
    ["B", "A"],
  );
  assert.equal(requests.length, 2);
  const quick = await done(await ask("简单说 PRIVATE_QUICK"));
  assert.equal(quick.agent.depth, "quick");
  assert.deepEqual(quick.agent.previews, []);
  assert.equal((await done(await ask("再深入分析"))).agent.previews.length, 2);
  mode = "block";
  const pending = {
    requestId: randomUUID(),
    conversationId,
    content: "PRIVATE_RETRY 优先核实哪些",
  };
  const deadline = new Promise<never>((_, reject) => {
    const timer = setTimeout(
      () => reject(Error("等待模拟请求或停止超时")),
      60_000,
    );
    t.after(() => clearTimeout(timer));
  });
  const response = await Promise.race([call("chat", pending), deadline]);
  const reader = response.body!.getReader();
  const read = async () => {
    const { done, value } = await reader.read();
    assert.ok(!done, "未收到结束事件，回答流已关闭");
    return JSON.parse(new TextDecoder().decode(value));
  };
  const { answerId, attempt } = await Promise.race([read(), deadline]);
  // The start frame precedes planning and data reads. Stop only in flight.
  const finished = (async () => {
    let event = await read();
    while (event.type !== "done") event = await read();
    return event;
  })();
  await Promise.race([ready.promise, finished, deadline]);
  assert.ok(release, "模拟请求发出前回答已结束");
  const ref = { conversationId, answerId, attempt };
  const stop = await Promise.race([call("chat/stop", ref), deadline]);
  assert.equal(stop.status, 200);
  const terminal = await Promise.race([finished, deadline]);
  assert.equal(terminal.status, "stopped");
  assert.ok(requests.at(-1)?.signal.aborted);
  await db.query("UPDATE admins SET role='member' WHERE id=$1", [accountId]);
  const retry = await done(
    await call("chat", { ...pending, retryAttempt: attempt }),
  );
  assert.deepEqual(retry.sources, []);
  assert.equal(retry.agent, undefined);
  release();
  assert.equal(
    await finishAnswer(accountId, ref, { status: "completed", content: "OLD" }),
    false,
  );
  const redacted = await (await call("conversations/" + conversationId)).json();
  assert.equal(redacted.messages.length, 12);
  assert.doesNotMatch(
    JSON.stringify(redacted),
    /PRIVATE_|90%|30%|log-3|steps|OLD/,
  );
  assert.equal(requests.length, 3);
  for (const request of requests) {
    assert.equal(request.url, model.baseUrl + "/chat/completions");
    const payload = await request.json();
    assert.doesNotMatch(
      JSON.stringify(payload),
      /PRIVATE_|陈工|目标|结果|log-|[a-f0-9]{8}-/,
    );
    assert.deepEqual(JSON.parse(payload.messages[1].content), [
      { id: 1, date: "2026-12-25", progress: 90 },
      { id: 2, date: "2026-12-25", progress: 30 },
    ]);
  }
});
