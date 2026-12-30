import { syntheticQueries } from "./chat-queries";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { sourceKey, type RecordRow } from "../lib/feishu";
import { applyMigrations } from "../lib/migrations";
import { writeSnapshot } from "../lib/okr-snapshot";
import { renderReport } from "../lib/render";
import { generate } from "../lib/reports";
import { digest, encrypt } from "../lib/security";
import { defaultSystemInstruction } from "../lib/system-instruction";
import { weeklySnapshot, weeklySource } from "./database-fixtures";
import { mockModel, run as dailyRun, snapshot } from "./fixtures";

const hour = 3600000;
const start = Date.parse("2027-01-01T07:00:00+08:00");
const at = (n: number) => start + (74 + 168 * n) * hour;
const cutoff = (n: number) => new Date(at(n)).toISOString().slice(0, 10);
const tasks = "admin/week-tasks";
const rules = "admin/week-rules";
const path = (id: string) => "admin/reports/" + id;
const log = (id: string, time: number, kr: string, body: string) => ({
  record_id: id,
  created_time: time,
  fields: { date: time, krIds: kr ? [kr] : [], body },
});
type Call = {
  model: string;
  system: string;
  input: {
    phase: string;
    period: { start: string; end: string };
    data: { kr: { id: string } }[];
  };
};

test("S06 · 用冻结的观测生成待复核周稿", async (t) => {
  const db = await PGlite.create();
  await db.transaction(applyMigrations);
  const server = new PGLiteSocketServer({ db, port: 0, maxConnections: 20 });
  await server.start();
  const origin = "http://localhost:3000";
  process.env.DATABASE_URL = `postgres://postgres:postgres@${server.getServerConn()}/postgres`;
  process.env.OKR_PGLITE = "1";
  syntheticQueries(t);
  process.env.APP_ORIGIN = origin;
  process.env.APP_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  const { pool, query, transaction } = await import("../lib/db");
  t.after(async () => {
    await pool.end();
    await server.stop();
    await db.close();
  });
  const { handle } = await import("../lib/api");
  const { GET } = await import("../app/preview/[id]/route");
  const { dispatchFridayReport, loadFridayReport } =
    await import("../lib/friday-reports");
  const tokens = { admin: randomUUID(), member: randomUUID() };
  const actor = randomUUID();
  for (const [role, token] of Object.entries(tokens)) {
    const id = role === "admin" ? actor : randomUUID();
    await query(
      "INSERT INTO admins(id,username,role,password_hash) VALUES($1,$2,$2,'unused')",
      [id, role],
    );
    await query("INSERT INTO sessions VALUES($1,$2,'infinity')", [
      digest(token),
      id,
    ]);
  }
  const request = (path: string, body?: object, token: string = tokens.admin) =>
    handle(
      new Request(origin + "/api/" + path, {
        method: body ? "POST" : "GET",
        headers: { origin, cookie: "okr_session=" + token },
        body: body ? JSON.stringify(body) : undefined,
      }),
      path.split("/"),
    );
  const ok = async (path: string, body?: object) => {
    const response = await request(path, body);
    const result = await response.json();
    assert.ok(response.ok, JSON.stringify(result));
    return result;
  };
  const html = async (id: string) => {
    const response = await GET(
      new Request(origin + "/preview/" + id, {
        headers: { cookie: "okr_session=" + tokens.admin },
      }),
      { params: Promise.resolve({ id }) },
    );
    assert.equal(response.status, 200);
    return response.text();
  };
  const key = sourceKey(weeklySource, "test");
  const run = (task: string, n?: number) =>
    ok(tasks + "/run", {
      sourceKey: key,
      task,
      cutoffDate: n === undefined ? undefined : cutoff(n),
    });
  const set = (ms: number) => t.mock.timers.setTime(ms);
  t.mock.timers.enable({ apis: ["Date"], now: start - hour });
  const configId = (
    await ok("admin/data-source", { ...weeklySource, secret: "test" })
  ).id;
  await transaction(async (c) => {
    const id = randomUUID();
    await writeSnapshot(
      c,
      id,
      { ...weeklySnapshot(1), sourceKey: key },
      configId,
    );
    await c.query("UPDATE app_state SET snapshot_id=$1", [id]);
  });
  const bind = async (name: string) => {
    const modelId = (
      await ok("admin/models", {
        name,
        model: name,
        apiKey: "test-only",
        baseUrl: "https://weekly.invalid/v1",
      })
    ).id;
    const workflowId = (
      await ok("admin/system-instruction", {
        systemPrompt: name,
        baseId: (
          await query(
            "SELECT id FROM configurations WHERE kind='workflow' ORDER BY version DESC LIMIT 1",
          )
        )[0]?.id,
      })
    ).id;
    await ok("admin/friday-report-settings", { modelId, workflowId });
    return { modelId, workflowId };
  };
  const rule = async (
    weekday: number,
    time: string,
    statuses?: string[] | "all",
  ) => {
    const input = {
      sourceKey: key,
      weekday,
      time,
      statuses,
      baseVersion: (await ok(rules)).baseVersion,
    };
    const preview = await ok(rules + "/preview", input);
    await ok(rules, {
      ...input,
      effectiveAt: preview.effectiveAt,
      firstCutoff: preview.candidates[0].firstCutoff,
    });
  };
  const slot = async (n: number) =>
    (
      await query(
        `SELECT r.id,r.snapshot_id AS capture_id,d.snapshot_id,d.job_id,d.week_version_id,d.previous_report_id,j.input,j.status,j.error,p.id AS report_id,p.data
     FROM sync_runs r LEFT JOIN friday_drafts d ON d.week_version_id=r.week_version_id
     LEFT JOIN jobs j ON j.id=d.job_id LEFT JOIN reports p ON p.job_id=j.id WHERE r.purpose='friday' AND r.scheduled_at=$1`,
        [new Date(at(n))],
      )
    )[0];
  const worker = async (
    done: () => Promise<boolean>,
    logs: RecordRow[] = [],
    mode = "ok",
    keyResults?: RecordRow[],
  ) => {
    const child = fork("tests/weekly-worker.ts", [], {
      execArgv: ["--import", "tsx"],
      env: {
        ...process.env,
        OKR_TEST_SYNC_NOW: new Date().toISOString(),
        OKR_TEST_SYNC_MODE: mode === "offline" ? "offline" : "ok",
        OKR_TEST_DRAFT_MODE: mode,
        OKR_TEST_DRAFT_ROWS: JSON.stringify({ logs, keyResults }),
      },
    });
    const calls: Call[] = [];
    const records: string[] = [];
    child.on("message", (call: string | Call) => {
      if (typeof call !== "string") calls.push(call);
      else if (call.endsWith("/records")) records.push(call);
    });
    const exit = once(child, "exit");
    try {
      for (let i = 0; i < 250 && child.exitCode === null; i++) {
        if (await done()) return { calls, records };
        await wait(40);
      }
      assert.fail(
        JSON.stringify(await query("SELECT kind,status,stage,error FROM jobs")),
      );
    } finally {
      child.kill("SIGTERM");
      await exit;
    }
  };
  const done = (n: number) => async () =>
    ["failed", "succeeded"].includes((await slot(n))?.status);
  const daily = async (logs: RecordRow[]) => {
    const { jobId } = await run("daily");
    const result = await worker(
      async () =>
        (await query("SELECT status FROM jobs WHERE id=$1", [jobId]))[0]
          ?.status === "succeeded",
      logs,
    );
    assert.equal(result.records.length, 4);
    return (
      await query("SELECT snapshot_id FROM sync_runs WHERE job_id=$1", [jobId])
    )[0].snapshot_id;
  };
  const initial = await bind("原模型与指令");
  await rule(5, "07:00");
  await rule(1, "09:00");
  set(start + hour);
  await ok(tasks, { sourceKey: key, task: "weekly", enabled: true });
  const first = [
    log("a1", start, "A", "验收完成"),
    log("a2", start + hour, "A", ""),
    log("b", start + 2 * hour, "B", " \n"),
    log("other", start + hour, "", "未关联"),
    log("early", start - 1000, "C", "期前正文"),
  ];
  set(at(0) - hour);
  const before = await daily(first);
  set(at(1) + 2 * hour);
  const after = first.map((row) =>
    row.record_id === "a1" ? log("a1", start, "A", "事后改写") : row,
  );
  after.push(log("later", at(0) + hour, "C", "截止后新建"));
  const recovery = await worker(
    async () => (await done(0)()) && (await done(1)()),
    after,
    "repair",
  );
  await t.test(
    "W03 / W08 / W09 · 两周恢复，按 74 小时过渡期和原观测出稿，空白行只计填写",
    async () => {
      assert.equal(recovery.records.length, 8);
      const row = await slot(0);
      assert.equal(row.status, "succeeded", row.error);
      assert.equal(row.snapshot_id, before);
      assert.notEqual(row.capture_id, before);
      assert.deepEqual(row.data.run, row.input);
      assert.deepEqual(row.data.stats, {
        total: 3,
        filled: 2,
        missing: 1,
        logCount: 3,
        rate: 66.7,
      });
      assert.deepEqual(
        row.data.missing.map((n: { id: string }) => n.id),
        ["C"],
      );
      assert.deepEqual(row.data.entries[0].analysis.evidenceIds, ["a1"]);
      assert.equal(row.data.entries[0].logs.length, 2);
      assert.equal(
        row.data.entries[0].logs[0].createdAt,
        new Date(start).toISOString(),
      );
      assert.match(row.data.entries[1].analysis.summary, /正文/);
      assert.deepEqual(row.data.entries[1].analysis.evidenceIds, []);
      assert.equal(row.data.entries[1].reportedProgress, undefined);
      assert.deepEqual(
        recovery.calls.map((c) => c.input.phase),
        ["krAnalysis", "meetingFocus", "focusRepair"],
      );
      assert.deepEqual(row.data.meetingFocus.risks[0].evidenceIds, ["a1"]);
      for (const { model, system, input } of recovery.calls) {
        assert.equal(model, "原模型与指令");
        assert.match(system, /原模型与指令/);
        assert.match(system, /创建时间/);
        assert.match(system, /空白/);
        assert.equal(input.period.start, "2027-01-01T07:00:00+08:00");
        assert.equal(input.period.end, "2027-01-04T09:00:00+08:00");
        if (input.phase !== "focusRepair")
          assert.deepEqual(
            input.data.map((r) => r.kr.id),
            ["A"],
          );
        assert.match(JSON.stringify(input), /验收完成/);
        assert.doesNotMatch(
          JSON.stringify(input),
          /"B"|"C"|"a2"|"b"|事后改写|期前正文|未关联|截止后新建|filledAt/,
        );
      }
      const report = await ok(path(row.report_id));
      assert.deepEqual(report.data, row.data);
      assert.equal(report.review.status, "pending");
      assert.equal(report.page.week.durationMinutes, 74 * 60);
      assert.equal(report.page.week.transition, true);
      assert.equal(report.page.week.beforeSnapshotId, before);
      assert.equal(report.page.week.timing, "delayed");
      assert.deepEqual(
        report.page.week.observations.map(
          (o: { snapshotId: string }) => o.snapshotId,
        ),
        [before, row.capture_id],
      );
      assert.equal(
        Date.parse(report.page.week.observations[0].observedAt),
        at(0) - hour,
      );
      const text = await html(row.report_id);
      assert.match(text, /66.7%/);
      assert.match(text, /过渡期/);
      assert.doesNotMatch(text, /周五 07:00|首次有效填写|事后改写/);
    },
  );
  await t.test(
    "W05 / W09 · 缺少截止前观测，只显示缺口与实际读源，复核受限",
    async () => {
      const row = await slot(1);
      assert.equal(row.status, "succeeded", row.error);
      assert.equal(row.data.stats, null);
      assert.deepEqual(row.data.entries, []);
      assert.deepEqual(row.data.owners, []);
      assert.deepEqual(row.data.missing, []);
      assert.match(row.data.gaps[0].reason, /截止前/);
      assert.doesNotMatch(
        JSON.stringify(row.data),
        /事后改写|截止后新建|0%|无应填/,
      );
      const preview = await ok(path(row.report_id));
      assert.deepEqual(preview.data, row.data);
      assert.equal(preview.review.status, "pending");
      assert.equal(preview.page.week.status, "gap");
      assert.equal(preview.page.week.rateLabel, "数据不足");
      assert.match(
        renderReport(preview.data, true, preview.page),
        /缺少本期截止前/,
      );
      assert.match(renderReport(preview.data, true), /缺少本期截止前/);
      const text = await html(row.report_id);
      assert.match(text, /数据不足/);
      assert.match(text, /缺少本期截止前的完整观测/);
      assert.doesNotMatch(text, /事后改写|截止后新建|无应填|首次有效填写/);
      assert.equal(
        (await request(path(row.report_id), undefined, tokens.member)).status,
        403,
      );
      assert.equal(
        (await request("reports/" + row.report_id, undefined, tokens.member))
          .status,
        404,
      );
      assert.equal((await query("SELECT FROM reports")).length, 2);
      assert.deepEqual(await query("SELECT FROM publications"), []);
      assert.equal(await dispatchFridayReport(), null);
    },
  );
  const edit = async (id: string, body: object) => {
    const { review } = await ok(path(id));
    return ok(path(id) + "/revisions", {
      baseId: id,
      previewToken: review.previewToken,
      ...body,
    });
  };
  await t.test(
    "W09 / W17 · 重启保留人工稿，补证只沿用同一期间的最终人工重点",
    async () => {
      const normal = await slot(0),
        gap = await slot(1);
      const updated = await edit(normal.report_id, {
        entries: [{ krId: "A", summary: "人工摘要" }],
      });
      const firstEdit = await edit(gap.report_id, {
        meetingFocus: { risks: ["初次复核"] },
      });
      const latest = await edit(firstEdit.id, {
        meetingFocus: { risks: ["人工复核重点"], changes: ["等待主管补充"] },
      });
      assert.equal(latest.data.stats, null);
      assert.deepEqual(latest.data.gaps, gap.data.gaps);
      assert.deepEqual(latest.data.meetingFocus.risks, [
        { manual: true, text: "人工复核重点", krIds: [], evidenceIds: [] },
      ]);
      const prior = await ok(path(latest.id));
      const proof = {
        baseId: latest.id,
        previewToken: prior.review.previewToken,
      };
      for (const forged of [
        { gaps: [] },
        { stats: { rate: 80 } },
        { meetingFocus: { missing: ["错误"] } },
        { meetingFocus: { risks: [{ text: "伪造", krIds: ["C"] }] } },
        { entries: [{ krId: "C", summary: "未核实" }] },
      ])
        assert.equal(
          (
            await request(path(latest.id) + "/revisions", {
              ...proof,
              ...forged,
            })
          ).status,
          400,
        );
      const settings = { sourceKey: key, task: "ai" };
      await ok(tasks, { ...settings, enabled: false });
      await bind("后续模型与指令");
      const { data } = (
        await query("SELECT data FROM snapshots WHERE id=$1", [gap.capture_id])
      )[0];
      data.graph.snapshot.readStartedAt =
        data.graph.snapshot.extractedAt =
        data.extractedAt =
          new Date(at(1) - hour).toISOString();
      await transaction((c) => writeSnapshot(c, randomUUID(), data, configId));
      await run("weekly", 1);
      const capture = await worker(
        async () => (await slot(1)).week_version_id !== gap.week_version_id,
        [],
        "offline",
      );
      assert.deepEqual(capture, { records: [], calls: [] });
      assert.equal((await ok(path(latest.id))).review.status, "superseded");
      assert.equal((await ok(path(latest.id))).review.previewToken, null);
      assert.equal(
        (
          await request(path(latest.id) + "/publish", {
            ...proof,
            confirmed: true,
          })
        ).status,
        409,
      );
      const { jobId } = await run("ai", 1);
      const d = await slot(1);
      assert.equal(d.previous_report_id, latest.id);
      assert.equal(d.input.modelId, initial.modelId);
      assert.equal(d.input.workflowId, initial.workflowId);
      for (const previousReportId of [null, firstEdit.id, updated.id]) {
        const input = { ...d.input, previousReportId };
        await query(
          "UPDATE friday_drafts SET previous_report_id=$1 WHERE job_id=$2",
          [previousReportId, jobId],
        );
        await query("UPDATE jobs SET input=$1 WHERE id=$2", [input, jobId]);
        await assert.rejects(loadFridayReport(jobId, input), /不一致/);
      }
      await query(
        "UPDATE friday_drafts SET previous_report_id=$1 WHERE job_id=$2",
        [latest.id, jobId],
      );
      await query("UPDATE jobs SET input=$1 WHERE id=$2", [d.input, jobId]);
      const result = await worker(done(1), [], "offline");
      assert.deepEqual(result.records, []);
      assert.equal(result.calls.length, 2);
      assert.doesNotMatch(
        JSON.stringify(result.calls),
        /人工复核重点|等待主管补充/,
      );
      const replacement = await slot(1);
      assert.equal(replacement.status, "succeeded", replacement.error);
      const current = await ok(path(replacement.report_id));
      assert.equal(current.data.stats.rate, 33.3);
      assert.equal(current.data.entries[0].node.id, "C");
      assert.equal(current.data.meetingFocus.risks[0].text, "核对交付");
      assert.deepEqual(
        current.data.meetingFocus.risks[1],
        latest.data.meetingFocus.risks[0],
      );
      assert.deepEqual(
        current.data.meetingFocus.changes,
        latest.data.meetingFocus.changes,
      );
      assert.equal(current.data.gaps, undefined);
      assert.equal(current.review.status, "pending");
      const edited = await edit(replacement.report_id, {
        entries: [{ krId: "C", summary: "人工校对进展" }],
      });
      assert.deepEqual(edited.data.meetingFocus, current.data.meetingFocus);
      assert.equal(
        (await ok(path(updated.id))).data.entries[0].analysis.summary,
        "人工摘要",
      );
      assert.equal(
        (
          await query(
            "SELECT FROM report_review_state WHERE review_status='pending'",
          )
        ).length,
        2,
      );
      await ok(tasks, { ...settings, enabled: true });
      assert.equal(await dispatchFridayReport(), null);
      assert.deepEqual(await query("SELECT FROM publications"), []);
    },
  );
  await t.test(
    "W07 / W17 · 模型中断后沿用版本和已完成的分析，重试不读飞书",
    async () => {
      await rule(1, "09:00", "all");
      set(at(2));
      const initial = await worker(
        done(2),
        [log("retry", at(2) - hour, "B", "只读本次正文")],
        "fail",
      );
      assert.equal(initial.records.length, 4);
      const failed = await slot(2);
      assert.equal(failed.status, "failed");
      assert.equal(failed.report_id, null);
      assert.equal(
        (
          await query("SELECT FROM report_batches WHERE job_id=$1", [
            failed.job_id,
          ])
        ).length,
        1,
      );
      await bind("修改后台默认值");
      const requests = await Promise.all(
        [1, 2].map(() =>
          request(tasks + "/retry", { sourceKey: key, jobId: failed.job_id }),
        ),
      );
      assert.deepEqual(requests.map((r) => r.status).sort(), [202, 409]);
      for (const field of [
        "ruleNumber",
        "weekVersionId",
        "snapshotId",
        "sourceKey",
        "start",
        "end",
        "modelVersion",
        "instructionVersion",
        "workflowId",
        "modelId",
      ]) {
        const input = { ...failed.input, [field]: null };
        await query("UPDATE jobs SET input=$1 WHERE id=$2", [
          input,
          failed.job_id,
        ]);
        await assert.rejects(loadFridayReport(failed.job_id, input), /不一致/);
      }
      await query("UPDATE jobs SET input=$1 WHERE id=$2", [
        failed.input,
        failed.job_id,
      ]);
      const result = await worker(done(2), [], "offline");
      assert.equal(result.records.length, 0);
      assert.equal(result.calls.length, 1);
      assert.equal(result.calls[0].input.phase, "meetingFocus");
      assert.equal(result.calls[0].model, "后续模型与指令");
      assert.match(result.calls[0].system, /后续模型与指令/);
      const restored = await slot(2);
      assert.equal(restored.status, "succeeded", restored.error);
      assert.equal(restored.job_id, failed.job_id);
      assert.deepEqual(restored.data.run, failed.input);
      assert.equal(
        restored.data.instructionVersion,
        failed.input.instructionVersion,
      );
      assert.equal(
        (
          await request(tasks + "/run", {
            sourceKey: key,
            task: "ai",
            cutoffDate: cutoff(2),
          })
        ).status,
        409,
      );
      assert.equal(
        (await query("SELECT FROM reports WHERE job_id=$1", [failed.job_id]))
          .length,
        1,
      );
    },
  );
  await t.test(
    "W03 / W05 · 全状态、无人填、无应填、缺少创建时间和仅空白正文都无需模型",
    async () => {
      await rule(1, "09:00", ["无此状态"]);
      for (const [n, label, logs] of [
        [3, "0.0%", []],
        [4, "无应填", []],
        [
          5,
          "数据不足",
          [
            {
              record_id: "no-clock",
              fields: { date: at(5) - hour, body: "缺时正文", krIds: ["A"] },
            },
          ],
        ],
        [6, "33.3%", [log("blank-only", at(6) - hour, "A", "  ")]],
        // The same record was already observed in period 6.
        [7, "数据不足", [log("blank-only", at(7) - hour, "A", "新正文")]],
      ] as const) {
        set(at(n));
        if (n === 3) await rule(1, "09:00", ["进行中"]);
        const result = await worker(done(n), [...logs]);
        assert.equal(result.calls.length, 0);
        const row = await slot(n);
        assert.equal(row.status, "succeeded", row.error);
        const review = await ok(path(row.report_id));
        assert.deepEqual(review.data, row.data);
        assert.equal(review.page.week.rateLabel, label);
        assert.ok((await html(row.report_id)).includes(label));
        if (n === 3) {
          assert.equal(row.data.run.statuses, "all");
          assert.equal(row.data.missing.length, 4);
        }
        if (n === 5 || n === 7) {
          assert.match(
            review.data.gaps[0].reason,
            n === 5 ? /缺少.*创建时间/ : /证据矛盾/,
          );
          assert.doesNotMatch(
            JSON.stringify(review.data),
            /缺时正文|新正文|无应填|0%/,
          );
        }
      }
      assert.deepEqual(await query("SELECT FROM publications"), []);
    },
  );
  const releases = "admin/week-publications";
  const proof = async (id: string) => ({
    baseId: id,
    previewToken: (await ok(path(id))).review.previewToken,
  });
  const confirm = async (id: string) => ({
    ...(await proof(id)),
    confirmed: true,
  });
  const publish = (id: string) => path(id) + "/publish";
  const dailyPointer = async () =>
    (await query("SELECT report_id,report_epoch FROM app_state"))[0];
  const pointer = async (id: string) => ({
    sourceKey: key,
    reportId: id,
    baseVersion: (await ok(releases)).baseVersion,
  });
  const latest = await slot(7);
  const early = await slot(0);
  const saved = (await ok(path(early.report_id))).review.latestId;
  const gap = await edit(latest.report_id, {
    meetingFocus: { changes: ["仅提供人工说明"] },
  });
  const previewGap = await confirm(gap.id);
  const previewEarly = await confirm(saved);
  const dailyId = randomUUID(),
    jobId = randomUUID();
  const dailyData = await generate(
    snapshot(),
    dailyRun,
    {
      name: "按日",
      model: "test",
      baseUrl: "https://weekly.invalid",
      encryptedKey: encrypt("test"),
    },
    defaultSystemInstruction,
    1,
    async () => {},
    mockModel(),
  );
  await query("INSERT INTO snapshots(id,data) VALUES($1,'{}')", [
    dailyRun.snapshotId,
  ]);
  await query(
    "INSERT INTO jobs(id,kind,status,input,output) VALUES($1,'report','succeeded',$2,$3)",
    [jobId, dailyRun, { reportId: dailyId }],
  );
  await query(
    "INSERT INTO reports(id,job_id,snapshot_id,data) VALUES($1,$2,$3,$4)",
    [dailyId, jobId, dailyRun.snapshotId, dailyData],
  );
  const previewDay = await confirm(dailyId);
  const dayBefore = await dailyPointer();
  await t.test(
    "S07 W13 / W17 · 仅管理员复核确切的已截止有效版本，发布和审计同事务",
    async () => {
      assert.equal(
        (await request(releases, undefined, tokens.member)).status,
        403,
      );
      assert.equal((await request(releases, {}, tokens.member)).status, 403);
      assert.equal(
        (await request(publish(gap.id), previewGap, tokens.member)).status,
        403,
      );
      const { updateReport } = await import("../lib/report-review");
      await query("UPDATE admins SET role='member' WHERE id=$1", [actor]);
      await assert.rejects(
        updateReport(
          "publish",
          gap.id,
          previewGap,
          actor,
          digest(tokens.admin),
        ),
        { status: 401 },
      );
      await query("UPDATE admins SET role='admin' WHERE id=$1", [actor]);
      set(at(7) - 1);
      assert.equal((await ok(path(gap.id))).review.previewToken, null);
      assert.equal((await request(publish(gap.id), previewGap)).status, 409);
      set(at(7));
      assert.equal(
        (await request(publish(latest.report_id), previewGap)).status,
        409,
      );
      assert.equal(
        (await request(publish(gap.id), { ...previewGap, stats: null })).status,
        400,
      );
      assert.equal(
        (await request(releases, await pointer(gap.id))).status,
        409,
      );
      await query(
        "UPDATE report_focus_edits SET before_report_id=$2 WHERE after_report_id=$1",
        [gap.id, saved],
      );
      assert.equal((await request(publish(gap.id), previewGap)).status, 409);
      await query(
        "UPDATE report_focus_edits SET before_report_id=$2 WHERE after_report_id=$1",
        [gap.id, latest.report_id],
      );
      await query(
        "ALTER TABLE okr_week_audit ADD CONSTRAINT fail_release CHECK (action <> 'publish')",
      );
      assert.equal((await request(publish(gap.id), previewGap)).status, 503);
      await query("ALTER TABLE okr_week_audit DROP CONSTRAINT fail_release");
      assert.equal((await ok(releases)).currentReportId, null);
      assert.deepEqual(await query("SELECT FROM publications"), []);
      assert.deepEqual(await dailyPointer(), dayBefore);
    },
  );
  await t.test(
    "S07 W10 / W18 · 先发最近缺证周，后发两期遗漏周，日周指针隔离且重放不增版",
    async () => {
      const responses = await Promise.all(
        [1, 2].map(() => request(publish(gap.id), previewGap)),
      );
      assert.deepEqual(
        responses.map((r) => r.status),
        [200, 200],
      );
      const state = await ok(releases);
      assert.equal(state.currentReportId, gap.id);
      assert.equal(state.latestClosed.cutoffDate, cutoff(7));
      assert.deepEqual(await dailyPointer(), dayBefore);
      const member = await request(
        "reports/" + gap.id,
        undefined,
        tokens.member,
      );
      assert.equal(member.status, 200);
      const published = (await member.json()).report;
      assert.doesNotMatch(
        JSON.stringify(published),
        /sourceReportId|previousReportId|previewToken|sourceKey|modelId|workflowId/,
      );
      assert.equal(published.data.stats, null);
      assert.deepEqual(published.data.gaps, latest.data.gaps);
      assert.equal(published.page.week.rateLabel, "数据不足");
      assert.equal((await ok(path(gap.id))).review.status, "current");
      assert.equal((await request("reports/" + latest.report_id)).status, 404);
      await ok(publish(dailyId), previewDay);
      const day = await dailyPointer();
      assert.equal(day.report_id, dailyId);
      await ok(publish(saved), previewEarly);
      await ok(publish(saved), previewEarly);
      const prior = await slot(5);
      await ok(publish(prior.report_id), await confirm(prior.report_id));
      await ok(publish(dailyId), previewDay);
      assert.deepEqual(await dailyPointer(), day);
      const after = await ok(releases);
      assert.equal(after.currentReportId, gap.id);
      assert.equal(after.baseVersion, state.baseVersion);
      assert.equal(after.history.length, 3);
      assert.ok(
        after.history.every(
          (h: { actorId: string; actorName: string; at: string }) =>
            h.actorId === actor && h.actorName === "admin" && h.at,
        ),
      );
      assert.equal(after.history[0].before.currentReportId, gap.id);
      assert.equal(after.history[0].after.currentReportId, gap.id);
      assert.equal(after.history[0].after.reportId, prior.report_id);
      const list = await query(
        "SELECT report_id FROM publications ORDER BY publication_order",
      );
      assert.deepEqual(
        list.map((r) => r.report_id),
        [gap.id, dailyId, saved, prior.report_id],
      );
      const old = await ok(path(saved));
      assert.equal(old.review.status, "history");
      assert.equal(old.review.previewToken, null);
      assert.equal(old.data.stats.rate, 66.7);
      assert.equal(old.data.entries[0].analysis.summary, "人工摘要");
      assert.equal(
        (
          await request(path(saved) + "/revisions", {
            baseId: saved,
            previewToken: previewEarly.previewToken,
            entries: [{ krId: "A", summary: "改写旧周" }],
          })
        ).status,
        409,
      );
      for (const n of [0, 5, 7]) {
        assert.equal(
          (
            await request(tasks + "/run", {
              sourceKey: key,
              task: "weekly",
              cutoffDate: cutoff(n),
            })
          ).status,
          409,
        );
      }
      assert.equal((await query("SELECT * FROM week_releases")).length, 3);
    },
  );
  await t.test(
    "S07 W18 / W21 · 显式选择不改变最近一期，旧来源固定，新截止后未发修订不可提交",
    async () => {
      const before = await dailyPointer();
      const target = await pointer(saved);
      const staleGap = await proof(gap.id);
      assert.equal(
        (
          await request(releases, {
            ...target,
            sourceKey: "feishu:" + "0".repeat(64),
          })
        ).status,
        409,
      );
      assert.equal(
        (await request(releases, { ...target, reportId: dailyId })).status,
        409,
      );
      await ok(releases, target);
      await ok(releases, target);
      const state = await ok(releases);
      assert.equal(state.currentReportId, saved);
      assert.equal(Date.parse(state.releases[saved].end), at(0));
      assert.ok(state.releases[saved].revision > 0);
      assert.equal(Date.parse(state.releases[gap.id].end), at(7));
      assert.equal(state.releases[gap.id].revision, 1);
      assert.equal(state.releases[dailyId], undefined);
      assert.equal(state.latestClosed.cutoffDate, cutoff(7));
      assert.equal(state.history.length, 4);
      assert.equal(state.history[0].action, "set-current");
      assert.equal(state.history[0].before.currentReportId, gap.id);
      assert.equal(state.history[0].after.currentReportId, saved);
      assert.equal((await ok(path(saved))).review.status, "current");
      assert.equal((await ok(path(saved))).review.previewToken, null);
      assert.equal(
        (await request(releases, { ...target, reportId: gap.id })).status,
        409,
      );
      await ok(releases, await pointer(gap.id));
      assert.equal((await request(publish(gap.id), previewGap)).status, 409);
      await ok(releases, await pointer(saved));
      assert.equal(
        (
          await request(path(gap.id) + "/focus", {
            ...staleGap,
            meetingFocus: { risks: ["旧请求"] },
          })
        ).status,
        409,
      );
      const revised = await ok(path(gap.id) + "/focus", {
        ...(await proof(gap.id)),
        meetingFocus: { risks: ["修订说明"] },
      });
      assert.equal((await request(publish(gap.id), previewGap)).status, 409);
      assert.equal((await request("reports/" + revised.id)).status, 404);
      await ok(publish(revised.id), await confirm(revised.id));
      assert.equal((await request(releases, target)).status, 409);
      assert.equal((await ok(releases)).currentReportId, revised.id);
      assert.equal(
        (await request(releases, await pointer(gap.id))).status,
        409,
      );
      assert.equal(
        (await ok("reports/" + gap.id)).report.data.meetingFocus.risks.length,
        0,
      );
      const current = (await ok("reports/" + revised.id)).report;
      assert.equal(current.data.stats, null);
      assert.equal(current.data.meetingFocus.risks[0].text, "修订说明");
      assert.deepEqual(
        (
          await query(
            "SELECT report_id FROM week_releases WHERE week_version_id=$1 ORDER BY precedence",
            [latest.week_version_id],
          )
        ).map((r) => r.report_id),
        [revised.id, gap.id],
      );
      const abandoned = await edit(revised.id, {
        meetingFocus: { changes: ["待发布版本"] },
      });
      const approval = await confirm(abandoned.id);
      const client = await pool.connect();
      const proto = Object.getPrototypeOf(client);
      client.release();
      const originalQuery = proto.query;
      const intercept = t.mock.method(
        proto,
        "query",
        function (this: unknown, sql: string, ...args: unknown[]) {
          if (sql.includes("INSERT INTO publications")) set(at(8));
          return originalQuery.call(this, sql, ...args);
        },
      );
      try {
        assert.equal(
          (await request(publish(abandoned.id), approval)).status,
          409,
        );
        assert.equal(Date.now(), at(8));
      } finally {
        intercept.mock.restore();
      }
      set(at(8));
      assert.equal((await ok(path(abandoned.id))).review.previewToken, null);
      assert.equal(
        (await request(publish(abandoned.id), approval)).status,
        409,
      );
      const old = await slot(6);
      await ok(publish(old.report_id), await confirm(old.report_id));
      const replacement = (await ok(path((await slot(1)).report_id))).review
        .latestId;
      await ok(publish(replacement), await confirm(replacement));
      const restored = (await ok("reports/" + replacement)).report.data;
      assert.equal(restored.stats.rate, 33.3);
      assert.equal(restored.meetingFocus.risks[1].text, "人工复核重点");
      assert.equal(restored.entries[0].analysis.summary, "人工校对进展");
      assert.equal((await ok(releases)).currentReportId, revised.id);
      assert.equal((await ok(releases)).latestClosed.cutoffDate, cutoff(8));
      assert.deepEqual(await dailyPointer(), before);
    },
  );
  await t.test(
    "S08 W10 / W11 / W17 / W18 · 主动更新仅在复核后替换正式版",
    async () => {
      const update = (id: string) => path(id) + "/update";
      const begin = async (id: string) => ({
        ...(await proof(id)),
        requestId: randomUUID(),
      });
      const startUpdate = async (id: string) =>
        (await ok(update(id), await begin(id))).jobId;
      const job = (id: string) => ok("admin/jobs/" + id);
      const execute = async (
        id: string,
        logs: RecordRow[],
        mode = "ok",
        krs?: RecordRow[],
      ) => {
        const work = await worker(
          async () => ["failed", "succeeded"].includes((await job(id)).status),
          logs,
          mode,
          krs,
        );
        const result = await job(id);
        if (mode === "ok")
          assert.equal(result.status, "succeeded", result.error);
        return { ...work, ...result };
      };
      const member = async (id: string) =>
        (
          await (
            await request("reports/" + id, undefined, tokens.member)
          ).json()
        ).report;
      const original = [
        log("s8-a", at(7), "A", "初稿"),
        log("s8-b", at(8) - 1, "B", "无需重新分析"),
        log("s8-c", at(8), "C", "下一期的正文"),
        log("s8-old", at(7) - 1, "A", "上期的正文"),
      ];
      await worker(done(8), original);
      const frozen = await slot(8);
      const day = await dailyPointer();
      const baseline = await edit(frozen.report_id, {
        entries: [
          {
            krId: "A",
            summary: "保留人工摘要",
            signals: { delay: "保留人工信号" },
          },
        ],
        meetingFocus: { risks: ["保留人工重点"] },
      });
      const req = await begin(baseline.id);
      assert.equal(
        (await request(update(baseline.id), req, tokens.member)).status,
        403,
      );
      assert.equal(
        (await request(update(dailyId), await begin(dailyId))).status,
        409,
      );
      assert.equal(
        (await request(update(saved), await begin(saved))).status,
        409,
      );
      assert.equal(
        (
          await request(update(saved), {
            baseId: saved,
            previewToken: previewEarly.previewToken,
            requestId: randomUUID(),
          })
        ).status,
        409,
      );
      const duplicate = await Promise.all(
        [1, 2].map(() => ok(update(baseline.id), req)),
      );
      assert.equal(duplicate[0].jobId, duplicate[1].jobId);
      assert.equal(
        (await request(update(baseline.id), await begin(baseline.id))).status,
        409,
      );
      const supplement = log("s8-supplement", at(7) + hour, "A", "待核实");
      supplement.fields.date = at(6);
      const same = await execute(duplicate[0].jobId, [
        ...original.reverse(),
        supplement,
      ]);
      assert.equal(same.records.length, 4);
      assert.deepEqual(same.calls, []);
      assert.equal(same.output.unchanged, true);
      assert.equal(same.output.reportId, baseline.id);
      assert.deepEqual(await ok(update(baseline.id), req), duplicate[0]);
      assert.equal(
        (
          await request(update(baseline.id), {
            ...req,
            previewToken: "过期预览",
          })
        ).status,
        409,
      );
      assert.equal((await ok(path(baseline.id))).review.latestId, baseline.id);
      const changed = original.map((l) =>
        l.record_id === "s8-a" ? log("s8-a", at(7), "A", "只改正文") : l,
      );
      const draft = await execute(await startUpdate(baseline.id), [
        ...changed,
        supplement,
      ]);
      assert.deepEqual(
        draft.calls.map((c: Call) => c.input.data.map((r) => r.kr.id)),
        [["A"], ["A"]],
      );
      assert.doesNotMatch(
        JSON.stringify(draft.calls),
        /待核实|人工|无需重新分析|下一期|上期的正文/,
      );
      const draftId = draft.output.reportId;
      const preview = await ok(path(draftId));
      assert.equal(preview.review.originalId, frozen.report_id);
      assert.equal(preview.review.status, "pending");
      assert.equal(preview.review.update.snapshotId, draft.output.snapshotId);
      assert.equal(preview.review.update.suggestions.entries[0].krId, "A");
      assert.equal(
        preview.review.update.suggestions.meetingFocus.risks[0].text,
        "核对交付",
      );
      assert.equal(preview.data.entries[0].analysis.summary, "保留人工摘要");
      assert.equal(
        preview.data.entries[0].analysis.signals.delay,
        "保留人工信号",
      );
      assert.deepEqual(preview.data.entries[1], baseline.data.entries[1]);
      assert.equal(preview.data.entries[0].logs[0].body, "只改正文");
      assert.equal(preview.data.meetingFocus.risks[0].text, "保留人工重点");
      assert.equal(
        (
          await request(update(baseline.id), {
            ...req,
            requestId: randomUUID(),
          })
        ).status,
        409,
      );
      assert.equal((await request("reports/" + draftId)).status, 404);
      await ok(publish(draftId), await confirm(draftId));
      const firstRelease = await member(draftId);
      assert.doesNotMatch(
        JSON.stringify(firstRelease),
        /suggestions|核对交付|updateJobId/,
      );
      assert.equal((await ok(releases)).currentReportId, draftId);
      const revised = await edit(draftId, {
        entries: [{ krId: "A", signals: { risk: "第二次复核" } }],
      });
      const more = [...changed, log("s8-new", at(7) + hour, "A", "补充说明")];
      const failure = await execute(
        await startUpdate(revised.id),
        more,
        "offline",
      );
      assert.equal(failure.status, "failed");
      assert.deepEqual(failure.calls, []);
      assert.equal((await ok(path(revised.id))).review.latestId, revised.id);
      const retry = { sourceKey: key, jobId: failure.id };
      assert.equal(
        (await request("admin/jobs/" + failure.id + "/retry", {})).status,
        409,
      );
      await ok(tasks + "/retry", retry);
      const failedAI = await execute(failure.id, more, "fail");
      assert.equal(failedAI.status, "failed");
      assert.equal(failedAI.records.length, 4);
      assert.equal((await ok(path(revised.id))).review.latestId, revised.id);
      await bind("改用其他模型");
      const attempts = await Promise.all(
        [1, 2].map(() => request(tasks + "/retry", retry)),
      );
      assert.deepEqual(attempts.map((r) => r.status).sort(), [202, 409]);
      const restored = await execute(failure.id, [], "offline");
      assert.equal(restored.status, "succeeded", restored.error);
      assert.equal(restored.records.length, 0);
      assert.equal(restored.calls.length, 1);
      assert.equal(restored.calls[0].model, frozen.data.model);
      const next = await ok(path(restored.output.reportId));
      assert.equal(next.data.entries[0].analysis.signals.risk, "第二次复核");
      assert.equal(next.data.entries[0].analysis.summary, "保留人工摘要");
      assert.equal(next.data.entries[0].logs.length, 2);
      assert.equal(next.week_version_id, frozen.week_version_id);
      assert.deepEqual(next.data.stats, frozen.data.stats);
      assert.equal((await ok(releases)).currentReportId, draftId);
      assert.deepEqual(await member(draftId), firstRelease);
      await ok(releases, await pointer(saved));
      assert.equal(
        (
          await request(update(saved), {
            baseId: saved,
            previewToken: previewEarly.previewToken,
            requestId: randomUUID(),
          })
        ).status,
        409,
      );
      assert.equal((await ok(releases)).currentReportId, saved);
      await ok(publish(next.id), await confirm(next.id));
      assert.equal((await ok(releases)).currentReportId, next.id);
      assert.deepEqual(await member(draftId), firstRelease);
      const relinked = [
        log("s8-a", at(7), "C", "已改关联"),
        log("s8-new", at(7) + hour, "A", ""),
      ];
      const moved = await execute(await startUpdate(next.id), relinked);
      assert.deepEqual(
        moved.calls.map((c: Call) => c.input.data.map((r) => r.kr.id)),
        [["C"], ["C"]],
      );
      const corrected = await ok(path(moved.output.reportId));
      assert.deepEqual(corrected.data.stats, frozen.data.stats);
      assert.deepEqual(corrected.data.owners, frozen.data.owners);
      assert.deepEqual(corrected.data.missing, frozen.data.missing);
      assert.deepEqual(
        corrected.data.entries.map((e: { node: { id: string } }) => e.node.id),
        ["A", "C"],
      );
      assert.deepEqual(corrected.data.entries[0].analysis.evidenceIds, []);
      assert.equal(corrected.data.entries[0].analysis.summary, "保留人工摘要");
      assert.equal(corrected.data.meetingFocus.risks[0].text, "保留人工重点");
      assert.deepEqual(corrected.data.meetingFocus.risks[0].evidenceIds, []);
      await ok(publish(corrected.id), await confirm(corrected.id));
      const { queryPeriodDetails, queryWeekSource } =
        await import("../lib/week-query");
      const reference = (reportId: string) => ({
        reportId,
        cutoffDate: cutoff(8),
        weekVersionId: frozen.week_version_id,
      });
      const current = await transaction((c) =>
        queryWeekSource(c, reference(corrected.id)),
      );
      const prior = await transaction((c) =>
        queryWeekSource(c, reference(draftId)),
      );
      assert.ok(current && prior);
      assert.equal(prior.hasUpdate, true);
      assert.equal(current.hasUpdate, false);
      assert.deepEqual(current.week.stats, prior.week.stats);
      assert.equal(
        current.report.data.entries.find((e) => e.node.id === "C")?.logs[0]
          .body,
        "已改关联",
      );
      assert.equal(
        prior.report.data.entries.find((e) => e.node.id === "A")?.logs[0].body,
        "只改正文",
      );
      assert.doesNotMatch(
        JSON.stringify(prior),
        /suggestions|核对交付|updateJobId|s8-supplement/,
      );
      assert.doesNotMatch(
        JSON.stringify(current),
        /suggestions|updateJobId|s8-supplement/,
      );
      const missing = await transaction((c) =>
        queryPeriodDetails(c, {
          ...reference(corrected.id),
          kind: "missing",
          krId: "C",
        }),
      );
      assert.equal(missing?.total, 1);
      const hits = await transaction((c) =>
        queryPeriodDetails(c, {
          ...reference(corrected.id),
          kind: "logs",
          krId: "C",
        }),
      );
      assert.equal(hits?.total, 0);
      const { answerCalendarWeeks } = await import("../lib/chat-weekly");
      const content = await answerCalendarWeeks(
        "上周 KR C 的日志原文",
        new Date(),
      );
      assert.match(content!.content, /截止未填.*已改关联/s);
      assert.ok(
        content!.sources.some(
          (s) => s.section === "weekly" && s.krId === "C" && s.logId === "s8-a",
        ),
      );
      const archivedReply = await answerCalendarWeeks(
        "那期 KR C 的填写依据",
        new Date(),
        content!.weekContext,
      );
      assert.doesNotMatch(archivedReply!.content, /已改关联/);
      assert.ok(
        archivedReply!.sources.every(
          (s) => !s.section && s.reportId === corrected.id,
        ),
      );
      const missingReply = await answerCalendarWeeks("上周谁没填", new Date());
      assert.match(missingReply!.content, /结果 C/);
      assert.doesNotMatch(missingReply!.content, /已改关联/);
      for (const question of [
        "上周哪些 KR 填写了",
        "上周谁填了周日志",
        "上周已填的日志原文",
      ]) {
        const filled = await answerCalendarWeeks(question, new Date());
        assert.match(filled!.content, /截止已填.*结果 A/);
        assert.doesNotMatch(filled!.content, /结果 C|已改关联/);
      }
      const updated = await answerCalendarWeeks(
        "上周未填的 KR 的原文和摘要",
        new Date(),
      );
      assert.match(updated!.content, /截止未填.*结果 C.*已改关联/s);
      assert.doesNotMatch(updated!.content, /结果 A|保留人工摘要/);
      const repeated = await execute(await startUpdate(corrected.id), relinked);
      assert.equal(repeated.output.unchanged, true);
      assert.deepEqual(repeated.calls, []);
      const krs = (weeklySnapshot(1).raw as Record<string, RecordRow[]>)
        .keyResults;
      krs[2].fields.status = "已结束";
      const scope = await execute(
        await startUpdate(corrected.id),
        relinked,
        "ok",
        krs,
      );
      const narrowed = await ok(path(scope.output.reportId));
      assert.notEqual(narrowed.id, corrected.id);
      assert.deepEqual(narrowed.data.missing, frozen.data.missing);
      assert.deepEqual(
        narrowed.data.entries.map((e: { node: { id: string } }) => e.node.id),
        ["A"],
      );
      const staleJob = await startUpdate(narrowed.id);
      const manual = await edit(narrowed.id, {
        entries: [{ krId: "A", summary: "并发修订" }],
      });
      const rejected = await execute(staleJob, more, "stale");
      assert.equal(rejected.status, "failed");
      assert.deepEqual(rejected.records, []);
      assert.equal((await ok(path(narrowed.id))).review.latestId, manual.id);
      assert.deepEqual(await dailyPointer(), day);
      assert.deepEqual(await member(draftId), firstRelease);
      assert.equal(
        (
          await query("SELECT FROM okr_week_versions WHERE period_end=$1", [
            new Date(at(8)),
          ])
        ).length,
        1,
      );
      set(at(9));
      const none = krs.map((row) => ({
        ...row,
        fields: { ...row.fields, status: "已结束" },
      }));
      const shared = log("s9-shared", at(8), "A", "协同完成");
      shared.fields.krIds.push("C");
      await worker(done(9), [shared], "ok", none);
      const empty = await slot(9);
      assert.equal(empty.data.stats.total, 0);
      const expanded = await execute(
        await startUpdate(empty.report_id),
        [shared],
        "paired",
      );
      const enriched = await ok(path(expanded.output.reportId));
      assert.equal(enriched.page.week.rateLabel, "无应填");
      assert.equal(enriched.data.entries.length, 2);
      assert.deepEqual(enriched.data.missing, []);
      const added = [shared, log("s9-added", at(8) + hour, "A", "独立说明")];
      const sameText = await edit(enriched.id, {
        meetingFocus: { risks: ["核对A", "核对A"] },
      });
      const split = await execute(await startUpdate(sameText.id), added);
      assert.deepEqual(
        split.calls.map((c: Call) => c.input.data.map((r) => r.kr.id)),
        [["A"], ["A"]],
      );
      const concurrent = await ok(path(split.output.reportId));
      assert.deepEqual(
        concurrent.data.meetingFocus.risks.map(
          (r: { text: string; krIds: string[] }) => [r.krIds, r.text],
        ),
        [
          [["C"], "核对A"],
          [["A"], "核对交付"],
        ],
      );
      assert.deepEqual(concurrent.data.entries[1], enriched.data.entries[1]);
      for (const e of concurrent.data.entries)
        assert.deepEqual(e.logs[0].krIds, ["A", "C"]);
      await ok(publish(concurrent.id), await confirm(concurrent.id));
      const sameShared = await execute(await startUpdate(concurrent.id), added);
      assert.equal(sameShared.output.unchanged, true);
      const human = await edit(concurrent.id, {
        entries: [{ krId: "A", summary: "人工说明" }],
        meetingFocus: { risks: ["核对A", "人工重点"] },
      });
      const deleted = await execute(await startUpdate(human.id), []);
      const detached = await ok(path(deleted.output.reportId));
      assert.deepEqual(detached.data.entries[0].logs, []);
      assert.equal(detached.data.entries[0].analysis.summary, "人工说明");
      assert.deepEqual(
        detached.data.meetingFocus.risks,
        ["核对A", "人工重点"].map((text) => ({
          manual: true,
          krIds: [],
          evidenceIds: [],
          text,
        })),
      );
      await ok(publish(detached.id), await confirm(detached.id));
      set(at(10));
      await worker(done(10), [
        {
          record_id: "s10",
          fields: { date: at(9), krIds: ["A"], body: "缺少创建时间" },
        },
      ]);
      const gap = await slot(10);
      assert.equal(gap.data.stats, null);
      const noRecount = await execute(await startUpdate(gap.report_id), [
        log("s10", at(9), "A", "新证据"),
      ]);
      assert.equal(noRecount.output.unchanged, true);
      assert.deepEqual(noRecount.calls, []);
      assert.equal((await ok(path(gap.report_id))).data.stats, null);
      assert.equal((await request(update(baseline.id), req)).status, 409);
      assert.equal(
        (await request(tasks + "/retry", { sourceKey: key, jobId: staleJob }))
          .status,
        409,
      );
      const history = (await ok(tasks)).history.filter(
        (h: { action: string; after: { jobId: string } }) =>
          h.action === "task-update" && h.after.jobId === req.requestId,
      );
      assert.equal(history.length, 1);
      assert.equal(history[0].actorId, actor);
      assert.equal(history[0].before.baseId, baseline.id);
    },
  );
});
