import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { modelResponse } from "../fixtures";
import { startChatModel } from "./chat-server";
import { test, expect, signIn, type Page } from "./login";

let member: string;
test.beforeEach(async ({ page, baseURL }) => {
  member = "history-" + randomUUID();
  const data = { username: member, password: randomUUID() };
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
const titles = (page: Page) =>
  page
    .getByRole("navigation", { name: "历史对话" })
    .locator("button[aria-current]");

async function ask(page: Page, question: string) {
  const input = page.getByRole("textbox", { name: "提问" });
  await input.fill(question);
  await input.press("Enter");
  await expect(page.locator(".user").last()).toHaveText(question);
  await expect(
    page.getByRole("article", { name: "助手" }).last(),
  ).toContainText("完整回答");
}

async function completedModel(baseURL: string) {
  return startChatModel(baseURL, async (input, res) => {
    res.end(
      await modelResponse(
        input.phase === "plan" ? { kind: "stats" } : "完整回答",
      ).text(),
    );
  });
}

test("新建、改名、追问和刷新后顺序正确，重登和另一浏览器窄屏可续聊", async ({
  page,
  browser,
  baseURL,
}) => {
  const restore = await completedModel(baseURL!);
  const other = await browser.newPage({
    baseURL,
    viewport: { width: 390, height: 720 },
  });
  try {
    await page.goto("/");
    await button(page, "新建对话").click();
    await button(page, "新建对话").click();
    expect(await (await page.request.get("/api/conversations")).json()).toEqual(
      [],
    );
    await ask(page, "本期填报");
    const original = page.url();
    expect(original).toMatch(/\?conversation=[a-f0-9-]+$/);
    const answerId = await page.locator(".assistant").getAttribute("id");
    expect(answerId).toMatch(/^message-[a-f0-9-]+$/);
    await button(page, "新建对话").click();
    await expect(page).toHaveURL("/");
    await ask(page, "本期风险");
    await expect(titles(page)).toHaveText(["本期风险", "本期填报"]);
    page.once("dialog", (dialog) => dialog.accept("填报统计"));
    await button(page, "重命名 本期填报").click();
    await expect(titles(page)).toHaveText(["填报统计", "本期风险"]);
    await ask(page, "有哪些延期？");
    await expect(titles(page)).toHaveText(["本期风险", "填报统计"]);
    await page.getByLabel("提问").fill("仅风险草稿");
    await button(page, "填报统计").click();
    await expect(page.getByLabel("提问")).toHaveValue("");
    await expect(page).toHaveURL(original);
    await ask(page, "哪些还没填？");
    await expect(titles(page)).toHaveText(["填报统计", "本期风险"]);
    await page.reload();
    await expect(page.locator(".user")).toHaveText([
      "本期填报",
      "哪些还没填？",
    ]);
    await expect(page.locator("#" + answerId)).toContainText("完整回答");
    await page.locator(".chat-sidebar summary").click();
    await button(page, "退出登录").click();
    await expect(page).toHaveURL("/login");
    await signIn(page.request, baseURL!, member);
    await page.goto("/");
    await expect(page.getByRole("log")).toHaveCount(0);
    await button(page, "本期风险").click();
    await expect(page.locator(".user")).toHaveText([
      "本期风险",
      "有哪些延期？",
    ]);
    await ask(page, "列出风险");

    await signIn(other.request, baseURL!, member);
    await other.goto("/");
    await button(other, "打开侧栏").click();
    await expect(titles(other)).toHaveText(["本期风险", "填报统计"]);
    await button(other, "填报统计").click();
    await expect(other.getByRole("dialog")).toBeHidden();
    await expect(other.locator(".user")).toHaveText([
      "本期填报",
      "哪些还没填？",
    ]);
    await ask(other, "本期已填？");
    await expect(other.locator(".user")).toHaveCount(3);
  } finally {
    await other.close();
    await restore();
  }
  await page.reload();
  await expect(page.getByRole("article", { name: "助手" })).toHaveCount(3);
  await expect(page.getByRole("log")).toContainText("完整回答");
});

test("窄屏取消删除保留消息，确认后回空态，旧网址与无效标识不能恢复", async ({
  page,
  baseURL,
}) => {
  const restore = await startChatModel(baseURL!, (_input, res) =>
    res.writeHead(503).end(),
  );
  await page.setViewportSize({ width: 390, height: 740 });
  try {
    await page.goto("/");
    await page.getByLabel("提问").fill("移除的问题");
    await page.getByLabel("提问").press("Enter");
    await expect(page.getByRole("log")).toContainText("暂时无法生成回答");
    await page.reload();
    await expect(page.getByRole("log")).toContainText("回答未完成");
  } finally {
    await restore();
  }
  const old = page.url();
  await button(page, "打开侧栏").click();
  let warning = "";
  page.once("dialog", (dialog) => {
    warning = dialog.message();
    return dialog.dismiss();
  });
  await button(page, "删除 移除的问题").click();
  expect(warning).toMatch(/消息.*引用.*独立保存.*长期记忆.*保留/);
  await expect(titles(page)).toHaveText(["移除的问题"]);
  await button(page, "关闭侧栏").click();
  await expect(page.getByRole("log")).toContainText("移除的问题");
  await button(page, "打开侧栏").click();
  page.once("dialog", (dialog) => dialog.accept());
  await button(page, "删除 移除的问题").click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(page).toHaveURL("/");
  await expect(page.getByRole("log")).toHaveCount(0);
  expect(await (await page.request.get("/api/conversations")).json()).toEqual(
    [],
  );
  for (const url of [old, "/?conversation=invalid"]) {
    await page.goto(url);
    await expect(page).toHaveURL("/");
    await expect(page.locator("body")).not.toContainText("移除的问题");
  }
});

test("快速切换丢弃迟到的详情，成员和管理员换号后无法打开旧会话", async ({
  page,
  baseURL,
}) => {
  const restore = await completedModel(baseURL!);
  try {
    await page.goto("/");
    await ask(page, "成员的私有提问");
    const old = page.url();
    const id = new URL(old).searchParams.get("conversation");
    await button(page, "新建对话").click();
    await ask(page, "第二个问题");
    const path = "/api/conversations/" + id;
    let release!: () => void;
    const wait = new Promise<void>((resolve) => (release = resolve));
    const delayed = new Promise<void>((done) => {
      page.route(path, async (route) => {
        const response = await route.fetch();
        await wait;
        await route.fulfill({ response });
        done();
      });
    });
    const requested = page.waitForRequest(path);
    await button(page, "成员的私有提问").click();
    await requested;
    await button(page, "第二个问题").click();
    await expect(page.locator(".user")).toHaveText("第二个问题");
    release();
    await delayed;
    await expect(page.locator(".user")).toHaveText("第二个问题");
    await page.unroute(path);
    const current = new URL(page.url()).searchParams.get("conversation");
    const deleted = await page.request.delete("/api/conversations/" + current, {
      headers: { origin: baseURL! },
    });
    expect(deleted.ok()).toBe(true);
    const input = page.getByRole("textbox", { name: "提问" });
    await input.fill("会话已在别处删除");
    await input.press("Enter");
    await expect(page).toHaveURL("/");
    await expect(page.getByRole("log")).toHaveCount(0);
    await expect(titles(page)).toHaveText(["成员的私有提问"]);
    for (const account of ["member-b", "admin"]) {
      await signIn(page.request, baseURL!, account);
      await page.goto(old);
      await expect(page).toHaveURL("/");
      await expect(page.locator(".chat-sidebar summary")).toContainText(
        account,
      );
      await expect(page.locator("body")).not.toContainText("成员的私有提问");
      await expect(page.getByRole("log")).toHaveCount(0);
    }
  } finally {
    await restore();
  }
});

test("另一标签页打开生成中的历史，既能收到完成状态，也能停止和重试", async ({
  page,
  baseURL,
  context,
}) => {
  let pending: ServerResponse;
  const restore = await startChatModel(baseURL!, async (input, res) => {
    if (input.phase === "plan")
      return res.end(await modelResponse({ kind: "stats" }).text());
    pending = res;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"部分回答"}}]}\n\n');
  });
  try {
    const other = await context.newPage();
    await page.goto("/");
    for (const action of ["等待", "停止"]) {
      await page.getByLabel("提问").fill(action);
      await page.getByLabel("提问").press("Enter");
      await expect(page.locator(".assistant").last()).toContainText("部分回答");
      await other.goto(page.url());
      await expect(button(other, "停止生成")).toBeVisible();
      if (action === "等待") {
        pending!.end("data: [DONE]\n\n");
        await expect(other.locator(".assistant").last()).toContainText(
          "部分回答",
        );
      } else {
        await button(other, "停止生成").click();
        await expect(other.getByRole("log")).toContainText("已停止");
        await button(other, "重试").click();
        await expect(other.locator(".assistant").last()).toContainText(
          "部分回答",
        );
        await button(other, "新建对话").click();
        await expect(other.getByRole("log")).toHaveCount(0);
        await expect.poll(() => pending!.destroyed).toBe(true);
      }
    }
  } finally {
    await restore();
  }
});
