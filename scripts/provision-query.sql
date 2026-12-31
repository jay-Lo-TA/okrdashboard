-- DBA only, in a dedicated instance. See docs/QUERY-DATABASE.md before running.
BEGIN;
SET LOCAL search_path = pg_catalog;
DO $$
DECLARE
  app regrole := current_setting('okr.application_role')::regrole;
  migrator regrole := (SELECT relowner FROM pg_class WHERE oid='public.schema_migrations'::regclass);
  routine regprocedure;
BEGIN
  IF current_setting('server_version_num')::int / 10000 <> 18
    OR current_setting('okr.dedicated_database') <> current_database()
    OR EXISTS (SELECT FROM pg_database WHERE NOT datistemplate AND datname <> current_database())
    OR app=migrator
    OR EXISTS (SELECT FROM pg_roles WHERE rolname !~ '^pg_' AND oid NOT IN (app,migrator)
      AND rolname NOT IN ('okr_query','okr_query_owner',current_user))
    OR EXISTS (SELECT FROM pg_roles WHERE oid IN (app,migrator)
      AND (NOT rolcanlogin OR rolsuper OR rolcreaterole OR rolname IN ('okr_query','okr_query_owner')))
  THEN RAISE EXCEPTION 'Dedicated database and unprivileged application/migration accounts required'; END IF;

  IF to_regnamespace('query_api') IS NULL THEN
    CREATE ROLE okr_query NOLOGIN NOINHERIT;
    CREATE ROLE okr_query_owner NOLOGIN NOINHERIT;
    CREATE SCHEMA query_api AUTHORIZATION okr_query_owner;
  ELSIF (SELECT nspowner FROM pg_namespace WHERE nspname='query_api') <> 'okr_query_owner'::regrole
    OR to_regclass('query_api.isolated') IS NULL
  THEN RAISE EXCEPTION 'Unexpected query schema'; END IF;

  -- Preserve the two existing principals' effective rights before removing defaults.
  IF EXISTS (SELECT FROM aclexplode((SELECT coalesce(datacl,acldefault('d',datdba))
      FROM pg_database WHERE datname=current_database())) WHERE grantee=0 AND privilege_type='TEMPORARY') THEN
    EXECUTE format('GRANT TEMP ON DATABASE %I TO %s,%s',current_database(),app,migrator);
    EXECUTE format('REVOKE TEMP ON DATABASE %I FROM PUBLIC',current_database());
  END IF;
  IF EXISTS (SELECT FROM pg_namespace n,aclexplode(n.nspacl)
      WHERE n.nspname='public' AND grantee=0 AND privilege_type='USAGE') THEN
    EXECUTE format('GRANT USAGE ON SCHEMA public TO %s,%s',app,migrator);
    REVOKE USAGE ON SCHEMA public FROM PUBLIC;
  END IF;
  FOR routine IN
    SELECT p.oid FROM pg_proc p,aclexplode(coalesce(p.proacl,acldefault('f',p.proowner)))
    WHERE grantee=0 AND privilege_type='EXECUTE' AND
      (pronamespace='public'::regnamespace OR (pronamespace='pg_catalog'::regnamespace
       AND proname IN ('lo_create','lo_creat','lo_from_bytea','lo_put','lowrite','lo_unlink',
                       'lo_truncate','lo_truncate64','pg_logical_emit_message','pg_notify')))
  LOOP
    EXECUTE format('GRANT EXECUTE ON ROUTINE %s TO %s,%s',routine,app,migrator);
    EXECUTE format('REVOKE EXECUTE ON ROUTINE %s FROM PUBLIC',routine);
  END LOOP;
  IF EXISTS (SELECT FROM aclexplode(coalesce((SELECT defaclacl FROM pg_default_acl
      WHERE defaclrole=migrator AND defaclnamespace=0 AND defaclobjtype='f'),acldefault('f',migrator)))
      WHERE grantee=0 AND privilege_type='EXECUTE') THEN
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %s GRANT EXECUTE ON FUNCTIONS TO %s',migrator,app);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %s REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC',migrator);
  END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO okr_query',current_database());

  -- Use the migration owner's existing access for the aggregate. Neither
  -- query role needs permission to read the frozen roster table.
  IF to_regclass('public.query_week_counts') IS NOT NULL AND (
    to_regclass('query_api.filtered_statistics') IS NULL OR
    (SELECT relowner FROM pg_class WHERE oid=to_regclass('public.query_week_counts'))<>migrator)
  THEN RAISE EXCEPTION 'Unexpected aggregate view'; END IF;
  IF to_regclass('public.query_due') IS NOT NULL AND (
    to_regclass('query_api.okr_week_krs') IS NULL OR
    (SELECT relowner FROM pg_class WHERE oid=to_regclass('public.query_due'))<>migrator)
  THEN RAISE EXCEPTION 'Unexpected roster view'; END IF;
  IF to_regclass('public.query_shared') IS NOT NULL AND (
    to_regclass('query_api.shared_snapshot') IS NULL OR
    (SELECT relowner FROM pg_class WHERE oid=to_regclass('public.query_shared'))<>migrator)
  THEN RAISE EXCEPTION 'Unexpected shared view'; END IF;
  IF to_regclass('public.query_shared_cells') IS NOT NULL AND (
    to_regclass('query_api.shared_snapshot') IS NULL OR
    (SELECT relowner FROM pg_class WHERE oid=to_regclass('public.query_shared_cells'))<>migrator)
  THEN RAISE EXCEPTION 'Unexpected shared cells view'; END IF;
  EXECUTE format('SET LOCAL ROLE %s',migrator);
END $$;

CREATE OR REPLACE VIEW public.query_week_counts WITH (security_barrier) AS
WITH roster AS (
  SELECT d.version_id,d.kr_id,
    CASE WHEN p.node_id IS NULL THEN 'unassigned' ELSE coalesce('person:'||p.person_id,'unknown') END AS owner_key,
    department.dept,EXISTS (SELECT FROM public.okr_week_hits h
      WHERE h.version_id=d.version_id AND h.kr_id=d.kr_id) AS filled
  FROM public.okr_week_krs d
  JOIN public.okr_nodes n ON n.snapshot_id=d.due_snapshot_id AND n.record_id=d.kr_id
  LEFT JOIN public.okr_node_people p ON p.snapshot_id=d.due_snapshot_id AND p.node_id=d.kr_id AND p.role='owner'
  CROSS JOIN LATERAL unnest(CASE WHEN n.dept='' THEN ARRAY[''] ELSE string_to_array(n.dept,'；') END) AS department(dept)
  WHERE EXISTS (SELECT FROM public.week_releases w WHERE w.week_version_id=d.version_id
    AND w.period_end<=statement_timestamp() AND w.published_at<=statement_timestamp())
)
SELECT version_id,owner_key,dept,count(DISTINCT kr_id) AS total,
  count(DISTINCT kr_id) FILTER (WHERE filled) AS filled
FROM roster GROUP BY version_id,GROUPING SETS ((owner_key),(dept),(owner_key,dept));
CREATE OR REPLACE VIEW public.query_due WITH (security_barrier) AS
SELECT version_id,kr_id,due_snapshot_id FROM public.okr_week_krs d WHERE EXISTS (
  SELECT FROM public.week_releases w WHERE w.week_version_id=d.version_id
    AND w.period_end<=statement_timestamp() AND w.published_at<=statement_timestamp());
-- The migration owner checks the opt-in without granting either query role
-- access to configuration, draft, grant or verification columns.
CREATE OR REPLACE VIEW public.query_shared WITH (security_barrier) AS
SELECT a.snapshot_id,a.share_revision,o.source_key,o.observed_at,
  c.data#>>'{tables,logs,progressUnit}' AS log_unit,
  -- Remove credentials before projection, including credentials embedded
  -- in prose. Keep ordinary links and other text in the same field.
  '(https?://[^[:space:]/；]*@[^[:space:]；]+|https?://[^[:space:]；]*[?&#][^[:space:]；]*(signature|sig|credential|token|secret|password|api[_-]?key|auth|policy)=[^[:space:]；]*|(authorization|cookie|password|token|secret|api[_-]?key|signature|凭证|密钥|密码)[[:space:]]*[:=：][^；\n\r]*|bearer[[:space:]]+[^[:space:]；]+)'::text AS sensitive,
  c.data#>>'{tables,objectives,progressUnit}' AS objective_unit,
  c.data#>>'{tables,keyResults,progressUnit}' AS kr_unit
FROM public.app_state a JOIN public.snapshots s ON s.id=a.snapshot_id
JOIN public.okr_snapshots o USING(snapshot_id)
JOIN public.configurations c ON c.id=s.source_config_id AND c.kind='source'
WHERE a.id=1 AND a.share_check IS NULL AND o.source_scope='all_records'
  AND NOT s.data ? 'sharedProjectionInvalid'
  AND o.read_started_at<=o.observed_at AND o.observed_at<=statement_timestamp()
  AND s.data->>'source'=o.source_url AND o.source_url=c.data->>'url'
  AND s.data->>'sourceKey'=o.source_key AND o.source_key ~ '^feishu:[a-f0-9]{64}$'
  AND a.shared_source->>'sourceKey'=o.source_key
  AND a.shared_source->>'configId'=c.id::text AND a.shared_source->'version'=to_jsonb(c.version)
  -- Compact JSONB in its database key order, preserving spaces in strings.
  AND a.shared_source->>'mapping'=encode(sha256(convert_to(regexp_replace(
    jsonb_build_array(c.data->'url',c.data->'appId',c.data->'tables')::text,
    '("(?:[^"\\]|\\.)*")|([,:]) ', '\1\2','g'),'UTF8')),'hex')
  AND NOT EXISTS (SELECT FROM public.configurations WHERE kind='source' AND version>c.version)
  AND NOT EXISTS (SELECT FROM public.snapshots WHERE source_config_id=c.id AND id<>s.id AND created_at>=s.created_at);
-- Replay the mapped cells of just the authorised capture. This private
-- view also covers captures predating the writer's consistency check.
CREATE OR REPLACE VIEW public.query_shared_cells WITH (security_barrier) AS
WITH RECURSIVE capture AS MATERIALIZED (
  SELECT b.snapshot_id,s.data->'raw' AS raw,s.data#>'{catalog,tables}' AS catalog,c.data->'tables' AS bindings
  FROM public.query_shared b JOIN public.snapshots s ON s.id=b.snapshot_id
  JOIN public.configurations c ON c.id=s.source_config_id
), fields AS MATERIALIZED (
  SELECT t->>'table_id' AS table_id,f->>'field_id' AS field_id,f->>'type' AS kind,f#>'{property,options}' AS options
  FROM capture CROSS JOIN LATERAL jsonb_array_elements(catalog) t
  CROSS JOIN LATERAL jsonb_array_elements(t->'fields') f
), options AS MATERIALIZED (
  SELECT table_id,field_id,o->>'id' AS id,o->>'name' AS name
  FROM fields CROSS JOIN LATERAL jsonb_array_elements(nullif(options,'null')) o
), records AS MATERIALIZED (
  SELECT snapshot_id,role_name,item->>'record_id' AS record_id,item->'fields' AS cells
  FROM capture CROSS JOIN (VALUES ('objectives'),('keyResults'),('people'),('logs')) roles(role_name)
  CROSS JOIN LATERAL jsonb_array_elements(raw->role_name) item
), parts AS (
  -- Mirror Feishu text/refs: keep array order at every nesting level,
  -- including rich text, formula users and wrapped linked-record arrays.
  SELECT role_name,record_id,k,is_ref,ARRAY[]::bigint[] AS path,val
  FROM records CROSS JOIN LATERAL jsonb_each(cells) f(k,val)
  CROSS JOIN (VALUES (true),(false)) mode(is_ref)
  WHERE CASE WHEN is_ref THEN k IN ('parentIds','krIds','objectiveIds','parentResultIds','author','owner','assistants')
    ELSE k IN ('name','dept','status','title','description','measure','dataSource','progress','owner','assistants',
      'body','author','reportedProgress') END
  UNION ALL
  SELECT role_name,record_id,k,is_ref,path||seq,child
  FROM parts CROSS JOIN LATERAL jsonb_array_elements(CASE
    WHEN jsonb_typeof(val)='array' THEN val
    WHEN is_ref THEN jsonb_build_array(coalesce(
      CASE WHEN cardinality(path)>0 THEN coalesce(val->'record_id',val->'id') END,
      nullif(val->'link_record_ids','null'),nullif(val->'record_ids','null'),val->'value'))
    ELSE jsonb_build_array(coalesce(nullif(val->'text','null'),nullif(val->'name','null'),
      nullif(val->'value','null'),val->'users')) END) WITH ORDINALITY AS items(child,seq)
  WHERE jsonb_typeof(val) IN ('object','array')
), flat AS (
  SELECT role_name,record_id,k,
    string_agg(val#>>'{}','；' ORDER BY path) FILTER (WHERE NOT is_ref) AS display,
    jsonb_agg(val ORDER BY path) FILTER (WHERE is_ref AND jsonb_typeof(val)='string') AS ids
  FROM parts WHERE jsonb_typeof(val) IN ('string','number','boolean') AND val#>>'{}'<>''
  GROUP BY role_name,record_id,k
), labels AS (
  -- The field's own option wins. Lookup/formula fields alone may use a
  -- unique name elsewhere in this capture's catalog, never the live catalog.
  SELECT m.*,CASE WHEN f.kind IN ('3','4','19','20') AND display LIKE '%opt%' THEN (
    SELECT CASE WHEN bool_and(label IS NOT NULL) THEN string_agg(label,'' ORDER BY seq) END
    FROM regexp_matches(display,'([a-zA-Z0-9_]+|[^a-zA-Z0-9_]+)','g') WITH ORDINALITY AS tokens(token,seq)
    CROSS JOIN LATERAL (SELECT CASE WHEN token[1] ~ '^opt(?=[a-zA-Z0-9]*[A-Z0-9])[a-zA-Z0-9]{6,}$'
      THEN coalesce((SELECT min(name) FROM options o WHERE o.id=token[1] AND o.table_id=f.table_id AND o.field_id=f.field_id
        HAVING count(DISTINCT name)=1),
        CASE WHEN f.kind IN ('19','20') THEN (SELECT min(name) FROM options WHERE id=token[1] HAVING count(DISTINCT name)=1) END)
      ELSE token[1] END AS label) l
  ) ELSE display END AS resolved
  FROM flat m CROSS JOIN capture c LEFT JOIN fields f ON m.k IN ('dept','status')
    AND m.role_name IN ('objectives','keyResults') AND f.table_id=c.bindings->m.role_name->>'id'
    AND f.field_id=c.bindings->m.role_name->'fields'->m.k->>'id'
), proof AS MATERIALIZED (
  SELECT r.snapshot_id,r.role_name,r.record_id,
    jsonb_object_agg(k,CASE WHEN k='dept' AND r.role_name IN ('objectives','keyResults') THEN array_to_string(ARRAY(
      SELECT word FROM unnest(string_to_array(resolved,'；')) WITH ORDINALITY AS words(word,seq)
      GROUP BY word ORDER BY min(seq)),'；') ELSE resolved END) FILTER (WHERE k IS NOT NULL) AS cells,
    jsonb_object_agg(k,ids) FILTER (WHERE ids IS NOT NULL) AS refs
  FROM records r LEFT JOIN labels USING(role_name,record_id)
  GROUP BY r.snapshot_id,r.role_name,r.record_id
  HAVING bool_and(display IS NULL OR resolved IS NOT NULL)
), expected AS (
  -- O→KR can be stated on either side. Also include O→O and KR→KR.
  SELECT DISTINCT CASE WHEN k='krIds' THEN record_id ELSE linked END AS parent_id,
    CASE WHEN k='krIds' THEN linked ELSE record_id END AS child_id,
    CASE WHEN k='parentResultIds' THEN 'k' ELSE 'o' END AS parent_kind,
    CASE WHEN k='parentIds' THEN 'o' ELSE 'k' END AS child_kind
  FROM proof CROSS JOIN LATERAL jsonb_each(refs) e(k,ids)
  CROSS JOIN LATERAL jsonb_array_elements_text(ids) linked
  WHERE role_name='objectives' AND k IN ('parentIds','krIds')
     OR role_name='keyResults' AND k IN ('objectiveIds','parentResultIds')
), actual AS (
  SELECT parent_id,child_id,parent_kind,child_kind FROM public.okr_edges JOIN capture USING(snapshot_id)
)
SELECT snapshot_id,role_name,record_id,cells,refs FROM proof
WHERE NOT EXISTS ((TABLE expected EXCEPT TABLE actual) UNION ALL (TABLE actual EXCEPT TABLE expected));
RESET ROLE;
REVOKE ALL ON public.query_shared_cells FROM PUBLIC;
GRANT SELECT (snapshot_id,role_name,record_id,cells,refs) ON public.query_shared_cells TO okr_query_owner;
REVOKE ALL ON public.query_shared FROM PUBLIC;
GRANT SELECT (snapshot_id,share_revision,source_key,observed_at,log_unit,sensitive,objective_unit,kr_unit) ON public.query_shared TO okr_query_owner;
GRANT SELECT (snapshot_id,record_id,name,dept,source_key,position) ON public.okr_people TO okr_query_owner;
GRANT SELECT (source_key) ON public.okr_nodes TO okr_query_owner;
REVOKE ALL ON public.query_due FROM PUBLIC;
GRANT SELECT (version_id,kr_id,due_snapshot_id) ON public.query_due TO okr_query_owner;

REVOKE ALL ON public.query_week_counts FROM PUBLIC;
GRANT SELECT (version_id,owner_key,dept,total,filled) ON public.query_week_counts TO okr_query_owner;

GRANT USAGE ON SCHEMA public TO okr_query_owner;
GRANT SELECT (id,snapshot_id,report_id) ON public.app_state TO okr_query_owner;
GRANT SELECT (source_key,purpose) ON public.sync_schedule TO okr_query_owner;
GRANT SELECT (id,data) ON public.snapshots TO okr_query_owner;
GRANT SELECT (snapshot_id,observed_at,source_key,source_scope,source_url) ON public.okr_snapshots TO okr_query_owner;
GRANT SELECT (snapshot_id,record_id,kind,title,owner,dept,period,status,progress,start_display,end_display,
  assistants,measure,baseline,data_source,description,priority,rating) ON public.okr_nodes TO okr_query_owner;
GRANT SELECT (snapshot_id,parent_id,child_id,parent_kind,parent_position,child_position) ON public.okr_edges TO okr_query_owner;
GRANT SELECT (snapshot_id,node_id,role,position,person_id) ON public.okr_node_people TO okr_query_owner;
GRANT SELECT (id,snapshot_id,week_version_id,created_at,data) ON public.reports TO okr_query_owner;
GRANT SELECT (id) ON public.published_reports TO okr_query_owner;
GRANT SELECT (report_id,published_at) ON public.legacy_report_releases TO okr_query_owner;
GRANT SELECT (report_id,run,metadata,stats,meeting_focus) ON public.report_pages TO okr_query_owner;
GRANT SELECT (report_id,kr_id,node,filled,position,legacy_logs,analysis) ON public.report_page_krs TO okr_query_owner;
GRANT SELECT (report_id,classification) ON public.report_reconciliations TO okr_query_owner;
GRANT SELECT (id,week_source,was_published,review_status,latest_report_id) ON public.report_review_state TO okr_query_owner;
GRANT SELECT (source_key,rule_number,effective_at,first_cutoff,legacy_until) ON public.okr_week_rules TO okr_query_owner;
GRANT SELECT (source_key,report_id,week_version_id,period_start,period_end,published_at) ON public.week_releases TO okr_query_owner;
GRANT SELECT (id,observed_at,stats) ON public.okr_week_versions TO okr_query_owner;
GRANT SELECT (version_id,kr_id,log_id,log_snapshot_id) ON public.okr_week_hits TO okr_query_owner;
GRANT SELECT (version_id,log_id,log_created_at) ON public.okr_week_logs TO okr_query_owner;
GRANT SELECT (week_version_id,snapshot_id,source_key) ON public.okr_week_updates TO okr_query_owner;
GRANT SELECT (update_snapshot_id,kr_id,log_id,log_snapshot_id) ON public.okr_week_update_hits TO okr_query_owner;
GRANT SELECT (source_key,record_id,created_at) ON public.okr_log_created_times TO okr_query_owner;
GRANT SELECT (snapshot_id,record_id,source_key,position,business_date,business_date_raw,body,author,filled_at,reported_progress)
  ON public.okr_logs TO okr_query_owner;
GRANT SELECT (snapshot_id,kr_id,log_id,position) ON public.okr_log_krs TO okr_query_owner;
GRANT SELECT (snapshot_id,log_id,person_id) ON public.okr_log_authors TO okr_query_owner;

GRANT SELECT (rule_version,weekday,cutoff_time,statuses,boundary_version,coverage_version) ON public.okr_week_rules TO okr_query_owner;
GRANT SELECT (rule_version,statuses,precedence) ON public.week_releases TO okr_query_owner;
GRANT SELECT (source_key,rule_version,rule_number,kind,statuses,parent_id,due_snapshot_id,log_snapshot_id,
  capture_snapshot_id,before_snapshot_id,after_snapshot_id,capture_timing,period_start,period_end,read_started_at,gaps)
  ON public.okr_week_versions TO okr_query_owner;
GRANT SELECT (log_snapshot_id,position,creation_snapshot_id) ON public.okr_week_logs TO okr_query_owner;
GRANT SELECT (source_key,snapshot_id,rule_version,period_start,period_end,record_id,decision,reviewed_at,
  target_rule_version,target_start,target_end) ON public.okr_week_supplements TO okr_query_owner;
GRANT SELECT (filled_at_precision) ON public.okr_logs TO okr_query_owner;
GRANT SELECT (evidence_snapshot_id) ON public.okr_log_created_times TO okr_query_owner;
GRANT SELECT (read_started_at) ON public.okr_snapshots TO okr_query_owner;
GRANT SELECT (position) ON public.okr_nodes TO okr_query_owner;
GRANT SELECT (child_kind) ON public.okr_edges TO okr_query_owner;
GRANT SELECT (display_name) ON public.okr_node_people TO okr_query_owner;
GRANT SELECT (after_report_id,original_report_id) ON public.report_focus_edits TO okr_query_owner;
GRANT SELECT (owners) ON public.report_pages TO okr_query_owner;
GRANT SELECT (reported_progress) ON public.report_page_krs TO okr_query_owner;

SET LOCAL ROLE okr_query_owner;
CREATE OR REPLACE VIEW query_api.active WITH (security_barrier) AS
SELECT o.snapshot_id,o.observed_at,o.source_key,o.source_url
FROM public.app_state a JOIN public.okr_snapshots o USING(snapshot_id)
JOIN public.snapshots s ON s.id=o.snapshot_id
WHERE a.id=1 AND o.source_scope='all_records' AND o.observed_at<=statement_timestamp()
  AND (NOT s.data ? 'sourceKey' OR s.data->>'sourceKey'=o.source_key);

CREATE OR REPLACE VIEW query_api.nodes WITH (security_barrier) AS
SELECT snapshot_id,observed_at,record_id,kind,title,status,progress
FROM query_api.active JOIN public.okr_nodes USING(snapshot_id);

CREATE OR REPLACE VIEW query_api.edges WITH (security_barrier) AS
SELECT snapshot_id,parent_id,child_id
FROM query_api.active JOIN public.okr_edges USING(snapshot_id);

CREATE OR REPLACE VIEW query_api.people WITH (security_barrier) AS
SELECT snapshot_id,record_id,owner,assistants,dept,
  ARRAY(SELECT p.person_id FROM public.okr_node_people p
        WHERE p.snapshot_id=n.snapshot_id AND p.node_id=n.record_id AND p.role='owner'
          AND p.person_id IS NOT NULL ORDER BY p.position) AS owner_ids
FROM query_api.active JOIN public.okr_nodes n USING(snapshot_id);

-- Keep release bindings and mixed payloads private even to the query login.
CREATE OR REPLACE VIEW query_api.published WITH (security_barrier) AS
SELECT p.report_id,w.week_version_id,w.period_start,w.period_end,
  coalesce(w.published_at,l.published_at) AS published_at,
  CASE WHEN w.report_id IS NULL THEN p.stats ELSE v.stats END AS stats,
  p.run->>'contentSnapshotId' AS update_id
FROM public.published_reports r JOIN public.report_pages p ON p.report_id=r.id
LEFT JOIN public.week_releases w USING(report_id)
LEFT JOIN public.okr_week_versions v ON v.id=w.week_version_id
LEFT JOIN public.legacy_report_releases l USING(report_id)
WHERE coalesce(w.published_at,l.published_at)<=statement_timestamp()
  AND CASE WHEN w.report_id IS NULL THEN
      -- A legacy pointer alone cannot authorize a timestamp interval as a date report.
      r.id=(SELECT report_id FROM public.app_state WHERE id=1)
      AND p.run=(SELECT data->'run' FROM public.reports WHERE id=r.id)
      AND NOT EXISTS (SELECT FROM public.report_reconciliations a WHERE a.report_id=r.id AND a.classification='friday')
      AND NOT (p.run ?| ARRAY['weekVersionId','progressWeek','weekKind','syncRunId','ruleNumber','contentSnapshotId'])
      AND coalesce(p.run->>'ruleVersion','business-date-v1')='business-date-v1'
      AND p.run->>'start' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND pg_input_is_valid(p.run->>'start','date')
      AND p.run->>'end' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND pg_input_is_valid(p.run->>'end','date')
      AND p.run->>'start' <= p.run->>'end'
    ELSE w.period_end<=statement_timestamp() AND (v.observed_at IS NULL OR v.observed_at<=statement_timestamp())
      AND w.source_key=coalesce((SELECT source_key FROM public.sync_schedule WHERE purpose='friday'),
        (SELECT source_key FROM query_api.active)) END;

CREATE OR REPLACE VIEW query_api.statistics WITH (security_barrier) AS
SELECT report_id,week_version_id,period_start,period_end,published_at,
  CASE WHEN jsonb_typeof(stats->'total')='number' THEN (stats->>'total')::numeric END AS total,
  CASE WHEN jsonb_typeof(stats->'filled')='number' THEN (stats->>'filled')::numeric END AS filled,
  CASE WHEN jsonb_typeof(stats->'missing')='number' THEN (stats->>'missing')::numeric END AS missing,
  CASE WHEN jsonb_typeof(stats->'rate')='number' THEN (stats->>'rate')::numeric END AS rate
FROM query_api.published;

CREATE OR REPLACE VIEW query_api.filtered_statistics WITH (security_barrier) AS
SELECT p.report_id,g.owner_key,g.dept,g.total,g.filled
FROM query_api.published p JOIN public.query_week_counts g ON g.version_id=p.week_version_id
WHERE p.stats IS NOT NULL;

CREATE OR REPLACE VIEW query_api.analysis WITH (security_barrier) AS
SELECT report_id,kr_id,
  CASE WHEN jsonb_typeof(analysis->'summary')='string' THEN analysis->>'summary' END AS summary,
  CASE WHEN jsonb_typeof(analysis#>'{signals,risk}')='string' THEN analysis#>>'{signals,risk}' END AS risk
FROM query_api.published JOIN public.report_page_krs USING(report_id)
WHERE filled AND jsonb_typeof(node->'id')='string' AND kr_id=node->>'id';

CREATE OR REPLACE VIEW query_api.focus WITH (security_barrier) AS
SELECT report_id,category,item->>'text' AS item
FROM query_api.published JOIN public.report_pages USING(report_id)
CROSS JOIN (VALUES ('risks'),('resources'),('changes')) AS topics(category)
CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(meeting_focus->category)='array'
  THEN meeting_focus->category END) AS items(item)
WHERE jsonb_typeof(item->'text')='string';

CREATE OR REPLACE VIEW query_api.log_details WITH (security_barrier) AS
SELECT p.report_id,h.kr_id,h.log_id,l.body,coalesce(w.log_created_at,l.filled_at) AS filled_at,l.reported_progress,l.author,
  h.log_snapshot_id,l.business_date_raw
FROM query_api.published p JOIN public.okr_week_hits h ON h.version_id=p.week_version_id
JOIN public.okr_week_logs w USING(version_id,log_id)
JOIN public.okr_logs l ON l.snapshot_id=h.log_snapshot_id AND l.record_id=h.log_id
WHERE p.update_id IS NULL
UNION ALL
SELECT p.report_id,h.kr_id,h.log_id,l.body,e.created_at,l.reported_progress,l.author,h.log_snapshot_id,l.business_date_raw
FROM query_api.published p JOIN public.okr_week_updates u ON u.week_version_id=p.week_version_id AND u.snapshot_id::text=p.update_id
JOIN public.okr_week_update_hits h ON h.update_snapshot_id=u.snapshot_id
JOIN public.okr_logs l ON l.snapshot_id=h.log_snapshot_id AND l.record_id=h.log_id AND l.source_key=u.source_key
JOIN public.okr_log_created_times e ON e.source_key=l.source_key AND e.record_id=l.record_id
WHERE e.created_at>=p.period_start AND e.created_at<p.period_end
UNION ALL
SELECT report_id,kr_id,item->>'recordId',item->>'body',NULL,
  CASE WHEN jsonb_typeof(item->'reportedProgress')='number' THEN (item->>'reportedProgress')::float8 END,
  CASE WHEN jsonb_typeof(item->'author')='string' THEN item->>'author' END,NULL,NULL
FROM query_api.published JOIN public.report_page_krs USING(report_id)
CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(legacy_logs)='array' THEN legacy_logs END) AS logs(item)
WHERE week_version_id IS NULL AND filled AND jsonb_typeof(node->'id')='string' AND kr_id=node->>'id'
  AND jsonb_typeof(item->'recordId')='string'
  AND jsonb_typeof(item->'body')='string';

CREATE OR REPLACE VIEW query_api.logs WITH (security_barrier) AS
SELECT report_id,kr_id,log_id,body,filled_at,reported_progress FROM query_api.log_details;
CREATE OR REPLACE VIEW query_api.authors WITH (security_barrier) AS
SELECT report_id,kr_id,log_id,author FROM query_api.log_details;

-- Count only authors of this release's own log observations. Neither person
-- identifiers nor log details are part of the aggregate granted to the login.
CREATE OR REPLACE VIEW query_api.author_counts WITH (security_barrier) AS
SELECT p.report_id,c.people,c.unverified
FROM query_api.published p
CROSS JOIN LATERAL (
  SELECT count(DISTINCT d.log_id) AS logs,
    count(DISTINCT a.person_id) FILTER (WHERE eligible) AS people,
    count(*) FILTER (WHERE eligible AND a.person_id IS NULL)>0 AS unverified
  FROM query_api.log_details d
  LEFT JOIN public.okr_log_authors a ON a.snapshot_id=d.log_snapshot_id AND a.log_id=d.log_id
  CROSS JOIN LATERAL (SELECT
    CASE WHEN d.business_date_raw ~ '^[0-9]{12,13}$' THEN d.business_date_raw::bigint END
      <@ int8range((extract(epoch FROM p.period_start)*1000)::bigint,(extract(epoch FROM p.period_end)*1000)::bigint,'[)')
    AND btrim(d.body,U&'\0009\000A\000B\000C\000D \00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')<>'' AS eligible) e
  WHERE d.report_id=p.report_id
  HAVING count(*) FILTER (WHERE nullif(d.business_date_raw,'') IS NOT NULL AND d.business_date_raw !~ '^[0-9]{12,13}$')=0
) c
WHERE p.week_version_id IS NOT NULL AND p.stats IS NOT NULL
  AND c.logs=CASE WHEN p.update_id IS NULL THEN (p.stats->>'logCount')::bigint ELSE (
    SELECT count(DISTINCT h.log_id) FROM public.okr_week_updates u
    LEFT JOIN public.okr_week_update_hits h ON h.update_snapshot_id=u.snapshot_id
    WHERE u.week_version_id=p.week_version_id AND u.snapshot_id::text=p.update_id GROUP BY u.snapshot_id
  ) END;

-- Derive the period from the server clock, never from a caller-supplied date.
CREATE OR REPLACE VIEW query_api.progress WITH (security_barrier) AS
WITH clock AS (
  SELECT a.*,statement_timestamp() AS instant,
    coalesce(r.first_cutoff,timestamptz '2000-01-07 07:00:00+08') AS anchor,r.effective_at
  FROM query_api.active a
  LEFT JOIN public.sync_schedule plan ON plan.purpose='friday'
  LEFT JOIN LATERAL (
    SELECT effective_at,first_cutoff FROM public.okr_week_rules
    WHERE source_key=a.source_key AND effective_at<=statement_timestamp()
    ORDER BY rule_number DESC LIMIT 1
  ) r ON true
  WHERE a.source_key LIKE 'feishu:%' AND a.source_key=coalesce(plan.source_key,a.source_key)
    AND (r.first_cutoff IS NOT NULL OR CASE
      WHEN EXISTS(SELECT FROM public.okr_week_rules WHERE source_key=a.source_key)
        THEN EXISTS(SELECT FROM public.okr_week_rules WHERE source_key=a.source_key AND legacy_until>statement_timestamp())
      ELSE plan.source_key IS NOT NULL END)
), period AS (
  SELECT *,CASE WHEN instant<anchor THEN effective_at ELSE date_bin('168 hours',instant,anchor) END AS period_start,
    CASE WHEN instant<anchor THEN anchor ELSE date_bin('168 hours',instant,anchor)+interval '168 hours' END AS period_end
  FROM clock
), draft AS MATERIALIZED (
  SELECT r.id AS report_id,o.snapshot_id,o.source_key,o.period_start,o.period_end,p.run
  FROM period o JOIN public.reports r USING(snapshot_id)
  JOIN public.report_review_state v ON v.id=r.id JOIN public.report_pages p ON p.report_id=r.id
  WHERE v.review_status='pending' AND NOT v.was_published AND v.latest_report_id=r.id
    AND r.week_version_id IS NULL AND v.week_source IS NULL
    AND NOT EXISTS(SELECT FROM public.report_reconciliations a WHERE a.report_id=r.id AND a.classification='friday')
    AND p.run->>'progressWeek'='currentWeek'
    AND p.run->>'start'=to_char(period_start AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD"T"HH24:MI:SS"+08:00"')
    AND p.run->>'end'=to_char(period_end AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD"T"HH24:MI:SS"+08:00"')
    AND p.run->>'snapshotId'=r.snapshot_id::text AND p.metadata->>'snapshotId'=r.snapshot_id::text
    AND p.metadata->>'source'=o.source_url AND p.run=r.data->'run'
    AND NOT EXISTS(SELECT FROM public.report_page_krs k WHERE k.report_id=r.id AND k.filled
      AND (k.kr_id IS DISTINCT FROM k.node->>'id'
        OR k.legacy_logs IS DISTINCT FROM r.data->'entries'->(k.position-1)->'logs'
        OR k.node IS DISTINCT FROM r.data->'entries'->(k.position-1)->'node'))
  ORDER BY r.created_at DESC,r.id LIMIT 1
)
SELECT d.report_id,d.snapshot_id,k.kr_id,l.record_id AS log_id,l.body,l.reported_progress,
  l.business_date_raw::bigint AS business_ms,d.period_start,d.period_end
FROM draft d JOIN public.report_page_krs k USING(report_id)
JOIN public.okr_nodes n ON n.snapshot_id=d.snapshot_id AND n.record_id=k.kr_id
JOIN query_api.people p ON p.snapshot_id=n.snapshot_id AND p.record_id=n.record_id
JOIN public.snapshots s ON s.id=d.snapshot_id
JOIN public.okr_log_krs hit ON hit.snapshot_id=d.snapshot_id AND hit.kr_id=k.kr_id
JOIN public.okr_logs l ON l.snapshot_id=d.snapshot_id AND l.record_id=hit.log_id AND l.source_key=d.source_key
CROSS JOIN LATERAL (SELECT s.data->'raw'->'logs'->l.position AS raw,
  s.data->'logs'->l.position AS original,
  ARRAY(SELECT link.kr_id FROM public.okr_log_krs link WHERE link.snapshot_id=l.snapshot_id
    AND link.log_id=l.record_id ORDER BY link.position) AS links) evidence
CROSS JOIN LATERAL (SELECT ARRAY(SELECT parent_id FROM public.okr_edges
  WHERE snapshot_id=n.snapshot_id AND child_id=n.record_id AND parent_kind='o' ORDER BY parent_position) AS objectives) graph
WHERE k.filled AND n.kind='k' AND jsonb_typeof(d.run->'statuses')='array' AND d.run->'statuses' ? n.status
  AND k.node=jsonb_build_object('id',n.record_id,'type',n.kind,'title',n.title,'status',n.status,
    'owner',n.owner,'ownerIds',p.owner_ids,'dept',n.dept,'period',n.period,'progress',n.progress,
    'start',n.start_display,'end',n.end_display,'assistants',n.assistants,'measure',n.measure,
    'baseline',n.baseline,'dataSource',n.data_source,'description',n.description,'priority',n.priority,'rating',n.rating,
    'shared',cardinality(objectives),'objectiveIds',objectives,
    'children',ARRAY(SELECT child_id FROM public.okr_edges WHERE snapshot_id=n.snapshot_id AND parent_id=n.record_id ORDER BY child_position),
    'parentResultIds',ARRAY(SELECT parent_id FROM public.okr_edges WHERE snapshot_id=n.snapshot_id AND child_id=n.record_id
      AND parent_kind='k' ORDER BY parent_position))
  AND s.data->>'sourceKey'=d.source_key AND btrim(l.body,U&'\0009\000A\000B\000C\000D \00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')<>''
  AND CASE WHEN l.business_date_raw ~ '^[0-9]{12,13}$' THEN l.business_date_raw::bigint END
    <@ int8range((extract(epoch FROM period_start)*1000)::bigint,(extract(epoch FROM period_end)*1000)::bigint,'[)')
  AND raw->>'record_id'=l.record_id AND raw#>>'{fields,date}'=l.business_date_raw
  AND raw#>'{fields,body}'=to_jsonb(l.body) AND raw#>'{fields,krIds}'=to_jsonb(links)
  AND original=jsonb_strip_nulls(jsonb_build_object('recordId',l.record_id,'author',l.author,
    'body',l.body,'date',to_char(l.business_date,'YYYY-MM-DD'),'reportedProgress',l.reported_progress,'krIds',links))
  AND EXISTS(SELECT FROM jsonb_array_elements(CASE WHEN jsonb_typeof(k.legacy_logs)='array'
    THEN k.legacy_logs END) AS logs(item) WHERE item=original);

CREATE OR REPLACE VIEW query_api.progress_logs WITH (security_barrier) AS
SELECT p.*,l.author,ARRAY(SELECT k.kr_id FROM public.okr_log_krs k WHERE k.snapshot_id=p.snapshot_id
  AND k.log_id=p.log_id ORDER BY k.position) AS kr_ids
FROM query_api.progress p JOIN public.okr_logs l ON l.snapshot_id=p.snapshot_id AND l.record_id=p.log_id;

-- The shared calendar readers run with pg_catalog,query_api as their only
-- search path. Each projection is bounded by the current graph or a release.
CREATE OR REPLACE VIEW query_api.sync_schedule WITH (security_barrier) AS
SELECT purpose,source_key FROM public.sync_schedule WHERE purpose='friday';

CREATE OR REPLACE VIEW query_api.app_state WITH (security_barrier) AS
SELECT a.id,g.snapshot_id,p.report_id FROM public.app_state a
LEFT JOIN query_api.active g USING(snapshot_id)
LEFT JOIN query_api.published p ON p.report_id=a.report_id WHERE a.id=1;

CREATE OR REPLACE VIEW query_api.okr_week_rules WITH (security_barrier) AS
SELECT source_key,rule_version,rule_number,weekday,cutoff_time,statuses,boundary_version,
  coverage_version,effective_at,first_cutoff,legacy_until FROM public.okr_week_rules
WHERE source_key=coalesce((SELECT source_key FROM query_api.sync_schedule),(SELECT source_key FROM query_api.active));

CREATE OR REPLACE VIEW query_api.week_releases WITH (security_barrier) AS
SELECT w.source_key,w.rule_version,w.statuses,w.period_start,w.period_end,w.report_id,
  w.week_version_id,w.published_at,w.precedence
FROM public.week_releases w JOIN public.okr_week_versions v ON v.id=w.week_version_id
WHERE w.period_end<=statement_timestamp() AND w.published_at<=statement_timestamp()
  AND (v.observed_at IS NULL OR v.observed_at<=statement_timestamp())
  AND w.source_key=coalesce((SELECT source_key FROM query_api.sync_schedule),(SELECT source_key FROM query_api.active));

CREATE OR REPLACE VIEW query_api.okr_week_versions WITH (security_barrier) AS
SELECT id,source_key,rule_version,rule_number,kind,statuses,parent_id,due_snapshot_id,log_snapshot_id,
  capture_snapshot_id,before_snapshot_id,after_snapshot_id,capture_timing,period_start,period_end,
  read_started_at,observed_at,
  CASE WHEN stats IS NOT NULL THEN jsonb_build_object('total',stats->'total','filled',stats->'filled',
    'missing',stats->'missing','rate',stats->'rate','logCount',stats->'logCount') END AS stats,
  coalesce((SELECT jsonb_agg(jsonb_build_object('reason',item->>'reason'))
    FROM jsonb_array_elements(gaps) AS g(item)),'[]') AS gaps
FROM public.okr_week_versions v WHERE EXISTS (SELECT FROM query_api.week_releases p WHERE p.week_version_id=v.id);

CREATE OR REPLACE VIEW query_api.okr_week_krs WITH (security_barrier) AS
SELECT version_id,kr_id,due_snapshot_id FROM public.query_due d
WHERE EXISTS (SELECT FROM query_api.week_releases p WHERE p.week_version_id=d.version_id);

CREATE OR REPLACE VIEW query_api.okr_week_hits WITH (security_barrier) AS
SELECT version_id,kr_id,log_id,log_snapshot_id FROM public.okr_week_hits h
WHERE EXISTS (SELECT FROM query_api.week_releases p WHERE p.week_version_id=h.version_id);

CREATE OR REPLACE VIEW query_api.okr_week_logs WITH (security_barrier) AS
SELECT version_id,log_id,log_snapshot_id,position,log_created_at,creation_snapshot_id
FROM public.okr_week_logs l WHERE EXISTS (SELECT FROM query_api.week_releases p WHERE p.week_version_id=l.version_id);

CREATE OR REPLACE VIEW query_api.okr_week_updates WITH (security_barrier) AS
SELECT snapshot_id,source_key,week_version_id FROM public.okr_week_updates u
WHERE EXISTS (SELECT FROM query_api.published p WHERE p.week_version_id=u.week_version_id AND p.update_id=u.snapshot_id::text);

CREATE OR REPLACE VIEW query_api.okr_week_update_hits WITH (security_barrier) AS
SELECT h.update_snapshot_id,h.kr_id,h.log_id,h.log_snapshot_id FROM public.okr_week_update_hits h
JOIN query_api.okr_week_updates u ON u.snapshot_id=h.update_snapshot_id
JOIN query_api.okr_week_versions v ON v.id=u.week_version_id
JOIN public.okr_log_created_times e ON e.source_key=u.source_key AND e.record_id=h.log_id
WHERE e.created_at>=v.period_start AND e.created_at<v.period_end;

CREATE OR REPLACE VIEW query_api.okr_week_supplements WITH (security_barrier) AS
SELECT s.source_key,s.snapshot_id,s.rule_version,s.period_start,s.period_end,
  CASE WHEN target THEN s.record_id END AS record_id,CASE WHEN target THEN 'confirm' END AS decision,
  CASE WHEN target THEN s.reviewed_at END AS reviewed_at,
  CASE WHEN target THEN s.target_rule_version END AS target_rule_version,
  CASE WHEN target THEN s.target_start END AS target_start,CASE WHEN target THEN s.target_end END AS target_end
FROM public.okr_week_supplements s CROSS JOIN LATERAL (SELECT s.decision='confirm' AND s.reviewed_at<=statement_timestamp()
  AND EXISTS (SELECT FROM query_api.week_releases w WHERE (w.source_key,w.rule_version,w.period_start,w.period_end)=
    (s.source_key,s.target_rule_version,s.target_start,s.target_end)) AS target) t
WHERE target OR EXISTS (SELECT FROM query_api.week_releases w WHERE (w.source_key,w.rule_version,w.period_start,w.period_end)=
    (s.source_key,s.rule_version,s.period_start,s.period_end));

CREATE OR REPLACE VIEW query_api.okr_logs WITH (security_barrier) AS
SELECT snapshot_id,source_key,record_id,position,body,author,business_date,reported_progress,filled_at,filled_at_precision,
  NULL::text AS filled_at_raw,NULL::text AS filled_at_source,NULL::text AS filled_at_timezone,NULL::text AS time_missing_reason
FROM public.okr_logs l WHERE (snapshot_id,record_id) IN (
  SELECT log_snapshot_id,log_id FROM query_api.okr_week_hits
  UNION ALL SELECT log_snapshot_id,log_id FROM query_api.okr_week_update_hits
  UNION ALL SELECT snapshot_id,record_id FROM query_api.okr_week_supplements WHERE decision='confirm');

CREATE OR REPLACE VIEW query_api.okr_log_created_times WITH (security_barrier) AS
SELECT source_key,record_id,created_at,evidence_snapshot_id FROM public.okr_log_created_times e
WHERE EXISTS (SELECT FROM query_api.okr_logs l WHERE (l.source_key,l.record_id)=(e.source_key,e.record_id));

CREATE OR REPLACE VIEW query_api.okr_log_krs WITH (security_barrier) AS
SELECT snapshot_id,log_id,kr_id,position FROM public.okr_log_krs k
WHERE EXISTS (SELECT FROM query_api.okr_logs l WHERE (l.snapshot_id,l.record_id)=(k.snapshot_id,k.log_id));

CREATE OR REPLACE VIEW query_api.okr_snapshots WITH (security_barrier) AS
SELECT snapshot_id,source_key,source_scope,observed_at,read_started_at,NULL::text AS source_url FROM public.okr_snapshots
WHERE snapshot_id IN (SELECT snapshot_id FROM query_api.active UNION ALL SELECT snapshot_id FROM query_api.okr_week_supplements)
-- Permit identity comparison only for an independently released snapshot
-- of the active source. Do not expose historic URLs or capture times.
UNION ALL
SELECT o.snapshot_id,o.source_key,o.source_scope,NULL,NULL,NULL
FROM public.okr_snapshots o JOIN query_api.active a USING(source_key)
JOIN public.snapshots s ON s.id=o.snapshot_id
WHERE o.source_scope='all_records' AND o.observed_at<=statement_timestamp()
  AND o.source_key=s.data->>'sourceKey' AND o.snapshot_id<>a.snapshot_id
  AND NOT EXISTS (SELECT FROM query_api.okr_week_supplements u WHERE u.snapshot_id=o.snapshot_id)
  AND EXISTS (SELECT FROM public.reports r JOIN query_api.published p ON p.report_id=r.id
    WHERE r.snapshot_id=o.snapshot_id);

CREATE OR REPLACE VIEW query_api.okr_nodes WITH (security_barrier) AS
SELECT snapshot_id,record_id,kind,title,owner,dept,status,progress,position,''::text AS period,
  ''::text AS start_display,''::text AS end_display,''::text AS assistants,''::text AS measure,
  ''::text AS baseline,''::text AS data_source,''::text AS description,''::text AS priority,''::text AS rating
FROM public.okr_nodes n WHERE snapshot_id IN (SELECT snapshot_id FROM query_api.active)
  OR (snapshot_id,record_id) IN (SELECT due_snapshot_id,kr_id FROM query_api.okr_week_krs
    UNION ALL SELECT log_snapshot_id,kr_id FROM query_api.okr_week_update_hits);

CREATE OR REPLACE VIEW query_api.okr_edges WITH (security_barrier) AS
SELECT snapshot_id,parent_id,child_id,parent_kind,child_kind,parent_position,child_position
FROM query_api.active JOIN public.okr_edges USING(snapshot_id);

CREATE OR REPLACE VIEW query_api.okr_node_people WITH (security_barrier) AS
SELECT snapshot_id,node_id,role,position,person_id,display_name FROM public.okr_node_people n
WHERE role='owner' AND ((snapshot_id,node_id) IN (SELECT snapshot_id,record_id FROM query_api.okr_nodes)
  OR EXISTS(SELECT FROM public.reports r JOIN query_api.published p ON r.id=p.report_id
    JOIN public.report_page_krs k USING(report_id) WHERE r.snapshot_id=n.snapshot_id AND k.kr_id=n.node_id));

CREATE OR REPLACE VIEW query_api.published_reports WITH (security_barrier) AS
SELECT r.id,r.snapshot_id,p.week_version_id FROM query_api.published p JOIN public.reports r ON r.id=p.report_id;

CREATE OR REPLACE VIEW query_api.report_focus_edits WITH (security_barrier) AS
SELECT after_report_id,p.report_id AS original_report_id FROM public.report_focus_edits e
JOIN query_api.published a ON a.report_id=e.after_report_id
LEFT JOIN query_api.published p ON p.report_id=e.original_report_id;

CREATE OR REPLACE VIEW query_api.report_pages WITH (security_barrier) AS
SELECT p.report_id,jsonb_strip_nulls(jsonb_build_object('start',run->>'start','end',run->>'end',
    'statuses',run->'statuses','weekVersionId',p.week_version_id,'contentSnapshotId',p.update_id)) AS run,
  jsonb_build_object('extractedAt',r.metadata->>'extractedAt') AS metadata,
  CASE WHEN p.stats IS NOT NULL THEN jsonb_build_object('total',s.total,'filled',s.filled,'missing',s.missing,
    'rate',s.rate,'logCount',p.stats->'logCount') END AS stats,
  (SELECT jsonb_agg(jsonb_build_object('name',v->>'name','filled',v->'filled','total',v->'total'))
     FROM jsonb_array_elements(r.owners) AS x(v)) AS owners,
  CASE WHEN r.meeting_focus IS NOT NULL THEN
    (SELECT jsonb_object_agg(category,coalesce((SELECT jsonb_agg(jsonb_build_object(
      'text',v->>'text','manual',v->'manual','krIds',coalesce(v->'krIds','[]'),'evidenceIds',coalesce(v->'evidenceIds','[]')))
      FROM jsonb_array_elements(r.meeting_focus->category) x(v) WHERE jsonb_typeof(v->'text')='string'),'[]'))
      FROM unnest(ARRAY['risks','changes','resources','missing']) c(category)) END AS meeting_focus,
  '[]'::jsonb AS focus
FROM query_api.published p JOIN public.report_pages r USING(report_id) JOIN query_api.statistics s USING(report_id);

CREATE OR REPLACE VIEW query_api.report_page_krs WITH (security_barrier) AS
SELECT k.report_id,k.position,k.filled,k.kr_id,
  (SELECT jsonb_object_agg(key,value) FROM jsonb_each(node)
    WHERE key IN ('id','type','title','status','progress','owner','dept','objectiveIds','parentResultIds')
      OR (p.week_version_id IS NOT NULL AND key IN ('period','start','end','shared','children',
        'assistants','measure','baseline','dataSource','description','priority','rating'))) AS node,
  CASE WHEN k.filled THEN jsonb_build_object('krId',kr_id,'summary',analysis->>'summary','evidenceIds',analysis->'evidenceIds',
    'signals',jsonb_build_object('risk',analysis#>>'{signals,risk}','conflict',analysis#>>'{signals,conflict}',
      'delay',analysis#>>'{signals,delay}','resources',analysis#>>'{signals,resources}')) END AS analysis,
  CASE WHEN jsonb_typeof(reported_progress)='number' THEN reported_progress END AS reported_progress,
  CASE WHEN p.week_version_id IS NULL AND k.filled THEN
    (SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('recordId',v->>'recordId','body',v->>'body',
      'author',v->>'author','date',v->>'date','krIds',v->'krIds','filledAt',v->>'filledAt',
      'reportedProgress',v->'reportedProgress'))),'[]') FROM jsonb_array_elements(k.legacy_logs) AS x(v)
      WHERE jsonb_typeof(v->'recordId')='string' AND jsonb_typeof(v->'body')='string') END AS legacy_logs
FROM query_api.published p JOIN public.report_page_krs k USING(report_id) WHERE k.kr_id=k.node->>'id';

CREATE OR REPLACE VIEW query_api.report_reconciliations WITH (security_barrier) AS
SELECT report_id,week_version_id,'friday'::text AS classification FROM query_api.published WHERE week_version_id IS NOT NULL;

CREATE OR REPLACE VIEW query_api.publications WITH (security_barrier) AS
SELECT report_id,published_at AS created_at,true AS reviewer_id FROM query_api.published;

CREATE OR REPLACE VIEW query_api.legacy_report_releases WITH (security_barrier) AS
SELECT report_id,published_at FROM query_api.published WHERE week_version_id IS NULL;

-- Independent of the risk preview and report release projections. A report,
-- even one pointing at this snapshot, cannot supply text or totals here.
CREATE OR REPLACE VIEW query_api.shared_snapshot WITH (security_barrier) AS
SELECT b.snapshot_id,b.share_revision,b.source_key,b.observed_at,
  jsonb_array_length(s.data#>'{raw,logs}') AS log_count,
  jsonb_array_length(s.data#>'{raw,keyResults}')+jsonb_array_length(s.data#>'{raw,objectives}') AS node_count,
  jsonb_array_length(s.data#>'{raw,people}') AS people_count
FROM public.query_shared b JOIN public.snapshots s ON s.id=b.snapshot_id
WHERE jsonb_array_length(s.data->'logs')=jsonb_array_length(s.data#>'{raw,logs}');

CREATE OR REPLACE VIEW query_api.shared_people WITH (security_barrier) AS
SELECT p.snapshot_id,p.record_id,regexp_replace(p.name,b.sensitive,'[已隐藏]','gi') AS name,
  regexp_replace(p.dept,b.sensitive,'[已隐藏]','gi') AS dept
FROM public.query_shared b JOIN public.okr_people p USING(snapshot_id,source_key)
JOIN public.snapshots s ON s.id=b.snapshot_id
JOIN public.query_shared_cells pc ON pc.snapshot_id=p.snapshot_id AND pc.record_id=p.record_id AND pc.role_name='people'
CROSS JOIN LATERAL (SELECT s.data->'raw'->'people'->p.position AS raw) r
WHERE raw->>'record_id'=p.record_id
  AND p.name=coalesce(cells->>'name','') AND p.dept=coalesce(cells->>'dept','');

CREATE OR REPLACE VIEW query_api.shared_nodes WITH (security_barrier) AS
SELECT n.snapshot_id,n.record_id,n.position,n.kind,
  regexp_replace(n.title,b.sensitive,'[已隐藏]','gi') AS title,
  regexp_replace(n.status,b.sensitive,'[已隐藏]','gi') AS status,
  regexp_replace(n.progress,b.sensitive,'[已隐藏]','gi') AS progress,
  regexp_replace(n.owner,b.sensitive,'[已隐藏]','gi') AS owner,
  regexp_replace(n.dept,b.sensitive,'[已隐藏]','gi') AS dept,
  regexp_replace(n.assistants,b.sensitive,'[已隐藏]','gi') AS assistants,
  regexp_replace(n.description,b.sensitive,'[已隐藏]','gi') AS description,
  regexp_replace(n.measure,b.sensitive,'[已隐藏]','gi') AS measure,
  regexp_replace(n.data_source,b.sensitive,'[已隐藏]','gi') AS data_source
FROM public.query_shared b JOIN public.okr_nodes n USING(snapshot_id,source_key)
JOIN public.snapshots s ON s.id=b.snapshot_id
CROSS JOIN LATERAL (SELECT s.data->'graph'->'nodes'->n.record_id AS node) x
CROSS JOIN LATERAL (SELECT CASE WHEN n.kind='o' THEN (s.data#>'{raw,objectives}')->n.position
  ELSE (s.data#>'{raw,keyResults}')->(n.position-jsonb_array_length(s.data#>'{raw,objectives}')) END AS raw) r
JOIN public.query_shared_cells pc ON pc.snapshot_id=n.snapshot_id AND pc.record_id=n.record_id
  AND pc.role_name=CASE n.kind WHEN 'o' THEN 'objectives' ELSE 'keyResults' END
CROSS JOIN LATERAL (SELECT CASE n.kind WHEN 'o' THEN b.objective_unit ELSE b.kr_unit END AS unit,
  coalesce(cells->>'progress','') AS progress_text) fmt
WHERE raw->>'record_id'=n.record_id
  AND coalesce(cells->>'status','')=n.status
  AND coalesce(cells->>'dept','')=n.dept
  AND n.progress=CASE WHEN fmt.unit='text' OR progress_text='' OR position('%' in progress_text)>0 THEN progress_text
    WHEN progress_text ~ '^[0-9]+([.][0-9]+)?$' THEN
      (CASE WHEN fmt.unit='ratio' THEN round(progress_text::numeric*10000)/100 ELSE progress_text::numeric END)::float8::text||'%' END
  AND NOT EXISTS (SELECT FROM (VALUES ('owner',n.owner),('assistants',n.assistants)) roles(field,display)
    WHERE display<>coalesce((SELECT string_agg(nullif(p.name,''),'；' ORDER BY ref.seq)
      FROM jsonb_array_elements_text(pc.refs->field) WITH ORDINALITY ref(item,seq)
      JOIN public.okr_people p ON p.snapshot_id=n.snapshot_id AND p.record_id=item),cells->>field,''))
  AND coalesce(cells->>'title',CASE WHEN n.kind='o' THEN '未填写目标' ELSE '未填写关键结果' END)=n.title
  AND coalesce(cells->>'description','')=n.description AND coalesce(cells->>'measure','')=n.measure
  AND coalesce(cells->>'dataSource','')=n.data_source
  AND node @> jsonb_build_object('id',n.record_id,'type',n.kind,'title',n.title,'owner',n.owner,
  'dept',n.dept,'status',n.status,'progress',n.progress)
  AND node->'children'=to_jsonb(ARRAY(SELECT child_id FROM public.okr_edges e
    WHERE e.snapshot_id=n.snapshot_id AND e.parent_id=n.record_id ORDER BY child_position))
  AND coalesce(node->>'description','')=n.description AND coalesce(node->>'measure','')=n.measure
  AND coalesce(node->>'assistants','')=n.assistants AND coalesce(node->>'dataSource','')=n.data_source;

CREATE OR REPLACE VIEW query_api.shared_logs WITH (security_barrier) AS
SELECT b.snapshot_id,l.record_id,l.position,
  regexp_replace(l.body,b.sensitive,'[已隐藏]','gi') AS body,
  regexp_replace(l.author,b.sensitive,'[已隐藏]','gi') AS author,l.reported_progress,
  CASE WHEN l.business_date_raw ~ '^[0-9]{12,13}$' THEN l.business_date_raw::bigint END AS business_ms,
  links AS kr_ids,ARRAY(SELECT a.person_id FROM public.okr_log_authors a
    WHERE a.snapshot_id=l.snapshot_id AND a.log_id=l.record_id ORDER BY a.person_id) AS authors,
  ARRAY(SELECT regexp_replace(coalesce(label||' ','')||coalesce(href,''),b.sensitive,'[已隐藏]','gi')
    FROM (VALUES ('body'),('attachments'),('links')) AS f(field)
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(raw->'fields'->field)='array'
      THEN raw->'fields'->field ELSE jsonb_build_array(raw->'fields'->field) END) WITH ORDINALITY AS parts(item,seq)
    CROSS JOIN LATERAL (SELECT CASE WHEN field<>'body' AND jsonb_typeof(item->'name')='string' THEN item->>'name' END AS label,
      coalesce(item->>'link',item->>'url',CASE WHEN field='links' AND jsonb_typeof(item)='string' THEN item#>>'{}' END) AS href) ref
    WHERE (href IS NULL AND label IS NOT NULL OR href ~ '^https://[a-zA-Z0-9.-]+/[^?#[:space:]]*$'
      AND href !~* '(token|secret|signature|password|open-apis)') ORDER BY field,seq) AS links
FROM public.query_shared b JOIN public.okr_logs l USING(snapshot_id,source_key)
JOIN public.snapshots s ON s.id=b.snapshot_id
CROSS JOIN LATERAL (SELECT s.data->'raw'->'logs'->l.position AS raw,
  s.data->'logs'->l.position AS original,
  ARRAY(SELECT k.kr_id FROM public.okr_log_krs k WHERE k.snapshot_id=l.snapshot_id
    AND k.log_id=l.record_id ORDER BY k.position) AS links) x
JOIN public.query_shared_cells pc ON pc.snapshot_id=l.snapshot_id AND pc.record_id=l.record_id AND pc.role_name='logs'
CROSS JOIN LATERAL (SELECT coalesce(cells->>'body','') AS plain) proof
CROSS JOIN LATERAL (SELECT cells->>'reportedProgress' AS progress,
  ARRAY(SELECT m[1] FROM regexp_matches(plain,'(?:进度|完成度|完成率)[：:[:space:]]*([0-9]+(?:[.][0-9]+)?)[[:space:]]*%','g') m) AS inferred) p
WHERE raw->>'record_id'=l.record_id AND raw#>>'{fields,date}' IS NOT DISTINCT FROM l.business_date_raw
  AND (nullif(l.business_date_raw,'') IS NULL OR l.business_date_raw ~ '^[0-9]{12,13}$')
  AND original @> jsonb_build_object('recordId',l.record_id,'body',l.body,'author',l.author)
  AND original->'krIds'=to_jsonb(links)
  AND coalesce(pc.refs->'krIds','[]')=to_jsonb(links)
  AND NOT EXISTS (SELECT FROM public.okr_log_authors a WHERE a.snapshot_id=l.snapshot_id
    AND a.log_id=l.record_id AND a.person_id IS NOT NULL AND NOT coalesce(pc.refs->'author' ? a.person_id,false))
  AND original->'reportedProgress' IS NOT DISTINCT FROM to_jsonb(l.reported_progress)
  AND plain=l.body
  AND l.author=coalesce((SELECT string_agg(nullif(p.name,''),'；' ORDER BY seq)
      FROM jsonb_array_elements_text(pc.refs->'author') WITH ORDINALITY ref(item,seq)
      JOIN public.okr_people p ON p.snapshot_id=l.snapshot_id AND p.record_id=item),cells->>'author','')
  AND l.reported_progress IS NOT DISTINCT FROM CASE
    WHEN progress ~ '^[0-9]+([.][0-9]+)?%?$' THEN rtrim(progress,'%')::float8 *
      CASE WHEN b.log_unit='ratio' AND right(progress,1)<>'%' THEN 100 ELSE 1 END
    WHEN progress IS NULL AND cardinality(links)=1 AND cardinality(inferred)=1
      AND inferred[1]::numeric<=100 THEN inferred[1]::float8 END;

-- Recheck effective privileges at connection time as well as during provisioning.
CREATE OR REPLACE VIEW query_api.isolated WITH (security_barrier) AS
SELECT NOT EXISTS (
  SELECT FROM pg_roles r WHERE rolname IN ('okr_query','okr_query_owner') AND (
    rolsuper OR rolinherit OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls
    OR (rolname='okr_query_owner' AND rolcanlogin)
    OR EXISTS (SELECT FROM pg_auth_members WHERE member=r.oid OR roleid=r.oid)
    OR (rolname='okr_query' AND has_schema_privilege(r.oid,'public','USAGE'))
    OR has_database_privilege(r.oid,current_database(),'CREATE,TEMP')
    OR EXISTS (SELECT FROM pg_namespace n WHERE has_schema_privilege(r.oid,n.oid,'CREATE')
      AND NOT (n.nspname='query_api' AND n.nspowner=r.oid AND rolname='okr_query_owner'))
    OR EXISTS (SELECT FROM pg_proc p WHERE has_function_privilege(r.oid,p.oid,'EXECUTE')
      AND (p.pronamespace NOT IN ('pg_catalog'::regnamespace,'information_schema'::regnamespace)
        OR p.oid>=16384 OR p.prosecdef OR proname IN ('lo_create','lo_creat','lo_from_bytea','lo_put','lowrite',
          'lo_unlink','lo_truncate','lo_truncate64','pg_logical_emit_message','pg_notify')))
    OR EXISTS (SELECT FROM pg_default_acl d,aclexplode(d.defaclacl) a
      WHERE a.grantee IN (0,r.oid) AND d.defaclobjtype IN ('r','S','f','n','L'))
    OR EXISTS (SELECT FROM pg_largeobject_metadata m WHERE has_largeobject_privilege(r.oid,m.oid,'SELECT,UPDATE'))
    -- Owner column grants must actually be used by a query view.
    OR EXISTS (SELECT FROM pg_attribute a,aclexplode(a.attacl) acl
      WHERE a.attrelid>=16384 AND acl.grantee IN (0,r.oid) AND (acl.is_grantable OR NOT EXISTS (
        SELECT FROM pg_depend d JOIN pg_rewrite w ON d.classid='pg_rewrite'::regclass AND d.objid=w.oid
        JOIN pg_class v ON v.oid=w.ev_class AND v.relnamespace='query_api'::regnamespace
        WHERE d.refclassid='pg_class'::regclass AND d.refobjid=a.attrelid AND d.refobjsubid=a.attnum)))
    OR EXISTS (SELECT FROM pg_shdepend d WHERE d.refclassid='pg_authid'::regclass AND d.refobjid=r.oid
      AND d.deptype='o' AND NOT (rolname='okr_query_owner' AND (
        (d.classid='pg_namespace'::regclass AND d.objid='query_api'::regnamespace) OR
        (d.classid='pg_class'::regclass AND EXISTS (SELECT FROM pg_class c WHERE c.oid=d.objid
          AND c.relnamespace='query_api'::regnamespace AND c.relkind='v')))))
    OR EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname NOT IN ('pg_catalog','information_schema','pg_toast') AND (
        (c.relkind='S' AND has_sequence_privilege(r.oid,c.oid,'SELECT,UPDATE,USAGE')) OR
        (c.relkind IN ('r','v','m','p','f') AND NOT (n.nspname='query_api' AND rolname='okr_query_owner') AND (
          has_table_privilege(r.oid,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
          OR has_any_column_privilege(r.oid,c.oid,'UPDATE,INSERT,REFERENCES')
          OR (rolname='okr_query' AND has_any_column_privilege(r.oid,c.oid,'SELECT') AND NOT (
            n.nspname='query_api' AND c.relname IN ('nodes','edges','people','statistics','filtered_statistics','logs','authors','author_counts','analysis','focus','progress','progress_logs','isolated','shared_snapshot','shared_nodes','shared_logs','shared_people',
              'sync_schedule','app_state','okr_week_rules','week_releases','okr_week_versions','okr_week_krs','okr_week_hits','okr_week_logs','okr_week_updates','okr_week_update_hits','okr_week_supplements','okr_logs','okr_log_created_times','okr_log_krs','okr_snapshots','okr_nodes','okr_edges','okr_node_people','published_reports','report_focus_edits','report_pages','report_page_krs','report_reconciliations','publications','legacy_report_releases')
            AND c.relkind='v' AND c.relowner=to_regrole('okr_query_owner')
            AND coalesce(c.reloptions @> ARRAY['security_barrier=true'],false)
            AND NOT has_table_privilege(r.oid,c.oid,'SELECT WITH GRANT OPTION')))
          OR (rolname='okr_query_owner' AND has_table_privilege(r.oid,c.oid,'SELECT'))
        ))
      ))
  )
) AS ok;

GRANT USAGE ON SCHEMA query_api TO okr_query;
GRANT SELECT ON query_api.shared_snapshot,query_api.shared_people,query_api.shared_nodes,query_api.shared_logs TO okr_query;
GRANT SELECT ON query_api.progress_logs,query_api.sync_schedule,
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
  query_api.legacy_report_releases TO okr_query;
GRANT SELECT ON query_api.nodes,query_api.edges,query_api.people,query_api.statistics,
  query_api.filtered_statistics,query_api.logs,query_api.authors,query_api.author_counts,query_api.analysis,query_api.focus,query_api.progress,query_api.isolated TO okr_query;
RESET ROLE;
DO $$
BEGIN
  IF NOT (SELECT ok FROM query_api.isolated) THEN RAISE EXCEPTION 'Unsafe query privileges'; END IF;
END $$;
COMMIT;
