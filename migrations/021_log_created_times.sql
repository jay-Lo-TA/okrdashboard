-- One immutable fact per Feishu identity. Both foreign keys must point to the same observation.
CREATE TABLE okr_log_created_times (
  source_key text NOT NULL CHECK (source_key LIKE 'feishu:%'),
  record_id text NOT NULL,
  created_at timestamptz NOT NULL CHECK (created_at = date_trunc('milliseconds', created_at)),
  evidence_snapshot_id uuid NOT NULL,
  PRIMARY KEY (source_key, record_id),
  FOREIGN KEY (evidence_snapshot_id, source_key) REFERENCES okr_snapshots(snapshot_id, source_key),
  FOREIGN KEY (evidence_snapshot_id, record_id) REFERENCES okr_logs(snapshot_id, record_id)
);

-- snapshot_id is the compared observation, or the evidence itself for metadata problems.
CREATE TABLE okr_log_creation_diffs (
  snapshot_id uuid NOT NULL,
  source_key text NOT NULL,
  record_id text NOT NULL,
  evidence_snapshot_id uuid NOT NULL REFERENCES okr_snapshots(snapshot_id),
  reason text NOT NULL CHECK (reason IN (
    'missing', 'invalid', 'conflict', 'new', 'absent', 'source_changed', 'unverified_source'
  )),
  observed_created_at timestamptz,
  PRIMARY KEY (evidence_snapshot_id, snapshot_id, record_id, reason),
  FOREIGN KEY (snapshot_id, source_key) REFERENCES okr_snapshots(snapshot_id, source_key),
  CHECK ((reason = 'conflict') = (observed_created_at IS NOT NULL))
);
CREATE INDEX okr_log_creation_conflicts ON okr_log_creation_diffs(source_key, record_id)
  WHERE reason = 'conflict' AND snapshot_id = evidence_snapshot_id;

-- For new calculations only. A frozen version must keep its original evidence and values.
CREATE VIEW okr_log_creation_evidence AS
SELECT snapshot_id, source_key, record_id, evidence_snapshot_id,
  CASE WHEN issue IS NULL THEN created_at END AS created_at, issue
FROM (
  SELECT l.snapshot_id, l.source_key, l.record_id, c.evidence_snapshot_id, c.created_at,
    CASE
      WHEN l.source_key NOT LIKE 'feishu:%' THEN 'unverified_source'
      WHEN c.created_at > s.observed_at OR EXISTS (
        SELECT 1 FROM okr_log_creation_diffs d
        WHERE d.source_key = l.source_key AND d.record_id = l.record_id AND d.reason = 'conflict'
          AND d.snapshot_id = d.evidence_snapshot_id
      ) THEN 'conflict'
      WHEN c.created_at IS NULL THEN 'missing'
    END AS issue
  FROM okr_logs l JOIN okr_snapshots s USING (snapshot_id, source_key)
  LEFT JOIN okr_log_created_times c USING (source_key, record_id)
) evidence;
