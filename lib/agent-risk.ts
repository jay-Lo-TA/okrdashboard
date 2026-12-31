import {
  managementRequest,
  drafting,
  asksSelf,
  unsupportedRiskFilter,
} from "./chat-intent";
import { mixed, notice } from "./chat-access";
import { readPublishedChatPolicy, type ChatCategories } from "./chat-policy";
import { z } from "zod";
import {
  authorizeAgent,
  queryAgentProgress,
  queryAgentRelations,
  queryAgentWeeks,
  verifyAgentSources,
  type AgentReader,
  type AgentReference,
} from "./agent-evidence";
import { rankAgentProgress } from "./agent-model";
import {
  agentRoute,
  currentProgress,
  quickRate,
  requestedDepth,
  restrictedProgress,
  runAgent,
  type AgentIdentity,
  type AgentOptions,
  type AgentStep,
} from "./agent-runtime";
import { asksRate, beijing } from "./chat-period";
import { source } from "./chat-weeks";
import type { ChatSource } from "./conversations";

type Weeks = Awaited<ReturnType<typeof queryAgentWeeks>>;
type Relations = Awaited<ReturnType<typeof queryAgentRelations>>;
type Progress = Awaited<ReturnType<typeof queryAgentProgress>>;
export type RiskContext = {
  depth: "quick" | "deep";
  selection: "published" | "calendar";
  objective?: string;
  krId?: string;
  draft: boolean;
  progress: boolean;
  publishedOnly?: boolean;
  clarify?: boolean;
  refs: AgentReference[];
  gaps?: Weeks["gaps"];
};
export type RiskDisplay = {
  depth: RiskContext["depth"];
  summary: string;
  steps: AgentStep[];
  drafts: { krId: string; owner: string; text: string }[];
  previews: {
    reportId: string;
    krId: string;
    logId: string;
    title: string;
    businessMs: number;
    syncedAt: string;
  }[];
};

// Keep arbitrary follow-ups in the protected conversation local, including
// messages that consist entirely of quoted text or follow a failed attempt.
export function riskPlan(
  identity: AgentIdentity,
  question: string,
  prior?: RiskContext,
): RiskContext | undefined {
  const q = question.normalize("NFKC").replace(/\s/g, "");
  if (quickRate(q) || managementRequest(question)) return;
  const route = agentRoute(identity, question);
  if (!prior && route.mode !== "risk") return;
  const depth = requestedDepth(q);
  const follow =
    route.mode === "risk" ||
    depth ||
    /风险|预警|阻塞|延期|依赖|交付|进度|进展|跟进|文案|话术|影响|筛选|只看|仅看|负责人呢|核实|优先|排序|解释|为什么|怎么办|原因|证据|来源|原文|继续|刚才|这些|上述|改成|语气|已发布|KR[\w-]/i.test(
      q,
    );
  if (
    prior &&
    ((route.mode !== "risk" && drafting(q)) ||
      !follow ||
      asksRate(q) ||
      /未填|没(?:有)?填|负责哪些/.test(q))
  )
    return { ...prior, clarify: true };
  const publishedOnly =
    /(?:只看|仅看|只用|仅用)(?:已经|已)(?:正式)?发布/.test(q) ||
    (!!prior?.publishedOnly &&
      !/(?:重新结合|加上|也看|恢复|重新开启).*(?:进度|进展|预警|未发布)/.test(
        q,
      ));
  const all = /取消筛选|所有目标|全部目标|不限目标/.test(q);
  const objective = q.match(
    /(?:影响|只看|仅看|筛选|限定|关联|支撑)(?:到|了|的)?目标[「“]?([^的，。？、,?!」”]+)/,
  )?.[1];
  const krId = q.match(/(?:只看|仅看|筛选|限定)?KR[：:]?([\w-]+)/i)?.[1];
  return {
    depth: depth ?? prior?.depth ?? route.depth,
    selection:
      prior?.selection ??
      (/已发布|周报/.test(q)
        ? "published"
        : /[两二2]个?(?:统计)?(?:周|星期)|上周.*本周|本周.*上周/.test(q)
          ? "calendar"
          : "published"),
    objective: all ? undefined : (objective ?? prior?.objective),
    krId: all ? undefined : (krId ?? prior?.krId),
    draft:
      !/(?:不需要|不要|不用|无需).*(?:跟进|文案)/.test(q) &&
      (!!prior?.draft ||
        /文案|话术|拟|写.*(?:跟进|消息|提醒|通知|邮件)|怎么问/.test(q)),
    publishedOnly,
    progress:
      !publishedOnly &&
      (!!prior?.progress ||
        restrictedProgress.test(q) ||
        currentProgress.test(q) ||
        /本周|这周|这个星期|初步|预警/.test(q)),
    refs: prior?.refs ?? [],
    gaps: prior?.gaps,
  };
}

function state(body: string) {
  // Collapse only an explicit negation of resolution, never a negation of
  // the blocker itself or a separate issue mentioned elsewhere in the log.
  const text = body
    .replace(/\s/g, "")
    .replace(
      /(?:阻塞|受阻|阻碍|卡住|阻断)(?:问题)?[，,]?(?:仍然?|尚|还|依然|暂时?)?(?:未|没有|没)(?:能|完全|得到)?(?:解除|恢复|解决)|(?:未|没有|没)(?:能|完全)?(?:解除|解决)阻塞/g,
      "阻塞",
    );
  if (
    /未|没|不|无|非|是否|可能|假如|如果|[?？]|待确认|阻塞风险|预计|有望/.test(
      text,
    )
  )
    return;
  const signals = text.match(
    /(?:阻塞|阻碍|受阻)(?:问题)?已?(?:解除|解决|恢复)|已(?:解除|解决)阻塞|已恢复|正常|顺利|阻塞|受阻|卡住|阻断/g,
  );
  if (signals?.length !== 1) return;
  if (/解除|解决|恢复/.test(signals[0])) return "released";
  if (/正常|顺利/.test(signals[0])) return "clear";
  return "blocked";
}
function dependency(body: string) {
  const date = String.raw`(\d{4})[年/-](\d{1,2})[月/-](\d{1,2})(?!\d)`;
  function extract(label: string) {
    const matches = [
      ...body.matchAll(
        new RegExp(label + "[^\\d，。；,;\\n]{0,10}" + date, "g"),
      ),
    ];
    if (
      matches.length !== 1 ||
      /未知|待定|取消|假如|如果|是否|[?？]/.test(body)
    )
      return;
    const [, year, month, day] = matches[0];
    return z.iso
      .date()
      .safeParse([year, month.padStart(2, "0"), day.padStart(2, "0")].join("-"))
      .data;
  }
  const need = extract("(?<!非)(?:必要依赖|必需依赖|前置条件|前置依赖)");
  const due = extract("(?:交付日|交付时间|交付截止|计划交付)");
  if (need && due && need > due)
    return `必要依赖 ${need} 晚于交付日 ${due}，存在潜在冲突，待确认依赖承诺和交付安排`;
}

export function riskFinding(
  before: string[],
  after: string[],
  comparable: boolean,
) {
  const unique = (logs: string[]) => {
    const states = new Set(logs.filter((s) => s.trim()).map(state));
    return states.size === 1 ? [...states][0] : undefined;
  };
  const a = unique(before),
    b = unique(after);
  let change = comparable ? "变化未知" : "不可比";
  if (comparable && b === "blocked" && a)
    change = a === "blocked" ? "持续阻塞" : "新增阻塞";
  if (comparable && a === "blocked" && b === "released") change = "阻塞已解除";
  const conflict = after.map(dependency).find(Boolean);
  return [change, conflict ?? "是否延期及原因未知，待确认交付时间"].join("，");
}

function describe(
  plan: RiskContext,
  weeks: Weeks,
  relations: Relations,
  progress: Progress,
) {
  const { reports, comparable, gaps } = weeks;
  const deep = plan.depth === "deep";
  const sources: ChatSource[] = [];
  const drafts: RiskDisplay["drafts"] = [];
  const previews: RiskDisplay["previews"] = [];
  const lines = ["已发布周报 · 北京时间，统计周含开始、不含截止"];
  for (const { week } of reports)
    lines.push(
      `${beijing(week.start)} 至 ${beijing(week.end)}，版本 ${week.reportId}，发布于 ${beijing(week.publishedAt)}`,
    );
  if (!comparable) {
    const reason = gaps.length
      ? "缺期 " + gaps.map((g) => g.cutoffDate).join("、")
      : reports.length < 2
        ? "可核对的已发布周报不足两期"
        : "统计规则切换或过渡期";
    lines.push(reason + "，不可比，不计算跨周变化。");
  }
  const graph = new Map(relations.map((r) => [r.kr.id, r]));
  if (relations.length)
    lines.push(
      `当前关系图同步于 ${beijing(String(relations[0].syncedAt))}，用于解释历史影响。`,
    );
  const nodes = new Map(
    reports.flatMap((r) =>
      [...r.missing, ...r.entries.map((e) => e.node)].map(
        (n) => [n.id, n] as const,
      ),
    ),
  );
  const logs = reports.map(
    (r) =>
      new Map(
        r.entries.map((e) => [e.node.id, e.logs.filter((l) => l.body.trim())]),
      ),
  );
  for (const [id, node] of nodes) {
    const relation = graph.get(id);
    const owner = (relation?.kr.owner ?? node.owner).trim() || "待确认";
    const known = logs.map((byId) => byId.get(id) ?? []);
    const bodies = known.map((items) => items.map((l) => l.body));
    const finding = riskFinding(
      bodies.at(-2) ?? [],
      bodies.at(-1) ?? [],
      comparable,
    );
    const change = deep ? finding : finding.split("，")[0];
    const targets = relation?.objectives.map((o) => o.title).join("、");
    const impact = deep ? " · 可能影响 " + (targets || "目标待确认") : "";
    lines.push(`${node.title} · 判断 ${change}${impact} · 负责人 ${owner}`);
    known.forEach((items, i) => {
      const { week } = reports[i];
      if (!items.length)
        lines.push(week.cutoffDate + " 无可核对正文，资料不足。");
      for (const log of items) {
        if (deep)
          lines.push(
            `事实 ${week.cutoffDate} 截止 · ${log.date} ${JSON.stringify(log.body)}` +
              (log.reportedProgress === undefined
                ? ""
                : " · 自报 " + log.reportedProgress + "%"),
          );
        sources.push({
          ...source(week, {}, "logs", id, log.recordId, node.title),
          section: "weekly",
          ...(log.createdAt
            ? { createdAt: log.createdAt }
            : log.filledAt
              ? {
                  filledAt: log.filledAt,
                  filledAtPrecision: log.filledAtPrecision,
                }
              : {}),
        });
      }
    });
    if (relation)
      sources.push({
        type: "graph",
        title: relation.kr.title,
        versionId: relation.source.snapshotId,
        syncedAt: String(relation.syncedAt),
        target: { type: "node", id },
      });
    if (plan.draft) {
      const ask = finding.includes("潜在冲突")
        ? "请核实必要依赖能否在交付日前到位。"
        : finding.startsWith("阻塞已解除")
          ? "请确认阻塞解除后交付计划是否有变化。"
          : finding.includes("阻塞")
            ? "请确认当前阻塞、需要的支持和预计恢复时间。"
            : "请补充当前进展和预计交付时间。";
      drafts.push({
        krId: id,
        owner,
        text: owner + "，关于「" + node.title + "」，" + ask,
      });
    }
  }
  if (!nodes.size) lines.push("该范围暂无可核对的 KR，请核对筛选条件。");
  if (deep && plan.progress) {
    lines.push("初步预警 · 本周未发布，不改变已发布结论");
    if (!progress.length)
      lines.push("当前账号暂无可核对的本周进度，本周风险暂无法判断。");
    for (const { kr, log, source, businessMs, syncedAt } of progress) {
      previews.push({
        reportId: source.reportId,
        krId: kr.id,
        logId: log.recordId,
        title: kr.title,
        businessMs,
        syncedAt: String(syncedAt),
      });
      const status = state(log.body);
      const hint =
        status === "blocked"
          ? "原文提及阻塞，待核实"
          : status === "released"
            ? "原文提及恢复，待核实"
            : "交付风险待确认";
      const value =
        log.reportedProgress === undefined
          ? ""
          : ` · 自报 ${log.reportedProgress}%`;
      lines.push(
        `${kr.title} · 业务时间 ${beijing(new Date(businessMs).toISOString())}${value} · 判断 ${dependency(log.body) ?? hint}`,
      );
    }
  }
  if (drafts.length)
    lines.push("跟进文案 · 未发送", ...drafts.map((d) => d.text));
  const dates = reports.map((r) => r.week.cutoffDate).join("、");
  const summary =
    `${reports.length} 期已发布周报，${nodes.size} 个 KR${comparable ? "" : "，不可比"}` +
    (dates ? " · 截止日 " + dates : "");
  return { content: lines.join("\n"), sources, summary, drafts, previews };
}

export async function analyzeRisk(
  input: AgentReader,
  question: string,
  options: Pick<
    AgentOptions,
    "signal" | "onStep" | "timeoutMs" | "isCurrent"
  > & {
    now?: Date;
    categories?: ChatCategories;
    context?: RiskContext;
    onScope?: (scope: RiskContext) => void;
  } = {},
) {
  // Strip only the grant so runAgent can reject mixed identities.
  const reader = { ...input };
  let identity: AgentIdentity;
  if (reader.kind === "job") {
    const { sourceKey, ...job } = reader;
    identity = job;
  } else {
    const { token, ...home } = reader;
    identity = home;
  }
  const { now } = options;
  const steps: AgentStep[] = [];
  return runAgent(
    {
      identity,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      isCurrent: options.isCurrent,
      allowed: [
        "plan",
        "published",
        "relations",
        "progress",
        "analysis",
        "verify",
      ],
      reauthorize: (_, signal) => authorizeAgent(reader, signal),
      onStep(event) {
        steps[event.index - 1] = event;
        options.onStep?.(event);
      },
    },
    async ({ step }) => {
      const categories =
        reader.kind === "home"
          ? (options.categories ?? (await readPublishedChatPolicy()).categories)
          : undefined;
      const closed = categories ? mixed.filter((c) => !categories[c]) : [];
      const previewClosed = categories?.progress === false;
      const planned = await step("plan", async ({ signal }) => {
        const context =
          (reader.kind === "home" && options.context) ||
          riskPlan(identity, question);
        if (!context) throw Error();
        const blockedPreview =
          previewClosed && context.refs.some((r) => r.type === "progress");
        const message = context.clarify
          ? "此会话仅用于跟进跨周风险。请新建对话查询其他问题。"
          : asksSelf(question.replace(/\s/g, ""))
            ? "当前账号未绑定负责人，请明确要查询的业务范围。"
            : unsupportedRiskFilter(question)
              ? "请按目标或 KR 指定要核对的风险范围。"
              : closed.length
                ? notice(closed)
                : blockedPreview
                  ? notice(["progress"])
                  : undefined;
        if (
          !message &&
          context.refs.length &&
          !(await verifyAgentSources(reader, context.refs, now, signal))
        )
          throw Error();
        return { context, message };
      });
      if (!planned.ok) throw Error();
      const { context, message } = planned.value;
      if (message) {
        const content = message;
        return {
          content,
          sources: [],
          agent: {
            depth: context.depth,
            summary: content,
            steps,
            drafts: [],
            previews: [],
          },
        };
      }
      const pins = context.refs.filter((r) => r.type === "week");
      const published = await step("published", ({ signal }) =>
        queryAgentWeeks(
          reader,
          pins.length ? pins : context.selection,
          now,
          signal,
        ),
      );
      if (!published.ok) throw Error();
      const weeks = published.value;
      if (context.gaps) weeks.gaps = context.gaps;
      const scope = { ...context, gaps: weeks.gaps, refs: [...context.refs] };
      // Even a shorter follow-up can quote previously visible private facts.
      // Keep the inherited grants and pin reads before a possible interruption.
      if (!pins.length) scope.refs.push(...weeks.reports.map((r) => r.source));
      options.onScope?.(scope);
      const ids = weeks.reports
        .flatMap((r) => [
          ...r.entries.map((e) => e.node.id),
          ...r.missing.map((n) => n.id),
        ])
        .filter((id) => !context.krId || id === context.krId);
      const deep = context.depth === "deep";
      let relations: Relations = [];
      if (ids.length && (deep || context.objective)) {
        const graph = await step("relations", ({ signal }) =>
          queryAgentRelations(reader, ids, now, signal),
        );
        if (graph.ok) relations = graph.value;
      }
      if (context.objective) {
        const target = context.objective;
        relations = relations.filter((r) =>
          r.objectives.some(
            (o) =>
              o.id === target ||
              o.title.replace(/\s/g, "") === "目标" + target ||
              o.title === target,
          ),
        );
      }
      const selected = new Set(
        context.objective ? relations.map((r) => r.kr.id) : ids,
      );
      for (const report of weeks.reports) {
        report.entries = report.entries.filter((e) => selected.has(e.node.id));
        report.missing = report.missing.filter((n) => selected.has(n.id));
      }
      let progress: Progress = [];
      if (
        !previewClosed &&
        deep &&
        context.progress &&
        reader.kind === "home" &&
        selected.size
      ) {
        const updates = await step("progress", ({ signal }) =>
          queryAgentProgress(reader, now, signal),
        );
        if (updates.ok)
          progress = updates.value.filter((p) => selected.has(p.kr.id));
      }
      const seen = new Set(scope.refs.map((r) => r.stamp));
      for (const { source } of [...relations, ...progress])
        if (!seen.has(source.stamp)) scope.refs.push(source);
      const analysis = await step("analysis", async (ctx) => {
        if (progress.length > 1 && /排序|优先级|优先核实/.test(question)) {
          const order = await rankAgentProgress(
            reader,
            progress.map((p) => p.source),
            { ...ctx, now },
          );
          if (order) progress = order.map((i) => progress[i]);
        }
        const result = describe(
          previewClosed ? { ...context, progress: false } : context,
          weeks,
          relations,
          progress,
        );
        if (previewClosed && context.progress)
          result.content += "\n" + notice(["progress"]);
        return result;
      });
      if (!analysis.ok) throw Error();
      if (scope.refs.length) {
        const verified = await step("verify", async ({ signal }) => {
          if (!(await verifyAgentSources(reader, scope.refs, now, signal)))
            throw Error();
        });
        if (!verified.ok) throw Error();
      }
      const { content, sources, ...display } = analysis.value;
      const failed = steps
        .filter((s) => s.status === "failed")
        .map((s) => s.summary);
      if (failed.length) display.summary += "，" + failed.join("、");
      return {
        content: [content, ...failed].join("\n"),
        sources,
        agent: { depth: context.depth, steps, ...display },
      };
    },
  );
}
