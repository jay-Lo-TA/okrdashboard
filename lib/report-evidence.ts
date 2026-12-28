import type { PoolClient } from "pg";
import { HttpError } from "./auth";
import {
  calculateCoverage,
  coverageDetails,
  fridayRuleVersion,
} from "./okr-coverage";
import { readSnapshotGraph } from "./okr-graph";
import { readWeek } from "./okr-week";
import { projectSelection, statistics } from "./reports";
import { ownerKey, type TrialScope } from "./trial-types";
import type { Node, ProgressLog, Run } from "./types";
import { readWeekCalendar } from "./week-calendar";

type Dates = Pick<Run, "start" | "end" | "snapshotId" | "progressWeek"> & {
  statuses?: string[] | "all";
};
type Period = Dates | { weekVersionId: string; snapshotId?: string };
type Trial = { scope: TrialScope; target?: string };
type Selection = Omit<ReturnType<typeof statistics>, "nodes">;

export async function readAdminGraph(c: PoolClient, id: string) {
  const graph = await readSnapshotGraph(c, id, "admin");
  if (!graph) throw new HttpError(404, "快照不存在");
  return graph;
}

// New weekly jobs never fall back to an arbitrary graph or date selection.
export async function readPeriodEvidence(c: PoolClient, id: string) {
  const week = await readWeek(c, id);
  const period = (await readWeekCalendar(c, week.sourceKey)).byCutoff(
    week.cutoffDate,
  );
  if (
    !period?.ruleNumber ||
    period.ruleVersion !== week.ruleVersion ||
    period.start !== week.start ||
    period.end !== week.end ||
    Date.parse(week.end) > Date.now() ||
    !week.captureSnapshotId ||
    !week.dueSnapshotId ||
    !week.observedAt
  )
    throw new Error("周版本与统计期或采集记录不一致");
  const [capture] = (
    await c.query(
      `SELECT source_url AS source FROM okr_snapshots
       WHERE snapshot_id=$1 AND source_key=$2 AND observed_at=$3
       AND read_started_at IS NOT DISTINCT FROM $4`,
      [
        week.captureSnapshotId,
        week.sourceKey,
        week.observedAt,
        week.readStartedAt,
      ],
    )
  ).rows;
  if (!capture?.source) throw new Error("周报缺少同源采集记录");
  const meta = { source: String(capture.source), extractedAt: week.observedAt };
  if (week.status === "gap")
    return { ...meta, weeklyStats: null, gaps: week.gaps };
  const { nodes } = await readAdminGraph(c, week.dueSnapshotId);
  if (
    week.rows.some((kr) => {
      const node = nodes[kr.id];
      return (
        !node ||
        node.type !== "k" ||
        node.status !== kr.status ||
        node.title !== kr.title ||
        node.dept !== kr.dept
      );
    }) ||
    week.logs.some(
      (log) =>
        log.snapshotId !== week.logSnapshotId ||
        !log.creationSnapshotId ||
        !log.createdAt ||
        Date.parse(log.createdAt) < Date.parse(week.start) ||
        Date.parse(log.createdAt) >= Date.parse(week.end),
    )
  )
    throw new Error("周报明细与冻结依据不一致");
  return {
    ...meta,
    graph: { nodes },
    weeklyStats: projectSelection(nodes, week, true),
  };
}

async function archived(c: PoolClient, id: string) {
  const [row] = (
    await c.query("SELECT id FROM okr_week_versions WHERE id=$1", [id])
  ).rows;
  if (!row) throw new HttpError(404, "周版本不存在");
  const week = await readWeek(c, id);
  if (week.status === "gap")
    throw new HttpError(
      409,
      `周五留档 ${week.cutoffDate} 证据不足，${week.gaps[0].reason}`,
    );
  if (week.ruleVersion !== fridayRuleVersion || !week.dueSnapshotId)
    throw new HttpError(409, "周版本口径或固定快照不可用");
  return week;
}

// Admin and worker only. The caller resolves the current pointer, if explicitly
// needed. A frozen week can contain hits from several observation snapshots.
export async function readReportEvidence(
  c: PoolClient,
  input: Period,
  trial?: Trial,
) {
  const week =
    "weekVersionId" in input
      ? await archived(c, input.weekVersionId)
      : undefined;
  const snapshotId = week?.dueSnapshotId ?? input.snapshotId!;
  if (input.snapshotId && input.snapshotId !== snapshotId)
    throw new HttpError(400, "快照与周版本不匹配");
  const graph = await readAdminGraph(c, snapshotId);
  const [meta] = (
    await c.query(
      `SELECT o.source_key,r.purpose FROM okr_snapshots o LEFT JOIN sync_runs r ON r.snapshot_id=o.snapshot_id
      WHERE o.snapshot_id=$1`,
      [snapshotId],
    )
  ).rows;
  const nodes = graph.nodes;
  const statusesInGraph = [
    ...new Set(
      Object.values(nodes)
        .filter((n) => n.type === "k")
        .map((n) => n.status),
    ),
  ];
  const range = week ?? (input as Dates);
  const { start, end } = range;
  const progressWeek = "progressWeek" in input ? input.progressWeek : undefined;
  if (progressWeek && !meta)
    throw new HttpError(409, "快照缺少原始日期，无法按统计周查询");
  const statuses =
    range.statuses === "all"
      ? statusesInGraph
      : [...new Set(range.statuses ?? ["进行中"])];
  const period = {
    snapshotId,
    start,
    end,
    statuses,
    ...(progressWeek && { progressWeek }),
    ...(week ? { weekVersionId: week.id, weekKind: week.kind } : {}),
  };
  const capture = {
    source: graph.snapshot.source ?? "",
    extractedAt: graph.snapshot.extractedAt,
    graph: { nodes },
  };
  const targeted = trial?.scope === "kr" || trial?.scope === "owner";
  const matches = (node: Node) =>
    !targeted ||
    (trial.scope === "kr" ? node.id : ownerKey(node)) === trial.target;
  let selection: Selection;
  if (!meta && !week) {
    // Unbackfilled snapshots have no relational observations. Keep only this
    // ID's date-mode history. A failed query never triggers this branch.
    const [legacy] = (
      await c.query("SELECT data->'logs' AS logs FROM snapshots WHERE id=$1", [
        snapshotId,
      ])
    ).rows;
    if (!Array.isArray(legacy?.logs))
      throw new HttpError(409, "旧快照缺少可用日志");
    const selected = Object.fromEntries(
      Object.entries(nodes).filter(([, n]) => matches(n)),
    );
    const logs: ProgressLog[] = legacy.logs;
    selection = statistics(
      {
        graph: { nodes: selected },
        logs: targeted
          ? logs.map((l) => ({
              ...l,
              krIds: l.krIds.filter((id) => selected[id]),
            }))
          : logs,
      },
      period,
    );
  } else {
    const result =
      week ??
      (await calculateCoverage(c, {
        sourceKey: meta.source_key,
        dueSnapshotId: snapshotId,
        logSnapshotId: snapshotId,
        period: { kind: progressWeek ? "progress" : "dates", start, end },
        statuses,
      }));
    if (result.status !== "complete")
      throw new HttpError(409, result.gaps[0].reason);
    for (const kr of result.rows) {
      const n = nodes[kr.id];
      if (
        !n ||
        n.type !== "k" ||
        n.id !== kr.id ||
        n.status !== kr.status ||
        n.title !== kr.title
      )
        throw new HttpError(409, "周报或按日应填范围与固定快照不一致");
    }
    const due = result.rows.filter((r) => matches(nodes[r.id]));
    const ids = new Set(due.map((r) => r.id));
    const within = (id: string) => ids.has(id);
    const details = targeted
      ? coverageDetails(
          due,
          result.logs
            .map((l) => ({ ...l, krIds: l.krIds.filter(within) }))
            .filter((l) => l.krIds.length),
        )
      : result;
    selection = projectSelection(nodes, details, !!week);
  }
  if (trial && !selection.stats.total)
    throw new HttpError(400, "测试范围内没有符合状态条件的 KR");
  if (targeted) {
    const ids = new Set(
      [...selection.filled, ...selection.missing].map((n) => n.id),
    );
    const within = (id: string) => ids.has(id);
    const restrict = (node: Node) => ({
      ...node,
      children: node.children.filter(within),
      parentResultIds: node.parentResultIds.filter(within),
    });
    selection.filled = selection.filled.map(restrict);
    selection.missing = selection.missing.map(restrict);
  }
  return {
    snapshot: week
      ? { ...capture, weeklyStats: selection }
      : { ...capture, dateStats: selection },
    period,
    selection,
    statusesInGraph,
    legacy: !meta,
    purpose: meta?.purpose,
  };
}
