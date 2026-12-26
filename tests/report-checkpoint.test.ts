import { test } from "node:test";
import assert from "node:assert/strict";
import { generate } from "../lib/reports";
import { encrypt } from "../lib/security";
import { defaultSystemInstruction } from "../lib/system-instruction";
import { modelInput, snapshot, run, mockModel } from "./fixtures";
process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
const model = {
  name: "test",
  baseUrl: "http://test/v1",
  model: "test",
  encryptedKey: encrypt("test"),
};
test("批次缺失 KR 时，仅重新分析问题 KR，最终缓存完整覆盖", async () => {
  const saved: any[] = [];
  const repaired: string[] = [];
  const r = await generate(
    snapshot(),
    run,
    model,
    defaultSystemInstruction,
    1,
    async () => {},
    async (url, init) => {
      const p = modelInput(init);
      if (p.phase !== "krAnalysis") return mockModel()(url, init);
      if (p.task === "repairKrItem") {
        repaired.push(p.data[0].kr.id);
        assert.equal(p.data.length, 1);
        return mockModel()(url, init);
      }
      const response = await mockModel()(url, init);
      const body = await response.json();
      const data = JSON.parse(body.choices[0].message.content);
      data.items = data.items.filter((x: any) => x.krId === "k1");
      body.choices[0].message.content = JSON.stringify(data);
      return Response.json(body);
    },
    {
      read: async () => null,
      save: async (_key, data) => {
        saved.push(data);
      },
    },
  );
  assert.deepEqual(repaired, ["k2"]);
  assert.equal(r.entries.length, 2);
  assert.ok(saved.some((value) => value.items?.length === 2));
});
test("失败后继续生成复用已校验批次，不重复请求已完成数据", async () => {
  const s = snapshot();
  s.graph.nodes = {};
  s.logs = [];
  for (let i = 0; i < 10; i++) {
    const id = "k" + i;
    s.graph.nodes[id] = { ...snapshot().graph.nodes.k1, id };
    s.logs.push({
      recordId: "l" + i,
      date: run.start,
      krIds: [id],
      author: "填报人",
      body: "有效日志",
    });
  }
  const cache = new Map<string, unknown>();
  const checkpoint = {
    read: async (key: string) => cache.get(key) || null,
    save: async (key: string, data: unknown) => {
      cache.set(key, structuredClone(data));
    },
  };
  let calls = 0;
  await assert.rejects(
    () =>
      generate(
        s,
        run,
        model,
        defaultSystemInstruction,
        1,
        async () => {},
        async (url, init) => {
          calls++;
          if (calls === 2) throw new DOMException("timeout", "TimeoutError");
          return mockModel()(url, init);
        },
        checkpoint,
      ),
    /超时/,
  );
  assert.equal(cache.size, 1);
  calls = 0;
  const r = await generate(
    s,
    run,
    model,
    defaultSystemInstruction,
    1,
    async () => {},
    async (url, init) => {
      calls++;
      return mockModel()(url, init);
    },
    checkpoint,
  );
  assert.equal(calls, 3);
  assert.equal(r.entries.length, 10);
  assert.equal(cache.size, 4);
  // Changed instructions cannot reuse old analysis results.
  calls = 0;
  await generate(
    s,
    run,
    model,
    { systemPrompt: "新规则" },
    2,
    async () => {},
    async (url, init) => {
      calls++;
      return mockModel()(url, init);
    },
    checkpoint,
  );
  assert.equal(calls, 4);
});
test("缓存内容仍须通过 KR 和证据校验，不能发布错误缓存", async () => {
  let calls = 0;
  const r = await generate(
    snapshot(),
    run,
    model,
    defaultSystemInstruction,
    1,
    async () => {},
    async (url, init) => {
      calls++;
      return mockModel()(url, init);
    },
    {
      read: async () => ({
        items: [
          {
            krId: "invented",
            summary: "bad",
            signals: {},
            evidenceIds: ["fake"],
          },
        ],
      }),
      save: async () => {},
    },
  );
  assert.equal(calls, 2);
  assert.equal(r.entries.length, 2);
});

test("全量例会分析失败后，只重试全量步骤，复用逐 KR 检查点", async () => {
  const cache = new Map<string, unknown>();
  const checkpoint = {
    read: async (k: string) => cache.get(k) || null,
    save: async (k: string, data: unknown) => {
      cache.set(k, structuredClone(data));
    },
  };
  await assert.rejects(
    () =>
      generate(
        snapshot(),
        run,
        model,
        defaultSystemInstruction,
        1,
        async () => {},
        async (url, init) => {
          const input = modelInput(init);
          if (input.phase === "meetingFocus")
            throw new DOMException("timeout", "TimeoutError");
          return mockModel()(url, init);
        },
        checkpoint,
      ),
    /超时/,
  );
  assert.equal(cache.size, 1);
  let calls = 0;
  const r = await generate(
    snapshot(),
    run,
    model,
    defaultSystemInstruction,
    1,
    async () => {},
    async (url, init) => {
      calls++;
      const input = modelInput(init);
      assert.equal(input.phase, "meetingFocus");
      return mockModel()(url, init);
    },
    checkpoint,
  );
  assert.equal(calls, 1);
  assert.ok(r.meetingFocus);
  assert.equal(cache.size, 2);
});
