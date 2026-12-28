import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import { z } from "zod";
import { type Account, HttpError } from "./auth";
import { query, transaction } from "./db";
import { checkedInstruction } from "./instruction-config";
import {
  manualItems,
  meetingColumns,
  type MeetingFocus,
} from "./meeting-focus";
import { fridayRuleVersion } from "./okr-coverage";
import { readPeriodEvidence, readReportEvidence } from "./report-evidence";
import { fridayPeriod } from "./schedule-time";
import { modelSchema, systemInstructionSchema } from "./types";
import { recordWeekAudit } from "./week-audit";
import { currentWeekSource } from "./week-calendar";

const settings = z.strictObject({ modelId: z.uuid(), workflowId: z.uuid() });
const modelConfig = modelSchema.extend({ encryptedKey: z.string().min(1) });
export async function fridayConfigurations(
  c: PoolClient,
  modelId: string,
  workflowId: string,
) {
  const [row] = (
    await c.query(
      `SELECT m.data AS model,w.data AS instruction
     FROM (SELECT 1) t
     LEFT JOIN configurations m ON m.id=$1 AND m.kind='model'
     LEFT JOIN configurations w ON w.id=$2 AND w.kind='workflow'`,
      [modelId, workflowId],
    )
  ).rows;
  const model = modelConfig.safeParse(row.model);
  if (!model.success || !/^https?:\/\//i.test(model.data.baseUrl))
    throw new HttpError(400, "周报模型版本无效，请核对已保存的模型配置");
  const instruction = systemInstructionSchema.safeParse(row.instruction);
  if (!instruction.success)
    throw new HttpError(400, "周报系统指令版本无效，请核对已保存的系统指令");
  return {
    model: model.data,
    instruction: checkedInstruction(instruction.data),
  };
}

export async function saveFridayReportSettings(
  body: unknown,
  actor?: Pick<Account, "id" | "username">,
) {
  const { modelId, workflowId } = settings.parse(body);
  await transaction(async (c) => {
    await fridayConfigurations(c, modelId, workflowId);
    if (actor) {
      await c.query("SELECT id FROM app_state WHERE id=1 FOR UPDATE");
      const sourceKey = await currentWeekSource(c);
      if (
        sourceKey &&
        (
          await c.query(
            "SELECT FROM okr_week_rules WHERE source_key=$1 LIMIT 1",
            [sourceKey],
          )
        ).rowCount
      ) {
        const [before] = (
          await c.query(
            'SELECT model_id AS "modelId",workflow_id AS "workflowId" FROM friday_report_settings',
          )
        ).rows;
        if (before?.modelId !== modelId || before?.workflowId !== workflowId)
          await recordWeekAudit(c, actor, {
            sourceKey,
            action: "task-model",
            before: before ?? null,
            after: { modelId, workflowId },
          });
      }
    }
    await c.query(
      `INSERT INTO friday_report_settings(model_id,workflow_id) VALUES($1,$2)
       ON CONFLICT(id) DO UPDATE SET model_id=$1,workflow_id=$2`,
      [modelId, workflowId],
    );
  });
}

// D06 corrections preserve the original source, cutoff, roster, status scope and rule.
const versions = `FROM sync_runs r
 JOIN okr_week_versions base ON base.id=r.week_version_id AND base.kind IN ('regular','delayed')
 JOIN okr_week_versions v ON v.due_snapshot_id=r.snapshot_id AND v.source_key=base.source_key
   AND v.period_end=base.period_end AND v.rule_version=base.rule_version AND v.statuses=base.statuses
   AND (v.id=base.id OR v.kind='correction')`;

export async function readFridayReports(runs: { id: string }[]) {
  const [reportSettings] = await query(
    `SELECT m.id AS "modelId",m.name AS "modelName",m.version AS "modelVersion",
        w.id AS "workflowId",w.version AS "instructionVersion"
     FROM friday_report_settings s JOIN configurations m ON m.id=s.model_id
     JOIN configurations w ON w.id=s.workflow_id`,
  );
  const drafts = await query(
    `SELECT r.id AS run_id,v.id AS week_version_id,v.kind,v.stats,v.created_at,
       d.job_id,j.status,j.stage,j.error,j.output->>'reportId' AS report_id,
       m.version AS model_version,w.version AS instruction_version
     ${versions}
     LEFT JOIN friday_drafts d ON d.week_version_id=v.id
     LEFT JOIN jobs j ON j.id=d.job_id
     LEFT JOIN configurations m ON m.id=d.model_id
     LEFT JOIN configurations w ON w.id=d.workflow_id
     WHERE r.id=ANY($1::uuid[]) ORDER BY v.created_at,v.id`,
    [runs.map((r) => r.id)],
  );
  return {
    reportSettings: reportSettings ?? null,
    runs: runs.map((r) => ({
      ...r,
      drafts: drafts.filter((d) => d.run_id === r.id),
    })),
  };
}

export async function retryReport(c: PoolClient, id: string, weekly = false) {
  const [job] = (
    await c.query(
      `UPDATE jobs SET status='queued',stage=CASE WHEN input @> '{"syncBefore":true}' AND NOT (input ? 'snapshotId')
       THEN '等待重新同步' ELSE '等待继续生成' END,error=NULL,finished_at=NULL,started_at=NULL,heartbeat_at=NULL
     WHERE id=$1 AND kind='report' AND status IN ('failed','interrupted')
       AND ($2::boolean OR NOT EXISTS(SELECT FROM okr_week_updates WHERE job_id=$1))
       AND NOT EXISTS(SELECT 1 FROM reports WHERE job_id=$1)
       AND NOT EXISTS(SELECT 1 FROM friday_drafts d JOIN reports r USING(week_version_id) WHERE d.job_id=$1)
       AND NOT EXISTS(SELECT 1 FROM friday_drafts d JOIN sync_runs r ON r.id=d.sync_run_id
         WHERE d.job_id=$1 AND (d.superseded OR (NOT $2::boolean AND EXISTS (
           SELECT FROM okr_week_rules WHERE source_key=r.source_key))))
     RETURNING *`,
      [id, weekly],
    )
  ).rows;
  if (!job)
    throw new HttpError(
      409,
      "该任务无法重试，可能已在执行或已生成报告，请刷新列表",
    );
  return job;
}

const binding = `SELECT d.job_id,d.week_version_id AS "weekVersionId",d.sync_run_id AS "syncRunId",
   d.snapshot_id AS "snapshotId",v.log_snapshot_id AS "logSnapshotId",v.statuses,v.kind AS "weekKind",
   v.source_key AS "sourceKey",v.rule_version AS "ruleVersion",v.period_end AS "scheduledAt",
   v.rule_number AS "ruleNumber",v.capture_snapshot_id AS "captureSnapshotId",d.previous_report_id AS "previousReportId",
   to_char(v.period_start AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD"T"HH24:MI:SS"+08:00"') AS start,
   to_char(v.period_end AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD"T"HH24:MI:SS"+08:00"') AS "end",
   m.id AS "modelId",w.id AS "workflowId",m.version AS "modelVersion",w.version AS "instructionVersion",
   to_char(v.period_end AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS cutoff
 FROM friday_drafts d JOIN okr_week_versions v ON v.id=d.week_version_id
 JOIN sync_runs r ON r.id=d.sync_run_id
 JOIN sync_schedule plan ON plan.purpose=r.purpose
 LEFT JOIN jobs capture ON capture.id=r.job_id
 LEFT JOIN friday_report_settings s ON s.id=1
 LEFT JOIN configurations m ON m.id=coalesce(d.model_id,s.model_id)
 LEFT JOIN configurations w ON w.id=coalesce(d.workflow_id,s.workflow_id)`;

type Binding = {
  ruleNumber: number | null;
  captureSnapshotId: string | null;
  previousReportId: string | null;
  start: string;
  end: string;
  job_id: string | null;
  syncRunId: string;
  weekVersionId: string;
  snapshotId: string;
  logSnapshotId: string | null;
  statuses: string[] | "all";
  sourceKey: string;
  ruleVersion: string;
  weekKind: string;
  scheduledAt: Date;
  modelId: string;
  workflowId: string;
  modelVersion: number;
  instructionVersion: number;
  cutoff: string;
};

function parameters({
  job_id,
  cutoff,
  scheduledAt,
  ruleNumber,
  captureSnapshotId,
  previousReportId,
  start,
  end,
  ...row
}: Binding) {
  const durationMinutes = (Date.parse(end) - Date.parse(start)) / 60000;
  return {
    ...row,
    scheduledAt: scheduledAt.toISOString(),
    ...(ruleNumber
      ? {
          ruleNumber,
          captureSnapshotId,
          previousReportId,
          start,
          end,
          durationMinutes,
          transition: durationMinutes !== 7 * 24 * 60,
          cutoffDate: cutoff,
          bounds: "[)" as const,
        }
      : fridayPeriod(cutoff)),
  };
}

const eligible = `NOT d.superseded AND (v.rule_number IS NULL OR (
  r.week_version_id=v.id AND capture.status='succeeded' AND NOT r.retry_requested
  AND NOT EXISTS(SELECT FROM publications WHERE week_version_id=v.id)))`;

export async function enqueueFridayReport(
  c: PoolClient,
  runId?: string,
  versionId?: string,
) {
  const [row] = (
    await c.query<Binding>(
      `${binding}
     WHERE ${versionId ? "d.sync_run_id=$1 AND d.week_version_id=$2" : "d.job_id IS NULL AND m.id IS NOT NULL AND plan.ai_enabled"}
       AND ${eligible}
       AND NOT EXISTS(SELECT 1 FROM reports r WHERE r.week_version_id=d.week_version_id)
     ORDER BY v.period_end LIMIT 1 FOR UPDATE OF d SKIP LOCKED`,
      versionId ? [runId, versionId] : [],
    )
  ).rows;
  if (!row) return null;
  if (row.job_id) return (await retryReport(c, row.job_id, true)).id as string;
  if (!row.modelId || !row.workflowId)
    throw new HttpError(409, "请先绑定周报模型和系统指令");
  const id = randomUUID();
  await c.query(
    "INSERT INTO jobs(id,kind,status,input) VALUES($1,'report','queued',$2)",
    [id, parameters(row)],
  );
  await c.query(
    "UPDATE friday_drafts SET job_id=$2,model_id=$3,workflow_id=$4 WHERE week_version_id=$1",
    [row.weekVersionId, id, row.modelId, row.workflowId],
  );
  return id;
}

export function dispatchFridayReport() {
  return transaction(async (c) => {
    await c.query("SELECT id FROM app_state WHERE id=1 FOR UPDATE");
    const [interrupted] = (
      await c.query(
        `SELECT j.id FROM jobs j JOIN friday_drafts d ON d.job_id=j.id
       JOIN okr_week_versions v ON v.id=d.week_version_id
       JOIN sync_runs r ON r.id=d.sync_run_id JOIN sync_schedule plan ON plan.purpose=r.purpose
       LEFT JOIN jobs capture ON capture.id=r.job_id
       WHERE j.kind='report' AND j.status='interrupted' AND j.input ? 'weekVersionId'
         AND ${eligible} AND plan.ai_enabled
         AND NOT EXISTS(SELECT 1 FROM reports r WHERE r.week_version_id=d.week_version_id)
       ORDER BY j.created_at LIMIT 1 FOR UPDATE OF j SKIP LOCKED`,
      )
    ).rows;
    return interrupted
      ? ((await retryReport(c, interrupted.id, true)).id as string)
      : enqueueFridayReport(c);
  });
}

export async function requestFridayReport(runId: string, body: unknown) {
  const { weekVersionId } = z
    .strictObject({ weekVersionId: z.uuid() })
    .parse(body);
  return transaction(async (c) => {
    await c.query("SELECT id FROM app_state WHERE id=1 FOR UPDATE");
    if (
      (
        await c.query(
          `SELECT FROM sync_runs r JOIN okr_week_rules w USING(source_key)
      WHERE r.id=$1 LIMIT 1`,
          [runId],
        )
      ).rowCount
    )
      throw new HttpError(409, "请在统计周任务管理中操作");
    await c.query(
      `INSERT INTO friday_drafts(week_version_id,sync_run_id,snapshot_id)
       SELECT v.id,r.id,r.snapshot_id ${versions}
       WHERE r.id=$1 AND v.id=$2 AND v.kind='correction'
       ON CONFLICT DO NOTHING`,
      [runId, weekVersionId],
    );
    const id = await enqueueFridayReport(c, runId, weekVersionId);
    if (!id)
      throw new HttpError(
        409,
        "该期缺少有效证据、版本不匹配或已有草稿，请刷新记录",
      );
    return id;
  });
}

// Replay only audited manual text. Never copy a gap's roster, statistics,
// source logs or inferred analysis into the replacement.
async function previousFocus(c: PoolClient, row: Binding) {
  if (!row.previousReportId) return;
  const mismatch = new Error("周报补证与原稿修订记录不一致");
  const [old] = (
    await c.query(
      `SELECT root.id,v.id AS week_id,latest.data->'meetingFocus' AS focus
      FROM friday_drafts d JOIN okr_week_versions v ON v.id=d.week_version_id
      JOIN reports root ON root.job_id=d.job_id AND root.week_version_id=v.id
      JOIN report_revision_state s ON s.id=root.id
      JOIN reports latest ON latest.id=s.latest_report_id AND latest.week_version_id=v.id
      JOIN report_review_state review ON review.id=latest.id AND review.original_report_id=root.id
      WHERE d.superseded AND d.sync_run_id=$1 AND v.kind='gap' AND v.source_key=$2
        AND v.period_start=$3 AND v.period_end=$4 AND v.rule_version=$5
        AND latest.id=$6 AND review.review_status='superseded'
        AND d.model_id=$7 AND d.workflow_id=$8
        AND NOT EXISTS(SELECT FROM publications WHERE week_version_id=v.id)`,
      [
        row.syncRunId,
        row.sourceKey,
        row.start,
        row.end,
        row.ruleVersion,
        row.previousReportId,
        row.modelId,
        row.workflowId,
      ],
    )
  ).rows;
  if (!old) throw mismatch;
  const { rows: edits } = await c.query(
    `SELECT e.before_report_id,e.after_report_id,e.changes,r.week_version_id
       FROM report_focus_edits e JOIN reports r ON r.id=e.after_report_id
       WHERE e.original_report_id=$1 ORDER BY e.revision_number`,
    [old.id],
  );
  let prior = old.id;
  const manual: MeetingFocus = {
    missing: [],
    risks: [],
    resources: [],
    changes: [],
  };
  for (const edit of edits) {
    if (edit.before_report_id !== prior || edit.week_version_id !== old.week_id)
      throw mismatch;
    for (const key of meetingColumns) {
      const change = edit.changes[key];
      if (!change) continue;
      if (
        !isDeepStrictEqual(
          change.before,
          manual[key].map((item) => item.text),
        )
      )
        throw mismatch;
      const values = z
        .array(z.string().trim().min(1).max(2000))
        .max(40)
        .safeParse(change.after);
      if (!values.success) throw mismatch;
      manual[key] = manualItems(values.data);
    }
    prior = edit.after_report_id;
  }
  if (prior !== row.previousReportId || !isDeepStrictEqual(manual, old.focus))
    throw mismatch;
  return manual;
}

// Recheck the durable binding, not settings that an administrator can change.
export async function verifyDraftBinding(
  c: PoolClient,
  jobId: string,
  input: unknown,
) {
  const [row] = (
    await c.query<Binding>(
      `${binding}
       JOIN jobs j ON j.id=d.job_id AND j.kind='report'
       WHERE d.job_id=$1 AND NOT d.superseded AND j.input=$2
         AND (v.rule_number IS NULL OR (
           d.capture_snapshot_id=v.capture_snapshot_id AND r.snapshot_id=v.capture_snapshot_id
           AND r.week_version_id=v.id AND r.source_key=v.source_key AND r.rule_number=v.rule_number
           AND r.period_start=v.period_start AND r.scheduled_at=v.period_end AND NOT r.retry_requested
           AND capture.kind='sync' AND capture.status='succeeded'
           AND capture.input->>'syncRunId'=r.id::text AND capture.input->>'sourceKey'=r.source_key
           AND capture.output->>'snapshotId'=r.snapshot_id::text
           AND capture.output->>'weekVersionId'=v.id::text
           AND m.id=d.model_id AND m.kind='model' AND w.id=d.workflow_id AND w.kind='workflow'
           AND d.previous_report_id IS NOT DISTINCT FROM (
             SELECT s.latest_report_id FROM friday_drafts prior JOIN reports root ON root.job_id=prior.job_id
             JOIN report_revision_state s ON s.id=root.id
             WHERE prior.sync_run_id=d.sync_run_id AND prior.superseded)
         ))`,
      [jobId, input],
    )
  ).rows;
  if (
    !row ||
    (!row.ruleNumber && row.ruleVersion !== fridayRuleVersion) ||
    !isDeepStrictEqual(input, parameters(row))
  )
    throw new Error("周报任务与固定采集或配置版本不一致");
  return { row, priorFocus: await previousFocus(c, row) };
}

// Read only the bound graph metadata. Evidence and grouping come from the
// archived hits, including observations added by a correction.
export async function readFridayEvidence(
  c: PoolClient,
  jobId: string,
  input: unknown,
) {
  const { row, priorFocus } = await verifyDraftBinding(c, jobId, input);
  const snapshot = row.ruleNumber
    ? await readPeriodEvidence(c, row.weekVersionId)
    : (await readReportEvidence(c, row)).snapshot;
  if (!("weeklyStats" in snapshot) || !snapshot.source)
    throw new Error("周报缺少可核验的本期证据");
  return {
    snapshot: { ...snapshot, priorFocus },
    run: parameters(row),
    version: row.instructionVersion,
  };
}

export function loadFridayReport(jobId: string, input: unknown) {
  return transaction(async (c) => {
    const data = await readFridayEvidence(c, jobId, input);
    return {
      ...data,
      ...(await fridayConfigurations(c, data.run.modelId, data.run.workflowId)),
    };
  });
}
