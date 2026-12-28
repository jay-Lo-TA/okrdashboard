import { test } from "node:test";
import assert from "node:assert/strict";
import { generate } from "../lib/reports";
import { defaultSystemInstruction } from "../lib/system-instruction";
import { compileOutputSchema } from "../lib/output-schema";
import { defaultOutputSchema } from "../lib/output-contract";
import { editFocus, focusEditSchema } from "../lib/meeting-focus";
import { renderReport } from "../lib/render";
import { encrypt } from "../lib/security";
import {
  modelInput,
  modelResponse,
  snapshot,
  run,
  mockModel,
} from "./fixtures";
process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
const model = {
  name: "test",
  baseUrl: "http://model.test/v1",
  model: "test",
  encryptedKey: encrypt("test"),
};
test("全量重点中的单条错引只在关联原文范围内修正，保留其他有效重点", async () => {
  const s = snapshot();
  s.logs = [
    {
      recordId: "own",
      date: run.start,
      krIds: ["k1"],
      author: "a",
      body: "需要验收",
    },
    {
      recordId: "other",
      date: run.start,
      krIds: ["k2"],
      author: "b",
      body: "另一事项",
    },
  ];
  let full = 0,
    repairs = 0;
  const r = await generate(
    s,
    run,
    model,
    defaultSystemInstruction,
    1,
    async () => {},
    async (url, init) => {
      const p = modelInput(init);
      if (p.phase === "krAnalysis") return mockModel()(url, init);
      if (p.task === "repairFocusItem") {
        repairs++;
        assert.equal(p.category, "risks");
        assert.deepEqual(
          p.logs.map((l: any) => l.index),
          [1],
        );
        return modelResponse({
          text: "验收需核对",
          evidenceIndices: [1],
        });
      }
      full++;
      return modelResponse({
        missing: [],
        risks: [
          { text: "另一事项", krIds: ["k2"], evidenceIds: ["other"] },
          { text: "验收需核对", krIds: ["k1"], evidenceIds: ["other"] },
        ],
        resources: [],
        changes: [],
      });
    },
  );
  assert.equal(full, 1);
  assert.equal(repairs, 1);
  assert.equal(r.meetingFocus!.risks[0].text, "另一事项");
  assert.deepEqual(r.meetingFocus!.risks[1].evidenceIds, ["own"]);
});
test("修正后的 KR 由选中日志真实关联派生，不为原重点多列的 KR 拼凑证据", async () => {
  const s = snapshot();
  s.logs = [
    {
      recordId: "own",
      date: run.start,
      krIds: ["k1"],
      author: "a",
      body: "验收待核对",
    },
    {
      recordId: "other",
      date: run.start,
      krIds: ["k2"],
      author: "b",
      body: "另一事项",
    },
  ];
  const r = await generate(
    s,
    run,
    model,
    defaultSystemInstruction,
    1,
    async () => {},
    async (url, init) => {
      const p = modelInput(init);
      if (p.phase === "krAnalysis") return mockModel()(url, init);
      const output = p.task
        ? {
            text: "验收待核对",
            evidenceIndices: [
              p.logs.find((log: any) => log.body === "验收待核对").index,
            ],
          }
        : {
            missing: [],
            risks: [
              { text: "待核对", krIds: ["k1", "k2"], evidenceIds: ["wrong"] },
            ],
            resources: [],
            changes: [],
          };
      return modelResponse(output);
    },
  );
  assert.deepEqual(r.meetingFocus!.risks[0].krIds, ["k1"]);
  assert.deepEqual(r.meetingFocus!.risks[0].evidenceIds, ["own"]);
});
test("单条修正不能引用修正范围外的 KR，失败结果不进入检查点", async () => {
  const saved: unknown[] = [];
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
          const p = modelInput(init);
          if (p.phase === "krAnalysis") return mockModel()(url, init);
          if (p.task)
            return modelResponse({
              text: "核对事项",
              evidenceIndices: [999],
            });
          return modelResponse({
            missing: [],
            risks: [
              {
                text: "核对事项",
                krIds: [p.task ? "k2" : "k1"],
                evidenceIds: [p.task ? "l1" : "wrong"],
              },
            ],
            resources: [],
            changes: [],
          });
        },
        {
          read: async () => null,
          save: async (_key, data) => {
            saved.push(data);
          },
        },
      ),
    /日志序号/,
  );
  assert.equal(saved.length, 1, "只保留逐 KR 的有效结果");
});
test("例会重点用全部有效原文整体分析，跨批合并事项，未填报由程序核算", async () => {
  const s = snapshot();
  s.graph.nodes = {};
  s.logs = [];
  for (let i = 0; i < 6; i++) {
    const id = "k" + i;
    s.graph.nodes[id] = { ...snapshot().graph.nodes.k1, id, title: "目标" + i };
    if (i < 5)
      s.logs.push({
        recordId: "l" + i,
        date: run.start,
        krIds: [id],
        author: "填报人",
        body: "进度说明" + i,
      });
  }
  let batchCalls = 0,
    globalCalls = 0;
  const r = await generate(
    s,
    run,
    model,
    defaultSystemInstruction,
    1,
    async () => {},
    async (url, init) => {
      const p = modelInput(init);
      if (p.phase === "krAnalysis") {
        batchCalls++;
        return mockModel()(url, init);
      }
      globalCalls++;
      assert.equal(p.logs.length, 5);
      assert.equal(p.data.length, 5);
      assert.equal(p.missing.length, 1);
      assert.deepEqual(
        p.logs.map((l: any) => l.body),
        ["进度说明0", "进度说明1", "进度说明2", "进度说明3", "进度说明4"],
      );
      return modelResponse({
        missing: [],
        risks: [
          {
            text: "跨团队的同类阻塞需一起处理",
            krIds: ["k0", "k4"],
            evidenceIds: ["l0", "l4"],
          },
        ],
        resources: [],
        changes: [],
      });
    },
  );
  assert.equal(batchCalls, 2);
  assert.equal(globalCalls, 1);
  assert.equal(r.meetingFocus?.missing.length, 1);
  assert.deepEqual(r.meetingFocus?.missing[0].krIds, ["k5"]);
  assert.equal(r.meetingFocus?.risks.length, 1);
  const html = renderReport(r);
  for (const name of ["未填报", "风险预警", "资源需求", "变更信号"])
    assert.ok(html.includes(name));
  assert.equal((html.match(/class="meeting-column"/g) || []).length, 4);
});
test("全量重点拒绝无效 KR 或不关联的日志证据，不把局部重点拼接当作全量分析", async () => {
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
          const p = modelInput(init);
          if (p.phase === "krAnalysis") return mockModel()(url, init);
          return modelResponse({
            missing: [],
            risks: [
              {
                text: "假的判断",
                krIds: ["k1"],
                evidenceIds: ["不存在"],
              },
            ],
            resources: [],
            changes: [],
          });
        },
      ),
    /证据引用校验失败/,
  );
});
test("结构配置固定字段、类型、必填与上限，允许说明和更严格的约束", () => {
  const custom = structuredClone(defaultOutputSchema) as any;
  custom.krAnalysis.properties.items.items.properties.summary.description =
    "只描述已完成事项";
  custom.krAnalysis.properties.items.items.properties.summary.maxLength = 500;
  assert.ok(compileOutputSchema(custom));
  for (const mutate of [
    (s: any) => delete s.meetingFocus.properties.changes,
    (s: any) => (s.meetingFocus.properties.risks.type = "string"),
    (s: any) => (s.krAnalysis.required = []),
    (s: any) => (s.meetingFocus.$async = true),
  ]) {
    const s = structuredClone(defaultOutputSchema);
    mutate(s);
    assert.throws(() => compileOutputSchema(s));
  }
});
test("校验原因精确反馈给模型修正，失败保留字段路径而非笼统报错", async () => {
  let globalCalls = 0;
  const r = await generate(
    snapshot(),
    run,
    model,
    defaultSystemInstruction,
    1,
    async () => {},
    async (url, init) => {
      const messages = JSON.parse(String(init?.body)).messages;
      const input = JSON.parse(
        messages.find((m: any) => m.role === "user").content,
      );
      if (input.phase === "krAnalysis") return mockModel()(url, init);
      globalCalls++;
      if (globalCalls === 1)
        return modelResponse({
          missing: [],
          risks: "错误类型",
          resources: [],
          changes: [],
        });
      assert.match(messages.at(-1).content, /\/risks/);
      return modelResponse({
        missing: [],
        risks: [],
        resources: [],
        changes: [],
      });
    },
  );
  assert.equal(globalCalls, 2);
  assert.ok(r.meetingFocus);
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
          if (input.phase === "krAnalysis") return mockModel()(url, init);
          return modelResponse({
            missing: [],
            risks: [{ text: "风险", krIds: ["k1"], evidenceIds: ["不存在"] }],
            resources: [],
            changes: [],
          });
        },
      ),
    /risks\[0\]\.evidenceIds\[0\]/,
  );
});
test("KR 分析返回空证据时要求模型修正，不能保存为可复核原稿", async () => {
  let attempts = 0;
  const report = await generate(
    snapshot(),
    run,
    model,
    defaultSystemInstruction,
    1,
    async () => {},
    async (url, init) => {
      const response = await mockModel()(url, init);
      if (modelInput(init).phase !== "krAnalysis" || ++attempts > 1)
        return response;
      const result = JSON.parse(
        (await response.json()).choices[0].message.content,
      );
      result.items[0].evidenceIds = [];
      return modelResponse(result);
    },
  );
  assert.equal(attempts, 2);
  assert.deepEqual(report.entries[0].analysis.evidenceIds, ["l1"]);
});
test("模型请求携带配置并执行对应 JSON Schema 校验", async () => {
  const custom = structuredClone(defaultOutputSchema) as any;
  custom.krAnalysis.properties.items.items.properties.summary.maxLength = 2;
  await assert.rejects(
    () =>
      generate(
        snapshot(),
        run,
        model,
        { ...defaultSystemInstruction, outputSchema: custom },
        1,
        async () => {},
        async (url, init) => {
          const messages = JSON.parse(String(init?.body)).messages;
          assert.ok(messages[0].content.includes('"maxLength":2'));
          return mockModel()(url, init);
        },
      ),
    /输出结构或证据引用校验失败/,
  );
});
test("二次编辑只改变例会重点，变更版本保留统计、原始日志与原报告", async () => {
  const r = await generate(
    snapshot(),
    run,
    model,
    defaultSystemInstruction,
    1,
    async () => {},
    mockModel(),
  );
  const before = JSON.stringify(r);
  const edits = focusEditSchema.parse({
    missing: ["人工提醒"],
    risks: ["<script>unsafe</script>"],
    resources: [],
    changes: ["口径变化需确认"],
  });
  const edited = editFocus(r, edits, "source-report");
  assert.equal(JSON.stringify(r), before);
  assert.deepEqual(edited.stats, r.stats);
  assert.deepEqual(edited.entries, r.entries);
  assert.ok(edited.meetingFocus?.risks[0].manual);
  assert.equal(edited.sourceReportId, "source-report");
  assert.ok(renderReport(edited).includes("&lt;script&gt;"));
  assert.ok(!renderReport(edited).includes("<script>unsafe"));
});
test("旧版重点保留未分类原文，四栏空状态与无日志场景正确", async () => {
  const s = snapshot();
  s.logs = [];
  let called = false;
  const r = await generate(
    s,
    run,
    model,
    defaultSystemInstruction,
    1,
    async () => {},
    async () => {
      called = true;
      throw new Error("不应请求");
    },
  );
  assert.equal(called, false);
  assert.equal(r.meetingFocus?.missing.flatMap((i) => i.krIds).length, 2);
  assert.equal(r.stats.missing, 2);
  const edited = editFocus(
    r,
    { missing: [], risks: [], resources: [], changes: [] },
    "source-report",
  );
  const editedHtml = renderReport(edited);
  assert.ok(!editedHtml.includes("本期均已填报"));
  assert.ok(editedHtml.includes("暂无未填报提醒；实际未填报请见下方清单"));
  assert.equal(edited.stats.missing, 2);
  delete r.meetingFocus;
  r.focus = ["原历史重点"];
  const html = renderReport(r);
  assert.ok(html.includes("旧版未分类重点"));
  assert.ok(html.includes("原历史重点"));
  assert.equal((html.match(/class="meeting-column"/g) || []).length, 4);
});

test("全量上下文超限明确拒绝，不截断原文或仅分析部分人员", async () => {
  const s = snapshot();
  s.graph.nodes = {};
  s.logs = [];
  for (let i = 0; i < 6; i++) {
    const id = "large" + i;
    s.graph.nodes[id] = { ...snapshot().graph.nodes.k1, id };
    s.logs.push({
      recordId: "log" + i,
      date: run.start,
      krIds: [id],
      author: "人员" + i,
      body: "日志".repeat(30000),
    });
  }
  let calls = 0;
  let saved = 0;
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
          const p = modelInput(init);
          assert.equal(p.phase, "krAnalysis");
          assert.equal(p.data[0].logs[0].body.length, 60000);
          return mockModel()(url, init);
        },
        {
          read: async () => null,
          save: async () => {
            saved++;
          },
        },
      ),
    /全量例会重点分析输入过长/,
  );
  assert.equal(calls, 6);
  assert.equal(saved, 6);
});
