import { editableFocus, focusKeys, type MeetingFocus } from "./meeting-focus";
import { readWeek } from "./okr-week";
import { displayNode } from "./okr-graph";
import { weeklyLog } from "./reports";
import { updateLogs } from "./week-update-content";
import type {
  KrAnalysis,
  Node,
  StoredReport as Report,
  ProgressLog,
} from "./types";

type Week = Awaited<ReturnType<typeof readWeek>>;
type Observation = {
  snapshotId: string;
  readStartedAt: string | null;
  observedAt: string;
};
type Owner = Report["owners"][number] & {
  personId?: string | null;
  kind?: string;
};
type Group = { name: string; krIds: string[]; total: number; dept: string };
const ownerKey = (owner: Pick<Owner, "personId" | "kind">) =>
  owner.personId ? "person:" + owner.personId : owner.kind!;

function groupOwners(
  report: Report,
  week?: Extract<Week, { status: "complete" }>,
) {
  const rows = new Map(
    week?.rows.map((row) => [row.id, row.owners.map(ownerKey)]),
  );
  const groups = new Map<string, Group>();
  const membership = new Map<string, Group>();
  function add(node: Node, filled: boolean) {
    const name = node.owner || "未填写";
    // Date reports counted a joint assignment as a single owner group.
    const ids = rows.get(node.id) ?? [
      JSON.stringify([name, ...(node.ownerIds ?? [])]),
    ];
    const groupKey = JSON.stringify(ids);
    for (const [table, keys] of [
      [groups, [groupKey]],
      [membership, ids],
    ] as const) {
      for (const key of new Set(keys)) {
        if (!table.has(key))
          table.set(key, { name, krIds: [], total: 0, dept: node.dept });
        const group = table.get(key)!;
        group.total++;
        if (filled) group.krIds.push(node.id);
      }
    }
  }
  const described = new Set(report.entries.map((e) => e.node.id));
  for (const entry of report.entries) add(entry.node, true);
  for (const node of report.missing)
    if (!described.has(node.id)) add(node, false);

  const assigned = new Set<Group>();
  const owners = (report.owners ?? []).map((o: Owner, i) => {
    const name = o.name || "未填写";
    const group = week
      ? membership.get(ownerKey(o))
      : [...membership.values()].find(
          (g) =>
            !assigned.has(g) &&
            g.name === name &&
            g.total === o.total &&
            g.krIds.length === o.filled,
        );
    if (group) assigned.add(group);
    const same = report.owners.filter((person) => person.name === o.name);
    const label =
      same.length < 2 ? name : name + "（" + (group?.dept || i + 1) + "）";
    return {
      ...(week ? o : { total: o.total, filled: o.filled }),
      name,
      label,
      missing: o.total - o.filled,
      target: group?.krIds.length ? "report-kr-" + group.krIds[0] : null,
    };
  });
  const labels = new Map<string, string>();
  for (const [i, o] of owners.entries()) {
    if (owners.some((other, j) => j !== i && other.label === o.label))
      o.label += " · " + (i + 1);
    if (week) labels.set(ownerKey(report.owners[i] as Owner), o.label);
  }
  const order = new Map(owners.map((o, i) => [o.target, i]));
  const result = [...groups.values()]
    .filter((g) => g.krIds.length)
    .map(({ name, krIds }) => ({
      name:
        rows
          .get(krIds[0])
          ?.map((key) => labels.get(key))
          .join("；") || name,
      krIds,
      count: krIds.length,
    }));
  if (!week) {
    owners.sort(
      (a, b) => Number(a.name === "未填写") - Number(b.name === "未填写"),
    );
    result.sort(
      (a, b) =>
        Number(a.name === "未填写") - Number(b.name === "未填写") ||
        (order.get("report-kr-" + a.krIds[0]) ?? Infinity) -
          (order.get("report-kr-" + b.krIds[0]) ?? Infinity),
    );
  }
  return { owners, groups: result };
}

export function reportPage(
  report: Report,
  options: {
    week?: Week;
    observations?: Observation[];
    readStartedAt?: string | null;
    publishedAt?: string | null;
    originalFocus?: MeetingFocus;
    original?: Map<string, KrAnalysis>;
  } = {},
) {
  const { week, original, originalFocus } = options;
  type Evidence = {
    target: string;
    title: string;
    date: string;
    createdAt?: string | null;
    filledAt?: string | null;
    precision?: string | null;
  };
  const refs = new Map<string, Map<string, Evidence>>();
  const differences: string[] = [];
  const items = Object.fromEntries(
    report.entries.map(({ node, logs, analysis, reportedProgress }, i) => {
      const before = original?.get(node.id);
      const changes = before
        ? Object.keys(analysis.signals).filter((k) => {
            const key = k as keyof KrAnalysis["signals"];
            return analysis.signals[key] !== before.signals[key];
          })
        : [];
      if (before && before.summary !== analysis.summary)
        changes.push("summary");
      if (
        reportedProgress !== undefined &&
        node.progress &&
        node.progress !== reportedProgress + "%"
      )
        differences.push(node.id);
      const byLog = new Map<string, Evidence>();
      refs.set(node.id, byLog);
      return [
        node.id,
        {
          changes,
          logs: logs.map(
            ({ recordId, date, createdAt, filledAt, filledAtPrecision }, j) => {
              const id = "evidence-" + i + "-" + j;
              byLog.set(recordId, {
                target: id,
                title: node.title,
                date,
                createdAt,
                filledAt,
                precision: filledAtPrecision,
              });
              return {
                id,
                evidence: !!analysis.evidenceIds?.includes(recordId),
              };
            },
          ),
        },
      ];
    }),
  );
  const columns = editableFocus(report);
  const focus = Object.fromEntries(
    focusKeys.map((key) => [
      key,
      columns[key].map((row, i) => {
        const prior = originalFocus?.[key]?.[i];
        return {
          text: row.text,
          manual: row.manual,
          edited: !!prior && prior.text !== row.text,
          refs: row.krIds.flatMap((kr) =>
            row.evidenceIds.flatMap((id) => {
              const target = refs.get(kr)?.get(id);
              return target ? [target] : [];
            }),
          ),
        };
      }),
    ]),
  );
  return {
    ...groupOwners(report, week?.status === "complete" ? week : undefined),
    ...(week?.ruleNumber && {
      week: {
        ruleNumber: week.ruleNumber,
        ruleVersion: week.ruleVersion,
        cutoffDate: week.cutoffDate,
        start: week.start,
        end: week.end,
        bounds: week.bounds,
        transition: week.transition,
        durationMinutes: week.durationMinutes,
        status: week.status,
        timing: week.timing,
        readStartedAt: week.readStartedAt,
        observedAt: week.observedAt,
        captureSnapshotId: week.captureSnapshotId,
        beforeSnapshotId: week.beforeSnapshotId,
        afterSnapshotId: week.afterSnapshotId,
        dueSnapshotId: week.dueSnapshotId,
        logSnapshotId: week.logSnapshotId,
        ...(report.run.contentSnapshotId && {
          contentSnapshotId: report.run.contentSnapshotId,
        }),
        gaps: week.gaps,
        observations: options.observations,
        rateLabel:
          week.stats === null
            ? "数据不足"
            : week.stats.rate === null
              ? "无应填"
              : week.stats.rate.toFixed(1) + "%",
      },
    }),
    items,
    focus,
    differences,
    readStartedAt: week ? week.readStartedAt : (options.readStartedAt ?? null),
    extractedAt: week?.observedAt ?? report.extractedAt,
    publishedAt: options.publishedAt ?? null,
    weekVersionId: week?.id ?? report.run.weekVersionId,
    ongoing:
      week || report.run.weekVersionId || report.run.progressWeek
        ? Date.parse(report.run.end) > Date.now()
        : report.run.end >=
          new Intl.DateTimeFormat("en-CA", {
            timeZone: "Asia/Shanghai",
          }).format(new Date()),
  };
}
export type ReportPage = ReturnType<typeof reportPage>;

type PageRow = {
  id: string;
  snapshot_id: string | null;
  week_id: string | null;
  published: boolean;
  metadata: Report;
  run: Report["run"];
  stats: Report["stats"];
  owners: Report["owners"];
  meeting_focus: MeetingFocus | null;
  focus: string[];
  original_focus: MeetingFocus;
  original_id: string | null;
  read_started_at: string | null;
  published_at: string | null;
};
type KrRow = {
  node: Node;
  filled: boolean;
  analysis: KrAnalysis;
  original: KrAnalysis | null;
  reported_progress: number | null;
  legacy_logs: Report["entries"][number]["logs"];
  owner_ids: string[];
};

// The preview caller authenticates an administrator first. Both public entry
// points, including a named ID, must join the release view before reading KRs.
export async function readReportPage(
  c: Parameters<typeof readWeek>[0],
  id: string | null,
  access: "member" | "admin" | "preview",
) {
  const [r] = (
    await c.query(
      `SELECT r.id,r.snapshot_id,coalesce(r.week_version_id,a.week_version_id) AS week_id,
        CASE WHEN $2='member' THEN p.metadata-ARRAY['source','sourceReportId']
          WHEN $2='preview' THEN p.metadata ELSE p.metadata-'sourceReportId' END AS metadata,
        CASE WHEN $2='member' THEN jsonb_strip_nulls(jsonb_build_object(
          'start',p.run->'start','end',p.run->'end','statuses',p.run->'statuses',
          'progressWeek',p.run->'progressWeek',
          'weekVersionId',coalesce(r.week_version_id,a.week_version_id),
          'contentSnapshotId',p.run->'contentSnapshotId')) ELSE p.run END AS run,
        ${access === "preview" ? "(SELECT published FROM report_review_state WHERE id=r.id)" : "NULL"} AS published,
        p.stats,p.owners,p.meeting_focus,p.focus,
        base.meeting_focus AS original_focus,base.report_id AS original_id,
        to_char(s.read_started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS read_started_at,
        to_char(coalesce(pub.created_at,legacy.published_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS published_at
      FROM ${access === "preview" ? "reports" : "published_reports"} r
      JOIN report_pages p ON p.report_id=r.id
      LEFT JOIN report_reconciliations a ON a.report_id=r.id AND a.classification='friday'
      LEFT JOIN okr_snapshots s ON s.snapshot_id=r.snapshot_id
      LEFT JOIN report_focus_edits e ON e.after_report_id=r.id
      LEFT JOIN report_pages base ON base.report_id=e.original_report_id
      LEFT JOIN publications pub ON pub.report_id=r.id AND pub.reviewer_id IS NOT NULL
      LEFT JOIN legacy_report_releases legacy ON legacy.report_id=r.id
      WHERE r.id=coalesce($1::uuid,(SELECT report_id FROM app_state WHERE id=1))`,
      [id, access],
    )
  ).rows as PageRow[];
  if (!r) return null;
  const week = r.week_id ? await readWeek(c, r.week_id) : undefined;
  if (
    week &&
    ((week.status === "gap" && !week.ruleNumber) ||
      week.dueSnapshotId !== r.snapshot_id)
  )
    throw new Error("报告与固定周版本不一致");
  const complete = week?.status === "complete" ? week : undefined;
  const content =
    complete?.ruleNumber && r.run.contentSnapshotId
      ? await updateLogs(c, r.run.contentSnapshotId, complete.id)
      : null;
  const rows = (
    await c.query(
      `SELECT k.node,k.filled,k.analysis,k.reported_progress,k.legacy_logs,b.analysis AS original,
          ARRAY(SELECT person_id FROM okr_node_people WHERE snapshot_id=$3 AND node_id=k.kr_id
            AND role='owner' AND person_id IS NOT NULL ORDER BY position) AS owner_ids
       FROM report_page_krs k LEFT JOIN report_page_krs b
         ON b.report_id=$2 AND b.filled=k.filled AND b.position=k.position AND b.kr_id=k.kr_id
       WHERE k.report_id=$1 ORDER BY k.filled DESC,k.position`,
      [r.id, r.original_id, access === "member" ? r.snapshot_id : null],
    )
  ).rows as KrRow[];
  const original = new Map<string, KrAnalysis>();
  const entries: Report["entries"] = [];
  const missing: Node[] = [];
  const logs = new Map(
    complete?.logs.map((log) => [log.recordId, weeklyLog(log)]),
  );
  const hits = new Map(complete?.rows.map((row) => [row.id, row.logIds]));
  for (const {
    node,
    filled,
    analysis,
    reported_progress,
    legacy_logs,
    original: before,
  } of rows) {
    const ids = hits.get(node.id);
    if (week && !(content && filled) && (!ids || !!ids.length !== filled))
      throw new Error("周报明细与固定清单不一致");
    if (!filled) {
      missing.push(node);
      continue;
    }
    if (before) original.set(node.id, before);
    entries.push({
      node,
      analysis,
      logs: content
        ? (content.get(node.id) ?? [])
        : ids
          ? ids.map((id) => logs.get(id)!)
          : legacy_logs,
      ...(reported_progress === null
        ? {}
        : { reportedProgress: reported_progress }),
    });
  }
  if (
    week &&
    (content
      ? missing.length !== week.stats?.missing ||
        content.size !== entries.filter((e) => e.logs.length).length
      : rows.length !== (week.stats?.total ?? 0))
  )
    throw new Error("周报明细不完整");
  const data: Report = {
    ...r.metadata,
    run: r.run,
    stats: week ? week.stats : r.stats,
    ...(week?.status === "gap" && { gaps: week.gaps }),
    owners: week
      ? (complete?.owners.map(({ stats, ...owner }) => ({
          ...owner,
          ...stats,
        })) ?? [])
      : r.owners,
    missing,
    entries,
    ...(r.meeting_focus ? { meetingFocus: r.meeting_focus } : {}),
    focus: r.focus,
  };
  let observations: Observation[] | undefined;
  if (week?.ruleNumber && access === "preview") {
    const ids = [
      week.captureSnapshotId,
      week.beforeSnapshotId,
      week.afterSnapshotId,
      r.run.contentSnapshotId,
      ...new Set(entries.flatMap((e) => e.logs.map((l) => l.snapshotId))),
    ];
    observations = (
      await c.query(
        `SELECT snapshot_id AS "snapshotId",
         to_char(read_started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "readStartedAt",
         to_char(observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "observedAt"
       FROM okr_snapshots WHERE source_key=$1 AND snapshot_id=ANY($2::uuid[])
       ORDER BY observed_at,snapshot_id`,
        [week.sourceKey, ids],
      )
    ).rows as Observation[];
  }
  const page = reportPage(data, {
    week,
    observations,
    readStartedAt: r.read_started_at,
    publishedAt: r.published_at,
    original,
    originalFocus: r.original_focus,
  });
  if (access === "member") {
    const verified = new Map(rows.map((row) => [row.node.id, row.owner_ids]));
    const memberNode = (node: Node) =>
      displayNode.parse({ ...node, ownerIds: verified.get(node.id) });
    data.missing = data.missing.map(memberNode);
    for (const entry of data.entries) {
      entry.node = memberNode(entry.node);
      entry.logs = entry.logs.map(memberLog);
      const { krId, summary, signals, evidenceIds } = entry.analysis;
      const { delay, resources, conflict, risk } = signals;
      entry.analysis = {
        krId,
        summary,
        signals: { delay, resources, conflict, risk },
        evidenceIds,
      };
    }
    if (data.meetingFocus) {
      const columns = data.meetingFocus;
      data.meetingFocus = Object.fromEntries(
        focusKeys.map((key) => [
          key,
          columns[key].map(({ text, manual, krIds, evidenceIds }) => ({
            text,
            manual,
            krIds,
            evidenceIds,
          })),
        ]),
      ) as MeetingFocus;
    }
    if (!week && data.stats) {
      const { total, filled, missing, logCount, rate } = data.stats;
      data.stats = { total, filled, missing, logCount, rate };
    }
    if (!week)
      data.owners = data.owners?.map(({ name, total, filled }) => ({
        name,
        total,
        filled,
      }));
  }
  return {
    id: r.id,
    data,
    page,
    ...(access === "preview"
      ? { snapshotId: r.snapshot_id, published: r.published }
      : {}),
  };
}
function memberLog({
  recordId,
  krIds,
  snapshotId,
  createdAt,
  creationSnapshotId,
  author,
  date,
  filledAt,
  filledAtPrecision,
  reportedProgress,
  body,
}: ProgressLog) {
  return {
    recordId,
    krIds,
    snapshotId,
    createdAt,
    creationSnapshotId,
    author,
    date,
    filledAt,
    filledAtPrecision,
    reportedProgress,
    body,
  };
}
