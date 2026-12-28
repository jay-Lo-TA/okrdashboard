import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { HttpError } from "./auth";
import { query, transaction } from "./db";
import { readFridayReports } from "./friday-reports";
import { archiveWeek } from "./okr-week";
import { nextRun } from "./schedule-time";
import { currentWeekSource, readWeekCalendar } from "./week-calendar";
import {
  advanceSlots,
  archiveWeeklyRun,
  enqueueSync,
  lockSchedules,
  recoverFailedWeeks,
} from "./week-schedule";

const schedules = {
  daily: {
    frequency: "daily",
    time: "00:00",
    weekday: 0,
    interval: "24 hours",
  },
  friday: {
    frequency: "weekly",
    time: "07:00",
    weekday: 5,
    interval: "168 hours",
  },
} as const;
type Purpose = keyof typeof schedules;
const scheduleInput = z.discriminatedUnion("enabled", [
  z.strictObject({ enabled: z.literal(true), configId: z.uuid() }),
  z.strictObject({ enabled: z.literal(false) }),
]);

// $1 is the worker's clock. The deadline limits new reads only: a committed
// Friday snapshot can still be archived after the next cutoff.
const expired = `r.rule_number IS NULL AND (r.purpose='friday' OR NOT r.manual) AND
  r.scheduled_at + CASE WHEN r.purpose='friday' THEN interval '168 hours' ELSE interval '24 hours' END <= $1`;
const resumable = `r.scheduled_at <= $1 AND r.week_version_id IS NULL AND r.missed_at IS NULL
  AND ((r.snapshot_id IS NULL AND NOT (${expired})) OR (r.purpose='friday' AND r.snapshot_id IS NOT NULL))`;
const retryable = `j.status IN ('failed','interrupted') AND NOT r.retry_requested AND ${resumable}`;

export async function readSyncSchedule(
  now = new Date(),
  purpose: Purpose = "daily",
) {
  const [settings] = await query(
    `SELECT s.source_key,s.config_id,c.name,c.version,s.next_run_at
     FROM sync_schedule s JOIN configurations c ON c.id=s.config_id
     WHERE s.purpose=$1`,
    [purpose],
  );
  const runs = await query<{ id: string }>(
    `SELECT r.id,r.scheduled_at,r.job_id,r.snapshot_id,c.version,
       CASE WHEN r.missed_at IS NOT NULL THEN 'missed' WHEN v.kind='gap' THEN 'gap'
         WHEN r.retry_requested THEN 'pending' ELSE coalesce(j.status,'pending') END AS status,
       j.started_at,j.finished_at,j.error,(${retryable}) AS retryable,
       CASE WHEN r.purpose='friday' THEN coalesce(r.period_start,r.scheduled_at-interval '168 hours') END AS period_start,
       o.read_started_at,o.observed_at,r.week_version_id,v.kind,v.gaps,v.stats
     FROM sync_runs r JOIN configurations c ON c.id=r.config_id LEFT JOIN jobs j ON j.id=r.job_id
     LEFT JOIN okr_snapshots o ON o.snapshot_id=r.snapshot_id
     LEFT JOIN okr_week_versions v ON v.id=r.week_version_id
     WHERE r.purpose=$2 ORDER BY r.scheduled_at DESC LIMIT 30`,
    [now, purpose],
  );
  const records =
    purpose === "friday" ? await readFridayReports(runs) : { runs };
  return { next_run_at: null, ...settings, ...records };
}

export async function saveSyncSchedule(
  input: unknown,
  now = new Date(),
  purpose: Purpose = "daily",
) {
  const config = scheduleInput.parse(input);
  // Only a successful sync proves the resolved Base behind a Wiki link.
  await transaction(async (c) => {
    await lockSchedules(c);
    await requireLegacyPlan(c);
    if (!config.enabled) {
      await c.query(
        "UPDATE sync_schedule SET next_run_at=NULL WHERE purpose=$1",
        [purpose],
      );
      return;
    }
    const {
      rows: [source],
    } = await c.query(
      `SELECT o.source_key FROM app_state a
       JOIN snapshots s ON s.id=a.snapshot_id JOIN okr_snapshots o ON o.snapshot_id=s.id
       WHERE a.id=1 AND s.source_config_id=$1 AND o.source_key LIKE 'feishu:%'
         AND s.source_config_id=(SELECT id FROM configurations WHERE kind='source' ORDER BY version DESC LIMIT 1)
       FOR UPDATE OF a`,
      [config.configId],
    );
    if (!source)
      throw new HttpError(
        400,
        "请先保存并成功同步当前飞书四表配置，核对来源后再启用",
      );
    const result = await c.query(
      `INSERT INTO sync_schedule(purpose,source_key,config_id,next_run_at)
       SELECT $1,$2,$3,$4 WHERE NOT EXISTS (
         SELECT 1 FROM sync_schedule WHERE purpose IN ('daily','friday') AND source_key<>$2
       )
       ON CONFLICT(purpose) DO UPDATE SET config_id=EXCLUDED.config_id,
         next_run_at=coalesce(sync_schedule.next_run_at,EXCLUDED.next_run_at)
       WHERE sync_schedule.source_key=EXCLUDED.source_key`,
      [
        purpose,
        source.source_key,
        config.configId,
        nextRun(schedules[purpose], now),
      ],
    );
    if (!result.rowCount)
      throw new HttpError(
        409,
        "当前配置与已绑定的飞书来源不符，请核对多维表格及四表映射",
      );
  });
}

async function requireLegacyPlan(c: PoolClient) {
  const key = await currentWeekSource(c);
  if (key && (await readWeekCalendar(c, key)).rules.length)
    throw new HttpError(409, "已启用统计周规则，请在统计周任务管理中操作");
}

export async function scheduledCapture(
  runId: string,
  jobId: string,
  configId: string,
  now = new Date(),
) {
  const [run] = await query(
    `SELECT r.source_key,r.snapshot_id,r.purpose FROM sync_runs r
     WHERE r.id=$2 AND r.job_id=$3 AND r.config_id=$4 AND ((${resumable}) OR
       (r.rule_number IS NOT NULL AND r.scheduled_at <= $1 AND EXISTS(
         SELECT FROM okr_week_versions v WHERE v.id=r.week_version_id AND v.kind='gap'
           AND NOT EXISTS(SELECT FROM publications WHERE week_version_id=v.id))))`,
    [now, runId, jobId, configId],
  );
  if (!run) throw new Error("同步计划已过期或绑定已失效，请检查同步记录");
  return run;
}

export async function archiveFridayRun(
  c: PoolClient,
  id: string,
  now = new Date(),
) {
  const {
    rows: [run],
  } = await c.query(
    `SELECT id,source_key,snapshot_id,rule_number,week_version_id,
       to_char(scheduled_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS cutoff_date
     FROM sync_runs WHERE id=$1 AND purpose='friday' AND (week_version_id IS NULL OR rule_number IS NOT NULL)
       AND (snapshot_id IS NOT NULL OR missed_at IS NOT NULL) FOR UPDATE`,
    [id],
  );
  if (!run) throw new Error("周采集尚未绑定快照或已完成留档");
  if (run.rule_number) return archiveWeeklyRun(c, run, now);
  const week = await archiveWeek(
    c,
    {
      sourceKey: run.source_key,
      snapshotId: run.snapshot_id,
      cutoffDate: run.cutoff_date,
    },
    now,
  );
  await c.query("UPDATE sync_runs SET week_version_id=$2 WHERE id=$1", [
    id,
    week.id,
  ]);
  if (week.status === "complete")
    await c.query(
      `INSERT INTO friday_drafts(week_version_id,sync_run_id,snapshot_id,model_id,workflow_id)
       SELECT r.week_version_id,r.id,r.snapshot_id,s.model_id,s.workflow_id
       FROM sync_runs r LEFT JOIN friday_report_settings s ON s.id=1 WHERE r.id=$1`,
      [id],
    );
  return week;
}

async function enqueuePending(
  c: PoolClient,
  now: Date,
  purpose: Purpose,
  requestedId?: string,
) {
  const {
    rows: [run],
  } = await c.query(
    `SELECT r.* FROM sync_runs r LEFT JOIN jobs j ON j.id=r.job_id
     WHERE r.purpose=$2 AND ${resumable}
       AND (r.job_id IS NULL OR j.status='interrupted' OR r.retry_requested)
       AND ($3::uuid IS NULL OR r.id=$3)
     ORDER BY r.scheduled_at FOR UPDATE OF r SKIP LOCKED LIMIT 1`,
    [now, purpose, requestedId],
  );
  if (!run) return null;
  const id = randomUUID();
  const input = {
    configId: run.config_id,
    sourceKey: run.source_key,
    purpose: run.purpose,
    scheduledAt: run.scheduled_at.toISOString(),
    syncRunId: run.id,
    snapshotId: run.snapshot_id ?? undefined,
  };
  const inserted = await c.query(
    "INSERT INTO jobs(id,kind,status,input) VALUES($1,'sync','queued',$2) ON CONFLICT DO NOTHING",
    [id, input],
  );
  if (!inserted.rowCount) return null;
  await c.query(
    "UPDATE sync_runs SET job_id=$2,retry_requested=false WHERE id=$1",
    [run.id, id],
  );
  return id;
}

export function dispatchFridaySync(now?: Date, recover = false) {
  return dispatchScheduledSync(now, "friday", recover);
}

export async function dispatchScheduledSync(
  at?: Date,
  purpose: Purpose = "daily",
  recover = false,
) {
  return transaction(async (c) => {
    const plans = await lockSchedules(c);
    const schedule = purpose === "friday" ? plans.weekly : plans.daily;
    if (!schedule) return null;
    const calendar = await readWeekCalendar(c, schedule.source_key);
    const now = at ?? new Date();
    if (calendar.rules.length) {
      await advanceSlots(c, calendar, plans, now);
      await expireSlots(c, now, "daily");
      await expireSlots(c, now, "friday");
      if (recover && plans.weekly?.next_run_at)
        await recoverFailedWeeks(c, calendar, now);
      return enqueueSync(c, schedule.source_key, now, plans);
    }
    if (schedule.next_run_at && schedule.next_run_at <= now) {
      await c.query(
        `INSERT INTO sync_runs(purpose,source_key,config_id,scheduled_at)
         SELECT $1,$2,$3,slot
         FROM generate_series($4::timestamptz,$5::timestamptz,$6::interval) AS slot
         ON CONFLICT(source_key,purpose,scheduled_at) DO NOTHING`,
        [
          purpose,
          schedule.source_key,
          schedule.config_id,
          schedule.next_run_at,
          now,
          schedules[purpose].interval,
        ],
      );
      await c.query(
        "UPDATE sync_schedule SET next_run_at=$1 WHERE purpose=$2",
        [nextRun(schedules[purpose], now), purpose],
      );
    }
    await expireSlots(c, now, purpose);
    return schedule.next_run_at ? enqueuePending(c, now, purpose) : null;
  });
}

export async function expireSlots(c: PoolClient, now: Date, purpose: Purpose) {
  // The worker may also have stopped after dispatch, before claiming a job.
  await c.query(
    `UPDATE jobs j SET status='interrupted',finished_at=now(),error=$3
       FROM sync_runs r WHERE r.purpose=$2 AND r.job_id=j.id AND j.status='queued'
         AND r.snapshot_id IS NULL AND ${expired}`,
    [
      now,
      purpose,
      purpose === "daily"
        ? "错过当日同步，未补抓历史快照"
        : "错过周五采集，未补抓历史快照",
    ],
  );
  const missed = await c.query(
    `UPDATE sync_runs r SET missed_at=$1,missed_reason='expired',retry_requested=false WHERE r.purpose=$2 AND r.missed_at IS NULL
         AND r.snapshot_id IS NULL AND ${expired}
         AND (r.job_id IS NULL OR r.retry_requested OR EXISTS(
           SELECT 1 FROM jobs WHERE id=r.job_id AND (status='interrupted' OR (status='failed' AND
             (r.purpose='friday' OR EXISTS(SELECT FROM okr_week_rules WHERE source_key=r.source_key))))
         )) RETURNING r.id`,
    [now, purpose],
  );
  if (purpose === "friday")
    for (const run of missed.rows) await archiveFridayRun(c, run.id, now);
}

export async function retryScheduledSync(
  jobId: string,
  now = new Date(),
  purpose: Purpose = "daily",
) {
  return transaction(async (c) => {
    await lockSchedules(c);
    await requireLegacyPlan(c);
    const enabled = await c.query(
      "SELECT 1 FROM sync_schedule WHERE purpose=$1 AND next_run_at IS NOT NULL FOR UPDATE",
      [purpose],
    );
    if (!enabled.rowCount)
      throw new HttpError(
        409,
        purpose === "daily" ? "请先启用每日同步" : "请先启用周五采集",
      );
    const result = await c.query(
      `UPDATE sync_runs r SET retry_requested=true FROM jobs j WHERE r.purpose=$2 AND r.job_id=$3 AND j.id=r.job_id
       AND ${retryable} RETURNING r.id`,
      [now, purpose, jobId],
    );
    if (!result.rowCount)
      throw new HttpError(409, "该任务已处理或已过同步时段，请刷新记录");
    return enqueuePending(c, now, purpose, result.rows[0].id);
  });
}
