import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { type AgentOptions, type AgentStep } from "../lib/agent-runtime";
import { runPublishedTurn, type ToolEndpoint } from "../lib/agent-tool-turn";

const options: AgentOptions = {
  identity: { kind: "job", taskId: "PRIVATE" },
  allowed: ["plan", "published"],
  reauthorize: async () => true,
};
function call(args = '{"weeks":2}', name = "read_published") {
  return {
    type: "function",
    id: "PRIVATE",
    function: { name, arguments: args },
  };
}
function json(calls = [call()], finish_reason = "tool_calls") {
  return Response.json({
    choices: [
      {
        message: { reasoning_content: "PRIVATE", tool_calls: calls },
        finish_reason,
      },
    ],
  });
}
function sse(extra = "", done = true, index = 0, id?: string) {
  const chunk = (delta: unknown, finish_reason?: string) =>
    "data: " +
    JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) +
    "\r\n\r\n";
  const data =
    ": ping\r\n\r\n" +
    chunk({ reasoning_content: "隐私PRIVATE" }) +
    chunk({ tool_calls: [{ index: 0, ...call('{"we') }] }) +
    chunk({ tool_calls: [{ index, id, function: { arguments: 'eks":' } }] }) +
    chunk(
      { tool_calls: [{ index: 0, function: { arguments: "2}" } }] },
      "tool_calls",
    ) +
    extra +
    (done ? "data: [DONE]\n\n" : "");
  const bytes = new TextEncoder().encode(data);
  return new Response(
    new ReadableStream({
      start(c) {
        for (let i = 0; i < bytes.length; i += 3)
          c.enqueue(bytes.slice(i, i + 3));
        c.close();
      },
    }),
    { headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
  );
}

test("未知和纯文本端点只走本地，支持工具时一次 JSON 或 SSE，工具结果不回传", async () => {
  for (const capability of ["unknown", "text", "tools"] as const) {
    for (const response of [json(), sse()]) {
      const requests: unknown[] = [],
        events: AgentStep[] = [];
      const endpoint: ToolEndpoint = {
        capability,
        request: async (body) => {
          requests.push(body);
          return response;
        },
      };
      let calls = 0;
      const result = await runPublishedTurn(
        { ...options, onStep: (e) => events.push(e) },
        endpoint,
        async ({ identity }, weeks) => {
          calls++;
          assert.deepEqual(identity, options.identity);
          return { weeks, detail: "PRIVATE" };
        },
      );
      assert.equal(result.status, "completed");
      assert.deepEqual(result.value, { weeks: 2, detail: "PRIVATE" });
      assert.equal(calls, 1);
      assert.equal(requests.length, capability === "tools" ? 1 : 0);
      assert.doesNotMatch(JSON.stringify({ requests, events }), /PRIVATE/);
      if (requests.length)
        assert.match(JSON.stringify(requests), /read_published/);
    }
  }
});

test("拒绝错误工具、未知或越界参数、多调用、截断、错误和超大响应，无副作用", async () => {
  for (const res of [
    json([call("{}", "send")]),
    json([call("{}", "constructor")]),
    json([call('{"weeks":2,"raw":"PRIVATE"}')]),
    json([call('{"weeks":3}')]),
    json([call('{"weeks":"1"}')]),
    json([call("{")]),
    json([call(), call()]),
    json([], "stop"),
    json([call()], "length"),
    sse("", false),
    sse("", true, 1),
    sse("", true, 0, "another-call"),
    sse('data: {"error":"PRIVATE"}\n\n'),
    new Response(" ".repeat(65536) + (await json().text())),
    new Response("PRIVATE", { status: 400 }),
  ]) {
    let calls = 0,
      requests = 0;
    const events: AgentStep[] = [];
    const result = await runPublishedTurn(
      { ...options, onStep: (e) => events.push(e) },
      {
        capability: "tools",
        retry: true,
        request: async () => {
          requests++;
          return res;
        },
      },
      async () => ++calls,
    );
    assert.equal(calls, 0);
    assert.equal(requests, 1);
    assert.equal(result.status, "failed");
    assert.deepEqual(
      events.map((e) => e.status),
      ["started", "failed"],
    );
    assert.doesNotMatch(JSON.stringify({ events, result }), /PRIVATE/);
  }
});

test("未授权读取周报时不发送工具声明", async () => {
  let requests = 0;
  const result = await runPublishedTurn(
    { ...options, allowed: ["plan"] },
    {
      capability: "tools",
      request: async () => {
        requests++;
        return json();
      },
    },
    async () => "PRIVATE",
  );
  assert.equal(result.status, "denied");
  assert.equal(requests, 0);
});

test("请求预算独立于步数，只有显式重试短暂错误，重试前重验，工具异常不出站", async () => {
  for (const mode of [
    "default",
    "always503",
    "recover",
    "denied",
    "throw",
    "limit",
  ]) {
    let calls = 0,
      requests = 0,
      valid = true;
    const result = await runPublishedTurn(
      {
        ...options,
        maxSteps: mode === "limit" ? 1 : 4,
        reauthorize: async () => valid,
      },
      {
        capability: "tools",
        retry: mode !== "default",
        request: async () => {
          requests++;
          if (mode === "denied") valid = false;
          if (
            mode === "throw" ||
            mode === "limit" ||
            (requests === 2 && mode === "recover")
          )
            return json([call('{"weeks":1}')]);
          return new Response("PRIVATE", {
            status: mode === "recover" ? 429 : 503,
          });
        },
      },
      async (_, weeks) => {
        calls++;
        if (mode === "throw") throw Error("PRIVATE");
        return weeks;
      },
    );
    assert.equal(
      requests,
      ["always503", "recover"].includes(mode) ? 2 : 1,
      mode,
    );
    assert.equal(calls, ["recover", "throw"].includes(mode) ? 1 : 0, mode);
    assert.equal(
      result.status,
      mode === "recover"
        ? "completed"
        : mode === "denied"
          ? "denied"
          : mode === "limit"
            ? "limit"
            : "failed",
      mode,
    );
    assert.equal(result.value, mode === "recover" ? 1 : undefined);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  }
});

test("流读取中和重试退避中取消后无第二个请求、工具或晚写", async () => {
  for (const streaming of [false, true]) {
    const controller = new AbortController();
    let requests = 0,
      calls = 0,
      cancelled = false;
    const events: AgentStep[] = [];
    const pending = runPublishedTurn(
      { ...options, signal: controller.signal, onStep: (e) => events.push(e) },
      {
        capability: "tools",
        retry: true,
        request: async () => {
          requests++;
          return streaming
            ? new Response(
                new ReadableStream({
                  cancel() {
                    cancelled = true;
                  },
                }),
                { headers: { "Content-Type": "text/event-stream" } },
              )
            : new Response(null, { status: 503 });
        },
      },
      async () => ++calls,
    );
    await setTimeout(10);
    controller.abort();
    assert.equal((await pending).status, "stopped");
    await setTimeout(120);
    assert.equal(requests, 1);
    assert.equal(calls, 0);
    if (streaming) assert.equal(cancelled, true);
    assert.deepEqual(
      events.map((e) => e.status),
      ["started"],
    );
  }
});
