import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { normalize, type RecordRow } from "./feishu";
import { snapshotRows, writeObservations } from "./okr-snapshot";
import {
  roles,
  sourceSchema,
  type Node,
  type Snapshot,
  type Source,
} from "./types";

type Connection = Parameters<typeof writeObservations>[0];
type Options = {
  mode: "check" | "apply";
  limit?: number;
  after?: string;
  snapshot?: string;
};
const emptyCounts = {
  recovered: 0,
  dateOnly: 0,
  modifiedOnly: 0,
  otherMissing: 0,
};
export type BackfillEntry = typeof emptyCounts & {
  id: string;
  status: "success" | "skipped" | "error";
  reason?: string;
};

// Only these diagnostics, never database details, source values or parser messages, leave the tool.
class Issue extends Error {}
const validId = (value: unknown) => typeof value === "string" && value.trim();
const instant = z.iso.datetime({ offset: true });
const metadata = z.object({
  source: z.string().trim().min(1),
  extractedAt: instant,
  versions: z.record(z.string(), z.number()),
  graph: z.object({ snapshot: z.object({ readStartedAt: instant.nullish() }) }),
});
const reportedProgress = z.number().min(0).max(100).nullish();
const businessDate = z.union([z.iso.date(), z.literal("")]);

function prepare(id: string, data: Snapshot, source?: Source) {
  const raw = data?.raw as Record<string, RecordRow[]>;
  for (const role of roles) {
    if (!Array.isArray(raw?.[role])) throw new Issue("missing-table:" + role);
    const ids = new Set<string>();
    for (const row of raw[role]) {
      if (!validId(row?.record_id)) throw new Issue("missing-id:" + role);
      if (ids.has(row.record_id)) throw new Issue("duplicate-id:" + role);
      ids.add(row.record_id);
      if (
        !row.fields ||
        typeof row.fields !== "object" ||
        Array.isArray(row.fields)
      )
        throw new Issue("invalid-format:" + role);
    }
  }
  const nodes = data.graph?.nodes;
  if (
    !nodes ||
    !Array.isArray(data.logs) ||
    !metadata.safeParse(data).success ||
    (!raw.objectives.length && !raw.keyResults.length)
  )
    throw new Issue("invalid-format");
  if (
    (source &&
      (!sourceSchema.safeParse(source).success ||
        source.url !== data.source)) ||
    (data.sourceKey != null &&
      data.sourceKey !== "snapshot:" + id &&
      !/^feishu:[a-f0-9]{64}$/.test(data.sourceKey))
  )
    throw new Issue("invalid-source");
  if (Object.values(nodes).some((n) => !validId(n?.id)))
    throw new Issue("missing-id:nodes");
  if (data.logs.some((l) => !validId(l?.recordId)))
    throw new Issue("missing-id:logs");
  // Legacy snapshots without mappings can still prove dates, IDs, links and text.
  // Do not infer their option labels or progress units from a different configuration.
  const original = normalize(
    source ?? { url: data.source },
    raw,
    data.versions,
    source ? data.catalog : undefined,
  );
  function comparable(n: Node) {
    const { dept, period, status, priority, rating, progress, ...known } = n;
    return source ? n : known;
  }
  if (
    Object.keys(nodes).length !== Object.keys(original.graph.nodes).length ||
    Object.entries(original.graph.nodes).some(
      ([key, n]) =>
        !nodes[key] ||
        !isDeepStrictEqual(comparable(n), comparable(nodes[key])),
    )
  )
    throw new Issue("raw-mismatch:nodes");
  if (
    original.logs.length !== data.logs.length ||
    original.logs.some((r, i) => {
      const log = data.logs[i];
      return (
        r.recordId !== log.recordId ||
        r.body !== log.body ||
        r.author !== log.author ||
        (source && r.reportedProgress !== log.reportedProgress) ||
        !isDeepStrictEqual(r.krIds, log.krIds) ||
        (raw.logs[i].fields.date != null && r.date !== log.date) ||
        !reportedProgress.safeParse(log.reportedProgress).success ||
        !businessDate.safeParse(log.date).success
      );
    })
  )
    throw new Issue("raw-mismatch:logs");

  const rows = snapshotRows(id, data, source);
  const counts = { ...emptyCounts };
  for (const log of rows.okr_logs) {
    const f = raw.logs[log.position].fields;
    if (log.filled_at) counts.recovered++;
    else if (
      f.editedAt != null ||
      f.last_modified_time != null ||
      (data.filledAtField ?? source?.tables.logs.fields.filledAt)?.type === 1002
    )
      counts.modifiedOnly++;
    else if (
      log.business_date &&
      (f.date == null || f.date === log.business_date) &&
      (f.filledAt == null || f.filledAt === log.business_date)
    )
      counts.dateOnly++;
    else counts.otherMissing++;
  }
  return { rows, counts };
}

async function reconcile(
  db: Connection,
  expected: ReturnType<typeof snapshotRows>,
) {
  const { snapshot, okr_entities, ...tables } = expected;
  // Entities are shared across snapshots. Check membership, not the entire source's history.
  const missing = await db.query(
    `SELECT 1 FROM jsonb_populate_recordset(NULL::okr_entities,$1::jsonb) e
     LEFT JOIN okr_entities a USING (source_key,kind,record_id)
     WHERE a.record_id IS NULL LIMIT 1`,
    [JSON.stringify(okr_entities)],
  );
  if (missing.rows.length) throw new Issue("mismatch:okr_entities");
  for (const [table, rows] of Object.entries({
    okr_snapshots: [snapshot],
    ...tables,
  })) {
    // Use PostgreSQL's column types on both sides, including microsecond timestamptz.
    // Column and table names come only from the fixed D03 projection.
    const columns = rows.length ? Object.keys(rows[0]).join(",") : "*";
    const diff = await db.query(
      `WITH expected AS (SELECT ${columns} FROM jsonb_populate_recordset(NULL::${table},$1::jsonb)),
            actual AS (SELECT ${columns} FROM ${table} WHERE snapshot_id=$2)
       SELECT 1 WHERE EXISTS (SELECT * FROM expected EXCEPT ALL SELECT * FROM actual)
                   OR EXISTS (SELECT * FROM actual EXCEPT ALL SELECT * FROM expected)`,
      [JSON.stringify(rows), snapshot.snapshot_id],
    );
    if (diff.rows.length) throw new Issue("mismatch:" + table);
  }
}

export async function inspectSnapshot(
  db: Connection,
  id: string,
  mode: Options["mode"],
) {
  const [record] = (
    await db.query(
      `SELECT s.data,c.data AS source,s.source_config_id,o.snapshot_id IS NOT NULL AS present
       FROM snapshots s LEFT JOIN configurations c ON c.id=s.source_config_id AND c.kind='source'
       LEFT JOIN okr_snapshots o ON o.snapshot_id=s.id WHERE s.id=$1`,
      [id],
    )
  ).rows as {
    data: Snapshot;
    source?: Source;
    source_config_id: string | null;
    present: boolean;
  }[];
  if (!record) throw new Issue("snapshot-not-found");
  if (record.source_config_id && !record.source)
    throw new Issue("invalid-source");
  const { data, source } = record;
  const { rows, counts } = prepare(id, data, source);
  let present = record.present;
  if (!present && mode === "apply")
    present = !(await writeObservations(db, id, data, source));
  if (present || mode === "apply") await reconcile(db, rows);
  return { data, present, counts };
}

// Both passes use a dedicated connection, frozen IDs and one transaction per item.
// A callback runs after commit, so its last emitted ID is a safe resume cursor.
export async function backfillItem<T>(
  db: Connection,
  mode: Options["mode"],
  process: () => Promise<T>,
  failed: (reason: string) => T,
): Promise<T> {
  await db.query(
    mode === "check"
      ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
      : "BEGIN",
  );
  try {
    const result = await process();
    await db.query("COMMIT");
    return result;
  } catch (err) {
    await db.query("ROLLBACK");
    const code = (err as { code?: string })?.code;
    const reason =
      err instanceof Issue
        ? err.message
        : code && /^[A-Z0-9]{5}$/.test(code)
          ? "database:" + code
          : "invalid-format";
    return failed(reason);
  }
}

export async function backfillIds(
  db: Connection,
  table: "snapshots" | "reports",
  options: Omit<Options, "snapshot">,
  single?: string,
) {
  const { mode, after, limit = 100 } = options;
  if (
    !["check", "apply"].includes(mode) ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    (single != null &&
      (!z.guid().safeParse(single).success ||
        after != null ||
        options.limit != null)) ||
    (after != null && !z.guid().safeParse(after).success)
  )
    throw new Issue("invalid-options");
  if (
    after &&
    !(await db.query(`SELECT 1 FROM ${table} WHERE id=$1`, [after])).rows.length
  )
    throw new Issue("cursor-not-found");
  return single
    ? [{ id: single.toLowerCase() }]
    : ((
        await db.query(
          `SELECT id FROM ${table} WHERE ${table === "reports" ? "week_version_id IS NULL AND" : ""} ($1::uuid IS NULL OR
        (created_at,id) > (SELECT created_at,id FROM ${table} WHERE id=$1))
       ORDER BY created_at,id LIMIT $2`,
          [after ?? null, limit],
        )
      ).rows as { id: string }[]);
}

export async function backfillSnapshots(
  db: Connection,
  options: Options,
  report?: (entry: BackfillEntry) => void | Promise<void>,
) {
  const { mode, after } = options;
  const batch = await backfillIds(db, "snapshots", options, options.snapshot);
  const summary = {
    mode,
    success: 0,
    skipped: 0,
    error: 0,
    ...emptyCounts,
    after: after ?? null,
  };
  for (const { id } of batch) {
    const entry = await backfillItem<BackfillEntry>(
      db,
      mode,
      async () => {
        const { present, counts } = await inspectSnapshot(db, id, mode);
        return { id, status: present ? "skipped" : "success", ...counts };
      },
      (reason) => ({ id, status: "error", reason, ...emptyCounts }),
    );
    summary[entry.status]++;
    summary.after = id;
    for (const key of Object.keys(emptyCounts) as (keyof typeof emptyCounts)[])
      summary[key] += entry[key];
    await report?.(entry);
  }
  return summary;
}
