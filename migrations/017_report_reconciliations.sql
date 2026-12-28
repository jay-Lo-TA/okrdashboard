-- Reconciliation never changes a report, publication, edit, or live pointer.
CREATE TABLE report_reconciliations (
  report_id uuid PRIMARY KEY REFERENCES reports(id),
  source_key text,
  classification text NOT NULL CHECK (classification IN ('friday','dates','draft','gap')),
  visibility text NOT NULL CHECK (visibility IN ('legacy-publication','legacy-edit','reviewed','draft')),
  reason text NOT NULL,
  original_stats jsonb,
  recomputed_stats jsonb,
  week_version_id uuid,
  FOREIGN KEY (week_version_id,source_key) REFERENCES okr_week_versions(id,source_key),
  CHECK ((classification='friday') = (week_version_id IS NOT NULL)),
  CHECK (classification NOT IN ('friday','dates') OR (
    visibility <> 'draft' AND source_key IS NOT NULL AND original_stats IS NOT NULL
    AND recomputed_stats IS NOT NULL AND original_stats = recomputed_stats))
);
CREATE INDEX report_reconciliations_week ON report_reconciliations(week_version_id)
  WHERE week_version_id IS NOT NULL;

-- D08A is the authority for both direct releases and the legacy edit chain.
-- Use event time, never generation, capture, or backfill order.
CREATE VIEW legacy_report_releases AS
SELECT r.id AS report_id,event.*
FROM published_reports r
JOIN LATERAL (
  SELECT p.created_at AS published_at,p.publication_order,
    CASE WHEN p.reviewer_id IS NULL THEN 'legacy-publication' ELSE 'reviewed' END AS visibility
  FROM publications p WHERE p.report_id=r.id AND p.admin_id IS NOT NULL
  UNION ALL
  SELECT e.created_at,NULL::bigint,'legacy-edit'
  FROM report_focus_edits e WHERE e.after_report_id=r.id AND e.original_report_id IS NULL
    AND r.data->>'sourceReportId'=e.before_report_id::text
  ORDER BY publication_order DESC NULLS LAST,published_at DESC
  LIMIT 1
) event ON true
WHERE r.week_version_id IS NULL;

-- Native reviews (including corrections) always outrank the historical import.
-- Recheck visibility on read. An audit row is never itself an access grant.
CREATE VIEW reconciled_weeks AS
SELECT DISTINCT ON (source_key,rule_version,statuses,period_end)
  source_key,rule_version,statuses,period_start,period_end,report_id,
  week_version_id,publication_order,published_at
FROM (
  SELECT w.*,true AS native,false AS immediate_edit FROM published_weeks w
  UNION ALL
  SELECT v.source_key,v.rule_version,v.statuses,v.period_start,v.period_end,
    a.report_id,v.id,p.publication_order,p.published_at,false,p.visibility='legacy-edit'
  FROM report_reconciliations a
  JOIN legacy_report_releases p USING(report_id)
  JOIN okr_week_versions v ON v.id=a.week_version_id
  JOIN reports r ON r.id=a.report_id AND r.snapshot_id=v.due_snapshot_id
  WHERE a.classification='friday' AND v.kind IN ('regular','delayed')
    AND v.stats=a.recomputed_stats
) candidates
ORDER BY source_key,rule_version,statuses,period_end,native DESC,
  publication_order DESC NULLS LAST,published_at DESC,immediate_edit DESC,report_id;
