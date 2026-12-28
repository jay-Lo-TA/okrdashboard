import { test, expect, type Page } from "./login";
import { defaultSystemInstruction } from "../../lib/system-instruction";

const history = [2, 1].map((version) => ({
  id: "11111111-1111-4111-8111-11111111111" + version,
  version,
  created_at: "2026-11-11T08:00:00Z",
  data: { ...defaultSystemInstruction, systemPrompt: "保存的指令 " + version },
}));
const snapshotId = "22222222-2222-4222-8222-222222222222";
const modelId = "33333333-3333-4333-8333-333333333333";
const krs = [
  {
    id: "kr1",
    title: "客服响应时间",
    owner: "李林",
    ownerKey: "user1",
    status: "进行中",
  },
  {
    id: "kr2",
    title: "首次交付周期",
    owner: "张明",
    ownerKey: "user2",
    status: "已完成",
  },
];
const records: Record<string, unknown> = {
  "data-source": null,
  models: [{ id: modelId, name: "测试模型", version: 3 }],
  snapshots: [
    {
      id: snapshotId,
      created_at: "2026-11-11T08:00:00Z",
      statuses: ["进行中", "已完成"],
    },
  ],
  "system-instruction": {
    current: history[0],
    initial: defaultSystemInstruction,
  },
  "system-instruction/history": history,
  ["trials/targets/" + snapshotId]: { krs },
  "trials/latest": null,
};
const open = async (page: Page) => {
  await page.goto("/admin");
  await page.getByRole("button", { name: "系统指令", exact: true }).click();
};
const show = (page: Page) =>
  page.getByRole("tab", { name: "测试运行" }).click();

async function setup(page: Page) {
  const runs: Record<string, unknown>[] = [];
  const writes: string[] = [];
  const responses = { ...records };
  await page.route("**/api/admin/**", (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.split("/api/admin/")[1];
    if (path === "session") return route.continue();
    if (req.method() !== "GET") writes.push(path);
    if (path === "trials") {
      runs.push(req.postDataJSON());
      if (!responses.trials)
        return route.fulfill({ status: 400, json: { error: "模拟校验失败" } });
    }
    return route.fulfill({ json: path in responses ? responses[path] : [] });
  });
  await open(page);
  return {
    runs,
    writes,
    responses,
    form: page.getByRole("form", { name: "测试设置" }),
  };
}

test("按状态选择负责人，切换到仅例会与完整报告不会携带旧目标", async ({
  page,
}) => {
  const { runs, form } = await setup(page);
  await show(page);
  const scope = form.getByLabel("测试范围");
  const submit = form.getByRole("button", { name: "开始测试" });
  await expect(submit).toBeDisabled();
  await scope.selectOption("owner");
  await form.getByLabel("进行中").uncheck();
  await expect(submit).toBeDisabled();
  await form.getByLabel("已完成").check();
  const owner = form.getByRole("combobox", { name: "负责人", exact: true });
  await expect(owner.locator("option")).toHaveText(["请选择", "张明"]);
  await owner.selectOption("user2");
  await form.getByLabel("开始日期").fill("2026-11-10");
  await form.getByLabel("结束日期").fill("2026-11-09");
  await expect(submit).toBeDisabled();
  await form.getByLabel("结束日期").fill("2026-11-11");
  await submit.click();
  await expect(page.getByText("模拟校验失败")).toBeVisible();
  expect(runs[0]).toMatchObject({
    scope: "owner",
    target: "user2",
    statuses: ["已完成"],
    start: "2026-11-10",
    end: "2026-11-11",
  });
  for (const value of ["meeting", "full"]) {
    await scope.selectOption(value);
    await expect(owner).toHaveCount(0);
    await submit.click();
    await expect.poll(() => runs.at(-1)?.scope).toBe(value);
    expect(runs.at(-1)).not.toHaveProperty("target");
  }
});

test("从历史发起两版对比前可切回草稿，切换页签不创建测试", async ({ page }) => {
  const { writes, form } = await setup(page);
  await page.getByRole("tab", { name: "历史版本" }).click();
  await page.getByRole("button", { name: "用同一批日志测试两版" }).click();
  await expect(form.getByLabel("测试指令")).toHaveValue(history[1].id);
  await expect(form.getByLabel("对比版本")).toHaveValue(history[0].id);
  await form.getByLabel("测试指令").selectOption("");
  await expect(form.getByLabel("对比版本")).toHaveCount(0);
  await expect(form.getByRole("button", { name: "开始测试" })).toBeVisible();
  expect(writes).toEqual([]);
});

const queued = {
  id: "test-job",
  status: "queued",
  stage: "排队中",
  error: null,
  created_at: "2026-11-11T08:00:00Z",
  input: {
    snapshotId,
    modelId,
    start: "2026-11-09",
    end: "2026-11-15",
    statuses: ["进行中"],
    scope: "kr",
    target: "kr1",
  },
  results: [],
};
const call = {
  phase: "krAnalysis",
  request: {
    model: "trial-model",
    messages: [{ role: "user", content: "实际测试输入" }],
  },
  raw: '{"items":[{"summary":"原始内容"}]}',
  durationMs: 157,
  usage: { prompt_tokens: 100, completion_tokens: 28, total_tokens: 128 },
};
function result(version: number) {
  return {
    label: "v" + version,
    version,
    calls: [call],
    report: {
      entries: [
        {
          node: krs[0],
          analysis: {
            summary: "第" + version + "版摘要",
            signals: {
              delay: "未提及",
              resources: "未提及",
              conflict: "未提及",
              risk: "需核实响应速度",
            },
          },
        },
      ],
      meetingFocus: {
        missing: [],
        risks: [{ text: "第" + version + "版风险" }],
        resources: [],
        changes: [],
      },
    },
  };
}

test("单 KR 只试跑未保存指令，轮询超时后刷新找回并手动继续", async ({
  page,
}) => {
  const { responses, writes, runs, form } = await setup(page);
  responses.trials = queued;
  responses["trials/test-job"] = {
    ...queued,
    status: "interrupted",
    stage: "等待继续",
    error: "模型超时",
    results: [
      {
        label: "当前编辑",
        version: 0,
        calls: [{ ...call, usage: null, error: "输出校验失败" }],
      },
    ],
  };
  await page.getByLabel("进度日志生成系统指令").fill("未保存的分析规则");
  await show(page);
  await form.getByLabel("关键结果（KR）").selectOption("kr1");
  const start = form.getByRole("button", { name: "开始测试" });
  await start.click();
  const view = page.getByRole("region", { name: "最近测试" });
  await expect(view).toContainText("排队中");
  await expect(start).toBeDisabled();
  expect(runs[0]).toMatchObject({
    snapshotId,
    modelId,
    scope: "kr",
    target: "kr1",
    draft: { systemPrompt: "未保存的分析规则", baseId: history[0].id },
  });
  expect(runs[0]).not.toHaveProperty("versionIds");
  await expect(view).toContainText("模型超时");
  await expect(view).toContainText("Token 合计 —");
  await expect(view).toContainText("输出校验失败");
  responses["trials/latest"] = responses["trials/test-job"];
  page.once("dialog", (dialog) => dialog.accept());
  await page.reload();
  await page.getByRole("button", { name: "系统指令", exact: true }).click();
  await show(page);
  await expect(view).toContainText("模型超时");
  expect(writes).toEqual(["trials"]);
  responses["trials/test-job/retry"] = {
    ...queued,
    status: "running",
    stage: "校验测试结果",
  };
  responses["trials/test-job"] = {
    ...queued,
    status: "succeeded",
    stage: "测试完成",
    results: [{ ...result(0), label: "当前编辑" }],
  };
  await view.getByRole("button", { name: "继续测试" }).click();
  await expect(view).toContainText("校验测试结果");
  await expect(view).toContainText("测试完成");
  await expect(view).toContainText("耗时 157 ms");
  await expect(view).toContainText("Token 合计 128");
  await expect(view).toContainText("校验通过");
  await view.getByText("请求参数", { exact: true }).click();
  await expect(view.getByText(/实际测试输入/)).toBeVisible();
  await view.getByText("原始 JSON", { exact: true }).click();
  await expect(view.getByText(call.raw, { exact: true })).toBeVisible();
  await expect(view.getByRole("link")).toHaveAttribute(
    "href",
    "/api/admin/trials/test-job/preview/0",
  );
  expect(writes).toEqual(["trials", "trials/test-job/retry"]);
});

test("两版共用一次提交的测试条件，展示对比和独立只读预览，手机不溢出", async ({
  page,
}) => {
  const { responses, writes, runs, form } = await setup(page);
  responses.trials = {
    ...queued,
    status: "succeeded",
    stage: "测试完成",
    results: [result(1), result(2)],
  };
  await show(page);
  await form.getByLabel("测试指令").selectOption(history[1].id);
  await form.getByLabel("对比版本").selectOption(history[0].id);
  await form.getByLabel("开始日期").fill(queued.input.start);
  await form.getByLabel("结束日期").fill(queued.input.end);
  await form.getByLabel("关键结果（KR）").selectOption("kr1");
  await form.getByRole("button", { name: "运行两版对比" }).click();
  const view = page.getByRole("region", { name: "最近测试" });
  await expect(
    view.getByRole("heading", { name: "分析结果对比" }),
  ).toBeVisible();
  expect(runs).toEqual([
    { ...queued.input, versionIds: [history[1].id, history[0].id] },
  ]);
  expect(writes).toEqual(["trials"]);
  for (const index of [0, 1]) {
    await expect(view.getByText("第" + (index + 1) + "版摘要")).toBeVisible();
    await expect(view.getByText("第" + (index + 1) + "版风险")).toBeVisible();
    await expect(view.getByRole("link").nth(index)).toHaveAttribute(
      "href",
      "/api/admin/trials/test-job/preview/" + index,
    );
  }
  await view.getByText("请求参数", { exact: true }).first().click();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  }
});

test("选择周五留档时锁定时点和状态，切回按日保留手工日期", async ({ page }) => {
  const { form, runs, responses } = await setup(page);
  const weekVersionId = "10000000-0000-4000-8000-000000000011";
  responses.snapshots = [
    {
      id: snapshotId,
      statuses: ["进行中", "已完成"],
      created_at: "2026-12-10T23:05:00Z",
      weeks: [
        {
          id: weekVersionId,
          kind: "correction",
          statuses: ["进行中"],
          cutoffDate: "2026-12-11",
        },
      ],
    },
  ];
  await open(page);
  await show(page);
  await form.getByLabel("测试范围").selectOption("full");
  await form.getByLabel("开始日期").fill("2026-12-05");
  await form.getByLabel("结束日期").fill("2026-12-11");
  const period = form.getByLabel("统计口径");
  await period.selectOption(weekVersionId);
  await expect(form).toContainText("漏采更正");
  await expect(form).toContainText("2026-12-11 07:00（不含）");
  await expect(form.getByLabel("开始日期")).toHaveCount(0);
  await expect(form.getByLabel("已完成")).toHaveCount(0);
  await form.getByRole("button", { name: "开始测试" }).click();
  await expect.poll(() => runs.length).toBe(1);
  expect(runs[0]).toMatchObject({ weekVersionId, snapshotId, scope: "full" });
  for (const key of ["start", "end", "statuses"])
    expect(runs[0]).not.toHaveProperty(key);
  await period.selectOption("");
  await expect(form.getByLabel("开始日期")).toHaveValue("2026-12-05");
  await expect(form.getByLabel("结束日期")).toHaveValue("2026-12-11");
});
