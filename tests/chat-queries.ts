import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { TestContext } from "node:test";
import type { PGlite } from "@electric-sql/pglite";
import { readSnapshotGraph } from "../lib/okr-graph";
import { businessQueries, type BusinessClient } from "../lib/query-db";

// Pre-existing synthetic workflow fixtures have no query role. Keep their
// test double scoped to the test context, outside the application bundle.
export function syntheticQueries(t: TestContext) {
  assert.ok(process.env.NODE_TEST_CONTEXT);
  assert.ok(
    process.env.OKR_PGLITE === "1" ||
      process.env.OKR_D18_PG_BIN ||
      process.env.OKR_D17_PG_SOCKET,
  );
  t.mock.method(
    businessQueries,
    "read",
    async <T>(read: (db: BusinessClient) => Promise<T>) => {
      const { transaction } = await import("../lib/db");
      return transaction(async (db) => {
        await db.query(
          "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
        );
        return read(db);
      });
    },
  );
  t.mock.method(businessQueries, "graph", (db: BusinessClient, id: string) =>
    readSnapshotGraph(db, id, "member"),
  );
}

export async function progressViews(db: PGlite, now: Date) {
  const sql = await readFile("scripts/provision-query.sql", "utf8");
  const start = sql.indexOf("CREATE OR REPLACE VIEW query_api.active ");
  const end = sql.indexOf("-- The shared calendar");
  assert.ok(start > 0 && end > start);
  const views = sql
    .slice(start, end)
    .replace(/CREATE OR REPLACE VIEW query_api.filtered_statistics[^;]+;/, "")
    .replaceAll("statement_timestamp()", `timestamptz '${now.toISOString()}'`);
  await db.exec("CREATE SCHEMA query_api;" + views);
}
