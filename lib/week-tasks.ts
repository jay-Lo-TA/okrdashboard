import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import { z } from "zod";
import { type Account, HttpError } from "./auth";
import { transaction } from "./db";
import { enqueueFridayReport } from "./friday-reports";
import { expireSlots } from "./sync-schedule";
import { recordWeekAudit } from "./week-audit";
import { retryWeekUpdate } from "./week-updates";
import { currentWeekSource, readWeekCalendar } from "./week-calendar";
import {
  advanceSlots,
  dailyNext,
  elapsedWeeks,
  enqueueSync,
  lockSchedules,
  nextWeek,
  type Schedule,
} from "./week-schedule";

const sourceKey = z.string().regex(/^feishu:[0-9a-f]{64}$/);
const enabled = z.boolean();
const configId = z.uuid().optional();
const time = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "请使用 24 小时制 HH:mm");
const settings = z.discriminatedUnion("task", [
  z.strictObject({
    sourceKey,
    task: z.literal("daily"),
    enabled,
    configId,
    time: time.optional(),
  }),
  z.strictObject({ sourceKey, task: z.literal("weekly"), enabled, configId }),
  z.strictObject({ sourceKey, task: z.literal("ai"), enabled }),
]);
const manual = z.discriminatedUnion("task", [
  z.strictObject({ sourceKey, task: z.literal("daily") }),
  z.strictObject({
    sourceKey,
    task: z.enum(["weekly", "ai"]),
    cutoffDate: z.iso.date(),
  }),
]);
const retry = z.strictObject({ sourceKey, jobId: z.uuid() });
type Plans = Awaited<ReturnType<typeof lockSchedules>>;
type Calendar = Awaited<ReturnType<typeof readWeekCalendar>>;

function state({ daily, weekly }: Plans) {
  return {
    daily: {
      enabled: !!daily?.next_run_at,
      time: daily?.daily_time ?? "00:00",
      configId: daily?.config_id ?? null,
      nextRunAt: daily?.next_run_at ?? null,
    },
    weekly: {
      enabled: !!weekly?.next_run_at,
      configId: weekly?.config_id ?? null,
      nextRunAt: weekly?.next_run_at ?? null,
    },
    ai: { enabled: weekly?.ai_enabled ?? true },
  };
}

export function readWeekTasks() {
  return transaction(async (c) => {
    await c.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const key = await currentWeekSource(c);
    const calendar = key ? await readWeekCalendar(c, key) : null;
    const { rows: plans } = await c.query<Schedule>(
      "SELECT * FROM sync_schedule WHERE source_key=$1",
      [key],
    );
    const weekly = plans.find((p) => p.purpose === "friday");
    const controls = state({
      weekly,
      daily: plans.find((p) => p.purpose === "daily"),
    });
    const [model] = (
      await c.query(`SELECT m.id AS "modelId",m.version AS "modelVersion",m.name AS "modelName",
      w.id AS "workflowId",w.version AS "instructionVersion" FROM friday_report_settings s
      JOIN configurations m ON m.id=s.model_id JOIN configurations w ON w.id=s.workflow_id`)
    ).rows;
    const { rows: runs } = await c.query(
      `SELECT r.id,CASE WHEN r.purpose='daily' THEN 'daily' ELSE 'weekly' END AS task,r.manual,
        r.scheduled_at AS "scheduledAt",r.job_id AS "jobId",r.snapshot_id AS "snapshotId",
        r.missed_at AS "missedAt",r.missed_reason AS "missedReason",
        CASE WHEN r.missed_at IS NOT NULL THEN 'missed' WHEN r.retry_requested THEN 'pending'
          WHEN r.purpose='daily' AND r.snapshot_id IS NOT NULL THEN 'succeeded'
          ELSE coalesce(j.status,'pending') END AS status,
        CASE WHEN r.purpose<>'daily' OR r.snapshot_id IS NULL THEN j.error END AS error,
        o.read_started_at AS "readStartedAt",o.observed_at AS "observedAt",r.week_version_id AS "weekVersionId",
        v.kind,v.capture_timing AS timing,v.stats,v.gaps,v.due_snapshot_id AS "dueSnapshotId",
        EXISTS(SELECT FROM publications WHERE week_version_id=v.id) AS published,
        d.job_id AS "draftJobId",CASE WHEN d.job_id IS NULL AND d.week_version_id IS NOT NULL THEN 'pending'
          ELSE ai.status END AS "draftStatus",ai.error AS "draftError",ai.output->>'reportId' AS "reportId",
        d.previous_report_id AS "previousReportId"
       FROM sync_runs r LEFT JOIN jobs j ON j.id=r.job_id
       LEFT JOIN okr_snapshots o ON o.snapshot_id=r.snapshot_id
       LEFT JOIN okr_week_versions v ON v.id=r.week_version_id
       LEFT JOIN friday_drafts d ON d.week_version_id=v.id AND NOT d.superseded
       LEFT JOIN jobs ai ON ai.id=d.job_id WHERE r.source_key=$1 ORDER BY r.scheduled_at DESC,r.purpose`,
      [key],
    );
    const { rows: executions } = await c.query(
      `SELECT id,kind,status,stage,error,created_at AS "createdAt",started_at AS "startedAt",finished_at AS "finishedAt",
        input->>'syncRunId' AS "runId",input->>'dailyRunId' AS "dailyRunId",input->>'weekVersionId' AS "weekVersionId",
        input->>'modelId' AS "modelId",input->>'workflowId' AS "workflowId",
        input->>'baseId' AS "baseId",output->>'reportId' AS "reportId",output->'unchanged' AS unchanged
       FROM jobs WHERE input->>'sourceKey'=$1 AND (input ? 'syncRunId' OR input ? 'weekUpdate') ORDER BY created_at DESC`,
      [key],
    );
    const { rows: history } = await c.query(
      `SELECT action,actor_id AS "actorId",actor_name AS "actorName",occurred_at AS at,
        before_value AS before,after_value AS after FROM okr_week_audit
       WHERE source_key=$1 AND action LIKE 'task-%' ORDER BY id DESC`,
      [key],
    );
    const now = new Date();
    // Before first activation there is no bound weekly plan to advance.
    // Show the same disabled slots that a later activation will persist.
    if (calendar?.rules.length && !weekly?.next_run_at)
      for (const p of elapsedWeeks(calendar, weekly, now))
        runs.unshift({
          id: null,
          task: "weekly",
          status: "missed",
          scheduledAt: new Date(p.end),
          missedReason: "disabled",
        });
    return {
      sourceKey: key,
      configured: !!calendar?.rules.length,
      current: calendar?.at(now) ?? null,
      ...controls,
      model: model ?? null,
      runs: runs.map((r) => ({
        ...r,
        period: r.task === "weekly" ? calendar?.at(+r.scheduledAt - 1) : null,
      })),
      executions,
      history,
    };
  });
}

async function approvedConfig(c: PoolClient, key: string, id?: string) {
  const [row] = (
    await c.query(
      `SELECT s.source_config_id AS id FROM app_state a JOIN snapshots s ON s.id=a.snapshot_id
     JOIN okr_snapshots o ON o.snapshot_id=s.id
     WHERE a.id=1 AND o.source_key=$1 AND ($2::uuid IS NULL OR s.source_config_id=$2)
       AND s.source_config_id=(SELECT id FROM configurations WHERE kind='source' ORDER BY version DESC LIMIT 1)`,
      [key, id],
    )
  ).rows;
  if (!row) throw new HttpError(409, "请先成功同步当前飞书配置并核对来源");
  return row.id as string;
}

async function saveSettings(
  c: PoolClient,
  plans: Plans,
  input: z.infer<typeof settings>,
  calendar: Calendar,
  now: Date,
) {
  const plan = (input.task === "daily" ? plans.daily : plans.weekly)!;
  if (input.task === "ai") {
    plan.ai_enabled = input.enabled;
    await c.query(
      "UPDATE sync_schedule SET ai_enabled=$1 WHERE purpose='friday'",
      [input.enabled],
    );
    return;
  }
  if (input.configId && plan.config_id !== input.configId)
    plan.config_id = await approvedConfig(c, plan.source_key, input.configId);
  if (input.task === "daily") {
    plan.daily_time = input.time ?? plan.daily_time;
    plan.next_run_at = input.enabled ? dailyNext(plan.daily_time, now) : null;
    await c.query(
      "UPDATE sync_schedule SET config_id=$1,daily_time=$2,next_run_at=$3 WHERE purpose='daily'",
      [plan.config_id, plan.daily_time, plan.next_run_at],
    );
  } else {
    const period = nextWeek(calendar, now);
    plan.next_run_at = input.enabled ? new Date(period.end) : null;
    plan.disabled_until = input.enabled ? null : new Date(period.end);
    await c.query(
      `UPDATE sync_schedule SET config_id=$1,next_run_at=$2,next_rule_number=$3,disabled_until=$4 WHERE purpose='friday'`,
      [
        plan.config_id,
        plan.next_run_at,
        period.ruleNumber || null,
        plan.disabled_until,
      ],
    );
  }
}

async function requestTask(
  c: PoolClient,
  plans: Plans,
  calendar: Calendar,
  now: Date,
  input: z.infer<typeof manual> | z.infer<typeof retry>,
) {
  const key = calendar.sourceKey;
  const isRetry = "jobId" in input;
  const p =
    !isRetry && input.task !== "daily"
      ? calendar.byCutoff(input.cutoffDate)
      : null;
  if (!isRetry && input.task !== "daily" && (!p || Date.parse(p.end) > +now))
    throw new HttpError(409, "请选择已经截止的统计期");
  if (!isRetry && input.task === "daily") {
    const added = await c.query(
      `INSERT INTO sync_runs(purpose,source_key,config_id,scheduled_at,manual)
       SELECT 'daily',$1,$2,$3,true WHERE NOT EXISTS (
         SELECT FROM sync_runs r LEFT JOIN jobs j ON j.id=r.job_id WHERE r.purpose='daily'
           AND r.missed_at IS NULL AND (r.job_id IS NULL OR r.retry_requested OR j.status IN ('queued','running')))
       ON CONFLICT DO NOTHING`,
      [key, plans.daily!.config_id, now],
    );
    if (!added.rowCount)
      throw new HttpError(409, "已有同步请求，请刷新执行记录");
  }
  const [run] = (
    await c.query(
      `SELECT r.id,r.purpose,r.scheduled_at,r.rule_number,r.week_version_id,r.snapshot_id,r.job_id,j.status,j.error,
       r.missed_reason,r.missed_at,r.retry_requested,v.kind,d.job_id AS ai_id,ai.status AS ai_status,ai.error AS ai_error,
       j.started_at,j.finished_at,ai.started_at AS ai_start,ai.finished_at AS ai_end,
       EXISTS(SELECT FROM publications WHERE week_version_id=v.id) AS published
     FROM sync_runs r LEFT JOIN jobs j ON j.id=r.job_id LEFT JOIN okr_week_versions v ON v.id=r.week_version_id
     LEFT JOIN friday_drafts d ON d.week_version_id=v.id AND NOT d.superseded LEFT JOIN jobs ai ON ai.id=d.job_id
     WHERE r.source_key=$1 AND ${isRetry ? "(r.job_id=$2 OR d.job_id=$2)" : "r.purpose=$2 AND r.scheduled_at=$3"}
     ORDER BY r.purpose DESC LIMIT 1 FOR UPDATE OF r`,
      isRetry
        ? [key, input.jobId]
        : [key, p ? "friday" : "daily", p?.end ?? now],
    )
  ).rows;
  if (!run || run.published || run.retry_requested)
    throw new HttpError(409, "该期未采集、已发布或正在处理，请刷新记录");
  const ai = isRetry ? run.ai_id === input.jobId : input.task === "ai";
  const status = ai ? run.ai_status : run.status;
  if (isRetry && !["failed", "interrupted"].includes(status))
    throw new HttpError(409, "只能重试失败或中断的任务");
  const before = {
    runId: run.id,
    jobId: ai ? run.ai_id : run.job_id,
    status,
    error: ai ? run.ai_error : run.error,
    startedAt: ai ? run.ai_start : run.started_at,
    finishedAt: ai ? run.ai_end : run.finished_at,
    scheduledAt: run.scheduled_at,
    weekVersionId: run.week_version_id,
    missedReason: run.missed_reason,
  };
  const task = ai ? "ai" : run.purpose === "daily" ? "daily" : "weekly";
  let jobId;
  if (ai) {
    if (!run.week_version_id || (!isRetry && run.ai_id))
      throw new HttpError(
        409,
        "请先完成采集，已有出稿任务请查看结果或按失败记录重试",
      );
    jobId = await enqueueFridayReport(c, run.id, run.week_version_id);
    if (!jobId)
      throw new HttpError(409, "该期无法生成草稿，请检查采集和出稿记录");
  } else {
    if (
      ["queued", "running"].includes(status) ||
      ["queued", "running"].includes(run.ai_status) ||
      (run.week_version_id && (!run.rule_number || run.kind !== "gap")) ||
      (run.purpose === "daily" && run.snapshot_id) ||
      (!run.rule_number && run.missed_at)
    )
      throw new HttpError(409, "该期已冻结、正在执行或已过原采集时段");
    await c.query(
      `UPDATE sync_runs SET retry_requested=true,manual=manual OR rule_number IS NOT NULL,missed_at=NULL
       WHERE id=$1 OR (job_id=$2 AND snapshot_id IS NULL AND missed_at IS NULL)`,
      [run.id, run.job_id],
    );
    await enqueueSync(c, key, now, plans);
    const [after] = (
      await c.query(
        "SELECT job_id,retry_requested FROM sync_runs WHERE id=$1",
        [run.id],
      )
    ).rows;
    jobId = after.retry_requested ? null : after.job_id;
  }
  return {
    before,
    after: {
      task,
      runId: run.id,
      jobId,
      scheduledAt: run.scheduled_at,
      weekVersionId: run.week_version_id,
    },
  };
}

export function manageWeekTask(
  operation: "settings" | "run" | "retry",
  raw: unknown,
  actor: Pick<Account, "id" | "username">,
) {
  const input =
    operation === "settings"
      ? settings.parse(raw)
      : operation === "run"
        ? manual.parse(raw)
        : retry.parse(raw);
  return transaction(async (c) => {
    const plans = await lockSchedules(c);
    const key = input.sourceKey;
    if (
      key !== (await currentWeekSource(c)) ||
      Object.values(plans).some((p) => p && p.source_key !== key)
    )
      throw new HttpError(409, "飞书来源与当前计划不一致，请刷新后核对");
    const calendar = await readWeekCalendar(c, key);
    if (!calendar.rules.length) throw new HttpError(409, "请先保存统计周规则");
    if ("jobId" in input) {
      const update = await retryWeekUpdate(c, input.jobId, key, actor);
      if (update) return update;
    }
    const now = new Date();
    let unbound;
    if ("task" in input) {
      const name = input.task === "daily" ? "daily" : "weekly";
      if (!plans[name]) {
        unbound = state(plans);
        const id = await approvedConfig(
          c,
          key,
          "configId" in input ? input.configId : undefined,
        );
        const {
          rows: [plan],
        } = await c.query<Schedule>(
          "INSERT INTO sync_schedule(purpose,source_key,config_id) VALUES($1,$2,$3) RETURNING *",
          [name === "daily" ? "daily" : "friday", key, id],
        );
        plans[name] = plan;
      }
    }
    await advanceSlots(c, calendar, plans, now);
    await expireSlots(c, now, "daily");
    await expireSlots(c, now, "friday");
    if ("enabled" in input) {
      const before = unbound ?? state(plans);
      await saveSettings(c, plans, input, calendar, now);
      const after = state(plans);
      if (!isDeepStrictEqual(before, after))
        await recordWeekAudit(
          c,
          actor,
          { sourceKey: key, action: "task-settings", before, after },
          now,
        );
      return after;
    }
    const change = await requestTask(c, plans, calendar, now, input);
    await recordWeekAudit(
      c,
      actor,
      { sourceKey: key, action: "task-" + operation, ...change },
      now,
    );
    return change.after;
  });
}
