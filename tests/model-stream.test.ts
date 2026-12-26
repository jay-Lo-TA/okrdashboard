import { modelResponse } from "./fixtures";
import { test } from "node:test";
import assert from "node:assert/strict";
import { chat } from "../lib/model-client";
import { encrypt } from "../lib/security";
process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
const model = {
  name: "test",
  baseUrl: "https://api.deepseek.com",
  model: "deepseek-flash",
  encryptedKey: encrypt("test"),
};
function stream(text: string) {
  const bytes = new TextEncoder().encode(text);
  return new Response(
    new ReadableStream({
      start(c) {
        for (let i = 0; i < bytes.length; i += 7)
          c.enqueue(bytes.slice(i, i + 7));
        c.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}
test("DeepSeek 默认标准分析与 JSON 输出，流式兼容拆包、多字节、心跳和思考内容", async () => {
  let payload: any;
  const value = await chat(
    model,
    [],
    async (_url, init) => {
      payload = JSON.parse(String(init?.body));
      return stream(
        ': keep-alive\r\n\r\ndata: {"choices":[{"delta":{"reasoning_content":"不应写入报告"}}]}\r\n\r\ndata: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: {"choices":[{"delta":{"content":"世界"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      );
    },
    { structured: true },
  );
  assert.equal(value, "你好世界");
  assert.equal(payload.stream, true);
  assert.equal(payload.thinking.type, "disabled");
  assert.equal(payload.response_format.type, "json_object");
  assert.equal(payload.max_tokens, 8192);
  await chat({ ...model, thinking: "enabled" }, [], async (_url, init) => {
    assert.equal(JSON.parse(String(init?.body)).thinking.type, "enabled");
    return modelResponse("OK");
  });
});
test("流式截断、服务错误、长度不足和只有思考无正文都不能视作成功", async () => {
  for (const text of [
    'data: {"choices":[{"delta":{"content":"unfinished"}}]}\n\n',
    'data: {"error":{"message":"private-upstream"}}\n\n',
    'data: {"choices":[{"delta":{"content":"partial"},"finish_reason":"length"}]}\n\n',
    'data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n\ndata: [DONE]\n\n',
  ]) {
    await assert.rejects(
      () => chat(model, [], async () => stream(text)),
      (error) => {
        assert.ok(error instanceof Error);
        assert.ok(!error.message.includes("private-upstream"));
        return true;
      },
    );
  }
});
test("持续收到流数据可超过原三分钟总时限，十分钟后仍停止等待", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  let out: ReadableStreamDefaultController<Uint8Array>;
  const request = chat(
    model,
    [],
    async (_url, init) =>
      new Response(
        new ReadableStream({
          start(c) {
            out = c;
            init!.signal!.addEventListener("abort", () =>
              c.error(new DOMException("aborted", "AbortError")),
            );
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  const rejected = assert.rejects(request, /累计超过 10 分钟/);
  await Promise.resolve();
  await Promise.resolve();
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(100000);
    out!.enqueue(new TextEncoder().encode(": keep-alive\n\n"));
    await Promise.resolve();
    await Promise.resolve();
  }
  t.mock.timers.tick(100000);
  await rejected;
});
test("连续三分钟无数据会超时，不以心跳无限延长请求", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const request = chat(
    model,
    [],
    async (_url, init) =>
      new Response(
        new ReadableStream({
          start(c) {
            init!.signal!.addEventListener("abort", () =>
              c.error(new DOMException("aborted", "AbortError")),
            );
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  const rejected = assert.rejects(request, /连续 180 秒/);
  await Promise.resolve();
  await Promise.resolve();
  t.mock.timers.tick(180001);
  await rejected;
});
test("对话按段上报中文正文，兼容整段 JSON，原周报保持非流式", async () => {
  const compatible = { ...model, baseUrl: "https://model.invalid/v1" };
  const chunks: string[] = [];
  const onText = (text: string) => chunks.push(text);
  const answer = await chat(
    compatible,
    [],
    async (_url, init) => {
      assert.equal(JSON.parse(String(init?.body)).stream, true);
      return stream(
        'data: {"choices":[{"delta":{"reasoning_content":"隐私"}}]}\r\n\r\ndata: {"choices":[{"delta":{"content":"进度"}}]}\n\ndata: {"choices":[{"delta":{"content":"正常"}}]}\n\ndata: [DONE]\n\n',
      );
    },
    { onText },
  );
  assert.deepEqual(chunks, ["进度", "正常"]);
  assert.equal(answer, chunks.join(""));
  await chat(compatible, [], async () => modelResponse("整段返回"), { onText });
  assert.equal(chunks.at(-1), "整段返回");
  await chat(compatible, [], async (_url, init) => {
    assert.equal(JSON.parse(String(init?.body)).stream, false);
    return modelResponse("周报");
  });
});
