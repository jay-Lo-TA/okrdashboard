import { z } from "zod";
import type { Account } from "./auth";
import { queryBusiness } from "./query-db";

export const labels = {
  nodes: "OKR 目标与 KR",
  relations: "OKR 关系",
  people: "人员与组织",
  statistics: "填报统计",
  logs: "进度日志明细",
  analysis: "已发布报告分析",
  progress: "未发布当期进度",
};
type Category = keyof typeof labels;
const id = z.string().trim().min(1);
const graph = { snapshotId: z.uuid(), nodeId: id };
const report = { reportId: z.uuid() };
const field = z
  .string()
  .max(200)
  .refine((s) => s.trim() === s && !s.includes("\0"));
const request = z.union([
  z.strictObject({ kind: z.enum(["node", "relations", "people"]), ...graph }),
  z.strictObject({
    kind: z.literal("people"),
    snapshotId: z.uuid(),
    owner: id,
  }),
  z.strictObject({
    kind: z.literal("people"),
    snapshotId: z.uuid(),
    dept: field,
  }),
  z.strictObject({
    kind: z.literal("statistics"),
    ...report,
    owner: z
      .union([z.enum(["unknown", "unassigned"]), field.regex(/^person:\S+$/)])
      .optional(),
    dept: field.optional(),
  }),
  z.strictObject({
    kind: z.enum(["analysis", "focus"]),
    ...report,
  }),
  z.strictObject({
    kind: z.enum(["logs", "authors"]),
    ...report,
    logId: id.optional(),
  }),
  z.strictObject({ kind: z.literal("progress"), ...graph, ...report }),
]);
type Request = z.infer<typeof request>;

// Server only. Bind these to the turn, never to a model or a client payload.
// verify must check the live session, conversation ownership and original
// business grant for this exact source and operation. Return null on revocation.
export type ChatAccess = {
  accountId: string;
  scene: "chat" | "quick" | "risk";
  published: readonly Category[];
  verify: (
    request: Readonly<Request>,
  ) => Promise<Pick<Account, "id" | "role"> | null>;
};

const node = {
  snapshot_id: z.uuid(),
  observed_at: z.date(),
  record_id: id,
  kind: z.enum(["o", "k"]),
};
const people = z.object({
  snapshot_id: z.uuid(),
  record_id: id,
  owner: z.string(),
  assistants: z.string(),
  dept: z.string(),
  owner_ids: z.array(id),
});
const link = { report_id: z.uuid(), kr_id: id, log_id: id };
const log = {
  ...link,
  filled_at: z.date().nullable(),
  reported_progress: z.number().nullable(),
};
const period = { period_start: z.date(), period_end: z.date() };
const progress = z.object({
  ...link,
  snapshot_id: z.uuid(),
  reported_progress: z.number().nullable(),
  business_ms: z.string().regex(/^\d+$/),
  ...period,
});
const numeric = z
  .string()
  .regex(/^\d+(\.\d+)?$/)
  .nullable();
const fields = {
  nodes: z.object({
    ...node,
    title: z.string(),
    status: z.string(),
    progress: z.string(),
  }),
  nodeFacts: z.object({
    ...node,
    progress: z
      .string()
      .regex(/^\d+(\.\d+)?%?$/)
      .nullable(),
  }),
  edges: z.object({ snapshot_id: z.uuid(), parent_id: id, child_id: id }),
  people,
  byOwner: people,
  byDepartment: people,
  statistics: z.object({
    report_id: z.uuid(),
    week_version_id: z.uuid().nullable(),
    period_start: z.date().nullable(),
    period_end: z.date().nullable(),
    published_at: z.date(),
    total: numeric,
    filled: numeric,
    missing: numeric,
    rate: numeric,
  }),
  logs: z.object({ ...log, body: z.string() }),
  logFacts: z.object(log),
  authors: z.object({ ...link, author: z.string() }),
  analysis: z.object({
    report_id: z.uuid(),
    kr_id: id,
    summary: z.string().nullable(),
    risk: z.string().nullable(),
  }),
  focus: z.object({
    report_id: z.uuid(),
    category: z.enum(["risks", "resources", "changes"]),
    item: z.string(),
  }),
  progress: progress.extend({ body: z.string() }),
  progressFacts: progress,
};

// Free text can quote other evidence. Select a narrower projection in SQL
// where possible. A report-wide roster of hits also discloses coverage.
export const mixed: Category[] = [
  "nodes",
  "relations",
  "people",
  "statistics",
  "logs",
  "analysis",
];
function plan(r: Request, enabled: Set<Category>) {
  let pin: Parameters<typeof queryBusiness>[2];
  if ("snapshotId" in r)
    pin = {
      snapshotId: r.snapshotId,
      ...(r.kind === "progress" && { reportId: r.reportId }),
    };
  else if ("logId" in r && r.logId) pin = { logId: r.logId };
  else if (
    r.kind === "statistics" &&
    (r.owner !== undefined || r.dept !== undefined)
  )
    pin = { owner: r.owner, dept: r.dept };

  function select(
    operation: keyof typeof fields,
    key: string,
    categories: Category[],
    omitted: Category[] = [],
  ) {
    return { operation, key, categories, omitted, pin };
  }
  switch (r.kind) {
    case "node": {
      const omitted = mixed.filter((c) => c !== "nodes" && !enabled.has(c));
      return omitted.length
        ? select("nodeFacts", r.nodeId, ["nodes"], omitted)
        : select("nodes", r.nodeId, mixed);
    }
    case "relations":
      return select("edges", r.nodeId, ["relations"]);
    case "people":
      return "owner" in r
        ? select("byOwner", r.owner, ["people"])
        : "dept" in r
          ? select("byDepartment", r.dept, ["people"])
          : select("people", r.nodeId, ["people"]);
    case "statistics":
      return select(
        "statistics",
        r.reportId,
        pin ? ["people", "statistics"] : ["statistics"],
      );
    case "logs": {
      const required: Category[] = r.logId ? ["logs"] : ["statistics", "logs"];
      const omitted = mixed.filter(
        (c) => !required.includes(c) && !enabled.has(c),
      );
      return omitted.length
        ? select("logFacts", r.reportId, required, omitted)
        : select("logs", r.reportId, mixed);
    }
    case "authors":
      return select(
        "authors",
        r.reportId,
        r.logId ? ["people", "logs"] : ["people", "statistics", "logs"],
      );
    case "analysis":
    case "focus":
      return select(r.kind, r.reportId, mixed);
    case "progress": {
      const omitted = mixed.filter((c) => !enabled.has(c) && c !== "logs");
      return omitted.length
        ? select("progressFacts", r.nodeId, ["logs", "progress"], omitted)
        : select("progress", r.nodeId, [...mixed, "progress"]);
    }
  }
}

export function notice(categories: Category[]) {
  return categories.map((c) => labels[c]).join("、") + "未开放。";
}

// One independently answerable item per call. Never replace a refused
// statistic with a detail query or a refused filter with an unfiltered read.
export async function queryChatData(access: ChatAccess, input: Request) {
  const denied = { status: "denied" } as const;
  try {
    const { accountId, scene, published, verify } = access;
    const parsed = request.safeParse(input);
    if (
      !parsed.success ||
      !z.uuid().safeParse(accountId).success ||
      !["chat", "quick", "risk"].includes(scene) ||
      !Array.isArray(published) ||
      !published.every((c) => typeof c === "string" && Object.hasOwn(labels, c))
    )
      return denied;
    const r = Object.freeze(parsed.data);
    if (scene === "quick" && r.kind !== "statistics") return denied;
    if (r.kind === "progress" && scene !== "risk") return denied;
    const enabled = new Set<Category>(published);
    const { operation, key, categories, omitted, pin } = plan(r, enabled);
    async function authorized() {
      const user = await verify(r);
      return (
        user?.id === accountId &&
        (user.role === "admin" ||
          (user.role === "member" && r.kind !== "progress"))
      );
    }
    if (!(await authorized())) return denied;
    const missing = categories.filter((c) => !enabled.has(c));
    if (missing.length)
      return { status: "closed", message: notice(missing) } as const;
    const rows = fields[operation]
      .array()
      .parse(await queryBusiness(operation, key, pin));
    if (!(await authorized())) return denied;
    if (!rows.length) return { status: "empty" } as const;
    for (const row of rows) {
      if (
        ("snapshotId" in r &&
          (!("snapshot_id" in row) || row.snapshot_id !== r.snapshotId)) ||
        ("reportId" in r &&
          (!("report_id" in row) || row.report_id !== r.reportId)) ||
        ("logId" in r &&
          r.logId &&
          (!("log_id" in row) || row.log_id !== r.logId)) ||
        ("nodeId" in r &&
          ("record_id" in row
            ? row.record_id !== r.nodeId
            : "parent_id" in row
              ? row.parent_id !== r.nodeId && row.child_id !== r.nodeId
              : !("kr_id" in row) || row.kr_id !== r.nodeId))
      )
        return denied;
      if ("total" in row && row.total === null)
        return { status: "empty" } as const;
    }
    const source = {
      kind: r.kind,
      versionId: "reportId" in r ? r.reportId : r.snapshotId,
      ...(r.kind === "progress" && { snapshotId: r.snapshotId }),
      categories: [...categories],
    };
    return {
      status: "ok",
      rows,
      source,
      ...(omitted.length > 0 && { message: notice(omitted) }),
    } as const;
  } catch {
    return { status: "unavailable" } as const;
  }
}
