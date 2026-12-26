import { defaultSystemInstruction } from "../lib/system-instruction";
import { test } from "node:test";
import assert from "node:assert/strict";
import { chat, generate } from "../lib/reports";
import { encrypt } from "../lib/security";
import { modelInput, snapshot, run, mockModel } from "./fixtures";
process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
const model = {
  name: "test",
  baseUrl: "https://model.invalid/v1",
  model: "test",
  encryptedKey: encrypt("test"),
};
test("响应头已返回但正文接收超时时，返回中文错误", async () => {
  await assert.rejects(
    () =>
      chat(
        model,
        [],
        async () =>
          new Response(
            new ReadableStream({
              start(c) {
                c.error(
                  new DOMException(
                    "The operation was aborted due to timeout",
                    "TimeoutError",
                  ),
                );
              },
            }),
          ),
      ),
    /模型响应超时/,
  );
});
test("发送请求超时与 HTTP 权限错误分别呈现", async () => {
  await assert.rejects(
    () =>
      chat(model, [], async () => {
        throw new DOMException("timeout", "TimeoutError");
      }),
    /模型响应超时/,
  );
  await assert.rejects(
    () => chat(model, [], async () => new Response("", { status: 401 })),
    /HTTP 401/,
  );
});
test("按 KR 数和含主表字段的完整输入分批，不丢失证据", async () => {
  const s = snapshot();
  s.graph.nodes = {};
  s.logs = [];
  for (let i = 0; i < 10; i++) {
    const id = "k" + i;
    s.graph.nodes[id] = {
      ...snapshot().graph.nodes.k1,
      id,
      description: "主表".repeat(1500),
    };
    s.logs.push({
      recordId: "l" + i,
      date: run.start,
      krIds: [id],
      author: "填报人",
      body: "日志".repeat(600),
    });
  }
  const counts: number[] = [];
  const result = await generate(
    s,
    run,
    model,
    defaultSystemInstruction,
    1,
    async () => {},
    async (url, init) => {
      const input = modelInput(init);
      if (input.phase === "krAnalysis") {
        assert.ok(input.data.length <= 4);
        assert.ok(JSON.stringify(input.data).length <= 24000);
        counts.push(input.data.length);
      }
      return mockModel()(url, init);
    },
  );
  assert.equal(result.entries.length, 10);
  assert.equal(result.stats.logCount, 10);
  assert.equal(
    counts.reduce((a, b) => a + b, 0),
    10,
  );
  assert.equal(result.entries.flatMap((e) => e.logs).length, 10);
});

test("单条较长日志独立处理，超长完整输入在调用前明确拒绝", async () => {
  const s = snapshot();
  s.logs[0].body = "证据".repeat(15000);
  const r = await generate(
    s,
    run,
    model,
    defaultSystemInstruction,
    1,
    async () => {},
    async (url, init) => {
      const data = modelInput(init);
      if (data.phase === "krAnalysis") {
        assert.equal(data.data.length, 1);
        assert.equal(data.data[0].logs[0].body, s.logs[0].body);
      } else {
        assert.equal(data.logs[0].body, s.logs[0].body);
      }
      return mockModel()(url, init);
    },
  );
  assert.equal(r.entries[0].logs[0].body, s.logs[0].body);
  s.graph.nodes.k1.description = "主表字段".repeat(21000);
  await assert.rejects(
    () =>
      generate(
        s,
        run,
        model,
        defaultSystemInstruction,
        1,
        async () => {},
        async () => {
          throw new Error("不应调用模型");
        },
      ),
    /分析输入过长/,
  );
});
