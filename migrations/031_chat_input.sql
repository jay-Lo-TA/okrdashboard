-- Keep only a request-bound fingerprint while the question is withheld.
CREATE TABLE chat_input_checks (
  answer_id uuid PRIMARY KEY REFERENCES chat_messages(id) ON DELETE CASCADE,
  fingerprint text NOT NULL
);
