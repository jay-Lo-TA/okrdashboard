import { managementRequest } from "./chat-intent";
import { sharedEvidence } from "./chat-shared";
import { BusinessUnavailable } from "./query-db";
import { z } from "zod";
import { analyzeRisk, type RiskDisplay } from "./agent-risk";
import { quickRate } from "./agent-runtime";
import { cookie, currentAccount, getSession, HttpError } from "./auth";
import { quotationScope, currentPreferences, scopeFor } from "./chat-history";
import { answerQuestion, currentSources } from "./chat-answer";
import { blockedQuestion, passwordHelp } from "./chat-input";
import {
  type ChatCategories,
  chatActor,
  readPublishedChatPolicy,
  reviewPublishedQuestion,
} from "./chat-policy";
import {
  acceptQuestion,
  finishAnswer,
  getConversation,
  startQuestion,
} from "./conversations";
import { ModelTimeoutError } from "./model-client";
import { digest } from "./security";

const stopSchema = z.strictObject({
  conversationId: z.uuid(),
  answerId: z.uuid(),
  attempt: z.int().positive(),
});
type Generation = z.infer<typeof stopSchema> & {
  session: string;
  controller: AbortController;
  finished: Promise<void>;
};
const active = new Map<string, Generation>();

async function cancel(generation: Generation) {
  generation.controller.abort();
  await generation.finished;
}

export async function cancelSession(req: Request) {
  const session = digest(cookie(req));
  for (const generation of active.values())
    if (generation.session === session) await cancel(generation);
}

export async function cancelAccountChat(
  accountId: string,
  conversationId?: string,
) {
  const generation = active.get(accountId);
  if (
    generation &&
    (!conversationId || generation.conversationId === conversationId)
  )
    await cancel(generation);
}

export async function stopChat(accountId: string, body: unknown) {
  const ref = stopSchema.parse(body);
  const generation = active.get(accountId);
  if (
    generation &&
    generation.conversationId === ref.conversationId &&
    generation.answerId === ref.answerId &&
    generation.attempt === ref.attempt
  )
    await cancel(generation);
  else if (!(await finishAnswer(accountId, ref, { status: "stopped" })))
    throw new HttpError(404, "没有正在生成的回答");
}

const stopped = { status: "stopped", content: "", sources: [] } as const;
function failure(error: unknown, signal: AbortSignal) {
  const failed = { status: "failed" as const, content: "", sources: [] };
  if (signal.aborted && signal.reason?.name !== "TimeoutError") return stopped;
  if (signal.aborted || error instanceof ModelTimeoutError)
    return { ...failed, code: "timeout", error: "回答超时，请重试。" };
  if (error instanceof BusinessUnavailable)
    return {
      ...failed,
      code: "unavailable",
      error: "业务检索暂不可用，请联系管理员检查只读连接后重试。",
    };
  if (error instanceof HttpError && error.status === 503)
    return {
      ...failed,
      code: "unconfigured",
      error: "尚未配置默认对话模型，请联系管理员。",
    };
  return { ...failed, code: "upstream", error: "暂时无法生成回答，请重试。" };
}

// Only locally permitted, unrestricted questions can enter online review.
export const chatPreflight = {
  async review(
    content: string,
    signal: AbortSignal,
    policy: Awaited<ReturnType<typeof readPublishedChatPolicy>>,
  ) {
    return reviewPublishedQuestion(content, signal, policy).catch(() => {
      throw new Error("无法核实对话策略");
    });
  },
};

export async function sendChat(req: Request, accountId: string) {
  const input = await req.json().catch(() => null);
  const turn = await startQuestion(accountId, input, 10, { deferReview: true });
  const { conversationId, questionId, answerId, attempt, started } = turn;
  const start = {
    type: "start",
    requestId: input.requestId,
    conversationId,
    questionId,
    answerId,
    attempt,
    started,
    status: turn.status,
    ...(turn.withheld && !turn.blocked && { reviewing: true }),
    ...(turn.blocked && { question: blockedQuestion, noMemory: true }),
    ...(quickRate(turn.content) && { depth: "quick" }),
    ...(turn.risk && { noMemory: true, depth: turn.risk.depth }),
  };
  const line = (event: unknown) => JSON.stringify(event) + "\n";
  const headers = {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Cache-Control": "private, no-store, no-transform",
    "X-Accel-Buffering": "no",
  };
  if (turn.blocked || (!started && turn.withheld)) {
    return new Response(
      line(start) +
        line({
          type: "done",
          status: turn.status,
          content: turn.blocked ? turn.savedReply : "",
          sources: [],
          noMemory: true,
        }),
      { headers },
    );
  }
  async function replay(categories?: ChatCategories) {
    const { messages } = await getConversation(
      accountId,
      conversationId,
      false,
      new Date(),
      cookie(req),
      answerId,
      categories,
    );
    const answer = messages.find((m) => m.id === answerId)!;
    const { status, content, sources, expiredSource, noMemory, agent } = answer;
    return {
      attempt: answer.attempt,
      done: {
        type: "done",
        status,
        content,
        sources,
        expiredSource,
        noMemory,
        agent,
      },
    };
  }
  if (!started) {
    const { attempt, done } = await replay();
    return new Response(
      line({ ...start, status: done.status, attempt }) + line(done),
      { headers },
    );
  }
  const controller = new AbortController();
  const signal = AbortSignal.any([req.signal, controller.signal]);
  let disconnected = false;
  let finished: Promise<void>;
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      const encoder = new TextEncoder();
      const emit = (event: unknown) =>
        stream.enqueue(encoder.encode(line(event)));
      emit(start);
      const deadline = setTimeout(
        () => controller.abort(new DOMException("timeout", "TimeoutError")),
        180_000,
      );
      let expiry: ReturnType<typeof setTimeout> | undefined;
      async function generate() {
        let result;
        let categories: ChatCategories | undefined;
        let context = turn.risk ?? undefined;
        const steps: RiskDisplay["steps"] = [];
        try {
          const session = await getSession(cookie(req));
          const expiresAt = session ? Number(session.expiresAt) : 0;
          const remaining = expiresAt - Date.now();
          if (session?.id !== accountId || !(remaining > 0)) controller.abort();
          else if (remaining <= 180_000)
            expiry = setTimeout(() => controller.abort(), remaining);
          signal.throwIfAborted();
          const policy = await readPublishedChatPolicy().catch(() => {
            throw new Error("无法核实对话策略");
          });
          signal.throwIfAborted();
          categories = policy.categories;
          if (turn.risk) {
            const run = await analyzeRisk(
              { kind: "home", accountId, conversationId, token: cookie(req) },
              turn.content,
              {
                signal,
                categories,
                context: turn.risk,
                onScope(scope) {
                  context = scope;
                },
                onStep(step) {
                  steps[step.index - 1] = step;
                  if (!disconnected) emit({ type: "step", step });
                },
              },
            );
            if (!run.value) {
              if (run.status === "timeout") throw new ModelTimeoutError();
              if (run.status === "stopped") controller.abort();
              if (run.status === "failed") throw new BusinessUnavailable();
              throw Error();
            }
            result = {
              status: "completed" as const,
              kind: "answer" as const,
              ...run.value,
            };
          } else {
            // A local read-only denial consumes no history or business data
            // and never sends the target of the operation for model review.
            const write = managementRequest(turn.content);
            if (turn.protectedTurn && !quickRate(turn.content) && !write)
              throw new Error("请新建对话");
            const localOnly = turn.protectedTurn || write;
            const decision = localOnly
              ? scopeFor(policy)
              : await quotationScope(
                  accountId,
                  turn.content,
                  policy,
                  turn.fingerprint && !turn.priorScope
                    ? undefined
                    : turn.priorScope,
                  turn.shared,
                );
            const scope =
              typeof decision === "string" ? scopeFor(policy) : decision;
            if (turn.shared) scope.shared = turn.shared;
            async function authorized() {
              return (
                (await chatActor(
                  accountId,
                  conversationId,
                  cookie(req),
                  scope.required,
                )) &&
                (await currentPreferences(accountId, scope)) &&
                (await currentSources(scope.sources, new Date(), scope.pins))
              );
            }
            const refused =
              typeof decision === "string"
                ? decision
                : !(await authorized())
                  ? "无法引用该历史内容，请重新查询。"
                  : undefined;
            signal.throwIfAborted();
            const aborted = new Promise<never>((_, reject) =>
              signal.addEventListener("abort", () => reject(signal.reason), {
                once: true,
              }),
            );
            const reply =
              refused ??
              (await Promise.race([
                localOnly
                  ? undefined
                  : chatPreflight.review(turn.content, signal, policy),
                aborted,
              ]));
            if ((await currentAccount(req))?.id !== accountId)
              controller.abort();
            signal.throwIfAborted();
            if (
              !reply &&
              turn.withheld &&
              ((policy.rules.some((r) => r.enabled) && !(await authorized())) ||
                !(await acceptQuestion(accountId, turn, signal, scope)))
            )
              controller.abort();
            signal.throwIfAborted();
            const help = reply ?? passwordHelp(turn.content);
            result = help
              ? {
                  status: "completed" as const,
                  kind: "answer" as const,
                  content: help,
                  blocked: !!reply,
                  reuse: reply ? undefined : scope,
                  sources: [],
                }
              : {
                  status: "completed" as const,
                  ...(await Promise.race([
                    aborted,
                    answerQuestion(accountId, turn, {
                      signal,
                      token: cookie(req),
                      policy,
                      async reauthorize(sourcesValid = true) {
                        if (
                          !sourcesValid ||
                          (await currentAccount(req))?.id !== accountId
                        )
                          controller.abort();
                      },
                      onText(content) {
                        if (Date.now() >= expiresAt) controller.abort();
                        signal.throwIfAborted();
                        emit({ type: "delta", content });
                      },
                    }),
                  ])),
                };
          }
          if ((await currentAccount(req))?.id !== accountId) controller.abort();
          signal.throwIfAborted();
        } catch (error) {
          result = failure(error, signal);
        }
        const agent = turn.risk
          ? "agent" in result
            ? result.agent
            : {
                depth: turn.risk.depth,
                summary: result.status === "stopped" ? "已停止" : "分析未完成",
                steps: steps.map((s) =>
                  s.status === "started"
                    ? { ...s, status: "failed" as const, summary: "步骤未完成" }
                    : s,
                ),
                previews: [],
                drafts: [],
              }
          : undefined;
        const source = result.status === "completed" && result.sources[0];
        const shared = source && source.type === "shared" ? source : undefined;
        const expected = result.content;
        async function stillVisible() {
          return (
            shared &&
            (
              await sharedEvidence(
                accountId,
                conversationId,
                cookie(req),
                shared,
              ).catch(() => null)
            )?.content === expected
          );
        }
        if (shared && !(await stillVisible())) controller.abort();
        const saved = await finishAnswer(
          accountId,
          turn,
          {
            ...result,
            agent,
            context,
          },
          signal,
        );
        if (!disconnected) {
          if (shared && saved && !signal.aborted && !(await stillVisible()))
            controller.abort();
          if (turn.risk) {
            const current =
              saved && !signal.aborted ? await replay(categories) : null;
            if (disconnected) return;
            if (current?.attempt === attempt && !signal.aborted) {
              emit({
                ...current.done,
                ...(result.status === "completed"
                  ? { kind: "answer" }
                  : "error" in result
                    ? { code: result.code, error: result.error }
                    : {}),
              });
            } else
              emit({
                type: "done",
                ...(signal.aborted ? failure(null, signal) : stopped),
                noMemory: true,
              });
          } else if (
            saved &&
            result.status === "completed" &&
            !signal.aborted
          ) {
            const { status, kind, content, sources } = result;
            emit({
              type: "done",
              status,
              kind,
              content,
              sources,
              ...(shared && { noMemory: true }),
              ...("blocked" in result &&
                result.blocked && {
                  question: blockedQuestion,
                  noMemory: true,
                }),
            });
          } else
            emit({
              type: "done",
              ...(saved && result.status !== "completed" ? result : stopped),
            });
          stream.close();
        }
      }
      finished = generate()
        .catch(() => {
          if (!disconnected) stream.error(new Error("保存回答失败"));
        })
        .finally(() => {
          clearTimeout(deadline);
          clearTimeout(expiry);
          if (active.get(accountId)?.controller === controller)
            active.delete(accountId);
        });
      active.set(accountId, {
        conversationId,
        answerId,
        attempt,
        session: digest(cookie(req)),
        controller,
        finished,
      });
    },
    cancel() {
      disconnected = true;
      controller.abort();
      return finished;
    },
  });
  return new Response(body, { headers });
}
