import { randomUUID } from "node:crypto";
import { z } from "zod";
import { query, configuration, latest, transaction } from "./db";
import {
  admin,
  requireAccount,
  loginRedirect,
  login,
  checkOrigin,
  HttpError,
  sessionCookie,
  logout,
} from "./auth";
import { encrypt, digest, redact } from "./security";
import {
  sourceSchema,
  modelSchema,
  runSchema,
  manualRunSchema,
  reportScheduleSchema,
} from "./types";
import { Feishu, FeishuPermissionError } from "./feishu";
import { chat } from "./reports";
import { defaultReportSchedule, nextRun } from "./schedule-time";
import { instructionInput, prepareVersion } from "./instruction-config";
import { handleTrial } from "./trial-api";
import {
  focusEditSchema,
  editFocus,
  editableFocus,
  focusChanges,
} from "./meeting-focus";
import {
  initialInstruction,
  instructionFromConfig,
} from "./system-instruction";
import {
  coverageRequest,
  getCoverage,
  instructionRequest,
  prepareInstruction,
} from "./workbench-assistant";
const json = (v: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(v, {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });
function exposed(r: any) {
  if (!r) return null;
  const { encryptedSecret, encryptedKey, ...data } = r.data;
  return {
    ...r,
    data: {
      ...data,
      secretConfigured: !!encryptedSecret,
      keyConfigured: !!encryptedKey,
    },
  };
}
async function save(kind: string, data: any, baseId?: string | null) {
  return transaction(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(726452)");
    if (baseId !== undefined) {
      const current = await c.query(
        "SELECT id FROM configurations WHERE kind=$1 AND data ? 'systemPrompt' ORDER BY version DESC LIMIT 1",
        [kind],
      );
      if ((current.rows[0]?.id ?? null) !== baseId)
        throw new HttpError(
          409,
          "系统指令已有更新，请先保留修改并刷新页面核对最新版本",
        );
    }
    const version = Number(
      (
        await c.query(
          "SELECT coalesce(max(version),0)+1 AS v FROM configurations WHERE kind=$1",
          [kind],
        )
      ).rows[0].v,
    );
    return (
      await c.query(
        "INSERT INTO configurations(id,kind,name,version,data) VALUES($1,$2,$3,$4,$5) RETURNING *",
        [randomUUID(), kind, data.name, version, data],
      )
    ).rows[0];
  });
}
async function secretFor(
  body: any,
  kind: string,
  key: string,
  encryptedKey: string,
) {
  if (body[key]) return encrypt(body[key]);
  const prev = body.id
    ? await configuration(z.uuid().parse(body.id), kind)
    : await latest(kind);
  if (!prev?.data[encryptedKey])
    throw new HttpError(400, "首次配置必须填写密钥");
  return prev.data[encryptedKey];
}
async function requireSnapshot(id: string) {
  if (!(await query("SELECT id FROM snapshots WHERE id=$1", [id])).length)
    throw new HttpError(400, "快照不存在");
}
async function enqueueManualRun(raw: unknown, adminId: string) {
  const { requestId, mode, ...params } = manualRunSchema.parse(raw);
  const fingerprint = digest(JSON.stringify({ mode, params }));
  const confirmed = { adminId, fingerprint };
  const existing = async () => {
    const [job] = await query("SELECT * FROM jobs WHERE id=$1", [requestId]);
    if (
      job &&
      (job.input.confirmed?.adminId !== adminId ||
        job.input.confirmed?.fingerprint !== fingerprint)
    )
      throw new HttpError(409, "确认编号已用于另一项任务，请重新核对后提交");
    return job;
  };
  const previous = await existing();
  if (previous) return previous;
  if ("configId" in params) await configuration(params.configId, "source");
  if ("modelId" in params) {
    await configuration(params.modelId, "model");
    await configuration(params.workflowId, "workflow");
  }
  if ("snapshotId" in params) await requireSnapshot(params.snapshotId);
  const [job] = await query(
    "INSERT INTO jobs(id,kind,status,input) VALUES($1,$2,'queued',$3) ON CONFLICT DO NOTHING RETURNING *",
    [
      requestId,
      mode === "sync" ? "sync" : "report",
      {
        ...params,
        ...(mode === "sync-report" ? { syncBefore: true } : {}),
        confirmed,
      },
    ],
  );
  const accepted = job || (await existing());
  if (!accepted)
    throw new HttpError(409, "已有单独同步任务，请在任务工作台查看进度");
  return accepted;
}
export async function dashboard() {
  const [[active], [sync]] = await Promise.all([
    query(`SELECT s.id AS snapshot_id, s.data->'graph' AS graph,
                  r.id AS report_id, r.data AS report
           FROM app_state a
           LEFT JOIN snapshots s ON s.id=a.snapshot_id
           LEFT JOIN reports r ON r.id=a.report_id WHERE a.id=1`),
    query<{ status: string; error?: string }>(
      `SELECT CASE WHEN kind='report' AND input ? 'snapshotId' THEN 'succeeded' ELSE status END AS status,
              CASE WHEN kind='report' AND input ? 'snapshotId' THEN NULL ELSE error END AS error,finished_at
       FROM jobs WHERE kind='sync' OR input @> '{"syncBefore":true}' ORDER BY created_at DESC LIMIT 1`,
    ),
  ]);
  return {
    snapshot: active?.snapshot_id
      ? { id: active.snapshot_id, graph: active.graph }
      : null,
    report: active?.report_id
      ? { id: active.report_id, data: active.report }
      : null,
    sync,
  };
}
export async function handle(req: Request, parts: string[]) {
  try {
    const path = parts.join("/"),
      method = req.method;
    if (path === "health") {
      await query("SELECT 1");
      return json({ ok: true });
    }
    if (path === "dashboard" && method === "GET") {
      await requireAccount(req);
      return json(await dashboard());
    }
    if (path === "reports/current" && method === "GET") {
      await requireAccount(req);
      const [report] = await query(
        "SELECT r.id,r.data FROM app_state s JOIN reports r ON r.id=s.report_id WHERE s.id=1",
      );
      return json({ report: report || null });
    }
    if (path === "session" || path === "admin/session") {
      const role = path === "admin/session" ? "admin" : undefined;
      if (method === "POST") {
        const body = z
          .object({
            username: z.string().min(1).max(200),
            password: z.string().max(1000),
          })
          .parse(await req.json());
        const token = await login(req, body.username, body.password, role);
        return json({ ok: true }, 200, { "Set-Cookie": sessionCookie(token) });
      }
      const user = role ? await admin(req) : await requireAccount(req);
      if (method === "GET") return json(user);
      if (method === "DELETE") {
        await logout(req);
        return json({ ok: true }, 200, {
          "Set-Cookie": sessionCookie("", true),
        });
      }
    }
    if (!path.startsWith("admin/")) throw new HttpError(404, "接口不存在");
    const user = await admin(req);
    if (method !== "GET") checkOrigin(req);
    if (parts[1] === "trials") return await handleTrial(req, parts, user.id);
    if (path === "admin/data-source" && method === "GET") {
      const current = exposed(await latest("source"));
      if (!current) return json(null);
      const versions = await query(
        `SELECT id,name,version, ARRAY(
           SELECT opt->>'name' FROM jsonb_array_elements(coalesce(c.data->'catalog'->'tables','[]'::jsonb)) t
           CROSS JOIN LATERAL jsonb_array_elements(t->'fields') f
           CROSS JOIN LATERAL jsonb_array_elements(nullif(f->'property'->'options','null'::jsonb)) opt
           WHERE t->>'table_id'=c.data->'tables'->'keyResults'->>'id'
             AND f->>'field_id'=c.data->'tables'->'keyResults'->'fields'->'status'->>'id'
         ) AS statuses FROM configurations c WHERE kind='source' ORDER BY version DESC LIMIT 100`,
      );
      return json({ ...current, versions });
    }
    if (path === "admin/data-source" && method === "POST") {
      const body = await req.json(),
        parsed = sourceSchema.parse(body),
        encryptedSecret = await secretFor(
          body,
          "source",
          "secret",
          "encryptedSecret",
        );
      const { secret, ...data } = parsed;
      const url = new URL(data.url);
      if (
        !/^(?:[\w-]+\.)?feishu\.cn$/.test(url.hostname) ||
        url.protocol !== "https:" ||
        !/^\/(base|wiki)\/[\w]+/.test(url.pathname)
      )
        throw new HttpError(400, "仅支持 https 飞书 Base/Wiki 链接");
      return json(exposed(await save("source", { ...data, encryptedSecret })));
    }
    if (path === "admin/data-source/test" && method === "POST") {
      const body = z
        .object({
          id: z.uuid().optional(),
          url: z.string().url(),
          appId: z.string().min(1),
          secret: z.string().optional(),
        })
        .parse(await req.json());
      const encryptedSecret = await secretFor(
        body,
        "source",
        "secret",
        "encryptedSecret",
      );
      const { decrypt } = await import("./security");
      return json(
        await new Feishu(body.appId, decrypt(encryptedSecret)).catalog(
          body.url,
        ),
      );
    }
    if (path === "admin/models" && method === "GET")
      return json(
        (
          await query(
            "SELECT * FROM configurations WHERE kind='model' ORDER BY created_at DESC",
          )
        ).map(exposed),
      );
    if (path === "admin/models" && method === "POST") {
      const body = await req.json(),
        parsed = modelSchema.parse(body),
        encryptedKey = await secretFor(body, "model", "apiKey", "encryptedKey");
      const { apiKey, ...data } = parsed;
      if (!["https:", "http:"].includes(new URL(data.baseUrl).protocol))
        throw new HttpError(400, "API 地址必须使用 HTTP 或 HTTPS");
      return json(exposed(await save("model", { ...data, encryptedKey })));
    }
    if (path === "admin/models/test" && method === "POST") {
      const body = z.object({ id: z.uuid() }).parse(await req.json()),
        m = await configuration(body.id, "model");
      await chat(m.data, [{ role: "user", content: "Reply with OK." }]);
      return json({ ok: true });
    }
    if (path === "admin/system-instruction" && method === "GET") {
      const [current] = await query(
        "SELECT * FROM configurations WHERE kind='workflow' AND data ? 'systemPrompt' ORDER BY version DESC LIMIT 1",
      );
      if (current && !current.data.outputSchema)
        current.data = {
          ...current.data,
          ...instructionFromConfig(current.data),
        };
      return json({ current: current || null, initial: initialInstruction });
    }
    if (path === "admin/system-instruction/history" && method === "GET") {
      const rows = await query(
        "SELECT id,version,data,created_at FROM configurations WHERE kind='workflow' ORDER BY version DESC",
      );
      return json(
        rows.map((row) => ({ ...row, data: instructionFromConfig(row.data) })),
      );
    }
    if (
      method === "POST" &&
      (path === "admin/system-instruction" ||
        path === "admin/system-instruction/validate")
    ) {
      const input = instructionInput.parse(await req.json());
      const value = await prepareVersion(input);
      if (path.endsWith("/validate"))
        return json({ outputSchema: value.outputSchema });
      return json(
        await save(
          "workflow",
          { name: "进度日志生成指令", ...value },
          input.baseId,
        ),
      );
    }
    if (path === "admin/report-schedule" && method === "GET") {
      const [schedule] = await query(
        "SELECT * FROM report_schedule WHERE id=1",
      );
      return json(
        schedule || {
          config: defaultReportSchedule,
          next_run_at: null,
          last_job_id: null,
        },
      );
    }
    if (path === "admin/report-schedule" && method === "POST") {
      const config = reportScheduleSchema.parse(await req.json());
      if (config.enabled) {
        await configuration(config.modelId, "model");
        if (
          !(
            await query(
              "SELECT id FROM configurations WHERE kind='workflow' AND data ? 'systemPrompt' LIMIT 1",
            )
          ).length
        )
          throw new HttpError(400, "请先保存系统指令");
        if (config.syncBefore) {
          if (!(await latest("source")))
            throw new HttpError(400, "请先保存飞书数据源与映射");
        } else if (
          !(
            await query(
              "SELECT snapshot_id FROM app_state WHERE id=1 AND snapshot_id IS NOT NULL",
            )
          ).length
        )
          throw new HttpError(400, "请先成功同步一次数据");
      }
      return json(
        (
          await query(
            "INSERT INTO report_schedule(id,config,next_run_at) VALUES(1,$1,$2) ON CONFLICT(id) DO UPDATE SET config=EXCLUDED.config,next_run_at=EXCLUDED.next_run_at,updated_at=now() RETURNING *",
            [config, config.enabled ? nextRun(config, new Date()) : null],
          )
        )[0],
      );
    }
    if (path === "admin/snapshots" && method === "GET")
      return json(
        await query(
          "SELECT id,created_at,data->>'source' AS source,data->'graph'->'snapshot' AS metadata, (SELECT jsonb_agg(DISTINCT n->>'status') FROM jsonb_each(data->'graph'->'nodes') AS x(k,n) WHERE n->>'type'='k') AS statuses FROM snapshots ORDER BY created_at DESC LIMIT 100",
        ),
      );
    if (path === "admin/manual-runs" && method === "POST")
      return json(await enqueueManualRun(await req.json(), user.id), 202);
    if (path === "admin/instructions/interpret" && method === "POST") {
      const { text, modelId, previous } = instructionRequest.parse(
        await req.json(),
      );
      return json(
        await prepareInstruction(text, modelId, req.signal, previous),
      );
    }
    if (path === "admin/instructions/coverage" && method === "POST")
      return json({
        kind: "coverage",
        data: await getCoverage(coverageRequest.parse(await req.json())),
      });
    if (path === "admin/syncs" && method === "POST") {
      const cfg = await latest("source");
      if (!cfg) throw new HttpError(400, "请先保存数据源配置");
      const [j] = await query(
        "INSERT INTO jobs(id,kind,status,input) VALUES($1,'sync','queued',$2) ON CONFLICT DO NOTHING RETURNING *",
        [randomUUID(), { configId: cfg.id }],
      );
      return json(
        j ||
          (
            await query(
              "SELECT * FROM jobs WHERE kind='sync' AND status IN ('queued','running')",
            )
          )[0],
        202,
      );
    }
    if (path === "admin/report-runs" && method === "POST") {
      const body = runSchema.parse(await req.json());
      await configuration(body.modelId, "model");
      await configuration(body.workflowId, "workflow");
      await requireSnapshot(body.snapshotId);
      return json(
        (
          await query(
            "INSERT INTO jobs(id,kind,status,input) VALUES($1,'report','queued',$2) RETURNING *",
            [randomUUID(), body],
          )
        )[0],
        202,
      );
    }
    if (/^admin\/jobs\/[^/]+\/retry$/.test(path) && method === "POST") {
      const id = z.uuid().parse(parts[2]);
      const [job] = await query(
        `UPDATE jobs SET status='queued',stage=CASE WHEN input @> '{"syncBefore":true}' AND NOT (input ? 'snapshotId')
         THEN '等待重新同步' ELSE '等待继续生成' END,error=NULL,finished_at=NULL,started_at=NULL,heartbeat_at=NULL
         WHERE id=$1 AND kind='report' AND status IN ('failed','interrupted')
           AND NOT EXISTS(SELECT 1 FROM reports WHERE job_id=$1) RETURNING *`,
        [id],
      );
      if (!job)
        throw new HttpError(
          409,
          "该任务无法重试，可能已在执行或已生成报告，请刷新列表",
        );
      return json(job, 202);
    }
    if (path === "admin/jobs" && method === "GET")
      return json(
        await query(
          "SELECT j.*, (SELECT count(*)::int FROM report_batches b WHERE b.job_id=j.id) AS saved_batches FROM jobs j WHERE j.kind <> 'trial' ORDER BY j.created_at DESC LIMIT 100",
        ),
      );
    if (/^admin\/jobs\/[^/]+$/.test(path) && method === "GET") {
      const [j] = await query(
        "SELECT * FROM jobs WHERE id=$1 AND kind <> 'trial'",
        [z.uuid().parse(parts[2])],
      );
      if (!j) throw new HttpError(404, "任务不存在");
      return json(j);
    }
    if (/^admin\/reports\/[^/]+$/.test(path) && method === "GET") {
      const [report] = await query("SELECT * FROM reports WHERE id=$1", [
        z.uuid().parse(parts[2]),
      ]);
      if (!report) throw new HttpError(404, "报告不存在");
      return json({ ...report, meetingFocus: editableFocus(report.data) });
    }
    if (/^admin\/reports\/[^/]+\/focus$/.test(path) && method === "POST") {
      const sourceId = z.uuid().parse(parts[2]);
      const edits = focusEditSchema.parse(await req.json());
      return json(
        await transaction(async (c) => {
          const {
            rows: [state],
          } = await c.query(
            "SELECT report_id FROM app_state WHERE id=1 FOR UPDATE",
          );
          if (state?.report_id !== sourceId)
            throw new HttpError(
              409,
              "报告已更新或尚未发布，请载入最新已发布报告后编辑；当前输入已保留",
            );
          const {
            rows: [original],
          } = await c.query("SELECT * FROM reports WHERE id=$1", [sourceId]);
          if (!original) throw new HttpError(404, "报告不存在");
          const data = editFocus(original.data, edits, sourceId);
          const changes = focusChanges(original.data, data);
          if (!Object.keys(changes).length)
            return {
              id: sourceId,
              data: original.data,
              published: true,
              unchanged: true,
            };
          const {
            rows: [created],
          } = await c.query(
            "INSERT INTO reports(id,snapshot_id,data) VALUES($1,$2,$3) RETURNING id,created_at",
            [randomUUID(), original.snapshot_id, data],
          );
          await c.query(
            "INSERT INTO report_focus_edits(id,before_report_id,after_report_id,admin_id,changes) VALUES($1,$2,$3,$4,$5)",
            [randomUUID(), sourceId, created.id, user.id, changes],
          );
          await c.query("UPDATE app_state SET report_id=$1 WHERE id=1", [
            created.id,
          ]);
          return {
            ...created,
            data,
            snapshot_id: original.snapshot_id,
            run: data.run,
            stats: data.stats,
            model: data.model,
            published: true,
            edited_at: data.editedAt,
            source_report_id: sourceId,
          };
        }),
      );
    }
    if (path === "admin/reports" && method === "GET")
      return json(
        await query(
          `SELECT r.id,r.snapshot_id,r.created_at,r.data->'stats' AS stats,r.data->'run' AS run,
             COALESCE(r.data->>'instructionVersion',r.data->>'workflowVersion') AS instruction_version,
             r.data->>'model' AS model,r.data->>'editedAt' AS edited_at,r.data->>'sourceReportId' AS source_report_id,
             (s.report_id=r.id) AS published,
             (r.data ? 'editedAt' OR EXISTS(SELECT 1 FROM publications p WHERE p.report_id=r.id)) AS was_published
           FROM reports r CROSS JOIN app_state s ORDER BY r.created_at DESC LIMIT 100`,
        ),
      );
    if (/^admin\/reports\/[^/]+\/publish$/.test(path) && method === "POST") {
      const id = z.uuid().parse(parts[2]);
      await transaction(async (c) => {
        const r = await c.query("SELECT id FROM reports WHERE id=$1", [id]);
        if (!r.rowCount) throw new HttpError(404, "报告不存在");
        const {
          rows: [state],
        } = await c.query(
          "SELECT report_id FROM app_state WHERE id=1 FOR UPDATE",
        );
        if (state?.report_id === id) return;
        await c.query("UPDATE app_state SET report_id=$1 WHERE id=1", [id]);
        await c.query(
          "INSERT INTO publications(id,report_id,admin_id) VALUES($1,$2,$3)",
          [randomUUID(), id, user.id],
        );
      });
      return json({ ok: true });
    }
    throw new HttpError(404, "接口不存在");
  } catch (e) {
    if (e instanceof FeishuPermissionError)
      return json(
        {
          error: e.message,
          code: e.code,
          stage: e.stage,
          missingScopes: e.missingScopes,
        },
        403,
      );
    if (e instanceof HttpError) {
      if (
        e.status === 401 &&
        parts[1] === "trials" &&
        parts[3] === "preview" &&
        req.headers.get("sec-fetch-dest") === "document"
      )
        return loginRedirect(req);
      return json({ error: e.message }, e.status);
    }
    if (e instanceof z.ZodError)
      return json(
        {
          error: e.issues
            .map((x) => `${x.path.join(".")}: ${x.message}`)
            .join("；"),
        },
        400,
      );
    console.error("API error", e instanceof Error ? e.name : "unknown");
    return json(
      {
        error:
          e instanceof Error && /飞书|模型|首次配置|仅支持/.test(e.message)
            ? redact(e.message)
            : "请求失败，请检查服务配置或稍后重试",
      },
      503,
    );
  }
}
