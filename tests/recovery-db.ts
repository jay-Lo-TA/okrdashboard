import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { TestContext } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { Client } from "pg";
import { digest } from "../lib/security";

// Never accept a database URL or an existing PGDATA. Each copy is opened only
// after the preceding server has stopped, and never from the backup directory.
export async function recoveryDatabase(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "okr-d18-"));
  const bin = process.env.OKR_D18_PG_BIN;
  let active = false;
  t.after(async () => {
    if (!active) await rm(root, { recursive: true, force: true });
  });
  for (const key of Object.keys(process.env)) {
    if (
      key.startsWith("PG") ||
      ["DATABASE_URL", "OKR_PGLITE", "OKR_GRAPH_READ"].includes(key)
    )
      delete process.env[key];
  }
  if (bin) {
    assert.ok(isAbsolute(bin) && /^\/[\w./-]+$/.test(root));
    const version = execFileSync(join(bin, "postgres"), ["--version"], {
      encoding: "utf8",
    });
    assert.match(version, /PostgreSQL\) 18\./);
    t.diagnostic(version.trim());
    Object.assign(process.env, {
      PGHOST: root,
      PGPORT: "57429",
      PGDATABASE: "postgres",
      PGUSER: "agent18",
      LC_ALL: "C",
    });
  } else t.diagnostic("PGlite");
  return async function open<T>(
    name: string,
    from: string | null,
    verify: (db: Client) => Promise<T>,
  ) {
    const dir = join(root, name);
    if (from) {
      const backup = join(root, from + "-backup");
      const options = { recursive: true, force: false, errorOnExist: true };
      await cp(join(root, from), backup, options);
      await cp(backup, dir, options);
    }
    let stop: () => Promise<void>;
    if (bin) {
      if (!from)
        execFileSync(join(bin, "initdb"), [
          "-D",
          dir,
          "--no-locale",
          "-E",
          "UTF8",
          "-U",
          "agent18",
          "-A",
          "trust",
        ]);
      const control = (...args: string[]) =>
        execFileSync(join(bin, "pg_ctl"), ["-D", dir, "-w", ...args]);
      active = true;
      control(
        "-l",
        join(root, "server.log"),
        "-o",
        "-h '' -p 57429 -k " + root,
        "start",
      );
      stop = async () => {
        control("-m", "fast", "stop");
      };
    } else {
      const db = await PGlite.create(dir);
      const server = new PGLiteSocketServer({ db, port: 0, maxConnections: 8 });
      await server.start();
      process.env.OKR_PGLITE = "1";
      process.env.DATABASE_URL =
        "postgres://postgres:postgres@" + server.getServerConn() + "/postgres";
      stop = async () => {
        await server.stop();
        await db.close();
      };
    }
    const db = new Client({ connectionString: process.env.DATABASE_URL });
    try {
      await db.connect();
      if (bin) {
        const [pg] = (await db.query("SHOW data_directory")).rows;
        assert.equal(await realpath(pg.data_directory), await realpath(dir));
      }
      return await verify(db);
    } finally {
      await db.end();
      await stop();
      active = false;
    }
  };
}

// Sort in SQL and keep timestamps as server text, including microseconds.
// Only per-table checksums can reach the test failure output.
export async function checksums(db: Client) {
  const { rows } = await db.query(
    "SELECT quote_ident(tablename) AS name FROM pg_tables WHERE schemaname='public'",
  );
  const result: Record<string, string> = {};
  for (const { name } of rows) {
    const { rows: data } = await db.query(
      "SELECT to_jsonb(r)::text FROM " + name + " r ORDER BY 1",
    );
    result[name] = digest(JSON.stringify(data));
  }
  return result;
}
