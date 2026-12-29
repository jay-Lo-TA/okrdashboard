import { z } from "zod";
import {
  coverageDueFields,
  coverageStats,
  fridayRuleVersion,
  type Due,
  type Gap,
  type Log,
} from "./okr-coverage";
import type { readWeek } from "./okr-week";
import { readReportPage } from "./report-page";
import { fridayPeriod } from "./schedule-time";
import type { WeekPeriod } from "./week-calendar";
import {
  memberCalendar,
  memberWindow,
  periodAxis,
  publicPeriod,
  trend,
} from "./week-history";
import { readPublishedSupplements } from "./week-supplements";

type Connection = Parameters<typeof readWeek>[0];
const bounded = (min: number, max: number) =>
  z
    .union([
      z.number(),
      z
        .string()
        .regex(/^(0|[1-9]\d*)$/)
        .transform(Number),
    ])
    .pipe(z.int().min(min).max(max));
const date = z.iso.date().refine((s) => s >= "0002-01-01");
const friday = date.refine((s) => new Date(s).getUTCDay() === 5);
const field = z
  .string()
  .max(200)
  .refine((s) => s.trim() === s && !s.includes("\0"));
const filters = {
  owner: z
    .union([z.enum(["unassigned", "unknown"]), field.regex(/^person:\S+$/)])
    .optional(),
  dept: field.optional(),
};
const range = z.strictObject({
  ...filters,
  count: bounded(1, 52).default(12),
  cutoffDate: friday.optional(),
});
const reference = z.strictObject({
  cutoffDate: date,
  reportId: z.uuid(),
  weekVersionId: z.uuid(),
});
const history = z
  .strictObject({
    ...filters,
    count: bounded(1, 2147483647).optional(),
    cutoffDate: date.optional(),
    anchor: z.enum(["current", "latest", "all"]).optional(),
    from: date.optional(),
    to: date.optional(),
  })
  .refine((o) =>
    o.from || o.to
      ? !!o.from &&
        !!o.to &&
        o.from <= o.to &&
        !o.count &&
        !o.anchor &&
        !o.cutoffDate
      : !(o.anchor && o.cutoffDate) && !(o.anchor === "all" && o.count),
  );
const details = z
  .strictObject({
    ...filters,
    ...reference.shape,
    kind: z
      .enum(["all", "filled", "missing", "logs", "owners", "departments"])
      .default("all"),
    krId: field.min(1).optional(),
    logId: field.min(1).optional(),
    limit: bounded(1, 100).default(20),
    offset: bounded(0, 2147483647).default(0),
  })
  .refine(
    (o) =>
      (!o.logId || o.kind === "logs") &&
      (!o.krId || (o.kind !== "owners" && o.kind !== "departments")),
  );

type Detail = z.infer<typeof details>;
type Stats = ReturnType<typeof coverageStats>;
type Counts = Pick<Stats, "total" | "filled" | "logCount">;
type Release = {
  cutoffDate: string;
  reportId: string;
  weekVersionId: string;
  kind: "regular" | "delayed" | "correction";
  readStartedAt: string;
  observedAt: string;
  publishedAt: string;
  edited: boolean;
  stats: Stats;
};
export type WeekReference = Pick<
  Release,
  "cutoffDate" | "reportId" | "weekVersionId"
>;

// Both callers authenticate the account before querying the shared team scope.
// A named report must itself be visible. Never substitute the current release.
const releaseFields = `w.week_version_id AS version_id,
    w.report_id AS "reportId",w.week_version_id AS "weekVersionId",v.kind,v.stats,
    to_char(w.period_end AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS "cutoffDate",
    to_char(v.read_started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "readStartedAt",
    to_char(v.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "observedAt",
    to_char(w.published_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "publishedAt",
    EXISTS(SELECT FROM report_focus_edits e WHERE e.after_report_id=w.report_id) AS edited`;
const candidates = `${releaseFields}
  FROM week_releases w JOIN okr_week_versions v ON v.id=w.week_version_id
  WHERE w.source_key=(SELECT source_key FROM sync_schedule WHERE purpose='friday')
    AND w.rule_version=$1 AND w.statuses='["进行中"]'
    AND w.period_end BETWEEN $2 AND $3 AND w.period_end <= $4
    AND w.published_at <= $4 AND v.observed_at <= $4
    AND ($5::uuid[] IS NULL OR w.report_id=ANY($5))
    AND ($6::uuid[] IS NULL OR w.week_version_id=ANY($6))`;
const released = `WITH released AS MATERIALIZED (
  SELECT DISTINCT ON (w.period_end) ${candidates}
  ORDER BY w.period_end,w.precedence
)`;

// Select only exact S02 slots. Rank *after* excluding future observations and
// publications. Pins choose among these releases without widening the scope.
const periodReleases = `WITH authorized AS (
  SELECT ${releaseFields},v.gaps,v.capture_timing AS timing,
    first_value(w.report_id) OVER (PARTITION BY w.period_end ORDER BY w.precedence) AS latest,
    (SELECT count(*)::int FROM okr_week_supplements s
     JOIN okr_snapshots o USING(source_key,snapshot_id)
     WHERE (s.source_key,s.rule_version,s.period_start,s.period_end)=
       (w.source_key,w.rule_version,w.period_start,w.period_end)
       AND o.observed_at <= $4 AND (s.decision IS DISTINCT FROM 'confirm' OR s.reviewed_at > $4)) AS "unverifiedCount",
    (SELECT count(*)::int FROM okr_week_supplements s
     WHERE (s.source_key,s.target_rule_version,s.target_start,s.target_end)=
       (w.source_key,w.rule_version,w.period_start,w.period_end)
       AND s.decision='confirm' AND s.reviewed_at <= $4) AS "supplementCount"
  FROM week_releases w JOIN okr_week_versions v ON v.id=w.week_version_id
  JOIN jsonb_to_recordset($5) AS p("ruleVersion" text,"ruleNumber" int,statuses jsonb,start_at timestamptz,end_at timestamptz)
    ON (p."ruleVersion",p.statuses,p.start_at,p.end_at)=(w.rule_version,w.statuses,w.period_start,w.period_end)
    AND p."ruleNumber"=coalesce(v.rule_number,0)
  WHERE w.source_key=$1 AND w.period_end BETWEEN $2 AND $3 AND w.period_end <= $4
    AND w.published_at <= $4 AND (v.observed_at IS NULL OR v.observed_at <= $4)
),released AS MATERIALIZED (
  SELECT *,latest<>"reportId" AS "hasUpdate" FROM authorized
  WHERE CASE WHEN $6::jsonb IS NULL THEN latest="reportId" ELSE
    ("cutoffDate","reportId","weekVersionId") IN (
      SELECT * FROM jsonb_to_recordset($6) AS pins(date text,report uuid,version uuid)
    ) END
)`;
type PeriodRelease = Omit<
  Release,
  "stats" | "kind" | "readStartedAt" | "observedAt"
> & {
  stats: Stats | null;
  kind: Release["kind"] | "gap";
  readStartedAt: string | null;
  observedAt: string | null;
  timing: "regular" | "delayed" | null;
  gaps: Gap[];
  hasUpdate: boolean;
  supplementCount: number;
  unverifiedCount: number;
};

function periodParams(
  axis: WeekPeriod[],
  now: Date,
  pinned?: readonly WeekReference[],
) {
  return [
    axis[0].sourceKey,
    axis[0].end,
    axis.at(-1)!.end,
    now.toISOString(),
    JSON.stringify(
      axis.map(({ ruleVersion, ruleNumber, statuses, start, end }) => ({
        ruleVersion,
        ruleNumber,
        statuses,
        start_at: start,
        end_at: end,
      })),
    ),
    pinned
      ? JSON.stringify(
          pinned.map((p) => ({
            date: p.cutoffDate,
            report: p.reportId,
            version: p.weekVersionId,
          })),
        )
      : null,
  ];
}

function releasedPeriod(p: WeekPeriod, r: PeriodRelease & Partial<Counts>) {
  const stats =
    r.stats && r.total !== undefined
      ? coverageStats(r.total ?? 0, r.filled ?? 0, r.logCount ?? 0)
      : r.stats;
  return {
    ...publicPeriod(p),
    status: "published" as const,
    reportId: r.reportId,
    weekVersionId: r.weekVersionId,
    kind: r.kind,
    timing: r.timing,
    edited: r.edited,
    readStartedAt: r.readStartedAt,
    observedAt: r.observedAt,
    publishedAt: r.publishedAt,
    stats,
    gaps: r.gaps,
    hasUpdate: r.hasUpdate,
    supplementCount: r.supplementCount,
    unverifiedCount: r.unverifiedCount,
    rateLabel: !stats
      ? "数据不足"
      : stats.rate === null
        ? "无应填"
        : stats.rate.toFixed(1) + "%",
  };
}
type PublishedPeriod = ReturnType<typeof releasedPeriod>;
type Filter = { dept?: string; owner?: string };
async function readPeriods(
  db: Connection,
  axis: WeekPeriod[],
  now: Date,
  { dept, owner }: Filter = {},
  pinned?: readonly WeekReference[],
) {
  const values = periodParams(axis, now, pinned);
  const result =
    dept === undefined && !owner
      ? await db.query(periodReleases + " SELECT * FROM released", values)
      : await db.query(
          `${periodReleases}${selected} SELECT ${projection} ${totals}`,
          [...values, dept ?? null, owner ?? null],
        );
  const periods = new Map(axis.map((p) => [p.cutoffDate, p]));
  return (result.rows as PeriodRelease[]).map((r) =>
    releasedPeriod(periods.get(r.cutoffDate)!, r),
  );
}

function* pinnedBatches(
  calendar: NonNullable<Calendar>,
  pinned: readonly WeekReference[],
) {
  const periods = [...new Set(pinned.map((r) => r.cutoffDate))]
    .sort()
    .map((d) => calendar.byCutoff(d))
    .filter((p) => p !== null);
  for (let i = 0; i < periods.length; i += 52) {
    const batch = periods.slice(i, i + 52);
    const dates = new Set(batch.map((p) => p.cutoffDate));
    yield { batch, refs: pinned.filter((p) => dates.has(p.cutoffDate)) };
  }
}

// Conversation replay and the explicit weekly pointer use the same release
// check. A date report needs its own release, never a weekly fallback.
export async function querySourceReports(
  db: Connection,
  reportIds: string[],
  now = new Date(),
) {
  const result = await db.query(
    `SELECT r.id,p.run->>'start' AS start,p.run->>'end' AS end,
       to_char(w.period_end AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS "cutoffDate",
       w.report_id AS "reportId",w.week_version_id AS "weekVersionId"
     FROM published_reports r JOIN report_pages p ON p.report_id=r.id
     LEFT JOIN week_releases w ON w.report_id=r.id WHERE r.id=ANY($1::uuid[])`,
    [reportIds],
  );
  const rows = result.rows as (WeekReference & {
    id: string;
    start: string;
    end: string;
  })[];
  const pinned = rows.filter((r) => r.reportId);
  const visible = new Map<string, PublishedPeriod>();
  if (pinned.length) {
    const calendar = await memberCalendar(db);
    if (calendar) {
      for (const { batch, refs } of pinnedBatches(calendar, pinned)) {
        for (const w of await readPeriods(db, batch, now, {}, refs))
          visible.set(w.reportId, w);
      }
    }
  }
  return new Map(
    rows
      .filter((r) => !r.reportId || visible.has(r.id))
      .map((r) => [
        r.id,
        { start: r.start, end: r.end, week: visible.get(r.id) },
      ]),
  );
}

const departments = `CASE WHEN n.dept='' THEN ARRAY[''] ELSE string_to_array(n.dept,'；') END`;
const counts = `count(DISTINCT k.kr_id)::int AS total,count(DISTINCT h.kr_id)::int AS filled,
  count(DISTINCT h.log_id)::int AS "logCount"`;
const hits =
  "FROM selected k LEFT JOIN okr_week_hits h USING(version_id,kr_id)";
const selected = `,selected AS (
  SELECT d.version_id,d.kr_id,d.due_snapshot_id,n.position,${departments} AS departments
  FROM released r JOIN okr_week_krs d USING(version_id)
  JOIN okr_nodes n ON n.snapshot_id=d.due_snapshot_id AND n.record_id=d.kr_id
  WHERE r.kind <> 'gap' AND ($7::text IS NULL OR $7=ANY(${departments}))
    AND ($8::text IS NULL OR coalesce((
      SELECT bool_or(coalesce('person:'||p.person_id,'unknown')=$8)
      FROM okr_node_people p
      WHERE p.snapshot_id=d.due_snapshot_id AND p.node_id=d.kr_id AND p.role='owner'
    ),$8='unassigned'))
),totals AS (
  SELECT k.version_id,${counts} ${hits} GROUP BY k.version_id
)`;
const totals = "FROM released r LEFT JOIN totals USING(version_id)";
const projection = 'r.*,totals.total,totals.filled,totals."logCount"';

function period(cutoffDate: string) {
  return { cutoffDate, ...fridayPeriod(cutoffDate), bounds: "[)" as const };
}
function published(r: Release & Partial<Counts>) {
  const { total, filled, logCount } = r.total === undefined ? r.stats : r;
  return {
    ...period(r.cutoffDate),
    status: "published" as const,
    reportId: r.reportId,
    weekVersionId: r.weekVersionId,
    kind: r.kind,
    edited: r.edited,
    readStartedAt: r.readStartedAt,
    observedAt: r.observedAt,
    publishedAt: r.publishedAt,
    stats: coverageStats(total ?? 0, filled ?? 0, logCount ?? 0),
  };
}

function latestFriday(now: Date) {
  const local = new Date(+now + 8 * 3600000);
  local.setUTCDate(local.getUTCDate() - ((local.getUTCDay() + 2) % 7));
  const date = local.toISOString().slice(0, 10);
  const { start, end } = fridayPeriod(date);
  return Date.parse(end) > +now ? start.slice(0, 10) : date;
}

export async function queryWeeks(
  db: Connection,
  input: z.input<typeof range>,
  now = new Date(),
  pinned?: readonly WeekReference[],
) {
  const {
    count,
    cutoffDate = latestFriday(now),
    owner,
    dept,
  } = range.parse(input);
  const axis = [period(cutoffDate)];
  while (axis.length < count) axis.unshift(period(axis[0].start.slice(0, 10)));
  const scope = [
    fridayRuleVersion,
    axis[0].end,
    axis[count - 1].end,
    now.toISOString(),
    pinned?.map((p) => p.reportId) ?? null,
    pinned?.map((p) => p.weekVersionId) ?? null,
  ];
  const result =
    dept === undefined && !owner
      ? await db.query(released + " SELECT * FROM released", scope)
      : await db.query(
          `${released}${selected} SELECT ${projection} ${totals}`,
          [...scope, dept ?? null, owner ?? null],
        );
  // A follow-up may refine the filter, never the historical selection. Check
  // the whole tuple, including its date. An empty selection keeps every gap.
  const visible = new Map<string, ReturnType<typeof published>>();
  for (const r of result.rows as Release[]) {
    if (
      !pinned ||
      pinned.some(
        (p) =>
          p.cutoffDate === r.cutoffDate &&
          p.reportId === r.reportId &&
          p.weekVersionId === r.weekVersionId,
      )
    )
      visible.set(r.cutoffDate, published(r));
  }
  return trend(
    axis.map(
      (slot) =>
        visible.get(slot.cutoffDate) ?? {
          ...slot,
          status: "unavailable" as const,
          stats: null,
        },
    ),
  );
}

type KrItem = Due & { logIds: string[] };
type LogItem = Pick<
  Log,
  | "recordId"
  | "krIds"
  | "date"
  | "body"
  | "author"
  | "reportedProgress"
  | "filledAtPrecision"
> & { filledAt: string; corrected: boolean };
type PeriodLog = Omit<LogItem, "filledAt"> & {
  filledAt: string | null;
  createdAt: string | null;
  snapshotId: string;
  creationSnapshotId: string | null;
};
type Owner = {
  owner: string;
  kind: "person" | "unassigned" | "unknown";
  personId: string | null;
  name: string;
};
type Department = { dept: string };
const ownerKey = `CASE WHEN p.node_id IS NULL THEN 'unassigned'
  ELSE coalesce('person:'||p.person_id,'unknown') END`;
const byOwner = `SELECT k.version_id,${ownerKey} AS owner,
    p.person_id AS "personId",
    CASE WHEN p.node_id IS NULL THEN 'unassigned' WHEN p.person_id IS NULL THEN 'unknown' ELSE 'person' END AS kind,
    CASE WHEN p.node_id IS NULL THEN '未分配' WHEN p.person_id IS NULL THEN '身份未核实'
      ELSE min(p.display_name) END AS name,${counts}
  ${hits} LEFT JOIN okr_node_people p
    ON p.snapshot_id=k.due_snapshot_id AND p.node_id=k.kr_id AND p.role='owner'
  WHERE $8 IS NULL OR ${ownerKey}=$8
  GROUP BY k.version_id,(p.node_id IS NULL),p.person_id`;
const byDept = `SELECT k.version_id,dept,${counts} ${hits}
  CROSS JOIN LATERAL unnest(k.departments) AS d(dept)
  WHERE $7 IS NULL OR dept=$7 GROUP BY k.version_id,dept`;

function listing({ kind, krId, logId }: Detail, includeCreation: boolean) {
  const paged = (order: string) =>
    `SELECT * FROM listed ORDER BY ${order} LIMIT $9 OFFSET $10`;
  if (kind === "owners" || kind === "departments")
    return {
      list: kind === "owners" ? byOwner : byDept,
      page: paged(kind === "owners" ? "owner" : "dept"),
      args: [],
    };
  const target = "($11::text IS NULL OR k.kr_id=$11)";
  if (kind === "logs")
    return {
      list: `SELECT w.log_id,w.log_snapshot_id,w.position,w.log_created_at,w.creation_snapshot_id,
          w.log_snapshot_id<>k.due_snapshot_id AS corrected,
          array_agg(k.kr_id ORDER BY a.position) AS "krIds"
        FROM selected k JOIN okr_week_hits h USING(version_id,kr_id)
        JOIN okr_week_logs w USING(version_id,log_id,log_snapshot_id)
        JOIN okr_log_krs a ON a.snapshot_id=w.log_snapshot_id AND a.log_id=w.log_id AND a.kr_id=k.kr_id
        WHERE ${target} AND ($12::text IS NULL OR w.log_id=$12)
        GROUP BY w.version_id,w.log_id,k.due_snapshot_id,w.log_snapshot_id,w.position,w.log_created_at,w.creation_snapshot_id`,
      page: `SELECT p.log_id AS "recordId",p."krIds",p.corrected,l.author,l.body,
          to_char(l.business_date,'YYYY-MM-DD') AS date,l.reported_progress AS "reportedProgress",
          ${
            includeCreation
              ? `p.log_snapshot_id AS "snapshotId", p.creation_snapshot_id AS "creationSnapshotId",
          to_char(p.log_created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",`
              : ""
          }
          CASE WHEN p.log_created_at IS NULL THEN
            to_char(l.filled_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS "filledAt",
          CASE WHEN p.log_created_at IS NULL THEN l.filled_at_precision END AS "filledAtPrecision"
        FROM (${paged("position,log_id")}) p
        JOIN okr_logs l ON l.snapshot_id=p.log_snapshot_id AND l.record_id=p.log_id
        ORDER BY p.position,p.log_id`,
      args: [krId ?? null, logId ?? null],
    };
  return {
    list:
      `SELECT k.* FROM selected k WHERE ${target}` +
      (kind === "all"
        ? ""
        : `
      AND ${kind === "missing" ? "NOT" : ""} EXISTS(SELECT FROM okr_week_hits h
        WHERE h.version_id=k.version_id AND h.kr_id=k.kr_id)`),
    page: `SELECT ${coverageDueFields},ARRAY(
        SELECT h.log_id FROM okr_week_hits h JOIN okr_week_logs w USING(version_id,log_id)
        WHERE h.version_id=k.version_id AND h.kr_id=k.kr_id ORDER BY w.position,w.log_id
      ) AS "logIds" FROM (${paged("position")}) k JOIN okr_nodes n
        ON n.snapshot_id=k.due_snapshot_id AND n.record_id=k.kr_id ORDER BY k.position`,
    args: [krId ?? null],
  };
}

type GroupRow<T> = T & Counts & { version_id: string };
function grouped<T>({
  total,
  filled,
  logCount,
  version_id,
  ...group
}: GroupRow<T>) {
  return { ...group, stats: coverageStats(total, filled, logCount) };
}

// Resolve historical names and memberships for a follow-up in one query per
// segment. A filtered-out or revoked release cannot supply matching identities.
export async function queryWeekGroups<K extends "owners" | "departments">(
  db: Connection,
  pinned: readonly WeekReference[],
  kind: K,
  { dept, owner }: Filter = {},
  now = new Date(),
) {
  type Group = WeekReference & (K extends "owners" ? Owner : Department);
  const rows: GroupRow<Group>[] = [];
  const calendar = await memberCalendar(db);
  if (calendar) {
    for (const { batch, refs } of pinnedBatches(calendar, pinned)) {
      const result = await db.query(
        `${periodReleases}${selected}, groups AS (${kind === "owners" ? byOwner : byDept})
         SELECT r."cutoffDate",r."reportId",r."weekVersionId",g.*
         FROM released r JOIN groups g USING(version_id)
         ORDER BY r."cutoffDate",r."reportId",${kind === "owners" ? "owner" : "dept"}`,
        [...periodParams(batch, now, refs), dept ?? null, owner ?? null],
      );
      rows.push(...(result.rows as GroupRow<Group>[]));
    }
  }
  return rows.map(grouped<Group>);
}

export async function queryWeekDetails(
  db: Connection,
  input: z.input<typeof details> | Record<string, string>,
  now = new Date(),
) {
  const filter = details.parse(input);
  const { cutoffDate, reportId, weekVersionId } = filter;
  const { end } = fridayPeriod(friday.parse(cutoffDate));
  const row = await detailRows<Release>(db, filter, released, [
    fridayRuleVersion,
    end,
    end,
    now.toISOString(),
    [reportId],
    [weekVersionId],
  ]);
  return row
    ? { ...detailItems<LogItem>(row, filter), week: published(row) }
    : null;
}

export async function queryPeriodDetails(
  db: Connection,
  input: z.input<typeof details> | Record<string, string>,
  now = new Date(),
) {
  const filter = details.parse(input);
  const calendar = await memberCalendar(db);
  if (!calendar?.rules.length)
    return friday.safeParse(filter.cutoffDate).success
      ? queryWeekDetails(db, input, now)
      : null;
  const period = calendar.byCutoff(filter.cutoffDate);
  if (!period || Date.parse(period.end) > +now) return null;
  const row = await detailRows<PeriodRelease>(
    db,
    filter,
    periodReleases,
    periodParams([period], now, [filter]),
  );
  return row
    ? {
        ...detailItems<PeriodLog>(row, filter),
        week: releasedPeriod(period, row),
      }
    : null;
}

type DetailRows = { itemCount: number; items: unknown[] };
async function detailRows<R>(
  db: Connection,
  filter: Detail,
  scope: string,
  values: unknown[],
) {
  const { owner, dept, limit, offset } = filter;
  const { list, page, args } = listing(filter, scope === periodReleases);
  // One statement gives the release, counts and page the same MVCC snapshot.
  const [r] = (
    await db.query(
      `${scope}${selected},listed AS (${list})
    SELECT ${projection},(SELECT count(*)::int FROM listed) AS "itemCount",
      coalesce((SELECT jsonb_agg(item) FROM (${page}) item),'[]') AS items
    ${totals}`,
      [...values, dept ?? null, owner ?? null, limit, offset, ...args],
    )
  ).rows as (R & Counts & DetailRows)[];
  return r;
}

function detailItems<L>(r: DetailRows, { kind, limit, offset }: Detail) {
  const base = { total: r.itemCount, limit, offset };
  switch (kind) {
    case "owners":
      return {
        ...base,
        kind,
        items: (r.items as GroupRow<Owner>[]).map(grouped<Owner>),
      };
    case "departments":
      return {
        ...base,
        kind,
        items: (r.items as GroupRow<Department>[]).map(grouped<Department>),
      };
    case "logs":
      return { ...base, kind, items: r.items as L[] };
    case "all":
    case "filled":
    case "missing":
      return { ...base, kind, items: r.items as KrItem[] };
  }
}

type Calendar = Awaited<ReturnType<typeof memberCalendar>>;
async function timeline(
  db: Connection,
  calendar: Calendar,
  input: z.infer<typeof history>,
  now: Date,
  pinned?: readonly WeekReference[],
) {
  const axis = calendar ? await periodAxis(db, calendar, input, now) : [];
  const segments: { from: string; to: string; count: number }[] = [];
  const visible = new Map<string, PublishedPeriod>();
  const pins = pinned && new Map(pinned.map((p) => [p.cutoffDate, p]));
  for (let i = 0; i < axis.length; i += 52) {
    const batch = axis.slice(i, i + 52);
    segments.push({
      from: batch[0].cutoffDate,
      to: batch.at(-1)!.cutoffDate,
      count: batch.length,
    });
    const refs = pins && batch.flatMap((p) => pins.get(p.cutoffDate) ?? []);
    const rows = await readPeriods(db, batch, now, input, refs);
    for (const row of rows) visible.set(row.cutoffDate, row);
  }
  const points = axis.map((p) => {
    const open = Date.parse(p.end) > +now;
    return (
      visible.get(p.cutoffDate) ?? {
        ...publicPeriod(p),
        status: open ? ("open" as const) : ("unavailable" as const),
        stats: null,
        rateLabel: open ? "该期尚未截止" : "暂无已发布数据",
      }
    );
  });
  return {
    ...trend(
      points,
      (a, b) =>
        a.end === b.start &&
        a.ruleVersion === b.ruleVersion &&
        !a.transition &&
        !b.transition,
    ),
    segments,
  };
}

// All multi-statement member reads run in the caller's read-only snapshot.
export async function queryWeekRange(
  db: Connection,
  input: z.input<typeof history>,
  now = new Date(),
  pinned?: readonly WeekReference[],
  calendar?: NonNullable<Calendar>,
) {
  const parsed = history.parse(input);
  return timeline(
    db,
    calendar ?? (await memberCalendar(db)),
    parsed,
    now,
    pinned,
  );
}

export async function queryWeekList(db: Connection, now = new Date()) {
  const calendar = await memberCalendar(db);
  const window = memberWindow(now);
  const current = calendar?.at(now);
  const latest = calendar?.latestClosed(now);
  const { weeks } = await timeline(db, calendar, window, now);
  const items = weeks.filter((w) => w.status === "published").reverse();
  let currentReportId: string | null = null;
  if (calendar) {
    const [pointer] = (
      await db.query(
        `SELECT CASE WHEN c.source_key IS NULL THEN a.report_id ELSE c.report_id END AS id
       FROM app_state a LEFT JOIN okr_week_current c ON c.source_key=$1 WHERE a.id=1`,
        [calendar.sourceKey],
      )
    ).rows as { id: string | null }[];
    if (
      pointer?.id &&
      (items.some((w) => w.reportId === pointer.id) ||
        (await querySourceReports(db, [pointer.id], now)).get(pointer.id)?.week)
    )
      currentReportId = pointer.id;
  }
  return {
    ...window,
    weeks: items,
    currentReportId,
    current: current ? publicPeriod(current) : null,
    latestClosed: latest ? publicPeriod(latest) : null,
  };
}

export async function queryWeekSource(
  db: Connection,
  input: WeekReference | Record<string, string>,
  now = new Date(),
  calendar?: NonNullable<Calendar>,
) {
  const ref = reference.parse(input);
  calendar ??= (await memberCalendar(db)) ?? undefined;
  const p = calendar?.byCutoff(ref.cutoffDate);
  if (!p || Date.parse(p.end) > +now) return null;
  const [week] = await readPeriods(db, [p], now, {}, [ref]);
  if (!week) return null;
  const report = await readReportPage(db, ref.reportId, "member");
  if (!report || report.page.weekVersionId !== ref.weekVersionId) return null;
  const supplements = await readPublishedSupplements(db, ref, now, calendar);
  if (!supplements) return null;
  return { week, report, supplements, hasUpdate: week.hasUpdate };
}

// Existing callers keep the original response shape until S02 is enabled.
export async function queryTeamWeeks(
  db: Connection,
  input: Record<string, string>,
  now = new Date(),
) {
  const calendar = await memberCalendar(db);
  if (!calendar?.rules.length) return queryWeeks(db, input, now);
  const request = range.extend({ cutoffDate: date.optional() }).parse(input);
  return timeline(db, calendar, request, now);
}
