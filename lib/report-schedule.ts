import { randomUUID } from "node:crypto";
import { transaction } from "./db";
import { reportScheduleSchema, type ReportSchedule } from "./types";
import { nextRun, reportPeriod } from "./schedule-time";
// The row lock and next-run update commit together with the job, preventing duplicate triggers.
export async function dispatchScheduledReport(now = new Date()) {
  return transaction(async (c) => {
    const {
      rows: [schedule],
    } = await c.query(
      "SELECT * FROM report_schedule WHERE id=1 AND next_run_at <= $1 FOR UPDATE SKIP LOCKED",
      [now],
    );
    if (!schedule) return null;
    const config = reportScheduleSchema.parse(schedule.config);
    if (!config.enabled) return null;
    const {
      rows: [instruction],
    } = await c.query(
      "SELECT id FROM configurations WHERE kind='workflow' AND data ? 'systemPrompt' ORDER BY created_at DESC LIMIT 1",
    );
    const {
      rows: [source],
    } = config.syncBefore
      ? await c.query(
          "SELECT id FROM configurations WHERE kind='source' ORDER BY created_at DESC LIMIT 1",
        )
      : { rows: [] };
    const {
      rows: [state],
    } = await c.query("SELECT snapshot_id FROM app_state WHERE id=1");
    if (!instruction || (config.syncBefore ? !source : !state?.snapshot_id))
      throw new Error("定时生成缺少系统指令、数据源或成功快照");
    const following = nextRun(config, now);
    const scheduledFor = new Date(
      following.getTime() - (config.frequency === "weekly" ? 7 : 1) * 86400000,
    );
    const id = randomUUID();
    const input = {
      ...reportPeriod(config.period, scheduledFor),
      modelId: config.modelId,
      workflowId: instruction.id,
      statuses: config.statuses,
      snapshotId: config.syncBefore ? undefined : state.snapshot_id,
      syncBefore: config.syncBefore,
      configId: source?.id,
      scheduledAt: scheduledFor.toISOString(),
    };
    await c.query(
      "INSERT INTO jobs(id,kind,status,input) VALUES($1,'report','queued',$2)",
      [id, input],
    );
    await c.query(
      "UPDATE report_schedule SET next_run_at=$1,last_job_id=$2 WHERE id=1",
      [following, id],
    );
    return id;
  });
}
