import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { Client } from "pg";
import { pool } from "../lib/db";
import { queryChatData, type ChatAccess } from "../lib/chat-access";

const all = [
  "nodes",
  "relations",
  "people",
  "statistics",
  "logs",
  "analysis",
  "progress",
] as const;
const accountId = randomUUID(),
  other = randomUUID(),
  snapshotId = randomUUID(),
  reportId = randomUUID(),
  draftId = randomUUID();
const graph = { snapshotId, nodeId: "A" };
const preview = { kind: "progress", ...graph, reportId: draftId } as const;
const requests = [
  { kind: "node", ...graph },
  { kind: "relations", ...graph },
  { kind: "people", ...graph },
  { kind: "statistics", reportId },
  { kind: "logs", reportId },
  { kind: "analysis", reportId },
  preview,
  { kind: "authors", reportId },
  { kind: "focus", reportId },
] as const;
const [node, edge, person, , log, analysis, progress] = all.map(() =>
  randomUUID(),
);
const marks = [node, edge, person, "78.9", log, analysis, progress];
const date = new Date();
const link = { report_id: reportId, kr_id: "A", log_id: "entry" };
const rows = {
  nodes: {
    snapshot_id: snapshotId,
    observed_at: date,
    record_id: "A",
    kind: "k",
    title: [node, edge, person, analysis].join(" "),
    status: "active",
    progress: "50%",
  },
  edges: { snapshot_id: snapshotId, parent_id: edge, child_id: "A" },
  people: {
    snapshot_id: snapshotId,
    record_id: "A",
    owner: person,
    assistants: person,
    dept: person,
    owner_ids: ["p"],
  },
  statistics: {
    report_id: reportId,
    week_version_id: randomUUID(),
    period_start: date,
    period_end: date,
    published_at: date,
    total: "19",
    filled: "15",
    missing: "4",
    rate: "78.9",
  },
  logs: {
    ...link,
    body: [node, edge, person, log, "根据上期分析调整排期", analysis].join(" "),
    filled_at: date,
    reported_progress: 42,
  },
  authors: { ...link, author: person },
  analysis: {
    report_id: reportId,
    kr_id: "A",
    summary: marks.slice(0, 6).join(" "),
    risk: analysis,
  },
  focus: {
    report_id: reportId,
    category: "risks",
    item: marks.slice(0, 6).join(" "),
  },
  progress: {
    ...link,
    report_id: draftId,
    snapshot_id: snapshotId,
    body: [
      node,
      edge,
      person,
      log,
      progress,
      "上期分析的后续事项已完成",
      analysis,
    ].join(" "),
    reported_progress: 67,
    business_ms: String(+date),
    period_start: date,
    period_end: date,
  },
};
const namesake = { ...rows.people, record_id: "B", owner_ids: ["another"] };

function access(
  role: "admin" | "member" = "admin",
  published: ChatAccess["published"] = all,
  scene: ChatAccess["scene"] = "risk",
): ChatAccess {
  return {
    accountId,
    scene,
    published,
    async verify(request) {
      if ("snapshotId" in request && request.snapshotId !== snapshotId)
        return null;
      if (
        "reportId" in request &&
        request.reportId !== (request.kind === "progress" ? draftId : reportId)
      )
        return null;
      return { id: accountId, role };
    },
  };
}
function fixture(t: TestContext) {
  const url = (user: string) =>
    "postgres://" + user + ":" + randomUUID() + "@localhost/synthetic";
  process.env.DATABASE_URL = url("app");
  process.env.OKR_QUERY_DATABASE_URL = url("okr_query");
  delete process.env.OKR_PGLITE;
  const app = t.mock.method(pool, "connect", () => {
    throw new Error();
  });
  t.after(() => assert.equal(app.mock.callCount(), 0));
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "end", async () => {});
  const calls: { view: string; fields: string[]; params: string[] }[] = [];
  const state = { empty: false, gap: false, fail: false, wrongSource: false };
  t.mock.method(
    Client.prototype,
    "query",
    async (sql: string, params: string[]) => {
      if (sql.includes("query_api.isolated"))
        return {
          rows: [
            {
              ok: true,
              current_user: "okr_query",
              session_user: "okr_query",
              db: "synthetic",
            },
          ],
        };
      if (!sql.startsWith("SELECT")) return {};
      const view = sql.match(/FROM query_api\.(\w+)/)![1] as keyof typeof rows;
      const fields = sql
        .slice(7, sql.indexOf(" FROM"))
        .split(",")
        .map((s) => s.trim().split(" ").at(-1)!);
      calls.push({ view, fields, params });
      if (state.fail) throw new Error(person);
      const projected = Object.fromEntries(
        Object.entries(rows[view]).filter(([key]) => fields.includes(key)),
      );
      if (state.wrongSource) projected.report_id = draftId;
      if (state.gap)
        Object.assign(projected, {
          total: null,
          filled: null,
          missing: null,
          rate: null,
        });
      return {
        rows: state.empty
          ? []
          : [
              { ...projected, url: person, snippet: person, private: "EXTRA" },
              ...(sql.includes("ANY(owner_ids)") ? [namesake] : []),
            ],
      };
    },
  );
  return { calls, state };
}
const without = (category: (typeof all)[number]) =>
  all.filter((c) => c !== category);

for (const role of ["admin", "member"] as const)
  for (const [i, category] of all.entries())
    for (const enabled of [false, true])
      test(
        [role, category, enabled ? "open" : "closed"].join(" "),
        async (t) => {
          const { calls } = fixture(t);
          const ctx = access(role, enabled ? all : without(category));
          const results = [];
          for (const request of requests)
            results.push(await queryChatData(ctx, request));
          const allowed = enabled && (i !== 6 || role === "admin");
          const views = [
            "nodes",
            "edges",
            "people",
            "statistics",
            "logs",
            "analysis",
            "progress",
          ];
          assert.equal(
            calls.some((c) => c.view === views[i]),
            allowed,
          );
          assert.equal(results[i].status === "ok", allowed);
          assert.equal(JSON.stringify(results).includes(marks[i]), allowed);
          assert.doesNotMatch(JSON.stringify(results), /EXTRA|snippet|url/);
          for (const result of results)
            if (result.status === "ok")
              assert.ok(
                result.source.categories.every((c) =>
                  ctx.published.includes(c),
                ),
              );
          if (!enabled) {
            if (i === 2 || i === 4)
              assert.ok(!calls.some((c) => c.view === "authors"));
            if (i === 5) assert.ok(!calls.some((c) => c.view === "focus"));
          }
          t.diagnostic(
            JSON.stringify({
              original: role === "admin" ? "published+current" : "published",
              calls: calls.map((c) => [c.view, c.fields]),
              returned: results.map((r) =>
                r.status === "ok" ? Object.keys(r.rows[0]) : r.status,
              ),
            }),
          );
        },
      );

test("统计只取发布值，关闭统计后不以日志重算", async (t) => {
  const { calls } = fixture(t);
  const ctx = access("member", without("logs"), "chat");
  const stats = await queryChatData(ctx, requests[3]);
  assert.equal(stats.status, "ok");
  assert.deepEqual(stats.rows, [rows.statistics]);
  assert.equal(stats.source.versionId, reportId);
  assert.deepEqual(stats.source.categories, ["statistics"]);
  const details = await queryChatData(ctx, requests[4]);
  assert.equal(details.status, "closed");
  assert.match(details.message, /进度日志明细.*未开放/);
  assert.deepEqual(
    calls.map((c) => c.view),
    ["statistics"],
  );
  calls.length = 0;
  for (const scene of ["chat", "quick", "risk"] as const) {
    const reverse = access("admin", without("statistics"), scene);
    assert.equal((await queryChatData(reverse, requests[3])).status, "closed");
    assert.notEqual((await queryChatData(reverse, requests[4])).status, "ok");
  }
  assert.equal(calls.length, 0);
  const single = await queryChatData(access("member", ["logs"], "chat"), {
    kind: "logs",
    reportId,
    logId: "entry",
  });
  assert.equal(single.status, "ok");
  assert.ok("reported_progress" in single.rows[0]);
  assert.equal(single.rows[0].reported_progress, 42);
  assert.deepEqual(calls[0].params, [reportId, "entry"]);
  assert.ok(!calls[0].fields.includes("body"));
});

test("上期分析可能被后续标题、日志和预览引用，关闭后只读结构化列", async (t) => {
  const { calls } = fixture(t);
  for (const role of ["admin", "member"] as const) {
    for (const req of [
      requests[0],
      { ...requests[4], logId: "entry" },
      ...(role === "admin" ? [preview] : []),
    ]) {
      const full = await queryChatData(access(role), req);
      assert.equal(full.status, "ok");
      assert.ok(JSON.stringify(full.rows).includes(analysis));
      assert.ok(full.source.categories.includes("analysis"));
      calls.length = 0;
      const partial = await queryChatData(
        access(role, without("analysis")),
        req,
      );
      assert.equal(partial.status, "ok");
      assert.match(partial.message!, /已发布报告分析未开放/);
      assert.ok(!JSON.stringify(partial).includes(analysis));
      assert.ok(!partial.source.categories.includes("analysis"));
      assert.equal(calls.length, 1);
      assert.ok(
        !calls[0].fields.some((f) => ["body", "title", "status"].includes(f)),
      );
      assert.ok(
        calls[0].fields.includes(
          req.kind === "node" ? "progress" : "reported_progress",
        ),
      );
    }
  }
});

test("已发布统计按人、部门筛选必须同时授权两类，不能回退全期", async (t) => {
  const { calls } = fixture(t);
  for (const filter of [
    { owner: "person:p1" },
    { owner: "unknown" },
    { dept: "" },
    { dept: "测试", owner: "unassigned" },
  ]) {
    const req = { ...requests[3], ...filter };
    for (const category of ["people", "statistics"] as const)
      assert.equal(
        (await queryChatData(access("member", without(category)), req)).status,
        "closed",
      );
  }
  assert.equal(calls.length, 0);
});

test("发布缺口没有核定的统计值", async (t) => {
  const { state, calls } = fixture(t);
  state.gap = true;
  assert.deepEqual(
    await queryChatData(access("member", ["statistics"], "quick"), requests[3]),
    { status: "empty" },
  );
  assert.deepEqual(
    calls.map((c) => c.view),
    ["statistics"],
  );
});

test("人员筛选、同名候选、填报人、正文、引用和分析均检查依赖", async (t) => {
  const { calls } = fixture(t);
  const ctx = access("member", without("people"), "chat");
  const owner = { kind: "people", snapshotId, owner: person } as const;
  const dept = { kind: "people", snapshotId, dept: person } as const;
  for (const req of [owner, dept, requests[7], requests[5], requests[8]]) {
    const result = await queryChatData(ctx, req);
    assert.equal(result.status, "closed");
    assert.ok(!JSON.stringify(result).includes(person));
  }
  for (const req of [requests[5], requests[8]])
    assert.equal(
      (await queryChatData(access("admin", ["analysis"]), req)).status,
      "closed",
    );
  assert.equal(calls.length, 0);
  const result = await queryChatData(ctx, requests[4]);
  assert.equal(result.status, "ok");
  assert.ok(!JSON.stringify(result).includes(person));
  assert.ok("reported_progress" in result.rows[0]);
  assert.equal(result.rows[0].reported_progress, 42);
  assert.ok(!calls[0].fields.includes("body"));
  assert.deepEqual(result.source.categories, ["statistics", "logs"]);
  assert.match(result.message!, /人员与组织/);
  for (const req of [owner, dept]) {
    const candidates = await queryChatData(access(), req);
    assert.equal(candidates.status, "ok");
    assert.deepEqual(
      candidates.rows,
      req === owner ? [rows.people, namesake] : [rows.people],
    );
    assert.deepEqual(candidates.source.categories, ["people"]);
  }
});
test("节点和边独立，关闭关系时不读可能包含支撑路径的标题", async (t) => {
  const { calls } = fixture(t);
  const edges = await queryChatData(
    access("member", ["relations"]),
    requests[1],
  );
  assert.equal(edges.status, "ok");
  assert.deepEqual(edges.rows, [rows.edges]);
  assert.deepEqual(edges.source.categories, ["relations"]);
  const facts = await queryChatData(access("member", ["nodes"]), requests[0]);
  assert.equal(facts.status, "ok");
  assert.ok("progress" in facts.rows[0]);
  assert.equal(facts.rows[0].progress, "50%");
  assert.ok(!calls[1].fields.includes("title"));
  assert.deepEqual(facts.source.categories, ["nodes"]);
  assert.equal(facts.source.versionId, snapshotId);
  assert.deepEqual(
    calls.map((c) => c.view),
    ["edges", "nodes"],
  );
});

test("只有仍获授权的管理员可在受限风险分析中核对当期预览", async (t) => {
  const { calls } = fixture(t);
  for (const role of ["admin", "member"] as const)
    for (const scene of ["chat", "quick", "risk"] as const) {
      const ctx = access(role, all, scene);
      const allowed = role === "admin" && scene === "risk";
      calls.length = 0;
      for (const id of [randomUUID(), reportId]) {
        assert.equal(
          (await queryChatData(ctx, { ...preview, reportId: id })).status,
          "denied",
        );
        assert.equal(
          (
            await queryChatData(ctx, {
              kind: "statistics",
              reportId: id === reportId ? draftId : id,
            })
          ).status,
          "denied",
        );
      }
      assert.equal(calls.length, 0);
      const current = await queryChatData(ctx, preview);
      assert.equal(current.status, allowed ? "ok" : "denied");
      if (current.status === "ok") {
        assert.deepEqual(current.rows, [rows.progress]);
        assert.deepEqual(calls[0].params, ["A", snapshotId, draftId]);
        assert.equal(current.source.versionId, draftId);
      }
      assert.equal((await queryChatData(ctx, requests[3])).status, "ok");
      assert.deepEqual(
        calls.map((c) => c.view),
        allowed ? ["progress", "statistics"] : ["statistics"],
      );
    }
});

test("账号、权限、来源和操作必须可核实，失效与故障均不代查", async (t) => {
  const { calls, state } = fixture(t);
  const ctx = access();
  const stats = requests[3];
  for (const verify of [
    async () => null,
    async () => ({ id: other, role: "admin" as const }),
    async () => ({ id: accountId, role: "invalid" as const }),
  ]) {
    assert.equal(
      (await queryChatData({ ...ctx, verify } as ChatAccess, stats)).status,
      "denied",
    );
  }
  for (const req of [
    { ...stats, allowed: all },
    { ...stats, published: all },
    { ...stats, scene: "risk" },
    { ...stats, role: "admin" },
    { ...stats, fields: ["body"] },
    { ...stats, owner: person },
    { ...stats, reportId: "bad" },
    { kind: "unknown" },
  ])
    assert.equal(
      (await queryChatData(ctx, req as typeof stats)).status,
      "denied",
    );
  assert.equal(
    (
      await queryChatData(
        { ...ctx, published: [...all, "unknown"] } as ChatAccess,
        stats,
      )
    ).status,
    "denied",
  );
  assert.equal(
    (
      await queryChatData(
        {
          ...ctx,
          async verify() {
            throw new Error(person);
          },
        },
        stats,
      )
    ).status,
    "unavailable",
  );
  assert.equal(calls.length, 0);
  let checked = false;
  const revoked = await queryChatData(
    {
      ...ctx,
      async verify() {
        if (checked) return null;
        checked = true;
        return { id: accountId, role: "admin" };
      },
    },
    preview,
  );
  assert.deepEqual(revoked, { status: "denied" });
  state.empty = true;
  assert.equal((await queryChatData(ctx, stats)).status, "empty");
  state.empty = false;
  state.wrongSource = true;
  assert.notEqual((await queryChatData(ctx, stats)).status, "ok");
  state.fail = true;
  assert.deepEqual(await queryChatData(ctx, stats), { status: "unavailable" });
  assert.equal(calls.length, 4);
  delete process.env.OKR_QUERY_DATABASE_URL;
  assert.equal((await queryChatData(ctx, stats)).status, "unavailable");
  assert.equal(calls.length, 4);
});
