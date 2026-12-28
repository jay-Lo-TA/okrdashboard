import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { readFridayEvidence } from "../../lib/friday-reports";
import { sourceKey, type RecordRow } from "../../lib/feishu";
import { writeSnapshot } from "../../lib/okr-snapshot";
import { archiveWeek } from "../../lib/okr-week";
import { generate } from "../../lib/reports";
import { defaultSystemInstruction } from "../../lib/system-instruction";
import {
  weeklySnapshot,
  weeklySource,
  fridayPeriods,
} from "../database-fixtures";
import { mockModel, modelInput, modelResponse } from "../fixtures";
import { startChatModel } from "./chat-server";
import { expect, signIn, test, type Page } from "./login";

// Bind a completed Friday job to real archived evidence in Playwright's ephemeral DB.
const database = new Pool({
  host: "127.0.0.1",
  port: Number(process.env.OKR_BROWSER_DB_PORT || 55442),
  database: "postgres",
  user: "postgres",
  password: "postgres",
});
const id = randomUUID(),
  snapshotId = randomUUID(),
  syncRunId = randomUUID(),
  jobId = randomUUID(),
  syncJob = randomUUID(),
  configId = randomUUID();
const key = sourceKey(weeklySource, configId);
let previous: string;

test.beforeAll(async () => {
  process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
  const db = await database.connect();
  try {
    await db.query("BEGIN");
    const [seed] = (
      await db.query(`SELECT a.report_id,m.id AS "modelId",w.id AS "workflowId",
      m.version AS "modelVersion", w.version AS "instructionVersion", m.data AS model
      FROM app_state a, configurations m, configurations w
      WHERE m.kind='model' AND m.data->>'model'='test' AND w.kind='workflow' LIMIT 1`)
    ).rows;
    previous = seed.report_id;
    const capture = weeklySnapshot(1);
    capture.sourceKey = key;
    capture.filledAtField = {
      id: "filledAt",
      type: 5,
      verifiedFirstFill: true,
    };
    for (const { fields } of capture.raw.logs as RecordRow[])
      fields.filledAt = fields.date;
    await db.query(
      "INSERT INTO configurations(id,kind,name,version,data) VALUES ($1,'source','测试周报',1,$2)",
      [configId, weeklySource],
    );
    await writeSnapshot(db, snapshotId, capture, configId);
    const week = await archiveWeek(
      db,
      { snapshotId, sourceKey: key, cutoffDate: "2026-12-11" },
      new Date(fridayPeriods.first.readEnd),
    );
    expect(week.stats).toMatchObject({ filled: 2, total: 3, rate: 66.7 });
    const input = {
      syncRunId,
      snapshotId,
      sourceKey: key,
      weekVersionId: week.id,
      logSnapshotId: snapshotId,
      weekKind: week.kind,
      ruleVersion: week.ruleVersion,
      statuses: week.statuses,
      start: week.start,
      end: week.end,
      scheduledAt: new Date(week.end).toISOString(),
      modelId: seed.modelId,
      workflowId: seed.workflowId,
      modelVersion: seed.modelVersion,
      instructionVersion: seed.instructionVersion,
    };
    await db.query(
      "INSERT INTO sync_schedule(purpose,source_key,config_id) VALUES('friday',$1,$2)",
      [key, configId],
    );
    await db.query(
      `INSERT INTO jobs(id,kind,status,input,output) VALUES
      ($1,'sync','succeeded',$2,$3),($4,'report','succeeded',$5,$6)`,
      [
        syncJob,
        { syncRunId, purpose: "friday" },
        { snapshotId },
        jobId,
        input,
        { reportId: id },
      ],
    );
    await db.query(
      `INSERT INTO sync_runs(id,purpose,source_key,config_id,scheduled_at,job_id,snapshot_id,week_version_id)
      VALUES($1,'friday',$2,$3,$4,$5,$6,$7)`,
      [syncRunId, key, configId, week.end, syncJob, snapshotId, week.id],
    );
    await db.query(
      "INSERT INTO friday_drafts(week_version_id,sync_run_id,snapshot_id,job_id,model_id,workflow_id) VALUES ($1,$2,$3,$4,$5,$6)",
      [week.id, syncRunId, snapshotId, jobId, seed.modelId, seed.workflowId],
    );
    const bound = await readFridayEvidence(db, jobId, input);
    const data = await generate(
      bound.snapshot,
      bound.run,
      seed.model,
      defaultSystemInstruction,
      bound.version,
      async () => {},
      async (url, init) => {
        if (modelInput(init).phase === "krAnalysis")
          return mockModel()(url, init);
        const ref = { krIds: ["A", "B"], evidenceIds: ["shared"] };
        return modelResponse({
          missing: [],
          risks: [{ ...ref, text: "初始风险" }],
          resources: [{ ...ref, text: "初始资源" }],
          changes: [{ ...ref, text: "初始变更" }],
        });
      },
    );
    await db.query(
      "INSERT INTO reports(id,job_id,snapshot_id,week_version_id,data) VALUES ($1,$2,$3,$4,$5)",
      [id, jobId, snapshotId, week.id, data],
    );
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
});
test.afterAll(async () => {
  const db = await database.connect();
  try {
    await db.query("BEGIN");
    if (previous)
      await db.query("UPDATE app_state SET report_id=$1 WHERE id=1", [
        previous,
      ]);
    await db.query(
      "DELETE FROM publications WHERE report_id IN (SELECT id FROM reports WHERE snapshot_id=$1)",
      [snapshotId],
    );
    await db.query(
      "DELETE FROM report_focus_edits WHERE original_report_id=$1",
      [id],
    );
    await db.query("DELETE FROM reports WHERE snapshot_id=$1", [snapshotId]);
    await db.query("DELETE FROM friday_drafts WHERE sync_run_id=$1", [
      syncRunId,
    ]);
    await db.query("DELETE FROM sync_runs WHERE id=$1", [syncRunId]);
    await db.query("DELETE FROM sync_schedule WHERE config_id=$1", [configId]);
    await db.query("DELETE FROM jobs WHERE id IN ($1,$2)", [syncJob, jobId]);
    for (const table of ["okr_week_hits", "okr_week_logs", "okr_week_krs"])
      await db.query(
        `DELETE FROM ${table} WHERE version_id IN (SELECT id FROM okr_week_versions WHERE source_key=$1)`,
        [key],
      );
    await db.query("DELETE FROM okr_week_versions WHERE source_key=$1", [key]);
    for (const table of [
      "okr_log_authors",
      "okr_log_krs",
      "okr_node_people",
      "okr_edges",
      "okr_logs",
      "okr_nodes",
      "okr_people",
      "okr_snapshots",
    ])
      await db.query(`DELETE FROM ${table} WHERE snapshot_id=$1`, [snapshotId]);
    await db.query("DELETE FROM okr_entities WHERE source_key=$1", [key]);
    await db.query("DELETE FROM snapshots WHERE id=$1", [snapshotId]);
    await db.query("DELETE FROM configurations WHERE id=$1", [configId]);
    await db.query("COMMIT");
  } finally {
    db.release();
    await database.end();
  }
});

const period = "2026-12-04 07:00（含）至 2026-12-11 07:00（不含）";
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const save = async (page: Page) => {
  const before = page.url();
  await button(page, "保存草稿").press("Enter");
  await expect(page).not.toHaveURL(before);
  await expect(button(page, "确认复核并发布")).toBeEnabled();
  return (await page.locator("#report-view").getAttribute("data-report-id"))!;
};
const field = (page: Page, kr: string, key: string) =>
  page.locator(`[data-kr-id="${kr}"] textarea[data-field="${key}"]`);

test("周五复核界面只保存三类文字，二次发布前看板与首页引用仍指向上次确认版", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  const guest = await browser.newContext({ baseURL });
  const member = await guest.newPage();
  await signIn(guest.request, baseURL!, "member-b");
  const seen: string[] = [];
  const restore = await startChatModel(baseURL!, (input, res) => {
    if (input.phase !== "plan") seen.push(JSON.stringify(input.report));
    void modelResponse(
      input.phase === "plan" ? { kind: "logs" } : "按已发布记录核对",
    )
      .text()
      .then((body) => res.end(body));
  });
  const checkAnswer = async (version: string) => {
    const chat = await guest.newPage();
    await chat.goto("/");
    await chat.getByRole("textbox", { name: "提问" }).fill("全部日志");
    await chat.getByRole("textbox", { name: "提问" }).press("Enter");
    await expect(
      chat.locator('.assistant a[href*="version="]').first(),
    ).toHaveAttribute("href", new RegExp("version=" + version));
    expect(seen.at(-1)).toContain(version);
    await chat.close();
  };
  const review = async (version: string) =>
    (await page.request.get("/api/admin/reports/" + version)).json();
  const current = async () =>
    (await (await guest.request.get("/api/reports/current")).json()).report;
  const checkJointJump = async (p: Page) => {
    await p.setViewportSize({ width: 390, height: 880 });
    const select = p.getByLabel("跳转负责人");
    for (const bottom of [false, true]) {
      await p.locator("#report-view").evaluate(async (view, bottom) => {
        view.scrollTo({
          top: bottom ? view.scrollHeight : 0,
          behavior: "instant",
        });
        await new Promise(requestAnimationFrame);
      }, bottom);
      await select.selectOption({ index: 2 });
      await expect(p.locator("#report-kr-A")).toBeFocused();
      await expect
        .poll(() =>
          p
            .locator(".owner-heading")
            .first()
            .evaluate((el) =>
              Math.abs(
                el.getBoundingClientRect().top -
                  document
                    .querySelector("#report-view .topbar")!
                    .getBoundingClientRect().bottom -
                  16,
              ),
            ),
        )
        .toBeLessThan(2);
      await expect(select).toHaveJSProperty("selectedIndex", 2);
      await expect(select.locator("option:checked")).toContainText(
        "联合负责人",
      );
    }
  };
  const checkEvidence = async (p: Page) => {
    await expect(p.locator("#report-summary")).toContainText(period);
    await expect(p.locator(".stamp")).toContainText("2026-12-11 07:05");
    await expect(p.locator("#report-view")).toContainText("07:00 起归下一期");
    const links = p.locator(".mini-table .owner-jump");
    await expect(links).toHaveText([
      "同名（研发）",
      "联合负责人",
      "同名（测试）",
    ]);
    for (const [index, kr] of ["A", "A", "B"].entries())
      await expect(links.nth(index)).toHaveAttribute(
        "href",
        "#report-kr-" + kr,
      );
    await expect(p.locator("#filled .kr-item")).toHaveCount(2);
    await expect(p.locator("#report-kr-A")).toHaveCount(1);
    await expect(p.locator("#missing")).toContainText("结果 C");
    await expect(p.locator(".stat .value")).toHaveText([
      "3",
      "2",
      "1",
      "66.7%",
    ]);
    await expect(p.locator("[data-kr-id=A] .progress-log-text")).toHaveText([
      "完成原型",
      "无进展",
      "联合验证仍需测试环境",
    ]);
    await expect(p.locator("[data-kr-id=B] .progress-log-text")).toHaveText(
      "联合验证仍需测试环境",
    );
    await expect(p.locator(".log-meta").last()).toContainText("06:59:59.999");
    await expect(p.locator(".log-meta").last()).toContainText("协助人");
    await expect(p.locator("#report-view")).not.toContainText("七点后开始复测");
  };
  try {
    await member.goto("/dashboard?view=report");
    await page.goto("/admin");
    await page.getByRole("button", { name: /待审阅/ }).click();
    const item = page.locator(".workbench-job").filter({ hasText: "66.7%" });
    await expect(item).toContainText(period);
    await expect(item).toContainText("07:05");
    await expect(item).toContainText("待复核");
    await item.getByRole("link", { name: "打开报告预览" }).click();
    await expect(page).toHaveURL("/preview/" + id);
    await checkEvidence(page);
    const original = await review(id);
    const refs = page.locator("[data-focus-category=risks] .focus-evidence a");
    await expect(refs).toHaveCount(2);
    await refs.first().press("Enter");
    await expect(
      page.locator("[data-kr-id=A] .progress-log").last(),
    ).toBeFocused();
    await page.getByRole("link", { name: /概况/ }).press("Enter");
    await expect(page.locator("#report-view h1")).toBeInViewport();
    for (const width of [390, 1360]) {
      await page.setViewportSize({ width, height: 860 });
      await expect(button(page, "编辑草稿")).toBeEnabled();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);
      await page.screenshot({
        path: testInfo.outputPath(`review-${width}.png`),
      });
    }
    const stale = await page.context().newPage();
    await stale.goto(page.url());
    await button(stale, "编辑草稿").click();
    await field(stale, "A", "summary").fill("其他标签页输入");
    await button(page, "编辑草稿").press("Enter");
    await expect(
      page.locator(
        ".progress textarea,#missing textarea,[data-focus-category=missing] textarea,.stats textarea",
      ),
    ).toHaveCount(0);
    for (const kr of ["A", "B"]) {
      await field(page, kr, "summary").fill(kr + " 已校订摘要");
      await field(page, kr, "risk").fill(kr + " 风险核实");
    }
    for (const key of ["risks", "resources", "changes"])
      await page
        .locator(`[data-focus-category=${key}] textarea`)
        .fill(key + " 校订重点");
    await field(page, "A", "summary").scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath("kr-edit.png") });
    const first = await save(page);
    await button(stale, "保存草稿").click();
    await expect(stale.locator(".preview-bar [role=alert]")).toContainText(
      "最新版本",
    );
    await expect(field(stale, "A", "summary")).toHaveValue("其他标签页输入");
    await expect(
      stale.getByRole("link", { name: "查看最新版本" }),
    ).toHaveAttribute("href", "/preview/" + first);
    await stale.close();
    await expect(button(page, "编辑草稿")).toBeEnabled();
    await button(page, "编辑草稿").click();
    await field(page, "A", "summary").fill("A 最终摘要 <标签>");
    const second = await save(page);
    expect((await current()).id).toBe(previous);
    const older = await page.context().newPage();
    await older.goto("/preview/" + first);
    await expect(
      older.getByRole("link", { name: "查看最新版本" }),
    ).toHaveAttribute("href", "/preview/" + second);
    await expect(button(older, "确认复核并发布")).toHaveCount(0);
    await expect(button(older, "编辑草稿")).toHaveCount(0);
    await older.close();
    for (const version of [id, first, second]) {
      expect((await guest.request.get("/preview/" + version)).status()).toBe(
        403,
      );
      expect(
        (await guest.request.get("/api/reports/" + version)).status(),
      ).toBe(404);
    }
    await checkAnswer(previous);
    expect(seen.at(-1)).not.toMatch(/风险核实|校订重点/);
    await button(page, "退出").click();
    await expect(page).toHaveURL(/\/login/);
    await signIn(page.request, baseURL!);
    await page.goto("/admin");
    await page.getByRole("button", { name: /待审阅/ }).click();
    await expect(item).toHaveCount(1);
    await expect(item).toContainText("修订 2");
    await button(page, "报告管理").click();
    const row = page
      .locator(".row")
      .filter({ has: page.locator(`a[href="/preview/${second}"]`) });
    await expect(row).toContainText(period);
    await expect(row).toContainText("07:05");
    await row.getByRole("link", { name: "预览报告" }).click();
    await button(page, "查看修改").press("Enter");
    const dialog = page.getByRole("dialog");
    for (const text of [
      "admin",
      "A 已校订摘要",
      "A 最终摘要",
      "风险核实",
      "初始风险",
      "校订重点",
    ])
      await expect(dialog).toContainText(text);
    await page.screenshot({ path: testInfo.outputPath("changes.png") });
    await page.keyboard.press("Escape");
    await checkEvidence(page);
    const saved = await review(second);
    const expected = structuredClone(original.data);
    for (const entry of expected.entries) {
      entry.analysis.summary =
        entry.node.id === "A" ? "A 最终摘要 <标签>" : "B 已校订摘要";
      entry.analysis.signals.risk = entry.node.id + " 风险核实";
    }
    for (const key of ["risks", "resources", "changes"])
      expected.meetingFocus[key][0].text = key + " 校订重点";
    expected.focus = ["missing", "risks", "resources", "changes"].flatMap(
      (key) =>
        expected.meetingFocus[key].map((item: { text: string }) => item.text),
    );
    expect(saved.data).toEqual({
      ...expected,
      sourceReportId: first,
      editedAt: expect.any(String),
    });
    await expect(page.locator(".preview-bar")).toContainText(period);
    await button(page, "确认复核并发布").press("Enter");
    await expect(button(page, "当前已发布")).toBeDisabled();
    await member.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(member.locator("#report-view")).toHaveAttribute(
      "data-report-id",
      second,
    );
    await checkEvidence(member);
    await expect(member.locator(".stamp")).toContainText("发布时间");
    await expect(member.locator("[data-kr-id=A] .signals")).toContainText(
      "人工校订",
    );
    await expect(
      member.locator("[data-kr-id=B] [data-signal=risk]"),
    ).toContainText("人工校订");
    await expect(
      member.locator("[data-focus-category=risks] li"),
    ).toContainText("人工校订");
    await expect(
      member.locator("[data-focus-category=risks] .focus-evidence a"),
    ).toHaveCount(2);
    await member.getByRole("button", { name: "查看风险预警详情" }).click();
    await member.locator("dialog .focus-evidence a").last().click();
    await expect(member.locator("dialog")).toHaveCount(0);
    await expect(member.locator("[data-kr-id=B] .progress-log")).toBeFocused();
    await member.emulateMedia({ media: "print" });
    await checkEvidence(member);
    await expect(member.locator(".stamp")).toContainText("发布时间");
    await member.emulateMedia({ media: "screen" });
    await checkJointJump(member);
    await expect(member.locator("[data-kr-id=A] .ai-summary")).toHaveText(
      "A 最终摘要 <标签>",
    );
    await expect(member.locator("[data-kr-id=B] .ai-summary")).toHaveText(
      "B 已校订摘要",
    );
    await expect(
      member.locator(".admin-link,.preview-bar,.report-edit-controls,textarea"),
    ).toHaveCount(0);
    const { source, sourceReportId, run, ...visible } = saved.data;
    const { start, end, statuses, weekVersionId } = run;
    const currentData = (await current()).data;
    expect(source).toBe(original.data.source);
    expect(sourceReportId).toBe(first);
    const published = structuredClone(visible);
    for (const entry of published.entries) {
      for (const log of entry.logs) {
        for (const key of [
          "filledAtRaw",
          "filledAtSource",
          "filledAtTimezone",
          "timeMissingReason",
        ]) {
          expect(log).toHaveProperty(key);
          delete log[key];
        }
      }
    }
    expect(currentData).toEqual({
      ...published,
      run: { start, end, statuses, weekVersionId },
    });
    for (const p of [page, member]) {
      const download = p.waitForEvent("download");
      await button(p, "下载独立 HTML").click();
      const file = testInfo.outputPath(
        p === page ? "admin.html" : "member.html",
      );
      await (await download).saveAs(file);
      const html = await readFile(file, "utf8");
      for (const text of [
        "A 最终摘要 &lt;标签&gt;",
        "B 已校订摘要",
        "风险核实",
        "校订重点",
        "协助人",
        "06:59:59.999",
        "联合验证仍需测试环境",
        "结果 C",
        "66.7%",
        "2026-12-04 07:00（含）",
        "2026-12-11 07:00（不含）",
        "2026-12-11 07:05",
        "发布时间",
        "人工校订",
        "分析依据",
        "focus-evidence",
        "同名（研发）",
      ])
        expect(html).toContain(text);
      for (const text of [
        saved.review.previewToken,
        "previewToken",
        "查看修改",
        "A 已校订摘要",
        "确认复核并发布",
        "管理后台",
        "初始风险",
        "七点后开始复测",
      ])
        expect(html).not.toContain(text);
      if (p === member) {
        const offline = await guest.newPage();
        await offline.goto(pathToFileURL(file).href);
        await checkJointJump(offline);
        await offline.close();
      }
    }
    await page.goto("/dashboard?view=report");
    await button(page, "编辑风险预警").click();
    await field(page, "B", "risk").fill("取消内容");
    await button(page, "取消编辑").click();
    await expect(page.locator("#report-view")).not.toContainText("取消内容");
    await button(page, "修订报告").click();
    await field(page, "B", "risk").fill("B 重新发布风险");
    const third = await save(page);
    expect((await current()).id).toBe(second);
    await page.goto("/preview/" + second);
    await expect(button(page, "当前已发布")).toBeDisabled();
    await expect(button(page, "修订报告")).toHaveCount(0);
    await expect(
      page.getByRole("link", { name: "查看最新版本" }),
    ).toHaveAttribute("href", "/preview/" + third);
    await page.goto("/dashboard?view=report");
    await button(page, "修订报告").click();
    await expect(page).toHaveURL("/preview/" + third);
    await expect(field(page, "B", "risk")).toHaveValue("B 重新发布风险");
    await button(page, "取消编辑").click();
    await checkAnswer(second);
    expect(seen.at(-1)).not.toContain("重新发布风险");
    await button(page, "确认复核并发布").click();
    await expect(button(page, "当前已发布")).toBeDisabled();
    await member.reload();
    await expect(member.locator("#report-view")).toContainText(
      "B 重新发布风险",
    );
    await checkAnswer(third);
    expect(seen.at(-1)).toContain("重新发布风险");
    await checkEvidence(member);
  } finally {
    await guest.close();
    await restore();
  }
});
