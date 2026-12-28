-- Friday collection and daily sync use separate slots and the same job queue.
ALTER TABLE sync_schedule ADD CHECK (purpose <> 'friday' OR (
  extract(isodow FROM next_run_at AT TIME ZONE 'Asia/Shanghai') = 5 AND
  (next_run_at AT TIME ZONE 'Asia/Shanghai')::time = time '07:00'
));

ALTER TABLE okr_week_versions ADD UNIQUE (id,source_key,period_end);
ALTER TABLE sync_runs
  ADD COLUMN week_version_id uuid,
  -- A busy one_sync must not discard the previous attempt or its bound snapshot.
  ADD COLUMN retry_requested boolean NOT NULL DEFAULT false,
  ADD CHECK (purpose <> 'friday' OR (
    extract(isodow FROM scheduled_at AT TIME ZONE 'Asia/Shanghai') = 5 AND
    (scheduled_at AT TIME ZONE 'Asia/Shanghai')::time = time '07:00'
  )),
  ADD CHECK (week_version_id IS NULL OR
    (purpose = 'friday' AND (snapshot_id IS NOT NULL OR missed_at IS NOT NULL))),
  ADD FOREIGN KEY (week_version_id,source_key,scheduled_at)
    REFERENCES okr_week_versions(id,source_key,period_end),
  ADD FOREIGN KEY (week_version_id,snapshot_id)
    REFERENCES okr_week_versions(id,due_snapshot_id);
