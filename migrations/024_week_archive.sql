-- A non-null rule number binds the exact S02 settings. Unbound rows retain
-- all D06 checks, including Friday 07:00 and the original read deadline.
ALTER TABLE okr_week_rules ADD UNIQUE (source_key,rule_number,rule_version,statuses);
ALTER TABLE okr_week_versions
  ADD COLUMN rule_number int,
  ADD COLUMN capture_snapshot_id uuid,
  ADD COLUMN before_snapshot_id uuid,
  ADD COLUMN after_snapshot_id uuid,
  ADD COLUMN capture_timing text CHECK (capture_timing IN ('regular','delayed')),
  ADD FOREIGN KEY (source_key,rule_number,rule_version,statuses)
    REFERENCES okr_week_rules(source_key,rule_number,rule_version,statuses),
  ADD FOREIGN KEY (capture_snapshot_id,source_key) REFERENCES okr_snapshots(snapshot_id,source_key),
  ADD FOREIGN KEY (before_snapshot_id,source_key) REFERENCES okr_snapshots(snapshot_id,source_key),
  ADD FOREIGN KEY (after_snapshot_id,source_key) REFERENCES okr_snapshots(snapshot_id,source_key),
  ADD UNIQUE (id,capture_snapshot_id),
  DROP CONSTRAINT okr_week_versions_check,
  DROP CONSTRAINT okr_week_versions_check2,
  DROP CONSTRAINT okr_week_versions_check4,
  ADD CONSTRAINT week_period CHECK (CASE WHEN rule_number IS NULL THEN
    capture_snapshot_id IS NULL AND before_snapshot_id IS NULL AND after_snapshot_id IS NULL
    AND capture_timing IS NULL AND period_end - period_start = interval '168 hours'
    AND extract(isodow FROM period_end AT TIME ZONE 'Asia/Shanghai') = 5
    AND (period_end AT TIME ZONE 'Asia/Shanghai')::time = time '07:00'
  ELSE rule_version LIKE 'weekly:%' AND parent_id IS NULL AND kind <> 'correction'
    AND period_end - period_start BETWEEN interval '24 hours' AND interval '336 hours'
  END),
  ADD CONSTRAINT week_read CHECK (kind = 'gap' OR (
    due_snapshot_id IS NOT NULL AND log_snapshot_id IS NOT NULL
    AND read_started_at IS NOT NULL AND observed_at IS NOT NULL
    AND period_end <= read_started_at AND read_started_at <= observed_at
    AND CASE WHEN rule_number IS NULL THEN observed_at - period_end < interval '168 hours'
      ELSE capture_snapshot_id IS NOT NULL AND after_snapshot_id IS NOT NULL
        AND capture_timing IS NOT DISTINCT FROM kind
        AND CASE WHEN kind = 'regular' THEN
          due_snapshot_id = capture_snapshot_id AND after_snapshot_id = capture_snapshot_id
        ELSE before_snapshot_id IS NOT NULL AND due_snapshot_id = before_snapshot_id END
    END)),
  -- A gap can anchor a draft, but makes no claim about any log. This leaves
  -- the full capture key free if the missing proof is later recovered.
  ADD CONSTRAINT week_log_binding CHECK (CASE WHEN rule_number IS NOT NULL AND kind = 'gap'
    THEN log_snapshot_id IS NULL
    ELSE parent_id IS NOT NULL OR due_snapshot_id IS NOT DISTINCT FROM log_snapshot_id END);

-- A missing-run marker has no snapshot and cannot be bound to a report.
CREATE UNIQUE INDEX okr_week_pending_gap ON okr_week_versions(source_key,period_start,period_end,rule_version)
  WHERE rule_number IS NOT NULL AND kind = 'gap' AND capture_snapshot_id IS NOT NULL;

ALTER TABLE okr_log_created_times ADD UNIQUE (source_key,record_id,created_at,evidence_snapshot_id);
ALTER TABLE okr_week_logs
  ADD COLUMN log_created_at timestamptz,
  ADD COLUMN creation_snapshot_id uuid,
  ADD CHECK ((log_created_at IS NULL) = (creation_snapshot_id IS NULL)),
  ADD FOREIGN KEY (source_key,log_id,log_created_at,creation_snapshot_id)
    REFERENCES okr_log_created_times(source_key,record_id,created_at,evidence_snapshot_id);

CREATE TRIGGER protect_week_version BEFORE UPDATE OR DELETE ON okr_week_versions
  FOR EACH ROW WHEN (OLD.rule_number IS NOT NULL) EXECUTE FUNCTION protect_week_history();
CREATE FUNCTION protect_week_detail() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM okr_week_versions WHERE id=OLD.version_id AND rule_number IS NOT NULL) THEN
    RAISE EXCEPTION '统计周归档明细不可改写';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER protect_week_krs BEFORE UPDATE OR DELETE ON okr_week_krs
  FOR EACH ROW EXECUTE FUNCTION protect_week_detail();
CREATE TRIGGER protect_week_logs BEFORE UPDATE OR DELETE ON okr_week_logs
  FOR EACH ROW EXECUTE FUNCTION protect_week_detail();
CREATE TRIGGER protect_week_hits BEFORE UPDATE OR DELETE ON okr_week_hits
  FOR EACH ROW EXECUTE FUNCTION protect_week_detail();
