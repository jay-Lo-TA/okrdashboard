import { test, expect } from "./login";

test("周五周报明确绑定模型及指令，继续生成或选择独立更正稿", async ({
  page,
}) => {
  const model = {
    id: "model-a",
    name: "周报测试",
    version: 3,
    data: { model: "test" },
  };
  const instruction = {
    id: "instruction-b",
    version: 4,
    data: { systemPrompt: "测试指令" },
  };
  await page.route("**/api/admin/models", (route) =>
    route.fulfill({ json: [model] }),
  );
  await page.route("**/api/admin/system-instruction", (route) =>
    route.fulfill({ json: { current: instruction } }),
  );
  const original = {
    week_version_id: "regular",
    kind: "regular",
    status: "failed",
    error: "模型调用失败",
    report_id: "",
    job_id: "job",
  };
  const correction = {
    week_version_id: "correction",
    kind: "correction",
    stats: { total: 3, filled: 3, rate: 100 },
    created_at: "2026-12-11T04:00:00Z",
  };
  const run = {
    id: "capture",
    version: 2,
    status: "succeeded",
    period_start: "2026-12-03T23:00:00Z",
    scheduled_at: "2026-12-10T23:00:00Z",
    stats: { total: 3, filled: 2, rate: 66.7 },
    drafts: [original, correction],
  };
  const posts: unknown[] = [];
  let reportSettings: object | null = null;
  await page.route("**/api/admin/friday-schedule", (route) =>
    route.fulfill({ json: { runs: [run], reportSettings } }),
  );
  await page.route("**/api/admin/friday-report-settings", (route) => {
    posts.push(route.request().postDataJSON());
    reportSettings = {
      modelId: model.id,
      modelName: model.name,
      modelVersion: 3,
      workflowId: instruction.id,
      instructionVersion: 4,
    };
    return route.fulfill({ json: { ok: true } });
  });
  await page.route("**/api/admin/friday-schedule/capture/generate", (route) => {
    posts.push(route.request().postDataJSON());
    original.status = "succeeded";
    original.error = "";
    original.report_id = "draft";
    return route.fulfill({ status: 202, json: { job_id: "job" } });
  });
  await page.goto("/admin");
  await page.getByRole("button", { name: "同步记录", exact: true }).click();
  const panel = page.getByRole("region", { name: "周五飞书采集" });
  const bind = panel.getByRole("button", { name: "绑定周报配置" });
  await expect(bind).toBeDisabled();
  await panel.getByLabel("周报模型").selectOption(model.id);
  await bind.click();
  await expect(panel).toContainText("已绑定周报测试 v3");
  await expect(panel).toContainText("系统指令 v4");
  await expect(panel).toContainText("生成失败");
  await expect(panel).toContainText("模型调用失败");
  await panel.getByRole("button", { name: "继续生成" }).click();
  await expect(panel.getByRole("link", { name: "待复核" })).toHaveAttribute(
    "href",
    "/preview/draft",
  );
  await expect(panel).toContainText("更正");
  await expect(panel).toContainText("3/3");
  await panel.getByRole("button", { name: "生成更正稿" }).click();
  await expect
    .poll(() => posts)
    .toEqual([
      { modelId: model.id, workflowId: instruction.id },
      { weekVersionId: "regular" },
      { weekVersionId: "correction" },
    ]);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
});
