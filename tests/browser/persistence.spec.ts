import { test, expect } from "./login";
import { defaultSystemInstruction } from "../../lib/system-instruction";

async function setup(
  page: import("@playwright/test").Page,
  options: { failModels?: boolean; failSave?: boolean } = {},
) {
  let saved: any = {
    id: "11111111-1111-4111-8111-111111111111",
    version: 2,
    created_at: "2026-10-26T08:20:03Z",
    data: {
      name: "已保存的测试数据源",
      url: "https://example.feishu.cn/base/test",
      appId: "cli_saved_test",
      secretConfigured: true,
      tables: Object.fromEntries(
        ["objectives", "keyResults", "people", "logs"].map((role) => [
          role,
          {
            id: "tbl" + role,
            progressUnit: "text",
            fields:
              role === "objectives"
                ? { title: { id: "fldSaved", type: 1 } }
                : {},
          },
        ]),
      ),
    },
  };
  let models: any[] = [];
  await page.route("**/api/admin/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/session")) return route.continue();
    if (path.endsWith("/source-sharing"))
      return route.fulfill({
        json: { revision: 0, current: null, designated: null, shared: false },
      });
    if (path.endsWith("/data-source/test"))
      return route.fulfill({
        json: {
          tables: Object.entries(saved.data.tables).map(
            ([role, t]: [string, any]) => ({
              table_id: t.id,
              name: role,
              fields: [
                { field_id: "fldSaved", field_name: "原字段", type: 1 },
                { field_id: "fldChanged", field_name: "新字段", type: 1 },
              ],
              preview: [{ record_id: "private-preview", fields: {} }],
            }),
          ),
        },
      });
    if (path.endsWith("/data-source")) {
      if (route.request().method() === "POST") {
        if (options.failSave)
          return route.fulfill({
            status: 503,
            json: { error: "保存失败，请重试" },
          });
        const { secret, ...data } = route.request().postDataJSON();
        saved = {
          ...saved,
          version: saved.version + 1,
          data: {
            ...data,
            catalog: data.catalog
              ? {
                  tables: data.catalog.tables.map((t: any) => ({
                    name: t.name,
                    fields: t.fields.map((f: any) => ({
                      type: f.type,
                      field_name: f.field_name,
                      field_id: f.field_id,
                    })),
                    table_id: t.table_id,
                  })),
                }
              : undefined,
            secretConfigured: true,
          },
        };
      }
      return route.fulfill({ json: saved });
    }
    if (path.endsWith("/models") && options.failModels)
      return route.fulfill({
        status: 503,
        json: { error: "模型配置读取失败" },
      });
    if (path.endsWith("/models")) {
      if (route.request().method() === "POST") {
        const { apiKey, ...data } = route.request().postDataJSON();
        const record = {
          id: "22222222-2222-4222-8222-222222222222",
          name: data.name,
          version: 1,
          data: { ...data, keyConfigured: true },
        };
        models = [record, ...models];
        return route.fulfill({ json: record });
      }
      return route.fulfill({ json: models });
    }
    return route.fulfill({
      json: path.endsWith("/system-instruction")
        ? { current: null, initial: defaultSystemInstruction }
        : [],
    });
  });
  return () => saved;
}
test("映射保存后刷新恢复，编辑状态清晰且测试连接不等于保存", async ({
  page,
}) => {
  const stored = await setup(page);
  await page.goto("/admin");
  await page.getByRole("button", { name: "数据源", exact: true }).click();
  await expect(page.getByLabel("App ID", { exact: true })).toHaveValue(
    "cli_saved_test",
  );
  await expect(page.getByTestId("source-save-state")).toContainText("已保存");
  const title = page
    .locator("section.panel")
    .filter({
      has: page.getByRole("heading", { name: "O 目标表", exact: true }),
    })
    .getByRole("combobox", { name: "标题", exact: true });
  await expect(title).toHaveValue("fldSaved");
  await page.getByRole("button", { name: "测试连接并读取表结构" }).click();
  await title.selectOption("fldChanged");
  await expect(page.getByTestId("source-save-state")).toContainText(
    "有未保存更改",
  );
  expect(stored().data.tables.objectives.fields.title.id).toBe("fldSaved");
  await expect(
    page.getByRole("button", { name: "手动拉取数据" }),
  ).toBeDisabled();
  await page.getByRole("button", { name: "保存配置", exact: true }).click();
  await expect(page.getByTestId("source-save-state")).toContainText("已保存");
  await page.reload();
  await page.getByRole("button", { name: "数据源", exact: true }).click();
  await expect(title).toHaveValue("fldChanged");
  await expect(title.locator("option:checked")).toHaveText("新字段 · 类型 1");
  await expect(
    title.getByRole("option", { name: "原字段 · 类型 1", exact: true }),
  ).toHaveCount(1);
  await expect(
    page.getByRole("button", { name: "保存配置", exact: true }),
  ).toHaveCount(1);
  await expect(
    page.getByRole("button", { name: "保存数据源与映射", exact: true }),
  ).toHaveCount(0);
  await expect(page.getByTestId("source-save-state")).toContainText("已保存");
  expect(stored().data.catalog.tables[0].name).toBe("objectives");
  expect(stored().data.catalog.tables[0]).not.toHaveProperty("preview");
  await expect(page.getByLabel("App ID", { exact: true })).toHaveValue(
    "cli_saved_test",
  );
});
test("其他配置接口失败仍加载数据源，并明确显示加载错误", async ({ page }) => {
  await setup(page, { failModels: true });
  await page.goto("/admin");
  await expect(page.locator("main [role=alert]")).toContainText(
    "模型配置读取失败",
  );
  await page.getByRole("button", { name: "数据源", exact: true }).click();
  await expect(page.getByLabel("App ID", { exact: true })).toHaveValue(
    "cli_saved_test",
  );
});
test("保存失败保留未保存状态及当前映射", async ({ page }) => {
  await setup(page, { failSave: true });
  await page.goto("/admin");
  await page.getByRole("button", { name: "数据源", exact: true }).click();
  await page.getByLabel("配置名称", { exact: true }).fill("修改后的配置");
  await page.getByRole("button", { name: "保存配置", exact: true }).click();
  await expect(page.locator("main [role=alert]")).toContainText("保存失败");
  await expect(page.getByTestId("source-save-state")).toContainText(
    "有未保存更改",
  );
  await expect(page.getByLabel("配置名称", { exact: true })).toHaveValue(
    "修改后的配置",
  );
});

test("模型预设填入官方地址，自定义可编辑，保存刷新后仍可载入", async ({
  page,
}) => {
  await setup(page);
  await page.goto("/admin");
  await page.getByRole("button", { name: "AI 模型", exact: true }).click();
  const service = page.getByRole("combobox", {
    name: "模型服务商",
    exact: true,
  });
  const address = page.getByLabel("API 地址", { exact: true });
  await expect(service.locator("option")).toHaveCount(8);
  await expect(address).toHaveValue("https://api.openai.com/v1");
  await expect(address).toHaveAttribute("readonly", "");
  await service.selectOption("deepseek");
  await expect(
    page.getByRole("combobox", { name: "DeepSeek 思考模式", exact: true }),
  ).toHaveValue("disabled");
  await expect(address).toHaveValue("https://api.deepseek.com");
  await page.getByLabel("API key", { exact: true }).fill("private-test-key");
  await service.selectOption("qwen");
  await expect(address).toHaveValue(
    "https://dashscope.aliyuncs.com/compatible-mode/v1",
  );
  await expect(page.getByLabel("API key", { exact: true })).toHaveValue("");
  await service.selectOption("custom");
  await expect(address).toBeEditable();
  await address.fill("https://model.example/v1");
  await page.getByLabel("连接名称", { exact: true }).fill("测试连接");
  await page.getByLabel("模型名称", { exact: true }).fill("test-model");
  await page.getByLabel("API key", { exact: true }).fill("private-test-key");
  await page.getByRole("button", { name: "保存为新版本", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("模型配置已保存");
  await page.reload();
  await page.getByRole("button", { name: "AI 模型", exact: true }).click();
  await page.getByRole("button", { name: "载入编辑", exact: true }).click();
  await expect(service).toHaveValue("custom");
  await expect(address).toHaveValue("https://model.example/v1");
  await expect(page.getByLabel("模型名称", { exact: true })).toHaveValue(
    "test-model",
  );
  await expect(
    page.getByLabel("API key（已配置，留空保留）", { exact: true }),
  ).toHaveValue("");
  await service.selectOption("kimi");
  await expect(page.getByLabel("API key", { exact: true })).toHaveAttribute(
    "required",
    "",
  );
});
