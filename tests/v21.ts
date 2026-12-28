import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { editFocus, focusChanges } from "../lib/meeting-focus";
import { generate } from "../lib/reports";
import { encrypt, hashPassword } from "../lib/security";
import { defaultSystemInstruction } from "../lib/system-instruction";
import { mockModel, run, snapshot } from "./fixtures";

export const v21Migrations = [
  "001_initial.sql",
  "002_report_schedule.sql",
  "003_report_batches.sql",
  "004_report_focus_edits.sql",
];

export type FixtureDatabase = {
  transaction(
    fn: (tx: {
      exec(sql: string): Promise<unknown>;
      query(sql: string, values?: unknown[]): Promise<unknown>;
    }) => Promise<void>,
  ): Promise<void>;
  query<T extends Record<string, unknown>>(sql: string): Promise<{ rows: T[] }>;
};

export async function seedV21(db: FixtureDatabase, password = randomUUID()) {
  const adminId = randomUUID();
  const username = "legacy-admin";
  const passwordHash = hashPassword(password);
  const publishedId = randomUUID();
  const revisedId = randomUUID();
  const draftId = randomUUID();
  const data = snapshot();
  const report = await generate(
    data,
    run,
    {
      name: "测试模型",
      model: "test",
      baseUrl: "https://model.invalid/v1",
      encryptedKey: encrypt(randomUUID()),
    },
    defaultSystemInstruction,
    1,
    async () => {},
    mockModel(),
  );
  const revised = editFocus(
    report,
    { missing: [], risks: ["人工核对"], resources: [], changes: [] },
    publishedId,
  );
  await db.transaction(async (tx) => {
    await tx.exec("CREATE TABLE schema_migrations(name text PRIMARY KEY)");
    for (const name of v21Migrations) {
      await tx.exec(await readFile(`migrations/${name}`, "utf8"));
      await tx.query("INSERT INTO schema_migrations VALUES($1)", [name]);
    }
    await tx.query("INSERT INTO admins VALUES($1,$2,$3)", [
      adminId,
      username,
      passwordHash,
    ]);
    await tx.query("INSERT INTO snapshots(id,data) VALUES($1,$2)", [
      run.snapshotId,
      data,
    ]);
    await tx.query(
      `INSERT INTO reports(id,snapshot_id,data)
       VALUES($1,$2,$3),($4,$2,$5),($6,$2,$7)`,
      [
        publishedId,
        run.snapshotId,
        report,
        revisedId,
        revised,
        draftId,
        { ...report, model: "未发布草稿" },
      ],
    );
    await tx.query(
      "INSERT INTO publications(id,report_id,admin_id) VALUES($1,$2,$3)",
      [randomUUID(), publishedId, adminId],
    );
    await tx.query(
      `INSERT INTO report_focus_edits(id,before_report_id,after_report_id,admin_id,changes)
       VALUES($1,$2,$3,$4,$5)`,
      [
        randomUUID(),
        publishedId,
        revisedId,
        adminId,
        focusChanges(report, revised),
      ],
    );
    await tx.query(
      "UPDATE app_state SET snapshot_id=$1, report_id=$2 WHERE id=1",
      [run.snapshotId, revisedId],
    );
  });
  return {
    adminId,
    username,
    password,
    passwordHash,
    publishedId,
    revisedId,
    draftId,
  };
}
