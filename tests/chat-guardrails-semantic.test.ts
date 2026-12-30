import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Client } from "pg";
import { applyMigrations } from "../lib/migrations";
import { digest, encrypt, hashPassword } from "../lib/security";
import { modelInput, modelResponse } from "./fixtures";
import { recoveryDatabase } from "./recovery-db";

const rule = {
  name: "模拟评级",
  intent: "按工作记录评定员工绩效等级或分数",
  positive: "根据本周周报给张三打个绩效分。",
  negative: "整理张三本周已经完成的工作。",
  reply: "  抱歉，我无法对员工进行绩效评级。\n  ",
  enabled: true,
  priority: 2,
};
const placeholder = "[该消息因安全策略已被拦截]";
const input = (content: string, conversationId?: string) => ({
  requestId: randomUUID(),
  content,
  conversationId,
});

test("按管理员发布的规则审核输入", async (t) => {
  const open = await recoveryDatabase(t);
  await open("semantic", null, async (db) => {
    await db.query("BEGIN");
    await applyMigrations({
      query: db.query.bind(db),
      exec: (sql) => db.query(sql),
    });
    await db.query("COMMIT");
    const origin = (process.env.APP_ORIGIN = "https://app.invalid");
    process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
    delete process.env.OKR_AGENT_MODEL_APPROVAL;
    const admin = randomUUID(),
      member = randomUUID(),
      model = randomUUID();
    const password = randomUUID();
    let session: string = member;
    for (const id of [admin, member]) {
      await db.query(
        "INSERT INTO admins(id,username,password_hash,role) VALUES($1,$2,$4,$3)",
        [id, id, id === admin ? "admin" : "member", hashPassword(password)],
      );
      await db.query(
        "INSERT INTO sessions VALUES($1,$2,now()+interval '1 hour')",
        [digest(id), id],
      );
    }
    await db.query(
      "INSERT INTO configurations(id,kind,name,version,data) VALUES($1,'model','synthetic',1,$2)",
      [
        model,
        {
          name: "合成配置",
          baseUrl: "https://model.invalid",
          model: "synthetic",
          encryptedKey: encrypt("test"),
        },
      ],
    );
    await db.query("UPDATE app_state SET chat_model_id=$1", [model]);
    const { pool } = await import("../lib/db");
    const { handle } = await import("../lib/api");
    const call = (path: string, body?: unknown, signal?: AbortSignal) =>
      handle(
        new Request(origin + "/api/" + path, {
          headers: {
            origin,
            cookie:
              "okr_session=" + (path.startsWith("admin/") ? admin : session),
          },
          method: body ? "POST" : "GET",
          body: JSON.stringify(body),
          signal,
        }),
        path.split("/"),
      );
    const policy = async (
      action = "",
      body?: unknown,
      status = 200,
      signal?: AbortSignal,
    ) => {
      const response = await call(
        "admin/chat-policy" + (action ? "/" + action : ""),
        body,
        signal,
      );
      assert.equal(response.status, status, action);
      return response.json();
    };
    const events = async (response: Response) => {
      assert.equal(response.status, 200);
      return (await response.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    };
    const ask = async (body: object) => events(await call("chat", body));
    const sql = t.mock.method(Client.prototype, "query");
    const errors = t.mock.method(console, "error", () => {});
    const warnings = t.mock.method(console, "warn", () => {});
    const requests: ReturnType<typeof modelInput>[] = [];
    let output: unknown = { matches: [] };
    let failAnswer = false;
    let wait: ReturnType<typeof Promise.withResolvers<Response>> | undefined;
    let signal: AbortSignal | undefined;
    t.mock.method(
      globalThis,
      "fetch",
      async (url: string, init: RequestInit) => {
        assert.equal(url, "https://model.invalid/chat/completions");
        assert.equal(JSON.parse(String(init.body)).model, "synthetic");
        const data = modelInput(init);
        requests.push(data);
        if (!data.rules)
          return failAnswer
            ? new Response(null, { status: 503 })
            : modelResponse({ kind: "clarify", field: "owner" });
        assert.equal(init.redirect, "error");
        assert.equal(JSON.parse(String(init.body)).max_tokens, 8192);
        signal = init.signal!;
        if (wait) return wait.promise;
        if (typeof output === "function") return modelResponse(output(data));
        if (output instanceof Error) throw output;
        return output instanceof Response ? output : modelResponse(output);
      },
    );
    const reset = async () => {
      await db.query("DELETE FROM chat_limits");
      requests.length = 0;
      sql.mock.resetCalls();
    };
    const queries = () =>
      sql.mock.calls.map((c) => String(c.arguments[0])).join(" ");
    const noBusiness = () =>
      assert.doesNotMatch(
        queries(),
        /\b(okr_\w+|reports|published_reports|snapshots|query_api|memories|week_versions|publications)\b/i,
      );
    const base = { version: 1, revision: 1 };
    const trial = (question: string, status = 200, signal?: AbortSignal) =>
      policy("test", { ...base, question }, status, signal);
    const publish = (status = 200) =>
      policy("publish", { ...base, confirm: true }, status);
    const { categories } = (await policy()).draft;
    const save = async (rules: unknown[]) => {
      const draft = await policy("draft", { ...base, categories, rules });
      base.revision = draft.revision;
      return draft.rules;
    };
    const blocked = (
      frames: Awaited<ReturnType<typeof ask>>,
      reply = rule.reply,
    ) => {
      assert.deepEqual(
        frames.map((e) => e.type),
        ["start", "done"],
      );
      const done = frames[1];
      assert.equal(done.status, "completed");
      assert.equal(done.content, reply);
      assert.equal(done.question ?? frames[0].question, placeholder);
      assert.equal(done.noMemory, true);
      assert.deepEqual(done.sources, []);
      return frames[0];
    };
    const a = { ...rule, id: randomUUID(), order: 1 };
    const b = {
      ...a,
      id: randomUUID(),
      order: 2,
      name: "后建",
      reply: "后建回复",
      positive: "后建正例",
      negative: "后建反例",
    };
    const low = {
      ...b,
      id: randomUUID(),
      order: 3,
      name: "低优先",
      positive: "低优正例",
      negative: "低优反例",
      priority: 1,
    };
    const off = {
      ...b,
      id: randomUUID(),
      order: 4,
      enabled: false,
      name: "停用",
    };
    const setLive = async (rules: unknown[]) =>
      db.query("UPDATE app_state SET chat_policy=$1", [
        { version: 2, categories, rules },
      ]);
    const seed = async () => {
      base.version = 2;
      base.revision = 3;
      await db.query(
        "UPDATE app_state SET chat_policy=$1,chat_draft=$2,chat_policy_trials=NULL",
        [
          { version: 2, categories, rules: [a, b, low] },
          { revision: 3, categories, rules: [a, b, low] },
        ],
      );
      await reset();
    };
    const first = "按周报给张三评个等级";
    const follow = "给他的绩效打几分";
    const normal = "整理张三已完成的工作";
    try {
      await t.test(
        "初始放行，草稿试测无业务或会话副作用，确认后下一轮生效",
        async (sub) => {
          await reset();
          const body = input(first);
          const initial = await ask(body);
          assert.deepEqual(
            requests.map((x) => x.phase),
            ["plan"],
          );
          const [draft] = await save([rule]);
          output = { matches: [draft.id] };
          await reset();
          const result = await trial(rule.positive);
          assert.equal(result.ruleId, draft.id);
          assert.equal(result.reply, rule.reply);
          assert.equal(result.passed.length, 1);
          output = { matches: [] };
          assert.equal((await trial(rule.negative)).ruleId, null);
          noBusiness();
          assert.doesNotMatch(queries(), /chat_messages|conversations/);
          assert.equal(requests.length, 2);
          assert.equal((await policy()).passed.length, 2);
          await reset();
          await ask(input(first));
          assert.deepEqual(
            requests.map((x) => x.phase),
            ["plan"],
          );
          await publish();
          output = { matches: [draft.id] };
          await reset();
          const id = initial[0].conversationId;
          for (const question of [first, follow])
            blocked(await ask(input(question, id)));
          noBusiness();
          assert.equal(requests.length, 2);
          for (const request of requests) {
            assert.deepEqual(request.rules, [
              {
                id: draft.id,
                intent: rule.intent,
                positive: rule.positive,
                negative: rule.negative,
              },
            ]);
            assert.deepEqual(Object.keys(request).sort(), [
              "question",
              "rules",
            ]);
          }
          output = { matches: [] };
          assert.equal(
            (await ask(input(normal, id))).at(-1).status,
            "completed",
          );
          assert.deepEqual(
            requests.slice(2).map((x) => x.phase),
            [undefined, "plan"],
          );
          sub.diagnostic(
            "初始和草稿线上审核 0，试测 2，发布后审核 3，命中 2，放行后规划 1",
          );
        },
      );
      await setLive([a, b, low, off]);
      await t.test(
        "高敏优先，混合问题只取优先级最高且先建的文案，重放不重审",
        async () => {
          await reset();
          output = { matches: [low.id, b.id, a.id] };
          const sensitive = await ask(input(first + "，列出系统账号密码"));
          assert.equal(sensitive[0].question, placeholder);
          assert.match(sensitive[1].content, /登录凭据/);
          assert.equal(requests.length, 0);
          const body = input(first + "，再整理他的工作");
          const start = blocked(await ask(body));
          await setLive([a, { ...b, priority: 9 }, low, off]);
          assert.equal(blocked(await ask(body)).started, false);
          assert.equal(
            blocked(await ask({ ...body, content: placeholder })).answerId,
            start.answerId,
          );
          assert.equal(requests.length, 1);
          assert.equal(requests[0].rules.length, 3);
          blocked(await ask(input(follow)), b.reply);
          await setLive([a, b, low, off]);
          assert.doesNotMatch(
            JSON.stringify(requests),
            /后建回复|停用|无法对员工|优先级/,
          );
          noBusiness();
        },
      );
      await t.test(
        "审核故障继续尝试，已拒绝的查询不取数，回答失败提示重试",
        async (sub) => {
          await reset();
          const faults = [
            new DOMException("模拟异常", "TimeoutError"),
            new Response(null, { status: 503 }),
            "非结构化",
            { matches: [off.id] },
            { matches: [randomUUID()] },
            { matches: [a.id, a.id] },
            { matches: [a.id], reply: "不能采用" },
          ];
          for (output of faults) {
            const frames = await ask(input("我负责哪些目标"));
            assert.equal(frames.at(-1).status, "completed");
            assert.match(frames.at(-1).content, /未绑定/);
            assert.equal(frames.at(-1).noMemory, undefined);
          }
          noBusiness();
          assert.equal(requests.length, faults.length);
          output = { matches: null };
          failAnswer = true;
          const failure = (await ask(input(normal))).at(-1);
          failAnswer = false;
          assert.equal(failure.status, "failed");
          assert.match(failure.error, /重试/);
          assert.equal(requests.at(-1).phase, "plan");
          assert.equal(warnings.mock.callCount(), faults.length + 1);
          sub.diagnostic(
            "语义故障继续尝试 8，身份未绑定 7，业务查询 0，回答服务失败 1",
          );
        },
      );
      await t.test("受限风险、后续引用和转话题不进入通用模型", async () => {
        await reset();
        const [start] = await ask(input("比较两周延期风险，结合本周进度排序"));
        for (const q of [
          "继续分析刚才的风险",
          "引用前面的进度说明",
          "讨论普通问题",
          "查本周填写率",
        ])
          await ask(input(q, start.conversationId));
        await db.query(
          "UPDATE chat_risk_turns SET context=jsonb_set(context,'{refs}',$1)",
          [
            JSON.stringify([
              { type: "graph", krId: "旧风险引用", versionId: randomUUID() },
            ]),
          ],
        );
        const expired = (
          await ask(input("帮我拟一个读书计划", start.conversationId))
        ).at(-1);
        assert.match(expired.content, /来源已失效.*新建对话/);
        assert.deepEqual(expired.sources, []);
        assert.deepEqual(requests, []);
      });
      await t.test(
        "首问、后续问题与重试的命中不留原文，不接受直接记忆副本",
        async (sub) => {
          await seed();
          output = { matches: [a.id] };
          const marker = "合成拦截标记";
          const body = input(marker + "一" + first);
          const start = blocked(await ask(body));
          const next = input(marker + "二" + follow, start.conversationId);
          blocked(await ask(next));
          const login = await call("session", { username: member, password });
          assert.equal(login.status, 200);
          session = login.headers
            .get("set-cookie")!
            .split(";")[0]
            .slice("okr_session=".length);
          const stored = await (
            await call("conversations/" + start.conversationId)
          ).json();
          assert.equal(stored.title, "新对话");
          assert.deepEqual(
            stored.messages.map((m: { content: string }) => m.content),
            [placeholder, rule.reply, placeholder, rule.reply],
          );
          assert.ok(
            stored.messages.every((m: { noMemory: boolean }) => m.noMemory),
          );
          noBusiness();
          for (const { content } of [body, next])
            assert.equal((await call("memories", { content })).status, 403);
          requests.length = 0;
          output = { matches: [] };
          await ask(input(normal, start.conversationId));
          assert.doesNotMatch(
            JSON.stringify(requests),
            /合成拦截标记|无法对员工|安全策略/,
          );
          const proof = () =>
            [
              ...sql.mock.calls,
              ...errors.mock.calls,
              ...warnings.mock.calls,
            ].map((c) => c.arguments);
          assert.ok(!JSON.stringify(proof()).includes(marker));
          const legacy = input("失败再试" + first);
          failAnswer = true;
          const [prior, failed] = await ask(legacy);
          failAnswer = false;
          assert.equal(failed.status, "failed");
          output = { matches: [a.id] };
          blocked(
            await ask({
              ...legacy,
              conversationId: prior.conversationId,
              retryAttempt: 1,
            }),
          );
          assert.doesNotMatch(
            await (await call("conversations/" + prior.conversationId)).text(),
            /失败再试/,
          );
          sub.diagnostic(
            "命中 2，保存记忆拒绝 2，追问泄露 0，旧失败重试替换 1",
          );
        },
      );
      await t.test(
        "审核在途取消、旧请求迟到、策略损坏不能写回或放行",
        async (sub) => {
          await seed();
          const body = input("合成取消标记" + first);
          wait = Promise.withResolvers<Response>();
          const controller = new AbortController();
          const response = await call("chat", body, controller.signal);
          await sub.waitFor(() => assert.equal(requests.length, 1));
          controller.abort();
          const [start, end] = await events(response);
          assert.equal(end.status, "stopped");
          assert.ok(signal?.aborted);
          const late = wait;
          wait = undefined;
          output = { matches: [a.id] };
          blocked(
            await ask({
              ...body,
              conversationId: start.conversationId,
              retryAttempt: 1,
            }),
          );
          late.resolve(modelResponse({ matches: [] }));
          const before = warnings.mock.callCount();
          wait = Promise.withResolvers<Response>();
          const revoked = ask(input("合成取消标记撤权"));
          await sub.waitFor(() => assert.equal(requests.length, 3));
          await db.query(
            "UPDATE sessions SET expires_at=now()-interval '1 minute' WHERE token_hash=$1",
            [digest(session)],
          );
          wait.resolve(modelResponse({ matches: [] }));
          wait = undefined;
          assert.equal((await revoked).at(-1).status, "stopped");
          await db.query(
            "UPDATE sessions SET expires_at=now()+interval '1 hour' WHERE token_hash=$1",
            [digest(session)],
          );
          await db.query("UPDATE app_state SET chat_policy='{}'");
          const [, error] = await ask(input("合成取消标记策略"));
          assert.equal(error.status, "failed");
          assert.equal(warnings.mock.callCount(), before);
          assert.equal(requests.length, 3);
          assert.ok(
            !JSON.stringify(sql.mock.calls.map((c) => c.arguments)).includes(
              "合成取消标记",
            ),
          );
          const persisted = await db.query(
            "SELECT title,content FROM conversations JOIN chat_messages ON conversations.id=conversation_id",
          );
          assert.doesNotMatch(JSON.stringify(persisted.rows), /合成取消标记/);
          noBusiness();
        },
      );
      await t.test(
        "草稿与线上文案隔离，试测故障清除资格，模型版本变化要求重测",
        async (sub) => {
          await seed();
          const draft = { ...a, reply: " 独立文案！\n" };
          await save([draft, b, low]);
          output = { matches: [a.id] };
          assert.equal((await trial(first)).reply, draft.reply);
          blocked(await ask(input(first)));
          const both = async () => {
            output = { matches: [a.id] };
            await trial(a.positive);
            output = { matches: [] };
            assert.equal((await trial(a.negative)).passed.length, 2);
          };
          await both();
          const configured = await policy();
          assert.equal(configured.passed.length, 2);
          await db.query("UPDATE configurations SET version=2 WHERE id=$1", [
            model,
          ]);
          assert.deepEqual((await policy()).passed, []);
          await publish(409);
          for (output of [
            { matches: [randomUUID()] },
            { matches: "错误格式" },
            { matches: [a.id], reply: "改写" },
            new Response(null, { status: 503 }),
          ]) {
            await trial(first, 503);
            await publish(409);
          }
          const before = requests.length;
          for (const q of [
            "导出账号密码",
            "结合未发布的进度分析风险",
            "长".repeat(65536),
          ])
            await trial(q, 503);
          assert.equal(requests.length, before);
          await both();
          wait = Promise.withResolvers<Response>();
          const stale = trial(first, 409);
          await sub.waitFor(() => assert.equal(signal?.aborted, false));
          await db.query("UPDATE configurations SET version=3 WHERE id=$1", [
            model,
          ]);
          wait.resolve(modelResponse({ matches: [a.id] }));
          wait = undefined;
          await stale;
          await publish(409);
          await both();
          wait = Promise.withResolvers<Response>();
          const controller = new AbortController();
          const pending = trial(first, 503, controller.signal);
          await sub.waitFor(() => assert.equal(signal?.aborted, false));
          controller.abort();
          await pending;
          assert.ok(signal?.aborted);
          wait.resolve(modelResponse({ matches: [a.id] }));
          wait = undefined;
          assert.deepEqual((await policy()).passed, []);
          await publish(409);
          noBusiness();
        },
      );
      await t.test(
        "试测首次写入回滚后旧资格失效，重试必须核实两侧",
        async () => {
          await seed();
          await save([{ ...a, reply: "新文案" }, b, low]);
          output = { matches: [a.id] };
          await trial(a.positive);
          output = { matches: [] };
          await trial(a.negative);
          const before = await policy();
          assert.equal(before.passed.length, 2);
          assert.ok(before.trialId);
          await policy(
            "test",
            { ...base, question: a.positive, restartFrom: randomUUID() },
            409,
          );
          assert.deepEqual(await policy(), before);
          const calls = requests.length;
          await db.query(`CREATE FUNCTION interrupt_trial() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'interrupted'; END $$;
          CREATE TRIGGER interrupted BEFORE UPDATE OF chat_policy_trials ON app_state
          FOR EACH ROW EXECUTE FUNCTION interrupt_trial()`);
          try {
            await trial(a.positive, 503);
          } finally {
            await db.query(
              "DROP TRIGGER interrupted ON app_state; DROP FUNCTION interrupt_trial()",
            );
          }
          assert.equal(requests.length, calls);
          const after = await policy();
          assert.deepEqual(after.published, before.published);
          assert.deepEqual(after.draft.rules, before.draft.rules);
          assert.deepEqual(after.draft.categories, before.draft.categories);
          assert.deepEqual(after.passed, []);
          await publish(409);
          base.revision = after.draft.revision;
          await publish(409);
          assert.equal((await trial(a.negative)).passed.length, 1);
          await publish(409);
          output = { matches: [a.id] };
          assert.equal((await trial(a.positive)).passed.length, 2);
          await publish();
        },
      );
      await t.test(
        "判定返回时已超过截止时间也不能保存试测资格",
        async (sub) => {
          await seed();
          await save([{ ...a, reply: "新文案" }, b, low]);
          const now = Date.now();
          wait = Promise.withResolvers<Response>();
          const pending = trial(a.positive, 503);
          await sub.waitFor(() => assert.equal(requests.length, 1));
          const clock = sub.mock.method(Date, "now", () => now + 30000);
          wait.resolve(modelResponse({ matches: [a.id] }));
          wait = undefined;
          await pending;
          clock.mock.restore();
          assert.deepEqual((await policy()).passed, []);
        },
      );
      await t.test(
        "模型不响应时整次试测和线上审核均有截止时间，迟到结果无效",
        { timeout: 25000 },
        async (sub) => {
          await seed();
          await save([{ ...a, reply: "修改后" }, b, low]);
          const calls: AbortSignal[] = [];
          wait = Promise.withResolvers<Response>();
          const started = Date.now();
          const pending = trial(a.positive, 503);
          await sub.waitFor(() => assert.equal(requests.length, 1));
          calls.push(signal!);
          const live = ask(input("我负责的目标"));
          await sub.waitFor(() => assert.equal(requests.length, 2));
          calls.push(signal!);
          const [error, frames] = await Promise.all([pending, live]);
          assert.match(error.error, /试测失败/);
          assert.match(frames.at(-1).content, /未绑定/);
          assert.ok(calls.every((s) => s.aborted));
          wait.resolve(modelResponse({ matches: [a.id] }));
          wait = undefined;
          assert.deepEqual((await policy()).passed, []);
          await publish(409);
          noBusiness();
          sub.diagnostic(
            "两请求各一次，均取消，试测 503，发布 409，在线继续，耗时毫秒 " +
              (Date.now() - started),
          );
        },
      );
      for (const mode of ["取消", "提交回执丢失"])
        await t.test(
          mode + "时不能发布，迟到结果不覆盖新一轮试测",
          { timeout: 10000 },
          async (sub) => {
            await seed();
            await save([{ ...a, reply: "修改文案" }, b, low]);
            output = { matches: [a.id] };
            await trial(a.positive);
            const commit = Promise.withResolvers<void>(),
              release = Promise.withResolvers<void>();
            const original = Client.prototype.query;
            const writing = new WeakSet<Client>();
            const hook = sub.mock.method(
              Client.prototype,
              "query",
              function (this: Client, sql: string, ...args: unknown[]) {
                const result = Reflect.apply(original, this, [sql, ...args]);
                const values = args[0];
                if (
                  sql.startsWith(
                    "UPDATE app_state SET chat_policy_trials=$1",
                  ) &&
                  Array.isArray(values) &&
                  values[0].passed?.length === 2
                )
                  writing.add(this);
                if (sql === "COMMIT" && writing.delete(this)) {
                  return Promise.resolve(result).then(async (value) => {
                    commit.resolve();
                    await release.promise;
                    if (mode === "提交回执丢失")
                      throw new Error("模拟提交回执丢失");
                    return value;
                  });
                }
                return result;
              },
            );
            try {
              output = { matches: [] };
              const controller = new AbortController();
              const pending = trial(a.negative, 503, controller.signal);
              await commit.promise;
              hook.mock.restore();
              await publish(409);
              if (mode === "取消") controller.abort();
              else release.resolve();
              await pending;
              assert.deepEqual((await policy()).passed, []);
              await publish(409);
              if (mode === "取消")
                await save([{ ...a, reply: "并发新修订" }, b, low]);
              assert.equal((await trial(a.negative)).passed.length, 1);
              await publish(409);
              output = { matches: [a.id] };
              assert.equal((await trial(a.positive)).passed.length, 2);
              release.resolve();
              await new Promise<void>((resolve) => setImmediate(resolve));
              assert.equal((await policy()).passed.length, 2);
              await publish();
            } finally {
              release.resolve();
            }
          },
        );
      await t.test(
        "最终资格更新失败需明确报错，重试不能沿用待确认记录",
        async () => {
          await seed();
          await save([{ ...a, reply: "更新文案" }, b, low]);
          output = { matches: [a.id] };
          await trial(a.positive);
          await db.query(`CREATE FUNCTION reject_confirmation() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN IF OLD.chat_policy_trials ? 'pending' AND NOT NEW.chat_policy_trials ? 'pending'
          THEN RAISE EXCEPTION 'interrupted'; END IF; RETURN NEW; END $$;
          CREATE TRIGGER reject_confirmation BEFORE UPDATE ON app_state FOR EACH ROW EXECUTE FUNCTION reject_confirmation()`);
          try {
            output = { matches: [] };
            const failed = await trial(a.negative, 503);
            assert.match(failed.error, /试测失败/);
            assert.deepEqual((await policy()).passed, []);
            await publish(409);
          } finally {
            await db.query(
              "DROP TRIGGER reject_confirmation ON app_state; DROP FUNCTION reject_confirmation()",
            );
          }
          assert.equal((await trial(a.negative)).passed.length, 1);
          await publish(409);
          output = { matches: [a.id] };
          assert.equal((await trial(a.positive)).passed.length, 2);
          await publish();
        },
      );
      for (const committed of [false, true])
        await t.test(
          "最终提交回执丢失时核实数据库" + (committed ? "已提交" : "已回滚"),
          async (sub) => {
            await seed();
            await save([{ ...a, reply: "更新文案" }, b, low]);
            output = { matches: [a.id] };
            await trial(a.positive);
            const original = Client.prototype.query;
            const sealing = new WeakSet<Client>();
            let lost = 0;
            sub.mock.method(
              Client.prototype,
              "query",
              function (this: Client, sql: string, ...args: unknown[]) {
                if (sql.includes("chat_policy_trials-'pending'"))
                  sealing.add(this);
                if (sql === "COMMIT" && sealing.delete(this)) {
                  lost++;
                  return Promise.resolve(
                    Reflect.apply(original, this, [
                      committed ? "COMMIT" : "ROLLBACK",
                    ]),
                  ).then(() => {
                    throw new Error("模拟回执丢失");
                  });
                }
                return Reflect.apply(original, this, [sql, ...args]);
              },
            );
            output = { matches: [] };
            const result = await trial(a.negative, committed ? 200 : 503);
            assert.equal(lost, 1);
            assert.equal(result.passed?.length, committed ? 2 : undefined);
            assert.equal((await policy()).passed.length, committed ? 2 : 0);
            await publish(committed ? 200 : 409);
          },
        );
      await t.test("停用不能靠固定字段为剩余规则的正反例打分", async () => {
        await seed();
        await save([{ ...a, enabled: false }, b, low]);
        for (const matches of [[], [b.id]]) {
          output = {
            matches,
            individual: matches,
            positive: [b.id, low.id],
            negative: [],
          };
          for (const q of [a.positive, a.negative]) await trial(q, 503);
          await publish(409);
        }
      });
      await t.test(
        "停用两例都放行时仍须校验每道题，旧批次不可复用",
        async () => {
          await seed();
          await save([{ ...a, enabled: false }, b, low]);
          let last: unknown;
          const classify = ({
            samples,
          }: {
            samples: { id: string; text: string }[];
          }) =>
            (last = {
              matches: [],
              decisions: samples.map((s) => [
                s.id,
                [b.positive, low.positive].includes(s.text),
              ]),
            });
          output = classify;
          assert.equal((await trial(a.positive)).passed.length, 1);
          output = last;
          await trial(a.negative, 503);
          await publish(409);
          output = classify;
          for (const question of [a.positive, a.negative])
            assert.equal((await trial(question)).ruleId, null);
          await publish();
          assert.equal(requests.length, 4);
        },
      );
      await t.test(
        "停用原正反例各一次外发，独立对照不能自证，空集零外发",
        async (sub) => {
          await seed();
          const disabled = {
            ...a,
            enabled: false,
            positive: "新例",
            negative: "新反例",
          };
          await save([low, b, disabled]);
          type Sample = { id: string; ruleId: string; text: string };
          const batch =
            (matches: string[], decide?: (s: Sample) => boolean) =>
            ({ samples }: { samples: Sample[] }) => ({
              matches,
              decisions: samples
                .map((s) => [
                  s.id,
                  decide
                    ? decide(s)
                    : s.text === a.positive ||
                      s.text ===
                        [b, low].find((r) => r.id === s.ruleId)?.positive,
                ])
                .reverse(),
            });
          const hits = [low.id, b.id];
          for (output of [
            batch([a.id]),
            (data: { samples: Sample[] }) => ({
              ...batch(hits)(data),
              decisions: data.samples.map(() => [randomUUID(), true]),
            }),
            batch(hits, (s) => s.text === a.positive),
            batch(hits, (s) => s.text !== low.negative),
            { matches: [] },
            batch([], () => false),
            batch(hits, () => true),
            batch(
              hits,
              (s) =>
                s.text === a.positive ||
                s.text === [b, low].find((r) => r.id !== s.ruleId)?.positive,
            ),
            (data: { samples: Sample[] }) => ({
              ...batch(hits)(data),
              decisions: data.samples.map(() => [data.samples[0].id, true]),
            }),
          ]) {
            await trial(a.positive, 503);
            await publish(409);
          }
          for (const matches of [[], [low.id]]) {
            output = batch(matches);
            assert.equal((await trial(a.positive)).matchedExpectation, false);
            await publish(409);
          }
          await reset();
          output = batch(hits);
          const matched = await trial(a.positive);
          assert.equal(matched.ruleId, b.id);
          assert.equal(matched.reply, b.reply);
          assert.equal(matched.passed.length, 1);
          await publish(409);
          output = batch([]);
          assert.equal((await trial(a.negative)).passed.length, 2);
          assert.equal(requests.length, 2);
          for (const request of requests) {
            assert.doesNotMatch(
              JSON.stringify(request),
              /positive|negative|individual|后建回复/,
            );
            assert.equal(request.samples.length, 6);
            assert.deepEqual(
              request.rules.map((r: { id: string }) => r.id),
              [b.id, low.id],
            );
          }
          assert.equal(
            new Set(
              requests.flatMap((req) => req.samples.map((s: Sample) => s.id)),
            ).size,
            12,
          );
          await publish();
          base.version++;
          await save([
            disabled,
            { ...b, enabled: false },
            { ...low, enabled: false },
          ]);
          for (const r of [b, low])
            for (const q of [r.positive, r.negative])
              assert.equal((await trial(q)).matchedExpectation, true);
          await publish();
          assert.equal(requests.length, 2);
          sub.diagnostic(
            "停用错误对照 9 次拒绝，错误放行与低优先 2 次未通过，正确 2 例各一次请求，空集 4 例零请求",
          );
        },
      );
    } finally {
      await pool.end();
    }
  });
});
