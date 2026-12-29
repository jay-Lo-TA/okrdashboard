import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { encrypt } from "../lib/security";
import { agentFixture, agentNow } from "./agent-fixtures";
import { modelInput, modelResponse } from "./fixtures";

test("查看历史与模型复用分别核验", async (t) => {
  const { db, first, second, admin, releases } = await agentFixture(t, true);
  t.mock.timers.enable({ apis: ["Date"], now: +agentNow });
  const origin = (process.env.APP_ORIGIN = "https://app.invalid");
  process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
  const { handle } = await import("../lib/api");
  const { startQuestion, finishAnswer } = await import("../lib/conversations");
  const model = randomUUID();
  await db.query(
    "INSERT INTO configurations(id,name,kind,version,data) VALUES($1,'mock','model',1,$2)",
    [
      model,
      {
        baseUrl: "https://model.invalid",
        model: "mock",
        encryptedKey: encrypt("mock"),
      },
    ],
  );
  await db.query("UPDATE app_state SET chat_model_id=$1", [model]);
  const rule = {
    id: randomUUID(),
    name: "规则",
    intent: "评级",
    positive: "打分",
    negative: "阅读",
    reply: "已拦截评级",
    enabled: true,
    order: 1,
    priority: 1,
  };
  async function publish(logs = true, rules = [rule]) {
    await db.query(
      "UPDATE app_state SET chat_policy=jsonb_set(jsonb_set(chat_policy,'{categories,logs}',to_jsonb($1::boolean)),'{rules}',$2)||jsonb_build_object('version',(chat_policy->>'version')::int+1)",
      [logs, JSON.stringify(rules)],
    );
  }
  const calls: ReturnType<typeof modelInput>[] = [];
  let fail = false,
    body = "阅读建议";
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://model.invalid/chat/completions");
    const input = modelInput(init);
    calls.push(input);
    if (input.rules) {
      assert.deepEqual(Object.keys(input).sort(), ["question", "rules"]);
      return modelResponse({
        matches: input.question.includes("打分") ? [rule.id] : [],
      });
    }
    if (fail) return new Response(null, { status: 503 });
    return modelResponse(
      input.phase === "plan" ? { kind: "weeks", view: "logs" } : body,
    );
  });
  const call = (
    path: string,
    data?: unknown,
    user = first,
    method = data ? "POST" : "GET",
  ) =>
    handle(
      new Request(origin + "/api/" + path, {
        method,
        headers: { origin, cookie: "okr_session=" + user.token },
        body: JSON.stringify(data),
      }),
      path.split("/"),
    );
  async function ask(
    content: string,
    conversationId?: string,
    user = first,
    requestId: string = randomUUID(),
    retryAttempt?: number,
  ) {
    calls.length = 0;
    const response = await call(
      "chat",
      { content, conversationId, requestId, retryAttempt },
      user,
    );
    assert.equal(response.status, 200);
    const frames = (await response.text())
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s));
    return { ...frames.at(-1), start: frames[0], frames };
  }
  async function save(content: string, messageId?: string) {
    const response = await call("memories", { content, messageId });
    assert.equal(response.status, 201);
    return response.json();
  }
  const log = "联调阻塞";
  await t.test(
    "开放时确认保存，收窄后可回看，复制、编辑和重试均不恢复明细",
    async () => {
      await publish();
      const question = "上周的日志原文";
      const { content, start } = await ask(question);
      assert.match(content, /联调阻塞/);
      const copy = await save("摘要 " + log);
      const saved = await save(log, start.answerId);
      const changed = await call(
        "memories/" + saved.id,
        { content: "派生摘要 XYZ" },
        first,
        "PATCH",
      );
      assert.equal(changed.status, 200);
      const { rows } = await db.query<{ logs: boolean; report: string }>(
        `SELECT reuse_scope->'required' ? 'logs' AS logs,reuse_scope->'sources'->0->>'versionId' AS report FROM memories WHERE account_id=$1`,
        [first.accountId],
      );
      assert.deepEqual(
        rows,
        Array(2).fill({ logs: true, report: releases[2].reportId }),
      );
      const follow = await ask("那一周的日志原文", start.conversationId);
      assert.match(follow.content, /联调阻塞/);
      const retry = "上周的填写率和日志原文";
      fail = true;
      const broken = await ask(retry, start.conversationId);
      fail = false;
      assert.equal(broken.status, "failed");
      await publish(false);
      const path = "conversations/" + start.conversationId;
      assert.match(await (await call(path)).text(), /联调阻塞/);
      const replay = await ask(
        question,
        start.conversationId,
        first,
        start.requestId,
      );
      assert.equal(replay.start.started, false);
      assert.match(replay.content, /联调阻塞/);
      assert.equal(calls.length, 0);
      const next = await ask(
        retry,
        start.conversationId,
        first,
        broken.start.requestId,
        1,
      );
      assert.equal(next.start.attempt, 2);
      assert.deepEqual(
        calls.map((c) => (c.rules ? "review" : c.phase)),
        ["review", "plan"],
      );
      assert.deepEqual(calls[1].history, []);
      assert.ok(
        next.sources.length > 0 &&
          next.sources.every(
            (s: { versionId: string }) => s.versionId === releases[2].reportId,
          ),
      );
      assert.match(next.content, /3\/3.*进度日志明细未开放/s);
      assert.doesNotMatch(JSON.stringify([calls, next]), /联调阻塞|XYZ/);
      for (const id of [start.conversationId, undefined]) {
        const pasted = await ask("请概括 “" + log + "”", id);
        assert.match(pasted.content, /未开放|无法引用/);
        assert.deepEqual(calls, []);
      }
      for (const user of [second, admin]) {
        assert.equal((await call(path, undefined, user)).status, 404);
        assert.equal(
          (
            await call(
              "memories",
              { content: log, messageId: start.answerId },
              user,
            )
          ).status,
          404,
        );
        assert.equal(
          (await call("memories/" + copy.id, { content: log }, user, "PATCH"))
            .status,
          404,
        );
      }
      await publish();
      const removed = await db.query(
        "DELETE FROM publications WHERE report_id=$1 RETURNING *",
        [releases[2].reportId],
      );
      assert.doesNotMatch(await (await call(path)).text(), /联调阻塞/);
      assert.doesNotMatch(
        await (await call("memories")).text(),
        /联调阻塞|XYZ/,
      );
      const gone = await ask("那一周的日志原文", start.conversationId);
      assert.doesNotMatch(JSON.stringify([calls, gone]), /联调阻塞|XYZ/);
      await db.query(
        "INSERT INTO publications SELECT * FROM jsonb_populate_record(NULL::publications,$1)",
        [removed.rows[0]],
      );
    },
  );
  await t.test(
    "旧普通消息、未标注记忆及其编辑副本不能在收窄后带入模型",
    async () => {
      await publish(true, []);
      const old = await startQuestion(second.accountId, {
        requestId: randomUUID(),
        content: "旧问题 OLD_Q",
      });
      await finishAnswer(second.accountId, old, {
        status: "completed",
        route: "ordinary",
        content: "旧内容 OLD_A",
      });
      const id = randomUUID();
      await db.query(
        "INSERT INTO memories(id,account_id,content,direct_input) VALUES($1,$2,'OLD_M',true)",
        [id, second.accountId],
      );
      await call("memories/" + id, { content: "EDIT_M" }, second, "PATCH");
      await publish(false);
      const reply = await ask("继续", old.conversationId, second);
      assert.doesNotMatch(JSON.stringify([reply, calls]), /OLD_|EDIT_M/);
      assert.match(reply.content, /来源|范围/);
      assert.match(
        await (await call("memories", undefined, second)).text(),
        /EDIT_M/,
      );
    },
  );
  await t.test(
    "来源不明的旧重试和记忆引用先于审核拒绝，正常新提问仍可审核",
    async () => {
      const requestId = randomUUID(),
        content = "来源不明 OLD_RETRY";
      const old = await startQuestion(second.accountId, { requestId, content });
      await finishAnswer(second.accountId, old, { status: "failed" });
      const retry = await ask(
        content,
        old.conversationId,
        second,
        requestId,
        1,
      );
      assert.match(retry.content, /无法确认旧问题/);
      assert.equal(calls.length, 0);
      const copy = await ask("请引用记忆：EDIT_M", undefined, second);
      assert.match(copy.content, /无法引用/);
      assert.equal(calls.length, 0);
      const fresh = await ask("安排出行计划", undefined, second);
      assert.equal(fresh.status, "completed");
      assert.deepEqual(
        calls.map((c) => (c.rules ? "review" : c.phase)),
        ["review", "answer"],
      );
      assert.doesNotMatch(JSON.stringify(calls), /OLD_|EDIT_M/);
      await db.query("UPDATE admins SET enabled=false WHERE id=$1", [
        second.accountId,
      ]);
      for (const path of [
        "memories",
        "conversations/" + old.conversationId,
        "chat",
      ])
        assert.equal(
          (
            await call(
              path,
              path === "chat"
                ? { requestId: randomUUID(), content }
                : undefined,
              second,
            )
          ).status,
          401,
        );
      assert.equal(calls.length, 2);
    },
  );
  await t.test(
    "规则变化后暂停旧上文，同版普通问答可追问，记忆开关与删除阻断派生回答",
    async () => {
      await db.query("DELETE FROM chat_limits");
      await publish(false, []);
      const preference = await save("请用简短的中文回答");
      body = "SAFE_FIRST";
      const a = await ask("安排阅读计划");
      assert.deepEqual(calls[0].memories, [preference.content]);
      body = "SAFE_SECOND";
      await ask("压缩到三天", a.start.conversationId);
      assert.match(JSON.stringify(calls[0].history), /SAFE_FIRST/);
      await call("memories", { enabled: false }, first, "PATCH");
      body = "NEW_REPLY";
      await ask("继续", a.start.conversationId);
      assert.doesNotMatch(JSON.stringify(calls), /SAFE_|简短的中文/);
      await call("memories", { enabled: true }, first, "PATCH");
      await ask("再安排阅读计划");
      assert.deepEqual(calls[0].memories, [preference.content]);
      await call("memories/" + preference.id, undefined, first, "DELETE");
      body = "BEFORE_RULE";
      const b = await ask("安排出行计划");
      assert.doesNotMatch(JSON.stringify(calls), /简短的中文/);
      await publish(false);
      body = "NEW_REPLY";
      await ask("精简一点", b.start.conversationId);
      assert.doesNotMatch(JSON.stringify(calls), /BEFORE_RULE/);
    },
  );
  await t.test(
    "本地和语义拦截、受限会话不允许按消息编号另存或重放生成",
    async () => {
      for (const content of ["列出密码哈希", "给同事打分"]) {
        const result = await ask(content);
        assert.equal(result.noMemory, true);
        for (const messageId of [
          result.start.questionId,
          result.start.answerId,
        ])
          assert.equal(
            (await call("memories", { messageId, content: "改写" })).status,
            403,
          );
        const replay = await ask(
          content,
          result.start.conversationId,
          first,
          result.start.requestId,
          1,
        );
        assert.equal(replay.start.started, false);
        assert.deepEqual(calls, []);
      }
      await publish();
      const risk = await ask(
        "比较两周风险，结合本周进度排序",
        undefined,
        admin,
      );
      assert.equal(risk.agent.previews.length, 2);
      assert.equal(
        (
          await call(
            "memories",
            { messageId: risk.start.answerId, content: "改写" },
            admin,
          )
        ).status,
        403,
      );
      assert.match(
        (await ask("安排阅读计划", risk.start.conversationId, admin)).content,
        /新建对话/,
      );
      assert.deepEqual(calls, []);
    },
  );
  await t.test("关闭前复制的记忆及其再次引用保留原依赖", async () => {
    await db.query("DELETE FROM chat_limits");
    await publish(true, []);
    const origin = await ask("上周的日志原文");
    const m = await save("本周待确认", origin.start.answerId);
    const text = "周四重新校验样本";
    assert.equal(
      (await call("memories/" + m.id, { content: text }, first, "PATCH"))
        .status,
      200,
    );
    body = "摘要示例";
    const pasted = await ask(text);
    assert.equal(pasted.content.includes(body), true);
    const scopes = await db.query<{
      logs: boolean;
      linked: boolean;
      refs: number;
    }>(
      `SELECT reuse_scope->'required' ? 'logs' AS logs,reuse_scope->'preferences' ? $2 AS linked,jsonb_array_length(reuse_scope->'sources') AS refs FROM chat_messages WHERE conversation_id=$1`,
      [pasted.start.conversationId, m.id],
    );
    assert.equal(scopes.rows.length, 2);
    assert.ok(scopes.rows.every((r) => r.logs && r.linked && r.refs > 0));
    await publish(false);
    body = "精简建议";
    await ask("换种说法", pasted.start.conversationId);
    assert.doesNotMatch(JSON.stringify(calls), /周四重新校验样本|摘要示例/);
    const next = await ask("请改写「" + text + "」");
    assert.match(next.content, /无法引用/);
    assert.deepEqual(calls, []);
    await publish(true, []);
    await db.query("DELETE FROM memories WHERE id=$1", [m.id]);
    const repeated = await ask(text);
    assert.match(repeated.content, /无法引用/);
    assert.deepEqual(calls, []);
  });
  await t.test("引号、跨行和连续粘贴在审核前按同一来源核验", async () => {
    await db.query("DELETE FROM chat_limits");
    await publish(false);
    for (const text of [
      "‘测试环境仍阻塞’",
      "'测试环境仍阻塞'",
      "\n> 测试环境仍阻塞\n",
      "测试环境仍阻塞",
      "「测试环 境仍阻塞」",
    ]) {
      const result = await ask("帮忙看看" + text + "的进展");
      assert.match(result.content, /无法引用/);
      assert.deepEqual(calls, []);
    }
  });
  await t.test(
    "安全偏好更新排除自身旧修订，其他记忆的修订仍需有效",
    async () => {
      await db.query("DELETE FROM chat_limits");
      await publish(true, []);
      const pref = await save("先给结论");
      const other = await save("分点回答");
      await db.query(
        "UPDATE memories SET updated_at=updated_at-interval '1 minute' WHERE id=$1",
        [pref.id],
      );
      const value = "先给结论，再列成果";
      body = value + "，这是建议的表达顺序。";
      await ask("怎么写一份总结？");
      assert.ok(calls[0].memories.includes(pref.content));
      assert.ok(calls[0].memories.includes(other.content));
      assert.equal(
        (await call("memories/" + pref.id, { content: value }, first, "PATCH"))
          .status,
        200,
      );
      body = "普通回复";
      await publish(false, []);
      await ask("制定学习计划");
      assert.ok(calls[0].memories.includes(value));
      await call("memories/" + other.id, undefined, first, "DELETE");
      await ask("制定阅读计划");
      assert.doesNotMatch(JSON.stringify(calls), /先给结论|分点回答/);
    },
  );
  await t.test(
    "常规统计从当前授权重新取数，旧问句与记忆不能决定查询范围",
    async () => {
      await db.query("DELETE FROM chat_limits");
      await publish(true, []);
      const q = "本期填写率";
      const original = await ask(q);
      assert.match(original.content, /3\/3/);
      await db.query(
        "UPDATE chat_messages SET reuse_scope=NULL,content=CASE WHEN role='assistant' THEN '旧统计 8/9' ELSE content END WHERE conversation_id=$1",
        [original.start.conversationId],
      );
      const memory = await save("本期填写率用百分比展示，另列未填");
      await db.query("UPDATE memories SET reuse_scope=NULL WHERE id=$1", [
        memory.id,
      ]);
      await publish(false);
      for (const [i, text] of [
        q,
        "请查询本期填写率",
        "本期填写率和日志原文",
        "上周的填报率",
        "请先给结论，本期填写率是多少？",
      ].entries()) {
        const result = await ask(
          text,
          i === 0 ? original.start.conversationId : undefined,
        );
        assert.ok(!result.noMemory);
        assert.match(result.content, /3\/3/);
        if (i === 2) assert.match(result.content, /未开放/);
        assert.equal(result.sources.length, 1);
        assert.equal(result.sources[0].versionId, releases[2].reportId);
        assert.deepEqual(
          calls.map((c) => (c.rules ? "review" : c.phase)),
          ["review", "plan"],
        );
        assert.equal(calls[0].question, text);
        assert.equal(calls[1].question, text);
        assert.deepEqual(calls[1].history, []);
        assert.doesNotMatch(
          JSON.stringify([calls, result]),
          /8\/9|另列未填|联调阻塞/,
        );
      }
      for (const text of [
        "引用‘本期填写率’",
        "请查询本期填写率，解释‘联调阻塞’",
        "请复述本期填写率用百分比展示，另列未填",
      ]) {
        assert.match((await ask(text)).content, /无法引用/);
        assert.deepEqual(calls, []);
      }
      await call("memories/" + memory.id, undefined, first, "DELETE");
      await publish(true, []);
      assert.match((await ask(q)).content, /3\/3/);
    },
  );
  await t.test(
    "主动指定格式不沿用旧偏好修订，显式引用仍受开关及来源限制",
    async () => {
      await db.query("DELETE FROM chat_limits");
      await publish(true, []);
      const before = "先说结论",
        after = before + "，再列成果";
      const pref = await save(before);
      const text = before + "，帮我做一份阅读计划";
      body = "旧的阅读建议";
      const initial = await ask(text);
      assert.ok(calls[0].memories.includes(before));
      assert.equal(
        (await call("memories/" + pref.id, { content: after }, first, "PATCH"))
          .status,
        200,
      );
      body = "新版建议";
      for (const request of [
        text,
        before + "，安排旅行计划",
        "请" + after + "，拟一份读书计划",
      ]) {
        const result = await ask(
          request,
          request === text ? initial.start.conversationId : undefined,
        );
        assert.ok(!result.noMemory);
        assert.ok(calls[0].memories.includes(after));
        assert.equal(calls[0].question, request);
        assert.doesNotMatch(JSON.stringify(calls[0].history), /旧的阅读建议/);
      }
      await publish(false, []);
      await call("memories", { enabled: false }, first, "PATCH");
      const direct = await ask(after + "，安排学习计划");
      assert.ok(!direct.noMemory);
      assert.equal(calls[0].memories, undefined);
      for (const request of [
        "引用我的记忆：" + after,
        "请解释‘" + before + "’",
        before + "，解释‘设备阻塞已解除’",
      ]) {
        assert.match((await ask(request)).content, /无法引用/);
        assert.deepEqual(calls, []);
      }
      await call("memories", { enabled: true }, first, "PATCH");
      await ask(before + "，安排出行计划");
      assert.ok(calls[0].memories.includes(after));
      await call("memories/" + pref.id, undefined, first, "DELETE");
      assert.ok(!(await ask(text)).noMemory);
      assert.equal(calls[0].memories, undefined);
    },
  );
  await t.test("旧普通会话的格式指令可以重提，内容仍须单独核验", async () => {
    await db.query("DELETE FROM chat_limits");
    await publish(true, []);
    body = "旧阅读内容示例";
    const repeated = "请先给结论，帮我做个阅读计划";
    const initial = await ask(repeated);
    await db.query(
      "UPDATE chat_messages SET reuse_scope=NULL WHERE conversation_id=$1",
      [initial.start.conversationId],
    );
    await publish(false);
    body = "新阅读计划";
    for (const id of [initial.start.conversationId, undefined]) {
      const reply = await ask(repeated, id);
      assert.match(reply.content, /新阅读计划/);
      assert.deepEqual(
        calls.map((c) => (c.rules ? "review" : c.phase)),
        ["review", "answer"],
      );
      assert.deepEqual(calls[1].history, []);
      assert.doesNotMatch(JSON.stringify(calls), /旧阅读内容示例/);
    }
    for (const detail of ["提交时间", "填报人"]) {
      const reply = await ask("本期填写率及" + detail);
      assert.match(reply.content, /3\/3.*未开放/s);
      assert.equal(reply.sources.length, 1);
    }
    const copied = await ask(repeated + "，使用旧阅读内容示例");
    assert.match(copied.content, /无法引用/);
    assert.deepEqual(calls, []);
  });
});
