import { Client } from "pg";

const queries = {
  nodes:
    "SELECT snapshot_id,observed_at,record_id,kind,title,status,progress FROM query_api.nodes WHERE record_id=$1",
  edges:
    "SELECT snapshot_id,parent_id,child_id FROM query_api.edges WHERE parent_id=$1 OR child_id=$1",
  people:
    "SELECT snapshot_id,record_id,owner,assistants,dept,owner_ids FROM query_api.people WHERE record_id=$1",
  statistics:
    "SELECT report_id,week_version_id,period_start,period_end,published_at,total,filled,missing,rate FROM query_api.statistics WHERE report_id=$1",
  logs: "SELECT report_id,kr_id,log_id,body,filled_at,reported_progress FROM query_api.logs WHERE report_id=$1",
  authors:
    "SELECT report_id,kr_id,log_id,author FROM query_api.authors WHERE report_id=$1",
  analysis:
    "SELECT report_id,kr_id,summary,risk FROM query_api.analysis WHERE report_id=$1",
  focus:
    "SELECT report_id,category,item FROM query_api.focus WHERE report_id=$1",
  progress:
    "SELECT report_id,snapshot_id,kr_id,log_id,body,reported_progress,business_ms,period_start,period_end FROM query_api.progress WHERE kr_id=$1",
};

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
) {
  let client: Client | undefined;
  try {
    if (
      process.env.OKR_PGLITE === "1" ||
      typeof operation !== "string" ||
      !Object.hasOwn(queries, operation) ||
      typeof id !== "string" ||
      !id
    )
      throw new Error();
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
      options: "-c search_path=pg_catalog",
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
    const result = await client.query(queries[operation], [id]);
    await client.query("COMMIT");
    if (disconnected) throw new Error();
    return result.rows;
  } catch {
    throw new Error("业务检索暂不可用");
  } finally {
    await client?.end().catch(() => {});
  }
}
