import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFile } from "node:fs/promises";
import { test, expect, type Page } from "./login";

async function checkComposer(page: Page, width: number, height: number) {
  const question = page.getByRole("textbox", { name: "提问" });
  await question.focus();
  await page.setViewportSize({ width, height });
  await expect(question).toBeFocused();
  for (const item of [
    question,
    page.getByRole("button", { name: "发送" }),
    page.getByRole("link", { name: "进度日志" }),
    page.getByRole("link", { name: "OKR 关系图" }),
  ])
    await expect(item).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    width,
  );
}

test.describe("成员对话首页", () => {
  test.use({ account: "member-a" });
  for (const width of [1440, 1280, 950, 620, 390])
    test(`首屏不预取看板，直接切换两个视图和返回对话 ${width}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      const requests: string[] = [];
      page.on("request", (req) => requests.push(new URL(req.url()).pathname));
      const response = await page.goto("/");
      await expect(page).toHaveURL("/");
      expect(await response!.text()).not.toMatch(
        /href="\/admin"|id="dataset"|进度日志汇总|NEXUS/,
      );
      await expect(
        page.getByRole("heading", { name: "今天想了解什么？" }),
      ).toBeVisible();
      await expect(page.getByRole("link", { name: "管理后台" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "发送" })).toBeDisabled();
      await page.screenshot({ path: `test-results/home-${width}.png` });
      if (width <= 760)
        await page.getByRole("button", { name: "打开侧栏" }).press("Enter");
      const menu = page.locator(".chat-sidebar summary");
      await menu.press("Enter");
      await page.keyboard.press("Tab");
      const logout = page.getByRole("button", { name: "退出登录" });
      await expect(logout).toBeFocused();
      await expect(logout).toBeInViewport({ ratio: 1 });
      await page.screenshot({ path: `test-results/menu-${width}.png` });
      await menu.press("Enter");
      if (width <= 760) await page.keyboard.press("Escape");
      const question = page.getByRole("textbox", { name: "提问" });
      await question.fill("问题\n".repeat(12));
      await checkComposer(page, width, 330);
      await question.press("Tab");
      await expect(page.getByRole("button", { name: "发送" })).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(page.getByRole("link", { name: "进度日志" })).toBeFocused();
      expect(
        requests.filter((url) =>
          /^\/(dashboard|api\/(dashboard|reports))/.test(url),
        ),
      ).toEqual([]);
      await page.setViewportSize({ width, height: 844 });
      for (const [name, view] of [
        ["进度日志", "report"],
        ["OKR 关系图", "canvas"],
      ]) {
        await page.getByRole("link", { name }).click();
        await expect(page).toHaveURL("/dashboard?view=" + view);
        await expect(page.locator("#" + view + "-view")).toBeVisible();
        await page.getByRole("link", { name: "返回对话" }).click();
        await expect(page).toHaveURL("/");
        await expect(question).toBeVisible();
      }
    });

  test("手机抽屉支持键盘开合和退出，退出后必须重新登录", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    const open = page.getByRole("button", { name: "打开侧栏" });
    const dialog = page.getByRole("dialog");
    await open.press("Enter");
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "关闭侧栏" }),
    ).toBeFocused();
    await page.screenshot({ path: "test-results/home-drawer.png" });
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(open).toBeFocused();
    await page.getByRole("textbox", { name: "提问" }).fill("问题\n".repeat(12));
    // Some mobile keyboards resize only the visual viewport.
    await page.evaluate(() => {
      Object.defineProperty(window.visualViewport!, "height", { value: 330 });
      window.visualViewport!.dispatchEvent(new Event("resize"));
    });
    const send = page.getByRole("button", { name: "发送" });
    expect(
      await send.evaluate((el) => el.getBoundingClientRect().bottom),
    ).toBeLessThanOrEqual(330);
    await open.click();
    await dialog.getByText("member-a").click();
    await dialog.getByRole("button", { name: "退出登录" }).click();
    await expect(page).toHaveURL("/login");
    await page.goto("/");
    await expect(page).toHaveURL(/\/login\?/);
  });
});

test("管理员可折叠侧栏、打开后台，返回对话前提示未提交编辑", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByRole("link", { name: "管理后台" })).toHaveAttribute(
    "href",
    "/admin",
  );
  await page.getByRole("button", { name: "收起侧栏" }).press("Enter");
  await expect(page.getByRole("complementary")).toBeHidden();
  await page.getByRole("button", { name: "展开侧栏" }).press("Enter");
  await page.getByRole("button", { name: "新建对话" }).click();
  await expect(page.getByRole("textbox", { name: "提问" })).toBeFocused();
  await page.getByRole("link", { name: "进度日志" }).click();
  await page.getByRole("button", { name: "修订报告" }).click();
  await expect(page).toHaveURL(/\/preview\//);
  const draft = page.locator(".kr-item .review-input").first();
  await draft.fill("尚未提交");
  const prompt = page.waitForEvent("dialog").then(async (dialog) => {
    await dialog.dismiss();
    return dialog.type();
  });
  await page
    .getByRole("link", { name: "返回工作台" })
    .click({ noWaitAfter: true });
  expect(await prompt).toBe("beforeunload");
  await expect(draft).toHaveValue("尚未提交");
  await page.getByRole("button", { name: "取消编辑" }).click();
  await expect(draft).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL("/dashboard?view=report");
  await page.getByRole("link", { name: "返回对话" }).click();
  await expect(page).toHaveURL("/");
});

for (const width of [1440, 390])
  test(`长对话单独滚动，输入区和看板入口固定在下方 ${width}`, async ({
    page,
  }) => {
    const { ChatHome } = await import("../../app/chat-home");
    const html = renderToStaticMarkup(
      createElement(ChatHome, {
        account: { id: "test", role: "member", username: "member-a" },
        messages: Array.from({ length: 40 }, (_, n) => ({
          id: String(n),
          requestId: String(Math.floor(n / 2)),
          status: "completed" as const,
          attempt: 1,
          sources: [],
          role: n % 2 ? ("assistant" as const) : ("user" as const),
          content: n % 2 ? "测试回复\n" + "OKR".repeat(80) : "测试提问",
        })),
      }),
    );
    const css = await readFile("app/home.css", "utf8");
    await page.setViewportSize({ width, height: 844 });
    await page.setContent(
      `<!doctype html><style>body{margin:0}${css}</style>${html}`,
    );
    const log = page.getByRole("log");
    await expect(log).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "今天想了解什么？" }),
    ).toHaveCount(0);
    expect(
      await log.evaluate(
        (el) =>
          el.scrollHeight > el.clientHeight &&
          el.scrollWidth === el.clientWidth,
      ),
    ).toBe(true);
    await page.screenshot({ path: `test-results/home-messages-${width}.png` });
    await log.press("End");
    await expect
      .poll(() => log.evaluate((el) => el.scrollTop))
      .toBeGreaterThan(0);
    await checkComposer(page, width, 330);
  });
