-- A version is evidence for review. It never grants publication or changes reports.
CREATE TABLE okr_week_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_key text NOT NULL,
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  rule_version text NOT NULL,
  statuses jsonb NOT NULL,
  kind text NOT NULL CHECK (kind IN ('regular','delayed','correction','gap')),
  parent_id uuid,
  due_snapshot_id uuid,
  log_snapshot_id uuid,
  read_started_at timestamptz,
  observed_at timestamptz,
  stats jsonb,
  gaps jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (period_end - period_start = interval '168 hours'
    AND extract(isodow FROM period_end AT TIME ZONE 'Asia/Shanghai') = 5
    AND (period_end AT TIME ZONE 'Asia/Shanghai')::time = time '07:00'),
  CHECK ((kind = 'gap') = (stats IS NULL) AND (kind = 'gap') = (jsonb_array_length(gaps) > 0)),
  CHECK (kind = 'gap' OR (due_snapshot_id IS NOT NULL AND log_snapshot_id IS NOT NULL
    AND read_started_at IS NOT NULL AND observed_at IS NOT NULL
    AND period_end <= read_started_at AND read_started_at <= observed_at
    AND observed_at - period_end < interval '168 hours')),
  CHECK (kind = 'gap' OR (kind = 'correction') = (parent_id IS NOT NULL)),
  CHECK (parent_id IS NOT NULL OR due_snapshot_id IS NOT DISTINCT FROM log_snapshot_id),
  FOREIGN KEY (due_snapshot_id,source_key) REFERENCES okr_snapshots(snapshot_id,source_key),
  FOREIGN KEY (log_snapshot_id,source_key) REFERENCES okr_snapshots(snapshot_id,source_key),
  UNIQUE (id,due_snapshot_id),
  UNIQUE (id,source_key),
  UNIQUE (id,source_key,due_snapshot_id,period_end,rule_version,statuses),
  FOREIGN KEY (parent_id,source_key,due_snapshot_id,period_end,rule_version,statuses)
    REFERENCES okr_week_versions(id,source_key,due_snapshot_id,period_end,rule_version,statuses),
  UNIQUE NULLS NOT DISTINCT (source_key,period_end,rule_version,statuses,due_snapshot_id,log_snapshot_id,parent_id)
);

-- The first full capture fixes the roster. Later observations can only add evidence.
CREATE UNIQUE INDEX okr_week_capture ON okr_week_versions(source_key,period_end,rule_version,statuses)
  WHERE kind IN ('regular','delayed');

CREATE TABLE okr_week_krs (
  version_id uuid NOT NULL,
  kr_id text NOT NULL,
  due_snapshot_id uuid NOT NULL,
  kind text GENERATED ALWAYS AS ('k') STORED,
  PRIMARY KEY (version_id,kr_id),
  FOREIGN KEY (version_id,due_snapshot_id) REFERENCES okr_week_versions(id,due_snapshot_id),
  FOREIGN KEY (due_snapshot_id,kind,kr_id) REFERENCES okr_nodes(snapshot_id,kind,record_id)
);

-- A correction keeps old log observations and adds only the proven omissions.
CREATE TABLE okr_week_logs (
  version_id uuid NOT NULL,
  source_key text NOT NULL,
  log_id text NOT NULL,
  log_snapshot_id uuid NOT NULL,
  position int NOT NULL CHECK (position >= 0),
  PRIMARY KEY (version_id,log_id),
  UNIQUE (version_id,log_id,log_snapshot_id),
  FOREIGN KEY (version_id,source_key) REFERENCES okr_week_versions(id,source_key),
  FOREIGN KEY (log_snapshot_id,source_key) REFERENCES okr_snapshots(snapshot_id,source_key),
  FOREIGN KEY (log_snapshot_id,log_id) REFERENCES okr_logs(snapshot_id,record_id)
);
CREATE INDEX okr_week_logs_by_source ON okr_week_logs(source_key,log_id);

CREATE TABLE okr_week_hits (
  version_id uuid NOT NULL,
  kr_id text NOT NULL,
  log_id text NOT NULL,
  log_snapshot_id uuid NOT NULL,
  PRIMARY KEY (version_id,kr_id,log_id),
  FOREIGN KEY (version_id,kr_id) REFERENCES okr_week_krs(version_id,kr_id),
  FOREIGN KEY (version_id,log_id,log_snapshot_id) REFERENCES okr_week_logs(version_id,log_id,log_snapshot_id),
  FOREIGN KEY (log_snapshot_id,log_id,kr_id) REFERENCES okr_log_krs(snapshot_id,log_id,kr_id)
);
