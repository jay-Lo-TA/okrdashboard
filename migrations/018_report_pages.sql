-- Reports and revisions are append-only. Project each version in the same
-- transaction, including imports, without changing the original audit record.
CREATE TABLE report_pages (
  report_id uuid PRIMARY KEY REFERENCES reports(id) ON DELETE CASCADE,
  metadata jsonb NOT NULL,
  run jsonb,
  stats jsonb,
  owners jsonb,
  meeting_focus jsonb,
  focus jsonb
);

CREATE TABLE report_page_krs (
  report_id uuid REFERENCES report_pages(report_id) ON DELETE CASCADE,
  filled boolean NOT NULL,
  position integer NOT NULL,
  kr_id text,
  node jsonb,
  analysis jsonb,
  reported_progress jsonb,
  legacy_logs jsonb,
  PRIMARY KEY (report_id,filled,position)
);

CREATE FUNCTION project_report_page(r reports) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO report_pages
  SELECT r.id,coalesce(jsonb_object_agg(key,value),'{}'),r.data->'run',r.data->'stats',
    r.data->'owners',r.data->'meetingFocus',r.data->'focus'
  FROM jsonb_each(CASE WHEN jsonb_typeof(r.data)='object' THEN r.data ELSE '{}' END)
  WHERE key IN ('snapshotId','source','generatedAt','extractedAt','editedAt','sourceReportId',
    'model','instructionVersion','workflowVersion');

  -- Native Friday reports use their frozen week hits, never a copied log array.
  -- Older reports may have no usable snapshot. Preserve their exact selections.
  INSERT INTO report_page_krs
  SELECT r.id,true,ord,item#>>'{node,id}',item->'node',item->'analysis',item->'reportedProgress',
    CASE WHEN r.week_version_id IS NULL THEN item->'logs' END
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.data->'entries')='array'
    THEN r.data->'entries' ELSE '[]' END) WITH ORDINALITY AS t(item,ord)
  UNION ALL
  SELECT r.id,false,ord,item->>'id',item,NULL,NULL,NULL
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.data->'missing')='array'
    THEN r.data->'missing' ELSE '[]' END) WITH ORDINALITY AS t(item,ord);
END;
$$;

CREATE FUNCTION on_report_insert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM project_report_page(NEW);
  RETURN NEW;
END;
$$;
CREATE TRIGGER report_page_insert AFTER INSERT ON reports
  FOR EACH ROW EXECUTE FUNCTION on_report_insert();
SELECT project_report_page(r) FROM reports r;
