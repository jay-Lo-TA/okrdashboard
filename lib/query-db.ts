import { Client } from "pg";
import { readSnapshotGraph } from "./okr-graph";

const queries = {
  nodes:
    "SELECT snapshot_id,observed_at,record_id,kind,title,status,progress FROM query_api.nodes WHERE record_id=$1",
  nodeFacts:
    "SELECT snapshot_id,observed_at,record_id,kind,CASE WHEN progress ~ '^[0-9]+([.][0-9]+)?%?$' THEN progress END AS progress FROM query_api.nodes WHERE record_id=$1",
  edges:
    "SELECT snapshot_id,parent_id,child_id FROM query_api.edges WHERE (parent_id=$1 OR child_id=$1)",
  people:
    "SELECT snapshot_id,record_id,owner,assistants,dept,owner_ids FROM query_api.people WHERE record_id=$1",
  byOwner:
    "SELECT snapshot_id,record_id,owner,assistants,dept,owner_ids FROM query_api.people WHERE ($1=ANY(owner_ids) OR $1=ANY(string_to_array(owner,'；')))",
  byDepartment:
    "SELECT snapshot_id,record_id,owner,assistants,dept,owner_ids FROM query_api.people WHERE $1=ANY(CASE WHEN dept='' THEN ARRAY[''] ELSE string_to_array(dept,'；') END)",
  statistics:
    "SELECT report_id,week_version_id,period_start,period_end,published_at,total,filled,missing,rate FROM query_api.statistics WHERE report_id=$1",
  logs: "SELECT report_id,kr_id,log_id,body,filled_at,reported_progress FROM query_api.logs WHERE report_id=$1",
  logFacts:
    "SELECT report_id,kr_id,log_id,filled_at,reported_progress FROM query_api.logs WHERE report_id=$1",
  authors:
    "SELECT report_id,kr_id,log_id,author FROM query_api.authors WHERE report_id=$1",
  analysis:
    "SELECT report_id,kr_id,summary,risk FROM query_api.analysis WHERE report_id=$1",
  focus:
    "SELECT report_id,category,item FROM query_api.focus WHERE report_id=$1",
  progress:
    "SELECT report_id,snapshot_id,kr_id,log_id,body,reported_progress,business_ms,period_start,period_end FROM query_api.progress WHERE kr_id=$1",
  progressFacts:
    "SELECT report_id,snapshot_id,kr_id,log_id,reported_progress,business_ms,period_start,period_end FROM query_api.progress WHERE kr_id=$1",
};

// No matching group means zero eligible KRs, not the entire report.
const filteredStatistics = `SELECT s.report_id,s.week_version_id,s.period_start,s.period_end,s.published_at,
  coalesce(g.total,0) AS total,coalesce(g.filled,0) AS filled,
  coalesce(g.total-g.filled,0) AS missing,round(100.0*g.filled/nullif(g.total,0),1) AS rate
  FROM query_api.statistics s LEFT JOIN query_api.filtered_statistics g
    ON g.report_id=s.report_id AND g.owner_key IS NOT DISTINCT FROM $2
    AND g.dept IS NOT DISTINCT FROM $3
  WHERE s.report_id=$1 AND s.week_version_id IS NOT NULL AND s.total IS NOT NULL`;

// Require explicit endpoints. Do not let pg fill missing credentials or accept
// connection-string parameters that can replace the identity or startup options.
function endpoint(value: string | undefined) {
  const url = new URL(value ?? "");
  const socket = url.searchParams.get("host");
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !url.hostname ||
    !url.username ||
    url.pathname.length < 2 ||
    (socket !== null && !socket.startsWith("/")) ||
    [...url.searchParams.keys()].some(
      (key) => !["host", "sslmode"].includes(key),
    ) ||
    url.searchParams.getAll("host").length > 1 ||
    url.searchParams.getAll("sslmode").some((mode) => mode !== "verify-full")
  )
    throw new Error();
  return {
    host: socket ?? url.hostname,
    port: Number(url.port || 5432),
    database: decodeURIComponent(url.pathname.slice(1)),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    ssl: url.searchParams.has("sslmode"),
  };
}

// Server only. Authorize the operation and its field dependencies before calling.
export async function queryBusiness(
  operation: keyof typeof queries,
  id: string,
  pin?:
    | { snapshotId: string; reportId?: string }
    | { logId: string }
    | { owner: string | undefined; dept: string | undefined },
) {
  if (
    typeof operation !== "string" ||
    !Object.hasOwn(queries, operation) ||
    typeof id !== "string" ||
    (!id && operation !== "byDepartment")
  )
    throw new Error("业务检索暂不可用");
  return readBusiness(async (client) => {
    let sql = queries[operation];
    const values: (string | undefined)[] = [id];
    if (pin && "owner" in pin) {
      if (operation !== "statistics") throw new Error();
      sql = filteredStatistics;
      values.push(pin.owner, pin.dept);
    } else if (pin && "snapshotId" in pin) {
      sql += " AND snapshot_id=$2";
      values.push(pin.snapshotId);
      if (pin.reportId !== undefined) {
        sql += " AND report_id=$3";
        values.push(pin.reportId);
      }
    } else if (pin) {
      sql += " AND log_id=$2";
      values.push(pin.logId);
    }
    return (await client.query(sql, values)).rows;
  });
}

export class BusinessUnavailable extends Error {}
export type BusinessClient = Pick<Client, "query">;

// Only server-side readers supply SQL. The search path resolves the shared
// calendar queries against release-bound views, never the application schema.
async function readBusiness<T>(read: (db: BusinessClient) => Promise<T>) {
  let client: Client | undefined;
  try {
    if (process.env.OKR_PGLITE === "1") throw new Error();
    const app = endpoint(process.env.DATABASE_URL);
    const target = endpoint(process.env.OKR_QUERY_DATABASE_URL);
    if (
      target.user !== "okr_query" ||
      app.user === target.user ||
      !target.password ||
      target.host !== app.host ||
      !target.port ||
      target.port !== app.port ||
      target.database !== app.database ||
      (app.ssl && !target.ssl)
    )
      throw new Error();
    client = new Client({
      ...target,
      application_name: "okr-query",
      options: "-c search_path=pg_catalog,query_api -c jit=off",
      connectionTimeoutMillis: 3000,
      statement_timeout: 5000,
    });
    let disconnected = false;
    client.on("error", () => {
      disconnected = true;
    });
    await client.connect();
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const {
      rows: [access],
    } = await client.query(
      `SELECT current_user,session_user,current_database() AS db,ok FROM query_api.isolated`,
    );
    if (
      disconnected ||
      !access?.ok ||
      access.current_user !== target.user ||
      access.session_user !== target.user ||
      access.db !== target.database
    )
      throw new Error();
    const result = await read(client);
    await client.query("COMMIT");
    if (disconnected) throw new Error();
    return result;
  } catch {
    throw new BusinessUnavailable("业务检索暂不可用");
  } finally {
    await client?.end().catch(() => {});
  }
}

export const businessQueries = {
  read: readBusiness,
  graph: (db: BusinessClient, id: string) =>
    readSnapshotGraph(db, id, "member", true),
};
