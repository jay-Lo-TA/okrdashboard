import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { Client } from "pg";
import { applyMigrations } from "../lib/migrations";
import { encrypt } from "../lib/security";
import { seedAgent } from "./agent-fixtures";
import {
  modelInput,
  modelResponse,
  run,
  snapshot,
  mockModel,
} from "./fixtures";
import { generate } from "../lib/reports";
import { defaultSystemInstruction } from "../lib/system-instruction";
import { recoveryDatabase } from "./recovery-db";

test("首页取数的会话、访问类别和实际只读身份", async (t) => {
  assert.ok(process.env.OKR_D18_PG_BIN);
  const open = await recoveryDatabase(t);
  await open("routing", null, async (root) => {
    await root.query(`CREATE ROLE migrator LOGIN; CREATE ROLE runtime LOGIN;
      GRANT CREATE ON SCHEMA public TO migrator;
      SET okr.application_role='runtime'; SET okr.dedicated_database='postgres'; SET ROLE migrator; BEGIN`);
    await applyMigrations({
      query: root.query.bind(root),
      exec: (s) => root.query(s),
    });
    await root.query(`COMMIT; RESET ROLE; GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO runtime;
      GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO runtime`);
    await root.query(await readFile("scripts/provision-query.sql", "utf8"));
    await root.query("ALTER ROLE okr_query LOGIN");
    const url = (u: string) =>
      `postgres://${u}:${randomUUID()}@localhost:${process.env.PGPORT}/postgres?host=${encodeURIComponent(process.env.PGHOST!)}`;
    process.env.DATABASE_URL = url("runtime");
    process.env.OKR_QUERY_DATABASE_URL = url("okr_query");
    const origin = (process.env.APP_ORIGIN = "https://app.invalid");
    process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
    const { pool, transaction } = await import("../lib/db");
    const { handle } = await import("../lib/api");
    try {
      const { first, second, admin, releases, snapshotId, job } =
        await seedAgent(
          { query: pool.query.bind(pool), transaction },
          true,
          [],
          new Date(),
        );
      const model = {
        baseUrl: "https://model.invalid",
        name: "test",
        model: "test",
        encryptedKey: encrypt("test"),
      };
      await root.query(
        "INSERT INTO configurations(id,kind,name,version,data) VALUES($1,'model','mock',1,$2)",
        [run.modelId, model],
      );
      await root.query("UPDATE app_state SET chat_model_id=$1", [run.modelId]);
      const calls: ReturnType<typeof modelInput>[] = [];
      let withdraw: string | undefined;
      let plan: unknown = { kind: "weeks", view: "logs" };
      t.mock.method(
        globalThis,
        "fetch",
        async (url: string, init: RequestInit) => {
          assert.equal(url, "https://model.invalid/chat/completions");
          const input = modelInput(init);
          calls.push(input);
          if (Array.isArray(input))
            return Response.json({
              choices: [
                {
                  index: 0,
                  finish_reason: "stop",
                  message: {
                    role: "assistant",
                    content: JSON.stringify({ order: [2, 1] }),
                  },
                },
              ],
            });
          if (withdraw && input.phase === "answer") {
            await root.query("DELETE FROM publications WHERE report_id=$1", [
              withdraw,
            ]);
            return modelResponse("WITHDRAWN_BODY");
          }
          return modelResponse(input.phase === "plan" ? plan : "模拟回答");
        },
      );
      const sql = t.mock.method(Client.prototype, "query");
      async function ask(
        user: typeof first,
        content: string,
        conversationId?: string,
      ) {
        calls.length = 0;
        sql.mock.resetCalls();
        const response = await handle(
          new Request(origin + "/api/chat", {
            method: "POST",
            headers: { origin, cookie: "okr_session=" + user.token },
            body: JSON.stringify({
              content,
              conversationId,
              requestId: randomUUID(),
            }),
          }),
          ["chat"],
        );
        assert.equal(response.status, 200);
        const frames = (await response.text())
          .trim()
          .split("\n")
          .map((s) => JSON.parse(s));
        const end = frames.at(-1);
        if (withdraw) {
          assert.ok(
            frames.some(
              (f) => f.type === "delta" && f.content.includes("程序统计"),
            ),
          );
          assert.doesNotMatch(JSON.stringify(frames), /WITHDRAWN_BODY/);
          assert.deepEqual(
            calls.map((c) => c.phase),
            ["plan", "answer"],
          );
          const stored = await root.query(
            "SELECT content FROM chat_messages WHERE id=$1",
            [frames[0].answerId],
          );
          assert.equal(stored.rows[0].content, "");
        }
        const reads = sql.mock.calls.filter((c) =>
          /\b(okr_\w+|reports|snapshots|query_api|week_releases|published_reports|report_pages|sync_schedule)\b/i.test(
            String(c.arguments[0]),
          ),
        );
        for (const c of reads)
          assert.equal(
            (c.this as Client).user,
            "okr_query",
            String(c.arguments[0]).slice(0, 70),
          );
        assert.doesNotMatch(JSON.stringify(calls), /PRIVATE/);
        t.diagnostic(
          [
            user === admin ? "admin" : "member",
            content,
            end.status,
            calls.map((c) => (Array.isArray(c) ? "rank" : c.phase)).join(","),
            "okr_query=" + reads.length,
          ].join(" "),
        );
        return {
          ...end,
          conversationId: frames[0].conversationId,
          reads: reads.map((c) => String(c.arguments[0])).join(" "),
        };
      }
      await t.test("按统计周核实已发布日志的填报人数", async () => {
        const current = await ask(first, "本周有几个人填写了进度日志");
        assert.match(current.content, /尚未截止.*无法核实.*人数/);
        assert.doesNotMatch(current.content, /0 人|负责人|PRIVATE/);
        assert.doesNotMatch(
          current.reads,
          /progress_logs|okr_logs|author_counts/,
        );
        assert.equal(calls.length, 0);
        const prior = await ask(first, "请问上周有多少人填报了进度日志？");
        assert.match(prior.content, /1 人/);
        assert.equal(prior.sources[0].versionId, releases[2].reportId);
        assert.match(prior.reads, /query_api.author_counts/);
        assert.doesNotMatch(
          prior.reads,
          /progress_logs|okr_logs|report_page_krs/,
        );
        assert.equal(calls.length, 0);
        const {
          rows: [saved],
        } = await root.query(
          "SELECT reuse_scope AS scope FROM chat_messages WHERE conversation_id=$1 AND role='assistant'",
          [prior.conversationId],
        );
        assert.deepEqual(saved.scope.required.sort(), [
          "logs",
          "people",
          "statistics",
        ]);
        for (const category of ["people", "statistics", "logs"]) {
          const set = (enabled: boolean) =>
            root.query(
              "UPDATE app_state SET chat_policy=jsonb_set(chat_policy,ARRAY['categories',$1],to_jsonb($2::boolean))",
              [category, enabled],
            );
          await set(false);
          const closed = await ask(admin, "上周进度日志的填写人数是多少？");
          assert.match(closed.content, /未开放/);
          assert.equal(closed.reads, "");
          assert.equal(calls.length, 0);
          await set(true);
        }
        await root.query("DELETE FROM chat_limits");
      });
      await t.test("KR 概览只使用当前图和有权限的发布版", async () => {
        plan = { kind: "clarify", field: "unsupported" };
        const current = await ask(first, "本周KR进展");
        assert.match(current.content, /尚未截止.*看板.*20%/s);
        assert.doesNotMatch(
          current.reads,
          /progress_logs|okr_logs|query_api\.progress/,
        );
        assert.equal(calls.length, 0);
        const list = await ask(first, "有哪些KR", current.conversationId);
        assert.equal(list.sources.length, 4);
        assert.ok(
          list.sources.every(
            (s: { versionId: string }) => s.versionId === snapshotId,
          ),
        );
        assert.equal(calls.length, 0);
        const previous = await ask(first, "上周关键结果的进度如何？");
        assert.match(previous.content, /已发布.*联调阻塞/s);
        assert.equal(previous.sources[0].versionId, releases[2].reportId);
        assert.doesNotMatch(previous.content, /PRIVATE|当前看板/);
        assert.equal(calls.length, 0);
        for (const key of ["nodes", "logs", "analysis"]) {
          const set = (enabled: boolean) =>
            root.query(
              "UPDATE app_state SET chat_policy=jsonb_set(chat_policy,ARRAY['categories',$1],to_jsonb($2::boolean))",
              [key, enabled],
            );
          await set(false);
          const closed = await ask(
            admin,
            key === "nodes" ? "有哪些KR" : "本周KR进展",
          );
          assert.match(closed.content, /未开放/);
          assert.equal(closed.reads, "");
          assert.deepEqual(closed.sources, []);
          await set(true);
        }
        plan = { kind: "weeks", view: "logs" };
        await root.query("DELETE FROM chat_limits");
      });
      const free = await ask(first, "帮我本周安排一个阅读计划");
      assert.equal(free.reads, "");
      assert.deepEqual(free.sources, []);
      const quick = await ask(admin, "查本周填写率");
      assert.match(quick.content, /尚未截止/);
      assert.equal(calls.length, 0);
      assert.doesNotMatch(
        quick.reads,
        /progress_logs|okr_node_people|okr_logs/,
      );
      await root.query(
        "UPDATE app_state SET chat_policy=jsonb_set(chat_policy,'{categories,statistics}','false')",
      );
      const closed = await ask(admin, "查本周填写率");
      assert.match(closed.content, /填报统计未开放/);
      assert.equal(closed.reads, "");
      assert.equal(calls.length, 0);
      await root.query(
        "UPDATE app_state SET chat_policy=jsonb_set(chat_policy,'{categories,statistics}','true')",
      );
      const current = await ask(first, "本周进度完成情况");
      assert.match(current.content, /尚未截止.*无法核实/);
      assert.doesNotMatch(current.reads, /progress_logs/);
      const prior = await ask(first, "上周的日志原文");
      assert.match(prior.content, /联调阻塞/);
      assert.equal(prior.sources[0].versionId, releases[2].reportId);
      const lostNode = await ask(first, "上周 KR 用户留存的日志原文");
      assert.equal(lostNode.kind, "clarify");
      assert.deepEqual(lostNode.sources, []);
      assert.equal(lostNode.reads, "");
      plan = { kind: "relations", node: "结果 A" };
      const graph = await ask(first, "结果 A 支撑哪些目标");
      assert.equal(graph.sources[0].versionId, snapshotId);
      assert.equal(calls[1].graph.nodes[0].paths.length, 2);
      await root.query(
        "UPDATE app_state SET chat_policy=jsonb_set(chat_policy,'{categories,logs}','false')",
      );
      const multi = await root.query(
        "UPDATE okr_nodes SET dept='研发；测试' WHERE snapshot_id=(SELECT due_snapshot_id FROM okr_week_versions WHERE id=$1) AND record_id='A'",
        [releases[2].weekVersionId],
      );
      assert.equal(multi.rowCount, 1);
      plan = { kind: "weeks", dept: "测试", owner: "陈工" };
      const group = await ask(second, "上周测试部门负责人陈工的填写率");
      assert.match(group.content, /1\/1.*100\.0%/);
      assert.equal(group.sources[0].dept, "测试");
      assert.equal(group.sources[0].owner, "person:p1");
      assert.doesNotMatch(group.reads, /okr_logs|report_page_krs/);
      plan = { kind: "weeks" };
      const mixed = await ask(second, "上周填写率和日志正文");
      assert.match(mixed.content, /3\/3.*100\.0%.*未开放/s);
      assert.doesNotMatch(mixed.reads, /okr_logs|report_page_krs/);
      await root.query(
        "UPDATE app_state SET chat_policy=jsonb_set(chat_policy,'{categories,logs}','true')",
      );
      const { queryAgentWeeks, queryAgentProgress, verifyAgentSources } =
        await import("../lib/agent-evidence");
      // Compare the original member projection and jsonb log order with the
      // isolated reader, then recheck the same pins after revocation.
      const refs = (await queryAgentWeeks(job, "published")).reports.map(
        (r) => r.source,
      );
      assert.equal(refs.length, 2);
      assert.equal(await verifyAgentSources(first, refs), true);
      const progress = await queryAgentProgress(admin);
      assert.equal(progress.length, 2);
      for (const { source, log } of progress) {
        const {
          rows: [original],
        } = await root.query(
          `SELECT item FROM report_page_krs k
          CROSS JOIN LATERAL jsonb_array_elements(k.legacy_logs) AS l(item)
          WHERE k.report_id=$1 AND k.kr_id=$2 AND item->>'recordId'=$3`,
          [source.reportId, source.krId, source.logId],
        );
        assert.equal(JSON.stringify(log), JSON.stringify(original.item));
      }
      const risk = "对比最近两期周报风险，结合本周进度排序";
      for (const user of [first, admin]) {
        const answer = await ask(user, risk);
        assert.match(answer.content, /新增阻塞/);
        assert.equal(answer.agent.previews.length, user === admin ? 2 : 0);
        assert.equal(calls.length, 0);
        if (user !== admin) {
          assert.doesNotMatch(answer.reads, /progress_logs/);
          for (const filter of ["仅看采购部", "只看陈工的"]) {
            const selected = await ask(user, filter, answer.conversationId);
            assert.deepEqual(selected.sources, []);
            assert.match(selected.content, /指定.*范围/);
            assert.doesNotMatch(selected.content, /联调|结果 A/);
            assert.equal(calls.length, 0);
          }
        }
      }
      process.env.OKR_AGENT_MODEL_APPROVAL = JSON.stringify({
        id: run.modelId,
        version: 1,
        baseUrl: model.baseUrl,
        model: model.model,
      });
      const ranked = await ask(admin, risk);
      assert.equal(ranked.agent.previews[0].krId, "B");
      assert.equal(calls.length, 1);
      assert.deepEqual(
        calls[0].map((item: object) => Object.keys(item).sort()),
        [
          ["date", "id", "progress"],
          ["date", "id", "progress"],
        ],
      );
      await root.query(
        "UPDATE app_state SET chat_policy=jsonb_set(chat_policy,'{categories,progress}','false')",
      );
      const limited = await ask(admin, risk);
      assert.match(limited.content, /未发布当期进度未开放/);
      assert.deepEqual(limited.agent.previews, []);
      assert.doesNotMatch(limited.reads, /progress_logs/);
      assert.equal(calls.length, 0);
      await t.test("当轮关闭的预览不能因中途发布而恢复", async (sub) => {
        const original = pool.query.bind(pool);
        let changed = false,
          enable = true;
        sub.mock.method(
          pool,
          "query",
          async (sql: string, ...args: unknown[]) => {
            const result = await Reflect.apply(original, pool, [sql, ...args]);
            if (
              !changed &&
              sql.startsWith("SELECT chat_policy FROM app_state")
            ) {
              changed = true;
              await root.query(
                "UPDATE app_state SET chat_policy=jsonb_set(chat_policy,'{categories,progress}',to_jsonb($1::boolean))",
                [enable],
              );
            }
            return result;
          },
        );
        const pending = await ask(admin, risk);
        assert.ok(changed);
        assert.deepEqual(pending.agent.previews, []);
        assert.doesNotMatch(pending.reads, /progress_logs/);
        assert.equal(calls.length, 0);
        assert.equal((await ask(admin, risk)).agent.previews.length, 2);
        changed = false;
        enable = false;
        const revoked = await ask(admin, risk);
        assert.ok(changed);
        assert.deepEqual(revoked.agent.previews, []);
        assert.doesNotMatch(revoked.reads, /progress_logs/);
        assert.equal(calls.length, 0);
      });
      await root.query("DELETE FROM publications WHERE report_id=$1", [
        releases[1].reportId,
      ]);
      assert.equal(await verifyAgentSources(first, refs), false);
      const gap = await ask(admin, risk);
      assert.match(gap.content, /缺期.*不可比/);
      assert.ok(gap.content.includes(releases[1].cutoffDate));
      assert.doesNotMatch(gap.content, /新增阻塞|持续阻塞/);
      assert.equal(calls.length, 0);
      const data = snapshot();
      data.graph.nodes.k3.status = "进行中";
      data.graph.nodes.k3.owner = "另一位";
      const report = await generate(
        data,
        run,
        model,
        defaultSystemInstruction,
        1,
        async () => {},
        mockModel(),
      );
      const version = randomUUID();
      await root.query("INSERT INTO snapshots(id,data) VALUES($1,$2)", [
        run.snapshotId,
        data,
      ]);
      await root.query(
        "INSERT INTO reports(id,snapshot_id,data) VALUES($1,$2,$3)",
        [version, run.snapshotId, report],
      );
      await root.query(
        "INSERT INTO publications(id,report_id,admin_id) VALUES(gen_random_uuid(),$1,$2)",
        [version, admin.accountId],
      );
      await root.query("UPDATE app_state SET report_id=$1", [version]);
      const scope = await ask(first, "这周进度日志填报人数是多少？");
      assert.match(
        scope.content,
        /尚未截止.*无法核实.*按日报告.*2026-10-26 至 2026-11-01/,
      );
      assert.equal(scope.sources[0].versionId, version);
      assert.doesNotMatch(scope.reads, /author_counts|progress_logs|okr_logs/);
      assert.equal(calls.length, 0);
      plan = { kind: "stats", owner: "负责人" };
      const filtered = await ask(second, "当前已发布报告负责人还没填哪些");
      assert.match(
        filtered.content,
        /程序统计：共 2 个 KR，已填 2 个，未填 0 个/,
      );
      assert.equal(report.stats?.total, 3);
      assert.doesNotMatch(JSON.stringify(calls), /另一位/);
      assert.equal(filtered.sources[0].versionId, version);
      for (const [owner, expected] of [
        ["另一位", "0/1"],
        ["负责人", "2/2"],
        ["", "2/3"],
      ]) {
        plan = { kind: "stats", ...(owner && { owner }) };
        const rate = await ask(
          second,
          "当前已发布报告" + (owner ? owner + "的" : "") + "填写率",
        );
        assert.ok(rate.content.includes(expected));
        assert.equal(rate.sources[0].versionId, version);
        assert.equal(calls.length, 1);
      }
      await root.query(
        "UPDATE app_state SET chat_policy=jsonb_set(chat_policy,'{categories,logs}','false')",
      );
      plan = { kind: "stats" };
      const safe = await ask(second, "当前已发布报告填写率和日志原文");
      assert.match(safe.content, /2\/3.*66\.7%.*未开放/s);
      assert.doesNotMatch(safe.reads, /okr_logs|report_page_krs/);
      assert.equal(safe.sources[0].versionId, version);
      await root.query(
        "UPDATE app_state SET chat_policy=jsonb_set(chat_policy,'{categories,logs}','true')",
      );
      withdraw = version;
      plan = { kind: "stats", owner: "负责人" };
      const revoked = await ask(first, "当前已发布报告负责人还没填哪些");
      assert.notEqual(revoked.status, "completed");
      assert.deepEqual(revoked.sources, []);
      withdraw = undefined;
      await root.query("DELETE FROM chat_limits");
      await root.query(
        "UPDATE okr_log_authors SET person_id=NULL WHERE log_id LIKE 'log-2%'",
      );
      const unknown = await ask(first, "上周有几个人填写了进度日志");
      assert.match(unknown.content, /身份.*无法核实/);
      assert.doesNotMatch(unknown.content, /0 人/);
      await root.query(
        "UPDATE okr_logs SET body=' ' WHERE record_id LIKE 'log-2%'",
      );
      const zero = await ask(first, "上周有几个人填写了进度日志");
      assert.match(zero.content, /已核实 0 人/);
      assert.equal(zero.sources[0].versionId, releases[2].reportId);
      await root.query("DELETE FROM publications WHERE report_id=$1", [
        releases[2].reportId,
      ]);
      const unpublished = await ask(first, "上周有几个人填写了进度日志");
      assert.match(unpublished.content, /暂无已发布数据.*无法核实/);
      assert.doesNotMatch(unpublished.content, /0 人/);
      assert.doesNotMatch(
        unpublished.reads,
        /author_counts|progress_logs|okr_logs/,
      );
      const noWeek = await ask(first, "上周KR进展");
      assert.match(noWeek.content, /暂无已发布数据/);
      assert.deepEqual(noWeek.sources, []);
      await root.query("UPDATE app_state SET snapshot_id=NULL");
      const noGraph = await ask(first, "有哪些KR");
      assert.match(noGraph.content, /暂无.*关系图/);
      assert.doesNotMatch(noGraph.content, /0 个 KR/);
      delete process.env.OKR_QUERY_DATABASE_URL;
      const down = await ask(second, "查本周填写率");
      assert.match(down.error, /业务检索暂不可用/);
      assert.equal(down.reads, "");
      assert.equal((await ask(second, "请制定阅读计划")).content, "模拟回答");
    } finally {
      await pool.end();
    }
  });
});
