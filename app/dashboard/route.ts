import { currentAccount, loginRedirect } from "../../lib/auth";
import { dashboard } from "../../lib/api";
import { renderDashboard } from "../../lib/render";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export async function GET(req: Request) {
  try {
    const account = await currentAccount(req);
    if (!account) return loginRedirect(req);
    const data = await dashboard();
    return new Response(
      await renderDashboard(
        data.snapshot?.graph || null,
        data.report?.data || null,
        data.sync,
        data.report?.id || "",
        false,
        false,
        account,
        data.snapshot?.id,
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
