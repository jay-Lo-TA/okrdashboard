-- Private application state. A current snapshot alone never grants sharing.
ALTER TABLE app_state
  ADD COLUMN shared_source jsonb,
  ADD COLUMN share_revision integer NOT NULL DEFAULT 0,
  ADD COLUMN share_preview text,
  ADD COLUMN share_check jsonb;

-- Replacing a source or rewinding the pointer must not revive a past grant,
-- even if a later sync returns to the original Wiki target.
CREATE FUNCTION check_shared_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.share_preview := NULL;
  NEW.share_check := NULL;
  IF OLD.shared_source IS NOT NULL AND NOT EXISTS (
    SELECT FROM snapshots s JOIN okr_snapshots o ON o.snapshot_id=s.id
    JOIN okr_snapshots previous ON previous.snapshot_id=OLD.snapshot_id
    JOIN snapshots prior ON prior.id=previous.snapshot_id AND prior.created_at<s.created_at
    WHERE s.id=NEW.snapshot_id AND s.source_config_id::text=OLD.shared_source->>'configId'
      AND o.source_key=OLD.shared_source->>'sourceKey' AND o.source_key=s.data->>'sourceKey'
      AND o.source_scope='all_records' AND o.observed_at>=previous.observed_at
      AND o.observed_at<=clock_timestamp() AND o.read_started_at<=o.observed_at
      AND o.source_url=previous.source_url AND o.source_url=s.data->>'source'
  ) THEN
    NEW.shared_source := NULL;
    NEW.share_revision := OLD.share_revision + 1;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER check_shared_source BEFORE UPDATE OF snapshot_id ON app_state
  FOR EACH ROW WHEN (NEW.snapshot_id IS DISTINCT FROM OLD.snapshot_id)
  EXECUTE FUNCTION check_shared_source();
