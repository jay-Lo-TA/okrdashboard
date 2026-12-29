import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { setImmediate } from "node:timers/promises";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { test, expect, type Page } from "@playwright/test";
import { Client } from "pg";
import { applyMigrations } from "../../lib/migrations";
import { progressViews } from "../chat-queries";
import { agentNow, seedAgent } from "../agent-fixtures";

// The clock and synthetic accounts are private to this Next process.
const port = process.env.OKR_RISK_PORT || "3111";
const origin = "http://127.0.0.1:" + port;
let db: PGlite, server: PGLiteSocketServer, next: ChildProcess;
let control: Client;
let data: Awaited<ReturnType<typeof seedAgent>>;
test.beforeAll(async ({ request }) => {
  db = await PGlite.create();
  await db.transaction(applyMigrations);
  data = await seedAgent(db, true, [
    {
      record_id: "log-3B-next",
      created_time: +agentNow - 1800000,
      fields: {
        krIds: ["B"],
        author: ["private"],
        date: Date.parse("2026-12-26T10:00:00+08:00"),
        body: "PRIVATE_NEXT 测试环境已恢复",
        reportedProgress: 60,
      },
    },
  ]);
  await progressViews(db, agentNow);
  server = new PGLiteSocketServer({
    db,
    host: "127.0.0.1",
    port: Number(process.env.OKR_RISK_DB_PORT || 55443),
    maxConnections: 8,
  });
  await server.start();
  // Queue role changes behind the page's read-only PGlite transactions.
  const url =
    "postgres://postgres:postgres@" + server.getServerConn() + "/postgres";
  control = new Client(url);
  await control.connect();
  const clock = `import {mock} from "node:test";mock.timers.enable({apis:["Date"],now:${+agentNow}})`;
  next = spawn(
    process.execPath,
    [
      "--import",
      "data:text/javascript," + encodeURIComponent(clock),
      "--import",
      "tsx",
      "--import",
      "./tests/chat-preload.ts",
      "node_modules/next/dist/bin/next",
      "start",
      "-H",
      "127.0.0.1",
      "-p",
      port,
    ],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        OKR_PGLITE: "1",
        DATABASE_URL: url,
        APP_ORIGIN: origin,
        APP_ENCRYPTION_KEY: "a".repeat(64),
      },
    },
  );
  await expect
    .poll(async () =>
      (await request.get(origin + "/api/health").catch(() => null))?.ok(),
    )
    .toBe(true);
});
test.afterAll(async () => {
  if (next?.kill()) await once(next, "exit");
  await control?.end();
  await server?.stop();
  // pglite-socket queues handleClose with setImmediate. Its detach still reads db.
  await setImmediate();
  await db?.close();
});

async function login(page: Page, account: typeof data.admin) {
  await page
    .context()
    .addCookies([{ url: origin, name: "okr_session", value: account.token }]);
}
const question =
  "对比最近两期已发布周报，哪些 KR 的延期风险上升了？结合本周进度，帮我拟好跟进内容。";
async function ask(page: Page, text = question) {
  const input = page.getByLabel("提问");
  await input.fill(text);
  await input.press("Enter");
  await expect(page.locator(".user").last()).toHaveText(text);
}
for (const width of [1360, 390])
  test("跨周风险、复制、来源往返及撤权 " + width, async ({ page, context }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width, height: 820 });
    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
      origin,
    });
    await login(page, data.admin);
    await page.goto(origin);
    const writes: string[] = [];
    page.on("request", (req) => {
      if (req.method() !== "GET") writes.push(new URL(req.url()).pathname);
    });
    await ask(page);
    const log = page.getByRole("log"),
      answer = page.locator(".assistant").first();
    await expect(answer).toContainText(/结果 A.*新增阻塞.*目标 A.*目标 B/);
    await expect(answer).toContainText(/结果 B.*持续阻塞/);
    await expect(answer).toContainText(/结果 C.*阻塞已解除/);
    await expect(log.getByText("记住这条")).toHaveCount(0);
    await expect(log).not.toContainText(/[a-f0-9]{8}-[a-f0-9-]{27}/);
    const steps = answer.locator("details");
    await expect(steps).toHaveJSProperty("open", false);
    await steps.locator("summary").click();
    await expect(steps).toContainText(
      /2 期已发布周报，3 个 KR.*2026-12-18.*2026-12-25/,
    );
    await expect(steps.locator("li")).toHaveText([
      "选择查询范围完成",
      "查询已发布周报完成",
      "查询目标关系完成",
      "核对本周进度完成",
      "分析风险完成",
      "复核来源完成",
    ]);
    await log.press("Home");
    await expect.poll(() => log.evaluate((el) => el.scrollTop)).toBe(0);
    await page.screenshot({
      path: "test-results/risk-steps-" + width + ".png",
    });
    await steps.locator("summary").click();
    await page.screenshot({
      path: "test-results/risk-published-" + width + ".png",
    });
    const published = answer.getByRole("region", { name: "已发布周报" });
    const warning = answer.getByRole("region", { name: "初步预警" });
    await expect(published).toContainText(/2026-12-18 截止.*自报 80%/);
    await expect(published).toContainText(/2026-12-25 截止.*自报 40%/);
    await expect(published).toContainText("40%");
    await expect(published).not.toContainText("90%");
    await expect(warning).toContainText(/结果 A.*90%/);
    await expect(warning).toContainText(/结果 B.*2026-12-25.*自报 30%/);
    await expect(warning).toContainText(/结果 B.*2026-12-26.*自报 60%/);
    await expect(warning).toContainText("2026-12-28 11:59");
    await warning.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await page.screenshot({
      path: "test-results/risk-warning-" + width + ".png",
    });
    const copy = answer.getByRole("button", { name: "复制文案" });
    await expect(copy).toHaveCount(3);
    for (const kr of ["A", "B", "C"]) {
      if (kr === "C")
        await page.evaluate(() =>
          Object.defineProperty(navigator, "clipboard", {
            value: undefined,
            configurable: true,
          }),
        );
      await copy.first().click();
      if (kr === "C")
        await page.evaluate(() =>
          Reflect.deleteProperty(navigator, "clipboard"),
        );
      const text = await page.evaluate(() => navigator.clipboard.readText());
      expect(text).toContain("关于「结果 " + kr + "」");
      if (kr === "C") expect(text).toContain("待确认");
      expect((await answer.innerText()).split(text)).toHaveLength(2);
    }
    await page.screenshot({
      path: "test-results/risk-drafts-" + width + ".png",
    });
    expect(writes).toEqual(["/api/chat"]);
    const home = page.url();
    const links = answer.getByRole("link");
    await expect(links).toHaveCount(12);
    const hrefs = await links.evaluateAll((nodes) =>
      nodes.map((a) => (a as HTMLAnchorElement).href),
    );
    for (const kr of ["A", "B", "C"]) {
      for (const release of data.releases.slice(1)) {
        const url = hrefs
          .map((h) => new URL(h))
          .find(
            (u) =>
              u.searchParams.get("reportId") === release.reportId &&
              u.searchParams.get("krId") === kr,
          )!;
        expect(Object.fromEntries(url.searchParams)).toMatchObject({
          ...release,
          section: "weekly",
          logId: "log-" + data.releases.indexOf(release) + kr,
        });
      }
      expect(hrefs).toContain(
        origin +
          "/dashboard?view=canvas&version=" +
          data.snapshotId +
          "&node=" +
          kr,
      );
    }
    expect(hrefs).toContain(
      origin + "/preview/" + data.reportId + "#report-kr-A",
    );
    const bLinks = warning.getByRole("link", { name: /结果 B/ });
    await expect(bLinks).toHaveCount(2);
    await expect(bLinks).toHaveText([/2026-12-25/, /2026-12-26/]);
    for (const [i, href] of hrefs.entries()) {
      const url = new URL(href),
        p = url.searchParams;
      const link = links.nth(i);
      const label = await link.innerText();
      await link.evaluate((el) => el.scrollIntoView({ block: "center" }));
      const y = (await link.boundingBox())!.y;
      await link.click();
      const reported = page.locator("#report-kr-A .percent span").first();
      if (url.hash === "#report-kr-B") {
        const later = label.includes("2026-12-26");
        const logId = later ? "log-3B-next" : "log-3B";
        expect(p.get("logId")).toBe(logId);
        expect(url.pathname).toBe("/preview/" + data.reportId);
        const target = page.locator(`#report-kr-B [data-log-id="${logId}"]`);
        await expect(
          page.locator("#report-kr-B .percent span").first(),
        ).toHaveText("日志自报 60%");
        await expect(target.locator(".log-meta")).toContainText(
          "本条自报 " + (later ? "60%" : "30%"),
        );
        await expect(target).toBeFocused();
        await expect(target).toBeInViewport();
        await expect(page).toHaveURL(href);
        await page.screenshot({
          path: `test-results/risk-preview-${later ? 60 : 30}-${width}.png`,
        });
      } else if (url.hash) {
        await expect(page.locator("#report-kr-A")).toBeFocused();
        await expect(reported).toHaveText("日志自报 90%");
        await expect(reported).toBeInViewport();
        await expect(page.locator("#report-kr-A")).toContainText(
          "PRIVATE_BODY",
        );
        await expect(page).toHaveURL(href);
        await page.screenshot({
          path: "test-results/risk-preview-" + width + ".png",
        });
      } else if (p.has("node")) {
        await expect(page.locator(".selected")).toHaveAttribute(
          "data-id",
          p.get("node")!,
        );
        if (p.get("node") === "A")
          await page.screenshot({
            path: "test-results/risk-graph-" + width + ".png",
          });
      } else {
        const item = page.locator(
          `[data-kr-id="${p.get("krId")}"] [data-log-id="${p.get("logId")}"]`,
        );
        await expect(item).toBeFocused();
        await expect(item).toBeInViewport();
        if (p.get("krId") === "A") {
          const value = p.get("logId") === "log-1A" ? 80 : 40;
          await expect(reported).toHaveText("日志自报 " + value + "%");
          await expect(item.locator(".log-meta")).not.toContainText("本条自报");
          await expect(reported).toBeInViewport();
          await page.screenshot({
            path: `test-results/risk-week-${value}-${width}.png`,
          });
        }
      }
      await page.getByRole("link", { name: "返回对话" }).click();
      await expect(page).toHaveURL(home);
      await expect(link).toBeFocused();
      expect(Math.abs((await link.boundingBox())!.y - y)).toBeLessThan(3);
    }
    await ask(page, "只看影响目标 A 的");
    const follow = page.locator(".assistant").last();
    await expect(follow).toContainText("新增阻塞");
    await expect(follow).not.toContainText("结果 B");
    await expect(follow.getByRole("link")).toHaveCount(7);
    expect(await log.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    await warning.getByRole("link", { name: /结果 A/ }).click();
    await expect(page.locator("#report-kr-A")).toBeFocused();
    await control.query("UPDATE admins SET role='member' WHERE id=$1", [
      data.admin.accountId,
    ]);
    try {
      await page.getByRole("link", { name: "返回对话" }).click();
      for (let i = 0; i < 2; i++) {
        if (i) await page.reload();
        await expect(log.getByText("该问题涉及的来源已失效。")).toHaveCount(2);
        await expect(log).not.toContainText(
          /拟好|90%|30%|60%|新增阻塞|跟进文案|选择查询|3 个 KR|记住这条/,
        );
        await expect(log.locator("details,button,a")).toHaveCount(0);
      }
      await page.screenshot({
        path: "test-results/risk-revoked-" + width + ".png",
      });
      await ask(page, "再解释一下刚才的风险");
      await expect(log.getByText("该问题涉及的来源已失效。")).toHaveCount(3);
      await expect(log.locator("details,button,a")).toHaveCount(0);
      await expect(log).not.toContainText(
        /90%|30%|60%|新增阻塞|跟进文案|再解释/,
      );
    } finally {
      await control.query("UPDATE admins SET role='admin' WHERE id=$1", [
        data.admin.accountId,
      ]);
    }
  });
test("成员无预警原文，切号清空，快查与深度追问", async ({ page }) => {
  for (const user of [data.first, data.second]) {
    await login(page, user);
    await page.goto(origin);
    await ask(page);
    const log = page.getByRole("log");
    await expect(log).toContainText("暂无可核对的本周进度");
    await expect(log).not.toContainText(/90%|30%|60%|PRIVATE_|记住这条/);
    await ask(page, "改为快查，只看影响目标 A 的");
    const last = page.locator(".assistant").last();
    await expect(last.locator("summary")).toContainText("快查");
    await expect(last).not.toContainText(/结果 B|初步预警/);
    await ask(page, "详细解释风险");
    await expect(last.locator("summary")).toContainText("深度分析");
    await expect(last).toContainText("初步预警");
    await expect(last).not.toContainText(/结果 B|90%|30%|60%/);
    await ask(page, "查本周填写率");
    await expect(last).toContainText(/尚未截止|填写率/);
    await expect(last.locator("details")).toHaveCount(0);
    await login(page, data.admin);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(log).toHaveCount(0);
    await expect(page.locator(".chat-sidebar")).toContainText("管理员");
    // The role is server-rendered. Wait for the history session check
    // before the next iteration changes the cookie and navigates again.
    await expect(
      page.getByRole("navigation", { name: "历史对话" }),
    ).toBeVisible();
  }
});

test("事件逐步更新，停止和超时重试不接收旧尝试", async ({ page }) => {
  await login(page, data.admin);
  await page.addInitScript(() => {
    const original = window.fetch;
    let attempt = 0,
      requestId = "";
    window.fetch = async (url, init) => {
      if (url === "/api/chat/stop") return new Response();
      if (url !== "/api/chat") return original(url, init);
      const body = JSON.parse(String(init?.body));
      if (
        attempt &&
        (body.requestId !== requestId || body.retryAttempt !== attempt)
      )
        throw Error();
      requestId = body.requestId;
      const n = ++attempt;
      return new Response(
        new ReadableStream({
          start(stream) {
            const push = (event: unknown) =>
              stream.enqueue(
                new TextEncoder().encode(JSON.stringify(event) + "\n"),
              );
            const step = {
              index: 1,
              tool: "published",
              status: "started",
              summary: "查询已发布周报中",
            };
            push({
              type: "start",
              requestId,
              attempt: n,
              answerId: "answer",
              questionId: "question",
              conversationId: "conversation",
              noMemory: true,
              depth: "deep",
            });
            push({ type: "step", step });
            const failed = {
              ...step,
              status: "failed",
              summary: "查询已发布周报失败",
            };
            const agent = {
              depth: "deep",
              summary: "仅部分可核对",
              steps: [failed],
              drafts: [],
              previews: [],
            };
            if (n === 1) {
              window.addEventListener("late", () => {
                push({
                  type: "done",
                  status: "completed",
                  content: "迟到的旧结果",
                  sources: [],
                  agent,
                });
                stream.close();
              });
              return;
            }
            if (n === 2)
              push({
                type: "done",
                status: "failed",
                code: "timeout",
                error: "回答超时，请重试。",
                noMemory: true,
              });
            else {
              push({ type: "step", step: failed });
              push({
                type: "done",
                status: "completed",
                content: "已核对部分",
                sources: [],
                agent,
                noMemory: true,
              });
            }
            stream.close();
          },
        }),
      );
    };
  });
  await page.goto(origin);
  await ask(page);
  const log = page.getByRole("log"),
    retry = page.getByRole("button", { name: "重试" });
  await expect(
    log.getByText("查询已发布周报中", { exact: false }),
  ).toBeVisible();
  await expect(log).not.toContainText("记住这条");
  await page.screenshot({ path: "test-results/risk-live.png" });
  await page.getByLabel("停止生成").click();
  await expect(log).toContainText("已停止");
  await retry.click();
  await expect(log).toContainText("回答超时");
  await retry.click();
  await expect(log).toContainText("已核对部分");
  await page.evaluate(() => window.dispatchEvent(new Event("late")));
  await log.locator("summary").click();
  await expect(log.locator("li")).toHaveText(["查询已发布周报失败"]);
  await expect(log).toContainText("仅部分可核对");
  await page.screenshot({ path: "test-results/risk-partial.png" });
  await expect(log).not.toContainText(/记住这条|迟到|查询已发布周报中/);
  await expect(log.locator("article")).toHaveCount(2);
});

test("生成后切号，网络中迟到的风险结果不能交给新账号", async ({ page }) => {
  await login(page, data.admin);
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  let ready!: () => void;
  const buffered = new Promise<void>((resolve) => {
    ready = resolve;
  });
  await page.route(origin + "/api/chat", async (route) => {
    const response = await route.fetch();
    expect(await response.text()).toContain("90%");
    ready();
    await wait;
    await route.fulfill({ response });
  });
  await page.goto(origin);
  await ask(page);
  await buffered;
  await expect(page.getByText("记住这条")).toHaveCount(0);
  await login(page, data.first);
  release();
  await expect(page.locator(".chat-sidebar summary")).toContainText("first");
  await expect(page.getByRole("log")).toHaveCount(0);
});
