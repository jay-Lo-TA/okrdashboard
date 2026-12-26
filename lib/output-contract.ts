export type OutputConfiguration = {
  krAnalysis: Record<string, unknown>;
  meetingFocus: Record<string, unknown>;
};
const text = { type: "string", minLength: 1, maxLength: 2000 };
const ids = {
  type: "array",
  items: { type: "string", minLength: 1 },
  minItems: 1,
  uniqueItems: true,
};
const focusItem = {
  type: "object",
  additionalProperties: false,
  required: ["text", "krIds", "evidenceIds"],
  properties: {
    text: {
      ...text,
      description:
        "合并后的具体事项，使用人员名或 KR 标题，不以记录 ID 充当正文。",
    },
    krIds: { ...ids, description: "涉及的 KR 记录 ID。" },
    evidenceIds: { ...ids, description: "支持该事项的原始日志 ID。" },
  },
};
export const defaultOutputSchema: OutputConfiguration = {
  krAnalysis: {
    type: "object",
    additionalProperties: false,
    required: ["items"],
    properties: {
      items: {
        type: "array",
        description: "覆盖本批所有 KR，每个 KR 一次。",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["krId", "summary", "signals", "evidenceIds"],
          properties: {
            krId: { type: "string", minLength: 1 },
            summary: {
              ...text,
              description: "完成事项、进展、阻塞与明确的下一步。",
            },
            signals: {
              type: "object",
              additionalProperties: false,
              required: ["delay", "resources", "conflict", "risk"],
              properties: Object.fromEntries(
                ["delay", "resources", "conflict", "risk"].map((k) => [
                  k,
                  {
                    ...text,
                    description: "未提及写未提及；推断标注【分析】。",
                  },
                ]),
              ),
            },
            evidenceIds: ids,
          },
        },
      },
    },
  },
  meetingFocus: {
    type: "object",
    additionalProperties: false,
    required: ["missing", "risks", "resources", "changes"],
    properties: {
      missing: {
        type: "array",
        maxItems: 0,
        items: focusItem,
        description: "返回空数组，未填报由程序按真实日志自动填充。",
      },
      risks: {
        type: "array",
        maxItems: 40,
        items: focusItem,
        description:
          "整体归纳延期、停滞、验收、质量或目标达成风险，合并同类问题。",
      },
      resources: {
        type: "array",
        maxItems: 40,
        items: focusItem,
        description: "整体归纳明确的人力、设备、预算、排期和跨团队支持需求。",
      },
      changes: {
        type: "array",
        maxItems: 40,
        items: focusItem,
        description:
          "整体归纳目标、范围、指标口径、计划、优先级、状态和方案的变化及待确认事项。",
      },
    },
  },
};
