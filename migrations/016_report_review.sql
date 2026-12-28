-- Existing edits took effect immediately. New edits always have a root and an
-- ordinal, and remain private until their own publication event.
ALTER TABLE report_focus_edits
  ADD COLUMN original_report_id uuid REFERENCES reports(id),
  ADD COLUMN revision_number integer,
  ADD CHECK ((original_report_id IS NULL) = (revision_number IS NULL)),
  ADD CHECK (revision_number IS NULL OR (revision_number > 0 AND before_report_id <> after_report_id)),
  ADD UNIQUE (original_report_id,revision_number);
CREATE UNIQUE INDEX report_revision_successor ON report_focus_edits(before_report_id)
  WHERE original_report_id IS NOT NULL;

-- Invalidate even previews of a pointer that changed away and back. Updating
-- the graph alone must not invalidate an administrator's review.
ALTER TABLE app_state ADD COLUMN report_epoch bigint NOT NULL DEFAULT 0;
CREATE FUNCTION advance_report_epoch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.report_epoch := OLD.report_epoch + 1;
  RETURN NEW;
END;
$$;
CREATE TRIGGER report_pointer_changed BEFORE UPDATE OF report_id ON app_state
  FOR EACH ROW WHEN (NEW.report_id IS DISTINCT FROM OLD.report_id)
  EXECUTE FUNCTION advance_report_epoch();

ALTER TABLE reports ADD UNIQUE (id,week_version_id);
ALTER TABLE publications
  ADD COLUMN reviewer_id uuid REFERENCES admins(id),
  ADD COLUMN reviewed_at timestamptz,
  ADD COLUMN week_version_id uuid,
  ADD COLUMN publication_order bigint UNIQUE,
  ADD COLUMN preview_hash text,
  ADD FOREIGN KEY (report_id,week_version_id) REFERENCES reports(id,week_version_id),
  ADD CHECK (
    (reviewer_id IS NULL AND reviewed_at IS NULL AND publication_order IS NULL
      AND week_version_id IS NULL AND preview_hash IS NULL)
    OR (reviewer_id IS NOT NULL AND reviewed_at IS NOT NULL AND publication_order IS NOT NULL
      AND publication_order > 0 AND preview_hash IS NOT NULL AND admin_id IS NOT NULL
      AND report_id IS NOT NULL AND reviewed_at <= created_at)
  );
CREATE UNIQUE INDEX reviewed_once ON publications(report_id) WHERE reviewer_id IS NOT NULL;
CREATE INDEX publications_report ON publications(report_id);

-- A legacy focus edit is readable only along a proven publication chain.
-- No editedAt flag or live pointer, by itself, grants access.
CREATE VIEW published_reports AS
WITH RECURSIVE legacy(id,visible_at) AS (
  SELECT p.report_id,p.created_at FROM publications p JOIN reports r ON r.id=p.report_id
  WHERE p.reviewer_id IS NULL AND p.admin_id IS NOT NULL AND r.week_version_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM report_focus_edits e
      WHERE e.after_report_id=r.id AND e.original_report_id IS NOT NULL)
  UNION
  SELECT e.after_report_id,e.created_at FROM legacy l
  JOIN report_focus_edits e ON e.before_report_id=l.id AND e.original_report_id IS NULL
  JOIN reports b ON b.id=e.before_report_id
  JOIN reports a ON a.id=e.after_report_id
  WHERE e.created_at >= l.visible_at AND a.week_version_id IS NULL
    AND a.snapshot_id IS NOT DISTINCT FROM b.snapshot_id
    AND a.data->>'sourceReportId'=b.id::text
    AND a.data - ARRAY['meetingFocus','focus','sourceReportId','editedAt']
      = b.data - ARRAY['meetingFocus','focus','sourceReportId','editedAt']
)
SELECT r.* FROM reports r WHERE r.id IN (SELECT id FROM legacy)
  OR EXISTS (SELECT 1 FROM publications p WHERE p.report_id=r.id
    AND p.reviewer_id IS NOT NULL AND p.week_version_id IS NOT DISTINCT FROM r.week_version_id);

CREATE VIEW published_weeks AS
SELECT DISTINCT ON (v.source_key,v.rule_version,v.statuses,v.period_end)
  v.source_key,v.rule_version,v.statuses,v.period_start,v.period_end,
  p.report_id,p.week_version_id,p.publication_order,p.created_at AS published_at
FROM publications p JOIN okr_week_versions v ON v.id=p.week_version_id
WHERE p.reviewer_id IS NOT NULL AND v.kind <> 'gap'
ORDER BY v.source_key,v.rule_version,v.statuses,v.period_end,p.publication_order DESC;

CREATE VIEW report_review_state AS
SELECT r.id,base.id AS original_report_id,coalesce(last_edit.after_report_id,base.id) AS latest_report_id,
  coalesce(e.revision_number,0) AS revision_number,
  coalesce(a.report_id=pub.id,false) AS published,pub.id IS NOT NULL AS was_published,
  CASE
    WHEN pub.id IS NOT NULL THEN CASE WHEN a.report_id=r.id THEN 'current' ELSE 'history' END
    WHEN last_edit.after_report_id IS NOT NULL AND last_edit.after_report_id<>r.id THEN 'superseded'
    WHEN ((j.kind='report' AND j.status='succeeded' AND j.output->>'reportId'=base.id::text)
        OR (base.job_id IS NULL AND base.week_version_id IS NULL
          AND EXISTS (SELECT 1 FROM published_reports old WHERE old.id=base.id)))
      AND base.snapshot_id IS NOT NULL AND r.snapshot_id=base.snapshot_id
      AND r.week_version_id IS NOT DISTINCT FROM base.week_version_id THEN 'pending'
    ELSE 'unavailable'
  END AS review_status
FROM reports r CROSS JOIN app_state a
LEFT JOIN report_focus_edits e ON e.after_report_id=r.id AND e.original_report_id IS NOT NULL
JOIN reports base ON base.id=coalesce(e.original_report_id,r.id)
LEFT JOIN jobs j ON j.id=base.job_id
LEFT JOIN LATERAL (
  SELECT after_report_id FROM report_focus_edits
  WHERE original_report_id=base.id ORDER BY revision_number DESC LIMIT 1
) last_edit ON true
LEFT JOIN published_reports pub ON pub.id=r.id;
