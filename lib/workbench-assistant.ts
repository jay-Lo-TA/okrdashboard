import { z } from "zod";
import { HttpError } from "./auth";
import { query } from "./db";
import { chat } from "./model-client";
import { reportPeriod } from "./schedule-time";
import { displayLabel } from "../public/report-view.js";
import { statistics } from "./reports";
import type { Graph, ProgressLog } from "./types";

const dateRange = z
  .object({ start: z.iso.date(), end: z.iso.date() })
  .strict()
  .refine(({ start, end }) => start <= end);
const period = z.union([
  z.enum(["currentWeek", "previousWeek", "last7days"]),
  dateRange,
]);
const reference = z.string().trim().min(1).max(120);
const statusFilter = z.union([
  z.literal("all"),
  z.array(z.string().trim().max(60)).min(1).max(20),
]);
export const coverageRequest = z
  .object({
    period: period.optional(),
    statuses: statusFilter.optional(),
  })
  .strict();
const inboxRequest = z
  .object({
    action: z.literal("inbox"),
    filter: z.enum(["active", "failed", "review", "all"]),
  })
  .strict();
const interpretation = z.discriminatedUnion("action", [
  coverageRequest.extend({ action: z.literal("coverage") }),
  inboxRequest,
  z
    .object({ action: z.literal("sync"), source: reference.optional() })
    .strict(),
  z
    .object({
      action: z.literal(["report", "sync-report"]),
      period: period.optional(),
      model: reference.optional(),
      source: reference.optional(),
      snapshot: reference.optional(),
      statuses: statusFilter.optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("preview"),
      scope: z.enum(["draft", "published", "any"]),
      period: period.optional(),
      reportId: z.uuid().optional(),
      latest: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("clarify"),
      field: z.enum(["task", "period", "report"]),
    })
    .strict(),
]);
type Range = z.infer<typeof dateRange>;
type Interpretation = z.infer<typeof interpretation>;
export type TaskSuggestion =
  | Extract<Interpretation, { action: "sync" }>
  | (Omit<
      Extract<Interpretation, { action: "report" | "sync-report" }>,
      "period"
    > & { period: Range });
export type ReportCandidate = {
  id: string;
  start: string;
  end: string;
  model: string;
  created_at: string;
  published: boolean;
  was_published: boolean;
};
export type AssistantResult =
  | { kind: "coverage"; data: Awaited<ReturnType<typeof getCoverage>> }
  | { kind: "inbox"; filter: z.infer<typeof inboxRequest>["filter"] }
  | { kind: "task"; plan: TaskSuggestion }
  | { kind: "preview"; candidates: ReportCandidate[] }
  | { kind: "clarify"; field: "task" | "period" | "report" };

export const instructionRequest = z.object({
  text: z.string().trim().min(1, "请输入任务指令").max(600, "指令最多 600 字"),
  modelId: z.uuid(),
  previous: z.string().trim().min(1).max(600).optional(),
});

export async function getCoverage(input: z.infer<typeof coverageRequest>) {
  const [snapshot] = await query<{
    id: string;
    graph: Graph;
    logs: ProgressLog[];
    extracted: string;
  }>(
    `SELECT s.id, s.data->'graph' AS graph, s.data->'logs' AS logs,
       coalesce(s.data->>'extractedAt',s.created_at::text) AS extracted
     FROM app_state a JOIN snapshots s ON a.snapshot_id=s.id WHERE a.id=1`,
  );
  if (!snapshot) throw new HttpError(409, "还没有快照，请先同步飞书。");
  const dates =
    typeof input.period === "object"
      ? input.period
      : reportPeriod(input.period ?? "currentWeek", new Date());
  const available = new Set(
    Object.values(snapshot.graph.nodes)
      .filter((node) => node.type === "k")
      .map((node) => node.status),
  );
  const statuses =
    input.statuses === "all"
      ? [...available]
      : [...new Set(input.statuses ?? ["进行中"])];
  if (input.statuses && statuses.some((status) => !available.has(status)))
    throw new HttpError(400, "快照中找不到指定状态，请核对 KR 状态后再查。");
  const { stats, missing } = statistics(snapshot, { ...dates, statuses });
  const labels = new Map(
    Object.values(snapshot.graph.nodes).map((node) => [node.id, node.title]),
  );
  return {
    snapshotId: snapshot.id,
    extracted: snapshot.extracted,
    ...dates,
    statuses,
    stats,
    missing: missing.map(({ owner, title }) => ({
      owner: displayLabel(owner, labels),
      title: displayLabel(title, labels),
    })),
  };
}

const prompt = `你为 OKR 管理后台识别一条用户操作指令。只返回 JSON 对象，不要解释、不调用工具、不返回 URL、命令、凭据或任何 schema 之外的字段。
可返回的 action 与字段：
- "coverage"：查看填报情况、填写率、未填写 KR 或谁还没填。可带 period、statuses，默认进行中，仅查现有快照。
- "inbox"：查询任务进度、失败原因、待审阅草稿列表。filter 必填，可选 active（运行中）、failed（失败、暂停或请求继续）、review（待审阅）、all（全部任务）。继续生成由用户选择对应的任务按钮。
若有 previous，它是同一轮等待澄清的原始指令，instruction 是补充信息。按新信息修正原意，明确换任务时以新指令为准。
- "sync"：仅同步飞书，可带 source。
- "sync-report"：同步后用新快照生成草稿。用户同时要求同步和生成时选择此项。
- "report"：用已有快照生成草稿。用户只要求生成时选择此项。
后两项可带 period、model、statuses；sync-report 可带 source，report 可带 snapshot。
period 只允许 "currentWeek"（本周）、"previousWeek"（上周）、"last7days"（最近七天）或 {"start":"YYYY-MM-DD","end":"YYYY-MM-DD"}，首尾均含。未指定周期时省略；含糊的周期应澄清。以上海日期为准。
source、model、snapshot 只复制用户明确写出的名称、版本或 ID。用户只说「飞书」「已有快照」「最新快照」而没有点名时省略。snapshot 可用明确的快照日期 YYYY-MM-DD。statuses 用用户实际写出的状态数组，「全部状态」用 "all"。未指定的可选字段全部省略。
- "preview"：查找一份已存在的报告，包括「发布这份周报」类指令。必填 scope，发布请求默认 "draft"，明确查看已发布用 "published"，一般查看用 "any"。可用 period、reportId（只有原文明确给出 UUID 才填）、latest（只有明确要求最新版本或最近生成时才填 true）。「这份」本身不代表最新。没有标题或日期时可省略 period，由系统核对候选报告。
- "clarify"：需要管理员补充时返回 field，含糊周期用 "period"，多个互相冲突的操作或不支持的操作用 "task"，无法描述的报告指代用 "report"。
示例 {"action":"sync-report","period":"previousWeek","statuses":["进行中"]}。
示例 {"action":"preview","scope":"draft","period":"previousWeek"}。
示例 {"action":"clarify","field":"period"}。`;

export async function prepareInstruction(
  text: string,
  modelId: string,
  signal?: AbortSignal,
  previous?: string,
): Promise<AssistantResult> {
  const [model] = await query(
    "SELECT data FROM configurations WHERE kind='model' AND id=$1",
    [modelId],
  );
  if (!model)
    throw new HttpError(
      409,
      "请先在「AI 模型」中保存模型连接，或使用快捷操作。",
    );
  const now = new Date();
  const today = reportPeriod("last7days", now).end;
  let parsed: Interpretation;
  try {
    const output = await chat(
      { ...model.data, thinking: "disabled" },
      [
        { role: "system", content: prompt },
        {
          role: "user",
          content: JSON.stringify({ today, previous, instruction: text }),
        },
      ],
      fetch,
      { structured: true, timeoutMs: 15000, signal },
    );
    const json = output.trim().replace(/^```(?:json)?\s*|\s*```$/gi, "");
    parsed = interpretation.parse(JSON.parse(json));
  } catch {
    throw new HttpError(
      502,
      "暂时无法解析指令。可以重试，或直接使用下方快捷操作。",
    );
  }
  if (parsed.action === "clarify")
    return { kind: "clarify", field: parsed.field };
  if (parsed.action === "inbox")
    return { kind: "inbox", filter: parsed.filter };
  if (parsed.action === "coverage")
    return { kind: "coverage", data: await getCoverage(parsed) };
  if (parsed.action === "sync") return { kind: "task", plan: parsed };
  const dates =
    typeof parsed.period === "string"
      ? reportPeriod(parsed.period, now)
      : parsed.period;
  if (parsed.action !== "preview")
    return {
      kind: "task",
      plan: { ...parsed, period: dates ?? reportPeriod("currentWeek", now) },
    };

  // The model can suggest a period, but an exact ID or a latest-version
  // selection must be supported by what the administrator typed.
  if (
    parsed.reportId &&
    ![previous, text].some((line) =>
      line?.toLowerCase().includes(parsed.reportId!.toLowerCase()),
    )
  )
    return { kind: "clarify", field: "report" };
  const newest =
    parsed.latest &&
    /最新|最近(?:生成|一份)|\blatest\b|most recent/i.test(text);
  const candidates = await query<ReportCandidate>(
    `SELECT id, created_at, start, "end", model, published, was_published
     FROM (
       SELECT r.id, r.created_at, r.data->'run'->>'start' AS start, r.data->'run'->>'end' AS "end",
              r.data->>'model' AS model, coalesce(s.report_id=r.id,false) AS published,
              (r.data ? 'editedAt' OR EXISTS(SELECT 1 FROM publications p WHERE p.report_id=r.id)) AS was_published
       FROM reports r CROSS JOIN app_state s WHERE s.id=1
     ) versions
     WHERE ($1::uuid IS NOT NULL AND id=$1) OR (
       $1::uuid IS NULL AND ($2::text IS NULL OR (start=$2 AND "end"=$3))
       AND ($4::text='any' OR ($4='draft' AND NOT published AND NOT was_published)
         OR ($4='published' AND (published OR was_published)))
     ) ORDER BY created_at DESC, id DESC LIMIT $5`,
    [
      parsed.reportId ?? null,
      dates?.start ?? null,
      dates?.end ?? null,
      parsed.scope,
      newest ? 1 : 20,
    ],
  );
  return { kind: "preview", candidates };
}
