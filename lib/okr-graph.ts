import { z } from "zod";
import { graphStructure } from "./feishu";
import type { writeObservations } from "./okr-snapshot";
import type { Graph, Node } from "./types";

type Connection = Parameters<typeof writeObservations>[0];

export function graphView<T extends Graph>(graph: T) {
  const parents = new Map<string, string[]>();
  const matches = new Map<string, string[]>();
  for (const [key, node] of Object.entries(graph.nodes)) {
    for (const id of node.children) {
      if (!parents.has(id)) parents.set(id, []);
      parents.get(id)!.push(key);
    }
    if (node.type === "a") continue;
    const status = node.status.trim();
    if (!matches.has(status)) matches.set(status, []);
    matches.get(status)!.push(key);
  }
  const filters = [...matches.keys()].sort().map((status) => {
    const hits = matches.get(status)!;
    const visible = new Set(hits);
    for (const id of visible)
      for (const parent of parents.get(id) ?? []) visible.add(parent);
    return { status, count: hits.length, ids: [...visible] };
  });
  return { ...graph, parents: Object.fromEntries(parents), filters };
}

// Older snapshots may omit optional display fields. Strip all other keys,
// including any metadata embedded in the original dataset or its nodes.
const display = z.string().default("");
const ids = z.array(z.string()).default([]);
const legacyGraph = z.object({
  nodes: z.record(
    z.string(),
    z.object({
      id: z.string(),
      type: z.enum(["o", "k", "a"]),
      title: z.string(),
      owner: display,
      ownerIds: ids,
      dept: display,
      period: display,
      status: display,
      progress: display,
      start: display,
      end: display,
      shared: z.number().default(0),
      children: ids,
      assistants: display,
      measure: display,
      baseline: display,
      dataSource: display,
      description: display,
      priority: display,
      rating: display,
      objectiveIds: ids,
      parentResultIds: ids,
    }),
  ),
  roots: ids,
  edgeCount: z.number().default(0),
  sharedCount: z.number().default(0),
});

export const displayNode = legacyGraph.shape.nodes.valueType;

async function legacy(db: Connection, id: string, admin: boolean) {
  const [row] = (
    await db.query(
      `SELECT data->'graph' AS graph,
      CASE WHEN jsonb_typeof(data#>'{raw,people}')='array' THEN
        ARRAY(SELECT p->>'record_id' FROM jsonb_array_elements(data#>'{raw,people}') p) END AS people,
      coalesce(data#>>'{graph,snapshot,extractedAt}',data->>'extractedAt') AS "extractedAt",
      CASE WHEN $2 THEN coalesce(data#>>'{graph,snapshot,source}',data->>'source') END AS source
     FROM snapshots WHERE id=$1`,
      [id, admin],
    )
  ).rows as {
    graph: unknown;
    people: string[] | null;
    extractedAt: string;
    source: string | null;
  }[];
  if (!row?.graph) return null;
  const { extractedAt, source } = row;
  const graph = legacyGraph.parse(row.graph);
  const people = new Set(row.people);
  for (const n of Object.values(graph.nodes))
    n.ownerIds = [...new Set(n.ownerIds)].filter((ref) => people.has(ref));
  return graphView({
    ...graph,
    snapshot: { extractedAt, ...(source ? { source } : {}) },
  });
}

// Callers bind the authorized ID once. D03/D04 commit each snapshot atomically.
// Only an absent observation or an explicit rollback uses the original graph.
export async function readSnapshotGraph(
  db: Connection,
  id: string,
  role: "admin" | "member",
  structuredOnly = false,
) {
  const admin = role === "admin";
  if (!structuredOnly && process.env.OKR_GRAPH_READ === "legacy")
    return legacy(db, id, admin);
  const [row] = (
    await db.query(
      `SELECT to_char(observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "extractedAt",
       CASE WHEN $2 THEN source_url END AS source
     FROM okr_snapshots WHERE snapshot_id=$1`,
      [id, admin],
    )
  ).rows as { extractedAt: string; source: string | null }[];
  if (!row) return structuredOnly ? null : legacy(db, id, admin);

  const nodes = (
    await db.query(
      `SELECT n.record_id AS id,n.kind AS type,n.title,n.owner,n.dept,n.period,n.status,n.progress,
       n.start_display AS start,n.end_display AS "end",n.assistants,n.measure,n.baseline,
       n.data_source AS "dataSource",n.description,n.priority,n.rating,
       ARRAY(SELECT p.person_id FROM okr_node_people p
         WHERE p.snapshot_id=n.snapshot_id AND p.node_id=n.record_id AND p.role='owner'
           AND p.person_id IS NOT NULL ORDER BY p.position) AS "ownerIds",
       ARRAY(SELECT e.child_id FROM okr_edges e
         WHERE e.snapshot_id=n.snapshot_id AND e.parent_id=n.record_id ORDER BY e.child_position) AS children,
       ARRAY(SELECT e.parent_id FROM okr_edges e WHERE e.snapshot_id=n.snapshot_id
         AND e.child_id=n.record_id AND e.parent_kind='o' AND e.child_kind='k' ORDER BY e.parent_position) AS "objectiveIds",
       ARRAY(SELECT e.parent_id FROM okr_edges e WHERE e.snapshot_id=n.snapshot_id
         AND e.child_id=n.record_id AND e.parent_kind='k' ORDER BY e.parent_position) AS "parentResultIds"
      FROM okr_nodes n WHERE n.snapshot_id=$1 ORDER BY n.position`,
      [id],
    )
  ).rows as Node[];
  const extractedAt = row.extractedAt.replace(/(\.\d{3})000Z$/, "$1Z");
  return graphView({
    ...graphStructure(Object.fromEntries(nodes.map((n) => [n.id, n]))),
    snapshot: { extractedAt, ...(row.source ? { source: row.source } : {}) },
  });
}
