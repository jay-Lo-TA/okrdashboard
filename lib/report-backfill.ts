import { isDeepStrictEqual as equal } from "node:util";
import { z } from "zod";
import { missingFocus } from "./meeting-focus";
import { backfillIds, backfillItem, inspectSnapshot } from "./okr-backfill";
import { calculateCoverage, fridayRuleVersion } from "./okr-coverage";
import { archiveWeek, readWeek } from "./okr-week";
import {
  latestReportedProgress,
  projectSelection,
  statistics,
} from "./reports";
import { readSnapshotGraph } from "./okr-graph";
import { fridayPeriod } from "./schedule-time";
import type { Report, Snapshot } from "./types";

type Connection = Parameters<typeof inspectSnapshot>[0];
type Options = {
  mode: "check" | "apply";
  after?: string;
  limit?: number;
  report?: string;
};
type Visibility = "legacy-publication" | "legacy-edit" | "reviewed" | "draft";
type Classification = "friday" | "dates" | "draft" | "gap";
type Audit = {
  sourceKey: string | null;
  visibility: Visibility;
  classification: Classification;
  reason: string;
  originalStats: Report["stats"] | null;
  recomputedStats: Report["stats"] | null;
  weekVersionId: string | null;
};
export type ReportBackfillEntry = Partial<Audit> & {
  id: string;
  status: "success" | "skipped" | "error";
  reason: string;
  start?: string | null;
  end?: string | null;
};
type Stored = {
  data: Report;
  snapshotId: string | null;
  sourceKey: string | null;
  visibility: Visibility;
  revision: boolean;
  edited: boolean;
  publishedAt: string | null;
  publishedMs: number | null;
  jobMatches: boolean;
  previous: Audit | null;
};
const date = z.iso.date();
const instant = z.iso.datetime({ offset: true });
const rangeValue = z.union([date, instant]);
const count = z.number().int().nonnegative();
const numbers = z.object({
  total: count,
  filled: count,
  missing: count,
  logCount: count,
  rate: z.number().nullable(),
});
const statuses = z.array(z.string()).min(1);

// A rule name alone cannot prove the boundaries. Do not truncate fractional
// seconds with Date.parse until sub-second offsets have been ruled out.
function periodFor(run: Report["run"]) {
  const { start, end } = run;
  if (
    ![start, end].every(
      (t) =>
        instant.safeParse(t).success &&
        /T\d\d:\d\d:\d\d(?:\.0{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(t),
    )
  )
    return null;
  const shanghai = new Date(Date.parse(end) + 8 * 3600000);
  if (shanghai.getUTCDay() !== 5) return null;
  const cutoffDate = shanghai.toISOString().slice(0, 10);
  const period = fridayPeriod(cutoffDate);
  if (
    Date.parse(start) !== Date.parse(period.start) ||
    Date.parse(end) !== Date.parse(period.end)
  )
    return null;
  return { ...period, cutoffDate };
}

type Complete = Extract<
  Awaited<ReturnType<typeof calculateCoverage>>,
  { status: "complete" }
>;
function difference(
  data: Report,
  snapshot: Snapshot,
  result: Complete,
  weekly: boolean,
  legacyEdit: boolean,
  projected?: ReturnType<typeof projectSelection>,
) {
  if (!equal(data.stats, result.stats)) return "statistics-mismatch";
  const old = weekly ? null : (projected ?? statistics(snapshot, data.run));
  const nodes = snapshot.graph.nodes;
  const missing = old?.missing ?? result.missing.map((id) => nodes[id]);
  const filled = old?.filled ?? result.filled.map((id) => nodes[id]);
  if (
    !equal(data.missing, missing) ||
    !equal(
      data.entries.map((e) => e.node),
      filled,
    )
  )
    return "roster-mismatch";
  const owners =
    old?.owners ??
    result.owners.map(({ stats, ...owner }) => ({ ...owner, ...stats }));
  if (!equal(data.owners, owners)) return "owners-mismatch";
  const logs = new Map(
    result.logs.map(({ reportedProgress, ...log }) => [
      log.recordId,
      {
        ...log,
        date: log.date ?? "",
        snapshotId: data.snapshotId,
        ...(reportedProgress == null ? {} : { reportedProgress }),
      },
    ]),
  );
  const hits = new Map(result.rows.map((row) => [row.id, row.logIds]));
  for (const {
    node,
    logs: observed,
    analysis,
    reportedProgress,
  } of data.entries) {
    const ids = hits.get(node.id);
    const expected =
      old?.grouped.get(node.id) ?? ids?.map((id) => logs.get(id));
    if (
      !ids ||
      !equal(expected, observed) ||
      analysis?.krId !== node.id ||
      !analysis.evidenceIds?.length ||
      !analysis.evidenceIds.every((id) => ids.includes(id)) ||
      latestReportedProgress(observed) !== reportedProgress
    )
      return "evidence-mismatch";
  }
  const focus = data.meetingFocus;
  if (weekly && !legacyEdit && !equal(focus?.missing, missingFocus(missing)))
    return "roster-mismatch";
  if (focus)
    for (const row of [...focus.risks, ...focus.changes, ...focus.resources]) {
      const { krIds, evidenceIds } = row;
      if (legacyEdit && row.manual && !krIds.length && !evidenceIds.length)
        continue;
      if (
        !krIds.length ||
        !evidenceIds.length ||
        !krIds.every((kr) =>
          evidenceIds.some((id) => hits.get(kr)?.includes(id)),
        ) ||
        !evidenceIds.every((id) =>
          krIds.some((kr) => hits.get(kr)?.includes(id)),
        )
      )
        return "evidence-mismatch";
    }
  return null;
}

async function inspectReport(
  db: Connection,
  row: Stored,
  mode: Options["mode"],
): Promise<Audit> {
  const { data, sourceKey, snapshotId, visibility } = row;
  const audit: Audit = {
    sourceKey,
    visibility,
    classification: "gap",
    reason: "invalid-format",
    originalStats: numbers.safeParse(data?.stats).data ?? null,
    recomputedStats: null,
    weekVersionId: null,
  };
  const gap = (reason: string) => ({ ...audit, reason });
  if (!snapshotId) return gap("missing-snapshot");
  if (!sourceKey) return gap("unverified-snapshot");
  const run = data?.run as Report["run"] & {
    sourceKey?: string;
    ruleVersion?: string;
    logSnapshotId?: string;
    weekKind?: string;
    scheduledAt?: string;
    cutoff?: string;
    startInclusive?: boolean;
    endInclusive?: boolean;
    startExclusive?: boolean;
    endExclusive?: boolean;
  };
  if (snapshotId !== data?.snapshotId || snapshotId !== run?.snapshotId)
    return gap("snapshot-mismatch");
  if (!row.jobMatches || run.weekVersionId || run.syncRunId)
    return gap("binding-mismatch");
  if (!statuses.safeParse(run.statuses).success) return gap("unsupported-rule");
  const snapshot = await inspectSnapshot(db, snapshotId, "check").catch(
    (error) => {
      if (error?.code) throw error;
      return null;
    },
  );
  if (!snapshot?.present) return gap("snapshot-mismatch");
  if (
    data.source !== snapshot.data.source ||
    (run.sourceKey != null && run.sourceKey !== sourceKey)
  )
    return gap("source-mismatch");
  const dates =
    date.safeParse(run.start).success && date.safeParse(run.end).success;
  // New date reports use D10's UTC spelling of the same verified observation.
  // Reject excess precision before PostgreSQL could round it to a microsecond.
  if (
    data.extractedAt !== snapshot.data.extractedAt &&
    (!dates ||
      ![data.extractedAt, snapshot.data.extractedAt].every(
        (t) =>
          instant.safeParse(t).success &&
          /T\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(t),
      ) ||
      !(
        await db.query(
          "SELECT 1 FROM okr_snapshots WHERE snapshot_id=$1 AND observed_at=$2::timestamptz",
          [snapshotId, data.extractedAt],
        )
      ).rows.length)
  )
    return gap("invalid-capture");
  const period = dates ? null : periodFor(run);
  if (dates ? run.start > run.end : !period) return gap("invalid-period");
  if (
    (run.ruleVersion ?? (dates ? "business-date-v1" : null)) !==
    (dates ? "business-date-v1" : fridayRuleVersion)
  )
    return gap("unsupported-rule");
  if (period) {
    if (
      (run.startInclusive !== undefined && run.startInclusive !== true) ||
      (run.endInclusive !== undefined && run.endInclusive !== false) ||
      (run.startExclusive !== undefined && run.startExclusive !== false) ||
      (run.endExclusive !== undefined && run.endExclusive !== true) ||
      (run.cutoff != null && run.cutoff !== period.cutoffDate) ||
      (run.scheduledAt != null && !periodFor({ ...run, end: run.scheduledAt }))
    )
      return gap("invalid-period");
    if (!run.sourceKey || sourceKey.startsWith("snapshot:"))
      return gap("source-mismatch");
    if (
      run.weekKind === "correction" ||
      (run.logSnapshotId != null && run.logSnapshotId !== snapshotId)
    )
      return gap("unsupported-correction");
    if (
      !instant.safeParse(data.generatedAt).success ||
      (snapshot.data.graph.snapshot.extractedAt != null &&
        snapshot.data.graph.snapshot.extractedAt !== data.extractedAt)
    )
      return gap("invalid-capture");
    const [capture] = (
      await db.query(
        `SELECT read_started_at >= $2::timestamptz AND read_started_at <= observed_at
       AND observed_at < $2::timestamptz + interval '168 hours'
       AND observed_at <= $4::timestamptz
       AND ($3::timestamptz IS NULL OR $4::timestamptz <= $3::timestamptz) AS valid,
       CASE WHEN read_started_at=$2 THEN 'regular' ELSE 'delayed' END AS kind
      FROM okr_snapshots WHERE snapshot_id=$1`,
        [snapshotId, period.end, row.publishedAt, data.generatedAt],
      )
    ).rows as { valid: boolean; kind: string }[];
    if (
      !capture?.valid ||
      (run.weekKind != null && run.weekKind !== capture.kind)
    )
      return gap("invalid-capture");
  }
  const result = await calculateCoverage(db, {
    sourceKey,
    dueSnapshotId: snapshotId,
    logSnapshotId: snapshotId,
    statuses: run.statuses,
    period: period
      ? { kind: "friday", cutoffDate: period.cutoffDate }
      : { kind: "dates", start: run.start, end: run.end },
  });
  if (result.status === "gap") return gap("unverified-fill-time");
  audit.recomputedStats = result.stats;
  if (
    visibility === "draft" &&
    !row.revision &&
    (row.edited || data.editedAt || data.sourceReportId)
  )
    return gap("orphan-edit");
  try {
    const legacyEdit = visibility === "legacy-edit";
    let reason = difference(data, snapshot.data, result, !!period, legacyEdit);
    if (dates && reason && reason !== "statistics-mismatch") {
      // Accept only an entire matching projection, never a mixture of the old
      // JSON order and the scoped links and verified owner IDs used by D12.
      const graph = await readSnapshotGraph(db, snapshotId, "admin");
      if (graph)
        reason = difference(
          data,
          snapshot.data,
          result,
          false,
          legacyEdit,
          projectSelection(graph.nodes, result, false),
        );
    }
    if (reason) return gap(reason);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) throw error;
    return gap("invalid-format");
  }
  if (visibility === "draft") {
    return {
      ...audit,
      classification: "draft",
      reason: row.revision ? "unpublished-revision" : "unpublished",
    };
  }
  if (!period)
    return { ...audit, classification: "dates", reason: "date-range" };

  // An unconfirmed draft or a bad report must never reserve the D06 roster.
  const scope = [...new Set(run.statuses)].sort();
  const [prior] = (
    await db.query(
      `SELECT v.id,v.due_snapshot_id,
        v.read_started_at=s.read_started_at AND v.observed_at=s.observed_at
        AND (v.kind='regular')=(s.read_started_at=v.period_end) AS matches
      FROM okr_week_versions v JOIN okr_snapshots s ON s.snapshot_id=v.due_snapshot_id
      WHERE v.source_key=$1 AND v.period_end=$2 AND v.rule_version=$3 AND v.statuses=$4
        AND v.kind IN ('regular','delayed')`,
      [sourceKey, period.end, fridayRuleVersion, JSON.stringify(scope)],
    )
  ).rows as { id: string; due_snapshot_id: string; matches: boolean }[];
  if (prior && prior.due_snapshot_id !== snapshotId)
    return gap("conflicting-week");
  if (prior && !prior.matches) return gap("archive-mismatch");
  const conflict = await db.query(
    `SELECT 1 FROM okr_week_logs w JOIN okr_week_versions v ON v.id=w.version_id
      WHERE w.source_key=$1 AND v.period_end<>$2 AND w.log_id=ANY($3::text[]) LIMIT 1`,
    [sourceKey, period.end, result.logs.map((l) => l.recordId)],
  );
  if (conflict.rows.length) return gap("conflicting-fill-time");
  if (prior || mode === "apply") {
    // Prove chronology in SQL above. Only then round the availability
    // bound up to the next JS millisecond for D06, never the fill or cutoff.
    if (!prior) await db.query("SAVEPOINT historical_week");
    const week = await (
      prior
        ? readWeek(db, prior.id)
        : archiveWeek(
            db,
            {
              sourceKey,
              cutoffDate: period.cutoffDate,
              snapshotId,
              statuses: scope,
            },
            new Date(row.publishedMs!),
          )
    ).catch((error) => {
      if (
        error instanceof Error &&
        /周统计与留存明细不一致|本期已固定应填快照/.test(error.message)
      )
        return null;
      throw error;
    });
    if (
      !week ||
      week.status === "gap" ||
      !equal(week.rows, result.rows) ||
      !equal(
        week.logs,
        result.logs.map((log) => ({ ...log, snapshotId })),
      )
    ) {
      if (!prior) await db.query("ROLLBACK TO SAVEPOINT historical_week");
      return gap("archive-mismatch");
    }
    audit.weekVersionId = week.id;
  }
  return { ...audit, classification: "friday", reason: "verified" };
}

async function processReport(
  db: Connection,
  id: string,
  mode: Options["mode"],
): Promise<ReportBackfillEntry> {
  const [row] = (
    await db.query(
      `SELECT r.data,r.snapshot_id AS "snapshotId",s.source_key AS "sourceKey",
     coalesce(p.visibility,'draft') AS visibility, p.published_at::text AS "publishedAt",
     ceil(extract(epoch FROM p.published_at)*1000)::double precision AS "publishedMs",
     e.original_report_id IS NOT NULL AS revision,e.id IS NOT NULL AS edited,
     (r.job_id IS NULL OR (j.status='succeeded' AND j.kind='report' AND j.output->>'reportId'=r.id::text
       AND j.input @> (r.data->'run') AND j.input->'statuses'=r.data#>'{run,statuses}')) AS "jobMatches",
     CASE WHEN a.report_id IS NOT NULL THEN jsonb_build_object(
       'classification',a.classification,'reason',a.reason,'visibility',a.visibility,
       'sourceKey',a.source_key,'weekVersionId',a.week_version_id,
       'originalStats',a.original_stats,'recomputedStats',a.recomputed_stats) END AS previous
    FROM reports r LEFT JOIN jobs j ON j.id=r.job_id
    LEFT JOIN okr_snapshots s ON s.snapshot_id=r.snapshot_id
    LEFT JOIN report_focus_edits e ON e.after_report_id=r.id
    LEFT JOIN legacy_report_releases p ON p.report_id=r.id
    LEFT JOIN report_reconciliations a ON a.report_id=r.id
    WHERE r.id=$1 AND r.week_version_id IS NULL`,
      [id],
    )
  ).rows as Stored[];
  if (!row) return { id, status: "error", reason: "legacy-report-not-found" };
  const audit = await inspectReport(db, row, mode);
  const same = equal(row.previous, audit);
  if (mode === "apply" && !same) {
    await db.query(
      `INSERT INTO report_reconciliations(report_id,source_key,week_version_id,visibility,classification,reason,original_stats,recomputed_stats)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT(report_id) DO UPDATE SET
       source_key=EXCLUDED.source_key,week_version_id=EXCLUDED.week_version_id,visibility=EXCLUDED.visibility,
       classification=EXCLUDED.classification,reason=EXCLUDED.reason,
       original_stats=EXCLUDED.original_stats,recomputed_stats=EXCLUDED.recomputed_stats`,
      [
        id,
        audit.sourceKey,
        audit.weekVersionId,
        audit.visibility,
        audit.classification,
        audit.reason,
        audit.originalStats,
        audit.recomputedStats,
      ],
    );
  }
  return {
    id,
    status: same ? "skipped" : "success",
    ...audit,
    start: rangeValue.safeParse(row.data?.run?.start).data ?? null,
    end: rangeValue.safeParse(row.data?.run?.end).data ?? null,
  };
}

// Only unbound historical reports are eligible. Native Friday reports keep their
// original version, review events and D08A ordering.
export async function backfillReports(
  db: Connection,
  options: Options,
  emit?: (entry: ReportBackfillEntry) => void | Promise<void>,
) {
  const { mode, after } = options;
  const batch = await backfillIds(db, "reports", options, options.report);
  const summary = {
    mode,
    success: 0,
    skipped: 0,
    error: 0,
    friday: 0,
    dates: 0,
    draft: 0,
    gap: 0,
    after: after ?? null,
  };
  for (const { id } of batch) {
    const entry = await backfillItem<ReportBackfillEntry>(
      db,
      mode,
      () => processReport(db, id, mode),
      (reason) => ({ id, status: "error", reason }),
    );
    summary[entry.status]++;
    if (entry.classification) summary[entry.classification]++;
    summary.after = id;
    await emit?.(entry);
  }
  return summary;
}
