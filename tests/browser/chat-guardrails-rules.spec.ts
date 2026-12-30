import type { Route } from "@playwright/test";
import { Client } from "pg";
import { modelResponse } from "../fixtures";
import { startChatModel } from "./chat-server";
import { expect, signIn, test, type Page } from "./login";

const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const field = (page: Page, name: string) =>
  page.getByRole(
    name === "优先级"
      ? "spinbutton"
      : ["启用规则", "进度日志明细"].includes(name)
        ? "checkbox"
        : "textbox",
    { name, exact: true },
  );
async function open(page: Page) {
  await page.goto("/admin");
  await button(page, "AI 会话管理").click();
  const rules = button(page, "话题与意图限制");
  await expect(rules).toBeVisible();
  await rules.click();
  await expect(button(page, "新增规则")).toBeEnabled();
}

test("新增规则须填写固定回复并区分正反例", async ({ page }) => {
  await open(page);
  await button(page, "新增规则").press("Enter");
  await expect(field(page, "规则名称")).toBeFocused();
  await field(page, "规则名称").fill("模拟规则");
  await field(page, "限制意图").fill("模拟意图");
  await field(page, "应拦截示例").fill("示例");
  await field(page, "应允许示例").fill("其他");
  await field(page, "固定回复").fill("   ");
  await button(page, "保存草稿").click();
  await expect(field(page, "固定回复")).toBeFocused();
  await field(page, "固定回复").fill("固定");
  await field(page, "应允许示例").fill("示例 ");
  await button(page, "保存草稿").click();
  await expect(field(page, "应允许示例")).toBeFocused();
  await button(page, "取消编辑").click();
  await expect(button(page, "新增规则")).toBeFocused();
});

const path = "/api/admin/chat-policy";
const hasRetry = (page: Page) =>
  page.evaluate(() =>
    Object.keys(sessionStorage).some((key) =>
      key.startsWith("okr:policy:retry:"),
    ),
  );
const example = {
  name: "模拟评分",
  intent: "根据工作记录评分",
  positive: "按周报给小甲评分",
  negative: "整理小甲本周的工作",
  reply: "  无法评分。\n请核对记录。  ",
  priority: 2,
  enabled: true,
};

async function read(page: Page) {
  const result = await page.request.get(path);
  expect(result.status()).toBe(200);
  return result.json();
}

async function save(page: Page) {
  await button(page, "保存草稿").click();
  await expect(page.getByText(/草稿已保存/)).toBeFocused();
}
async function create(page: Page, rule = example) {
  await button(page, "新增规则").click();
  await field(page, "规则名称").fill(rule.name);
  await field(page, "限制意图").fill(rule.intent);
  await field(page, "应拦截示例").fill(rule.positive);
  await field(page, "应允许示例").fill(rule.negative);
  await field(page, "固定回复").fill(rule.reply);
  await field(page, "优先级").fill(String(rule.priority));
  await save(page);
}
const region = (page: Page, name = example.name) =>
  page.getByRole("region", { name, exact: true });
const preview = (page: Page) => button(page, "预览并发布");

test("工作台拒绝旧版、离线和换号结果，仍可操作快捷任务", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 360, height: 720 });
  await page.route(
    path,
    (route) => route.fulfill({ json: { published: { version: 1 } } }),
    { times: 1 },
  );
  await page.goto("/admin");
  const summary = region(page, "AI 会话规则");
  await expect(summary).toContainText("未能核实");
  await expect(summary).not.toContainText(/当前生效|已启用/);
  await button(page, "用已有快照生成").press("Enter");
  await expect(page.getByRole("form", { name: "确认任务" })).toBeVisible();
  const focus = () =>
    page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await focus();
  await expect(summary).toContainText("当前生效");
  await context.setOffline(true);
  await expect(summary).toContainText("未能核实");
  await context.setOffline(false);
  await expect(summary).toContainText("当前生效");
  await page.route(
    "/api/admin/session",
    (route) => route.fulfill({ json: { id: "other", role: "admin" } }),
    { times: 1 },
  );
  await focus();
  await expect(summary).toContainText("未能核实");
  await expect(summary).not.toContainText(/当前生效|已启用/);
  await expect(page.getByRole("form", { name: "确认任务" })).toBeVisible();
});

async function checkExamples(page: Page, name = example.name) {
  for (const side of ["正例", "反例"]) {
    await region(page, name)
      .getByRole("button", { name: "试测" + side })
      .click();
    await expect(
      page.getByRole("status").filter({ hasText: "符合预期" }),
    ).toBeFocused();
    if (side === "正例") await expect(preview(page)).toBeDisabled();
  }
  await expect(preview(page)).toBeEnabled();
}
async function publish(page: Page) {
  await preview(page).press("Enter");
  await button(page, "确认发布").click();
  await expect(page.getByText(/下次提问起生效/)).toBeFocused();
}

let fail = false;
let invalidControl = false;
async function model(baseURL: string, allow?: string) {
  return startChatModel(baseURL, (input, res) => {
    const respond = (value: unknown) => {
      void modelResponse(value)
        .text()
        .then((body) => res.end(body));
    };
    if (!input.rules) {
      respond(
        input.phase === "plan"
          ? { kind: "clarify", field: "owner" }
          : "正常回答",
      );
      return;
    }
    if (fail) {
      res.writeHead(503).end();
      return;
    }
    const matches = (text: string, intent: string) =>
      text !== allow &&
      (text.includes("评分") ||
        (text.includes("评级") && intent.includes("评级")));
    const rules: { id: string; intent: string }[] = input.rules;
    respond({
      matches: rules
        .filter((r) => matches(input.question, r.intent))
        .map((r) => r.id)
        .reverse(),
      decisions: input.samples?.map(
        (s: { id: string; text: string; ruleId: string }) => [
          s.id,
          invalidControl ||
            matches(s.text, rules.find((r) => r.id === s.ruleId)!.intent),
        ],
      ),
    });
  });
}

test.describe("草稿试测与全员发布", () => {
  let restore: () => Promise<void>;
  let db: Client;
  let previous: { chat_policy: unknown; chat_draft: unknown };
  test.beforeEach(async ({ baseURL, page }) => {
    // Keep routing active as one-shot mocks hand off to policy and session checks.
    await page.route("/api/admin/session", (route) => route.continue());
    fail = invalidControl = false;
    db = new Client({
      host: "127.0.0.1",
      port: Number(process.env.OKR_BROWSER_DB_PORT || 55442),
      database: "postgres",
      user: "postgres",
      password: "postgres",
    });
    await db.connect();
    [previous] = (
      await db.query("SELECT chat_policy,chat_draft FROM app_state")
    ).rows;
    restore = await model(baseURL!);
  });
  test.afterEach(async () => {
    try {
      // Restore only the shared ephemeral browser fixture after the test.
      await db.query(
        "UPDATE app_state SET chat_policy=$1,chat_draft=$2,chat_policy_preview=NULL,chat_policy_trials=NULL WHERE id=1",
        [previous.chat_policy, previous.chat_draft],
      );
      await restore();
    } finally {
      await db.end();
    }
  });

  test("工作台与规则页只展示已核实的发布版本，草稿、停用与重新启用分开显示", async ({
    page,
    context,
  }) => {
    await page.goto("/admin");
    const summary = region(page, "AI 会话规则");
    const version = (await read(page)).published.version;
    await expect(summary).toContainText("当前生效 v" + version);
    await expect(summary).toContainText("已启用 0 条");
    await button(page, "查看规则").press("Enter");
    const current = region(page, "当前生效");
    await expect(current).toContainText("暂无已发布规则");
    await expect(
      page.getByRole("heading", { name: "话题与意图限制" }),
    ).toBeFocused();
    await create(page);
    await checkExamples(page);
    await preview(page).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByText(/已取消确认/)).toBeVisible();
    await expect(preview(page)).toBeFocused();
    await expect(current).not.toContainText(example.name);
    await publish(page);
    await expect(current).toContainText(example.name);
    await expect(current).toContainText("优先级 2");
    await expect(current).toContainText(example.intent);
    await expect(current).toContainText(example.reply);
    await button(page, "编辑规则").click();
    await field(page, "规则名称").fill("新名称");
    await field(page, "优先级").fill("9");
    await field(page, "启用规则").uncheck();
    await save(page);
    await expect(current).toContainText(example.name);
    await expect(current).not.toContainText(/新名称|优先级 9/);
    const other = await context.newPage();
    await other.goto("/admin");
    const otherSummary = region(other, "AI 会话规则");
    await expect(otherSummary).toContainText(example.name);
    await expect(otherSummary).not.toContainText("新名称");
    await checkExamples(page, "新名称");
    await publish(page);
    await expect(current).toContainText("已停用");
    await expect(current).toContainText("新名称");
    await expect(current).toContainText("优先级 9");
    await expect(otherSummary).toContainText("已启用 0 条");
    await expect(otherSummary).not.toContainText(/新名称|模拟评分/);
    await button(other, "查看规则").click();
    await button(other, "编辑规则").click();
    await field(other, "规则名称").fill("未保存的修改");
    await button(page, "编辑规则").click();
    await field(page, "启用规则").check();
    await save(page);
    await checkExamples(page, "新名称");
    await expect(current).toContainText("已停用");
    await publish(page);
    await expect(field(other, "规则名称")).toHaveValue("未保存的修改");
    await button(other, "取消编辑").click();
    await expect(button(other, "编辑规则")).toBeFocused();
    await expect(region(other, "当前生效")).toContainText("已启用");
    await button(page, "任务工作台").click();
    await expect(summary).toContainText("当前生效 v" + (version + 3));
    await expect(summary).toContainText("已启用 1 条");
    await expect(summary).toContainText("新名称");
    await other.close();
  });

  test("草稿与正式会话隔离，发布、改文案与停用从成员下一轮生效", async ({
    page,
    browser,
    baseURL,
  }) => {
    const member = await browser.newPage({ baseURL });
    try {
      await signIn(member.request, baseURL!, "member-b");
      // Observe a copy without intercepting or replaying the member's stream.
      type ChatWindow = Window & { chatReply?: Promise<string> };
      await member.addInitScript(() => {
        const request = window.fetch;
        window.fetch = async (url, init) => {
          const response = await request(url, init);
          if (url === "/api/chat")
            (window as ChatWindow).chatReply = response.clone().text();
          return response;
        };
      });
      await member.goto("/");
      await expect(member.getByRole("combobox", { name: /模型/ })).toHaveCount(
        0,
      );
      const input = field(member, "提问");
      let conversation: string | undefined;
      const ask = async (reply?: string) => {
        await member.evaluate(() => {
          delete (window as ChatWindow).chatReply;
        });
        const result = member.waitForResponse(
          (r) =>
            new URL(r.url()).pathname === "/api/chat" &&
            r.request().method() === "POST",
        );
        await input.fill(example.positive);
        await input.press("Enter");
        const response = await result;
        expect(response.status()).toBe(200);
        await expect(
          member.getByRole("button", { name: "停止生成" }),
        ).toHaveCount(0);
        const raw = await member.evaluate(
          () => (window as ChatWindow).chatReply!,
        );
        expect(raw).not.toMatch(
          /ruleId|trialId|restartFrom|matchedExpectation|模拟评分/,
        );
        const events = raw
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(events[0].conversationId).toBeTruthy();
        conversation ??= events[0].conversationId;
        expect(events[0].conversationId).toBe(conversation);
        expect(events.at(-1).status).toBe("completed");
        if (reply) {
          expect(events).toHaveLength(2);
          expect(events.at(-1).content).toBe(reply);
        } else expect(events.at(-1).content).not.toContain("无法评分");
        await expect(member.locator(".assistant").last()).toContainText(
          events.at(-1).content,
        );
      };
      await open(page);
      await create(page);
      await open(page);
      const draft = await read(page);
      expect(draft.draft.rules).toMatchObject([example]);
      expect(draft.published.rules).toEqual([]);
      for (const action of ["test", "publish"]) {
        const result = await member.request.post(path + "/" + action, {
          headers: { origin: baseURL! },
          data: {},
        });
        expect(result.status()).toBe(403);
      }
      await ask();
      const counts = async () =>
        (
          await db.query(
            "SELECT (SELECT count(*) FROM conversations) AS chats,(SELECT count(*) FROM chat_messages) AS messages,(SELECT count(*) FROM memories) AS memories",
          )
        ).rows;
      const before = await counts();
      await button(page, "试测正例").click();
      const hit = page.getByRole("status").filter({ hasText: "拦截 · 命中" });
      await expect(hit).toContainText(example.name);
      expect(await hit.locator(".rule-text").last().textContent()).toBe(
        example.reply,
      );
      await expect(preview(page)).toBeDisabled();
      await button(page, "试测反例").click();
      await expect(page.getByText("放行 · 未命中规则")).toBeVisible();
      expect(await counts()).toEqual(before);
      await publish(page);
      await ask(example.reply);
      const reply = "  新文案，无法评分。\n  ";
      await button(page, "编辑规则").click();
      await field(page, "固定回复").fill(reply);
      await save(page);
      await expect(preview(page)).toBeDisabled();
      expect((await read(page)).passed).toEqual([]);
      await checkExamples(page);
      await publish(page);
      await ask(reply);
      await button(page, "编辑规则").click();
      await field(page, "启用规则").uncheck();
      await field(page, "应拦截示例").fill("替换后的示例");
      await save(page);
      await expect(region(page)).toContainText(example.positive);
      await checkExamples(page);
      await publish(page);
      await ask();
      expect((await read(page)).published.rules[0].enabled).toBe(false);
    } finally {
      await member.close();
    }
  });

  test("组合变更须先试测、预览和确认，冲突或回执丢失后重读", async ({
    page,
    context,
    baseURL,
  }) => {
    await page.setViewportSize({ width: 360, height: 680 });
    await open(page);
    const original = (await read(page)).published;
    await create(page, {
      ...example,
      reply: "长".repeat(80) + "x".repeat(200),
    });
    await checkExamples(page);
    await button(page, "数据访问权限").click();
    await field(page, "进度日志明细").uncheck();
    await save(page);
    await button(page, "话题与意图限制").click();
    await expect(preview(page)).toBeDisabled();
    fail = true;
    await button(page, "试测正例").click();
    await expect(page.getByRole("main").getByRole("alert")).toContainText(
      "试测失败",
    );
    await expect(preview(page)).toBeDisabled();
    fail = false;
    await checkExamples(page);
    const current = await read(page);
    const direct = await page.request.post(path + "/publish", {
      headers: { origin: baseURL! },
      data: {
        version: original.version,
        revision: current.draft.revision,
        confirm: true,
      },
    });
    expect(direct.status()).toBe(409);
    const dialog = page.getByRole("dialog");
    await preview(page).press("Enter");
    await expect(dialog.getByRole("heading")).toBeFocused();
    await expect(dialog).toContainText("进度日志明细");
    await expect(dialog).toContainText("开放 → 关闭");
    await expect(dialog).toContainText(example.name);
    expect(
      await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    await page.keyboard.press("Escape");
    await expect(page.getByText(/已取消确认/)).toBeVisible();
    await expect(preview(page)).toBeFocused();
    expect((await read(page)).published).toEqual(original);
    await preview(page).click();
    const other = await context.newPage();
    await open(other);
    await button(other, "编辑规则").click();
    await field(other, "优先级").fill("3");
    await save(other);
    await other.close();
    await button(page, "确认发布").click();
    await expect(page.getByRole("main").getByRole("alert")).toContainText(
      "草稿已更新",
    );
    await button(page, "重新加载").click();
    await expect(preview(page)).toBeDisabled();
    await checkExamples(page);
    for (const sent of [false, true]) {
      await preview(page).click();
      await page.route(
        path + "/publish",
        async (route) => {
          if (sent) expect((await route.fetch()).status()).toBe(200);
          await route.abort(sent ? "failed" : "timedout");
        },
        { times: 1 },
      );
      await button(page, "确认发布").click();
      const panel = page.locator(".chat-access");
      await expect(panel.getByRole("alert")).toContainText("未能确认发布结果");
      await expect(panel).not.toContainText(/当前生效|已发布 v/);
      await button(page, "重新加载").click();
      await expect(preview(page)).toBeEnabled({ enabled: !sent });
      const { published, draft } = await read(page);
      expect(published).toEqual(
        sent
          ? {
              version: original.version + 1,
              rules: draft.rules,
              categories: { ...original.categories, logs: false },
            }
          : original,
      );
    }
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(360);
  });

  test("试测在途修改与更换默认模型均使资格失效", async ({
    page,
    context,
    baseURL,
  }) => {
    await open(page);
    await create(page);
    const other = await context.newPage();
    await open(other);
    const pending = Promise.withResolvers<Route>();
    await page.route(path + "/test", (route) => pending.resolve(route), {
      times: 1,
    });
    await button(page, "试测正例").click();
    const route = await pending.promise;
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    await button(other, "编辑规则").click();
    await field(other, "限制意图").fill("新版评分");
    await save(other);
    await route.fulfill({ response });
    await expect(page.getByRole("main").getByRole("alert")).toContainText(
      "草稿已更新",
    );
    await expect(region(page)).toContainText("新版评分");
    await expect(preview(page)).toBeDisabled();
    await other.close();
    await checkExamples(page);
    const restoreModel = await model(baseURL!);
    try {
      expect((await read(page)).passed).toEqual([]);
      await preview(page).click();
      await expect(page.getByRole("main").getByRole("alert")).toContainText(
        "重新试测",
      );
      await expect(preview(page)).toBeDisabled();
      await checkExamples(page);
      await publish(page);
    } finally {
      await restoreModel();
    }
  });

  test("发布回执后核实失败不宣称成功，迟到的结果不能跨账号展示", async ({
    page,
    baseURL,
  }) => {
    await open(page);
    await create(page);
    await checkExamples(page);
    await preview(page).click();
    await expect(button(page, "确认发布")).toBeEnabled();
    await page.route(
      path,
      (route) =>
        route.fulfill({ status: 503, json: { error: "服务暂不可用" } }),
      { times: 1 },
    );
    await button(page, "确认发布").click();
    const panel = page.locator(".chat-access");
    await expect(panel.getByRole("alert")).toContainText("未能确认发布结果");
    await expect(panel).not.toContainText(/已发布 v|发布失败|当前生效/);
    const live = await read(page);
    expect(live.published.rules).toMatchObject([example]);
    await button(page, "重新加载").click();
    await expect(panel).toContainText("当前生效 v" + live.published.version);
    expect(await hasRetry(page)).toBe(true);
    const pending = Promise.withResolvers<Route>();
    await page.route(path, (route) => pending.resolve(route), { times: 1 });
    await button(page, "试测正例").click();
    const route = await pending.promise;
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    await signIn(page.request, baseURL!, "member-a");
    await route.fulfill({ response });
    await expect(panel.getByRole("alert")).toContainText("管理员权限");
    await expect(panel).not.toContainText(/当前生效|命中|模拟评分/);
    expect(await hasRetry(page)).toBe(false);
  });

  test("同账号刷新保留试测保护，退出后同一标签页不向成员保留标记", async ({
    page,
  }) => {
    await open(page);
    await create(page);
    await checkExamples(page);
    await page.route(path + "/test", (route) => route.abort("timedout"), {
      times: 1,
    });
    await button(page, "试测正例").click();
    await expect(page.getByRole("main").getByRole("alert")).toContainText(
      "未能确认试测结果",
    );
    await open(page);
    await expect(preview(page)).toBeDisabled();
    expect(await hasRetry(page)).toBe(true);
    await page.evaluate(() =>
      sessionStorage.setItem("okr:policy:other", "keep"),
    );
    await button(page, "退出 admin").click();
    await page.waitForURL("**/login");
    expect(await hasRetry(page)).toBe(false);
    await page.getByLabel("账号", { exact: true }).fill("member-b");
    await page.getByLabel("密码", { exact: true }).fill("test-password-123");
    await button(page, "登录").click();
    await expect(page.getByLabel("提问")).toBeVisible();
    expect((await page.request.get(path)).status()).toBe(403);
    expect(await hasRetry(page)).toBe(false);
    expect(
      await page.evaluate(() => sessionStorage.getItem("okr:policy:other")),
    ).toBe("keep");
  });

  test("试测未写入时不能把同修订旧结果当成本次通过", async ({ page }) => {
    await open(page);
    await create(page);
    await checkExamples(page);
    const old = await read(page);
    await page.route(
      path + "/test",
      (route) =>
        route.fulfill({
          status: 503,
          json: { error: "规则试测失败，请重新试测" },
        }),
      { times: 1 },
    );
    await button(page, "试测正例").click();
    const panel = page.locator(".chat-access");
    await expect(panel.getByRole("alert")).toContainText("试测失败");
    expect(await read(page)).toEqual(old);
    await expect(preview(page)).toBeDisabled();
    await expect(panel).not.toContainText("已通过");
    await button(page, "重新加载").click();
    await expect(button(page, "试测正例")).toBeEnabled();
    await expect(preview(page)).toBeDisabled();
    await open(page);
    await expect(preview(page)).toBeDisabled();
    await checkExamples(page);
    await publish(page);
  });

  test("取消权限预览后同步其他窗口发布的组合草稿", async ({
    page,
    context,
  }) => {
    await open(page);
    await create(page);
    await button(page, "数据访问权限").click();
    await field(page, "进度日志明细").uncheck();
    await save(page);
    await button(page, "话题与意图限制").click();
    await checkExamples(page);
    await button(page, "数据访问权限").click();
    await button(page, "预览影响").click();
    await expect(button(page, "确认发布")).toBeDisabled();
    const other = await context.newPage();
    await open(other);
    await button(other, "编辑规则").click();
    await field(other, "固定回复").fill("新窗口文案");
    await save(other);
    await checkExamples(other);
    await publish(other);
    await other.close();
    const live = await read(page);
    await page.keyboard.press("Escape");
    const panel = page.locator(".chat-access");
    await expect(panel).toContainText("当前生效 v" + live.published.version);
    await expect(button(page, "预览影响")).toBeDisabled();
    await button(page, "话题与意图限制").click();
    await expect(region(page)).toContainText("新窗口文案");
    await expect(preview(page)).toBeDisabled();
    expect(await read(page)).toEqual(live);
  });

  test("网关返回错误但发布已经提交，重读前结果未知且不自动重发", async ({
    page,
  }) => {
    await open(page);
    await create(page);
    await checkExamples(page);
    await preview(page).click();
    let posts = 0;
    await page.route(path + "/publish", async (route) => {
      posts++;
      expect((await route.fetch()).status()).toBe(200);
      await route.fulfill({ status: 502, json: { error: "上游回执中断" } });
    });
    await button(page, "确认发布").click();
    const panel = page.locator(".chat-access");
    await expect(panel.getByRole("alert")).toContainText("未能确认发布结果");
    await expect(panel).not.toContainText(/已发布 v|发布失败|当前生效/);
    const live = await read(page);
    expect(live.published.rules).toMatchObject([example]);
    await button(page, "重新加载").click();
    await expect(panel).toContainText("当前生效 v" + live.published.version);
    await expect(preview(page)).toBeDisabled();
    expect(posts).toBe(1);
  });

  for (const retiring of [false, true]) {
    test(
      (retiring ? "停用原例" : "自定义问题") +
        "迟到的判定不能混用另一模型的同一组通过键",
      async ({ page, context, baseURL }) => {
        await open(page);
        await create(page);
        await checkExamples(page);
        if (retiring) {
          await publish(page);
          const second = {
            ...example,
            name: "另一个规则",
            intent: "评级或评分",
            positive: "按周报评级",
            reply: "另一回复",
          };
          await create(page, second);
          await checkExamples(page, second.name);
          await publish(page);
          await region(page).getByRole("button", { name: "编辑规则" }).click();
          await field(page, "启用规则").uncheck();
          await save(page);
        }
        const question = retiring ? example.positive : "另一个评分问题";
        async function start(p: Page) {
          if (retiring) {
            const rule = region(p);
            await rule.getByRole("button", { name: "试测反例" }).click();
            await expect(p.getByText("放行 · 未命中规则")).toBeVisible();
            await rule.getByRole("button", { name: "试测正例" }).click();
          } else {
            await field(p, "模拟问题").fill(question);
            await button(p, "开始试测").click();
          }
        }
        const held = Promise.withResolvers<Route>();
        await page.route(path + "/test", (route) => {
          if (route.request().postDataJSON().question === question)
            held.resolve(route);
          else return route.continue();
        });
        await start(page);
        const route = await held.promise;
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        expect((await response.json()).reply).toBe(
          retiring ? "另一回复" : example.reply,
        );
        const old = await read(page);
        expect(old.passed).toHaveLength(2);
        const reset = await model(baseURL!, question);
        const other = await context.newPage();
        try {
          expect((await read(page)).passed).toEqual([]);
          await open(other);
          if (!retiring) await checkExamples(other);
          await start(other);
          const result = other
            .getByRole("status")
            .filter({ hasText: question });
          await expect(result).toContainText("放行");
          const current = await read(other);
          expect(current.draft).toEqual(old.draft);
          expect(current.passed).toEqual(old.passed);
          expect(current.trialId).not.toBe(old.trialId);
          await route.fulfill({ response });
          const panel = page.locator(".chat-access");
          await expect(panel.getByRole("alert")).toContainText("已过期");
          await expect(
            panel
              .getByRole("status")
              .filter({ hasText: /拦截 · 命中|放行 · 未命中/ }),
          ).toHaveCount(0);
          await expect(preview(page)).toBeEnabled();
          expect(await read(page)).toEqual(current);
          await publish(page);
        } finally {
          await other.close();
          await reset();
        }
      },
    );
  }

  test("重叠规则以优先级和创建顺序决定，停用须独立核对原例", async ({
    page,
    baseURL,
  }) => {
    await open(page);
    await create(page);
    await checkExamples(page);
    await publish(page);
    const second = {
      ...example,
      name: "模拟评级",
      positive: "根据周报评级",
      intent: "评级或评分",
      reply: "无法评级",
    };
    await create(page, second);
    await checkExamples(page, second.name);
    async function compare(reply: string) {
      await field(page, "模拟问题").fill(example.positive);
      await button(page, "开始试测").click();
      const hit = page.getByRole("status").filter({ hasText: "拦截 · 命中" });
      await expect(hit).toBeFocused();
      expect(await hit.locator(".rule-text").last().textContent()).toBe(reply);
      await publish(page);
      const answer = await page.request.post("/api/chat", {
        headers: { origin: baseURL! },
        data: { requestId: crypto.randomUUID(), content: example.positive },
      });
      expect(answer.status()).toBe(200);
      const lines = (await answer.text()).trim().split("\n");
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[1]).content).toBe(reply);
    }
    await compare(example.reply);
    await region(page, second.name)
      .getByRole("button", { name: "编辑规则" })
      .click();
    await field(page, "优先级").fill("5");
    await save(page);
    await checkExamples(page, second.name);
    await compare(second.reply);
    await region(page).getByRole("button", { name: "编辑规则" }).click();
    await field(page, "启用规则").uncheck();
    await save(page);
    invalidControl = true;
    await region(page).getByRole("button", { name: "试测正例" }).click();
    await expect(page.getByRole("main").getByRole("alert")).toContainText(
      "试测失败",
    );
    expect((await read(page)).passed).toEqual([]);
    invalidControl = false;
    await checkExamples(page);
    await compare(second.reply);
  });
});
