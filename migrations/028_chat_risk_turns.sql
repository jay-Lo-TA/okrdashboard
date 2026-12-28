-- Bind private replay evidence to the answer, including failed and stopped attempts.
CREATE TABLE chat_risk_turns (
  answer_id uuid PRIMARY KEY REFERENCES chat_messages(id) ON DELETE CASCADE,
  context jsonb NOT NULL,
  display jsonb
);
