import { test, expect } from "@playwright/test";
import { signIn } from "./login";

test("品牌图标和标题都可以返回对话主页", async ({ page, baseURL }) => {
  const brand = page.getByRole("link", { name: "OKR Dashboard", exact: true });
  const icon = brand.locator('[aria-hidden="true"]');
  const question = page.getByRole("textbox", { name: "提问" });

  await page.goto("/login?next=%2Fadmin");
  await icon.click();
  await expect(page).toHaveURL("/login?next=%2F");

  await signIn(page.request, baseURL!);
  for (const path of [
    "/admin",
    "/dashboard?view=canvas",
    "/dashboard?view=report",
  ]) {
    await page.goto(path);
    await icon.click();
    await expect(page).toHaveURL("/");
    await expect(question).toBeVisible();
  }

  await page.goto("/admin");
  await page.getByRole("button", { name: "报告管理", exact: true }).click();
  await page.getByRole("link", { name: "预览报告" }).click();
  await expect(page).toHaveURL(/\/preview\//);
  await brand.press("Enter");
  await expect(page).toHaveURL("/");
  await expect(question).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "打开侧栏" }).click();
  const home = page.waitForRequest(
    (request) =>
      request.isNavigationRequest() && request.url() === baseURL + "/",
  );
  await icon.click();
  await home;
  await expect(question).toBeVisible();
  await expect(page.getByRole("dialog", { name: "对话侧栏" })).toBeHidden();
});

test("成员登录返回日志，两个视图可直达刷新，无效视图回到关系图", async ({
  page,
}) => {
  await page.goto("/dashboard?view=report");
  await page.getByLabel("账号", { exact: true }).fill("member-a");
  await page.getByLabel("密码", { exact: true }).fill("test-password-123");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  for (const view of ["report", "canvas"]) {
    const path = "/dashboard?view=" + view;
    if (view === "canvas") await page.goto(path);
    await expect(page).toHaveURL(path);
    await expect(page.locator(`#${view}-view`)).toBeVisible();
    await page.reload();
    await expect(page.locator(`#${view}-tab`)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(page.locator(`#${view}-view`)).toBeVisible();
  }
  for (const path of ["/dashboard", "/dashboard?view=invalid"]) {
    await page.goto(path);
    await expect(page).toHaveURL("/dashboard?view=canvas");
    await expect(page.locator("#canvas-view")).toBeVisible();
  }
});
test("管理员看板品牌导航支持键盘切换并保留搜索条件", async ({
  page,
  baseURL,
}) => {
  await signIn(page.request, baseURL!);
  await page.goto("/dashboard?view=canvas");
  await expect(page.locator(".app-brand")).toHaveText("OKR Dashboard");
  await expect(
    page.getByRole("link", { name: "管理后台", exact: true }),
  ).toHaveAttribute("href", "/admin");
  await expect(page.locator("[data-publish-report]")).toHaveCount(0);
  const graph = page.getByRole("tab", { name: "关系图" });
  const report = page.getByRole("tab", { name: "进度日志" });
  await page.locator("#search").fill("NEXUS");
  const length = await page.evaluate(() => history.length);
  await graph.press("ArrowRight");
  await expect(page).toHaveURL("/dashboard?view=report");
  await expect(report).toBeFocused();
  await expect(report).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#report-view")).toBeVisible();
  const top = await page.locator("#report-view").evaluate((el) => {
    el.scrollTo({ top: 370, behavior: "instant" });
    return el.scrollTop;
  });
  expect(top).toBeGreaterThan(0);
  await report.press("ArrowLeft");
  await expect(page).toHaveURL("/dashboard?view=canvas");
  await expect(graph).toBeFocused();
  await expect(graph).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#search")).toHaveValue("NEXUS");
  await graph.click();
  await page.goBack();
  await expect(page).toHaveURL("/dashboard?view=report");
  await expect(page.locator("#report-view")).toHaveJSProperty("scrollTop", top);
  await page.goBack();
  await expect(page).toHaveURL("/dashboard?view=canvas");
  await expect(page.locator("#search")).toHaveValue("NEXUS");
  await page.goForward();
  await expect(page).toHaveURL("/dashboard?view=report");
  await expect(report).toHaveAttribute("aria-selected", "true");
  expect(await page.evaluate(() => history.length)).toBe(length + 2);
});
test("关系图搜索、筛选、缩放、详情和页签状态", async ({ page, baseURL }) => {
  await signIn(page.request, baseURL!, "member-a");
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/dashboard?view=canvas");
  await expect(page.locator("#root")).toBeVisible();
  await page.locator("#expand").click();
  await expect(page.locator(".node[data-id]").first()).toBeVisible();
  await page.locator("#search").fill("NEXUS");
  await expect(page.locator("#found")).toContainText("处匹配");
  await page.locator("#next").click();
  await page.locator("#search").fill("");
  await page.locator("#status-filter").selectOption("进行中");
  await expect(page.locator("#filter-count")).toContainText("个节点");
  await page.locator("#plus").click();
  await expect(page.locator("#zoom")).toHaveText("110%");
  await page.locator("#report-tab").click();
  await expect(page.locator("#report-view h1")).toHaveText("进度日志汇总");
  await page.locator("#canvas-tab").click();
  await expect(page.locator("#zoom")).toHaveText("110%");
  await expect(page.locator("#status-filter")).toHaveValue("进行中");
  await page.locator("#status-filter").selectOption("");
  await page
    .locator(".node[data-id]")
    .first()
    .evaluate((el: HTMLElement) => el.click());
  await expect(page.locator("#detail")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#detail")).toBeHidden();
  expect(errors).toEqual([]);
});
test("后台登录默认进入工作台，设置导航及报告预览可用", async ({ page }) => {
  await page.goto("/admin");
  await page.getByLabel("账号", { exact: true }).fill("admin");
  await page.getByLabel("密码", { exact: true }).fill("test-password-123");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("heading", { name: "任务工作台" })).toBeVisible();
  await expect(page.getByRole("link", { name: "打开看板" })).toHaveAttribute(
    "href",
    "/dashboard?view=canvas",
  );
  for (const name of [
    "数据源",
    "同步记录",
    "AI 模型",
    "系统指令",
    "报告管理",
  ]) {
    await page.getByRole("button", { name, exact: true }).click();
    await expect(
      page.getByRole("heading", {
        name: name === "数据源" ? "飞书数据源" : name,
        exact: true,
      }),
    ).toBeVisible();
  }
  await page.getByRole("link", { name: "预览报告" }).click();
  await expect(page.locator("#report-view")).toBeVisible();
  const preview = page.url();
  const graph = await page.locator("#dataset").textContent();
  await page.locator("#canvas-tab").click();
  await expect(page).toHaveURL(preview);
  expect(await page.locator("#dataset").textContent()).toBe(graph);
  await page.locator("#report-tab").click();
  await expect(page).toHaveURL(preview);
  await expect(page.locator("#report-view")).toHaveAttribute(
    "data-report-id",
    preview.split("/").at(-1)!,
  );
  await expect(page.locator("#report-view h1")).toHaveText("进度日志汇总");
  await expect(page.getByRole("button", { name: "当前已发布" })).toBeDisabled();
  await page.getByRole("link", { name: "返回工作台" }).click();
  await page.getByRole("button", { name: "退出 admin" }).click();
  await expect(
    page.getByRole("button", { name: "登录", exact: true }),
  ).toBeVisible();
});
for (const width of [1440, 1280, 950, 620, 390])
  test(`响应布局及打印 ${width}`, async ({ page, baseURL }) => {
    await signIn(page.request, baseURL!);
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/dashboard?view=canvas");
    // The graph viewport itself scrolls horizontally by design.
    const checkWidth = async (selectors: string) => {
      const overflow = await page.locator(selectors).evaluateAll((elements) =>
        elements
          .filter((el) => {
            const { left, right } = el.getBoundingClientRect();
            return (
              left < 0 ||
              right > window.innerWidth ||
              el.scrollWidth > el.clientWidth
            );
          })
          .map((el) => el.id || el.className || el.tagName),
      );
      expect(overflow).toEqual([]);
    };
    await page.locator("#search").fill("NEXUS");
    await expect(page.locator(".current-match")).toBeInViewport();
    await checkWidth(
      "html, #canvas-view, .app-hero, .tools, .tool-group, .map-controls, .canvas-footer",
    );
    const source = page.locator(".canvas-footer a");
    await expect(source).toHaveText("原始表格");
    expect(await source.evaluate((el) => el.getClientRects().length)).toBe(1);
    await page.screenshot({ path: `test-results/map-${width}.png` });
    await page.locator("#report-tab").click();
    await checkWidth(
      "html, #report-view, .topbar-inner, .nav, .wrap, .stats, .layout, .kr-body, .table-wrap",
    );
    await page.screenshot({
      path: `test-results/report-${width}.png`,
      fullPage: true,
    });
    await page.emulateMedia({ media: "print" });
    await expect(page.locator("#report-view")).toBeVisible();
    await expect(page.locator("#canvas-view")).toBeHidden();
    await expect(page.locator(".topbar")).toBeHidden();
    await expect(page.locator(".mini-table")).toBeVisible();
    await expect(page.locator(".meeting-column ul:visible")).toHaveCount(4);
    await expect(page.locator(".progress-log-text").last()).toBeVisible();
    await expect(page.locator(".method").last()).toBeVisible();
    await expect(page.locator("#report-view")).toHaveCSS("overflow", "visible");
  });
