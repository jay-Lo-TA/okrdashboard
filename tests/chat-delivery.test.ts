import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Client } from "pg";
import { encrypt } from "../lib/security";
import { agentFixture, agentNow } from "./agent-fixtures";
import { modelInput, modelResponse } from "./fixtures";

test("按请求的证据和范围分流，交付时重新核实", async (t) => {
  const { db, first, second, admin, releases } = await agentFixture(t, true);
  t.mock.timers.enable({ apis: ["Date"], now: +agentNow });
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
    "UPDATE app_state SET chat_model_id=$1,chat_policy=jsonb_set(chat_policy,'{rules}',$2)",
    [model, JSON.stringify([rule])],
  );
  const sql = t.mock.method(Client.prototype, "query");
  const phases: string[] = [];
  let plan: unknown = { kind: "weeks", view: "logs" };
  let slow = false;
  let stream: ReadableStreamDefaultController<Uint8Array>;
  const chunk = (content: string) =>
    new TextEncoder().encode(
      "data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n\n",
    );
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      const input = modelInput(init);
      phases.push(input.rules ? "review" : input.phase);
      if (input.rules) return modelResponse({ matches: [] });
      if (input.phase === "plan") return modelResponse(plan);
      if (!slow) return modelResponse("通用写作建议");
      return new Response(
        new ReadableStream({
          start(c) {
            stream = c;
            c.enqueue(chunk("FIRST"));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  );
  async function send(
    user: typeof first,
    content: string,
    conversationId?: string,
  ) {
    phases.length = 0;
    sql.mock.resetCalls();
    const response = await handle(
      new Request(origin + "/api/chat", {
        method: "POST",
        headers: { origin, cookie: "okr_session=" + user.token },
        body: JSON.stringify({
          requestId: randomUUID(),
          content,
          conversationId,
        }),
      }),
      ["chat"],
    );
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const events = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const line of new TextDecoder().decode(value).trim().split("\n")) {
        const frame = JSON.parse(line);
        events.push(frame);
        if (frame.content === "FIRST") {
          if (user === first)
            await db.query("DELETE FROM sessions WHERE admin_id=$1", [
              user.accountId,
            ]);
          else await db.query("UPDATE app_state SET snapshot_id=NULL");
          stream.enqueue(chunk("LATE"));
          stream.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
          stream.close();
        }
      }
    }
    assert.equal(events.at(-1).type, "done");
    return { ...events.at(-1), id: events[0].conversationId, events };
  }
  const noRead = () =>
    assert.ok(
      !sql.mock.calls.some((c) =>
        /\b(okr_\w+|query_api|published_reports|week_releases|report_pages|sync_schedule)\b/.test(
          String(c.arguments[0]),
        ),
      ),
    );
  await t.test("对比证据后拟计划与请求通用模板走不同通道", async () => {
    const risk = await send(
      admin,
      "比较近两周延期风险，结合这周进展，拟定跟进计划",
    );
    assert.deepEqual(phases, []);
    assert.equal(risk.agent.previews.length, 2);
    const next = await send(admin, "写一份出行计划", risk.id);
    assert.match(next.content, /新建对话/);
    assert.deepEqual(phases, []);
  });
  await t.test("模板栏目不是查询条件", async () => {
    for (const q of [
      "给我一份周报范例，分进度、负责人、风险和行动计划",
      "请写读书周报模板，列出风险及对策",
    ]) {
      const draft = await send(first, q);
      assert.deepEqual(phases, ["review", "answer"]);
      assert.equal(draft.content, "通用写作建议");
      assert.deepEqual(draft.sources, []);
      noRead();
    }
  });
  await t.test("遗漏中文 KR 筛选时不能读取整周正文", async () => {
    for (plan of [{ kind: "weeks", view: "logs" }, { kind: "unknown" }]) {
      for (const q of [
        "KR 客户留存，上周的日志原文",
        "上周的日志原文，仅看 KR 客户留存",
        "上周只看 KR「客户留存」的日志",
      ]) {
        const r = await send(second, q);
        assert.equal(r.kind, "clarify");
        assert.deepEqual(r.sources, []);
        noRead();
      }
    }
    plan = { kind: "weeks", view: "logs" };
    const one = await send(second, "上周日志原文，只看 KR A");
    assert.ok(one.sources.length > 0);
    assert.ok(
      one.sources.every(
        (s: { krId: string; versionId: string }) =>
          s.krId === "A" && s.versionId === releases[2].reportId,
      ),
    );
  });
  await t.test("受限首问不接受人员或部门筛选", async () => {
    for (const q of [
      "负责人陈工，比较两期周报的风险",
      "分析近两期已发布周报中负责人陈工的交付风险",
      "对比两周风险，限定市场部门",
    ]) {
      const r = await send(admin, q);
      assert.match(r.content, /指定.*范围/);
      assert.deepEqual(r.sources, []);
      assert.deepEqual(phases, []);
      noRead();
    }
  });
  for (const user of [first, second])
    await t.test(
      user === first
        ? "会话撤销后不再发送普通片段"
        : "图版本变更后不再交付业务片段",
      async () => {
        plan = { kind: "relations", node: "结果 A" };
        slow = true;
        const result = await send(
          user,
          user === first ? "帮我写一份阅读计划" : "结果 A 支撑哪些目标",
        );
        assert.ok(
          result.events.some(
            (e: { content?: string }) => e.content === "FIRST",
          ),
        );
        assert.doesNotMatch(JSON.stringify(result.events), /LATE/);
        assert.notEqual(result.status, "completed");
        const { rows } = await db.query(
          "SELECT content,status FROM chat_messages WHERE conversation_id=$1 AND role='assistant'",
          [result.id],
        );
        assert.doesNotMatch(JSON.stringify(rows), /FIRST|LATE/);
      },
    );
});
