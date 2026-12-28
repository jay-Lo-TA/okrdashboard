import { admin, HttpError, loginRedirect } from "../../../lib/auth";
import { transaction } from "../../../lib/db";
import { readReportPage } from "../../../lib/report-page";
import { readSnapshotGraph } from "../../../lib/okr-graph";
import { renderDashboard } from "../../../lib/render";
export const dynamic = "force-dynamic";
export async function GET(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  try {
    const account = await admin(req);
    const { id } = await ctx.params;
    if (!/^[\da-f-]{36}$/i.test(id))
      return new Response("无效 ID", { status: 400 });
    const r = await transaction((c) => readReportPage(c, id, "preview"));
    if (!r) return new Response("报告不存在", { status: 404 });
    const graph =
      r.snapshotId && r.page.week?.status !== "gap"
        ? await transaction((c) => readSnapshotGraph(c, r.snapshotId!, "admin"))
        : null;
    const html = await renderDashboard(
      graph,
      r.data,
      undefined,
      r.id,
      true,
      r.published,
      account,
      r.snapshotId ?? undefined,
      r.page,
    );
    return new Response(
      html.replace(
        "</body>",
        '<script>document.getElementById("report-tab").click()</script></body>',
      ),
      {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "private, no-store",
        },
      },
    );
  } catch (error) {
    if (error instanceof HttpError && error.status === 401)
      return loginRedirect(req);
    const denied = error instanceof HttpError && error.status === 403;
    return new Response(denied ? "无权查看此报告" : "报告暂不可用", {
      status: denied ? 403 : 503,
      headers: { "Cache-Control": "private, no-store" },
    });
  }
}
