// Official OpenAI-compatible endpoints; model IDs remain user-configured.
export const modelProviders = [
  {
    id: "openai",
    name: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    docs: "https://platform.openai.com/docs/api-reference/chat",
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com",
    docs: "https://api-docs.deepseek.com/",
  },
  {
    id: "qwen",
    name: "通义千问 / 百炼（北京）",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    docs: "https://help.aliyun.com/en/model-studio/base-url",
  },
  {
    id: "kimi",
    name: "Kimi / Moonshot",
    baseUrl: "https://api.moonshot.cn/v1",
    docs: "https://platform.kimi.com/docs/get-api-key",
  },
  {
    id: "glm",
    name: "智谱 GLM",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    docs: "https://docs.bigmodel.cn/cn/guide/develop/openai/introduction",
  },
  {
    id: "doubao",
    name: "豆包 / 火山方舟（北京）",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    docs: "https://console.volcengine.com/ark/region:cn-beijing/docs/base-url-and-authentication",
  },
  {
    id: "gemini",
    name: "Google Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    docs: "https://ai.google.dev/gemini-api/docs/openai",
  },
  { id: "custom", name: "自定义（OpenAI 兼容）", baseUrl: "", docs: "" },
] as const;
export function providerForUrl(url: string) {
  return (
    modelProviders.find(
      (p) => p.id !== "custom" && p.baseUrl === url.replace(/\/+$/, ""),
    )?.id || "custom"
  );
}
export function sameModelConnection(
  saved: { baseUrl: string; provider?: string },
  baseUrl: string,
  provider?: string,
) {
  return (
    saved.baseUrl === baseUrl &&
    (saved.provider || providerForUrl(saved.baseUrl)) ===
      (provider || providerForUrl(baseUrl))
  );
}
