import { z } from "zod";
import { query } from "./db";
import { statistics } from "./reports";
import type { Graph, Node, Report } from "./types";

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
    .strictObject({ start: z.iso.date(), end: z.iso.date() })
    .refine(({ start, end }) => start <= end)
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
      nodes = nodes.filter((n) => {
        const names = n.owner.split("；");
        names.forEach((name, i) => {
          if (name === owner) people.set(n.ownerIds?.[i] || name, n);
        });
        return names.includes(owner);
      });
      if (people.size > 1)
        return {
          status: "ambiguous" as const,
          choices: [...people.values()].map(label),
        };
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

export async function queryRelations(input: z.input<typeof relations>) {
  const filter = relations.parse(input);
  const [graph] = await query<{
    id: string;
    nodes: Graph["nodes"];
    syncedAt: string;
  }>(
    `SELECT s.id, s.data#>'{graph,nodes}' AS nodes,
            COALESCE(s.data#>>'{graph,snapshot,extractedAt}',s.data->>'extractedAt') AS "syncedAt"
     FROM app_state a JOIN snapshots s ON s.id=a.snapshot_id WHERE a.id=1`,
  );
  if (!graph?.nodes) return { status: "no-graph" as const };
  const nodes = Object.values(graph.nodes).filter((n) => n.type !== "a");
  const match = select(nodes, filter);
  if (match.status !== "ok") return match;
  const parents = new Map<string, Node[]>();
  for (const n of nodes)
    for (const child of n.children)
      parents.set(child, [...(parents.get(child) ?? []), n]);
  function paths(n: Node): ReturnType<typeof label>[][] {
    const above = parents.get(n.id);
    return above
      ? above.flatMap(paths).map((p) => [...p, label(n)])
      : [[label(n)]];
  }
  const { id: versionId, syncedAt } = graph;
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

export async function queryPublished(input: z.input<typeof published>) {
  const {
    kind,
    objectiveId,
    node,
    owner,
    period: requested,
  } = published.parse(input);
  const [row] = await query<{ id: string; report: Report }>(
    `SELECT r.id,r.data AS report
     FROM app_state a JOIN reports r ON r.id=a.report_id WHERE a.id=1`,
  );
  if (!row) return { status: "no-report" as const };
  const { id: versionId, report } = row;
  const { start, end, statuses } = report.run;
  const period = { start, end };
  if (requested && (requested.start !== start || requested.end !== end))
    return { status: "period-mismatch" as const, period };

  const scoped = !!(node || owner || objectiveId);
  let { entries, missing, stats, owners: groups } = report;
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
    if (match.status !== "ok") return match;
    const selected = Object.fromEntries(match.nodes.map((n) => [n.id, n]));
    entries = entries.filter((e) => Object.hasOwn(selected, e.node.id));
    missing = missing.filter((n) => Object.hasOwn(selected, n.id));
    if (kind === "stats") {
      const logs = new Map(
        entries.flatMap((e) => e.logs).map((l) => [l.recordId, l]),
      );
      ({ stats, owners: groups } = statistics(
        { graph: { nodes: selected }, logs: [...logs.values()] },
        report.run,
      ));
    }
  }
  const source = { type: "report", versionId, period } as const;
  const base = { status: "ok", versionId, period, statuses } as const;
  const missingSource = { ...source, target: { type: "missing" } } as const;
  if (kind === "stats")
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
  return {
    ...base,
    kind,
    ...(scoped ? { missingSource, missing: missing.map(label) } : { stats }),
    entries: entries.map(({ node, logs, analysis, reportedProgress }) => ({
      ...label(node),
      signals: analysis.signals,
      ...(scoped && {
        progress: node.progress,
        reportedProgress,
        logs: logs.map(({ date, author, body }) => ({ date, author, body })),
      }),
      source: { ...source, target: { type: "kr", id: node.id } } as const,
    })),
  };
}
