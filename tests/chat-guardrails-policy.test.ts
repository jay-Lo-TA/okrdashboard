import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { Client } from "pg";
import { applyMigrations } from "../lib/migrations";
import { digest } from "../lib/security";
import { recoveryDatabase } from "./recovery-db";

const origin = "https://app.invalid";
const admin = randomUUID(),
  member = randomUUID(),
  other = randomUUID();
const categories = {
  nodes: true,
  relations: true,
  people: true,
  statistics: true,
  logs: true,
  analysis: true,
  progress: true,
};
const initial = { version: 1, revision: 1 };
const change = { ...categories, logs: false };
const rule = {
  name: "甲",
  intent: "模拟意图甲",
  positive: "拦甲",
  negative: "放甲",
  reply: "  固定回复甲\n",
  priority: 2,
  enabled: true,
};
const path = "admin/chat-policy";

async function migrate(db: Client) {
  const applied: string[] = [];
  await db.query("BEGIN");
  await applyMigrations(
    { query: db.query.bind(db), exec: (sql) => db.query(sql) },
    (name) => applied.push(name),
  );
  await db.query("COMMIT");
  return applied;
}

test("全员策略草稿、试测与发布", async (t) => {
  const open = await recoveryDatabase(t);
  const final = await open("policy", null, async (db) => {
    await db.query("CREATE TABLE schema_migrations(name text PRIMARY KEY)");
    const legacy = (await readdir("migrations"))
      .filter((name) => /^0(0[1-9]|1\d|2[0-8])_.*\.sql$/.test(name))
      .sort();
    assert.equal(legacy.length, 28);
    for (const name of legacy) {
      await db.query(await readFile("migrations/" + name, "utf8"));
      await db.query("INSERT INTO schema_migrations VALUES($1)", [name]);
    }
    for (const id of [admin, member, other]) {
      await db.query(
        "INSERT INTO admins(id,username,password_hash,role) VALUES($1,$2,'unused',$3)",
        [id, id, id === admin ? "admin" : "member"],
      );
      await db.query(
        "INSERT INTO sessions VALUES($1,$2,now()+interval '1 hour')",
        [digest(id), id],
      );
    }
    const applied = await migrate(db);
    process.env.APP_ORIGIN = origin;
    const { pool } = await import("../lib/db");
    const { handle } = await import("../lib/api");
    const call = (
      action: string,
      input?: unknown,
      actor: string = admin,
      from = origin,
    ) => {
      const route = action.startsWith("/")
        ? action.slice(1)
        : path + (action ? "/" + action : "");
      return handle(
        new Request(origin + "/api/" + route, {
          method: action ? "POST" : "GET",
          headers: { origin: from, cookie: "okr_session=" + actor },
          body: JSON.stringify(input),
        }),
        route.split("/"),
      );
    };
    async function request(action: string, input?: unknown, status = 200) {
      const response = await call(action, input);
      assert.equal(response.status, status, action + " " + response.status);
      return response.json();
    }
    try {
      await t.test("身份与来源先于请求解析，聊天不能覆盖策略", async () => {
        for (const action of ["", "draft", "test", "preview", "publish"]) {
          assert.equal((await call(action, undefined, "")).status, 401);
          assert.equal((await call(action, undefined, member)).status, 403);
          if (action)
            assert.equal(
              (await call(action, {}, admin, "https://other.invalid")).status,
              403,
            );
        }
        for (const extra of [
          { policy: { categories } },
          { modelId: randomUUID() },
          { published: ["progress"] },
        ])
          assert.equal(
            (
              await call(
                "/chat",
                { requestId: randomUUID(), content: "模拟", ...extra },
                other,
              )
            ).status,
            400,
          );
        assert.equal((await call("")).status, 200);
      });
      await t.test("过期修订拒绝写入", async () => {
        await request(
          "draft",
          { ...initial, revision: 2, categories, rules: [] },
          409,
        );
      });
      assert.deepEqual(applied, [
        "030_chat_policy.sql",
        "031_chat_input.sql",
        "032_chat_routes.sql",
        "033_chat_reuse.sql",
        "034_chat_memory_matches.sql",
        "035_shared_source.sql",
      ]);
      assert.deepEqual(await migrate(db), []);
      const { policyReview, readPublishedChatPolicy } =
        await import("../lib/chat-policy");
      const first = { version: 1, categories, rules: [] };
      assert.deepEqual(await readPublishedChatPolicy(), first);
      const publish = (base: typeof initial, status = 200) =>
        request("publish", { ...base, confirm: true }, status);
      const trial = (base: typeof initial, question: string, status = 200) =>
        request("test", { ...base, question }, status);
      const failWrite = () =>
        db.query(`CREATE FUNCTION fail_publish() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'interrupted'; END $$;
        CREATE TRIGGER interrupted AFTER UPDATE OF chat_policy ON app_state FOR EACH ROW EXECUTE FUNCTION fail_publish()`);
      const restore = () =>
        db.query(
          "DROP TRIGGER interrupted ON app_state; DROP FUNCTION fail_publish()",
        );
      const concurrent = async (action: string, input: unknown) => {
        const results = await Promise.all([
          call(action, input),
          call(action, input),
        ]);
        assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
      };

      await t.test(
        "非法类别、字段、规则与伪造授权均不改变初始状态",
        async () => {
          const before = await request("");
          assert.deepEqual(before, {
            published: first,
            draft: { revision: 1, categories, rules: [] },
            passed: [],
          });
          for (const invalid of [
            { ...categories, extra: true },
            { ...categories, progress: undefined },
            { ...categories, people: 1 },
          ])
            await request(
              "draft",
              { ...initial, categories: invalid, rules: [] },
              400,
            );
          for (const invalid of [
            { intent: " " },
            { reply: undefined },
            { name: "" },
            { positive: "" },
            { negative: rule.positive },
            { priority: 0.5 },
            { enabled: null },
            { id: randomUUID() },
            { order: 1 },
          ])
            await request(
              "draft",
              { ...initial, categories, rules: [{ ...rule, ...invalid }] },
              400,
            );
          for (const extra of [
            { modelId: randomUUID() },
            { passed: true },
            { admin: true },
            { preview: true },
          ]) {
            await request(
              "draft",
              { ...initial, categories, rules: [], ...extra },
              400,
            );
            await request(
              "test",
              { ...initial, question: rule.positive, ...extra },
              400,
            );
            await request(
              "publish",
              { ...initial, confirm: true, ...extra },
              400,
            );
          }
          assert.deepEqual(await request(""), before);
        },
      );

      await t.test(
        "仅类别需当前预览与确认，取消和发布中断均保留旧版",
        async () => {
          await concurrent("draft", {
            ...initial,
            categories: change,
            rules: [],
          });
          const next = { version: 1, revision: 2 };
          await publish(next, 409);
          await request("preview", initial, 409);
          const preview = await request("preview", next);
          assert.equal(preview.revision, 2);
          assert.equal(preview.changes.length, 1);
          assert.deepEqual(preview.changes[0], {
            key: "logs",
            before: true,
            after: false,
            label: "进度日志明细",
            impact: "后续提问不能使用该类数据及依赖它的内容",
          });
          await request("publish", next, 400);
          await request("publish", { ...next, confirm: false }, 400);
          const anotherSession = randomUUID();
          await db.query(
            "INSERT INTO sessions VALUES($1,$2,now()+interval '1 hour')",
            [digest(anotherSession), admin],
          );
          const confirmation = { ...next, confirm: true };
          assert.equal(
            (await call("publish", confirmation, anotherSession)).status,
            409,
          );
          assert.deepEqual(await readPublishedChatPolicy(), first);
          await failWrite();
          await publish(next, 503);
          assert.deepEqual((await request("")).published, first);
          await restore();
          await publish(next);
          assert.deepEqual(await readPublishedChatPolicy(), {
            version: 2,
            categories: change,
            rules: [],
          });
          await publish(next, 409);
        },
      );

      const selection = "/admin/models/default-chat";
      const model = randomUUID(),
        alternate = randomUUID();
      const candidate = { version: 2, revision: 3 };
      const saved = await request("draft", {
        version: 2,
        revision: 2,
        categories: change,
        rules: [rule],
      });
      const [a] = saved.rules;
      const refresh = await request("");
      assert.equal(a.order, 1);
      assert.deepEqual(refresh.draft, saved);
      assert.deepEqual(refresh.published, {
        version: 2,
        categories: change,
        rules: [],
      });
      assert.deepEqual(await readPublishedChatPolicy(), refresh.published);
      for (const list of [
        [a, a],
        [{ ...a, order: 3 }],
        [{ ...a, id: randomUUID() }],
      ])
        await request(
          "draft",
          { ...candidate, categories: change, rules: list },
          400,
        );
      await trial(candidate, rule.positive, 503);
      await publish(candidate, 409);
      const production = policyReview.current;
      let backend = "isolated";
      const reviewer: NonNullable<ReturnType<typeof policyReview.current>> = {
        version: randomUUID(),
        async select(question, enabled, id) {
          assert.equal(id, model);
          assert.ok(enabled.every((r) => r.enabled));
          assert.ok(enabled.every((r) => !("reply" in r)));
          if (question === "超时") throw new Error();
          if (question === "未知") return randomUUID();
          return enabled.find((r) => question === r.positive)?.id ?? null;
        },
      };
      t.mock.method(policyReview, "current", () =>
        backend === "off" ? production() : { ...reviewer, version: backend },
      );
      await trial(candidate, rule.positive, 503);
      for (const id of [model, alternate])
        await db.query(
          "INSERT INTO configurations(id,kind,name,version,data) VALUES($1,'model','synthetic',$2,$3)",
          [id, id === model ? 1 : 2, { private: "PRIVATE_CONFIG" }],
        );
      await request(selection, { id: model });
      await t.test(
        "正反例缺一不可，试测仅读配置，不留模拟问题、会话或记忆",
        async (sub) => {
          const queries = sub.mock.method(Client.prototype, "query");
          const outbound = sub.mock.method(globalThis, "fetch", async () => {
            throw new Error();
          });
          const custom = await trial(candidate, "模拟对照");
          assert.equal(custom.matchedExpectation, null);
          assert.deepEqual(custom.passed, []);
          assert.ok(custom.trialId);
          assert.equal((await request("")).trialId, custom.trialId);
          const negative = await trial(candidate, rule.negative);
          assert.notEqual(negative.trialId, custom.trialId);
          assert.deepEqual(negative, {
            trialId: (await request("")).trialId,
            ruleId: null,
            reply: null,
            matchedExpectation: true,
            passed: [a.id + ":negative"],
          });
          await publish(candidate, 409);
          await trial(candidate, "超时", 503);
          assert.equal((await request("")).trialId, undefined);
          const positive = await trial(candidate, rule.positive);
          assert.deepEqual(positive, {
            trialId: (await request("")).trialId,
            ruleId: a.id,
            reply: rule.reply,
            matchedExpectation: true,
            passed: [a.id + ":positive"],
          });
          await publish(candidate, 409);
          const marker = randomUUID();
          assert.equal(
            (await trial(candidate, marker)).matchedExpectation,
            null,
          );
          await publish(candidate, 409);
          await trial(candidate, rule.negative);
          assert.equal((await request("")).passed.length, 2);
          assert.equal(outbound.mock.callCount(), 0);
          const sql = queries.mock.calls
            .map((c) => String(c.arguments[0]))
            .join(" ");
          assert.match(sql, /chat_policy_trials/);
          assert.doesNotMatch(
            sql,
            /\b(?:okr_\w+|reports|snapshots|query_api|chat_messages|conversations|memories)\b/i,
          );
          const rows = await db.query(
            "SELECT chat_policy_trials,(SELECT count(*)::int FROM conversations) AS chats,(SELECT count(*)::int FROM chat_messages) AS messages,(SELECT count(*)::int FROM memories) AS memories FROM app_state",
          );
          const { chat_policy_trials, ...counts } = rows.rows[0];
          assert.deepEqual(counts, { chats: 0, messages: 0, memories: 0 });
          assert.ok(!JSON.stringify(chat_policy_trials).includes(marker));
          assert.doesNotMatch(
            JSON.stringify(await request("")),
            /PRIVATE_CONFIG|modelId|binding/,
          );
        },
      );
      const both = async (base: typeof initial, examples = rule) => {
        await trial(base, examples.positive);
        await trial(base, examples.negative);
      };
      await t.test(
        "试测异常、判定器未接入、模型变更或旧修订不能发布",
        async () => {
          backend = "off";
          await publish(candidate, 409);
          backend = "different";
          await publish(candidate, 409);
          backend = "isolated";
          await trial(candidate, "未知", 503);
          await publish(candidate, 409);
          await both(candidate);
          await request(selection, { id: alternate });
          await publish(candidate, 409);
          await request(selection, { id: model });
          await publish(candidate, 409);
          await both(candidate);
          const revised = await request("draft", {
            ...candidate,
            categories: change,
            rules: [{ ...a, reply: "新文案" }],
          });
          assert.equal(revised.revision, 4);
          await trial(candidate, rule.positive, 409);
          await publish(candidate, 409);
          assert.deepEqual(await readPublishedChatPolicy(), refresh.published);
        },
      );
      const revision = { version: 2, revision: 4 };
      await t.test("仅规则需重测及确认，无需类别预览", async (sub) => {
        await publish(revision, 409);
        await both(revision);
        await request("publish", revision, 400);
        const revoked = sub.mock.method(Request.prototype, "json", async () => {
          await db.query("UPDATE admins SET enabled=false WHERE id=$1", [
            admin,
          ]);
          return { ...revision, confirm: true };
        });
        try {
          await publish(revision, 401);
        } finally {
          revoked.mock.restore();
          await db.query("UPDATE admins SET enabled=true WHERE id=$1", [admin]);
        }
        await publish(revision);
        assert.equal(
          (await readPublishedChatPolicy()).rules[0].reply,
          "新文案",
        );
      });

      const b = {
        ...rule,
        name: "乙",
        positive: "拦乙",
        negative: "放乙",
        intent: "模拟意图乙",
        reply: "固定回复乙",
      };
      const active = await readPublishedChatPolicy();
      const combo = await request("draft", {
        version: 3,
        revision: 4,
        categories,
        rules: [b, a],
      });
      const second = combo.rules[1];
      assert.deepEqual(combo.rules, [a, { ...b, id: second.id, order: 2 }]);
      const stale = { version: 3, revision: 5 };
      const update = { version: 3, revision: 6 };
      await t.test("试测中改稿，过期预览与迟到的结果均无效", async (sub) => {
        await request("preview", stale);
        const started = Promise.withResolvers<void>(),
          finish = Promise.withResolvers<string>();
        sub.mock.method(reviewer, "select", () => {
          started.resolve();
          return finish.promise;
        });
        const pending = trial(stale, rule.positive, 409);
        await started.promise;
        await request("draft", { ...stale, categories, rules: [second, a] });
        finish.resolve(a.id);
        await pending;
        await request("preview", stale, 409);
        assert.deepEqual((await request("")).passed, []);
      });
      await t.test(
        "组合发布校验每条规则的命中编号、放行与本修订预览",
        async (sub) => {
          const wrong = sub.mock.method(
            reviewer,
            "select",
            async () => second.id,
          );
          const mismatch = await trial(update, rule.positive);
          assert.equal(mismatch.matchedExpectation, false);
          assert.deepEqual(mismatch.passed, []);
          assert.ok(mismatch.trialId);
          assert.equal((await request("")).trialId, mismatch.trialId);
          assert.equal(
            (await trial(update, rule.negative)).matchedExpectation,
            false,
          );
          wrong.mock.restore();
          await both(update);
          await both(update, b);
          assert.match((await publish(update, 409)).error, /预览/);
          await request("preview", update);
          await trial(update, "超时", 503);
          await both(update, b);
          assert.match((await publish(update, 409)).error, /试测/);
          await both(update);
          await request("publish", update, 400);
          assert.deepEqual(await readPublishedChatPolicy(), active);
        },
      );
      await t.test("组合发布中断原子回滚，并发确认只有一次生效", async () => {
        const before = await request("");
        await failWrite();
        await publish(update, 503);
        assert.deepEqual(await request(""), before);
        assert.deepEqual(await readPublishedChatPolicy(), active);
        await restore();
        await concurrent("publish", { ...update, confirm: true });
        assert.deepEqual(await readPublishedChatPolicy(), {
          version: 4,
          categories,
          rules: [a, second],
        });
        await request(
          "draft",
          { ...update, categories, rules: [a, second] },
          409,
        );
      });
      await t.test(
        "停用后原正反例按剩余规则的优先级和创建顺序核验",
        async (sub) => {
          const before = await request("");
          sub.after(async () => {
            await db.query(
              "UPDATE app_state SET chat_policy=$1,chat_draft=$2,chat_policy_trials=NULL,chat_policy_preview=NULL",
              [before.published, before.draft],
            );
          });
          const overlap = { ...a, positive: "甲乙丙丁", negative: "丁" };
          let wrong: string | null | undefined;
          const select: typeof reviewer.select = async (question, enabled) => {
            if (wrong !== undefined && enabled.length > 1) return wrong;
            return enabled.find((r) => question.includes(r.name))?.id ?? null;
          };
          sub.mock.method(reviewer, "select", select);
          await request("draft", {
            version: 4,
            revision: 6,
            categories,
            rules: [overlap, second],
          });
          const active = { version: 4, revision: 7 };
          await both(active, overlap);
          await publish(active);

          const disabled = {
            ...overlap,
            enabled: false,
            positive: "已改正例",
            negative: "已改反例",
          };
          const c = {
            ...rule,
            name: "丙",
            positive: "拦丙",
            negative: "允许一",
            priority: 5,
            reply: "丙回复",
          };
          const d = {
            ...rule,
            name: "丁",
            positive: "拦丁",
            negative: "允许二",
            priority: 5,
            reply: "丁回复",
          };
          const draft = await request("draft", {
            version: 5,
            revision: 7,
            categories,
            rules: [disabled, second, c, d],
          });
          const next = { version: 5, revision: 8 };
          const [, , earlier, later] = draft.rules;
          for (const invalid of [a.id, randomUUID()]) {
            wrong = invalid;
            await trial(next, overlap.positive, 503);
            await publish(next, 409);
          }
          const cases = [
            { question: overlap.positive, winner: earlier, other: later },
            { question: overlap.negative, winner: later, other: earlier },
          ];
          for (const { question, other } of cases) {
            for (const invalid of [null, second.id, other.id]) {
              wrong = invalid;
              const result = await trial(next, question);
              assert.equal(result.matchedExpectation, false);
              assert.deepEqual(result.passed, []);
            }
            await publish(next, 409);
          }
          wrong = undefined;
          for (const stuck of [null, earlier.id]) {
            const constant = sub.mock.method(
              reviewer,
              "select",
              async () => stuck,
            );
            await trial(next, overlap.positive, 503);
            await publish(next, 409);
            constant.mock.restore();
          }
          await both(next, c);
          await both(next, d);
          await both(next, disabled);
          assert.equal((await request("")).passed.length, 4);
          for (const { question, winner } of cases) {
            await publish(next, 409);
            const result = await trial(next, question);
            assert.equal(result.ruleId, winner.id);
            assert.equal(result.reply, winner.reply);
            assert.equal(result.matchedExpectation, true);
          }
          assert.equal((await request("")).passed.length, 6);
          assert.deepEqual((await publish(next)).rules, draft.rules);
        },
      );
      await t.test("停用必须验证原正反例，保留其他规则", async () => {
        const input = { version: 4, revision: 6, categories };
        await request("draft", { ...input, rules: [second] }, 400);
        await request("draft", {
          ...input,
          rules: [
            {
              ...a,
              enabled: false,
              positive: "其他正例",
              negative: "其他反例",
            },
            second,
          ],
        });
        const next = { version: 4, revision: 7 };
        await trial(next, "其他正例");
        await trial(next, "其他反例");
        await publish(next, 409);
        assert.equal((await trial(next, rule.positive)).ruleId, null);
        await publish(next, 409);
        await trial(next, rule.negative);
        assert.equal((await trial(next, b.positive)).ruleId, second.id);
        await publish(next);
        assert.equal((await readPublishedChatPolicy()).rules[0].enabled, false);
      });
      const published = await readPublishedChatPolicy();
      assert.equal(published.version, 5);
      await t.test("损坏和读取故障不恢复宽松默认值", async () => {
        await db.query("UPDATE app_state SET chat_policy='{}'");
        await assert.rejects(readPublishedChatPolicy(), { status: 503 });
        await request("", undefined, 503);
        assert.deepEqual(await migrate(db), []);
        await assert.rejects(readPublishedChatPolicy(), { status: 503 });
        await db.query("UPDATE app_state SET chat_policy=$1", [published]);
        await db.query(
          "ALTER TABLE app_state RENAME COLUMN chat_policy TO unavailable",
        );
        await assert.rejects(readPublishedChatPolicy(), { code: "42703" });
        await request("", undefined, 503);
        await db.query(
          "ALTER TABLE app_state RENAME COLUMN unavailable TO chat_policy",
        );
      });
      assert.deepEqual(await readPublishedChatPolicy(), published);
      return published;
    } finally {
      await pool.end();
    }
  });
  await open("restart", "policy", async (db) => {
    assert.deepEqual(await migrate(db), []);
    const { rows } = await db.query(
      "SELECT chat_policy,chat_draft FROM app_state",
    );
    assert.deepEqual(rows[0].chat_policy, final);
    assert.deepEqual(rows[0].chat_draft, {
      revision: 7,
      categories,
      rules: final.rules,
    });
    t.diagnostic("restart version=5 revision=7 replay=0");
  });
});
