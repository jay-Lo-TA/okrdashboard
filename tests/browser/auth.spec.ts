import { test, expect } from "@playwright/test";
import { signIn } from "./login";

test("未登录时业务页引导登录，接口无权读取", async ({ page }) => {
  for (const path of [
    "/",
    "/dashboard?view=canvas",
    "/dashboard?view=report",
    "/admin",
    "/preview/id",
    "/api/admin/trials/id/preview/0",
  ]) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/login\?/);
    await expect(page.getByRole("button", { name: "登录" })).toBeVisible();
    await expect(page.locator("#dataset, .admin-link, .admin")).toHaveCount(0);
  }
  for (const path of [
    "dashboard",
    "reports/current",
    "admin/jobs",
    "admin/trials/id/preview/0",
  ])
    expect((await page.request.get("/api/" + path)).status()).toBe(401);
});

test("两名成员共享已发布看板，无后台、预览和编辑权限", async ({
  page,
  browser,
  baseURL,
}) => {
  const other = await browser.newPage({
    baseURL,
    viewport: { width: 390, height: 800 },
  });
  try {
    const reports = [];
    for (const [p, name] of [
      [page, "member-a"],
      [other, "member-b"],
    ] as const) {
      await signIn(p.request, baseURL!, name);
      const dashboard = await p.goto("/dashboard?view=canvas");
      expect(await dashboard!.text()).not.toMatch(
        /href="\/admin"|src="\/meeting-focus-editor.js"/,
      );
      await p.locator("#report-tab").click();
      await expect(p.locator("#report-view h1")).toHaveText("进度日志汇总");
      await expect(
        p.locator(".admin-link, .meeting-edit-button, [data-publish-report]"),
      ).toHaveCount(0);
      const id = await p.locator("#report-view").getAttribute("data-report-id");
      expect(id).toBeTruthy();
      reports.push(id);
      for (const path of [
        "/admin",
        "/preview/" + id,
        "/api/admin/trials/id/preview/0",
      ]) {
        const response = await p.goto(path);
        expect(response!.status()).toBe(403);
        if (path === "/admin")
          await expect(
            p.getByRole("link", { name: "返回看板" }),
          ).toHaveAttribute("href", "/dashboard?view=canvas");
        await expect(
          p.locator(".admin-link, .admin, #report-view"),
        ).toHaveCount(0);
      }
      expect((await p.request.get("/api/admin/session")).status()).toBe(403);
    }
    expect(reports[0]).toBe(reports[1]);
  } finally {
    await other.close();
  }
});

test("窄屏统一登录拦截站外跳转，退出清除其他标签页，后退不显示看板", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto("/login?next=//example.invalid");
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  await page.getByLabel("账号", { exact: true }).fill("member-a");
  await page.getByLabel("密码", { exact: true }).fill("test-password-123");
  const home = page.waitForRequest("/");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  expect((await home).isNavigationRequest()).toBe(true);
  await page.waitForURL((url) => url.pathname !== "/login");
  await page.goto("/dashboard?view=canvas");
  const other = await context.newPage();
  await other.goto("/dashboard?view=canvas");
  await page.getByRole("button", { name: /退出/ }).click();
  for (const p of [page, other]) {
    await expect(p).toHaveURL(/\/login/);
    await expect(p.locator("#dataset")).toHaveCount(0);
  }
  expect((await page.request.get("/api/dashboard")).status()).toBe(401);
  await other.goBack();
  await expect(other.locator("#dataset")).toHaveCount(0);
});

test("登录过期时重新聚焦看板与后台不保留旧内容", async ({
  page,
  baseURL,
  context,
}) => {
  for (const path of ["/dashboard?view=canvas", "/admin"]) {
    await signIn(page.request, baseURL!);
    await page.goto(path);
    await expect(page.locator("#root, .admin").first()).toBeVisible();
    if (path === "/admin")
      await expect(
        page.getByRole("region", { name: "AI 会话规则" }),
      ).toContainText("当前生效");
    await context.clearCookies();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page).toHaveURL(/\/login/);
    await expect(page.locator("#dataset, .admin")).toHaveCount(0);
  }
});
