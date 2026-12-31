import { z } from "zod";
import { businessQueries, type BusinessClient } from "./query-db";
import { readReportPage } from "./report-page";
import { selectedStatistics } from "./reports";
import { queryWeeks } from "./week-query";
import type { Node } from "./types";

const reference = z.string().trim().min(1);
const scope = z.strictObject({
  node: reference.optional(),
  owner: reference.optional(),
});
const relations = scope.refine(({ node, owner }) => node || owner);
const published = scope.extend({
  kind: z.enum(["stats", "logs"]),
  objectiveId: reference.optional(),
  period: z
    .union([
      z
        .strictObject({ start: z.iso.date(), end: z.iso.date() })
        .refine((p) => p.start <= p.end),
      z
        .strictObject({
          start: z.iso.datetime({ offset: true }),
          end: z.iso.datetime({ offset: true }),
        })
        .refine((p) => Date.parse(p.end) - Date.parse(p.start) === 604800000),
    ])
    .optional(),
});

function label({ id, type, title, owner, ownerIds, dept }: Node) {
  return { id, type, title, owner, ownerIds, dept };
}

function owners(n: Node) {
  return n.ownerIds?.length ? n.ownerIds : n.owner.split("；").filter(Boolean);
}

function select(nodes: Node[], { node, owner }: z.infer<typeof scope>) {
  if (owner) {
    const candidates = nodes.filter((n) => n.ownerIds?.includes(owner));
    if (candidates.length) nodes = candidates;
    else {
      const people = new Map<string, Node>();
      const unlinked: Node[] = [];
      nodes = nodes.filter((n) => {
        const names = n.owner.split("；");
        if (!names.includes(owner)) return false;
        const ids = n.ownerIds?.filter((_, i) => names[i] === owner) ?? [];
        for (const id of ids) people.set(id, n);
        if (!ids.length) unlinked.push(n);
        return true;
      });
      // A display-only search can match several nodes. When it also names
      // a known person, keep each unverified match separately selectable.
      if (people.size && !nodes.some((n) => n.id === node)) {
        const choices = [...new Set([...people.values(), ...unlinked])];
        if (choices.length > 1)
          return { status: "ambiguous" as const, choices: choices.map(label) };
      }
    }
  }
  if (node) {
    const exact = nodes.find((n) => n.id === node);
    nodes = exact ? [exact] : nodes.filter((n) => n.title.includes(node));
    if (nodes.length > 1)
      return { status: "ambiguous" as const, choices: nodes.map(label) };
  }
  if (!nodes.length) return { status: "no-match" as const };
  return { status: "ok" as const, nodes };
}

export async function readCurrentGraph(db: BusinessClient) {
  const {
    rows: [active],
  } = await db.query<{ snapshot_id: string | null }>(
    "SELECT snapshot_id FROM app_state WHERE id=1",
  );
  const versionId = active?.snapshot_id;
  if (!versionId) return;
  const graph = await businessQueries.graph(db, versionId);
  return graph ? { graph, versionId } : undefined;
}

// A report reference may be followed into the current graph only after
// proving its publication, snapshot lineage and (when selected) KR.
export function reportMatchesGraph(
  reportId: string,
  graphId: string,
  krId?: string,
) {
  return businessQueries.read(async (db) => {
    const result = await db.query(
      `SELECT 1 FROM published_reports r
      JOIN app_state a ON a.id=1 AND a.snapshot_id=$2
      WHERE r.id=$1 AND (r.snapshot_id=a.snapshot_id OR EXISTS (
        SELECT FROM okr_snapshots g JOIN okr_snapshots p USING(source_key)
        WHERE g.snapshot_id=a.snapshot_id AND p.snapshot_id=r.snapshot_id
        AND g.source_scope='all_records' AND p.source_scope='all_records'
        AND g.source_key LIKE 'feishu:%'))
      AND ($3::text IS NULL OR EXISTS (SELECT FROM report_page_krs k WHERE k.report_id=r.id
        AND k.kr_id=$3 AND k.node->>'id'=$3 AND k.node->>'type'='k'))`,
      [reportId, graphId, krId ?? null],
    );
    return result.rows.length === 1;
  });
}

export async function queryRelations(input: z.input<typeof relations>) {
  const filter = relations.parse(input);
  const result = await businessQueries.read(readCurrentGraph);
  if (!result) return { status: "no-graph" as const };
  const { graph, versionId } = result;
  const nodes = Object.values(graph.nodes).filter((n) => n.type !== "a");
  const match = select(nodes, filter);
  if (match.status !== "ok") return match;
  const {
    parents,
    nodes: byId,
    snapshot: { extractedAt: syncedAt },
  } = graph;
  function paths(n: Node): ReturnType<typeof label>[][] {
    const above = (parents[n.id] ?? [])
      .map((id) => byId[id])
      .filter((p) => p.type !== "a");
    return above.length
      ? above.flatMap(paths).map((p) => [...p, label(n)])
      : [[label(n)]];
  }
  return {
    status: "ok" as const,
    versionId,
    syncedAt,
    nodes: match.nodes.map((n) => ({
      ...label(n),
      status: n.status,
      progress: n.progress,
      paths: paths(n),
      children: n.children.map((id) => label(graph.nodes[id])),
      source: {
        type: "graph",
        versionId,
        syncedAt,
        target: { type: "node", id: n.id },
      } as const,
    })),
  };
}

export async function queryPublished(
  input: z.input<typeof published>,
  now = new Date(),
) {
  const {
    kind,
    objectiveId,
    node,
    owner,
    period: requested,
  } = published.parse(input);
  const weekly = requested?.start.includes("T");
  const row = await businessQueries.read(async (c) => {
    // The current page may be a custom date report. Only D13 can authorize
    // Friday evidence. Never pass a missing week's ID as the current pointer.
    const current = weekly ? null : await readReportPage(c, null, "member");
    const period = weekly ? requested : current?.data.run;
    if (!period?.end.includes("T")) return current;
    const local = new Date(Date.parse(period.end) + 8 * 3600000);
    // Date.parse truncates microseconds. Neither boundary may have a fraction.
    if (
      local.getUTCDay() !== 5 ||
      [period.start, period.end].some((s) => /\.0*[1-9]/.test(s))
    )
      return null;
    const cutoffDate = local.toISOString().slice(0, 10);
    const [week] = (await queryWeeks(c, { count: 1, cutoffDate }, now)).weeks;
    if (
      week.status !== "published" ||
      Date.parse(week.end) !== Date.parse(period.end) ||
      Date.parse(week.start) !== Date.parse(period.start)
    )
      return null;
    const result =
      current ?? (await readReportPage(c, week.reportId, "member"));
    return result?.id === week.reportId &&
      result.page.weekVersionId === week.weekVersionId
      ? result
      : null;
  });
  if (!row) return { status: "no-report" as const };
  const { id: versionId, data: report, page } = row;
  const { start, end, statuses } = report.run;
  const period = { start, end };
  const scoped = !!(node || owner || objectiveId);
  const source = { type: "report", versionId, period } as const;
  const differentDates =
    !weekly &&
    requested &&
    (requested.start !== start || requested.end !== end);
  // A report's statistics and summaries describe its original interval. Only
  // the dated, published log entries can answer a narrower or overlapping range.
  const covered =
    differentDates &&
    kind === "logs" &&
    scoped &&
    !start.includes("T") &&
    !end.includes("T") &&
    !page.weekVersionId &&
    requested.start <= end &&
    requested.end >= start
      ? {
          start: requested.start > start ? requested.start : start,
          end: requested.end < end ? requested.end : end,
        }
      : undefined;
  if (differentDates && !covered)
    return { status: "period-mismatch" as const, period };

  let { entries, missing, stats, owners: groups } = report;
  if (page.week?.status === "gap") return { status: "no-report" as const };
  if (scoped) {
    let nodes = [...entries.map((e) => e.node), ...missing];
    if (objectiveId) {
      // Only follow relationships preserved in the published report.
      const byId = new Map(nodes.map((n) => [n.id, n]));
      const supports = (n: Node): boolean =>
        n.objectiveIds.includes(objectiveId) ||
        n.parentResultIds.some((id) => {
          const parent = byId.get(id);
          return parent && supports(parent);
        });
      nodes = nodes.filter(supports);
    }
    const match = select(nodes, { node, owner });
    if (match.status === "ambiguous") return match;
    if (match.status === "no-match" && !covered) return match;
    const matched = match.status === "ok" ? match.nodes : [];
    const selected = new Set(matched.map((n) => n.id));
    entries = entries.filter((e) => selected.has(e.node.id));
    missing = missing.filter((n) => selected.has(n.id));
    if (kind === "stats") {
      const logs = new Map(
        entries.flatMap((e) => e.logs).map((l) => [l.recordId, l]),
      );
      ({ stats, owners: groups } = selectedStatistics(matched, [
        ...logs.values(),
      ]));
    }
  }
  if (covered)
    return {
      status: "matching-logs" as const,
      covered,
      source: { ...source, target: { type: "summary" } } as const,
      entries: entries.flatMap(({ node, logs }) => {
        const included = logs.filter(
          ({ date }) => date >= covered.start && date <= covered.end,
        );
        return included.length
          ? [
              {
                title: node.title,
                logs: included.map(
                  ({ recordId, date, body, author, reportedProgress }) => ({
                    recordId,
                    date,
                    body,
                    author,
                    reportedProgress,
                  }),
                ),
                source: {
                  ...source,
                  target: { type: "kr", id: node.id },
                } as const,
              },
            ]
          : [];
      }),
    };
  const base = { status: "ok", versionId, period, statuses } as const;
  const missingSource = { ...source, target: { type: "missing" } } as const;
  if (kind === "stats") {
    if (!stats) return { status: "no-report" as const };
    return {
      ...base,
      kind,
      stats,
      owners: groups,
      missingSource,
      source: { ...source, target: { type: "summary" } } as const,
      missing: missing.map((n) => ({ ...label(n), progress: n.progress })),
      missingOwnerCount: new Set(missing.flatMap(owners)).size,
    };
  }
  return {
    ...base,
    kind,
    ...(scoped ? { missingSource, missing: missing.map(label) } : { stats }),
    entries: entries.map(({ node, logs, analysis, reportedProgress }) => ({
      ...label(node),
      summary: analysis.summary,
      changes: page.items[node.id]?.changes,
      signals: analysis.signals,
      ...(scoped && {
        progress: node.progress,
        reportedProgress,
        logs: logs.map(({ date, author, body, filledAt }) => ({
          date,
          author,
          body,
          ...(filledAt && { filledAt }),
        })),
      }),
      source: { ...source, target: { type: "kr", id: node.id } } as const,
    })),
  };
}
