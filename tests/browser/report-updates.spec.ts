import { test, expect } from "./login";
import { generate } from "../../lib/reports";
import { reportPage } from "../../lib/report-page";
import { defaultSystemInstruction } from "../../lib/system-instruction";
import { snapshot, run, mockModel } from "../fixtures";
import { encrypt } from "../../lib/security";
import { defaultReportSchedule } from "../../lib/schedule-time";
process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
async function report() {
  return generate(
    snapshot(),
    run,
    {
      name: "test",
      baseUrl: "http://test/v1",
      model: "test",
      encryptedKey: encrypt("test"),
    },
    defaultSystemInstruction,
    1,
    async () => {},
    mockModel(),
  );
}
test("公开页 API 更新已发布内容，草稿隔离、日志原文与关系图缩放保留", async ({
  page,
}) => {
  const a = await report();
  const b = structuredClone(a);
  b.entries[0].logs[0].body = "新的已发布进展 <img src=x onerror=alert(1)>";
  b.missing = [b.entries.pop()!.node];
  b.entries[0].logs[0].krIds = [b.entries[0].node.id];
  b.owners[0].filled = 1;
  b.stats = { total: 2, filled: 1, missing: 1, rate: 50, logCount: 1 };
  b.meetingFocus!.missing = [
    { text: "子 KR 等待补填", krIds: ["k2"], evidenceIds: [] },
  ];
  let published = { id: "published-a", data: a };
  let requests = 0;
  await page.route("**/api/reports/current", (route) => {
    requests++;
    return route.fulfill({
      json: { report: { ...published, page: reportPage(published.data) } },
    });
  });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/dashboard?view=canvas");
  await page.locator("#report-tab").click();
  await expect(page.locator("#report-view")).toHaveAttribute(
    "data-report-id",
    "published-a",
  );
  await expect(page.locator(".stat .value")).toHaveText([
    "2",
    "2",
    "0",
    "100%",
  ]);
  await expect(page.locator("#report-kr-k2")).toHaveCount(1);
  await page.locator(".kr-item").first().focus();
  // A newly generated draft does not change the API's published pointer.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator("#report-view")).toHaveAttribute(
    "data-report-id",
    "published-a",
  );
  await page.locator("#canvas-tab").click();
  await page.locator("#plus").click();
  await expect(page.locator("#zoom")).toHaveText("110%");
  published = { id: "published-b", data: b };
  await page.locator("#report-tab").click();
  await expect(page.locator("#report-view")).toHaveAttribute(
    "data-report-id",
    "published-b",
  );
  await expect(page.locator(".stat .value")).toHaveText(["2", "1", "1", "50%"]);
  await expect(page.locator("#report-kr-k2")).toHaveCount(0);
  await expect(page.locator("#missing")).toContainText("子 KR");
  await expect(page.locator(".owner-heading")).toHaveText("负责人 1 条 KR");
  await expect(page.locator("[data-focus-category=missing]")).toContainText(
    "子 KR 等待补填",
  );
  await expect(page.locator(".kr-item details")).toHaveCount(0);
  await expect(page.locator(".kr-item").first()).toContainText(
    b.entries[0].logs[0].body,
  );
  await expect(page.locator(".kr-item img")).toHaveCount(0);
  await page.locator("#canvas-tab").click();
  await expect(page.locator("#zoom")).toHaveText("110%");
  expect(requests).toBeGreaterThan(1);
  expect(errors).toEqual([]);
});
test("API 暂时失败保留已读报告，恢复后可继续更新", async ({ page }) => {
  await page.clock.install();
  const data = await report();
  let fail = false;
  await page.route("**/api/reports/current", (route) =>
    fail
      ? route.fulfill({ status: 503, json: { error: "test" } })
      : route.fulfill({
          json: { report: { id: "a", data, page: reportPage(data) } },
        }),
  );
  await page.goto("/dashboard?view=canvas");
  await page.locator("#report-tab").click();
  await expect(page.locator("#report-view")).toHaveAttribute(
    "data-report-id",
    "a",
  );
  fail = true;
  await expect
    .poll(async () => {
      await page.clock.fastForward(15000);
      return page.locator(".report-update-note").textContent();
    })
    .toContain("当前内容仍可阅读");
  await expect(page.locator("#report-view h1")).toHaveText("进度日志汇总");
  fail = false;
  await expect
    .poll(async () => {
      await page.clock.fastForward(15000);
      return page.locator(".report-update-note").isHidden();
    })
    .toBe(true);
});
test("定时设置默认关闭，可配置并持久化启停，保存不会立即生成报告", async ({
  page,
}) => {
  let config = { ...defaultReportSchedule };
  let reportCalls = 0;
  const modelId = "11111111-1111-4111-8111-111111111111";
  await page.route("**/api/admin/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/session")) return route.continue();
    if (path.endsWith("/system-instruction"))
      return route.fulfill({
        json: {
          initial: defaultSystemInstruction,
          current: {
            id: modelId,
            version: 1,
            created_at: new Date().toISOString(),
            data: defaultSystemInstruction,
          },
        },
      });
    if (path.endsWith("/models"))
      return route.fulfill({
        json: [
          {
            id: modelId,
            name: "测试模型",
            version: 1,
            data: { baseUrl: "http://test/v1", model: "test" },
          },
        ],
      });
    if (path.endsWith("/report-schedule")) {
      if (route.request().method() === "POST")
        config = route.request().postDataJSON();
      return route.fulfill({
        json: {
          config,
          next_run_at: config.enabled ? "2026-11-02T01:00:00Z" : null,
        },
      });
    }
    if (path.endsWith("/report-runs")) reportCalls++;
    return route.fulfill({ json: path.endsWith("/data-source") ? null : [] });
  });
  await page.goto("/admin");
  await page.getByRole("button", { name: "报告管理", exact: true }).click();
  await page.getByText("定时生成草稿", { exact: true }).click();
  const enabled = page.getByRole("checkbox", {
    name: "启用定时生成",
    exact: true,
  });
  await expect(enabled).not.toBeChecked();
  await enabled.check();
  await page
    .getByRole("combobox", { name: "定时使用的模型", exact: true })
    .selectOption(modelId);
  await page.getByLabel("执行时间（上海时区）", { exact: true }).fill("10:30");
  await page.getByRole("button", { name: "保存定时设置", exact: true }).click();
  await expect(page.locator(".report-schedule [role=status]")).toContainText(
    "只生成草稿",
  );
  await page.reload();
  await page.getByRole("button", { name: "报告管理", exact: true }).click();
  await page.getByText("定时生成草稿", { exact: true }).click();
  await expect(enabled).toBeChecked();
  await expect(
    page.getByLabel("执行时间（上海时区）", { exact: true }),
  ).toHaveValue("10:30");
  await enabled.uncheck();
  await page.getByRole("button", { name: "保存定时设置", exact: true }).click();
  await expect(page.locator(".report-schedule [role=status]")).toContainText(
    "已关闭",
  );
  expect(reportCalls).toBe(0);
});

test("失败任务按已保存批次显示继续或重试入口，点击后仅重新排队", async ({
  page,
}, testInfo) => {
  const id = "11111111-1111-4111-8111-111111111111";
  let retries = 0;
  let jobs = [
    {
      id,
      kind: "report",
      status: "failed",
      stage: "系统指令分析 · 2/3",
      created_at: "2026-10-31T06:00:00Z",
      error: "模型响应超时，已完成的批次保留，可继续生成周报草稿。",
      saved_batches: 1,
      input: { weekVersionId: "test-week" },
    },
  ];
  await page.route("**/api/admin/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/session")) return route.continue();
    if (path.endsWith("/system-instruction"))
      return route.fulfill({
        json: { current: null, initial: defaultSystemInstruction },
      });
    if (path.endsWith("/report-schedule"))
      return route.fulfill({
        json: { config: defaultReportSchedule, next_run_at: null },
      });
    if (path.endsWith(`/jobs/${id}/retry`)) {
      retries++;
      jobs = [
        { ...jobs[0], status: "queued", error: "", stage: "等待继续生成" },
      ];
      return route.fulfill({ status: 202, json: jobs[0] });
    }
    if (path.endsWith("/jobs")) return route.fulfill({ json: jobs });
    return route.fulfill({ json: path.endsWith("/data-source") ? null : [] });
  });
  await page.goto("/admin");
  await page.getByRole("button", { name: "报告管理", exact: true }).click();
  await expect(
    page.getByText("已保存 1 批分析结果", { exact: true }),
  ).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  const table = page.getByRole("table");
  await expect(table.getByText("周五周报")).toBeVisible();
  const retry = page.getByRole("button", { name: "继续生成", exact: true });
  await retry.scrollIntoViewIfNeeded();
  for (const locator of [
    table.locator("td").first(),
    table.getByText("周五周报"),
    retry,
  ])
    expect(
      await locator.evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return Array.from(range.getClientRects()).filter((r) => r.width > 0)
          .length;
      }),
    ).toBe(1);
  expect(
    await table.evaluate(
      (el) => el.parentElement!.scrollWidth <= el.parentElement!.clientWidth,
    ),
  ).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("retry-mobile.png") });
  await retry.click();
  await expect(
    page.getByRole("table").getByText("排队中", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "继续生成", exact: true }),
  ).toHaveCount(0);
  expect(retries).toBe(1);
});

for (const mode of ["public", "preview"] as const)
  test(`负责人姓名跳到首条已填写 KR，支持键盘且不遮挡标题 ${mode}`, async ({
    page,
  }) => {
    const r = await report();
    const original = r.entries[0];
    r.entries = ["乙", "甲", "", "乙", "甲"].map((owner, i) => ({
      ...structuredClone(original),
      node: {
        ...original.node,
        id: `jump-${i}`,
        owner,
        title: `关键结果 ${i}`,
      },
      logs: [
        {
          ...original.logs[0],
          author: i === 0 ? "甲" : owner || "乙",
          body: "测试阅读内容。\n".repeat(35),
        },
      ],
    }));
    r.owners = [
      { name: "未填写", total: 1, filled: 1 },
      { name: "甲", total: 2, filled: 2 },
      { name: "乙", total: 2, filled: 2 },
      { name: "丙", total: 1, filled: 0 },
    ];
    r.stats = { ...r.stats, total: 6, filled: 5, missing: 1, rate: 83.3 };
    r.missing = [{ ...original.node, id: "missing-c", owner: "丙" }];
    await page.setViewportSize({ width: 1280, height: 900 });
    if (mode === "public") {
      await page.route("**/api/reports/current", (route) =>
        route.fulfill({
          json: { report: { id: "owner-jump", data: r, page: reportPage(r) } },
        }),
      );
      await page.goto("/dashboard?view=canvas");
      await page.locator("#report-tab").click();
      await expect(page.locator("#report-view")).toHaveAttribute(
        "data-report-id",
        "owner-jump",
      );
    } else {
      const { renderDashboard } = await import("../../lib/render");
      await page.route("**/preview/owner-jump", async (route) =>
        route.fulfill({
          contentType: "text/html",
          body: (
            await renderDashboard(
              snapshot().graph,
              r,
              undefined,
              "owner-jump",
              true,
            )
          ).replace(
            "</body>",
            '<script>document.getElementById("report-tab").click()</script></body>',
          ),
        }),
      );
      await page.goto("/preview/owner-jump");
    }
    const groups = page.locator("#filled section.owner-group");
    const headings = groups.locator("h3.owner-heading");
    await expect(headings).toHaveText([
      "甲 2 条 KR",
      "乙 2 条 KR",
      "未填写 1 条 KR",
    ]);
    for (const [i, ids] of [[1, 4], [0, 3], [2]].entries()) {
      await expect(
        groups.nth(i).locator("article.kr-item .kr-head").getByRole("heading"),
      ).toHaveText(ids.map((id) => `关键结果 ${id}`));
    }
    await expect(groups.locator(".index")).toHaveText([
      "1",
      "2",
      "3",
      "4",
      "5",
    ]);
    await expect(groups.nth(1).locator(".log-meta").first()).toContainText(
      "甲",
    );
    const link = page
      .locator(".mini-table")
      .getByRole("link", { name: "乙", exact: true });
    await expect(link).toHaveAttribute("href", "#report-kr-jump-0");
    await expect(
      page
        .locator(".mini-table")
        .getByRole("link", { name: "丙", exact: true }),
    ).toHaveCount(0);
    await link.focus();
    await page.keyboard.press("Enter");
    const target = page.locator("#report-kr-jump-0");
    await expect(target).toBeFocused();
    await expect(link).toHaveAttribute("aria-current", "location");
    const expectHeadingVisible = () =>
      expect
        .poll(() =>
          headings.nth(1).evaluate((el) => {
            const top = el.getBoundingClientRect().top;
            const boundary = document
              .querySelector("#report-view .topbar")!
              .getBoundingClientRect().bottom;
            return top >= boundary && top < boundary + 110;
          }),
        )
        .toBe(true);
    await expectHeadingVisible();
    await page
      .locator(".mini-table")
      .getByRole("link", { name: "甲", exact: true })
      .click();
    await expect(page.locator("#report-kr-jump-1")).toBeFocused();
    await expect(page.locator(".owner-jump[aria-current]")).toHaveText("甲");
    await expect(page.locator("#report-view .kr-item details")).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    const select = page.getByLabel("跳转负责人");
    await expect(select).toBeVisible();
    await expect(select.locator("option", { hasText: "丙" })).toBeDisabled();
    await select.selectOption("report-kr-jump-0");
    await expect(target).toBeFocused();
    await expectHeadingVisible();
    await expect(target.getByRole("heading")).toBeInViewport();
    await expect(select).toHaveValue("report-kr-jump-0");
  });

test("空报告更新后显示填写率、实际填报人和三位小数主表进度", async ({
  page,
}) => {
  const data = await report();
  data.entries[0].node.progress = "0.333333333";
  data.entries[0].logs[0].author = "代填人";
  let ready = false;
  await page.route("**/api/reports/current", (route) =>
    route.fulfill({
      json: {
        report: ready ? { id: "ready", data, page: reportPage(data) } : null,
      },
    }),
  );
  await page.goto("/dashboard?view=canvas");
  await page.locator("#report-tab").click();
  await expect(page.locator("#report-view h1")).toHaveText("暂无已发布报告");
  await expect(page.locator(".report-download-button")).toHaveCount(0);
  ready = true;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(
    page.getByRole("progressbar", { name: "填写率" }),
  ).toHaveAttribute("value", String(data.stats.rate));
  await expect(page.locator(".percent").first().locator("b").last()).toHaveText(
    "0.333",
  );
  await expect(page.locator(".log-meta").first()).toContainText("代填人");
});
