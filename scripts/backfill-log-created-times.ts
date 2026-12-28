import { parseArgs } from "node:util";
import pg from "pg";
import { z } from "zod";
import { reconcileLogCreation } from "../lib/log-created-times";

async function main() {
  const { values } = parseArgs({
    options: {
      evidence: { type: "string" },
      apply: { type: "boolean" },
      check: { type: "boolean" },
    },
  });
  const connectionString = process.env.OKR_BACKFILL_DATABASE_URL;
  if (!connectionString || (values.apply && values.check)) throw new Error();
  const url = new URL(connectionString);
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !url.hostname ||
    url.pathname.length < 2
  )
    throw new Error();
  const evidence = z.guid().parse(values.evidence);
  const mode = values.apply ? "apply" : "check";
  const db = new pg.Client({ connectionString });
  db.on("error", () => {
    process.exitCode = 1;
  });
  try {
    await db.connect();
    await db.query(
      mode === "check"
        ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
        : "BEGIN",
    );
    const counts = await reconcileLogCreation(db, evidence, mode).catch(
      async (err) => {
        await db.query("ROLLBACK");
        throw err;
      },
    );
    await db.query("COMMIT");
    console.log(JSON.stringify({ mode, evidence, counts }));
  } finally {
    await db.end();
  }
}

main().catch(() => {
  console.error(
    "补全未完成，请核对 OKR_BACKFILL_DATABASE_URL、迁移和完整飞书观测。",
  );
  console.error(
    "node --import tsx scripts/backfill-log-created-times.ts --evidence UUID [--check | --apply]",
  );
  process.exitCode = 1;
});
