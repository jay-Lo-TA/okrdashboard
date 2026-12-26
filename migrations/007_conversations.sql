CREATE TABLE conversations (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
  title text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (account_id, id)
);
CREATE INDEX conversations_recent ON conversations(account_id, updated_at DESC);

CREATE TABLE chat_messages (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  position bigint GENERATED ALWAYS AS IDENTITY,
  request_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  content text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'completed', 'failed', 'stopped')),
  attempt int NOT NULL DEFAULT 1,
  sources jsonb NOT NULL DEFAULT '[]',
  FOREIGN KEY (account_id, conversation_id) REFERENCES conversations(account_id, id) ON DELETE CASCADE,
  UNIQUE (account_id, request_id, role)
);
CREATE INDEX chat_messages_order ON chat_messages(conversation_id, position);
