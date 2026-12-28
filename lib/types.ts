import { z } from "zod";
import { rulesSchema } from "./instruction-rules";
export const roles = ["objectives", "keyResults", "people", "logs"] as const;
export const fieldKeys: Record<string, string[]> = {
  objectives: [
    "title",
    "parentIds",
    "krIds",
    "owner",
    "dept",
    "period",
    "status",
    "progress",
    "start",
    "end",
  ],
  keyResults: [
    "title",
    "objectiveIds",
    "parentResultIds",
    "owner",
    "assistants",
    "dept",
    "period",
    "status",
    "progress",
    "start",
    "end",
    "measure",
    "baseline",
    "dataSource",
    "description",
    "priority",
    "rating",
  ],
  people: ["name", "account", "dept"],
  logs: ["date", "filledAt", "krIds", "author", "body", "reportedProgress"],
};
export const catalogSchema = z.object({
  tables: z.array(
    z.object({
      table_id: z.string(),
      name: z.string(),
      fields: z.array(
        z.object({
          field_id: z.string(),
          field_name: z.string(),
          type: z.number(),
          property: z
            .object({
              table_id: z.string().nullish(),
              options: z
                .array(z.object({ id: z.string(), name: z.string() }))
                .nullish(),
            })
            .nullish(),
        }),
      ),
    }),
  ),
});
export function catalogMetadata(value: unknown) {
  return catalogSchema.parse(value);
}
const binding = z.object({
  id: z.string().min(1),
  type: z.number().int(),
  targetTable: z.string().optional(),
  verifiedFirstFill: z.boolean().optional(),
});
const table = z.object({
  id: z.string().regex(/^tbl[\w]+$/),
  fields: z.record(z.string(), binding),
  progressUnit: z.enum(["percent", "ratio", "text"]).default("text"),
});
export const sourceSchema = z.object({
  name: z.string().min(1).max(100),
  url: z.string().url(),
  appId: z.string().min(1),
  catalog: catalogSchema.optional(),
  secret: z.string().optional(),
  tables: z.object({
    objectives: table,
    keyResults: table,
    people: table,
    logs: table,
  }),
});
export type Source = z.infer<typeof sourceSchema> & { encryptedSecret: string };
export const modelSchema = z.object({
  thinking: z.enum(["enabled", "disabled"]).optional(),
  provider: z
    .enum([
      "openai",
      "deepseek",
      "qwen",
      "kimi",
      "glm",
      "doubao",
      "gemini",
      "custom",
    ])
    .optional(),
  name: z.string().min(1),
  baseUrl: z.string().url(),
  model: z.string().min(1),
  apiKey: z.string().optional(),
});
export type Model = z.infer<typeof modelSchema> & { encryptedKey: string };
export const systemInstructionSchema = z.object({
  rules: rulesSchema.optional(),
  note: z.string().trim().max(300).optional(),
  outputSchema: z
    .object({
      krAnalysis: z.record(z.string(), z.unknown()),
      meetingFocus: z.record(z.string(), z.unknown()),
    })
    .optional(),
  systemPrompt: z.string().trim().min(1).max(30000),
});
export type SystemInstruction = z.infer<typeof systemInstructionSchema>;
export type Node = {
  id: string;
  type: "o" | "k" | "a";
  title: string;
  owner: string;
  ownerIds: string[];
  dept: string;
  period: string;
  status: string;
  progress: string;
  start: string;
  end: string;
  shared: number;
  children: string[];
  assistants: string;
  measure: string;
  baseline: string;
  dataSource: string;
  description: string;
  priority: string;
  rating: string;
  objectiveIds: string[];
  parentResultIds: string[];
};
export type ProgressLog = {
  recordId: string;
  date: string;
  createdAt?: string | null;
  creationSnapshotId?: string | null;
  filledAt?: string | null;
  filledAtPrecision?: string | null;
  snapshotId?: string;
  krIds: string[];
  author: string;
  body: string;
  reportedProgress?: number;
};
export type Graph = {
  nodes: Record<string, Node>;
  roots: string[];
  edgeCount: number;
  sharedCount: number;
  snapshot: Record<string, unknown>;
};
export type Snapshot = {
  sourceKey?: string;
  filledAtField?: z.infer<typeof binding>;
  catalog?: Source["catalog"];
  graph: Graph;
  logs: ProgressLog[];
  raw: Record<string, unknown>;
  source: string;
  extractedAt: string;
  versions: Record<string, number>;
};
const reportParameters = z.object({
  workflowId: z.uuid(),
  modelId: z.uuid(),
  start: z.iso.date(),
  end: z.iso.date(),
  statuses: z.array(z.string()).min(1),
});
const validPeriod = (v: { start: string; end: string }) => v.start <= v.end;
const periodError = "开始日期不能晚于结束日期";
export const runSchema = reportParameters
  .extend({ snapshotId: z.uuid() })
  .refine(validPeriod, periodError);
export const progressWeekSchema = z.enum(["currentWeek", "previousWeek"]);
const progressTime = z.iso.datetime({ offset: true }).endsWith("+08:00");
const progressRun = reportParameters.extend({
  snapshotId: z.uuid(),
  progressWeek: progressWeekSchema,
  start: progressTime,
  end: progressTime,
});
const validWeek = (v: { start: string; end: string }) =>
  Date.parse(v.start) < Date.parse(v.end);
export const draftRunSchema = z.union([
  runSchema,
  progressRun.refine(validWeek),
]);
export type Run = z.infer<typeof runSchema> & {
  progressWeek?: z.infer<typeof progressWeekSchema>;
};
export const manualRunSchema = z.union([
  z.object({
    mode: z.literal("sync"),
    configId: z.uuid(),
    requestId: z.uuid(),
  }),
  reportParameters
    .extend({
      mode: z.literal("sync-report"),
      configId: z.uuid(),
      requestId: z.uuid(),
    })
    .refine(validPeriod, periodError),
  reportParameters
    .extend({
      mode: z.literal("report"),
      snapshotId: z.uuid(),
      requestId: z.uuid(),
      progressWeek: z.never().optional(),
    })
    .refine(validPeriod, periodError),
  progressRun
    .extend({ mode: z.literal("report"), requestId: z.uuid() })
    .refine(validWeek),
]);
export type ManualRun = z.infer<typeof manualRunSchema>;
export type KrAnalysis = {
  krId: string;
  summary: string;
  signals: Record<"delay" | "resources" | "conflict" | "risk", string>;
  evidenceIds: string[];
};
export type Report = {
  meetingFocus?: import("./meeting-focus").MeetingFocus;
  editedAt?: string;
  sourceReportId?: string;
  snapshotId: string;
  source: string;
  extractedAt: string;
  generatedAt: string;
  run: Omit<Run, "statuses"> & {
    statuses: string[] | "all";
    weekVersionId?: string;
    syncRunId?: string;
    ruleNumber?: number;
    previousReportId?: string | null;
    contentSnapshotId?: string;
  };
  workflowVersion: number;
  instructionVersion?: number;
  model: string;
  stats: {
    total: number;
    filled: number;
    missing: number;
    logCount: number;
    rate: number | null;
  };
  owners: { name: string; total: number; filled: number }[];
  missing: Node[];
  entries: {
    node: Node;
    logs: ProgressLog[];
    analysis: KrAnalysis;
    reportedProgress?: number;
  }[];
  focus: string[];
};

export type StoredReport = Omit<Report, "stats"> & {
  stats: Report["stats"] | null;
  gaps?: import("./okr-coverage").Gap[];
};

export const reportScheduleSchema = z
  .object({
    enabled: z.boolean(),
    frequency: z.enum(["daily", "weekly"]),
    weekday: z.number().int().min(0).max(6),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    period: z.enum(["currentWeek", "previousWeek", "last7days"]),
    syncBefore: z.boolean(),
    modelId: z.union([z.uuid(), z.literal("")]),
    statuses: z.array(z.string()).min(1),
  })
  .refine((v) => !v.enabled || !!v.modelId, "启用定时生成前请选择模型");
export type ReportSchedule = z.infer<typeof reportScheduleSchema>;
