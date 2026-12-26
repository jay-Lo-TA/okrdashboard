import { randomUUID } from "node:crypto";
import { revokeSessions } from "../lib/auth";
import { pool, transaction } from "../lib/db";
import { hashPassword } from "../lib/security";
const password = process.env.ADMIN_PASSWORD || "",
  username = process.env.ADMIN_USERNAME || "admin";
if (password.length < 12) throw new Error("ADMIN_PASSWORD 至少 12 个字符");
await transaction(async (c) => {
  const {
    rows: [account],
  } = await c.query(
    `INSERT INTO admins(id,username,password_hash,role) VALUES($1,$2,$3,'admin')
     ON CONFLICT(username) DO UPDATE SET password_hash=EXCLUDED.password_hash
     WHERE admins.role='admin' RETURNING id`,
    [randomUUID(), username, hashPassword(password)],
  );
  if (!account) throw new Error("已有同名成员，无法创建管理员");
  await revokeSessions(account.id, c);
});
console.log("管理员已创建/更新，已有会话已注销");
await pool.end();
