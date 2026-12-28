-- Pin the first qualifying observation. Reviews only add a decision, never a week version.
CREATE TABLE okr_week_supplements (
  source_key text NOT NULL,
  record_id text NOT NULL,
  snapshot_id uuid NOT NULL,
  rule_version text NOT NULL,
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  decision text CHECK (decision IN ('confirm','reject')),
  reviewer_id uuid REFERENCES admins(id),
  reviewed_at timestamptz,
  target_rule_version text,
  target_start timestamptz,
  target_end timestamptz,
  PRIMARY KEY (source_key,record_id),
  FOREIGN KEY (source_key,record_id) REFERENCES okr_log_created_times(source_key,record_id),
  FOREIGN KEY (snapshot_id,source_key) REFERENCES okr_snapshots(snapshot_id,source_key),
  FOREIGN KEY (snapshot_id,record_id) REFERENCES okr_logs(snapshot_id,record_id),
  FOREIGN KEY (source_key,rule_version) REFERENCES okr_week_rules(source_key,rule_version),
  CHECK (period_start < period_end),
  CHECK ((decision IS NULL) = (reviewer_id IS NULL) AND (decision IS NULL) = (reviewed_at IS NULL)),
  CHECK (reviewed_at >= period_start AND reviewed_at < period_end),
  CHECK ((decision IS NOT DISTINCT FROM 'confirm' AND target_rule_version IS NOT NULL
      AND target_start IS NOT NULL AND target_end IS NOT NULL AND target_start < target_end AND target_end <= period_start)
    OR (decision IS DISTINCT FROM 'confirm' AND target_rule_version IS NULL AND target_start IS NULL AND target_end IS NULL))
);
CREATE INDEX okr_supplements_creation ON okr_week_supplements(source_key,period_end);
CREATE INDEX okr_supplements_target ON okr_week_supplements(source_key,target_end) WHERE decision='confirm';
