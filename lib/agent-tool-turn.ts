import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import {
  runAgent,
  type AgentOptions,
  type AgentResult,
  type ReadContext,
} from "./agent-runtime";

const name = "read_published";
function requestBody() {
  return {
    stream: true,
    parallel_tool_calls: false,
    messages: [{ role: "user", content: "查询最近两期已发布周报" }],
    tools: [
      {
        type: "function",
        function: {
          name,
          parameters: {
            type: "object",
            properties: { weeks: { type: "integer", enum: [1, 2] } },
            required: ["weeks"],
            additionalProperties: false,
          },
        },
      },
    ],
  };
}

// The caller supplies an approved transport. No history, prompt, trace or
// tool result is an input to this single model turn.
export type ToolEndpoint = {
  capability: "tools" | "text" | "unknown";
  request: (
    body: ReturnType<typeof requestBody>,
    signal: AbortSignal,
  ) => Promise<Response>;
  retry?: boolean;
};
const args = z.strictObject({ weeks: z.union([z.literal(1), z.literal(2)]) });

function invalid(): never {
  throw Error("无效的工具响应");
}
async function readCall(response: Response, signal: AbortSignal) {
  const reader = response.body?.getReader();
  if (!reader) return invalid();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  const stream =
    response.headers.get("content-type")?.split(";")[0].trim() ===
    "text/event-stream";
  const decoder = new TextDecoder("utf8", { fatal: true });
  let buffer = "",
    bytes = 0,
    callId = "",
    tool = "",
    parameters = "",
    finished = false;
  function accept(data: string) {
    const frame = JSON.parse(data);
    if (!frame || "error" in frame || !Array.isArray(frame.choices)) invalid();
    if (stream && !frame.choices.length && frame.usage) return;
    if (finished || frame.choices.length !== 1) invalid();
    const choice = frame.choices[0];
    if ((choice.index ?? 0) !== 0) invalid();
    const calls = (stream ? choice.delta : choice.message)?.tool_calls;
    if (calls != null) {
      if (!Array.isArray(calls) || calls.length !== 1) invalid();
      const call = calls[0];
      if (call.id != null) {
        if (typeof call.id !== "string" || (callId && callId !== call.id))
          invalid();
        callId = call.id;
      }
      if ((call.index ?? 0) !== 0 || (call.type ?? "function") !== "function")
        invalid();
      const part = call.function;
      if (part.name != null) {
        if (tool || part.name !== name) invalid();
        tool = name;
      }
      if (part.arguments != null) {
        if (typeof part.arguments !== "string") invalid();
        parameters += part.arguments;
      }
    }
    if (choice.finish_reason != null) {
      if (choice.finish_reason !== "tool_calls") invalid();
      finished = true;
    }
  }
  try {
    frames: while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      bytes += value?.length ?? 0;
      if (bytes > 65536) invalid();
      buffer += decoder.decode(value, { stream: !done });
      if (!stream) {
        if (!done) continue;
        accept(buffer);
        break;
      }
      const lines = buffer.split("\n");
      buffer = done ? "" : lines.pop()!;
      for (const line of lines) {
        if (!line.trim() || line.startsWith(":")) continue;
        if (!line.startsWith("data:")) invalid();
        const data = line.slice(5).trim();
        if (data === "[DONE]") break frames;
        accept(data);
      }
      if (done) invalid();
    }
    if (!finished || !tool) invalid();
    return args.parse(JSON.parse(parameters)).weeks;
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

async function plan(endpoint: ToolEndpoint, { signal, recheck }: ReadContext) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) {
      await wait(100, undefined, { signal });
      await recheck();
    }
    signal.throwIfAborted();
    const response = await endpoint.request(requestBody(), signal);
    if (response.ok) return readCall(response, signal);
    await response.body?.cancel();
    if (!endpoint.retry || ![429, 503].includes(response.status)) invalid();
  }
  return invalid();
}

export async function runPublishedTurn<T>(
  options: AgentOptions,
  endpoint: ToolEndpoint,
  read: (ctx: ReadContext, weeks: 1 | 2) => Promise<T>,
): Promise<AgentResult<T | undefined>> {
  if (!options.allowed.includes("published")) return { status: "denied" };
  return runAgent(options, async ({ step }) => {
    let weeks: 1 | 2 = 2;
    if (endpoint.capability === "tools") {
      const selected = await step("plan", (ctx) => plan(endpoint, ctx));
      if (!selected.ok) return;
      weeks = selected.value;
    }
    const result = await step("published", (ctx) => read(ctx, weeks));
    if (result.ok) return result.value;
  });
}
