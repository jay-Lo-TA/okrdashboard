// Isolated socket fixtures have no roles. Emulate the client handshake here
// only. Database permission and projection tests use a fresh native cluster.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { readSnapshotGraph } from "../lib/okr-graph";

function syntheticQueries() {
  const url = new URL(process.env.DATABASE_URL!);
  assert.equal(process.env.OKR_PGLITE, "1");
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.username, "postgres");
  url.username = "okr_query";
  url.password = randomUUID();
  process.env.OKR_QUERY_DATABASE_URL = url.href;
  delete process.env.OKR_PGLITE;
  const query = Client.prototype.query;
  const graphs = new WeakMap<
    Client,
    Awaited<ReturnType<typeof readSnapshotGraph>>
  >();
  Client.prototype.query = function (
    this: Client,
    sql: string,
    ...args: unknown[]
  ) {
    const call = (statement: string, ...params: unknown[]) =>
      Reflect.apply(query, this, [statement, ...params]);
    if (this.user !== "okr_query") return call(sql, ...args);
    if (sql.includes("query_api.isolated"))
      return Promise.resolve({
        rows: [
          {
            ok: true,
            current_user: "okr_query",
            session_user: "okr_query",
            db: "postgres",
          },
        ],
      });
    // Old synthetic unit tests deliberately keep graphs without observations.
    if (
      sql.includes('AS "extractedAt"') &&
      sql.includes("FROM okr_snapshots WHERE snapshot_id=$1")
    ) {
      return readSnapshotGraph(
        { query: call },
        (args[0] as string[])[0],
        "member",
      ).then((graph) => {
        graphs.set(this, graph);
        return {
          rows: graph ? [{ extractedAt: graph.snapshot.extractedAt }] : [],
        };
      });
    }
    if (
      sql.includes(
        "FROM okr_nodes n WHERE n.snapshot_id=$1 ORDER BY n.position",
      ) &&
      graphs.has(this)
    ) {
      const graph = graphs.get(this)!;
      return Promise.resolve({
        rows: Object.values(graph!.nodes)
          .filter((n) => n.type !== "a")
          .map((n) => ({
            ...n,
            children: n.children.map((id) => graph!.nodes[id]?.id ?? id),
          })),
      });
    }
    return call(sql, ...args);
  } as typeof query;
}

syntheticQueries();
// Keep the application connection's PGlite Parse/Bind pairs serialized
// while the mock query client uses a separate socket.
const query = Pool.prototype.query;
Pool.prototype.query = async function (
  this: Pool,
  sql: string,
  values?: unknown[],
) {
  if (!values?.length) return Reflect.apply(query, this, [sql, values]);
  const c = await this.connect();
  try {
    await c.query("BEGIN");
    const result = await c.query(sql, values);
    await c.query("COMMIT");
    return result;
  } catch (error) {
    await c.query("ROLLBACK");
    throw error;
  } finally {
    c.release();
  }
} as typeof query;
