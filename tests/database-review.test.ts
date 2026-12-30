import { syntheticQueries } from "./chat-queries";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { normalize, sourceKey, type RecordRow } from "../lib/feishu";
import { applyMigrations } from "../lib/migrations";
import { writeSnapshot } from "../lib/okr-snapshot";
import { archiveWeek, correctWeek } from "../lib/okr-week";
import { generate } from "../lib/reports";
import { digest, encrypt } from "../lib/security";
import { defaultSystemInstruction } from "../lib/system-instruction";
import type { Report } from "../lib/types";
import { querySourceReports } from "../lib/week-query";
import {
  expectedCoverage,
  fridayPeriods,
  weeklySnapshot,
  weeklySource,
} from "./database-fixtures";
import {
  mockModel,
  modelInput,
  modelResponse,
  run,
  snapshot,
} from "./fixtures";
import { seedV21 } from "./v21";

test("D08A · 严格校订、逐版复核发布、旧版鉴权", async (t) => {
  // Publish and read on the same clock, crossing midnight in Shanghai.
  const midnight = Date.parse("2026-12-30T00:00:00+08:00");
  t.mock.timers.enable({ apis: ["Date"], now: midnight - 1 });
  process.env.APP_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  const db = await PGlite.create();
  const legacy = await seedV21(db);
  await db.transaction(applyMigrations);
  const server = new PGLiteSocketServer({ db, port: 0, maxConnections: 20 });
  await server.start();
  const origin = (process.env.APP_ORIGIN = "http://localhost:3000");
  process.env.OKR_PGLITE = "1";
  process.env.DATABASE_URL = `postgres://postgres:postgres@${server.getServerConn()}/postgres`;
  syntheticQueries(t);
  const { pool, query, transaction } = await import("../lib/db");
  t.after(async () => {
    await pool.end();
    await server.stop();
    await db.close();
  });
  const outbound = t.mock.method(globalThis, "fetch", () =>
    Promise.reject(new Error("禁止访问真实服务")),
  );
  const { handle } = await import("../lib/api");
  const { queryPublished } = await import("../lib/chat-data");
  const { dispatchFridayReport, loadFridayReport, requestFridayReport } =
    await import("../lib/friday-reports");
  const admin = randomUUID(),
    second = randomUUID(),
    member = randomUUID();
  for (const id of [admin, second, member]) {
    await query(
      "INSERT INTO admins(id,username,password_hash,role) VALUES($1,$2,'unused',$3)",
      [id, id, id === member ? "member" : "admin"],
    );
    await query("INSERT INTO sessions VALUES ($1,$2,'infinity')", [
      digest(id),
      id,
    ]);
  }
  const request = (path: string, body?: object, user: string = admin) =>
    handle(
      new Request(origin + "/api/" + path, {
        method: body ? "POST" : "GET",
        headers: { origin, cookie: "okr_session=" + user },
        body: body && JSON.stringify(body),
      }),
      path.split("/"),
    );
  const ok = async (path: string, body?: object, user?: string) => {
    const response = await request(path, body, user);
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    return data;
  };
  const path = (id: string) => "admin/reports/" + id;
  const current = async () =>
    (await ok("reports/current", undefined, member)).report;
  const preview = async (id: string, user?: string) => {
    const { review } = await ok(path(id), undefined, user);
    assert.equal(typeof review.previewToken, "string");
    return { baseId: id, previewToken: review.previewToken };
  };
  const publish = (id: string) => path(id) + "/publish";
  const confirm = async (id: string, user?: string) => ({
    ...(await preview(id, user)),
    confirmed: true,
  });
  const save = (id: string) => path(id) + "/revisions";
  const events = async () =>
    (
      await query(
        "SELECT report_id FROM publications ORDER BY publication_order NULLS FIRST",
      )
    ).map((r) => r.report_id);
  const edit = {
    entries: [
      {
        krId: "A",
        summary: "A 管理员摘要",
        signals: {
          delay: "延期",
          resources: "人手",
          conflict: "无冲突",
          risk: "验收风险",
        },
      },
      { krId: "B", summary: "B 管理员摘要", signals: { risk: "复核风险" } },
    ],
    meetingFocus: {
      risks: ["最新风险"],
      resources: ["需要环境"],
      changes: ["范围有变化"],
    },
  };
  await t.test(
    "V2.1 发布和合法即时重点修订可查，孤立编辑、指针和草稿均不授予权限",
    async () => {
      assert.equal((await current()).id, legacy.revisedId);
      assert.equal(
        (await ok("reports/" + legacy.publishedId, undefined, member)).report
          .id,
        legacy.publishedId,
      );
      await query("UPDATE reports SET data=data || $2::jsonb WHERE id=$1", [
        legacy.draftId,
        {
          editedAt: new Date().toISOString(),
          sourceReportId: legacy.revisedId,
        },
      ]);
      await query("UPDATE app_state SET report_id=$1", [legacy.draftId]);
      assert.equal(await current(), null);
      assert.equal((await ok("dashboard", undefined, member)).report, null);
      assert.deepEqual(await queryPublished({ kind: "stats" }), {
        status: "no-report",
      });
      for (const id of [legacy.draftId, randomUUID()])
        assert.equal(
          (await request("reports/" + id, undefined, member)).status,
          404,
        );
      assert.equal((await request(publish(legacy.draftId), {})).status, 409);
      const list = await ok("admin/reports");
      assert.equal(
        list.find((r: { id: string }) => r.id === legacy.draftId).was_published,
        false,
      );
      await query("UPDATE app_state SET report_id=$1", [legacy.revisedId]);
    },
  );
  const source = structuredClone(weeklySource);
  source.tables.logs.fields.filledAt = {
    id: "filledAt",
    type: 5,
    verifiedFirstFill: true,
  };
  const key = sourceKey(source, "test");
  const configId = randomUUID();
  const model = {
    name: "测试",
    model: "test",
    baseUrl: "https://model.invalid/v1",
    encryptedKey: encrypt("test"),
  };
  await query(
    `INSERT INTO configurations (id,kind,name,version,data)
    VALUES ($1,'source','演练',1,$2),($3,'model','演练',1,$4),($5,'workflow','演练',1,$6)`,
    [
      configId,
      source,
      run.modelId,
      model,
      run.workflowId,
      defaultSystemInstruction,
    ],
  );
  await query(
    "INSERT INTO sync_schedule(purpose,source_key,config_id) VALUES ('friday',$1,$2)",
    [key, configId],
  );
  await query(
    "INSERT INTO friday_report_settings(model_id,workflow_id) VALUES ($1,$2)",
    [run.modelId, run.workflowId],
  );
  const weeklyDraft = async (
    n: 1 | 2,
    correction?: { week: string; syncId: string },
    period = n === 1 ? fridayPeriods.first : fridayPeriods.second,
  ) => {
    const raw = weeklySnapshot(n).raw as Record<string, RecordRow[]>;
    for (const row of raw.logs) row.fields.filledAt = row.fields.date;
    if (correction)
      raw.logs = [
        {
          record_id: "omitted",
          fields: {
            date: "2026-12-01",
            filledAt: "2026-12-11T06:58:00+08:00",
            krIds: ["C"],
            body: "漏采",
          },
        },
      ];
    const input = normalize(source, raw, {});
    input.sourceKey = key;
    input.graph.snapshot.readStartedAt = correction
      ? "2026-12-11T06:59:00+08:00"
      : period.end;
    input.graph.snapshot.extractedAt = input.extractedAt = correction
      ? "2026-12-11T06:59:00+08:00"
      : period.readEnd;
    const snapshotId = randomUUID(),
      syncId = correction?.syncId ?? randomUUID();
    const week = await transaction(async (tx) => {
      await writeSnapshot(tx, snapshotId, input, configId);
      if (correction)
        return correctWeek(
          tx,
          { versionId: correction.week, evidenceSnapshotId: snapshotId },
          new Date(period.readEnd),
        );
      const record = await archiveWeek(
        tx,
        { sourceKey: key, cutoffDate: period.end.slice(0, 10), snapshotId },
        new Date(period.readEnd),
      );
      const job = randomUUID();
      await tx.query(
        "INSERT INTO jobs(id,kind,status,input,output) VALUES($1,'sync','succeeded',$2,$3)",
        [job, { syncRunId: syncId }, { snapshotId, weekVersionId: record.id }],
      );
      await tx.query(
        `INSERT INTO sync_runs(id,purpose,source_key,config_id,scheduled_at,job_id,snapshot_id,week_version_id)
        VALUES($1,'friday',$2,$3,$4,$5,$6,$7)`,
        [syncId, key, configId, period.end, job, snapshotId, record.id],
      );
      await tx.query(
        "INSERT INTO friday_drafts(week_version_id,sync_run_id,snapshot_id) VALUES ($1,$2,$3)",
        [record.id, syncId, snapshotId],
      );
      return record;
    });
    assert.equal(week.status, "complete");
    const job = correction
      ? await requestFridayReport(syncId, { weekVersionId: week.id })
      : await dispatchFridayReport();
    assert.ok(job);
    const [row] = await query("SELECT input FROM jobs WHERE id=$1", [job]);
    const bound = await loadFridayReport(job, row.input);
    const ai = await generate(
      bound.snapshot,
      bound.run,
      bound.model,
      bound.instruction,
      bound.version,
      async () => {},
      async (url, init) => {
        const message = modelInput(init);
        if (message.phase === "krAnalysis") return mockModel()(url, init);
        const item = {
          krIds: ["A"],
          evidenceIds: [n === 1 ? "start" : "next"],
        };
        return modelResponse({
          missing: [],
          risks: [{ ...item, text: "风险" }],
          resources: [{ ...item, text: "资源" }],
          changes: [{ ...item, text: "变更" }],
        });
      },
    );
    const id = randomUUID();
    await query(
      "INSERT INTO reports(id,job_id,snapshot_id,week_version_id,data) VALUES ($1,$2,$3,$4,$5)",
      [id, job, bound.run.snapshotId, week.id, ai],
    );
    await query(
      "UPDATE jobs SET status='succeeded',output=$2,finished_at=now() WHERE id=$1",
      [job, { reportId: id }],
    );
    return { id, week: week.id, syncId, job };
  };
  const first = await weeklyDraft(1);
  const id = first.id;
  const original: Report = (await ok(path(id))).data;
  assert.deepEqual(original.stats, expectedCoverage.first.stats);
  const one = await preview(id);
  const two = await preview(id, second);
  await t.test(
    "逐层白名单拒绝越权位置、缺失证据、空文本、未知 KR 和旧协议",
    async () => {
      for (const invalid of [
        { stats: { filled: 3, rate: 100 } },
        { sourceReportId: randomUUID() },
        { missing: [] },
        { run: { start: "2026-12-03" } },
        { weekVersionId: randomUUID() },
        { entries: [{ krId: "A", node: { id: "B" } }] },
        ...[
          "logs",
          "author",
          "reportedProgress",
          "filledAt",
          "body",
          "evidenceIds",
        ].map((k) => ({
          entries: [{ krId: "A", summary: "更改", [k]: "覆盖" }],
        })),
        { entries: [{ krId: "A", signals: { stats: 1 } }] },
        { entries: [{ krId: "A", summary: "  " }] },
        { entries: [{ krId: "A", summary: "\0" }] },
        { entries: [{ krId: "B", signals: { risk: 1 } }] },
        { entries: [{ krId: "C", summary: "不允许" }] },
        { entries: [edit.entries[0], edit.entries[0]] },
        { meetingFocus: { missing: [] } },
        { meetingFocus: { risks: [] } },
        { meetingFocus: { changes: ["一", "二"] } },
        {
          meetingFocus: { risks: [{ text: "替换", evidenceIds: ["shared"] }] },
        },
      ])
        assert.equal(
          (await request(save(id), { ...one, ...edit, ...invalid })).status,
          400,
          JSON.stringify(invalid),
        );
      for (const old of [{}, { confirmed: true }, { ...one, confirmed: false }])
        assert.equal((await request(publish(id), old)).status, 409);
      assert.equal(
        (await request(publish(id), { ...one, confirmed: true, stats: {} }))
          .status,
        400,
      );
      assert.equal(
        (
          await request(path(id) + "/focus", {
            ...edit.meetingFocus,
            missing: [],
          })
        ).status,
        409,
      );
      assert.equal(
        (await request(path(id) + "/focus", { ...one, ...edit })).status,
        400,
      );
      assert.equal(
        (await request(save(id), { ...one, ...edit }, second)).status,
        409,
      );
      assert.equal(
        (await request(publish(id), { ...one, confirmed: true }, second))
          .status,
        409,
      );
      for (const endpoint of [
        path(id),
        "admin/reports",
        save(id),
        path(id) + "/focus",
        publish(id),
      ]) {
        const body =
          endpoint === path(id) || endpoint === "admin/reports"
            ? undefined
            : { ...one, ...edit };
        assert.equal((await request(endpoint, body, member)).status, 403);
        assert.equal((await request(endpoint, body, "")).status, 401);
      }
      await query("UPDATE admins SET enabled=false WHERE id=$1", [second]);
      assert.equal(
        (await request(publish(id), { ...two, confirmed: true }, second))
          .status,
        401,
      );
      await query("UPDATE admins SET enabled=true WHERE id=$1", [second]);
      assert.deepEqual(await events(), [legacy.publishedId]);
      assert.equal((await query("SELECT * FROM report_focus_edits")).length, 1);
      assert.deepEqual((await ok(path(id))).data, original);
    },
  );
  const firstSave = await ok(save(id), { ...one, ...edit });
  const again = await preview(firstSave.id);
  const next = await ok(path(firstSave.id) + "/focus", {
    ...again,
    meetingFocus: { risks: ["第二版风险"] },
  });
  const latest = next.id;
  await t.test(
    "两次保存保留原文、证据、统计及修订历史，未改动不增版，旧令牌冲突",
    async () => {
      assert.equal(firstSave.published, false);
      assert.equal(next.published, false);
      assert.equal(
        (await request(save(id), { ...two, ...edit }, second)).status,
        409,
      );
      assert.equal(
        (await request(publish(firstSave.id), { ...again, confirmed: true }))
          .status,
        409,
      );
      const reopened = await ok(path(id));
      assert.equal(reopened.review.latestId, latest);
      assert.equal(reopened.review.status, "superseded");
      assert.deepEqual(reopened.data, original);
      const candidate = await ok(path(latest), undefined, second);
      assert.equal(candidate.review.originalId, id);
      assert.equal(candidate.review.status, "pending");
      assert.equal(candidate.review.history.length, 2);
      const expected = structuredClone(original);
      for (const patch of edit.entries) {
        const { analysis } = expected.entries.find(
          (r) => r.node.id === patch.krId,
        )!;
        analysis.summary = patch.summary;
        Object.assign(analysis.signals, patch.signals);
      }
      const meeting = expected.meetingFocus!;
      meeting.risks[0].text = "第二版风险";
      meeting.resources[0].text = "需要环境";
      meeting.changes[0].text = "范围有变化";
      expected.focus = ["missing", "risks", "resources", "changes"].flatMap(
        (k) => meeting[k as keyof typeof meeting].map((item) => item.text),
      );
      const { editedAt, sourceReportId, ...data } = candidate.data;
      assert.ok(editedAt);
      assert.equal(sourceReportId, firstSave.id);
      assert.deepEqual(data, expected);
      const same = await ok(save(latest), {
        ...(await preview(latest)),
        entries: edit.entries,
      });
      assert.equal(same.unchanged, true);
      assert.equal(same.id, latest);
      const list = await ok("admin/reports");
      assert.equal(
        list.find((r: { id: string }) => r.id === latest).was_published,
        false,
      );
      for (const unseen of [id, firstSave.id, latest])
        assert.equal(
          (await request("reports/" + unseen, undefined, member)).status,
          404,
        );
      assert.equal((await current()).id, legacy.revisedId);
      const stats = await queryPublished({ kind: "stats" });
      assert.equal(stats.status, "ok");
      assert.equal(stats.versionId, legacy.revisedId);
      const audits = await query(
        "SELECT * FROM report_focus_edits WHERE original_report_id=$1 ORDER BY revision_number",
        [id],
      );
      assert.equal(audits.length, 2);
      assert.equal(audits[0].admin_id, admin);
      assert.match(JSON.stringify(audits[0].changes), /A 管理员摘要/);
      assert.match(JSON.stringify(audits[0].changes), /暂无实际进展/);
      assert.deepEqual(audits[1].changes.risks, {
        before: ["最新风险"],
        after: ["第二版风险"],
      });
      assert.equal(audits[1].before_report_id, firstSave.id);
      assert.ok(audits[1].created_at);
    },
  );
  const publishFirst = await confirm(latest, second);
  const stale = await preview(latest);
  await t.test(
    "指针写入失败完整回滚，重复确认只发一次，预览后发布使另一管理员保存冲突",
    async () => {
      await query(
        `ALTER TABLE app_state ADD CONSTRAINT reject_publish CHECK(report_id<>'${latest}')`,
      );
      assert.equal(
        (await request(publish(latest), publishFirst, second)).status,
        503,
      );
      assert.deepEqual(await events(), [legacy.publishedId]);
      assert.equal((await current()).id, legacy.revisedId);
      await query("ALTER TABLE app_state DROP CONSTRAINT reject_publish");
      const results = await Promise.all(
        [0, 1].map(() => request(publish(latest), publishFirst, second)),
      );
      assert.deepEqual(
        results.map((r) => r.status),
        [200, 200],
      );
      assert.equal(
        (await request(save(latest), { ...stale, ...edit })).status,
        409,
      );
      assert.equal(
        (await request(publish(latest), { ...stale, confirmed: true })).status,
        409,
      );
      assert.deepEqual(await events(), [legacy.publishedId, latest]);
      const [event] = await query(
        "SELECT * FROM publications WHERE report_id=$1",
        [latest],
      );
      assert.equal(event.week_version_id, first.week);
      assert.equal(event.admin_id, second);
      assert.equal(event.reviewer_id, second);
      assert.ok(event.reviewed_at && event.created_at);
      const visible = await current();
      assert.equal(visible.id, latest);
      assert.deepEqual(visible.data.stats, original.stats);
      assert.equal(visible.data.meetingFocus.risks[0].text, "第二版风险");
      assert.ok(visible.data.editedAt);
      assert.doesNotMatch(
        JSON.stringify(visible),
        new RegExp(
          [
            id,
            firstSave.id,
            admin,
            second,
            "sourceReportId",
            "previewToken",
          ].join("|"),
        ),
      );
      assert.deepEqual(
        (await ok("dashboard", undefined, member)).report,
        visible,
      );
      const logs = await queryPublished({ kind: "logs", node: "A" });
      assert.equal(logs.status, "ok");
      assert.equal(logs.kind, "logs");
      assert.equal(logs.entries[0].signals.risk, "验收风险");
      const scoped = await queryPublished({ kind: "stats", node: "A" });
      assert.equal(scoped.status, "ok");
      assert.equal(scoped.kind, "stats");
      assert.equal(scoped.stats.logCount, 3);
    },
  );
  const left = await preview(latest),
    right = await preview(latest, second);
  await t.test(
    "D11 · 固定周版、旧版和复核预览均不读取整份报告，按真实负责人定位同名和共同负责的 KR",
    async () => {
      const { GET: previewPage } = await import("../app/preview/[id]/route");
      const { GET: dashboardPage } = await import("../app/dashboard/route");
      const req = (id: string) =>
        new Request(origin + "/dashboard", {
          headers: { cookie: "okr_session=" + id },
        });
      await query("ALTER TABLE reports RENAME COLUMN data TO archived_report");
      await query(
        "ALTER VIEW published_reports RENAME COLUMN data TO archived_report",
      );
      try {
        const visible = await current();
        const { page, data } = visible;
        assert.doesNotMatch(
          JSON.stringify(visible),
          /filledAtRaw|filledAtSource|filledAtTimezone|timeMissingReason|sourceKey|sourceReportId|workflowId|modelId/,
        );
        assert.ok(
          (await ok(path(latest))).data.entries[0].logs[0].filledAtSource,
        );
        assert.deepEqual(data.stats, expectedCoverage.first.stats);
        assert.deepEqual(
          data.entries.map(({ node, logs }: Report["entries"][number]) => [
            node.id,
            logs.map((l) => l.recordId),
          ]),
          [
            ["A", ["start", "sunday", "shared"]],
            ["B", ["shared"]],
          ],
        );
        assert.deepEqual(
          data.missing.map((n: { id: string }) => n.id),
          ["C"],
        );
        assert.deepEqual(
          page.owners.map(
            (o: {
              personId: string;
              filled: number;
              total: number;
              missing: number;
              target: string;
            }) => [o.personId, o.filled, o.total, o.missing, o.target],
          ),
          [
            ["p1", 1, 1, 0, "report-kr-A"],
            ["p3", 1, 1, 0, "report-kr-A"],
            ["p2", 1, 1, 0, "report-kr-B"],
            [null, 0, 1, 1, null],
          ],
        );
        assert.notEqual(page.owners[0].label, page.owners[2].label);
        assert.deepEqual(
          page.groups.map((g: { krIds: string[] }) => g.krIds),
          [["A"], ["B"]],
        );
        assert.equal(
          Date.parse(page.readStartedAt),
          Date.parse(fridayPeriods.first.end),
        );
        assert.equal(
          Date.parse(page.extractedAt),
          Date.parse(fridayPeriods.first.readEnd),
        );
        assert.equal(
          Date.parse(page.publishedAt),
          +(
            await query(
              "SELECT created_at FROM publications WHERE report_id=$1",
              [latest],
            )
          )[0].created_at,
        );
        assert.deepEqual(
          (await ok("reports/" + latest, undefined, member)).report,
          visible,
        );
        assert.deepEqual(
          (await ok("dashboard", undefined, member)).report,
          visible,
        );
        assert.deepEqual((await ok(path(latest))).page, page);
        assert.equal((await ok(path(id))).page.publishedAt, null);
        assert.equal(
          (await request("reports/" + id, undefined, member)).status,
          404,
        );
        assert.match(
          JSON.stringify(
            await ok("reports/" + legacy.revisedId, undefined, member),
          ),
          /人工核对/,
        );
        for (const response of [
          await dashboardPage(req(member)),
          await previewPage(req(admin), {
            params: Promise.resolve({ id: latest }),
          }),
        ]) {
          assert.equal(response.status, 200);
          const html = await response.text();
          assert.equal(html.match(/id="report-kr-A"/g)?.length, 1);
          assert.equal(html.match(/href="#report-kr-A"/g)?.length, 2);
          assert.match(html, /实际抓取[\s\S]*07:05/);
          assert.match(html, /发布时间/);
          assert.match(html, /第二版风险/);
          assert.doesNotMatch(html, /七点后开始复测/);
        }
      } finally {
        await query(
          "ALTER VIEW published_reports RENAME COLUMN archived_report TO data",
        );
        await query(
          "ALTER TABLE reports RENAME COLUMN archived_report TO data",
        );
      }
    },
  );
  const withEdit = (krId: string, summary: string) => ({
    entries: [{ krId, summary }],
  });
  const attempts = await Promise.all([
    request(save(latest), { ...left, ...withEdit("A", "甲") }),
    request(save(latest), { ...right, ...withEdit("A", "乙") }, second),
  ]);
  assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 409]);
  const revised = (await attempts.find((r) => r.ok)!.json()).id;
  await t.test("产生待审新版本后，上一版旧确认不再是同一次提交", async () => {
    assert.equal(
      (await request(publish(latest), publishFirst, second)).status,
      409,
    );
    assert.deepEqual(await events(), [legacy.publishedId, latest]);
  });
  await t.test(
    "已发布版另存后仍在线，重新确认才更新，历史版本可按原引用核验",
    async () => {
      assert.equal((await current()).id, latest);
      assert.equal(
        (await request("reports/" + revised, undefined, member)).status,
        404,
      );
      const ai = await queryPublished({ kind: "stats" });
      assert.equal(ai.status, "ok");
      assert.equal(ai.versionId, latest);
      const token = await confirm(revised);
      await query("UPDATE app_state SET report_id=$1", [legacy.revisedId]);
      await query("UPDATE app_state SET report_id=$1", [latest]);
      assert.equal((await request(publish(revised), token)).status, 409);
      await ok(publish(revised), await confirm(revised));
      assert.equal((await current()).id, revised);
      assert.equal(
        (await ok("reports/" + latest, undefined, member)).report.id,
        latest,
      );
      assert.equal(
        (await request(publish(latest), publishFirst, second)).status,
        409,
      );
      assert.equal((await current()).id, revised);
    },
  );
  await t.test(
    "下一周直接确认原稿，按原七天查上周，漏采更正只在确认后计入",
    async () => {
      const { start, end } = fridayPeriods.first;
      const period = { start, end };
      const other = await weeklyDraft(2);
      await ok(publish(other.id), await confirm(other.id));
      const prior = await queryPublished({ kind: "stats", period });
      assert.equal(prior.status, "ok");
      assert.equal(prior.kind, "stats");
      assert.equal(prior.versionId, revised);
      assert.deepEqual(prior.stats, expectedCoverage.first.stats);
      const correction = await weeklyDraft(1, first);
      assert.equal((await current()).id, other.id);
      assert.deepEqual(await queryPublished({ kind: "stats", period }), prior);
      t.mock.timers.setTime(midnight);
      await ok(publish(correction.id), await confirm(correction.id));
      const previous = await querySourceReports(
        db,
        [revised, correction.id, legacy.draftId],
        new Date(midnight - 1),
      );
      assert.deepEqual([...previous.keys()], [revised]);
      assert.equal((await current()).id, correction.id);
      const updated = await queryPublished({ kind: "stats", period });
      assert.equal(updated.status, "ok");
      assert.equal(updated.kind, "stats");
      assert.equal(updated.versionId, correction.id);
      assert.equal(updated.stats.filled, 3);
      assert.deepEqual(
        (await ok("reports/" + revised, undefined, member)).report.data.stats,
        expectedCoverage.first.stats,
      );
      const weeks = await query(
        "SELECT week_version_id,report_id FROM published_weeks ORDER BY period_end",
      );
      assert.deepEqual(weeks, [
        { week_version_id: correction.week, report_id: correction.id },
        { week_version_id: other.week, report_id: other.id },
      ]);
    },
  );
  await t.test(
    "试跑、未完成、任务不符和旧草稿拒绝，按日手工原稿只允许确认发布",
    async () => {
      const job = randomUUID(),
        reportId = randomUUID();
      const data = await generate(
        snapshot(),
        run,
        model,
        defaultSystemInstruction,
        1,
        async () => {},
        mockModel(),
      );
      await query(
        "INSERT INTO jobs(id,kind,status,input,output,finished_at) VALUES($1,'report','succeeded',$2,$3,now())",
        [job, run, { reportId }],
      );
      await query(
        "INSERT INTO reports(id,job_id,snapshot_id,data) VALUES($1,$2,$3,$4)",
        [reportId, job, run.snapshotId, data],
      );
      const body = await confirm(reportId);
      for (const [kind, status, out] of [
        ["trial", "succeeded", reportId],
        ["report", "running", reportId],
        ["report", "succeeded", randomUUID()],
      ]) {
        await query("UPDATE jobs SET kind=$2,status=$3,output=$4 WHERE id=$1", [
          job,
          kind,
          status,
          { reportId: out },
        ]);
        assert.equal((await request(publish(reportId), body)).status, 409);
      }
      await query(
        "UPDATE jobs SET kind='report',status='succeeded',output=$2 WHERE id=$1",
        [job, { reportId }],
      );
      assert.equal((await request(publish(reportId), {})).status, 409);
      const saveBody = {
        ...(await preview(reportId, second)),
        ...withEdit("k1", "修改"),
      };
      const results = await Promise.all([
        request(publish(reportId), body),
        request(save(reportId), saveBody, second),
      ]);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
      const selected = (await ok(path(reportId))).review.latestId;
      if (selected !== reportId)
        await ok(publish(selected), await confirm(selected));
      assert.equal((await current()).id, selected);
      assert.equal((await query("SELECT * FROM published_weeks")).length, 2);
    },
  );
  await t.test(
    "预览前已损坏的分析、会议证据和原始进度不可确认发布",
    async () => {
      const [{ report_id: base }] = await query(
        "SELECT report_id FROM published_weeks ORDER BY period_end DESC LIMIT 1",
      );
      const candidate = await ok(save(base), {
        ...(await preview(base)),
        ...withEdit("A", "另存上期"),
      });
      const before = await events();
      for (const [field, value] of [
        ["{entries,0,analysis,evidenceIds}", ["不存在"]],
        ["{entries,0,analysis,krId}", "C"],
        ["{meetingFocus,risks,0,evidenceIds}", ["不存在"]],
        ["{meetingFocus,risks,0,krIds}", ["C"]],
        ["{entries,0,reportedProgress}", 99],
        ["{entries,0,logs,0,body}", "替换原文"],
        ["{stats,rate}", 1],
      ]) {
        await query(
          "UPDATE reports SET data=jsonb_set($2::jsonb,$3,$4) WHERE id=$1",
          [candidate.id, candidate.data, field, JSON.stringify(value)],
        );
        assert.equal(
          (await request(publish(candidate.id), await confirm(candidate.id)))
            .status,
          409,
          String(field),
        );
      }
      assert.deepEqual(await events(), before);
      assert.equal(
        (await request("reports/" + candidate.id, undefined, member)).status,
        404,
      );
    },
  );
  await t.test(
    "S07 W15 · 启用统计周保留旧更正版和原引用，历史草稿及按日指针不重写",
    async () => {
      const [old, secondWeek] = await query(
        "SELECT report_id FROM published_weeks ORDER BY period_end",
      );
      await query("UPDATE app_state SET report_id=$1", [old.report_id]);
      const before = await current();
      const pending = (await ok(path(secondWeek.report_id))).review.latestId;
      const token = await confirm(pending);
      const input = {
        sourceKey: key,
        baseVersion: null,
        weekday: 1,
        time: "09:00",
      };
      t.mock.timers.setTime(Date.parse("2026-12-30T10:00:00+08:00"));
      const missed = await weeklyDraft(1, undefined, {
        start: fridayPeriods.second.end,
        end: fridayPeriods.newYear.start,
        readEnd: "2026-12-25T07:05:00+08:00",
      });
      const originalDraft = (await ok(path(missed.id))).data;
      const plan = await ok("admin/week-rules/preview", input);
      await ok("admin/week-rules", {
        ...input,
        effectiveAt: plan.effectiveAt,
        firstCutoff: plan.defaultCutoff,
      });
      const state = await ok("admin/week-publications");
      assert.equal(state.currentReportId, old.report_id);
      assert.equal(state.latestClosed.cutoffDate, "2026-12-25");
      assert.equal((await ok(path(old.report_id))).review.previewToken, null);
      assert.equal((await ok(path(pending))).review.previewToken, null);
      assert.equal((await request(publish(pending), token)).status, 409);
      assert.equal(before.data.stats.filled, 3);
      assert.deepEqual(await current(), before);
      assert.deepEqual(
        (await ok("reports/" + revised, undefined, member)).report.data.stats,
        expectedCoverage.first.stats,
      );
      const point = {
        sourceKey: key,
        baseVersion: state.baseVersion,
        reportId: secondWeek.report_id,
      };
      assert.equal(
        (
          await request("admin/week-publications", {
            ...point,
            reportId: revised,
          })
        ).status,
        409,
      );
      await ok("admin/week-publications", point);
      assert.deepEqual(await current(), before);
      t.mock.timers.setTime(Date.parse(fridayPeriods.newYear.readEnd));
      const final = await weeklyDraft(1, undefined, fridayPeriods.newYear);
      await ok(publish(final.id), await confirm(final.id));
      await ok(publish(missed.id), await confirm(missed.id));
      assert.equal(
        (await ok("admin/week-publications")).currentReportId,
        final.id,
      );
      assert.deepEqual((await ok(path(missed.id))).data, originalDraft);
      assert.equal((await ok(path(missed.id))).review.previewToken, null);
      assert.deepEqual(await current(), before);
    },
  );
  assert.equal(outbound.mock.callCount(), 0);
});
