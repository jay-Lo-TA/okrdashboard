import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Client } from "pg";
import { agentFixture, agentNow } from "./agent-fixtures";

test("隔离周报只凭任务和团队授权复用首页的事实、版本与引用", async (t) => {
  const { db, first, job, releases, snapshotId } = await agentFixture(t, true);
  t.mock.timers.enable({ apis: ["Date"], now: +agentNow });
  const origin = (process.env.APP_ORIGIN = "http://localhost");
  const { handle } = await import("../lib/api");
  const { analyzeRisk } = await import("../lib/agent-risk");
  const question =
    "比较两期已发布周报并解释风险，结合本周进度按优先级拟跟进文案";
  const network = t.mock.method(globalThis, "fetch", async () => {
    throw Error("禁止外发");
  });
  const query = t.mock.method(Client.prototype, "query");
  const statements = () =>
    query.mock.calls.map(({ arguments: [sql] }) => {
      assert.equal(typeof sql, "string");
      return String(sql).trim();
    });
  const response = await handle(
    new Request(origin + "/api/chat", {
      method: "POST",
      headers: { origin, cookie: "okr_session=" + first.token },
      body: JSON.stringify({
        requestId: randomUUID(),
        conversationId: first.conversationId,
        content: question,
      }),
    }),
    ["chat"],
  );
  const home = JSON.parse((await response.text()).trim().split("\n").at(-1)!);
  assert.equal(home.type, "done");
  assert.equal(home.status, "completed");
  assert.match(home.content, /暂无可核对的本周进度/);
  const writes = statements().filter((s) =>
    /^(INSERT|UPDATE|DELETE|TRUNCATE)\b/i.test(s),
  );
  assert.ok(writes.length);
  for (const s of writes)
    assert.match(
      s,
      /^(INSERT INTO|UPDATE) (chat_messages|chat_risk_turns|chat_limits|conversations)\b/i,
    );

  await db.exec("DELETE FROM sessions; DELETE FROM conversations;");
  query.mock.resetCalls();
  const result = await analyzeRisk(job, question, { now: agentNow });
  assert.equal(result.status, "completed");
  const { content, sources, agent } = result.value;
  assert.equal(content, home.content);
  assert.deepEqual(sources, home.sources);
  assert.deepEqual(agent.drafts, home.agent.drafts);
  assert.deepEqual(agent.previews, []);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_|log-3|90%|30%/);
  assert.equal(sources.length, 9);
  for (const [kr, change] of [
    ["A", "新增阻塞"],
    ["B", "持续阻塞"],
    ["C", "阻塞已解除"],
  ]) {
    assert.match(content, new RegExp("结果 " + kr + " · 判断 " + change));
    for (const [i, ref] of releases.slice(1).entries()) {
      assert.ok(
        sources.some(
          (s) =>
            s.type === "week" &&
            s.krId === kr &&
            s.logId === "log-" + (i + 1) + kr &&
            s.reportId === ref.reportId &&
            s.weekVersionId === ref.weekVersionId &&
            s.cutoffDate === ref.cutoffDate,
        ),
      );
    }
    assert.ok(
      sources.some(
        (s) =>
          s.type === "graph" &&
          s.versionId === snapshotId &&
          s.target.id === kr,
      ),
    );
  }

  const sql = statements();
  assert.ok(sql.some((s) => /week_releases/.test(s)));
  assert.ok(sql.some((s) => /okr_nodes/.test(s)));
  for (const s of sql) {
    assert.match(
      s,
      /^(SELECT\b|WITH\b|BEGIN$|COMMIT$|SET TRANSACTION .*READ ONLY$)/i,
    );
    assert.doesNotMatch(
      s,
      /\b(admins|sessions|conversations|chat_\w+|memories|INSERT|UPDATE|DELETE|TRUNCATE|MERGE)\b/i,
    );
  }
  assert.equal(network.mock.callCount(), 0);
  t.diagnostic(
    `首页仅会话写入 ${writes.length} 次，后台 SQL ${sql.length} 条，个人表、写入、外发均为 0`,
  );

  const mixed = { ...first, ...job };
  for (const invalid of [
    { ...job, sourceKey: "other" },
    { ...job, taskId: "" },
    mixed,
  ])
    assert.equal((await analyzeRisk(invalid, question)).status, "denied");
});
