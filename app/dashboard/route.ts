import { z } from "zod";
import { currentAccount, loginRedirect } from "../../lib/auth";
import { dashboard } from "../../lib/api";
import { transaction } from "../../lib/db";
import { renderDashboard } from "../../lib/render";
import { querySourceReports } from "../../lib/week-query";
import { memberCalendar } from "../../lib/week-history";
import { weekReportPath, weekSourcePath } from "../../public/report-format.js";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Old report links name only the publication and its anchor. Preserve current
// report navigation, and recover an older Friday binding only by that same ID.
async function historicalWeek(params: URLSearchParams, current?: string) {
  const id = params.get("version");
  const anchor = params.get("anchor");
  if (
    params.size !== 3 ||
    params.get("view") !== "report" ||
    !id ||
    id === current ||
    !z.uuid().safeParse(id).success ||
    !anchor
  )
    return;
  const krId = anchor.startsWith("report-kr-")
    ? anchor.slice("report-kr-".length)
    : undefined;
  if (!krId && anchor !== "top" && anchor !== "missing") return;
  const report = (await transaction((c) => querySourceReports(c, [id]))).get(
    id,
  );
  if (!report?.week || !report.end?.includes("T")) return;
  if (report.week.ruleNumber)
    return weekReportPath({ ...report.week, anchor, krId });
  return weekSourcePath({
    ...report.week,
    kind: krId ? "filled" : anchor === "missing" ? "missing" : "all",
    krId,
  });
}

export async function GET(req: Request) {
  try {
    const account = await currentAccount(req);
    if (!account) return loginRedirect(req);
    const [data, weekly] = await Promise.all([
      dashboard(account.role),
      transaction(async (c) => !!(await memberCalendar(c))?.rules.length),
    ]);
    const params = new URL(req.url).searchParams;
    const source = await historicalWeek(
      params,
      weekly && data.report?.page.weekVersionId ? undefined : data.report?.id,
    );
    if (source)
      return new Response(null, {
        status: 307,
        headers: { Location: source, "Cache-Control": "private, no-store" },
      });
    // A weekly source is resolved separately against its exact publication.
    const daily =
      (params.get("section") ??
        (weekly && !params.has("anchor") ? "weekly" : "daily")) === "daily";
    const report = daily ? data.report : null;
    return new Response(
      await renderDashboard(
        data.snapshot?.graph || null,
        report?.data || null,
        data.sync,
        report?.id || "",
        false,
        false,
        account,
        data.snapshot?.id,
        report?.page,
        weekly
          ? { legacyCurrent: !!data.report?.page.weekVersionId }
          : undefined,
      ),
      {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        },
      },
    );
  } catch {
    return new Response(
      '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>OKR Dashboard</title><body style="font:16px sans-serif;padding:60px;background:#f3f4f6"><h1><a href="/" style="color:inherit">OKR Dashboard</a></h1><p>服务尚未就绪，请检查数据库连接并执行迁移。</p><a href="">重试</a></body></html>',
      {
        status: 503,
        headers: {
          "Cache-Control": "private, no-store",
          "Content-Type": "text/html; charset=utf-8",
        },
      },
    );
  }
}
