import { decrypt } from "./security";
import type { Model } from "./types";
import type { TrialCall } from "./trial-types";

function tokenUsage(value: Record<string, unknown> | undefined) {
  const usage: NonNullable<TrialCall["usage"]> = {};
  for (const key of [
    "prompt_tokens",
    "completion_tokens",
    "total_tokens",
  ] as const) {
    const count = value?.[key];
    if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0)
      usage[key] = count;
  }
  return Object.keys(usage).length ? usage : null;
}

export class ModelResponseError extends Error {}
export class ModelTimeoutError extends ModelResponseError {}
export function usesDeepSeek(model: Model) {
  return new URL(model.baseUrl).origin === "https://api.deepseek.com";
}
export async function chat(
  model: Model,
  messages: { role: string; content: string }[],
  transport: typeof fetch = fetch,
  options: {
    structured?: boolean;
    maxTokens?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    trace?: TrialCall;
    onText?: (text: string) => unknown;
    onProgress?: (chars: number, thinking: boolean) => Promise<void>;
  } = {},
) {
  const deepseek = usesDeepSeek(model);
  const controller = new AbortController();
  let timeout = "";
  const abort = (message: string) => {
    timeout = message;
    controller.abort();
  };
  let idle: ReturnType<typeof setTimeout>;
  const reset = () => {
    clearTimeout(idle);
    idle = setTimeout(() => abort("连续 180 秒未收到响应数据"), 180000);
  };
  if (deepseek) reset();
  const deadline = setTimeout(
    () =>
      abort(
        options.timeoutMs
          ? `单次请求超过 ${options.timeoutMs / 1000} 秒`
          : deepseek
            ? "单次请求累计超过 10 分钟"
            : "单次请求超过 180 秒",
      ),
    options.timeoutMs ?? (deepseek ? 600000 : 180000),
  );
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const { trace } = options;
  const started = trace ? Date.now() : 0;
  let content = "";
  try {
    const body = JSON.stringify({
      model: model.model,
      messages,
      stream: deepseek || !!options.onText,
      ...(deepseek
        ? {
            thinking: { type: model.thinking || "disabled" },
            max_tokens: model.thinking === "enabled" ? 32768 : 8192,
            ...(options.structured
              ? { response_format: { type: "json_object" } }
              : {}),
          }
        : {}),
      ...(options.maxTokens && { max_tokens: options.maxTokens }),
    });
    if (trace) trace.request = JSON.parse(body);
    const response = await transport(
      model.baseUrl.replace(/\/$/, "") + "/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${decrypt(model.encryptedKey)}`,
        },
        body,
        signal: options.signal
          ? AbortSignal.any([options.signal, controller.signal])
          : controller.signal,
      },
    );
    if (!response.ok)
      throw new ModelResponseError(
        `模型调用失败 (HTTP ${response.status})，请检查地址、模型权限和额度`,
      );
    if (!response.headers.get("content-type")?.includes("text/event-stream")) {
      const data = await response.json();
      if (trace) trace.usage = tokenUsage(data.usage);
      const text = data.choices?.[0]?.message?.content;
      if (typeof text === "string") content = text;
      if (data.error)
        throw new ModelResponseError("模型服务返回错误，请稍后重试");
      if (data.choices?.[0]?.finish_reason === "length")
        throw new ModelResponseError("模型输出被长度限制截断，请缩小报告范围");
      if (!content.trim()) throw new ModelResponseError("模型未返回文本内容");
      await options.onText?.(content);
      return content;
    }
    if (!response.body) throw new ModelResponseError("模型未返回响应流");
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "",
      complete = false,
      lastProgress = 0;
    function consume(line: string) {
      if (!line.startsWith("data:")) return;
      const value = line.slice(5).trim();
      if (!value) return;
      if (value === "[DONE]") {
        complete = true;
        return;
      }
      const data = JSON.parse(value);
      if (trace && data.usage)
        trace.usage = tokenUsage(data.usage) ?? trace.usage;
      if (data.error)
        throw new ModelResponseError("模型服务返回流式错误，请稍后重试");
      const choice = data.choices?.[0];
      const text = choice?.delta?.content;
      if (typeof text === "string") content += text;
      if (choice?.finish_reason === "length")
        throw new ModelResponseError("模型输出被长度限制截断，请缩小报告范围");
      if (choice?.finish_reason === "content_filter")
        throw new ModelResponseError("模型响应被内容过滤，未生成报告");
      const reasoning = !!choice?.delta?.reasoning_content;
      if (typeof text === "string" && text) {
        const sent = options.onText?.(text);
        if (sent instanceof Promise) return sent.then(() => reasoning);
      }
      return reasoning;
    }
    while (!complete) {
      const { done, value } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        if (buffer.trim()) await consume(buffer.replace(/\r$/, ""));
        break;
      }
      reset();
      buffer += decoder.decode(value, { stream: true });
      let boundary: number;
      let thinking = false;
      while ((boundary = buffer.indexOf("\n")) >= 0) {
        const result = consume(buffer.slice(0, boundary).replace(/\r$/, ""));
        thinking =
          (result instanceof Promise ? await result : result) || thinking;
        buffer = buffer.slice(boundary + 1);
        if (complete) break;
      }
      if (options.onProgress && Date.now() - lastProgress >= 5000) {
        await options.onProgress(content.length, thinking && !content);
        lastProgress = Date.now();
      }
    }
    if (!complete)
      throw new ModelResponseError("模型响应流提前中断，请继续生成");
    if (!content.trim()) throw new ModelResponseError("模型未返回文本内容");
    return content;
  } catch (error) {
    if (error instanceof ModelResponseError) throw error;
    if (
      timeout ||
      (error instanceof Error &&
        ["TimeoutError", "AbortError"].includes(error.name))
    )
      throw new ModelTimeoutError(
        `模型响应超时：${timeout || "响应等待超时"}。已完成批次会保留，可继续生成`,
      );
    if (error instanceof SyntaxError)
      throw new ModelResponseError("模型接口返回无效 JSON，请检查 API 地址");
    throw new ModelResponseError(
      "模型请求或响应接收失败，请检查网络后继续生成",
    );
  } finally {
    if (trace) {
      trace.raw = content;
      trace.durationMs = Date.now() - started;
    }
    clearTimeout(idle!);
    clearTimeout(deadline);
    if (reader) await reader.cancel().catch(() => {});
    controller.abort();
  }
}
