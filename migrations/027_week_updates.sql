-- A content refresh is a revision, never a second frozen week or capture.
CREATE TABLE okr_week_updates (
  job_id uuid PRIMARY KEY REFERENCES jobs(id),
  attempt bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  source_key text NOT NULL,
  week_version_id uuid NOT NULL,
  base_report_id uuid NOT NULL,
  admin_id uuid NOT NULL REFERENCES admins(id),
  preview_hash text NOT NULL,
  config_id uuid NOT NULL REFERENCES configurations(id),
  snapshot_id uuid UNIQUE,
  record_ids text[],
  report_id uuid UNIQUE,
  changed_ids text[],
  suggestions jsonb,
  report_hash bytea,
  FOREIGN KEY (week_version_id,source_key) REFERENCES okr_week_versions(id,source_key),
  FOREIGN KEY (base_report_id,week_version_id) REFERENCES reports(id,week_version_id),
  FOREIGN KEY (snapshot_id,source_key) REFERENCES okr_snapshots(snapshot_id,source_key),
  FOREIGN KEY (report_id,week_version_id) REFERENCES reports(id,week_version_id),
  CHECK ((snapshot_id IS NULL) = (record_ids IS NULL)),
  CHECK ((report_id IS NULL) = (suggestions IS NULL) AND (report_id IS NULL) = (changed_ids IS NULL)
    AND (report_id IS NULL) = (report_hash IS NULL)),
  CHECK (report_id IS NULL OR (snapshot_id IS NOT NULL AND report_id <> base_report_id))
);
CREATE INDEX week_update_attempts ON okr_week_updates(week_version_id,attempt DESC);

-- Changed KRs point to the new observation. Reused KRs retain their exact
-- log references, including after further manual revisions and publications.
CREATE TABLE okr_week_update_hits (
  update_snapshot_id uuid NOT NULL REFERENCES okr_week_updates(snapshot_id),
  kr_id text NOT NULL,
  log_id text NOT NULL,
  log_snapshot_id uuid NOT NULL,
  PRIMARY KEY (update_snapshot_id,kr_id,log_id),
  FOREIGN KEY (log_snapshot_id,log_id,kr_id) REFERENCES okr_log_krs(snapshot_id,log_id,kr_id)
);
CREATE TRIGGER protect_week_update_hits BEFORE UPDATE OR DELETE ON okr_week_update_hits
  FOR EACH ROW EXECUTE FUNCTION protect_week_history();
CREATE TRIGGER protect_completed_update BEFORE UPDATE OR DELETE ON okr_week_updates
  FOR EACH ROW WHEN (OLD.report_id IS NOT NULL) EXECUTE FUNCTION protect_week_history();
