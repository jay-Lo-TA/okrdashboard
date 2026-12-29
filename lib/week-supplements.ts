import {
  currentWeekSource,
  readWeekCalendar,
  type WeekPeriod,
} from "./week-calendar";
import type { WeekReference } from "./week-query";

type Connection = Parameters<typeof readWeekCalendar>[0];

// Run after creation evidence is reconciled, or when gathering a snapshot
// captured before the first rule was saved. The first qualifying row wins.
export async function collectWeekSupplements(
  tx: Connection,
  snapshotId: string,
  sourceKey: string,
) {
  const calendar = await readWeekCalendar(tx, sourceKey);
  if (!calendar.rules.length) return;
  const logs = (
    await tx.query(
      `SELECT l.record_id,e.created_at,to_char(l.business_date,'YYYY-MM-DD') AS date
     FROM okr_logs l JOIN okr_log_creation_evidence e USING(snapshot_id,source_key,record_id)
     JOIN okr_snapshots o USING(snapshot_id,source_key)
     WHERE l.snapshot_id=$1 AND l.source_key=$2 AND o.source_scope='all_records'
       AND e.issue IS NULL AND e.created_at >= $3
       AND l.business_date < (e.created_at AT TIME ZONE 'Asia/Shanghai')::date
       AND NOT EXISTS (SELECT FROM okr_week_supplements s
         WHERE s.source_key=l.source_key AND s.record_id=l.record_id)`,
      [snapshotId, sourceKey, calendar.rules[0].effectiveAt],
    )
  ).rows as { record_id: string; created_at: Date; date: string }[];
  const rows = logs.flatMap(({ record_id, created_at, date }) => {
    const period = calendar.at(created_at);
    // A date alone cannot prove the work predates a cutoff on the same day.
    if (!period?.ruleNumber || date >= period.start.slice(0, 10)) return [];
    return [
      {
        record_id,
        rule_version: period.ruleVersion,
        period_start: period.start,
        period_end: period.end,
      },
    ];
  });
  if (rows.length)
    await tx.query(
      `INSERT INTO okr_week_supplements(source_key,snapshot_id,record_id,rule_version,period_start,period_end)
     SELECT $1,$2,record_id,rule_version,period_start,period_end
     FROM jsonb_to_recordset($3) AS s(record_id text,rule_version text,period_start timestamptz,period_end timestamptz)
     ORDER BY record_id ON CONFLICT DO NOTHING`,
      [sourceKey, snapshotId, JSON.stringify(rows)],
    );
}

// D2 excludes every candidate in its creation period, regardless of review outcome.
export async function excludedSupplementIds(
  tx: Connection,
  period: WeekPeriod,
) {
  const rows = (
    await tx.query(
      `SELECT record_id FROM okr_week_supplements WHERE source_key=$1 AND rule_version=$2
     AND period_start=$3 AND period_end=$4`,
      [period.sourceKey, period.ruleVersion, period.start, period.end],
    )
  ).rows as { record_id: string }[];
  return new Set(rows.map((r) => r.record_id));
}

export const supplementLogFields = `l.record_id AS "recordId",l.body,l.author,
  to_char(l.business_date,'YYYY-MM-DD') AS "businessDate",
  ARRAY(SELECT k.kr_id FROM okr_log_krs k WHERE k.snapshot_id=l.snapshot_id AND k.log_id=l.record_id
    ORDER BY k.position) AS "krIds"`;
export type SupplementLog = {
  recordId: string;
  body: string;
  author: string;
  businessDate: string;
  krIds: string[];
};

// Only a pinned, visible release unlocks the target's confirmed content.
// The creation period gets a count, never the unverified text or review audit.
export async function readPublishedSupplements(
  db: Connection,
  ref: WeekReference,
  now = new Date(),
  calendar?: Awaited<ReturnType<typeof readWeekCalendar>>,
) {
  const sourceKey = calendar?.sourceKey ?? (await currentWeekSource(db));
  if (!sourceKey) return null;
  const period = (calendar ?? (await readWeekCalendar(db, sourceKey))).byCutoff(
    ref.cutoffDate,
  );
  if (!period || Date.parse(period.end) > +now) return null;
  const [row] = (
    await db.query(
      `SELECT (SELECT count(*)::int FROM okr_week_supplements s
        JOIN okr_snapshots o USING(snapshot_id,source_key)
        WHERE (s.source_key,s.rule_version,s.period_start,s.period_end)=
              (w.source_key,w.rule_version,w.period_start,w.period_end)
          AND s.decision IS DISTINCT FROM 'confirm' AND o.observed_at <= $8) AS "unverifiedCount",
      coalesce((SELECT jsonb_agg(item) FROM (
        SELECT ${supplementLogFields},
          to_char(s.reviewed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "confirmedAt"
        FROM okr_week_supplements s JOIN okr_logs l USING(snapshot_id,source_key,record_id)
        WHERE (s.source_key,s.target_rule_version,s.target_start,s.target_end)=
              (w.source_key,w.rule_version,w.period_start,w.period_end)
          AND s.decision='confirm' AND s.reviewed_at <= $8
        ORDER BY s.reviewed_at,s.record_id
      ) item),'[]') AS confirmed
    FROM week_releases w JOIN okr_week_versions v ON v.id=w.week_version_id
    WHERE w.source_key=$1 AND w.rule_version=$2 AND w.period_start=$3 AND w.period_end=$4
      AND w.statuses=$5 AND w.report_id=$6 AND w.week_version_id=$7 AND w.published_at <= $8
      AND (v.observed_at IS NULL OR v.observed_at <= $8)`,
      [
        sourceKey,
        period.ruleVersion,
        period.start,
        period.end,
        JSON.stringify(period.statuses),
        ref.reportId,
        ref.weekVersionId,
        now.toISOString(),
      ],
    )
  ).rows as {
    unverifiedCount: number;
    confirmed: (SupplementLog & { confirmedAt: string })[];
  }[];
  return row ?? null;
}
