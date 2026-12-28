import { test } from "node:test";
import assert from "node:assert/strict";
import { generate } from "../lib/reports";
import { renderReport } from "../lib/render";
import { defaultSystemInstruction } from "../lib/system-instruction";
import { encrypt } from "../lib/security";
import { snapshot, run, mockModel } from "./fixtures";

async function sampleReport() {
  process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
  return generate(
    snapshot(),
    run,
    {
      name: "test",
      model: "test",
      baseUrl: "http://test/v1",
      encryptedKey: encrypt("test"),
    },
    defaultSystemInstruction,
    1,
    async () => {},
    mockModel(),
  );
}

test("历史报告按负责人分组，同名不同人可独立跳转，保留概况外的 KR 和原始顺序", async () => {
  const report = await sampleReport();
  const sample = report.entries[0];
  report.entries = ["p1", "p2", "p1", "p3"].map((id, index) => ({
    ...sample,
    node: {
      ...sample.node,
      id: "k" + index,
      owner: id === "p3" ? "其他负责人" : "同名",
      ownerIds: [id],
    },
  }));
  report.owners = [
    { name: "同名", total: 2, filled: 2 },
    { name: "同名", total: 1, filled: 1 },
  ];
  const before = JSON.stringify(report);
  const html = renderReport(report);
  assert.deepEqual(
    [...html.matchAll(/data-kr-id="([^"]+)"/g)].map((m) => m[1]),
    ["k0", "k2", "k1", "k3"],
  );
  assert.match(html, /href="#report-kr-k0"/);
  assert.match(html, /href="#report-kr-k1"/);
  assert.equal(JSON.stringify(report), before);
});

test("AI 摘要与安全原文分开显示，技术 ID 不作为界面文本，报告数据保留", async () => {
  const report = await sampleReport();
  report.entries = [report.entries[0]];
  const entry = report.entries[0];
  entry.node.id = "recTest12345678";
  entry.analysis.summary = "校订摘要 <b>进展</b>";
  entry.logs[0].recordId = "recLog12345678";
  entry.logs[0].body = "第一行原文\n第二行 <script>alert(1)</script>";
  report.missing = [
    { ...entry.node, id: "recMissing12345678", title: "未填目标" },
  ];
  report.meetingFocus!.risks = [
    {
      text: "recTest12345678 需要关注",
      krIds: [entry.node.id],
      evidenceIds: [entry.logs[0].recordId],
    },
  ];
  const before = JSON.stringify(report);
  const html = renderReport(report);
  const text = html.replace(/<[^>]*>/g, "");
  assert.ok(
    html.includes("第一行原文\n第二行 &lt;script&gt;alert(1)&lt;/script&gt;"),
  );
  assert.ok(!html.includes("<script>"));
  assert.match(html, /class="ai-summary">校订摘要 &lt;b&gt;进展&lt;\/b&gt;/);
  assert.doesNotMatch(
    html.match(/class="progress">[\s\S]*?class="signals"/)![0],
    /校订摘要/,
  );
  assert.ok(!html.includes('class="evidence"'));
  assert.ok(!text.includes("查看日志原文"));
  for (const id of [
    entry.node.id,
    entry.logs[0].recordId,
    report.missing[0].id,
    report.snapshotId,
  ])
    assert.ok(!text.includes(id));
  assert.ok(text.includes(entry.logs[0].date));
  assert.ok(text.includes(entry.logs[0].author));
  assert.equal(JSON.stringify(report), before);
});

test("周五草稿按首次填写时刻说明边界，截止七点即结束，按日报告保留原口径", async (t) => {
  const report = await sampleReport();
  assert.match(renderReport(report), /按日志日期（含首尾日期）/);
  report.run = {
    ...report.run,
    weekVersionId: "week",
    start: "2026-12-04T07:00:00+08:00",
    end: "2026-12-11T07:00:00+08:00",
  };
  report.entries[0].logs[0].filledAt = "2026-12-10T22:59:59.999000Z";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(report.run.end) });
  const html = renderReport(report);
  assert.match(
    html.replace(/<[^>]*>/g, ""),
    /2026-12-04 07:00（含）至 2026-12-11 07:00（不含）/,
  );
  assert.match(html, /2026-12-11 06:59:59\.999/);
  assert.match(html, /首次有效填写时刻/);
  assert.match(html, /含起点、不含终点/);
  assert.match(html, /统计周期已结束/);
  assert.doesNotMatch(html, /含首尾日期/);
});

test("旧按日报告缺摘要仍可查看进度说明、旧重点与日期", async () => {
  const report = await sampleReport();
  delete report.meetingFocus;
  report.focus = ["旧重点 <原文>"];
  for (const { analysis } of report.entries)
    Reflect.deleteProperty(analysis, "summary");
  const html = renderReport(report);
  assert.match(html, /2026-10-26 至 2026-11-01/);
  assert.match(html, /旧版未分类重点/);
  assert.match(html, /旧重点 &lt;原文&gt;/);
  assert.match(html, /本周无进展/);
  assert.doesNotMatch(html, /undefined|class="ai-summary"/);
});
