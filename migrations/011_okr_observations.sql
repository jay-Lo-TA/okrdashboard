-- feishu:<lowercase SHA-256 of UTF-8 JSON.stringify([resolved Base token,
-- objectives.id, keyResults.id, people.id, logs.id])>. Rebinding a table changes
-- the scope; changing credentials, mappings or config version alone does not.
-- Without proof of the original binding, isolate records to snapshot:<UUID>.
CREATE TABLE okr_snapshots (
  snapshot_id uuid PRIMARY KEY REFERENCES snapshots(id),
  source_key text NOT NULL CHECK (
    source_key ~ '^feishu:[0-9a-f]{64}$' OR source_key = 'snapshot:' || snapshot_id::text
  ),
  source_url text NOT NULL,
  source_scope text NOT NULL DEFAULT 'all_records',
  timezone text NOT NULL DEFAULT 'Asia/Shanghai',
  versions jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(versions) = 'object'),
  read_started_at timestamptz,
  observed_at timestamptz NOT NULL,
  UNIQUE (snapshot_id, source_key)
);
CREATE INDEX okr_snapshots_source ON okr_snapshots(source_key, observed_at DESC, snapshot_id);

-- Stable identity only. Names, status and relationships belong to observations.
CREATE TABLE okr_entities (
  source_key text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('person', 'o', 'k', 'log')),
  record_id text NOT NULL CHECK (btrim(record_id) <> ''),
  PRIMARY KEY (source_key, kind, record_id)
);

CREATE TABLE okr_people (
  snapshot_id uuid NOT NULL,
  source_key text NOT NULL,
  kind text GENERATED ALWAYS AS ('person') STORED,
  record_id text NOT NULL,
  position int NOT NULL CHECK (position >= 0),
  name text NOT NULL,
  dept text NOT NULL DEFAULT '',
  account_display text NOT NULL DEFAULT '',
  account_ids text[] NOT NULL DEFAULT '{}',
  PRIMARY KEY (snapshot_id, record_id),
  UNIQUE (snapshot_id, position),
  FOREIGN KEY (snapshot_id, source_key) REFERENCES okr_snapshots(snapshot_id, source_key),
  FOREIGN KEY (source_key, kind, record_id) REFERENCES okr_entities(source_key, kind, record_id)
);

-- Only real O and KR nodes. Roots and the unlinked-results display group can
-- be derived from node order and the absence of incoming edges.
CREATE TABLE okr_nodes (
  snapshot_id uuid NOT NULL,
  source_key text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('o', 'k')),
  record_id text NOT NULL,
  position int NOT NULL CHECK (position >= 0),
  title text NOT NULL,
  owner text NOT NULL DEFAULT '',
  assistants text NOT NULL DEFAULT '',
  dept text NOT NULL DEFAULT '',
  period text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT '',
  progress text NOT NULL DEFAULT '',
  start_display text NOT NULL DEFAULT '',
  end_display text NOT NULL DEFAULT '',
  measure text NOT NULL DEFAULT '',
  baseline text NOT NULL DEFAULT '',
  data_source text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '',
  priority text NOT NULL DEFAULT '',
  rating text NOT NULL DEFAULT '',
  PRIMARY KEY (snapshot_id, record_id),
  UNIQUE (snapshot_id, position),
  UNIQUE (snapshot_id, kind, record_id),
  FOREIGN KEY (snapshot_id, source_key) REFERENCES okr_snapshots(snapshot_id, source_key),
  FOREIGN KEY (source_key, kind, record_id) REFERENCES okr_entities(source_key, kind, record_id)
);

-- Preserve children order separately from objectiveIds and parentResultIds.
CREATE TABLE okr_edges (
  snapshot_id uuid NOT NULL,
  parent_id text NOT NULL,
  parent_kind text NOT NULL,
  child_id text NOT NULL,
  child_kind text NOT NULL,
  child_position int NOT NULL CHECK (child_position >= 0),
  parent_position int NOT NULL CHECK (parent_position >= 0),
  CHECK (parent_id <> child_id AND (parent_kind = 'o' OR child_kind = 'k')),
  PRIMARY KEY (snapshot_id, parent_id, child_id),
  UNIQUE (snapshot_id, parent_id, child_position),
  UNIQUE (snapshot_id, child_id, parent_kind, parent_position),
  FOREIGN KEY (snapshot_id, parent_kind, parent_id) REFERENCES okr_nodes(snapshot_id, kind, record_id),
  FOREIGN KEY (snapshot_id, child_kind, child_id) REFERENCES okr_nodes(snapshot_id, kind, record_id)
);

-- A display value or an external user reference alone does not identify a
-- people-table row. Keep person_id null unless the link is established.
CREATE TABLE okr_node_people (
  snapshot_id uuid NOT NULL,
  node_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('owner', 'assistant')),
  position int NOT NULL CHECK (position >= 0),
  person_id text,
  source_ref text,
  display_name text NOT NULL,
  PRIMARY KEY (snapshot_id, node_id, role, position),
  UNIQUE (snapshot_id, node_id, role, person_id),
  FOREIGN KEY (snapshot_id, node_id) REFERENCES okr_nodes(snapshot_id, record_id),
  FOREIGN KEY (snapshot_id, person_id) REFERENCES okr_people(snapshot_id, record_id)
);
CREATE INDEX okr_node_people_person ON okr_node_people(snapshot_id, person_id, role);

CREATE TABLE okr_logs (
  snapshot_id uuid NOT NULL,
  source_key text NOT NULL,
  kind text GENERATED ALWAYS AS ('log') STORED,
  record_id text NOT NULL,
  position int NOT NULL CHECK (position >= 0),
  business_date date,
  business_date_raw text,
  author text NOT NULL,
  body text NOT NULL,
  reported_progress double precision CHECK (reported_progress BETWEEN 0 AND 100),
  filled_at timestamptz,
  filled_at_source text,
  filled_at_raw text,
  filled_at_precision text,
  filled_at_timezone text,
  time_missing_reason text,
  CHECK (
    (filled_at IS NULL AND NULLIF(btrim(time_missing_reason), '') IS NOT NULL)
    OR (filled_at IS NOT NULL AND time_missing_reason IS NULL
      AND NULLIF(btrim(filled_at_source), '') IS NOT NULL
      AND NULLIF(btrim(filled_at_raw), '') IS NOT NULL
      AND filled_at_precision IS NOT NULL
      AND filled_at_precision IN ('second', 'millisecond', 'microsecond')
      AND NULLIF(btrim(filled_at_timezone), '') IS NOT NULL)
  ),
  PRIMARY KEY (snapshot_id, record_id),
  UNIQUE (snapshot_id, position),
  FOREIGN KEY (snapshot_id, source_key) REFERENCES okr_snapshots(snapshot_id, source_key),
  FOREIGN KEY (source_key, kind, record_id) REFERENCES okr_entities(source_key, kind, record_id)
);
CREATE INDEX okr_logs_filled_at ON okr_logs(snapshot_id, filled_at);

CREATE TABLE okr_log_authors (
  snapshot_id uuid NOT NULL,
  log_id text NOT NULL,
  position int NOT NULL CHECK (position >= 0),
  person_id text,
  source_ref text,
  display_name text NOT NULL,
  PRIMARY KEY (snapshot_id, log_id, position),
  UNIQUE (snapshot_id, log_id, person_id),
  FOREIGN KEY (snapshot_id, log_id) REFERENCES okr_logs(snapshot_id, record_id),
  FOREIGN KEY (snapshot_id, person_id) REFERENCES okr_people(snapshot_id, record_id)
);

CREATE TABLE okr_log_krs (
  snapshot_id uuid NOT NULL,
  log_id text NOT NULL,
  kr_id text NOT NULL,
  kr_kind text GENERATED ALWAYS AS ('k') STORED,
  position int NOT NULL CHECK (position >= 0),
  PRIMARY KEY (snapshot_id, log_id, kr_id),
  UNIQUE (snapshot_id, log_id, position),
  FOREIGN KEY (snapshot_id, log_id) REFERENCES okr_logs(snapshot_id, record_id),
  FOREIGN KEY (snapshot_id, kr_kind, kr_id) REFERENCES okr_nodes(snapshot_id, kind, record_id)
);
CREATE INDEX okr_log_krs_by_kr ON okr_log_krs(snapshot_id, kr_id, log_id);
