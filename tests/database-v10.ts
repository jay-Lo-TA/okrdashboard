import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { PGlite } from "@electric-sql/pglite";
import { hashPassword } from "../lib/security";
import { weeklySource, weeklySnapshot } from "./database-fixtures";
import { seedV21, v21Migrations, type FixtureDatabase } from "./v21";

// Freeze this migration list so future upgrade tests start from the same schema.
export const v10Migrations = [
  ...v21Migrations,
  "005_account_roles.sql",
  "006_initial_password.sql",
  "007_conversations.sql",
  "008_chat_model.sql",
  "009_chat_limits.sql",
  "010_memories.sql",
];

export async function seedV10(db: FixtureDatabase, password = randomUUID()) {
  const legacy = await seedV21(db, password);
  const ids = {
    admin_id: legacy.adminId,
    published_id: legacy.publishedId,
    current_id: legacy.revisedId,
    draft_id: legacy.draftId,
    source_id: randomUUID(),
    first_id: randomUUID(),
    graph_id: randomUUID(),
    member_id: randomUUID(),
    conversation_id: randomUUID(),
    message_id: randomUUID(),
    memory_id: randomUUID(),
  };
  await db.transaction(async (tx) => {
    for (const name of v10Migrations.slice(v21Migrations.length)) {
      await tx.exec(await readFile("migrations/" + name, "utf8"));
      await tx.query("INSERT INTO schema_migrations VALUES($1)", [name]);
    }
    await tx.query(
      "INSERT INTO configurations(id,kind,name,version,data) VALUES($1,'source',$2,1,$3)",
      [ids.source_id, weeklySource.name, weeklySource],
    );
    await tx.query(
      "INSERT INTO snapshots(id,source_config_id,data) VALUES($1,$2,$3),($4,$2,$5)",
      [
        ids.first_id,
        ids.source_id,
        weeklySnapshot(1),
        ids.graph_id,
        weeklySnapshot(2),
      ],
    );
    await tx.query("UPDATE app_state SET snapshot_id=$1 WHERE id=1", [
      ids.graph_id,
    ]);
    await tx.query(
      "INSERT INTO admins(id,username,password_hash) VALUES($1,'test-member',$2)",
      [ids.member_id, hashPassword(randomUUID())],
    );
    await tx.query(
      "INSERT INTO conversations(id,account_id,title) VALUES($1,$2,'模拟私有会话')",
      [ids.conversation_id, ids.member_id],
    );
    await tx.query(
      `INSERT INTO chat_messages(id,account_id,conversation_id,request_id,role,content,status)
      VALUES($1,$2,$3,$4,'user','模拟私有提问','completed')`,
      [ids.message_id, ids.member_id, ids.conversation_id, randomUUID()],
    );
    await tx.query(
      "INSERT INTO memories(id,account_id,content) VALUES($1,$2,'模拟偏好')",
      [ids.memory_id, ids.member_id],
    );
  });
  const {
    rows: [events],
  } = await db.query<{ publication_id: string; edit_id: string }>(
    "SELECT p.id AS publication_id,e.id AS edit_id FROM publications p JOIN report_focus_edits e ON e.before_report_id=p.report_id",
  );
  return { ...ids, ...events };
}

export async function v10Links(db: PGlite) {
  const { rows } = await db.query(`SELECT
    s.snapshot_id AS graph_id, g.source_config_id AS source_id, f.id AS first_id,
    s.report_id AS current_id, r.snapshot_id AS report_snapshot_id,
    p.id AS publication_id, p.report_id AS published_id, p.admin_id,
    e.id AS edit_id, e.changes, d.id AS draft_id,
    m.id AS member_id, m.role, c.id AS conversation_id,
    h.id AS message_id, h.content, y.id AS memory_id, y.content AS memory
    FROM app_state s
    JOIN snapshots g ON g.id=s.snapshot_id
    JOIN snapshots f ON f.source_config_id=g.source_config_id AND f.id<>g.id
    JOIN reports r ON r.id=s.report_id
    JOIN report_focus_edits e ON e.after_report_id=r.id
    JOIN publications p ON p.report_id=e.before_report_id AND p.admin_id=e.admin_id
    JOIN admins a ON a.id=p.admin_id AND a.role='admin'
    JOIN reports d ON d.snapshot_id=r.snapshot_id AND d.id<>r.id AND d.id<>p.report_id
    JOIN admins m ON m.role='member'
    JOIN conversations c ON c.account_id=m.id
    JOIN chat_messages h ON h.account_id=m.id AND h.conversation_id=c.id
    JOIN memories y ON y.account_id=m.id
    WHERE r.data->>'sourceReportId'=p.report_id::text
      AND NOT EXISTS (SELECT FROM publications WHERE report_id IN (r.id,d.id))`);
  return rows;
}
