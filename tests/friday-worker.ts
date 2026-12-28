// The production worker runs against time-varying four-table responses only.
import { mock } from "node:test";
import type { RecordRow } from "../lib/feishu";
import {
  fridayPeriods,
  weeklySnapshot,
  weeklySource,
} from "./database-fixtures";
import { install, scheduledSource } from "./scheduled-feishu";
import { mockModel, modelInput, modelResponse } from "./fixtures";

const now = Date.parse(process.env.OKR_TEST_SYNC_NOW!);
const mode = process.env.OKR_TEST_SYNC_MODE;
mock.timers.enable({ apis: ["Date"], now });
Object.assign(scheduledSource.tables, weeklySource.tables);
scheduledSource.tables.logs.fields.filledAt = { id: "filledAt", type: 5 };
const shift =
  mode === "new-year"
    ? Date.parse(fridayPeriods.newYear.end) -
      Date.parse(fridayPeriods.first.end)
    : 0;
const raw = weeklySnapshot(
  now - shift >= Date.parse(fridayPeriods.second.end) - 86400000 ? 2 : 1,
).raw as Record<string, RecordRow[]>;
if (shift)
  for (const log of raw.logs) log.fields.date = Number(log.fields.date) + shift;
raw.logs = raw.logs.filter((l) => Number(l.fields.date) <= now);
for (const log of raw.logs) {
  log.fields.filledAt = log.fields.date;
  if (log.record_id === "saturday") log.fields.date = "2026-12-09";
}
if (mode === "date-only") {
  const date = new Date(now + 8 * 3600000).toISOString().slice(0, 10);
  raw.logs.push({
    record_id: "uncertain",
    fields: {
      date,
      filledAt: date,
      krIds: ["C"],
      body: "只有业务日期",
    },
  });
}
if (mode === "no-due")
  for (const kr of raw.keyResults) kr.fields.status = "已结束";

await install();
const transport = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = new URL(String(url));
  if (u.hostname === "weekly.invalid" && process.env.OKR_TEST_DRAFT_MODE) {
    const input = modelInput(init);
    const { model, messages } = JSON.parse(String(init?.body));
    process.send?.({ model, system: messages[0].content, input });
    const response = process.env.OKR_TEST_DRAFT_MODE;
    if (input.phase === "krAnalysis")
      return mockModel(response === "invalid-kr")(url, init);
    if (input.phase === "focusRepair")
      return modelResponse({ text: "越界引用", evidenceIndices: [999] });
    if (response === "stop") process.exit(4);
    const ref = input.references[0];
    return modelResponse({
      missing: [],
      risks: [
        {
          text: "核对交付进度",
          krIds: [ref.krId],
          evidenceIds:
            response === "invalid-focus" ? ["outside"] : [ref.evidenceIds[0]],
        },
      ],
      resources: [],
      changes: [],
    });
  }
  process.send?.(u.pathname);
  if (u.hostname !== "open.feishu.cn") throw new Error("禁止其他请求");
  if (mode === "offline") throw new Error("模拟周采集断网");
  for (const role of Object.keys(raw)) {
    if (u.pathname.endsWith("/tbl" + role + "/records")) {
      if (role === "logs" && (mode === "slow" || shift))
        mock.timers.setTime(now + 300000);
      return Response.json({ code: 0, data: { items: raw[role] } });
    }
  }
  return transport(url, init);
};
await import("../scripts/worker");
