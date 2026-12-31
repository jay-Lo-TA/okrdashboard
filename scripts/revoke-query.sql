-- After disabling the login and draining its sessions. Leave database hardening in place.
BEGIN;
SET LOCAL search_path = pg_catalog;
DO $$
DECLARE
  reader oid := to_regrole('okr_query');
  view_owner oid := to_regrole('okr_query_owner');
  api oid := to_regnamespace('query_api');
BEGIN
  IF current_setting('okr.dedicated_database') <> current_database()
    OR EXISTS (SELECT FROM pg_stat_activity WHERE usename IN ('okr_query','okr_query_owner'))
  THEN RAISE EXCEPTION 'Check target and sessions before removal'; END IF;

  -- A completed removal leaves the database and schema defaults hardened.
  IF reader IS NULL AND view_owner IS NULL AND api IS NULL THEN
    IF to_regclass('public.query_shared_cells') IS NOT NULL OR to_regclass('public.query_shared') IS NOT NULL OR to_regclass('public.schema_migrations') IS NULL OR to_regclass('public.query_week_counts') IS NOT NULL OR to_regclass('public.query_due') IS NOT NULL
      OR EXISTS (SELECT FROM pg_database d,aclexplode(coalesce(d.datacl,acldefault('d',d.datdba)))
        WHERE datname=current_database() AND grantee=0 AND privilege_type='TEMPORARY')
      OR EXISTS (SELECT FROM pg_namespace n,aclexplode(n.nspacl)
        WHERE nspname='public' AND grantee=0 AND privilege_type='USAGE')
    THEN RAISE EXCEPTION 'Unexpected database state after removal'; END IF;
    RETURN;
  END IF;
  IF reader IS NULL OR view_owner IS NULL OR api IS NULL
    OR (SELECT rolcanlogin FROM pg_roles WHERE oid=reader)
    OR (SELECT nspowner FROM pg_namespace WHERE oid=api) <> view_owner
    OR EXISTS (SELECT FROM pg_class WHERE relnamespace=api AND relowner<>view_owner)
  THEN RAISE EXCEPTION 'Check target, ownership and login before removal'; END IF;
  IF (SELECT ok FROM query_api.isolated) IS NOT TRUE
  THEN RAISE EXCEPTION 'Check target permissions before removal'; END IF;

  IF to_regclass('query_api.okr_week_krs') IS NOT NULL THEN
    IF NOT EXISTS (SELECT FROM pg_class c JOIN pg_class m ON m.relowner=c.relowner
      WHERE c.oid=to_regclass('public.query_due') AND m.oid='public.schema_migrations'::regclass)
    THEN RAISE EXCEPTION 'Check roster owner before removal'; END IF;
    DROP VIEW query_api.progress_logs,query_api.sync_schedule,
      query_api.app_state,
      query_api.okr_week_rules,
      query_api.week_releases,
      query_api.okr_week_versions,
      query_api.okr_week_krs,
      query_api.okr_week_hits,
      query_api.okr_week_logs,
      query_api.okr_week_updates,
      query_api.okr_week_update_hits,
      query_api.okr_week_supplements,
      query_api.okr_logs,
      query_api.okr_log_created_times,
      query_api.okr_log_krs,
      query_api.okr_snapshots,
      query_api.okr_nodes,
      query_api.okr_edges,
      query_api.okr_node_people,
      query_api.published_reports,
      query_api.report_focus_edits,
      query_api.report_pages,
      query_api.report_page_krs,
      query_api.report_reconciliations,
      query_api.publications,
      query_api.legacy_report_releases;
    DROP VIEW public.query_due;
  END IF;
  IF to_regclass('query_api.filtered_statistics') IS NOT NULL THEN
    IF NOT EXISTS (SELECT FROM pg_class c JOIN pg_class m ON m.relowner=c.relowner
      WHERE c.oid=to_regclass('public.query_week_counts') AND m.oid='public.schema_migrations'::regclass)
    THEN RAISE EXCEPTION 'Check aggregate owner before removal'; END IF;
    DROP VIEW query_api.filtered_statistics;
    DROP VIEW public.query_week_counts;
  END IF;
  IF to_regclass('query_api.shared_snapshot') IS NOT NULL THEN
    IF NOT EXISTS (SELECT FROM pg_class c JOIN pg_class m ON m.relowner=c.relowner
      WHERE c.oid=to_regclass('public.query_shared') AND m.oid='public.schema_migrations'::regclass)
    THEN RAISE EXCEPTION 'Check shared view owner before removal'; END IF;
    DROP VIEW query_api.shared_logs,query_api.shared_nodes,query_api.shared_people,query_api.shared_snapshot;
    IF to_regclass('public.query_shared_cells') IS NOT NULL THEN
      IF NOT EXISTS (SELECT FROM pg_class c JOIN pg_class m ON m.relowner=c.relowner
        WHERE c.oid=to_regclass('public.query_shared_cells') AND m.oid='public.schema_migrations'::regclass)
      THEN RAISE EXCEPTION 'Check shared cells owner before removal'; END IF;
      DROP VIEW public.query_shared_cells;
    END IF;
    DROP VIEW public.query_shared;
  END IF;
  DROP VIEW IF EXISTS query_api.author_counts;
  DROP VIEW query_api.progress,query_api.nodes,query_api.edges,query_api.people,
    query_api.statistics,query_api.analysis,query_api.focus,query_api.logs,query_api.authors,
    query_api.log_details,query_api.published,query_api.active,query_api.isolated;
  DROP SCHEMA query_api;
  REVOKE SELECT ON ALL TABLES IN SCHEMA public FROM okr_query_owner;
  REVOKE USAGE ON SCHEMA public FROM okr_query_owner;
  EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM okr_query',current_database());
  DROP ROLE okr_query,okr_query_owner;
END $$;
COMMIT;
