import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { encrypt } from "../lib/security";
import { agentFixture, agentNow as now } from "./agent-fixtures";

test("模型出站只从重新授权的引用生成，默认全本地", async (t) => {
  const { db, admin, first, job } = await agentFixture(t);
  const { rankAgentProgress } = await import("../lib/agent-model");
  const { queryAgentProgress } = await import("../lib/agent-evidence");
  const [row] = await queryAgentProgress(admin, now);
  const approval = {
    id: randomUUID(),
    version: 1,
    baseUrl: "https://model.invalid/v1",
    model: "synthetic",
  };
  process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
  delete process.env.OKR_AGENT_MODEL_APPROVAL;
  const data = {
    model: approval.model,
    baseUrl: approval.baseUrl,
    name: "PRIVATE_NAME",
    encryptedKey: encrypt("test-model"),
  };
  await db.query(
    "INSERT INTO configurations(id,name,kind,version,data) VALUES($1,'model','model',1,$2)",
    [approval.id, data],
  );
  await db.query("UPDATE app_state SET chat_model_id=$1", [approval.id]);
  const injected = {
    question: "PRIVATE_BODY",
    history: ["PRIVATE_HISTORY"],
    memory: "PRIVATE_MEMORY",
    trace: "PRIVATE_TRACE",
    error: "PRIVATE_EXCEPTION",
    followUp: "只看 PRIVATE_FOLLOW",
  };
  const requests: Request[] = [];
  const result = (content: unknown) =>
    Response.json({
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: { role: "assistant", content: JSON.stringify(content) },
        },
      ],
    });
  let response = async () => result({ order: [1] });
  let checks = 0;
  const options = {
    ...injected,
    now,
    signal: new AbortController().signal,
    recheck: async () => {
      checks++;
    },
    transport: async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push(new Request(url, init));
      return response();
    },
  };
  const call = () => rankAgentProgress(admin, [row.source], options);
  assert.equal(await call(), null);
  for (const patch of [
    { version: 2 },
    { id: randomUUID() },
    { baseUrl: "https://other.invalid/v1" },
    { model: "different" },
  ]) {
    process.env.OKR_AGENT_MODEL_APPROVAL = JSON.stringify({
      ...approval,
      ...patch,
    });
    assert.equal(await call(), null);
  }
  for (const baseUrl of [
    "http://model.invalid",
    "https://model.invalid/?private",
    "https://user@model.invalid/v1",
    "https://model.invalid/v1#fragment",
  ]) {
    process.env.OKR_AGENT_MODEL_APPROVAL = JSON.stringify({
      ...approval,
      baseUrl,
    });
    await db.query("UPDATE configurations SET data=$2 WHERE id=$1", [
      approval.id,
      { ...data, baseUrl },
    ]);
    assert.equal(await call(), null);
  }
  await db.query("UPDATE configurations SET data=$2 WHERE id=$1", [
    approval.id,
    data,
  ]);
  process.env.OKR_AGENT_MODEL_APPROVAL = JSON.stringify(approval);
  for (const actor of [first, job])
    assert.equal(await rankAgentProgress(actor, [row.source], options), null);
  assert.equal(
    await rankAgentProgress(
      admin,
      [{ ...row.source, logId: "PRIVATE_FORGED" }],
      options,
    ),
    null,
  );
  assert.equal(requests.length, 0);
  await t.test("追问、异常、重试均重建白名单并限制携带字段", async () => {
    assert.deepEqual(await call(), [0]);
    response = async () => {
      throw Error("PRIVATE_EXCEPTION");
    };
    assert.equal(await call(), null);
    response = async () =>
      requests.length === 3
        ? new Response("PRIVATE_ERROR", { status: 503 })
        : result({ order: [1] });
    assert.deepEqual(await call(), [0]);
    assert.equal(requests.length, 4);
    assert.ok(checks >= 4);
    for (const request of requests) {
      assert.equal(request.url, "https://model.invalid/v1/chat/completions");
      assert.equal(request.redirect, "error");
      assert.deepEqual(Object.fromEntries(request.headers), {
        "content-type": "application/json",
        authorization: "Bearer test-model",
      });
      const body = await request.json();
      assert.doesNotMatch(JSON.stringify(body), /PRIVATE|log-3A|[a-f0-9]{8}-/);
      assert.deepEqual(body, {
        model: "synthetic",
        stream: false,
        messages: [
          {
            role: "system",
            content:
              "按需优先核实的顺序排列进度记录。仅返回 JSON 对象，order 为所有编号各一次的数组。",
          },
          {
            role: "user",
            content: JSON.stringify([
              { id: 1, date: "2026-12-25", progress: 90 },
            ]),
          },
        ],
      });
    }
  });
  await t.test(
    "拒绝无效编号、额外文本、超长响应、重定向和迟到响应",
    async () => {
      for (const bad of [
        result({ order: [2] }),
        result({ order: [1, 1] }),
        result({ order: [1], reason: "PRIVATE" }),
        result({ order: ["1"] }),
        result("x".repeat(70000)),
        Response.redirect("https://different.invalid"),
        Response.json({ choices: [{ message: { content: '{"order":[1]}' } }] }),
      ]) {
        response = async () => bad;
        assert.equal(await call(), null);
      }
      response = async () => {
        delete process.env.OKR_AGENT_MODEL_APPROVAL;
        return result({ order: [1] });
      };
      assert.equal(await call(), null);
    },
  );
  await t.test("撤权后重试和后续追问零外发", async () => {
    process.env.OKR_AGENT_MODEL_APPROVAL = JSON.stringify(approval);
    const before = requests.length;
    response = async () => {
      await db.query("UPDATE admins SET role='member' WHERE id=$1", [
        admin.accountId,
      ]);
      return new Response("PRIVATE_RETRY", { status: 429 });
    };
    assert.equal(await call(), null);
    assert.equal(await call(), null);
    assert.equal(requests.length, before + 1);
  });
});
