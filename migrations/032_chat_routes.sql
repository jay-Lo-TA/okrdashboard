-- Older turns and preferences have no reliable routing metadata.
ALTER TABLE chat_messages ADD COLUMN chat_route text
  CHECK (chat_route IS NULL OR chat_route IN ('ordinary','business') AND role='assistant' AND status='completed');
ALTER TABLE memories ADD COLUMN direct_input boolean NOT NULL DEFAULT false;
