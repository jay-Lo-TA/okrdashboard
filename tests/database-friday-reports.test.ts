import { syntheticQueries } from "./chat-queries";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { normalize, sourceKey, type RecordRow } from "../lib/feishu";
import { applyMigrations } from "../lib/migrations";
import { writeSnapshot } from "../lib/okr-snapshot";
import { correctWeek, readWeek } from "../lib/okr-week";
import { digest } from "../lib/security";
import type { Report } from "../lib/types";
import {
  expectedCoverage,
  fridayPeriods,
  weeklySnapshot,
  weeklySource,
} from "./database-fixtures";
import { snapshot } from "./fixtures";

const friday = (i: number) =>
  new Date(Date.parse(fridayPeriods.first.end) + 604800000 * i);
const schedule = "admin/friday-schedule";
const settings = "admin/friday-report-settings";
type Call = {
  model: string;
  system: string;
  input: {
    phase: string;
    period: { start: string; end: string };
    statistics: Report["stats"];
    logs: { recordId: string }[];
    data: { kr: { id: string }; logs: { recordId: string }[] }[];
  };
};

test("D08 · 周五留档后独立出稿，按原证据和原配置恢复", async (t) => {
  const db = await PGlite.create();
  await db.transaction(applyMigrations);
  const server = new PGLiteSocketServer({ db, port: 0, maxConnections: 20 });
  await server.start();
  const origin = "http://localhost:3000";
  process.env.OKR_PGLITE = "1";
  process.env.DATABASE_URL = `postgres://postgres:postgres@${server.getServerConn()}/postgres`;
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
  const { dispatchFridayReport, loadFridayReport } =
    await import("../lib/friday-reports");
  const { queryPublished } = await import("../lib/chat-data");
  const tokens = { admin: randomUUID(), member: randomUUID() };
  for (const [role, token] of Object.entries(tokens)) {
    const id = randomUUID();
    await query(
      "INSERT INTO admins(id,username,role,password_hash) VALUES ($1,$2,$2,'unused')",
      [id, role],
    );
    await query("INSERT INTO sessions VALUES ($1,$2,'infinity')", [
      digest(token),
      id,
    ]);
  }
  const request = (path: string, body?: unknown, token = tokens.admin) =>
    handle(
      new Request(origin + "/api/" + path, {
        method: body ? "POST" : "GET",
        headers: { origin, cookie: "okr_session=" + token },
        body: body ? JSON.stringify(body) : undefined,
      }),
      path.split("/"),
    );
  const post = async (path: string, body: object) => {
    const response = await request(path, body);
    const data = await response.json();
    assert.ok(response.ok, JSON.stringify(data));
    return data;
  };
  const state = async () => (await request(schedule)).json();
  const slot = async (i: number) =>
    (
      await query("SELECT * FROM sync_runs WHERE scheduled_at=$1", [friday(i)])
    )[0];
  const draft = async (week: string) =>
    (
      await query(
        `SELECT d.*,j.input,j.status,j.error,j.output,r.id AS report_id,r.data
       FROM friday_drafts d LEFT JOIN jobs j ON j.id=d.job_id
       LEFT JOIN reports r ON r.job_id=d.job_id WHERE d.week_version_id=$1`,
        [week],
      )
    )[0];
  const generate = (run: string, version: string) =>
    request(schedule + "/" + run + "/generate", { weekVersionId: version });
  const worker = async (
    i: number,
    response = "ok",
    mode = "ok",
    version?: string,
  ) => {
    const at = friday(i);
    t.mock.timers.setTime(+at);
    const calls: Call[] = [],
      records: string[] = [];
    const child = fork("tests/friday-worker.ts", [], {
      execArgv: ["--import", "tsx"],
      env: {
        ...process.env,
        TZ: "America/Los_Angeles",
        OKR_TEST_SYNC_NOW: at.toISOString(),
        OKR_TEST_SYNC_MODE: mode,
        OKR_TEST_DRAFT_MODE: response,
      },
    });
    child.on("message", (call: string | Call) => {
      if (typeof call !== "string") calls.push(call);
      else if (call.endsWith("/records")) records.push(call);
    });
    const exited = once(child, "exit");
    try {
      for (let n = 0; n < 250; n++) {
        const id = version || (await slot(i))?.week_version_id;
        if (id) {
          const row = await draft(id);
          if (
            response === "stop"
              ? child.exitCode === 4
              : mode === "date-only" ||
                (response === "unbound"
                  ? !!row && !row.job_id
                  : ["failed", "succeeded"].includes(row?.status))
          )
            return { row, calls, records };
        }
        if (child.exitCode !== null) break;
        await wait(40);
      }
      assert.fail("周五报告 worker 未完成");
    } finally {
      child.kill("SIGTERM");
      await exited;
    }
  };
  t.mock.timers.enable({ apis: ["Date"], now: +friday(0) - 1000 });
  const source = structuredClone(weeklySource);
  source.tables.logs.fields.filledAt = {
    id: "filledAt",
    type: 5,
    verifiedFirstFill: true,
  };
  const configId = (
    await post("admin/data-source", { ...source, secret: "test" })
  ).id;
  const key = sourceKey(source, "test");
  const activate = async () => {
    const id = randomUUID();
    await transaction(async (tx) => {
      await writeSnapshot(tx, id, { ...snapshot(), sourceKey: key }, configId);
      await tx.query("UPDATE app_state SET snapshot_id=$1", [id]);
    });
    return id;
  };
  await activate();
  await post(schedule, { enabled: true, configId });
  const model = async (name: string) =>
    (
      await post("admin/models", {
        name,
        model: name,
        apiKey: "test-only",
        baseUrl: "https://weekly.invalid/v1",
      })
    ).id;
  const modelId = await model("指定周报模型");
  const workflowId = (
    await post("admin/system-instruction", { systemPrompt: "原始周报指令" })
  ).id;
  const binding = { modelId, workflowId };
  await post("admin/models/default-chat", { id: await model("首页模型") });
  await t.test("无周报绑定保留周版本，不猜测模型，不泄露密钥", async () => {
    const capture = await worker(0, "unbound", "slow");
    assert.equal(capture.records.length, 4);
    assert.equal(capture.calls.length, 0);
    assert.deepEqual(
      await query("SELECT id FROM jobs WHERE kind='report'"),
      [],
    );
    const first = await slot(0);
    assert.equal((await generate(first.id, first.week_version_id)).status, 409);
    assert.equal((await request(settings, binding, tokens.member)).status, 403);
    for (const invalid of [
      { ...binding, modelId: randomUUID() },
      { ...binding, workflowId: modelId },
    ]) {
      const res = await request(settings, invalid);
      assert.equal(res.status, 400);
      assert.match(await res.text(), /模型|指令/);
    }
    await post(settings, binding);
    const info = await state();
    assert.equal(info.reportSettings.modelId, modelId);
    assert.equal(info.reportSettings.workflowId, workflowId);
    assert.doesNotMatch(
      JSON.stringify(info),
      /test-only|encryptedKey|原始周报指令/,
    );
    const jobs = await Promise.all([
      dispatchFridayReport(),
      dispatchFridayReport(),
    ]);
    assert.equal(jobs.filter(Boolean).length, 1);
    const row = await draft(first.week_version_id);
    assert.equal(row.input.start, fridayPeriods.first.start);
    assert.equal(row.input.end, fridayPeriods.first.end);
    assert.equal(row.input.syncRunId, first.id);
    assert.equal(row.input.snapshotId, first.snapshot_id);
    assert.equal(row.input.weekVersionId, first.week_version_id);
    assert.deepEqual(row.input.statuses, ["进行中"]);
    assert.equal(row.input.modelId, modelId);
    assert.equal(row.input.workflowId, workflowId);
  });
  await t.test(
    "固定配置失效或伪造任务区间时阻止调用，保留待处理任务",
    async () => {
      const first = await slot(0);
      const row = await draft(first.week_version_id);
      for (const [id, reason] of [
        [modelId, /模型/],
        [workflowId, /指令/],
      ] as const) {
        const [saved] = await query(
          "SELECT data FROM configurations WHERE id=$1",
          [id],
        );
        await query("UPDATE configurations SET data='{}' WHERE id=$1", [id]);
        try {
          await assert.rejects(loadFridayReport(row.job_id, row.input), reason);
        } finally {
          await query("UPDATE configurations SET data=$2 WHERE id=$1", [
            id,
            saved.data,
          ]);
        }
      }
      await assert.rejects(
        loadFridayReport(row.job_id, {
          ...row.input,
          end: fridayPeriods.second.end,
        }),
        /不一致/,
      );
      assert.equal((await draft(first.week_version_id)).status, "queued");
    },
  );
  await t.test(
    "错误 KR 与会议证据均拦截，进程中止后只恢复未完成批次",
    async () => {
      const first = await slot(0);
      const week = first.week_version_id;
      const original = await draft(week);
      const replacement = await activate();
      const newer = {
        modelId: await model("新版模型"),
        workflowId: (
          await post("admin/system-instruction", {
            baseId: workflowId,
            systemPrompt: "新版指令",
          })
        ).id,
      };
      await post(settings, newer);
      const invalid = await worker(0, "invalid-kr", "offline");
      assert.equal(invalid.row.status, "failed");
      assert.match(invalid.row.error, /证据/);
      assert.equal(invalid.records.length, 0);
      assert.equal(invalid.row.report_id, null);
      assert.ok(invalid.calls.length > 1);
      assert.ok(
        invalid.calls.every(
          ({ input, model, system }) =>
            input.phase === "krAnalysis" &&
            model === "指定周报模型" &&
            system.includes("原始周报指令"),
        ),
      );
      for (const call of invalid.calls) {
        assert.equal(call.input.period.start, fridayPeriods.first.start);
        assert.equal(call.input.period.end, fridayPeriods.first.end);
        assert.doesNotMatch(
          JSON.stringify(call.input),
          /七点后开始复测|上期完成|已结项|共享 KR/,
        );
      }
      assert.deepEqual(
        invalid.calls[0].input.data.map((r) => [
          r.kr.id,
          r.logs.map((l) => l.recordId),
        ]),
        [
          ["A", ["start", "sunday", "shared"]],
          ["B", ["shared"]],
        ],
      );
      const retries = await Promise.all([
        generate(first.id, week),
        generate(first.id, week),
      ]);
      assert.deepEqual(retries.map((r) => r.status).sort(), [202, 409]);
      const focus = await worker(0, "invalid-focus", "offline");
      assert.equal(focus.row.status, "failed");
      assert.match(focus.row.error, /重点/);
      assert.equal(focus.row.report_id, null);
      assert.ok(focus.calls.some((c) => c.input.phase === "focusRepair"));
      await post("admin/jobs/" + original.job_id + "/retry", {});
      const interrupted = await worker(0, "stop", "offline");
      assert.equal(interrupted.row.status, "running");
      assert.equal(interrupted.calls.length, 1);
      await query(
        "UPDATE jobs SET heartbeat_at=now()-interval '3 minutes' WHERE id=$1",
        [original.job_id],
      );
      const resumed = await worker(0, "ok", "offline");
      assert.equal(resumed.records.length, 0);
      assert.equal(resumed.calls.length, 1);
      const call = resumed.calls[0];
      assert.equal(call.input.phase, "meetingFocus");
      assert.deepEqual(call.input.statistics, expectedCoverage.first.stats);
      assert.deepEqual(
        call.input.logs.map((l) => l.recordId),
        expectedCoverage.first.logs,
      );
      assert.equal(call.model, "指定周报模型");
      assert.equal(resumed.row.status, "succeeded", resumed.row.error);
      assert.equal(resumed.row.job_id, original.job_id);
      const report: Report = resumed.row.data;
      assert.deepEqual(report.run, original.input);
      assert.deepEqual(report.stats, expectedCoverage.first.stats);
      assert.equal(report.snapshotId, first.snapshot_id);
      assert.equal(report.instructionVersion, 1);
      assert.equal(report.missing[0].id, "C");
      assert.equal(report.entries[0].logs[2].author, "协助人");
      assert.equal(report.entries[0].logs[2].body, "联合验证仍需测试环境");
      assert.deepEqual(report.entries[0].analysis.evidenceIds, [
        "start",
        "sunday",
        "shared",
      ]);
      assert.deepEqual(Object.keys(report.entries[0].analysis.signals).sort(), [
        "conflict",
        "delay",
        "resources",
        "risk",
      ]);
      assert.deepEqual(report.meetingFocus?.risks[0].evidenceIds, ["start"]);
      assert.equal(
        (await query("SELECT snapshot_id FROM app_state"))[0].snapshot_id,
        replacement,
      );
      assert.equal(await dispatchFridayReport(), null);
      assert.equal((await generate(first.id, week)).status, 409);
      assert.equal(
        (await request("admin/jobs/" + original.job_id + "/retry", {})).status,
        409,
      );
      assert.equal(
        (await state()).runs[0].drafts[0].report_id,
        resumed.row.report_id,
      );
    },
  );
  await t.test(
    "三周三份常规稿，起点和周末按填写时间进入，空分母和空分子均不请求模型",
    async () => {
      for (const [i, expected] of [
        expectedCoverage.second,
        expectedCoverage.empty,
        expectedCoverage.none,
      ].entries()) {
        const result = await worker(i + 1, "ok", i === 2 ? "no-due" : "ok");
        assert.equal(result.records.length, 4);
        assert.equal(result.row.status, "succeeded", result.row.error);
        assert.deepEqual(result.row.data.stats, expected.stats);
        if (i === 0) {
          assert.equal(result.calls[0].model, "新版模型");
          assert.ok(result.calls[0].system.includes("新版指令"));
          assert.deepEqual(
            result.calls
              .at(-1)
              ?.input.logs.map((l) => l.recordId)
              .sort(),
            [...expected.logs].sort(),
          );
          assert.match(JSON.stringify(result.calls[0].input), /2026-12-09/);
        } else {
          assert.deepEqual(result.calls, []);
          assert.deepEqual(result.row.data.entries, []);
          assert.deepEqual(result.row.data.meetingFocus.risks, []);
        }
        assert.equal((await query("SELECT id FROM reports")).length, i + 2);
      }
      const missing = await worker(4, "ok", "date-only");
      assert.equal(missing.row, undefined);
      assert.deepEqual(missing.calls, []);
      const gap = await slot(4);
      assert.equal((await generate(gap.id, gap.week_version_id)).status, 409);
    },
  );
  await t.test(
    "明确选择同一采集的漏采更正版，保留旧稿与补充证据来源",
    async () => {
      const first = await slot(0);
      const raw: Record<string, RecordRow[]> = {
        ...(weeklySnapshot(1).raw as Record<string, RecordRow[]>),
        logs: [
          {
            record_id: "omitted",
            fields: {
              date: "2026-11-01",
              filledAt: "2026-12-11T06:58:00+08:00",
              krIds: ["C"],
              body: "此前漏采的正文",
            },
          },
        ],
      };
      const data = normalize(source, raw, {});
      data.sourceKey = key;
      data.graph.snapshot.readStartedAt = data.extractedAt =
        "2026-12-11T06:59:00+08:00";
      const proof = randomUUID();
      const correction = await transaction(async (tx) => {
        await writeSnapshot(tx, proof, data);
        return correctWeek(tx, {
          versionId: first.week_version_id,
          evidenceSnapshotId: proof,
        });
      });
      assert.equal(correction.kind, "correction");
      assert.equal(await dispatchFridayReport(), null);
      assert.equal(
        (await generate((await slot(1)).id, correction.id)).status,
        409,
      );
      assert.equal(
        (
          await request(
            schedule + "/" + first.id + "/generate",
            { weekVersionId: correction.id },
            tokens.member,
          )
        ).status,
        403,
      );
      assert.equal((await state()).runs.at(-1).drafts.length, 2);
      const responses = await Promise.all([
        generate(first.id, correction.id),
        generate(first.id, correction.id),
      ]);
      assert.deepEqual(responses.map((r) => r.status).sort(), [202, 409]);
      await query(
        "ALTER TABLE jobs ADD CONSTRAINT fail_final_write CHECK (kind <> 'report' OR status <> 'succeeded') NOT VALID",
      );
      const failed = await worker(4, "ok", "offline", correction.id);
      assert.equal(failed.row.status, "failed");
      assert.match(failed.row.error, /fail_final_write/);
      assert.equal(failed.row.report_id, null);
      assert.equal(failed.calls.length, 2);
      await query("ALTER TABLE jobs DROP CONSTRAINT fail_final_write");
      assert.equal((await generate(first.id, correction.id)).status, 202);
      const result = await worker(4, "ok", "offline", correction.id);
      assert.deepEqual(result.calls, []);
      assert.equal(result.records.length, 0);
      assert.equal(result.row.status, "succeeded", result.row.error);
      assert.equal(result.row.data.stats.filled, 3);
      assert.equal(result.row.data.entries[2].logs[0].snapshotId, proof);
      assert.equal(
        result.row.data.entries[0].logs[0].snapshotId,
        first.snapshot_id,
      );
      assert.equal((await draft(first.week_version_id)).data.stats.filled, 2);
      assert.deepEqual(
        result.row.data.stats,
        (await transaction((tx) => readWeek(tx, correction.id))).stats,
      );
      await assert.rejects(
        query("UPDATE reports SET week_version_id=$1 WHERE id=$2", [
          first.week_version_id,
          result.row.report_id,
        ]),
        { code: "23503" },
      );
      await assert.rejects(
        query(
          "UPDATE friday_drafts SET sync_run_id=$1 WHERE week_version_id=$2",
          [(await slot(1)).id, correction.id],
        ),
        { code: "23503" },
      );
    },
  );
  await t.test(
    "未复核周报不能旧接口发布，成员看板、当前报告和首页 AI 均不可读",
    async () => {
      const { report_id } = await draft((await slot(0)).week_version_id);
      assert.equal(
        (await request("admin/reports/" + report_id + "/publish", {})).status,
        409,
      );
      assert.equal(
        (await request("admin/reports/" + report_id, undefined, tokens.member))
          .status,
        403,
      );
      for (const path of ["dashboard", "reports/current"]) {
        const data = await (
          await request(path, undefined, tokens.member)
        ).text();
        assert.doesNotMatch(
          data,
          /此前漏采的正文|联合验证仍需测试环境|weekVersionId/,
        );
      }
      assert.deepEqual(await queryPublished({ kind: "stats" }), {
        status: "no-report",
      });
      assert.deepEqual(await query("SELECT * FROM publications"), []);
      assert.deepEqual(await query("SELECT report_id FROM app_state"), [
        { report_id: null },
      ]);
    },
  );
});
