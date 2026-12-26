import { admin, HttpError, loginRedirect } from "../../../lib/auth";
import { query } from "../../../lib/db";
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
    const [r] = await query(
      "SELECT r.*, (s.report_id=r.id) AS published FROM reports r CROSS JOIN app_state s WHERE r.id=$1",
      [id],
    );
    if (!r) return new Response("报告不存在", { status: 404 });
    const [s] = await query("SELECT data FROM snapshots WHERE id=$1", [
      r.snapshot_id,
    ]);
    const html = await renderDashboard(
      s.data.graph,
      r.data,
      undefined,
      r.id,
      true,
      r.published,
      account,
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
