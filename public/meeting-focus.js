export const focusKeys = /** @type {const} */ ([
  "missing",
  "risks",
  "resources",
  "changes",
]);
export const focusLabels = {
  missing: "未填报",
  risks: "风险预警",
  resources: "资源需求",
  changes: "变更信号",
};
export function missingFocus(nodes) {
  const grouped = new Map();
  for (const n of nodes) {
    const key = n.ownerIds?.join(",") || n.owner || "未填写负责人";
    grouped.set(key, [...(grouped.get(key) || []), n]);
  }
  return [...grouped.values()].map((rows) => ({
    text: `${rows[0].owner || "未填写负责人"}：${rows.length} 条 KR 未填报。请补齐本期进度日志；未填报不等于未开展工作。`,
    krIds: rows.map((n) => n.id),
    evidenceIds: [],
  }));
}
export function meetingForReport(report) {
  return (
    report.meetingFocus || {
      missing: missingFocus(report.missing),
      risks: [],
      resources: [],
      changes: [],
    }
  );
}
