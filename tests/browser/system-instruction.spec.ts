import { test, expect, type Page } from "./login";
import { defaultRules } from "../../lib/instruction-rules";
import { defaultSystemInstruction } from "../../lib/system-instruction";
async function setup(
  page: Page,
  options: { empty?: boolean; failSave?: boolean; failLoad?: boolean } = {},
) {
  let failLoad = options.failLoad;
  let current: any = options.empty
    ? null
    : {
        id: "11111111-1111-4111-8111-111111111111",
        version: 2,
        created_at: "2026-10-31T02:00:00Z",
        data: defaultSystemInstruction,
      };
  const history = current
    ? [
        current,
        {
          ...current,
          id: "44444444-4444-4444-8444-444444444444",
          version: 1,
          data: {
            ...defaultSystemInstruction,
            systemPrompt: "初期版本",
            rules: {
              ...defaultRules,
              meeting: {
                ...defaultRules.meeting,
                risks: { ...defaultRules.meeting.risks, maxItems: 2 },
              },
            },
            note: "首次保存",
          },
        },
      ]
    : [];
  let reportCalls = 0;
  await page.route("**/api/admin/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/session")) return route.continue();
    if (path.endsWith("/trials/latest")) return route.fulfill({ json: null });
    if (path.endsWith("/system-instruction/history"))
      return route.fulfill({ json: history });
    if (path.endsWith("/system-instruction")) {
      if (failLoad)
        return route.fulfill({
          status: 503,
          json: { error: "系统指令读取失败" },
        });
      if (route.request().method() === "POST") {
        if (options.failSave)
          return route.fulfill({ status: 503, json: { error: "保存失败" } });
        const data = route.request().postDataJSON();
        current = {
          id: "22222222-2222-4222-8222-222222222222",
          version: (current?.version || 0) + 1,
          created_at: "2026-10-31T03:00:00Z",
          data: {
            systemPrompt: data.systemPrompt.trim(),
            rules: data.rules,
            note: data.note,
            outputSchema: defaultSystemInstruction.outputSchema,
          },
        };
        history.unshift(current);
        return route.fulfill({ json: current });
      }
      return route.fulfill({
        json: { current, initial: defaultSystemInstruction },
      });
    }
    if (path.endsWith("/report-runs")) reportCalls++;
    return route.fulfill({ json: path.endsWith("/data-source") ? null : [] });
  });
  await page.goto("/admin");
  await page.getByRole("button", { name: "系统指令", exact: true }).click();
  return {
    current: () => current,
    reportCalls: () => reportCalls,
    allowLoad: () => {
      failLoad = false;
    },
  };
}
const editor = (page: Page) =>
  page.getByRole("textbox", { name: "进度日志生成系统指令", exact: true });
const save = (page: Page) =>
  page.getByRole("button", { name: "保存系统指令", exact: true });
test("只有一个系统指令窗口，初版规则预填且可整体编辑保存，刷新恢复", async ({
  page,
}) => {
  const stored = await setup(page, { empty: true });
  await expect(page.getByRole("tab")).toHaveText([
    "系统指令",
    "输出配置",
    "测试运行",
    "历史版本",
  ]);
  await expect(page.locator(".system-instruction-editor textarea")).toHaveCount(
    1,
  );
  await expect(
    page.getByRole("button", { name: "工作流", exact: true }),
  ).toHaveCount(0);
  await expect(editor(page)).toHaveValue(defaultSystemInstruction.systemPrompt);
  await expect(save(page)).toBeEnabled();
  await editor(page).fill(
    "# 角色\n按日志编写报告。\n# 规则\n信号必须引用证据。",
  );
  await page.getByLabel("版本说明").fill("补充证据要求");
  await save(page).click();
  await expect(
    page.locator(".system-instruction-footer [role=status]"),
  ).toContainText("已保存 v1");
  await page.reload();
  await page.getByRole("button", { name: "系统指令", exact: true }).click();
  await expect(editor(page)).toHaveValue(stored.current().data.systemPrompt);
  await expect(save(page)).toBeDisabled();
  expect(stored.current().data.note).toBe("补充证据要求");
  expect(stored.reportCalls()).toBe(0);
});
test("未保存编辑跨页签保留，空指令禁止保存，保存失败保留编辑", async ({
  page,
}) => {
  await setup(page, { failSave: true });
  await expect(save(page)).toBeDisabled();
  await editor(page).fill("修改后的完整规则");
  await page.getByRole("button", { name: "报告管理", exact: true }).click();
  await expect(
    page.getByRole("combobox", { name: "工作流版本", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByText("v2 · 最近保存的系统指令", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "系统指令", exact: true }).click();
  await expect(editor(page)).toHaveValue("修改后的完整规则");
  await save(page).click();
  await expect(page.locator("main [role=alert]")).toContainText(
    "当前修改已保留",
  );
  await expect(editor(page)).toHaveValue("修改后的完整规则");
  await editor(page).fill("  ");
  await expect(save(page)).toBeDisabled();
});
test("加载失败不能以默认值覆盖配置，重试后正确加载", async ({ page }) => {
  const stored = await setup(page, { failLoad: true });
  await expect(editor(page)).toHaveCount(0);
  await expect(save(page)).toHaveCount(0);
  stored.allowLoad();
  await page.getByRole("button", { name: "重新加载系统指令" }).click();
  await expect(editor(page)).toHaveValue(defaultSystemInstruction.systemPrompt);
  await expect(save(page)).toBeDisabled();
});
test("查看历史、对比差异、取消恢复保留草稿，确认恢复新增版本", async ({
  page,
}) => {
  const stored = await setup(page);
  await editor(page).fill("未保存的修改");
  const historyTab = page.getByRole("tab", { name: "历史版本" });
  await historyTab.click();
  await expect(page.getByText("首次保存", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "用同一批日志测试两版" }),
  ).toBeEnabled();
  await expect(page.locator(".instruction-diff")).toContainText("初期版本");
  await expect(page.locator(".instruction-diff")).toContainText("最多 2 条");
  await page.getByRole("button", { name: "用同一批日志测试两版" }).click();
  await expect(page.getByRole("tab", { name: "测试运行" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByRole("combobox", { name: "测试指令" })).toHaveValue(
    "44444444-4444-4444-8444-444444444444",
  );
  await expect(page.getByRole("combobox", { name: "对比版本" })).toHaveValue(
    "11111111-1111-4111-8111-111111111111",
  );
  await historyTab.click();
  await page.getByRole("button", { name: "查看 v1" }).click();
  const restore = page.getByRole("button", { name: "恢复为新版本" });
  page.once("dialog", (dialog) => dialog.dismiss());
  await restore.click();
  await page.getByRole("tab", { name: "系统指令" }).click();
  await expect(editor(page)).toHaveValue("未保存的修改");
  await historyTab.click();
  page.once("dialog", (dialog) => dialog.accept());
  await restore.click();
  await expect(editor(page)).toHaveValue("初期版本");
  await expect(
    page.locator(".system-instruction-footer [role=status]"),
  ).toContainText("已保存 v3");
  await historyTab.click();
  await expect(page.getByRole("button", { name: "查看 v1" })).toBeVisible();
  expect(stored.reportCalls()).toBe(0);
});
test("恢复默认指令仅修改草稿，方向键切换子页签保留未保存状态", async ({
  page,
}) => {
  const stored = await setup(page);
  await editor(page).fill("自定义版本");
  await save(page).click();
  await expect(save(page)).toBeDisabled();
  await page.getByRole("button", { name: "恢复默认指令" }).click();
  await expect(editor(page)).toHaveValue(defaultSystemInstruction.systemPrompt);
  await page.getByRole("tab", { name: "系统指令" }).press("ArrowRight");
  await expect(page.getByRole("tab", { name: "输出配置" })).toBeFocused();
  await expect(page.getByText("有未保存修改")).toBeVisible();
  expect(stored.current().data.systemPrompt).toBe("自定义版本");
});
for (const width of [1440, 950, 620, 390])
  test(`系统指令界面 ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 950 });
    await setup(page);
    await expect(editor(page)).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await editor(page).focus();
    await page.keyboard.press("End");
    await page.keyboard.type(" ");
    await expect(save(page)).toBeEnabled();
    await page.screenshot({
      path: `test-results/system-instruction-${width}.png`,
      fullPage: true,
      animations: "disabled",
    });

    for (const name of ["输出配置", "历史版本"]) {
      await page.getByRole("tab", { name }).click();
      if (name === "历史版本")
        await expect(
          page.getByRole("button", { name: "查看 v1" }),
        ).toBeVisible();
      else await expect(page.locator(".instruction-rule")).toHaveCount(7);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
    }
  });
