-- A disabled plan keeps its calendar cursor. Each elapsed slot is recorded
-- under the settings in effect before the next administrator change.
ALTER TABLE sync_schedule
  DROP CONSTRAINT sync_schedule_check,
  DROP CONSTRAINT sync_schedule_check1,
  ADD COLUMN daily_time text NOT NULL DEFAULT '00:00'
    CHECK (daily_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  ADD COLUMN ai_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN disabled_until timestamptz,
  ADD COLUMN next_rule_number int,
  ADD FOREIGN KEY (source_key,next_rule_number) REFERENCES okr_week_rules(source_key,rule_number),
  ADD CHECK (purpose <> 'daily' OR (next_run_at AT TIME ZONE 'Asia/Shanghai')::time = daily_time::time),
  ADD CHECK (purpose <> 'friday' OR next_rule_number IS NOT NULL OR (
    extract(isodow FROM next_run_at AT TIME ZONE 'Asia/Shanghai') = 5 AND
    (next_run_at AT TIME ZONE 'Asia/Shanghai')::time = time '07:00'
  ));

-- Exactly one slot per purpose may share a read. Old weeks still require their
-- due snapshot. New weeks use the actual capture, even if the roster is older.
ALTER TABLE okr_week_versions ADD UNIQUE (id,rule_number,period_start);
ALTER TABLE sync_runs
  DROP CONSTRAINT sync_runs_check,
  DROP CONSTRAINT sync_runs_check3,
  DROP CONSTRAINT sync_runs_job_id_key,
  DROP CONSTRAINT sync_runs_snapshot_id_key,
  DROP CONSTRAINT sync_runs_week_version_id_snapshot_id_fkey,
  ADD UNIQUE (purpose,job_id),
  ADD UNIQUE (purpose,snapshot_id),
  ADD COLUMN manual boolean NOT NULL DEFAULT false,
  ADD COLUMN missed_reason text CHECK (missed_reason IN ('disabled','limit','expired')),
  ADD COLUMN rule_number int,
  ADD COLUMN period_start timestamptz,
  ADD COLUMN legacy_snapshot_id uuid GENERATED ALWAYS AS (CASE WHEN rule_number IS NULL THEN snapshot_id END) STORED,
  ADD COLUMN capture_snapshot_id uuid GENERATED ALWAYS AS (CASE WHEN rule_number IS NOT NULL THEN snapshot_id END) STORED,
  ADD FOREIGN KEY (source_key,rule_number) REFERENCES okr_week_rules(source_key,rule_number),
  ADD FOREIGN KEY (week_version_id,rule_number,period_start) REFERENCES okr_week_versions(id,rule_number,period_start),
  ADD FOREIGN KEY (week_version_id,legacy_snapshot_id) REFERENCES okr_week_versions(id,due_snapshot_id),
  ADD FOREIGN KEY (week_version_id,capture_snapshot_id) REFERENCES okr_week_versions(id,capture_snapshot_id),
  ADD CHECK (purpose <> 'daily' OR manual OR date_trunc('minute',scheduled_at)=scheduled_at),
  ADD CHECK (CASE WHEN rule_number IS NULL THEN period_start IS NULL AND (purpose <> 'friday' OR (
    extract(isodow FROM scheduled_at AT TIME ZONE 'Asia/Shanghai') = 5 AND
    (scheduled_at AT TIME ZONE 'Asia/Shanghai')::time = time '07:00'
  )) ELSE purpose='friday' AND period_start IS NOT NULL AND scheduled_at > period_start
    AND (week_version_id IS NULL OR snapshot_id IS NOT NULL) END);

-- When an unpublished gap is resolved, keep its report and revisions but
-- permit only the replacement evidence to have an active generation request.
ALTER TABLE friday_drafts
  DROP CONSTRAINT friday_drafts_sync_run_id_snapshot_id_fkey,
  ADD COLUMN capture_snapshot_id uuid,
  ADD COLUMN run_snapshot_id uuid GENERATED ALWAYS AS (coalesce(capture_snapshot_id,snapshot_id)) STORED,
  ADD COLUMN superseded boolean NOT NULL DEFAULT false,
  ADD COLUMN previous_report_id uuid REFERENCES reports(id),
  ADD FOREIGN KEY (sync_run_id,run_snapshot_id) REFERENCES sync_runs(id,snapshot_id),
  ADD FOREIGN KEY (week_version_id,capture_snapshot_id) REFERENCES okr_week_versions(id,capture_snapshot_id);
CREATE UNIQUE INDEX weekly_active_draft ON friday_drafts(sync_run_id)
  WHERE capture_snapshot_id IS NOT NULL AND NOT superseded;

-- Preserve the original revision chain and hide obsolete gap drafts from
-- the pending list, including the last human edit of a superseded draft.
ALTER VIEW report_review_state RENAME TO report_revision_state;
CREATE VIEW report_review_state AS
SELECT v.id,v.original_report_id,v.latest_report_id,v.revision_number,v.published,v.was_published,
  CASE WHEN v.review_status='pending' AND d.superseded THEN 'superseded' ELSE v.review_status END AS review_status
FROM report_revision_state v JOIN reports r ON r.id=v.id
LEFT JOIN friday_drafts d ON d.week_version_id=r.week_version_id;
