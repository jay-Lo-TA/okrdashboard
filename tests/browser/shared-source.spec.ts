import { expect, test, signIn } from "./login";
import { scheduledSource } from "../scheduled-feishu";

test("数据源全员共享经预览确认，取消、冲突、断连和刷新以服务端为准", async ({
  page,
  baseURL,
  browser,
}) => {
  test.setTimeout(75000);
  const path = "/api/admin/source-sharing";
  const member = await browser.newPage({ baseURL });
  try {
    await signIn(member.request, baseURL!, "member-a");
    expect((await member.request.get(path)).status()).toBe(403);
  } finally {
    await member.close();
  }
  const headers = { origin: baseURL! };
  const saved = await page.request.post("/api/admin/data-source", {
    headers,
    data: { ...scheduledSource, secret: "test-only" },
  });
  expect(saved.ok()).toBe(true);
  const open = async () => {
    await page.goto("/admin");
    await page.getByRole("button", { name: "数据源", exact: true }).click();
  };
  const section = page.getByRole("region", { name: "首页全员共享" });
  const share = section.getByRole("button", { name: "指定为共享来源" });
  const revoke = section.getByRole("button", { name: "撤销共享" });
  const dialog = page.getByRole("dialog");
  const confirm = dialog.getByRole("button", { name: "确认发布" });
  await open();
  await expect(section).toContainText("请先保存并成功同步");
  await expect(share).toHaveCount(0);
  const sync = await page.request.post("/api/admin/syncs", {
    headers,
    data: {},
  });
  expect(sync.ok()).toBe(true);
  const read = async () => (await page.request.get(path)).json();
  await expect
    .poll(async () => !!(await read()).current, { timeout: 30000 })
    .toBe(true);
  await section.getByRole("button", { name: "刷新状态" }).click();
  await expect(share).toBeEnabled();
  await page.setViewportSize({ width: 390, height: 800 });
  await share.click();
  await expect(dialog).toContainText("全体登录成员");
  await expect(dialog).toContainText("未发布");
  await expect(dialog.getByRole("button", { name: "取消" })).toBeFocused();
  expect((await read()).shared).toBe(false);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(section.getByRole("button", { name: "刷新状态" })).toBeFocused();
  await expect(share).toBeEnabled();
  expect((await read()).shared).toBe(false);
  await share.click();
  await expect(confirm).toBeVisible();
  const { current, revision } = await read();
  const conflict = await page.request.post(path + "/preview", {
    headers,
    data: { revision, target: current.fingerprint },
  });
  expect(conflict.ok()).toBe(true);
  await confirm.click();
  await expect(section.getByRole("alert")).toContainText("已变化");
  await expect(share).toBeEnabled();
  await share.click();
  await page.route(
    "**" + path + "/publish",
    (route) => route.fulfill({ status: 503, json: { error: "模拟未提交" } }),
    { times: 1 },
  );
  await confirm.click();
  await expect(section.getByRole("alert")).toContainText("未收到发布确认");
  await expect(share).toBeEnabled();
  expect((await read()).shared).toBe(false);
  await share.click();
  await page.route(
    "**" + path + "/publish",
    async (route) => {
      expect((await route.fetch()).ok()).toBe(true);
      await route.abort("failed");
    },
    { times: 1 },
  );
  await confirm.click();
  await expect(section.getByRole("alert")).toContainText("未收到发布确认");
  await expect(revoke).toBeVisible();
  await open();
  await expect(section.getByRole("status")).toContainText("已指定共享");
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  await revoke.click();
  await expect(dialog).toContainText("确认撤销共享");
  await confirm.click();
  await expect(share).toBeEnabled();
  expect((await read()).shared).toBe(false);
  await share.click();
  await confirm.click();
  await expect(revoke).toBeVisible();

  const sourcePath = "**/api/admin/data-source";
  const name = page.getByLabel("配置名称", { exact: true });
  const save = page.getByRole("button", { name: "保存配置", exact: true });
  await page.route(
    "**" + path,
    (r) => r.fulfill({ status: 503, json: { error: "模拟读取失败" } }),
    { times: 1 },
  );
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(section.getByRole("alert")).toContainText("无法核实共享状态");
  await expect(revoke).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(revoke).toBeVisible();
  await expect(section.getByRole("alert")).toHaveCount(0);
  await name.fill("模拟新来源");
  await page.route(sourcePath, (route) => route.abort(), { times: 2 });
  await save.click();
  await expect(page.getByTestId("source-save-state")).toContainText(
    "保存结果待核实",
  );
  await expect(name).toHaveValue("模拟新来源");
  await expect(
    page.getByRole("button", { name: "手动拉取数据" }),
  ).toBeDisabled();
  await page.route(
    sourcePath,
    (r) => r.fulfill({ status: 503, json: { error: "模拟保存失败" } }),
    { times: 1 },
  );
  await save.click();
  await expect(page.getByText("模拟保存失败")).toBeVisible();
  await expect(name).toHaveValue("模拟新来源");
  await expect(section.getByRole("status")).toContainText("已指定共享");
  await page.route(
    sourcePath,
    async (r) => {
      if (r.request().method() === "POST") {
        expect((await r.fetch()).ok()).toBe(true);
        await r.abort();
      } else await r.continue();
    },
    { times: 1 },
  );
  await save.click();
  await expect(page.getByTestId("source-save-state")).toContainText("已保存");
  await expect(section.getByRole("status")).toContainText("原指定来源已失效");
  await expect(name).toHaveValue("模拟新来源");

  const delayed = Promise.withResolvers<void>();
  const submitted = Promise.withResolvers<void>();
  await page.route(
    sourcePath,
    async (route) => {
      const response = await route.fetch();
      submitted.resolve();
      await delayed.promise;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await save.click();
  await submitted.promise;
  await name.fill("正在编辑");
  delayed.resolve();
  await expect(save).toBeEnabled();
  await expect(name).toHaveValue("正在编辑");
  await expect(page.getByTestId("source-save-state")).toContainText(
    "有未保存更改",
  );

  // A failed sync of a newer same-name configuration cannot reuse the old pointer.
  const replacement = await page.request.post("/api/admin/data-source", {
    headers,
    data: { ...scheduledSource, appId: "denied", secret: "test-only" },
  });
  expect(replacement.ok()).toBe(true);
  const job = await (
    await page.request.post("/api/admin/syncs", { headers, data: {} })
  ).json();
  await expect
    .poll(
      async () =>
        (await (await page.request.get("/api/admin/jobs/" + job.id)).json())
          .status,
      { timeout: 30000 },
    )
    .toBe("failed");
  await open();
  await expect(section.getByRole("status")).toContainText("原指定来源已失效");
  await expect(share).toHaveCount(0);
  expect((await read()).shared).toBe(false);
  await revoke.click();
  await confirm.click();
  await expect(section.getByRole("status")).toHaveText("未共享");
});
