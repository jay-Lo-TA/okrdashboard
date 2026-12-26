import { test, expect, type Page } from "./login";
import { renderDashboard } from "../../lib/render";
import { snapshot } from "../fixtures";

async function openDetail(page: Page, expand = false) {
  const html = await renderDashboard(snapshot().graph, null);
  await page.route("/dashboard?view=canvas", (route) =>
    route.fulfill({ contentType: "text/html", body: html }),
  );
  await page.goto("/dashboard?view=canvas");
  if (expand) await page.locator("#expand").click();
  await page.locator(".node[data-id]").first().click();
  await expect(page.locator("#detail")).toBeVisible();
}
async function blankPoint(page: Page, margin = 8) {
  return page.locator("#viewport").evaluate((viewport, margin) => {
    const r = viewport.getBoundingClientRect();
    for (let y = r.top + margin; y < r.bottom - margin; y += 30)
      for (let x = r.left + margin; x < r.right - margin; x += 30) {
        const element = document.elementFromPoint(x, y);
        if (element?.closest("#viewport") && !element.closest(".node,button"))
          return { x, y };
      }
    throw new Error("未找到画布空白区域");
  }, margin);
}
for (const width of [1440, 390])
  test(`点击空白关闭详情，节点与详情内部点击正常 ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 950 });
    await openDetail(page);
    await page.locator("#detail h2").click();
    await expect(page.locator("#detail")).toBeVisible();
    const p = await blankPoint(page);
    await page.mouse.click(p.x, p.y);
    await expect(page.locator("#detail")).toBeHidden();
    await page.locator(".node[data-id]").first().click();
    await expect(page.locator("#detail")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("#detail")).toBeHidden();
  });
test("空白拖动画布不触发关闭，随后单击仍能关闭", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 950 });
  await openDetail(page, true);
  const p = await blankPoint(page, 80);
  const before = await page
    .locator("#viewport")
    .evaluate((el) => el.scrollLeft);
  await page.mouse.move(p.x, p.y);
  await page.mouse.down();
  await page.mouse.move(p.x - 70, p.y - 30, { steps: 8 });
  await page.mouse.up();
  await expect(page.locator("#detail")).toBeVisible();
  await expect
    .poll(() => page.locator("#viewport").evaluate((el) => el.scrollLeft))
    .not.toBe(before);
  const next = await blankPoint(page);
  await page.mouse.click(next.x, next.y);
  await expect(page.locator("#detail")).toBeHidden();
});

test("状态筛选保留两条祖先路径，拖动共享 KR 仅改变该实例及其连线", async ({
  page,
}) => {
  await openDetail(page);
  await page.locator("#status-filter").selectOption("进行中");
  await expect(page.getByText("祖先路径", { exact: true })).toHaveCount(2);
  await expect(page.locator('[data-id="k3"]')).toHaveCount(0);
  const first = page.locator('[data-position-key="o1/k1"]');
  const second = page.locator('[data-position-key="o2/k1"]');
  await first.scrollIntoViewIfNeeded();
  const incoming = page.locator('[data-to="o1/k1"] path');
  const outgoing = page.locator('[data-to="o1/k1/k2"] path');
  const other = page.locator('[data-to="o2/k1"] path');
  const before = await Promise.all(
    [incoming, outgoing, other].map((edge) => edge.getAttribute("d")),
  );
  await first.hover();
  const box = (await first.boundingBox())!;
  await page.mouse.down();
  await page.mouse.move(
    box.x + box.width / 2 + 24,
    box.y + box.height / 2 + 12,
    { steps: 5 },
  );
  await page.mouse.up();
  await expect(first).not.toHaveCSS("transform", "none");
  await expect(second).toHaveCSS("transform", "none");
  await expect(incoming).not.toHaveAttribute("d", before[0]!);
  await expect(outgoing).not.toHaveAttribute("d", before[1]!);
  await expect(other).toHaveAttribute("d", before[2]!);
  await first.locator(".toggle").click();
  await expect(page.locator('[data-position-key="o1/k1/k2"]')).toHaveCount(0);
  await expect(first).not.toHaveCSS("transform", "none");
});

test("关系图进度保留三位小数，零值、百分比和空值正确且不改原数据", async ({
  page,
}) => {
  let html = "";
  await page.route("/dashboard?view=canvas", (route) =>
    route.fulfill({ contentType: "text/html", body: html }),
  );
  for (const [value, expected, width] of [
    ["0.333333333333333", "0.333", "33.3%"],
    ["0", "0.000", "0%"],
    ["33.333333333333%", "33.333%", "33.333%"],
    ["", ""],
    ["待确认", "待确认"],
  ]) {
    const graph = snapshot().graph;
    graph.nodes.k1.progress = value;
    html = await renderDashboard(graph, null);
    await page.goto("/dashboard?view=canvas");
    await page.locator("#expand").click();
    const node = page.locator('.node[data-id="k1"]').first();
    const fill = node.locator(".node-progress .track i");
    if (width)
      expect(await fill.evaluate((el) => (el as HTMLElement).style.width)).toBe(
        width,
      );
    else await expect(fill).toHaveCount(0);
    if (expected)
      await expect(
        node
          .locator(".tag")
          .filter({ hasText: new RegExp(`^${expected.replace(".", "\\.")}$`) }),
      ).toHaveCount(1);
    else await expect(node.locator(".tag")).not.toContainText(["0.000"]);
    await node.focus();
    await node.press("Enter");
    await expect(
      page.locator("#detailbody p").filter({ hasText: "进度（主表）" }),
    ).toHaveText(`进度（主表）：${expected || "未填写"}`);
    const stored = await page.locator("#dataset").textContent();
    expect(JSON.parse(stored!).nodes.k1.progress).toBe(value);
  }
});
