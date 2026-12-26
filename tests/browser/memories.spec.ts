import { randomUUID } from "node:crypto";
import { modelResponse } from "../fixtures";
import { startChatModel } from "./chat-server";
import { test, expect, signIn, type Page } from "./login";

test.beforeEach(async ({ page, baseURL }) => {
  const data = { username: "memory-" + randomUUID(), password: randomUUID() };
  const headers = { origin: baseURL! };
  const created = await page.request.post("/api/admin/members", {
    headers,
    data,
  });
  expect(created.ok()).toBe(true);
  const login = await page.request.post("/api/session", {
    headers,
    data: { ...data, newPassword: "test-password-123" },
  });
  expect(login.ok()).toBe(true);
});

const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const editor = (page: Page) => page.getByRole("textbox", { name: "记忆内容" });
const panel = (page: Page) => page.getByRole("dialog", { name: "记忆管理" });

for (const width of [1280, 390])
  test(`键盘添加、编辑、刷新、删除记忆，关闭面板恢复焦点 ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 720 });
    const manage = button(page, "记忆管理");
    async function open() {
      if (width === 390) await button(page, "打开侧栏").press("Enter");
      await manage.press("Enter");
      await expect(panel(page)).toBeVisible();
    }
    await page.goto("/");
    await open();
    await expect(panel(page)).toContainText("暂无记忆");
    await button(page, "添加记忆").press("Enter");
    await expect(editor(page)).toBeFocused();
    await editor(page).fill("  ");
    await expect(button(page, "确认保存")).toBeDisabled();
    await editor(page).fill("长".repeat(501));
    await expect(button(page, "确认保存")).toBeDisabled();
    await editor(page).fill("按目标分组");
    if (width === 390) {
      await page.setViewportSize({ width, height: 330 });
      await expect(button(page, "确认保存")).toBeInViewport({ ratio: 1 });
      await page.setViewportSize({ width, height: 720 });
    }
    await page.keyboard.press("Tab");
    await expect(button(page, "取消")).toBeFocused();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(panel(page)).toContainText("已保存");
    await button(page, "编辑记忆").press("Enter");
    await expect(editor(page)).toHaveValue("按目标分组");
    await editor(page).fill("进度周报按目标分组，先列出有风险的关键结果。");
    await button(page, "确认保存").press("Enter");
    await expect(panel(page)).toContainText("已保存");
    await page.reload();
    await open();
    await expect(panel(page)).toContainText("进度周报按目标分组");
    await expect(button(page, "删除记忆")).toBeInViewport({ ratio: 1 });
    expect(
      await panel(page).evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    await page.screenshot({ path: `test-results/memories-${width}.png` });
    let warning = "";
    page.once("dialog", (dialog) => {
      warning = dialog.message();
      return dialog.accept();
    });
    await button(page, "删除记忆").press("Enter");
    expect(warning).toMatch(/历史消息.*保留/);
    await expect(panel(page)).toContainText("暂无记忆");
    await expect(panel(page)).not.toContainText("按目标分组");
    await page.keyboard.press("Escape");
    await expect(manage).toBeFocused();
    if (width === 390) {
      await page.keyboard.press("Escape");
      await expect(button(page, "打开侧栏")).toBeFocused();
    }
    expect(
      (await (await page.request.get("/api/memories")).json()).memories,
    ).toEqual([]);
  });

test("记住这条允许取消和修改，失败可重试，重复确认只新增一次", async ({
  page,
  baseURL,
}) => {
  const restore = await startChatModel(baseURL!, async (input, res) => {
    res.end(
      await modelResponse(
        input.phase === "plan" ? { kind: "stats" } : "填报进展\n".repeat(45),
      ).text(),
    );
  });
  try {
    await page.setViewportSize({ width: 390, height: 720 });
    await page.goto("/");
    const question = page.getByLabel("提问");
    await question.fill("周报先列风险");
    await question.press("Enter");
    await expect(page.getByRole("list", { name: "回答来源" })).toBeVisible();
    const url = page.url();
    await question.fill("未发送的草稿");
    const log = page.getByRole("log");
    await log.press("Home");
    await expect.poll(() => log.evaluate((el) => el.scrollTop)).toBe(0);
    const remember = page
      .getByRole("article", { name: "我" })
      .getByRole("button", { name: "记住这条" });
    let writes = 0;
    let release!: () => void;
    const wait = new Promise<void>((resolve) => (release = resolve));
    await page.route("/api/memories", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      if (++writes === 1) return route.fulfill({ status: 503 });
      await wait;
      await route.continue();
    });
    await remember.press("Enter");
    await expect(editor(page)).toHaveValue("周报先列风险");
    await button(page, "取消").press("Enter");
    await expect(remember).toBeFocused();
    await expect(page.getByText(/已保存/)).toHaveCount(0);
    expect(writes).toBe(0);
    await remember.press("Enter");
    await editor(page).fill("先列风险，再列成果");
    const save = button(page, "确认保存");
    await save.click();
    await expect(panel(page).getByRole("alert")).toContainText("失败");
    await expect(editor(page)).toHaveValue("先列风险，再列成果");
    await expect(page.getByText(/已保存/)).toHaveCount(0);
    await page.screenshot({ path: "test-results/memories-retry.png" });
    await save.dblclick();
    await expect(page.getByText("保存中…")).toBeVisible();
    await expect(page.getByText(/已保存/)).toHaveCount(0);
    release();
    await expect(panel(page)).toContainText("已保存");
    expect(writes).toBe(2);
    expect(
      (await (await page.request.get("/api/memories")).json()).memories,
    ).toEqual([{ id: expect.any(String), content: "先列风险，再列成果" }]);
    await button(page, "关闭记忆管理").press("Enter");
    await expect(remember).toBeFocused();
    await expect(page).toHaveURL(url);
    await expect(question).toHaveValue("未发送的草稿");
    expect(await log.evaluate((el) => el.scrollTop)).toBe(0);
  } finally {
    await restore();
  }
});

test("删除原对话保留偏好，新对话只在开启且未删除时使用记忆", async ({
  page,
  baseURL,
}) => {
  const calls: { phase: string; memories?: string[]; history?: unknown[] }[] =
    [];
  const restore = await startChatModel(baseURL!, async (input, res) => {
    calls.push(input);
    res.end(
      await modelResponse(
        input.phase === "plan" ? { kind: "stats" } : "本期填报统计",
      ).text(),
    );
  });
  const manage = button(page, "记忆管理");
  const toggle = page.getByRole("switch", { name: "个人记忆" });
  const close = button(page, "关闭记忆管理");
  async function ask(text: string, memories?: string[]) {
    await button(page, "新建对话").click();
    await page.getByLabel("提问").fill(text);
    await page.getByLabel("提问").press("Enter");
    await expect(page.locator(".assistant")).toContainText("本期填报统计");
    expect(calls).toHaveLength(2);
    const [plan, answer] = calls.splice(0);
    expect(plan.phase).toBe("plan");
    expect(plan.history).toEqual([]);
    expect(plan.memories).toBeUndefined();
    expect(answer.phase).toBe("answer");
    expect(answer.memories).toEqual(memories);
    if (!memories)
      expect(JSON.stringify([plan, answer])).not.toContain("先列风险");
  }
  try {
    await page.goto("/");
    await ask("按我的偏好列出本期填报情况");
    const remember = page
      .getByRole("article", { name: "我" })
      .getByRole("button", { name: "记住这条" });
    await remember.click();
    await editor(page).fill("先列风险");
    await button(page, "确认保存").click();
    await expect(panel(page)).toContainText("已保存");
    await close.click();
    page.once("dialog", (dialog) => dialog.accept());
    await button(page, "删除 按我的偏好列出本期填报情况").click();
    await expect(page).toHaveURL("/");
    await ask("第一轮", ["先列风险"]);
    await manage.click();
    await expect(panel(page)).toContainText("先列风险");
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await expect(panel(page)).toContainText("重新开启");
    await expect(button(page, "添加记忆")).toBeDisabled();
    await close.click();
    await ask("第二轮");
    await remember.click();
    await expect(panel(page)).toContainText("重新开启");
    await expect(button(page, "确认保存")).toHaveCount(0);
    await close.click();
    await manage.click();
    page.once("dialog", (dialog) => dialog.accept());
    await button(page, "删除记忆").click();
    await expect(panel(page)).toContainText("暂无记忆");
    await toggle.click();
    await expect(toggle).toBeChecked();
    await close.click();
    await expect(page.getByRole("log")).toContainText("第二轮");
    await ask("第三轮");
  } finally {
    await restore();
  }
});

test("换号和登录失效后清除未提交的记忆，旧标签页不能写入新账号", async ({
  page,
  context,
  baseURL,
}) => {
  const writes: string[] = [];
  page.on("request", (req) => {
    if (req.url().endsWith("/api/memories") && req.method() === "POST")
      writes.push(req.postData()!);
  });
  await page.goto("/");
  for (const mode of ["换号", "过期"]) {
    await button(page, "记忆管理").click();
    await button(page, "添加记忆").click();
    await editor(page).fill("私密草稿");
    if (mode === "换号") await signIn(page.request, baseURL!, "member-b");
    else await context.clearCookies();
    await button(page, "确认保存").click();
    if (mode === "换号")
      await expect(page.locator(".chat-sidebar summary")).toContainText(
        "member-b",
      );
    else await expect(page).toHaveURL(/\/login/);
    await expect(editor(page)).toHaveCount(0);
  }
  expect(writes).toEqual([]);
});
