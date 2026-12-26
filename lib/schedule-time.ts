import type { ReportSchedule } from "./types";
const DAY = 86400000;
const OFFSET = 8 * 3600000;
export const defaultReportSchedule: ReportSchedule = {
  enabled: false,
  frequency: "weekly",
  weekday: 1,
  time: "09:00",
  period: "previousWeek",
  syncBefore: true,
  modelId: "",
  statuses: ["进行中"],
};
export function nextRun(config: ReportSchedule, after: Date) {
  const local = new Date(after.getTime() + OFFSET);
  const [hour, minute] = config.time.split(":").map(Number);
  let candidate =
    Date.UTC(
      local.getUTCFullYear(),
      local.getUTCMonth(),
      local.getUTCDate(),
      hour,
      minute,
    ) - OFFSET;
  while (
    candidate <= after.getTime() ||
    (config.frequency === "weekly" &&
      new Date(candidate + OFFSET).getUTCDay() !== config.weekday)
  )
    candidate += DAY;
  return new Date(candidate);
}
export function reportPeriod(period: ReportSchedule["period"], at: Date) {
  const local = new Date(at.getTime() + OFFSET);
  const today = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate(),
  );
  let start: number, end: number;
  if (period === "last7days") {
    end = today;
    start = today - 6 * DAY;
  } else {
    const monday = today - ((local.getUTCDay() + 6) % 7) * DAY;
    start = monday - (period === "previousWeek" ? 7 * DAY : 0);
    end = start + 6 * DAY;
  }
  return {
    start: new Date(start).toISOString().slice(0, 10),
    end: new Date(end).toISOString().slice(0, 10),
  };
}
