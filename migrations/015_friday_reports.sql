-- Binding the Friday model is independent of chat, trials and calendar reports.
CREATE TABLE friday_report_settings (
  id int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  model_id uuid NOT NULL REFERENCES configurations(id),
  workflow_id uuid NOT NULL REFERENCES configurations(id)
);

-- One durable generation request per evidence version. Bind the selected
-- configuration at capture, or on first dispatch if it was not configured yet.
ALTER TABLE sync_runs ADD UNIQUE (id,snapshot_id);
CREATE TABLE friday_drafts (
  week_version_id uuid PRIMARY KEY,
  sync_run_id uuid NOT NULL,
  snapshot_id uuid NOT NULL,
  model_id uuid REFERENCES configurations(id),
  workflow_id uuid REFERENCES configurations(id),
  job_id uuid UNIQUE REFERENCES jobs(id),
  CHECK ((model_id IS NULL) = (workflow_id IS NULL)),
  CHECK (job_id IS NULL OR model_id IS NOT NULL),
  FOREIGN KEY (sync_run_id,snapshot_id) REFERENCES sync_runs(id,snapshot_id),
  FOREIGN KEY (week_version_id,snapshot_id) REFERENCES okr_week_versions(id,due_snapshot_id),
  UNIQUE (week_version_id,job_id)
);
CREATE INDEX friday_pending ON friday_drafts(sync_run_id) WHERE job_id IS NULL;
CREATE INDEX friday_interrupted ON jobs(created_at)
  WHERE kind='report' AND status='interrupted' AND input ? 'weekVersionId';

INSERT INTO friday_drafts(week_version_id,sync_run_id,snapshot_id)
SELECT v.id,r.id,r.snapshot_id FROM sync_runs r
JOIN okr_week_versions v ON v.id=r.week_version_id
WHERE r.purpose='friday' AND v.kind IN ('regular','delayed');

-- A future human revision can retain the evidence version without taking a job ID.
ALTER TABLE reports
  ADD COLUMN week_version_id uuid,
  ADD CHECK (week_version_id IS NULL OR snapshot_id IS NOT NULL),
  ADD FOREIGN KEY (week_version_id,snapshot_id) REFERENCES okr_week_versions(id,due_snapshot_id),
  ADD FOREIGN KEY (week_version_id,job_id) REFERENCES friday_drafts(week_version_id,job_id);
CREATE INDEX reports_week ON reports(week_version_id) WHERE week_version_id IS NOT NULL;
