import type { BusinessClient } from "./query-db";
import { z } from "zod";
import { weekRule } from "../public/report-format.js";
import { readCurrentGraph } from "./chat-data";
import {
  weeklyFollow,
  asksDetails,
  weeklyKrProgress,
  type KrOverview,
} from "./chat-intent";
import { asksRate, beijing, datesIn, weekCount } from "./chat-period";
import { answerPeriodDetails } from "./chat-week-details";
import { pin, source, type WeekAnswer } from "./chat-weeks";
import type { ChatSource, WeekContext } from "./conversations";
import { businessQueries } from "./query-db";
import type { WeekPeriod } from "./week-calendar";
import { memberCalendar } from "./week-history";
import { queryWeekGroups, queryWeekRange, queryWeekSource } from "./week-query";

type Query = Parameters<typeof queryWeekRange>[1];
type Week = Awaited<ReturnType<typeof queryWeekRange>>["weeks"][number];
type Hint = {
  kind?: string;
  view?: WeekContext["view"] | "boundary";
  owner?: string;
  dept?: string;
  node?: string;
};
type Details = NonNullable<WeekContext["details"]>;

const bounds = (p: Omit<WeekPeriod, "sourceKey">) =>
  `${beijing(p.start).slice(0, 16)}（含）至 ${beijing(p.end).slice(0, 16)}（不含） · ${weekRule(p)}`;

// Keep every displayed item within the ten sources used for follow-up questions.
const overviewLimit = 10;
function shownCount(total: number) {
  return (
    `共 ${total} 个 KR` +
    (total > overviewLimit ? `，展示前 ${overviewLimit} 个` : "")
  );
}

export async function answerKrOverview(request: KrOverview, now: Date) {
  return businessQueries.read(async (db) => {
    const sources: ChatSource[] = [];
    const lines: string[] = [];
    let weekContext: WeekContext | undefined;
    const finish = (kind: WeekAnswer["kind"], note?: string) => ({
      kind,
      content: [...lines, note].filter(Boolean).join("\n"),
      sources,
      weekContext,
    });
    if (request.kind !== "list") {
      const {
        weeks: [week],
      } = await queryWeekRange(db, { anchor: request.kind }, now);
      if (week) {
        lines.push(`北京时间 ${bounds(week)}。`);
        weekContext = {
          view: "logs",
          details: ["analysis"],
          count: 1,
          firstCutoff: week.cutoffDate,
          cutoffDate: week.cutoffDate,
          pinned: week.status === "published" ? [pin(week)] : [],
        };
      }
      if (week?.status === "published") {
        if (!week.stats) {
          sources.push({ ...source(week, {}), section: "weekly" });
          return finish("unavailable", "已发布周报数据不足，无法核实进展。");
        }
        const page = await queryWeekSource(db, pin(week), now);
        if (!page) return finish("unavailable", "该期来源已失效，请重新查询。");
        const entries = page.report.data.entries;
        if (!entries.length) {
          sources.push({ ...source(week, {}), section: "weekly" });
          return finish("answer", "该期已发布周报没有可展示进展的 KR。");
        }
        lines.push(
          "已发布周报进展（仅含本版有日志的条目）· " +
            shownCount(entries.length),
        );
        for (const { node, analysis, logs } of entries.slice(
          0,
          overviewLimit,
        )) {
          const summary =
            logs.some((l) => l.body.trim()) && analysis.summary.trim();
          lines.push(`${node.title} · ${summary || "暂无可核实的进展摘要"}`);
          sources.push({
            ...source(week, {}, "logs", node.id, undefined, node.title),
            section: "weekly",
          });
        }
        return finish("answer");
      }
      lines.push(
        (week?.rateLabel ?? "暂无可查询的统计周") +
          "，无法从已发布日志核实该周进展。",
      );
      if (request.kind !== "current") return finish("unavailable");
    }
    const current = await readCurrentGraph(db);
    if (!current)
      return finish("unavailable", "暂无可查看的已同步 OKR 关系图。");
    const { graph, versionId } = current;
    const nodes = Object.values(graph.nodes);
    let krs = nodes.filter((n) => n.type === "k");
    const filter = request.filter;
    if (filter) {
      if (filter.endsWith("部门")) {
        const dept = filter.slice(0, -2);
        krs = krs.filter((n) => n.dept.split("；").includes(dept));
        if (!krs.length)
          return finish("clarify", "没有匹配的 KR，请核对部门名称。");
      } else {
        const name = filter.replace(/下$/, "");
        const goals = nodes.filter(
          (n) => n.type === "o" && n.title.replace(/\s/g, "") === name,
        );
        if (goals.length !== 1)
          return finish("clarify", "请指定一个可核对的目标名称。");
        krs = krs.filter((n) => n.objectiveIds.includes(goals[0].id));
      }
    }
    const syncedAt = graph.snapshot.extractedAt;
    lines.push(
      `当前看板（北京时间 ${beijing(syncedAt).slice(0, 16)} 同步）${filter ?? ""}${shownCount(krs.length)}。`,
    );
    if (request.kind === "current")
      lines.push("以下为看板当前进度，不代表本周新增进展。");
    for (const { id, title, status, progress } of krs.slice(0, overviewLimit)) {
      lines.push(
        [
          title,
          status,
          request.kind === "current" && (progress || "进度未设置"),
        ]
          .filter(Boolean)
          .join(" · "),
      );
      sources.push({
        type: "graph",
        versionId,
        syncedAt,
        title,
        target: { type: "node", id },
      });
    }
    return finish("answer");
  });
}

export async function answerAuthorCount(
  anchor: "current" | "latest",
  now: Date,
) {
  return businessQueries.read(async (db) => {
    const {
      weeks: [week],
    } = await queryWeekRange(db, { anchor }, now);
    const sources: ChatSource[] = [];
    const range = week ? `北京时间 ${bounds(week)}。` : "";
    const unavailable = (reason: string) => ({
      kind: "unavailable" as const,
      content: range + reason + "，暂时无法核实填报人数。",
      sources,
    });
    if (week?.status !== "published") {
      const result = unavailable(week?.rateLabel ?? "没有可查询的统计期");
      // A date report is a separate source, never evidence for an open week.
      const {
        rows: [report],
      } = await db.query(
        `SELECT r.id,p.run->>'start' AS start,p.run->>'end' AS end
         FROM app_state a JOIN published_reports r ON r.id=a.report_id
         JOIN report_pages p ON p.report_id=r.id WHERE a.id=1 AND r.week_version_id IS NULL`,
      );
      if (report) {
        const { id, start, end } = report;
        result.content += `当前可查看的按日报告为 ${start} 至 ${end}。`;
        sources.push({
          type: "report",
          versionId: id,
          period: { start, end },
          target: { type: "summary" },
        });
      } else result.content += "只能统计已发布周报中的进度日志。";
      return result;
    }
    sources.push({ ...source(week, {}), section: "weekly" });
    if (!week.stats?.total) return unavailable(week.rateLabel);
    const {
      rows: [counts],
    } = await db.query(
      "SELECT people,unverified FROM query_api.author_counts WHERE report_id=$1",
      [week.reportId],
    );
    if (!counts) return unavailable("已发布日志的统计依据不完整");
    if (counts.unverified && counts.people === "0")
      return unavailable("日志缺少可核实的填报人身份");
    return {
      kind: "answer" as const,
      content:
        `在当前账号可查看的已发布周报中，已核实 ${counts.people} 人填写了进度日志。` +
        (counts.unverified ? "部分填报人身份无法核实，未计入人数。" : "") +
        `\n${range}按业务日期筛选非空日志，同一填报人只计一次。`,
      sources,
      weekContext: {
        authorCount: true,
        view: "logs" as const,
        count: 1,
        cutoffDate: week.cutoffDate,
        pinned: [pin(week)],
      },
    };
  });
}

function line(w: Week, compare: boolean) {
  const fields = [bounds(w)];
  if (w.status !== "published")
    fields.push(w.rateLabel + "，暂时无法核实完成情况");
  else {
    if (!w.stats)
      fields.push(w.rateLabel, ...new Set(w.gaps.map((g) => g.reason)));
    else if (!w.stats.total) fields.push(w.rateLabel);
    else {
      const { filled, total, missing, logCount } = w.stats;
      fields.push(
        `日志填写率 ${filled}/${total}，${w.rateLabel}，未填 ${missing} 个 KR，${logCount} 条日志`,
      );
    }
    if (w.kind === "correction") fields.push("漏采更正");
    if (w.timing === "delayed" || w.kind === "delayed") fields.push("延迟采集");
    if (w.hasUpdate) fields.push("引用原发布版，本期已有更新");
    if (w.supplementCount || w.unverifiedCount)
      fields.push(
        `全期已确认补填 ${w.supplementCount} 条，待核实 ${w.unverifiedCount} 条，均不计入填写率`,
      );
  }
  if (compare && w.changeReason) fields.push(w.changeReason);
  if (compare && w.change !== null)
    fields.push(
      w.change === 0
        ? "持平"
        : `${w.change > 0 ? "上升" : "下降"} ${Math.abs(w.change).toFixed(1)} 个百分点`,
    );
  return fields.join("，") + "。";
}

function detailsFor(q: string): Details {
  const items: Details = [];
  if (/补填|待核实/.test(q)) items.push("supplements");
  if (/会议重点|例会重点|会议要点/.test(q)) items.push("focus");
  if (/风险|摘要|分析|延期|资源|冲突|校订/.test(q) || weeklyKrProgress(q))
    items.push("analysis");
  if (/证据|冻结|填写依据|填报依据|截止时.*(?:原文|日志)/.test(q))
    items.push("evidence");
  else if (
    /原文|正文|谁填的|完成情况|进展|进度如何|工作情况/.test(q) ||
    (asksRate(q) && asksDetails(q) && !items.length)
  )
    items.push("body");
  return items;
}

// Dates in a weekly range are inclusive Shanghai cutoff dates. A single
// calendar year/month means the corresponding inclusive range of dates.
function requestedDates(q: string, now: Date, prior?: WeekContext) {
  const expanded = q.replace(
    /((?:\d{4}年)?)(\d{1,2}月)(\d{1,2}[日号]?)(?:至|到|~|—|-)(\d{1,2}月)?(\d{1,2}[日号])/,
    (_, year, month, day, endMonth, endDay) =>
      year + month + day + "至" + year + (endMonth || month) + endDay,
  );
  const dates = datesIn(
    expanded,
    beijing(now.toISOString()).slice(0, 10),
    prior,
  );
  if (dates.length) return dates;
  const months = [...q.matchAll(/(\d{4})年(?:(\d{1,2})月)?/g)];
  if (!months.length) return dates;
  const [, firstYear, firstMonth] = months[0];
  const [, lastYear, lastMonth] = months.at(-1)!;
  const month = Number(lastMonth ?? 12);
  const lastDay = new Date(Date.UTC(Number(lastYear), month, 0)).getUTCDate();
  return [
    firstYear + "-" + (firstMonth ?? "1").padStart(2, "0") + "-01",
    lastYear + "-" + (lastMonth ?? "12").padStart(2, "0") + "-" + lastDay,
  ];
}

function describeRange(shown: Week[], segments?: WeekContext["segments"]) {
  const lines: string[] = [];
  if (segments) {
    lines.push(
      `共 ${shown.length} 期，按截止日分段。可追问“第2段”或指定截止日查看明细。`,
    );
    let offset = 0;
    for (const [i, s] of segments.entries()) {
      const batch = shown.slice(offset, offset + s.count);
      offset += s.count;
      const available = batch.filter((w) => w.status === "published");
      lines.push(
        `第 ${i + 1} 段 · ${s.from} 至 ${s.to}，${s.count} 期，已发布 ${available.length} 期，暂无已发布数据 ${batch.length - available.length} 期，数据不足 ${available.filter((w) => !w.stats).length} 期，无应填 ${available.filter((w) => w.stats?.total === 0).length} 期。`,
      );
      for (const w of batch)
        if (
          w === batch[0] ||
          w === batch.at(-1) ||
          !w.stats ||
          w.stats.rate === 0 ||
          w.changeReason ||
          w.transition ||
          (w.status === "published" &&
            (w.supplementCount || w.unverifiedCount || w.hasUpdate))
        )
          lines.push(line(w, true));
    }
  } else for (const w of shown) lines.push(line(w, shown.length > 1));
  return lines;
}

// Resolve names only against the authorized, pinned roster. An open period
// has no roster, so retain the requested name until a closed period is chosen.
async function selectScope(
  db: BusinessClient,
  now: Date,
  context: WeekContext,
  candidates: Extract<Week, { status: "published" }>[],
  input: { q: string; hint: Hint; inherit?: WeekContext; choice?: string },
) {
  const { q, hint, inherit, choice } = input;
  const available = candidates.some((w) => w.stats?.total);
  const only = q.match(
    /(?:只看|仅看|筛选)([^的，。？！?]+?)(?:部门|呢|的|[，。？！?]|$)/,
  )?.[1];
  const named = q.match(
    /负责人(?:是|为|[:：])?([^的，。？！?]+?)(?:的|呢|$)/,
  )?.[1];
  const search = q
    .replace(/(?:查询|帮我查|查看)(?:一下|一查|一看)/g, "查询")
    .match(
      /(?:查询|帮我查|只看|仅看)([\p{Script=Han}·]{2,6}?)的?(?:本周|上周|本期)/u,
    )?.[1];
  const groupPins = candidates.map(pin);
  const departments =
    available && (only || hint.dept || /部门/.test(q))
      ? await queryWeekGroups(db, groupPins, "departments", {}, now)
      : [];
  const matchDept = departments.find(
    ({ dept }) =>
      dept &&
      (dept === only ||
        dept === hint.dept ||
        q.includes(dept + "部门") ||
        q.includes("部门" + dept)),
  )?.dept;
  if (
    available &&
    (hint.dept !== undefined ||
      (/部门/.test(q) &&
        !/所有部门|全部部门|不限部门|空部门|无部门/.test(q))) &&
    !matchDept
  )
    return "没有匹配的当期部门，请核对名称。";
  const rawName = hint.owner ?? named ?? (matchDept ? undefined : search);
  let dept = matchDept ?? inherit?.dept;
  if (/全团队|所有部门|全部部门|不限部门/.test(q)) dept = undefined;
  if (/空部门|无部门/.test(q)) dept = "";
  context.dept = dept;
  const groups = available
    ? await queryWeekGroups(db, groupPins, "owners", { dept }, now)
    : [];
  const mentioned = groups.find((g) => g.name && q.includes(g.name));
  const ownerName =
    rawName && !/谁|哪些|哪位|名单|分别|本人|所有/.test(rawName)
      ? rawName
      : mentioned?.name;
  if (
    available &&
    only &&
    !matchDept &&
    !ownerName &&
    !/^\d{1,4}[年月/-]/.test(only) &&
    !/^(?:[本那这上该]|全团队|第|KR|未填|已填|补填|原文|日志|分析|空部门|无部门)/i.test(
      only,
    )
  )
    return "没有匹配的负责人或部门，请核对名称。";
  if (!/全团队|不限负责人|所有负责人/.test(q)) {
    context.ownerName = ownerName ?? inherit?.ownerName;
    context.owner = ownerName ? undefined : inherit?.owner;
  }
  if (choice && inherit?.ownerChoices) {
    context.owner = inherit.ownerChoices[Number(choice) - 1];
    if (!context.owner) return "请按候选负责人序号选择。";
  }
  if (context.ownerName && !context.owner && available) {
    const name = context.ownerName;
    const matches = [
      ...new Set(
        groups
          .filter((g) => [g.name, g.personId, g.owner].includes(name))
          .map((g) => g.owner),
      ),
    ].sort();
    if (!matches.length) return "没有匹配的当期负责人，请核对姓名。";
    if (matches.length > 1) {
      context.ownerChoices = matches;
      return (
        "有多个同名负责人，请回复序号选择。\n" +
        matches
          .map((key, i) => `${i + 1}. ${name}（${key.slice(7)}）`)
          .join("\n")
      );
    }
    context.owner = matches[0];
  }
}

export async function answerCalendarWeeks(
  question: string,
  now: Date,
  prior?: WeekContext,
  hint: Hint = {},
  limits = { people: true, details: true },
): Promise<WeekAnswer | undefined> {
  const q = question.replace(/\s/g, "");
  if (
    /自然周|自然日|按日(?!志)|自定义|近[七7]天|过去[七7]天|当前(?:已发布)?报告/.test(
      q,
    )
  )
    return;
  const current = /本(?:个)?(?:周|星期)|这(?:个)?(?:周|星期)/.test(q);
  const latest =
    /上(?:一)?个?(?:周|星期|统计期)|本期|最新(?:的)?(?:一)?期|最近一期|上期/.test(
      q,
    );
  const all = /(?:全部|所有|全部的)历史|历史(?:全部|所有)|历年|所有周报/.test(
    q,
  );
  const number = q.match(
    /(?<![第年月./\d-])(\d+|[一二两三四五六七八九十]+)个?(?:周|星期|统计期|期)/,
  );
  const count =
    number &&
    !(number[1] === "一" && /[这那上下哪新]一(?:周|期|个)|最近一期/.test(q))
      ? weekCount(number[1])
      : undefined;
  const reference = /[那这该当]一?个?(?:周|期|星期)|这几周|上面|刚才/.test(q);
  const choice = q.match(/^第?(\d+)(?:项|个|期)?[。！]?$/)?.[1];
  const segment = q.match(/第(\d+|[一二两三四五六七八九十]+)段/)?.[1];
  const drop =
    /(?:下降|降低|下滑|跌幅|降幅).*(?:最多|最大|最厉害)|最大(?:跌幅|降幅)/.test(
      q,
    );
  const missing = /未(?:填|写|交|报)|没(?:有)?(?:填|写|交|报)|缺报|漏填/.test(
    q,
  );
  const filled = /已(?:经)?(?:填|写|交|报)|(?<!补)填(?:写|报)?了|提交了/.test(
    q,
  );
  const details = detailsFor(q);
  const boundary =
    /算哪|计入哪|归哪|属于哪|为什么没算|归期|算不算|怎么算|如何计算|是否计入/.test(
      q,
    );
  const dates = requestedDates(q, now, prior);
  const rate = asksRate(q);
  const manage =
    /(?:^|请|帮我|直接|立刻|马上|自动|立即|重新|手动|然后|并且)(?:发布|撤回|补采|执行|重试|启用|停用|编辑|修改|同步|更新|生成|复核|确认补填|设置|设为)(?!时间|日期|了|记录|后|前|的|情况)/.test(
      q,
    );
  const explicit =
    current ||
    latest ||
    all ||
    count !== undefined ||
    /周报|周日志|每周|逐周|按周|统计期|统计周|周趋势/.test(q);
  if (
    !explicit &&
    !drop &&
    !reference &&
    !segment &&
    !rate &&
    !(
      dates.length &&
      (missing || filled || details.length || /截止|日志/.test(q))
    ) &&
    !(boundary && /周|星期|截止|创建/.test(q)) &&
    !(
      prior &&
      (choice ||
        missing ||
        filled ||
        details.length ||
        /只看|仅看|部门|负责人|全团队|日志|填报|填写|筛选|变化|重新查/.test(q))
    ) &&
    hint.kind !== "weeks"
  )
    return;
  if (hint.kind === "relations" && /支撑|关系图|路径|上下游/.test(q) && !rate)
    return;

  return businessQueries.read(async (db): Promise<WeekAnswer | undefined> => {
    const calendar = await memberCalendar(db);
    const unavailable = (content: string): WeekAnswer => ({
      kind: "unavailable",
      content,
      sources: [],
    });
    const clarify = (content: string, weekContext = prior): WeekAnswer => ({
      kind: "clarify",
      content,
      sources: [],
      weekContext,
    });
    // A bound Friday schedule also defines an open period before the
    // first configurable rule. Retain its half-open bounds on follow-ups.
    const legacyProgress =
      calendar?.legacyActive &&
      (((current || latest) &&
        /进度|完成情况|进展|工作情况/.test(q) &&
        !rate) ||
        (prior?.firstCutoff && prior.view === "logs"));
    if (!calendar || (!calendar.rules.length && !legacyProgress))
      return prior?.firstCutoff && !explicit
        ? unavailable("原统计期来源已失效，请重新查询。")
        : undefined;
    if (manage)
      return clarify(
        "首页仅支持只读查询有权查看的 OKR 和进度日志，不能执行管理操作。",
      );
    const unclear = () =>
      clarify("请指定统计期，例如本周、上周、近四周，或起止截止日期。");
    if (
      /去年|今年|明年|上个月|本月/.test(q) ||
      (!dates.length && /\d+月/.test(q)) ||
      dates.length > 2 ||
      dates.some(
        (d) => d < "0002-01-01" || !z.iso.date().safeParse(d).success,
      ) ||
      (dates.length === 2 && dates[0] > dates[1]) ||
      (count !== undefined &&
        (!Number.isInteger(count) || count < 1 || count > 2147483647))
    )
      return unclear();
    const date = dates.length === 1 ? dates[0] : undefined;
    if (boundary && !drop && !count) {
      const anchor =
        date ??
        (reference || (!current && !latest)
          ? (prior?.selected?.[0] ?? prior?.cutoffDate)
          : undefined);
      const slot = anchor
        ? calendar.byCutoff(anchor)
        : latest
          ? calendar.latestClosed(now)
          : calendar.at(now);
      if (!slot) return unclear();
      const method = slot.ruleNumber
        ? "按飞书日志创建时间归期，空白正文也计入填写。"
        : "按首次有效填写时间归期，要求正文非空。";
      const next = calendar.next(slot);
      return {
        kind: "answer",
        content:
          `北京时间 ${bounds(slot)}。${method}已填与应填均按 KR 去重。恰好在截止点的记录归下一期。` +
          (next ? "下一期为 " + bounds(next) + "。" : ""),
        sources: [],
        weekContext: prior,
      };
    }
    if (/未来|今后|接下来|往后|将来|下(?:一)?个?(?:周|星期|期)/.test(q))
      return unavailable("该期尚未截止，暂无可查询的已发布数据。");
    if (date && !calendar.byCutoff(date))
      return clarify(date + " 不是统计期截止日，请核对截止日期。");
    if (date && Date.parse(calendar.byCutoff(date)!.start) > +now)
      return unavailable(date + " 截止的统计期尚未开始。");
    const refresh = /最新|重新查/.test(q);
    const fresh =
      (current && !date) || latest || !!count || all || dates.length === 2;
    const inside =
      !date ||
      (prior &&
        date <= prior.cutoffDate &&
        date >=
          (prior.firstCutoff ??
            calendar.axis(calendar.byCutoff(prior.cutoffDate), prior.count)[0]
              ?.cutoffDate));
    const follow = !fresh && prior && inside ? prior : undefined;
    const inherit =
      follow ??
      (weeklyFollow(q) || /^[那再]|[他她它]的|呢[?？。]?$/.test(q)
        ? prior
        : undefined);
    let selected = date ? [date] : follow?.selected;
    let range: Query;
    if (segment) {
      const part = prior?.segments?.[weekCount(segment) - 1];
      if (!part) return clarify("请按上次回答中的分段序号选择。");
      range = { from: part.from, to: part.to };
      selected = undefined;
    } else if (follow)
      range = { count: follow.count, cutoffDate: follow.cutoffDate };
    else if (dates.length === 2) range = { from: dates[0], to: dates[1] };
    else if (all) range = { anchor: "all" };
    else if (date) range = { cutoffDate: date, count: count ?? 1 };
    else if (current) range = { anchor: "current", count: latest ? 2 : 1 };
    else if (
      count ||
      latest ||
      explicit ||
      (rate && !reference && !/最近|过去|近期|几周/.test(q))
    )
      range = { anchor: "latest", count: count ?? 1 };
    else return unclear();
    if (count || drop) selected = undefined;
    if (choice && !follow?.ownerChoices) {
      const chosen = selected?.[Number(choice) - 1];
      if (!chosen) return clarify("请按候选期的序号选择。");
      selected = [chosen];
    }

    let view: WeekContext["view"] = "trend";
    if (drop) view = "drop";
    else if (missing) view = "missing";
    else if (filled) view = "filled";
    else if (details.length) view = "logs";
    else if (!(
      rate ||
      count ||
      all ||
      segment ||
      dates.length === 2 ||
      /变化|趋势/.test(q)
    )) {
      if (/原文|日志|周报|进度|完成|只看KR|仅看KR/i.test(q)) view = "logs";
      else if (inherit && inherit.view !== "drop") view = inherit.view;
      else if (hint.view && hint.view !== "boundary") view = hint.view;
    }
    const copied = (s?: string) => (s && question.includes(s) ? s : undefined);
    if (follow && !calendar.byCutoff(follow.cutoffDate))
      return unavailable("原统计期来源已失效，请重新查询。");
    let result = await queryWeekRange(
      db,
      range,
      now,
      refresh ? undefined : follow?.pinned,
    );
    if (!result.weeks.length)
      return unavailable("该范围内暂无已截止的统计期。");
    const published = result.weeks.filter((w) => w.status === "published");
    // A segment narrows normal follow-ups. Keep the original references for
    // an explicit switch to another segment, including missing publications.
    const history = !refresh && follow?.segments ? follow : undefined;
    const context: WeekContext = {
      firstCutoff: result.weeks[0].cutoffDate,
      cutoffDate: result.weeks.at(-1)!.cutoffDate,
      count: result.weeks.length,
      pinned: history?.pinned ?? published.map(pin),
      segments:
        result.segments.length > 1 ? result.segments : history?.segments,
      view,
      selected,
      details: details.length
        ? details
        : view === "logs"
          ? (inherit?.details ?? ["body"])
          : undefined,
    };
    if (current && latest && view === "logs") context.view = view = "trend";
    const candidates = published.filter(
      (w) => !selected?.length || selected.includes(w.cutoffDate),
    );
    const issue = limits.people
      ? await selectScope(db, now, context, candidates, {
          q,
          inherit,
          choice,
          hint: { owner: copied(hint.owner), dept: copied(hint.dept) },
        })
      : undefined;
    if (issue) return clarify(issue, context);
    const { owner, dept } = context;
    if (context.owner || dept !== undefined)
      result = await queryWeekRange(
        db,
        { ...range, dept, owner: context.owner },
        now,
        context.pinned,
      );
    const filter = { owner, dept };
    const shown = result.weeks.filter(
      (w) => !selected?.length || selected.includes(w.cutoffDate),
    );
    const lines = [
      [
        dept !== undefined && "部门 " + (dept || "未设置"),
        context.ownerName && "负责人 " + context.ownerName,
        "北京时间",
      ]
        .filter(Boolean)
        .join(" · "),
    ];
    if (shown.some((w) => w.ruleNumber === 0))
      lines.push("旧版规则以首次有效填写时间为准。");
    const reply: WeekAnswer = {
      kind: "answer",
      content: "",
      sources: [],
      weekContext: context,
    };
    const finish = () => ({ ...reply, content: lines.join("\n") });
    if (!shown.some((w) => w.status === "published"))
      reply.kind = "unavailable";
    if (view === "drop") {
      context.selected = result.largestDrops;
      if (result.weeks.some((w) => w.changeReason))
        lines.push("口径或周期长度不同，不可直接比较。");
      if (context.selected.length) {
        lines.push(
          context.selected.length > 1
            ? "以下各期并列下降最多，请按序号选择。"
            : "相邻可比期中下降最多的是以下一期。",
        );
        for (const [i, day] of context.selected.entries()) {
          const at = result.weeks.findIndex((w) => w.cutoffDate === day);
          lines.push(`${i + 1}. ${line(result.weeks[at], true)}`);
          for (const w of result.weeks.slice(at - 1, at + 1))
            if (w.status === "published") reply.sources.push(source(w, filter));
        }
        return finish();
      }
      lines.push(
        result.weeks.some((w) => w.change !== null)
          ? "相邻可比期均未下降。"
          : "没有可比的相邻两期，无法计算降幅。",
      );
    }
    if (
      !limits.details ||
      view === "trend" ||
      view === "drop" ||
      reply.kind === "unavailable"
    ) {
      lines.push(
        ...describeRange(
          shown,
          selected?.length || result.segments.length < 2
            ? undefined
            : result.segments,
        ),
      );
      for (const w of shown)
        if (w.status === "published") reply.sources.push(source(w, filter));
      return finish();
    }
    if (shown.length !== 1) {
      context.selected = shown.map((w) => w.cutoffDate);
      return clarify(
        "请按截止日或序号选择要核对的一期。\n" +
          shown.map((w, i) => `${i + 1}. ${w.cutoffDate}`).join("\n"),
        context,
      );
    }
    const w = shown[0];
    lines.push(line(w, false));
    if (w.status === "published") {
      const node =
        copied(hint.node) ??
        (/这个|该项|它的|这条/.test(q) ? inherit?.krId : undefined);
      const detailIssue = await answerPeriodDetails(
        db,
        now,
        question,
        w,
        context,
        node,
        lines,
        reply.sources,
      );
      if (detailIssue) return clarify(detailIssue, context);
    }
    return finish();
  });
}
