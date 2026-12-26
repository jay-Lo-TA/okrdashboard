CREATE TABLE IF NOT EXISTS report_schedule (
  id int PRIMARY KEY CHECK(id=1),
  config jsonb NOT NULL,
  next_run_at timestamptz,
  last_job_id uuid REFERENCES jobs(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
