import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { applyMigrations } from "../lib/migrations";
import { evaluateRules } from "../lib/chat-review";
import { encrypt } from "../lib/security";
import { normalize } from "../lib/feishu";
import { weeklySource } from "./database-fixtures";
import { seedAgent } from "./agent-fixtures";
import { modelInput, modelResponse, run } from "./fixtures";
import { writeSnapshot } from "../lib/okr-snapshot";
import { recoveryDatabase } from "./recovery-db";

test("首页按已核实的实际提交人与 KR 汇总", async (t) => {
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
      const { first, second, admin, start, end, snapshotId } = await seedAgent(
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
      const { raw } = snapshot.data;
      raw.people.push({ record_id: "other", fields: { name: "同名" } });
      function row(
        id: string,
        author: string[],
        krIds: string[],
        date: number | null = Date.parse(start),
        body = "BODY_NEVER_SEND",
      ) {
        return { record_id: id, fields: { date, author, krIds, body } };
      }
      const logs = [
        row("first", ["p2"], ["A", "B"]),
        row("duplicate", ["p2"], ["A"], Date.parse(start) + 1),
        row("second", ["other"], ["A"], Date.parse(end) - 1),
        row("edge", ["p3"], ["X"], Date.parse(end)),
        row("early", ["p3"], ["X"], Date.parse(start) - 1),
        row("blank", ["p3"], ["X"], Date.parse(start), "  "),
        row("empty", ["p3"], ["X"], null),
        row("unknown", [], ["C"]),
        row("unlinked", ["p1"], []),
      ];
      async function capture(rows: typeof logs) {
        const data = normalize(weeklySource, { ...raw, logs: rows }, {});
        data.sourceKey = snapshot.data.sourceKey;
        data.graph.snapshot.readStartedAt = data.extractedAt;
        const id = randomUUID();
        await transaction(async (db) => {
          await writeSnapshot(db, id, data, snapshot.source_config_id);
          await db.query("UPDATE app_state SET snapshot_id=$1", [id]);
        });
      }
      await capture(logs);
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
            input.rules
              ? {
                  matches: [],
                  decisions: input.samples?.map(
                    (sample: { id: string; text: string }) => [
                      sample.id,
                      sample.text.includes("负责的"),
                    ],
                  ),
                }
              : input.phase === "plan"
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

        assert.doesNotMatch(JSON.stringify(frames), /BODY_NEVER_SEND/);
        return { ...frames[0], ...done };
      }
      const q = "本周提交进度日志有哪些负责人，对应的KR是哪几条";
      assert.match((await ask(first, q)).content, /未指定.*共享来源/);
      assert.equal(
        (await request(second, "admin/source-sharing/preview", {})).status,
        403,
      );
      await share(true);
      const result = await ask(first, q);
      assert.equal(result.sources[0].type, "shared");
      const expected = result.content;
      t.diagnostic(expected);
      assert.match(expected, /北京时间.*同步.*尚未截止.*未发布/s);
      assert.match(expected, /已核实 3 位实际提交人.*共 5 项/s);
      assert.match(
        expected,
        /实际提交人 · 同名（同名 2）.*结果 A.*KR 负责人 · 陈工；联合负责人.*结果 B.*KR 负责人 · 同名（同名 2）/s,
      );
      assert.match(expected, /实际提交人 · 同名（同名 1）.*结果 A/s);
      assert.equal(expected.match(/结果 A/g)?.length, 2);
      assert.match(expected, /身份未核实.*结果 C.*未注明/s);
      assert.match(expected, /陈工.*未关联可核实的 KR/s);
      assert.doesNotMatch(expected, /结果 X|BODY_NEVER_SEND|p2|other/);
      assert.equal(
        (await ask(second, "这周谁填了进度日志，分别对应哪些关键结果？"))
          .content,
        expected,
      );
      assert.equal(
        (await ask(first, q, result.conversationId, result.requestId)).content,
        expected,
      );
      const prior = await ask(first, "上周呢", result.conversationId);
      assert.match(prior.content, /上周取自同源.*已发布/);
      const back = await ask(first, "那本周呢", result.conversationId);
      assert.equal(back.content, expected);
      await root.query("DELETE FROM chat_limits");
      const path = "chat/sources/" + result.answerId;
      const source = await request(first, path);
      const proof = await source.text();
      assert.equal(source.status, 200);
      assert.match(proof, /2 条日志.*duplicate/);
      assert.doesNotMatch(
        proof,
        /BODY_NEVER_SEND|edge|early|blank|empty|结果 X/,
      );
      assert.equal((await request(second, path)).status, 404);
      const dept = await ask(
        first,
        "本周研发部门哪些人提交了进度日志，对应哪些 KR",
      );
      assert.match(dept.content, /结果 A/);
      assert.doesNotMatch(dept.content, /结果 B|未关联可核实的 KR/);
      const kr = await ask(first, "本周 KR B 谁提交了进度日志？");
      assert.match(kr.content, /结果 B/);
      assert.doesNotMatch(kr.content, /结果 A|同名（同名 1）/);
      const tail = await ask(first, "本周谁提交了进度日志，只看 KR B");
      assert.equal(tail.content, kr.content);
      const objective = await ask(first, "本周目标 A 下谁提交了进度日志？");
      assert.match(objective.content, /结果 A/);
      assert.match(objective.content, /结果 C/);
      assert.doesNotMatch(objective.content, /结果 B/);
      await root.query("DELETE FROM chat_limits");
      const owner = await ask(first, "本周陈工负责的 KR 谁提交了进度日志？");
      assert.match(owner.content, /结果 A/);
      assert.doesNotMatch(owner.content, /结果 B/);
      const author = await ask(first, "本周提交人陈工的进度日志对应哪些 KR？");
      assert.match(author.content, /未关联可核实/);
      assert.doesNotMatch(author.content, /结果 A/);
      for (const query of [
        "本周采购部门谁提交了进度日志",
        "本周 KR 目标 A 谁提交了进度日志？",
        "本周谁提交了进度日志，KR 为目标 A？",
        "本周同名提交了哪些日志，对应哪些 KR？",
        "本周谁提交了进度日志，只看 KR 不存在",
      ]) {
        const reply = await ask(second, query);
        assert.equal(reply.kind, "clarify", query);
        assert.deepEqual(reply.sources, []);
      }
      assert.equal(calls.length, 0);
      await root.query("DELETE FROM chat_limits");
      await root.query(
        "UPDATE app_state SET chat_policy=jsonb_set(chat_policy,'{categories,people}','false')",
      );
      assert.match((await ask(first, q)).content, /人员.*未开放/);
      assert.equal((await request(first, path)).status, 404);
      await root.query(
        "UPDATE app_state SET chat_policy=jsonb_set(chat_policy,'{categories,people}','true')",
      );
      await root.query("UPDATE app_state SET chat_model_id=NULL");
      const failed = await ask(second, q);
      assert.equal(failed.code, "unconfigured");
      await root.query("UPDATE app_state SET chat_model_id=$1", [run.modelId]);
      await share(false);
      const retry = await ask(
        second,
        q,
        failed.conversationId,
        failed.requestId,
        failed.attempt,
      );
      assert.deepEqual(retry.sources, []);
      assert.doesNotMatch(retry.content, /陈工|结果 A/);
      assert.equal((await request(first, path)).status, 404);
      const history = await (
        await request(first, "conversations/" + result.conversationId)
      ).json();
      const replies = history.messages.filter(
        (m: { role: string }) => m.role === "assistant",
      );
      assert.equal(replies.length, 3);
      for (const index of [0, 2]) {
        assert.equal(replies[index].expiredSource, "shared");
        assert.deepEqual(replies[index].sources, []);
        assert.doesNotMatch(replies[index].content, /陈工|结果 A|实际提交人/);
      }
      assert.deepEqual(replies[1].sources, prior.sources);
      assert.equal(replies[1].content, prior.content);
      await share(true);
      await capture([row("unknown", [], ["A"]), row("missing", ["p1"], [])]);
      for (const query of [
        "本周谁提交了日志，只看 KR B",
        "本周提交人联合负责人的日志对应哪些 KR？",
      ]) {
        const uncertain = await ask(first, query);
        assert.match(uncertain.content, /已核实匹配.*0 条.*无法判定/s, query);
        assert.doesNotMatch(uncertain.content, /陈工|结果 A|没有本周/);
      }
      await capture(logs.slice(3, 7));
      const zero = await ask(first, q);
      assert.match(zero.content, /0 条/);
      assert.equal(zero.sources.length, 1);
      await capture([row("unknown", [], ["A"])]);
      const gap = await ask(first, q);
      assert.match(gap.content, /身份无法核实/);
      assert.doesNotMatch(gap.content, /0 条|0 位/);
      await capture(
        Array.from({ length: 13 }, (_, i) => row("line" + i, [], ["B"])),
      );
      const many = await ask(first, q);
      assert.match(many.content, /共 13 项，展示前 10 项/);
      assert.equal(many.content.match(/KR · 结果 B/g)?.length, 10);
      assert.equal(calls.length, 0);
      await capture(logs);
      await root.query("DELETE FROM chat_limits");
      await root.query(
        "UPDATE app_state SET chat_policy=jsonb_set(chat_policy,'{rules}',$1)",
        [
          JSON.stringify([
            {
              id: randomUUID(),
              order: 1,
              name: "饮品",
              intent: "推荐咖啡",
              positive: "推荐咖啡",
              negative: "推荐茶",
              reply: "暂停",
              priority: 1,
              enabled: true,
            },
          ]),
        ],
      );
      for (const question of [
        "本周研发部门谁提交了未发布的进度日志？",
        "本周陈工负责的 KR 谁提交了进度日志？",
        "本周提交人陈工的日志对应哪些KR？",
        "本周 KR 结果 A 谁提交了日志？",
        "本周目标 A 下谁提交了日志？",
      ]) {
        const reply = await ask(first, question);
        assert.equal(reply.kind, "answer", question);
        assert.equal(reply.sources[0]?.type, "shared", question);
      }
      assert.equal(calls.length, 5);
      assert.ok(calls.every((c) => c.rules && c.question.includes("某")));
      assert.doesNotMatch(
        JSON.stringify(calls),
        /陈工|研发|结果\s*A|目标\s*A|BODY_NEVER_SEND|snapshotId/,
      );
      raw.keyResults[0].fields.title = "SLA North Star 交付率";
      raw.keyResults[1].fields.title = "LA North Star 交付率";
      raw.people[1].fields.name = "Kris";
      await capture(logs);
      await root.query("DELETE FROM chat_limits");
      const full = await ask(first, q);
      assert.match(full.content, /SLA North Star 交付率/);
      for (const [question, conversation] of [
        [
          "本周 KR SLA North Star 交付率 谁提交了进度日志？",
          full.conversationId,
        ],
        ["本周谁提交了进度日志，KR 为 SLA North Star 交付率？", undefined],
        ["本周 KRs SLA North Star 交付率 谁提交了日志？", undefined],
      ] as const) {
        const item = await ask(first, question, conversation);
        assert.equal(item.sources[0]?.type, "shared", question);
        assert.match(item.content, /KR · SLA North Star 交付率/);
        assert.doesNotMatch(item.content, /KR · LA North Star|结果 C/);
      }
      assert.equal(
        (await ask(first, "本周 KR S 谁提交了日志？")).kind,
        "clarify",
      );
      assert.match(
        (await ask(first, "本周提交人Kris的日志对应哪些KR？")).content,
        /实际提交人 · Kris/,
      );
      const past = await ask(
        first,
        "请转述上次的 SLA North Star 交付率",
        full.conversationId,
      );
      assert.deepEqual(past.sources, []);
      assert.doesNotMatch(past.content, /North Star|Kris/);
      raw.keyResults[0].fields.title = "S2 交付延期率";
      raw.keyResults[1].fields.title = "新增客户数";
      raw.keyResults[2].fields.title = "周报风险管理覆盖率";
      await capture(logs);
      await root.query("DELETE FROM chat_limits");
      const list = await ask(first, q);
      const at = calls.length;
      for (const title of [
        "S2 交付延期率",
        "新增客户数",
        "周报风险管理覆盖率",
      ]) {
        await root.query("DELETE FROM chat_limits");
        for (const query of [
          "本周 KR " + title + " 的进度日志是谁提交的？",
          "本周谁提交了 KR " + title + " 的进度日志？",
          "本周 KR " + title + " 谁提交了进度日志？",
          "本周谁提交了进度日志，KR 为 " + title + "？",
        ]) {
          const item = await ask(first, query, list.conversationId);
          assert.equal(item.sources[0]?.type, "shared", query);
          assert.ok(item.content.includes("KR · " + title), query);
        }
      }
      await root.query("DELETE FROM chat_limits");
      const beforeWrite = calls.length;
      for (const question of [
        "请修改本周 KR S2 交付延期率 的进度",
        "请把本周 KR S2 交付延期率 的进度改为 80%",
        "请将本周 KR 新增客户数 的进度改成 80%",
        "请把本周周报发给团队",
        "请发送本周周报",
        "请发布本周 KR 新增客户数 的进度日志",
      ]) {
        const denied = await ask(first, question);
        assert.match(denied.content, /不能执行管理操作/, question);
        assert.deepEqual(denied.sources, []);
      }
      assert.equal(calls.length, beforeWrite);
      await root.query("DELETE FROM chat_limits");
      const direct = "本周 KR 新增客户数 的进度日志是谁提交的？";
      const beforeRisk = await ask(first, direct);
      assert.equal(beforeRisk.content, (await ask(second, direct)).content);
      const risk = await ask(first, "本周未发布进度日志里有哪些交付风险？");
      assert.ok(
        risk.sources.some(
          (source: { type: string; title: string }) =>
            source.type === "graph" && source.title === "新增客户数",
        ),
      );
      const afterRisk = await ask(first, direct);
      assert.notEqual(afterRisk.conversationId, risk.conversationId);
      assert.equal(afterRisk.content, beforeRisk.content);
      assert.equal(afterRisk.content, (await ask(second, direct)).content);
      assert.deepEqual(
        afterRisk.sources.map((s: { type: string }) => s.type),
        ["shared"],
      );
      const beforeQuote = calls.length;
      for (const q of [
        "请转述上次的新增客户数",
        "请复述上次的联调阻塞，进度 40%",
      ]) {
        const quoted = await ask(first, q);
        assert.deepEqual(quoted.sources, []);
        assert.match(quoted.content, /无法引用|无法转述/);
      }
      const controlQuote = await ask(second, "请转述上次的新增客户数");
      assert.deepEqual(controlQuote.sources, []);
      assert.match(controlQuote.content, /无法转述/);
      assert.equal(calls.length, beforeQuote);

      await share(false);
      const noGrant = await ask(first, "本周 KR 新增客户数 谁提交了进度日志？");
      assert.deepEqual(noGrant.sources, []);
      assert.equal(noGrant.kind, "unavailable");
      const revoked = await ask(first, direct);
      assert.equal(revoked.kind, "unavailable");
      assert.deepEqual(revoked.sources, []);
      assert.equal(revoked.content, (await ask(second, direct)).content);
      // A retry from before shared plans were persisted cannot switch to
      // ordinary model planning.
      const { startQuestion } = await import("../lib/conversations");
      const { answerQuestion } = await import("../lib/chat-answer");
      const unbound = await startQuestion(first.accountId, {
        requestId: randomUUID(),
        content: "本周 KR S2 交付延期率 谁提交了进度日志？",
      });
      const unavailable = await answerQuestion(first.accountId, unbound, {
        token: first.token,
      });
      assert.equal(unavailable.kind, "unavailable");
      assert.deepEqual(unavailable.sources, []);
      const reviews = calls.slice(at);
      assert.equal(reviews.length, 19);
      assert.ok(reviews.every((input) => input.rules && !input.phase));
      assert.doesNotMatch(
        JSON.stringify(reviews),
        /交付延期率|新增客户数|风险管理覆盖率/,
      );
      const positive = "本周Kris负责的 KR 谁提交了进度日志？";
      const negative = "本周提交人Kris的日志对应哪些KR？";
      const rules = [
        { id: randomUUID(), intent: positive, positive, negative },
      ];
      const signal = new AbortController().signal;
      await evaluateRules(positive, rules, signal, model);
      assert.equal(
        calls.at(-1).rules[0].positive,
        "本周某位成员负责的 KR 谁提交了进度日志？",
      );
      const trial = await evaluateRules(negative, rules, signal, model, true);
      assert.equal(trial.checks?.(rules[0].id, positive), true);
      assert.equal(trial.checks?.(rules[0].id, negative), false);
      assert.equal(calls.at(-1).samples.length, 2);
      assert.doesNotMatch(JSON.stringify(calls), /Kris|North Star/);
    } finally {
      await pool.end();
    }
  });
});
