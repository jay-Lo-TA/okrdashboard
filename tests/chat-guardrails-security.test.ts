import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Client } from "pg";
import { encrypt } from "../lib/security";
import { agentFixture, agentNow } from "./agent-fixtures";
import { modelInput, modelResponse } from "./fixtures";

test("审核不可用时首页仍按已发布权限拆分统计与明细", async (t) => {
  const { db, admin, first, releases } = await agentFixture(t);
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
    name: "模拟规则",
    intent: "预约",
    positive: "预约会议室",
    negative: "查阅记录",
    reply: "请使用预约页面",
    enabled: true,
    order: 1,
    priority: 1,
  };
  await db.query(
    "UPDATE app_state SET chat_model_id=$1, chat_policy=jsonb_set(chat_policy,'{rules}',$2)",
    [model, JSON.stringify([rule])],
  );
  const sql = t.mock.method(Client.prototype, "query");
  const details = () =>
    sql.mock.calls.filter((c) =>
      /\b(okr_logs|report_page_krs|query_api\.logs)\b/.test(
        String(c.arguments[0]),
      ),
    );
  const calls: ReturnType<typeof modelInput>[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://model.invalid/chat/completions");
    const input = modelInput(init);
    calls.push(input);
    if (input.rules) return new Response(null, { status: 503 });
    return modelResponse({ kind: "weeks", view: "logs" });
  });
  for (const user of [admin, first]) {
    for (const enabled of [false, true]) {
      await db.query(
        "UPDATE app_state SET chat_policy=jsonb_set(chat_policy,'{categories,logs}',to_jsonb($1::boolean)) || jsonb_build_object('version',(chat_policy->>'version')::int+1)",
        [enabled],
      );
      sql.mock.resetCalls();
      calls.length = 0;
      const response = await handle(
        new Request(origin + "/api/chat", {
          method: "POST",
          headers: { origin, cookie: "okr_session=" + user.token },
          body: JSON.stringify({
            requestId: randomUUID(),
            content: "上周填写率和日志原文",
          }),
        }),
        ["chat"],
      );
      assert.equal(response.status, 200);
      const raw = await response.text();
      const done = JSON.parse(raw.trim().split("\n").at(-1)!);
      assert.equal(done.status, "completed");
      assert.equal(done.sources[0].versionId, releases[2].reportId);
      assert.match(done.content, /3\/3.*100\.0%/);
      assert.deepEqual(
        calls.map((c) => (c.rules ? "review" : c.phase)),
        ["review", "plan"],
      );
      assert.doesNotMatch(JSON.stringify(calls), /联调阻塞|PRIVATE/);
      if (enabled) {
        assert.ok(details().length);
        assert.match(done.content, /联调阻塞/);
      } else {
        assert.equal(details().length, 0);
        assert.match(done.content, /进度日志明细未开放/);
        assert.doesNotMatch(raw, /联调阻塞|PRIVATE/);
      }
    }
  }
});
