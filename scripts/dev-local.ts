import { applyMigrations } from "../lib/migrations";
// Local debug environment. Never imported by the production application.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { encrypt, hashPassword } from "../lib/security";
import { demoGraph, seedPreview } from "./seed-preview";
import type { queryPublished, queryRelations } from "../lib/chat-data";
import { defaultSystemInstruction } from "../lib/system-instruction";
import type { Snapshot, Model, SystemInstruction } from "../lib/types";

await mkdir(".local", { recursive: true, mode: 0o700 });
try {
  process.env.APP_ENCRYPTION_KEY = (
    await readFile(".local/encryption-key", "utf8")
  ).trim();
} catch (e) {
  if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  const key = randomBytes(32).toString("hex");
  await writeFile(".local/encryption-key", key, { mode: 0o600 });
  process.env.APP_ENCRYPTION_KEY = key;
}
const db = await PGlite.create(".local/postgres");
await db.transaction(applyMigrations);
const graphDemo = await demoGraph();
function mockInstruction(text: string) {
  const period = text.includes("上周")
    ? "previousWeek"
    : text.includes("本周")
      ? "currentWeek"
      : /最近[七7]天/.test(text)
        ? "last7days"
        : undefined;
  if (!period && /最近|前阵子/.test(text))
    return { action: "clarify", field: "period" };
  if (/填报情况|填写率|没填|未填|缺报/.test(text))
    return {
      action: "coverage",
      period,
      statuses: text.includes("全部状态") ? "all" : undefined,
    };
  if (/失败|超时|暂停|继续生成/.test(text))
    return { action: "inbox", filter: "failed" };
  if (/待审阅|待审核/.test(text)) return { action: "inbox", filter: "review" };
  if (/任务进度|执行中|运行中/.test(text))
    return { action: "inbox", filter: "active" };
  if (/发布|预览|查看/.test(text) && /报告|周报/.test(text))
    return {
      action: "preview",
      scope: text.includes("发布") ? "draft" : "any",
      period,
      latest: text.includes("最新"),
    };
  if (text.includes("生成")) {
    const statuses = [
      "进行中",
      "等待中",
      "已确认",
      "待讨论",
      "待评定",
      "已中止",
    ].filter((status) => text.includes(status));
    return {
      action: text.includes("同步") ? "sync-report" : "report",
      period,
      statuses: text.includes("全部状态")
        ? "all"
        : statuses.length
          ? statuses
          : undefined,
    };
  }
  return text.includes("同步")
    ? { action: "sync" }
    : { action: "clarify", field: "task" };
}

function mockChatPlan({
  question,
  history,
}: {
  question: string;
  history: { sources: { target: { id?: string } }[] }[];
}) {
  const node =
    question.match(/「([^」]+)」/)?.[1] ??
    Object.values(graphDemo.nodes)
      .filter((n) => n.type !== "a" && n.title && question.includes(n.title))
      .sort((a, b) => b.title.length - a.title.length)[0]?.title;
  const prior = history.at(-1)?.sources.find((s) => s.target.id)?.target.id;
  const target = node ?? (/[它该这]|上述/.test(question) ? prior : undefined);
  if (/支撑|关系|关联|父级/.test(question))
    return target
      ? { kind: "relations", node: target }
      : { kind: "clarify", field: "node" };
  const period = question.includes("上周")
    ? "previousWeek"
    : question.includes("本周")
      ? "currentWeek"
      : /最近[七7]天/.test(question)
        ? "last7days"
        : undefined;
  const kind = /填报|未填|没填|填写率|缺报/.test(question) ? "stats" : "logs";
  return { kind, node: target, period };
}

function mockChatAnswer({
  graph,
  report,
}: {
  graph?: Awaited<ReturnType<typeof queryRelations>>;
  report?: Awaited<ReturnType<typeof queryPublished>>;
}) {
  const label = "【本机模拟】";
  if (graph?.status === "ok")
    return (
      label +
      graph.nodes
        .flatMap((n) =>
          n.paths.map((path) => path.map((item) => item.title).join(" → ")),
        )
        .join("\n")
    );
  if (report?.status === "ok" && report.kind === "stats") {
    const missing = report.missing.map((item) => item.title).join("、");
    return (
      label +
      (missing ? "未填报的 KR 包括 " + missing : "此范围内没有未填报的 KR。")
    );
  }
  return label + "可在下方来源查看已发布进度。样例数据仅用于体验。";
}

const mockFetch: typeof fetch = async (_url, init) => {
  const body = JSON.parse(String(init?.body));
  let input: any;
  try {
    input = JSON.parse(
      body.messages.find((m: any) => m.role === "user").content,
    );
  } catch {}
  if (input?.phase === "plan" || input?.phase === "answer") {
    const content =
      input.phase === "plan"
        ? JSON.stringify(mockChatPlan(input))
        : mockChatAnswer(input);
    return Response.json({ choices: [{ message: { content } }] });
  }
  const content =
    typeof input?.instruction === "string"
      ? JSON.stringify(
          mockInstruction(
            [input.previous, input.instruction].filter(Boolean).join(" "),
          ),
        )
      : input?.phase === "meetingFocus"
        ? JSON.stringify({ missing: [], risks: [], resources: [], changes: [] })
        : input?.data
          ? JSON.stringify({
              items: input.data.map((d: any) => ({
                krId: d.kr.id,
                summary:
                  "【本机模拟】" +
                  d.logs
                    .map((l: any) => l.body)
                    .join("；")
                    .slice(0, 600),
                signals: {
                  delay: "未提及",
                  resources: "未提及",
                  conflict: "未提及",
                  risk: "未提及",
                },
                evidenceIds: d.logs.map((l: any) => l.recordId),
              })),
            })
          : "OK";
  return Response.json({ choices: [{ message: { content } }] });
};
const mockServer = createServer(async (req, res) => {
  try {
    let body = "";
    for await (const chunk of req) body += chunk;
    const result = await mockFetch("http://localhost", { body });
    res.setHeader("Content-Type", "application/json");
    res.end(await result.text());
  } catch {
    res.writeHead(400);
    res.end('{"error":"invalid mock request"}');
  }
});
await new Promise<void>((resolve, reject) => {
  mockServer.once("error", reject);
  mockServer.listen(3101, "127.0.0.1", resolve);
});
if (!(await db.query("SELECT id FROM admins LIMIT 1")).rows.length) {
  await db.query(
    "INSERT INTO admins(id,username,password_hash,role) VALUES($1,$2,$3,'admin')",
    [randomUUID(), "admin", hashPassword("admin")],
  );
}
if (!(await db.query("SELECT id FROM snapshots LIMIT 1")).rows.length) {
  const graph = graphDemo;
  const nodes = Object.values(graph.nodes);
  for (const node of nodes) node.ownerIds = [];
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const kr = nodes
    .filter((n) => n.type === "k" && n.status === "进行中")
    .slice(0, 3);
  const snapshot: Snapshot = {
    graph,
    logs: kr.map((n, i) => ({
      recordId: `local-demo-log-${i + 1}`,
      date: today,
      krIds: [n.id],
      author: "本机调试用户",
      body: `【调试示例，非真实进展】已完成本周检查，下一步确认 ${n.title} 的推进计划。`,
    })),
    raw: {},
    source: String(graph.snapshot.source),
    extractedAt: String(graph.snapshot.extractedAt),
    versions: {},
  };
  const model: Model = {
    name: "本机模拟模型（无真实 AI 调用）",
    baseUrl: "http://127.0.0.1:3101/v1",
    model: "local-mock",
    encryptedKey: encrypt("local-mock-key"),
  };
  await seedPreview(
    db,
    snapshot,
    model,
    { start: today, end: today, statuses: ["进行中"] },
    mockFetch,
  );
}
// Attach the current output contract as a new version for older local databases.
const {
  rows: [current],
} = await db.query<{ data: Partial<SystemInstruction> }>(
  "SELECT data FROM configurations WHERE kind='workflow' AND data ? 'systemPrompt' ORDER BY created_at DESC LIMIT 1",
);
if (!current?.data.outputSchema) {
  const instruction = {
    ...defaultSystemInstruction,
    ...current?.data,
    outputSchema: defaultSystemInstruction.outputSchema,
  };
  await db.query(
    `INSERT INTO configurations(id,kind,name,version,data)
     SELECT $1,'workflow','进度日志生成指令',coalesce(max(version),0)+1,$2
     FROM configurations WHERE kind='workflow'`,
    [randomUUID(), instruction],
  );
}
const server = new PGLiteSocketServer({
  db,
  port: 55440,
  host: "127.0.0.1",
  maxConnections: 20,
});
await server.start();
const env = {
  ...process.env,
  OKR_PGLITE: "1",
  DATABASE_URL: "postgres://postgres:postgres@127.0.0.1:55440/postgres",
  APP_ORIGIN: "http://localhost:3100",
};
const web = spawn(
  process.execPath,
  [
    "node_modules/next/dist/bin/next",
    "dev",
    "--hostname",
    "127.0.0.1",
    "-p",
    "3100",
  ],
  { env, stdio: "inherit" },
);
const worker = spawn(
  process.execPath,
  ["--import", "tsx", "scripts/worker.ts"],
  { env, stdio: "inherit" },
);
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  const children = [web, worker];
  await Promise.all(
    children.map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null)
            return resolve();
          child.once("exit", () => resolve());
          child.kill("SIGTERM");
        }),
    ),
  );
  await server.stop();
  await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  await db.close();
  process.exit();
}
process.on("SIGINT", close);
process.on("SIGTERM", close);
web.on("exit", close);
worker.on("exit", close);
console.log(
  "本机调试： http://localhost:3100 /admin · admin / admin（仅首次创建）",
);
console.log(
  "DEMO 历史关系图 + 明确标注的示例日志；模拟模型无真实 AI 调用。数据保存在 .local/。",
);
