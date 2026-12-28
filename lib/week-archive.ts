import { isDeepStrictEqual } from "node:util";
import {
  coverageDetails,
  coverageDueFields,
  coverageLogFields,
  type Due,
  type Gap,
  type Log,
} from "./okr-coverage";
import { readWeek, storeWeekDetails } from "./okr-week";
import { readWeekCalendar, type WeekPeriod } from "./week-calendar";
import {
  collectWeekSupplements,
  excludedSupplementIds,
} from "./week-supplements";

type Connection = Parameters<typeof readWeek>[0];
type Candidate = Log & {
  snapshotId: string;
  createdAt: string | null;
  creationSnapshotId: string | null;
  issue: string | null;
  seenEarlier: boolean;
};

// Compare instants in PostgreSQL so that neither side of a cutoff or tolerance
// is rounded by the JS clock. A read straddling the cutoff proves neither side.
async function observations(
  tx: Connection,
  p: WeekPeriod,
  snapshotId: string,
  now: Date,
) {
  const [row] = (
    await tx.query(
      `SELECT s.observed_at <= $5 AS available, s.source_scope='all_records' AS full,
       s.read_started_at BETWEEN $4 AND s.observed_at AS valid,
       s.read_started_at <= $4::timestamptz + interval '10 minutes'
         AND s.observed_at <= $4::timestamptz + interval '30 minutes' AS timely,
       (SELECT o.snapshot_id FROM okr_snapshots o
         WHERE o.source_key=s.source_key AND o.source_scope='all_records'
           AND o.read_started_at BETWEEN $3 AND o.observed_at AND o.observed_at < $4
         ORDER BY o.observed_at DESC,o.snapshot_id LIMIT 1) AS prior,
       (SELECT o.snapshot_id FROM okr_snapshots o
         WHERE o.source_key=s.source_key AND o.source_scope='all_records'
           AND o.read_started_at BETWEEN $4 AND o.observed_at AND o.observed_at <= s.observed_at
         ORDER BY o.observed_at,o.snapshot_id LIMIT 1) AS following
     FROM okr_snapshots s WHERE s.source_key=$1 AND s.snapshot_id=$2`,
      [p.sourceKey, snapshotId, p.start, p.end, now.toISOString()],
    )
  ).rows as {
    available: boolean;
    full: boolean;
    valid: boolean | null;
    timely: boolean | null;
    prior: string | null;
    following: string | null;
  }[];
  if (!row) throw new Error("快照不存在或来源不一致");
  if (!row.available) throw new Error("采集尚未完成");
  const timing = !row.valid ? null : row.timely ? "regular" : "delayed";
  const gaps: Gap[] = [];
  if (!row.full) gaps.push({ reason: "缺少该期同源全量采集快照" });
  if (!row.valid)
    gaps.push({ reason: "缺少截止后完整读源起止时间，跨截止点的读取不可用" });
  if (timing === "delayed" && !row.prior)
    gaps.push({
      reason: "缺少本期截止前的完整观测，无法核实应填范围与日志关联",
    });
  return {
    timing,
    before: timing === "delayed" ? row.prior : null,
    after: timing === "regular" && row.full ? snapshotId : row.following,
    gaps,
  };
}

async function evidence(
  tx: Connection,
  p: WeekPeriod,
  ids: string[],
  gaps: Gap[],
  now: Date,
) {
  // The first observation of a supplement can predate rule setup or creation
  // backfill. Later edits to the business date cannot erase that observation.
  const pending = (
    await tx.query(
      `SELECT DISTINCT snapshot_id,observed_at FROM (
       SELECT DISTINCT ON (l.record_id) o.snapshot_id,o.observed_at
       FROM okr_snapshots o JOIN okr_logs l USING(snapshot_id,source_key)
       JOIN okr_log_created_times c USING(source_key,record_id)
       WHERE o.source_key=$1 AND o.source_scope='all_records' AND o.observed_at BETWEEN $2 AND $4
         AND c.created_at >= $2 AND c.created_at < $3
         AND l.business_date < ($2::timestamptz AT TIME ZONE 'Asia/Shanghai')::date
         AND NOT EXISTS (SELECT FROM okr_week_supplements s
           WHERE s.source_key=l.source_key AND s.record_id=l.record_id)
       ORDER BY l.record_id,o.observed_at,o.snapshot_id
     ) first_seen ORDER BY observed_at,snapshot_id`,
      [p.sourceKey, p.start, p.end, now.toISOString()],
    )
  ).rows as { snapshot_id: string }[];
  for (const row of pending)
    await collectWeekSupplements(tx, row.snapshot_id, p.sourceKey);
  const excluded = await excludedSupplementIds(tx, p);
  const due = (
    await tx.query(
      `SELECT n.snapshot_id AS "snapshotId",${coverageDueFields}
     FROM okr_nodes n WHERE n.snapshot_id=ANY($1::uuid[]) AND n.source_key=$2 AND n.kind='k'
       AND ($3::text[] IS NULL OR n.status=ANY($3))
     ORDER BY n.position`,
      [ids, p.sourceKey, p.statuses === "all" ? null : p.statuses],
    )
  ).rows as (Due & { snapshotId: string })[];
  // A previous sighting can rule out a missing-time row. It never supplies
  // a creation date, and a business date or a nonblank body proves nothing.
  const candidates = (
    await tx.query(
      `SELECT l.snapshot_id AS "snapshotId",${coverageLogFields},
       to_char(e.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
       e.evidence_snapshot_id AS "creationSnapshotId",
       CASE WHEN proof.observed_at > $6 THEN 'missing' ELSE e.issue END AS issue,
       EXISTS (SELECT 1 FROM okr_snapshots prior JOIN okr_logs old USING(snapshot_id,source_key)
         WHERE prior.source_key=l.source_key AND prior.source_scope='all_records'
           AND prior.observed_at < CASE WHEN proof.observed_at <= $6 AND e.created_at IS NOT NULL
             THEN e.created_at ELSE $4 END AND old.record_id=l.record_id) AS "seenEarlier"
     FROM okr_logs l JOIN okr_log_creation_evidence e USING(snapshot_id,source_key,record_id)
     JOIN okr_log_krs k ON k.snapshot_id=l.snapshot_id AND k.log_id=l.record_id
     JOIN okr_nodes n ON n.snapshot_id=k.snapshot_id AND n.record_id=k.kr_id
     LEFT JOIN okr_snapshots proof ON proof.snapshot_id=e.evidence_snapshot_id
     WHERE l.snapshot_id=ANY($1::uuid[]) AND l.source_key=$2
       AND ($3::text[] IS NULL OR n.status=ANY($3))
       AND ((e.created_at >= $4 AND e.created_at < $5) OR e.issue IS NOT NULL OR proof.observed_at > $6)
     GROUP BY l.snapshot_id,l.record_id,e.created_at,e.evidence_snapshot_id,e.issue,proof.observed_at
     ORDER BY l.position`,
      [
        ids,
        p.sourceKey,
        p.statuses === "all" ? null : p.statuses,
        p.start,
        p.end,
        now.toISOString(),
      ],
    )
  ).rows as Candidate[];
  const problems = new Set<string>();
  for (const log of candidates) {
    if (log.issue === "missing" && log.seenEarlier) continue;
    if ((!log.issue && !log.seenEarlier) || problems.has(log.recordId))
      continue;
    problems.add(log.recordId);
    gaps.push({
      logId: log.recordId,
      krIds: log.krIds,
      reason:
        log.issue === "conflict" || log.seenEarlier
          ? "飞书记录创建时间证据矛盾"
          : "缺少可核实的飞书记录创建时间",
    });
  }
  return ids.map((id) => ({
    due: due.filter((r) => r.snapshotId === id),
    logs: candidates.filter(
      (l) =>
        l.snapshotId === id &&
        !l.issue &&
        !problems.has(l.recordId) &&
        !excluded.has(l.recordId),
    ),
  }));
}

type Observation = Awaited<ReturnType<typeof evidence>>[number];
function compare(before: Observation, after: Observation, gaps: Gap[]) {
  const prior = new Map(before.due.map((r) => [r.id, r]));
  const next = new Map(after.due.map((r) => [r.id, r]));
  for (const id of new Set([...prior.keys(), ...next.keys()])) {
    const a = prior.get(id),
      b = next.get(id);
    const fail = (reason: string) => gaps.push({ reason, krIds: [id] });
    if (!a || !b) {
      fail("截止前后应填 KR 范围不一致");
      continue;
    }
    if (
      [...a.owners, ...b.owners].some((o) => o.kind === "unknown") ||
      !isDeepStrictEqual(
        new Set(a.owners.map((o) => o.personId)),
        new Set(b.owners.map((o) => o.personId)),
      )
    )
      fail("截止前后负责人身份不一致或无法核实");
    if (
      !isDeepStrictEqual(
        new Set(a.dept.split("；")),
        new Set(b.dept.split("；")),
      )
    )
      fail("截止前后部门不一致");
  }
  const links = (logs: Candidate[]) =>
    new Map(logs.map((l) => [l.recordId, new Set(l.krIds)]));
  const a = links(before.logs),
    b = links(after.logs);
  for (const logId of new Set([...a.keys(), ...b.keys()]))
    if (!isDeepStrictEqual(a.get(logId), b.get(logId)))
      gaps.push({ logId, reason: "截止前后当期日志与应填 KR 的关联不一致" });
}

// Call in the run-binding transaction. A completed rate and a published gap
// are final. Only the single gap with an actual capture can anchor a draft.
export async function archivePeriod(
  tx: Connection,
  {
    sourceKey,
    cutoffDate,
    snapshotId,
  }: { sourceKey: string; cutoffDate: string; snapshotId?: string },
  now = new Date(),
) {
  const p = (await readWeekCalendar(tx, sourceKey)).byCutoff(cutoffDate);
  if (!p?.ruleNumber) throw new Error("该截止日期没有对应的新统计周规则");
  if (+now < Date.parse(p.end)) throw new Error("尚未到计划截止时刻");
  await tx.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('okr-week:' || $1::text,0))",
    [sourceKey],
  );
  const [prior] = (
    await tx.query(
      `SELECT id,kind,capture_snapshot_id FROM okr_week_versions
     WHERE source_key=$1 AND rule_version=$2 AND period_start=$3 AND period_end=$4
     ORDER BY kind='gap',capture_snapshot_id IS NULL LIMIT 1 FOR UPDATE`,
      [sourceKey, p.ruleVersion, p.start, p.end],
    )
  ).rows as { id: string; kind: string; capture_snapshot_id: string | null }[];
  if (
    prior &&
    (prior.kind !== "gap" ||
      (
        await tx.query(
          "SELECT 1 FROM publications WHERE week_version_id=$1 LIMIT 1",
          [prior.id],
        )
      ).rows.length)
  )
    return readWeek(tx, prior.id);

  const { timing, before, after, gaps } = snapshotId
    ? await observations(tx, p, snapshotId, now)
    : {
        timing: null,
        before: null,
        after: null,
        gaps: [{ reason: "缺少该期实际采集快照" }],
      };
  const ids = [before, after].filter((id): id is string => !!id);
  const [basis, other] = ids.length
    ? await evidence(tx, p, ids, gaps, now)
    : [];
  if (basis && other) compare(basis, other, gaps);
  if (gaps.length && prior && (prior.capture_snapshot_id || !snapshotId))
    return readWeek(tx, prior.id);
  // For a delayed capture only the pre-cutoff text can support a narrative.
  // A gap's snapshot is an FK anchor; no unaudited counts or logs are exposed.
  const dueId = before ?? after ?? snapshotId ?? null;
  const details = gaps.length ? null : coverageDetails(basis.due, basis.logs);
  const [version] = (
    await tx.query(
      `INSERT INTO okr_week_versions(source_key,rule_number,rule_version,period_start,period_end,statuses,
       capture_snapshot_id,before_snapshot_id,after_snapshot_id,capture_timing,due_snapshot_id,
       log_snapshot_id,kind,stats,gaps,read_started_at,observed_at)
     SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,s.read_started_at,s.observed_at
     FROM (SELECT 1) t LEFT JOIN okr_snapshots s ON s.snapshot_id=$7 RETURNING id`,
      [
        sourceKey,
        p.ruleNumber,
        p.ruleVersion,
        p.start,
        p.end,
        JSON.stringify(p.statuses),
        snapshotId ?? null,
        before,
        after,
        timing,
        dueId,
        details ? dueId : null,
        details ? timing : "gap",
        details ? JSON.stringify(details.stats) : null,
        JSON.stringify(gaps),
      ],
    )
  ).rows as { id: string }[];
  if (details)
    await storeWeekDetails(tx, version.id, sourceKey, dueId!, details);
  return readWeek(tx, version.id);
}
