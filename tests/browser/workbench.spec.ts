import { test, expect } from "@playwright/test";
import { scheduledSource } from "../scheduled-feishu";
import { run } from "../fixtures";
import { signIn } from "./login";

test("工作台一次确认，同步后超时可继续，从预览页发布确切草稿", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  const origin = new URL(baseURL!).origin;
  await signIn(page.request, origin);
  const saved = await page.request.post("/api/admin/data-source", {
    headers: { origin },
    data: { ...scheduledSource, secret: "test-only" },
  });
  expect(saved.ok()).toBe(true);
  const old = await (await page.request.get("/api/dashboard")).json();
  const selected = { id: "" };
  let submits = 0;
  await page.route("**/api/admin/manual-runs", async (route) => {
    const id = route.request().postDataJSON().requestId;
    submits++;
    if (submits === 1) {
      selected.id = id;
      expect((await route.fetch()).status()).toBe(202);
      await route.abort("failed");
    } else {
      expect(id).toBe(selected.id);
      await route.continue();
    }
  });
  await page.goto("/admin");
  await page.getByRole("button", { name: "同步飞书并生成草稿" }).click();
  const confirm = page.getByRole("form", { name: "确认任务" });
  await expect(
    confirm.getByLabel("飞书数据源").locator("option:checked"),
  ).toContainText(scheduledSource.name);
  await expect(
    confirm.getByRole("heading", { name: "确认任务" }),
  ).toBeFocused();
  for (const width of [1440, 950, 620, 390]) {
    await page.setViewportSize({ width, height: 900 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    if (width === 1440 || width === 390)
      await page.screenshot({
        path: testInfo.outputPath(`workbench-${width}.png`),
        fullPage: true,
      });
  }
  await confirm.getByLabel("开始日期（上海时区）").fill(run.start);
  await confirm.getByLabel("结束日期（含）").fill(run.end);
  await confirm.getByRole("button", { name: "确认执行" }).click();
  await expect(
    confirm.getByRole("button", { name: "重新提交同一任务" }),
  ).toBeVisible();
  await page.reload();
  await expect(confirm.getByLabel("开始日期（上海时区）")).toHaveValue(
    run.start,
  );
  await confirm.getByRole("button", { name: "重新提交同一任务" }).click();
  await expect(confirm).toHaveCount(0);
  expect(submits).toBe(2);

  // Leave the workbench while the independent worker runs.
  await page.goto("/dashboard?view=canvas");
  await expect
    .poll(async () => {
      const data = await (
        await page.request.get(`/api/admin/jobs/${selected.id}`)
      ).json();
      return data.status;
    })
    .toBe("failed");
  const jobs = await (await page.request.get("/api/admin/jobs")).json();
  expect(
    jobs.filter(
      (job: { input: { syncBefore?: boolean } }) => job.input.syncBefore,
    ),
  ).toHaveLength(1);
  const failed = jobs.find((job: { id: string }) => job.id === selected.id);
  expect(failed.input.snapshotId).not.toBe(old.snapshot.id);
  expect(failed.saved_batches).toBeGreaterThan(0);
  expect(failed.error).toContain("超时");
  expect(
    (await (await page.request.get("/api/dashboard")).json()).report.id,
  ).toBe(old.report.id);

  await page.goto("/admin");
  await expect(page.getByText("已暂停", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "继续生成", exact: true }).click();
  await page
    .getByRole("link", { name: "打开报告预览" })
    .click({ timeout: 15000 });
  const finished = await (
    await page.request.get(`/api/admin/jobs/${selected.id}`)
  ).json();
  expect(finished.input.snapshotId).toBe(failed.input.snapshotId);
  await expect(page).toHaveURL(`/preview/${finished.output.reportId}`);
  await expect(page.locator("#report-view h1")).toHaveText("进度日志汇总");
  const guest = await browser.newContext({ baseURL: origin });
  try {
    expect((await guest.request.get("/api/reports/current")).status()).toBe(
      401,
    );
    await signIn(guest.request, origin, "member-b");
    expect(
      (
        await guest.request.get(`/preview/${finished.output.reportId}`)
      ).status(),
    ).toBe(403);
    expect(
      (await (await guest.request.get("/api/reports/current")).json()).report
        .id,
    ).toBe(old.report.id);
    await expect(
      page.getByRole("button", { name: "发布报告", exact: true }),
    ).toHaveCount(0);
    await expect(page.locator(".preview-bar")).toContainText("AI 初稿");
    await page
      .getByRole("button", { name: "确认复核并发布", exact: true })
      .press("Enter");
    await expect(
      page.getByRole("button", { name: "当前已发布", exact: true }),
    ).toBeDisabled();
    expect(
      (await (await guest.request.get("/api/reports/current")).json()).report
        .id,
    ).toBe(finished.output.reportId);
    await expect(
      page.getByRole("status").filter({ hasText: "已发布此版本" }),
    ).toBeVisible();
  } finally {
    await guest.close();
  }

  await test.step("在同一快照上试跑未保存的指令，只读预览不改已发布报告", async () => {
    await page.goto("/admin");
    await page.getByRole("button", { name: "系统指令", exact: true }).click();
    await page.getByLabel("进度日志生成系统指令").fill("测试独立试跑");
    await page.getByRole("tab", { name: "测试运行" }).click();
    const form = page.getByRole("form", { name: "测试设置" });
    await form.getByLabel("开始日期（上海时区）").fill(run.start);
    await form.getByLabel("结束日期（含）").fill(run.end);
    await form.getByLabel("关键结果（KR）").selectOption("k1");
    await form.getByRole("button", { name: "开始测试" }).click();
    await expect(page.getByText("测试完成", { exact: true })).toBeVisible({
      timeout: 15000,
    });
    const popup = page.waitForEvent("popup");
    await page.getByRole("link", { name: "查看最终展示效果" }).click();
    const preview = await popup;
    await expect(preview.locator(".kr-item")).toHaveCount(1);
    await expect(
      preview.getByText("本周无进展", { exact: true }),
    ).toBeVisible();
    await expect(
      preview.getByRole("button", { name: /发布|编辑草稿|保存草稿/ }),
    ).toHaveCount(0);
    await preview.locator(".meeting-column").first().dblclick();
    await expect(preview.getByRole("dialog")).toBeVisible();
    await preview.close();
    expect(
      (await (await page.request.get("/api/reports/current")).json()).report.id,
    ).toBe(finished.output.reportId);
  });
});
