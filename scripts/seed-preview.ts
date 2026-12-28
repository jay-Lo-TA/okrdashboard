import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { generate } from "../lib/reports";
import { writeSnapshot } from "../lib/okr-snapshot";
import { initialInstruction } from "../lib/system-instruction";
import type { Graph, Model, Run, Snapshot } from "../lib/types";

export async function demoGraph(): Promise<Graph> {
  const html = await readFile("demo/index.html", "utf8");
  return JSON.parse(
    html.match(/<script id="dataset"[^>]*>(.*?)<\/script>/s)![1],
  );
}

export async function seedPreview(
  db: PGlite,
  snapshot: Snapshot,
  model: Model,
  period: Pick<Run, "start" | "end" | "statuses">,
  transport: typeof fetch,
  reportInput = snapshot,
) {
  const run = {
    ...period,
    snapshotId: randomUUID(),
    workflowId: randomUUID(),
    modelId: randomUUID(),
  };
  const instruction = initialInstruction;
  const report = await generate(
    reportInput,
    run,
    model,
    instruction,
    1,
    async () => {},
    transport,
  );
  const reportId = randomUUID();
  await db.transaction(async (tx) => {
    const insertConfig =
      "INSERT INTO configurations(id,kind,name,version,data) VALUES($1,$2,$3,1,$4)";
    await tx.query(insertConfig, [run.modelId, "model", model.name, model]);
    await tx.query(insertConfig, [
      run.workflowId,
      "workflow",
      "进度日志生成指令",
      instruction,
    ]);
    await writeSnapshot(tx, run.snapshotId, reportInput);
    const graphId = reportInput === snapshot ? run.snapshotId : randomUUID();
    if (graphId !== run.snapshotId) await writeSnapshot(tx, graphId, snapshot);
    await tx.query(
      "INSERT INTO reports(id,snapshot_id,data) VALUES($1,$2,$3)",
      [reportId, run.snapshotId, report],
    );
    await tx.query(
      "INSERT INTO publications(id,report_id,admin_id) SELECT $1,$2,id FROM admins WHERE role='admin' LIMIT 1",
      [randomUUID(), reportId],
    );
    await tx.query(
      "UPDATE app_state SET snapshot_id=$1,report_id=$2 WHERE id=1",
      [graphId, reportId],
    );
  });
}
