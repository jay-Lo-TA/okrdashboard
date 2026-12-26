import { pool, transaction } from "../lib/db";
import { applyMigrations } from "../lib/migrations";

try {
  await transaction((c) =>
    applyMigrations(
      {
        query: (sql, values) => c.query(sql, values),
        exec: (sql) => c.query(sql),
      },
      (name) => console.log("Applied", name),
    ),
  );
} finally {
  await pool.end();
}
