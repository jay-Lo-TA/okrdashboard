import { syntheticQueries } from "./chat-queries";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { Client } from "pg";
import type { WeekSource } from "../lib/conversations";
import { normalize, sourceKey, type RecordRow } from "../lib/feishu";
import { applyMigrations } from "../lib/migrations";
import { writeSnapshot } from "../lib/okr-snapshot";
import { archiveWeek, correctWeek, readWeek } from "../lib/okr-week";
import { digest } from "../lib/security";
import { statistics } from "../lib/reports";
import type { Report, Snapshot } from "../lib/types";
import { weekSourcePath } from "../public/report-format.js";
import {
  expectedCoverage,
  fridayPeriods,
  logEvidence,
  timingExamples,
  weeklySnapshot,
  weeklySource,
} from "./database-fixtures";
import { modelInput, modelResponse, snapshot } from "./fixtures";

const socket = process.env.OKR_D17_PG_SOCKET;
const origin = "http://localhost:3000";
const day = 86400000;
const start = Date.parse("2026-12-05T00:00:00+08:00");
const expected = [
  expectedCoverage.first,
  expectedCoverage.second,
  expectedCoverage.empty,
];

async function isolatedDatabase(t: TestContext) {
  delete process.env.DATABASE_URL;
  delete process.env.OKR_PGLITE;
  delete process.env.PGOPTIONS;
  process.env.APP_ORIGIN = origin;
  process.env.APP_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  if (socket) {
    assert.ok(
      socket.startsWith("/") && process.env.PGPORT && process.env.PGUSER,
    );
    process.env.PGHOST = socket;
    const schema = "d17_" + randomBytes(10).toString("hex");
    const db = new Client();
    process.env.PGOPTIONS = "-c search_path=" + schema;
    const { pool, transaction } = await import("../lib/db");
    let created = false;
    await db.connect();
    t.after(async () => {
      try {
        await pool.end();
        if (created) await db.query("DROP SCHEMA " + schema + " CASCADE");
      } finally {
        await db.end();
      }
    });
    const version = (await db.query("SHOW server_version")).rows[0]
      .server_version;
    assert.match(version, /^18\./);
    t.diagnostic("PostgreSQL " + version);
    await db.query("CREATE SCHEMA " + schema);
    created = true;
    await transaction(async (c) => {
      assert.equal(
        (await c.query("SELECT current_schema()")).rows[0].current_schema,
        schema,
      );
      await applyMigrations({
        query: c.query.bind(c),
        exec: (sql) => c.query(sql),
      });
    });
  } else {
    const db = await PGlite.create();
    await db.transaction(applyMigrations);
    const server = new PGLiteSocketServer({ db, port: 0, maxConnections: 20 });
    await server.start();
    process.env.OKR_PGLITE = "1";
    process.env.DATABASE_URL =
      "postgres://postgres:postgres@" + server.getServerConn() + "/postgres";
    const { pool } = await import("../lib/db");
    t.after(async () => {
      await pool.end();
      await server.stop();
      await db.close();
    });
    t.diagnostic("PGlite · 不计入 PostgreSQL 性能结果");
  }
  syntheticQueries(t);
  return import("../lib/db");
}

test("D17 · 连续三周采集、复核和跨账号查证", async (t) => {
  const { query, transaction, pool } = await isolatedDatabase(t);
  if (socket)
    await t.test("PostgreSQL 18 · 12/52 期读取成本", async (t) => {
      const { compareReads } = await import("./database-query-cost");
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await compareReads(t, c);
      } finally {
        await c.query("ROLLBACK");
        c.release();
      }
    });
  const { handle } = await import("../lib/api");
  const { GET: dashboard } = await import("../app/dashboard/route");
  const { GET: preview } = await import("../app/preview/[id]/route");
  const source = structuredClone(weeklySource);
  source.tables.logs.fields.filledAt = {
    id: "filledAt",
    type: 5,
    verifiedFirstFill: true,
  };
  const key = sourceKey(source, "test");
  const admin = randomUUID(),
    a = randomUUID(),
    b = randomUUID(),
    disabled = randomUUID();
  const readers: string[] = [a, b, admin];
  const viewTime = Math.max(
    Date.now() + 3600000,
    Date.parse("2026-12-25T08:00:00+08:00"),
  );
  for (const id of [...readers, disabled]) {
    await query(
      "INSERT INTO admins(id,username,role,enabled,password_hash) VALUES ($1,$2,$3,$4,'unused')",
      [id, id, id === admin ? "admin" : "member", id !== disabled],
    );
    await query("INSERT INTO sessions VALUES ($1,$2,$3)", [
      digest(id),
      id,
      new Date(viewTime + 3600000),
    ]);
  }
  const request = (
    id: string,
    path: string,
    body?: object,
    method = body ? "POST" : "GET",
  ) => {
    const page = path.startsWith("/");
    const req = new Request(origin + (page ? "" : "/api/") + path, {
      headers: { origin, cookie: "okr_session=" + id },
      method,
      body: body && JSON.stringify(body),
    });
    if (path.startsWith("/preview/"))
      return preview(req, { params: Promise.resolve({ id: path.slice(9) }) });
    return page ? dashboard(req) : handle(req, path.split("?")[0].split("/"));
  };
  const ok = async (id: string, path: string, body?: object) => {
    const r = await request(id, path, body);
    const data = await r.json();
    assert.ok(r.ok, path + JSON.stringify(data));
    return data;
  };
  const payloads: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(new URL(url).hostname, "weekly.invalid");
    payloads.push(String(init.body));
    return modelResponse(
      modelInput(init).phase === "plan" ? { kind: "logs" } : "已核对",
    );
  });
  const ask = async (id: string, content: string, conversationId?: string) => {
    const response = await request(id, "chat", {
      content,
      requestId: randomUUID(),
      conversationId,
    });
    const events = (await response.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const done = events.at(-1);
    assert.equal(done.status, "completed", JSON.stringify(events));
    return {
      conversationId: events[0].conversationId,
      content: String(done.content),
      sources: done.sources as WeekSource[],
    };
  };

  t.mock.timers.enable({ apis: ["Date"], now: start - 1000 });
  const { id: configId } = await ok(admin, "admin/data-source", {
    ...source,
    secret: "test",
  });
  const firstId = randomUUID();
  await transaction(async (c) => {
    await writeSnapshot(
      c,
      firstId,
      { ...snapshot(), sourceKey: key },
      configId,
    );
    await c.query("UPDATE app_state SET snapshot_id=$1", [firstId]);
  });
  for (const path of ["admin/sync-schedule", "admin/friday-schedule"])
    await ok(admin, path, { enabled: true, configId });
  const { id: modelId } = await ok(admin, "admin/models", {
    name: "模拟",
    model: "test",
    baseUrl: "https://weekly.invalid/v1",
    apiKey: "local-only",
  });
  const { id: workflowId } = await ok(admin, "admin/system-instruction", {
    systemPrompt: "核对周报",
  });
  await ok(admin, "admin/friday-report-settings", { modelId, workflowId });
  await ok(admin, "admin/models/default-chat", { id: modelId });

  async function worker(
    at: number,
    mode: "daily" | "friday" | "fail" | "retry",
  ) {
    const now = at + (mode === "retry" ? 600000 : 0);
    t.mock.timers.setTime(now);
    const child = fork("tests/friday-worker.ts", [], {
      execArgv: ["--import", "tsx"],
      env: {
        ...process.env,
        TZ: "America/Los_Angeles",
        OKR_TEST_SYNC_NOW: new Date(now).toISOString(),
        OKR_TEST_SYNC_MODE:
          mode === "retry" ? "offline" : mode === "daily" ? "ok" : "slow",
        OKR_TEST_DRAFT_MODE: mode === "fail" ? "invalid-kr" : "ok",
      },
    });
    const calls: string[] = [],
      models: object[] = [];
    child.on("message", (m: string | object) => {
      if (typeof m !== "string") models.push(m);
      else if (m.endsWith("/records")) calls.push(m);
    });
    const exited = once(child, "exit");
    try {
      for (let n = 0; n < 300 && child.exitCode === null; n++) {
        const [run] = await query(
          `SELECT r.*,j.status,j.error,o.read_started_at,o.observed_at,
          d.job_id AS draft_job, g.status AS draft_status,g.error AS draft_error
          FROM sync_runs r JOIN jobs j ON r.job_id=j.id
          LEFT JOIN okr_snapshots o USING(snapshot_id)
          LEFT JOIN friday_drafts d ON d.sync_run_id=r.id
          LEFT JOIN jobs g ON g.id=d.job_id WHERE scheduled_at=$1`,
          [new Date(at)],
        );
        if (run?.status === "failed") assert.fail(run.error);
        if (
          run?.status === "succeeded" &&
          (mode === "daily" ||
            ["failed", "succeeded"].includes(run.draft_status))
        ) {
          assert.equal(run.purpose, mode === "daily" ? "daily" : "friday");
          assert.equal(+run.read_started_at, at);
          assert.equal(+run.observed_at, at + (mode === "daily" ? 0 : 300000));
          assert.equal(
            (await query("SELECT snapshot_id FROM app_state"))[0].snapshot_id,
            run.snapshot_id,
          );
          assert.deepEqual(
            calls.map((path) => path.split("/").at(-2)).sort(),
            mode === "retry"
              ? []
              : Object.values(source.tables)
                  .map((table) => table.id)
                  .sort(),
          );
          if (mode === "daily" || at === start + 20 * day + 7 * 3600000)
            assert.deepEqual(models, []);
          else {
            assert.ok(models.length);
            if (at === Date.parse(fridayPeriods.first.end))
              assert.doesNotMatch(JSON.stringify(models), /七点后开始复测/);
          }
          if (mode !== "daily")
            assert.equal(
              run.draft_status,
              mode === "fail" ? "failed" : "succeeded",
              run.draft_error,
            );
          return run;
        }
        await wait(50);
      }
      assert.fail("worker 未完成 " + new Date(at).toISOString());
    } finally {
      child.kill("SIGTERM");
      await exited;
    }
  }
  for (let i = 0; i < 21; i++) {
    const at = start + i * day;
    const daily = await worker(at, "daily");
    if (i % 7 !== 6) continue;
    const end = at + 7 * 3600000;
    const run = await worker(end, i === 6 ? "fail" : "friday");
    assert.notEqual(daily.snapshot_id, run.snapshot_id);
    if (i !== 6) continue;
    const [{ data }] = await query<{ data: Snapshot }>(
      "SELECT data FROM snapshots WHERE id=$1",
      [daily.snapshot_id],
    );
    const ids = logEvidence
      .filter(
        (l) => Date.parse(l.filledAt) >= Date.parse(fridayPeriods.first.start),
      )
      .map((l) => l.id);
    const midnight = statistics(
      {
        graph: data.graph,
        logs: data.logs.filter((l) => ids.includes(l.recordId)),
      },
      { start: "2026-12-04", end: "2026-12-11", statuses: ["进行中"] },
    );
    assert.deepEqual(midnight.stats, expectedCoverage.midnight.stats);
    assert.deepEqual(
      midnight.grouped.get("A")!.map((l) => l.recordId),
      expectedCoverage.midnight.logs,
    );
    const retry = () =>
      request(admin, "admin/friday-schedule/" + run.id + "/generate", {
        weekVersionId: run.week_version_id,
      });
    const attempts = await Promise.all([retry(), retry()]);
    assert.deepEqual(attempts.map((r) => r.status).sort(), [202, 409]);
    const resumed = await worker(end, "retry");
    for (const field of ["snapshot_id", "draft_job", "week_version_id"])
      assert.equal(resumed[field], run[field]);
  }
  t.mock.timers.setTime(viewTime);
  const drafts =
    await query(`SELECT r.id,r.data,r.week_version_id FROM reports r JOIN friday_drafts d
      ON r.job_id=d.job_id AND r.week_version_id=d.week_version_id AND d.snapshot_id=r.snapshot_id
      JOIN sync_runs s ON s.id=d.sync_run_id ORDER BY s.scheduled_at`);
  assert.equal(drafts.length, 3);
  assert.deepEqual(
    await query(`SELECT count(*)::int AS runs,count(DISTINCT snapshot_id)::int AS captures,
      (SELECT count(*)::int FROM reports) AS reports,(SELECT count(*)::int FROM publications) AS published FROM sync_runs`),
    [{ runs: 24, captures: 24, reports: 3, published: 0 }],
  );
  for (const [i, row] of drafts.entries()) {
    const week = await transaction((c) => readWeek(c, row.week_version_id));
    assert.equal(week.status, "complete");
    assert.equal(week.kind, "regular");
    assert.equal(Date.parse(week.end) - Date.parse(week.start), 7 * day);
    assert.equal(
      week.start,
      i ? drafts[i - 1].data.run.end : fridayPeriods.first.start,
    );
    assert.equal(row.data.run.end, week.end);
    assert.deepEqual(week.stats, expected[i].stats);
    assert.deepEqual(row.data.stats, week.stats);
    assert.deepEqual(
      week.logs.map((l) => l.recordId),
      expected[i].logs,
    );
    for (const l of week.logs) {
      const proof = logEvidence.find((p) => p.id === l.recordId)!;
      assert.equal(Date.parse(l.filledAt!), Date.parse(proof.filledAt));
      assert.deepEqual(l.krIds, proof.krIds);
      assert.equal(l.body, proof.body);
    }
  }
  t.diagnostic(
    "21 次零点，3 次周五 07:00 至 07:05，重试不重抓。3 份初稿，0 次自动发布",
  );
  const path = (id: string) => "admin/reports/" + id;
  const token = async (baseId: string) => ({
    baseId,
    previewToken: (await ok(admin, path(baseId))).review.previewToken,
  });
  const current = async (who: string) =>
    (await ok(who, "reports/current")).report;
  const trend = "weeks?count=3&cutoffDate=2026-12-25";
  const details = (i: number, id: string) =>
    "weeks/details?" +
    new URLSearchParams({
      cutoffDate: drafts[i].data.run.end.slice(0, 10),
      reportId: id,
      weekVersionId: drafts[i].week_version_id,
      kind: "logs",
    });
  const edit = async (id: string, label: string) => {
    const body = {
      ...(await token(id)),
      entries: [
        {
          krId: "A",
          summary: label + "摘要",
          signals: { risk: label + "分析" },
        },
      ],
      meetingFocus: { risks: [label + "重点"] },
    };
    const saved = await ok(admin, path(id) + "/revisions", body);
    const original: Report = structuredClone(drafts[0].data);
    const entry = original.entries.find((e) => e.node.id === "A")!;
    entry.analysis.summary = label + "摘要";
    entry.analysis.signals.risk = label + "分析";
    original.meetingFocus!.risks[0].text = label + "重点";
    original.focus = original.focus.map((text) =>
      text === "核对交付进度" ? label + "重点" : text,
    );
    const [row] = await query("SELECT data FROM reports WHERE id=$1", [
      saved.id,
    ]);
    assert.deepEqual(row.data, {
      ...original,
      sourceReportId: id,
      editedAt: saved.data.editedAt,
    });
    assert.deepEqual((await ok(admin, path(saved.id))).data, row.data);
    for (const who of readers) {
      for (const api of ["reports/" + saved.id, details(0, saved.id)])
        assert.equal((await request(who, api)).status, 404);
      assert.ok(!JSON.stringify(await current(who)).includes(label));
    }
    return String(saved.id);
  };
  const publish = async (id: string) => {
    const body = { ...(await token(id)), confirmed: true };
    const confirm = () => ok(admin, path(id) + "/publish", body);
    if (socket) {
      const previous = await current(a);
      const [, , ...reads] = await Promise.all([
        confirm(),
        confirm(),
        current(a),
        current(b),
        current(a),
      ]);
      const next = await current(b);
      for (const seen of reads)
        assert.deepEqual(seen, seen?.id === id ? next : previous);
    } else await confirm();
    assert.equal((await current(a)).id, id);
  };
  const base = drafts[0].id;
  const question = "2026-12-11 这期 KR A 的会议重点、日志原文、分析和摘要";
  const submitted = await token(base);
  for (const extra of [
    { stats: { rate: 100 } },
    { entries: [{ krId: "A", logs: [] }] },
  ])
    assert.equal(
      (
        await request(admin, path(base) + "/revisions", {
          ...submitted,
          ...extra,
        })
      ).status,
      400,
    );
  const first = await edit(base, "初校");
  const second = await edit(first, "已核实");
  for (const who of readers) {
    assert.equal(await current(who), null);
    const text = await (await request(who, "/dashboard?view=report")).text();
    assert.doesNotMatch(
      text,
      /联合验证仍需测试环境|七点后开始复测|初校|已核实/,
    );
    assert.deepEqual(
      (await ok(who, trend)).weeks.map((w: { stats: unknown }) => w.stats),
      [null, null, null],
    );
    const answer = await ask(who, "2026-12-11 截止的填写率");
    assert.match(answer.content, /该期暂无可用的已发布数据/);
    assert.deepEqual(answer.sources, []);
  }
  assert.ok(payloads.length >= 3);
  assert.doesNotMatch(
    payloads.join(""),
    /联合验证仍需测试环境|七点后开始复测|初校|已核实|66\.7%/,
  );
  await publish(second);
  const old = await ask(a, question);
  assert.match(old.content, /已核实重点/);
  assert.match(old.content, /已核实摘要/);
  assert.match(old.content, /已核实分析/);
  assert.match(old.content, /联合验证仍需测试环境/);
  assert.ok(
    old.sources.some((s) => s.logId === "shared" && s.reportId === second),
  );
  const third = await edit(second, "重发");
  const privateData = new Map<
    string,
    { memory: string; conversation: string }
  >();
  payloads.length = 0;
  for (const who of readers) {
    const memory = await ok(who, "memories", { content: "个人记忆-" + who });
    const offset = payloads.length;
    const answer = await ask(who, "全部日志");
    privateData.set(who, {
      memory: memory.id,
      conversation: answer.conversationId,
    });
    const sent = payloads.slice(offset).join("");
    for (const owner of readers)
      assert.equal(sent.includes("个人记忆-" + owner), owner === who);
    assert.ok(answer.sources.some((s) => s.versionId === second));
    assert.equal((await current(who)).id, second);
  }
  assert.match(payloads.join(""), /已核实摘要/);
  assert.doesNotMatch(
    payloads.join(""),
    /重发摘要|重发分析|重发重点|七点后开始复测|初校/,
  );
  await publish(third);
  const historical = await ask(a, "那周的会议重点是什么", old.conversationId);
  assert.match(historical.content, /已核实重点/);
  assert.ok(historical.sources.every((s) => s.reportId === second));
  assert.equal((await ok(a, details(0, second))).week.reportId, second);
  const fresh = await ask(b, question);
  for (const key of ["摘要", "分析", "重点"])
    assert.ok(fresh.content.includes("重发" + key));
  assert.ok(
    fresh.sources.length && fresh.sources.every((s) => s.reportId === third),
  );
  const reportIds = [third, drafts[1].id, drafts[2].id];
  for (const [i, id] of reportIds.entries()) {
    if (i) await publish(id);
    const report = await current(a);
    assert.deepEqual(await current(b), report);
    assert.equal(report.id, id);
    assert.equal(report.page.weekVersionId, drafts[i].week_version_id);
    assert.deepEqual(report.data.stats, expected[i].stats);
    const html = await (await request(a, "/dashboard?view=report")).text();
    assert.ok(html.includes('data-report-id="' + id + '"'));
    assert.doesNotMatch(
      html,
      /href="\/admin"|previewToken|meeting-focus-editor\.js/,
    );
    if (!i) assert.match(html, /重发摘要/);
    const answer = await ask(
      b,
      report.data.run.end.slice(0, 10) + " 截止的填写率",
    );
    const stats = expected[i].stats;
    assert.ok(
      answer.content.includes(
        stats.filled + "/3，" + stats.rate.toFixed(1) + "%",
      ),
    );
    const [ref] = answer.sources;
    const detail = await ok(a, details(i, id));
    assert.deepEqual(detail.week.stats, stats);
    assert.equal(ref.reportId, id);
    assert.equal(ref.weekVersionId, report.page.weekVersionId);
    assert.equal(ref.observedAt, detail.week.observedAt);
    assert.equal(ref.publishedAt, detail.week.publishedAt);
    assert.deepEqual(ref.period, {
      start: report.data.run.start,
      end: report.data.run.end,
    });
    assert.deepEqual(
      detail.items.map((l: { recordId: string }) => l.recordId),
      expected[i].logs,
    );
    for (const e of report.data.entries)
      for (const l of e.logs) {
        const evidence = detail.items.find(
          (item: { recordId: string }) => item.recordId === l.recordId,
        );
        for (const f of [
          "body",
          "author",
          "date",
          "filledAt",
          "filledAtPrecision",
        ])
          assert.equal(l[f], evidence[f]);
        assert.ok(
          evidence.krIds.includes(e.node.id) &&
            e.analysis.evidenceIds.includes(l.recordId),
        );
      }
  }
  const team = await ok(a, trend);
  for (const who of [b, admin]) assert.deepEqual(await ok(who, trend), team);
  assert.deepEqual(
    team.weeks.map((w: { reportId: string; change: number | null }) => [
      w.reportId,
      w.change,
    ]),
    [
      [third, null],
      [reportIds[1], 33.3],
      [reportIds[2], -100],
    ],
  );
  assert.deepEqual(
    (
      await query(
        "SELECT report_id FROM publications ORDER BY publication_order",
      )
    ).map((r) => r.report_id),
    [second, ...reportIds],
  );

  t.diagnostic(
    "三类文字连续修订，4 次确认。三期数据库、页面、周明细和问答相符，旧引用保持原版",
  );
  const cutoff = await ask(
    a,
    "周五七点整的 C 为什么没算进 2026 年 12 月 11 日这期",
  );
  const ref = cutoff.sources.find((s) => s.logId === "cutoff")!;
  assert.equal(ref.reportId, reportIds[1]);
  assert.equal(ref.weekVersionId, drafts[1].week_version_id);
  const target = weekSourcePath(ref);
  const params = new URL(target, origin).searchParams;
  params.delete("view");
  params.delete("section");
  const targetApi = "weeks/details?" + params;
  const shared = await ok(a, targetApi);
  assert.equal(shared.items.length, 1);
  assert.equal(shared.items[0].body, "七点后开始复测");
  for (const who of [...readers, disabled, ""]) {
    const active = readers.includes(who);
    const denied = active ? 403 : 401;
    const linked = await request(who, target);
    assert.equal(linked.status, active ? 200 : 307);
    assert.equal(
      (await request(who, "/preview/" + third)).status,
      who === admin ? 200 : active ? 403 : 307,
    );
    if (who !== admin) {
      for (const api of [
        "admin/session",
        "admin/snapshots",
        "admin/jobs",
        path(base),
        "admin/friday-schedule",
      ])
        assert.equal((await request(who, api)).status, denied);
      for (const api of [
        "admin/instructions/coverage",
        path(third) + "/revisions",
        path(third) + "/publish",
      ])
        assert.equal((await request(who, api, {})).status, denied);
    }
    if (!active) {
      for (const api of [
        "dashboard",
        "reports/current",
        trend,
        targetApi,
        "memories",
        "conversations",
      ])
        assert.equal((await request(who, api)).status, 401);
      assert.equal((await request(who, "chat", {})).status, 401);
      continue;
    }
    assert.deepEqual(await ok(who, targetApi), shared);
    const memories = await ok(who, "memories");
    assert.deepEqual(memories.memories, [
      { id: privateData.get(who)!.memory, content: "个人记忆-" + who },
    ]);
    const list = JSON.stringify(await ok(who, "conversations"));
    for (const [owner, { memory, conversation }] of privateData) {
      const api = "conversations/" + conversation;
      assert.equal(list.includes(conversation), owner === who);
      assert.equal((await request(who, api)).status, owner === who ? 200 : 404);
      if (owner === who) continue;
      assert.equal(
        (await request(who, "memories/" + memory, { content: "越权" }, "PATCH"))
          .status,
        404,
      );
      assert.equal(
        (
          await request(who, "chat", {
            content: "那周呢",
            requestId: randomUUID(),
            conversationId: conversation,
          })
        ).status,
        404,
      );
    }
  }
  t.diagnostic(
    "两名成员和管理员共享已发布明细，会话、追问与记忆隔离。未登录与停用请求被拒绝",
  );
  async function capture(at: string, times: Record<string, string>) {
    const raw = weeklySnapshot(1).raw as Record<string, RecordRow[]>;
    raw.logs = Object.entries(times).map(([record_id, filledAt]) => ({
      record_id,
      fields: {
        date: filledAt.slice(0, 10),
        filledAt,
        krIds: ["C"],
        author: ["p1"],
        body: "独立证据",
      },
    }));
    const snap = normalize(source, raw, {});
    snap.sourceKey = key;
    snap.graph.snapshot.readStartedAt =
      snap.graph.snapshot.extractedAt =
      snap.extractedAt =
        at;
    const id = randomUUID();
    await transaction((c) => writeSnapshot(c, id, snap, configId));
    return id;
  }
  const original = await transaction((c) =>
    readWeek(c, drafts[0].week_version_id),
  );
  const proof = await capture("2026-12-11T06:59:00+08:00", {
    omitted: timingExamples.omitted.filledAt,
  });
  const fix = await transaction((c) =>
    correctWeek(c, { versionId: original.id, evidenceSnapshotId: proof }),
  );
  assert.equal(fix.kind, "correction");
  assert.deepEqual(fix.stats, {
    total: 3,
    filled: 3,
    missing: 0,
    rate: 100,
    logCount: 4,
  });
  assert.deepEqual(
    await transaction((c) => readWeek(c, original.id)),
    original,
  );
  assert.deepEqual(await ok(a, trend), team);
  const newYear = fridayPeriods.newYear;
  const id = await capture(newYear.readEnd, {
    crossStart: newYear.start,
    crossLast: "2027-01-01T06:59:59.999+08:00",
    crossNext: newYear.end,
  });
  const year = await transaction((c) =>
    archiveWeek(
      c,
      { sourceKey: key, snapshotId: id, cutoffDate: "2027-01-01" },
      new Date(newYear.readEnd),
    ),
  );
  assert.equal(year.status, "complete");
  assert.deepEqual(
    year.logs.map((l) => l.recordId),
    ["crossStart", "crossLast"],
  );
  assert.equal(Date.parse(year.end) - Date.parse(year.start), 7 * day);
  const at = "2027-01-08T07:05:00+08:00";
  const dateOnly = await capture(at, { uncertain: "2027-01-08" });
  const gap = await transaction((c) =>
    archiveWeek(
      c,
      { sourceKey: key, snapshotId: dateOnly, cutoffDate: "2027-01-08" },
      new Date(at),
    ),
  );
  assert.equal(gap.status, "gap");
  assert.equal(gap.stats, null);
  assert.equal(gap.gaps[0].logId, "uncertain");
});
