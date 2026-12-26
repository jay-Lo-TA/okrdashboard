import { applyMigrations } from "../lib/migrations";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { source } from "./fixtures";
import { defaultReportSchedule } from "../lib/schedule-time";
import { defaultSystemInstruction } from "../lib/system-instruction";
import { encrypt, decrypt } from "../lib/security";

test("关闭并重新打开磁盘数据库后，数据源和映射保持不变", async () => {
  const dir = await mkdtemp(join(tmpdir(), "okr-config-persistence-"));
  process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
  let db = await PGlite.create(dir);
  try {
    await db.transaction(applyMigrations);
    const data = structuredClone(source);
    data.catalog = {
      tables: [
        {
          table_id: data.tables.objectives.id,
          name: "目标",
          fields: [
            { field_id: "fldOriginal", field_name: "目标标题", type: 1 },
          ],
        },
      ],
    };
    data.encryptedSecret = encrypt("private-persistent-secret");
    data.tables.objectives.fields.title = { id: "fldOriginal", type: 1 };
    data.tables.keyResults.fields.objectiveIds = {
      id: "fldObjective",
      type: 18,
      targetTable: data.tables.objectives.id,
    };
    await db.query(
      "INSERT INTO configurations(id,kind,name,version,data) VALUES('11111111-1111-4111-8111-111111111111','source',$1,1,$2)",
      [data.name, data],
    );
    await db.query(
      "INSERT INTO configurations(id,kind,name,version,data) VALUES('22222222-2222-4222-8222-222222222222','workflow','进度日志生成指令',1,$1)",
      [defaultSystemInstruction],
    );
    await db.query("INSERT INTO report_schedule(id,config) VALUES(1,$1)", [
      defaultReportSchedule,
    ]);
    await db.query(
      "INSERT INTO jobs(id,kind,status,input) VALUES('33333333-3333-4333-8333-333333333333','report','failed','{}')",
    );
    await db.query(
      "INSERT INTO report_batches(job_id,batch_key,data) VALUES('33333333-3333-4333-8333-333333333333','key',$1)",
      [{ items: [], focus: [] }],
    );
    await db.close();
    db = await PGlite.create(dir);
    await db.transaction((tx) =>
      applyMigrations(tx, (name) => assert.fail(`重复迁移 ${name}`)),
    );
    const batches = await db.query<{ data: unknown }>(
      "SELECT data FROM report_batches",
    );
    assert.deepEqual(batches.rows[0].data, { items: [], focus: [] });
    const schedule = await db.query<{ config: typeof defaultReportSchedule }>(
      "SELECT config FROM report_schedule WHERE id=1",
    );
    assert.deepEqual(schedule.rows[0].config, defaultReportSchedule);
    const instructions = await db.query<{
      data: typeof defaultSystemInstruction;
    }>("SELECT data FROM configurations WHERE kind='workflow'");
    assert.equal(
      instructions.rows[0].data.systemPrompt,
      defaultSystemInstruction.systemPrompt,
    );
    const rows = await db.query<{ data: typeof data }>(
      "SELECT data FROM configurations WHERE kind=$1",
      ["source"],
    );
    assert.deepEqual(rows.rows[0].data.tables, data.tables);
    assert.deepEqual(rows.rows[0].data.catalog, data.catalog);
    assert.equal(
      decrypt(rows.rows[0].data.encryptedSecret),
      "private-persistent-secret",
    );
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
