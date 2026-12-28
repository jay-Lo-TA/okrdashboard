import { z } from "zod";
import {
  currentWeekSource,
  legacyWeek,
  readWeekCalendar,
  type WeekPeriod,
} from "./week-calendar";
import type { coverageStats } from "./okr-coverage";

type Connection = Parameters<typeof readWeekCalendar>[0];
type Calendar = Awaited<ReturnType<typeof readWeekCalendar>>;

// Legacy D13 visibility requires a bound schedule. After S02, a source can
// already have a calendar and publications before the scheduler is enabled.
export async function memberCalendar(db: Connection) {
  const key = await currentWeekSource(db);
  if (!key) return null;
  const calendar = await readWeekCalendar(db, key);
  return calendar.rules.length || calendar.legacyActive ? calendar : null;
}

export function publicPeriod({ sourceKey, ...period }: WeekPeriod) {
  return period;
}

export function memberWindow(now: Date) {
  const local = new Date(+now + 8 * 3600000);
  const to = local.toISOString().slice(0, 10);
  const day = local.getUTCDate();
  // Day zero is the last day of the target month, even across a year boundary.
  local.setUTCMonth(local.getUTCMonth() - 5, 0);
  local.setUTCDate(Math.min(day, local.getUTCDate()));
  return { from: local.toISOString().slice(0, 10), to };
}

type Request = {
  anchor?: "current" | "latest" | "all";
  count?: number;
  cutoffDate?: string;
  from?: string;
  to?: string;
};

export async function periodAxis(
  db: Connection,
  calendar: Calendar,
  { anchor, count, cutoffDate, from, to }: Request,
  now: Date,
) {
  const current = calendar.at(now);
  const until = to
    ? Math.min(+now, Date.parse(to + "T23:59:59.999+08:00"))
    : now;
  const end = cutoffDate
    ? calendar.byCutoff(cutoffDate)
    : anchor === "current"
      ? current
      : calendar.latestClosed(until);
  if (cutoffDate && (!end || Date.parse(end.start) > +now))
    throw new z.ZodError([
      {
        code: "custom",
        path: ["cutoffDate"],
        message: "请选择已开始的统计期截止日",
      },
    ]);
  if (!end) return [];
  const limit =
    count ?? (from || anchor === "all" ? Infinity : anchor ? 1 : 12);
  if (limit <= 52) return calendar.axis(end, limit);
  // S02 has a finite first period. A legacy schedule extends backwards
  // indefinitely, so use its first authorized release for all-history reads.
  let floor = from;
  if (
    (calendar.legacyActive || calendar.legacyUntil) &&
    (!from || calendar.axis(end, 52)[0].cutoffDate > from)
  ) {
    const [old] = (
      await db.query(
        `SELECT to_char(min(w.period_end) AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS first
       FROM week_releases w JOIN okr_week_versions v ON v.id=w.week_version_id
       WHERE w.source_key=$1 AND w.rule_version=$2 AND w.statuses=$3
         AND w.period_end <= $4 AND ($5::timestamptz IS NULL OR w.period_end <= $5)
         AND w.published_at <= $4 AND v.observed_at <= $4`,
        [
          calendar.sourceKey,
          legacyWeek.ruleVersion,
          JSON.stringify(legacyWeek.statuses),
          now.toISOString(),
          calendar.legacyUntil,
        ],
      )
    ).rows as { first: string | null }[];
    const first =
      old.first ??
      (calendar.rules.length
        ? calendar.at(Date.parse(calendar.rules[0].effectiveAt))?.cutoffDate
        : undefined);
    if (!first) return [];
    if (!floor || floor < first) floor = first;
  }
  const axis: WeekPeriod[] = [];
  for (
    let p: WeekPeriod | null = end;
    p && axis.length < limit && (!floor || p.cutoffDate >= floor);
    p = calendar.previous(p)
  ) {
    axis.push(p);
  }
  return axis.reverse();
}

type Stats = ReturnType<typeof coverageStats>;
type Point = { cutoffDate: string; stats: Stats | null };

// Compare unrounded fractions and keep ties across segment boundaries.
export function trend<T extends Point>(
  axis: T[],
  compare?: (before: T, current: T) => boolean,
) {
  let largestDrop = 0;
  const largestDrops: string[] = [];
  const weeks = axis.map((w, i) => {
    const previous = axis[i - 1];
    const before = previous?.stats;
    const incompatible = previous && compare && !compare(previous, w);
    let change: number | null = null;
    if (!incompatible && before?.total && w.stats?.total) {
      const delta =
        w.stats.filled * before.total - before.filled * w.stats.total;
      const base = before.total * w.stats.total;
      change =
        (Math.sign(delta) * Math.round((Math.abs(delta) * 1000) / base)) / 10 ||
        0;
      const drop = -delta / base;
      if (drop > 0 && drop >= largestDrop) {
        if (drop > largestDrop) largestDrops.length = 0;
        largestDrops.push(w.cutoffDate);
        largestDrop = drop;
      }
    }
    return {
      ...w,
      change,
      ...(incompatible && { changeReason: "口径或周期长度不同，不可直接比较" }),
    };
  });
  return { weeks, largestDrops };
}
