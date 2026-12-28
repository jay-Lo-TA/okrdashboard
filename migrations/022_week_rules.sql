-- Later versions at the same boundary supersede an unstarted rule without rewriting it.
CREATE TABLE okr_week_rules (
  source_key text NOT NULL CHECK (source_key ~ '^feishu:[0-9a-f]{64}$'),
  rule_number int NOT NULL CHECK (rule_number > 0),
  rule_version text NOT NULL UNIQUE,
  weekday int NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  cutoff_time text NOT NULL CHECK (cutoff_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  statuses jsonb NOT NULL CHECK (statuses = '"all"' OR
    (jsonb_typeof(statuses) = 'array' AND jsonb_array_length(statuses) > 0)),
  boundary_version text NOT NULL,
  coverage_version text NOT NULL,
  effective_at timestamptz NOT NULL,
  first_cutoff timestamptz NOT NULL,
  legacy_until timestamptz,
  PRIMARY KEY (source_key,rule_number),
  UNIQUE (source_key,rule_version),
  CHECK (legacy_until IS NULL OR (rule_number = 1 AND legacy_until <= effective_at)),
  CHECK (first_cutoff - effective_at BETWEEN interval '24 hours' AND interval '336 hours'),
  CHECK (extract(dow FROM first_cutoff AT TIME ZONE 'Asia/Shanghai') = weekday
    AND (first_cutoff AT TIME ZONE 'Asia/Shanghai')::time = cutoff_time::time)
);

CREATE TABLE okr_week_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_key text NOT NULL,
  action text NOT NULL,
  actor_id uuid NOT NULL REFERENCES admins(id),
  actor_name text NOT NULL,
  occurred_at timestamptz NOT NULL,
  before_value jsonb NOT NULL,
  after_value jsonb NOT NULL
);
CREATE INDEX okr_week_audit_history ON okr_week_audit(source_key,action,id);

CREATE FUNCTION protect_week_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '统计周规则和审计记录只可追加';
END $$;
CREATE TRIGGER protect_week_rules BEFORE UPDATE OR DELETE ON okr_week_rules
  FOR EACH ROW EXECUTE FUNCTION protect_week_history();
CREATE TRIGGER protect_week_audit BEFORE UPDATE OR DELETE ON okr_week_audit
  FOR EACH ROW EXECUTE FUNCTION protect_week_history();
