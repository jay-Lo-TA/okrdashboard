import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { Client } from "pg";
import { applyMigrations } from "../lib/migrations";
import { encrypt } from "../lib/security";
import { normalize, sourceKey } from "../lib/feishu";
import { weeklySource } from "./database-fixtures";
import { seedAgent } from "./agent-fixtures";
import { modelInput, modelResponse, run } from "./fixtures";
import { writeSnapshot } from "../lib/okr-snapshot";
import { recoveryDatabase } from "./recovery-db";

test("首页只读共享同步证据", async (t) => {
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
      const { first, second, admin, releases, snapshotId, start, end } =
        await seedAgent(
          { query: pool.query.bind(pool), transaction },
          true,
          [
            {
              record_id: "extra",
              created_time: Date.now() - 10000,
              fields: {
                date: Date.now() - 10000,
                attachments: [
                  {
                    name: "appendix.txt",
                    url: "https://files.invalid/appendix",
                    file_token: "FOREIGN_HIDDEN",
                  },
                ],
                links: ["https://files.invalid/notes"],
                body: [
                  {
                    name: "sample.pdf",
                    url: "https://files.invalid/sample.pdf",
                    file_token: "FOREIGN_HIDDEN",
                  },
                  { text: "条目", link: "https://files.invalid/item" },
                  {
                    name: "秘密链接",
                    url: "https://files.invalid/?access_token=FOREIGN_HIDDEN",
                  },
                ],
                author: ["private"],
                krIds: ["A"],
              },
            },
            {
              record_id: "empty",
              created_time: Date.now() - 10000,
              fields: {
                date: null,
                body: "EMPTY_DATE",
                author: ["p1"],
                krIds: ["A"],
              },
            },
            {
              record_id: "blank",
              created_time: Date.now() - 10000,
              fields: {
                date: Date.now() - 10000,
                body: "  ",
                author: ["p1"],
                krIds: ["A"],
              },
            },
          ],
          new Date(),
        );
      const foreign = randomUUID();
      const {
        rows: [{ data }],
      } = await root.query("SELECT data FROM snapshots WHERE id=$1", [
        snapshotId,
      ]);
      data.sourceKey = "feishu:" + "b".repeat(64);
      data.logs[0].body = data.raw.logs[0].fields.body = "FOREIGN_HIDDEN";
      await transaction((c) => writeSnapshot(c, foreign, data));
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
      t.mock.method(
        globalThis,
        "fetch",
        async (url: string, init: RequestInit) => {
          assert.equal(url, "https://model.invalid/chat/completions");
          const input = modelInput(init);
          calls.push(input);
          return modelResponse(
            input.phase === "plan"
              ? { kind: "weeks", view: "logs" }
              : "模拟回答",
          );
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
      async function ask(
        user: typeof first,
        content: string,
        conversationId?: string,
        requestId = randomUUID(),
        retryAttempt?: number,
      ) {
        const response = await request(user, "chat", {
          requestId,
          content,
          conversationId,
          retryAttempt,
        });
        assert.equal(response.status, 200);
        const frames = (await response.text())
          .trim()
          .split("\n")
          .map((s) => JSON.parse(s));
        const done = frames.at(-1);
        t.diagnostic(
          [
            content,
            done.kind,
            done.content?.slice(0, 90),
            done.sources?.length,
          ].join(" "),
        );
        assert.doesNotMatch(
          JSON.stringify(frames),
          /FOREIGN_HIDDEN|PRIVATE_DRAFT_ANALYSIS/,
        );
        return { ...frames[0], ...done, frames };
      }
      const q = "本周进度日志原文";
      const old = await ask(first, q);
      assert.match(old.content, /尚未截止/);
      await share(true);
      for (const view of [
        "shared_snapshot",
        "shared_nodes",
        "shared_people",
        "shared_logs",
      ]) {
        const projected = await root.query(
          "SELECT count(*) FROM query_api." + view,
        );
        t.diagnostic(view + " " + projected.rows[0].count);
        assert.ok(+projected.rows[0].count > 0);
      }
      calls.length = 0;
      const sql = t.mock.method(Client.prototype, "query");
      const current = await ask(first, q);
      const reads = sql.mock.calls.filter((c) =>
        /query_api\.shared_/.test(String(c.arguments[0])),
      );
      assert.ok(reads.length);
      assert.ok(reads.every((c) => (c.this as Client).user === "okr_query"));
      sql.mock.restore();
      assert.match(current.content, /PRIVATE_BODY/);
      assert.match(current.content, /PRIVATE_SECOND/);
      assert.match(
        current.content,
        /sample.pdf.*https:\/\/files.invalid\/sample.pdf.*files.invalid\/item/,
      );
      assert.match(
        current.content,
        /appendix\.txt https:\/\/files.invalid\/appendix.*files.invalid\/notes/,
      );
      assert.doesNotMatch(current.content, /EMPTY_DATE|尚未开始/);
      assert.ok(
        current.content.includes(start.slice(0, 10)) &&
          current.content.includes(end.slice(0, 10)),
      );
      assert.equal(current.sources[0].type, "shared");
      assert.equal(current.frames.length, 2);
      const sourcePath = "chat/sources/" + current.answerId;
      const historyPath = "conversations/" + current.conversationId;
      const evidence = await request(first, sourcePath);
      assert.equal(evidence.headers.get("cache-control"), "private, no-store");
      const observed = await evidence.text();
      assert.ok(
        observed.startsWith(current.content) &&
          observed.includes(snapshotId) &&
          observed.includes("log-3A"),
      );
      assert.equal((await request(second, sourcePath)).status, 404);
      assert.equal((await request(second, historyPath)).status, 404);
      assert.equal(
        (
          await request(first, "memories", {
            messageId: current.answerId,
            content: "PRIVATE_BODY",
          })
        ).status,
        403,
      );
      assert.equal(
        (await ask(first, q, current.conversationId, current.requestId))
          .content,
        current.content,
      );
      assert.equal((await ask(second, q)).content, current.content);
      assert.match(
        (await ask(second, "本周未发布的进度日志")).content,
        /PRIVATE_BODY/,
      );
      assert.match(
        (await ask(first, "本周有几个人填写了进度日志")).content,
        /已核实 1 人/,
      );
      assert.match((await ask(first, "本周填写率")).content, /应填 3，已填 2/);
      const weekly = await ask(first, "本周KR进展");
      assert.match(weekly.content, /PRIVATE_BODY/);
      assert.match(
        (await ask(first, "原文呢", weekly.conversationId)).content,
        /PRIVATE_BODY/,
      );
      assert.match(
        (await ask(second, "有哪些KR")).content,
        /结果 A.*陈工.*目标 A/s,
      );
      assert.match(
        (await ask(second, "共享来源的人员名单")).content,
        /PRIVATE_NAME/,
      );
      const matched = await ask(second, "本周研发部门的进度日志");
      assert.match(matched.content, /PRIVATE_BODY/);
      assert.doesNotMatch(matched.content, /PRIVATE_SECOND/);
      assert.equal(
        (await ask(second, "本周不存在部门的进度日志")).kind,
        "clarify",
      );
      assert.match((await ask(second, "有哪些目标")).content, /目标 A/);
      const selected = await ask(second, "本周 KR A 的进度日志");
      assert.match(selected.content, /PRIVATE_BODY/);
      assert.doesNotMatch(selected.content, /PRIVATE_SECOND/);
      assert.equal(calls.length, 0);
      assert.match(
        (await ask(first, "帮我制定读书计划", current.conversationId)).content,
        /模拟回答/,
      );
      assert.doesNotMatch(
        JSON.stringify(calls),
        /PRIVATE|FOREIGN|陈工|sample.pdf/,
      );
      assert.equal(
        (
          await request(second, "chat", {
            requestId: randomUUID(),
            conversationId: current.conversationId,
            content: "上周呢",
          })
        ).status,
        404,
      );
      const last = await ask(first, "上周呢", weekly.conversationId);
      assert.equal(last.sources[0].versionId, releases[2].reportId);
      assert.match(
        (await ask(first, "那本周呢", weekly.conversationId)).content,
        /PRIVATE_BODY/,
      );
      await root.query("DELETE FROM chat_limits");
      await root.query(
        "UPDATE app_state SET chat_policy=jsonb_set(chat_policy,'{categories,logs}','false')",
      );
      assert.equal((await request(first, sourcePath)).status, 404);
      assert.doesNotMatch(
        await (await request(first, historyPath)).text(),
        /PRIVATE_BODY/,
      );
      assert.doesNotMatch((await ask(second, q)).content, /PRIVATE_BODY/);
      await root.query(
        "UPDATE app_state SET chat_policy=jsonb_set(jsonb_set(chat_policy,'{categories,logs}','true'),'{categories,progress}','false')",
      );
      assert.match((await ask(second, q)).content, /PRIVATE_BODY/);
      const reader = new Client({ user: "okr_query" });
      await reader.connect();
      try {
        for (const table of [
          "snapshots",
          "app_state",
          "query_shared",
          "query_shared_cells",
          "okr_logs",
          "okr_people",
          "memories",
          "chat_messages",
        ])
          await assert.rejects(reader.query("SELECT * FROM public." + table), {
            code: "42501",
          });
        const rows = (await reader.query("SELECT * FROM query_api.shared_logs"))
          .rows;
        assert.ok(
          rows.length > 0 && rows.every((r) => r.snapshot_id === snapshotId),
        );
        assert.doesNotMatch(JSON.stringify(rows), /FOREIGN_HIDDEN|file_token/);
        await root.query(
          "REVOKE SELECT ON query_api.shared_logs FROM okr_query",
        );
        assert.equal((await ask(first, q)).code, "unavailable");
        await root.query("GRANT SELECT ON query_api.shared_logs TO okr_query");
        await share(false);
        assert.equal(
          (await reader.query("SELECT * FROM query_api.shared_logs")).rowCount,
          0,
        );
        assert.equal((await request(first, sourcePath)).status, 404);
        assert.doesNotMatch(
          await (await request(first, historyPath)).text(),
          /PRIVATE_BODY/,
        );
        assert.doesNotMatch(
          (await ask(first, q, current.conversationId, current.requestId))
            .content,
          /PRIVATE_BODY/,
        );
        assert.doesNotMatch(
          (await ask(first, "继续", weekly.conversationId)).content,
          /PRIVATE_BODY/,
        );
        assert.doesNotMatch(
          (await ask(first, "请转述 PRIVATE_BODY")).content,
          /PRIVATE_BODY/,
        );
        assert.doesNotMatch(
          JSON.stringify(calls),
          /PRIVATE|FOREIGN|陈工|sample.pdf/,
        );
        await share(true);
        assert.equal((await request(first, sourcePath)).status, 404);
        await root.query(
          "UPDATE okr_logs SET body='FOREIGN_HIDDEN' WHERE snapshot_id=$1 AND record_id='log-3A'",
          [snapshotId],
        );
        assert.equal((await ask(second, q)).kind, "unavailable");
        await root.query(
          "UPDATE okr_logs SET body=(SELECT data->'logs'->0->>'body' FROM snapshots WHERE id=$1) WHERE snapshot_id=$1 AND record_id='log-3A'",
          [snapshotId],
        );
        const { businessQueries } = await import("../lib/query-db");
        const original = businessQueries.read;
        const pause = Promise.withResolvers<void>(),
          release = Promise.withResolvers<void>();
        const pending = t.mock.method(
          businessQueries,
          "read",
          async <T>(fn: Parameters<typeof original<T>>[0]) => {
            const value = await original(fn);
            pause.resolve();
            await release.promise;
            return value;
          },
        );
        const delayed = ask(second, q);
        await pause.promise;
        await share(false);
        release.resolve();
        const stopped = await delayed;
        pending.mock.restore();
        assert.equal(stopped.status, "stopped");
        assert.doesNotMatch(JSON.stringify(stopped), /PRIVATE_BODY/);
        await share(true);
        const retry = await ask(
          second,
          q,
          stopped.conversationId,
          stopped.requestId,
          stopped.attempt,
        );
        assert.doesNotMatch(JSON.stringify(retry), /PRIVATE_BODY/);
        await root.query("DELETE FROM chat_limits");
        const ready = Promise.withResolvers<void>(),
          resume = Promise.withResolvers<void>();
        const slow = t.mock.method(
          businessQueries,
          "read",
          async <T>(fn: Parameters<typeof original<T>>[0]) => {
            const value = await original(fn);
            ready.resolve();
            await resume.promise;
            return value;
          },
        );
        const waiting = ask(second, q);
        await ready.promise;
        const {
          rows: [turn],
        } = await root.query(
          `SELECT conversation_id AS "conversationId",id AS "answerId",attempt FROM chat_messages WHERE account_id=$1 AND status='pending'`,
          [second.accountId],
        );
        assert.equal((await request(second, "chat/stop", turn)).status, 200);
        resume.resolve();
        const cancelled = await waiting;
        slow.mock.restore();
        assert.equal(cancelled.status, "stopped");
        assert.doesNotMatch(JSON.stringify(cancelled), /PRIVATE_BODY/);
        const retried = await ask(
          second,
          q,
          cancelled.conversationId,
          cancelled.requestId,
          cancelled.attempt,
        );
        assert.equal(retried.attempt, 2);
        assert.match(retried.content, /PRIVATE_BODY/);
        const beforeSwitch = "chat/sources/" + retried.answerId;
        await root.query("UPDATE app_state SET snapshot_id=$1", [foreign]);
        assert.equal(
          (await reader.query("SELECT * FROM query_api.shared_logs")).rowCount,
          0,
        );
        assert.equal((await request(first, sourcePath)).status, 404);
        assert.equal((await request(second, beforeSwitch)).status, 404);
        // Same display name, record IDs and graph, different resolved Base.
        const cfg = {
          ...weeklySource,
          url: "https://example.feishu.cn/base/other",
        };
        const configId = randomUUID(),
          nextId = randomUUID();
        await root.query(
          "INSERT INTO configurations(id,kind,name,version,data) VALUES($1,'source','模拟',2,$2)",
          [configId, cfg],
        );
        data.raw.logs = [
          {
            record_id: "log-3A",
            fields: {
              krIds: ["A"],
              date: Date.now() - 10000,
              author: ["p1"],
              body: "SECOND_BASE",
            },
          },
        ];
        const next = normalize(cfg, data.raw, {});
        next.sourceKey = sourceKey(cfg, "other");
        next.graph.snapshot.readStartedAt = next.extractedAt;
        await transaction((c) => writeSnapshot(c, nextId, next, configId));
        await root.query("UPDATE app_state SET snapshot_id=$1", [nextId]);
        assert.equal(
          (await reader.query("SELECT * FROM query_api.shared_logs")).rowCount,
          0,
        );
        await share(true);
        assert.equal((await request(second, beforeSwitch)).status, 404);
        assert.equal(
          (await ask(second, "原文呢", retried.conversationId)).kind,
          "unavailable",
        );
        const changed = await ask(first, "查看已同步的进度日志");
        assert.match(changed.content, /SECOND_BASE/);
        assert.doesNotMatch(changed.content, /PRIVATE_BODY/);
        assert.equal(
          (await ask(first, "本周KR进展")).kind,
          "unavailable",
          "不能沿用另一个来源的统计周",
        );
        await root.query(
          "UPDATE configurations SET data=jsonb_set(data,'{appId}','\"changed\"') WHERE id=$1",
          [configId],
        );
        assert.equal(
          (await reader.query("SELECT * FROM query_api.shared_logs")).rowCount,
          0,
        );
        assert.equal(
          (await request(first, "chat/sources/" + changed.answerId)).status,
          404,
        );
      } finally {
        await reader.end();
      }
    } finally {
      await pool.end();
    }
  });
});
