CREATE TABLE IF NOT EXISTS report_batches (
  job_id uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  batch_key text NOT NULL,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(job_id,batch_key)
);
