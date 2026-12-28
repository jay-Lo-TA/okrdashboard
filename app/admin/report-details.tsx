import {
  beijingTime,
  periodBounds,
  reviewLabels,
  revisionLabel,
} from "../../public/report-format.js";
import { duration } from "./week-display";

export type Archive = {
  id: string;
  kind: "regular" | "delayed" | "correction" | "gap";
  cutoffDate: string;
  statuses: string[] | "all";
};
export type AdminSnapshot = {
  id: string;
  created_at: string;
  statuses?: string[];
  purpose?: string;
  legacy?: boolean;
  metadata?: { extractedAt?: string };
  weeks?: Archive[] | null;
};
export function snapshotLabel(s: { purpose?: string; legacy?: boolean }) {
  return s.legacy
    ? "未回填旧快照"
    : s.purpose === "daily"
      ? "每日同步"
      : s.purpose === "friday"
        ? "周采集"
        : "快照";
}
export function archiveLabel(w: Archive) {
  const label = {
    regular: "旧版周留档",
    delayed: "延迟采集",
    correction: "漏采更正",
    gap: "证据不足",
  }[w.kind];
  return w.cutoffDate + " · " + label + " · " + w.id.slice(0, 8);
}

type Period = {
  start: string;
  end: string;
  progressWeek?: string;
  weekVersionId?: string;
  weekKind?: string;
  ruleNumber?: number;
  transition?: boolean;
  durationMinutes?: number;
};
export type ReportRow = {
  id: string;
  published: boolean;
  run: Period;
  created_at: string;
  edited_at: string | null;
  read_started_at: string | null;
  observed_at: string | null;
  model: string;
  instruction_version: number;
  stats: { filled: number; total: number; rate: number | null } | null;
  review_status: keyof typeof reviewLabels;
  latest_report_id: string;
  original_report_id: string;
  revision_number: number;
};

export function ReportPeriod({ run }: { run: Period }) {
  const [start, end] = periodBounds(run);
  return run.weekVersionId || run.progressWeek ? (
    <>
      <span className="report-time">{start}</span>至{" "}
      <span className="report-time">{end}</span> · 北京时间
      {!!run.ruleNumber && (
        <>
          {" "}
          · 规则 v{run.ruleNumber}
          {run.transition && " · 过渡期"}
          {run.durationMinutes && " · " + duration(run.durationMinutes)}
        </>
      )}
    </>
  ) : (
    <>
      {start} 至 {end}
    </>
  );
}

export function ReportDetails({ report: r }: { report: ReportRow }) {
  return (
    <div className="report-details">
      <strong>
        <ReportPeriod run={r.run} />
      </strong>
      <p>
        {r.stats === null ? (
          "数据不足"
        ) : r.stats.rate === null ? (
          "无应填"
        ) : (
          <>
            已填 {r.stats.filled}/{r.stats.total} 条 KR
            {r.stats.rate != null && ` · ${r.stats.rate.toFixed(1)}%`}
          </>
        )}
        {r.run.weekVersionId && " · Asia/Shanghai"}
        {r.run.weekVersionId && r.observed_at && (
          <>
            {" "}
            · 实际采集{" "}
            <span className="report-time">
              {r.read_started_at && beijingTime(r.read_started_at, "second")}
            </span>{" "}
            至{" "}
            <span className="report-time">
              {beijingTime(r.observed_at, "second")}
            </span>
          </>
        )}
      </p>
      <p className="muted">
        {revisionLabel(r.revision_number, r.edited_at, r.run.weekKind)} ·{" "}
        {beijingTime(r.edited_at || r.created_at, "second")} · {r.model}
        {r.instruction_version && ` · 系统指令 v${r.instruction_version}`}
      </p>
    </div>
  );
}
