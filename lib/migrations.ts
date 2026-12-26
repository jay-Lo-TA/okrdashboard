import { readFile, readdir } from "node:fs/promises";

type MigrationConnection = {
  query(sql: string, values?: string[]): Promise<{ rows: unknown[] }>;
  exec(sql: string): Promise<unknown>;
};

// Call inside a transaction so a failed migration leaves the schema and ledger unchanged.
export async function applyMigrations(
  db: MigrationConnection,
  onApplied?: (name: string) => void,
) {
  await db.query("SELECT pg_advisory_xact_lock(726451)");
  await db.query(
    "CREATE TABLE IF NOT EXISTS schema_migrations(name text PRIMARY KEY)",
  );
  const files = await readdir("migrations");
  for (const name of files.filter((file) => file.endsWith(".sql")).sort()) {
    const applied = await db.query(
      "SELECT 1 FROM schema_migrations WHERE name=$1",
      [name],
    );
    if (applied.rows.length) continue;
    await db.exec(await readFile(`migrations/${name}`, "utf8"));
    await db.query("INSERT INTO schema_migrations VALUES($1)", [name]);
    onApplied?.(name);
  }
}
