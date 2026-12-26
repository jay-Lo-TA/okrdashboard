import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultRules, schemaFromRules } from "../lib/instruction-rules";
import { runTrial } from "../lib/trial-engine";
import type { TrialCall } from "../lib/trial-types";
import { encrypt } from "../lib/security";
import { defaultSystemInstruction } from "../lib/system-instruction";
import {
  mockModel,
  modelInput,
  modelResponse,
  run,
  snapshot,
} from "./fixtures";

process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
const secret = "private-model-key";
const model = {
  model: "sample",
  name: "test",
  baseUrl: "https://model.invalid/v1",
  encryptedKey: encrypt(secret),
};
function setup(instruction = defaultSystemInstruction) {
  const calls: TrialCall[] = [];
  const data = snapshot();
  const runTest = (
    options: Partial<Parameters<typeof runTrial>[5]> = {},
    config = model,
  ) =>
    runTrial(data, run, config, instruction, 1, {
      scope: "full",
      stage: async () => {},
      onCall: async (call) => {
        calls.push(call);
      },
      transport: mockModel(),
      ...options,
    });
  return { data, calls, runTest };
}

test("单 KR 和负责人只发送命中范围的关系与日志，共享证据保留且不改快照", async () => {
  const { data, runTest } = setup();
  data.graph.nodes.k2.ownerIds = ["p2"];
  data.graph.nodes.k2.owner = "另一位";
  data.logs.push({
    ...data.logs[0],
    krIds: ["k2"],
    body: "排除日志",
    recordId: "l4",
  });
  const before = structuredClone(data);
  for (const scope of ["kr", "owner"] as const) {
    const requests: unknown[] = [];
    const report = await runTest({
      scope,
      target: scope === "kr" ? "k1" : "p1",
      transport: async (url, init) => {
        requests.push(modelInput(init));
        return mockModel()(url, init);
      },
    });
    assert.equal(requests.length, 2);
    assert.doesNotMatch(
      JSON.stringify(requests),
      /k2|排除日志|另一位|上周内容/,
    );
    assert.deepEqual(report.entries[0].logs[0].krIds, ["k1"]);
    assert.equal(report.stats.total, 1);
    assert.equal(report.stats.logCount, 1);
    assert.deepEqual(data, before);
    await assert.rejects(runTest({ scope, target: "missing" }), /范围/);
  }
});

test("仅例会使用去重原始日志，未填报由系统生成，不执行逐 KR 批次", async () => {
  const { runTest, data, calls } = setup();
  data.graph.nodes.k3.status = "进行中";
  const report = await runTest({ scope: "meeting" });
  assert.deepEqual(
    calls.map((call) => call.phase),
    ["meetingFocus"],
  );
  const input = modelInput({ body: JSON.stringify(calls[0].request) });
  assert.equal(input.logs.length, 1);
  assert.equal(input.data.length, 2);
  assert.ok(!("analysis" in input.data[0]));
  assert.deepEqual(report.entries, []);
  assert.deepEqual(report.meetingFocus?.missing[0].krIds, ["k3"]);
  data.logs = [];
  calls.length = 0;
  assert.equal((await runTest()).stats.missing, 3);
  assert.deepEqual(calls, []);
});

test("完整测试记录请求正文、原始输出、JSON 用量及耗时，超时续跑只请求未完成阶段", async () => {
  const { runTest, calls } = setup();
  const saved = new Map<string, unknown>();
  const checkpoint = {
    read: async (key: string) => saved.get(key) ?? null,
    save: async (key: string, value: unknown) => {
      saved.set(key, value);
    },
  };
  const requests: unknown[] = [];
  const usage = { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 };
  await assert.rejects(
    runTest({
      checkpoint,
      transport: async (url, init) => {
        requests.push(JSON.parse(String(init?.body)));
        if (requests.length === 2)
          throw new DOMException("timeout", "TimeoutError");
        const reply = await (await mockModel()(url, init)).json();
        return Response.json({
          ...reply,
          usage: { ...usage, private: secret },
        });
      },
    }),
    /超时/,
  );
  assert.deepEqual(
    calls.map((call) => call.request),
    requests,
  );
  assert.deepEqual(calls[0].usage, usage);
  assert.equal(JSON.parse(calls[0].raw).items.length, 2);
  assert.ok(calls[0].durationMs >= 0);
  assert.equal(calls[0].error, undefined);
  assert.match(calls[1].error!, /超时/);
  assert.equal(calls[1].usage, null);
  assert.equal(saved.size, 1);
  const report = await runTest({ checkpoint });
  assert.deepEqual(
    calls.map((call) => call.phase),
    ["krAnalysis", "meetingFocus", "meetingFocus"],
  );
  assert.equal(report.entries.length, 2);
  assert.equal(calls[2].usage, null);
});

test("流式输出仅记录正文和 usage，保留中断前正文，省略思考内容", async () => {
  const { runTest, calls } = setup();
  const usage = { total_tokens: 87 };
  const raw = JSON.stringify({
    missing: [],
    risks: [],
    resources: [],
    changes: [],
  });
  const stream = (done: boolean) =>
    new Response(
      'data: {"choices":[{"delta":{"reasoning_content":"private"}}]}\n\n' +
        "data: " +
        JSON.stringify({ choices: [{ delta: { content: raw } }] }) +
        "\n\n" +
        "data: " +
        JSON.stringify({ choices: [], usage }) +
        "\n\n" +
        (done ? "data: [DONE]\n\n" : ""),
      { headers: { "content-type": "text/event-stream" } },
    );
  const config = { ...model, baseUrl: "https://api.deepseek.com" };
  await assert.rejects(
    runTest({ scope: "meeting", transport: async () => stream(false) }, config),
    /中断/,
  );
  await runTest(
    { scope: "meeting", transport: async () => stream(true) },
    config,
  );
  for (const call of calls) {
    assert.equal(call.raw, raw);
    assert.deepEqual(call.usage, usage);
    assert.doesNotMatch(JSON.stringify(call), /private/);
  }
  assert.match(calls[0].error!, /中断/);
  assert.equal(calls[1].error, undefined);
});

test("校验失败也保留调用，诊断、重试消息、报告和检查点不包含凭证", async () => {
  const { runTest, calls, data } = setup();
  const sensitive =
    secret + " Bearer token-value sk-example cli_secret_example";
  data.logs[0].body =
    sensitive + ' Basic private-login {"apiKey":"private-json-key"}';
  const saved: unknown[] = [];
  const report = await runTest({
    checkpoint: {
      read: async () => null,
      save: async (_key, value) => {
        saved.push(value);
      },
    },
    transport: async (url, init) => {
      if (!calls.length) return modelResponse(sensitive);
      const reply = await (await mockModel()(url, init)).json();
      const content = reply.choices[0].message.content.replace(
        "【分析】暂无实际进展",
        sensitive,
      );
      return modelResponse(content);
    },
  });
  assert.equal(calls.length, 3);
  assert.match(calls[0].error!, /JSON/);
  assert.match(calls[0].raw, /REDACTED/);
  assert.doesNotMatch(
    JSON.stringify({ calls, report, saved }),
    /private-model-key|token-value|sk-example|cli_secret_example|Authorization|private-login|private-json-key/,
  );
  assert.equal(
    modelInput({ body: JSON.stringify(calls[0].request) }).data[0].logs.length,
    1,
  );
});

test("证据错误触发修复，逐次记录失败，无法修复时不生成预览", async () => {
  const { runTest, calls } = setup();
  await assert.rejects(
    runTest({ scope: "kr", target: "k1", transport: mockModel(true) }),
    /证据/,
  );
  assert.ok(calls.length > 1);
  assert.ok(calls.every((call) => call.error && call.raw.includes("invented")));
});

test("例会错引按调用顺序记录原始失败和单项修正，复用正式证据校验", async () => {
  const { runTest, calls } = setup();
  const report = await runTest({
    scope: "meeting",
    transport: async (_url, init) =>
      modelInput(init).phase === "meetingFocus"
        ? modelResponse({
            missing: [],
            resources: [],
            changes: [],
            risks: [{ text: "错误引用", krIds: ["k2"], evidenceIds: ["fake"] }],
          })
        : modelResponse({ text: "修正后", evidenceIndices: [1] }),
  });
  assert.deepEqual(
    calls.map((call) => call.phase),
    ["meetingFocus", "focusRepair"],
  );
  assert.match(calls[0].error!, /evidenceIds/);
  assert.equal(calls[1].error, undefined);
  assert.deepEqual(report.meetingFocus?.risks, [
    { text: "修正后", krIds: ["k2"], evidenceIds: ["l1"] },
  ]);
});

test("缩短条数和字数时各阶段执行对应规则，超长修复不会写入检查点", async () => {
  const rules = structuredClone(defaultRules);
  rules.signals.delay.maxLength = 3;
  rules.meeting.risks = {
    maxItems: 1,
    maxLength: 3,
    description: "只写关键风险",
  };
  const { runTest, calls } = setup({
    ...defaultSystemInstruction,
    outputSchema: schemaFromRules(rules),
  });
  const saved: unknown[] = [];
  const report = await runTest({
    checkpoint: {
      read: async () => null,
      save: async (_key, value) => {
        saved.push(value);
      },
    },
    transport: async (url, init) => {
      const input = modelInput(init);
      if (input.phase === "krAnalysis") {
        const reply = await (await mockModel()(url, init)).json();
        const content = reply.choices[0].message.content;
        return modelResponse(
          calls.length ? content : content.replace("未提及", "延迟四周"),
        );
      }
      if (input.phase === "meetingFocus") {
        const risk = { text: "待核查", krIds: ["k1"], evidenceIds: ["fake"] };
        return modelResponse({
          missing: [],
          resources: [],
          changes: [],
          risks: calls.length === 2 ? [risk, risk] : [risk],
        });
      }
      return modelResponse({
        text: calls.length === 4 ? "修复仍超长" : "待核查",
        evidenceIndices: [1],
      });
    },
  });
  assert.match(calls[0].error!, /signals\/delay/);
  assert.match(calls[2].error!, /risks/);
  assert.match(JSON.stringify(calls[2].request), /只写关键风险/);
  assert.match(calls[4].error!, /3/);
  assert.match(JSON.stringify(calls[4].request), /只写关键风险/);
  assert.equal(report.meetingFocus?.risks[0].text, "待核查");
  assert.doesNotMatch(JSON.stringify(saved), /修复仍超长|延迟四周/);
});

test("历史快照只有负责人名称时可选范围与填报统计保持一致", async () => {
  const { data, runTest } = setup();
  for (const node of Object.values(data.graph.nodes))
    Reflect.deleteProperty(node, "ownerIds");
  const report = await runTest({ scope: "owner", target: "负责人" });
  assert.equal(report.stats.total, 2);
  assert.equal(report.owners.length, 1);
});
