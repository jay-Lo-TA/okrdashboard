import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  agentRoute,
  runAgent,
  type AgentOptions,
  type AgentStep,
} from "../lib/agent-runtime";

const home = {
  kind: "home",
  accountId: "member",
  conversationId: "one",
} as const;
const job = { kind: "job", taskId: "one" } as const;
const options: AgentOptions = {
  identity: home,
  allowed: ["published", "progress", "verify"],
  reauthorize: async () => true,
};

test("跨周风险独立于深度，单期和历史填写率保留原路由", () => {
  for (const q of [
    "查本周填写率",
    "本周哪些 KR 有延期风险",
    "上期周报有什么阻塞",
    "对比最近两期填写率",
    "第2周有哪些风险",
    "最近12周的延期风险",
  ]) {
    assert.equal(agentRoute(home, q).mode, "legacy", q);
  }
  assert.equal(agentRoute(home, "查本周填写率").depth, "quick");
  for (const q of [
    "比较两期并解释风险",
    "对比最近两期已发布周报，哪些 KR 的延期风险上升了？结合本周进度，帮我拟好跟进内容。",
    "本周和上周相比有哪些新增阻塞",
    "跨周分析风险",
    "最近2周哪些KR从阻塞恢复了？",
    "对比最近两份已发布周报，哪些 KR 新增了阻塞？",
    "本周比上一周有哪些延期风险？",
  ]) {
    const route = agentRoute(home, q);
    assert.equal(route.mode, "risk", q);
    assert.equal(route.depth, "deep", q);
  }
  assert.equal(agentRoute(home, "简要对比两期风险").depth, "quick");
  assert.equal(agentRoute(home, "深入分析本周进度").depth, "deep");
});

test("追问调整深度只继承同一账号、会话的目标和版本，后台不读个人上下文", () => {
  const prior = {
    identity: home,
    mode: "risk",
    depth: "deep",
    scope: { objectiveId: "A", versionIds: ["v1", "v2"] },
  } as const;
  for (const q of [
    "只看影响目标 A 的",
    "帮我拟跟进文案",
    "再详细一点",
    "简单说",
    "切换到快查",
    "只给结论",
  ]) {
    const route = agentRoute(home, q, prior);
    assert.equal(route.mode, "risk", q);
    assert.deepEqual(route.scope, prior.scope);
    assert.equal(route.depth, /简单|快查|只给/.test(q) ? "quick" : "deep", q);
  }
  assert.equal(
    agentRoute(home, "再深入分析一下", { ...prior, depth: "quick" }).depth,
    "deep",
  );
  const scope = { ...prior.scope, raw: "PRIVATE" };
  assert.deepEqual(
    agentRoute(home, "继续", { ...prior, scope }).scope,
    prior.scope,
  );
  for (const identity of [
    job,
    { ...home, accountId: "other" },
    { ...home, conversationId: "two" },
  ]) {
    const route = agentRoute(identity, "只看影响目标 A 的", prior);
    assert.equal(route.scope, undefined);
    assert.equal(route.mode, "legacy");
  }
  for (const q of [
    "查本周填写率",
    "只看本周进度",
    "查上期风险",
    "只看最近一期周报",
  ]) {
    assert.equal(agentRoute(home, q, prior).scope, undefined);
    assert.equal(agentRoute(home, q, prior).mode, "legacy");
  }
});

test("执行前先鉴权，拒绝已失效的调用和已超时的请求", async () => {
  let calls = 0;
  const run = async () => ++calls;
  const denied = await runAgent(
    { ...options, reauthorize: async () => false },
    run,
  );
  assert.equal(denied.status, "denied");
  const timeout = await runAgent({ ...options, timeoutMs: 0 }, run);
  assert.equal(timeout.status, "timeout");
  assert.equal(calls, 0);
});

test("真实只读步骤每步重验，失败只显示固定摘要，保留可核对的结果", async () => {
  const events: AgentStep[] = [];
  const sequence: string[] = [];
  let checks = 0;
  const result = await runAgent(
    {
      ...options,
      onStep: (e) => {
        events.push(e);
        sequence.push(e.status);
      },
      reauthorize: async (id) => {
        assert.deepEqual(id, home);
        checks++;
        return true;
      },
    },
    async ({ step }) => {
      const one = await step("published", async ({ identity }) => {
        sequence.push("read");
        assert.deepEqual(identity, home);
        return { id: "v1", raw: "PRIVATE" };
      });
      assert.ok(one.ok);
      const two = await step("progress", async () => {
        sequence.push("read");
        throw Error("PRIVATE");
      });
      assert.equal(two.ok, false);
      const valid = await step("verify", async () => {
        sequence.push("read");
        return one.value.id;
      });
      return valid.ok ? valid.value : null;
    },
  );
  assert.equal(result.status, "partial");
  assert.equal(result.value, "v1");
  assert.deepEqual(sequence, [
    "started",
    "read",
    "completed",
    "started",
    "read",
    "failed",
    "started",
    "read",
    "completed",
  ]);
  assert.ok(checks >= 4);
  assert.ok(events.every((e) => e.summary && e.index >= 1));
  assert.doesNotMatch(JSON.stringify({ events, result }), /PRIVATE|member/);
});

test("后台与首页并发隔离，拒绝混合身份、越权工具和未知名称", async () => {
  const read = (identity: AgentOptions["identity"]) =>
    runAgent({ ...options, identity }, async ({ step }) =>
      step("published", async (ctx) => ctx.identity),
    );
  const [a, b, c] = await Promise.all([
    read(home),
    read(job),
    read({ ...home, accountId: "admin" }),
  ]);
  assert.deepEqual(
    [a.value, b.value, c.value].map((v) => v?.ok && v.value),
    [home, job, { ...home, accountId: "admin" }],
  );
  const mixed = { ...job, accountId: "member", memory: "PRIVATE" };
  assert.equal((await read(mixed)).status, "denied");
  let calls = 0;
  for (const name of ["relations", "send", "constructor"]) {
    const result = await runAgent(options, async ({ step }) =>
      step(name as "relations", async () => ++calls),
    );
    assert.equal(result.status, "denied");
  }
  assert.equal(calls, 0);
});

test("鉴权撤回或异常强制停止，无旧结果，不能被可选步骤吞掉", async () => {
  for (const throws of [false, true]) {
    let valid = true,
      calls = 0;
    const result = await runAgent(
      {
        ...options,
        reauthorize: async () => {
          if (!valid && throws) throw Error("PRIVATE");
          return valid;
        },
      },
      async ({ step }) => {
        try {
          await step("published", async () => {
            valid = false;
            return "PRIVATE";
          });
          await step("progress", async () => ++calls);
        } catch {
          /* 业务尝试恢复 */
        }
        return "PRIVATE";
      },
    );
    assert.equal(result.status, "denied");
    assert.equal(calls, 0);
    assert.equal(result.value, undefined);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  }
});

test("限制总步数、拒绝并行和结束后追加调用", async () => {
  let calls = 0;
  const read = async () => ++calls;
  const capped = await runAgent(
    { ...options, maxSteps: 1 },
    async ({ step }) => {
      await step("published", read);
      return step("verify", read);
    },
  );
  assert.equal(capped.status, "limit");
  assert.equal(calls, 1);
  const parallel = await runAgent(options, async ({ step }) =>
    Promise.all([step("published", read), step("progress", read)]),
  );
  assert.equal(parallel.status, "limit");
  let late!: () => Promise<unknown>;
  await runAgent(options, async ({ step }) => {
    late = () => step("published", read);
  });
  const count = calls;
  await assert.rejects(late);
  assert.equal(calls, count);
});

test(
  "外部停止、总超时、重试换代均阻止晚返回和后续调用",
  { timeout: 1500 },
  async () => {
    for (const mode of ["stop", "timeout", "retry"]) {
      let release!: () => void, started!: () => void;
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      const controller = new AbortController();
      let current = true;
      const events: AgentStep[] = [];
      let observed!: AbortSignal;
      const pending = runAgent(
        {
          ...options,
          signal: controller.signal,
          timeoutMs: mode === "timeout" ? 20 : 500,
          isCurrent: () => current,
          onStep: (e) => events.push(e),
        },
        async ({ step }) => {
          await step("published", async ({ signal }) => {
            observed = signal;
            started();
            await waiting;
            return "OLD";
          });
          return step("verify", async () => "OLD");
        },
      );
      await ready;
      if (mode === "stop") controller.abort(Error("PRIVATE"));
      if (mode === "retry") {
        current = false;
        const next = await runAgent(options, async ({ step }) =>
          step("published", async () => "NEW"),
        );
        assert.deepEqual(next.value, { ok: true, value: "NEW" });
        release();
      }
      const result = await pending;
      assert.equal(result.status, mode === "timeout" ? "timeout" : "stopped");
      assert.equal(observed.aborted, true);
      assert.equal(result.value, undefined);
      release();
      await setImmediate();
      assert.deepEqual(
        events.map((e) => e.status),
        ["started"],
      );
    }
  },
);
