import { z } from "zod";
import type { WeekContext } from "./conversations";
import { reportPeriod } from "./schedule-time";

const day = 86400000;
function shiftDate(date: string, days: number) {
  return new Date(Date.parse(date) + days * day).toISOString().slice(0, 10);
}
export function beijing(utc: string) {
  const local = new Date(Date.parse(utc) + 8 * 3600000).toISOString();
  const fraction = utc.match(/\.(\d+)Z$/)?.[1]?.replace(/0+$/, "");
  return (
    local.slice(0, 19).replace("T", " ") + (fraction ? "." + fraction : "")
  );
}

export function weekCount(value: string) {
  const digit = (s: string) =>
    "零一二三四五六七八九".indexOf(s.replace("两", "二"));
  if (/^\d+$/.test(value)) return Number(value);
  if (value.length === 1 && value !== "十") return digit(value);
  const parts = value.split("十");
  if (parts.length !== 2) return NaN;
  return (
    (parts[0] ? digit(parts[0]) : 1) * 10 + (parts[1] ? digit(parts[1]) : 0)
  );
}

// An omitted year first resolves inside the pinned range (including New Year).
// Otherwise use the closest occurrence to the question's Shanghai date.
export function datesIn(q: string, today: string, prior?: WeekContext) {
  return Array.from(
    q.matchAll(
      /(?=\d{4}[年/-]|\d{1,2}月)(?:(\d{4})[年/-])?(\d{1,2})[月/-](\d{1,2})[日号]?/g,
    ),
    ([, year, month, date]) => {
      const suffix = "-" + month.padStart(2, "0") + "-" + date.padStart(2, "0");
      if (year) return year + suffix;
      const y = Number(today.slice(0, 4));
      const options = [y, y - 1, y + 1].map((n) => n + suffix);
      if (prior) {
        const start =
          prior.firstCutoff ??
          shiftDate(prior.cutoffDate, -7 * (prior.count - 1));
        const match = [
          start.slice(0, 4) + suffix,
          prior.cutoffDate.slice(0, 4) + suffix,
        ].find((s) => s >= start && s <= prior.cutoffDate);
        if (match) return match;
      }
      const distance = (d: string) =>
        Math.abs(Date.parse(d) - Date.parse(today));
      return options.sort((a, b) => distance(a) - distance(b))[0];
    },
  );
}

export const asksRate = (q: string) =>
  /(?:填报|填写|提交|填写完成)(?:率|比例|占比|百分比)|已填[/／]应填/.test(q);
type Period =
  | { type: "report"; dates?: { start: string; end: string }; progress?: true }
  | { type: "clarify" | "rule"; content: string }
  | {
      type: "weeks";
      count: number;
      cutoffDate?: string;
      prior?: WeekContext;
      view: WeekContext["view"];
      selected?: string[];
      choice?: number;
      boundary?: string;
    };

export function chatPeriod(
  question: string,
  now: Date,
  prior?: WeekContext,
  hint?: WeekContext["view"] | "boundary",
): Period {
  const q = question.replace(/\s/g, "");
  const today = reportPeriod("last7days", now).end;
  const dates = datesIn(q, today, prior);
  const clarify: Period = {
    type: "clarify",
    content:
      "请明确查询范围，例如最近 12 周、某个周五截止日，或按日查询的起止日期。",
  };
  if (
    dates.some(
      (date) => date < "0002-01-01" || !z.iso.date().safeParse(date).success,
    ) ||
    dates.length > 2
  )
    return clarify;
  const current = /本(?:个)?(?:自然)?周|这(?:个)?(?:自然)?(?:周|星期)/.test(q);
  const previous = /上(?:一)?个?(?:自然)?(?:周|星期)/.test(q);
  const next = /下(?:一)?个?(?:自然)?(?:周|星期)/.test(q);
  if ([current, previous, next].filter(Boolean).length > 1) return clarify;
  const relative = current || previous || next;
  const friday = shiftDate(
    reportPeriod("currentWeek", now).start,
    previous ? -3 : next ? 11 : 4,
  );
  const custom = /按日(?!志)|自然日|旧版|自定义/.test(q);
  const recentDays = /(?:近|过去|最近)(?:7|七)天/.test(q);
  if (
    !dates.length &&
    (current || previous) &&
    /(?:完成|进展|进度)(?:情况|如何|怎样|怎么样|到哪|多少)/.test(q) &&
    !/周五|星期五|07:00|七点|每周|逐周|按周|填报|填写|提交/.test(q) &&
    !asksRate(q)
  )
    return {
      type: "report",
      dates: reportPeriod(previous ? "previousWeek" : "currentWeek", now),
      progress: true,
    };
  if (
    dates.length === 2 &&
    (custom || !/(?:每周|逐周|周五|07:00|七点)/.test(q))
  ) {
    return dates[0] <= dates[1]
      ? { type: "report", dates: { start: dates[0], end: dates[1] } }
      : clarify;
  }
  if (/自然周/.test(q) || custom || recentDays) {
    if (dates.length === 1)
      return { type: "report", dates: { start: dates[0], end: dates[0] } };
    if ((!relative && !recentDays) || next) return clarify;
    return {
      type: "report",
      dates: reportPeriod(
        recentDays ? "last7days" : previous ? "previousWeek" : "currentWeek",
        now,
      ),
    };
  }
  // Keep “12月11日这一周” and “2026-12-11周五” as dates, not counts.
  const requested = q.match(
    /(?<![第年月./\d-])([这那上下哪]?)(\d+|[一二两三四五六七八九十]+)个?(?:周|星期)/,
  );
  const count =
    requested && !(requested[1] && requested[2] === "一")
      ? weekCount(requested[2])
      : undefined;
  if (
    count !== undefined &&
    (!Number.isInteger(count) || count < 1 || count > 52)
  )
    return { type: "clarify", content: "请指定 1 至 52 周的连续查询范围。" };
  const reference =
    /那一个?(?:周|期|星期)|那周|那期|这一个?(?:周|期|星期)|当周|该周|该期|这期|这几周/.test(
      q,
    );
  const drop =
    /(?:下降|降低|下滑|跌幅|降幅).*(?:最多|最大|最厉害)|最大(?:跌幅|降幅)/.test(
      q,
    );
  const missing = /未(?:填|写|交|报)|没(?:有)?(?:填|写|交|报)|缺报|漏填/.test(
    q,
  );
  const filled = /已(?:经)?(?:填|写|交|报)/.test(q);
  const logs =
    /原文|证据|明细日志|日志明细|校订|摘要|分析|会议重点|例会重点|谁填的|哪些日志/.test(
      q,
    );
  const choice = q.match(/^第?(\d+)(?:项|个)?[。！]?$/)?.[1];
  const anchor =
    prior?.selected?.length === 1
      ? prior.selected[0]
      : prior?.count === 1
        ? prior.cutoffDate
        : undefined;
  const weekend = /周[六日天末]|星期[六日天]/.test(q);
  const rule = /算|计入|归|属于|哪一?期|哪个周|哪一?周|为何|为什么/.test(q);
  if (
    rule &&
    (weekend || /周五|星期五|[七7]点|\d:\d/.test(q)) &&
    !drop &&
    !count &&
    dates.length < 2 &&
    !asksRate(q)
  ) {
    const text =
      "按北京时间首次有效填写时刻判断。周五 07:00 之前归本期，07:00 整及以后归下一期。周六、周日填写的日志计入随后周五截止的那期。延迟抓取不会移动截止时刻。";
    if (weekend) {
      const cutoff = dates[0]
        ? shiftDate(dates[0], (5 - new Date(dates[0]).getUTCDay() + 7) % 7)
        : anchor;
      return {
        type: "rule",
        content: text + (cutoff ? "对应 " + cutoff + " 07:00 截止。" : ""),
      };
    }
    const exact =
      /(?<!\d)(?:[七7]点(?![一二三四五六七八九十半\d])|0?7:00(?::00(?:\.0{1,6})?)?(?![:.\d]))/.test(
        question,
      );
    if (!exact || /早于|晚于|不到|(?:点|整|\d)[之以]?[前后]/.test(q))
      return { type: "rule", content: text };
    const date = dates[0] ?? (relative ? friday : anchor);
    if (!date) return { type: "rule", content: text };
    if (new Date(date).getUTCDay() !== 5) return clarify;
    const cutoffDate = shiftDate(date, 7);
    const boundary =
      text +
      "在 " +
      date +
      " 07:00 整填写，应归入 " +
      cutoffDate +
      " 07:00 截止的下一期。";
    return { type: "weeks", count: 1, cutoffDate, view: "logs", boundary };
  }

  if (!count && !relative && !dates.length) {
    if (/本期|(?:当前|最新|最近一期)(?:已发布)?的?报告/.test(q))
      return { type: "report" };
    if (
      /近[期来]|最近|过去|未来|今后|接下来|往后|将来|若干周|多周|几周/.test(
        q,
      ) &&
      asksRate(q) &&
      !(prior && /这几周/.test(q))
    )
      return clarify;
  }
  const weekly =
    count !== undefined ||
    /周五|每周|逐周|按周|周趋势|周版|周报填写率/.test(q) ||
    drop ||
    ((relative || dates.length === 1) &&
      (asksRate(q) ||
        missing ||
        filled ||
        logs ||
        /填报|填写|截止|这期/.test(q))) ||
    (dates.length === 1 && /日志/.test(q)) ||
    (reference && (missing || filled || logs || asksRate(q))) ||
    (!!prior &&
      (!!choice ||
        reference ||
        missing ||
        filled ||
        logs ||
        relative ||
        dates.length === 1 ||
        /只看|仅看|部门|负责人|全团队|日志|填报|填写|筛选/.test(q))) ||
    !!hint;
  if (!weekly) return { type: "report" };
  let cutoffDate = dates.at(-1) ?? (relative ? friday : undefined);
  if (cutoffDate && new Date(cutoffDate).getUTCDay() !== 5) return clarify;
  if (dates.length === 2 && shiftDate(dates[0], 7) !== dates[1]) return clarify;
  if (/未来|今后|接下来|往后|将来/.test(q)) {
    if (!count || cutoffDate) return clarify;
    const upcoming = Date.parse(friday + "T07:00:00+08:00") > +now;
    cutoffDate = shiftDate(friday, 7 * (count - Number(upcoming)));
  }
  if (count && requested?.[1] === "下")
    cutoffDate = shiftDate(friday, 7 * count);
  if (count && requested?.[1] === "上") cutoffDate = shiftDate(friday, -7);
  const explicitlyFresh =
    !!count || /最新|重新查|本期|当前/.test(q) || (!dates.length && relative);
  const follow =
    prior &&
    !explicitlyFresh &&
    (!cutoffDate ||
      (cutoffDate <= prior.cutoffDate &&
        cutoffDate >= shiftDate(prior.cutoffDate, -7 * (prior.count - 1))))
      ? prior
      : undefined;
  if (!count && !cutoffDate && !follow) return clarify;
  let view: WeekContext["view"] =
    follow?.view === "drop" ? "trend" : (follow?.view ?? "trend");
  if (drop) view = "drop";
  else if (missing) view = "missing";
  else if (logs) view = "logs";
  else if (filled) view = "filled";
  else if (asksRate(q) || count) view = "trend";
  else if (/日志/.test(q)) view = "logs";
  else if (!choice && hint && hint !== "boundary") view = hint;
  return {
    type: "weeks",
    count: count ?? follow?.count ?? 1,
    cutoffDate: follow?.cutoffDate ?? cutoffDate,
    prior: follow,
    view,
    selected: follow && cutoffDate ? [cutoffDate] : follow?.selected,
    choice: choice ? Number(choice) : undefined,
  };
}
