// Production queue, scheduler and persistence with a fixed clock and local transport.
import { mock } from "node:test";
import type { RecordRow } from "../lib/feishu";
import { weeklySnapshot, weeklySource } from "./database-fixtures";
import { mockModel, modelInput, modelResponse } from "./fixtures";
import { install, scheduledSource } from "./scheduled-feishu";

const now = Date.parse(process.env.OKR_TEST_SYNC_NOW!);
mock.timers.enable({ apis: ["Date"], now });
Object.assign(scheduledSource.tables, weeklySource.tables);
const rows = weeklySnapshot(1).raw as Record<string, RecordRow[]>;
rows.logs = ["06:00", "10:00"]
  .map((time, i) => {
    const created_time = Date.parse("2027-01-04T" + time + ":00+08:00");
    return {
      record_id: "log" + i,
      created_time,
      fields: {
        date: created_time,
        krIds: [i ? "B" : "A"],
        body: i ? "截止后" : "",
      },
    };
  })
  .filter((l) => l.created_time <= now);
if (now === Date.parse("2027-01-01T07:00:00+08:00"))
  rows.logs = [
    {
      record_id: "old",
      fields: { date: "2026-12-31", body: "旧期缺证", krIds: ["A"] },
    },
  ];
if (process.env.OKR_TEST_DRAFT_ROWS)
  Object.assign(rows, JSON.parse(process.env.OKR_TEST_DRAFT_ROWS));
await install();
const fake = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = new URL(String(url));
  if (u.hostname === "weekly.invalid" && process.env.OKR_TEST_DRAFT_ROWS) {
    const input = modelInput(init);
    const { model, messages } = JSON.parse(String(init?.body));
    process.send?.({ model, system: messages[0].content, input });
    if (input.phase === "krAnalysis") return mockModel()(url, init);
    if (input.phase === "focusRepair")
      return modelResponse({ text: "核对验收", evidenceIndices: [1] });
    if (process.env.OKR_TEST_DRAFT_MODE === "fail")
      throw new Error("模拟会议分析中断");
    if (process.env.OKR_TEST_DRAFT_MODE === "paired")
      return modelResponse({
        missing: [],
        risks: input.references.map(
          ({ krId, evidenceIds }: { krId: string; evidenceIds: string[] }) => ({
            text: "核对" + krId,
            krIds: [krId],
            evidenceIds,
          }),
        ),
        resources: [],
        changes: [],
      });
    const ref = input.references[0];
    return modelResponse({
      missing: [],
      risks: [
        {
          text: "核对交付",
          krIds: [ref.krId],
          evidenceIds:
            process.env.OKR_TEST_DRAFT_MODE === "repair"
              ? ["a2"]
              : ref.evidenceIds,
        },
      ],
      resources: [],
      changes: [],
    });
  }
  if (u.hostname !== "open.feishu.cn")
    throw new Error("测试不允许调用外部服务");
  process.send?.(u.pathname);
  if (process.env.OKR_TEST_SYNC_MODE === "offline")
    throw new Error("模拟采集断网");
  for (const [role, items] of Object.entries(rows))
    if (u.pathname.endsWith("/tbl" + role + "/records"))
      return Response.json({ code: 0, data: { items } });
  return fake(url, init);
};
await import("../scripts/worker");
