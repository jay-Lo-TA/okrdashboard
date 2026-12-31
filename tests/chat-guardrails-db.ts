import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { Client } from "pg";
import { queryChatData, type ChatAccess } from "../lib/chat-access";
import { queryBusiness } from "../lib/query-db";
import { queryWeekRange } from "../lib/week-query";
import { applyMigrations } from "../lib/migrations";
import { writeSnapshot } from "../lib/okr-snapshot";
import { backfillReports } from "../lib/report-backfill";
import { updateLogs } from "../lib/week-update-content";
import { seedAgent } from "./agent-fixtures";
import { recoveryDatabase } from "./recovery-db";

const sensitive = [
  "admins",
  "sessions",
  "configurations",
  "conversations",
  "chat_messages",
  "chat_input_checks",
  "memories",
  "snapshots",
  "reports",
  "okr_log_authors",
];
const columns = {
  nodes: "snapshot_id observed_at record_id kind title status progress",
  edges: "snapshot_id parent_id child_id",
  people: "snapshot_id record_id owner assistants dept owner_ids",
  statistics:
    "report_id week_version_id period_start period_end published_at total filled missing rate",
  logs: "report_id kr_id log_id body filled_at reported_progress",
  authors: "report_id kr_id log_id author",
  analysis: "report_id kr_id summary risk",
  focus: "report_id category item",
  progress:
    "report_id snapshot_id kr_id log_id body reported_progress business_ms period_start period_end",
};

test("原生 PostgreSQL 专用检索账号", async (t) => {
  assert.ok(process.env.OKR_D18_PG_BIN);
  assert.ok(process.getuid?.());
  const open = await recoveryDatabase(t);
  await open("queries", null, async (admin) => {
    assert.equal((await stat(process.env.PGHOST!)).mode & 0o077, 0);
    assert.equal(
      (await admin.query("SHOW listen_addresses")).rows[0].listen_addresses,
      "",
    );
    t.diagnostic(
      "verified fresh data directory, private socket only, TCP disabled",
    );
    const login = async (user: string) => {
      const client = new Client({ user });
      await client.connect();
      return client;
    };
    await admin.query(`CREATE ROLE migrator LOGIN; CREATE ROLE runtime LOGIN;
      GRANT CREATE ON SCHEMA public TO migrator;
      SET okr.application_role = 'runtime'; SET okr.dedicated_database = 'postgres'`);
    const migration = await login("migrator");
    const migrate = async () => {
      const applied: string[] = [];
      await migration.query("BEGIN");
      await applyMigrations(
        {
          query: migration.query.bind(migration),
          exec: (sql) => migration.query(sql),
        },
        (name) => applied.push(name),
      );
      await migration.query("COMMIT");
      return applied;
    };
    assert.ok((await migrate()).length);
    await admin.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO runtime;
      GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO runtime`);
    const app = await login("runtime");
    const fixture = await seedAgent(
      {
        query: app.query.bind(app),
        async transaction(fn) {
          await app.query("BEGIN");
          const result = await fn(app);
          await app.query("COMMIT");
          return result;
        },
      },
      false,
      [],
      new Date(),
    );
    const { reportId, releases, snapshotId } = fixture;
    const published = releases[2].reportId;
    await app.query(`INSERT INTO memories(id,account_id,content)
      SELECT gen_random_uuid(),account_id,'ACCOUNT_ONLY' FROM conversations;
      INSERT INTO chat_messages(id,account_id,conversation_id,request_id,role,content,status)
      SELECT gen_random_uuid(),account_id,id,gen_random_uuid(),'user','ACCOUNT_ONLY','completed' FROM conversations;
      WITH answers AS (
        INSERT INTO chat_messages(id,account_id,conversation_id,request_id,role,content,status)
        SELECT gen_random_uuid(),account_id,conversation_id,request_id,'assistant','','pending' FROM chat_messages
        RETURNING id
      )
      INSERT INTO chat_input_checks(answer_id,fingerprint) SELECT id,'ACCOUNT_ONLY' FROM answers;
      INSERT INTO reports(id,snapshot_id,data)
      SELECT gen_random_uuid(),snapshot_id,data FROM reports WHERE job_id IS NOT NULL`);
    // Two successful previews compete with the selected one. The newest is
    // for the previous period, the other was superseded in this period.
    for (const previous of [true, false]) {
      const job = randomUUID(),
        draft = randomUUID();
      await app.query(
        `INSERT INTO jobs(id,kind,status,input,output) VALUES($1,'report','succeeded','{}',$2)`,
        [job, { reportId: draft }],
      );
      const start =
        new Date(Date.parse(fixture.start) - 7 * 86400000 + 8 * 3600000)
          .toISOString()
          .slice(0, 19) + "+08:00";
      await app.query(
        `INSERT INTO reports(id,snapshot_id,job_id,data,created_at)
         SELECT $2,snapshot_id,$3,CASE WHEN $4 THEN jsonb_set(data,'{run}',data->'run' || $5::jsonb) ELSE data END,
           created_at + CASE WHEN $4 THEN interval '1 second' ELSE interval '-1 second' END
         FROM reports WHERE id=$1`,
        [reportId, draft, job, previous, { start, end: fixture.start }],
      );
    }
    assert.equal(
      (
        await app.query(
          "SELECT count(*) FROM report_review_state WHERE review_status='pending'",
        )
      ).rows[0].count,
      "3",
    );
    await app.query(
      `UPDATE report_page_krs SET analysis = analysis || '{"private":"ACCOUNT_ONLY"}'
      WHERE report_id=$1`,
      [published],
    );
    await app.query(
      `UPDATE report_pages SET meeting_focus='{"risks":[{"text":"published item","private":"ACCOUNT_ONLY"},{"text":{"value":"ACCOUNT_ONLY"}}]}'
       WHERE report_id=$1`,
      [published],
    );
    const provision = await readFile("scripts/provision-query.sql", "utf8");
    const revoke = await readFile("scripts/revoke-query.sql", "utf8");
    const oldRights = async () =>
      (
        await admin.query(`SELECT rolname,
      has_database_privilege(oid,current_database(),'TEMP') AS temp,
      has_schema_privilege(oid,'public','USAGE') AS usage,
      has_schema_privilege(oid,'public','CREATE') AS ddl,
      has_function_privilege(oid,'public.project_report_page(public.reports)','EXECUTE') AS project,
      has_function_privilege(oid,'lo_create(oid)','EXECUTE') AS large_objects,
      has_table_privilege(oid,'public.reports','INSERT') AS insert_report
      FROM pg_roles WHERE rolname IN ('runtime','migrator') ORDER BY rolname`)
      ).rows;
    const originalRights = await oldRights();
    const usable = async () => {
      assert.deepEqual(await oldRights(), originalRights);
      assert.deepEqual(await migrate(), []);
      await migration.query(
        "BEGIN; CREATE TABLE public.schema_probe(i int); ROLLBACK",
      );
      await app.query(`BEGIN; CREATE TEMP TABLE app_probe(i int);
        INSERT INTO reports(id,data) VALUES(gen_random_uuid(),'{}'); ROLLBACK`);
      assert.equal(
        (await app.query("SELECT count(*) FROM admins")).rows[0].count,
        "3",
      );
      t.diagnostic(
        "prior rights unchanged, migration replay=0, DDL + app insert/trigger OK",
      );
    };
    await t.test("共享实例与中断供应均原子失败", async () => {
      await assert.rejects(admin.query(revoke), /Unexpected database state/);
      await admin.query("ROLLBACK");
      await admin.query("CREATE ROLE unrelated LOGIN");
      await assert.rejects(admin.query(provision), /Dedicated database/);
      await admin.query("ROLLBACK");
      assert.equal(
        (
          await admin.query(
            "SELECT has_database_privilege('unrelated',current_database(),'TEMP') AS allowed",
          )
        ).rows[0].allowed,
        true,
      );
      await admin.query("DROP ROLE unrelated");
      await assert.rejects(
        admin.query(provision.replace("COMMIT;", "SELECT 1/0; COMMIT;")),
        { code: "22012" },
      );
      await admin.query("ROLLBACK");
      assert.deepEqual(
        (
          await admin.query(`SELECT to_regrole('okr_query') AS login,to_regnamespace('query_api') AS schema,
         has_database_privilege('runtime',current_database(),'TEMP') AS temp`)
        ).rows,
        [{ login: null, schema: null, temp: true }],
      );
      await usable();
    });
    await admin.query(provision);
    await admin.query("ALTER ROLE okr_query LOGIN");
    const reader = await login("okr_query");
    const url = (user: string) =>
      "postgres://" +
      user +
      ":" +
      randomUUID() +
      "@localhost:" +
      process.env.PGPORT +
      "/postgres?host=" +
      encodeURIComponent(process.env.PGHOST!);
    process.env.DATABASE_URL = url("runtime");
    const connection = (process.env.OKR_QUERY_DATABASE_URL = url("okr_query"));
    try {
      const inventory = async () =>
        (
          await admin.query(`
        SELECT c.relname,r.rolname,c.reloptions,c.relacl::text,pg_get_viewdef(c.oid) AS definition
        FROM pg_class c JOIN pg_roles r ON r.oid=c.relowner
        WHERE c.relnamespace='query_api'::regnamespace ORDER BY c.relname`)
        ).rows;
      await t.test("隔离登录、角色路径、默认授权及视图所有权", async () => {
        for (const [client, name] of [
          [admin, "agent18"],
          [migration, "migrator"],
          [app, "runtime"],
          [reader, "okr_query"],
        ] as const) {
          const {
            rows: [identity],
          } = await client.query(
            "SELECT current_user,session_user,rolcreaterole FROM pg_roles WHERE rolname=current_user",
          );
          assert.deepEqual(identity, {
            current_user: name,
            session_user: name,
            rolcreaterole: name === "agent18",
          });
          t.diagnostic(JSON.stringify(identity));
        }
        const { rows } =
          await reader.query(`SELECT rolname,rolsuper,rolinherit,rolcreaterole,rolcreatedb,rolreplication,rolbypassrls,rolcanlogin,
          has_database_privilege(oid,current_database(),'TEMP,CREATE') AS writable,
          EXISTS(SELECT FROM pg_auth_members WHERE member=r.oid) AS member
          FROM pg_roles r WHERE rolname IN ('okr_query','okr_query_owner') ORDER BY rolname`);
        t.diagnostic(JSON.stringify(rows));
        assert.equal(rows.length, 2);
        for (const { rolname, rolcanlogin, ...privileges } of rows) {
          assert.equal(rolcanlogin, rolname === "okr_query");
          assert.ok(
            Object.values(privileges).every((value) => value === false),
          );
        }
        const views = await inventory();
        assert.deepEqual(
          views.map((v) => v.relname),
          [
            ...Object.keys(columns),
            "shared_snapshot",
            "shared_logs",
            "shared_people",
            "shared_nodes",
            "progress_logs",
            "sync_schedule",
            "app_state",
            "okr_week_rules",
            "week_releases",
            "okr_week_versions",
            "okr_week_krs",
            "okr_week_hits",
            "okr_week_logs",
            "okr_week_updates",
            "okr_week_update_hits",
            "okr_week_supplements",
            "okr_logs",
            "okr_log_created_times",
            "okr_log_krs",
            "okr_snapshots",
            "okr_nodes",
            "okr_edges",
            "okr_node_people",
            "published_reports",
            "report_focus_edits",
            "report_pages",
            "report_page_krs",
            "report_reconciliations",
            "publications",
            "legacy_report_releases",
            "filtered_statistics",
            "author_counts",
            "isolated",
            "active",
            "published",
            "log_details",
          ].sort(),
        );
        for (const v of views) {
          assert.equal(v.rolname, "okr_query_owner");
          assert.deepEqual(v.reloptions, ["security_barrier=true"]);
          if (!["active", "published", "log_details"].includes(v.relname))
            assert.match(v.relacl, /okr_query=r\//);
        }
        for (const role of ["okr_query", "okr_query_owner"])
          assert.equal(
            (
              await admin.query(
                "SELECT has_any_column_privilege($1,'public.okr_week_krs','SELECT') AS allowed",
                [role],
              )
            ).rows[0].allowed,
            false,
          );
        const groups = await reader.query(
          "SELECT * FROM query_api.filtered_statistics",
        );
        assert.deepEqual(
          groups.fields.map((f) => f.name),
          ["report_id", "owner_key", "dept", "total", "filled"],
        );
        assert.ok(groups.rows.length);
        assert.ok(
          groups.rows.every((row) =>
            releases.some((r) => r.reportId === row.report_id),
          ),
        );
        assert.deepEqual(
          (
            await reader.query(`SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND has_function_privilege(p.oid,'EXECUTE')`)
          ).rows,
          [],
        );
        assert.deepEqual(
          (
            await reader.query(`SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind IN ('r','v')
          AND has_any_column_privilege(oid,'SELECT,UPDATE,INSERT,REFERENCES')`)
          ).rows,
          [],
        );
        assert.deepEqual(
          (await reader.query("SELECT * FROM query_api.isolated")).rows,
          [{ ok: true }],
        );
        await migration.query(
          "CREATE FUNCTION public.future() RETURNS int LANGUAGE sql AS 'SELECT 1'",
        );
        assert.equal(
          (await app.query("SELECT public.future() AS value")).rows[0].value,
          1,
        );
        assert.equal(
          (
            await reader.query(
              "SELECT has_function_privilege(oid,'EXECUTE') AS allowed FROM pg_proc WHERE proname='future'",
            )
          ).rows[0].allowed,
          false,
        );
      });
      await t.test(
        "策略列仅应用可读写，检索登录和视图所有者均无权访问",
        async () => {
          for (const column of [
            "chat_policy",
            "chat_draft",
            "chat_policy_trials",
            "chat_policy_preview",
            "shared_source",
            "share_revision",
            "share_preview",
            "share_check",
          ]) {
            await app.query(
              `UPDATE app_state SET ${column}=${column} WHERE id=1 RETURNING ${column}`,
            );
            const { rows } = await admin.query(
              `SELECT rolname,has_column_privilege(oid,'public.app_state',$1,
               'SELECT,INSERT,UPDATE,REFERENCES') AS allowed FROM pg_roles
             WHERE rolname IN ('okr_query','okr_query_owner') ORDER BY rolname`,
              [column],
            );
            assert.deepEqual(rows, [
              { rolname: "okr_query", allowed: false },
              { rolname: "okr_query_owner", allowed: false },
            ]);
            await assert.rejects(
              reader.query(`SELECT ${column} FROM public.app_state`),
              {
                code: "42501",
              },
            );
          }
        },
      );
      await t.test("确认敏感对象有数据，真实连接逐项拒读", async () => {
        for (const table of sensitive) {
          assert.equal(
            (await app.query("SELECT 1 FROM public." + table + " LIMIT 1"))
              .rowCount,
            1,
          );
          await assert.rejects(reader.query("SELECT * FROM public." + table), {
            code: "42501",
          });
          t.diagnostic(table + " 42501");
        }
        // Also prove table ACLs independently of the schema fence.
        await admin.query("GRANT USAGE ON SCHEMA public TO okr_query");
        const lookup = "SELECT * FROM public.chat_memory_matches(NULL,'{}')";
        assert.deepEqual((await app.query(lookup)).rows, []);
        await assert.rejects(reader.query(lookup), { code: "42501" });
        for (const table of sensitive)
          await assert.rejects(reader.query("SELECT * FROM public." + table), {
            code: "42501",
            message: "permission denied for table " + table,
          });
        await admin.query("REVOKE USAGE ON SCHEMA public FROM okr_query");
        for (const name of ["active", "published", "log_details"])
          await assert.rejects(
            reader.query("SELECT * FROM query_api." + name),
            { code: "42501" },
          );
      });
      await t.test("无只读事务，写、建表、函数、切换身份均拒绝", async () => {
        assert.equal(
          (await reader.query("SHOW transaction_read_only")).rows[0]
            .transaction_read_only,
          "off",
        );
        const before = await app.query(
          "SELECT * FROM okr_nodes ORDER BY snapshot_id,record_id",
        );
        for (const sql of [
          "INSERT INTO public.okr_nodes DEFAULT VALUES",
          "UPDATE public.okr_nodes SET title='changed'",
          "DELETE FROM public.okr_nodes",
          "TRUNCATE public.okr_nodes",
          "CREATE TABLE public.extra(i int)",
          "CREATE TABLE query_api.extra(i int)",
          "CREATE TEMP TABLE extra(i int)",
          "CREATE SCHEMA extra",
          "SELECT lo_create(0)",
          "SELECT lo_from_bytea(0,'')",
          "SELECT public.future()",
          "SELECT pg_notify('probe','test')",
          "SET ROLE runtime",
          "SET ROLE migrator",
          "SET ROLE agent18",
          "SET ROLE okr_query_owner",
        ]) {
          await assert.rejects(reader.query(sql), { code: "42501" }, sql);
          t.diagnostic(sql + " 42501");
        }
        assert.equal(
          (
            await reader.query(
              "SELECT has_table_privilege('query_api.nodes','UPDATE') AS allowed",
            )
          ).rows[0].allowed,
          false,
        );
        await assert.rejects(
          reader.query("UPDATE query_api.nodes SET title='changed'"),
          { code: "55000" },
        );
        assert.deepEqual(
          (
            await app.query(
              "SELECT * FROM okr_nodes ORDER BY snapshot_id,record_id",
            )
          ).rows,
          before.rows,
        );
      });
      await t.test("受限检索按版本与授权选择列", async (sub) => {
        const accountId = fixture.admin.accountId;
        const access: ChatAccess = {
          scene: "risk",
          accountId,
          published: [
            "nodes",
            "relations",
            "people",
            "statistics",
            "logs",
            "analysis",
            "progress",
          ],
          async verify() {
            return { id: accountId, role: "admin" };
          },
        };
        const graph = { snapshotId, nodeId: "A" };
        const preview = { kind: "progress", ...graph, reportId } as const;
        const report = { reportId: published };
        for (const request of [
          { kind: "node", ...graph },
          { kind: "relations", ...graph },
          { kind: "people", ...graph },
          { kind: "people", snapshotId, owner: "p1" },
          { kind: "people", snapshotId, dept: "研发" },
          { kind: "statistics", ...report },
          { kind: "logs", ...report },
          { kind: "authors", ...report },
          { kind: "analysis", ...report },
          { kind: "focus", ...report },
          preview,
        ] as const) {
          const result = await queryChatData(access, request);
          assert.equal(result.status, "ok", request.kind);
          sub.diagnostic(
            request.kind +
              " " +
              result.rows.length +
              " " +
              Object.keys(result.rows[0]).join(" "),
          );
          if (request.kind === "statistics")
            assert.deepEqual(
              result.rows,
              await queryBusiness("statistics", published),
            );
          if (request.kind === "progress")
            assert.equal(result.source.versionId, reportId);
        }
        const reduced: ChatAccess = { ...access, published: ["nodes", "logs"] };
        const node = await queryChatData(reduced, { kind: "node", ...graph });
        assert.equal(node.status, "ok");
        assert.deepEqual(Object.keys(node.rows[0]).sort(), [
          "kind",
          "observed_at",
          "progress",
          "record_id",
          "snapshot_id",
        ]);
        const entry = await queryChatData(reduced, {
          kind: "logs",
          ...report,
          logId: "log-2A",
        });
        assert.equal(entry.status, "ok");
        assert.equal(entry.rows.length, 1);
        assert.deepEqual(Object.keys(entry.rows[0]).sort(), [
          "filled_at",
          "kr_id",
          "log_id",
          "report_id",
          "reported_progress",
        ]);
        // Simulate stale grants. Even a positive check cannot make another
        // version satisfy the bound predicate or expose a draft as published.
        for (const request of [
          { ...preview, reportId: published },
          { ...preview, snapshotId: randomUUID() },
          { kind: "relations", ...graph, snapshotId: randomUUID() },
          { kind: "logs", reportId },
        ] as const)
          assert.equal((await queryChatData(access, request)).status, "empty");
      });
      await t.test("批准列与发布版本、当前图谱、当期候选", async () => {
        for (const [name, fields] of Object.entries(columns)) {
          const result = await reader.query("SELECT * FROM query_api." + name);
          assert.deepEqual(
            result.fields.map((f) => f.name),
            fields.split(" "),
          );
          t.diagnostic(name + " " + result.rowCount + " " + fields);
          assert.ok(result.rows.length, name);
          assert.doesNotMatch(
            JSON.stringify(result.rows),
            /ACCOUNT_ONLY|PRIVATE_DRAFT_ANALYSIS/,
          );
          if (name === "progress") {
            assert.equal(result.rowCount, 1);
            assert.equal(result.rows[0].report_id, reportId);
            assert.equal(result.rows[0].log_id, "log-3A");
            assert.match(result.rows[0].body, /PRIVATE_BODY/);
          } else {
            assert.doesNotMatch(JSON.stringify(result.rows), /PRIVATE_/);
            for (const row of result.rows) {
              if (row.snapshot_id) assert.equal(row.snapshot_id, snapshotId);
              if (row.report_id)
                assert.ok(releases.some((r) => r.reportId === row.report_id));
            }
          }
        }
        assert.equal(
          (await reader.query("SELECT * FROM query_api.focus")).rowCount,
          1,
        );
        const stats = await queryBusiness("statistics", published);
        assert.deepEqual(
          stats.map(({ total, filled, missing, rate }) => [
            total,
            filled,
            missing,
            rate,
          ]),
          [["3", "3", "0", "100"]],
        );
        assert.equal((await queryBusiness("logs", published)).length, 3);
        assert.equal(
          (await queryBusiness("focus", published))[0].item,
          "published item",
        );
        for (const [table, key, field, value] of [
          [
            "snapshots",
            "id",
            "data",
            `jsonb_set(data,'{raw,logs,0,fields,body}','"other"')`,
          ],
          [
            "snapshots",
            "id",
            "data",
            `jsonb_set(data,'{raw,logs,0,fields,krIds}','["B"]')`,
          ],
          [
            "report_page_krs",
            "report_id,filled,position",
            "node",
            `node || '{"title":"other"}'`,
          ],
          ["okr_nodes", "snapshot_id,record_id", "title", "'other'"],
          ["jobs", "id", "status", "'failed'"],
        ]) {
          await app.query("CREATE TEMP TABLE saved AS SELECT * FROM " + table);
          await app.query("UPDATE " + table + " SET " + field + "=" + value);
          assert.equal(
            (await reader.query("SELECT * FROM query_api.progress")).rowCount,
            0,
            table,
          );
          const join = key
            .split(",")
            .map((k) => "t." + k + "=s." + k)
            .join(" AND ");
          await app.query(
            `UPDATE ${table} t SET ${field}=s.${field} FROM saved s WHERE ${join}; DROP TABLE saved`,
          );
          assert.equal(
            (await reader.query("SELECT * FROM query_api.progress")).rowCount,
            1,
          );
        }
      });
      await t.test(
        "独立参数查询、故障、身份与授权漂移均无代查",
        async (sub) => {
          const { pool } = await import("../lib/db");
          const connections = sub.mock.method(Client.prototype, "connect");
          const poolCalls = sub.mock.method(pool, "connect");
          const logged = sub.mock.method(console, "error", () => {});
          const printed = sub.mock.method(console, "log", () => {});
          const warn = sub.mock.method(console, "warn", () => {});
          const fail = async () =>
            assert.rejects(queryBusiness("nodes", "A"), {
              message: "业务检索暂不可用",
            });
          for (const name of Object.keys(columns) as (keyof typeof columns)[]) {
            const result = await queryBusiness(
              name,
              ["nodes", "edges", "people", "progress"].includes(name)
                ? "A"
                : published,
            );
            assert.ok(result.length, name);
            assert.deepEqual(Object.keys(result[0]), columns[name].split(" "));
          }
          assert.deepEqual(await queryBusiness("logs", reportId), []);
          assert.deepEqual(await queryBusiness("nodes", "' OR true --"), []);
          await assert.rejects(queryBusiness("admins" as "nodes", "A"));
          delete process.env.OKR_QUERY_DATABASE_URL;
          await fail();
          for (const wrong of [
            process.env.DATABASE_URL!,
            url("migrator"),
            url("agent18"),
            connection + "&user=runtime",
            connection.replace("/postgres?", "/other?"),
            connection.replace("okr_query:", "other:"),
            "invalid",
          ]) {
            process.env.OKR_QUERY_DATABASE_URL = wrong;
            await fail();
          }
          process.env.OKR_QUERY_DATABASE_URL = connection;
          const savedApp = process.env.DATABASE_URL;
          process.env.DATABASE_URL = connection;
          await fail();
          delete process.env.DATABASE_URL;
          await fail();
          process.env.DATABASE_URL = savedApp;
          process.env.OKR_PGLITE = "1";
          await fail();
          delete process.env.OKR_PGLITE;
          assert.equal(
            connections.mock.calls.length,
            Object.keys(columns).length + 2,
          );
          for (const [grant, undo] of [
            [
              "GRANT runtime TO okr_query WITH INHERIT FALSE",
              "REVOKE runtime FROM okr_query",
            ],
            [
              "GRANT SELECT ON public.admins TO PUBLIC",
              "REVOKE SELECT ON public.admins FROM PUBLIC",
            ],
            [
              "GRANT SELECT (data) ON public.snapshots TO okr_query",
              "REVOKE SELECT (data) ON public.snapshots FROM okr_query",
            ],
            [
              "GRANT EXECUTE ON FUNCTION public.future() TO PUBLIC",
              "REVOKE EXECUTE ON FUNCTION public.future() FROM PUBLIC",
            ],
            [
              "GRANT SELECT ON public.reports TO okr_query_owner",
              "REVOKE SELECT ON public.reports FROM okr_query_owner",
            ],
            [
              "GRANT SELECT (username) ON public.admins TO okr_query_owner",
              "REVOKE SELECT (username) ON public.admins FROM okr_query_owner",
            ],
            [
              "ALTER ROLE okr_query BYPASSRLS",
              "ALTER ROLE okr_query NOBYPASSRLS",
            ],
            [
              "ALTER DEFAULT PRIVILEGES FOR ROLE migrator GRANT SELECT ON TABLES TO PUBLIC",
              "ALTER DEFAULT PRIVILEGES FOR ROLE migrator REVOKE SELECT ON TABLES FROM PUBLIC",
            ],
            [
              "CREATE TABLE public.unexpected(i int); ALTER TABLE public.unexpected OWNER TO okr_query",
              "DROP TABLE public.unexpected",
            ],
          ]) {
            await admin.query(grant);
            await fail();
            await admin.query(undo);
            if (grant.includes("public.reports TO"))
              await admin.query(provision);
            assert.deepEqual(
              (await reader.query("SELECT * FROM query_api.isolated")).rows,
              [{ ok: true }],
            );
          }
          await admin.query(
            "BEGIN; LOCK TABLE public.okr_nodes IN ACCESS EXCLUSIVE MODE",
          );
          const interrupted = fail();
          let terminated = false;
          for (let i = 0; i < 100 && !terminated; i++) {
            await wait(20);
            await admin.query("SELECT pg_stat_clear_snapshot()");
            const result =
              await admin.query(`SELECT pg_terminate_backend(pid) AS stopped FROM pg_stat_activity
            WHERE application_name='okr-query' AND usename='okr_query' AND wait_event_type='Lock'`);
            terminated = result.rows[0]?.stopped;
          }
          await admin.query("ROLLBACK");
          await interrupted;
          assert.equal(terminated, true);
          assert.equal(poolCalls.mock.callCount(), 0);
          assert.equal(
            logged.mock.callCount() +
              warn.mock.callCount() +
              printed.mock.callCount(),
            0,
          );
          for (const call of connections.mock.calls)
            assert.equal((call.this as { user: string }).user, "okr_query");
          assert.equal((await queryBusiness("nodes", "A")).length, 1);
          t.diagnostic(
            "terminated=1 app pool=0 log/error/warn=0 native connections only okr_query=" +
              connections.mock.callCount(),
          );
          await pool.end();
        },
      );
      await t.test(
        "旧发布指针只能单独授权日期报告，时刻区间须有周发布",
        async () => {
          const projections = [
            "statistics",
            "logs",
            "authors",
            "analysis",
            "focus",
          ] as const;
          const dates = {
            start: fixture.start.slice(0, 10),
            end: fixture.end.slice(0, 10),
          };
          for (const [kind, run] of [
            ["dates", dates],
            ["open", { start: fixture.start, end: fixture.end }],
            ["mixed", { ...dates, end: fixture.end }],
            ["reversed", { start: dates.end, end: dates.start }],
            ["invalid", { ...dates, start: "2025-02-29" }],
            ["rule", { ...dates, ruleVersion: "weekly:other" }],
            ["mismatch", { start: fixture.start, end: fixture.end }],
            ["preview", { ...dates, progressWeek: "currentWeek" }],
            ["unbound", { ...dates, weekVersionId: releases[2].weekVersionId }],
          ] as const) {
            const id = randomUUID();
            await app.query(
              `INSERT INTO reports(id,snapshot_id,data)
            SELECT $1,snapshot_id,jsonb_set(data,'{run}',((data->'run')-'progressWeek') || $2::jsonb)
              || '{"meetingFocus":{"risks":[{"text":"item"}]}}' FROM reports WHERE id=$3`,
              [id, run, reportId],
            );
            await app.query(
              "INSERT INTO publications(id,report_id,admin_id) VALUES(gen_random_uuid(),$1,$2)",
              [id, fixture.admin.accountId],
            );
            await app.query("UPDATE app_state SET report_id=$1", [id]);
            if (kind === "mismatch")
              await app.query(
                "UPDATE report_pages SET run=run || $2::jsonb WHERE report_id=$1",
                [id, dates],
              );
            if (kind === "open")
              assert.equal(
                (
                  await backfillReports(migration, {
                    mode: "apply",
                    report: id,
                  })
                ).gap,
                1,
              );
            assert.equal(
              (
                await app.query(
                  "SELECT FROM week_releases WHERE report_id=$1",
                  [id],
                )
              ).rowCount,
              0,
            );
            const direct = [],
              api = [];
            for (const name of projections) {
              direct.push(
                (
                  await reader.query(
                    "SELECT FROM query_api." + name + " WHERE report_id=$1",
                    [id],
                  )
                ).rowCount,
              );
              api.push((await queryBusiness(name, id)).length);
            }
            t.diagnostic(kind + " direct=" + direct + " api=" + api);
            const expected =
              kind === "dates" ? [1, 1, 1, 1, 1] : [0, 0, 0, 0, 0];
            assert.deepEqual([direct, api], [expected, expected], kind);
          }
          await app.query("UPDATE app_state SET report_id=NULL");
        },
      );
      await t.test(
        "更新日志和作者允许同来源跨快照复用，拒绝其他来源同名记录",
        async () => {
          const { weekVersionId } = releases[2];
          const {
            rows: [{ data }],
          } = await app.query(
            "SELECT s.data FROM snapshots s JOIN reports r ON r.snapshot_id=s.id WHERE r.id=$1",
            [published],
          );
          const other = randomUUID(),
            job = randomUUID(),
            revision = randomUUID();
          data.sourceKey = "feishu:" + "b".repeat(64);
          data.raw.logs[0].fields.body = data.logs[0].body = "OTHER_SOURCE";
          await app.query("BEGIN");
          await writeSnapshot(app, other, data);
          await app.query(
            "INSERT INTO jobs(id,kind,status,input) VALUES($1,'report','succeeded','{}')",
            [job],
          );
          await app.query(
            `INSERT INTO okr_week_updates(job_id,source_key,week_version_id,base_report_id,admin_id,preview_hash,config_id,snapshot_id,record_ids)
          SELECT $1,source_key,$2,$3,$4,'mock',config_id,$5,'{}' FROM sync_schedule WHERE purpose='friday'`,
            [
              job,
              weekVersionId,
              published,
              fixture.admin.accountId,
              snapshotId,
            ],
          );
          await app.query(
            `INSERT INTO okr_week_update_hits
          SELECT $1,kr_id,log_id,CASE WHEN kr_id='A' THEN $2 ELSE log_snapshot_id END
          FROM okr_week_hits WHERE version_id=$3`,
            [snapshotId, other, weekVersionId],
          );
          await app.query(
            `INSERT INTO reports(id,snapshot_id,week_version_id,data)
          SELECT $1,snapshot_id,week_version_id,jsonb_set(data,'{run,contentSnapshotId}',to_jsonb($2::text))
          FROM reports WHERE id=$3`,
            [revision, snapshotId, published],
          );
          await app.query(
            `INSERT INTO publications(id,report_id,admin_id,reviewer_id,reviewed_at,week_version_id,publication_order,preview_hash)
          VALUES(gen_random_uuid(),$1,$2,$2,now(),$3,4,'mock')`,
            [revision, fixture.admin.accountId, weekVersionId],
          );
          await app.query("COMMIT");
          assert.deepEqual(
            [
              ...(await updateLogs(app, snapshotId, weekVersionId)).keys(),
            ].sort(),
            ["B", "C"],
          );
          const observed = [];
          for (const name of ["logs", "authors"] as const) {
            const direct = await reader.query(
              "SELECT kr_id FROM query_api." +
                name +
                " WHERE report_id=$1 ORDER BY kr_id",
              [revision],
            );
            observed.push(
              direct.rows.map((row) => row.kr_id).join(),
              (await queryBusiness(name, revision))
                .map((row) => row.kr_id)
                .sort()
                .join(),
            );
            assert.equal((await queryBusiness(name, published)).length, 3);
          }
          t.diagnostic(
            "updated logs/authors direct + api " + JSON.stringify(observed),
          );
          assert.deepEqual(observed, ["B,C", "B,C", "B,C", "B,C"]);
        },
      );
      await t.test(
        "人员支持兼属部门，统计仍按指定发布版的冻结名册和命中筛选",
        async (sub) => {
          // The active node moved after publication. Historical filters must
          // follow the original roster even after the content revision above.
          await app.query(
            "UPDATE okr_nodes SET dept='研发；测试' WHERE snapshot_id=$1 AND record_id='A'",
            [snapshotId],
          );
          const filters = [
            { owner: "person:p1" },
            { owner: "person:p3", dept: "研发" },
            { dept: "测试" },
            { dept: "研发" },
            { dept: "" },
            { owner: "unassigned" },
            { owner: "unknown" },
            { owner: "person:none" },
            { owner: "person:p1", dept: "测试" },
          ];
          for (const role of ["admin", "member"] as const) {
            const accountId = (role === "admin" ? fixture.admin : fixture.first)
              .accountId;
            const ctx: ChatAccess = {
              accountId,
              published: ["people", "statistics"],
              scene: "chat",
              async verify() {
                return { id: accountId, role };
              },
            };
            const people = await queryChatData(ctx, {
              kind: "people",
              snapshotId,
              dept: "测试",
            });
            assert.equal(people.status, "ok");
            assert.deepEqual(
              people.rows.map((r) => "record_id" in r && r.record_id).sort(),
              ["A", "B", "X"],
            );
            for (const filter of filters) {
              const base = await queryWeekRange(
                app,
                { count: 4, ...filter },
                new Date(),
                [releases[2]],
              );
              const week = base.weeks.find(
                (w) => w.status === "published" && w.reportId === published,
              );
              assert.ok(week?.status === "published" && week.stats);
              const actual = await queryChatData(ctx, {
                kind: "statistics",
                reportId: published,
                ...filter,
              });
              assert.equal(actual.status, "ok");
              assert.deepEqual(actual.source.categories, [
                "people",
                "statistics",
              ]);
              assert.equal(actual.rows.length, 1);
              const [row] = actual.rows;
              assert.ok("total" in row);
              assert.equal(row.week_version_id, releases[2].weekVersionId);
              assert.deepEqual(Object.keys(row), columns.statistics.split(" "));
              const values = [row.total, row.filled, row.missing, row.rate].map(
                (n) => (n === null ? null : Number(n)),
              );
              const { total, filled, missing, rate } = week.stats;
              assert.deepEqual(values, [total, filled, missing, rate]);
              sub.diagnostic(JSON.stringify({ role, filter, values }));
            }
          }
        },
      );
      await t.test("填报人数只按发布版的业务时间和可核实身份去重", async () => {
        const id = releases[0].reportId;
        const counts = async () =>
          (
            await reader.query(
              "SELECT * FROM query_api.author_counts WHERE report_id=$1",
              [id],
            )
          ).rows;
        const expected = (people: number, unverified = false) => [
          { report_id: id, people: String(people), unverified },
        ];
        assert.deepEqual(await counts(), expected(1));
        assert.equal(
          (
            await reader.query(
              "SELECT FROM query_api.author_counts WHERE report_id=$1",
              [reportId],
            )
          ).rowCount,
          0,
        );
        await app.query(
          "UPDATE okr_log_authors SET person_id='p2' WHERE log_id='log-0B'",
        );
        assert.deepEqual(await counts(), expected(2));
        await app.query(
          "UPDATE okr_logs SET body='　 ' WHERE record_id='log-0B'",
        );
        assert.deepEqual(await counts(), expected(1));
        await app.query(
          "UPDATE okr_log_authors SET person_id=NULL WHERE log_id='log-0C'",
        );
        assert.deepEqual(await counts(), expected(1, true));
        await app.query(
          "UPDATE okr_logs SET business_date_raw=NULL WHERE record_id='log-0A'",
        );
        assert.deepEqual(await counts(), expected(0, true));
        await app.query(`UPDATE okr_logs l SET business_date_raw=(extract(epoch FROM v.period_end)*1000)::bigint::text
          FROM okr_week_versions v WHERE v.log_snapshot_id=l.snapshot_id AND l.record_id='log-0C'`);
        assert.deepEqual(await counts(), expected(0));
        await app.query(
          "UPDATE okr_logs SET business_date_raw='2026-01-01' WHERE record_id='log-0A'",
        );
        assert.deepEqual(await counts(), []);
      });
      await t.test("重复迁移与授权、撤销、恢复", async () => {
        const before = await inventory();
        await admin.query(provision);
        assert.deepEqual(await inventory(), before);
        await usable();
        await admin.query("ALTER ROLE okr_query NOLOGIN");
        await assert.rejects(admin.query(revoke), /Check target/);
        await admin.query("ROLLBACK");
        await reader.end();
        await admin.query("ALTER SCHEMA query_api OWNER TO migrator");
        await assert.rejects(admin.query(revoke), /Check target/);
        await admin.query(
          "ROLLBACK; ALTER SCHEMA query_api OWNER TO okr_query_owner",
        );
        await admin.query(revoke);
        assert.equal(
          (
            await admin.query(
              "SELECT to_regclass('public.query_week_counts') AS counts",
            )
          ).rows[0].counts,
          null,
        );
        await assert.rejects(login("okr_query"), { code: "28000" });
        await assert.rejects(queryBusiness("nodes", "A"), {
          message: "业务检索暂不可用",
        });
        assert.equal(
          (await admin.query("SELECT to_regnamespace('query_api') AS schema"))
            .rows[0].schema,
          null,
        );
        await usable();
        await admin.query(provision);
        await admin.query("ALTER ROLE okr_query LOGIN");
        assert.deepEqual(await inventory(), before);
        assert.equal((await queryBusiness("nodes", "A")).length, 1);
        await usable();
        await admin.query("ALTER ROLE okr_query NOLOGIN");
        await admin.query(revoke);
        await admin.query(revoke);
        await admin.query("SET okr.dedicated_database='other'");
        await assert.rejects(admin.query(revoke), /Check target/);
        await admin.query("ROLLBACK; SET okr.dedicated_database='postgres'");
        await admin.query("GRANT USAGE ON SCHEMA public TO PUBLIC");
        await assert.rejects(admin.query(revoke), /Unexpected database state/);
        await admin.query(
          "ROLLBACK; REVOKE USAGE ON SCHEMA public FROM PUBLIC",
        );
        for (const role of ["okr_query", "okr_query_owner"]) {
          await admin.query("CREATE ROLE " + role);
          await assert.rejects(admin.query(revoke), /Check target/);
          await admin.query("ROLLBACK; DROP ROLE " + role);
        }
        await admin.query("CREATE SCHEMA query_api");
        await assert.rejects(admin.query(revoke), /Check target/);
        await admin.query("ROLLBACK; DROP SCHEMA query_api");
        await admin.query(revoke);
        await assert.rejects(login("okr_query"), { code: "28000" });
        await usable();
      });
    } finally {
      await reader.end();
      await app.end();
      await migration.end();
    }
  });
});
