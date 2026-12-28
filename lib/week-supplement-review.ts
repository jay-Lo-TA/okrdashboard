import { z } from "zod";
import { type Account, HttpError } from "./auth";
import { transaction } from "./db";
import { recordWeekAudit } from "./week-audit";
import { currentWeekSource, readWeekCalendar } from "./week-calendar";
import { supplementLogFields, type SupplementLog } from "./week-supplements";

const identity = {
  sourceKey: z.string().regex(/^feishu:[0-9a-f]{64}$/),
  recordId: z
    .string()
    .min(1)
    .refine((s) => !s.includes("\0")),
};
const input = z.discriminatedUnion("decision", [
  z.strictObject({
    ...identity,
    decision: z.literal("confirm"),
    targetCutoffDate: z.iso.date(),
  }),
  z.strictObject({ ...identity, decision: z.literal("reject") }),
]);

type Connection = Parameters<typeof readWeekCalendar>[0];
type Candidate = SupplementLog & {
  snapshotId: string;
  createdAt: Date;
  observedAt: Date;
  issue: string | null;
  decision: "confirm" | "reject" | null;
  reviewedAt: Date | null;
  targetCutoffDate: string | null;
  periodStart: string;
  reviewBy: string;
  ruleVersion: string;
};

async function candidates(
  db: Connection,
  sourceKey: string,
  recordId?: string,
) {
  const calendar = await readWeekCalendar(db, sourceKey);
  const rows = (
    await db.query(
      `SELECT ${supplementLogFields},s.snapshot_id AS "snapshotId",c.created_at AS "createdAt",
       o.observed_at AS "observedAt",e.issue,s.decision,s.reviewed_at AS "reviewedAt",
       s.rule_version AS "ruleVersion",
       to_char(s.period_start AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD"T"HH24:MI:SS"+08:00"') AS "periodStart",
       to_char(s.period_end AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD"T"HH24:MI:SS"+08:00"') AS "reviewBy",
       to_char(s.target_end AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS "targetCutoffDate"
     FROM okr_week_supplements s JOIN okr_logs l USING(snapshot_id,source_key,record_id)
       JOIN okr_snapshots o USING(snapshot_id,source_key)
       JOIN okr_log_created_times c USING(source_key,record_id)
       JOIN okr_log_creation_evidence e USING(snapshot_id,source_key,record_id)
     WHERE s.source_key=$1
     ${recordId ? "AND s.record_id=$2 FOR UPDATE OF s" : "ORDER BY s.period_end DESC,s.record_id"}`,
      recordId ? [sourceKey, recordId] : [sourceKey],
    )
  ).rows as Candidate[];
  const now = Date.now();
  return rows.map((row) => {
    // With a minimum 24 h period, a Shanghai day intersects at most two weeks.
    const day = Date.parse(row.businessDate + "T00:00:00+08:00");
    const first = calendar.at(day),
      last = calendar.at(day + 86400000 - 1);
    const targets = [
      ...(first ? [first] : []),
      ...(last && first?.end !== last.end ? [last] : []),
    ];
    const expired = !row.decision && now >= Date.parse(row.reviewBy);
    return {
      ...row,
      targets,
      expired,
      status: row.decision === "confirm" ? "confirmed" : "unverified",
      canReview:
        !row.decision && !expired && !row.issue && now >= +row.observedAt,
    };
  });
}

export function listWeekSupplements() {
  return transaction(async (db) => {
    await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const sourceKey = await currentWeekSource(db);
    if (!sourceKey) return { sourceKey, items: [], history: [] };
    const items = await candidates(db, sourceKey);
    const history = (
      await db.query(
        `SELECT actor_id AS "actorId",actor_name AS "actorName",occurred_at AS at,
         before_value AS before,after_value AS after FROM okr_week_audit
       WHERE source_key=$1 AND action='supplement' ORDER BY id DESC`,
        [sourceKey],
      )
    ).rows;
    return { sourceKey, items, history };
  });
}

export function reviewWeekSupplement(
  raw: unknown,
  actor: Pick<Account, "id" | "username">,
) {
  const data = input.parse(raw);
  const { sourceKey, recordId, decision } = data;
  return transaction(async (db) => {
    await db.query("SELECT id FROM app_state WHERE id=1 FOR SHARE");
    await db.query(
      "SELECT purpose FROM sync_schedule WHERE purpose='friday' FOR SHARE",
    );
    if (sourceKey !== (await currentWeekSource(db)))
      throw new HttpError(409, "飞书来源已变更，请刷新后再复核");
    const [item] = await candidates(db, sourceKey, recordId);
    if (!item) throw new HttpError(404, "找不到补填候选");
    if (!item.canReview)
      throw new HttpError(409, "补填已复核、已逾期或创建证据异常");
    const target =
      decision === "confirm"
        ? item.targets.find((p) => p.cutoffDate === data.targetCutoffDate)
        : null;
    if (decision === "confirm" && !target)
      throw new HttpError(400, "请选择填报日期对应的历史统计期");
    const now = new Date();
    if (+now >= Date.parse(item.reviewBy))
      throw new HttpError(409, "补填复核已逾期");
    const before = {
      recordId,
      snapshotId: item.snapshotId,
      ruleVersion: item.ruleVersion,
      periodStart: item.periodStart,
      reviewBy: item.reviewBy,
      decision: null,
      target: null,
    };
    const after = { ...before, decision, target };
    await db.query(
      `UPDATE okr_week_supplements SET decision=$3,reviewer_id=$4,reviewed_at=$5,
         target_rule_version=$6,target_start=$7,target_end=$8
       WHERE source_key=$1 AND record_id=$2`,
      [
        sourceKey,
        recordId,
        decision,
        actor.id,
        now.toISOString(),
        target?.ruleVersion,
        target?.start,
        target?.end,
      ],
    );
    await recordWeekAudit(
      db,
      actor,
      { sourceKey, action: "supplement", before, after },
      now,
    );
    if (Date.now() >= Date.parse(item.reviewBy))
      throw new HttpError(409, "补填复核已逾期");
    return after;
  });
}
