CREATE TABLE IF NOT EXISTS report_focus_edits (
  id uuid PRIMARY KEY,
  before_report_id uuid NOT NULL REFERENCES reports(id),
  after_report_id uuid UNIQUE NOT NULL REFERENCES reports(id),
  admin_id uuid NOT NULL REFERENCES admins(id),
  changes jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
