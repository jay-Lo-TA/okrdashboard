import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { nextRun } from "./schedule-time";
import { archivePeriod } from "./week-archive";
import type { readWeekCalendar } from "./week-calendar";

export type Schedule = {
  purpose: "daily" | "friday";
  source_key: string;
  config_id: string;
  next_run_at: Date | null;
  disabled_until: Date | null;
  daily_time: string;
  ai_enabled: boolean;
};

type Calendar = Awaited<ReturnType<typeof readWeekCalendar>>;

export async function lockSchedules(c: PoolClient) {
  // Same lock order as rule changes. The calendar must be loaded after waiting.
  await c.query("SELECT id FROM app_state WHERE id=1 FOR UPDATE");
  const { rows } = await c.query<Schedule>(
    "SELECT * FROM sync_schedule ORDER BY purpose DESC FOR UPDATE",
  );
  return {
    weekly: rows.find((r) => r.purpose === "friday"),
    daily: rows.find((r) => r.purpose === "daily"),
  };
}

export const dailyNext = (time: string, now: Date) =>
  nextRun({ frequency: "daily", time, weekday: 0 }, now);

export function nextWeek(calendar: Calendar, now: Date) {
  return (
    calendar.at(now) ?? calendar.at(Date.parse(calendar.rules[0].effectiveAt))!
  );
}

// The previous cursor may still point at the final legacy Friday. Never
// extrapolate it by seven days across a rule boundary or a transition.
export function elapsedWeeks(
  calendar: Calendar,
  weekly: Schedule | undefined,
  now: Date,
) {
  const first = calendar.at(Date.parse(calendar.rules[0].effectiveAt))!;
  const cursor =
    weekly?.next_run_at ?? weekly?.disabled_until ?? new Date(first.end);
  const periods = [];
  for (
    let p = calendar.at(+cursor - 1);
    p && Date.parse(p.end) <= +now;
    p = calendar.next(p)
  )
    periods.push(p);
  return periods;
}

export async function advanceSlots(
  c: PoolClient,
  calendar: Calendar,
  plans: Awaited<ReturnType<typeof lockSchedules>>,
  now: Date,
) {
  const { daily, weekly } = plans;
  if (daily?.next_run_at && daily.next_run_at <= now) {
    await c.query(
      `INSERT INTO sync_runs(purpose,source_key,config_id,scheduled_at)
       SELECT 'daily',$1,$2,slot FROM generate_series($3::timestamptz,$4::timestamptz,interval '24 hours') slot
       ON CONFLICT (source_key,purpose,scheduled_at) DO NOTHING`,
      [daily.source_key, daily.config_id, daily.next_run_at, now],
    );
    daily.next_run_at = dailyNext(daily.daily_time, now);
    await c.query(
      "UPDATE sync_schedule SET next_run_at=$1 WHERE purpose='daily'",
      [daily.next_run_at],
    );
  }
  if (!weekly) return;
  const oldest = calendar.axis(calendar.latestClosed(now), 52)[0];
  if (!oldest) return;
  const slots = elapsedWeeks(calendar, weekly, now).map((p) => ({
    due: p.end,
    start: p.ruleNumber ? p.start : null,
    number: p.ruleNumber || null,
    missed: !weekly.next_run_at
      ? "disabled"
      : p.ruleNumber && p.end < oldest.end
        ? "limit"
        : null,
  }));
  if (slots.length) {
    await c.query(
      `INSERT INTO sync_runs(purpose,source_key,config_id,scheduled_at,period_start,rule_number,missed_at,missed_reason)
     SELECT 'friday',$1,$2,due,start,number,CASE WHEN missed IS NOT NULL THEN $3::timestamptz END,missed
     FROM jsonb_to_recordset($4) AS s(due timestamptz,start timestamptz,number int,missed text)
     ON CONFLICT(source_key,purpose,scheduled_at) DO NOTHING`,
      [weekly.source_key, weekly.config_id, now, JSON.stringify(slots)],
    );
    const next = nextWeek(calendar, now);
    if (weekly.next_run_at) weekly.next_run_at = new Date(next.end);
    else weekly.disabled_until = new Date(next.end);
    await c.query(
      `UPDATE sync_schedule SET next_run_at=$1,disabled_until=$2,next_rule_number=$3 WHERE purpose='friday'`,
      [weekly.next_run_at, weekly.disabled_until, next.ruleNumber || null],
    );
  }
  // Also bound recovery of work left queued before a prolonged outage.
  await c.query(
    `UPDATE jobs j SET status='interrupted',error='超过自动补采范围，请按期手动补采',finished_at=now()
     FROM sync_runs r WHERE j.id=r.job_id AND j.status='queued' AND r.rule_number IS NOT NULL
       AND r.scheduled_at<$1 AND NOT r.manual AND r.snapshot_id IS NULL`,
    [oldest.end],
  );
  await c.query(
    `UPDATE sync_runs r SET missed_reason='limit',missed_at=$2,retry_requested=false
     WHERE r.scheduled_at<$1 AND r.rule_number IS NOT NULL AND NOT r.manual AND r.snapshot_id IS NULL
       AND r.missed_at IS NULL AND NOT EXISTS (SELECT 1 FROM jobs WHERE id=r.job_id AND status='running')`,
    [oldest.end, now],
  );
}

export async function enqueueSync(
  c: PoolClient,
  sourceKey: string,
  now: Date,
  plans: Awaited<ReturnType<typeof lockSchedules>>,
) {
  const { rows } = await c.query(
    `SELECT r.* FROM sync_runs r LEFT JOIN jobs j ON j.id=r.job_id
     LEFT JOIN okr_week_versions v ON v.id=r.week_version_id
     WHERE r.source_key=$1 AND r.scheduled_at<=$2 AND r.missed_at IS NULL
       AND (r.job_id IS NULL OR r.retry_requested OR j.status='interrupted')
       AND (r.purpose='friday' OR r.snapshot_id IS NULL)
       AND (v.id IS NULL OR (r.rule_number IS NOT NULL AND v.kind='gap'
         AND NOT EXISTS(SELECT FROM publications WHERE week_version_id=v.id)))
     ORDER BY r.scheduled_at FOR UPDATE OF r`,
    [sourceKey, now],
  );
  const weeks = rows.filter((r) => r.purpose === "friday");
  // Protect the on-time window from an older backlog. Recovery itself is FIFO.
  const day = rows.find((r) => r.purpose === "daily");
  const week =
    weeks.find((r) => +now - +r.scheduled_at <= 600000) ??
    weeks.find((r) => r.retry_requested || r.manual) ??
    (day?.manual ? null : weeks[0]);
  const run = week ?? day;
  if (!run) return null;
  // Hold the earlier automatic slot by at most one minute in either direction.
  // Both purposes must be due before reading the source.
  const other = week ? plans.daily : plans.weekly;
  if (
    !run.manual &&
    !run.snapshot_id &&
    other?.next_run_at &&
    other.config_id === run.config_id &&
    +other.next_run_at - +run.scheduled_at <= 60000
  )
    return null;
  const shared =
    week &&
    day &&
    !week.snapshot_id &&
    week.config_id === day.config_id &&
    Math.abs(+week.scheduled_at - +day.scheduled_at) <= 60000
      ? day.id
      : null;
  const id = randomUUID();
  const input = {
    configId: run.config_id,
    sourceKey,
    purpose: run.purpose,
    scheduledAt: run.scheduled_at.toISOString(),
    syncRunId: run.id,
    dailyRunId: shared ?? undefined,
    snapshotId: run.snapshot_id ?? undefined,
  };
  const inserted = await c.query(
    "INSERT INTO jobs(id,kind,status,input) VALUES($1,'sync','queued',$2) ON CONFLICT DO NOTHING",
    [id, input],
  );
  if (!inserted.rowCount) return null;
  await c.query(
    "UPDATE sync_runs SET job_id=$1,retry_requested=false WHERE id=$2 OR id=$3",
    [id, run.id, shared],
  );
  return id;
}

// Only the first failed automatic attempt is eligible at startup. Its failed
// job remains in history, even across simultaneous or repeated worker starts.
export async function recoverFailedWeeks(
  c: PoolClient,
  calendar: Calendar,
  now: Date,
) {
  const oldest = calendar.axis(calendar.latestClosed(now), 52)[0];
  if (!oldest) return;
  await c.query(
    `UPDATE sync_runs target SET retry_requested=true
     FROM sync_runs r JOIN jobs failed ON failed.id=r.job_id
     WHERE r.source_key=$1 AND r.rule_number IS NOT NULL AND r.scheduled_at BETWEEN $2 AND $3
       AND r.week_version_id IS NULL AND r.missed_at IS NULL AND NOT r.manual AND NOT r.retry_requested
       AND failed.status='failed' AND NOT EXISTS (
         SELECT FROM jobs j WHERE j.kind='sync' AND j.status='failed'
           AND j.input->>'syncRunId'=r.id::text AND j.id<>failed.id)
       AND NOT EXISTS (SELECT FROM okr_week_versions v WHERE v.source_key=r.source_key
         AND v.period_end=r.scheduled_at AND v.rule_number=r.rule_number AND v.capture_snapshot_id IS NOT NULL)
       AND target.job_id=r.job_id AND target.missed_at IS NULL
       AND (target.id=r.id OR target.snapshot_id IS NULL)`,
    [calendar.sourceKey, oldest.end, now],
  );
}

export async function archiveWeeklyRun(
  c: PoolClient,
  run: {
    id: string;
    source_key: string;
    snapshot_id: string;
    cutoff_date: string;
    week_version_id: string | null;
  },
  now: Date,
) {
  const week = await archivePeriod(
    c,
    {
      sourceKey: run.source_key,
      cutoffDate: run.cutoff_date,
      snapshotId: run.snapshot_id,
    },
    now,
  );
  if (run.week_version_id === week.id) return week;

  // A better proof supersedes the unpublished gap, never its manual edits.
  const {
    rows: [prior],
  } = await c.query(
    `UPDATE friday_drafts d SET superseded=true WHERE d.week_version_id=$1
     RETURNING d.model_id,d.workflow_id,
       (SELECT s.latest_report_id FROM reports r JOIN report_review_state s ON s.id=r.id
        WHERE r.job_id=d.job_id) AS report_id`,
    [run.week_version_id],
  );
  await c.query(
    "UPDATE sync_runs SET week_version_id=$2,snapshot_id=$3 WHERE id=$1",
    [run.id, week.id, week.captureSnapshotId],
  );
  await c.query(
    `INSERT INTO friday_drafts(week_version_id,sync_run_id,snapshot_id,capture_snapshot_id,
       model_id,workflow_id,previous_report_id) VALUES($1,$2,$3,$4,$5,$6,$7)`,
    [
      week.id,
      run.id,
      week.dueSnapshotId,
      week.captureSnapshotId,
      prior?.model_id,
      prior?.workflow_id,
      prior?.report_id,
    ],
  );
  return week;
}
