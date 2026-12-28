import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import { z } from "zod";
import { HttpError } from "./auth";
import { transaction } from "./db";
import { readFridayEvidence } from "./friday-reports";
import {
  editableFocus,
  focusChanges,
  focusKeys,
  manualItems,
  meetingColumns,
  missingFocus,
} from "./meeting-focus";
import { latestReportedProgress } from "./reports";
import { readReportPage } from "./report-page";
import { digest, signReportPreview } from "./security";
import { draftRunSchema, type StoredReport as Report } from "./types";
import {
  manualChanges,
  rememberChanges,
  retainFocus,
} from "./week-update-content";
import {
  lockReportEvidence,
  lockReview,
  recordWeekPublication,
  weekReview,
} from "./week-publications";

const text = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .refine((value) => !value.includes("\0"));
const entry = z.strictObject({
  krId: z.string().min(1),
  summary: text.optional(),
  signals: z
    .strictObject({
      delay: text.optional(),
      resources: text.optional(),
      conflict: text.optional(),
      risk: text.optional(),
    })
    .optional(),
});
const focus = z.strictObject({
  risks: z.array(text).max(40).optional(),
  resources: z.array(text).max(40).optional(),
  changes: z.array(text).max(40).optional(),
});
const preview = z.strictObject({
  baseId: z.uuid(),
  previewToken: z.string().min(1),
});
const revision = preview.extend({
  entries: z.array(entry).optional(),
  meetingFocus: focus.optional(),
});
const confirmation = preview.extend({ confirmed: z.literal(true) });

function revise(original: Report, input: z.infer<typeof revision>) {
  const data = structuredClone(original);
  const entries = new Map(
    data.entries.map(({ analysis }) => [analysis.krId, analysis]),
  );
  const modified = [];
  for (const { krId, summary, signals } of input.entries ?? []) {
    const analysis = entries.get(krId);
    if (!analysis)
      throw new HttpError(400, "只能修改本版已分析的 KR，每项只能提交一次");
    entries.delete(krId);
    const before = { summary: analysis.summary, signals: analysis.signals };
    const after = {
      summary: summary ?? analysis.summary,
      signals: { ...analysis.signals, ...signals },
    };
    if (!isDeepStrictEqual(before, after)) {
      Object.assign(analysis, after);
      modified.push({ krId, before, after });
    }
  }
  for (const key of meetingColumns) {
    const edits = input.meetingFocus?.[key];
    if (!edits) continue;
    if (data.run.ruleNumber && data.stats === null && data.meetingFocus) {
      data.meetingFocus[key] = manualItems(edits);
      continue;
    }
    const rows = data.meetingFocus?.[key] ?? [];
    if (rows.length !== edits.length)
      throw new HttpError(400, "不能新增或删除会议重点");
    rows.forEach((row, i) => {
      if (row.text === edits[i]) return;
      if (
        row.manual
          ? !data.run.contentSnapshotId
          : !row.krIds.length || !row.evidenceIds.length
      )
        throw new HttpError(400, "只能修改有证据的 AI 会议重点");
      row.text = edits[i];
    });
  }
  const changes: Record<string, unknown> = focusChanges(original, data);
  if (Object.keys(changes).length)
    data.focus = [
      ...new Set(data.gaps?.map((g) => "数据不足，" + g.reason)),
      ...focusKeys.flatMap((key) =>
        data.meetingFocus![key].map((row) => row.text),
      ),
    ];
  if (modified.length) changes.entries = modified;
  if (!Object.keys(changes).length) return null;
  data.editedAt = new Date().toISOString();
  data.sourceReportId = input.baseId;
  return { data, changes };
}

type Review = {
  id: string;
  job_id: string | null;
  snapshot_id: string | null;
  week_version_id: string | null;
  created_at: Date;
  data: Report;
  original_report_id: string;
  latest_report_id: string;
  revision_number: number;
  published: boolean;
  was_published: boolean;
  review_status:
    "pending" | "current" | "history" | "superseded" | "unavailable";
  report_epoch: string;
  original_job_id: string | null;
};
function stale(): never {
  throw new HttpError(
    409,
    "报告或发布状态已更新，请保留输入并重新预览最新版本",
  );
}

async function readReview(
  c: PoolClient,
  id: string,
  adminId: string,
  writing = false,
) {
  const [state] = (
    await c.query<Omit<Review, "data"> & { week_source: string | null }>(
      `SELECT r.id,r.job_id,r.snapshot_id,r.week_version_id,r.created_at,v.original_report_id,v.latest_report_id,v.revision_number,v.published,
        v.was_published,v.review_status,a.report_epoch,base.job_id AS original_job_id,v.week_source
     FROM reports r JOIN report_review_state v ON v.id=r.id
     JOIN reports base ON base.id=v.original_report_id CROSS JOIN app_state a WHERE r.id=$1`,
      [id],
    )
  ).rows;
  if (writing && state?.review_status === "superseded") stale();
  const report = await readReportPage(c, id, "preview");
  if (!state || !report) throw new HttpError(404, "报告不存在");
  const { week_source, ...fields } = state;
  const context = week_source
    ? await weekReview(
        c,
        week_source,
        state.week_version_id,
        state.original_report_id,
      )
    : null;
  const week = context?.state;
  const row = { ...fields, data: report.data };
  if (week) {
    // A weekly proof depends only on this period and, if publication would
    // move it, the weekly pointer. Unrelated releases must not invalidate it.
    row.report_epoch = week.latest ? "week:" + week.baseVersion : "history";
    if (!week.writable && row.review_status === "pending")
      row.review_status = "unavailable";
  }
  const eligible =
    (!row.data.run?.ruleNumber || !!week) &&
    (!week || week.writable) &&
    row.latest_report_id === row.id &&
    row.review_status !== "unavailable" &&
    row.review_status !== "superseded" &&
    row.snapshot_id &&
    row.data.run &&
    Array.isArray(row.data.entries);
  const previewToken = eligible
    ? signReportPreview(JSON.stringify([adminId, row]))
    : null;
  return {
    row,
    previewToken,
    page: report.page,
    week,
    checkCutoff: context?.checkCutoff,
  };
}

export function reviewReport(id: string, adminId: string) {
  return transaction(async (c) => {
    await c.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const { row, previewToken, page, week } = await readReview(c, id, adminId);
    const update =
      week && row.data.run.contentSnapshotId
        ? (
            await c.query(
              `SELECT job_id AS "jobId",base_report_id AS "baseId",report_id AS "reportId",snapshot_id AS "snapshotId",
        changed_ids AS "changedKrIds",suggestions FROM okr_week_updates
        WHERE snapshot_id=$1 AND week_version_id=$2 AND report_id IS NOT NULL`,
              [row.data.run.contentSnapshotId, row.week_version_id],
            )
          ).rows[0]
        : null;
    const history = (
      await c.query(
        `SELECT e.revision_number,e.before_report_id,e.after_report_id,e.changes,e.admin_id,
          a.username,e.created_at
       FROM report_focus_edits e JOIN admins a ON a.id=e.admin_id
       WHERE e.original_report_id=$1 ORDER BY e.revision_number`,
        [row.original_report_id],
      )
    ).rows;
    return {
      id: row.id,
      job_id: row.job_id,
      snapshot_id: row.snapshot_id,
      week_version_id: row.week_version_id,
      created_at: row.created_at,
      data: row.data,
      page,
      meetingFocus: editableFocus(row.data),
      published: row.published,
      was_published: row.was_published,
      review: {
        originalId: row.original_report_id,
        latestId: row.latest_report_id,
        revision: row.revision_number,
        status: row.review_status,
        ...(week && { week: { ...week, writable: !!previewToken } }),
        ...(update && { update }),
        previewToken,
        history,
      },
    };
  });
}

function verifyReferences(data: Report) {
  const hits = new Map<string, Set<string>>();
  for (const { node, logs, analysis, reportedProgress } of data.entries) {
    const ids = new Set(
      logs
        .filter((log) => !data.run.ruleNumber || log.body.trim())
        .map((log) => log.recordId),
    );
    if (
      analysis?.krId !== node.id ||
      !Array.isArray(analysis.evidenceIds) ||
      (ids.size > 0 ? !analysis.evidenceIds.length : !data.run.ruleNumber) ||
      !analysis.evidenceIds.every((id) => ids.has(id)) ||
      reportedProgress !== latestReportedProgress(logs)
    )
      stale();
    hits.set(node.id, ids);
  }
  const meeting = editableFocus(data);
  for (const { krIds, evidenceIds, manual } of [
    ...meeting.risks,
    ...meeting.resources,
    ...meeting.changes,
  ]) {
    if (
      manual &&
      data.run.ruleNumber &&
      (data.stats === null ||
        data.run.previousReportId ||
        data.run.contentSnapshotId) &&
      krIds?.length === 0 &&
      evidenceIds?.length === 0
    )
      continue;
    if (
      !krIds?.length ||
      !evidenceIds?.length ||
      !krIds.every((kr) => evidenceIds.some((id) => hits.get(kr)?.has(id))) ||
      !evidenceIds.every((id) => krIds.some((kr) => hits.get(kr)?.has(id)))
    )
      stale();
  }
}

async function verifySource(c: PoolClient, row: Review) {
  const { data, original_job_id: jobId, week_version_id: weekId } = row;
  // Bind each write to the immutable source, including an update requested
  // from a published revision.
  const [original] = (
    await c.query("SELECT data FROM reports WHERE id=$1", [row.id])
  ).rows;
  if (!isDeepStrictEqual(data, original.data)) stale();
  if (
    !row.snapshot_id ||
    data.snapshotId !== row.snapshot_id ||
    data.run.snapshotId !== row.snapshot_id ||
    (data.run.weekVersionId ?? null) !== weekId
  )
    stale();
  if (!jobId) {
    // Legacy immediate focus edits did not own a job. Require a proven release.
    if (
      weekId ||
      !(
        await c.query(
          "SELECT id FROM published_reports WHERE id=$1 AND snapshot_id=$2",
          [row.original_report_id, row.snapshot_id],
        )
      ).rowCount
    )
      stale();
    return;
  }
  const [job] = (
    await c.query(
      `SELECT input FROM jobs WHERE id=$1 AND kind='report' AND status='succeeded'
       AND output->>'reportId'=$2 FOR SHARE`,
      [jobId, row.original_report_id],
    )
  ).rows;
  if (!job) stale();
  verifyReferences(data);
  if (!weekId) {
    const parsed = draftRunSchema.safeParse(job.input);
    if (
      !parsed.success ||
      job.input.weekVersionId ||
      !isDeepStrictEqual(parsed.data, data.run)
    )
      stale();
    return;
  }
  const { snapshot, run } = await readFridayEvidence(c, jobId, job.input).catch(
    (error) => {
      if (error instanceof Error && /周报|周版本|周统计/.test(error.message))
        stale();
      throw error;
    },
  );
  const { contentSnapshotId, ...originalRun } = data.run;
  if (
    !isDeepStrictEqual(run, originalRun) ||
    (contentSnapshotId && !data.run.ruleNumber)
  )
    stale();
  if (
    data.run.ruleNumber &&
    (data.workflowVersion !== run.instructionVersion ||
      data.instructionVersion !== run.instructionVersion ||
      data.source !== snapshot.source ||
      data.extractedAt !== snapshot.extractedAt)
  )
    stale();
  if (snapshot.weeklyStats === null) {
    if (
      data.stats !== null ||
      !isDeepStrictEqual(data.gaps, snapshot.gaps) ||
      data.entries.length ||
      data.missing.length ||
      data.owners.length ||
      data.meetingFocus?.missing.length !== 0
    )
      stale();
    return;
  }
  if (snapshot.priorFocus && !contentSnapshotId)
    for (const key of meetingColumns)
      if (
        !isDeepStrictEqual(
          data.meetingFocus?.[key].filter((item) => item.manual),
          snapshot.priorFocus[key],
        )
      )
        stale();
  const { stats, owners, missing, filled, grouped } = snapshot.weeklyStats;
  const expected = filled.map((node) => ({ node, logs: grouped.get(node.id) }));
  if (
    !isDeepStrictEqual(stats, data.stats) ||
    !isDeepStrictEqual(owners, data.owners) ||
    !isDeepStrictEqual(missing, data.missing) ||
    !isDeepStrictEqual(missingFocus(missing), data.meetingFocus?.missing) ||
    (!contentSnapshotId &&
      !isDeepStrictEqual(
        JSON.parse(JSON.stringify(expected)),
        data.entries.map(({ node, logs }) => ({ node, logs })),
      ))
  )
    stale();
}

// A published revision must descend from the generated draft without a
// skipped, foreign or reordered edit. Reapply only the audited text changes.
async function verifyRevisions(c: PoolClient, row: Review) {
  const manual = manualChanges();
  if (!row.revision_number) {
    if (
      row.id !== row.original_report_id ||
      row.data.sourceReportId ||
      row.data.run.contentSnapshotId
    )
      stale();
    return manual;
  }
  const [root] = (
    await c.query(
      "SELECT data FROM reports WHERE id=$1 AND week_version_id=$2 AND snapshot_id=$3 FOR SHARE",
      [row.original_report_id, row.week_version_id, row.snapshot_id],
    )
  ).rows;
  if (!root || root.data.sourceReportId || root.data.run.contentSnapshotId)
    stale();
  const { rows: edits } = await c.query(
    `SELECT e.before_report_id,e.after_report_id,e.revision_number,e.changes,
         r.data->>'editedAt' AS edited_at,r.data->>'sourceReportId' AS source_id,
         u.job_id AS update_id, u.snapshot_id AS content_id, u.changed_ids,
         CASE WHEN u.base_report_id=e.before_report_id AND u.admin_id=e.admin_id
            AND j.status='succeeded' AND j.output->>'reportId'=r.id::text
            AND j.output->>'snapshotId'=u.snapshot_id::text AND j.input->>'snapshotId'=u.snapshot_id::text
            AND j.input->>'weekVersionId'=u.week_version_id::text AND j.input->>'baseId'=e.before_report_id::text
            AND u.report_hash=sha256(convert_to(r.data::text,'UTF8')) THEN r.data END AS updated
       FROM report_focus_edits e JOIN reports r ON r.id=e.after_report_id
       LEFT JOIN okr_week_updates u ON u.report_id=r.id AND u.week_version_id=r.week_version_id
       LEFT JOIN jobs j ON j.id=u.job_id
       WHERE e.original_report_id=$1 AND r.week_version_id=$2 AND r.snapshot_id=$3 AND r.job_id IS NULL
       ORDER BY e.revision_number FOR SHARE OF e,r`,
    [row.original_report_id, row.week_version_id, row.snapshot_id],
  );
  let data: Report = root.data;
  let id = row.original_report_id;
  if (edits.length !== row.revision_number) stale();
  for (const [index, edit] of edits.entries()) {
    if (
      edit.before_report_id !== id ||
      edit.source_id !== id ||
      edit.revision_number !== index + 1 ||
      !edit.edited_at
    )
      stale();
    const changes = edit.changes;
    // Reuse only a committed Worker result bound to this exact predecessor.
    // Its source and text were sealed together before the revision became visible.
    if (edit.update_id || changes.update) {
      if (
        !edit.updated ||
        edit.updated.run.contentSnapshotId !== edit.content_id ||
        !isDeepStrictEqual(changes, {
          update: {
            jobId: edit.update_id,
            snapshotId: edit.content_id,
            changedKrIds: edit.changed_ids,
          },
        })
      )
        stale();
      retainFocus(manual, data.meetingFocus!, new Set(edit.changed_ids));
      data = edit.updated;
      id = edit.after_report_id;
      continue;
    }
    if (changes.entries && !Array.isArray(changes.entries)) stale();
    const parsed = revision.safeParse({
      baseId: id,
      previewToken: "audit",
      entries: changes.entries?.map((e: { krId: string; after: object }) => ({
        krId: e?.krId,
        ...e?.after,
      })),
      meetingFocus: Object.fromEntries(
        meetingColumns.map((k) => [k, changes[k]?.after]),
      ),
    });
    if (!parsed.success) stale();
    const applied = revise(data, parsed.data);
    if (!applied || !isDeepStrictEqual(applied.changes, changes)) stale();
    rememberChanges(manual, data, applied.data);
    data = applied.data;
    data.editedAt = edit.edited_at;
    id = edit.after_report_id;
  }
  if (id !== row.id || !isDeepStrictEqual(data, row.data)) stale();
  return manual;
}

export async function weekUpdateBase(
  c: PoolClient,
  id: string,
  adminId: string,
  previewHash: string,
) {
  await lockReportEvidence(c, id);
  const { row, week, previewToken, checkCutoff } = await readReview(
    c,
    id,
    adminId,
    true,
  );
  if (
    !week?.latest ||
    !week.weekVersionId ||
    !row.data.run.ruleNumber ||
    !previewToken ||
    digest(previewToken) !== previewHash
  )
    stale();
  await verifySource(c, row);
  const manual = await verifyRevisions(c, row);
  return { row, week, manual, checkCutoff: checkCutoff! };
}

export async function insertRevision(
  c: PoolClient,
  row: Review,
  adminId: string,
  data: Report,
  changes: object,
) {
  const [created] = (
    await c.query(
      `INSERT INTO reports(id,snapshot_id,week_version_id,data) VALUES($1,$2,$3,$4) RETURNING id,created_at`,
      [randomUUID(), row.snapshot_id, row.week_version_id, data],
    )
  ).rows;
  await c.query(
    `INSERT INTO report_focus_edits(id,original_report_id,revision_number,before_report_id,after_report_id,admin_id,changes,created_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp())`,
    [
      randomUUID(),
      row.original_report_id,
      row.revision_number + 1,
      row.id,
      created.id,
      adminId,
      changes,
    ],
  );
  return created;
}

export function updateReport(
  action: string,
  id: string,
  body: unknown,
  adminId: string,
  sessionHash: string,
) {
  if (
    !preview.loose().safeParse(body).success ||
    (action === "publish" && !(body as { confirmed?: boolean }).confirmed)
  )
    throw new HttpError(409, "请先预览确切版本，保存后须另行确认复核并发布");
  const input =
    action === "publish"
      ? confirmation.parse(body)
      : action === "focus"
        ? preview.extend({ meetingFocus: focus }).parse(body)
        : revision.parse(body);
  if (input.baseId !== id) stale();
  return transaction(async (c) => {
    const actor = await lockReview(c, adminId, sessionHash);
    await lockReportEvidence(c, id);
    const { row, previewToken, week, checkCutoff } = await readReview(
      c,
      id,
      adminId,
      true,
    );
    if (
      "confirmed" in input &&
      (week ? week.reportId === id && row.was_published : row.published) &&
      row.latest_report_id === row.id
    ) {
      const duplicate = await c.query(
        `SELECT p.id FROM publications p WHERE p.report_id=$1 AND reviewer_id=$2 AND preview_hash=$3
          AND (publication_order=$4 OR EXISTS(
            SELECT FROM okr_week_audit a WHERE a.source_key=$5 AND a.action='publish'
            AND a.after_value->>'reportId'=p.report_id::text AND (
              a.after_value->>'baseVersion'=a.before_value->>'baseVersion'
              OR a.after_value->>'baseVersion'=$6)))`,
        [
          id,
          adminId,
          digest(input.previewToken),
          week ? null : row.report_epoch,
          week?.sourceKey,
          week?.baseVersion,
        ],
      );
      if (duplicate.rowCount) return { ok: true, id };
    }
    if (previewToken !== input.previewToken) stale();
    await verifySource(c, row);
    if (week) await verifyRevisions(c, row);
    if ("confirmed" in input) {
      if (row.review_status !== "pending") stale();
      await c.query(
        `INSERT INTO publications(id,report_id,admin_id,reviewer_id,created_at,reviewed_at,week_version_id,publication_order,preview_hash)
         SELECT $1,$2,$3,$3,$5,$5,$4,
           greatest(report_epoch,(SELECT max(publication_order) FROM publications))+1,$6 FROM app_state WHERE id=1`,
        [
          randomUUID(),
          id,
          adminId,
          row.week_version_id,
          new Date(),
          digest(previewToken),
        ],
      );
      if (week) {
        await recordWeekPublication(c, actor, week, id);
        checkCutoff?.();
        return { ok: true, id };
      }
      const updated = await c.query(
        "UPDATE app_state SET report_id=$1 WHERE id=1 AND report_id IS DISTINCT FROM $1",
        [id],
      );
      if (!updated.rowCount) stale();
      return { ok: true, id };
    }
    if (!week && action === "focus" && row.review_status === "history") stale();
    const result = revise(row.data, input);
    if (!result)
      return { id, data: row.data, published: row.published, unchanged: true };
    const { data, changes } = result;
    const created = await insertRevision(c, row, adminId, data, changes);
    checkCutoff?.();
    return {
      ...created,
      data,
      snapshot_id: row.snapshot_id,
      week_version_id: row.week_version_id,
      run: data.run,
      stats: data.stats,
      model: data.model,
      published: false,
      edited_at: data.editedAt,
      source_report_id: id,
    };
  });
}
