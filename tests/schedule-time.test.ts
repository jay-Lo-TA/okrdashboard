import { test } from "node:test";
import assert from "node:assert/strict";
import {
  defaultReportSchedule,
  nextRun,
  reportPeriod,
} from "../lib/schedule-time";
import { reportScheduleSchema } from "../lib/types";
test("上海时区的每天/每周触发点，跨日、跨年及恰好到点", () => {
  const daily = { ...defaultReportSchedule, frequency: "daily" as const };
  assert.equal(
    nextRun(daily, new Date("2026-10-31T00:59:00Z")).toISOString(),
    "2026-10-31T01:00:00.000Z",
  );
  assert.equal(
    nextRun(daily, new Date("2026-10-31T01:00:00Z")).toISOString(),
    "2026-11-01T01:00:00.000Z",
  );
  assert.equal(
    nextRun(
      defaultReportSchedule,
      new Date("2026-10-31T01:00:00Z"),
    ).toISOString(),
    "2026-11-02T01:00:00.000Z",
  );
  assert.equal(
    nextRun(
      { ...daily, time: "00:15" },
      new Date("2026-12-31T15:59:00Z"),
    ).toISOString(),
    "2026-12-31T16:15:00.000Z",
  );
});
test("自然周、上周和七天统计范围按上海日期包含首尾日", () => {
  const at = new Date("2026-11-01T16:05:00Z");
  assert.deepEqual(reportPeriod("previousWeek", at), {
    start: "2026-10-26",
    end: "2026-11-01",
  });
  assert.deepEqual(reportPeriod("currentWeek", at), {
    start: "2026-11-02",
    end: "2026-11-08",
  });
  assert.deepEqual(reportPeriod("last7days", at), {
    start: "2026-10-27",
    end: "2026-11-02",
  });
});
test("定时默认关闭，启用必须选择模型和有效时间及状态", () => {
  assert.equal(defaultReportSchedule.enabled, false);
  assert.ok(reportScheduleSchema.safeParse(defaultReportSchedule).success);
  assert.equal(
    reportScheduleSchema.safeParse({ ...defaultReportSchedule, enabled: true })
      .success,
    false,
  );
  assert.equal(
    reportScheduleSchema.safeParse({ ...defaultReportSchedule, time: "25:00" })
      .success,
    false,
  );
  assert.equal(
    reportScheduleSchema.safeParse({ ...defaultReportSchedule, statuses: [] })
      .success,
    false,
  );
});
