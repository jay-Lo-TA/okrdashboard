import type { Account } from "./auth";
import type { writeObservations } from "./okr-snapshot";

type Connection = Parameters<typeof writeObservations>[0];

export async function recordWeekAudit(
  db: Connection,
  actor: Pick<Account, "id" | "username">,
  change: {
    sourceKey: string;
    action: string;
    before: unknown;
    after: unknown;
  },
  now = new Date(),
) {
  await db.query(
    `INSERT INTO okr_week_audit(source_key,action,actor_id,actor_name,occurred_at,before_value,after_value)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [
      change.sourceKey,
      change.action,
      actor.id,
      actor.username,
      now.toISOString(),
      JSON.stringify(change.before),
      JSON.stringify(change.after),
    ],
  );
}
