// Test-only Feishu transport. Model calls still use the local HTTP test server.
import { source, raw } from "./fixtures";
export const scheduledSource = structuredClone(source);
const keys: Record<string, Record<string, number>> = {
  objectives: { title: 1, krIds: 18 },
  keyResults: { title: 1, objectiveIds: 18, status: 3 },
  people: { name: 1 },
  logs: { date: 5, krIds: 18, author: 11, body: 1 },
};
for (const [role, fields] of Object.entries(keys)) {
  const table =
    scheduledSource.tables[role as keyof typeof scheduledSource.tables];
  table.fields = Object.fromEntries(
    Object.entries(fields).map(([id, type]) => [
      id,
      {
        id,
        type,
        ...(type === 18
          ? {
              targetTable:
                id === "objectiveIds"
                  ? source.tables.objectives.id
                  : source.tables.keyResults.id,
            }
          : {}),
      },
    ]),
  );
}
export async function install() {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url));
    if (u.hostname !== "open.feishu.cn") return original(url, init);
    if (u.pathname.includes("/auth/"))
      return Response.json(
        JSON.parse(String(init?.body)).app_id === "denied"
          ? { code: 400 }
          : { code: 0, tenant_access_token: "test-only", expire: 7200 },
      );
    if (u.pathname.endsWith("/tables"))
      return Response.json({
        code: 0,
        data: {
          items: Object.values(source.tables).map((t) => ({
            table_id: t.id,
            revision: 1,
          })),
        },
      });
    const role = Object.keys(source.tables).find((r) =>
      u.pathname.includes(
        "/" + source.tables[r as keyof typeof source.tables].id + "/",
      ),
    ) as keyof typeof source.tables;
    if (!role) throw new Error("测试飞书路径错误");
    const table = scheduledSource.tables[role];
    const items = u.pathname.endsWith("/fields")
      ? Object.entries(table.fields).map(([id, b]) => ({
          field_id: id,
          field_name: id,
          type: b.type,
          property: b.targetTable ? { table_id: b.targetTable } : undefined,
        }))
      : raw[role];
    return Response.json({ code: 0, data: { items, has_more: false } });
  };
}
