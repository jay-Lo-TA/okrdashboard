import { z } from "zod";
import { cookie, currentAccount, getSession, HttpError } from "./auth";
import { answerQuestion } from "./chat-answer";
import { finishAnswer, getConversation, startQuestion } from "./conversations";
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
  if (error instanceof HttpError && error.status === 503)
    return {
      ...failed,
      code: "unconfigured",
      error: "尚未配置默认对话模型，请联系管理员。",
    };
  return { ...failed, code: "upstream", error: "暂时无法生成回答，请重试。" };
}

export async function sendChat(req: Request, accountId: string) {
  const input = await req.json().catch(() => null);
  const turn = await startQuestion(accountId, input, 10);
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
  };
  const line = (event: unknown) => JSON.stringify(event) + "\n";
  const headers = {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Cache-Control": "private, no-store, no-transform",
    "X-Accel-Buffering": "no",
  };
  if (!started) {
    const { messages } = await getConversation(accountId, conversationId);
    const answer = messages.find((m) => m.id === answerId)!;
    const { status, content, sources } = answer;
    return new Response(
      line({ ...start, status, attempt: answer.attempt }) +
        line({ type: "done", status, content, sources }),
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
        try {
          const session = await getSession(cookie(req));
          const expiresAt = session?.expiresAt.getTime() ?? 0;
          const remaining = expiresAt - Date.now();
          if (session?.id !== accountId || remaining <= 0) controller.abort();
          else expiry = setTimeout(() => controller.abort(), remaining);
          result = {
            status: "completed" as const,
            ...(await answerQuestion(accountId, turn, {
              signal,
              onText(content) {
                if (Date.now() >= expiresAt) controller.abort();
                signal.throwIfAborted();
                emit({ type: "delta", content });
              },
            })),
          };
          if ((await currentAccount(req))?.id !== accountId) controller.abort();
          signal.throwIfAborted();
        } catch (error) {
          result = failure(error, signal);
        }
        const saved = await finishAnswer(accountId, turn, result);
        if (!disconnected) {
          if (result.status === "completed" && signal.aborted) result = stopped;
          emit({ type: "done", ...(saved ? result : stopped) });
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
