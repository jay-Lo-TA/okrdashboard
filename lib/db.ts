import pg from "pg";
const globalDb = globalThis as unknown as { okrPool?: pg.Pool };
export const pool = (globalDb.okrPool ??= new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 8,
}));
pool.on("error", () => console.error("数据库空闲连接中断"));
export async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(
  sql: string,
  values: unknown[] = [],
) {
  return (await pool.query<T>(sql, values)).rows;
}
export async function transaction<T>(fn: (c: pg.PoolClient) => Promise<T>) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const r = await fn(c);
    await c.query("COMMIT");
    return r;
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}
export async function configuration(id: string, kind: string) {
  const [r] = await query(
    "SELECT * FROM configurations WHERE id=$1 AND kind=$2",
    [id, kind],
  );
  if (!r) throw new Error("配置不存在");
  return r;
}
export async function latest(kind: string) {
  return (
    await query(
      "SELECT * FROM configurations WHERE kind=$1 ORDER BY created_at DESC LIMIT 1",
      [kind],
    )
  )[0];
}
