import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Client } from "pg";
import { authorCountPeriod } from "../lib/chat-intent";
import { encrypt } from "../lib/security";
import { agentFixture } from "./agent-fixtures";
import { modelInput, modelResponse } from "./fixtures";

test("只有完整的全员日志人数问题才省略筛选", () => {
  for (const q of [
    "本周有几个人填写了进度日志",
    "请问这个星期一共有多少人提交了日志？",
    "这周进度日志有几个人填过？",
    "统计一下本周全员进度日志填报人数",
    "本周填写了进度日志的有多少人",
  ])
    assert.equal(authorCountPeriod(q), "current", q);
  for (const q of [
    "上周有几位同事填写了进度日志？",
    "上个星期填了日志的人数是多少",
    "最新一期进度日志的填写人数",
  ])
    assert.equal(authorCountPeriod(q), "latest", q);
  for (const q of [
    "本周研发部门有几个人填写了进度日志",
    "上周陈工负责的 KR 有多少人填写日志",
    "本周 KR A 有多少人填报了进度日志",
    "本周有几个人没填进度日志",
    "本周有几个人填写了进度日志，列出原文",
    "帮我本周安排一个阅读计划",
  ])
    assert.equal(authorCountPeriod(q), undefined, q);
});

test("普通对话与统计周追问分别取用安全上下文", async (t) => {
  const { db, first, second, admin, releases } = await agentFixture(t, true);
  const now = new Date("2026-12-29T10:00:00+08:00");
  t.mock.timers.enable({ apis: ["Date"], now: +now });
  const origin = (process.env.APP_ORIGIN = "https://app.invalid");
  process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
  const { handle } = await import("../lib/api");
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
  const sql = t.mock.method(Client.prototype, "query");
  const reads = () =>
    sql.mock.calls
      .map((c) => String(c.arguments[0]))
      .filter((s) =>
        /\b(okr_\w+|reports|snapshots|week_releases|published_reports|query_api|sync_schedule)\b/.test(
          s,
        ),
      );
  const requests: ReturnType<typeof modelInput>[] = [];
  let plan: unknown = { kind: "weeks", view: "logs" };
  let reply: () => Response | Promise<Response> = () =>
    modelResponse("阅读七天，每天一章");
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://model.invalid/chat/completions");
    const input = modelInput(init);
    requests.push(input);
    if (input.rules) return modelResponse({ matches: [] });
    if (input.phase === "plan") return modelResponse(plan);
    return reply();
  });
  const post = (user: typeof first, body: unknown, path = "chat") =>
    handle(
      new Request(origin + "/api/" + path, {
        method: "POST",
        headers: { origin, cookie: "okr_session=" + user.token },
        body: JSON.stringify(body),
      }),
      path.split("/"),
    );
  async function ask(
    user: typeof first,
    content: string,
    conversationId?: string,
  ) {
    const response = await post(user, {
      requestId: randomUUID(),
      conversationId,
      content,
    });
    assert.equal(response.status, 200);
    const events = (await response.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const done = events.at(-1);
    assert.equal(done.type, "done");
    return { ...done, id: events[0].conversationId };
  }
  await t.test("本周和第一人称不触发业务查询", async () => {
    const a = await ask(first, "帮我本周安排一个阅读计划");
    reply = () => modelResponse("三天读完七章");
    const b = await ask(first, "压缩到三天", a.id);
    const c = await ask(first, "如何修改我自己的登录密码？", a.id);
    assert.match(a.content, /阅读七天/);
    assert.match(b.content, /三天读完/);
    assert.match(c.content, /修改密码/);
    assert.deepEqual(
      requests.map((x) => x.phase),
      ["answer", "answer"],
    );
    assert.match(JSON.stringify(requests[1].history), /阅读七天/);
    assert.deepEqual([...a.sources, ...b.sources, ...c.sources], []);
    assert.deepEqual(reads(), []);
  });
  await t.test("个人阅读目标不查站内数据，要求本人 OKR 时先澄清", async () => {
    requests.length = 0;
    sql.mock.resetCalls();
    const ordinary = await ask(
      admin,
      "我的目标是本周读完一本书，请安排阅读时间",
    );
    assert.equal(ordinary.kind, "answer");
    assert.deepEqual(
      requests.map((r) => r.phase),
      ["answer"],
    );
    const own = await ask(admin, "我的 OKR 进度怎么样？");
    assert.match(own.content, /未绑定.*负责人/);
    assert.equal(requests.length, 1);
    assert.deepEqual(reads(), []);
  });
  await t.test("跨年使用未截止的团队周，追问按实际发布状态", async () => {
    requests.length = 0;
    sql.mock.resetCalls();
    const a = await ask(second, "本周进度完成情况");
    const b = await ask(second, "那上周呢", a.id);
    assert.match(
      a.content,
      /2026-12-25 07:00（含）至 2027-01-01 07:00（不含）.*尚未截止.*无法核实/s,
    );
    assert.doesNotMatch(a.content, /0%|PRIVATE/);
    assert.deepEqual(a.sources, []);
    assert.match(b.content, /联调阻塞/);
    assert.equal(b.sources[0].versionId, releases[2].reportId);
    assert.doesNotMatch(JSON.stringify(requests), /PRIVATE|联调阻塞/);
    assert.deepEqual(
      requests.map((x) => x.phase),
      ["plan", "plan"],
    );
    assert.ok(reads().length);
  });
  const set = async (key: string, enabled: boolean) => {
    await db.query(
      "UPDATE app_state SET chat_policy=jsonb_set(chat_policy,ARRAY['categories',$1],to_jsonb($2::boolean))",
      [key, enabled],
    );
    sql.mock.resetCalls();
    requests.length = 0;
  };
  await t.test("统计关闭后快查不取数，正文关闭时只答统计", async () => {
    await set("statistics", false);
    const quick = await ask(admin, "查本周填写率");
    assert.match(quick.content, /填报统计未开放/);
    assert.deepEqual(reads(), []);
    assert.equal(requests.length, 0);
    await set("statistics", true);
    await set("logs", false);
    const mixed = await ask(first, "上周的填写率和日志原文");
    assert.match(mixed.content, /3\/3.*100\.0%/);
    assert.match(mixed.content, /进度日志明细未开放/);
    assert.doesNotMatch(JSON.stringify([mixed, requests]), /联调|陈工|PRIVATE/);
    assert.doesNotMatch(reads().join(" "), /\b(okr_logs|report_page_krs)\b/);
    await set("logs", true);
  });
  await t.test(
    "受限会话不携带已关闭预览，不外发，普通话题提示另开",
    async () => {
      await set("progress", false);
      const risk = await ask(admin, "比较两周风险，结合本周进度排序");
      assert.match(risk.content, /未发布当期进度未开放/);
      assert.match(risk.content, /新增阻塞/);
      assert.deepEqual(risk.agent.previews, []);
      assert.doesNotMatch(JSON.stringify(risk), /PRIVATE|90%/);
      assert.doesNotMatch(
        reads().join(" "),
        /query_api\.progress|report_review_state/,
      );
      assert.match(
        (await ask(admin, "帮我本周安排一个阅读计划", risk.id)).content,
        /新建对话/,
      );
      assert.equal(requests.length, 0);
      await ask(admin, "帮我本周安排一个阅读计划");
      assert.deepEqual(
        requests.map((r) => r.phase),
        ["answer"],
      );
      assert.doesNotMatch(JSON.stringify(requests), /联调|PRIVATE|风险/);
      await set("progress", true);
    },
  );
  await t.test(
    "切换到普通话题不复用业务和来源不明的记忆，关闭人员不降级为全员",
    async () => {
      await db.query(
        "INSERT INTO memories(id,account_id,content) VALUES(gen_random_uuid(),$1,'UNKNOWN_COPY')",
        [second.accountId],
      );
      const published = await ask(second, "上周的日志原文");
      assert.match(published.content, /联调阻塞/);
      requests.length = 0;
      sql.mock.resetCalls();
      const free = await ask(
        second,
        "那帮我本周安排一个阅读计划",
        published.id,
      );
      assert.equal(free.status, "completed");
      assert.deepEqual(
        requests.map((r) => r.phase),
        ["answer"],
      );
      assert.doesNotMatch(JSON.stringify(requests), /联调阻塞|UNKNOWN_COPY/);
      assert.deepEqual(reads(), []);
      await set("people", false);
      const closed = await ask(admin, "上周负责人陈工的日志原文");
      assert.match(closed.content, /人员与组织未开放/);
      assert.deepEqual(closed.sources, []);
      assert.deepEqual(reads(), []);
      await set("people", true);
    },
  );
  await t.test("非登记计划不得扩大范围，回答服务失败可重试", async () => {
    plan = { kind: "read", reportId: randomUUID() };
    sql.mock.resetCalls();
    const bad = await ask(second, "查询 OKR 关系图");
    assert.equal(bad.status, "failed");
    assert.deepEqual(reads(), []);
    reply = () => new Response(null, { status: 502 });
    const failed = await ask(second, "怎样读书？");
    assert.equal(failed.status, "failed");
    assert.match(failed.error, /重试/);
  });
  await t.test("个人计划和写作不检索周报", async () => {
    requests.length = 0;
    sql.mock.resetCalls();
    reply = () => modelResponse("通用建议");
    plan = { kind: "weeks", view: "trend" };
    for (const content of [
      "帮我规划两周的健身训练，并评估受伤风险",
      "准备写一份学习周报，给个参考模板",
    ]) {
      const result = await ask(first, content);
      assert.equal(result.content, "通用建议");
      assert.deepEqual(result.sources, []);
    }
    assert.deepEqual(
      requests.map((r) => r.phase),
      ["answer", "answer"],
    );
    assert.deepEqual(reads(), []);
  });
  await t.test("团队周进度和礼貌追问无需本人绑定", async () => {
    plan = { kind: "weeks", view: "trend" };
    const current = await ask(second, "请问这周的进展如何？");
    assert.match(current.content, /尚未截止/);
    const prior = await ask(second, "那么上一周怎么样呢？", current.id);
    assert.equal(prior.sources[0]?.versionId, releases[2].reportId);
    assert.equal(
      (await ask(second, "请帮我查一下上周的进展")).sources[0]?.versionId,
      releases[2].reportId,
    );
    assert.match(
      (await ask(second, "麻烦帮我本周查看团队进度日志")).content,
      /尚未截止/,
    );
  });
  await t.test("漏筛选不扩大为全员，混合明细保留提示", async () => {
    plan = { kind: "read" };
    const unknown = await ask(admin, "上周采购部门的日志原文");
    assert.equal(unknown.kind, "clarify");
    assert.deepEqual(unknown.sources, []);
    plan = { kind: "weeks", view: "trend" };
    await set("people", false);
    assert.match((await ask(admin, "陈工上周的填写率")).content, /未开放/);
    assert.deepEqual(reads(), []);
    await set("people", true);
    await set("logs", false);
    for (const content of ["上周填写率和日志", "上周填写率及提交时间"]) {
      const partial = await ask(first, content);
      assert.match(partial.content, /3\/3.*未开放/s);
    }
    await set("logs", true);
  });
  await t.test("检索后撤销访问权，模型迟到的正文不能写入响应", async () => {
    plan = { kind: "relations", node: "结果 A" };
    reply = async () => {
      await set("relations", false);
      return modelResponse("REVOKED_MARK");
    };
    try {
      const response = await post(admin, {
        requestId: randomUUID(),
        content: "结果 A 支撑哪些目标",
      });
      assert.equal(response.status, 200);
      const raw = await response.text();
      assert.doesNotMatch(raw, /REVOKED_MARK/);
      assert.equal(JSON.parse(raw.trim().split("\n").at(-1)!).status, "failed");
    } finally {
      await set("relations", true);
    }
  });
  await t.test(
    "模拟慢流先有正文，停止后同题重试，旧响应迟到不能覆盖",
    async (sub) => {
      const rule = {
        id: randomUUID(),
        name: "规则",
        intent: "分级",
        positive: "打分",
        negative: "阅读",
        reply: "固定",
        enabled: true,
        order: 1,
        priority: 1,
      };
      await db.query(
        "UPDATE app_state SET chat_policy=jsonb_set(chat_policy,'{rules}',$1)",
        [JSON.stringify([rule])],
      );
      requests.length = 0;
      sql.mock.resetCalls();
      const body = { requestId: randomUUID(), content: "请推荐几本书" };
      const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
      const frame = (text: string) =>
        new TextEncoder().encode(
          "data: " +
            JSON.stringify({ choices: [{ delta: { content: text } }] }) +
            "\n\n",
        );
      reply = () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              streams.push(stream);
              stream.enqueue(frame(streams.length === 1 ? "初段" : "新段"));
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      async function start(input: object) {
        const reader = (await post(first, input)).body!.getReader();
        const read = async () =>
          JSON.parse(new TextDecoder().decode((await reader.read()).value));
        const head = await read();
        assert.equal(head.type, "start");
        return { head, read };
      }
      const a = await start(body);
      assert.deepEqual(await a.read(), { type: "delta", content: "初段" });
      assert.deepEqual(
        requests.map((r) => (r.rules ? "review" : r.phase)),
        ["review", "answer"],
      );
      const { conversationId, answerId, attempt } = a.head;
      const stop = post(
        first,
        { conversationId, answerId, attempt },
        "chat/stop",
      );
      const stopped = await Promise.race([
        a.read(),
        new Promise<never>((_, reject) => {
          const timer = setTimeout(
            () => reject(new Error("停止依赖模型完成")),
            4000,
          );
          sub.after(() => clearTimeout(timer));
        }),
      ]);
      assert.equal(stopped.status, "stopped");
      assert.equal((await stop).status, 200);
      const b = await start({ ...body, conversationId, retryAttempt: attempt });
      assert.equal(b.head.questionId, a.head.questionId);
      assert.equal(b.head.answerId, answerId);
      assert.equal(b.head.attempt, attempt + 1);
      assert.deepEqual(await b.read(), { type: "delta", content: "新段" });
      streams[1].enqueue(frame("尾段"));
      assert.deepEqual(await b.read(), { type: "delta", content: "尾段" });
      streams[1].enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
      const final = await b.read();
      assert.equal(final.status, "completed");
      assert.equal(final.content, "新段尾段");
      streams[0].enqueue(frame("迟到"));
      streams[0].close();
      const { rows } = await db.query(
        "SELECT content FROM chat_messages WHERE conversation_id=$1 ORDER BY position",
        [conversationId],
      );
      assert.deepEqual(rows, [
        { content: body.content },
        { content: "新段尾段" },
      ]);
      assert.deepEqual(
        requests.map((r) => (r.rules ? "review" : r.phase)),
        ["review", "answer", "review", "answer"],
      );
      assert.deepEqual(reads(), []);
      sub.diagnostic(
        "review → answer · start → delta → stopped · same IDs, attempt +1 → delta ×2 → completed · late ignored",
      );
    },
  );
});
