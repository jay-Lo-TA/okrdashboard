import {
  drafting,
  managementRequest,
  okrTerm,
  submissionIntent,
} from "./chat-intent";
import { z } from "zod";

const id = z.string().min(1);
const actor = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("home"),
    accountId: id,
    conversationId: id,
  }),
  z.strictObject({ kind: z.literal("job"), taskId: id }),
]);
export type AgentIdentity = Readonly<z.infer<typeof actor>>;

const pinnedScope = z.object({
  objectiveId: id.optional(),
  krId: id.optional(),
  versionIds: z.array(id).max(2).readonly(),
});
export type AgentRoute = {
  depth: "quick" | "deep";
  mode: "legacy" | "risk";
  scope?: z.infer<typeof pinnedScope>;
};

export function quickRate(question: string) {
  return /^(?:请|帮我)?(?:快查|快速查询|查查|查询|查|看下|看看)?本周的?(?:进度日志)?填(?:写|报)率[?。!]?$/.test(
    question.normalize("NFKC").replace(/\s/g, ""),
  );
}

export const restrictedProgress =
  /初步预警|(?:未|还没|没有)(?:正式|对外|公开)?发布|待审|审核中/;

export const currentProgress =
  /(?:本周|这周|这个星期|当前|最新).*(?:进度|进展|更新)|(?:进度|进展|更新).*(?:本周|这周)/;

export function requestedDepth(q: string) {
  if (
    /快查|快速|简单|简要|简短|简洁|精简|简略|只(?:看|给|要)(?:结论|结果|摘要)|不用深入/.test(
      q,
    )
  )
    return "quick";
  if (/深度|深入|详细|仔细|展开|细说|多步/.test(q)) return "deep";
}

// Pinned IDs are local query hints. Tools must recheck visibility and versions.
export function agentRoute(
  identity: AgentIdentity,
  question: string,
  prior?: AgentRoute & { identity: AgentIdentity },
): AgentRoute {
  const q = question.normalize("NFKC").replace(/\s/g, "");
  if (managementRequest(question)) return { mode: "legacy", depth: "quick" };
  const list = submissionIntent(question);
  const depth = requestedDepth(list?.review ?? q);
  if (list && !list.request.unclear)
    return { mode: "legacy", depth: depth ?? "quick" };
  if (
    drafting(q) &&
    (!restrictedProgress.test(q) ||
      (!okrTerm.test(question) &&
        !/预警|待审|审核中|周报|进度|日志|报告|数据|风险/.test(q)))
  )
    return { mode: "legacy", depth: depth ?? "quick" };
  const across =
    /(?<![第十\d])[两二2](?:个?(?:统计)?(?:[期周]|星期)|份(?:已发布的?)?周报|版)/.test(
      q,
    ) ||
    /跨[周期]|[本这][周期].*上一?[周期]|上一?[周期].*[本这][周期]|(?:比|对照|相较|较|相对)(?:起|于)?(?:上一?[期周次]|之前|以前)|环比|上上周|上[期周].*相比/.test(
      q,
    );
  const risk =
    /风险|预警|延期|延误|阻塞|受阻|阻碍|逾期|推迟|卡住|卡点|阻滞|滞后|拖延|依赖|交付|告警|延迟|难点|瓶颈|阻断|跟进|隐患|解除|异常|恢复|进度(?:下滑|落后|放缓|变差)/.test(
      q,
    );
  const follow =
    prior &&
    identity.kind === "home" &&
    prior.identity.kind === "home" &&
    identity.accountId === prior.identity.accountId &&
    identity.conversationId === prior.identity.conversationId &&
    !across &&
    !/[本这上][周期]|[一1][期周]|填(?:写|报)率|\d+月\d+日/.test(q) &&
    (depth ||
      /只看|仅看|跟进|文案|这些|上述|刚才|继续|再说|为什么|影响哪些|负责人呢/.test(
        q,
      ));
  if (follow) {
    const scope = pinnedScope.safeParse(prior.scope);
    return { mode: prior.mode, depth: depth ?? prior.depth, scope: scope.data };
  }
  // Publication and change vocabulary alone also occurs in everyday requests.
  const work =
    okrTerm.test(question) ||
    /目标|进度|进展|填报|日志|周报|预警|报告|项目|(?:查看|查询|预览|分析|审核)(?:未发布的?)?草稿|原文|证据|数据|工作|本期|上期/i.test(
      q,
    );
  if (
    (restrictedProgress.test(q) && (work || risk || across)) ||
    (risk &&
      (across ||
        currentProgress.test(q) ||
        (work &&
          /变化|上升|升高|恶化|加重|新增|缓解|持续|好转|拟.*文案/.test(q))))
  )
    return { mode: "risk", depth: depth ?? "deep" };
  return { mode: "legacy", depth: depth ?? "quick" };
}

const labels = {
  plan: "选择查询范围",
  published: "查询已发布周报",
  progress: "核对本周进度",
  relations: "查询目标关系",
  verify: "复核来源",
  analysis: "分析风险",
};
type ReadTool = keyof typeof labels;
export type AgentStep = {
  index: number;
  tool: ReadTool;
  status: "started" | "completed" | "failed";
  summary: string;
};
export type AgentOptions = {
  identity: AgentIdentity;
  allowed: readonly ReadTool[];
  reauthorize: (
    identity: AgentIdentity,
    signal: AbortSignal,
  ) => Promise<boolean>;
  signal?: AbortSignal;
  isCurrent?: () => boolean;
  timeoutMs?: number;
  maxSteps?: number;
  onStep?: (event: AgentStep) => void;
};
export type ReadContext = {
  identity: AgentIdentity;
  signal: AbortSignal;
  recheck: () => Promise<void>;
};
type Step = <T>(
  tool: ReadTool,
  read: (ctx: ReadContext) => Promise<T>,
) => Promise<{ ok: true; value: T } | { ok: false }>;
type Stop = "denied" | "limit" | "stopped" | "timeout" | "failed";
export type AgentResult<T> =
  | { status: "completed" | "partial"; value: T }
  | { status: Stop; value?: never };

// Only server code supplies readers. A failed read is recoverable, a failed
// authority check invalidates the whole run, including previously read values.
export async function runAgent<T>(
  options: AgentOptions,
  run: (agent: { step: Step }) => Promise<T>,
): Promise<AgentResult<T>> {
  const parsed = actor.safeParse(options.identity);
  if (!parsed.success) return { status: "denied" };
  const identity = Object.freeze(parsed.data);
  const allowed = new Set(options.allowed);
  const limit = Math.min(options.maxSteps ?? 8, 12);
  const timeout = Math.min(options.timeoutMs ?? 60_000, 180_000);
  const deadline = Date.now() + timeout;
  const controller = new AbortController();
  const signal = controller.signal;
  let count = 0,
    busy = false,
    failed = false,
    succeeded = false;
  const stopped = new Promise<AgentResult<T>>((resolve) => {
    signal.addEventListener("abort", () => resolve({ status: signal.reason }), {
      once: true,
    });
  });
  function stop(reason: Stop): never {
    controller.abort(reason);
    throw Error("执行已结束");
  }
  function check() {
    if (signal.aborted || options.isCurrent?.() === false) stop("stopped");
    if (Date.now() >= deadline) stop("timeout");
  }
  async function recheck() {
    check();
    let ok = false;
    try {
      ok = await options.reauthorize(identity, signal);
    } catch {
      stop("denied");
    }
    check();
    if (ok !== true) stop("denied");
  }

  const step: Step = async (tool, read) => {
    check();
    if (!Object.hasOwn(labels, tool) || !allowed.has(tool)) stop("denied");
    if (busy || !(count < limit)) stop("limit");
    busy = true;
    const index = ++count;
    const emit = (status: AgentStep["status"]) => {
      const summary =
        labels[tool] +
        { started: "中", completed: "完成", failed: "失败" }[status];
      options.onStep?.({ index, tool, status, summary });
    };
    try {
      await recheck();
      check();
      emit("started");
      check();
      let value;
      try {
        value = await read({ identity, signal, recheck });
      } catch {
        await recheck();
        check();
        failed = true;
        emit("failed");
        return { ok: false };
      }
      await recheck();
      check();
      if (tool !== "plan") succeeded = true;
      emit("completed");
      return { ok: true, value };
    } finally {
      busy = false;
    }
  };

  async function execute(): Promise<AgentResult<T>> {
    await recheck();
    check();
    const value = await run({ step });
    if (busy) stop("limit");
    await recheck();
    check();
    if (failed && !succeeded) return { status: "failed" };
    return { status: failed ? "partial" : "completed", value };
  }
  const cancel = () =>
    controller.abort(
      options.signal?.reason?.name === "TimeoutError" ? "timeout" : "stopped",
    );
  if (options.signal?.aborted) cancel();
  else options.signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => controller.abort("timeout"), timeout);
  try {
    return await Promise.race([stopped, execute()]);
  } catch {
    return { status: signal.aborted ? signal.reason : "failed" };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", cancel);
    controller.abort("stopped");
  }
}
