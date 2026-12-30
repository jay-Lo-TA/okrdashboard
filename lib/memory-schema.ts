// Resolve on the connection that will execute the statement. The identifier
// also appears inside the dollar-quoted SQL body in migration 034.
export async function memorySchema(db: {
  query(sql: string): Promise<{ rows: unknown[] }>;
}) {
  const { rows } = await db.query(
    `SELECT pg_catalog.quote_ident(pg_catalog.current_schema()) AS name
     WHERE pg_catalog.cardinality(pg_catalog.current_schemas(false)) = 1`,
  );
  const schema = (rows[0] as { name: string } | undefined)?.name;
  if (!schema || schema.includes("$$"))
    throw new Error("无法确定记忆表所在的独立模式");
  return schema;
}
