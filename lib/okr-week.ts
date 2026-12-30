import { isDeepStrictEqual } from "node:util";
import {
  calculateCoverage,
  coverageDetails,
  coverageDueFields,
  coverageLogFields,
  fridayRuleVersion,
  type CoverageInput,
  type Due,
  type Gap,
  type Log,
} from "./okr-coverage";
import { fridayPeriod } from "./schedule-time";

type Connection = Parameters<typeof calculateCoverage>[0];
type Evidence = Log & {
  snapshotId: string;
  createdAt?: string | null;
  creationSnapshotId?: string | null;
};
type Details = ReturnType<typeof coverageDetails<Evidence>>;
type Scope = {
  sourceKey: string;
  cutoffDate: string;
  statuses: NonNullable<CoverageInput["statuses"]>;
  dueSnapshotId: string | null;
  logSnapshotId: string | null;
  parentId: string | null;
};
type Version = Scope & {
  id: string;
  ruleVersion: string;
  ruleNumber: number;
  start: string;
  end: string;
  durationMinutes: number;
  captureSnapshotId: string | null;
  beforeSnapshotId: string | null;
  afterSnapshotId: string | null;
  timing: "regular" | "delayed" | null;
  kind: "regular" | "delayed" | "correction" | "gap";
  readStartedAt: string | null;
  observedAt: string | null;
  stats: Details["stats"] | null;
  gaps: Gap[];
};

// Internal evidence lookup only. A publisher or member query must independently
// authorize the exact version ID; there is deliberately no "latest" fallback.
export async function readWeek(db: Connection, versionId: string) {
  const [version] = (
    await db.query(
      `SELECT id,source_key AS "sourceKey",rule_version AS "ruleVersion",coalesce(rule_number,0) AS "ruleNumber",kind,statuses,
       parent_id AS "parentId",due_snapshot_id AS "dueSnapshotId",log_snapshot_id AS "logSnapshotId",
       capture_snapshot_id AS "captureSnapshotId",before_snapshot_id AS "beforeSnapshotId",
       after_snapshot_id AS "afterSnapshotId",capture_timing AS timing,
       to_char(period_start AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD"T"HH24:MI:SS"+08:00"') AS start,
       to_char(period_end AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD"T"HH24:MI:SS"+08:00"') AS "end",
       (extract(epoch FROM period_end-period_start)/60)::int AS "durationMinutes",
       to_char(period_end AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS "cutoffDate",
       to_char(read_started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "readStartedAt",
       to_char(observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "observedAt",
       stats,gaps FROM okr_week_versions WHERE id=$1`,
      [versionId],
    )
  ).rows as Version[];
  if (!version) throw new Error("周版本不存在");
  const meta = {
    ...version,
    transition: version.durationMinutes !== 7 * 24 * 60,
    bounds: "[)" as const,
  };
  if (version.kind === "gap")
    return { ...meta, status: "gap" as const, stats: null };

  const due = (
    await db.query(
      `SELECT ${coverageDueFields} FROM okr_week_krs d
     JOIN okr_nodes n ON n.snapshot_id=d.due_snapshot_id AND n.record_id=d.kr_id
     WHERE d.version_id=$1 ORDER BY n.position`,
      [version.id],
    )
  ).rows as Due[];
  // D09 compares the old projection field-for-field with the original logs.
  const creation = version.ruleNumber
    ? `,to_char(w.log_created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
       w.creation_snapshot_id AS "creationSnapshotId"`
    : "";
  const logs = (
    await db.query(
      `SELECT l.snapshot_id AS "snapshotId",${coverageLogFields}${creation}
     FROM okr_week_logs w JOIN okr_week_hits h USING(version_id,log_id,log_snapshot_id)
     JOIN okr_logs l ON l.snapshot_id=w.log_snapshot_id AND l.record_id=w.log_id
     JOIN okr_log_krs k ON k.snapshot_id=l.snapshot_id AND k.log_id=l.record_id AND k.kr_id=h.kr_id
     WHERE w.version_id=$1 GROUP BY l.snapshot_id,l.record_id,w.version_id,w.log_id,w.position,w.log_created_at,w.creation_snapshot_id,
       l.body,l.author,l.business_date,l.reported_progress,l.filled_at,l.filled_at_raw,l.filled_at_precision,l.filled_at_source,l.filled_at_timezone,l.time_missing_reason ORDER BY w.position`,
      [version.id],
    )
  ).rows as Evidence[];
  const details = coverageDetails(due, logs);
  if (!isDeepStrictEqual(details.stats, version.stats))
    throw new Error("周统计与留存明细不一致");

  const added = new Set(
    logs
      .filter((l) => version.parentId && l.snapshotId === version.logSnapshotId)
      .map((l) => l.recordId),
  );
  return {
    ...meta,
    status: "complete" as const,
    ...details,
    addedLogIds: [...added],
    newlyFilled: details.rows
      .filter((r) => r.logIds.length && r.logIds.every((id) => added.has(id)))
      .map((r) => r.id),
  };
}

async function storeWeek(
  tx: Connection,
  scope: Scope,
  result:
    | { kind: "gap"; gaps: Gap[] }
    | { kind: "regular" | "delayed" | "correction"; details: Details },
) {
  const {
    sourceKey,
    cutoffDate,
    statuses,
    dueSnapshotId,
    logSnapshotId,
    parentId,
  } = scope;
  const { start, end } = fridayPeriod(cutoffDate);
  const key = [
    sourceKey,
    end,
    fridayRuleVersion,
    JSON.stringify(statuses),
    dueSnapshotId,
    logSnapshotId,
    parentId,
  ];
  const details = result.kind === "gap" ? null : result.details;
  const [inserted] = (
    await tx.query(
      `INSERT INTO okr_week_versions(source_key,period_end,rule_version,statuses,due_snapshot_id,
       log_snapshot_id,parent_id,period_start,kind,stats,gaps,read_started_at,observed_at)
     SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,s.read_started_at,s.observed_at
     FROM (SELECT 1) t LEFT JOIN okr_snapshots s ON s.snapshot_id=$5
     ON CONFLICT DO NOTHING RETURNING id`,
      [
        ...key,
        start,
        result.kind,
        details ? JSON.stringify(details.stats) : null,
        JSON.stringify(result.kind === "gap" ? result.gaps : []),
      ],
    )
  ).rows as { id: string }[];
  if (!inserted) {
    // Separate statement sees the winner after a concurrent commit at READ COMMITTED.
    const [existing] = (
      await tx.query(
        `SELECT id FROM okr_week_versions WHERE source_key=$1 AND period_end=$2 AND rule_version=$3
       AND statuses=$4 AND due_snapshot_id IS NOT DISTINCT FROM $5
       AND log_snapshot_id IS NOT DISTINCT FROM $6 AND parent_id IS NOT DISTINCT FROM $7`,
        key,
      )
    ).rows as { id: string }[];
    if (!existing) throw new Error("本期已固定应填快照，请沿用原版更正");
    return readWeek(tx, existing.id);
  }
  if (details)
    await storeWeekDetails(tx, inserted.id, sourceKey, dueSnapshotId!, details);
  return readWeek(tx, inserted.id);
}

export async function storeWeekDetails(
  tx: Connection,
  id: string,
  sourceKey: string,
  dueSnapshotId: string,
  details: Details,
) {
  await tx.query(
    `INSERT INTO okr_week_krs(version_id,kr_id,due_snapshot_id)
       SELECT $1,unnest($2::text[]),$3`,
    [id, details.rows.map((r) => r.id), dueSnapshotId],
  );
  await tx.query(
    `INSERT INTO okr_week_logs(version_id,source_key,log_id,log_snapshot_id,position,log_created_at,creation_snapshot_id)
       SELECT $1,$2,log_id,snapshot_id,ord-1,created_at,creation_id
       FROM unnest($3::text[],$4::uuid[],$5::timestamptz[],$6::uuid[])
       WITH ORDINALITY AS t(log_id,snapshot_id,created_at,creation_id,ord)`,
    [
      id,
      sourceKey,
      details.logs.map((l) => l.recordId),
      details.logs.map((l) => l.snapshotId),
      details.logs.map((l) => l.createdAt ?? null),
      details.logs.map((l) => l.creationSnapshotId ?? null),
    ],
  );
  await tx.query(
    `INSERT INTO okr_week_hits(version_id,kr_id,log_id,log_snapshot_id)
       SELECT w.version_id,k.kr_id,w.log_id,w.log_snapshot_id FROM okr_week_logs w
       JOIN okr_log_krs k ON k.snapshot_id=w.log_snapshot_id AND k.log_id=w.log_id
       JOIN okr_week_krs d ON d.version_id=w.version_id AND d.kr_id=k.kr_id
       WHERE w.version_id=$1`,
    [id],
  );
}

// Call inside the same transaction as the job binding. No input field accepts counts.
export async function archiveWeek(
  tx: Connection,
  input: {
    sourceKey: string;
    cutoffDate: string;
    snapshotId?: string;
    statuses?: CoverageInput["statuses"];
  },
  now = new Date(),
) {
  const { sourceKey, cutoffDate, snapshotId } = input;
  const { end } = fridayPeriod(cutoffDate);
  if (now.getTime() < Date.parse(end)) throw new Error("尚未到计划截止时刻");
  const changed = await tx.query(
    "SELECT 1 FROM okr_week_rules WHERE source_key=$1 AND effective_at < $2 LIMIT 1",
    [sourceKey, end],
  );
  if (changed.rows.length) throw new Error("新统计期不能按旧周五规则归档");
  const statuses =
    input.statuses === "all"
      ? ("all" as const)
      : [...new Set(input.statuses ?? ["进行中"])].sort();
  const scope = {
    sourceKey,
    cutoffDate,
    statuses,
    dueSnapshotId: snapshotId ?? null,
    logSnapshotId: snapshotId ?? null,
    parentId: null,
  };
  const gap = (reason: string) =>
    storeWeek(tx, scope, { kind: "gap", gaps: [{ reason }] });
  if (!snapshotId) return gap("该期缺少实际采集快照");
  const [capture] = (
    await tx.query(
      `SELECT observed_at <= $3::timestamptz AS available,
       read_started_at >= $4::timestamptz AND read_started_at <= observed_at
         AND observed_at < $4::timestamptz + interval '168 hours' AS valid,
       read_started_at > $4::timestamptz AS delayed
     FROM okr_snapshots WHERE source_key=$1 AND snapshot_id=$2`,
      [sourceKey, snapshotId, now.toISOString(), end],
    )
  ).rows as { available: boolean; valid: boolean | null; delayed: boolean }[];
  if (!capture) throw new Error("快照不存在或来源不一致");
  if (!capture.available) throw new Error("采集尚未完成");
  if (!capture.valid)
    return gap("缺少本期截止后、下期截止前的完整读源起止证据");

  const result = await calculateCoverage(tx, {
    sourceKey,
    dueSnapshotId: snapshotId,
    logSnapshotId: snapshotId,
    period: { kind: "friday", cutoffDate },
    statuses,
  });
  if (result.status === "gap")
    return storeWeek(tx, scope, { kind: "gap", gaps: result.gaps });
  const logs = result.logs.map((log) => ({ ...log, snapshotId }));
  const conflict = await conflictingLogs(tx, sourceKey, end, logs);
  if (conflict.length)
    return storeWeek(tx, scope, { kind: "gap", gaps: conflict });
  return storeWeek(tx, scope, {
    kind: capture.delayed ? "delayed" : "regular",
    details: { ...result, logs },
  });
}

// The first fill is stable across edits. A different timestamp must not place an
// already counted record in another week, even when the business date changed.
async function conflictingLogs(
  tx: Connection,
  sourceKey: string,
  end: string,
  logs: Evidence[],
) {
  if (!logs.length) return [];
  // Serialize claims by source. A separate statement then sees the preceding
  // transaction's commit, including when different weeks race on the same log.
  await tx.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('okr-week:' || $1::text,0))",
    [sourceKey],
  );
  const rows = (
    await tx.query(
      `SELECT DISTINCT w.log_id FROM okr_week_logs w JOIN okr_week_versions v ON v.id=w.version_id
     WHERE w.source_key=$1 AND v.period_end<>$2 AND w.log_id=ANY($3::text[])`,
      [sourceKey, end, logs.map((l) => l.recordId)],
    )
  ).rows as { log_id: string }[];
  return rows.map((r) => ({
    logId: r.log_id,
    reason: "同源日志已计入其他期，首次填写时间矛盾",
  }));
}

// An imported observation can arrive late, but it must itself have captured a
// valid body and its KR links before cutoff. A later first-fill field alone
// cannot establish those facts. Never replace any record seen by the original.
export async function correctWeek(
  tx: Connection,
  {
    versionId,
    evidenceSnapshotId,
  }: { versionId: string; evidenceSnapshotId: string },
  now = new Date(),
) {
  const parent = await readWeek(tx, versionId);
  if (parent.status === "gap" || parent.ruleVersion !== fridayRuleVersion)
    throw new Error("更正需要同口径的完整原版");
  if (now.getTime() < Date.parse(parent.end))
    throw new Error("尚未到计划截止时刻");
  const scope = {
    ...parent,
    parentId: parent.id,
    logSnapshotId: evidenceSnapshotId,
  };
  const [proof] = (
    await tx.query(
      `SELECT s.observed_at < v.period_end AND (s.read_started_at IS NULL OR s.read_started_at <= s.observed_at) AS timely,
       greatest(s.observed_at,v.observed_at) <= $3::timestamptz AS available
     FROM okr_week_versions v JOIN okr_snapshots s USING(source_key)
     WHERE v.id=$1 AND s.snapshot_id=$2`,
      [parent.id, evidenceSnapshotId, now.toISOString()],
    )
  ).rows as { timely: boolean; available: boolean }[];
  if (!proof) throw new Error("更正证据不存在或来源不一致");
  if (!proof.available) throw new Error("原版或更正证据尚未采集完成");
  if (!proof.timely)
    return storeWeek(tx, scope, {
      kind: "gap",
      gaps: [{ reason: "缺少截止前已观察到的有效正文及 KR 关联" }],
    });

  const candidates = (
    await tx.query(
      `SELECT l.snapshot_id AS "snapshotId",${coverageLogFields},
       EXISTS(SELECT 1 FROM okr_snapshots other JOIN okr_logs seen USING(snapshot_id,source_key)
         WHERE other.source_key=l.source_key AND other.observed_at <= $4::timestamptz
           AND seen.record_id=l.record_id AND seen.body ~ '[^[:space:]]'
           AND (seen.filled_at <> l.filled_at OR other.observed_at < l.filled_at)) AS conflict
     FROM okr_logs l JOIN okr_snapshots s USING(snapshot_id,source_key)
     JOIN okr_log_krs k ON k.snapshot_id=l.snapshot_id AND k.log_id=l.record_id
     JOIN okr_week_krs d ON d.version_id=$1 AND d.kr_id=k.kr_id
     WHERE l.snapshot_id=$2 AND l.filled_at >= $3::timestamptz AND l.filled_at <= s.observed_at
       AND NOT EXISTS (SELECT 1 FROM okr_logs old WHERE old.snapshot_id=d.due_snapshot_id AND old.record_id=l.record_id)
       AND NOT EXISTS (SELECT 1 FROM okr_week_logs old WHERE old.version_id=$1 AND old.log_id=l.record_id)
     GROUP BY l.snapshot_id,l.record_id ORDER BY l.position`,
      [versionId, evidenceSnapshotId, parent.start, now.toISOString()],
    )
  ).rows as (Evidence & { conflict: boolean })[];
  const additions = candidates.filter((l) => l.body.trim());
  if (!additions.length)
    return storeWeek(tx, scope, {
      kind: "gap",
      gaps: [
        {
          reason:
            "未找到原采集遗漏且有可信填写时间、有效正文和应填关联的新日志",
        },
      ],
    });
  const inconsistent = additions.filter((l) => l.conflict);
  if (inconsistent.length)
    return storeWeek(tx, scope, {
      kind: "gap",
      gaps: inconsistent.map((l) => ({
        logId: l.recordId,
        reason: "同源观察的首次有效填写时间相互矛盾",
      })),
    });
  const conflict = await conflictingLogs(
    tx,
    parent.sourceKey,
    parent.end,
    additions,
  );
  if (conflict.length)
    return storeWeek(tx, scope, { kind: "gap", gaps: conflict });
  return storeWeek(tx, scope, {
    kind: "correction",
    details: coverageDetails(parent.rows, [...parent.logs, ...additions]),
  });
}
