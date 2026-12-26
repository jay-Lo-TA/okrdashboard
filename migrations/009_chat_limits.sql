CREATE TABLE chat_limits (
  account_id uuid PRIMARY KEY REFERENCES admins(id) ON DELETE CASCADE,
  attempts int NOT NULL DEFAULT 1,
  since timestamptz NOT NULL DEFAULT now(),
  last_started timestamptz NOT NULL DEFAULT now()
);
