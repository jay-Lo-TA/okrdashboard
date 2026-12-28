-- Keep D09's precedence but retain every authorized release for pinned evidence.
-- Restricting the candidates by event time must still allow an earlier review.
CREATE VIEW week_releases AS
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
  WHERE p.reviewer_id IS NOT NULL AND v.kind <> 'gap'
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

CREATE OR REPLACE VIEW reconciled_weeks AS
SELECT source_key,rule_version,statuses,period_start,period_end,report_id,
  week_version_id,publication_order,published_at
FROM week_releases WHERE precedence=1;
