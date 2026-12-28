import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import { z } from "zod";
import type { AgentIdentity } from "./agent-runtime";
import { transaction } from "./db";
import { refs, text } from "./feishu";
import { readSnapshotGraph } from "./okr-graph";
import { readWeek } from "./okr-week";
import { readReportPage } from "./report-page";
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

async function read<T>(
  signal: AbortSignal | undefined,
  fn: (db: PoolClient) => Promise<T>,
) {
  signal?.throwIfAborted();
  const result = await transaction(async (db) => {
    await db.query(
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
    );
    return fn(db);
  });
  signal?.throwIfAborted();
  return result;
}

async function scope(db: PoolClient, reader: AgentReader) {
  if (reader.kind === "home") {
    if (
      !reader.token ||
      !z.uuid().safeParse(reader.accountId).success ||
      !z.uuid().safeParse(reader.conversationId).success
    )
      return null;
    const {
      rows: [account],
    } = await db.query(
      `SELECT a.role FROM admins a JOIN sessions s ON s.admin_id=a.id
      JOIN conversations c ON c.account_id=a.id
      WHERE a.id=$1 AND c.id=$2 AND s.token_hash=$3 AND s.expires_at>now()
        AND a.enabled AND NOT a.must_change_password`,
      [reader.accountId, reader.conversationId, digest(reader.token)],
    );
    if (!account) return null;
    return {
      calendar: await memberCalendar(db),
      admin: account.role === "admin",
    };
  }
  if (reader.kind !== "job" || !reader.taskId || !reader.sourceKey) return null;
  const calendar = await memberCalendar(db);
  return calendar?.sourceKey === reader.sourceKey
    ? { calendar, admin: false }
    : null;
}

export function authorizeAgent(reader: AgentReader, signal: AbortSignal) {
  return read(signal, async (db) => !!(await scope(db, reader)));
}

const stamp = (value: unknown) => digest(JSON.stringify(value));

async function publication(
  db: PoolClient,
  { cutoffDate, reportId, weekVersionId }: WeekReference,
  now: Date,
) {
  const ref = { cutoffDate, reportId, weekVersionId };
  const result = await queryWeekSource(db, ref, now);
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

export function queryAgentWeeks(
  reader: AgentReader,
  selection: "published" | "calendar" | readonly WeekReference[],
  now = new Date(),
  signal?: AbortSignal,
) {
  return read(signal, async (db) => {
    const reports: NonNullable<Awaited<ReturnType<typeof publication>>>[] = [];
    const gaps: { start: string; end: string; cutoffDate: string }[] = [];
    const empty = { reports, gaps, comparable: false };
    if (!(await scope(db, reader))?.calendar) return empty;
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
        w.status === "published" ? await publication(db, w, now) : null;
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

async function active(db: PoolClient, key: string, now: Date) {
  const {
    rows: [row],
  } = await db.query<{ id: string }>(
    `SELECT o.snapshot_id AS id FROM app_state a
    JOIN okr_snapshots o USING(snapshot_id) JOIN snapshots s ON s.id=o.snapshot_id
    WHERE a.id=1 AND o.source_key=$1 AND o.source_scope='all_records' AND o.observed_at<=$2
      AND (NOT s.data ? 'sourceKey' OR s.data->>'sourceKey'=o.source_key)`,
    [key, now],
  );
  if (!row) return null;
  const graph = await readSnapshotGraph(db, row.id, "member");
  return (
    graph && { snapshotId: row.id, graph, syncedAt: graph.snapshot.extractedAt }
  );
}

function label({ id, title, owner, ownerIds }: Node) {
  return { id, title, owner, ownerIds };
}

export function queryAgentRelations(
  reader: AgentReader,
  krIds: readonly string[],
  now = new Date(),
  signal?: AbortSignal,
) {
  return read(signal, async (db) => {
    const calendar = (await scope(db, reader))?.calendar;
    const current = calendar && (await active(db, calendar.sourceKey, now));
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

export function queryAgentProgress(
  reader: AgentReader,
  now = new Date(),
  signal?: AbortSignal,
) {
  return read(signal, async (db) => {
    if (reader.kind !== "home") return [];
    const grant = await scope(db, reader);
    const period = grant?.admin && grant.calendar?.at(now);
    if (!period || !period.sourceKey.startsWith("feishu:")) return [];
    const { start, end, sourceKey } = period;
    const current = await active(db, sourceKey, now);
    if (!current) return [];
    const { snapshotId, graph, syncedAt } = current;
    // Only the latest pending progress preview for this exact period. A
    // successful job alone, or an older superseded page, cannot grant access.
    const {
      rows: [draft],
    } = await db.query<{ id: string }>(
      `SELECT r.id FROM reports r
      JOIN report_review_state v ON v.id=r.id JOIN report_pages p ON p.report_id=r.id
      JOIN okr_snapshots o ON o.snapshot_id=r.snapshot_id
      WHERE v.review_status='pending' AND NOT v.was_published AND v.latest_report_id=r.id
        AND r.snapshot_id=$1 AND r.week_version_id IS NULL AND v.week_source IS NULL
        AND p.run->>'progressWeek'='currentWeek' AND p.run->>'start'=$2 AND p.run->>'end'=$3
        AND p.run->>'snapshotId'=r.snapshot_id::text AND p.metadata->>'snapshotId'=r.snapshot_id::text
        AND p.metadata->>'source'=o.source_url AND p.run=r.data->'run'
        AND NOT EXISTS(SELECT FROM report_page_krs k WHERE k.report_id=r.id AND k.filled
          AND (k.kr_id IS DISTINCT FROM k.node->>'id'
            OR k.legacy_logs IS DISTINCT FROM r.data->'entries'->(k.position-1)->'logs'
            OR k.node IS DISTINCT FROM r.data->'entries'->(k.position-1)->'node'))
      ORDER BY r.created_at DESC,r.id LIMIT 1`,
      [snapshotId, start, end],
    );
    if (!draft) return [];
    signal?.throwIfAborted();
    const page = await readReportPage(db, draft.id, "preview");
    if (
      !page ||
      page.published ||
      page.page.weekVersionId ||
      page.snapshotId !== snapshotId
    )
      return [];
    const { rows } = await db.query<{
      log: ProgressLog;
      ms: string;
      fields: Record<string, unknown>;
    }>(
      `SELECT s.data->'logs'->l.position AS log,l.business_date_raw AS ms,
        s.data->'raw'->'logs'->l.position->'fields' AS fields
      FROM okr_logs l JOIN snapshots s ON s.id=l.snapshot_id
      WHERE l.snapshot_id=$1 AND l.source_key=$2 AND s.data->>'sourceKey'=$2 AND l.record_id=ANY($5::text[])
        AND CASE WHEN l.business_date_raw ~ '^[0-9]{12,13}$' THEN l.business_date_raw::bigint END <@ int8range($3,$4,'[)')
        AND s.data->'raw'->'logs'->l.position->>'record_id'=l.record_id
        AND s.data->'raw'->'logs'->l.position->'fields'->>'date'=l.business_date_raw
        AND s.data->'logs'->l.position=jsonb_strip_nulls(jsonb_build_object(
          'recordId',l.record_id,'author',l.author,'body',l.body,'date',to_char(l.business_date,'YYYY-MM-DD'),
          'reportedProgress',l.reported_progress,'krIds',ARRAY(SELECT k.kr_id FROM okr_log_krs k
          WHERE k.snapshot_id=l.snapshot_id AND k.log_id=l.record_id ORDER BY k.position)))`,
      [
        snapshotId,
        sourceKey,
        Date.parse(start),
        Date.parse(end),
        page.data.entries.flatMap((e) => e.logs.map((l) => l.recordId)),
      ],
    );
    const originals = new Map(rows.map((r) => [r.log.recordId, r]));
    return page.data.entries.flatMap(({ node, logs }) => {
      const kr = graph.nodes[node.id];
      if (
        kr?.type !== "k" ||
        !isDeepStrictEqual(kr, node) ||
        !page.data.run.statuses.includes(kr.status)
      )
        return [];
      return logs.flatMap((log) => {
        const original = originals.get(log.recordId);
        if (
          !original ||
          text(original.fields.body) !== log.body ||
          !isDeepStrictEqual(refs(original.fields.krIds), log.krIds) ||
          !log.body.trim() ||
          !log.krIds.includes(kr.id) ||
          !isDeepStrictEqual(original.log, log)
        )
          return [];
        const facts = {
          kr: label(kr),
          log,
          businessMs: Number(original.ms),
          start,
          end,
          syncedAt,
        };
        return [
          {
            ...facts,
            source: {
              type: "progress" as const,
              reportId: draft.id,
              snapshotId,
              krId: kr.id,
              logId: log.recordId,
              stamp: stamp(facts),
            },
          },
        ];
      });
    });
  }).catch(() => {
    signal?.throwIfAborted();
    return [];
  });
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
