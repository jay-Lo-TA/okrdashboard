import { test, expect, type Page } from "./login";
import { defaultSystemInstruction } from "../../lib/system-instruction";
import { schemaFromRules } from "../../lib/instruction-rules";
import { generate } from "../../lib/reports";
import { snapshot, run, mockModel } from "../fixtures";
import { encrypt } from "../../lib/security";
import { renderDashboard } from "../../lib/render";
import { editFocus } from "../../lib/meeting-focus";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
process.env.APP_ENCRYPTION_KEY = "a".repeat(64);

for (const width of [1440, 390])
  test(`下载独立报告离线保留四栏详情与原文 ${width}`, async ({
    page,
    context,
  }, testInfo) => {
    const report = await data();
    report.editedAt = new Date().toISOString();
    report.meetingFocus!.risks = Array.from({ length: 20 }, (_, i) => ({
      text: `已确认的人工重点 ${i + 1}：完整内容需要离线保留。`,
      krIds: ["k1"],
      evidenceIds: ["l1"],
      manual: true,
    }));
    report.entries[0].logs[0].body =
      "原文换行\n<script>window.injected=true</script>";
    const original = report.entries[0];
    original.logs[0].krIds = ["k1", "k2", "k3", "k4"];
    report.entries = ["甲", "乙", "甲", "乙"].map((owner, i) => ({
      ...original,
      analysis: { ...original.analysis, krId: `k${4 - i}` },
      node: {
        ...original.node,
        id: `k${4 - i}`,
        owner,
        ownerIds: [owner === "甲" ? "p1" : "p2"],
        title: `${owner}的关键结果 ${4 - i}`,
      },
    }));
    report.owners = [
      { name: "乙", total: 2, filled: 2 },
      { name: "甲", total: 2, filled: 2 },
    ];
    report.stats = { ...report.stats, total: 4, filled: 4 };
    const html = await renderDashboard(
      snapshot().graph,
      report,
      undefined,
      sourceId,
      true,
    );
    await page.route("/dashboard?view=canvas", (route) =>
      route.fulfill({ contentType: "text/html", body: html }),
    );
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/dashboard?view=canvas");
    await page.locator("#report-tab").click();
    // Transient UI must not be serialized into the offline document.
    await page
      .locator('[data-focus-category="risks"] .meeting-details-button')
      .click();
    await page.evaluate(() =>
      document
        .querySelector("#report-view .section-heading")!
        .insertAdjacentHTML(
          "beforeend",
          '<button class="meeting-edit-button report-edit-controls">编辑</button>',
        ),
    );
    // Close the modal to reach the download action, then verify the downloaded file.
    await page.keyboard.press("Escape");
    const downloadEvent = page.waitForEvent("download");
    await page.getByRole("button", { name: "下载独立 HTML" }).click();
    const download = await downloadEvent;
    expect(download.suggestedFilename()).toBe(
      "进度日志汇总_2026-10-26至2026-11-01.html",
    );
    const path = testInfo.outputPath("report.html");
    await download.saveAs(path);
    const exported = await readFile(path, "utf8");
    expect(exported).not.toMatch(
      /<script[^>]+src=|type="module"|id="dataset"|id="canvas-view"|class="meeting-edit-button/,
    );
    await context.setOffline(true);
    const requests: string[] = [];
    const errors: string[] = [];
    page.on("request", (req) => {
      if (/^https?:/.test(req.url())) requests.push(req.url());
    });
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(pathToFileURL(path).href);
    await expect(page.locator(".meeting-column")).toHaveCount(4);
    await expect(page.locator(".progress-log-text").first()).toHaveText(
      report.entries[0].logs[0].body,
    );
    expect(await page.evaluate(() => (window as any).injected)).toBeUndefined();
    for (const key of ["missing", "risks", "resources", "changes"]) {
      const column = page.locator(`[data-focus-category="${key}"]`);
      await column.locator("h3").dblclick();
      await expect(page.locator("dialog")).toBeVisible();
      if (key === "risks")
        await expect(page.locator("dialog li").last()).toContainText(
          "人工重点 20",
        );
      await page.getByRole("button", { name: "关闭栏目详情" }).click();
      await column.locator(".meeting-details-button").click();
      await expect(page.locator("dialog")).toBeVisible();
      await page.keyboard.press("Escape");
    }
    await page.getByRole("link", { name: "已填写 · 4" }).click();
    await expect(page.locator("#filled")).toBeInViewport();
    const groups = page.locator("#filled .owner-group");
    await expect(groups).toHaveCount(2);
    await expect(groups.locator(".owner-heading")).toHaveText([
      "乙 2 条 KR",
      "甲 2 条 KR",
    ]);
    await expect(groups.nth(0).locator(".kr-item h3")).toHaveText([
      "乙的关键结果 3",
      "乙的关键结果 1",
    ]);
    await expect(groups.nth(1).locator(".kr-item h3")).toHaveText([
      "甲的关键结果 4",
      "甲的关键结果 2",
    ]);
    const id = "report-kr-" + report.entries[0].node.id;
    if (width === 390) await page.getByLabel("跳转负责人").selectOption(id);
    else await page.locator(`.owner-jump[href="#${id}"]`).click();
    await expect(page.locator("#" + id)).toBeFocused();
    await expect(page.locator(`#${id} h3`)).toBeInViewport();
    await page.emulateMedia({ media: "print" });
    expect(
      await page
        .locator(".meeting-column")
        .first()
        .evaluate((el) => el.scrollHeight <= el.clientHeight + 1),
    ).toBe(true);
    expect(requests).toEqual([]);
    expect(errors).toEqual([]);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  });
const sourceId = "11111111-1111-4111-8111-111111111111";
const newId = "22222222-2222-4222-8222-222222222222";
async function data() {
  const r = await generate(
    snapshot(),
    run,
    {
      name: "test",
      baseUrl: "http://model.test/v1",
      model: "test",
      encryptedKey: encrypt("test"),
    },
    defaultSystemInstruction,
    1,
    async () => {},
    mockModel(),
  );
  r.meetingFocus = {
    missing: [],
    risks: [
      {
        text: "验收证据需要补齐，避免影响交付判断。",
        krIds: ["k1"],
        evidenceIds: ["l1"],
      },
    ],
    resources: [
      {
        text: "需要协调测试人员与验证时间。",
        krIds: ["k2"],
        evidenceIds: ["l1"],
      },
    ],
    changes: [
      {
        text: "指标口径变更需要负责人确认。",
        krIds: ["k1", "k2"],
        evidenceIds: ["l1"],
      },
    ],
  };
  return r;
}
async function setup(page: Page, options: { failSave?: boolean } = {}) {
  const original = await data();
  const records: Record<string, any> = { [sourceId]: original };
  let published = { id: sourceId, data: original };
  let edited: any;
  let publishes = 0;
  let hold = false,
    release: (() => void) | undefined;
  await page.route("**/api/reports/current", async (route) => {
    const report = published;
    if (hold) {
      hold = false;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return route.fulfill({ json: { report } });
  });
  await page.route("**/api/admin/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/session")) return route.continue();
    if (path.endsWith("/focus")) {
      if (options.failSave)
        return route.fulfill({ status: 503, json: { error: "保存暂不可用" } });
      const id = path.split("/").at(-2)!;
      if (id !== published.id)
        return route.fulfill({
          status: 409,
          json: {
            error: "报告已更新，请载入最新已发布报告后编辑；当前输入已保留",
          },
        });
      edited = route.request().postDataJSON();
      records[newId] = editFocus(published.data, edited, id);
      published = { id: newId, data: records[newId] };
      return route.fulfill({ json: { ...published, published: true } });
    }
    if (path.endsWith("/publish")) publishes++;
    const id = path.split("/").at(-1)!;
    if (records[id])
      return route.fulfill({
        json: { id, data: records[id], meetingFocus: records[id].meetingFocus },
      });
    if (path.endsWith("/reports"))
      return route.fulfill({
        json: [
          {
            id: sourceId,
            run: original.run,
            stats: original.stats,
            model: original.model,
            published: false,
          },
        ],
      });
    return route.fulfill({ json: path.endsWith("/data-source") ? null : [] });
  });
  await page.route("**/preview/*", async (route) => {
    const id = new URL(route.request().url()).pathname.split("/").at(-1)!;
    return route.fulfill({
      contentType: "text/html",
      body: (
        await renderDashboard(
          snapshot().graph,
          records[id],
          undefined,
          id,
          true,
        )
      ).replace(
        "</body>",
        '<script>document.getElementById("report-tab").click()</script></body>',
      ),
    });
  });
  await page.goto("/dashboard?view=canvas");
  await page.locator("#report-tab").click();
  await expect(page.locator("#report-view")).toHaveAttribute(
    "data-report-id",
    sourceId,
  );
  return {
    edits: () => edited,
    publishes: () => publishes,
    holdRefresh: () => {
      hold = true;
    },
    refreshPending: () => !!release,
    releaseRefresh: () => release?.(),
    publishAnother: () => {
      published = { id: "another-report", data: original };
    },
    allowSave: () => {
      options.failSave = false;
    },
  };
}
test("在四栏内部直接确认更新，切换关系图保留输入，不走预览发布", async ({
  page,
}, testInfo) => {
  const saved = await setup(page);
  await page.locator(".kr-item").first().focus();
  await page.getByRole("button", { name: "编辑风险预警", exact: true }).click();
  const field = page.getByRole("textbox", { name: "风险预警", exact: true });
  await expect(field).toHaveValue("验收证据需要补齐，避免影响交付判断。");
  await expect(
    page.locator('[data-focus-category="risks"] textarea'),
  ).toHaveCount(1);
  await expect(page.locator(".meeting-column ul:visible")).toHaveCount(3);
  await field.fill("人工核对：等待验收。");
  const blocked = page.waitForEvent("dialog");
  const clicked = page.getByRole("button", { name: "下载独立 HTML" }).click();
  const alert = await blocked;
  expect(alert.message()).toContain("请先确认或取消");
  await alert.accept();
  await clicked;
  await expect(field).toHaveValue("人工核对：等待验收。");
  await page.locator("#canvas-tab").click();
  await page.locator("#plus").click();
  await page.locator("#report-tab").click();
  await expect(field).toHaveValue("人工核对：等待验收。");
  await page.goBack();
  await expect(page.locator("#canvas-view")).toBeVisible();
  await page.goForward();
  await expect(field).toHaveValue("人工核对：等待验收。");
  await page.getByRole("button", { name: "确认修改", exact: true }).click();
  await expect(page.locator("#report-view")).toHaveAttribute(
    "data-report-id",
    newId,
  );
  await expect(page.locator('[data-focus-category="risks"]')).toContainText(
    "人工核对：等待验收。",
  );
  await expect(
    page.locator(".kr-item").first().locator(".progress-log-text"),
  ).toBeVisible();
  await expect(page.locator(".meeting-column-editor")).toHaveCount(0);
  expect(saved.edits().risks).toEqual(["人工核对：等待验收。"]);
  expect(saved.edits().resources).toEqual(["需要协调测试人员与验证时间。"]);
  expect(saved.publishes()).toBe(0);
  const downloaded = page.waitForEvent("download");
  await page.getByRole("button", { name: "下载独立 HTML" }).click();
  const output = testInfo.outputPath("confirmed-report.html");
  await (await downloaded).saveAs(output);
  const exported = await readFile(output, "utf8");
  expect(exported).toContain("人工核对：等待验收。");
  expect(exported).not.toContain("验收证据需要补齐，避免影响交付判断。");
  await expect(
    page.getByRole("link", { name: "预览并发布草稿", exact: true }),
  ).toHaveCount(0);
  await page.locator("#canvas-tab").click();
  await expect(page.locator("#zoom")).toHaveText("110%");
  await page.reload();
  await page.locator("#report-tab").click();
  await expect(page.locator('[data-focus-category="risks"]')).toContainText(
    "人工核对：等待验收。",
  );
});
test("确认失败保留输入，可直接重试；取消还原原文", async ({ page }) => {
  const saved = await setup(page, { failSave: true });
  await page.getByRole("button", { name: "编辑变更信号", exact: true }).click();
  const field = page.getByRole("textbox", { name: "变更信号", exact: true });
  await field.fill("暂存修改");
  await page.getByRole("button", { name: "确认修改", exact: true }).click();
  await expect(
    page.locator(".meeting-column-editor [role=alert]"),
  ).toContainText("当前输入已保留");
  await expect(field).toHaveValue("暂存修改");
  saved.allowSave();
  await page.getByRole("button", { name: "确认修改", exact: true }).click();
  await expect(page.locator('[data-focus-category="changes"]')).toContainText(
    "暂存修改",
  );
  await page.getByRole("button", { name: "编辑变更信号", exact: true }).click();
  await field.fill("放弃这次修改");
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await expect(page.locator('[data-focus-category="changes"]')).toContainText(
    "暂存修改",
  );
  await expect(
    page.locator('[data-focus-category="changes"]'),
  ).not.toContainText("放弃这次修改");
});
test("确认后的新版本不会被尚在途中的旧自动刷新覆盖", async ({ page }) => {
  const saved = await setup(page);
  saved.holdRefresh();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(saved.refreshPending).toBe(true);
  await page.getByRole("button", { name: "编辑风险预警", exact: true }).click();
  await page
    .getByRole("textbox", { name: "风险预警", exact: true })
    .fill("确认后应保持的调整");
  await page.getByRole("button", { name: "确认修改", exact: true }).click();
  await expect(page.locator("#report-view")).toHaveAttribute(
    "data-report-id",
    newId,
  );
  const response = page.waitForResponse((r) =>
    r.url().endsWith("/api/reports/current"),
  );
  saved.releaseRefresh();
  await response;
  await expect(page.locator("#report-view")).toHaveAttribute(
    "data-report-id",
    newId,
  );
  await expect(page.locator('[data-focus-category="risks"]')).toContainText(
    "确认后应保持的调整",
  );
});
test("编辑期间冻结自动更新，并发变更冲突时保留输入而不覆盖新版本", async ({
  page,
}) => {
  const saved = await setup(page);
  await page.getByRole("button", { name: "编辑风险预警", exact: true }).click();
  const field = page.getByRole("textbox", { name: "风险预警", exact: true });
  await field.fill("尚未确认的调整");
  saved.publishAnother();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator("#report-view")).toHaveAttribute(
    "data-report-id",
    sourceId,
  );
  await page.getByRole("button", { name: "确认修改", exact: true }).click();
  await expect(
    page.locator(".meeting-column-editor [role=alert]"),
  ).toContainText("报告已更新");
  await expect(field).toHaveValue("尚未确认的调整");
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await expect(page.locator("#report-view")).toHaveAttribute(
    "data-report-id",
    "another-report",
  );
});
test("草稿预览保持会前重点只读，报告管理打开预览", async ({ page }) => {
  await setup(page);
  await page.goto("/preview/" + sourceId);
  await expect(page.locator("#report-tab")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.locator(".meeting-column")).toHaveCount(4);
  await expect(page.locator(".meeting-edit-button")).toHaveCount(0);
  await expect(page.locator('script[src="/report-client.js"]')).toHaveCount(0);
  await page.goto("/admin");
  await page.getByRole("button", { name: "报告管理", exact: true }).click();
  await expect(
    page.getByRole("link", { name: "预览报告", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "发布报告", exact: true }),
  ).toHaveCount(0);
  await expect(page.locator(".meeting-column-editor")).toHaveCount(0);
});
test.describe("成员看板", () => {
  test.use({ account: "member-a" });
  test("例会重点只读", async ({ page }) => {
    await setup(page);
    await expect(page.locator(".meeting-column")).toHaveCount(4);
    await expect(page.locator(".meeting-edit-button")).toHaveCount(0);
  });
});
for (const width of [1440, 976, 390])
  test(`原位编辑布局 ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 846 });
    await setup(page);
    await page
      .getByRole("button", { name: "编辑风险预警", exact: true })
      .click();
    await expect(
      page.locator('[data-focus-category="risks"] textarea'),
    ).toHaveCount(1);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page
      .locator('[data-focus-category="risks"] textarea')
      .scrollIntoViewIfNeeded();
    await page.screenshot({
      path: `test-results/meeting-inline-${width}.png`,
      fullPage: true,
      animations: "disabled",
    });
  });
for (const width of [1440, 1156, 950, 620, 390])
  test(`四栏固定布局 ${width}`, async ({ page }) => {
    const report = await data();
    await page.setViewportSize({ width, height: 954 });
    await page.route("**/api/reports/current", (r) =>
      r.fulfill({ json: { report: { id: "four-columns", data: report } } }),
    );
    await page.goto("/dashboard?view=canvas");
    await page.locator("#report-tab").click();
    await expect(page.locator("#report-view")).toHaveAttribute(
      "data-report-id",
      "four-columns",
    );
    await expect(page.locator(".meeting-column")).toHaveCount(4);
    for (const label of ["未填报", "风险预警", "资源需求", "变更信号"])
      await expect(
        page.locator(".meeting-column h3").filter({ hasText: label }),
      ).toBeVisible();
    const columns = await page
      .locator(".meeting-grid")
      .evaluate(
        (e) => getComputedStyle(e).gridTemplateColumns.split(" ").length,
      );
    expect(columns).toBe(1);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: `test-results/meeting-${width}.png`,
      fullPage: true,
      animations: "disabled",
    });
  });
test("可视化配置生成只读 JSON，非法条数禁止保存，校验后保存并刷新", async ({
  page,
}) => {
  let current = {
    id: sourceId,
    version: 1,
    created_at: "2026-10-31T06:00:00Z",
    data: defaultSystemInstruction,
  };
  let written: any;
  let failValidation = true;
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text: string) => {
          (window as any).copiedSchema = text;
        },
      },
    });
  });
  await page.route("**/api/admin/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/session")) return route.continue();
    if (path.endsWith("/system-instruction/validate")) {
      if (failValidation)
        return route.fulfill({ status: 503, json: { error: "校验暂不可用" } });
      const { rules } = route.request().postDataJSON();
      return route.fulfill({ json: { outputSchema: schemaFromRules(rules) } });
    }
    if (path.endsWith("/system-instruction")) {
      if (route.request().method() === "POST") {
        written = route.request().postDataJSON();
        current = {
          ...current,
          version: 2,
          data: { ...written, outputSchema: schemaFromRules(written.rules) },
        };
        return route.fulfill({ json: current });
      }
      return route.fulfill({
        json: { current, initial: defaultSystemInstruction },
      });
    }
    return route.fulfill({ json: path.endsWith("/data-source") ? null : [] });
  });
  await page.goto("/admin");
  await page.getByRole("button", { name: "系统指令", exact: true }).click();
  const openConfig = async () => {
    await page.getByRole("tab", { name: "输出配置" }).click();
    await page.getByText("JSON Schema（只读）", { exact: true }).click();
  };
  await openConfig();
  const schema = page.getByRole("textbox", {
    name: "AI 输出 JSON Schema",
    exact: true,
  });
  await expect(schema).toHaveJSProperty("readOnly", true);
  await expect(page.locator(".instruction-output p")).toContainText(
    "未填报由程序",
  );
  const maxItems = page.getByLabel("风险预警条数上限");
  const save = page.getByRole("button", { name: "保存系统指令", exact: true });
  await maxItems.fill("41");
  await expect(save).toBeDisabled();
  expect(written).toBeUndefined();
  await maxItems.fill("4");
  await page.getByLabel("风险预警每条字数上限").fill("72");
  await page.getByLabel("风险预警分析要求").fill("归纳跨 KR 的交付风险");
  await page.getByLabel("延期字数上限").fill("36");
  const changed = JSON.parse(await schema.inputValue());
  expect(changed.meetingFocus.properties.risks).toMatchObject({
    maxItems: 4,
    description: "归纳跨 KR 的交付风险",
    items: { properties: { text: { maxLength: 72 } } },
  });
  expect(
    changed.krAnalysis.properties.items.items.properties.signals.properties
      .delay.maxLength,
  ).toBe(36);
  await page.getByRole("button", { name: "复制 JSON" }).click();
  await expect(page.getByText("已复制", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as any).copiedSchema)).toBe(
    await schema.inputValue(),
  );
  const validate = page.getByRole("button", { name: "校验配置" });
  await validate.click();
  await expect(page.locator(".instruction-output [role=alert]")).toContainText(
    "校验暂不可用",
  );
  await expect(maxItems).toHaveValue("4");
  expect(written).toBeUndefined();
  failValidation = false;
  await validate.click();
  await expect(page.getByText("配置校验通过")).toBeVisible();
  await save.click();
  await expect(
    page.locator(".system-instruction-footer [role=status]"),
  ).toContainText("已保存 v2");
  expect(written.rules.meeting.risks.maxItems).toBe(4);
  expect(written.outputSchema).toBeUndefined();
  await page.reload();
  await page.getByRole("button", { name: "系统指令", exact: true }).click();
  await openConfig();
  await expect(schema).toHaveValue(JSON.stringify(changed, null, 2));
});

for (const width of [1037, 390])
  test(`纵向固定栏目双击查看完整详情并支持键盘和打印 ${width}`, async ({
    page,
  }) => {
    const r = await data();
    r.meetingFocus!.risks = Array.from({ length: 12 }, (_, i) => ({
      ...r.meetingFocus!.risks[0],
      text: `风险第${i + 1}项：` + "需要会议关注的具体问题。".repeat(8),
    }));
    let current = { id: "detail-original", data: r };
    await page.setViewportSize({ width, height: 853 });
    await page.route("**/api/reports/current", (route) =>
      route.fulfill({ json: { report: current } }),
    );
    await page.goto("/dashboard?view=canvas");
    await page.locator("#report-tab").click();
    await expect(page.locator("#report-view")).toHaveAttribute(
      "data-report-id",
      "detail-original",
    );
    const cards = page.locator(".meeting-column");
    for (let i = 0; i < 4; i++) {
      const rect = await cards.nth(i).boundingBox();
      expect(rect!.height).toBe(width > 620 ? 160 : 180);
      if (i)
        expect(rect!.y).toBeGreaterThan(
          (await cards.nth(i - 1).boundingBox())!.y,
        );
    }
    for (const [key, label] of [
      ["missing", "未填报"],
      ["risks", "风险预警"],
      ["resources", "资源需求"],
      ["changes", "变更信号"],
    ]) {
      await page.locator(`[data-focus-category="${key}"] h3`).dblclick();
      const dialog = page.getByRole("dialog", { name: label, exact: true });
      await expect(dialog).toBeVisible();
      if (key === "risks") {
        await expect(dialog.locator("li")).toHaveCount(12);
        expect(
          await dialog
            .locator(".meeting-detail-content")
            .evaluate((el) => el.scrollHeight > el.clientHeight),
        ).toBe(true);
        await dialog.locator("li").last().scrollIntoViewIfNeeded();
        await expect(dialog.locator("li").last()).toBeVisible();
      }
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
    }
    const button = page.getByRole("button", {
      name: "查看风险预警详情",
      exact: true,
    });
    await button.focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("dialog", { name: "风险预警", exact: true }),
    ).toBeVisible();
    current = { id: "detail-new", data: r };
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.locator("#report-view")).toHaveAttribute(
      "data-report-id",
      "detail-original",
    );
    await page
      .getByRole("button", { name: "关闭栏目详情", exact: true })
      .click();
    await expect(page.locator("#report-view")).toHaveAttribute(
      "data-report-id",
      "detail-new",
    );
    await page.emulateMedia({ media: "print" });
    expect(
      await page
        .locator('[data-focus-category="risks"]')
        .evaluate((el) => el.getBoundingClientRect().height),
    ).toBeGreaterThan(500);
    await expect(
      page.locator('[data-focus-category="risks"] .meeting-details-button'),
    ).toBeHidden();
  });

test("草稿预览页也可打开四栏详情", async ({ page }) => {
  const r = await data();
  await page.route("**/preview/details", async (route) =>
    route.fulfill({
      contentType: "text/html",
      body: (
        await renderDashboard(snapshot().graph, r, undefined, "details", true)
      ).replace(
        "</body>",
        '<script>document.getElementById("report-tab").click()</script></body>',
      ),
    }),
  );
  await page.goto("/preview/details");
  await page
    .getByRole("button", { name: "查看资源需求详情", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "资源需求", exact: true });
  await expect(dialog).toContainText(r.meetingFocus!.resources[0].text);
  await page.getByRole("button", { name: "关闭栏目详情", exact: true }).click();
  await expect(dialog).toHaveCount(0);
});
