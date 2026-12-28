import { readFile } from "node:fs/promises";
import { escapeHtml as h, safeJson } from "./security";
import { graphView } from "./okr-graph";
import type { Account } from "./auth";
import type { StoredReport as Report, Graph } from "./types";
import { renderReport as displayReport, stamp } from "../public/report-view.js";
import { reportPage, type ReportPage } from "./report-page";
export function renderReport(
  report: Report | null,
  meetingOnly = false,
  page?: ReportPage,
) {
  return displayReport(
    report,
    meetingOnly,
    page ?? (report ? reportPage(report) : undefined),
  );
}
function sessionScript({ id, role }: Pick<Account, "id" | "role">) {
  return `<script type="module">
    import { watchSession, signOut } from "/session.js";
    watchSession(${safeJson(id)}, ${safeJson(role)});
    document.querySelector(".sign-out")?.addEventListener("click", () =>
      signOut().catch(() => alert("退出失败，请重试"))
    );
  </script>`;
}

export async function renderDashboard(
  graph: Graph | null,
  report: Report | null,
  sync?: { status: string; error?: string },
  reportId?: string,
  preview = false,
  published = false,
  account?: Account,
  snapshotId?: string,
  page?: ReportPage,
  weekly?: { legacyCurrent: boolean },
) {
  const template = await readFile("assets/dashboard.html", "utf8");
  const empty: Graph = {
    nodes: {},
    roots: [],
    edgeCount: 0,
    sharedCount: 0,
    snapshot: {},
  };
  const d = graph || empty,
    nodes = Object.values(d.nodes),
    source = String(d.snapshot.source || "");
  const summary = graph
    ? `${nodes.filter((n) => n.type === "o").length} 个 O · ${nodes.filter((n) => n.type === "k").length} 个 KR / 最近成功同步：${stamp(String(d.snapshot.extractedAt))}`
    : "尚未同步飞书数据 · 请管理员配置数据源并手动拉取";
  const note = `按记录 ID 关联；共享 KR 在各路径展示。拖动节点仅调整位置。 ${source ? `<a href="${h(source)}" target="_blank" rel="noopener">原始表格</a>` : ""}${sync?.status === "failed" || sync?.status === "interrupted" ? `<span role="status"> 本次同步失败：${h(sync.error)}</span>` : ""}`;
  const isAdmin = account?.role === "admin";
  return template
    .replace("__SYNC_VIEW__", () => String(!!account && !preview))
    .replace("__REPORT_DEFAULT__", weekly ? "weekly" : "daily")
    .replace(
      "__DAILY_LABEL__",
      !weekly ? "当期报告" : weekly.legacyCurrent ? "原当期报告" : "按日报告",
    )
    .replace("__WEEK_STYLE__", () =>
      account && !preview
        ? '<link rel="stylesheet" href="/report-weeks.css">'
        : "",
    )
    .replace("__SNAPSHOT_ID__", () => safeJson(snapshotId || ""))
    .replace(
      "__ACCOUNT_ACTIONS__",
      () =>
        (account && !preview
          ? '<a class="chat-link" href="/">返回对话</a>'
          : "") +
        (isAdmin && !preview
          ? '<a class="admin-link" href="/admin">管理后台</a>'
          : "") +
        (account ? '<button type="button" class="sign-out">退出</button>' : ""),
    )
    .replace("__DATASET__", () => safeJson("filters" in d ? d : graphView(d)))
    .replace("__SUMMARY__", () => h(summary))
    .replace("__SOURCE__", () => note)
    .replace("__REPORT__", () => renderReport(report, false, page))
    .replace("__REPORT_ID__", () => h(reportId || ""))
    .replace("__REPORT_PREVIEW__", () => String(preview))
    .replace("__PREVIEW_BAR__", () =>
      preview && reportId
        ? `<section class="preview-bar" aria-label="报告复核">
           <a href="/admin">返回工作台</a>
           <div class="review-version">
             <strong>${published ? "当前已发布" : "报告预览"}</strong>
             <div class="review-period"></div>
           </div>
           <div class="review-actions">
             <button type="button" data-action="history" hidden>查看修改</button>
             <button type="button" data-action="current" hidden>设为当前周报</button>
             <button type="button" data-action="update" hidden>更新本期周报</button>
             <button type="button" data-action="edit" hidden>编辑草稿</button>
             <button type="button" data-action="cancel" hidden>取消编辑</button>
             <button type="button" data-action="save" hidden>保存草稿</button>
             <button type="button" data-action="publish" hidden>确认复核并发布</button>
           </div>
           <p role="status">正在读取复核版本…</p>
           <p role="alert" hidden></p>
         </section>`
        : "",
    )
    .replace(
      "__REPORT_CLIENT__",
      () =>
        (account ? sessionScript(account) : "") +
        '<script type="module" src="/meeting-focus-details.js"></script><script type="module" src="/report-export.js"></script>' +
        (preview
          ? '<script type="module" src="/report-publish.js"></script>'
          : reportId !== undefined
            ? '<script type="module" src="/report-client.js"></script>' +
              (isAdmin
                ? '<script type="module" src="/meeting-focus-editor.js"></script>'
                : "")
            : ""),
    );
}

export async function renderTrialPreview(
  report: Report,
  meetingOnly: boolean,
  label: string,
  adminId: string,
  page: ReportPage,
) {
  const template = await readFile("assets/dashboard.html", "utf8");
  const style = template.slice(
    template.indexOf("<style>"),
    template.lastIndexOf("</style>") + 8,
  );
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>测试预览 · ${h(label)}</title>${style}
    <style>.trial-title{padding:12px var(--gutter);background:var(--soft);color:var(--accent)}
      #report-view .report-download-button{display:none}</style></head>
    <body><header class="trial-title"><strong>测试预览 · ${h(label)}</strong>　仅供核对，未生成正式报告</header>
    <section id="report-view">${renderReport(report, meetingOnly, page)}</section>
    ${sessionScript({ id: adminId, role: "admin" })}
    <script type="module" src="/meeting-focus-details.js"></script>
    ${meetingOnly ? "" : '<script type="module" src="/report-export.js"></script>'}</body></html>`;
}
