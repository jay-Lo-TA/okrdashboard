import { expect, signIn, test, type Page } from "./login";

const path = "/api/admin/chat-policy";
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const logs = (page: Page) =>
  page.getByRole("checkbox", { name: "进度日志明细" });
async function open(page: Page) {
  await page.goto("/admin");
  await expect(button(page, "AI 会话管理")).toBeVisible();
  await button(page, "AI 会话管理").click();
  await expect(
    page.getByRole("heading", { name: "数据访问权限" }),
  ).toBeVisible();
}
async function read(page: Page) {
  const response = await page.request.get(path);
  expect(response.status()).toBe(200);
  return response.json();
}

test("未登录和成员均不能读取后台权限或规则", async ({ browser, baseURL }) => {
  const guest = await browser.newPage({ baseURL });
  try {
    for (const status of [401, 403]) {
      if (status === 403) await signIn(guest.request, baseURL!, "member-a");
      const response = await guest.goto("/admin");
      if (status === 401) await expect(guest).toHaveURL(/\/login\?/);
      else expect(response!.status()).toBe(403);
      await expect(button(guest, "AI 会话管理")).toHaveCount(0);
      expect(await response!.text()).not.toMatch(
        /chat-policy|进度日志明细|数据访问权限/,
      );
      const policy = await guest.request.get(path);
      expect(policy.status()).toBe(status);
      expect(await policy.text()).not.toMatch(/categories|rules|draft/);
    }
  } finally {
    await guest.close();
  }
});

// The browser server shares its ephemeral policy across tests. A failed
// assertion must not leave a draft or closed category for the next case.
test.afterEach(async ({ page, baseURL }, info) => {
  if (info.status === "passed") return;
  const { published, draft } = await read(page);
  const post = async (action: string, data: unknown) => {
    const response = await page.request.post(path + "/" + action, {
      headers: { origin: baseURL! },
      data,
    });
    expect(response.ok()).toBe(true);
    return response.json();
  };
  const version = published.version;
  const { revision } = await post("draft", {
    version,
    revision: draft.revision,
    categories: { ...published.categories, logs: true },
    rules: published.rules,
  });
  if (!published.categories.logs) {
    await post("preview", { version, revision });
    await post("publish", { version, revision, confirm: true });
  }
});

test("七类数据遵循原授权，保存、刷新和取消均不发布", async ({ page }) => {
  await open(page);
  const original = await read(page);
  const boxes = page.getByRole("checkbox");
  await expect(boxes).toHaveCount(7);
  for (const name of [
    "OKR 目标与 KR",
    "OKR 关系",
    "人员与组织",
    "填报统计",
    "进度日志明细",
    "已发布报告分析",
    "未发布当期进度",
  ]) {
    await expect(
      page.getByRole("checkbox", { name, exact: true }),
    ).toBeChecked();
  }
  await expect(page.getByText(/仅限已有授权的管理员/)).toBeVisible();
  await logs(page).uncheck();
  await expect(button(page, "预览影响")).toBeDisabled();
  await save(page);
  await open(page);
  await expect(logs(page)).not.toBeChecked();
  await expect(page.getByRole("checkbox", { name: "填报统计" })).toBeChecked();
  await button(page, "预览影响").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("进度日志明细");
  await expect(dialog).toContainText("开放 → 关闭");
  await expect(dialog).toContainText("填写率");
  await expect(button(page, "取消")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await expect(button(page, "预览影响")).toBeFocused();
  expect((await read(page)).published).toEqual(original.published);
  await logs(page).check();
  await save(page);
});

async function save(page: Page) {
  await button(page, "保存草稿").click();
  await expect(page.getByText(/草稿已保存/)).toBeVisible();
}

for (const width of [1360, 360]) {
  test(
    "键盘和指针预览、取消、发布与恢复，保留其他后台入口 " + width,
    async ({ page }) => {
      await page.setViewportSize({ width, height: 740 });
      await open(page);
      const original = await read(page);
      for (const enabled of [false, true]) {
        await logs(page).press("Space");
        await save(page);
        const preview = button(page, "预览影响");
        await preview.press("Enter");
        const dialog = page.getByRole("dialog");
        await expect(dialog).toContainText(
          enabled ? "关闭 → 开放" : "开放 → 关闭",
        );
        await expect(dialog).toContainText(
          enabled ? "仅在原有权限和场景内开放" : "跨周风险",
        );
        await button(page, "取消").click();
        await expect(preview).toBeFocused();
        expect((await read(page)).published.categories.logs).toBe(!enabled);
        await preview.click();
        await expect(button(page, "取消")).toBeFocused();
        await page.keyboard.press("Tab");
        const confirm = button(page, "确认发布");
        await expect(confirm).toBeFocused();
        if (enabled) await confirm.click();
        else await page.keyboard.press("Enter");
        await expect(page.getByText(/下次提问起生效/)).toBeFocused();
        const { published } = await read(page);
        expect(published.categories).toEqual({
          ...original.published.categories,
          logs: enabled,
        });
        expect(published.rules).toEqual(original.published.rules);
        await expect(preview).toBeDisabled();
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBeLessThanOrEqual(width);
      }
      for (const name of ["AI 模型", "报告管理", "成员管理"]) {
        await button(page, name).click();
        await expect(
          page.getByRole("heading", { name, exact: true }),
        ).toBeVisible();
      }
    },
  );
}

test("加载与写入错误可恢复，过期预览不能覆盖其他标签页", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto("/admin");
  await expect(page.getByRole("region", { name: "AI 会话规则" })).toContainText(
    "当前生效",
  );
  await page.route(
    path,
    (route) => route.fulfill({ status: 503, json: { error: "暂不可用" } }),
    { times: 1 },
  );
  await button(page, "AI 会话管理").click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText(
    "加载失败",
  );
  await expect(page.getByRole("checkbox")).toHaveCount(0);
  await button(page, "重新加载").click();
  await expect(logs(page)).toBeChecked();
  const original = await read(page);
  await logs(page).uncheck();
  for (const [action, name] of [
    ["draft", "保存草稿"],
    ["preview", "预览影响"],
    ["publish", "确认发布"],
  ]) {
    await page.route(
      path + "/" + action,
      (route) =>
        route.fulfill({
          status: 503,
          json: { error: "暂不可用" + "x".repeat(120) },
        }),
      { times: 1 },
    );
    if (action === "publish") await button(page, "预览影响").click();
    await button(page, name).click();
    await expect(page.getByRole("main").getByRole("alert")).toContainText(
      "失败，暂不可用",
    );
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(360);
    const current = await read(page);
    expect(current.published).toEqual(original.published);
    if (action === "draft") {
      expect(current.draft).toEqual(original.draft);
      await expect(logs(page)).not.toBeChecked();
      await save(page);
    } else if (action === "publish") {
      await expect(logs(page)).toHaveCount(0);
      await button(page, "重新加载").click();
      await expect(logs(page)).not.toBeChecked();
      await expect(button(page, "预览影响")).toBeEnabled();
    }
  }
  const other = await context.newPage();
  await button(page, "预览影响").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await open(other);
  await logs(other).check();
  await save(other);
  await button(page, "确认发布").click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText(
    "草稿已更新",
  );
  expect((await read(page)).published).toEqual(original.published);
  await button(page, "重新加载").click();
  await expect(logs(page)).toBeChecked();
  await expect(button(page, "预览影响")).toBeDisabled();
});

test("保存保留未试测的规则，组合变更不能单独发布", async ({
  page,
  baseURL,
}) => {
  const { draft, published } = await read(page);
  const write = async (revision: number, rules: unknown[]) => {
    const result = await page.request.post(path + "/draft", {
      headers: { origin: baseURL! },
      data: {
        revision,
        version: published.version,
        categories: draft.categories,
        rules,
      },
    });
    expect(result.status()).toBe(200);
    return result.json();
  };
  const next = await write(draft.revision, [
    {
      name: "模拟",
      intent: "模拟意图",
      positive: "拦截",
      negative: "放行",
      reply: "模拟回复",
      priority: 1,
      enabled: true,
    },
  ]);
  try {
    await open(page);
    await expect(page.getByText(/须重新试测正反例/)).toBeVisible();
    await logs(page).uncheck();
    await save(page);
    await button(page, "预览影响").click();
    await expect(page.getByRole("dialog")).toContainText("不能在此单独发布");
    await expect(button(page, "确认发布")).toBeDisabled();
    const current = await read(page);
    const blocked = await page.request.post(path + "/publish", {
      headers: { origin: baseURL! },
      data: {
        version: published.version,
        revision: current.draft.revision,
        confirm: true,
      },
    });
    expect(blocked.status()).toBe(409);
    expect((await blocked.json()).error).toContain("重新试测");
    expect((await read(page)).published).toEqual(published);
    expect(current.draft.rules).toEqual(next.rules);
    expect(current.draft.categories.logs).toBe(false);
    expect(current.published).toEqual(published);
    await button(page, "取消").click();
  } finally {
    await write((await read(page)).draft.revision, draft.rules);
  }
});

test("窄屏多项变更从预览顶部开始，按草稿说明统计与原授权", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 620 });
  await open(page);
  await expect(page.getByRole("checkbox")).toHaveCount(7);
  const boxes = await page.getByRole("checkbox").all();
  for (const box of boxes) await box.uncheck();
  await save(page);
  await button(page, "预览影响").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("heading")).toBeInViewport();
  await expect(dialog.locator("strong")).toHaveCount(7);
  await expect(dialog).toContainText("沿用原授权 → 关闭");
  await expect(dialog).toContainText("填写率和统计快查将不可用");
  await expect(dialog).toContainText("不能显示实际填报人");
  await page.keyboard.press("Escape");
  await expect(button(page, "预览影响")).toBeFocused();
  for (const box of boxes) await box.check();
  await save(page);
});

for (const delivered of [false, true]) {
  test(
    delivered
      ? "已生效但回执丢失，重读失败不恢复旧权限"
      : "发布未送达，重读保留未发布草稿",
    async ({ page }) => {
      await page.setViewportSize({
        width: delivered ? 360 : 1360,
        height: 760,
      });
      await open(page);
      const original = await read(page);
      await logs(page).uncheck();
      await save(page);
      await button(page, "预览影响").click();
      const panel = page.locator(".chat-access");
      const writes: string[] = [];
      page.on("request", (request) => {
        if (
          request.method() === "POST" &&
          new URL(request.url()).pathname.startsWith(path)
        )
          writes.push(new URL(request.url()).pathname);
      });
      await page.route(
        path + "/publish",
        async (route) => {
          if (delivered) expect((await route.fetch()).status()).toBe(200);
          await expect(panel.getByRole("status")).toContainText(
            "正在核实发布结果",
          );
          await expect(panel.getByRole("button")).toHaveCount(0);
          await route.abort("failed");
        },
        { times: 1 },
      );
      await button(page, "确认发布").click();
      const alert = panel.getByRole("alert");
      await expect(alert).toContainText("未能确认发布结果");
      const uncertain = async () => {
        await expect(alert).toBeFocused();
        await expect(panel).not.toContainText(/当前生效|类待发布|已发布 v/);
        await expect(panel.getByRole("checkbox")).toHaveCount(0);
        await expect(panel.getByRole("button")).toHaveCount(1);
        await expect(button(page, "重新加载")).toBeEnabled();
      };
      await uncertain();
      const live = await read(page);
      expect(live.published.version).toBe(
        original.published.version + Number(delivered),
      );
      expect(live.published.categories.logs).toBe(!delivered);
      expect(live.draft.categories.logs).toBe(false);
      if (delivered) {
        await page.route(path, (route) => route.abort("failed"), { times: 1 });
        await button(page, "重新加载").press("Enter");
        await expect(alert).toContainText("尚未核实");
        await uncertain();
      }
      await button(page, "重新加载").click();
      await expect(panel).toContainText("当前生效 v" + live.published.version);
      await expect(panel).toContainText("草稿 · 修订 " + live.draft.revision);
      await expect(logs(page)).not.toBeChecked();
      await expect(panel).toContainText(
        delivered ? "草稿与当前数据权限一致" : "1 类待发布",
      );
      await expect(button(page, "预览影响")).toBeEnabled({
        enabled: !delivered,
      });
      expect(writes).toEqual([path + "/publish"]);
      await logs(page).check();
      await save(page);
      if (delivered) {
        await button(page, "预览影响").click();
        await button(page, "确认发布").click();
        await expect(page.getByText(/下次提问起生效/)).toBeVisible();
      }
    },
  );
}

test("核实期间切换到成员，迟到的管理员读取结果不再展示", async ({
  page,
  baseURL,
}) => {
  await open(page);
  await logs(page).uncheck();
  await save(page);
  await button(page, "预览影响").click();
  await page.route(path + "/publish", (route) => route.abort("failed"), {
    times: 1,
  });
  await button(page, "确认发布").click();
  const panel = page.locator(".chat-access");
  await expect(panel.getByRole("alert")).toContainText("未能确认发布结果");
  try {
    // Keep routing active when the one-shot policy read hands off to the session check.
    const session = "/api/admin/session";
    await page.route(session, (route) => route.continue(), { times: 1 });
    await page.route(
      path,
      async (route) => {
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        await signIn(page.request, baseURL!, "member-b");
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    const [response] = await Promise.all([
      page.waitForResponse(session, { timeout: 5000 }),
      button(page, "重新加载").click(),
      expect(panel.getByRole("alert")).toContainText("管理员权限"),
    ]);
    expect(response.status()).toBe(403);
    await expect(panel.getByRole("checkbox")).toHaveCount(0);
    await expect(panel).not.toContainText(/当前生效|类待发布/);
  } finally {
    await signIn(page.request, baseURL!);
  }
  await open(page);
  await logs(page).check();
  await save(page);
});
