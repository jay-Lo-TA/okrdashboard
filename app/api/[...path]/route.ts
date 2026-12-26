import { handle } from "../../../lib/api";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
async function dispatch(
  req: Request,
  ctx: { params: Promise<{ path: string[] }> },
) {
  return handle(req, (await ctx.params).path);
}
export {
  dispatch as GET,
  dispatch as POST,
  dispatch as PATCH,
  dispatch as DELETE,
};
