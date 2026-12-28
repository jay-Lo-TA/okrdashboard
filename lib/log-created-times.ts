import type { writeObservations } from "./okr-snapshot";

type Connection = Parameters<typeof writeObservations>[0];

// Read only the allowlisted top-level metadata. The business fields never enter this projection.
const input = `
  SELECT r.record_id, r.created_time,
    CASE WHEN r.created_time ~ '^[0-9]{12,13}$' THEN
      CASE WHEN r.created_time::bigint <= extract(epoch FROM o.observed_at)*1000
        THEN to_timestamp(r.created_time::bigint / 1000.0) END
    END AS created_at
  FROM snapshots s JOIN okr_snapshots o ON o.snapshot_id=s.id
  CROSS JOIN LATERAL jsonb_to_recordset(s.data#>'{raw,logs}')
    AS r(record_id text, created_time text)
  WHERE s.id=$1`;

// Run inside the sync transaction or a standalone backfill transaction.
export async function reconcileLogCreation(
  tx: Connection,
  evidenceId: string,
  mode: "check" | "apply" | "sync",
) {
  const [observation] = (
    await tx.query(
      `WITH incoming AS (${input})
     SELECT o.source_key FROM okr_snapshots o JOIN snapshots s ON s.id=o.snapshot_id
     WHERE o.snapshot_id=$1 AND o.source_scope='all_records'
       AND o.source_key LIKE 'feishu:%' AND o.source_key=s.data->>'sourceKey'
       AND jsonb_typeof(s.data#>'{raw,logs}')='array'
       AND (jsonb_array_length(s.data#>'{raw,logs}')=0 OR
         EXISTS (SELECT 1 FROM jsonb_array_elements(s.data#>'{raw,logs}') row
                 WHERE row ? 'created_time'))
       AND NOT EXISTS (SELECT record_id FROM incoming EXCEPT ALL
                       SELECT record_id FROM okr_logs WHERE snapshot_id=$1)
       AND NOT EXISTS (SELECT record_id FROM okr_logs WHERE snapshot_id=$1 EXCEPT ALL
                       SELECT record_id FROM incoming)`,
      [evidenceId],
    )
  ).rows as { source_key: string }[];
  if (!observation) throw new Error("缺少可核实的飞书日志完整观测");
  const values = [evidenceId, observation.source_key];
  if (mode !== "check") {
    await tx.query(
      `WITH incoming AS (${input})
       INSERT INTO okr_log_created_times(source_key,record_id,created_at,evidence_snapshot_id)
       SELECT $2,record_id,created_at,$1 FROM incoming WHERE created_at IS NOT NULL
       ORDER BY record_id ON CONFLICT DO NOTHING`,
      values,
    );
  }
  // A separate statement sees an earlier concurrent winner at READ COMMITTED.
  const { rows } = await tx.query(
    `WITH incoming AS (${input}),
     prior AS (
       SELECT p.snapshot_id,p.source_key,p.observed_at FROM okr_snapshots p
       WHERE p.snapshot_id<>$1 AND p.source_scope='all_records'
         AND p.observed_at<=(SELECT observed_at FROM okr_snapshots WHERE snapshot_id=$1)
         ${mode === "sync" ? "AND p.source_key=$2 ORDER BY p.observed_at DESC,p.snapshot_id LIMIT 1" : ""}
     ), previous AS (
       SELECT * FROM prior WHERE source_key=$2 ORDER BY observed_at DESC,snapshot_id LIMIT 1
     ), checks AS (
       SELECT $1::uuid AS snapshot_id,$2::text AS source_key,i.record_id,
         CASE WHEN i.created_time IS NULL THEN 'missing'
              WHEN i.created_at IS NULL THEN 'invalid'
              WHEN c.created_at<>i.created_at THEN 'conflict'
              ELSE 'valid' END AS reason,i.created_at
       FROM incoming i LEFT JOIN okr_log_created_times c ON c.source_key=$2 AND c.record_id=i.record_id
       UNION ALL
       SELECT p.snapshot_id,p.source_key,l.record_id,
         CASE WHEN p.source_key NOT LIKE 'feishu:%' THEN 'unverified_source'
              WHEN p.source_key<>$2 THEN 'source_changed'
              WHEN i.record_id IS NULL THEN 'absent'
              ELSE 'conflict' END,i.created_at
       FROM prior p JOIN okr_logs l USING(snapshot_id,source_key)
       LEFT JOIN incoming i ON i.record_id=l.record_id
       WHERE p.source_key<>$2 OR i.record_id IS NULL OR i.created_at>p.observed_at
       UNION ALL
       SELECT p.snapshot_id,p.source_key,i.record_id,'new',NULL FROM previous p CROSS JOIN incoming i
       WHERE NOT EXISTS (SELECT 1 FROM okr_logs l WHERE l.snapshot_id=p.snapshot_id AND l.record_id=i.record_id)
     )
     ${
       mode === "check"
         ? ""
         : `, recorded AS (
       INSERT INTO okr_log_creation_diffs(snapshot_id,source_key,record_id,evidence_snapshot_id,reason,observed_created_at)
       SELECT snapshot_id,source_key,record_id,$1,reason,CASE WHEN reason='conflict' THEN created_at END
       FROM checks WHERE reason<>'valid' ON CONFLICT DO NOTHING
     )`
     }
     SELECT reason,count(*)::int AS n FROM checks GROUP BY reason ORDER BY reason`,
    values,
  );
  return Object.fromEntries(
    (rows as { reason: string; n: number }[]).map((r) => [r.reason, r.n]),
  );
}
