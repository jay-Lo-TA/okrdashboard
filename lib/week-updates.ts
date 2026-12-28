import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import { z } from "zod";
import { type Account, HttpError } from "./auth";
import { transaction } from "./db";
import { fridayConfigurations, retryReport } from "./friday-reports";
import { insertRevision, weekUpdateBase } from "./report-review";
import { digest } from "./security";
import { recordWeekAudit } from "./week-audit";
import { readWeekCalendar } from "./week-calendar";
import { lockReview } from "./week-publications";
import { generateUpdate, updateContent } from "./week-update-content";

const request = z.strictObject({
  baseId: z.uuid(),
  previewToken: z.string().min(1).nullable(),
  requestId: z.uuid(),
});
type Binding = {
  baseId: string;
  sourceKey: string;
  weekVersionId: string;
  configId: string;
  modelId: string;
  workflowId: string;
  snapshotId: string | null;
};
function parameters({
  baseId,
  sourceKey,
  weekVersionId,
  configId,
  modelId,
  workflowId,
  snapshotId,
}: Binding) {
  return {
    weekUpdate: true,
    syncBefore: true,
    baseId,
    sourceKey,
    weekVersionId,
    configId,
    modelId,
    workflowId,
    ...(snapshotId && { snapshotId }),
  };
}
function stale(): never {
  throw new HttpError(409, "只能更新最近已截止统计期的最新周稿，请刷新后核对");
}

export function requestWeekUpdate(
  id: string,
  body: unknown,
  adminId: string,
  sessionHash: string,
) {
  const { baseId, previewToken, requestId: jobId } = request.parse(body);
  if (baseId !== id || !previewToken) stale();
  const hash = digest(previewToken);
  return transaction(async (c) => {
    const actor = await lockReview(c, adminId, sessionHash);
    const [prior] = (
      await c.query(
        `SELECT u.source_key,v.period_end FROM okr_week_updates u JOIN okr_week_versions v ON v.id=u.week_version_id
        WHERE u.job_id=$1 AND u.admin_id=$2 AND u.base_report_id=$3 AND u.preview_hash=$4`,
        [jobId, adminId, id, hash],
      )
    ).rows;
    if (prior) {
      const closed = (await readWeekCalendar(c, prior.source_key)).latestClosed(
        Date.now(),
      );
      if (!closed || Date.parse(closed.end) !== +prior.period_end) stale();
      return { jobId };
    }
    const { row, week, checkCutoff } = await weekUpdateBase(
      c,
      id,
      adminId,
      hash,
    );
    const { sourceKey, weekVersionId } = week;
    const [plan] = (
      await c.query(
        `SELECT config_id FROM sync_schedule WHERE purpose='friday' AND source_key=$1
       AND NOT EXISTS(SELECT FROM okr_week_updates u JOIN jobs j ON j.id=u.job_id
         WHERE u.week_version_id=$2 AND j.status IN ('queued','running'))`,
        [sourceKey, weekVersionId],
      )
    ).rows;
    if (!plan)
      throw new HttpError(409, "已有更新任务或飞书来源已变更，请刷新后核对");
    const input = parameters({
      baseId,
      sourceKey,
      weekVersionId: weekVersionId!,
      configId: plan.config_id,
      modelId: row.data.run.modelId,
      workflowId: row.data.run.workflowId,
      snapshotId: null,
    });
    if (
      !(
        await c.query(
          "INSERT INTO jobs(id,kind,status,input) VALUES($1,'report','queued',$2) ON CONFLICT DO NOTHING",
          [jobId, input],
        )
      ).rowCount
    )
      stale();
    await c.query(
      `INSERT INTO okr_week_updates(job_id,source_key,week_version_id,base_report_id,admin_id,preview_hash,config_id)
        VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [jobId, sourceKey, weekVersionId, id, adminId, hash, plan.config_id],
    );
    await recordWeekAudit(c, actor, {
      sourceKey,
      action: "task-update",
      before: { baseId, weekVersionId, reportId: week.reportId },
      after: { jobId, ...input },
    });
    checkCutoff();
    return { jobId };
  });
}

// The caller holds app_state. Recheck both the request and its preview after
// acquiring the source lock. No database lock is held while calling Feishu or AI.
export async function validateWeekUpdate(
  c: PoolClient,
  jobId: string,
  input: unknown,
) {
  const [binding] = (
    await c.query<Binding & { adminId: string; hash: string }>(
      `SELECT u.base_report_id AS "baseId",u.source_key AS "sourceKey",u.week_version_id AS "weekVersionId",
        u.config_id AS "configId",u.snapshot_id AS "snapshotId",u.admin_id AS "adminId",u.preview_hash AS hash,
        d.model_id AS "modelId",d.workflow_id AS "workflowId"
     FROM okr_week_updates u JOIN jobs j ON j.id=u.job_id
     JOIN admins a ON a.id=u.admin_id AND a.enabled AND a.role='admin' AND NOT a.must_change_password
     JOIN friday_drafts d ON d.week_version_id=u.week_version_id AND NOT d.superseded
     JOIN sync_schedule s ON s.purpose='friday' AND s.source_key=u.source_key AND s.config_id=u.config_id
     WHERE u.job_id=$1 AND j.input=$2 AND j.kind='report' AND u.report_id IS NULL
       AND NOT EXISTS(SELECT FROM okr_week_updates newer WHERE newer.week_version_id=u.week_version_id AND newer.attempt>u.attempt)
     FOR SHARE OF u,a`,
      [jobId, input],
    )
  ).rows;
  if (!binding || !isDeepStrictEqual(input, parameters(binding))) stale();
  const base = await weekUpdateBase(
    c,
    binding.baseId,
    binding.adminId,
    binding.hash,
  );
  if (
    base.week.weekVersionId !== binding.weekVersionId ||
    base.week.sourceKey !== binding.sourceKey
  )
    stale();
  return { ...base, binding };
}

export async function retryWeekUpdate(
  c: PoolClient,
  jobId: string,
  sourceKey: string,
  actor: Pick<Account, "id" | "username">,
) {
  const [job] = (
    await c.query(
      `SELECT j.input,j.status,j.error,j.started_at AS "startedAt",j.finished_at AS "finishedAt"
     FROM jobs j JOIN okr_week_updates u ON u.job_id=j.id WHERE j.id=$1 AND u.source_key=$2`,
      [jobId, sourceKey],
    )
  ).rows;
  if (!job) return null;
  const { checkCutoff, week } = await validateWeekUpdate(c, jobId, job.input);
  await retryReport(c, jobId, true);
  const after = { task: "update", jobId, weekVersionId: week.weekVersionId };
  await recordWeekAudit(c, actor, {
    sourceKey,
    action: "task-retry",
    before: { jobId, ...job },
    after,
  });
  checkCutoff();
  return after;
}

export function prepareWeekUpdate(jobId: string, input: unknown) {
  return transaction(async (c) => {
    await c.query("SELECT id FROM app_state WHERE id=1 FOR UPDATE");
    const { binding, row, manual, checkCutoff } = await validateWeekUpdate(
      c,
      jobId,
      input,
    );
    const { snapshotId, modelId, workflowId } = binding;
    const delta = snapshotId
      ? await updateContent(c, row.data, snapshotId)
      : null;
    const config = delta
      ? await fridayConfigurations(c, modelId, workflowId)
      : null;
    checkCutoff();
    return { base: row.data, baseId: row.id, manual, delta, config };
  });
}

export async function saveWeekUpdate(
  c: PoolClient,
  jobId: string,
  input: unknown,
  result: Awaited<ReturnType<typeof generateUpdate>> | null,
) {
  const { binding, row, checkCutoff } = await validateWeekUpdate(
    c,
    jobId,
    input,
  );
  const { snapshotId, adminId } = binding;
  if (!snapshotId) stale();
  let reportId = row.id;
  if (result) {
    const { data, suggestions, changedKrIds } = result;
    const update = { jobId, snapshotId, changedKrIds };
    const created = await insertRevision(c, row, adminId, data, { update });
    reportId = created.id;
    await c.query(
      `UPDATE okr_week_updates SET report_id=r.id,changed_ids=$3,suggestions=$4,
        report_hash=sha256(convert_to(r.data::text,'UTF8')) FROM reports r WHERE okr_week_updates.job_id=$1 AND r.id=$2`,
      [jobId, reportId, changedKrIds, suggestions],
    );
    await c.query(
      `INSERT INTO okr_week_update_hits(update_snapshot_id,kr_id,log_id,log_snapshot_id)
       SELECT $1,kr_id,log_id,log_snapshot_id FROM jsonb_to_recordset($2) AS t(kr_id text,log_id text,log_snapshot_id uuid)`,
      [
        snapshotId,
        JSON.stringify(
          data.entries.flatMap(({ node, logs }) =>
            logs.map((l) => ({
              kr_id: node.id,
              log_id: l.recordId,
              log_snapshot_id: l.snapshotId,
            })),
          ),
        ),
      ],
    );
  }
  return { output: { reportId, snapshotId, unchanged: !result }, checkCutoff };
}
