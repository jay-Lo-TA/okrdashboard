import { z } from "zod";
import { fridayRuleVersion } from "./okr-coverage";
import type { writeObservations } from "./okr-snapshot";
import { nextRun } from "./schedule-time";

const DAY = 86400000;
const WEEK = 7 * DAY;
const beijing = (ms: number) =>
  new Date(ms + 8 * 3600000).toISOString().slice(0, 19) + "+08:00";
type Connection = Parameters<typeof writeObservations>[0];

export type WeekSettings = {
  weekday: number;
  time: string;
  statuses: string[] | "all";
};
export type WeekRule = WeekSettings &
  ReturnType<typeof duration> & {
    ruleVersion: string;
    ruleNumber: number;
    effectiveAt: string;
    firstCutoff: string;
    boundaryVersion: string;
    coverageVersion: string;
  };
export type WeekPeriod = Pick<
  WeekRule,
  "ruleVersion" | "ruleNumber" | "statuses"
> & {
  sourceKey: string;
  start: string;
  end: string;
  cutoffDate: string;
  bounds: "[)";
  transition: boolean;
  durationMinutes: number;
};
export const legacyWeek = {
  ruleVersion: fridayRuleVersion,
  ruleNumber: 0,
  weekday: 5,
  time: "07:00",
  statuses: ["进行中"],
};
const nextCutoff = (settings: WeekSettings, ms: number) =>
  +nextRun({ ...settings, frequency: "weekly" }, new Date(ms));
const duration = (start: number, end: number) => ({
  transition: end - start !== WEEK,
  durationMinutes: (end - start) / 60000,
});

// A configured weekly plan remains bound to its approved source, even if disabled.
export async function currentWeekSource(db: Connection) {
  const [row] = (
    await db.query(`SELECT coalesce(
    (SELECT source_key FROM sync_schedule WHERE purpose='friday'),
    (SELECT o.source_key FROM app_state a JOIN okr_snapshots o ON o.snapshot_id=a.snapshot_id
       WHERE a.id=1 AND o.source_key LIKE 'feishu:%')
  ) AS source_key`)
  ).rows as { source_key: string | null }[];
  return row.source_key;
}

// Resolve all periods against the same version list. A plan's enabled flag never
// enters this calculation. Before initial setup there may be only a V1 archive.
export async function readWeekCalendar(db: Connection, sourceKey: string) {
  const rows = (
    await db.query(
      `SELECT rule_version AS "ruleVersion",rule_number AS "ruleNumber",weekday,
       cutoff_time AS time,statuses,boundary_version AS "boundaryVersion",coverage_version AS "coverageVersion",
       effective_at AS "effectiveAt",first_cutoff AS "firstCutoff",legacy_until
     FROM okr_week_rules WHERE source_key=$1 ORDER BY rule_number`,
      [sourceKey],
    )
  ).rows as (Omit<
    WeekRule,
    "effectiveAt" | "firstCutoff" | "durationMinutes" | "transition"
  > & {
    effectiveAt: Date;
    firstCutoff: Date;
    legacy_until: Date | null;
  })[];
  const rules: WeekRule[] = rows.map(({ legacy_until, ...r }) => ({
    ...r,
    effectiveAt: beijing(+r.effectiveAt),
    firstCutoff: beijing(+r.firstCutoff),
    ...duration(+r.effectiveAt, +r.firstCutoff),
  }));
  let legacy = { active: false, until: rows[0]?.legacy_until ?? null };
  if (!rows.length) {
    [legacy] = (
      await db.query(
        `SELECT EXISTS(SELECT 1 FROM sync_schedule WHERE purpose='friday' AND source_key=$1) AS active,
      max(period_end) AS until FROM okr_week_versions WHERE source_key=$1 AND rule_version=$2`,
        [sourceKey, fridayRuleVersion],
      )
    ).rows as (typeof legacy)[];
  }
  const legacyUntil = legacy.until ? beijing(+legacy.until) : null;
  function at(time: Date | number): WeekPeriod | null {
    const ms = +time;
    if (!Number.isFinite(ms)) return null;
    const rule = rules.findLast((r) => Date.parse(r.effectiveAt) <= ms);
    let start: number, end: number;
    if (rule) {
      const first = Date.parse(rule.firstCutoff);
      if (ms < first) {
        start = Date.parse(rule.effectiveAt);
        end = first;
      } else {
        start = first + Math.floor((ms - first) / WEEK) * WEEK;
        end = start + WEEK;
      }
    } else {
      if (!legacy.active && (!legacy.until || ms >= +legacy.until)) return null;
      end = nextCutoff(legacyWeek, ms);
      start = end - WEEK;
    }
    const { ruleNumber, ruleVersion, statuses } = rule ?? legacyWeek;
    return {
      sourceKey,
      ruleVersion,
      ruleNumber,
      statuses,
      start: beijing(start),
      end: beijing(end),
      cutoffDate: beijing(end).slice(0, 10),
      bounds: "[)",
      ...duration(start, end),
    };
  }

  function byCutoff(date: string) {
    if (!z.iso.date().safeParse(date).success) return null;
    // Even a minimum-length period ending today contains the last ms of yesterday.
    const p = at(Date.parse(date + "T00:00:00+08:00") - 1);
    return p?.cutoffDate === date ? p : null;
  }
  function lastLegacy(ms: number) {
    return legacy.until && ms >= +legacy.until ? at(+legacy.until - 1) : null;
  }
  function previous(p: WeekPeriod) {
    return at(Date.parse(p.start) - 1) ?? lastLegacy(Date.parse(p.start));
  }
  function next(p: WeekPeriod) {
    return (
      at(Date.parse(p.end)) ??
      (rules[0] ? at(Date.parse(rules[0].effectiveAt)) : null)
    );
  }
  function latestClosed(now: Date | number) {
    const current = at(now);
    return current ? previous(current) : lastLegacy(+now);
  }
  function axis(end: WeekPeriod | null, count: number) {
    const periods: WeekPeriod[] = [];
    for (let p = end; p && periods.length < count; p = previous(p))
      periods.push(p);
    return periods.reverse();
  }
  return {
    sourceKey,
    rules,
    legacyUntil,
    legacyActive: legacy.active,
    at,
    byCutoff,
    previous,
    next,
    latestClosed,
    axis,
  };
}

export function planWeekRule(
  calendar: Awaited<ReturnType<typeof readWeekCalendar>>,
  settings: WeekSettings,
  now: Date,
) {
  const current = calendar.at(now);
  const latest = calendar.rules.at(-1);
  const sameClock =
    latest &&
    latest.weekday === settings.weekday &&
    latest.time === settings.time;
  const same =
    sameClock &&
    JSON.stringify(latest.statuses) === JSON.stringify(settings.statuses);
  // Editing the roster alone must preserve a pending transition's chosen end.
  const keep = same || (sameClock && Date.parse(latest.effectiveAt) > +now);
  // With historical evidence but no active V1 plan, never overlap a frozen Friday.
  const start = keep
    ? Date.parse(latest.effectiveAt)
    : current
      ? Date.parse(current.end)
      : Math.max(
          nextCutoff(settings, +now) - WEEK,
          calendar.legacyUntil ? Date.parse(calendar.legacyUntil) : -Infinity,
        );
  const first = keep
    ? Date.parse(latest.firstCutoff)
    : nextCutoff(settings, start);
  const choices =
    keep || first - start === WEEK
      ? [first]
      : [first, first + WEEK].filter((end) => end - start >= DAY);
  const candidates = choices.map((end) => ({
    firstCutoff: beijing(end),
    ...duration(start, end),
  }));
  return {
    current,
    changed: !same,
    effectiveAt: beijing(start),
    candidates,
    defaultCutoff: candidates.at(-1)!.firstCutoff,
  };
}
