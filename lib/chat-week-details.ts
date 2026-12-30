import type { BusinessClient } from "./query-db";
import { beijing } from "./chat-period";
import { ownerLabel, pin, source } from "./chat-weeks";
import type { WeekContext, WeekSource } from "./conversations";
import { focusLabels, meetingColumns } from "./meeting-focus";
import type { Due } from "./okr-coverage";
import type { ProgressLog } from "./types";
import {
  queryPeriodDetails,
  queryWeekSource,
  type queryWeekRange,
} from "./week-query";

type Published = Extract<
  Awaited<ReturnType<typeof queryWeekRange>>["weeks"][number],
  { status: "published" }
>;

function original(
  log: Pick<ProgressLog, "body" | "author" | "filledAt" | "createdAt"> & {
    reportedProgress?: number | null;
  },
) {
  const at = log.createdAt
    ? "创建 " + beijing(log.createdAt)
    : log.filledAt
      ? "首次有效填写 " + beijing(log.filledAt)
      : "";
  const body = log.body.trim()
    ? JSON.stringify(log.body) +
      (log.reportedProgress == null
        ? ""
        : `（日志自报进度 ${log.reportedProgress}%）`)
    : "正文为空，无法分析进展。";
  return `飞书原文（${at}，填报人 ${log.author || "未知"}）${body}`;
}

export async function answerPeriodDetails(
  db: BusinessClient,
  now: Date,
  question: string,
  w: Published,
  context: WeekContext,
  node: string | undefined,
  lines: string[],
  sources: WeekSource[],
) {
  const { owner, dept, view, details = [] } = context;
  const filter = { owner, dept };
  const ref = pin(w);
  const rows: (Due & { logIds: string[] })[] = [];
  const kind = view === "missing" || view === "filled" ? view : "all";
  if (w.stats)
    for (let offset = 0; ; offset += 100) {
      const page = await queryPeriodDetails(
        db,
        { ...ref, ...filter, kind, offset, limit: 100 },
        now,
      );
      if (!page || page.kind !== kind) return "该期来源已失效，请重新查询。";
      rows.push(...page.items);
      if (offset + page.limit >= page.total) break;
    }
  if (kind !== "all") {
    const label = kind === "missing" ? "未填" : "已填";
    for (const kr of rows) {
      lines.push(
        `截止${label} · ${kr.title}，负责人 ${ownerLabel(kr)}，部门 ${kr.dept || "未设置"}`,
      );
      sources.push(source(w, filter, kind, kr.id, undefined, kr.title));
    }
    if (!rows.length && w.stats?.total) lines.push(`没有${label}的 KR。`);
    if (!details.length) {
      if (!sources.length) sources.push(source(w, filter, kind));
      return;
    }
  }
  const page = details.some((d) => d !== "evidence")
    ? await queryWeekSource(db, ref, now)
    : null;
  const report = page?.report.data;
  const scoped =
    kind !== "all" || !!(owner || context.ownerName || dept !== undefined);
  const titles = new Map(rows.map((kr) => [kr.id, kr.title]));
  // A revision can add a KR absent from the frozen roster. Unfiltered
  // questions include that entry without changing the frozen numerator.
  if (!scoped)
    for (const { node } of report?.entries ?? [])
      titles.set(node.id, node.title);
  const token = question.match(/\bKR\s*([a-z\d_-]+)/i)?.[1] ?? node;
  const words: string[] = question.match(/[\w-]+/g) ?? [];
  const matches = [...titles].filter(([id, title]) =>
    token
      ? token === id || title.includes(token)
      : words.includes(id) || question.includes(title),
  );
  if (matches.length > 1) return "请指定要核对的一个 KR。";
  if (token && !matches.length && w.stats?.total)
    return "没有找到匹配的 KR，请核对名称。";
  const krId = (context.krId = matches[0]?.[0]);
  const includes = (id: string) =>
    (!scoped || titles.has(id)) && (!krId || krId === id);
  const publication = (id?: string, logId?: string): WeekSource => ({
    ...source(w, filter, "logs", id, logId, id ? titles.get(id) : undefined),
    section: "weekly",
  });
  if (details.includes("evidence") && w.stats && kind !== "missing") {
    const before = sources.length;
    for (let offset = 0; ; offset += 100) {
      const data = await queryPeriodDetails(
        db,
        { ...ref, ...filter, kind: "logs", krId, offset, limit: 100 },
        now,
      );
      if (!data || data.kind !== "logs") return "该期来源已失效，请重新查询。";
      for (const item of data.items) {
        const title = item.krIds.map((id) => titles.get(id)).join("、");
        const createdAt = "createdAt" in item ? item.createdAt : null;
        lines.push(
          `截止冻结依据 · ${title} · ${original({ ...item, createdAt })}`,
        );
        sources.push({
          ...source(
            w,
            filter,
            "logs",
            krId ?? item.krIds[0],
            item.recordId,
            title,
          ),
          ...(createdAt
            ? { createdAt }
            : item.filledAt && {
                filledAt: item.filledAt,
                filledAtPrecision: item.filledAtPrecision,
              }),
        });
      }
      if (offset + data.limit >= data.total) break;
    }
    if (sources.length === before) {
      lines.push("该范围没有截止时计入的日志。");
      sources.push(source(w, filter, "all", krId));
    }
  }

  if (report && page) {
    const entries = report.entries.filter((e) => includes(e.node.id));
    if (report.run.contentSnapshotId)
      lines.push("本版正文经主动更新，截止填写率与未填清单仍按冻结结果。");
    if (details.includes("focus")) {
      const before = sources.length;
      for (const key of meetingColumns)
        for (const item of report.meetingFocus?.[key] ?? []) {
          const id = item.krIds.find(includes);
          if (!id && (scoped || krId || item.krIds.length)) continue;
          const entry = entries.find((e) => e.node.id === id);
          if (!item.manual && entry && !entry.logs.some((l) => l.body.trim()))
            continue;
          lines.push(
            `会议重点 · ${focusLabels[key]} · ${JSON.stringify(item.text)}`,
          );
          const log = entry?.logs.find((l) =>
            item.evidenceIds.includes(l.recordId),
          );
          sources.push(publication(id, log?.recordId));
        }
      if (sources.length === before) lines.push("该范围没有已发布的会议重点。");
    }
    if (w.stats && (details.includes("body") || details.includes("analysis"))) {
      if (!entries.length) lines.push("该范围没有已发布的日志正文。");
      for (const { node, logs, analysis } of entries) {
        const { id, title } = node;
        if (report.missing.some((k) => k.id === id))
          lines.push(`${title} 截止未填，本版另有更新正文。`);
        if (details.includes("analysis")) {
          if (logs.some((l) => l.body.trim())) {
            const { delay, resources, conflict, risk } = analysis.signals;
            const signals = [
              ["延期", delay],
              ["资源", resources],
              ["冲突", conflict],
              ["风险", risk],
            ]
              .filter(([, s]) => s)
              .map(([k, s]) => k + " " + JSON.stringify(s));
            lines.push(
              `${title} · 已发布摘要 ${JSON.stringify(analysis.summary)}`,
              ...signals,
            );
          } else lines.push(`${title} · 正文为空，无法分析进展。`);
          sources.push(publication(id));
        }
        if (details.includes("body"))
          for (const log of logs) {
            lines.push(`${title} · 本版正文 · ${original(log)}`);
            sources.push({
              ...publication(id, log.recordId),
              ...(log.createdAt
                ? { createdAt: log.createdAt }
                : log.filledAt && {
                    filledAt: log.filledAt,
                    filledAtPrecision: log.filledAtPrecision,
                  }),
            });
          }
      }
    }
    if (details.includes("supplements")) {
      const confirmed = page.supplements.confirmed.filter(
        (log) => (!scoped && !krId) || log.krIds.some(includes),
      );
      lines.push(
        `所查范围已确认补填 ${confirmed.length} 条，不计入填写率。待核实仅显示全期数量。`,
      );
      for (const log of confirmed) {
        const names = log.krIds
          .filter(includes)
          .map((id) => titles.get(id) ?? id);
        lines.push(
          `${names.join("、") || "未关联 KR"} · ${log.businessDate} · ${log.author || "填报人未知"} · ${beijing(log.confirmedAt)} 确认 · ${log.body.trim() ? JSON.stringify(log.body) : "正文为空"}`,
        );
        sources.push({
          ...publication(undefined, log.recordId),
          anchor: "supplements",
          title: names.join("、"),
        });
      }
      if (!confirmed.length)
        sources.push({ ...publication(), anchor: "supplements" });
    }
  }
  if (!sources.length) sources.push(report ? publication() : source(w, filter));
}
