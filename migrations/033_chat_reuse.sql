-- No inferred provenance for legacy text. Keep original messages and memories intact.
ALTER TABLE chat_messages ADD COLUMN reuse_scope jsonb;
ALTER TABLE memories ADD COLUMN reuse_scope jsonb;
