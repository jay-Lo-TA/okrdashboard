import type { PoolClient } from "pg";
import { z } from "zod";
import { type Account, HttpError } from "./auth";
import { transaction } from "./db";
import { recordWeekAudit } from "./week-audit";
import { currentWeekSource, readWeekCalendar } from "./week-calendar";

type Actor = Pick<Account, "id" | "username">;
type Pointer = { currentReportId: string | null; baseVersion: string };
const selectPointer = 'report_id AS "currentReportId",version AS "baseVersion"';
const selection = z.strictObject({
  sourceKey: z.string().regex(/^feishu:[0-9a-f]{64}$/),
  reportId: z.uuid(),
  baseVersion: z.string().regex(/^(0|[1-9]\d*)$/),
});

export async function lockReview(
  c: PoolClient,
  adminId: string,
  sessionHash: string,
) {
  // Read the session again after any concurrent administrator has committed.
  await c.query("SELECT id FROM app_state WHERE id=1 FOR UPDATE");
  const [actor] = (
    await c.query<Actor>(
      `SELECT a.id,a.username FROM admins a JOIN sessions s ON s.admin_id=a.id
       WHERE a.id=$1 AND a.role='admin' AND a.enabled AND NOT a.must_change_password
         AND s.token_hash=$2 AND s.expires_at>clock_timestamp() FOR SHARE`,
      [adminId, sessionHash],
    )
  ).rows;
  if (!actor) throw new HttpError(401, "登录已失效，请重新登录");
  return actor;
}

// Use the same source and archive locks as archivePeriod. Read the active
// evidence and the revision chain only after the preceding writer commits.
export async function lockReportEvidence(c: PoolClient, id: string) {
  const [week] = (
    await c.query(
      `SELECT v.id,pg_advisory_xact_lock(hashtextextended('okr-week:' || v.source_key,0))
       FROM reports r JOIN okr_week_versions v ON v.id=r.week_version_id WHERE r.id=$1`,
      [id],
    )
  ).rows;
  if (week)
    await c.query("SELECT id FROM okr_week_versions WHERE id=$1 FOR UPDATE", [
      week.id,
    ]);
  await c.query("SELECT id FROM reports WHERE id=$1 FOR SHARE", [id]);
}

async function pointer(c: PoolClient, sourceKey: string) {
  return (
    await c.query<Pointer>(
      `SELECT ${selectPointer} FROM okr_week_current WHERE source_key=$1`,
      [sourceKey],
    )
  ).rows[0];
}

export async function weekReview(
  c: PoolClient,
  sourceKey: string,
  weekVersionId: string | null,
  originalId: string,
) {
  const [week] = (
    await c.query(
      `SELECT v.rule_version,v.period_start,v.period_end,w.report_id,
         w.week_version_id,coalesce(e.original_report_id,w.report_id) AS original_id,
         v.kind='gap' AND EXISTS (
           SELECT FROM okr_week_versions complete WHERE complete.source_key=v.source_key
             AND complete.rule_version=v.rule_version AND complete.period_end=v.period_end
             AND complete.kind<>'gap') AS replaced
       FROM okr_week_versions v
       LEFT JOIN week_releases w ON w.source_key=v.source_key AND w.rule_version=v.rule_version
         AND w.statuses=v.statuses AND w.period_end=v.period_end AND w.precedence=1
       LEFT JOIN report_focus_edits e ON e.after_report_id=w.report_id
       WHERE v.id=$1 AND v.source_key=$2`,
      [weekVersionId, sourceKey],
    )
  ).rows;
  const calendar = await readWeekCalendar(c, sourceKey);
  const now = Date.now();
  const period = week && calendar.at(+week.period_end - 1);
  const closed = calendar.latestClosed(now);
  const latest = !!period && closed?.end === period.end;
  const writable =
    !!period &&
    +week.period_end <= now &&
    Date.parse(period.start) === +week.period_start &&
    Date.parse(period.end) === +week.period_end &&
    period.ruleVersion === week.rule_version &&
    sourceKey === (await currentWeekSource(c)) &&
    !week.replaced &&
    (!week.report_id ||
      (latest &&
        week.week_version_id === weekVersionId &&
        week.original_id === originalId));
  return {
    state: {
      sourceKey,
      weekVersionId,
      latest,
      writable,
      reportId: (week?.report_id ?? null) as string | null,
      ...(await pointer(c, sourceKey)),
    },
    // app_state serializes rule changes, but a blocked write can cross a cutoff.
    checkCutoff() {
      if (calendar.latestClosed(Date.now())?.end !== closed?.end)
        throw new HttpError(409, "统计期已变更，请重新预览");
    },
  };
}

async function movePointer(c: PoolClient, sourceKey: string, id: string) {
  return (
    await c.query<Pointer>(
      `UPDATE okr_week_current SET report_id=$2,version=version+1
       WHERE source_key=$1 RETURNING ${selectPointer}`,
      [sourceKey, id],
    )
  ).rows[0];
}

export async function recordWeekPublication(
  c: PoolClient,
  actor: Actor,
  week: Awaited<ReturnType<typeof weekReview>>["state"],
  reportId: string,
) {
  const { sourceKey, latest, writable, ...before } = week;
  if (!writable) throw new HttpError(409, "该期已经只读");
  const changed = latest ? await movePointer(c, sourceKey, reportId) : {};
  await recordWeekAudit(c, actor, {
    sourceKey,
    action: "publish",
    before,
    after: { ...before, ...changed, reportId },
  });
}

export function readWeekPublications() {
  return transaction(async (c) => {
    await c.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const sourceKey = await currentWeekSource(c);
    const current = sourceKey ? await pointer(c, sourceKey) : null;
    const calendar = sourceKey ? await readWeekCalendar(c, sourceKey) : null;
    const history = (
      await c.query(
        `SELECT action,actor_id AS "actorId",actor_name AS "actorName",occurred_at AS at,
         before_value AS before,after_value AS after FROM okr_week_audit
       WHERE source_key=$1 AND action IN ('publish','set-current') ORDER BY id DESC`,
        [sourceKey],
      )
    ).rows;
    // The current pointer or an audit entry can predate the report list's first page.
    const releases = (
      await c.query(
        `SELECT w.report_id AS id,w.period_end AS "end",
         CASE WHEN e.after_report_id IS NULL THEN 0 ELSE e.revision_number END AS revision
         FROM week_releases w LEFT JOIN report_focus_edits e ON e.after_report_id=w.report_id
         WHERE w.source_key=$1`,
        [sourceKey],
      )
    ).rows;
    return {
      sourceKey,
      currentReportId: current?.currentReportId ?? null,
      baseVersion: current?.baseVersion ?? null,
      latestClosed: calendar?.latestClosed(Date.now()) ?? null,
      releases: Object.fromEntries(
        releases.map(({ id, end, revision }) => [id, { end, revision }]),
      ),
      history,
    };
  });
}

export function setWeekCurrent(
  raw: unknown,
  adminId: string,
  sessionHash: string,
) {
  const { sourceKey, reportId, baseVersion } = selection.parse(raw);
  return transaction(async (c) => {
    const actor = await lockReview(c, adminId, sessionHash);
    const before = await pointer(c, sourceKey);
    if (!before || sourceKey !== (await currentWeekSource(c)))
      throw new HttpError(409, "请核对当前统计周来源");
    const target = await c.query(
      `SELECT w.report_id FROM week_releases w JOIN published_reports p ON p.id=w.report_id
       WHERE w.report_id=$1 AND w.source_key=$2 AND w.period_end<=$3 AND w.precedence=1`,
      [reportId, sourceKey, new Date()],
    );
    if (!target.rowCount)
      throw new HttpError(409, "只能选择已截止且已发布的周报");
    if (before.currentReportId === reportId) return before;
    if (before.baseVersion !== baseVersion)
      throw new HttpError(409, "当前周报已变更，请刷新后再选择");
    const after = await movePointer(c, sourceKey, reportId);
    await recordWeekAudit(c, actor, {
      sourceKey,
      action: "set-current",
      before,
      after,
    });
    return after;
  });
}
