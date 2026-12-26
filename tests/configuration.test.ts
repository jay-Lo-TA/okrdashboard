import { test } from "node:test";
import assert from "node:assert/strict";
import { catalogMetadata, modelSchema, sourceSchema } from "../lib/types";
import { modelProviders, providerForUrl } from "../lib/model-providers";
import { source } from "./fixtures";

test("表结构持久化只保留映射所需信息，不保存预览记录或访问令牌", () => {
  const catalog = catalogMetadata({
    token: "private-token",
    tables: [
      {
        table_id: "tblobjectives",
        name: "目标",
        fields: [
          {
            field_id: "fldTitle",
            field_name: "标题",
            type: 1,
            property: {
              table_id: "tblrelated",
              formula_expression: "private-expression",
              options: [{ id: "optDeptOne", name: "研发部", color: 1 }],
            },
          },
        ],
        preview: [
          { record_id: "private-record", fields: { title: "private-content" } },
        ],
      },
    ],
  });
  assert.deepEqual(catalog, {
    tables: [
      {
        table_id: "tblobjectives",
        name: "目标",
        fields: [
          {
            field_id: "fldTitle",
            field_name: "标题",
            type: 1,
            property: {
              table_id: "tblrelated",
              options: [{ id: "optDeptOne", name: "研发部" }],
            },
          },
        ],
      },
    ],
  });
  assert.ok(!JSON.stringify(catalog).includes("private-"));
  assert.equal(
    sourceSchema.parse({ ...source, catalog }).catalog?.tables[0].fields[0]
      .field_name,
    "标题",
  );
  assert.equal(sourceSchema.parse(source).catalog, undefined);
});

test("模型配置兼容旧连接，根据地址识别预设，未知地址归为自定义", () => {
  for (const p of modelProviders.filter((p) => p.id !== "custom")) {
    assert.equal(providerForUrl(p.baseUrl + "/"), p.id);
    assert.equal(
      modelSchema.parse({
        provider: p.id,
        name: p.name,
        baseUrl: p.baseUrl,
        model: "user-model",
      }).provider,
      p.id,
    );
  }
  assert.equal(providerForUrl("http://127.0.0.1:3101/v1"), "custom");
  assert.equal(
    modelSchema.parse({
      name: "旧模型",
      baseUrl: "https://model.example/v1",
      model: "legacy",
    }).provider,
    undefined,
  );
});

test("飞书普通字段的 property 为 null 时仍可保存结构", () => {
  const catalog = catalogMetadata({
    tables: [
      {
        table_id: "tbltest",
        name: "目标",
        fields: [
          { field_id: "fldtext", field_name: "标题", type: 1, property: null },
        ],
      },
    ],
  });
  assert.equal(catalog.tables[0].fields[0].property, null);
});

test("系统指令支持整篇规则，拒绝空白和超限输入", async () => {
  const { systemInstructionSchema } = await import("../lib/types");
  assert.equal(
    systemInstructionSchema.safeParse({ systemPrompt: "   " }).success,
    false,
  );
  assert.equal(
    systemInstructionSchema.safeParse({ systemPrompt: "字".repeat(30001) })
      .success,
    false,
  );
  assert.equal(
    systemInstructionSchema.parse({ systemPrompt: "  # 规则\n总结进度  " })
      .systemPrompt,
    "# 规则\n总结进度",
  );
});
