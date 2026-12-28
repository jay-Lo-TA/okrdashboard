import { parseArgs } from "node:util";
import pg from "pg";
import { backfillSnapshots } from "../lib/okr-backfill";
import { backfillReports } from "../lib/report-backfill";

type Kind = "snapshot" | "report";
async function main(kind: Kind) {
  const { values } = parseArgs({
    options: {
      check: { type: "boolean" },
      apply: { type: "boolean" },
      limit: { type: "string" },
      after: { type: "string" },
      snapshot: { type: "string" },
      report: { type: "string" },
    },
  });
  const connectionString = process.env.OKR_BACKFILL_DATABASE_URL;
  if (
    !connectionString ||
    !!values.check === !!values.apply ||
    values[kind === "snapshot" ? "report" : "snapshot"] !== undefined
  )
    throw new Error();
  const url = new URL(connectionString);
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !url.hostname ||
    url.pathname.length < 2
  )
    throw new Error();

  const db = new pg.Client({ connectionString });
  db.on("error", () => {
    process.exitCode = 1;
  });
  try {
    await db.connect();
    const backfill = kind === "snapshot" ? backfillSnapshots : backfillReports;
    const summary = await backfill(
      db,
      {
        mode: values.check ? "check" : "apply",
        limit: values.limit === undefined ? undefined : Number(values.limit),
        after: values.after,
        snapshot: values.snapshot,
        report: values.report,
      },
      (e) => console.log(JSON.stringify(e)),
    );
    console.log(JSON.stringify(summary));
    if (summary.error) process.exitCode = 1;
  } finally {
    await db.end();
  }
}

export async function runBackfill(kind: Kind) {
  try {
    await main(kind);
  } catch {
    console.error(
      "回填未完成，请核对 OKR_BACKFILL_DATABASE_URL、迁移、游标及参数。",
    );
    console.error(
      `npm run backfill:${kind}s -- (--check | --apply) [--limit N --after UUID | --${kind} UUID]`,
    );
    process.exitCode = 1;
  }
}
