import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import { normalize, refs, sourceKey, text, type RecordRow } from "./feishu";
import { reconcileLogCreation } from "./log-created-times";
import { collectWeekSupplements } from "./week-supplements";
import type { Snapshot, Source } from "./types";

type Transaction = {
  query(sql: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
};

const timestamp = z.iso.datetime({ offset: true });
function filledTime(field: Snapshot["filledAtField"], raw: unknown) {
  const value =
    raw == null ? null : typeof raw === "string" ? raw : JSON.stringify(raw);
  const result = {
    filled_at_source: field?.id ?? null,
    filled_at_raw: value,
    filled_at: null as string | null,
    filled_at_precision: null as string | null,
    filled_at_timezone: null as string | null,
    time_missing_reason: null as string | null,
  };
  if (!field) result.time_missing_reason = "未映射首次有效填写时间";
  else if (!field.id || field.type !== 5 || field.verifiedFirstFill !== true)
    result.time_missing_reason = "未核实首次有效填写时间字段";
  else if (!value) result.time_missing_reason = "首次有效填写时间为空";
  else if (/^\d{12,13}$/.test(value)) {
    result.filled_at = new Date(Number(value)).toISOString();
    result.filled_at_precision = "millisecond";
    result.filled_at_timezone = "UTC";
  } else {
    // Preserve sub-millisecond digits all the way to PostgreSQL.
    const parts = value.match(
      /T\d\d:\d\d:\d\d(?:\.(\d{1,6}))?(Z|[+-]\d\d:\d\d)$/,
    );
    if (
      !parts ||
      value.startsWith("0000-") ||
      !timestamp.safeParse(value).success ||
      parts[2].slice(1) > "14:00"
    )
      result.time_missing_reason = "填写时间无效或缺少秒级精度、时区";
    else {
      result.filled_at = value;
      result.filled_at_precision = !parts[1]
        ? "second"
        : parts[1].length <= 3
          ? "millisecond"
          : "microsecond";
      result.filled_at_timezone = parts[2];
    }
  }
  return result;
}

function rawRecords(snapshot: Snapshot, role: string) {
  const records = snapshot.raw?.[role] as RecordRow[] | undefined;
  return new Map((records ?? []).map((r) => [r.record_id, r.fields]));
}

function userIds(value: unknown) {
  return value && typeof value === "object"
    ? refs(Array.isArray(value) ? value : [value])
    : [];
}

// A historical Wiki URL cannot establish the original resolved Base binding.
export function snapshotRows(
  snapshot_id: string,
  snapshot: Snapshot,
  source?: Source,
) {
  const config = source?.url === snapshot.source ? source : undefined;
  const base = config?.url.match(
    /^https:\/\/(?:[\w-]+\.)?feishu\.cn\/base\/(\w+)(?:[/?#]|$)/,
  )?.[1];
  const source_key =
    snapshot.sourceKey ??
    (base && config ? sourceKey(config, base) : "snapshot:" + snapshot_id);
  const scope = { snapshot_id, source_key };
  const metadata = snapshot.graph.snapshot;
  const field = snapshot.filledAtField ?? config?.tables.logs.fields.filledAt;
  const people = rawRecords(snapshot, "people");
  const nodeFields = new Map([
    ...rawRecords(snapshot, "objectives"),
    ...rawRecords(snapshot, "keyResults"),
  ]);
  const logFields = rawRecords(snapshot, "logs");
  const { nodes } = snapshot.graph;
  // jsonb object key order differs from the four source arrays.
  const real = [...new Set([...nodeFields.keys(), ...Object.keys(nodes)])]
    .map((id) => nodes[id])
    .filter((n) => n.type !== "a");
  const { logs } = snapshot;
  const persons = (
    value: unknown,
    display: string,
    ownerIds: string[] = [],
  ) => {
    const names = display.split("；");
    const ids =
      value == null
        ? ownerIds
        : typeof value === "string" && people.has(value)
          ? [value]
          : userIds(value);
    const entries = ids.length ? ids : names.filter(Boolean).map(() => null);
    const seen = new Set<string>();
    return entries
      .flatMap((id, index) => {
        const person = id && people.get(id);
        if (id && person && seen.has(id)) return [];
        if (id && person) seen.add(id);
        return {
          person_id: person ? id : null,
          source_ref: id && (person || id !== names[index]) ? id : null,
          display_name: person ? text(person.name) : (names[index] ?? ""),
        };
      })
      .map((p, position) => ({ ...p, position }));
  };
  const parentOrder = new Map<string, string[]>();
  const edges = real.flatMap((parent) =>
    [...new Set(parent.children)].map((child_id, child_position) => {
      const child = nodes[child_id];
      const key = parent.type + child_id;
      let order = parentOrder.get(key);
      if (!order) {
        const ids =
          parent.type === "k"
            ? child.parentResultIds
            : child.type === "o"
              ? refs(nodeFields.get(child_id)?.parentIds)
              : child.objectiveIds;
        order = [...new Set(ids)];
        parentOrder.set(key, order);
      }
      if (!order.includes(parent.id)) order.push(parent.id);
      return {
        snapshot_id,
        parent_id: parent.id,
        parent_kind: parent.type,
        child_id,
        child_kind: child.type,
        child_position,
        parent_position: order.indexOf(parent.id),
      };
    }),
  );
  return {
    snapshot: {
      ...scope,
      source_url: snapshot.source,
      source_scope: metadata.scope ?? "all_records",
      timezone: metadata.timezone ?? "Asia/Shanghai",
      versions: snapshot.versions,
      read_started_at: metadata.readStartedAt ?? null,
      observed_at: snapshot.extractedAt,
    },
    okr_entities: [
      ...[...people.keys()].map((record_id) => ({
        source_key,
        kind: "person",
        record_id,
      })),
      ...real.map((n) => ({ source_key, kind: n.type, record_id: n.id })),
      ...logs.map((l) => ({ source_key, kind: "log", record_id: l.recordId })),
    ],
    okr_people: [...people].map(([record_id, p], position) => ({
      ...scope,
      record_id,
      position,
      name: text(p.name),
      dept: text(p.dept),
      account_display: text(p.account),
      account_ids: userIds(p.account),
    })),
    okr_nodes: real.map((n, position) => ({
      ...scope,
      record_id: n.id,
      kind: n.type,
      position,
      title: n.title,
      owner: n.owner,
      assistants: n.assistants ?? "",
      dept: n.dept,
      period: n.period,
      status: n.status,
      progress: n.progress,
      start_display: n.start,
      end_display: n.end,
      measure: n.measure ?? "",
      baseline: n.baseline ?? "",
      data_source: n.dataSource ?? "",
      description: n.description ?? "",
      priority: n.priority ?? "",
      rating: n.rating ?? "",
    })),
    okr_logs: logs.map((l, position) => {
      const f = logFields.get(l.recordId);
      return {
        ...scope,
        record_id: l.recordId,
        position,
        business_date: l.date || null,
        business_date_raw: f?.date == null ? null : String(f.date),
        author: l.author,
        body: l.body,
        reported_progress: l.reportedProgress ?? null,
        ...filledTime(
          field,
          f?.filledAt === undefined &&
            field &&
            field.id === config?.tables.logs.fields.date?.id
            ? f?.date
            : f?.filledAt,
        ),
      };
    }),
    okr_edges: edges,
    okr_node_people: real.flatMap((n) => {
      const fields = nodeFields.get(n.id);
      return [
        ...persons(fields?.owner, n.owner, n.ownerIds).map((p) => ({
          snapshot_id,
          node_id: n.id,
          role: "owner",
          ...p,
        })),
        ...persons(fields?.assistants, n.assistants ?? "").map((p) => ({
          snapshot_id,
          node_id: n.id,
          role: "assistant",
          ...p,
        })),
      ];
    }),
    okr_log_authors: logs.flatMap((l) =>
      persons(logFields.get(l.recordId)?.author, l.author).map((p) => ({
        snapshot_id,
        log_id: l.recordId,
        ...p,
      })),
    ),
    okr_log_krs: logs.flatMap((l) =>
      [...new Set(l.krIds)].map((kr_id, position) => ({
        snapshot_id,
        log_id: l.recordId,
        kr_id,
        position,
      })),
    ),
  };
}

// Both entry points require the caller's transaction, including pointer and job updates.
export async function writeObservations(
  tx: Transaction,
  id: string,
  data: Snapshot,
  source?: Source,
) {
  const { snapshot, ...tables } = snapshotRows(id, data, source);
  const inserted = await tx.query(
    `INSERT INTO okr_snapshots SELECT * FROM jsonb_populate_record(NULL::okr_snapshots,$1::jsonb)
     ON CONFLICT(snapshot_id) DO NOTHING RETURNING snapshot_id`,
    [JSON.stringify(snapshot)],
  );
  if (!inserted.rows.length) return false;
  // Only static table and column keys from snapshotRows enter SQL. All values are bound.
  for (const [table, rows] of Object.entries(tables)) {
    if (!rows.length) continue;
    const columns = Object.keys(rows[0]).join(",");
    const conflict = table === "okr_entities" ? "ON CONFLICT DO NOTHING" : "";
    await tx.query(
      `INSERT INTO ${table} (${columns})
       SELECT ${columns} FROM jsonb_populate_recordset(NULL::${table},$1::jsonb) ${conflict}`,
      [JSON.stringify(rows)],
    );
  }
  return true;
}

// A projection and its relational copy are not independent evidence.
// Replay the mapped fields before insertion. Preserve a conflicting capture
// for its original job, but exclude it from homepage sharing.
async function consistentCapture(
  tx: Transaction,
  configId: string,
  data: Snapshot,
) {
  const [config] = (
    await tx.query(
      "SELECT data->'tables' AS tables FROM configurations WHERE id=$1 AND kind='source'",
      [configId],
    )
  ).rows as Pick<Source, "tables">[];
  if (!config?.tables) return false;
  try {
    const rebuilt = normalize(
      { url: data.source, tables: config.tables },
      data.raw as Record<string, RecordRow[]>,
      data.versions,
      data.catalog,
    );
    const comparable = (s: Snapshot) =>
      JSON.parse(JSON.stringify([s.graph.nodes, s.logs]));
    return isDeepStrictEqual(comparable(data), comparable(rebuilt));
  } catch {
    return false;
  }
}

export async function writeSnapshot(
  tx: Transaction,
  id: string,
  data: Snapshot,
  configId?: string,
) {
  const stored =
    configId &&
    data.sourceKey?.startsWith("feishu:") &&
    !(await consistentCapture(tx, configId, data))
      ? { ...data, sharedProjectionInvalid: true }
      : data;
  const inserted = await tx.query(
    `INSERT INTO snapshots(id,source_config_id,data,created_at) VALUES($1,$2,$3,clock_timestamp())
     ON CONFLICT(id) DO NOTHING RETURNING id`,
    [id, configId ?? null, stored],
  );
  if (!inserted.rows.length) return false;
  const written = await writeObservations(tx, id, data);
  if (
    written &&
    data.sourceKey?.startsWith("feishu:") &&
    Array.isArray(data.raw?.logs) &&
    (!data.raw.logs.length ||
      data.raw.logs.some((r) => Object.hasOwn(r, "created_time")))
  ) {
    await reconcileLogCreation(tx, id, "sync");
    await collectWeekSupplements(tx, id, data.sourceKey);
  }
  return written;
}
