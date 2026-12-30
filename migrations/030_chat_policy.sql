-- Reuse the singleton and its existing application grants. Query roles
-- have no access to these columns. Seed only during this migration.
ALTER TABLE app_state
  ADD COLUMN chat_policy jsonb,
  ADD COLUMN chat_draft jsonb,
  ADD COLUMN chat_policy_trials jsonb,
  ADD COLUMN chat_policy_preview text;

WITH seed AS (
  SELECT '{"categories":{"nodes":true,"relations":true,"people":true,"statistics":true,
    "logs":true,"analysis":true,"progress":true},"rules":[]}'::jsonb AS settings
)
UPDATE app_state SET
  chat_policy = settings || '{"version":1}'::jsonb,
  chat_draft = settings || '{"revision":1}'::jsonb
FROM seed WHERE id=1;

ALTER TABLE app_state
  ALTER COLUMN chat_policy SET NOT NULL,
  ALTER COLUMN chat_draft SET NOT NULL;
