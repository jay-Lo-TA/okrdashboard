import { test } from "node:test";
import assert from "node:assert/strict";
import { Feishu, normalize } from "../lib/feishu";
import { catalogMetadata } from "../lib/types";
import { source, raw } from "./fixtures";
import { scheduledSource } from "./scheduled-feishu";

function fixture() {
  const s = structuredClone(source);
  s.tables.keyResults.fields = {
    dept: { id: "fldDept", type: 19 },
    period: { id: "fldPeriod", type: 20 },
    status: { id: "fldStatus", type: 3 },
  };
  const catalog = catalogMetadata({
    tables: [
      {
        table_id: s.tables.people.id,
        name: "参与人",
        fields: [
          {
            field_id: "fldDepartment",
            field_name: "部门",
            type: 3,
            property: {
              options: [
                { id: "optDeptOne", name: "研发部" },
                { id: "optDeptTwo", name: "TD部" },
              ],
            },
          },
        ],
      },
      {
        table_id: s.tables.objectives.id,
        name: "目标",
        fields: [
          {
            field_id: "fldQuarter",
            field_name: "季度",
            type: 3,
            property: { options: [{ id: "optQuarter", name: "Q4" }] },
          },
        ],
      },
      {
        table_id: s.tables.keyResults.id,
        name: "KR",
        fields: [
          { field_id: "fldDept", field_name: "所属部门", type: 19 },
          { field_id: "fldPeriod", field_name: "周期", type: 20 },
          {
            field_id: "fldStatus",
            field_name: "状态",
            type: 3,
            property: { options: [{ id: "optRunning", name: "进行中" }] },
          },
        ],
      },
    ],
  });
  const data: Record<string, any[]> = structuredClone(raw);
  Object.assign(data.keyResults[0].fields, {
    dept: ["optDeptOne", "optDeptTwo", "optDeptOne"],
    period: { value: ["optQuarter", "optQuarter"] },
    status: "optRunning",
  });
  return { s, catalog, data };
}

test("查找引用与公式解析选项名称，保留原始值并去重部门和周期", () => {
  const { s, catalog, data } = fixture();
  const before = structuredClone(data);
  const result = normalize(s, data, {}, catalog);
  assert.equal(result.graph.nodes.k1.dept, "研发部；TD部");
  assert.equal(result.graph.nodes.k1.period, "Q4");
  assert.equal(result.graph.nodes.k1.status, "进行中");
  assert.deepEqual(result.raw, before);
  assert.deepEqual(result.catalog, catalog);
  assert.equal(result.graph.nodes.k2.dept, "");
  assert.equal(result.graph.nodes.k1.progress, "0");
});

test("未找到或存在冲突的引用选项阻止快照发布，不猜测名称", () => {
  const { s, catalog, data } = fixture();
  data.keyResults[0].fields.dept = ["optUnknown"];
  assert.throws(
    () => normalize(s, data, {}, catalog),
    /所属部门.*选项.*无法解析/,
  );
  data.keyResults[0].fields.dept = ["optDeptOne"];
  catalog.tables[1].fields[0].property!.options!.push({
    id: "optDeptOne",
    name: "另一部门",
  });
  assert.throws(() => normalize(s, data, {}, catalog), /所属部门.*选项.*冲突/);
});

test("同步使用本次分页读取的选项结构，不依赖旧配置缓存", async () => {
  const s = structuredClone(scheduledSource);
  s.tables.keyResults.fields.dept = { id: "fldDept", type: 19 };
  let tableReads = 0;
  const transport: typeof fetch = async (url) => {
    const u = new URL(String(url));
    if (u.pathname.includes("/auth/"))
      return Response.json({
        code: 0,
        tenant_access_token: "test",
        expire: 7200,
      });
    let items: any[];
    if (u.pathname.endsWith("/tables")) {
      tableReads++;
      items = Object.values(s.tables).map((t) => ({
        table_id: t.id,
        name: t.id,
        revision: tableReads === 1 && t.id === s.tables.people.id ? 1 : 2,
      }));
    } else {
      const role = Object.keys(s.tables).find((r) =>
        u.pathname.includes(`/${s.tables[r as keyof typeof s.tables].id}/`),
      ) as keyof typeof s.tables;
      if (u.pathname.endsWith("/fields")) {
        items = Object.entries(s.tables[role].fields).map(([key, b]) => ({
          field_id: b.id,
          field_name: key,
          type: b.type,
          property: b.targetTable ? { table_id: b.targetTable } : undefined,
        }));
        if (role === "people") {
          if (!u.searchParams.has("page_token"))
            return Response.json({
              code: 0,
              data: { items, has_more: true, page_token: "options" },
            });
          items = [
            {
              field_id: "fldDepartment",
              field_name: "部门",
              type: 3,
              property: {
                options: [{ id: "optDeptOne", name: "改名后的部门" }],
              },
            },
          ];
        }
      } else {
        items = structuredClone(raw[role]);
        if (role === "keyResults")
          Object.assign(items[0].fields, { dept: ["optDeptOne"] });
      }
    }
    return Response.json({ code: 0, data: { items, has_more: false } });
  };
  const result = await new Feishu("test", "test", transport).sync(
    s,
    async () => {},
  );
  assert.equal(tableReads, 4); // The referenced people table changed during the first read.
  assert.equal(result.graph.nodes.k1.dept, "改名后的部门");
  assert.equal(result.versions.people, 2);
});
