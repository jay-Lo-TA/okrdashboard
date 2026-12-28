import { normalize } from "../lib/feishu";
import { scheduledSource } from "./scheduled-feishu";

export const fridayPeriods = {
  first: {
    start: "2026-12-04T07:00:00+08:00",
    end: "2026-12-11T07:00:00+08:00",
    readEnd: "2026-12-11T07:05:00+08:00",
  },
  second: {
    start: "2026-12-11T07:00:00+08:00",
    end: "2026-12-18T07:00:00+08:00",
    readEnd: "2026-12-18T07:05:00+08:00",
  },
  newYear: {
    start: "2026-12-25T07:00:00+08:00",
    end: "2027-01-01T07:00:00+08:00",
    readEnd: "2027-01-01T07:05:00+08:00",
  },
};

// 模拟写入时点。空白行也有时间，须另按正文判定有效性。
function log(
  id: string,
  at: string,
  krIds: string[],
  author: string,
  body: string,
) {
  return { id, filledAt: "2026-12-" + at + "+08:00", krIds, author, body };
}

export const logEvidence = [
  log("previous", "04T06:59:59.999", ["C"], "p1", "上期完成"),
  log("start", "04T07:00:00", ["A"], "p1", "完成原型"),
  log("blank", "05T09:00:00", ["C"], "p1", " \n\t"),
  log("closed", "05T14:00:00", ["X"], "p1", "已结项"),
  log("sunday", "06T10:00:00", ["A"], "p3", "无进展"),
  log("shared", "11T06:59:59.999", ["A", "B"], "p4", "联合验证仍需测试环境"),
  log("cutoff", "11T07:00:00", ["C"], "p1", "七点后开始复测"),
  log("saturday", "12T10:00:00", ["D"], "p3", "完成验收"),
  log("next", "13T12:00:00", ["A"], "p2", "复测通过"),
];

// 独立反例，避免影响两期主样例的人工预期。
export const timingExamples = {
  dateOnly: { businessDate: "2026-12-11", filledAt: null },
  blank: {
    businessDate: "2026-12-10",
    createdAt: "2026-12-11T06:59:00+08:00",
    filledAt: "2026-12-11T07:01:00+08:00",
  },
  omitted: {
    filledAt: "2026-12-11T06:58:00+08:00",
    observedAt: "2026-12-11T09:00:00+08:00",
  },
  edited: {
    filledAt: "2026-12-11T06:57:00+08:00",
    editedAt: "2026-12-11T07:02:00+08:00",
  },
};

export const expectedCoverage = {
  midnight: {
    stats: { total: 3, filled: 1, missing: 2, logCount: 2, rate: 33.3 },
    filled: ["A"],
    missing: ["B", "C"],
    logs: ["start", "sunday"],
  },
  first: {
    stats: { total: 3, filled: 2, missing: 1, logCount: 3, rate: 66.7 },
    filled: ["A", "B"],
    missing: ["C"],
    logs: ["start", "sunday", "shared"],
  },
  second: {
    stats: { total: 3, filled: 3, missing: 0, logCount: 3, rate: 100 },
    filled: ["A", "C", "D"],
    missing: [],
    logs: ["cutoff", "saturday", "next"],
  },
  empty: {
    stats: { total: 3, filled: 0, missing: 3, logCount: 0, rate: 0 },
    filled: [],
    missing: ["A", "B", "C"],
    logs: [],
  },
  none: {
    stats: { total: 0, filled: 0, missing: 0, logCount: 0, rate: null },
    filled: [],
    missing: [],
    logs: [],
  },
};

export const weeklySource = structuredClone(scheduledSource);
const personLink = { type: 18, targetTable: weeklySource.tables.people.id };
weeklySource.tables.logs.fields.author = { id: "author", ...personLink };
Object.assign(weeklySource.tables.keyResults.fields, {
  owner: { id: "owner", ...personLink },
  assistants: { id: "assistants", ...personLink },
  dept: { id: "dept", type: 3 },
  progress: { id: "progress", type: 1 },
});

export function weeklySnapshot(week: 1 | 2) {
  const later = week === 2;
  const period = later ? fridayPeriods.second : fridayPeriods.first;
  const kr = (
    id: string,
    owner: string[],
    dept: string,
    status = "进行中",
  ) => ({
    record_id: id,
    fields: {
      title: "结果 " + id,
      owner,
      dept,
      status,
      progress: id === "C" ? "80%" : "20%",
      objectiveIds: id === "A" ? ["o1", "o2"] : ["o1"],
      assistants: id === "B" ? ["p4"] : [],
    },
  });
  const raw = {
    objectives: ["o1", "o2"].map((record_id) => ({
      record_id,
      fields: { title: "目标 " + record_id },
    })),
    keyResults: [
      kr("A", later ? ["p2"] : ["p1", "p3"], "研发"),
      kr("B", ["p2"], "测试", later ? "已结束" : "进行中"),
      kr("C", [], "研发"),
      kr("X", ["p1"], "测试", "已结束"),
      ...(later ? [kr("D", ["p3"], "测试")] : []),
    ],
    people: ["同名", "同名", "联合负责人", "协助人"].map((name, i) => ({
      record_id: "p" + (i + 1),
      fields: { name },
    })),
    logs: logEvidence
      .filter((l) => Date.parse(l.filledAt) < Date.parse(period.readEnd))
      .map((l) => ({
        record_id: l.id,
        fields: {
          date: Date.parse(l.filledAt),
          krIds: [...l.krIds],
          author: [l.author],
          body: l.body,
        },
      })),
  };
  const snapshot = normalize(weeklySource, raw, {
    objectives: 1,
    keyResults: week,
    people: 1,
    logs: week,
  });
  snapshot.graph.snapshot.readStartedAt = period.end;
  snapshot.graph.snapshot.extractedAt = snapshot.extractedAt = period.readEnd;
  return snapshot;
}
