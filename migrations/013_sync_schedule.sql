-- A schedule remains bound to its approved four-table source when disabled.
CREATE TABLE sync_schedule (
  purpose text PRIMARY KEY,
  source_key text NOT NULL CHECK (source_key ~ '^feishu:[0-9a-f]{64}$'),
  config_id uuid NOT NULL REFERENCES configurations(id),
  next_run_at timestamptz,
  UNIQUE (purpose, source_key),
  CHECK (purpose <> 'daily' OR (next_run_at AT TIME ZONE 'Asia/Shanghai')::time = '00:00')
);

-- A slot survives conflicts with one_sync. job_id points at its latest attempt.
CREATE TABLE sync_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  purpose text NOT NULL,
  source_key text NOT NULL,
  config_id uuid NOT NULL REFERENCES configurations(id),
  scheduled_at timestamptz NOT NULL,
  job_id uuid UNIQUE REFERENCES jobs(id),
  snapshot_id uuid UNIQUE,
  missed_at timestamptz,
  UNIQUE (source_key, purpose, scheduled_at),
  FOREIGN KEY (purpose, source_key) REFERENCES sync_schedule(purpose, source_key),
  FOREIGN KEY (snapshot_id, source_key) REFERENCES okr_snapshots(snapshot_id, source_key),
  CHECK (purpose <> 'daily' OR (scheduled_at AT TIME ZONE 'Asia/Shanghai')::time = '00:00'),
  CHECK (snapshot_id IS NULL OR (job_id IS NOT NULL AND missed_at IS NULL)),
  CHECK (missed_at IS NULL OR missed_at >= scheduled_at)
);
CREATE INDEX sync_runs_schedule ON sync_runs(purpose, scheduled_at DESC);
