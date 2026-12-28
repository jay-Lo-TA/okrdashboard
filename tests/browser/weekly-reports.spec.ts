import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "./login";
import { reportPage } from "../../lib/report-page";
import { weekReportPath, weekSourcePath } from "../../public/report-format.js";

const sourceKey = "feishu:" + "e".repeat(64);
const start = "2026-12-18T07:00:00+08:00";
const end = "2026-12-21T09:00:00+08:00";
const transition = {
  cutoffDate: "2026-12-21",
  start,
  end,
  bounds: "[)",
  ruleNumber: 2,
  ruleVersion: "weekly-v2",
  statuses: ["进行中"],
  transition: true,
  durationMinutes: 4440,
  timing: "delayed",
  readStartedAt: "2026-12-21T11:15:00+08:00",
  observedAt: "2026-12-21T11:32:00+08:00",
  publishedAt: "2026-12-22T07:45:00+08:00",
  changeReason: "口径或周期长度不同，不可直接比较",
  stats: { total: 3, filled: 2, missing: 1, logCount: 3, rate: 66.7 },
  rateLabel: "66.7%",
  gaps: [],
  status: "published",
  reportId: randomUUID(),
  weekVersionId: randomUUID(),
  supplementCount: 1,
  unverifiedCount: 2,
};
const gap = {
  ...transition,
  cutoffDate: "2026-12-28",
  start: end,
  end: "2026-12-28T09:00:00+08:00",
  reportId: randomUUID(),
  weekVersionId: randomUUID(),
  stats: null,
  rateLabel: "数据不足",
  transition: false,
  durationMinutes: 10080,
  gaps: [
    { reason: "缺少截止前观测" },
    { reason: "日志创建时间缺失", logId: "log-33" },
  ],
};
const supplements = {
  confirmed: [
    {
      recordId: "log-new",
      krIds: ["B"],
      author: "王旭",
      businessDate: "2026-12-19",
      body: "补交验收记录 <img src=x>",
      confirmedAt: "2026-12-30T07:30:00+08:00",
    },
  ],
  unverifiedCount: 2,
};
const listUrl = "/dashboard?view=report&section=weekly";
const button = (p: Page, name: string) =>
  p.getByRole("button", { name, exact: true });
const initialFocus = () => ({
  missing: [],
  risks: [],
  resources: [],
  changes: [],
});
const signals = {
  delay: "未提及",
  resources: "未提及",
  conflict: "未提及",
  risk: "未提及",
};
type Week = Omit<typeof transition, "stats" | "gaps"> & {
  stats:
    (Omit<typeof transition.stats, "rate"> & { rate: number | null }) | null;
  gaps: { reason: string; logId?: string }[];
};
function publication(week: Week, updated = false) {
  const node = (id: string) => ({
    id,
    title: "进度 " + id,
    owner: "王旭",
    dept: "研发",
  });
  const captureSnapshotId = randomUUID();
  const beforeSnapshotId = randomUUID();
  const entries = (
    week.stats?.filled ? (updated ? ["A", "B", "C"] : ["A", "C"]) : []
  ).map((id) => ({
    node: node(id),
    analysis: {
      krId: id,
      summary: id === "C" ? "正文为空，无法分析进展。" : id + " 人工摘要",
      signals,
      evidenceIds: id === "C" ? [] : ["log-" + id],
    },
    logs: [
      {
        recordId: "log-" + id,
        krIds: [id],
        snapshotId: beforeSnapshotId,
        creationSnapshotId: beforeSnapshotId,
        createdAt: "2026-12-19T15:20:00+08:00",
        date: "2026-12-19",
        author: "王旭",
        body:
          id === "C" ? " " : id + " " + (updated ? "更新后正文" : "最初正文"),
      },
    ],
  }));
  const data = {
    run: { ...week, ...(updated && { contentSnapshotId: randomUUID() }) },
    stats: week.stats,
    gaps: week.gaps,
    model: "验收模型",
    instructionVersion: 4,
    generatedAt: week.publishedAt,
    ...(updated && { editedAt: week.publishedAt }),
    missing: week.stats?.missing ? [node("B")] : [],
    entries,
    owners: [],
    meetingFocus: {
      ...initialFocus(),
      risks: week.stats?.filled
        ? [{ text: "人工核对交付", krIds: ["A"], evidenceIds: ["log-A"] }]
        : [],
    },
  };
  const page = {
    ...reportPage(data as unknown as Parameters<typeof reportPage>[0]),
    publishedAt: week.publishedAt,
    readStartedAt: week.readStartedAt,
    extractedAt: week.observedAt,
    week: {
      ...week,
      status: week.stats ? "complete" : "gap",
      captureSnapshotId,
      beforeSnapshotId,
      observations: [
        {
          snapshotId: captureSnapshotId,
          readStartedAt: week.readStartedAt,
          observedAt: week.observedAt,
        },
      ],
      ...("contentSnapshotId" in data.run && {
        contentSnapshotId: data.run.contentSnapshotId,
      }),
    },
  };
  return {
    week,
    report: { id: week.reportId, data, page },
    supplements,
    hasUpdate: false,
  };
}

async function serve(
  page: Page,
  weeks: Week[],
  sources: ReturnType<typeof publication>[],
  currentReportId: string | null,
) {
  await page.route("**/api/weeks/list", (route) =>
    route.fulfill({
      json: { from: "2026-06-28", to: "2026-12-28", weeks, currentReportId },
    }),
  );
  await page.route("**/api/weeks/source?*", (route) => {
    const p = new URL(route.request().url()).searchParams;
    const source = sources.find(
      ({ week }) =>
        p.size === 3 &&
        week.cutoffDate === p.get("cutoffDate") &&
        week.reportId === p.get("reportId") &&
        week.weekVersionId === p.get("weekVersionId"),
    );
    return route.fulfill(
      source
        ? { json: source }
        : { status: 404, json: { error: "来源不可用" } },
    );
  });
}

test.describe("团队周日志", () => {
  test.use({ account: "member-a" });
  test("按指针阅读正式版，冻结未填与新增正文并存，过渡期、空白和补填各有说明", async ({
    page,
  }) => {
    await serve(
      page,
      [gap, transition],
      [publication(gap), publication(transition, true)],
      transition.reportId,
    );
    await page.goto(listUrl);
    const view = page.locator("#report-view");
    await expect(view).toHaveAttribute("data-report-id", transition.reportId, {
      timeout: 3000,
    });
    await expect(view.locator(".stat .value")).toHaveText([
      "3",
      "2",
      "1",
      "66.7%",
    ]);
    await expect(view.locator("#missing")).toContainText("进度 B");
    await expect(view.locator("#report-kr-B")).toContainText("B 更新后正文");
    await expect(view.locator("#report-kr-C")).toContainText("正文为空");
    for (const s of [
      "过渡期",
      "3 天 2 小时",
      "2026-12-21 09:00",
      "延迟采集",
      "不可直接比较",
      "已确认补填 1",
      "待核实 2",
      "不计入填写率",
      "进度 B",
      "补交验收记录 <img src=x>",
      "2026-12-30 07:30",
    ])
      await expect(view).toContainText(s);
    await expect(view).not.toContainText(
      /周五|首次有效填写|人工校订稿|undefined/,
    );
    await expect(view.locator("img,textarea,.meeting-edit-button")).toHaveCount(
      0,
    );
    const select = page.getByLabel("近六个月周日志");
    await expect(select.locator("option:not([disabled])")).toHaveCount(2);
    await select.selectOption(gap.reportId);
    await expect(view).toHaveAttribute("data-report-id", gap.reportId);
    for (const s of ["数据不足", "缺少截止前观测", "日志创建时间缺失"])
      await expect(view).toContainText(s);
    await expect(view).not.toContainText(/无应填|\d+%|更新后正文/);
    await expect(view.locator(".stats,#missing,progress")).toHaveCount(0);
  });
});

async function previewPage(page: Page, id: string) {
  const { report } = await (
    await page.request.get("/api/reports/current")
  ).json();
  await page.route("**/preview/" + id, async (route) => {
    const preview = await page.request.get("/preview/" + report.id);
    await route.fulfill({
      response: preview,
      body: (await preview.text()).replaceAll(report.id, id),
    });
  });
}
function review(
  week: Week,
  latest: boolean,
  published: string | null = null,
  updated = false,
) {
  const { report } = publication(week, updated);
  return {
    ...report,
    meetingFocus: report.data.meetingFocus,
    was_published: published === report.id,
    review: {
      originalId: report.id,
      latestId: report.id,
      revision: 0,
      status: published === report.id ? "current" : "pending",
      previewToken: "token-" + report.id,
      history: [],
      week: {
        sourceKey,
        latest,
        writable: true,
        weekVersionId: week.weekVersionId,
        reportId: published,
        currentReportId: latest ? published : transition.reportId,
        baseVersion: "17",
      },
    },
  };
}
test("遗漏缺证周可以编辑和首次发布，发布后只读，可显式切换当前周报", async ({
  page,
}) => {
  const first = review(gap, false);
  const next = randomUUID();
  const edited = review({ ...gap, reportId: next }, false);
  const focus = {
    text: "下次例会补齐证据",
    manual: true,
    krIds: [],
    evidenceIds: [],
  };
  const saved = {
    ...edited,
    meetingFocus: { ...edited.meetingFocus, risks: [focus] },
    page: {
      ...edited.page,
      focus: { ...edited.page.focus, risks: [{ ...focus, refs: [] }] },
    },
  };
  let published = false;
  let selected = false;
  const posts: unknown[] = [];
  await previewPage(page, first.id);
  await page.route("**/api/admin/reports/**", (route) => {
    const req = route.request();
    if (req.method() === "POST") {
      posts.push(req.postDataJSON());
      published = req.url().endsWith("/publish");
      return route.fulfill({ json: { id: next } });
    }
    return route.fulfill({
      json: req.url().endsWith(first.id)
        ? first
        : published
          ? {
              ...saved,
              was_published: true,
              review: {
                ...saved.review,
                status: selected ? "current" : "history",
                previewToken: null,
                week: {
                  ...saved.review.week,
                  writable: false,
                  reportId: next,
                  currentReportId: selected ? next : transition.reportId,
                },
              },
            }
          : saved,
    });
  });
  await page.route("**/api/admin/week-publications", (route) => {
    const req = route.request();
    if (req.method() === "POST") {
      posts.push(req.postDataJSON());
      selected = true;
    }
    return route.fulfill({
      json: {
        sourceKey,
        currentReportId: selected ? next : transition.reportId,
        baseVersion: selected ? "18" : "17",
      },
    });
  });
  await page.goto("/preview/" + first.id);
  await expect(button(page, "编辑草稿")).toBeVisible({ timeout: 3000 });
  await expect(button(page, "更新本期周报")).toHaveCount(0);
  await button(page, "编辑草稿").press("Enter");
  await button(page, "添加风险预警").press("Enter");
  await page.getByLabel("风险预警 1", { exact: true }).fill("   ");
  await button(page, "保存草稿").click();
  await expect(page.locator(".preview-bar [role=alert]")).toContainText(
    "请填写人工说明",
  );
  await page.getByLabel("风险预警 1", { exact: true }).fill(focus.text);
  await expect(page.locator(".preview-bar [role=alert]")).toBeHidden();
  await button(page, "添加资源需求").click();
  await button(page, "删除资源需求 1").click();
  await button(page, "保存草稿").click();
  await expect(page).toHaveURL("/preview/" + next);
  await expect(page.locator("#report-view")).toContainText(focus.text);
  await button(page, "确认复核并发布").click();
  await expect(button(page, "设为当前周报")).toBeEnabled();
  await expect(button(page, "修订报告")).toHaveCount(0);
  await expect(page.locator(".preview-bar")).toContainText("只读");
  await button(page, "设为当前周报").click();
  await expect(button(page, "当前已发布")).toBeDisabled();
  expect(posts).toEqual([
    {
      baseId: first.id,
      previewToken: first.review.previewToken,
      entries: [],
      meetingFocus: { risks: [focus.text] },
    },
    { baseId: next, previewToken: edited.review.previewToken, confirmed: true },
    { sourceKey, reportId: next, baseVersion: "17" },
  ]);
});

async function enabled(page: Page, legacyCurrent = false) {
  const { renderDashboard } = await import("../../lib/render");
  const account = await (await page.request.get("/api/session")).json();
  const html = await renderDashboard(
    null,
    null,
    undefined,
    "",
    false,
    false,
    account,
    undefined,
    undefined,
    { legacyCurrent },
  );
  await page.route("**/dashboard?*", (route) =>
    route.fulfill({ contentType: "text/html", body: html }),
  );
}
async function noOverflow(page: Page) {
  const panels = page.locator(
    "html,.app-hero,.preview-bar,#report-view,#week-publications,.week-wrap,.review-actions,.report-row",
  );
  expect(
    await panels.evaluateAll((els) =>
      els
        .filter((el) => el.scrollWidth > el.clientWidth)
        .map((el) => el.id || el.className || el.tagName),
    ),
  ).toEqual([]);
}
test("启用后默认周指针，键盘切换关系图、空日报、读取失败及重试", async ({
  page,
}, info) => {
  await enabled(page);
  await serve(
    page,
    [transition],
    [publication(transition)],
    transition.reportId,
  );
  let fail = false;
  await page.route("**/api/reports/current", (route) =>
    route.fulfill(
      fail ? { status: 503, json: {} } : { json: { report: null } },
    ),
  );
  await page.goto("/dashboard?view=report");
  const view = page.locator("#report-view");
  await expect(view).toHaveAttribute("data-report-id", transition.reportId);
  await expect(view.locator(".meeting-edit-button")).toHaveCount(0);
  for (const width of [320, 360, 390, 680, 720, 1440]) {
    await page.setViewportSize({ width, height: 840 });
    await noOverflow(page);
    if (width === 320 || width === 1440)
      await page.screenshot({
        path: info.outputPath("team-" + width + ".png"),
      });
  }
  await page.locator("#canvas-tab").press("Enter");
  await expect(page.locator("#week-publications")).toBeHidden();
  await page.locator("#canvas-tab").press("ArrowRight");
  await expect(view).toHaveAttribute("data-report-id", transition.reportId);
  await button(page, "按日报告").press("Enter");
  await expect(view).toContainText("暂无已发布报告");
  await button(page, "周日志").press("Enter");
  await expect(view).toHaveAttribute("data-report-id", transition.reportId);
  fail = true;
  await button(page, "按日报告").press("Enter");
  await expect(
    page.getByRole("status").filter({ hasText: "暂时无法读取报告" }),
  ).toBeVisible();
  fail = false;
  await button(page, "重试").press("Enter");
  await expect(view).toContainText("暂无已发布报告");
  await page.goBack();
  await expect(view).toHaveAttribute("data-report-id", transition.reportId);
});

test("最近一期按预览令牌增量更新，重放、无变化、失败重试和 AI 建议按字段保留", async ({
  page,
}, info) => {
  const first = review(transition, true, transition.reportId);
  const next = review(
    { ...transition, reportId: randomUUID() },
    true,
    first.id,
    true,
  );
  const suggestion = {
    ...next.data.entries[0].analysis,
    summary: "AI 新建议",
    signals: { ...signals, risk: "请补充验收排期" },
  };
  const update = {
    baseId: first.id,
    reportId: next.id,
    changedKrIds: ["A"],
    snapshotId: randomUUID(),
    jobId: randomUUID(),
    suggestions: {
      entries: [suggestion],
      meetingFocus: {
        ...initialFocus(),
        risks: [{ ...next.meetingFocus.risks[0], text: "AI 建议单独核实" }],
      },
    },
  };
  const second = {
    ...next,
    review: {
      ...next.review,
      originalId: first.id,
      revision: 1,
      update,
      history: [
        {
          after_report_id: next.id,
          username: "林一",
          created_at: transition.publishedAt,
          revision_number: 1,
          changes: { update },
        },
      ],
    },
  };
  const ids: string[] = [];
  let preview = first.id,
    attempt = 0;
  let changes: unknown;
  await previewPage(page, first.id);
  await page.route("**/api/admin/reports/**", (route) => {
    const req = route.request();
    if (req.url().endsWith("/update")) {
      const { baseId, previewToken, requestId } = req.postDataJSON();
      expect([baseId, previewToken]).toEqual([
        first.id,
        first.review.previewToken,
      ]);
      ids.push(requestId);
      if (ids.length === 1) return route.abort();
      return route.fulfill({ status: 202, json: { jobId: requestId } });
    }
    if (req.url().endsWith("/revisions")) {
      changes = req.postDataJSON();
      return route.fulfill({ status: 409, json: { error: "报告已有更新" } });
    }
    return route.fulfill({
      json: req.url().endsWith(first.id) ? first : second,
    });
  });
  await page.route("**/api/admin/jobs/*", (route) => {
    attempt++;
    if (attempt === 2)
      return route.fulfill({
        json: { status: "failed", error: "飞书同步中断。" },
      });
    if (attempt === 3)
      return route.fulfill({
        json: { status: "running", stage: "正在增量分析" },
      });
    preview = attempt === 1 ? first.id : second.id;
    return route.fulfill({
      json: {
        status: "succeeded",
        output: { reportId: preview, unchanged: attempt === 1 },
      },
    });
  });
  await page.route("**/api/admin/week-tasks/retry", (route) => {
    const { jobId } = route.request().postDataJSON();
    expect(route.request().postDataJSON()).toEqual({
      sourceKey,
      jobId: ids.at(-1),
    });
    return route.fulfill({ status: 202, json: { jobId } });
  });
  await page.goto("/preview/" + first.id);
  const bar = page.locator(".preview-bar");
  await button(page, "更新本期周报").click();
  await button(page, "重新提交更新").click();
  await expect(bar).toContainText("没有变化");
  expect(ids[0]).toBe(ids[1]);
  await button(page, "更新本期周报").click();
  await expect(bar).toContainText("飞书同步中断");
  expect(ids[1]).not.toBe(ids[2]);
  await button(page, "重试更新").click();
  await expect(bar).toContainText("正在增量分析");
  await expect(button(page, "修订报告")).toBeDisabled();
  await expect(page).toHaveURL("/preview/" + second.id);
  await expect(bar).toContainText("重新发布前");
  await button(page, "查看修改").click();
  await expect(page.getByRole("dialog")).toContainText("主动更新");
  await page.keyboard.press("Escape");
  await expect(page.locator("#report-kr-A .ai-summary")).toHaveText(
    "A 人工摘要",
  );
  await expect(
    page.locator("#report-kr-A .review-suggestion").first(),
  ).toContainText("AI 新建议");
  await expect(page.locator("[data-focus-category=risks]")).toContainText(
    "人工核对交付",
  );
  await expect(page.locator("[data-focus-category=risks]")).toContainText(
    "AI 建议单独核实",
  );
  const downloaded = page.waitForEvent("download");
  await button(page, "下载独立 HTML").click();
  const { readFile } = await import("node:fs/promises");
  const file = await readFile(await (await downloaded).path(), "utf8");
  expect(file).toContain("A 人工摘要");
  expect(file).not.toMatch(/AI 新建议|AI 建议单独核实|token-|previewToken/);
  await button(page, "编辑草稿").click();
  await page.setViewportSize({ width: 320, height: 800 });
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath("review-mobile.png") });
  const target = page.locator("#report-kr-A textarea[data-field=summary]");
  await expect(target).toHaveValue("A 人工摘要");
  await button(page, "采用摘要建议").click();
  await expect(target).toHaveValue("AI 新建议");
  await button(page, "采用风险预警建议").click();
  await expect(
    page.locator(
      ".stats textarea,#missing textarea,.progress textarea,[data-focus-category=missing] textarea",
    ),
  ).toHaveCount(0);
  await button(page, "保存草稿").click();
  await expect(bar.getByRole("alert")).toContainText("输入已保留");
  await expect(target).toHaveValue("AI 新建议");
  await target.fill("保留我的输入");
  await expect(bar.getByRole("alert")).toContainText("输入已保留");
  expect(changes).toEqual({
    baseId: second.id,
    previewToken: second.review.previewToken,
    entries: [{ krId: "A", summary: "AI 新建议" }],
    meetingFocus: { risks: ["AI 建议单独核实"] },
  });
});

test.describe("成员来源与版本", () => {
  test.use({ account: "member-b" });
  test("S12 · 对话中的原文、补填和冻结数据各自定位，引用旧版本提示更新", async ({
    page,
  }) => {
    const original = publication(transition);
    original.hasUpdate = true;
    const latest = { ...transition, reportId: randomUUID() };
    await serve(
      page,
      [latest],
      [original, publication(latest, true)],
      latest.reportId,
    );
    const base = {
      ...transition,
      type: "week",
      period: { start, end },
      hasUpdate: true,
      kind: "logs",
    };
    const sources = [
      { ...base, section: "weekly", krId: "A", logId: "log-A" },
      { ...base, section: "weekly", anchor: "supplements", logId: "log-new" },
      { ...base, kind: "missing", krId: "B", observedAt: null },
    ];
    await page.route("**/api/chat", (route) =>
      route.fulfill({
        contentType: "application/x-ndjson",
        body: [
          {
            type: "start",
            questionId: randomUUID(),
            conversationId: randomUUID(),
            answerId: randomUUID(),
            attempt: 1,
          },
          {
            type: "done",
            status: "completed",
            content: "核对原文和补填",
            sources,
          },
        ]
          .map((x) => JSON.stringify(x) + "\n")
          .join(""),
      }),
    );
    for (const [i, log] of ["log-A", "log-new"].entries()) {
      await page.goto("/");
      await page.getByLabel("提问").fill("上周的原文和补填");
      await page.getByLabel("提问").press("Enter");
      const links = page
        .getByRole("list", { name: "回答来源" })
        .getByRole("link");
      await expect(links.nth(i)).toHaveAttribute(
        "href",
        weekReportPath(sources[i]),
      );
      await expect(links.nth(i)).toContainText("已有更新");
      await expect(links.last()).toHaveAttribute(
        "href",
        weekSourcePath(sources[2]),
      );
      await expect(links.last()).not.toContainText("1970");
      await links.nth(i).click();
      await expect(
        page.locator(`#report-view [data-log-id="${log}"]`),
      ).toBeFocused();
      await expect(page.locator("#report-view")).toContainText("本期已有更新");
      await expect(page.locator("#report-view")).not.toContainText(
        "更新后正文",
      );
    }
  });
  test("超窗当前周报可读，旧来源不自动换版，撤销或伪造引用不回退", async ({
    page,
  }) => {
    const original = {
      ...transition,
      start: "2026-05-01T07:00:00+08:00",
      end: "2026-05-04T09:00:00+08:00",
      cutoffDate: "2026-05-04",
    };
    const latest = { ...original, reportId: randomUUID() };
    const first = publication(original);
    const second = publication(latest, true);
    const publications = [first, second, publication(gap)];
    await enabled(page);
    await serve(page, [gap], publications, latest.reportId);
    await page.route("**/api/reports/" + latest.reportId, (route) =>
      route.fulfill({ json: { report: second.report } }),
    );
    await page.route("**/api/weeks/range?*", (route) =>
      route.fulfill({ json: { weeks: [latest] } }),
    );
    await page.goto("/dashboard?view=report");
    const view = page.locator("#report-view");
    await expect(view).toHaveAttribute("data-report-id", latest.reportId);
    await expect(
      page.getByLabel("近六个月周日志").locator("option:not([disabled])"),
    ).toHaveCount(1);
    const fixed = new URL(
      (await page
        .getByRole("link", { name: "本版链接" })
        .getAttribute("href"))!,
      page.url(),
    );
    expect(Object.fromEntries(fixed.searchParams)).toMatchObject({
      start: original.start,
      end: original.end,
      cutoffDate: original.cutoffDate,
      reportId: latest.reportId,
      weekVersionId: original.weekVersionId,
    });
    fixed.searchParams.set("reportId", original.reportId);
    fixed.searchParams.set("krId", "A");
    fixed.searchParams.set("logId", "log-A");
    await page.goto(fixed.href);
    await expect(view.locator('[data-log-id="log-A"]')).toBeFocused();
    await expect(view).toContainText("A 最初正文");
    first.hasUpdate = true;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(view).toContainText("本期已有更新");
    await expect(view).not.toContainText("更新后正文");
    await expect(
      page.getByRole("link", { name: "查看最新发布" }),
    ).toHaveAttribute("href", weekReportPath(latest));
    await page.reload();
    await expect(view).toContainText("A 最初正文");
    publications.shift();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.locator(".report-update-note")).toContainText(
      "来源已失效",
    );
    await expect(view.locator(".kr-item")).toHaveCount(0);
    for (const href of [
      fixed.href + "&reportId=" + latest.reportId,
      fixed.href
        .replace(original.reportId, latest.reportId)
        .replace("2026-05-01", "2026-05-02"),
      fixed.href.replace(original.reportId, randomUUID()),
    ]) {
      await page.goto(href);
      await expect(page.locator(".report-update-note")).toContainText(
        "来源已失效",
      );
      await expect(view).not.toContainText(/更新后正文|最初正文/);
    }
    const member = page.request;
    const route = "/api/admin/reports/" + original.reportId;
    for (const path of [
      "/api/admin/week-publications",
      route,
      "/preview/" + original.reportId,
    ])
      expect((await member.get(path)).status()).toBe(403);
    for (const path of [
      "/api/admin/week-publications",
      route + "/update",
      route + "/publish",
      route + "/revisions",
    ])
      expect(
        (
          await member.post(path, {
            headers: { origin: new URL(page.url()).origin },
            data: {},
          })
        ).status(),
      ).toBe(403);
  });
  test("未设当前周报只提示选择，明确区分无应填与 0%，旧周入口不冒充按日报告", async ({
    page,
  }) => {
    const empty = {
      ...transition,
      stats: { total: 0, filled: 0, missing: 0, logCount: 0, rate: null },
      rateLabel: "无应填",
    };
    const zero = {
      ...gap,
      stats: { total: 1, filled: 0, missing: 1, logCount: 0, rate: 0 },
      gaps: [],
      rateLabel: "0.0%",
    };
    await enabled(page, true);
    await serve(
      page,
      [zero, empty],
      [publication(zero), publication(empty)],
      null,
    );
    const old = publication(transition).report;
    await page.route("**/api/reports/current", (route) =>
      route.fulfill({ json: { report: old } }),
    );
    await page.goto("/dashboard?view=report");
    const view = page.locator("#report-view");
    await expect(view).toContainText("暂无当前周报");
    const select = page.getByLabel("近六个月周日志");
    await select.selectOption(empty.reportId);
    await expect(view.locator(".stat .value").last()).toHaveText("无应填");
    await expect(view.locator("progress")).toHaveCount(0);
    await select.selectOption(zero.reportId);
    await expect(view.locator(".stat .value").last()).toHaveText("0.0%");
    await expect(view.locator("#missing")).toContainText("进度 B");
    await button(page, "原当期报告").click();
    await expect(view).toHaveAttribute("data-report-id", old.id);
    await expect(button(page, "按日报告")).toHaveCount(0);
  });
  test("冻结明细按创建时间定位，通过同版链接查看未填和原文，缺证无统计清单", async ({
    page,
  }, info) => {
    const source = publication(transition, true);
    const log = source.report.data.entries[0].logs[0];
    await serve(
      page,
      [gap, transition],
      [publication(gap), source],
      transition.reportId,
    );
    await page.route("**/api/weeks?*", (route) => {
      const p = new URL(route.request().url()).searchParams;
      const weeks =
        p.get("count") === "1"
          ? [gap]
          : p.get("cutoffDate") === transition.cutoffDate
            ? [transition]
            : [transition, gap];
      return route.fulfill({ json: { weeks } });
    });
    await page.route("**/api/weeks/details?*", (route) => {
      const p = new URL(route.request().url()).searchParams;
      const kind = p.get("kind");
      const week = p.get("cutoffDate") === gap.cutoffDate ? gap : transition;
      const id = p.get("krId");
      const items =
        !week.stats || ["departments", "owners"].includes(kind!)
          ? []
          : kind === "logs"
            ? [log]
            : [
                {
                  id,
                  title: "进度 " + id,
                  dept: "研发",
                  owners: [{ name: "王旭" }],
                  logIds: id === "A" ? [log.recordId] : [],
                },
              ];
      return route.fulfill({
        json: { week, items, total: items.length, limit: 20, offset: 0, kind },
      });
    });
    await page.setViewportSize({ width: 320, height: 850 });
    const trend = page.locator("#week-view");
    for (const target of [
      { kind: "logs", krId: "A", logId: "log-A" },
      { kind: "missing", krId: "B" },
    ]) {
      await page.goto(weekSourcePath({ ...transition, ...target }));
      await expect(
        trend.locator(
          target.logId ? 'article[data-log-id="log-A"]' : '[data-kr-id="B"]',
        ),
      ).toBeFocused();
      if (target.logId)
        await expect(trend).toContainText("记录创建 2026-12-19 15:20");
      await expect(trend).not.toContainText(/周五|首次有效填写/);
      await expect(trend).toContainText("不可直接比较");
      await noOverflow(page);
      await trend.getByRole("link", { name: "查看本版周日志" }).click();
      await expect(
        page.locator(
          target.logId
            ? '#report-kr-A [data-log-id="log-A"]'
            : '#missing [data-missing-id="B"]',
        ),
      ).toBeFocused();
    }
    await page.goto(weekSourcePath({ ...gap, kind: "all" }));
    await expect(page.locator("#week-summary")).toContainText("缺少截止前观测");
    await expect(page.locator("#week-roster button")).toHaveCount(0);
    await expect(page.locator("#week-summary")).not.toContainText(
      /无应填|\d+%/,
    );
    await page.screenshot({ path: info.outputPath("trend-gap.png") });
    await noOverflow(page);
  });
});

test("报告管理加载 126 份报告及修订，保留发布、切换审计和重试", async ({
  page,
}) => {
  const rows = Array.from({ length: 126 }, (_, i) => ({
    id: randomUUID(),
    published: false,
    run: transition,
    created_at: transition.publishedAt,
    read_started_at: transition.readStartedAt,
    observed_at: transition.observedAt,
    model: "周报模型",
    instruction_version: 3,
    stats: transition.stats,
    revision_number: i,
    review_status: "history",
  }));
  const versions = {
    sourceKey,
    currentReportId: rows[125].id,
    latestClosed: gap,
    releases: {
      [rows[0].id]: { end: gap.end, revision: 0 },
      [rows[125].id]: { end: transition.end, revision: 125 },
    },
    history: ["set-current", "publish"].map((action) => ({
      action,
      before: { currentReportId: rows[0].id },
      after: { currentReportId: rows[125].id },
      at: transition.publishedAt,
      actorName: "林一",
    })),
  };
  await page.route("**/api/admin/week-rules", (route) =>
    route.fulfill({ json: { sourceKey, latest: transition } }),
  );
  await page.route("**/api/admin/week-publications", (route) =>
    route.fulfill({ json: versions }),
  );
  await page.route("**/api/admin/reports", (route) =>
    route.fulfill({ json: rows.slice(0, 100) }),
  );
  let failed = false;
  await page.route("**/api/admin/reports?limit=100&offset=100", (route) => {
    if (failed) return route.fulfill({ json: rows.slice(100) });
    failed = true;
    return route.fulfill({ status: 503, json: {} });
  });
  await page.goto("/admin");
  await button(page, "报告管理").click();
  await expect(page.locator(".report-row")).toHaveCount(100);
  const audit = page.getByRole("region", { name: "周报发布与切换" });
  await expect(audit.locator("p").first()).toContainText(
    "2026-12-21 09:00 截止（北京时间） · 修订 125",
  );
  await expect(audit.locator("p").nth(1)).toContainText("2026-12-28 09:00");
  await button(page, "加载更早版本").click();
  await expect(
    page.getByRole("alert").filter({ hasText: "版本失败" }),
  ).toBeVisible();
  await button(page, "加载更早版本").click();
  await expect(page.locator(".report-row")).toHaveCount(126);
  await expect(page.locator(".report-row").last()).toContainText("修订 125");
  await audit.locator("summary").press("Enter");
  await expect(audit.locator("article").first()).toContainText(
    "2026-12-28 09:00 截止（北京时间） · 初稿",
  );
  for (const s of [
    "林一",
    "发布周报",
    "设为当前周报",
    "变更前",
    "变更后",
    rows[0].id,
    rows[125].id,
  ])
    await expect(audit).toContainText(s);
  await page.setViewportSize({ width: 320, height: 840 });
  await noOverflow(page);
});

test("关系图来源不预读周报，快速切换不受慢请求和浏览器前进后退影响", async ({
  page,
}) => {
  await enabled(page);
  await serve(
    page,
    [transition],
    [publication(transition)],
    transition.reportId,
  );
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = 0;
  await page.route("**/api/weeks/source?*", async (route) => {
    if (!started++) await delayed;
    await route.fallback();
  });
  await page.route("**/api/reports/current", (route) =>
    route.fulfill({ json: { report: null } }),
  );
  const weekly = page.locator("#report-view");
  const tab = page.locator("#report-tab");
  await page.goto("/dashboard?view=canvas&node=A&version=" + randomUUID());
  expect(started).toBe(0);
  const wait = page.waitForRequest("**/api/weeks/source?*");
  await tab.click();
  await wait;
  await button(page, "按日报告").click();
  await expect(weekly).toContainText("暂无已发布报告");
  await button(page, "周日志").click();
  await expect(weekly).toHaveAttribute("data-report-id", transition.reportId);
  release();
  await page.goBack();
  await expect(weekly).toContainText("暂无已发布报告");
  await page.goForward();
  await expect(weekly).toHaveAttribute("data-report-id", transition.reportId);
  await page.locator("#canvas-tab").click();
  await expect(page.locator("#week-publications")).toBeHidden();
  await tab.click();
  await expect(weekly).toContainText("当前周报");
});
