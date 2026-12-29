import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import {
  focusKeys,
  manualItems,
  meetingColumns,
  type MeetingFocus,
} from "./meeting-focus";
import { coverageLogFields, type Log } from "./okr-coverage";
import { readSnapshotGraph } from "./okr-graph";
import type { readWeek } from "./okr-week";
import { generate, weeklyLog, type ReportCheckpoint } from "./reports";
import type {
  KrAnalysis,
  Model,
  ProgressLog,
  StoredReport as Report,
  SystemInstruction,
} from "./types";

// Bind eligible IDs during the sync commit. Later backfills or supplement
// decisions cannot change the input to an interrupted generation.
export async function captureWeekUpdate(
  c: PoolClient,
  jobId: string,
  snapshotId: string,
) {
  const saved = await c.query(
    `UPDATE okr_week_updates u SET snapshot_id=o.snapshot_id,record_ids=ARRAY(
       SELECT e.record_id FROM okr_log_creation_evidence e
       WHERE v.kind <> 'gap' AND e.snapshot_id=o.snapshot_id AND e.source_key=u.source_key
         AND e.created_at>=v.period_start AND e.created_at<v.period_end AND e.issue IS NULL
         AND NOT EXISTS(SELECT FROM okr_week_supplements s WHERE s.source_key=e.source_key AND s.record_id=e.record_id)
         AND NOT EXISTS(SELECT FROM okr_snapshots prior JOIN okr_logs old USING(snapshot_id,source_key)
           WHERE prior.source_key=e.source_key AND prior.source_scope='all_records'
             AND prior.observed_at<e.created_at AND old.record_id=e.record_id))
     FROM okr_snapshots o JOIN snapshots s ON s.id=o.snapshot_id,okr_week_versions v
     WHERE u.job_id=$1 AND u.snapshot_id IS NULL AND v.id=u.week_version_id
       AND o.snapshot_id=$2 AND o.source_key=u.source_key AND s.source_config_id=u.config_id
       AND o.source_scope='all_records' AND o.read_started_at BETWEEN v.period_end AND o.observed_at`,
    [jobId, snapshotId],
  );
  if (!saved.rowCount) throw new Error("周报更新与同步来源或统计期不一致");
}

export async function updateLogs(
  c: Parameters<typeof readWeek>[0],
  snapshotId: string,
  weekId: string,
  saved = true,
) {
  const { rows } = await c.query(
    `SELECT l.snapshot_id AS "snapshotId",${coverageLogFields},
       to_char(e.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
       e.evidence_snapshot_id AS "creationSnapshotId",
       CASE WHEN $3 THEN ARRAY(SELECT link.kr_id FROM okr_log_krs link
         JOIN okr_nodes target ON target.snapshot_id=link.snapshot_id AND target.record_id=link.kr_id
         WHERE link.snapshot_id=l.snapshot_id AND link.log_id=l.record_id
           AND (v.statuses='"all"' OR v.statuses ? target.status) ORDER BY link.position) END AS links
     FROM okr_week_updates u JOIN okr_week_versions v ON v.id=u.week_version_id
     ${
       saved
         ? `JOIN okr_week_update_hits h ON h.update_snapshot_id=u.snapshot_id
       JOIN okr_log_krs k ON k.snapshot_id=h.log_snapshot_id AND k.log_id=h.log_id AND k.kr_id=h.kr_id`
         : `JOIN okr_log_krs k ON k.snapshot_id=u.snapshot_id AND k.log_id=ANY(u.record_ids)
       JOIN okr_nodes n ON n.snapshot_id=k.snapshot_id AND n.record_id=k.kr_id
         AND (v.statuses='"all"' OR v.statuses ? n.status)`
     }
     JOIN okr_logs l ON l.snapshot_id=k.snapshot_id AND l.record_id=k.log_id AND l.source_key=u.source_key
     JOIN okr_log_created_times e ON e.source_key=l.source_key AND e.record_id=l.record_id
     WHERE u.snapshot_id=$1 AND u.week_version_id=$2 AND e.created_at>=v.period_start AND e.created_at<v.period_end
     GROUP BY l.snapshot_id,l.record_id,e.source_key,e.record_id,v.id,l.position,e.created_at,e.evidence_snapshot_id,v.statuses,
       l.body,l.author,l.business_date,l.reported_progress,l.filled_at,l.filled_at_raw,l.filled_at_precision,l.filled_at_source,l.filled_at_timezone,l.time_missing_reason ORDER BY l.position`,
    [snapshotId, weekId, saved],
  );
  const grouped = new Map<string, ProgressLog[]>();
  for (const row of rows as (Log & {
    snapshotId: string;
    createdAt: string;
    creationSnapshotId: string;
    links: string[] | null;
  })[]) {
    // Shared logs may come from different observations when only one KR
    // changed. Display each original link set, assign only this edition's hits.
    const log = weeklyLog({ ...row, krIds: row.links ?? row.krIds });
    for (const id of row.krIds) {
      if (!grouped.has(id)) grouped.set(id, []);
      grouped.get(id)!.push(log);
    }
  }
  return grouped;
}

function content(logs: ProgressLog[] = []) {
  return new Map(
    logs.map(({ recordId, body, krIds }) => [
      recordId,
      { body, krIds: new Set(krIds) },
    ]),
  );
}

export async function updateContent(
  c: PoolClient,
  base: Report,
  snapshotId: string,
) {
  if (!base.stats) return null;
  const { run } = base;
  const graph = await readSnapshotGraph(c, snapshotId, "admin");
  if (!graph) throw new Error("找不到更新快照");
  const { nodes } = graph;
  const due = Object.values(nodes).filter(
    (n) =>
      n.type === "k" &&
      (run.statuses === "all" || run.statuses.includes(n.status)),
  );
  const prior = await c.query<{ id: string }>(
    `SELECT record_id AS id FROM okr_nodes WHERE snapshot_id=$1 AND kind='k'
       AND ($2::text[] IS NULL OR status=ANY($2))`,
    [
      run.contentSnapshotId ?? base.snapshotId,
      run.statuses === "all" ? null : run.statuses,
    ],
  );
  const previousIds = new Set(prior.rows.map((row) => row.id));
  const ids = new Set(due.map((node) => node.id));
  const previous = new Map(base.entries.map((e) => [e.node.id, e]));
  const grouped = await updateLogs(c, snapshotId, run.weekVersionId!, false);
  const changed = new Set(
    [...new Set([...previousIds, ...ids])].filter(
      (id) =>
        previousIds.has(id) !== ids.has(id) ||
        !isDeepStrictEqual(
          content(previous.get(id)?.logs),
          content(grouped.get(id)),
        ),
    ),
  );
  if (!changed.size) return null;
  const filled = due.filter((n) => changed.has(n.id) && grouped.has(n.id));
  const selection = {
    filled,
    grouped: new Map(filled.map((n) => [n.id, grouped.get(n.id)!])),
    owners: base.owners,
    missing: base.missing,
    stats: base.stats,
  };
  return { changed, previous, selection, nodes, snapshotId };
}

type Delta = NonNullable<Awaited<ReturnType<typeof updateContent>>>;
type Column = (typeof meetingColumns)[number];
export function manualChanges() {
  return {
    entries: new Map<string, Set<"summary" | keyof KrAnalysis["signals"]>>(),
    focus: new Map<Column, Set<number>>(),
  };
}
type Manual = ReturnType<typeof manualChanges>;

// The same field can be edited several times, including after an update.
export function rememberChanges(manual: Manual, before: Report, after: Report) {
  for (const [i, { analysis: a }] of before.entries.entries()) {
    const b = after.entries[i].analysis;
    const keys = Object.keys(a.signals) as (keyof KrAnalysis["signals"])[];
    const fields =
      manual.entries.get(a.krId) ??
      new Set<"summary" | keyof KrAnalysis["signals"]>();
    if (a.summary !== b.summary) fields.add("summary");
    for (const k of keys) if (a.signals[k] !== b.signals[k]) fields.add(k);
    if (fields.size) manual.entries.set(a.krId, fields);
  }
  for (const key of meetingColumns) {
    const edits = manual.focus.get(key) ?? new Set<number>();
    after.meetingFocus?.[key].forEach((item, i) => {
      if (item.text !== before.meetingFocus?.[key][i]?.text) edits.add(i);
    });
    manual.focus.set(key, edits);
  }
}

// Manual revisions keep row order. Updates remove affected AI rows and
// append new ones, so move the exact edited positions with the kept rows.
export function retainFocus(
  manual: Manual,
  before: MeetingFocus,
  changed: Set<string>,
) {
  const focus = { ...before };
  for (const key of meetingColumns) {
    const edited = manual.focus.get(key);
    const moved = new Set<number>();
    focus[key] = [];
    before[key].forEach((item, i) => {
      if (edited?.has(i)) moved.add(focus[key].length);
      else if (item.krIds.some((id) => changed.has(id))) return;
      focus[key].push(item);
    });
    manual.focus.set(key, moved);
  }
  return focus;
}

function mergeFocus(
  base: Report,
  changed: Set<string>,
  entries: Report["entries"],
  generated: MeetingFocus,
  manual: Manual,
) {
  const focus = retainFocus(manual, base.meetingFocus!, changed);
  const valid = new Map(
    entries.map((e) => [
      e.node.id,
      new Set(e.logs.filter((l) => l.body.trim()).map((l) => l.recordId)),
    ]),
  );
  for (const key of meetingColumns) {
    const protectedKrs = new Set<string>();
    focus[key] = focus[key].flatMap((item) => {
      if (!item.krIds.some((id) => changed.has(id))) return [item];
      item.krIds.forEach((id) => protectedKrs.add(id));
      const linked =
        item.krIds.every((kr) =>
          item.evidenceIds.some((id) => valid.get(kr)?.has(id)),
        ) &&
        item.evidenceIds.every((id) =>
          item.krIds.some((kr) => valid.get(kr)?.has(id)),
        );
      return linked ? [item] : manualItems([item.text]);
    });
    focus[key].push(
      ...generated[key].filter(
        (item) => !item.krIds.some((id) => protectedKrs.has(id)),
      ),
    );
  }
  return focus;
}

export async function generateUpdate(
  base: Report,
  baseId: string,
  delta: Delta,
  manual: Manual,
  config: { model: Model; instruction: SystemInstruction },
  stage: (s: string) => Promise<void>,
  checkpoint: ReportCheckpoint,
) {
  const { selection, changed, previous, nodes, snapshotId } = delta;
  const generated = await generate(
    {
      source: base.source,
      extractedAt: base.extractedAt,
      graph: { nodes },
      weeklyStats: selection,
    },
    base.run,
    config.model,
    config.instruction,
    base.workflowVersion,
    stage,
    fetch,
    checkpoint,
  );
  const suggestions = {
    entries: generated.entries.map((e) => e.analysis),
    meetingFocus: { ...generated.meetingFocus!, missing: [] },
  };
  const next = new Map(generated.entries.map((e) => [e.node.id, e]));
  const entries: Report["entries"] = [];
  for (const id of new Set([...previous.keys(), ...next.keys()])) {
    const old = previous.get(id);
    if (old && !changed.has(id)) {
      entries.push(old);
      continue;
    }
    const fields = manual.entries.get(id);
    const fresh = next.get(id);
    if (!fresh && (!fields || !old)) continue;
    // A removed last log cannot support AI claims. Keep only the human
    // fields, without redirecting their citations to another observation.
    const entry = fresh
      ? structuredClone(fresh)
      : {
          node: old!.node,
          logs: [],
          analysis: {
            krId: id,
            summary: "无可核实的关联日志，无法分析进展。",
            signals: {
              delay: "无依据",
              resources: "无依据",
              conflict: "无依据",
              risk: "无依据",
            },
            evidenceIds: [],
          },
        };
    if (old && fields)
      for (const key of fields) {
        if (key === "summary") entry.analysis.summary = old.analysis.summary;
        else entry.analysis.signals[key] = old.analysis.signals[key];
      }
    entries.push(entry);
  }
  const meetingFocus = mergeFocus(
    base,
    changed,
    entries,
    suggestions.meetingFocus,
    manual,
  );
  const data: Report = {
    ...base,
    entries,
    meetingFocus,
    focus: focusKeys.flatMap((k) => meetingFocus[k].map((i) => i.text)),
    run: { ...base.run, contentSnapshotId: snapshotId },
    sourceReportId: baseId,
    editedAt: generated.generatedAt,
    generatedAt: generated.generatedAt,
  };
  return { data, suggestions, changedKrIds: [...changed] };
}
