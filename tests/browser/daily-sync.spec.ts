import { test, expect } from "./login";
import { scheduledSource } from "../scheduled-feishu";

test("同步记录中单独启停零点同步、显示当日故障并重试", async ({ page }) => {
  const source = {
    id: "11111111-1111-4111-8111-111111111111",
    name: scheduledSource.name,
    version: 3,
    data: scheduledSource,
  };
  await page.route("**/api/admin/data-source", (route) =>
    route.fulfill({ json: source }),
  );
  const run = {
    id: "slot",
    scheduled_at: "2026-12-31T16:00:00.000Z",
    started_at: "2026-12-31T16:00:01.000Z",
    finished_at: "2026-12-31T16:00:11.000Z",
    version: 3,
    job_id: "last-job",
    status: "failed",
    error: "飞书连接中断",
    retryable: true,
  };
  let enabled = false;
  const posts: unknown[] = [];
  await page.route("**/api/admin/sync-schedule", (route) => {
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
        next_run_at: enabled ? "2027-01-01T16:00:00.000Z" : null,
        runs: [run],
      },
    });
  });
  await page.route("**/api/admin/sync-schedule/last-job/retry", (route) => {
    run.retryable = false;
    run.status = "queued";
    run.error = "";
    return route.fulfill({ status: 202, json: { job_id: "new-job" } });
  });
  await page.goto("/admin");
  await page.getByRole("button", { name: "同步记录", exact: true }).click();
  const panel = page.getByRole("region", { name: "每日飞书同步" });
  await expect(panel).toContainText("00:00");
  await panel.getByRole("button", { name: "启用每日同步" }).click();
  await expect(panel).toContainText("下次执行");
  await expect(panel).toContainText("飞书连接中断");
  await panel.getByRole("button", { name: "重试同步" }).click();
  await expect(panel).toContainText("排队中");
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  expect(
    await panel.locator("tbody td:not(:last-child)").evaluateAll((cells) =>
      cells.map((cell) => {
        const range = document.createRange();
        range.selectNodeContents(cell);
        const lines = Array.from(range.getClientRects())
          .filter((rect) => rect.width > 0)
          .map((rect) => rect.top);
        return new Set(lines).size;
      }),
    ),
  ).toEqual([1, 1, 1, 1, 1]);
  await panel.getByRole("button", { name: "停用每日同步" }).click();
  await expect(
    panel.getByRole("button", { name: "启用每日同步" }),
  ).toBeVisible();
  expect(posts).toEqual([
    { enabled: true, configId: source.id },
    { enabled: false },
  ]);
});

test.describe("成员看板", () => {
  test.use({ account: "member-a" });
  test("看板不提供原始表入口", async ({ page }) => {
    await page.goto("/dashboard?view=canvas");
    await expect(page.locator(".canvas-footer")).toBeVisible();
    await expect(
      page.locator(".canvas-footer a,.source-link,.compact-source"),
    ).toHaveCount(0);
  });
});
