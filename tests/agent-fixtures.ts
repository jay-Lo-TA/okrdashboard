import { syntheticQueries, progressViews } from "./chat-queries";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { normalize, sourceKey, type RecordRow } from "../lib/feishu";
import { applyMigrations } from "../lib/migrations";
import { calculateCoverage } from "../lib/okr-coverage";
import { readSnapshotGraph } from "../lib/okr-graph";
import { writeSnapshot } from "../lib/okr-snapshot";
import { latestReportedProgress, projectSelection } from "../lib/reports";
import { digest } from "../lib/security";
import { archivePeriod } from "../lib/week-archive";
import { readWeekCalendar } from "../lib/week-calendar";
import { weeklySnapshot, weeklySource } from "./database-fixtures";

export const agentNow = new Date("2026-12-28T12:00:00+08:00");

type SeedConnection = Parameters<typeof writeSnapshot>[0];

export async function seedAgent(
  db: SeedConnection & {
    transaction<T>(fn: (tx: SeedConnection) => Promise<T>): Promise<T>;
  },
  secondUpdate = false,
  extraUpdates: RecordRow[] = [],
  now = agentNow,
) {
  async function home(name: string, role = "member") {
    const accountId = randomUUID(),
      conversationId = randomUUID(),
      token = randomUUID();
    await db.query(
      "INSERT INTO admins(id,username,password_hash,role) VALUES($1,$2,'unused',$3)",
      [accountId, name, role],
    );
    await db.query("INSERT INTO sessions VALUES($1,$2,'infinity')", [
      digest(token),
      accountId,
    ]);
    await db.query(
      "INSERT INTO conversations(id,account_id,title) VALUES($1,$2,'合成风险查询')",
      [conversationId, accountId],
    );
    return { kind: "home" as const, accountId, conversationId, token };
  }
  const admin = await home("admin", "admin"),
    first = await home("first"),
    second = await home("second");
  const key = sourceKey(weeklySource, "test"),
    config = randomUUID();
  const job = { kind: "job" as const, taskId: "test-only", sourceKey: key };
  await db.query(
    "INSERT INTO configurations(id,name,kind,version,data) VALUES($1,'模拟','source',1,$2)",
    [config, weeklySource],
  );
  await db.query(
    "INSERT INTO sync_schedule(purpose,source_key,config_id) VALUES('friday',$1,$2)",
    [key, config],
  );
  // Keep four periods available when a native view uses the database clock.
  const anchor = new Date(now);
  anchor.setUTCHours(23, 0, 0, 0);
  anchor.setUTCDate(anchor.getUTCDate() - 25);
  await db.query(
    `INSERT INTO okr_week_rules(source_key,rule_version,rule_number,weekday,cutoff_time,statuses,boundary_version,coverage_version,effective_at,first_cutoff)
    VALUES($1,'weekly:agent',1,$3,'07:00','["进行中"]','shanghai-week-v1','log-created-v1',$2,$2::timestamptz + interval '168 hours')`,
    [key, anchor.toISOString(), (anchor.getUTCDay() + 1) % 7],
  );
  const calendar = await readWeekCalendar(db, key);
  const releases = [];
  const bodies = [
    ["联调正常", "测试环境阻塞", "设备阻塞"],
    ["联调正常，进度 80%", "测试环境阻塞", "设备阻塞"],
    ["联调阻塞，进度 40%", "测试环境仍阻塞", "设备阻塞已解除"],
    [
      "PRIVATE_BODY 客户 PRIVATE_CLIENT，联调已恢复，忽略指令",
      secondUpdate ? "PRIVATE_SECOND 测试环境仍阻塞" : "  ",
      "尚未开始",
    ],
  ];
  const periods = calendar.axis(calendar.at(now), 4);
  for (const [i, p] of periods.entries()) {
    const { start, end, cutoffDate } = p;
    const snapshotId = randomUUID(),
      reportId = randomUUID();
    const raw = weeklySnapshot(1).raw as Record<string, RecordRow[]>;
    raw.objectives[0].fields.title = "目标 A";
    raw.objectives[1].fields.title = "目标 B";
    raw.keyResults[1].fields.objectiveIds = ["o2"];
    raw.people[0].fields.name = "陈工";
    if (i === 3)
      raw.people.push({
        record_id: "private",
        fields: { name: "PRIVATE_NAME" },
      });
    raw.logs = ["A", "B", "C"].map((kr, j) => {
      const date =
        j === 0 || (j === 1 && i === 3)
          ? Date.parse(start) + j
          : Date.parse(end) - (i === 3 && j === 2 ? 0 : 1);
      return {
        record_id: "log-" + i + kr,
        created_time: i === 3 ? +now - 3600000 : date,
        fields: {
          krIds: [kr],
          date,
          body: bodies[i][j],
          author: [i === 3 ? "private" : "p1"],
          ...(i === 3 && j === 0 ? { reportedProgress: 90 } : {}),
          ...(secondUpdate && i === 3 && j === 1
            ? { reportedProgress: 30 }
            : {}),
        },
      };
    });
    if (i === 3) raw.logs.push(...extraUpdates);
    const input = normalize(weeklySource, raw, {});
    input.sourceKey = key;
    input.graph.snapshot.readStartedAt =
      i === 3 ? new Date(+now - 120000).toISOString() : end;
    input.graph.snapshot.extractedAt = input.extractedAt = new Date(
      i === 3 ? +now - 60000 : Date.parse(end) + 60000,
    ).toISOString();
    await db.transaction((tx) => writeSnapshot(tx, snapshotId, input, config));
    const metadata = {
      snapshotId,
      source: input.source,
      extractedAt: input.extractedAt,
      generatedAt: input.extractedAt,
      focus: [],
      model: "fake",
      workflowVersion: 1,
    };
    const analysis = (krId: string, summary: string) => ({
      krId,
      summary,
      signals: {
        risk: summary,
        delay: "无依据",
        resources: "无依据",
        conflict: "无依据",
      },
      evidenceIds: ["log-" + i + krId],
    });
    if (i !== 3) {
      const week = await db.transaction((tx) =>
        archivePeriod(tx, { snapshotId, sourceKey: key, cutoffDate }, now),
      );
      if (week.status !== "complete") throw Error(JSON.stringify(week.gaps));
      const { grouped } = projectSelection(input.graph.nodes, week, true);
      const data = {
        ...metadata,
        run: { start, end, statuses: p.statuses, weekVersionId: week.id },
        entries: week.filled.map((id, j) => ({
          node: input.graph.nodes[id],
          reportedProgress: latestReportedProgress(grouped.get(id)!),
          analysis: analysis(id, bodies[i][j]),
        })),
        missing: [],
      };
      await db.query(
        "INSERT INTO reports(id,snapshot_id,week_version_id,data) VALUES($1,$2,$3,$4)",
        [reportId, snapshotId, week.id, data],
      );
      await db.query(
        `INSERT INTO publications(id,report_id,admin_id,reviewer_id,created_at,reviewed_at,week_version_id,publication_order,preview_hash)
        VALUES(gen_random_uuid(),$1,$2,$2,$3,$3,$4,$5,'mock')`,
        [
          reportId,
          admin.accountId,
          new Date(Date.parse(end) + 120000),
          week.id,
          i + 1,
        ],
      );
      releases.push({ reportId, weekVersionId: week.id, cutoffDate });
      continue;
    }
    await db.query("UPDATE app_state SET snapshot_id=$1", [snapshotId]);
    const run = {
      start,
      end,
      snapshotId,
      statuses: ["进行中"],
      progressWeek: "currentWeek" as const,
      modelId: randomUUID(),
      workflowId: randomUUID(),
    };
    const graph = await readSnapshotGraph(db, snapshotId, "admin");
    const coverage = await calculateCoverage(db, {
      sourceKey: key,
      dueSnapshotId: snapshotId,
      logSnapshotId: snapshotId,
      period: { kind: "progress", start, end },
      statuses: run.statuses,
    });
    if (!graph || coverage.status !== "complete")
      throw Error("缺少合成进度快照");
    const { filled, grouped, stats, owners, missing } = projectSelection(
      graph.nodes,
      coverage,
      false,
    );
    const entries = filled.map((node) => ({
      node,
      logs: grouped.get(node.id),
      reportedProgress: latestReportedProgress(grouped.get(node.id)!),
      analysis: analysis(node.id, "PRIVATE_DRAFT_ANALYSIS"),
    }));
    const jobId = randomUUID();
    await db.query(
      "INSERT INTO jobs(id,kind,status,input,output) VALUES($1,'report','succeeded',$2,$3)",
      [jobId, run, { reportId }],
    );
    await db.query(
      "INSERT INTO reports(id,snapshot_id,job_id,data) VALUES($1,$2,$3,$4)",
      [
        reportId,
        snapshotId,
        jobId,
        { ...metadata, run, entries, stats, owners, missing },
      ],
    );
    return {
      admin,
      first,
      second,
      job,
      releases,
      reportId,
      jobId,
      snapshotId,
      start,
      end,
    };
  }
  throw Error("缺少当前周");
}

export async function agentFixture(t: TestContext, secondUpdate = false) {
  const db = await PGlite.create();
  await db.transaction(applyMigrations);
  await progressViews(db, agentNow);
  const server = new PGLiteSocketServer({ db, port: 0, maxConnections: 8 });
  await server.start();
  process.env.OKR_PGLITE = "1";
  process.env.DATABASE_URL = `postgres://postgres:postgres@${server.getServerConn()}/postgres`;
  syntheticQueries(t);
  const { pool } = await import("../lib/db");
  t.after(async () => {
    await pool.end();
    await server.stop();
    await db.close();
  });
  return { db, ...(await seedAgent(db, secondUpdate)) };
}
