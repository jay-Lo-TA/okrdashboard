import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { ChatSource } from "../lib/conversations";
import type { AgentStep } from "../lib/agent-runtime";
import { encrypt } from "../lib/security";
import { agentFixture, agentNow } from "./agent-fixtures";

test("真实首页风险对话、回放、隔离任务", async (t) => {
  const { db, admin, first, second, job, releases, reportId, start, end } =
    await agentFixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: +agentNow });
  const origin = (process.env.APP_ORIGIN = "http://localhost");
  process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
  const { handle } = await import("../lib/api");
  const requests: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (url: unknown, init: RequestInit) => {
      requests.push(String(url) + init.body);
      return Response.json({
        choices: [
          { message: { content: '{"kind":"clarify","field":"node"}' } },
        ],
      });
    },
  );
  const call = (
    user: { token: string },
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ) =>
    handle(
      new Request(origin + "/api/" + path, {
        method: body ? "POST" : "GET",
        headers: { origin, cookie: "okr_session=" + user.token },
        body: JSON.stringify(body),
        signal,
      }),
      path.split("?")[0].split("/"),
    );
  const history = async (user: typeof first) =>
    (await call(user, "conversations/" + user.conversationId)).json();
  const question =
    "对比最近两期已发布周报，哪些 KR 的延期风险上升了？结合本周进度，帮我拟好跟进内容。PRIVATE_INPUT";
  async function ask(
    user: { token: string; conversationId?: string },
    content: string,
    requestId = randomUUID(),
    retryAttempt?: number,
    signal?: AbortSignal,
  ) {
    const response = await call(
      user,
      "chat",
      { requestId, conversationId: user.conversationId, content, retryAttempt },
      signal,
    );
    assert.equal(response.status, 200);
    const events = (await response.text())
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s));
    assert.equal(events[0].type, "start");
    assert.equal(events.at(-1).type, "done");
    return { events, done: events.at(-1), requestId };
  }
  const requestId = randomUUID();
  await t.test("无模型也能核对两个版本、当前图、独立预警与文案", async () => {
    const { events, done } = await ask(admin, question, requestId);
    assert.equal(done.status, "completed");
    assert.equal(done.noMemory, true);
    assert.equal(done.agent.depth, "deep");
    const steps: AgentStep[] = events
      .filter((e) => e.type === "step")
      .map((e) => e.step);
    assert.deepEqual(
      steps.filter((s) => s.status === "completed"),
      done.agent.steps,
    );
    for (const tool of [
      "published",
      "relations",
      "progress",
      "analysis",
      "verify",
    ])
      assert.deepEqual(
        steps.filter((s) => s.tool === tool).map((s) => s.status),
        ["started", "completed"],
      );
    assert.match(done.agent.summary, /2.*3/);
    assert.match(done.agent.summary, /2026-12-18.*2026-12-25/);
    const [published, progress] = done.content.split("初步预警");
    assert.match(published, /2026-12-18[\s\S]*2026-12-25/);
    assert.match(published, /结果 A.*新增阻塞.*目标 A.*目标 B/);
    assert.match(published, /结果 B.*持续阻塞/);
    assert.match(published, /结果 C.*解除/);
    assert.match(published, /联调正常.*80%[\s\S]*联调阻塞.*40%/);
    assert.match(published, /关系图.*同步/);
    assert.doesNotMatch(published, /90%|PRIVATE_/);
    assert.match(progress, /结果 A.*90%/);
    assert.doesNotMatch(
      JSON.stringify(events),
      /PRIVATE_DRAFT|stamp|token|PRIVATE_INPUT/,
    );
    assert.deepEqual(
      done.agent.previews.map((p: { reportId: string }) => p.reportId),
      [reportId],
    );
    assert.equal(done.agent.previews[0].logId, "log-3A");
    assert.equal(done.agent.previews[0].businessMs, Date.parse(start));
    assert.deepEqual(
      done.agent.drafts.map((d: { krId: string }) => d.krId),
      ["A", "B", "C"],
    );
    assert.match(done.agent.drafts[0].text, /陈工.*结果 A/);
    assert.match(done.agent.drafts[2].text, /待确认.*结果 C/);
    const weeks = done.sources.filter((s: ChatSource) => s.type === "week");
    assert.equal(weeks.length, 6);
    for (const { cutoffDate, weekVersionId, reportId } of releases.slice(1)) {
      const page = await call(
        admin,
        "weeks/source?" +
          new URLSearchParams({ cutoffDate, weekVersionId, reportId }),
      );
      assert.equal(page.status, 200);
      const { report } = await page.json();
      for (const s of weeks.filter(
        (w: { reportId: string }) => w.reportId === reportId,
      )) {
        assert.equal(s.weekVersionId, weekVersionId);
        assert.equal(s.section, "weekly");
        assert.ok(s.createdAt && s.publishedAt);
        assert.ok(
          report.data.entries.some(
            (e: { node: { id: string }; logs: { recordId: string }[] }) =>
              e.node.id === s.krId &&
              e.logs.some((l) => l.recordId === s.logId),
          ),
        );
      }
    }
    const replay = await history(admin);
    assert.deepEqual(replay.messages[1].agent, done.agent);
    assert.ok(replay.messages.every((m: { noMemory: boolean }) => m.noMemory));
    assert.doesNotMatch(JSON.stringify(replay), /stamp|token|riskContext/);
    assert.deepEqual(
      (await ask(admin, question, requestId)).done.agent,
      done.agent,
    );
    assert.equal((await history(admin)).messages.length, 2);
    for (const content of [
      question,
      done.agent.drafts[0].text,
      "保存这条 " + done.agent.drafts[0].text,
      "90%",
      done.content.slice(0, 200),
    ])
      assert.equal((await call(admin, "memories", { content })).status, 403);
  });
  await t.test("两个成员与无个人上下文的任务只读相同公开事实", async () => {
    const { analyzeRisk } = await import("../lib/agent-risk");
    const isolated = await analyzeRisk(job, question);
    assert.equal(isolated.status, "completed");
    for (const user of [first, second]) {
      const { done } = await ask(user, question);
      assert.match(done.content, /暂无可核对的本周进度/);
      assert.doesNotMatch(JSON.stringify(done), /90%|PRIVATE_|本周无风险/);
      assert.deepEqual(done.agent.previews, []);
      assert.deepEqual(done.sources, isolated.value?.sources);
      assert.equal(done.content, isolated.value?.content);
      assert.equal(
        (await call(user, "conversations/" + admin.conversationId)).status,
        404,
      );
    }
    assert.equal(
      (await analyzeRisk({ ...job, sourceKey: "other" }, question)).status,
      "denied",
    );
  });
  await t.test(
    "快查本周填写率，跨周快查跳过关系与进度，深度与范围追问",
    async () => {
      const { done, events } = await ask(first, "查本周填写率");
      assert.equal(events[0].depth, "quick");
      assert.equal(done.status, "completed");
      assert.match(done.content, /尚未截止|填写率/);
      const quick = (await ask(second, "简单说")).done;
      assert.equal(quick.agent.depth, "quick");
      assert.ok(
        !quick.agent.steps.some((s: AgentStep) =>
          ["relations", "progress"].includes(s.tool),
        ),
      );
      assert.match(quick.content, /新增阻塞/);
      const filtered = (await ask(admin, "只看影响目标 A 的")).done;
      assert.doesNotMatch(filtered.content, /结果 B/);
      assert.match(filtered.content, /结果 A/);
      assert.ok(
        !filtered.sources.some(
          (s: ChatSource) => "id" in s.target && s.target.id === "B",
        ),
      );
      const draft = (
        await ask(admin, "再详细一些，帮我写跟进文案 PRIVATE_FOLLOW")
      ).done;
      assert.deepEqual(
        draft.agent.drafts.map((d: { krId: string }) => d.krId),
        ["A", "C"],
      );
      assert.doesNotMatch(draft.content, /结果 B/);
    },
  );
  await t.test("首轮变体、追问、停止、超时与重试均不请求普通模型", async () => {
    const id = randomUUID();
    await db.query(
      "INSERT INTO configurations(id,name,kind,version,data) VALUES($1,'test','model',1,$2)",
      [
        id,
        {
          model: "test",
          baseUrl: "https://model.invalid",
          encryptedKey: encrypt("mock"),
        },
      ],
    );
    await db.query("UPDATE app_state SET chat_model_id=$1", [id]);
    for (const content of [
      "最近两周哪些 KR 卡住了，有什么变化？PRIVATE_NEW",
      "对照上一期周报，哪些依赖可能影响交付？PRIVATE_NEW",
      "哪些延期风险上升了？结合本周进度 PRIVATE_NEW",
    ]) {
      const { done } = await ask({ token: first.token }, content);
      assert.equal(done.agent.depth, "deep");
    }
    const text = "PRIVATE_MORE 后面怎么办";
    for (const timeout of [false, true]) {
      const signal = AbortSignal.abort(
        timeout ? new DOMException("PRIVATE", "TimeoutError") : undefined,
      );
      const { done, requestId } = await ask(
        admin,
        text,
        randomUUID(),
        undefined,
        signal,
      );
      assert.equal(done.status, timeout ? "failed" : "stopped");
      if (timeout) assert.equal(done.code, "timeout");
      const retry = await ask(admin, text, requestId, 1);
      assert.equal(retry.events[0].attempt, 2);
      assert.equal(retry.done.status, "completed");
      assert.doesNotMatch(retry.done.content, /结果 B/);
    }
    assert.deepEqual(requests, []);
  });
  await t.test("撤权、恢复和过期重验整轮、重复请求与自由追问", async () => {
    await db.query("UPDATE admins SET role='member' WHERE id=$1", [
      admin.accountId,
    ]);
    const redacted = await history(admin);
    assert.doesNotMatch(
      JSON.stringify(redacted),
      /PRIVATE_|90%|log-3A|steps|drafts|stamp/,
    );
    assert.equal(redacted.messages[1].expiredSource, "week");
    const replay = (await ask(admin, question, requestId)).done;
    assert.deepEqual(replay.sources, []);
    assert.equal(replay.agent, undefined);
    const follow = (await ask(admin, "PRIVATE_FOLLOW 改成更客气的语气")).done;
    assert.doesNotMatch(JSON.stringify(follow), /90%|PRIVATE_|log-3A/);
    assert.deepEqual(requests, []);
    await db.query("UPDATE admins SET role='admin' WHERE id=$1", [
      admin.accountId,
    ]);
    assert.match((await history(admin)).messages[1].content, /90%/);
    t.mock.timers.setTime(Date.parse(end));
    assert.doesNotMatch(JSON.stringify(await history(admin)), /90%|log-3A/);
    for (const { token } of [admin, second]) {
      const { done } = await ask({ token }, question);
      assert.match(done.content, /暂无可核对的本周进度.*暂无法判断/);
      assert.deepEqual(done.agent.previews, []);
      assert.doesNotMatch(JSON.stringify(done), /90%|log-3A|本周无风险/);
    }
    t.mock.timers.setTime(+agentNow);
  });
  await t.test("已发布范围不被追问中的本周和预警字样重启", async () => {
    for (const q of ["只看已发布", "再详细解释本周的风险预警 PRIVATE_SCOPE"]) {
      const { done } = await ask(admin, q);
      assert.match(done.content, /结果 A.*新增阻塞/);
      assert.doesNotMatch(done.content, /初步预警|90%/);
      assert.deepEqual(done.agent.previews, []);
      assert.ok(
        !done.agent.steps.some((s: AgentStep) => s.tool === "progress"),
      );
    }
    assert.deepEqual(requests, []);
  });
  await t.test("受保护会话中的无关查询本地提示，不重跑风险分析", async () => {
    for (const q of [
      "帮我查陈工本周的填写率 PRIVATE_RATE",
      "今天的天气怎么样 PRIVATE_OTHER",
      "陈工负责哪些 KR？PRIVATE_OWNER",
      "本周哪些 KR 没填日志？PRIVATE_LOGS",
    ]) {
      const { done } = await ask(second, q);
      assert.equal(done.noMemory, true);
      assert.match(done.content, /新建对话|另开会话/);
      assert.deepEqual(done.sources, []);
      assert.deepEqual(
        done.agent.steps.map((s: AgentStep) => s.tool),
        ["plan"],
      );
    }
    assert.deepEqual(requests, []);
  });
  await t.test("真实发布正文的否定、未解除和混杂状态分别判断", async () => {
    const edits = [
      ["log-2A", "项目未阻塞", "联调阻塞，进度 40%"],
      ["log-2B", "测试环境阻塞尚未解除", "测试环境仍阻塞"],
      ["log-2C", "设备正常，联调受阻", "设备阻塞已解除"],
    ];
    try {
      for (const [id, body] of edits)
        await db.query("UPDATE okr_logs SET body=$2 WHERE record_id=$1", [
          id,
          body,
        ]);
      const { done } = await ask(
        { token: second.token },
        "对比两期风险 PRIVATE_NEGATIVE",
      );
      assert.match(done.content, /结果 A · 判断 变化未知/);
      assert.match(done.content, /结果 B · 判断 持续阻塞/);
      assert.match(done.content, /结果 C · 判断 变化未知/);
      await db.query("UPDATE okr_logs SET body=$1 WHERE record_id='log-2A'", [
        "必要依赖预计 2027-01-03 到位，交付日 2027-01-01",
      ]);
      await db.query("UPDATE okr_logs SET body=' ' WHERE record_id='log-2C'");
      const risk = (await ask({ token: second.token }, question)).done;
      assert.match(
        risk.content,
        /结果 A.*2027-01-03.*2027-01-01.*潜在冲突.*待确认/,
      );
      assert.match(risk.content, /结果 C · 判断 变化未知.*原因未知/);
      assert.match(risk.content, /2026-12-25 无可核对正文，资料不足/);
      assert.doesNotMatch(risk.content, /已延期|确定延期/);
      assert.doesNotMatch(JSON.stringify(risk.sources), /log-2C/);
      assert.deepEqual(requests, []);
    } finally {
      for (const [id, , body] of edits)
        await db.query("UPDATE okr_logs SET body=$2 WHERE record_id=$1", [
          id,
          body,
        ]);
    }
  });
  await t.test("版本撤回不能用另一周代替，缺期不推断变化", async () => {
    await db.query("DELETE FROM publications WHERE report_id=$1", [
      releases[1].reportId,
    ]);
    assert.doesNotMatch(
      JSON.stringify(await history(second)),
      /新增阻塞|持续阻塞|解除阻塞/,
    );
    const follow = (await ask(second, "详细解释原因 PRIVATE_NOTE")).done;
    assert.doesNotMatch(JSON.stringify(follow), /新增阻塞|持续阻塞|解除阻塞/);
    const gap = (
      await ask({ token: second.token }, "比较最近两期已发布周报的风险")
    ).done;
    assert.match(gap.content, /缺期.*2026-12-18/);
    assert.doesNotMatch(gap.content, /新增阻塞|持续阻塞|解除阻塞/);
    assert.deepEqual(requests, []);
    assert.deepEqual(
      (await (await call(admin, "memories")).json()).memories,
      [],
    );
  });
  await t.test("新进度与待审变体在首轮进入本地进度工具", async () => {
    const responses = [];
    for (const content of [
      "本周新进度里有哪些延期风险？",
      "结合这周的进度判断风险",
      "待审的本周进度原文",
      "未正式发布的进展",
    ])
      responses.push(
        (await ask({ token: first.token }, content + " PRIVATE_ROUTE")).done,
      );
    assert.equal(requests.length, 0);
    for (const done of responses) {
      assert.equal(done.noMemory, true);
      assert.match(done.content, /暂无可核对的本周进度/);
      assert.ok(
        done.agent.steps.some(
          (s: AgentStep) => s.tool === "progress" && s.status === "completed",
        ),
      );
    }
  });
});
