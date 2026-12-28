-- Only completed assistant turns can carry server-selected week references.
ALTER TABLE chat_messages ADD COLUMN week_context jsonb
  CHECK (week_context IS NULL OR (role='assistant' AND status='completed'
    AND jsonb_typeof(week_context)='object'));
