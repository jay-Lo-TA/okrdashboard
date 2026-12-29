import type { BusinessClient } from "./query-db";
import type { WeekContext, WeekSource } from "./conversations";
import { beijing, type chatPeriod } from "./chat-period";
import { businessQueries } from "./query-db";
import { focusLabels } from "./meeting-focus";
import type { Due } from "./okr-coverage";
import { readReportPage } from "./report-page";
import { queryWeekDetails, queryWeeks, type WeekReference } from "./week-query";

type Period = Extract<ReturnType<typeof chatPeriod>, { type: "weeks" }>;
type Week = Awaited<ReturnType<typeof queryWeeks>>["weeks"][number];
type Published = Extract<Week, { status: "published" }>;
export type WeekAnswer = {
  kind: "answer" | "clarify" | "unavailable";
  content: string;
  sources: WeekSource[];
  weekContext?: WeekContext;
};
type Filter = { dept?: string; owner?: string };
const noData = "该期暂无可用的已发布数据";
const rule =
  "按北京时间统计，周五 07:00 整归下一期，周末计入。已填/应填按 KR 去重。";
export const pin = ({
  cutoffDate,
  reportId,
  weekVersionId,
}: WeekReference): WeekReference => ({ cutoffDate, reportId, weekVersionId });

export function source(
  w: WeekReference & {
    start: string;
    end: string;
    observedAt: string | null;
    publishedAt: string;
    ruleNumber?: number;
    hasUpdate?: boolean;
  },
  filter: Filter,
  kind: WeekSource["kind"] = "all",
  krId?: string,
  logId?: string,
  title?: string,
): WeekSource {
  return {
    type: "week",
    ...pin(w),
    versionId: w.reportId,
    period: { start: w.start, end: w.end },
    observedAt: w.observedAt,
    publishedAt: w.publishedAt,
    ...(w.ruleNumber !== undefined && {
      ruleNumber: w.ruleNumber,
      hasUpdate: w.hasUpdate,
    }),
    ...(filter.owner && { owner: filter.owner }),
    ...(filter.dept !== undefined && { dept: filter.dept }),
    kind,
    ...(krId && { krId }),
    ...(logId && { logId }),
    ...(title && { title }),
    target:
      kind === "missing"
        ? { type: "missing" }
        : krId
          ? { type: "kr", id: krId }
          : { type: "summary" },
  };
}

function line(w: Week) {
  const range =
    w.start.slice(0, 10) + " 07:00（含）至 " + w.cutoffDate + " 07:00（不含）";
  if (!w.stats) return range + "　" + noData + "。";
  const { total, filled, rate, missing, logCount } = w.stats;
  const value =
    rate === null
      ? "无应填"
      : `${filled}/${total}，${rate.toFixed(1)}%，未填 ${missing} 个 KR，${logCount} 条日志`;
  const change =
    w.change === null
      ? ""
      : w.change === 0
        ? "，持平"
        : `，${w.change > 0 ? "上升" : "下降"} ${Math.abs(w.change).toFixed(1)} 个百分点`;
  const revision =
    w.kind === "correction"
      ? "，经复核的漏采更正"
      : w.kind === "delayed"
        ? "，延迟采集"
        : "";
  return `${range}　${value}${change}。实际抓取完成于 ${beijing(w.observedAt)}${revision}${w.edited ? "，含已发布人工校订" : ""}。`;
}

async function* pages(
  c: BusinessClient,
  w: Published,
  filter: Filter,
  now: Date,
  kind: "owners" | "missing" | "filled" | "all" | "logs",
  krId?: string,
) {
  for (let offset = 0; ; offset += 100) {
    const page = await queryWeekDetails(
      c,
      { ...pin(w), ...filter, kind, krId, limit: 100, offset },
      now,
    );
    if (!page) throw new Error("已发布周版本不可用");
    yield page;
    if (offset + page.limit >= page.total) return;
  }
}

export function ownerLabel(kr: Due) {
  return kr.owners
    .map((o) => o.name + (o.kind === "unknown" ? "（身份未核实）" : ""))
    .join("、");
}

export async function answerWeeks(
  question: string,
  period: Period,
  now: Date,
  hints: { owner?: string; dept?: string; node?: string },
  details = true,
): Promise<WeekAnswer> {
  const q = question.replace(/\s/g, "");
  const { count, cutoffDate, prior, view, choice, boundary } = period;
  let { selected } = period;
  const copy = (name?: string) =>
    name && question.includes(name) ? name : undefined;
  const only = q.match(
    /(?:只看|仅看|筛选)([^的，。？！?]+?)(?:部门|呢|的|[，。？！?]|$)/,
  )?.[1];
  const name =
    copy(hints.owner) ??
    q.match(
      /(?:负责人是|负责人为|负责人[:：]?)([^，。？！?的]+)(?:的|呢|$)/,
    )?.[1];
  const ownerName =
    name && !/谁|哪些|哪位|名单|分别/.test(name) ? name : undefined;
  let dept =
    copy(hints.dept) ??
    (!ownerName && !hints.node && !/负责人/.test(q) ? only : undefined) ??
    prior?.dept;
  let owner = prior?.owner;
  if (/全团队|所有部门|全部部门|不限部门/.test(q)) dept = undefined;
  if (/全团队|不限负责人|所有负责人/.test(q)) owner = undefined;
  if (/空部门|无部门/.test(q)) dept = "";
  if (
    dept !== undefined &&
    (dept.length > 200 || dept === "某" || dept === "部门")
  )
    return {
      kind: "clarify",
      content: "请提供当期的具体部门名称。",
      sources: [],
      weekContext: prior,
    };
  return businessQueries.read(async (c): Promise<WeekAnswer> => {
    // Hold no transaction across a model call. Every page and the D11 text
    // lookup use the same snapshot as the D13 authorization and selection.
    let result = await queryWeeks(
      c,
      { count, cutoffDate, dept, owner },
      now,
      prior?.pinned,
    );
    const published = result.weeks.filter(
      (w): w is Published => w.status === "published",
    );
    const context: WeekContext = {
      count,
      cutoffDate: result.weeks.at(-1)!.cutoffDate,
      pinned: prior?.pinned ?? published.map(pin),
      dept,
      owner,
      view,
      selected,
    };
    const clarify = (content: string): WeekAnswer => ({
      kind: "clarify",
      content,
      sources: [],
      weekContext: context,
    });
    const noRelease = (content: string): WeekAnswer => ({
      kind: "unavailable",
      content,
      sources: [],
      weekContext: context,
    });
    if (boundary && !published.length)
      return { kind: "answer", content: boundary, sources: [] };
    if (prior?.ownerChoices && choice !== undefined) {
      owner = prior.ownerChoices[choice - 1];
      if (!owner) return clarify("请按候选负责人序号选择。");
    } else if (ownerName) {
      const matches = new Map<string, string>();
      for (const w of published) {
        if (selected?.length && !selected.includes(w.cutoffDate)) continue;
        for await (const page of pages(c, w, { dept }, now, "owners")) {
          if (page.kind !== "owners") continue;
          for (const item of page.items)
            if ([item.name, item.owner, item.personId].includes(ownerName))
              matches.set(item.owner, item.name);
        }
      }
      if (!matches.size && published.length)
        return clarify("该范围内没有可核实的匹配负责人，请核对姓名。");
      if (matches.size > 1) {
        context.ownerChoices = [...matches.keys()].sort();
        return clarify(
          "有多个同名负责人，请回复序号选择。\n" +
            context.ownerChoices
              .map((id, i) => `${i + 1}. ${matches.get(id)}（${id.slice(7)}）`)
              .join("\n"),
        );
      }
      owner = matches.keys().next().value;
    }
    if (owner !== context.owner) {
      context.owner = owner;
      result = await queryWeeks(
        c,
        { count, cutoffDate, dept, owner },
        now,
        context.pinned,
      );
    }
    const filter = { owner, dept };
    const header = [
      dept !== undefined ? "部门 " + (dept || "未设置") : "",
      owner
        ? "负责人 " +
          (owner === "unassigned"
            ? "未分配"
            : owner === "unknown"
              ? "身份未核实"
              : owner.slice(7))
        : "",
      rule,
    ]
      .filter(Boolean)
      .join("。");
    const lines = [header];
    const sources: WeekSource[] = [];
    const answer = (): WeekAnswer => ({
      kind: "answer",
      content: lines.join("\n"),
      sources,
      weekContext: context,
    });
    if (choice !== undefined && !prior?.ownerChoices && selected?.length) {
      const date = selected[choice - 1];
      if (!date) return clarify("请按候选期的序号选择。");
      selected = context.selected = [date];
    }
    if (view === "drop") {
      selected = context.selected = result.largestDrops;
      if (!selected.length) {
        if (!published.length)
          return noRelease(header + "\n" + result.weeks.map(line).join("\n"));
        lines.push(
          result.weeks.some((w) => w.change !== null)
            ? "连续可比的各期均未下降。"
            : "没有相邻且均有应填数据的已发布周，无法比较降幅。",
        );
        sources.push(...published.map((w) => source(w, filter)));
        return answer();
      }
      lines.push(
        selected.length > 1
          ? "以下各期并列下降最多，请按截止日或序号选择。"
          : "下降最多的是以下一期。",
      );
    } else if (details && view !== "trend") {
      const candidates = selected?.length
        ? selected
        : result.weeks.map((w) => w.cutoffDate);
      if (candidates.length > 1 && published.length) {
        context.selected = candidates;
        return clarify(
          "请按周五截止日或序号选择要核对的一期。\n" +
            candidates.map((s, i) => `${i + 1}. ${s}`).join("\n"),
        );
      }
    }
    const shown = result.weeks.filter(
      (w) => !selected?.length || selected.includes(w.cutoffDate),
    );
    if (!shown.some((w) => w.stats))
      return noRelease(header + "\n" + shown.map(line).join("\n"));
    for (const [i, w] of shown.entries()) {
      lines.push((view === "drop" ? `${i + 1}. ` : "") + line(w));
      if (
        w.status === "published" &&
        (!details || view === "trend" || view === "drop")
      )
        sources.push(source(w, filter));
    }
    if (!details || view === "drop" || view === "trend") return answer();
    const w = shown[0];
    if (w.status !== "published") return noRelease(noData);
    const rows: (Due & { logIds: string[] })[] = [];
    for await (const page of pages(
      c,
      w,
      filter,
      now,
      view === "logs" ? "all" : view,
    )) {
      if (
        page.kind === "all" ||
        page.kind === "filled" ||
        page.kind === "missing"
      )
        rows.push(...page.items);
    }
    if (view !== "logs") {
      for (const kr of rows) {
        lines.push(
          `${view === "missing" ? "未填" : "已填"} · ${kr.title}，负责人 ${ownerLabel(kr)}，部门 ${kr.dept || "未设置"}`,
        );
        sources.push(source(w, filter, view, kr.id, undefined, kr.title));
      }
      if (!rows.length) {
        lines.push(view === "missing" ? "没有未填的 KR。" : "没有已填的 KR。");
        sources.push(source(w, filter, view));
      }
      return answer();
    }
    const node =
      copy(hints.node) ??
      question.match(/\bKR\s+([a-z\d_-]+)/i)?.[1] ??
      (/这个|该项|它的|这条/.test(q) ? prior?.krId : undefined);
    const tokens: string[] = question.match(/[\w-]+/g) ?? [];
    const matches = rows.filter((k) =>
      node
        ? k.id === node || k.title.includes(node)
        : tokens.includes(k.id) || question.includes(k.title),
    );
    if (matches.length > 1) return clarify("请指定要核对的一个 KR。");
    const krId = (context.krId = matches[0]?.id);
    if (boundary && !krId)
      return { kind: "answer", content: boundary, sources: [] };
    if (node && !krId) return clarify("没有找到匹配的 KR，请核对名称。");
    if (boundary) lines.unshift(boundary);
    const titles = new Map(rows.map((k) => [k.id, k.title]));
    const focus = /会议重点|例会重点/.test(q);
    const analysis = /校订|摘要|分析/.test(q);
    if (focus || analysis) {
      const report = await readReportPage(c, w.reportId, "member");
      if (!report || report.page.weekVersionId !== w.weekVersionId)
        return noRelease(noData);
      const matches = (id: string) => titles.has(id) && (!krId || id === krId);
      if (focus) {
        const onlyFocus = !analysis && !/原文|证据|日志/.test(q);
        const before = lines.length;
        for (const key of ["risks", "resources", "changes"] as const) {
          for (const [i, item] of (
            report.data.meetingFocus?.[key] ?? []
          ).entries()) {
            const ids = item.krIds.filter(matches);
            if (!ids.length) continue;
            const edited = report.page.focus[key][i].edited;
            lines.push(
              `会议重点 · ${focusLabels[key]}（${edited ? "已发布人工校订" : "已发布 AI 分析"}）${JSON.stringify(item.text)}`,
            );
            if (onlyFocus)
              for (const id of ids) {
                const logId = rows
                  .find((r) => r.id === id)
                  ?.logIds.find((log) => item.evidenceIds.includes(log));
                if (logId)
                  sources.push(
                    source(w, filter, "logs", id, logId, titles.get(id)),
                  );
              }
          }
        }
        if (before === lines.length) lines.push("该范围没有已发布的会议重点。");
        if (onlyFocus) {
          if (!sources.length) sources.push(source(w, filter));
          return answer();
        }
      }
      if (analysis)
        for (const { node, analysis } of report.data.entries) {
          if (!matches(node.id)) continue;
          const changes = report.page.items[node.id].changes;
          const { delay, resources, conflict, risk } = analysis.signals;
          const label = (manual: boolean) =>
            manual ? "已发布人工校订" : "已发布 AI 分析";
          lines.push(
            `${node.title} · 摘要（${label(changes.includes("summary"))}）${JSON.stringify(analysis.summary)}`,
            `分析（${label(changes.some((key) => key !== "summary"))}）延期 ${delay}，资源 ${resources}，冲突 ${conflict}，风险 ${risk}。`,
          );
        }
    }
    for await (const page of pages(c, w, filter, now, "logs", krId)) {
      if (page.kind !== "logs") continue;
      for (const log of page.items) {
        const at = beijing(log.filledAt);
        if (boundary && at !== w.start.slice(0, 10) + " 07:00:00") continue;
        const title = log.krIds.map((id) => titles.get(id)).join("、");
        lines.push(
          `${title} · 飞书原文（${at}，${log.author || "填报人未知"}${log.corrected ? "，漏采更正" : ""}）${JSON.stringify(log.body)}`,
        );
        sources.push({
          ...source(
            w,
            filter,
            "logs",
            krId ?? log.krIds[0],
            log.recordId,
            title,
          ),
          filledAt: log.filledAt,
          filledAtPrecision: log.filledAtPrecision,
        });
      }
    }
    if (!sources.length) {
      if (boundary) return { kind: "answer", content: boundary, sources: [] };
      lines.push("该范围没有已填报的日志。");
      sources.push(
        source(
          w,
          filter,
          krId ? "missing" : "logs",
          krId,
          undefined,
          matches[0]?.title,
        ),
      );
    }
    return answer();
  });
}
