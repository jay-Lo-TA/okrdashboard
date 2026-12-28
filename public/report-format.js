const clock = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai",
  dateStyle: "short",
  timeStyle: "medium",
});

export function beijingTime(value, precision) {
  const stamp = clock.format(new Date(value));
  // Date loses microseconds. Keep the supplied fraction, without rounding across a cutoff.
  const fraction = String(value).match(/\.(\d+)(?:Z|[+-]\d\d:\d\d)$/)?.[1];
  const digits = { millisecond: 3, microsecond: 6 }[precision];
  if (!fraction || precision === "second") return stamp;
  return stamp + "." + (digits ? fraction.slice(0, digits) : fraction);
}

export function periodBounds(run) {
  const { start, end, weekVersionId } = run;
  return weekVersionId || run.progressWeek
    ? [
        beijingTime(start).slice(0, 16) + "（含）",
        beijingTime(end).slice(0, 16) + "（不含）",
      ]
    : [start, end];
}

export function duration(total) {
  const days = Math.floor(total / 1440);
  const hours = Math.floor((total % 1440) / 60);
  const minutes = total % 60;
  return [
    days && days + " 天",
    hours && hours + " 小时",
    minutes && minutes + " 分钟",
  ]
    .filter(Boolean)
    .join(" ");
}

export function weekRule(week, withDuration = true) {
  return [
    week.ruleNumber ? "规则 v" + week.ruleNumber : "旧版规则",
    week.transition && "过渡期",
    withDuration && duration(week.durationMinutes),
  ]
    .filter(Boolean)
    .join(" · ");
}

export function weekReportPath(source) {
  const { start, end } = source.period ?? source;
  const params = new URLSearchParams({
    view: "report",
    section: "weekly",
    cutoffDate: source.cutoffDate,
    reportId: source.reportId,
    weekVersionId: source.weekVersionId,
    start,
    end,
  });
  for (const key of ["anchor", "krId", "logId"]) {
    if (source[key] !== undefined) params.set(key, source[key]);
  }
  return "/dashboard?" + params;
}

export function weekSourcePath(source) {
  const params = new URLSearchParams({
    view: "report",
    section: "weeks",
    cutoffDate: source.cutoffDate,
    reportId: source.reportId,
    weekVersionId: source.weekVersionId,
    kind: source.kind,
  });
  for (const key of ["owner", "dept", "krId", "logId"]) {
    if (source[key] !== undefined) params.set(key, source[key]);
  }
  return "/dashboard?" + params;
}

export function revisionLabel(number, editedAt, weekKind) {
  const label = number ? `修订 ${number}` : editedAt ? "旧版校订稿" : "AI 初稿";
  return weekKind === "correction" ? "漏采更正 · " + label : label;
}

export const reviewLabels = {
  pending: "待复核",
  current: "当前已发布",
  history: "历史发布版",
  superseded: "已有新修订",
  unavailable: "仅可查看",
};
