import { test, expect } from "./login";
import { weeklySource } from "../database-fixtures";

test("周五采集单独启停，按北京时间显示固定区间、留档重试和缺口", async ({
  page,
}) => {
  const source = {
    id: "12111111-1111-4111-8111-111111111111",
    name: weeklySource.name,
    version: 4,
    data: weeklySource,
  };
  await page.route("**/api/admin/data-source", (route) =>
    route.fulfill({ json: source }),
  );
  const run = {
    id: "friday-slot",
    job_id: "friday-job",
    version: 4,
    status: "failed",
    retryable: true,
    snapshot_id: "friday-capture",
    error: "周明细保存失败",
    period_start: "2026-12-24T23:00:00.000Z",
    scheduled_at: "2026-12-31T23:00:00.000Z",
    read_started_at: "2026-12-31T23:00:05.000Z",
    observed_at: "2026-12-31T23:05:00.000Z",
    gaps: [] as { logId: string; reason: string }[],
  };
  await page.route("**/api/admin/jobs", (route) =>
    route.fulfill({
      json: [
        {
          id: run.job_id,
          kind: "sync",
          status: "failed",
          created_at: run.scheduled_at,
          input: { purpose: "friday" },
          error: run.error,
        },
      ],
    }),
  );
  let enabled = false;
  const posts: unknown[] = [];
  await page.route("**/api/admin/friday-schedule", (route) => {
    if (route.request().method() === "POST") {
      const data = route.request().postDataJSON();
      posts.push(data);
      enabled = data.enabled;
    }
    return route.fulfill({
      json: {
        config_id: source.id,
        version: source.version,
        name: source.name,
        source_key: "feishu:" + "a".repeat(64),
        next_run_at: enabled ? "2027-01-07T23:00:00.000Z" : null,
        runs: [run],
      },
    });
  });
  await page.route("**/api/admin/friday-schedule/friday-job/retry", (route) => {
    run.retryable = false;
    run.status = "gap";
    run.error = "";
    run.gaps.push({ logId: "log001", reason: "未核实首次有效填写时间字段" });
    return route.fulfill({ status: 202, json: { job_id: "new-job" } });
  });
  await page.goto("/admin");
  await page.getByRole("button", { name: "同步记录", exact: true }).click();
  const panel = page.getByRole("region", { name: "周五飞书采集" });
  await expect(panel).toContainText("07:00");
  await expect(panel).toContainText("按日期");
  await panel.getByRole("button", { name: "启用周五采集" }).click();
  await expect(panel).toContainText("下次执行");
  await expect(panel).toContainText("2026/12/25 07:00:00");
  await expect(panel).toContainText("2027/1/1 07:00:00");
  await expect(panel).toContainText("2027/1/1 07:05:00");
  await page.getByRole("button", { name: "任务工作台", exact: true }).click();
  await page.getByRole("button", { name: "查看采集记录" }).press("Enter");
  const retry = panel.getByRole("button", { name: "重试留档" });
  await expect(retry).toBeFocused();
  await expect(retry).toBeInViewport();
  await retry.press("Enter");
  await expect(panel).toContainText("未核实首次有效填写时间字段");
  await expect(panel).toContainText("log001");
  await expect(panel).toContainText("缺口");
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  await panel.getByRole("button", { name: "停用周五采集" }).click();
  await expect(
    panel.getByRole("button", { name: "启用周五采集" }),
  ).toBeVisible();
  expect(posts).toEqual([
    { enabled: true, configId: source.id },
    { enabled: false },
  ]);
});
