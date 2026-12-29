import { isDeepStrictEqual } from "node:util";
import { businessQueries, type BusinessClient } from "./query-db";
import type { AgentIdentity } from "./agent-runtime";
import { transaction } from "./db";
import { mixed } from "./chat-access";
import { chatActor } from "./chat-policy";
import { readSnapshotGraph } from "./okr-graph";
import { readWeek } from "./okr-week";
import { weeklyLog } from "./reports";
import { digest } from "./security";
import type { Node, ProgressLog } from "./types";
import { memberCalendar } from "./week-history";
import {
  queryWeekRange,
  queryWeekSource,
  type WeekReference,
} from "./week-query";

// Server only. Keep credentials and the job's explicit source grant out of
// runtime identities, stored references, conversation context and model input.
export type AgentReader =
  | (Extract<AgentIdentity, { kind: "home" }> & { token: string })
  | (Extract<AgentIdentity, { kind: "job" }> & { sourceKey: string });

function grant(
  reader: Extract<AgentReader, { kind: "home" }>,
  scope?: "published" | "progress",
) {
  return chatActor(
    reader.accountId,
    reader.conversationId,
    reader.token,
    scope === "progress" ? [...mixed, "progress"] : scope ? mixed : [],
  );
}

async function read<T>(
  reader: AgentReader,
  signal: AbortSignal | undefined,
  fn: (db: BusinessClient) => Promise<T>,
  progress = false,
) {
  signal?.throwIfAborted();
  // Background jobs retain their own explicit source grant.
  if (reader.kind === "job")
    return transaction(async (db) => {
      await db.query(
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
      );
      const result = await fn(db);
      signal?.throwIfAborted();
      return result;
    });
  const allowed = async () => {
    const account = await grant(reader, progress ? "progress" : "published");
    if (!account || (progress && account.role !== "admin")) throw new Error();
    signal?.throwIfAborted();
  };
  await allowed();
  const result = await businessQueries.read(fn);
  await allowed();
  return result;
}

async function scope(db: BusinessClient, reader: AgentReader) {
  const calendar = await memberCalendar(db);
  if (reader.kind === "home") return { calendar };
  if (
    reader.kind === "job" &&
    reader.taskId &&
    reader.sourceKey &&
    calendar?.sourceKey === reader.sourceKey
  )
    return { calendar };
}

export async function authorizeAgent(reader: AgentReader, signal: AbortSignal) {
  signal.throwIfAborted();
  if (reader.kind === "home") return !!(await grant(reader));
  return read(reader, signal, async (db) => !!(await scope(db, reader)));
}

const stamp = (value: unknown) => digest(JSON.stringify(value));

async function publication(
  db: BusinessClient,
  { cutoffDate, reportId, weekVersionId }: WeekReference,
  now: Date,
  calendar: NonNullable<Awaited<ReturnType<typeof memberCalendar>>>,
) {
  const ref = { cutoffDate, reportId, weekVersionId };
  const result = await queryWeekSource(db, ref, now, calendar);
  if (!result) return null;
  const { entries, missing, run } = result.report.data;
  const { unverifiedCount, ...week } = result.week;
  // An updated edition can add or remove logs without changing frozen stats.
  const contentSnapshotId = run.contentSnapshotId ?? null;
  const original = contentSnapshotId ? await readWeek(db, weekVersionId) : null;
  const frozen =
    original?.status === "complete"
      ? { rows: original.rows, logs: original.logs.map(weeklyLog) }
      : null;
  const facts = { entries, missing, contentSnapshotId, frozen };
  const source = {
    type: "week" as const,
    ...ref,
    stamp: stamp([
      week.start,
      week.end,
      week.ruleVersion,
      week.publishedAt,
      week.observedAt,
      week.stats,
      facts,
    ]),
  };
  return { source, week, ...facts };
}

export async function queryAgentWeeks(
  reader: AgentReader,
  selection: "published" | "calendar" | readonly WeekReference[],
  now = new Date(),
  signal?: AbortSignal,
) {
  const reports: NonNullable<Awaited<ReturnType<typeof publication>>>[] = [];
  const gaps: { start: string; end: string; cutoffDate: string }[] = [];
  const empty = { reports, gaps, comparable: false };
  signal?.throwIfAborted();
  if (reader.kind === "home" && !(await grant(reader))) return empty;
  return read(reader, signal, async (db) => {
    const calendar = (await scope(db, reader))?.calendar;
    if (!calendar) return empty;
    const pins = typeof selection === "string" ? undefined : selection;
    if (
      pins
        ? !Array.isArray(pins) || !pins.length || pins.length > 2
        : selection !== "published" && selection !== "calendar"
    )
      return empty;
    const { weeks } = await queryWeekRange(
      db,
      pins
        ? { from: pins[0].cutoffDate, to: pins.at(-1)!.cutoffDate }
        : selection === "calendar"
          ? { anchor: "latest", count: 2 }
          : { anchor: "all" },
      now,
      pins,
      calendar,
    );
    const indices = weeks.flatMap((w, i) =>
      w.status === "published" ? [i] : [],
    );
    const slots =
      selection === "published" && indices.length
        ? weeks.slice(indices.at(-2) ?? indices[0], indices.at(-1)! + 1)
        : weeks;
    for (const w of slots) {
      signal?.throwIfAborted();
      const report =
        w.status === "published"
          ? await publication(db, w, now, calendar)
          : null;
      if (report) reports.push(report);
      if (!report || report.week.kind === "gap")
        gaps.push({ start: w.start, end: w.end, cutoffDate: w.cutoffDate });
    }
    const [a, b] = reports.map((r) => r.week);
    const comparable =
      reports.length === 2 &&
      !gaps.length &&
      a.end === b.start &&
      a.ruleVersion === b.ruleVersion &&
      !a.transition &&
      !b.transition;
    return { reports, gaps, comparable };
  });
}

async function active(
  db: BusinessClient,
  key: string,
  now: Date,
  job: boolean,
) {
  const {
    rows: [row],
  } = await db.query<{ id: string }>(
    `SELECT o.snapshot_id AS id FROM app_state a
    JOIN okr_snapshots o USING(snapshot_id)
    WHERE a.id=1 AND o.source_key=$1 AND o.source_scope='all_records' AND o.observed_at<=$2
    ${job ? "AND EXISTS (SELECT FROM snapshots s WHERE s.id=o.snapshot_id AND (NOT s.data ? 'sourceKey' OR s.data->>'sourceKey'=o.source_key))" : ""}`,
    [key, now],
  );
  if (!row) return null;
  const graph = await readSnapshotGraph(db, row.id, "member", true);
  return (
    graph && { snapshotId: row.id, graph, syncedAt: graph.snapshot.extractedAt }
  );
}

function label({ id, title, owner, ownerIds }: Node) {
  return { id, title, owner, ownerIds };
}

export async function queryAgentRelations(
  reader: AgentReader,
  krIds: readonly string[],
  now = new Date(),
  signal?: AbortSignal,
) {
  if (reader.kind === "home" && !(await grant(reader))) return [];
  return read(reader, signal, async (db) => {
    const calendar = (await scope(db, reader))?.calendar;
    const current =
      calendar &&
      (await active(db, calendar.sourceKey, now, reader.kind === "job"));
    if (!current) return [];
    const { snapshotId, graph, syncedAt } = current;
    return [...new Set(krIds)].flatMap((krId) => {
      const kr = graph.nodes[krId];
      if (kr?.type !== "k") return [];
      const ancestors = new Set([krId]);
      for (const id of ancestors)
        for (const parent of graph.parents[id] ?? []) ancestors.add(parent);
      const objectives = [...ancestors]
        .map((id) => graph.nodes[id])
        .filter((n) => n.type === "o")
        .map(label);
      const facts = { kr: label(kr), objectives, syncedAt };
      return [
        {
          ...facts,
          source: {
            type: "graph" as const,
            snapshotId,
            krId,
            stamp: stamp(facts),
          },
        },
      ];
    });
  });
}

export async function queryAgentProgress(
  reader: AgentReader,
  now = new Date(),
  signal?: AbortSignal,
) {
  if (reader.kind !== "home" || (await grant(reader))?.role !== "admin")
    return [];
  const result = await read(
    reader,
    signal,
    async (db) => {
      const period = (await memberCalendar(db))?.at(now);
      if (!period) return [];
      const { start, end } = period;
      const { rows } = await db.query(
        `SELECT p.report_id,p.snapshot_id,p.kr_id,p.log_id,p.body,p.reported_progress,p.business_ms,p.author,p.kr_ids,
        n.title,u.owner,u.owner_ids,to_char(n.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS synced
        FROM query_api.progress_logs p JOIN query_api.nodes n ON n.snapshot_id=p.snapshot_id AND n.record_id=p.kr_id
        JOIN query_api.people u ON u.snapshot_id=p.snapshot_id AND u.record_id=p.kr_id
        WHERE p.period_start=$1 AND p.period_end=$2 ORDER BY p.kr_id,p.business_ms,p.log_id`,
        [start, end],
      );
      return rows.map((row) => {
        const businessMs = Number(row.business_ms);
        const kr = {
          id: String(row.kr_id),
          title: String(row.title),
          owner: String(row.owner),
          ownerIds: row.owner_ids as string[],
        };
        // Preserve the original jsonb projection order used in stored stamps.
        const log: ProgressLog = {
          body: row.body,
          date: new Date(businessMs + 28800000).toISOString().slice(0, 10),
          krIds: row.kr_ids,
          author: row.author,
          recordId: row.log_id,
          ...(row.reported_progress !== null && {
            reportedProgress: row.reported_progress,
          }),
        };
        const facts = {
          kr,
          log,
          businessMs,
          start,
          end,
          syncedAt: String(row.synced).replace(/(\.\d{3})000Z$/, "$1Z"),
        };
        return {
          ...facts,
          source: {
            type: "progress" as const,
            reportId: String(row.report_id),
            snapshotId: String(row.snapshot_id),
            krId: kr.id,
            logId: log.recordId,
            stamp: stamp(facts),
          },
        };
      });
    },
    true,
  ).catch(() => {
    signal?.throwIfAborted();
    return [];
  });
  return (await grant(reader))?.role === "admin" ? result : [];
}

export type ProgressReference = Awaited<
  ReturnType<typeof queryAgentProgress>
>[number]["source"];
export type AgentReference =
  | ProgressReference
  | Awaited<ReturnType<typeof queryAgentRelations>>[number]["source"]
  | Awaited<ReturnType<typeof queryAgentWeeks>>["reports"][number]["source"];

// Compare whole server-side references, including the evidence fingerprint.
// Never authorize replay from a URL, report ID or role copied out of history.
export async function verifyAgentSources(
  reader: AgentReader,
  refs: readonly AgentReference[],
  now = new Date(),
  signal?: AbortSignal,
) {
  try {
    const current: AgentReference[] = [];
    const weeks = refs
      .filter((r) => r.type === "week")
      .sort((a, b) => a.cutoffDate.localeCompare(b.cutoffDate));
    if (weeks.length)
      current.push(
        ...(await queryAgentWeeks(reader, weeks, now, signal)).reports.map(
          (r) => r.source,
        ),
      );
    const ids = refs.filter((r) => r.type === "graph").map((r) => r.krId);
    if (ids.length)
      current.push(
        ...(await queryAgentRelations(reader, ids, now, signal)).map(
          (r) => r.source,
        ),
      );
    if (refs.some((r) => r.type === "progress"))
      current.push(
        ...(await queryAgentProgress(reader, now, signal)).map((r) => r.source),
      );
    return (
      refs.length > 0 &&
      refs.every((ref) => current.some((r) => isDeepStrictEqual(ref, r)))
    );
  } catch {
    return false;
  }
}
