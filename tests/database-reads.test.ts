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
import { backfillReports } from "../lib/report-backfill";
import { writeSnapshot } from "../lib/okr-snapshot";
import { archiveWeek, correctWeek } from "../lib/okr-week";
import { digest, encrypt } from "../lib/security";
import { defaultSystemInstruction } from "../lib/system-instruction";
import type { Report } from "../lib/types";
import {
  expectedCoverage,
  fridayPeriods,
  weeklySnapshot,
  weeklySource,
} from "./database-fixtures";
import { modelResponse, run, snapshot } from "./fixtures";

test("D12 · 后台以指定快照和周版本为准，试跑、恢复与预览均不发布", async (t) => {
  const db = await PGlite.create();
  await db.transaction(applyMigrations);
  const server = new PGLiteSocketServer({ db, port: 0, maxConnections: 20 });
  await server.start();
  const origin = (process.env.APP_ORIGIN = "http://localhost:3000");
  process.env.OKR_PGLITE = "1";
  process.env.APP_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  process.env.DATABASE_URL = `postgres://postgres:postgres@${server.getServerConn()}/postgres`;
  const { pool, query, transaction } = await import("../lib/db");
  t.after(async () => {
    await pool.end();
    await server.stop();
    await db.close();
  });
  const { handle } = await import("../lib/api");
  const admin = randomUUID(),
    other = randomUUID(),
    member = randomUUID();
  for (const id of [admin, other, member]) {
    await query(
      "INSERT INTO admins(id,username,role,password_hash) VALUES($1,$2,$3,'unused')",
      [id, id, id === member ? "member" : "admin"],
    );
    await query("INSERT INTO sessions VALUES ($1,$2,'infinity')", [
      digest(id),
      id,
    ]);
  }
  const request = (path: string, body?: object, user: string = admin) =>
    handle(
      new Request(origin + "/api/admin/" + path, {
        method: body ? "POST" : "GET",
        headers: { origin, cookie: "okr_session=" + user },
        body: body && JSON.stringify(body),
      }),
      ["admin", ...path.split("/")],
    );
  const ok = async (path: string, body?: object) => {
    const response = await request(path, body);
    const data = await response.json();
    assert.ok(response.ok, JSON.stringify(data));
    return data;
  };
  const source = structuredClone(weeklySource);
  source.tables.logs.fields.filledAt = {
    id: "filledAt",
    type: 5,
    verifiedFirstFill: true,
  };
  const key = sourceKey(source, "test");
  const model = {
    name: "演练",
    model: "demo",
    baseUrl: "https://weekly.invalid/v1",
    encryptedKey: encrypt("test-only"),
  };
  await query(
    `INSERT INTO configurations(id,kind,name,version,data)
    VALUES ($1,'model','模拟',1,$2),($3,'workflow','模拟',1,$4)`,
    [run.modelId, model, run.workflowId, defaultSystemInstruction],
  );
  const { first } = fridayPeriods;
  const capture = async (logs?: RecordRow[], at = first.readEnd) => {
    const raw = weeklySnapshot(1).raw as Record<string, RecordRow[]>;
    for (const row of raw.logs) row.fields.filledAt = row.fields.date;
    raw.logs.find((l) => l.record_id === "shared")!.fields.krIds = [
      "A",
      "B",
      "X",
    ];
    const [a, b, c, x] = raw.keyResults;
    c.fields.owner = [{ id: "ou_external", name: "同名" }];
    raw.keyResults = [a, c, b, x];
    if (logs) raw.logs = logs;
    else
      raw.logs.push({
        record_id: "late",
        fields: {
          krIds: ["C"],
          date: "2026-12-07",
          filledAt: "2026-12-11T07:01:00+08:00",
          body: "截止后补填",
        },
      });
    const data = normalize(source, raw, {});
    data.sourceKey = key;
    data.extractedAt = data.graph.snapshot.extractedAt = at;
    data.graph.snapshot.readStartedAt = logs ? at : first.end;
    const id = randomUUID();
    await transaction((c) => writeSnapshot(c, id, data));
    return id;
  };
  const snapshotId = await capture(
    undefined,
    "2026-12-11T07:05:00.123456+08:00",
  );
  const archive = (id?: string, cutoffDate = "2026-12-11") =>
    transaction((c) =>
      archiveWeek(
        c,
        { sourceKey: key, snapshotId: id, cutoffDate },
        new Date(fridayPeriods.second.readEnd),
      ),
    );
  const week = await archive(snapshotId);
  assert.deepEqual(week.stats, expectedCoverage.first.stats);
  const current = randomUUID();
  await transaction((c) => writeSnapshot(c, current, snapshot()));
  await query("UPDATE app_state SET snapshot_id=$1", [current]);
  const dates = {
    snapshotId,
    period: { start: "2026-12-05", end: "2026-12-11" },
  };
  const fixed = { weekVersionId: week.id };
  const coverage = "instructions/coverage";
  const trial = {
    scope: "full",
    modelId: run.modelId,
    versionIds: [run.workflowId],
  };
  const day = { ...run, snapshotId, ...dates.period };
  const expected = { total: 3, filled: 3, missing: 0, rate: 100, logCount: 4 };
  let output: unknown;
  t.mock.method(globalThis, "fetch", async () => modelResponse(output));
  const interpret = (text: string) =>
    ok("instructions/interpret", { text, modelId: run.modelId });
  await t.test(
    "固定按日和周五证据，缺失、越权、混合参数都不得回退",
    async () => {
      const gap = await archive(undefined, "2026-12-18");
      assert.equal(
        (await request(coverage, { weekVersionId: gap.id })).status,
        409,
      );
      assert.equal(
        (await request(coverage, { snapshotId: randomUUID() })).status,
        404,
      );
      assert.equal(
        (await request(coverage, { weekVersionId: randomUUID() })).status,
        404,
      );
      for (const params of [
        { ...dates, ...fixed },
        { ...fixed, statuses: ["已结束"] },
      ])
        assert.equal((await request(coverage, params)).status, 400);
      for (const params of [
        { ...day, ...fixed },
        { ...fixed, statuses: ["已结束"] },
        { ...fixed, snapshotId: current },
        { ...fixed, stats: expected },
      ])
        assert.equal(
          (await request("trials", { ...trial, ...params })).status,
          400,
        );
      assert.equal(
        (await request("report-runs", { ...day, ...fixed })).status,
        400,
      );
      assert.equal(
        (
          await request("manual-runs", {
            ...day,
            mode: "report",
            requestId: randomUUID(),
            ...fixed,
          })
        ).status,
        400,
      );
      for (const [path, body] of [
        [coverage, fixed],
        ["trials", { ...trial, ...fixed }],
        ["trials/targets/" + snapshotId],
        ["snapshots"],
        ["reports"],
        ["instructions/interpret", { text: "发布", modelId: run.modelId }],
      ] as const)
        assert.equal((await request(path, body, member)).status, 403);
      assert.deepEqual(await query("SELECT id FROM jobs"), []);
    },
  );
  await t.test(
    "禁用原始列后仍可查快照、试算、目标、明确选期与复核候选",
    async (t) => {
      await query("ALTER TABLE snapshots RENAME COLUMN data TO archived_data");
      await query("ALTER TABLE reports RENAME COLUMN data TO archived_data");
      t.after(async () => {
        await query(
          "ALTER TABLE snapshots RENAME COLUMN archived_data TO data",
        );
        await query("ALTER TABLE reports RENAME COLUMN archived_data TO data");
      });
      const snapshots = await ok("snapshots");
      assert.equal(
        snapshots.find((s: { id: string }) => s.id === snapshotId).weeks[0].id,
        week.id,
      );
      assert.equal((await ok("trials/targets/" + snapshotId)).krs.length, 4);
      const daily = (await ok(coverage, dates)).data;
      assert.equal(daily.snapshotId, snapshotId);
      assert.deepEqual(daily.stats, expected);
      assert.equal((await ok(coverage, {})).data.snapshotId, current);
      const saved = (await ok(coverage, fixed)).data;
      assert.deepEqual(saved.stats, week.stats);
      assert.equal(saved.start, first.start);
      assert.equal(saved.end, first.end);
      assert.equal(saved.snapshotId, snapshotId);
      assert.deepEqual(
        saved.missing.map((x: { title: string }) => x.title),
        ["结果 C"],
      );
      assert.deepEqual(await ok("reports"), []);
      output = { action: "coverage", cutoffDate: "2026-12-11" };
      assert.deepEqual(
        (await interpret("查周五留档 2026-12-11 填写率")).data,
        saved,
      );
      output = { action: "coverage", snapshotId, period: dates.period };
      assert.deepEqual(
        (await interpret("查快照 " + snapshotId + " 12月5日至11日填写率")).data,
        daily,
      );
      output = { action: "coverage", period: "last7days" };
      for (const line of [
        "查周版本 " + week.id + " 填写率",
        "查 2026-12-11 周五 07:00 留档填写率",
        "查周五 07:00 这一周的填写率",
        "查周五早上七点进度日志填写率",
        "查快照 " + snapshotId + " 填写率",
        "查 " + snapshotId + " 快照填写率",
      ])
        assert.equal((await interpret(line)).kind, "clarify", line);
      output = { action: "coverage", weekVersionId: week.id };
      assert.equal(
        (await interpret("查周五留档 " + current + " 填写率")).kind,
        "clarify",
      );
      assert.deepEqual(
        (await interpret("查周版本 " + week.id + " 填写率")).data,
        saved,
      );
      output = { action: "coverage", snapshotId: current };
      assert.equal(
        (await interpret("查快照 " + snapshotId + " 填写率")).kind,
        "clarify",
      );
      output = { action: "report", period: "last7days" };
      assert.equal((await interpret("帮我发布周报")).kind, "clarify");
      output = { action: "preview", scope: "published" };
      assert.equal((await interpret("读取已发布周报")).kind, "preview");
      output = { action: "preview", scope: "draft" };
      assert.deepEqual((await interpret("发布这份报告")).candidates, []);
    },
  );
  const worker = async (id: string) => {
    const child = fork("tests/friday-worker.ts", [], {
      execArgv: ["--import", "tsx"],
      env: {
        ...process.env,
        OKR_TEST_SYNC_NOW: first.readEnd,
        OKR_TEST_DRAFT_MODE: "ok",
      },
    });
    const calls: unknown[] = [];
    child.on("message", (call) => calls.push(call));
    const exited = once(child, "exit");
    try {
      for (let i = 0; i < 180; i++) {
        const [job] = await query("SELECT status,error FROM jobs WHERE id=$1", [
          id,
        ]);
        assert.notEqual(job.status, "failed", job.error);
        if (job.status === "succeeded") return calls;
        await wait(50);
      }
      assert.fail("worker 未完成");
    } finally {
      child.kill("SIGTERM");
      await exited;
    }
  };
  await t.test(
    "按日生成、周版试跑与证据定位，切换图后重试只恢复原版本",
    async (t) => {
      const evidenceSnapshotId = await capture(
        [
          {
            record_id: "omitted",
            fields: {
              date: "2026-12-01",
              filledAt: "2026-12-11T06:58:00+08:00",
              krIds: ["C"],
              body: "漏采证据",
            },
          },
        ],
        "2026-12-11T06:59:00+08:00",
      );
      const correction = await transaction((c) =>
        correctWeek(
          c,
          { versionId: week.id, evidenceSnapshotId },
          new Date(fridayPeriods.second.end),
        ),
      );
      const corrected = { weekVersionId: correction.id };
      assert.deepEqual(
        (await ok(coverage, corrected)).data.stats,
        correction.stats,
      );
      assert.deepEqual((await ok(coverage, fixed)).data.stats, week.stats);
      output = { action: "coverage", cutoffDate: "2026-12-11" };
      assert.equal(
        (
          await request("instructions/interpret", {
            modelId: run.modelId,
            text: "查周五留档 2026-12-11 填写率",
          })
        ).status,
        409,
      );
      const state = () =>
        query(
          "SELECT snapshot_id,report_id,report_epoch,(SELECT count(*) FROM publications) AS releases FROM app_state",
        );
      const before = await state();
      await query("ALTER TABLE snapshots RENAME COLUMN data TO archived_data");
      t.after(async () => {
        await query(
          "ALTER TABLE snapshots RENAME COLUMN archived_data TO data",
        );
      });
      const report = await ok("report-runs", day);
      const daily = await ok("trials", { ...day, ...trial });
      const full = await ok("trials", { ...trial, ...fixed });
      const single = await ok("trials", {
        ...trial,
        ...fixed,
        scope: "kr",
        target: "B",
      });
      const revised = await ok("trials", {
        ...trial,
        ...corrected,
        scope: "meeting",
      });
      const calls = await worker(revised.id);
      assert.equal(calls.length, 9);
      const [generated] = await query(
        "SELECT id,data FROM reports WHERE job_id=$1",
        [report.id],
      );
      assert.deepEqual(generated.data.stats, expected);
      assert.equal(generated.data.extractedAt, "2026-12-10T23:05:00.123456Z");
      assert.deepEqual(
        generated.data.entries.map((e: Report["entries"][number]) => e.node.id),
        ["A", "C", "B"],
      );
      assert.deepEqual(generated.data.entries[1].node.ownerIds, []);
      assert.deepEqual(
        generated.data.entries[0].logs.find(
          (l: { recordId: string }) => l.recordId === "shared",
        ).krIds,
        ["A", "B"],
      );
      assert.doesNotMatch(JSON.stringify(generated.data), /ou_external/);
      const result = async (id: string): Promise<Report> =>
        (await ok("trials/" + id)).results[0].report;
      assert.deepEqual(
        (await result(daily.id)).entries,
        generated.data.entries,
      );
      const weekly = await result(full.id);
      assert.deepEqual(weekly.stats, week.stats);
      assert.equal(weekly.run.start, first.start);
      assert.equal(weekly.run.weekVersionId, week.id);
      assert.deepEqual(
        weekly.entries[0].logs.map((l) => l.recordId),
        expectedCoverage.first.logs,
      );
      assert.deepEqual((await result(single.id)).entries[0].logs[0].krIds, [
        "B",
      ]);
      assert.deepEqual((await result(revised.id)).stats, correction.stats);
      const path = "trials/" + full.id;
      const preview = path + "/preview/0";
      assert.equal((await request(preview, undefined, member)).status, 403);
      assert.equal((await request(preview, undefined, other)).status, 404);
      const html = await (await request(preview)).text();
      assert.match(html, /07:00（不含）/);
      assert.match(html, /href="#evidence-0-0"/);
      assert.equal(
        html.match(/class="owner-jump" href="#report-kr-A"/g)?.length,
        2,
      );
      assert.ok(html.includes(week.id.slice(0, 8)));
      assert.ok(html.includes(snapshotId.slice(0, 8)));
      assert.doesNotMatch(
        html,
        /report-publish|截止后补填|七点后开始复测|漏采证据/,
      );
      await query(
        "UPDATE jobs SET status='interrupted',output=output #- '{results,0,report}' WHERE id=$1",
        [full.id],
      );
      assert.equal((await request(path + "/retry", {}, other)).status, 409);
      await ok(path + "/retry", {});
      assert.deepEqual(await worker(full.id), []);
      assert.deepEqual((await result(full.id)).entries, weekly.entries);
      assert.deepEqual(await state(), before);
      assert.deepEqual(
        (await ok("reports")).map((r: { id: string }) => r.id),
        [generated.id],
      );
      assert.equal(
        (await ok("reports/" + generated.id)).review.status,
        "pending",
      );
    },
  );
  await t.test(
    "按日新稿可对账，外部人员只显示名称，状态外关联不计，时间差一微秒或证据被改拒绝",
    async () => {
      const [record] = await query("SELECT id,data FROM reports");
      const client = await pool.connect();
      try {
        const check = async (report: string) => {
          let reason = "";
          await backfillReports(client, { mode: "check", report }, (entry) => {
            reason = entry.reason;
          });
          return reason;
        };
        assert.equal(await check(record.id), "unpublished");
        for (const [stamp, reason] of [
          ["2026-12-11T07:05:00.123456+08:00", "unpublished"],
          ["2026-12-10T23:05:00.123457Z", "invalid-capture"],
          ["2026-12-10T23:05:00.1234561Z", "invalid-capture"],
        ]) {
          const id = randomUUID();
          await client.query(
            "INSERT INTO reports(id,snapshot_id,data) VALUES($1,$2,$3)",
            [id, snapshotId, { ...record.data, extractedAt: stamp }],
          );
          assert.equal(await check(id), reason);
        }
        const forged = randomUUID();
        record.data.entries[0].logs[0].body = "错误证据";
        await client.query(
          "INSERT INTO reports(id,snapshot_id,data) VALUES($1,$2,$3)",
          [forged, snapshotId, record.data],
        );
        assert.equal(await check(forged), "evidence-mismatch");
      } finally {
        client.release();
      }
    },
  );
  await t.test(
    "未回填旧快照显式标注，按日沿用原值，不污染当前看板",
    async () => {
      const id = randomUUID();
      await query("INSERT INTO snapshots(id,data) VALUES ($1,$2)", [
        id,
        snapshot(),
      ]);
      const old = (
        await ok(coverage, {
          snapshotId: id,
          period: { start: run.start, end: run.end },
        })
      ).data;
      assert.equal(old.snapshotId, id);
      assert.equal(old.legacy, true);
      assert.equal(old.stats.filled, 2);
      assert.equal((await ok("trials/targets/" + id)).krs.length, 3);
      assert.equal((await ok(coverage, {})).data.snapshotId, current);
    },
  );
});
