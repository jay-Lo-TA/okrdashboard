import { randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import { pool, query, transaction } from "./db";
import { digest, hashPassword, verifyPassword } from "./security";
export type Account = {
  id: string;
  username: string;
  role: "admin" | "member";
};
export function cookie(req: Pick<Request, "headers">) {
  return (
    (req.headers.get("cookie") || "")
      .split(";")
      .map((x) => x.trim())
      .find((x) => x.startsWith("okr_session="))
      ?.slice(12) || ""
  );
}
export async function getSession(token: string) {
  if (!token) return null;
  const [session] = await query<Account & { expiresAt: Date }>(
    `SELECT a.id,a.username,a.role,s.expires_at AS "expiresAt" FROM sessions s JOIN admins a ON a.id=s.admin_id
     WHERE s.token_hash=$1 AND s.expires_at>now() AND a.enabled AND NOT a.must_change_password`,
    [digest(token)],
  );
  return session ?? null;
}
export async function currentAccount(
  req: Pick<Request, "headers">,
): Promise<Account | null> {
  const session = await getSession(cookie(req));
  if (!session) return null;
  const { id, username, role } = session;
  return { id, username, role };
}
export async function requireAccount(req: Request) {
  const account = await currentAccount(req);
  if (!account) throw new HttpError(401, "请先登录");
  return account;
}
export async function admin(req: Request) {
  const account = await requireAccount(req);
  if (account.role !== "admin") throw new HttpError(403, "需要管理员权限");
  return account;
}
export function loginRedirect(req: Request) {
  const { pathname, search } = new URL(req.url);
  return new Response(null, {
    status: 307,
    headers: {
      Location: "/login?next=" + encodeURIComponent(pathname + search),
      "Cache-Control": "private, no-store",
    },
  });
}
export async function logout(req: Request) {
  checkOrigin(req);
  await query("DELETE FROM sessions WHERE token_hash=$1", [
    digest(cookie(req)),
  ]);
}
export async function revokeSessions(
  id: string,
  db: PoolClient | typeof pool = pool,
) {
  await db.query("DELETE FROM sessions WHERE admin_id=$1", [id]);
}
export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export function checkOrigin(req: Request) {
  const expected = process.env.APP_ORIGIN;
  if (!expected) throw new HttpError(503, "请配置 APP_ORIGIN");
  if (req.headers.get("origin") !== new URL(expected).origin)
    throw new HttpError(403, "请求来源不匹配");
}
export function checkNewPassword(value: string) {
  if (value.trim().length < 12 || value.length > 1000 || /[\0\r\n]/.test(value))
    throw new HttpError(
      400,
      "密码应为 12 至 1000 个字符，首尾空格不计入最短长度",
    );
}
export async function login(
  req: Request,
  username: string,
  password: string,
  requiredRole?: "admin",
  newPassword?: string,
) {
  checkOrigin(req);
  const key = digest(username.slice(0, 200));
  const [attempt] = await query(
    "INSERT INTO login_attempts(key,attempts) VALUES($1,1) ON CONFLICT(key) DO UPDATE SET attempts=CASE WHEN login_attempts.since<now()-interval '15 minutes' THEN 1 ELSE login_attempts.attempts+1 END,since=CASE WHEN login_attempts.since<now()-interval '15 minutes' THEN now() ELSE login_attempts.since END RETURNING attempts",
    [key],
  );
  if (attempt.attempts > 10)
    throw new HttpError(429, "登录尝试过多，请 15 分钟后重试");
  return transaction(async (c) => {
    const {
      rows: [account],
    } = await c.query(
      "SELECT id,role,password_hash,must_change_password FROM admins WHERE username=$1 AND enabled FOR UPDATE",
      [username],
    );
    if (!account || !verifyPassword(password, account.password_hash))
      throw new HttpError(401, "账号或密码错误");
    if (requiredRole && account.role !== requiredRole)
      throw new HttpError(403, "需要管理员权限");
    if (account.must_change_password && newPassword === undefined)
      throw new HttpError(409, "首次登录，请先修改初始密码");
    if (newPassword !== undefined) {
      checkNewPassword(newPassword);
      if (password === newPassword)
        throw new HttpError(400, "新密码不能与当前密码相同");
      await c.query(
        "UPDATE admins SET password_hash=$1,must_change_password=false WHERE id=$2",
        [hashPassword(newPassword), account.id],
      );
      await revokeSessions(account.id, c);
    }
    await c.query("DELETE FROM login_attempts WHERE key=$1", [key]);
    const token = randomBytes(32).toString("hex");
    await c.query(
      "INSERT INTO sessions(token_hash,admin_id,expires_at) VALUES($1,$2,now()+interval '12 hours')",
      [digest(token), account.id],
    );
    return token;
  });
}
export function sessionCookie(value: string, clear = false) {
  return `okr_session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${clear ? 0 : 43200}${process.env.APP_ORIGIN?.startsWith("https:") ? "; Secure" : ""}`;
}
