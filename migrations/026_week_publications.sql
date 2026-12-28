-- A captured V1.1 gap can be reviewed. Keep the V1 gap exclusion and the
-- original precedence of corrections, reconciliations and pinned releases.
CREATE OR REPLACE VIEW week_releases AS
SELECT source_key,rule_version,statuses,period_start,period_end,report_id,
  week_version_id,publication_order,published_at,
  row_number() OVER (
    PARTITION BY source_key,rule_version,statuses,period_end
    ORDER BY native DESC,publication_order DESC NULLS LAST,
      published_at DESC,immediate_edit DESC,report_id
  ) AS precedence
FROM (
  SELECT v.source_key,v.rule_version,v.statuses,v.period_start,v.period_end,
    p.report_id,p.week_version_id,p.publication_order,p.created_at AS published_at,
    true AS native,false AS immediate_edit
  FROM publications p JOIN okr_week_versions v ON v.id=p.week_version_id
  WHERE p.reviewer_id IS NOT NULL AND (v.kind <> 'gap' OR (v.rule_number IS NOT NULL AND v.capture_snapshot_id IS NOT NULL))
  UNION ALL
  SELECT v.source_key,v.rule_version,v.statuses,v.period_start,v.period_end,
    a.report_id,v.id,p.publication_order,p.published_at,false,p.visibility='legacy-edit'
  FROM report_reconciliations a
  JOIN legacy_report_releases p USING(report_id)
  JOIN okr_week_versions v ON v.id=a.week_version_id
  JOIN reports r ON r.id=a.report_id AND r.snapshot_id=v.due_snapshot_id
  WHERE a.classification='friday' AND v.kind IN ('regular','delayed')
    AND v.stats=a.recomputed_stats
) candidates;

CREATE OR REPLACE VIEW published_weeks AS
SELECT w.source_key,w.rule_version,w.statuses,w.period_start,w.period_end,
  w.report_id,w.week_version_id,w.publication_order,w.published_at
FROM week_releases w JOIN reports r ON r.id=w.report_id AND r.week_version_id=w.week_version_id
WHERE w.precedence=1;

-- Reserve the next order across both kinds of publication under the app_state
-- lock. The legacy pointer epoch advances only on changes to that pointer.
CREATE OR REPLACE FUNCTION advance_report_epoch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.report_epoch := greatest(OLD.report_epoch + 1, (SELECT max(publication_order) FROM publications));
  RETURN NEW;
END;
$$;

-- Only an existing, authorized weekly release can initialize the new pointer.
-- Leave the previous dashboard and all publication records untouched.
CREATE TABLE okr_week_current (
  source_key text PRIMARY KEY,
  report_id uuid REFERENCES reports(id),
  version bigint NOT NULL DEFAULT 0
);
INSERT INTO okr_week_current(source_key,report_id)
SELECT r.source_key,w.report_id FROM okr_week_rules r CROSS JOIN app_state a
LEFT JOIN week_releases w ON w.report_id=a.report_id AND w.source_key=r.source_key
WHERE r.rule_number=1;
CREATE FUNCTION initialize_week_current() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO okr_week_current(source_key,report_id)
  SELECT NEW.source_key,w.report_id FROM app_state a
  LEFT JOIN week_releases w ON w.report_id=a.report_id AND w.source_key=NEW.source_key;
  RETURN NEW;
END;
$$;
CREATE TRIGGER initialize_week_pointer AFTER INSERT ON okr_week_rules
  FOR EACH ROW WHEN (NEW.rule_number=1) EXECUTE FUNCTION initialize_week_current();

-- The revision lineage remains independent of which version the dashboard pins.
CREATE OR REPLACE VIEW report_review_state AS
SELECT v.id,v.original_report_id,v.latest_report_id,v.revision_number,
  CASE WHEN c.source_key IS NULL THEN v.published
    ELSE v.was_published AND coalesce(c.report_id=r.id,false) END AS published,v.was_published,
  CASE WHEN v.review_status='pending' AND d.superseded THEN 'superseded'
    WHEN c.source_key IS NOT NULL AND v.was_published THEN
      CASE WHEN c.report_id=r.id THEN 'current' ELSE 'history' END
    ELSE v.review_status END AS review_status,c.source_key AS week_source
FROM report_revision_state v JOIN reports r ON r.id=v.id
LEFT JOIN friday_drafts d ON d.week_version_id=r.week_version_id
LEFT JOIN report_reconciliations a ON a.report_id=v.original_report_id AND a.classification='friday'
LEFT JOIN okr_week_versions w ON w.id=coalesce(r.week_version_id,a.week_version_id)
LEFT JOIN okr_week_current c ON c.source_key=w.source_key;
