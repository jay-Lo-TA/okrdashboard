import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { test, expect, type Page } from "./login";
import { weeklySnapshot, weeklySource } from "../database-fixtures";
import { normalize, sourceKey, type RecordRow } from "../../lib/feishu";
import { applyMigrations } from "../../lib/migrations";
import { writeSnapshot } from "../../lib/okr-snapshot";
import { archiveWeek, correctWeek } from "../../lib/okr-week";
import { queryWeeks, queryWeekDetails } from "../../lib/week-query";

const home = "/dashboard?view=report&section=weeks";
const first = "2026-12-11";
const second = "2026-12-18";
const now = new Date("2027-01-01T09:00:00+08:00");
let db: PGlite;
test.use({ account: "member-a" });

// Use the production read model with an isolated source and a controllable clock.
test.beforeAll(async () => {
  db = await PGlite.create();
  await db.transaction(applyMigrations);
  const admin = randomUUID(),
    config = randomUUID();
  const source = structuredClone(weeklySource);
  source.tables.logs.fields.filledAt = {
    id: "filledAt",
    type: 5,
    verifiedFirstFill: true,
  };
  const key = sourceKey(source, "weeks");
  await db.query(
    "INSERT INTO admins(id,username,password_hash,role) VALUES ($1,'test','unused','admin')",
    [admin],
  );
  await db.query(
    "INSERT INTO configurations(id,kind,name,version,data) VALUES ($1,'source','模拟',1,'{}')",
    [config],
  );
  await db.query(
    "INSERT INTO sync_schedule(purpose,source_key,config_id) VALUES ('friday',$1,$2)",
    [key, config],
  );

  let order = 0;
  async function release(version: string, at: string) {
    const id = randomUUID();
    await db.query(
      "INSERT INTO reports(id,snapshot_id,week_version_id,data) SELECT $1,due_snapshot_id,id,'{}' FROM okr_week_versions WHERE id=$2",
      [id, version],
    );
    await db.query(
      `INSERT INTO publications(id,report_id,admin_id,reviewer_id,created_at,reviewed_at,week_version_id,publication_order,preview_hash)
       VALUES ($1,$2,$3,$3,$4,$4,$5,$6,'mock')`,
      [randomUUID(), id, admin, at, version, ++order],
    );
  }
  async function save(
    raw: Record<string, RecordRow[]>,
    start: string,
    end: string,
  ) {
    const snapshot = normalize(source, raw, {});
    snapshot.sourceKey = key;
    snapshot.graph.snapshot.readStartedAt = start;
    snapshot.graph.snapshot.extractedAt = snapshot.extractedAt = end;
    const id = randomUUID();
    await db.transaction((tx) => writeSnapshot(tx, id, snapshot, config));
    return id;
  }
  for (const cutoffDate of [
    "2026-11-27",
    "2026-12-04",
    first,
    second,
    "2027-01-01",
  ]) {
    const raw = weeklySnapshot(cutoffDate === second ? 2 : 1).raw as Record<
      string,
      RecordRow[]
    >;
    for (const row of raw.logs) row.fields.filledAt = row.fields.date;
    if (cutoffDate !== first && cutoffDate !== second) raw.logs = [];
    if (cutoffDate === "2026-11-27")
      for (const row of raw.keyResults) row.fields.status = "已结束";
    if (cutoffDate === "2027-01-01") {
      raw.keyResults[0].fields.dept = "";
      for (let i = 0; i < 21; i++)
        raw.keyResults.push({
          record_id: "extra" + i,
          fields: { ...raw.keyResults[0].fields, title: "额外结果 " + i },
        });
    }
    const snapshotId = await save(
      raw,
      cutoffDate + "T07:00:00+08:00",
      cutoffDate + "T07:05:00+08:00",
    );
    const v = await db.transaction((tx) =>
      archiveWeek(tx, { sourceKey: key, snapshotId, cutoffDate }, now),
    );
    expect(v.status).toBe("complete");
    await release(v.id, cutoffDate + "T08:00:00+08:00");
    if (cutoffDate === first) {
      raw.logs = [
        {
          record_id: "omitted",
          fields: {
            filledAt: "2026-12-11T06:58:00+08:00",
            krIds: ["C"],
            body: "更正原文 <img src=x>",
          },
        },
      ];
      const at = "2026-12-11T06:59:00+08:00";
      const evidenceSnapshotId = await save(raw, at, at);
      const fix = await db.transaction((tx) =>
        correctWeek(tx, { versionId: v.id, evidenceSnapshotId }, now),
      );
      expect(fix.status).toBe("complete");
      await release(fix.id, "2027-01-01T10:00:00+08:00");
    }
  }
});
test.afterAll(async () => {
  await db.close();
});

async function weeks(page: Page) {
  const clock = { at: now };
  await page.route("**/api/weeks**", async (route) => {
    const url = new URL(route.request().url());
    const input = Object.fromEntries(url.searchParams);
    const data = url.pathname.endsWith("/details")
      ? await queryWeekDetails(db, input, clock.at)
      : await queryWeeks(db, input, clock.at);
    await route.fulfill(
      data
        ? { json: data }
        : { status: 404, json: { error: "该期暂无可用的已发布数据" } },
    );
  });
  return clock;
}

for (const width of [1440, 360])
  test(`逐周核验应填、未填、首次有效填写及跨年 ${width}`, async ({
    page,
  }, info) => {
    await weeks(page);
    await page.setViewportSize({ width, height: 840 });
    await page.goto("/dashboard?view=report");
    await page.getByRole("button", { name: "每周填写率" }).press("Enter");
    const panel = page.locator("#week-view");
    const select = (date: string) =>
      panel.locator(`[data-cutoff-date="${date}"]`);
    await expect(select(first)).toContainText("66.7%");
    await expect(select(second)).toContainText("100.0%");
    await expect(select("2026-11-27")).toContainText("无应填");
    await expect(select("2026-12-04")).toContainText("0.0%");
    await expect(panel).toContainText("2026-12-25 07:00（含）");
    await expect(panel).toContainText("2027-01-01 07:00（不含）");
    await expect(panel.locator("#week-summary")).toContainText("暂无可比数据");
    await select(first).press("Enter");
    await expect(select(first)).toHaveAttribute("aria-pressed", "true");
    await expect(panel).toContainText("2026-12-11 07:05:00");
    await expect(panel.locator('[data-kr-id="A"]')).toContainText("联合负责人");
    await expect(panel.locator('[data-kr-id="D"]')).toHaveCount(0);
    await expect(page.getByRole("link", { name: "管理后台" })).toHaveCount(0);
    await expect(panel).not.toContainText(/草稿|未发布|待复核/);
    expect(await panel.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(
      true,
    );
    await page.screenshot({ path: info.outputPath(`weeks-${width}.png`) });
    await panel.locator('[data-kr-id="A"]').press("Enter");
    await expect(panel.locator("[data-log-id]")).toHaveCount(3);
    await expect(panel.locator('[data-log-id="sunday"]')).toContainText(
      "无进展",
    );
    await expect(panel.locator('[data-log-id="shared"]')).toContainText(
      "06:59:59.999",
    );
    await panel.getByRole("button", { name: /未填 1/ }).click();
    await expect(panel.locator("[data-kr-id]")).toHaveCount(1);
    await panel.locator('[data-kr-id="C"]').click();
    await expect(page).toHaveURL(/krId=C/);
    await expect(panel.locator('[data-kr-id="C"]')).toBeFocused();
    await expect(panel.locator("[data-log-id]")).toHaveCount(0);
    await page.reload();
    await expect(panel.locator('[data-kr-id="C"]')).toBeFocused();
    await select(second).click();
    await expect(panel).toContainText("+33.3 个百分点");
    await expect(panel.locator('[data-kr-id="A"]')).not.toContainText(
      "联合负责人",
    );
    await panel.locator('[data-kr-id="C"]').click();
    const log = panel.locator('[data-log-id="cutoff"]');
    await expect(log).toContainText("2026-12-11 07:00:00");
    await expect(log).toContainText("七点后开始复测");
    await log.getByRole("button", { name: "定位此日志" }).click();
    await expect(page).toHaveURL(/logId=cutoff/);
    await page.reload();
    await expect(log).toBeFocused();
    await expect(log).toBeInViewport();
    expect(await panel.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(
      true,
    );
    await page.goBack();
    await expect(page).not.toHaveURL(/logId=/);
    await page.goBack();
    await expect(panel.locator("[data-kr-id]")).toHaveCount(3);
    await page.goBack();
    await expect(panel.locator('[data-kr-id="C"]')).toBeFocused();
    await page.getByRole("button", { name: "当期报告" }).click();
    await expect(page).toHaveURL("/dashboard?view=report");
    await expect(page.locator(".report-download-button")).toBeVisible();
  });

test("按发布刷新，旧引用固定原周，错配和撤销不可静默换版", async ({ page }) => {
  const clock = await weeks(page);
  clock.at = new Date("2026-12-11T07:30:00+08:00");
  await page.clock.install();
  await page.goto(home);
  const panel = page.locator("#week-view");
  const refresh = () => page.clock.fastForward(15000);
  await expect(panel).toContainText("该期暂无可用的已发布数据");
  await expect(panel.locator("[data-kr-id]")).toHaveCount(0);
  clock.at = new Date("2026-12-11T08:00:00+08:00");
  await refresh();
  await expect(panel.locator('[data-kr-id="C"]')).toBeVisible();
  clock.at = new Date("2026-12-12T00:00:00+08:00");
  await refresh();
  await panel.getByRole("button", { name: /未填 1/ }).click();
  await panel.locator('[data-kr-id="C"]').click();
  await expect(panel.locator('[data-kr-id="C"]')).toBeFocused();
  const url = new URL(page.url());
  expect(url.searchParams.get("kind")).toBe("missing");
  expect(url.searchParams.get("reportId")).toBeTruthy();
  expect(url.searchParams.get("weekVersionId")).toBeTruthy();
  clock.at = new Date("2027-01-01T10:00:00+08:00");
  await refresh();
  await expect(panel).toContainText("历史发布版");
  await expect(panel.locator('[data-kr-id="C"]')).toBeFocused();
  await panel.locator(`[data-cutoff-date="${first}"]`).click();
  await expect(panel).toContainText("历史发布版");
  await page.reload();
  await expect(panel).toContainText("历史发布版");
  await expect(panel).toContainText("66.7%");
  await expect(panel).not.toContainText(/100\.0%|更正原文/);
  await expect(panel.locator("[data-kr-id]")).toHaveCount(1);
  await panel.getByRole("button", { name: "查看最新发布" }).click();
  await expect(panel).toContainText("已发布更正");
  await expect(panel).toContainText("100.0%");
  await panel.locator('[data-kr-id="C"]').click();
  await expect(panel).toContainText("更正原文 <img src=x>");
  await expect(panel.locator("img")).toHaveCount(0);
  await page.goto(url.href);
  await expect(panel.locator('[data-kr-id="C"]')).toBeFocused();
  await page.route(
    (request) =>
      request.pathname === "/api/weeks/details" &&
      request.searchParams.get("reportId") === url.searchParams.get("reportId"),
    (route) => route.fulfill({ status: 404 }),
    { times: 1 },
  );
  await refresh();
  await expect(panel).toContainText("该期暂无可用的已发布数据");
  await expect(panel.locator("[data-kr-id]")).toHaveCount(0);
  await panel.getByRole("button", { name: "查看最近 12 期" }).click();
  await expect(panel.locator("[data-kr-id]")).toHaveCount(20);
  url.searchParams.set("reportId", randomUUID());
  await page.goto(url.href);
  await expect(panel).toContainText("该期暂无可用的已发布数据");
  await expect(panel).not.toContainText(/100\.0%|更正原文/);
  url.searchParams.delete("reportId");
  await page.goto(url.href);
  await expect(panel).toContainText("链接");
  await expect(panel).not.toContainText(/100\.0%|更正原文/);
});

test("历史部门和负责人筛选、空部门、分页及快速切换", async ({ page }) => {
  await weeks(page);
  await page.goto(home);
  const panel = page.locator("#week-view");
  const department = panel.getByLabel("部门", { exact: true });
  const owner = panel.getByLabel("负责人", { exact: true });
  await department.selectOption({ label: "未填写部门" });
  await expect(page).toHaveURL(/dept=(&|$)/);
  await expect(panel.locator("[data-kr-id]")).toHaveCount(20);
  await panel.getByRole("button", { name: "下一页" }).click();
  await expect(panel.locator("[data-kr-id]")).toHaveCount(2);
  await page.reload();
  await expect(panel.locator("[data-kr-id]")).toHaveCount(2);
  await expect(department.locator("option:checked")).toHaveText("未填写部门");
  await department.selectOption({ label: "全部部门" });
  await panel.locator(`[data-cutoff-date="${first}"]`).click();
  await expect(panel.locator("[data-kr-id]")).toHaveCount(3);
  await expect(owner.locator("option", { hasText: "同名" })).toHaveText([
    /p1/,
    /p2/,
  ]);
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/weeks**", async (route) => {
    if (
      new URL(route.request().url()).searchParams.get("owner") === "person:p1"
    )
      await delayed;
    await route.fallback();
  });
  await owner.selectOption("person:p1");
  await owner.selectOption("person:p2");
  await expect(panel.locator("[data-kr-id]")).toHaveCount(1);
  await expect(panel.locator('[data-kr-id="B"]')).toBeVisible();
  release();
  await department.selectOption("研发");
  await expect(panel).toContainText("无应填");
  await expect(panel.locator("[data-kr-id]")).toHaveCount(0);
  await owner.selectOption("unassigned");
  await expect(panel.locator('[data-kr-id="C"]')).toBeVisible();
  await expect(owner).toHaveValue("unassigned");
  await expect(department).toHaveValue("研发");
  const firstButton = panel.locator(`[data-cutoff-date="${first}"]`);
  await expect(firstButton).toContainText("0.0%");
  await page.goBack();
  await expect(owner).toHaveValue("person:p2");
  await expect(firstButton).toContainText("无应填");
  await page.locator("#canvas-tab").click();
  await expect(panel).toBeHidden();
  await page.goBack();
  await expect(panel).toBeVisible();
  await expect(owner).toHaveValue("person:p2");
});

test("换周不接受过期的明细响应，跨期负责人缺席时仍可取消筛选", async ({
  page,
}) => {
  await weeks(page);
  const panel = page.locator("#week-view");
  const at = (date: string) => panel.locator(`[data-cutoff-date="${date}"]`);
  const owner = panel.getByLabel("负责人", { exact: true });
  await page.goto(home);
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const old = (url: URL) =>
    url.pathname === "/api/weeks/details" &&
    url.searchParams.get("cutoffDate") === first &&
    url.searchParams.get("kind") === "all";
  await page.route(
    old,
    async (route) => {
      await wait;
      await route.fallback();
    },
    { times: 1 },
  );
  const request = page.waitForRequest((req) => old(new URL(req.url())));
  await at(first).click();
  await request;
  await at(second).click();
  await expect(panel.locator('[data-kr-id="D"]')).toBeVisible();
  release();
  await expect(at(second)).toHaveAttribute("aria-pressed", "true");
  await expect(panel.locator('[data-kr-id="B"]')).toHaveCount(0);
  await at(first).click();
  await owner.selectOption("person:p1");
  await expect(panel.locator('[data-kr-id="A"]')).toBeVisible();
  await at(second).click();
  await expect(owner.locator("option:checked")).toHaveText("本期无应填");
  await expect(panel.locator("#week-summary")).toContainText("无应填");
  await owner.selectOption({ label: "全部负责人" });
  await expect(panel.locator('[data-kr-id="D"]')).toBeVisible();
});

test("窄屏和临界宽度下每一期的标签都完整可读", async ({ page }, info) => {
  await weeks(page);
  await page.goto(home + "&cutoffDate=" + second);
  const panel = page.locator("#week-view");
  await expect(panel.locator('[data-kr-id="D"]')).toBeVisible();
  for (const width of [320, 359, 360, 390, 680, 681, 740, 741, 860, 861, 960]) {
    await page.setViewportSize({ width, height: 840 });
    expect(
      await panel.evaluate((element) => {
        const problems = [];
        if (element.scrollWidth > element.clientWidth) problems.push("视图");
        for (const label of element.querySelectorAll(
          "#week-axis strong, #week-axis time",
        )) {
          const range = document.createRange();
          range.selectNodeContents(label);
          const rect = label.parentElement!.getBoundingClientRect();
          if (
            range.getBoundingClientRect().width > rect.width ||
            range.getClientRects().length > 1
          )
            problems.push(label.textContent);
        }
        const ctx = document.createElement("canvas").getContext("2d")!;
        for (const select of element.querySelectorAll("select")) {
          const style = getComputedStyle(select);
          ctx.font = style.font;
          const text = select.selectedOptions[0].text;
          if (
            ctx.measureText(text).width +
              parseFloat(style.paddingInlineStart) +
              parseFloat(style.paddingInlineEnd) +
              20 >
            select.clientWidth
          )
            problems.push(text);
        }
        return problems;
      }),
      String(width),
    ).toEqual([]);
    if (width === 320 || width === 681)
      await page.screenshot({ path: info.outputPath(`weeks-${width}.png`) });
  }
});

test("空当期仍能打开周视图，接口暂时失败可重试", async ({ page }) => {
  await weeks(page);
  await page.route("**/api/reports/current", (route) =>
    route.fulfill({ json: { report: null } }),
  );
  await page.route(
    "**/api/weeks**",
    (route) => route.fulfill({ status: 503, json: { error: "test" } }),
    { times: 1 },
  );
  await page.goto("/dashboard?view=report");
  await expect(page.locator("#report-view h1")).toHaveText("暂无已发布报告");
  await page.getByRole("button", { name: "每周填写率" }).click();
  const panel = page.locator("#week-view");
  await panel.getByRole("button", { name: "重试" }).click();
  await expect(panel.locator("[data-kr-id]")).toHaveCount(20);
  await panel.locator('[data-cutoff-date="2026-12-25"]').click();
  await expect(panel).toContainText("该期暂无可用的已发布数据");
  await expect(panel.locator("[data-kr-id]")).toHaveCount(0);
  await panel.getByRole("button", { name: "前 12 期" }).click();
  await expect(panel).toContainText("这 12 期暂无可用的已发布数据");
  await panel.getByRole("button", { name: "最近 12 期" }).click();
  await expect(panel.locator("[data-kr-id]")).toHaveCount(20);
});
