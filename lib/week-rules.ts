import { randomUUID } from "node:crypto";
import { z } from "zod";
import { type Account, HttpError } from "./auth";
import { transaction } from "./db";
import { recordWeekAudit } from "./week-audit";
import {
  currentWeekSource,
  legacyWeek,
  planWeekRule,
  readWeekCalendar,
  type WeekRule,
} from "./week-calendar";

type Connection = Parameters<typeof readWeekCalendar>[0];
type Actor = Pick<Account, "id" | "username">;
const settings = z.strictObject({
  sourceKey: z.string().regex(/^feishu:[0-9a-f]{64}$/),
  baseVersion: z.string().nullable(),
  weekday: z.int().min(0).max(6),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "请使用 24 小时制 HH:mm"),
  statuses: z
    .union([
      z.literal("all"),
      z
        .array(
          z
            .string()
            .trim()
            .min(1)
            .refine((s) => !s.includes("\0")),
        )
        .min(1)
        .transform((list) => [...new Set(list)].sort()),
    ])
    .optional(),
});
const saveInput = settings.extend({
  effectiveAt: z.iso.datetime({ offset: true }),
  firstCutoff: z.iso.datetime({ offset: true }),
});

export function readWeekRules() {
  return transaction(async (db) => {
    await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const sourceKey = await currentWeekSource(db);
    const calendar = sourceKey ? await readWeekCalendar(db, sourceKey) : null;
    const latest = calendar?.rules.at(-1) ?? null;
    const history = sourceKey
      ? (
          await db.query(
            `SELECT actor_id AS "actorId",actor_name AS "actorName",occurred_at AS at,
        before_value AS before,after_value AS after FROM okr_week_audit
        WHERE source_key=$1 AND action='rule' ORDER BY id DESC`,
            [sourceKey],
          )
        ).rows
      : [];
    return {
      sourceKey,
      baseVersion: latest?.ruleVersion ?? null,
      latest,
      current: calendar?.at(new Date()) ?? null,
      history,
    };
  });
}

async function evaluate(db: Connection, input: z.infer<typeof settings>) {
  const { sourceKey, baseVersion, weekday, time } = input;
  if (sourceKey !== (await currentWeekSource(db)))
    throw new HttpError(409, "飞书来源已变更，请刷新后再预览");
  const calendar = await readWeekCalendar(db, sourceKey);
  const latest = calendar.rules.at(-1);
  if (baseVersion !== (latest?.ruleVersion ?? null))
    throw new HttpError(409, "统计周规则已更新，请刷新后再预览");
  const config = {
    weekday,
    time,
    statuses: input.statuses ?? latest?.statuses ?? legacyWeek.statuses,
  };
  const now = new Date();
  return {
    latest,
    calendar,
    config,
    now,
    plan: planWeekRule(calendar, config, now),
  };
}

export function previewWeekRule(raw: unknown) {
  const input = settings.parse(raw);
  return transaction(async (db) => {
    await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    return (await evaluate(db, input)).plan;
  });
}

export function saveWeekRule(raw: unknown, actor: Actor) {
  const input = saveInput.parse(raw);
  return transaction(async (db) => {
    // Lock in this order also when the scheduler changes its binding. Recheck the
    // version and the active period after waiting, including the very first save.
    await db.query("SELECT id FROM app_state WHERE id=1 FOR UPDATE");
    await db.query(
      "SELECT purpose FROM sync_schedule WHERE purpose='friday' FOR UPDATE",
    );
    const { latest, calendar, config, now, plan } = await evaluate(db, input);
    const { sourceKey, effectiveAt, firstCutoff } = input;
    if (effectiveAt !== plan.effectiveAt)
      throw new HttpError(409, "当前统计期已变更，请重新预览");
    const chosen = plan.candidates.find((c) => c.firstCutoff === firstCutoff);
    if (!chosen) throw new HttpError(400, "请选择预览提供的首次截止时间");
    if (!plan.changed) return { changed: false, rule: latest };
    const rule: WeekRule = {
      ...config,
      ruleVersion: "weekly:" + randomUUID(),
      ruleNumber: (latest?.ruleNumber ?? 0) + 1,
      boundaryVersion: "shanghai-week-v1",
      coverageVersion: "log-created-v1",
      effectiveAt,
      ...chosen,
    };
    const legacyUntil = latest
      ? null
      : (plan.current?.end ?? calendar.legacyUntil);
    await db.query(
      `INSERT INTO okr_week_rules(source_key,rule_number,rule_version,weekday,cutoff_time,statuses,
        boundary_version,coverage_version,effective_at,first_cutoff,legacy_until)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        sourceKey,
        rule.ruleNumber,
        rule.ruleVersion,
        rule.weekday,
        rule.time,
        JSON.stringify(rule.statuses),
        rule.boundaryVersion,
        rule.coverageVersion,
        effectiveAt,
        firstCutoff,
        legacyUntil,
      ],
    );
    await recordWeekAudit(
      db,
      actor,
      {
        sourceKey,
        action: "rule",
        before: latest ?? (legacyUntil ? legacyWeek : null),
        after: rule,
      },
      now,
    );
    if (Date.now() >= Date.parse(plan.current?.end ?? firstCutoff))
      throw new HttpError(409, "当前统计期已变更，请重新预览");
    return { changed: true, rule };
  });
}
