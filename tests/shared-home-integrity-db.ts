import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { applyMigrations } from "../lib/migrations";
import { encrypt } from "../lib/security";
import { normalize, sourceKey } from "../lib/feishu";
import { weeklySource } from "./database-fixtures";
import { seedAgent } from "./agent-fixtures";
import { generate } from "../lib/reports";
import { defaultSystemInstruction } from "../lib/system-instruction";
import { mockModel, modelInput, modelResponse, run } from "./fixtures";
import { writeSnapshot } from "../lib/okr-snapshot";
import { recoveryDatabase } from "./recovery-db";

test("共享投影、跨周与交付时的整批核对", async (t) => {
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
      const { first, admin, snapshotId } = await seedAgent(
        { query: pool.query.bind(pool), transaction },
        true,
        [],
        new Date(),
      );
      const {
        rows: [snapshot],
      } = await root.query(
        "SELECT data,source_config_id FROM snapshots WHERE id=$1",
        [snapshotId],
      );
      const raw = snapshot.data.raw;
      raw.people[0].fields.name = { users: [{ name: "陈工" }] };
      raw.keyResults[0].fields.title =
        "结果 A https://files.invalid/doc?X-Amz-Signature=HIDDEN_TITLE";
      raw.logs[0].fields.body = [
        { text: "正常记录", link: "https://files.invalid/doc" },
        { text: "https://synthetic:HIDDEN_URL@files.invalid/doc" },
        { text: "https://files.invalid/doc?Signature=HIDDEN_SIGNATURE" },
      ];
      raw.logs[0].fields.reportedProgress = [{ text: "75%" }];
      raw.logs[0].fields.krIds = { link_record_ids: ["A"] };
      delete raw.logs[1].fields.reportedProgress;
      raw.logs[1].fields.body =
        "工程完成率 120% https://files.invalid/plain；Authorization: Bearer HIDDEN_HEADER";
      raw.logs.push({
        record_id: "file",
        fields: {
          date: Date.now() - 120000,
          krIds: ["A"],
          body: "",
          author: ["p1"],
          attachments: [
            {
              name: "独立附件.pdf",
              url: "https://files.invalid/attachment",
              file_token: "HIDDEN_METADATA",
            },
          ],
        },
      });
      async function capture(
        source: typeof weeklySource,
        config: string,
        base: string,
        invalid = false,
        catalog?: typeof weeklySource.catalog,
      ) {
        const data = normalize(source, raw, {}, catalog);
        data.sourceKey = sourceKey(source, base);
        data.graph.snapshot.readStartedAt = data.extractedAt;
        if (invalid) {
          data.logs[0].body = "HIDDEN_OTHER_SOURCE";
          data.logs[0].reportedProgress = 99;
          data.graph.nodes.A.description = "HIDDEN_OTHER_SOURCE";
        }
        const id = randomUUID();
        await transaction(async (c) => {
          await writeSnapshot(c, id, data, config);
          await c.query("UPDATE app_state SET snapshot_id=$1", [id]);
        });
        return { id, data };
      }
      const original = await capture(
        weeklySource,
        snapshot.source_config_id,
        "test",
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
      let decision: unknown = { kind: "relations", node: "结果 B" };
      t.mock.method(
        globalThis,
        "fetch",
        async (url: string, init: RequestInit) => {
          assert.equal(url, "https://model.invalid/chat/completions");
          const input = modelInput(init);
          calls.push(input);
          return modelResponse(input.phase === "plan" ? decision : "模拟回答");
        },
      );
      async function request(user: typeof first, path: string, body?: unknown) {
        return handle(
          new Request(origin + "/api/" + path, {
            method: body ? "POST" : "GET",
            headers: { origin, cookie: "okr_session=" + user.token },
            body: body ? JSON.stringify(body) : undefined,
          }),
          path.split("/"),
        );
      }
      async function share(enabled: boolean) {
        const path = "admin/source-sharing";
        const state = await (await request(admin, path)).json();
        const p = await request(admin, path + "/preview", {
          revision: state.revision,
          target: enabled ? state.current.fingerprint : null,
        });
        assert.equal(p.status, 200);
        assert.equal(
          (
            await request(admin, path + "/publish", {
              ...(await p.json()),
              confirm: true,
            })
          ).status,
          200,
        );
        assert.equal(
          (await (await request(admin, path)).json()).shared,
          enabled,
        );
      }

      async function ask(content: string, conversationId?: string) {
        const response = await request(first, "chat", {
          requestId: randomUUID(),
          content,
          conversationId,
        });
        assert.equal(response.status, 200);
        const frames = (await response.text())
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        const result = frames.at(-1);
        assert.equal(result.status, "completed");
        return { ...frames[0], ...result };
      }
      await ask("结果 B 支撑哪些目标");
      assert.doesNotMatch(
        JSON.stringify(calls),
        /ownerIds|versionId|reportId|weekVersionId|陈工|同名/,
      );
      calls.length = 0;
      await share(true);
      const { businessQueries } = await import("../lib/query-db");
      for (const table of ["shared_nodes", "shared_logs", "shared_people"]) {
        const rows = await businessQueries.read(
          async (db) =>
            (await db.query("SELECT * FROM query_api." + table)).rows,
        );
        assert.ok(rows.length);
        assert.doesNotMatch(JSON.stringify(rows), /HIDDEN_/);
      }
      const q = "本周进度日志原文";
      const firstLog = await ask(q);
      assert.match(firstLog.content, /正常记录.*https:\/\/files.invalid\/doc/);
      assert.doesNotMatch(JSON.stringify(firstLog), /HIDDEN_/);
      const proof = await request(first, "chat/sources/" + firstLog.answerId);
      assert.equal(proof.status, 200);
      assert.doesNotMatch(await proof.text(), /HIDDEN_/);
      assert.match((await ask("有哪些附件")).content, /独立附件.pdf/);
      await root.query("DELETE FROM chat_limits");
      assert.match(
        (await ask("本周有哪些链接")).content,
        /files.invalid\/plain/,
      );
      assert.match((await ask("查询本周进度日志")).content, /自报 75%/);
      assert.doesNotMatch(firstLog.content, /自报 120%/);
      for (const prefix of ["查", "查查", "查询"])
        assert.match((await ask(prefix + "本周填写率")).content, /66.7%/);
      assert.match((await ask("目标 B 下有哪些 KR")).content, /共 2 项/);
      assert.match((await ask("结果 B 支撑哪些目标")).content, /支撑 目标 B/);
      await root.query("DELETE FROM chat_limits");
      const count = await ask("本周有几个人填写了进度日志");
      assert.match(count.content, /已核实 1 人/);
      assert.match(
        (await ask("上周呢", count.conversationId)).content,
        /已发布周报/,
      );
      assert.match(
        (await ask("那本周呢", count.conversationId)).content,
        /已核实 1 人/,
      );
      const both = await ask("本周和上周进度日志");
      assert.match(both.content, /正常记录[\s\S]*上周[\s\S]*已发布/);
      assert.equal(calls.length, 0);
      await ask("帮我制定读书计划", firstLog.conversationId);
      await ask(q, firstLog.conversationId);
      let reads = 0;
      const read = businessQueries.read;
      const revoke = t.mock.method(
        businessQueries,
        "read",
        async <T>(fn: Parameters<typeof read<T>>[0]) => {
          const value = await read(fn);
          if (++reads === 2) await share(false);
          return value;
        },
      );
      const history = await (
        await request(first, "conversations/" + firstLog.conversationId)
      ).text();
      revoke.mock.restore();
      assert.equal(reads, 2);
      assert.match(history, /模拟回答/);
      assert.doesNotMatch(history, /正常记录|HIDDEN_/);
      const messages = JSON.parse(history).messages;
      assert.equal(
        messages.filter(
          (m: { expiredSource?: string }) => m.expiredSource === "shared",
        ).length,
        2,
      );
      assert.ok(
        messages.every((m: { sources: unknown[] }) => m.sources.length === 0),
      );
      await root.query("DELETE FROM chat_limits");
      const date = original.data.logs[0].date;
      const report = await generate(
        original.data,
        { ...run, snapshotId: original.id, start: date, end: date },
        model,
        defaultSystemInstruction,
        1,
        async () => {},
        mockModel(),
      );
      const version = randomUUID();
      await root.query(
        "INSERT INTO reports(id,snapshot_id,data) VALUES($1,$2,$3)",
        [version, original.id, report],
      );
      await root.query(
        "INSERT INTO publications(id,report_id,admin_id) VALUES(gen_random_uuid(),$1,$2)",
        [version, admin.accountId],
      );
      await root.query("UPDATE app_state SET report_id=$1", [version]);
      const newer = await capture(
        weeklySource,
        snapshot.source_config_id,
        "test",
      );
      await share(true);
      calls.length = 0;
      decision = { kind: "logs", node: "结果 A" };
      const publication = await ask("已发布报告中结果 A 的风险");
      const pending = await ask("已发布报告中结果 A 的风险");
      assert.equal(publication.sources[0].versionId, version);
      assert.match(publication.content, /正常记录/);
      decision = { kind: "relations", node: "引用1" };
      const follow = "它支撑哪个目标？";
      const linked = await ask(follow, publication.conversationId);
      assert.equal(linked.sources[0].versionId, newer.id);
      assert.doesNotMatch(
        JSON.stringify([publication, linked, calls]),
        /HIDDEN_/,
      );
      assert.doesNotMatch(JSON.stringify(calls), /ownerIds|versionId|reportId/);
      const other = {
        ...weeklySource,
        url: "https://example.feishu.cn/base/next",
      };
      const config = randomUUID();
      await root.query(
        "INSERT INTO configurations(id,kind,version,name,data) VALUES($1,'source',2,'模拟',$2)",
        [config, other],
      );
      await capture(other, config, "next");
      await share(true);
      calls.length = 0;
      assert.deepEqual((await ask(follow, pending.conversationId)).sources, []);
      decision = { kind: "logs", node: "结果 A", includeRelations: true };
      assert.deepEqual(
        (await ask("已发布报告中结果 A 的日志和路径")).sources,
        [],
      );
      assert.ok(!calls.some((c) => c.phase === "answer"));
      await root.query("DELETE FROM chat_limits");
      const otherLog = await ask("查看已同步的进度日志");
      assert.match(otherLog.content, /正常记录/);
      assert.deepEqual(
        (await ask("上周呢", otherLog.conversationId)).sources,
        [],
      );
      // Legacy snapshots had no writer validation. Corrupt only the two
      // derived copies, keeping the original cells unchanged.
      await root.query(
        `UPDATE snapshots SET data=jsonb_set(data,'{graph,nodes,C,status}','"已结束"') WHERE id=(SELECT snapshot_id FROM app_state WHERE id=1)`,
      );
      await root.query(
        "UPDATE okr_nodes SET status='已结束' WHERE record_id='C' AND snapshot_id=(SELECT snapshot_id FROM app_state WHERE id=1)",
      );
      assert.equal((await ask("有哪些KR")).kind, "unavailable");
      await capture(other, config, "next", true);
      assert.equal((await ask("共享来源的进度日志摘要")).kind, "unavailable");
      assert.equal((await ask("有哪些KR")).kind, "unavailable");
      assert.equal(
        (await request(first, "chat/sources/" + otherLog.answerId)).status,
        404,
      );
      await root.query("DELETE FROM chat_limits");
      const mapped = structuredClone(weeklySource);
      mapped.tables.keyResults.fields.dept.type = 19;
      const mappedId = randomUUID();
      await root.query(
        "INSERT INTO configurations(id,kind,version,name,data) VALUES($1,'source',3,'模拟',$2)",
        [mappedId, mapped],
      );
      const catalog = {
        tables: [
          {
            table_id: mapped.tables.keyResults.id,
            name: "结果",
            fields: [
              {
                field_id: "status",
                field_name: "状态",
                type: 3,
                property: { options: [{ id: "optRunning", name: "进行中" }] },
              },
              { field_id: "dept", field_name: "部门", type: 19 },
            ],
          },
          {
            table_id: mapped.tables.people.id,
            name: "成员",
            fields: [
              {
                field_id: "team",
                field_name: "部门",
                type: 3,
                property: {
                  options: [
                    { id: "optRunning", name: "其他含义" },
                    { id: "optDeptOne", name: "研发" },
                    { id: "optDeptTwo", name: "测试" },
                  ],
                },
              },
            ],
          },
        ],
      };
      const c = raw.keyResults[2].fields;
      c.status = { value: [{ text: "optRunning" }] };
      c.dept = { value: ["optDeptOne", { text: "optDeptTwo" }, "optDeptOne"] };
      c.objectiveIds = [];
      raw.objectives[0].fields.krIds = [{ link_record_ids: ["C"] }];
      raw.logs[0].fields.krIds = [{ link_record_ids: ["A"] }];
      const clean = await capture(mapped, mappedId, "test", false, catalog);
      await share(true);
      const relationship = "结果 C 支撑哪些目标";
      const scoped = await ask(relationship);
      assert.match(scoped.content, /进行中.*研发；测试.*支撑 目标 A/);
      assert.doesNotMatch(
        scoped.content,
        /optRunning|其他含义|目标 B|研发；测试；研发/,
      );
      assert.match((await ask("本周填写率")).content, /应填 3，已填 2/);
      // A pre-validation capture may have internally consistent but
      // unsupported children/edges. Test both extra and missing edges.
      await root.query(
        `UPDATE snapshots SET data=jsonb_set(data,'{graph,nodes,o2,children}',(data#>'{graph,nodes,o2,children}')||'["C"]') WHERE id=$1`,
        [clean.id],
      );
      await root.query(
        `INSERT INTO okr_edges(snapshot_id,parent_id,child_id,parent_kind,child_kind,child_position,parent_position)
        VALUES($1,'o2','C','o','k',99,1)`,
        [clean.id],
      );
      assert.deepEqual((await ask(relationship)).sources, []);
      assert.equal((await ask("本周填写率")).kind, "unavailable");
      assert.equal(
        (await request(first, "chat/sources/" + scoped.answerId)).status,
        404,
      );
      const restored = await capture(mapped, mappedId, "test", false, catalog);
      await root.query(
        "DELETE FROM okr_edges WHERE snapshot_id=$1 AND parent_id='o1' AND child_id='C'",
        [restored.id],
      );
      await root.query(
        `UPDATE snapshots SET data=jsonb_set(data,'{graph,nodes,o1,children}',(data#>'{graph,nodes,o1,children}')-'C') WHERE id=$1`,
        [restored.id],
      );
      assert.equal((await ask(relationship)).kind, "unavailable");
      await capture(mapped, mappedId, "test", false, catalog);
      await root.query("DELETE FROM chat_limits");
      decision = { kind: "logs", node: "结果 A" };
      for (const withdrawReport of [false, true]) {
        const published = await ask("已发布报告中结果 A 的风险");
        const shared = await ask(q, published.conversationId);
        const ordinary = await ask(
          "帮我制定读书计划",
          published.conversationId,
        );
        assert.equal(published.sources[0].versionId, version);
        assert.equal(shared.sources[0].type, "shared");
        let checked = false;
        const hook = t.mock.method(
          businessQueries,
          "read",
          async <T>(fn: Parameters<typeof read<T>>[0]) => {
            const result = await read(fn);
            if (!checked) {
              checked = true;
              if (withdrawReport)
                await root.query(
                  "DELETE FROM publications WHERE report_id=$1",
                  [version],
                );
              await share(false);
            }
            return result;
          },
        );
        const history = await (
          await request(first, "conversations/" + published.conversationId)
        ).json();
        hook.mock.restore();
        assert.ok(checked);
        const answers = history.messages.filter(
          (m: { role: string }) => m.role === "assistant",
        );
        assert.equal(
          answers[0].sources[0]?.versionId,
          withdrawReport ? undefined : version,
        );
        assert.equal(
          answers[0].expiredSource,
          withdrawReport ? "report" : undefined,
        );
        assert.equal(answers[1].expiredSource, "shared");
        assert.deepEqual(answers[1].sources, []);
        assert.equal(answers[2].content, ordinary.content);
        if (!withdrawReport) await share(true);
      }
    } finally {
      await pool.end();
    }
  });
});
