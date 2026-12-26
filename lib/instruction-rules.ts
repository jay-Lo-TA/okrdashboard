import { z } from "zod";
import {
  defaultOutputSchema,
  type OutputConfiguration,
} from "./output-contract";

const signal = z
  .object({
    maxLength: z.number().int().min(3).max(2000),
    description: z.string().trim().min(1).max(2000),
  })
  .strict();
const focus = signal.extend({ maxItems: z.number().int().min(1).max(40) });
export const rulesSchema = z
  .object({
    meeting: z
      .object({ risks: focus, resources: focus, changes: focus })
      .strict(),
    signals: z
      .object({
        delay: signal,
        resources: signal,
        conflict: signal,
        risk: signal,
      })
      .strict(),
  })
  .strict();
export type Rules = z.infer<typeof rulesSchema>;

export const defaultRules: Rules = {
  meeting: {
    risks: {
      maxItems: 5,
      maxLength: 80,
      description: "合并同类风险，只列例会需决策或跟进的关键阻碍及其影响。",
    },
    resources: {
      maxItems: 3,
      maxLength: 60,
      description: "提炼需要会上协调的具体资源、支持方与用途。",
    },
    changes: {
      maxItems: 3,
      maxLength: 60,
      description: "只列影响目标、交付或优先级的关键变更及待确认事项。",
    },
  },
  signals: {
    delay: {
      maxLength: 80,
      description: "指出延期事项及时间影响，未提及写未提及。",
    },
    resources: {
      maxLength: 80,
      description: "概括明确提出的资源或协作需求，未提及写未提及。",
    },
    conflict: {
      maxLength: 80,
      description: "指出日志间相互矛盾的事实，未提及写未提及。",
    },
    risk: {
      maxLength: 100,
      description: "简述风险及影响，推断标注【分析】，未提及写未提及。",
    },
  },
};

function fields(schema: OutputConfiguration) {
  return {
    meeting: (schema.meetingFocus as any).properties,
    signals: (schema.krAnalysis as any).properties.items.items.properties
      .signals.properties,
  };
}

export function rulesFromSchema(schema?: OutputConfiguration): Rules {
  const rules: Rules = structuredClone(defaultRules);
  if (!schema) return rules;
  const { meeting, signals } = fields(schema);
  for (const [key, rule] of Object.entries(rules.meeting)) {
    rule.maxItems = meeting[key].maxItems;
    rule.maxLength = meeting[key].items.properties.text.maxLength;
    rule.description = meeting[key].description ?? rule.description;
  }
  for (const [key, rule] of Object.entries(rules.signals)) {
    rule.maxLength = signals[key].maxLength;
    rule.description = signals[key].description ?? rule.description;
  }
  return rules;
}

export function schemaFromRules(
  input: Rules,
  base = defaultOutputSchema,
): OutputConfiguration {
  const rules = rulesSchema.parse(input);
  // 默认模板的四栏共享同一 items 对象，逐栏复制后才能独立设置长度。
  const schema = JSON.parse(JSON.stringify(base));
  const { meeting, signals } = fields(schema);
  for (const [key, rule] of Object.entries(rules.meeting)) {
    meeting[key].maxItems = rule.maxItems;
    meeting[key].description = rule.description;
    meeting[key].items.properties.text.maxLength = rule.maxLength;
  }
  for (const [key, rule] of Object.entries(rules.signals))
    Object.assign(signals[key], rule);
  return schema;
}
