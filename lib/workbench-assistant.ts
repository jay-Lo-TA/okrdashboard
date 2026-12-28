import { z } from "zod";
import type { PoolClient } from "pg";
import { HttpError } from "./auth";
import { query, transaction } from "./db";
import { chat } from "./model-client";
import { reportPeriod } from "./schedule-time";
import { displayLabel } from "../public/report-view.js";
import { readReportEvidence } from "./report-evidence";
import { progressWeekSchema, type Run } from "./types";
import { readWeekCalendar, type WeekPeriod } from "./week-calendar";
import type { reviewLabels } from "../public/report-format.js";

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
const dateRequest = z
  .object({
    snapshotId: z.uuid().optional(),
    period: period.optional(),
    statuses: statusFilter.optional(),
  })
  .strict();
const archiveFields = {
  weekVersionId: z.uuid().optional(),
  cutoffDate: z.iso.date().optional(),
};
export const coverageRequest = z.union([
  dateRequest,
  z.strictObject({ progressWeek: progressWeekSchema }),
  z.strictObject({ weekVersionId: z.uuid() }),
]);
const inboxRequest = z
  .object({
    action: z.literal("inbox"),
    filter: z.enum(["active", "failed", "review", "all"]),
  })
  .strict();
const interpretation = z.discriminatedUnion("action", [
  dateRequest.extend({ action: z.literal("coverage"), ...archiveFields }),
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
      ...archiveFields,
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
    > & { period: Range & Pick<Run, "progressWeek"> });
export type ReportCandidate = {
  id: string;
  start: string;
  end: string;
  model: string;
  created_at: string;
  published: boolean;
  was_published: boolean;
  weekVersionId?: string;
  review_status?: keyof typeof reviewLabels;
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

export const adminReports = `SELECT r.id,r.snapshot_id,w.id AS week_version_id,r.created_at,
  coalesce(w.stats,p.stats) AS stats,
  CASE WHEN w.id IS NULL THEN p.run ELSE p.run || jsonb_build_object('weekVersionId',w.id,'weekKind',w.kind) END AS run,
  coalesce(p.metadata->>'instructionVersion',p.metadata->>'workflowVersion') AS instruction_version,
  p.metadata->>'model' AS model,p.metadata->>'editedAt' AS edited_at,p.metadata->>'sourceReportId' AS source_report_id,
  w.read_started_at,w.observed_at,
  v.published,v.was_published,v.review_status,v.original_report_id,v.latest_report_id,v.revision_number
  FROM reports r JOIN report_pages p ON p.report_id=r.id JOIN report_review_state v ON v.id=r.id
  LEFT JOIN report_reconciliations a ON a.report_id=r.id AND a.classification='friday'
  LEFT JOIN okr_week_versions w ON w.id=coalesce(r.week_version_id,a.week_version_id)`;

export async function progressWeeks(c: PoolClient) {
  const [active] = (
    await c.query(
      `SELECT snapshot_id, source_key FROM app_state JOIN okr_snapshots USING(snapshot_id)
     WHERE id=1 AND source_key LIKE 'feishu:%'`,
    )
  ).rows;
  if (!active) throw new HttpError(409, "当前看板缺少可用的飞书快照");
  const calendar = await readWeekCalendar(c, active.source_key);
  const now = Date.now();
  const current = calendar.at(now);
  if (!current)
    throw new HttpError(409, "当前看板来源尚无有效统计周，请核对统计周设置");
  const bounds = ({ start, end }: WeekPeriod) => ({ start, end });
  const previous = calendar.previous(current);
  return {
    now,
    snapshotId: active.snapshot_id as string,
    currentWeek: bounds(current),
    previousWeek: previous && bounds(previous),
  };
}

export async function getCoverage(input: z.infer<typeof coverageRequest>) {
  return transaction(async (c) => {
    let nextBoundary: number | undefined;
    async function dates(
      request: Exclude<typeof input, { weekVersionId: string }>,
    ) {
      if ("progressWeek" in request) {
        const weeks = await progressWeeks(c);
        nextBoundary = Date.parse(weeks.currentWeek.end);
        const bounds = weeks[request.progressWeek];
        if (!bounds) throw new HttpError(409, "当前看板来源没有上一统计周");
        return {
          snapshotId: weeks.snapshotId,
          ...bounds,
          progressWeek: request.progressWeek,
        };
      }
      const snapshotId =
        request.snapshotId ??
        (await c.query("SELECT snapshot_id FROM app_state WHERE id=1")).rows[0]
          ?.snapshot_id;
      if (!snapshotId) throw new HttpError(409, "还没有快照，请先同步飞书。");
      const range =
        typeof request.period === "object"
          ? request.period
          : reportPeriod(request.period ?? "currentWeek", new Date());
      return { snapshotId, ...range, statuses: request.statuses };
    }
    const { period, snapshot, selection, statusesInGraph, legacy, purpose } =
      await readReportEvidence(
        c,
        "weekVersionId" in input ? input : await dates(input),
      );
    if (
      "statuses" in input &&
      input.statuses &&
      period.statuses.some((status) => !statusesInGraph.includes(status))
    )
      throw new HttpError(400, "快照中找不到指定状态，请核对 KR 状态后再查。");
    const labels = new Map(
      Object.values(snapshot.graph.nodes).map((n) => [n.id, n.title]),
    );
    const reports = period.weekVersionId
      ? (
          await c.query<{
            id: string;
            review_status: keyof typeof reviewLabels;
          }>(
            `SELECT id,review_status FROM (${adminReports}) versions WHERE week_version_id=$1 ORDER BY created_at DESC`,
            [period.weekVersionId],
          )
        ).rows
      : [];
    return {
      ...period,
      ...(nextBoundary && {
        refreshInMs: Math.max(0, nextBoundary - Date.now()),
      }),
      extracted: snapshot.extractedAt,
      legacy,
      purpose,
      reports,
      stats: selection.stats,
      missing: selection.missing.map(({ owner, title }) => ({
        owner: displayLabel(owner, labels),
        title: displayLabel(title, labels),
      })),
    };
  });
}

async function resolveWeek(cutoffDate: string) {
  const rows = await query(
    `SELECT id FROM okr_week_versions
    WHERE period_end=($1::date+time '07:00') AT TIME ZONE 'Asia/Shanghai' LIMIT 2`,
    [cutoffDate],
  );
  if (!rows.length)
    throw new HttpError(404, "该截止日没有周五留档，请核对日期。");
  if (rows.length > 1)
    throw new HttpError(
      409,
      "该截止日有多个留档版本，请在下方选择确切周版本。",
    );
  return rows[0].id as string;
}

const prompt = `你为 OKR 管理后台识别一条用户操作指令。只返回 JSON 对象，不要解释、不调用工具、不返回 URL、命令、凭据或任何 schema 之外的字段。
可返回的 action 与字段：
- "coverage"：查看填报情况、填写率、未填写 KR 或谁还没填。可带 period、statuses，默认进行中，仅查现有快照。指定快照时 snapshotId 只复制原文中的完整 UUID。若明确查周五留档，coverage 或 preview 只带原文的 weekVersionId（UUID）或截止周五的 cutoffDate（YYYY-MM-DD），不带 period、statuses、snapshotId。周五留档使用周五七点的精确时段。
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
  // A model can omit the requested version or misclassify a publication.
  // Never turn either into a new task or a current-snapshot estimate.
  const original = [previous, text]
    .filter(Boolean)
    .join(" ")
    .normalize("NFKC")
    .toLowerCase();
  const compact = original.replace(/\s+/g, "");
  const archiveRequested =
    /周版本|留档|(?:周|星期)五(?:早上|上午|早晨|早)?(?:0?7:00|[七7][点时])|周五(?:到|至)周五/.test(
      compact,
    );
  const published = /已(?:经)?发布|发布版/.test(compact);
  const publish = compact
    .replace(/(?:已(?:经)?|未|待)发布|发布版|发布记录/g, "")
    .includes("发布");
  if ((publish || published) && parsed.action !== "preview")
    return { kind: "clarify", field: "report" };
  let weekVersionId: string | undefined;
  if (parsed.action === "coverage" || parsed.action === "preview") {
    const { cutoffDate, weekVersionId: id } = parsed;
    if (id || cutoffDate) {
      if (
        !archiveRequested ||
        (id && !original.includes(id.toLowerCase())) ||
        (cutoffDate && !original.includes(cutoffDate)) ||
        (id && cutoffDate) ||
        parsed.period ||
        (parsed.action === "coverage" && (parsed.snapshotId || parsed.statuses))
      )
        return { kind: "clarify", field: "period" };
      weekVersionId = id ?? (await resolveWeek(cutoffDate!));
    }
  }
  if (archiveRequested && !weekVersionId)
    return { kind: "clarify", field: "period" };
  if (parsed.action === "inbox")
    return { kind: "inbox", filter: parsed.filter };
  if (parsed.action === "coverage") {
    if (
      (parsed.snapshotId &&
        !original.includes(parsed.snapshotId.toLowerCase())) ||
      (!parsed.snapshotId &&
        compact.includes("快照") &&
        /[a-f0-9-]{8,}/.test(original))
    )
      return { kind: "clarify", field: "period" };
    return {
      kind: "coverage",
      data: await getCoverage(weekVersionId ? { weekVersionId } : parsed),
    };
  }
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
    `SELECT id,created_at,run->>'start' AS start,run->>'end' AS "end",model,published,was_published,
       review_status,week_version_id AS "weekVersionId"
     FROM (${adminReports}) versions
     WHERE ($6::uuid IS NULL OR week_version_id=$6)
       AND ($1::uuid IS NULL OR id=$1)
       AND ($2::text IS NULL OR (run->>'start'=$2 AND run->>'end'=$3 AND week_version_id IS NULL))
       AND ($4::text='any' OR ($4='draft' AND review_status='pending')
         OR ($4='published' AND (published OR was_published)))
     ORDER BY created_at DESC, id DESC LIMIT $5`,
    [
      parsed.reportId ?? null,
      dates?.start ?? null,
      dates?.end ?? null,
      publish ? "draft" : published ? "published" : parsed.scope,
      newest ? 1 : 20,
      weekVersionId ?? null,
    ],
  );
  return { kind: "preview", candidates };
}
