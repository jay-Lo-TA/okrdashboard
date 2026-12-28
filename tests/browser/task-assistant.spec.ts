import { expect, test, type Page } from "./login";
import type { AssistantResult } from "../../lib/workbench-assistant";

const ids = {
  source: "10000000-0000-4000-8000-000000000001",
  otherSource: "10000000-0000-4000-8000-000000000002",
  model: "10000000-0000-4000-8000-000000000003",
  otherModel: "10000000-0000-4000-8000-000000000004",
  instruction: "10000000-0000-4000-8000-000000000005",
  snapshot: "10000000-0000-4000-8000-000000000006",
  report: "10000000-0000-4000-8000-000000000007",
  otherReport: "10000000-0000-4000-8000-000000000008",
};
const source = { id: ids.source, name: "当前数据源", version: 2 };
const otherSource = {
  id: ids.otherSource,
  name: "测试飞书",
  version: 1,
  statuses: ["等待中", "进行中"],
};
const models = [
  { id: ids.model, name: "主模型", version: 1 },
  { id: ids.otherModel, name: "测试模型", version: 2 },
];
async function openWorkbench(
  page: Page,
  result: AssistantResult | "failed",
  missing?: "model" | "source",
) {
  const runs: Record<string, unknown>[] = [];
  const interpretations: Record<string, unknown>[] = [];
  let publicationCalls = 0;
  const records: Record<string, unknown> = {
    "data-source":
      missing === "source"
        ? null
        : { ...source, data: source, versions: [source, otherSource] },
    models: missing === "model" ? [] : models,
    "system-instruction": { current: { id: ids.instruction, version: 1 } },
    snapshots: [
      {
        id: ids.snapshot,
        statuses: ["进行中"],
        created_at: "2026-11-12T00:00:00Z",
      },
    ],
    jobs: [],
    reports: [],
  };
  await page.route("**/api/admin/**", async (route) => {
    const path = new URL(route.request().url()).pathname.split(
      "/api/admin/",
    )[1];
    if (path === "session") return route.continue();
    if (path === "instructions/interpret") {
      interpretations.push(route.request().postDataJSON());
      return result === "failed"
        ? route.fulfill({
            status: 502,
            json: {
              error: "暂时无法解析指令。可以重试，或直接使用下方快捷操作。",
            },
          })
        : route.fulfill({ json: result });
    }
    if (path === "manual-runs") {
      runs.push(route.request().postDataJSON());
      return route.fulfill({
        status: 202,
        json: {
          id: "test-job",
          kind: "report",
          status: "queued",
          stage: "排队中",
          created_at: "2026-11-12T00:00:00Z",
        },
      });
    }
    if (path.endsWith("/publish")) publicationCalls++;
    return route.fulfill({
      json: records[path] ?? (records[path] === null ? null : {}),
    });
  });
  await page.goto("/admin");
  await expect(page.getByRole("heading", { name: "任务工作台" })).toBeVisible();
  return { runs, interpretations, publishes: () => publicationCalls };
}
async function typeInstruction(page: Page, text: string) {
  await page.getByLabel("任务指令").fill(text);
  await page.getByRole("button", { name: "解析指令", exact: true }).click();
}

test("文字指令填充同一张确认卡，保留可编辑参数，确认前不创建任务", async ({
  page,
}) => {
  const { runs, interpretations } = await openWorkbench(page, {
    kind: "task",
    plan: {
      action: "sync-report",
      period: { start: "2026-11-02", end: "2026-11-08" },
      model: "测试模型 v2",
      source: "测试飞书",
      statuses: ["等待中"],
    },
  });
  const text = "用测试飞书和测试模型 v2，同步后生成上周等待中的 KR 周报";
  await typeInstruction(page, text);
  const card = page.getByRole("form", { name: "确认任务" });
  await expect(card.getByLabel("飞书数据源")).toHaveValue(ids.otherSource);
  await expect(card.getByLabel("模型连接")).toHaveValue(ids.otherModel);
  await expect(card.getByLabel("开始日期（上海时区）")).toHaveValue(
    "2026-11-02",
  );
  await expect(card.getByLabel("结束日期（含）")).toHaveValue("2026-11-08");
  await expect(card.getByLabel("等待中")).toBeChecked();
  expect(interpretations).toEqual([{ text, modelId: ids.model }]);
  expect(runs).toHaveLength(0);
  await card.getByLabel("结束日期（含）").fill("2026-11-07");
  await card.getByRole("button", { name: "确认执行" }).click();
  await expect(card).toHaveCount(0);
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({
    mode: "sync-report",
    configId: ids.otherSource,
    modelId: ids.otherModel,
    end: "2026-11-07",
  });
});

test("发布指令有多份报告时须选择，只打开预览", async ({ page }) => {
  const { publishes, runs } = await openWorkbench(page, {
    kind: "preview",
    candidates: [ids.report, ids.otherReport].map((id, index) => ({
      id,
      start: "2026-11-02",
      end: "2026-11-08",
      created_at: `2026-11-10T0${index}:00:00Z`,
      published: false,
      was_published: false,
      model: "测试模型",
    })),
  });
  await page.route("**/preview/*", (route) =>
    route.fulfill({ contentType: "text/html", body: "<h1>对应报告预览</h1>" }),
  );
  await typeInstruction(page, "发布这份周报");
  const choices = page.getByRole("region", { name: "选择要预览的报告" });
  await expect(choices.getByRole("link")).toHaveCount(2);
  await expect(page).toHaveURL(/\/admin$/);
  await choices.getByRole("link").last().click();
  await expect(page).toHaveURL(`/preview/${ids.otherReport}`);
  expect(publishes()).toBe(0);
  expect(runs).toHaveLength(0);
});

test("报告唯一匹配时直接打开预览", async ({ page }) => {
  const { publishes } = await openWorkbench(page, {
    kind: "preview",
    candidates: [
      {
        id: ids.report,
        start: "2026-11-02",
        end: "2026-11-08",
        created_at: "2026-11-10T00:00:00Z",
        published: false,
        was_published: false,
        model: "测试模型",
      },
    ],
  });
  await page.route("**/preview/*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<h1>对应报告预览</h1>",
    }),
  );
  await typeInstruction(page, "发布最新周报");
  await expect(page).toHaveURL(`/preview/${ids.report}`);
  expect(publishes()).toBe(0);
});

test("周期含糊时提示补充，模型失败时仍可手动打开确认卡", async ({ page }) => {
  await openWorkbench(page, { kind: "clarify", field: "period" });
  await typeInstruction(page, "生成最近一阵子的报告");
  await expect(
    page.getByText("请补充报告周期", { exact: false }),
  ).toBeVisible();
  await expect(page.getByRole("form", { name: "确认任务" })).toHaveCount(0);
  await page.unrouteAll();
  await openWorkbench(page, "failed");
  await typeInstruction(page, "同步飞书");
  await expect(
    page.getByRole("region", { name: "文字助手" }).getByRole("alert"),
  ).toContainText("暂时无法解析指令");
  await page.getByRole("button", { name: "仅同步飞书" }).click();
  await expect(page.getByRole("form", { name: "确认任务" })).toBeVisible();
});

test("缺少模型或飞书配置时提示对应设置", async ({ page }) => {
  await openWorkbench(page, "failed", "model");
  await expect(page.getByLabel("任务指令")).toBeDisabled();
  await expect(page.getByRole("button", { name: "仅同步飞书" })).toBeEnabled();
  await page.unrouteAll();
  await openWorkbench(
    page,
    { kind: "task", plan: { action: "sync" } },
    "source",
  );
  await typeInstruction(page, "同步飞书");
  await expect(
    page.getByRole("region", { name: "文字助手" }).getByRole("alert"),
  ).toHaveText("请先保存飞书数据源。");
  await expect(page.getByRole("form", { name: "确认任务" })).toHaveCount(0);
});

test("追问保留原意，支持切换模型和确认前修改周期", async ({ page }) => {
  const { interpretations, runs } = await openWorkbench(page, {
    kind: "clarify",
    field: "period",
  });
  await page.getByLabel("指令解析模型").selectOption(ids.otherModel);
  await typeInstruction(page, "生成最近一阵子的周报");
  await expect(page.getByText(/请补充报告周期/)).toBeVisible();
  await page.getByRole("button", { name: "上周", exact: true }).click();
  await expect.poll(() => interpretations.length).toBe(2);
  expect(interpretations[1]).toEqual({
    previous: "生成最近一阵子的周报",
    text: "上周",
    modelId: ids.otherModel,
  });
  expect(runs).toHaveLength(0);
});

test("查询结果带入同一快照，切换设置保留草稿和手动日期", async ({ page }) => {
  const { runs, interpretations } = await openWorkbench(
    page,
    "failed",
    "source",
  );
  await page.route("**/api/admin/instructions/coverage", (route) =>
    route.fulfill({
      json: {
        kind: "coverage",
        data: {
          snapshotId: ids.snapshot,
          extracted: "2026-11-12T00:00:00Z",
          start: "2026-11-02",
          end: "2026-11-08",
          statuses: ["进行中"],
          stats: { filled: 3, total: 4, missing: 1, rate: 75, logCount: 5 },
          missing: [{ owner: "张文", title: "上传本周复盘" }],
        },
      },
    }),
  );
  await page.getByRole("button", { name: "上周", exact: true }).click();
  await expect(page.getByText(/填写率 75%/)).toBeVisible();
  await expect(page.getByText("张文")).toBeVisible();
  await page.getByRole("button", { name: "按此范围生成草稿" }).click();
  const card = page.getByRole("form", { name: "确认任务" });
  await expect(card.getByLabel("输入快照")).toHaveValue(ids.snapshot);
  await expect(card.getByLabel("开始日期（上海时区）")).toHaveValue(
    "2026-11-02",
  );
  await card.getByLabel("结束日期（含）").fill("2026-11-06");
  await page.getByRole("button", { name: "数据源", exact: true }).click();
  await page.getByRole("button", { name: "任务工作台", exact: true }).click();
  await expect(card.getByLabel("结束日期（含）")).toHaveValue("2026-11-06");
  expect(runs).toHaveLength(0);
  expect(interpretations).toHaveLength(0);
});

test("待审阅和需处理可直接定位早期任务", async ({ page }, testInfo) => {
  await openWorkbench(page, { kind: "inbox", filter: "failed" });
  const jobs = Array.from({ length: 11 }, (_, index) => ({
    id: String(index),
    kind: "report",
    stage:
      index === 10 ? "分析中" : index === 0 ? "系统指令分析 · 2/4" : "完成",
    created_at: "2026-11-12T00:00:00Z",
    status: index === 10 ? "failed" : index === 0 ? "running" : "succeeded",
    error: index === 10 ? "模型响应超时" : undefined,
    saved_batches: index === 10 ? 4 : 0,
    input: { start: "2026-11-02", end: "2026-11-08" },
  }));
  await page.route("**/api/admin/jobs", (route) =>
    route.fulfill({ json: jobs }),
  );
  await page.route("**/api/admin/reports", (route) =>
    route.fulfill({
      json: [
        {
          id: ids.report,
          run: { start: "2026-11-02", end: "2026-11-08" },
          model: "测试模型",
          created_at: "2026-11-12T00:00:00Z",
          stats: { total: 16, filled: 15 },
          review_status: "pending",
          published: false,
        },
      ],
    }),
  );
  await page.reload();
  await expect(page.getByRole("button", { name: /待审阅.*1/ })).toBeVisible();
  for (const width of [1440, 950, 620, 390]) {
    await page.setViewportSize({ width, height: 900 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    if (width === 1440 || width === 390)
      await page.screenshot({
        path: testInfo.outputPath("inbox-" + width + ".png"),
      });
  }
  await typeInstruction(page, "哪些任务失败了");
  await expect(
    page.getByRole("button", { name: "继续生成", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: /待审阅/ }).click();
  await expect(
    page.getByRole("link", { name: "打开报告预览" }),
  ).toHaveAttribute("href", "/preview/" + ids.report);
});

test("进度查询连续悬停一秒显示各自周期，点击直接查询并保留草稿范围", async ({
  page,
}) => {
  const { runs } = await openWorkbench(page, "failed");
  const currentWeek = {
    start: "2026-12-25T07:00:00+08:00",
    end: "2027-01-01T07:00:00+08:00",
  };
  const previousWeek = {
    start: "2026-12-18T07:00:00+08:00",
    end: currentWeek.start,
  };
  await page.route("**/api/admin/instructions/progress-weeks", (route) =>
    route.fulfill({
      json: {
        currentWeek,
        previousWeek,
        now: Date.parse("2026-12-28T10:00:00+08:00"),
      },
    }),
  );
  await page.route("**/api/admin/instructions/coverage", (route) => {
    expect(route.request().postDataJSON()).toEqual({
      progressWeek: "currentWeek",
    });
    return route.fulfill({
      json: {
        kind: "coverage",
        data: {
          ...currentWeek,
          progressWeek: "currentWeek",
          snapshotId: ids.snapshot,
          statuses: ["进行中"],
          extracted: "2026-12-28T00:00:00Z",
          stats: { total: 1, filled: 1, rate: 100, logCount: 1 },
          missing: [],
          reports: [],
        },
      },
    });
  });
  const bar = page
    .locator(".agent-suggestions")
    .filter({ hasText: "进度查询" });
  await expect(bar).toBeVisible();
  const current = bar.getByRole("button", { name: "本周" });
  const previous = bar.getByRole("button", { name: "上周" });
  const tip = page.getByRole("tooltip");
  await page.clock.install({ time: new Date("2026-12-28T00:00:00Z") });
  await page.clock.pauseAt(new Date("2026-12-28T00:00:01Z"));
  await current.hover();
  await page.clock.runFor(999);
  await expect(tip).toHaveCount(0);
  await previous.hover();
  await page.clock.runFor(999);
  await expect(tip).toHaveCount(0);
  await page.clock.runFor(1);
  await expect(tip).toContainText("上个统计周 · 已结束");
  await expect(tip).toContainText("2026-12-18 07:00 至 2026-12-25 07:00");
  await current.hover();
  await expect(tip).toHaveCount(0);
  await page.clock.runFor(1000);
  await expect(tip).toContainText("本统计周 · 进行中");
  await expect(tip).toContainText("2026-12-25 07:00 至 2027-01-01 07:00");
  await expect(tip).toContainText("北京时间，截止时刻归入下一统计周。");
  await page.mouse.move(0, 0);
  await expect(tip).toHaveCount(0);
  await current.click();
  const result = page.getByRole("region", { name: "填报查询结果" });
  await expect(result).toContainText("本统计周 · 进行中");
  await expect(result).toContainText("2026-12-25 07:00（含）");
  await expect(result).toContainText("2027-01-01 07:00（不含）");
  await expect(result).not.toContainText("含首尾日期");
  await result.getByRole("button", { name: "按此范围生成草稿" }).click();
  const form = page.getByRole("form", { name: "确认任务" });
  await expect(form).toContainText("2027-01-01 07:00（不含）");
  await expect(form.locator('input[type="date"]')).toHaveCount(0);
  await form.getByRole("button", { name: "确认执行" }).click();
  await expect.poll(() => runs.length).toBe(1);
  expect(runs[0]).toMatchObject({
    ...currentWeek,
    progressWeek: "currentWeek",
    mode: "report",
    snapshotId: ids.snapshot,
    statuses: ["进行中"],
  });
});

test("停留到截止点时，提示和上周查询切换至刚结束的实际周期", async ({
  page,
}) => {
  await openWorkbench(page, "failed");
  const currentWeek = {
    start: "2027-01-01T07:00:00+08:00",
    end: "2027-01-04T09:00:00+08:00",
  };
  const previousWeek = {
    start: "2026-12-25T07:00:00+08:00",
    end: currentWeek.start,
  };
  const nextWeek = { start: currentWeek.end, end: "2027-01-11T09:00:00+08:00" };
  let closed = false;
  await page.route("**/api/admin/instructions/progress-weeks", (route) =>
    route.fulfill({
      json: closed
        ? {
            previousWeek: currentWeek,
            currentWeek: nextWeek,
            now: Date.parse(currentWeek.end),
          }
        : {
            previousWeek,
            currentWeek,
            now: Date.parse(currentWeek.end) - 2000,
          },
    }),
  );
  await page.route("**/api/admin/instructions/coverage", (route) => {
    expect(route.request().postDataJSON()).toEqual({
      progressWeek: "previousWeek",
    });
    return route.fulfill({
      json: {
        kind: "coverage",
        data: {
          ...(closed ? currentWeek : previousWeek),
          progressWeek: "previousWeek",
          snapshotId: ids.snapshot,
          statuses: ["进行中"],
          extracted: "2027-01-04T00:00:00Z",
          refreshInMs: closed ? 604800000 : 2000,
          stats: { total: 1, filled: 1, rate: 100, logCount: 1 },
          missing: [],
          reports: [],
        },
      },
    });
  });
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"));
  const button = page.getByRole("button", { name: "上周", exact: true });
  await button.click();
  const result = page.getByRole("region", { name: "填报查询结果" });
  await expect(result).toContainText("2026-12-25 07:00（含）");
  await page.mouse.move(0, 0);
  await button.hover();
  await page.clock.runFor(1000);
  const tip = page.getByRole("tooltip");
  await expect(tip).toContainText("2026-12-25 07:00 至 2027-01-01 07:00");
  closed = true;
  await page.clock.runFor(2000);
  await expect(result).toContainText("2027-01-04 09:00（不含）");
  await expect(tip).toContainText("2027-01-01 07:00 至 2027-01-04 09:00");
});

test("进度查询使用当前快照，周五留档显示精确时刻并只允许定位指定复核版本", async ({
  page,
}) => {
  const { runs, publishes } = await openWorkbench(page, "failed");
  const oldId = "10000000-0000-4000-8000-000000000010";
  const weekId = "10000000-0000-4000-8000-000000000011";
  const capture = {
    id: oldId,
    statuses: ["进行中"],
    created_at: "2026-12-10T23:05:00Z",
    purpose: "friday",
    weeks: [
      {
        id: weekId,
        kind: "regular",
        statuses: ["进行中"],
        cutoffDate: "2026-12-11",
      },
    ],
  };
  await page.route("**/api/admin/snapshots", (route) =>
    route.fulfill({
      json: [
        { ...capture, id: ids.snapshot, purpose: "daily", weeks: [] },
        capture,
      ],
    }),
  );
  await page.route("**/api/admin/reports", (route) =>
    route.fulfill({
      json: [
        {
          id: ids.otherReport,
          published: true,
          review_status: "current",
          run: {
            weekVersionId: weekId,
            start: "2026-12-04T07:00:00+08:00",
            end: "2026-12-11T07:00:00+08:00",
          },
          stats: { filled: 2, total: 3, rate: 66.7 },
        },
      ],
    }),
  );
  const requests: unknown[] = [];
  await page.route("**/api/admin/instructions/coverage", (route) => {
    const body = route.request().postDataJSON();
    requests.push(body);
    const weekly = !!body.weekVersionId;
    return route.fulfill({
      json: {
        kind: "coverage",
        data: {
          ...body,
          snapshotId: oldId,
          extracted: capture.created_at,
          statuses: ["进行中"],
          purpose: "friday",
          start: weekly ? "2026-12-04T07:00:00+08:00" : "2026-12-05",
          end: weekly ? "2026-12-11T07:00:00+08:00" : "2026-12-11",
          stats: weekly
            ? { filled: 2, total: 3, missing: 1, rate: 66.7, logCount: 3 }
            : { filled: 3, total: 3, missing: 0, rate: 100, logCount: 4 },
          missing: weekly ? [{ title: "结果 C", owner: "" }] : [],
          reports: weekly
            ? [
                { id: ids.report, review_status: "pending" },
                { id: ids.otherReport, review_status: "current" },
              ]
            : [],
        },
      },
    });
  });
  await page.setViewportSize({ width: 390, height: 880 });
  await page.reload();
  await expect(page.locator(".published-summary a")).toContainText(
    "2026-12-11 07:00（不含）",
  );
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);

  const assistant = page.getByRole("region", { name: "文字助手" });
  await expect(assistant.getByLabel("查询快照")).toHaveCount(0);
  await assistant.getByRole("button", { name: "近七天" }).click();
  const result = assistant.getByRole("region", { name: "填报查询结果" });
  await expect(result).toContainText("按日试算");
  await expect(result).toContainText("4 条独立日志");
  await assistant.getByLabel("周五留档").selectOption(weekId);
  await assistant.getByRole("button", { name: "查留档" }).click();
  await expect(result).toContainText("2026-12-04 07:00（含）");
  await expect(result).toContainText("2026-12-11 07:00（不含）");
  await expect(result).toContainText("66.7%");
  await expect(
    result.getByRole("button", { name: "按此范围生成草稿" }),
  ).toHaveCount(0);
  await expect(result.getByRole("link", { name: /待复核/ })).toHaveAttribute(
    "href",
    "/preview/" + ids.report,
  );
  await expect(
    result.getByRole("link", { name: /当前已发布/ }),
  ).toHaveAttribute("href", "/preview/" + ids.otherReport);
  await page.setViewportSize({ width: 390, height: 840 });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  expect(requests).toEqual([
    { period: "last7days" },
    { weekVersionId: weekId },
  ]);
  expect(runs).toHaveLength(0);
  expect(publishes()).toBe(0);
});
