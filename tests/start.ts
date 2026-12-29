import { applyMigrations } from "../lib/migrations";
// Isolated browser test harness: historical DEMO data is seeded only in ephemeral test DB.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { hashPassword, encrypt } from "../lib/security";
import { normalize } from "../lib/feishu";
import { source, raw, run, mockModel } from "./fixtures";
import { demoGraph, seedPreview } from "../scripts/seed-preview";
const db = await PGlite.create();
await db.transaction(applyMigrations);
process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
const graph = await demoGraph();
graph.snapshot.source = "https://example.feishu.cn/base/test";
const reportInput = normalize(source, raw, {
  objectives: 1,
  keyResults: 1,
  people: 1,
  logs: 1,
});
await db.query(
  "INSERT INTO admins(id,username,password_hash,role) VALUES($1,$2,$3,'admin')",
  [randomUUID(), "admin", hashPassword("test-password-123")],
);
for (const username of ["member-a", "member-b"])
  await db.query(
    "INSERT INTO admins(id,username,password_hash) VALUES($1,$2,$3)",
    [randomUUID(), username, hashPassword("test-password-123")],
  );
const model = {
  name: "测试模型",
  baseUrl: "https://model.invalid/v1",
  model: "test",
  encryptedKey: encrypt("private"),
};
await seedPreview(
  db,
  {
    graph,
    logs: [],
    raw: {},
    source: String(graph.snapshot.source),
    extractedAt: String(graph.snapshot.extractedAt),
    versions: {},
  },
  model,
  { start: run.start, end: run.end, statuses: run.statuses },
  mockModel(),
  reportInput,
);
const port = Number(process.env.OKR_BROWSER_PORT || 3110);
const databasePort = Number(process.env.OKR_BROWSER_DB_PORT || 55442);
const server = new PGLiteSocketServer({
  db,
  port: databasePort,
  host: "127.0.0.1",
  maxConnections: 20,
});
await server.start();
const env = {
  ...process.env,
  OKR_PGLITE: "1",
  DATABASE_URL: `postgres://postgres:postgres@127.0.0.1:${databasePort}/postgres`,
  APP_ORIGIN: `http://localhost:${port}`,
};
const child = spawn(
  process.execPath,
  [
    "--import",
    "tsx",
    "--import",
    "./tests/chat-preload.ts",
    "node_modules/next/dist/bin/next",
    "start",
    "-p",
    String(port),
  ],
  {
    stdio: "inherit",
    env,
  },
);
const worker = spawn(
  process.execPath,
  ["--import", "tsx", "tests/scheduled-worker.ts"],
  {
    stdio: "inherit",
    env: { ...env, OKR_TEST_MODEL_TIMEOUT_ONCE: "1" },
  },
);
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  child.kill("SIGTERM");
  if (worker.exitCode === null && worker.signalCode === null) {
    const exited = new Promise((resolve) => worker.once("exit", resolve));
    worker.kill("SIGTERM");
    await exited;
  }
  await server.stop();
  await db.close();
  process.exit();
}
process.on("SIGTERM", close);
process.on("SIGINT", close);
child.on("exit", close);
worker.on("exit", close);
