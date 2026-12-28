import { setTimeout as wait } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  queryAgentProgress,
  type AgentReader,
  type ProgressReference,
} from "./agent-evidence";
import type { ReadContext } from "./agent-runtime";
import { getDefaultChatModel } from "./db";
import { decrypt } from "./security";

const approval = z.strictObject({
  id: z.uuid(),
  version: z.int().positive(),
  model: z.string().regex(/^[\w./:-]{1,128}$/),
  baseUrl: z.url({ protocol: /^https$/ }).refine((value) => {
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      (value === url.origin || value === url.origin + url.pathname) &&
      !/[?#]/.test(value)
    );
  }),
});

// Neither a provider name nor the dashboard's default selection is approval.
async function approved() {
  const raw = process.env.OKR_AGENT_MODEL_APPROVAL;
  if (!raw) return null;
  const pin = approval.parse(JSON.parse(raw));
  const saved = await getDefaultChatModel();
  if (
    !saved ||
    saved.id !== pin.id ||
    saved.version !== pin.version ||
    saved.data.baseUrl !== pin.baseUrl ||
    saved.data.model !== pin.model
  )
    return null;
  return { ...pin, key: saved.data.encryptedKey };
}

const facts = z
  .array(
    z.strictObject({
      id: z.int().positive(),
      date: z.iso.date(),
      progress: z.number().min(0).max(100),
    }),
  )
  .min(1)
  .max(100);
const envelope = z.strictObject({
  choices: z.tuple([
    z.strictObject({
      index: z.literal(0),
      finish_reason: z.literal("stop"),
      message: z.strictObject({
        role: z.literal("assistant"),
        content: z.string(),
      }),
    }),
  ]),
});

async function parseOrder(
  response: Response,
  count: number,
  signal: AbortSignal,
) {
  if (
    !response.body ||
    response.headers.get("content-type")?.split(";")[0].trim() !==
      "application/json"
  )
    return null;
  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf8", { fatal: true });
  let bytes = 0,
    text = "";
  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      bytes += value?.byteLength ?? 0;
      if (bytes > 65536) return null;
      text += decoder.decode(value, { stream: !done });
      if (done) break;
    }
    const {
      choices: [{ message }],
    } = envelope.parse(JSON.parse(text));
    const { order } = z
      .strictObject({ order: z.array(z.int().min(1).max(count)).length(count) })
      .parse(JSON.parse(message.content));
    return new Set(order).size === count ? order.map((id) => id - 1) : null;
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

// Optional ordering hint only. Never accept prompt text, caller-supplied
// facts, provider prose, tool calls or trace data as part of the protocol.
export async function rankAgentProgress(
  reader: AgentReader,
  refs: readonly ProgressReference[],
  {
    signal,
    recheck,
    now,
    transport = fetch,
  }: Pick<ReadContext, "signal" | "recheck"> & {
    now?: Date;
    transport?: typeof fetch;
  },
): Promise<number[] | null> {
  if (reader.kind !== "home" || !refs.length || refs.length > 100) return null;
  try {
    const model = await approved();
    if (!model) return null;
    async function confirmed() {
      await recheck();
      signal.throwIfAborted();
      const available = await queryAgentProgress(reader, now, signal);
      const rows = refs.map((ref) =>
        available.find((r) => isDeepStrictEqual(r.source, ref)),
      );
      if (
        rows.includes(undefined) ||
        new Set(rows).size !== refs.length ||
        !isDeepStrictEqual(model, await approved())
      )
        return null;
      return facts.parse(
        rows.map((r, i) => ({
          id: i + 1,
          date: r?.log.date,
          progress: r?.log.reportedProgress,
        })),
      );
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await wait(100, undefined, { signal });
      const records = await confirmed();
      if (!records) return null;
      signal.throwIfAborted();
      const response = await transport(
        model.baseUrl.replace(/\/$/, "") + "/chat/completions",
        {
          method: "POST",
          redirect: "error",
          signal,
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + decrypt(model.key),
          },
          body: JSON.stringify({
            model: model.model,
            stream: false,
            messages: [
              {
                role: "system",
                content:
                  "按需优先核实的顺序排列进度记录。仅返回 JSON 对象，order 为所有编号各一次的数组。",
              },
              { role: "user", content: JSON.stringify(records) },
            ],
          }),
        },
      );
      if (response.redirected || response.status !== 200) {
        await response.body?.cancel();
        if (response.redirected || ![429, 503].includes(response.status))
          return null;
        continue;
      }
      const order = await parseOrder(response, records.length, signal);
      if (!order || !isDeepStrictEqual(records, await confirmed())) return null;
      signal.throwIfAborted();
      return order;
    }
  } catch {
    // The existing local evidence remains authoritative, including on abort.
  }
  return null;
}
