import { test, expect, type Page } from "./login";
import { scheduledSource } from "../scheduled-feishu";

const sourceKey = "feishu:" + "a".repeat(64);
const source = {
  id: "source-v3",
  name: "项目组",
  version: 3,
  data: scheduledSource,
};
const model = { id: "model-v2", name: "周报模型测试", version: 2, data: {} };
const instruction = { id: "instruction-v5", version: 5, data: {} };
const baseVersion = "weekly:version-1";
const start = "2027-01-01T07:00:00+08:00";
const monday = "2027-01-04T09:00:00+08:00";
const later = "2027-01-11T09:00:00+08:00";
const rule = {
  ruleNumber: 1,
  ruleVersion: baseVersion,
  weekday: 5,
  time: "07:00",
  effectiveAt: "2026-12-25T07:00:00+08:00",
  firstCutoff: start,
  statuses: ["进行中"],
  durationMinutes: 10080,
  transition: false,
};
const active = {
  ...rule,
  ruleNumber: 2,
  ruleVersion: "weekly:version-2",
  weekday: 1,
  time: "09:00",
  effectiveAt: start,
  firstCutoff: monday,
  durationMinutes: 4440,
  transition: true,
};
const period = (from: string, to: string, transition = false) => ({
  ...active,
  start: from,
  end: to,
  cutoffDate: to.slice(0, 10),
  transition,
  durationMinutes: transition ? 4440 : 10080,
});
const current = period(monday, later);
const configs = {
  sourceKey,
  latest: active,
  baseVersion: active.ruleVersion,
  current,
  history: [],
};
const tasks = {
  sourceKey,
  configured: true,
  current,
  daily: { enabled: false, time: "00:00", configId: null, nextRunAt: null },
  weekly: { enabled: true, configId: source.id, nextRunAt: later },
  ai: { enabled: true },
  model: null,
  runs: [],
  executions: [],
  history: [],
};
const actor = {
  actorId: "admin-id",
  actorName: "袁青",
  at: "2026-12-26T08:35:20Z",
};
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });

async function open(page: Page) {
  for (const [path, json] of Object.entries({
    "data-source": source,
    models: [model],
    "system-instruction": { current: instruction },
    snapshots: [
      { id: "snapshot", created_at: start, statuses: ["进行中", "待验收"] },
    ],
  }))
    await page.route("**/api/admin/" + path, (route) =>
      route.fulfill({ json }),
    );
  await page.goto("/admin");
  await button(page, "同步记录").press("Enter");
}

test("首次启用先预览首期，切换后不再展示旧调度，保留日报设置", async ({
  page,
}) => {
  let enabled = false;
  const changes: unknown[] = [];
  await page.route("**/api/admin/week-rules", (route) => {
    if (route.request().method() === "POST") {
      enabled = true;
      changes.push(route.request().postDataJSON());
      return route.fulfill({ json: { changed: true, rule: active } });
    }
    return route.fulfill({
      json: enabled
        ? configs
        : {
            sourceKey,
            latest: null,
            baseVersion: null,
            current: null,
            history: [],
          },
    });
  });
  await page.route("**/api/admin/week-rules/preview", (route) =>
    route.fulfill({
      json: {
        changed: true,
        current: null,
        effectiveAt: monday,
        defaultCutoff: later,
        candidates: [
          { firstCutoff: later, durationMinutes: 10080, transition: false },
        ],
      },
    }),
  );
  await page.route("**/api/admin/week-tasks", (route) =>
    route.fulfill({ json: tasks }),
  );
  await open(page);
  await expect(button(page, "启用周五采集")).toBeVisible();
  await page.getByLabel("截止星期").selectOption("1");
  await page.getByLabel("截止时间").fill("09:00");
  await page.getByLabel("进行中", { exact: true }).uncheck();
  await expect(button(page, "预览统计期")).toBeDisabled();
  await page.getByLabel("待验收").check();
  await button(page, "预览统计期").press("Enter");
  await expect(
    page.getByText("2027-01-04 09:00", { exact: false }).first(),
  ).toBeVisible();
  await expect(
    page.getByRole("radio", { name: /2027-01-11 09:00.*7 天/ }),
  ).toBeChecked();
  await page.getByLabel("全部状态").check();
  await expect(button(page, "确认启用统计周")).toHaveCount(0);
  await button(page, "预览统计期").click();
  await button(page, "确认启用统计周").click();
  await expect(button(page, "停用周采集")).toBeVisible();
  expect(changes).toEqual([
    {
      sourceKey,
      baseVersion: null,
      weekday: 1,
      time: "09:00",
      statuses: "all",
      effectiveAt: monday,
      firstCutoff: later,
    },
  ]);
  await expect(page.getByRole("main")).not.toContainText("周五");
  await button(page, "报告管理").click();
  await page.getByText("定时生成草稿", { exact: true }).click();
  await expect(page.locator(".report-schedule")).not.toContainText("周五");
});

test("服务端决定过渡期，排除不足一天，冲突后重新预览并核查变更历史", async ({
  page,
}) => {
  const old = {
    ...configs,
    latest: rule,
    baseVersion,
    current: {
      ...current,
      ...rule,
      start: rule.effectiveAt,
      end: start,
      cutoffDate: start.slice(0, 10),
    },
  };
  const saves: unknown[] = [];
  await page.route("**/api/admin/week-rules", (route) => {
    if (route.request().method() === "POST") {
      saves.push(route.request().postDataJSON());
      return saves.length === 1
        ? route.fulfill({
            status: 409,
            json: { error: "当前统计期已变更，请重新预览" },
          })
        : route.fulfill({ json: { changed: true, rule: active } });
    }
    return route.fulfill({
      json:
        saves.length < 2
          ? old
          : {
              ...configs,
              history: [{ ...actor, before: rule, after: active }],
            },
    });
  });
  await page.route("**/api/admin/week-tasks", (route) =>
    route.fulfill({ json: { ...tasks, current: old.current } }),
  );
  await page.route("**/api/admin/week-rules/preview", (route) => {
    const { weekday, time } = route.request().postDataJSON();
    const candidates =
      weekday === 1
        ? [
            { firstCutoff: monday, durationMinutes: 4440, transition: true },
            { firstCutoff: later, durationMinutes: 14520, transition: true },
          ]
        : [
            {
              firstCutoff: "2027-01-08T07:05:00+08:00",
              durationMinutes: 10085,
              transition: true,
            },
          ];
    return route.fulfill({
      json: {
        changed: time !== "07:00",
        current: old.current,
        effectiveAt: start,
        candidates,
        defaultCutoff: candidates.at(-1)!.firstCutoff,
      },
    });
  });
  await open(page);
  await button(page, "统计周设置").click();
  await button(page, "预览统计期").click();
  await expect(page.getByText(/设置未变/)).toBeVisible();
  await expect(button(page, "保存规则变更")).toHaveCount(0);
  await page.getByLabel("截止时间").fill("07:05");
  await button(page, "预览统计期").click();
  await expect(page.getByRole("radio")).toHaveCount(1);
  await expect(page.getByRole("radio", { name: /7 天 5 分钟/ })).toBeChecked();
  await expect(page.getByText(/不足 24 小时/)).toBeVisible();
  for (let i = 0; i < 2; i++) {
    await page.getByLabel("截止星期").selectOption("1");
    await page.getByLabel("截止时间").fill("09:00");
    await button(page, "预览统计期").click();
    await expect(
      page.getByRole("radio", { name: /10 天 2 小时/ }),
    ).toBeChecked();
    await page.getByRole("radio", { name: /3 天 2 小时/ }).press("Space");
    await button(page, "保存规则变更").click();
    if (!i) {
      await expect(page.getByRole("main").getByRole("alert")).toContainText(
        "重新预览",
      );
      await expect(button(page, "保存规则变更")).toHaveCount(0);
    }
  }
  await button(page, "统计周设置").click();
  await page.getByText(/规则变更历史/).click();
  await expect(page.getByText(/袁青/)).toBeVisible();
  await expect(page.getByText(/2026-12-26 16:35:20/)).toBeVisible();
  expect(saves).toEqual(
    Array(2).fill({
      sourceKey,
      baseVersion,
      weekday: 1,
      time: "09:00",
      statuses: ["进行中"],
      effectiveAt: start,
      firstCutoff: monday,
    }),
  );
});

const narrow = async (page: Page) => {
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  expect(
    await page
      .locator(".week-management")
      .evaluate((el) => el.scrollWidth <= el.clientWidth),
  ).toBe(true);
};

test("任务按实际计划独立启停，保留编辑，立即同步、绑定模型与手动出稿可追溯", async ({
  page,
}, info) => {
  const plan = structuredClone(tasks);
  const posts: unknown[] = [];
  let bound = false;
  await page.route("**/api/admin/week-rules", (route) =>
    route.fulfill({ json: configs }),
  );
  await page.route("**/api/admin/friday-report-settings", (route) => {
    posts.push(route.request().postDataJSON());
    bound = true;
    return route.fulfill({ json: { ok: true } });
  });
  await page.route("**/api/admin/week-tasks", (route) => {
    if (route.request().method() === "POST") {
      const data = route.request().postDataJSON();
      posts.push(data);
      if (data.task === "daily")
        Object.assign(plan.daily, {
          enabled: data.enabled,
          time: data.time,
          configId: source.id,
        });
      if (data.task === "weekly") plan.weekly.enabled = data.enabled;
      if (data.task === "ai") plan.ai.enabled = data.enabled;
    }
    return route.fulfill({
      json: {
        ...plan,
        model: bound
          ? {
              modelId: model.id,
              workflowId: instruction.id,
              modelName: model.name,
              modelVersion: model.version,
              instructionVersion: instruction.version,
            }
          : null,
        runs: [
          {
            id: "collected",
            task: "weekly",
            period: period(start, monday, true),
            scheduledAt: monday,
            status: "succeeded",
            jobId: "shared",
            timing: "regular",
            kind: "regular",
            draftStatus: "pending",
            weekVersionId: "basis",
            stats: { filled: 2, total: 3, rate: 66.7 },
          },
        ],
        history: [
          { ...actor, action: "task-settings", before: tasks, after: plan },
        ],
        executions: [
          {
            id: "shared",
            kind: "sync",
            runId: "collected",
            dailyRunId: "day-slot",
            createdAt: monday,
            status: "succeeded",
            stage: "完成",
          },
        ],
      },
    });
  });
  await page.route("**/api/admin/week-tasks/run", (route) => {
    posts.push(route.request().postDataJSON());
    return route.fulfill({
      status: 202,
      json: { runId: "accepted", jobId: null },
    });
  });
  await open(page);
  const daily = page.getByLabel("每日同步时间");
  await expect(page.getByRole("region", { name: "周采集" })).toContainText(
    "2027-01-11 09:00",
  );
  await expect(button(page, "生成周日志")).toBeDisabled();
  await daily.fill("09:05");
  await button(page, "刷新统计周").click();
  await expect(daily).toHaveValue("09:05");
  await button(page, "启用每日同步").click();
  await expect(button(page, "停用每日同步")).toBeVisible();
  await daily.fill("09:00");
  await button(page, "保存同步时间").click();
  await button(page, "立即同步").click();
  await button(page, "停用周采集").click();
  await button(page, "启用周采集").click();
  await button(page, "停用自动出稿").click();
  await page.getByLabel("周报模型").selectOption(model.id);
  await button(page, "绑定周报配置").click();
  await expect(page.getByText(/已绑定周报模型测试 v2/)).toBeVisible();
  await expect(page.getByText(/2\/3 已填 · 66.7%/)).toBeVisible();
  await button(page, "生成周日志").click();
  await expect(page.getByText(/AI 出稿请求已受理/)).toBeVisible();
  await page.getByText(/执行明细（/).click();
  await expect(page.getByText(/每日同步与周采集合并/)).toBeVisible();
  await page.getByText(/任务操作历史/).click();
  await expect(page.getByText(/袁青/)).toBeVisible();
  await expect(page.getByText(/变更后.*每日 09:00/)).toBeVisible();
  expect(posts).toEqual([
    {
      sourceKey,
      task: "daily",
      enabled: true,
      time: "09:05",
      configId: source.id,
    },
    { sourceKey, task: "daily", enabled: true, time: "09:00" },
    { sourceKey, task: "daily" },
    { sourceKey, task: "weekly", enabled: false },
    { sourceKey, task: "weekly", enabled: true },
    { sourceKey, task: "ai", enabled: false },
    { modelId: model.id, workflowId: instruction.id },
    { sourceKey, task: "ai", cutoffDate: "2027-01-04" },
  ]);
  await page.screenshot({ path: info.outputPath("tasks.png"), fullPage: true });
  await narrow(page);
  await page.screenshot({
    path: info.outputPath("tasks-mobile.png"),
    fullPage: true,
  });
});

test("按期补采或补证，拒绝已发布和已冻结的操作，采集与出稿失败分别重试", async ({
  page,
}) => {
  const posts: unknown[] = [];
  const weekly = {
    task: "weekly",
    scheduledAt: monday,
    period: period(start, monday, true),
  };
  const draft = {
    id: "draft",
    kind: "report",
    created_at: monday,
    status: "failed",
    error: "模型调用失败",
    input: { weekVersionId: "v", scheduledAt: monday },
  };
  await page.route("**/api/admin/jobs", (route) =>
    route.fulfill({ json: [draft] }),
  );
  await page.route("**/api/admin/week-rules", (route) =>
    route.fulfill({ json: configs }),
  );
  await page.route("**/api/admin/week-tasks", (route) =>
    route.fulfill({
      json: {
        ...tasks,
        runs: [
          { ...weekly, id: null, status: "missed", missedReason: "disabled" },
          {
            ...weekly,
            id: "missed",
            period: period(
              "2026-12-21T09:00:00+08:00",
              "2026-12-28T09:00:00+08:00",
            ),
            status: "missed",
            missedReason: "limit",
          },
          {
            ...weekly,
            id: "failed",
            jobId: "capture",
            period: period(
              "2026-12-14T09:00:00+08:00",
              "2026-12-21T09:00:00+08:00",
            ),
            status: "failed",
            error: "网络中断",
          },
          {
            ...weekly,
            id: "ready",
            jobId: "collected",
            period: period(
              "2026-12-07T09:00:00+08:00",
              "2026-12-14T09:00:00+08:00",
            ),
            status: "succeeded",
            draftStatus: "failed",
            draftJobId: draft.id,
            draftError: draft.error,
            weekVersionId: "v",
            stats: { filled: 0, total: 0, rate: null },
          },
          {
            ...weekly,
            id: "gap",
            jobId: "late",
            period: period(
              "2026-11-30T09:00:00+08:00",
              "2026-12-07T09:00:00+08:00",
            ),
            status: "succeeded",
            timing: "delayed",
            kind: "gap",
            weekVersionId: "g",
            gaps: [{ reason: "缺少截止前观测" }],
            readStartedAt: "2026-12-07T03:00:15Z",
            observedAt: "2026-12-07T03:01:00Z",
          },
          {
            ...weekly,
            id: "published",
            period: period(
              "2026-11-23T09:00:00+08:00",
              "2026-11-30T09:00:00+08:00",
            ),
            status: "succeeded",
            kind: "gap",
            published: true,
            reportId: "frozen",
            weekVersionId: "published",
          },
        ],
      },
    }),
  );
  await page.route("**/api/admin/week-tasks/*", (route) => {
    posts.push(route.request().postDataJSON());
    return route.fulfill({ status: 202, json: { jobId: "accepted" } });
  });
  await open(page);
  const records = page.getByRole("region", { name: "执行记录" });
  await expect(records.getByRole("button", { name: "补采本期" })).toHaveCount(
    2,
  );
  await expect(records.getByRole("button", { name: "补充证据" })).toHaveCount(
    1,
  );
  await expect(records).toContainText("延迟采集");
  await expect(records).toContainText("2026-12-07 11:00:15");
  await expect(records).toContainText("缺少截止前观测");
  await expect(records).toContainText("无应填");
  await expect(records).not.toContainText("0%");
  await button(page, "补充证据").click();
  await page.getByLabel("筛选任务或统计期").selectOption("2026-12-28");
  await expect(records).toContainText("超过自动补采范围");
  await button(page, "补采本期").click();
  await button(page, "失败或中断 2 条").click();
  await expect(records).toContainText("网络中断");
  await button(page, "重试采集").click();
  await button(page, "任务工作台").click();
  await button(page, "查看执行记录").press("Enter");
  await expect(button(page, "重试出稿")).toBeFocused();
  await expect(page.getByLabel("筛选任务或统计期")).toHaveValue("2026-12-14");
  await button(page, "重试出稿").press("Enter");
  await expect
    .poll(() => posts)
    .toEqual([
      { sourceKey, task: "weekly", cutoffDate: "2026-12-07" },
      { sourceKey, task: "weekly", cutoffDate: "2026-12-28" },
      { sourceKey, jobId: "capture" },
      { sourceKey, jobId: "draft" },
    ]);
  await narrow(page);
});

test("读取失败可恢复，长历史可分批查看，重试换任务号仍定位原同步记录", async ({
  page,
}) => {
  const job = {
    id: "first-attempt",
    kind: "sync",
    status: "failed",
    created_at: monday,
    input: { purpose: "daily", scheduledAt: monday },
    error: "同步超时",
  };
  const runs = Array.from({ length: 20 }, (_, i) => ({
    task: "daily",
    id: "day-" + i,
    scheduledAt: new Date(Date.parse(monday) - i * 86400000).toISOString(),
    status: "succeeded",
    jobId: "job-" + i,
  }));
  const target = runs.at(-1)!;
  Object.assign(target, { status: job.status, jobId: job.id });
  let offline = true;
  await page.route("**/api/admin/week-rules", (route) =>
    route.fulfill({ json: configs }),
  );
  await page.route("**/api/admin/jobs", (route) =>
    route.fulfill({ json: [job] }),
  );
  await page.route("**/api/admin/week-tasks", (route) =>
    offline
      ? route.fulfill({ status: 503, json: { error: "任务暂不可用" } })
      : route.fulfill({ json: { ...tasks, runs } }),
  );
  await page.route("**/api/admin/week-tasks/retry", (route) => {
    expect(route.request().postDataJSON()).toEqual({
      sourceKey,
      jobId: job.id,
    });
    Object.assign(target, { status: "queued", jobId: "replacement" });
    return route.fulfill({
      status: 202,
      json: { runId: target.id, jobId: target.jobId },
    });
  });
  await open(page);
  await expect(page.getByText("任务暂不可用")).toBeVisible();
  offline = false;
  await button(page, "刷新统计周").click();
  const records = page.getByRole("region", { name: "执行记录" });
  await expect(records.locator("article")).toHaveCount(8);
  await records.getByRole("button", { name: /显示更多/ }).click();
  await expect(records.locator("article")).toHaveCount(runs.length);
  await button(page, "任务工作台").click();
  await button(page, "查看同步记录").press("Enter");
  await expect(button(page, "重试同步")).toBeFocused();
  await button(page, "重试同步").press("Enter");
  await expect(records.locator("article")).toContainText("排队中");
  await expect(page.getByLabel("筛选任务或统计期")).toHaveValue(target.id);
});

test("补填跨期须明确归属，否定、逾期和无目标保持待核实，审计保留前后值", async ({
  page,
}, info) => {
  const target1 = period(start, monday, true);
  const candidate = {
    recordId: "new-log",
    businessDate: "2027-01-04",
    createdAt: "2027-01-12T01:00:00Z",
    periodStart: later,
    reviewBy: "2027-01-18T09:00:00+08:00",
    observedAt: "2027-01-13T09:00:00Z",
    snapshotId: "snapshot",
    body: "完成接口联调",
    author: "陆安",
    krIds: ["KR-19"],
    targets: [target1, current],
    canReview: true,
  };
  const posts: unknown[] = [];
  await page.route("**/api/admin/week-rules", (route) =>
    route.fulfill({ json: configs }),
  );
  await page.route("**/api/admin/week-tasks", (route) =>
    route.fulfill({ json: tasks }),
  );
  await page.route("**/api/admin/week-supplements", (route) => {
    if (route.request().method() === "POST")
      posts.push(route.request().postDataJSON());
    const reviewed = { canReview: false, reviewedAt: "2027-01-15T03:00:00Z" };
    return route.fulfill({
      json: {
        sourceKey,
        items: [
          {
            ...candidate,
            ...(posts.length
              ? {
                  ...reviewed,
                  decision: "confirm",
                  targetCutoffDate: target1.cutoffDate,
                }
              : {}),
          },
          {
            ...candidate,
            recordId: "reject",
            targets: [target1],
            ...(posts.length > 1 ? { ...reviewed, decision: "reject" } : {}),
          },
          { ...candidate, recordId: "unknown", targets: [] },
          { ...candidate, recordId: "late", canReview: false, expired: true },
        ],
        history: posts.length
          ? [
              {
                ...actor,
                before: { recordId: candidate.recordId, decision: null },
                after: {
                  recordId: candidate.recordId,
                  decision: "confirm",
                  target: target1,
                },
              },
            ]
          : [],
      },
    });
  });
  await open(page);
  await button(page, "补填复核").press("Enter");
  const log = page.locator("article").filter({ hasText: "new-log" });
  const confirm = log.getByRole("button", { name: "确认补填" });
  await expect(confirm).toBeDisabled();
  await expect(log).toContainText("KR-19");
  await log.getByRole("radio", { name: /3 天 2 小时/ }).press("Space");
  await button(page, "刷新统计周").click();
  await expect(confirm).toBeEnabled();
  await narrow(page);
  await page.screenshot({
    path: info.outputPath("review-mobile.png"),
    fullPage: true,
  });
  await confirm.click();
  await expect(page.getByText(/已确认补填，冻结填写率保持不变/)).toBeVisible();
  await page
    .locator("article")
    .filter({ hasText: "日志 reject" })
    .getByRole("button", { name: "不属于补填" })
    .click();
  await expect(page.getByText(/暂无待复核的补填记录/)).toBeVisible();
  await page.getByText(/已复核与待核实记录/).click();
  await expect(page.getByText(/无对应历史统计期/)).toBeVisible();
  await expect(page.getByText(/待核实 · 已否定补填/)).toBeVisible();
  await expect(page.getByText(/待核实 · 已逾期/)).toBeVisible();
  await expect(button(page, "确认补填")).toHaveCount(0);
  await page.getByText(/补填复核历史/).click();
  await expect(page.getByText(/变更后.*已确认补填.*过渡期/)).toBeVisible();
  expect(posts).toEqual([
    {
      sourceKey,
      recordId: "new-log",
      decision: "confirm",
      targetCutoffDate: "2027-01-04",
    },
    { sourceKey, recordId: "reject", decision: "reject" },
  ]);
});

test.describe("成员", () => {
  test.use({ account: "member-a" });
  test("不能打开后台、读取或提交统计周操作", async ({ page, baseURL }) => {
    expect((await page.goto("/admin"))!.status()).toBe(403);
    await expect(page.locator(".week-management")).toHaveCount(0);
    await page.goto("/dashboard?view=canvas");
    await expect(page.locator('a[href="/admin"]')).toHaveCount(0);
    for (const key of ["week-rules", "week-tasks", "week-supplements"])
      expect((await page.request.get("/api/admin/" + key)).status()).toBe(403);
    for (const key of [
      "week-rules/preview",
      "week-rules",
      "week-tasks",
      "week-tasks/run",
      "week-tasks/retry",
      "week-supplements",
      "friday-report-settings",
    ])
      expect(
        (
          await page.request.post("/api/admin/" + key, {
            headers: { origin: new URL(baseURL!).origin },
            data: { sourceKey },
          })
        ).status(),
      ).toBe(403);
  });
});
