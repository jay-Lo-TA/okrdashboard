import { test, expect } from "./login";

test("默认对话模型固定到指定版本，改地址后需重新填写密钥", async ({ page }) => {
  const tab = page.getByRole("button", { name: "AI 模型", exact: true });
  const reports = page.getByRole("button", { name: "报告管理", exact: true });
  const reportModel = page.getByRole("combobox", {
    name: "模型连接",
    exact: true,
  });
  const first = page.locator(".row").filter({ hasText: "test · v1 ·" });
  const selected = first.getByText("默认对话模型", { exact: true });
  await page.goto("/admin");
  await reports.click();
  const originalReportModel = await reportModel.inputValue();
  await tab.click();
  await expect(page.getByText("尚未指定默认对话模型。")).toBeVisible();
  await first.getByRole("button", { name: "设为默认对话模型" }).click();
  await expect(selected).toBeVisible();
  await first.getByRole("button", { name: "载入编辑" }).click();
  const retained = page.getByLabel("API key（已配置，留空保留）");
  const required = page.getByLabel("API key", { exact: true });
  const url = page.getByLabel("API 地址");
  const original = await url.inputValue();
  await expect(retained).toHaveValue("");
  await url.fill("https://other.invalid/v1");
  await expect(required).toHaveAttribute("required", "");
  await url.fill(original);
  await expect(retained).toHaveValue("");
  await page.getByLabel("模型名称", { exact: true }).fill("another");
  await page.getByRole("button", { name: "保存为新版本" }).click();
  await expect(page.getByRole("status")).toContainText("模型配置已保存");
  await expect(selected).toBeVisible();
  await page.getByRole("button", { name: "新建连接" }).click();
  await expect(required).toHaveAttribute("required", "");
  await reports.click();
  await expect(reportModel).toHaveValue(originalReportModel);
  await page.reload();
  await tab.click();
  await expect(selected).toBeVisible();
  const second = page.locator(".row").filter({ hasText: "another · v2 ·" });
  await second.getByRole("button", { name: "设为默认对话模型" }).click();
  await expect(second.getByText("默认对话模型", { exact: true })).toBeVisible();
  await expect(selected).toHaveCount(0);
});
