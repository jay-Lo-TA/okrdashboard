import { z } from "zod";
import type { writeObservations } from "./okr-snapshot";
import { fridayPeriod } from "./schedule-time";

type Connection = Parameters<typeof writeObservations>[0];
type OwnerFilter =
  { kind: "person"; personId: string } | { kind: "unassigned" | "unknown" };
export type CoverageInput = {
  sourceKey: string;
  dueSnapshotId: string;
  logSnapshotId: string;
  period:
    | { kind: "friday"; cutoffDate: string }
    | { kind: "dates" | "progress"; start: string; end: string };
  statuses?: string[] | "all";
  owner?: OwnerFilter;
  dept?: string;
};

type Owner = {
  kind: OwnerFilter["kind"];
  personId: string | null;
  name: string;
};
export type Due = {
  id: string;
  title: string;
  status: string;
  dept: string;
  owners: Owner[];
};
type Row = Due & { logIds: string[] };
export type Log = {
  recordId: string;
  krIds: string[];
  body: string;
  author: string;
  date: string | null;
  reportedProgress: number | null;
  filledAt: string | null;
  filledAtRaw: string | null;
  filledAtPrecision: string | null;
  filledAtSource: string | null;
  filledAtTimezone: string | null;
  timeMissingReason: string | null;
};
export type Gap = { reason: string; logId?: string; krIds?: string[] };

function summarize(rows: Row[]) {
  return coverageStats(
    rows.length,
    rows.filter((r) => r.logIds.length).length,
    new Set(rows.flatMap((r) => r.logIds)).size,
  );
}

export function coverageStats(total: number, filled: number, logCount: number) {
  return {
    total,
    filled,
    missing: total - filled,
    logCount,
    rate: total ? Math.round((filled / total) * 1000) / 10 : null,
  };
}

function byOwner(rows: Row[]) {
  const groups = new Map<string, { owner: Owner; rows: Set<Row> }>();
  for (const row of rows) {
    for (const owner of row.owners) {
      // Unverified display names are never used as a person identity.
      const key =
        owner.personId === null ? owner.kind : "person:" + owner.personId;
      if (!groups.has(key)) groups.set(key, { owner, rows: new Set() });
      groups.get(key)!.rows.add(row);
    }
  }
  return [...groups.values()].map(({ owner, rows }) => ({
    ...owner,
    name: owner.kind === "unknown" ? "身份未核实" : owner.name,
    stats: summarize([...rows]),
  }));
}

export const fridayRuleVersion = "friday-first-fill-v1";

// Share projections with archived observations, including owner identity and source precision.
export const coverageDueFields = `n.record_id AS id,n.title,n.status,n.dept,
       COALESCE((SELECT jsonb_agg(jsonb_build_object(
         'kind',CASE WHEN person_id IS NULL THEN 'unknown' ELSE 'person' END,
         'personId',person_id,'name',display_name) ORDER BY position)
         FROM okr_node_people p WHERE p.snapshot_id=n.snapshot_id AND p.node_id=n.record_id AND role='owner'),
         '[{"kind":"unassigned","personId":null,"name":"未分配"}]'::jsonb) AS owners`;
export const coverageLogFields = `l.record_id AS "recordId",array_agg(k.kr_id ORDER BY k.position) AS "krIds",
       l.body,l.author,to_char(l.business_date,'YYYY-MM-DD') AS date,l.reported_progress AS "reportedProgress",
       to_char(l.filled_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "filledAt",
       l.filled_at_raw AS "filledAtRaw",l.filled_at_precision AS "filledAtPrecision",
       l.filled_at_source AS "filledAtSource",l.filled_at_timezone AS "filledAtTimezone",
       l.time_missing_reason AS "timeMissingReason"`;

export async function calculateCoverage(db: Connection, input: CoverageInput) {
  const { sourceKey, dueSnapshotId, logSnapshotId, period, dept, owner } =
    input;
  const weekly = period.kind === "friday";
  const progress = period.kind === "progress";
  const { start, end } = weekly ? fridayPeriod(period.cutoffDate) : period;
  if (
    period.kind === "dates" &&
    (!z.iso.date().safeParse(start).success ||
      !z.iso.date().safeParse(end).success ||
      start > end)
  )
    throw new Error("统计日期范围无效");
  const statuses =
    input.statuses === "all"
      ? "all"
      : [...new Set(input.statuses ?? ["进行中"])];
  const scope = {
    ...input,
    statuses,
    start,
    end,
    ruleVersion: weekly
      ? fridayRuleVersion
      : progress
        ? "business-time-v1"
        : "business-date-v1",
  };
  const gap = (gaps: Gap[]) => ({
    ...scope,
    status: "gap" as const,
    stats: null,
    gaps,
  });

  const [binding] = (
    await db.query(
      `SELECT d.observed_at >= $4::timestamptz AND l.observed_at >= $4::timestamptz AS reached
     FROM okr_snapshots d JOIN okr_snapshots l USING(source_key)
     WHERE d.source_key=$1 AND d.snapshot_id=$2 AND l.snapshot_id=$3`,
      [sourceKey, dueSnapshotId, logSnapshotId, weekly ? end : null],
    )
  ).rows as { reached: boolean | null }[];
  if (!binding || (weekly && sourceKey.startsWith("snapshot:")))
    return gap([{ reason: "缺少快照或无法核实同一来源" }]);
  if (weekly && !binding.reached)
    return gap([{ reason: "应填或日志快照早于计划截止时刻" }]);

  const due = (
    await db.query(
      `SELECT ${coverageDueFields}
     FROM okr_nodes n WHERE n.snapshot_id=$1 AND n.source_key=$2 AND n.kind='k'
       AND ($3::text[] IS NULL OR n.status=ANY($3))
     ORDER BY n.position`,
      [dueSnapshotId, sourceKey, statuses === "all" ? null : statuses],
    )
  ).rows as Due[];
  const selected = due.filter(
    (r) =>
      (dept === undefined || r.dept.split("；").includes(dept)) &&
      (!owner ||
        r.owners.some(
          (o) =>
            o.kind === owner.kind &&
            (owner.kind !== "person" || o.personId === owner.personId),
        )),
  );

  // Keep timestamp comparison in PostgreSQL: JS Date discards microseconds.
  // Business dates cannot rule out an earlier or later first fill.
  const range = weekly
    ? "(l.filled_at IS NULL OR (l.filled_at >= $4::timestamptz AND l.filled_at < $5::timestamptz))"
    : progress
      ? "CASE WHEN l.business_date_raw ~ '^[0-9]{12,13}$' THEN l.business_date_raw::bigint END <@ int8range($4::bigint,$5::bigint,'[)')"
      : "l.business_date BETWEEN $4::date AND $5::date";
  const candidates = (
    await db.query(
      `SELECT ${coverageLogFields}
     FROM okr_logs l JOIN okr_log_krs k ON k.snapshot_id=l.snapshot_id AND k.log_id=l.record_id
     WHERE l.snapshot_id=$1 AND l.source_key=$2 AND k.kr_id=ANY($3::text[]) AND ${range}
     GROUP BY l.snapshot_id,l.record_id ORDER BY l.position`,
      [
        logSnapshotId,
        sourceKey,
        selected.map((r) => r.id),
        progress ? Date.parse(start) : start,
        progress ? Date.parse(end) : end,
      ],
    )
  ).rows as Log[];
  let logs = candidates.filter((l) => l.body.trim());
  const unknown = logs
    .filter((l) => l.timeMissingReason)
    .map((l) => l.recordId);
  if (weekly && unknown.length) {
    // A nonblank body observed before the start proves an earlier first fill,
    // without assigning an exact timestamp or inferring it from a business date.
    const prior = (
      await db.query(
        `SELECT DISTINCT l.record_id AS id,l.body FROM okr_snapshots s
       JOIN okr_logs l USING(snapshot_id,source_key)
       WHERE s.source_key=$1 AND s.observed_at < $2::timestamptz
         AND l.record_id=ANY($3::text[])`,
        [sourceKey, start, unknown],
      )
    ).rows as { id: string; body: string }[];
    const earlier = new Set(
      prior.filter((l) => l.body.trim()).map((l) => l.id),
    );
    logs = logs.filter((l) => !earlier.has(l.recordId));
  }
  const gaps: Gap[] = [];
  for (const log of logs) {
    if (weekly && log.timeMissingReason)
      gaps.push({
        reason: log.timeMissingReason,
        logId: log.recordId,
        krIds: log.krIds,
      });
  }
  if (gaps.length) return gap(gaps);
  return {
    ...scope,
    status: "complete" as const,
    gaps,
    ...coverageDetails(selected, logs),
  };
}

export function coverageDetails<T extends Log>(due: Due[], logs: T[]) {
  const rows: Row[] = due.map((r) => ({ ...r, logIds: [] }));
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const log of logs)
    for (const id of log.krIds) byId.get(id)!.logIds.push(log.recordId);
  return {
    rows,
    logs,
    filled: rows.filter((r) => r.logIds.length).map((r) => r.id),
    missing: rows.filter((r) => !r.logIds.length).map((r) => r.id),
    owners: byOwner(rows),
    stats: summarize(rows),
  };
}
