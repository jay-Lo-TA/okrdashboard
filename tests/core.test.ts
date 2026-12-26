import { defaultSystemInstruction } from "../lib/system-instruction";
import type { Source } from "../lib/types";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  modelResponse,
  snapshot,
  source,
  raw,
  run,
  mockModel,
} from "./fixtures";
import {
  normalize,
  Feishu,
  FeishuPermissionError,
  validateFields,
  text,
} from "../lib/feishu";
import { statistics, generate, chat } from "../lib/reports";
import {
  encrypt,
  decrypt,
  hashPassword,
  verifyPassword,
  safeJson,
} from "../lib/security";
import { renderDashboard, renderReport } from "../lib/render";
process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
const model = {
  name: "test",
  baseUrl: "https://model.invalid/v1",
  model: "test",
  encryptedKey: encrypt("secret"),
};
test("共享、多父级、孤立分组和真实零值", () => {
  const s = snapshot();
  assert.equal(Object.keys(s.graph.nodes).length, 6);
  assert.equal(s.graph.nodes.k1.shared, 2);
  assert.equal(s.graph.sharedCount, 1);
  assert.equal(s.graph.nodes.k1.baseline, "0");
  assert.equal(s.graph.nodes.k1.progress, "0");
  assert.deepEqual(s.graph.nodes["unlinked-results"].children, ["k3"]);
  assert.ok(s.graph.nodes.k1.children.includes("k2"));
});
test("拒绝悬空关系与循环", () => {
  let r = structuredClone(raw);
  r.keyResults[0].fields.objectiveIds = ["missing"];
  assert.throws(() => normalize(source, r, {}), /类型|悬空/);
  r = structuredClone(raw);
  r.keyResults[0].fields.parentResultIds = ["k2"];
  assert.throws(() => normalize(source, r, {}), /循环/);
});
test("自然周日期、代填、空日志、无进展、多 KR 和独立日志去重", () => {
  const s = statistics(snapshot(), run);
  assert.deepEqual(s.stats, {
    total: 2,
    filled: 2,
    missing: 0,
    logCount: 1,
    rate: 100,
  });
  assert.equal(s.owners[0].filled, 2);
  const zero = statistics(snapshot(), { ...run, statuses: ["不存在"] });
  assert.equal(zero.stats.rate, null);
});
test("安全：加密、防篡改、密码和内嵌 JSON", () => {
  const enc = encrypt("private");
  assert.equal(decrypt(enc), "private");
  assert.throws(() => decrypt(enc.slice(0, -4) + "AAAA"));
  const hash = hashPassword("long-password");
  assert.ok(verifyPassword("long-password", hash));
  assert.ok(!verifyPassword("wrong", hash));
  assert.ok(!safeJson("</script>").includes("<"));
});
test("字段改名保留 ID；类型变化阻止同步", () => {
  const s = structuredClone(source);
  s.tables.objectives.fields = { title: { id: "fld1", type: 1 } };
  validateFields(s, "objectives", [
    { field_id: "fld1", field_name: "新标题", type: 1 },
  ]);
  assert.throws(
    () =>
      validateFields(s, "objectives", [
        { field_id: "fld1", field_name: "新标题", type: 2 },
      ]),
    /类型/,
  );
});
test("分页完整性、Wiki 类型与权限失败", async () => {
  const mock: typeof fetch = async (url) => {
    const u = String(url);
    if (u.includes("/auth/"))
      return Response.json({
        code: 0,
        tenant_access_token: "test",
        expire: 7200,
      });
    if (u.includes("page_token=next"))
      return Response.json({ code: 0, data: { items: [2], has_more: false } });
    if (u.includes("wiki/"))
      return Response.json({ code: 0, data: { node: { obj_type: "docx" } } });
    return Response.json({
      code: 0,
      data: { items: [1], has_more: true, page_token: "next" },
    });
  };
  const f = new Feishu("test", "test", mock);
  assert.deepEqual(await f.pages("bitable/v1/x"), [1, 2]);
  await assert.rejects(
    () => f.resolve("https://example.feishu.cn/wiki/test"),
    /不是多维/,
  );
  await assert.rejects(() => f.resolve("https://evil.example/base/x"), /飞书/);
});
test("权限错误保留失败步骤和权限项，不泄露原始响应", async () => {
  const transport: typeof fetch = async (url) =>
    String(url).includes("/auth/")
      ? Response.json({
          code: 0,
          tenant_access_token: "private-token",
          expire: 7200,
        })
      : Response.json(
          {
            code: 99991672,
            msg: "private-upstream-message",
            error: {
              permission_violations: [
                {
                  type: "action_scope_required",
                  subject: "bitable:app:readonly",
                },
                { type: "action_scope_required", subject: "base:table:read" },
                {
                  type: "action_scope_required",
                  subject: "<script>bad</script>",
                },
                { type: "resource_permission", subject: "private-resource" },
              ],
            },
          },
          { status: 400 },
        );
  const f = new Feishu("test", "private-secret", transport);
  for (const [path, stage] of [
    ["wiki/v2/spaces/get_node?token=test", "解析 Wiki 节点"],
    ["bitable/v1/apps/test/tables?page_size=100", "读取数据表列表"],
    ["bitable/v1/apps/test/tables/table/fields", "读取字段结构"],
    ["bitable/v1/apps/test/tables/table/records", "读取记录"],
  ]) {
    await assert.rejects(
      () => f.request(path),
      (error: unknown) => {
        assert.ok(error instanceof FeishuPermissionError);
        assert.equal(error.stage, stage);
        assert.deepEqual(error.missingScopes, [
          "bitable:app:readonly",
          "base:table:read",
        ]);
        assert.ok(error.message.includes("应用身份权限"));
        assert.ok(!/private|<script>/.test(error.message));
        return true;
      },
    );
  }
});
test("权限错误未提供 scope 明细时仍保留发布指导", async () => {
  const f = new Feishu("test", "test", async (url) =>
    Response.json(
      String(url).includes("/auth/")
        ? { code: 0, tenant_access_token: "test", expire: 7200 }
        : { code: 99991672 },
    ),
  );
  await assert.rejects(
    () => f.request("bitable/v1/apps/test/tables"),
    (error: unknown) => {
      assert.ok(error instanceof FeishuPermissionError);
      assert.deepEqual(error.missingScopes, []);
      assert.ok(error.message.includes("发布新版本"));
      return true;
    },
  );
});
test("AI 按系统指令生成、证据检查、草稿渲染安全", async () => {
  const s = snapshot();
  s.logs[0].body = "<script>alert(1)</script>";
  const r = await generate(
    s,
    run,
    model,
    defaultSystemInstruction,
    1,
    async () => {},
    mockModel(),
  );
  assert.equal(r.entries.length, 2);
  assert.equal(r.stats.logCount, 1);
  assert.equal(r.entries[0].reportedProgress, 0);
  assert.ok(renderReport(r).includes("&lt;script&gt;"));
  await assert.rejects(
    () =>
      generate(
        s,
        run,
        model,
        defaultSystemInstruction,
        1,
        async () => {},
        mockModel(true),
      ),
    /校验失败/,
  );
  const html = await renderDashboard(s.graph, r);
  assert.ok(!html.includes("__DATASET__"));
  assert.ok(!html.includes("37 = 19"));
  assert.ok(html.includes('id="status-filter"'));
});
test("模型限流与无效 JSON 不产生报告", async () => {
  await assert.rejects(
    () => chat(model, [], async () => new Response("", { status: 429 })),
    /429/,
  );
  await assert.rejects(
    () =>
      generate(
        snapshot(),
        run,
        model,
        defaultSystemInstruction,
        1,
        async () => {},
        async () => modelResponse("invalid"),
      ),
    /校验失败/,
  );
});
test("同步前后版本变化整轮重试，持续变化拒绝发布", async () => {
  const src = structuredClone(source);
  const required: Record<string, Record<string, number>> = {
    objectives: { title: 1 },
    keyResults: { title: 1, objectiveIds: 18 },
    people: { name: 1 },
    logs: { date: 5, krIds: 18, body: 1, author: 11 },
  };
  for (const [role, fields] of Object.entries(required))
    src.tables[role as keyof Source["tables"]].fields = Object.fromEntries(
      Object.entries(fields).map(([name, type]) => [
        name,
        { id: "fld" + name, type },
      ]),
    );
  let calls = 0;
  let alwaysChanging = false;
  const transport: typeof fetch = async (url) => {
    const u = new URL(String(url));
    if (u.pathname.includes("/auth/"))
      return Response.json({
        code: 0,
        tenant_access_token: "test",
        expire: 7200,
      });
    if (u.pathname.endsWith("/tables")) {
      calls++;
      return Response.json({
        code: 0,
        data: {
          items: Object.entries(src.tables).map(([role, t]) => ({
            table_id: t.id,
            revision: alwaysChanging ? calls : calls === 1 ? 1 : 2,
            name: role,
          })),
          has_more: false,
        },
      });
    }
    const role = Object.keys(src.tables).find((r) =>
      u.pathname.includes(src.tables[r as keyof Source["tables"]].id),
    )!;
    if (u.pathname.endsWith("/fields"))
      return Response.json({
        code: 0,
        data: {
          items: Object.entries(required[role]).map(([name, type]) => ({
            field_id: "fld" + name,
            field_name: name,
            type,
            property: {
              table_id:
                "tbl" + (name === "objectiveIds" ? "objectives" : "keyResults"),
            },
          })),
          has_more: false,
        },
      });
    return Response.json({
      code: 0,
      data: { items: raw[role as keyof typeof raw], has_more: false },
    });
  };
  const f = new Feishu("test", "test", transport);
  const s = await f.sync(src, async () => {});
  assert.equal(calls, 4);
  assert.ok(s.graph.nodes.k1);
  alwaysChanging = true;
  calls = 0;
  await assert.rejects(() => f.sync(src, async () => {}), /持续变化/);
  assert.equal(calls, 6);
});
test("参与人姓名支持返回文本的公式字段，并保留负责人记录关联", () => {
  const config = structuredClone(source);
  config.tables.people.fields.name = { id: "fldName", type: 20 };
  validateFields(config, "people", [
    { field_id: "fldName", field_name: "成员名", type: 20 },
  ]);
  const values: Parameters<typeof normalize>[1] = structuredClone(raw);
  values.people[0].fields.name = {
    type: 1,
    value: [{ type: "text", text: "测试负责人" }],
  };
  const snapshot = normalize(config, values, {});
  assert.equal(snapshot.graph.nodes.k1.owner, "测试负责人");
  assert.deepEqual(snapshot.graph.nodes.k1.ownerIds, ["p1"]);
});
test("参与人姓名仍拒绝不适用类型和映射后的类型变更", () => {
  const config = structuredClone(source);
  config.tables.people.fields.name = { id: "fldName", type: 2 };
  assert.throws(
    () =>
      validateFields(config, "people", [
        { field_id: "fldName", field_name: "数字列", type: 2 },
      ]),
    /字段类型不适用/,
  );
  config.tables.people.fields.name.type = 20;
  assert.throws(
    () =>
      validateFields(config, "people", [
        { field_id: "fldName", field_name: "成员名", type: 1 },
      ]),
    /类型变化/,
  );
});
test("参与人公式的 users 包装正确解析姓名，空公式保留为空", () => {
  const config = structuredClone(source);
  config.tables.people.fields.name = { id: "fldName", type: 20 };
  const values: Parameters<typeof normalize>[1] = structuredClone(raw);
  values.people[0].fields.name = {
    users: [{ id: "ou_test", name: "公式负责人" }],
  };
  assert.equal(
    normalize(config, values, {}).graph.nodes.k1.owner,
    "公式负责人",
  );
  assert.equal(text({ users: [] }), "");
});
