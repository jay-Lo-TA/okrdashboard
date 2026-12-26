import { randomUUID } from "node:crypto";
import { test, expect, type Page } from "./login";

test("管理员分配两名成员，首次登录改密，本人改密和停用撤销所有旧登录", async ({
  page,
  browser,
  baseURL,
}) => {
  const alice = await browser.newPage({
    baseURL,
    viewport: { width: 390, height: 800 },
  });
  const second = await browser.newPage({ baseURL });
  const bob = await browser.newPage({ baseURL });
  const initial = randomUUID(),
    chosen = randomUUID(),
    changed = randomUUID();
  const login = async (p: Page, username: string, password: string) => {
    await p.goto("/login?next=%2Fdashboard%3Fview%3Dcanvas");
    await p.getByLabel("账号", { exact: true }).fill(username);
    await p.getByLabel("密码", { exact: true }).fill(password);
    await p.getByRole("button", { name: "登录", exact: true }).click();
  };
  const change = async (p: Page, password: string) => {
    await p.getByLabel("新密码", { exact: true }).fill(password);
    await p.getByLabel("确认新密码", { exact: true }).fill(password);
    await p.getByRole("button", { name: "修改并登录" }).click();
    await expect(p).toHaveURL("/dashboard?view=canvas");
    await expect(p.locator("#root")).toBeVisible();
  };
  const expired = async (p: Page) => {
    expect((await p.request.get("/api/dashboard")).status()).toBe(401);
    await p.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(p).toHaveURL(/\/login/);
    await expect(p.locator("#dataset")).toHaveCount(0);
  };
  try {
    await page.goto("/admin");
    await page.getByRole("button", { name: "成员管理" }).click();
    const reportIds = [];
    for (const [p, username] of [
      [alice, "新成员A"],
      [bob, "新成员B"],
    ] as const) {
      await page.getByLabel("成员账号", { exact: true }).fill(username);
      const password = page.getByLabel("初始密码", { exact: true });
      await expect(password).toHaveAttribute("type", "password");
      await password.fill(initial);
      await page.getByRole("button", { name: "创建成员" }).click();
      await expect(page.getByText(username, { exact: true })).toBeVisible();
      await expect(password).toHaveValue("");
      expect((await page.content()).includes(initial)).toBe(false);
      await login(p, username, initial);
      await expect(p.getByText(/首次登录/)).toBeVisible();
      expect((await p.request.get("/api/session")).status()).toBe(401);
      await change(p, chosen);
      await expect(p.locator(".admin-link")).toHaveCount(0);
      await p.locator("#report-tab").click();
      await expect(p.locator("#report-view h1")).toHaveText("进度日志汇总");
      reportIds.push(
        await p.locator("#report-view").getAttribute("data-report-id"),
      );
    }
    expect(reportIds[0]).toBeTruthy();
    expect(reportIds[1]).toBe(reportIds[0]);
    await login(second, "新成员A", chosen);
    await expect(second.locator("#root")).toBeVisible();
    const oldCookies = await alice.context().cookies();
    await alice.goto("/login?next=%2Fdashboard%3Fview%3Dcanvas");
    await alice.getByRole("button", { name: "修改密码" }).click();
    await alice.getByLabel("账号", { exact: true }).fill("新成员A");
    await alice.getByLabel("当前密码").fill(chosen);
    await change(alice, changed);
    await expired(second);
    const old = await browser.newContext({
      baseURL,
      storageState: { cookies: oldCookies, origins: [] },
    });
    try {
      expect((await old.request.get("/api/session")).status()).toBe(401);
    } finally {
      await old.close();
    }
    await login(second, "新成员A", chosen);
    await expect(
      second.getByText("账号或密码错误", { exact: true }),
    ).toBeVisible();
    await login(second, "新成员A", changed);
    await expect(second.locator("#root")).toBeVisible();
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "停用 新成员A" }).click();
    const aliceRow = page.locator(".row").filter({
      has: page.getByText("新成员A", { exact: true }),
    });
    await expect(aliceRow.getByText("已停用", { exact: true })).toBeVisible();
    await expired(alice);
    await expired(second);
    await login(second, "新成员A", changed);
    await expect(
      second.getByText("账号或密码错误", { exact: true }),
    ).toBeVisible();
    expect((await bob.request.get("/api/dashboard")).status()).toBe(200);
    await bob.getByRole("button", { name: /退出/ }).click();
    await expect(bob).toHaveURL(/\/login/);
  } finally {
    await Promise.all([alice.close(), second.close(), bob.close()]);
  }
});
