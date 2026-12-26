ALTER TABLE admins ADD COLUMN memory_enabled boolean NOT NULL DEFAULT true;

CREATE TABLE memories (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
  content text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX memories_recent ON memories(account_id, updated_at DESC);
