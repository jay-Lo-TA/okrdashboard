import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { startChatModel } from "./chat-server";
import { test, expect, signIn } from "./login";
import { modelResponse } from "../fixtures";

const member = "chat-" + randomUUID();
test.use({ account: member });
test.beforeAll(async ({ request, baseURL }) => {
  await signIn(request, baseURL!);
  const headers = { origin: baseURL! };
  const data = { username: member, password: randomUUID() };
  const created = await request.post("/api/admin/members", { headers, data });
  expect(created.ok()).toBe(true);
  const login = await request.post("/api/session", {
    headers,
    data: { ...data, newPassword: "test-password-123" },
  });
  expect(login.ok()).toBe(true);
});

test("空白和选词时不发送，未配置模型和限流不妨碍查看看板", async ({ page }) => {
  let sent = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/chat") sent++;
  });
  await page.goto("/");
  const input = page.getByLabel("提问");
  const send = page.getByRole("button", { name: "发送" });
  await input.fill(" \n ");
  await input.press("Enter");
  await expect(send).toBeDisabled();
  await input.fill("本期");
  await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await input.dispatchEvent("keydown", { key: "Enter", keyCode: 229 });
  await input.press("Shift+Enter");
  await input.pressSequentially("OKR");
  await expect(input).toHaveValue("本期\nOKR");
  await expect(send).toBeEnabled();
  expect(sent).toBe(0);
  await input.press("Enter");
  await expect(page.getByRole("log")).toContainText("尚未配置默认对话模型");
  await page.route("/api/chat", (route) =>
    route.fulfill({
      status: 429,
      json: { error: "提问过于频繁，请一分钟后重试。" },
    }),
  );
  await page.getByRole("button", { name: "重试" }).click();
  await expect(page.getByRole("log")).toContainText("提问过于频繁");
  await expect(page.getByRole("article", { name: "我" })).toHaveCount(1);
  await page.route("/api/chat", () => {});
  await page.getByRole("button", { name: "重试" }).click();
  await expect(page.getByRole("log")).toContainText("正在生成");
  await page.getByRole("button", { name: "停止生成" }).click();
  await expect(page.getByRole("log")).toContainText("已停止");
  await page.getByRole("link", { name: "进度日志" }).click();
  await expect(page.locator("#report-view")).toBeVisible();
});

test("旧标签页不能把上一账号的草稿发送给新账号", async ({ page, baseURL }) => {
  const sent: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/chat")
      sent.push(request.url());
  });
  await page.goto("/");
  const input = page.getByLabel("提问");
  await input.fill("旧账号草稿");
  await signIn(page.request, baseURL!, "member-b");
  await input.press("Enter");
  await expect(page.locator(".chat-sidebar summary")).toContainText("member-b");
  await expect(input).toHaveValue("");
  await expect(page.getByRole("log")).toHaveCount(0);
  expect(sent).toEqual([]);
});

test("超时与站内断流可重试，最终结果替换流式草稿", async ({ page }) => {
  const sent: Record<string, unknown>[] = [];
  await page.route("/api/chat", async (route) => {
    const input = route.request().postDataJSON();
    sent.push(input);
    const events = [
      {
        type: "start",
        requestId: input.requestId,
        conversationId: "abc",
        questionId: "q",
        answerId: "a",
        attempt: sent.length,
        started: true,
      },
      { type: "delta", content: "未校验的片段" },
    ];
    const done =
      sent.length === 1
        ? {
            type: "done",
            status: "failed",
            code: "timeout",
            error: "回答超时，请重试。",
          }
        : {
            type: "done",
            status: "completed",
            content: "请重新查询。",
            sources: [],
          };
    await route.fulfill({
      contentType: "application/x-ndjson",
      body: (sent.length === 2 ? events : [...events, done])
        .map((item) => JSON.stringify(item) + "\n")
        .join(""),
    });
  });
  await page.goto("/");
  const input = page.getByLabel("提问");
  await input.fill("本期");
  await input.press("Enter");
  const log = page.getByRole("log");
  for (const error of ["回答超时", "连接中断"]) {
    await expect(log).toContainText(error);
    await page.getByRole("button", { name: "重试" }).click();
  }
  await expect(log).toContainText("请重新查询。");
  await expect(log).not.toContainText("未校验的片段");
  expect(sent.slice(1)).toEqual(
    [1, 2].map((retryAttempt) => ({
      ...sent[0],
      conversationId: "abc",
      retryAttempt,
    })),
  );
});

test.describe("站内问答与本地模拟模型", () => {
  const stream = (content: string) =>
    "data: " +
    JSON.stringify({
      choices: [{ delta: { content, reasoning_content: "内部推理" } }],
    }) +
    "\n\n";
  let answer: (response: ServerResponse) => void;
  let restore: () => Promise<void>;
  test.beforeAll(async ({ baseURL }) => {
    restore = await startChatModel(baseURL!, async (input, res) => {
      if (input.phase === "plan") {
        res.end(await modelResponse({ kind: "stats" }).text());
      } else answer(res);
    });
  });
  test.afterAll(async () => restore?.());

  test("普通对话延续同一阅读计划，不展示业务来源", async ({
    page,
    baseURL,
  }) => {
    await signIn(page.request, baseURL!, "member-a");
    await page.goto("/");
    const box = page.getByLabel("提问");
    for (const [question, text] of [
      ["帮我本周安排一个阅读计划", "每晚阅读一章"],
      ["压缩到三天", "三天读完七章"],
    ]) {
      const payload = await modelResponse(text).text();
      answer = (res) => res.end(payload);
      await box.fill(question);
      await box.press("Enter");
      await expect(page.locator(".assistant").last()).toContainText(text);
    }
    await expect(page.locator(".assistant")).toHaveCount(2);
    await expect(page.getByRole("list", { name: "回答来源" })).toHaveCount(0);
    await expect(page.getByRole("log")).not.toContainText(/负责人|填写率|周报/);
  });

  test("规划个人活动和撰写模板不启动受限分析", async ({ page, baseURL }) => {
    await signIn(page.request, baseURL!, "member-a");
    await page.goto("/");
    const payload = await modelResponse("个人建议").text();
    answer = (res) => res.end(payload);
    for (const question of [
      "请为我制定两周旅行计划，列出可能的风险",
      "想写一份读书周报，请提供模板",
    ]) {
      const box = page.getByLabel("提问");
      await box.fill(question);
      await box.press("Enter");
      await expect(page.locator(".user").last()).toHaveText(question);
      await expect(page.locator(".assistant").last()).toContainText("个人建议");
      await expect(page.getByLabel("发送")).toBeVisible();
    }
    await expect(page.locator(".assistant a,.assistant details")).toHaveCount(
      0,
    );
  });

  test("首次流式发送、追问整段返回共用会话，阅读旧消息时不抢滚动", async ({
    page,
  }) => {
    let pending: ServerResponse;
    answer = (res) => {
      pending = res;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(stream("第一段中文\n" + "进展\n".repeat(40)));
    };
    await page.setViewportSize({ width: 390, height: 620 });
    await page.goto("/");
    const input = page.getByLabel("提问");
    const log = page.getByRole("log");
    const sources = page.getByRole("list", { name: "回答来源" });
    await input.fill("本期谁还没填？");
    await input.press("Enter");
    await expect(log).toContainText("第一段中文");
    await expect(sources).toHaveCount(0);
    await expect
      .poll(() => log.evaluate((el) => el.scrollTop))
      .toBeGreaterThan(0);
    await log.press("Home");
    await expect.poll(() => log.evaluate((el) => el.scrollTop)).toBe(0);
    pending!.end(stream("最后一段") + "data: [DONE]\n\n");
    await expect(sources).toContainText("2026-10-26");
    await expect(log).toContainText("最后一段");
    expect(await log.evaluate((el) => el.scrollTop)).toBe(0);
    await expect(log).not.toContainText("内部推理");
    answer = async (res) => res.end(await modelResponse("完整回答").text());
    await input.fill("那已填的呢？");
    await page.getByRole("button", { name: "发送" }).click();
    await expect(log).toContainText("完整回答");
    await expect(sources).toHaveCount(2);
    await expect(page.getByRole("article")).toHaveCount(4);
    const list = await (await page.request.get("/api/conversations")).json();
    const rows = list.filter(
      (c: { title: string }) => c.title === "本期谁还没填？",
    );
    expect(rows).toHaveLength(1);
    const detail = await (
      await page.request.get("/api/conversations/" + rows[0].id)
    ).json();
    expect(detail.messages).toHaveLength(4);
    await page.screenshot({ path: "test-results/chat-mobile.png" });
  });

  test("停止、上游断流后重试均复用同一问题", async ({ page }) => {
    let calls = 0;
    answer = (res) => {
      calls++;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(stream("部分回答"));
      if (calls === 2) res.end();
      if (calls === 3) res.end(stream("最终回答") + "data: [DONE]\n\n");
    };
    await page.goto("/");
    const input = page.getByLabel("提问");
    await input.fill("填报情况");
    await input.press("Enter");
    const log = page.getByRole("log");
    await expect(log).toContainText("部分回答");
    const stopped = page.waitForResponse("/api/chat/stop");
    await page.getByRole("button", { name: "停止生成" }).click();
    expect((await stopped).ok()).toBe(true);
    for (const message of ["已停止", "暂时无法生成回答"]) {
      await expect(log).toContainText(message);
      await page.getByRole("button", { name: "重试" }).click();
    }
    await expect(log).toContainText("最终回答");
    await expect(page.getByRole("article")).toHaveCount(2);
    await expect(page.getByRole("list", { name: "回答来源" })).toBeVisible();
    const [current] = await (
      await page.request.get("/api/conversations")
    ).json();
    const detail = await (
      await page.request.get("/api/conversations/" + current.id)
    ).json();
    expect(detail.messages).toHaveLength(2);
    expect(detail.messages[1]).toMatchObject({
      attempt: 3,
      status: "completed",
    });
    await page.screenshot({ path: "test-results/chat-desktop.png" });
  });

  test("生成时退出换号和登录失效均丢弃消息与草稿", async ({
    page,
    baseURL,
    context,
  }) => {
    let pending: ServerResponse;
    answer = (res) => {
      pending = res;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(stream("原账号回复"));
    };
    for (const action of ["退出", "失效"]) {
      if (action === "失效") await signIn(page.request, baseURL!, member);
      await page.goto("/");
      const input = page.getByLabel("提问");
      await input.fill("原账号问题");
      await input.press("Enter");
      await expect(page.getByRole("log")).toContainText("原账号回复");
      await input.fill("原账号草稿");
      if (action === "退出") {
        await page.locator(".chat-sidebar summary").click();
        await page.getByRole("button", { name: "退出登录" }).click();
      } else {
        await context.clearCookies();
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      }
      await expect(page).toHaveURL(/\/login/);
      await expect.poll(() => pending!.destroyed).toBe(true);
      await signIn(page.request, baseURL!, "member-b");
      await page.goto("/");
      await expect(input).toHaveValue("");
      await expect(page.getByRole("log")).toHaveCount(0);
    }
  });

  for (const action of ["异地改密", "管理员停用"])
    test(`${action}后旧登录收不到迟到的回答片段`, async ({
      page,
      request,
      baseURL,
    }) => {
      await signIn(request, baseURL!);
      const headers = { origin: baseURL! };
      const data = { username: "late-" + randomUUID(), password: randomUUID() };
      const created = await request.post("/api/admin/members", {
        headers,
        data,
      });
      expect(created.status()).toBe(201);
      const { id } = await created.json();
      const password = randomUUID();
      const login = await page.request.post("/api/session", {
        headers,
        data: { ...data, newPassword: password },
      });
      expect(login.status()).toBe(200);
      let pending: ServerResponse;
      answer = (res) => {
        pending = res;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(stream("撤销前的片段"));
      };
      await page.goto("/");
      await page.getByLabel("提问").fill("本期填报情况");
      await page.getByLabel("提问").press("Enter");
      await expect(page.getByRole("log")).toContainText("撤销前的片段");
      const revoked =
        action === "异地改密"
          ? await request.post("/api/session", {
              headers,
              data: {
                username: data.username,
                password,
                newPassword: randomUUID(),
              },
            })
          : await request.post(`/api/admin/members/${id}/disable`, { headers });
      expect(revoked.status()).toBe(200);
      expect((await page.request.get("/api/session")).status()).toBe(401);
      // The browser may navigate away before Playwright can read its response.
      // The upstream must close without us sending any more data or EOF.
      await expect.poll(() => pending!.destroyed).toBe(true);
      expect(pending!.writableEnded).toBe(false);
      await expect(page).toHaveURL(/\/login/);
      await expect(page.getByRole("log")).toHaveCount(0);
    });
});
