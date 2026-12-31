import { openSharedEvidence } from "./chat-shared";
import { changeSourceSharing, readSourceSharing } from "./shared-source";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { memoryScope, visibleMemories } from "./chat-history";
import { blockedMemory } from "./chat-input";
import { query, configuration, latest, transaction } from "./db";
import {
  readPublishedChatPolicy,
  previewChatPolicy,
  publishChatPolicy,
  readChatPolicy,
  saveChatDraft,
  testChatPolicy,
} from "./chat-policy";
import {
  cancelAccountChat,
  cancelSession,
  sendChat,
  stopChat,
} from "./chat-api";
import {
  getConversation,
  listConversations,
  renameSchema,
  riskMemoryCopy,
} from "./conversations";
import {
  admin,
  cookie,
  getSession,
  requireAccount,
  loginRedirect,
  login,
  checkOrigin,
  checkNewPassword,
  HttpError,
  sessionCookie,
  logout,
  revokeSessions,
} from "./auth";
import { encrypt, digest, hashPassword, redact } from "./security";
import {
  sourceSchema,
  modelSchema,
  runSchema,
  manualRunSchema,
  reportScheduleSchema,
} from "./types";
import { Feishu, FeishuPermissionError } from "./feishu";
import { readSnapshotGraph } from "./okr-graph";
import { chat } from "./reports";
import { sameModelConnection } from "./model-providers";
import {
  requestFridayReport,
  retryReport,
  saveFridayReportSettings,
} from "./friday-reports";
import { defaultReportSchedule, nextRun } from "./schedule-time";
import {
  readSyncSchedule,
  retryScheduledSync,
  saveSyncSchedule,
} from "./sync-schedule";
import { instructionInput, prepareVersion } from "./instruction-config";
import { handleTrial } from "./trial-api";
import { reviewReport, updateReport } from "./report-review";
import { readReportPage } from "./report-page";
import {
  queryPeriodDetails,
  querySourceReports,
  queryTeamWeeks,
  queryWeekList,
  queryWeekRange,
  queryWeekSource,
} from "./week-query";
import { previewWeekRule, readWeekRules, saveWeekRule } from "./week-rules";
import { readWeekCalendar } from "./week-calendar";
import { readWeekPublications, setWeekCurrent } from "./week-publications";
import { manageWeekTask, readWeekTasks } from "./week-tasks";
import { requestWeekUpdate } from "./week-updates";
import {
  listWeekSupplements,
  reviewWeekSupplement,
} from "./week-supplement-review";
import {
  initialInstruction,
  instructionFromConfig,
} from "./system-instruction";
import {
  adminReports,
  coverageRequest,
  getCoverage,
  progressWeeks,
  instructionRequest,
  prepareInstruction,
} from "./workbench-assistant";
const json = (v: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(v, {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });
function searchInput(req: Request) {
  const params = new URL(req.url).searchParams;
  const input = Object.fromEntries(params);
  if (params.size !== Object.keys(input).length)
    throw new HttpError(400, "查询参数不能重复");
  return input;
}
const pageNumber = z
  .string()
  .regex(/^(0|[1-9]\d*)$/)
  .transform(Number)
  .pipe(z.int().max(2147483647));
const reportPageInput = z.strictObject({
  offset: pageNumber.default(0),
  limit: pageNumber.pipe(z.int().min(1).max(100)).default(100),
});
const memoryInput = z.strictObject({
  messageId: z.uuid().optional(),
  content: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine((s) => !s.includes("\0")),
});
async function memoryContent(req: Request, accountId: string, editId?: string) {
  const { content, messageId } = memoryInput.parse(
    await req.json().catch(() => null),
  );
  if (blockedMemory(content)) throw new HttpError(403, "该内容不能保存为记忆");
  // Compare withheld questions locally so a copied original never becomes a SQL argument.
  const checks = await query(
    `SELECT a.request_id,i.fingerprint,a.content FROM chat_input_checks i
     JOIN chat_messages a ON a.id=i.answer_id WHERE a.account_id=$1`,
    [accountId],
  );
  if (
    checks.some(
      (row) =>
        row.content.trim() === content ||
        digest(accountId + row.request_id + content) === row.fingerprint,
    )
  )
    throw new HttpError(403, "该内容不能保存为记忆");
  // Older clients submit plain text, including excerpts from the chat.
  const [copy] = await query(
    `SELECT 1 FROM (VALUES ($2::text)) m(content) WHERE ${riskMemoryCopy}`,
    [accountId, content],
  );
  if (copy) throw new HttpError(403, "风险对话内容不能保存为记忆");
  const { scope, stamp } = await memoryScope(
    accountId,
    content,
    await readPublishedChatPolicy(),
    messageId,
    editId,
  );
  if ((await requireAccount(req)).id !== accountId)
    throw new HttpError(401, "请重新登录");
  return { content, scope, stamp };
}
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
  z.object({ weekVersionId: z.never().optional() }).parse(raw);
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
  if ("progressWeek" in params && params.progressWeek) {
    // Confirmation may happen after a cutoff or a change of the active snapshot.
    await transaction(async (c) => {
      const [row] = (
        await c.query(
          "SELECT source_key FROM okr_snapshots WHERE snapshot_id=$1",
          [params.snapshotId],
        )
      ).rows;
      const period =
        row &&
        (await readWeekCalendar(c, row.source_key)).at(
          Date.parse(params.start),
        );
      if (!period || period.start !== params.start || period.end !== params.end)
        throw new HttpError(409, "快照与统计周范围不匹配，请重新查询进度");
    });
  } else if ("snapshotId" in params) await requireSnapshot(params.snapshotId);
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
function teamReport(id: string | null, role: "admin" | "member") {
  return transaction(async (c) => {
    await c.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const report = await readReportPage(c, id, role);
    if (!report?.page.weekVersionId) return report;
    const source = (await querySourceReports(c, [report.id])).get(report.id);
    return source?.week?.weekVersionId === report.page.weekVersionId
      ? report
      : null;
  });
}
export async function dashboard(role: "admin" | "member") {
  const isAdmin = role === "admin";
  const [[active], report, [sync]] = await Promise.all([
    query("SELECT snapshot_id FROM app_state WHERE id=1"),
    teamReport(null, role),
    isAdmin
      ? query<{ status: string; error?: string }>(
          `SELECT CASE WHEN kind='report' AND input ? 'snapshotId' THEN 'succeeded' ELSE status END AS status,
              CASE WHEN kind='report' AND input ? 'snapshotId' THEN NULL ELSE error END AS error,finished_at
       FROM jobs WHERE kind='sync' OR input @> '{"syncBefore":true}' ORDER BY created_at DESC LIMIT 1`,
        )
      : [],
  ]);
  const graph = active?.snapshot_id
    ? await transaction((c) => readSnapshotGraph(c, active.snapshot_id, role))
    : null;
  return {
    snapshot: graph ? { id: active.snapshot_id, graph } : null,
    report,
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
      const account = await requireAccount(req);
      return json(await dashboard(account.role));
    }
    if (
      /^weeks(?:\/(?:details|list|range|source))?$/.test(path) &&
      method === "GET"
    ) {
      await requireAccount(req);
      const input = searchInput(req);
      const page = await transaction(async (c) => {
        await c.query(
          "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
        );
        if (path === "weeks/list") {
          z.strictObject({}).parse(input);
          return queryWeekList(c);
        }
        if (path === "weeks/range") return queryWeekRange(c, input);
        if (path === "weeks/source") return queryWeekSource(c, input);
        if (path === "weeks/details") return queryPeriodDetails(c, input);
        return queryTeamWeeks(c, input);
      });
      if (!page) throw new HttpError(404, "该期暂无可用的已发布数据");
      return json(page);
    }
    if (parts[0] === "reports" && parts.length === 2 && method === "GET") {
      const account = await requireAccount(req);
      const version =
        path === "reports/current" ? null : z.uuid().parse(parts[1]);
      const report = await teamReport(version, account.role);
      if (version && !report)
        throw new HttpError(404, "该期暂无可用的已发布数据");
      return json({ report });
    }
    if (path === "session" || path === "admin/session") {
      const role = path === "admin/session" ? "admin" : undefined;
      if (method === "POST") {
        const body = z
          .object({
            username: z
              .string()
              .min(1)
              .max(200)
              .refine((s) => !s.includes("\0")),
            password: z.string().max(1000),
            newPassword: z.string().optional(),
          })
          .parse(await req.json().catch(() => null));
        if (role && body.newPassword !== undefined)
          throw new HttpError(400, "请在统一登录页修改密码");
        const token = await login(
          req,
          body.username,
          body.password,
          role,
          body.newPassword,
        );
        if (body.newPassword !== undefined) {
          const changed = await getSession(token);
          if (changed) await cancelAccountChat(changed.id);
        }
        await cancelSession(req);
        return json({ ok: true }, 200, { "Set-Cookie": sessionCookie(token) });
      }
      const user = role ? await admin(req) : await requireAccount(req);
      if (method === "GET") return json(user);
      if (method === "DELETE") {
        await logout(req);
        await cancelSession(req);
        return json({ ok: true }, 200, {
          "Set-Cookie": sessionCookie("", true),
        });
      }
    }
    const expected = req.headers.get("X-Chat-Account");
    if ((path === "chat" || path === "chat/stop") && method === "POST") {
      const user = await requireAccount(req);
      checkOrigin(req);
      if (expected && expected !== user.id)
        throw new HttpError(401, "登录已变更");
      if (path === "chat") return await sendChat(req, user.id);
      await stopChat(user.id, await req.json().catch(() => null));
      return json({ ok: true });
    }
    if (
      method === "GET" &&
      parts.length === 3 &&
      parts[0] === "chat" &&
      parts[1] === "sources"
    ) {
      const user = await requireAccount(req);
      const evidence = await openSharedEvidence(
        user.id,
        cookie(req),
        z.uuid().parse(parts[2]),
      );
      if (!evidence) throw new HttpError(404, "共享来源已失效或不可查看");
      return new Response(evidence, {
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    if (parts[0] === "memories") {
      const user = await requireAccount(req);
      if (expected && expected !== user.id)
        throw new HttpError(401, "登录已变更");
      if (method !== "GET") checkOrigin(req);
      if (parts.length === 1 && method === "GET") {
        const [state] = await query(
          "SELECT memory_enabled AS enabled FROM admins WHERE id=$1",
          [user.id],
        );
        const memories = await visibleMemories(user.id);
        if ((await requireAccount(req)).id !== user.id)
          throw new HttpError(401, "请重新登录");
        return json({ ...state, memories });
      }
      if (parts.length === 1 && method === "PATCH") {
        const { enabled } = z
          .strictObject({ enabled: z.boolean() })
          .parse(await req.json().catch(() => null));
        await query("UPDATE admins SET memory_enabled=$2 WHERE id=$1", [
          user.id,
          enabled,
        ]);
        return json({ enabled });
      }
      if (parts.length === 1 && method === "POST") {
        const { content, scope } = await memoryContent(req, user.id);
        const [memory] = await query(
          `INSERT INTO memories(id,account_id,content,direct_input,reuse_scope)
           SELECT $2,id,$3,true,$4 FROM admins WHERE id=$1 AND memory_enabled FOR UPDATE
           RETURNING id,content`,
          [user.id, randomUUID(), content, scope],
        );
        if (!memory) throw new HttpError(409, "记忆已关闭，请先开启再添加");
        return json(memory, 201);
      }
      if (parts.length === 2 && (method === "PATCH" || method === "DELETE")) {
        const id = z.uuid().parse(parts[1]);
        const edit =
          method === "PATCH" ? await memoryContent(req, user.id, id) : null;
        const [memory] =
          method === "DELETE"
            ? await query(
                "DELETE FROM memories WHERE account_id=$1 AND id=$2 RETURNING id",
                [user.id, id],
              )
            : await query(
                `UPDATE memories SET content=$3,reuse_scope=$4,updated_at=greatest(clock_timestamp(),updated_at+interval '1 microsecond')
                 WHERE account_id=$1 AND id=$2 AND updated_at::text=$5 RETURNING id,content`,
                [user.id, id, edit!.content, edit!.scope, edit!.stamp],
              );
        if (!memory) throw new HttpError(404, "记忆不存在");
        return json(method === "DELETE" ? { ok: true } : memory);
      }
    }
    if (parts[0] === "conversations") {
      const user = await requireAccount(req);
      if (parts.length === 1 && method === "GET")
        return json(await listConversations(user.id));
      if (parts.length === 2) {
        const id = z.uuid().parse(parts[1]);
        if (method === "GET") {
          const detail = await getConversation(
            user.id,
            id,
            false,
            new Date(),
            cookie(req),
            undefined,
            undefined,
            async () => {
              if ((await requireAccount(req)).id !== user.id)
                throw new HttpError(401, "请重新登录");
            },
          );
          return json(detail);
        }
        if (method === "PATCH" || method === "DELETE") {
          checkOrigin(req);
          const rows =
            method === "DELETE"
              ? await query(
                  "DELETE FROM conversations WHERE account_id=$1 AND id=$2 RETURNING id",
                  [user.id, id],
                )
              : await query(
                  "UPDATE conversations SET title=$3,updated_at=clock_timestamp() WHERE account_id=$1 AND id=$2 RETURNING id",
                  [
                    user.id,
                    id,
                    renameSchema.parse(await req.json().catch(() => null))
                      .title,
                  ],
                );
          if (!rows.length) throw new HttpError(404, "会话不存在");
          if (method === "DELETE") await cancelAccountChat(user.id, id);
          return json({ ok: true });
        }
      }
    }
    if (!path.startsWith("admin/")) throw new HttpError(404, "接口不存在");
    const user = await admin(req);
    if (method !== "GET") checkOrigin(req);
    if (path === "admin/chat-policy" && method === "GET")
      return json(await readChatPolicy());
    if (parts[1] === "chat-policy" && parts.length === 3 && method === "POST") {
      const actor = { id: user.id, session: digest(cookie(req)) };
      const input = await req.json().catch(() => null);
      if (parts[2] === "draft") return json(await saveChatDraft(input, actor));
      if (parts[2] === "test")
        return json(await testChatPolicy(input, actor, req.signal));
      if (parts[2] === "preview")
        return json(await previewChatPolicy(input, actor));
      if (parts[2] === "publish")
        return json(await publishChatPolicy(input, actor));
    }
    if (path === "admin/members" && method === "GET")
      return json(
        await query(
          "SELECT id,username,enabled FROM admins WHERE role='member' ORDER BY username",
        ),
      );
    if (path === "admin/members" && method === "POST") {
      const input = z
        .strictObject({
          username: z
            .string()
            .max(200)
            .regex(/^[\p{L}\p{N}._@+-]+$/u),
          password: z.string(),
        })
        .safeParse(await req.json().catch(() => null));
      if (!input.success)
        throw new HttpError(
          400,
          "请填写成员账号和初始密码，账号限字母、数字、中文或 . _ @ + -",
        );
      const { username, password } = input.data;
      checkNewPassword(password);
      const [member] = await query(
        `INSERT INTO admins(id,username,password_hash,role,must_change_password)
         VALUES($1,$2,$3,'member',true) ON CONFLICT(username) DO NOTHING
         RETURNING id,username,enabled`,
        [randomUUID(), username, hashPassword(password)],
      );
      if (!member) throw new HttpError(409, "账号已存在");
      return json(member, 201);
    }
    if (/^admin\/members\/[^/]+\/disable$/.test(path) && method === "POST") {
      const id = z.uuid().parse(parts[2]);
      await transaction(async (c) => {
        const result = await c.query(
          "UPDATE admins SET enabled=false WHERE id=$1 AND role='member'",
          [id],
        );
        if (!result.rowCount) throw new HttpError(404, "成员不存在");
        await revokeSessions(id, c);
      });
      await cancelAccountChat(id);
      return json({ ok: true });
    }
    if (parts[1] === "trials") return await handleTrial(req, parts, user.id);
    if (path === "admin/source-sharing" && method === "GET")
      return json(await readSourceSharing());
    if (
      parts[1] === "source-sharing" &&
      parts.length === 3 &&
      method === "POST"
    ) {
      const action = z.enum(["preview", "cancel", "publish"]).parse(parts[2]);
      return json(
        await changeSourceSharing(action, await req.json().catch(() => null), {
          id: user.id,
          session: digest(cookie(req)),
        }),
      );
    }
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
      const saveRequestId = z.uuid().optional().parse(body.saveRequestId);
      return json(
        exposed(
          await save("source", { ...data, encryptedSecret, saveRequestId }),
        ),
      );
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
            `SELECT c.*,coalesce(c.id=a.chat_model_id,false) AS "defaultChat"
             FROM configurations c CROSS JOIN app_state a
             WHERE c.kind='model' AND a.id=1 ORDER BY c.created_at DESC`,
          )
        ).map(exposed),
      );
    if (path === "admin/models" && method === "POST") {
      const body = await req.json();
      const { apiKey, ...data } = modelSchema.parse(body);
      if (!["https:", "http:"].includes(new URL(data.baseUrl).protocol))
        throw new HttpError(400, "API 地址必须使用 HTTP 或 HTTPS");
      let encryptedKey: string;
      if (apiKey?.trim()) encryptedKey = encrypt(apiKey.trim());
      else {
        const [previous] = body.id
          ? await query(
              "SELECT data FROM configurations WHERE id=$1 AND kind='model'",
              [z.uuid().parse(body.id)],
            )
          : [];
        if (
          !previous?.data.encryptedKey ||
          !sameModelConnection(previous.data, data.baseUrl, data.provider)
        )
          throw new HttpError(
            400,
            "新建连接或更换服务商、API 地址时必须填写 API key",
          );
        encryptedKey = previous.data.encryptedKey;
      }
      return json(exposed(await save("model", { ...data, encryptedKey })));
    }
    if (path === "admin/models/default-chat" && method === "POST") {
      const { id } = z.object({ id: z.uuid() }).parse(await req.json());
      const [selected] = await query(
        `UPDATE app_state SET chat_model_id=$1,
         chat_policy_trials=CASE WHEN chat_model_id=$1 THEN chat_policy_trials END
         WHERE id=1 AND EXISTS
         (SELECT 1 FROM configurations WHERE id=$1 AND kind='model')
         RETURNING chat_model_id AS id`,
        [id],
      );
      if (!selected) throw new HttpError(400, "请选择已保存的模型版本");
      return json(selected);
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
    if (path === "admin/week-publications" && method === "GET")
      return json(await readWeekPublications());
    if (path === "admin/week-publications" && method === "POST")
      return json(
        await setWeekCurrent(
          await req.json().catch(() => null),
          user.id,
          digest(cookie(req)),
        ),
      );
    if (path === "admin/week-rules" && method === "GET")
      return json(await readWeekRules());
    if (path === "admin/week-rules/preview" && method === "POST")
      return json(await previewWeekRule(await req.json().catch(() => null)));
    if (path === "admin/week-rules" && method === "POST")
      return json(await saveWeekRule(await req.json().catch(() => null), user));
    if (path === "admin/week-tasks" && method === "GET")
      return json(await readWeekTasks());
    if (
      /^admin\/week-tasks(?:\/(run|retry))?$/.test(path) &&
      method === "POST"
    ) {
      const action =
        parts[2] === "run" || parts[2] === "retry" ? parts[2] : "settings";
      return json(
        await manageWeekTask(action, await req.json().catch(() => null), user),
        action === "settings" ? 200 : 202,
      );
    }
    if (path === "admin/week-supplements" && method === "GET")
      return json(await listWeekSupplements());
    if (path === "admin/week-supplements" && method === "POST")
      return json(
        await reviewWeekSupplement(await req.json().catch(() => null), user),
      );
    if (path === "admin/friday-report-settings" && method === "POST") {
      await saveFridayReportSettings(await req.json(), user);
      return json({ ok: true });
    }
    if (
      /^admin\/friday-schedule\/[^/]+\/generate$/.test(path) &&
      method === "POST"
    )
      return json(
        {
          job_id: await requestFridayReport(
            z.uuid().parse(parts[2]),
            await req.json(),
          ),
        },
        202,
      );
    const purpose = parts[1] === "friday-schedule" ? "friday" : "daily";
    if (
      (path === "admin/sync-schedule" || path === "admin/friday-schedule") &&
      (method === "GET" || method === "POST")
    ) {
      const now = new Date();
      if (method === "POST")
        await saveSyncSchedule(await req.json(), now, purpose);
      return json(await readSyncSchedule(now, purpose));
    }
    if (
      /^admin\/(sync|friday)-schedule\/[^/]+\/retry$/.test(path) &&
      method === "POST"
    )
      return json(
        {
          job_id: await retryScheduledSync(
            z.uuid().parse(parts[2]),
            new Date(),
            purpose,
          ),
        },
        202,
      );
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
    if (path === "admin/snapshots" && method === "GET") {
      const rows = await query(
        `SELECT s.id,s.created_at,o.source_url AS source,r.purpose,
            o.snapshot_id IS NULL AS legacy,
            jsonb_build_object('extractedAt',o.observed_at,'readStartedAt',o.read_started_at,
              'source',o.source_url,'scope',o.source_scope,'timezone',o.timezone,'versions',o.versions) AS metadata,
            ARRAY(SELECT DISTINCT status FROM okr_nodes WHERE snapshot_id=s.id AND kind='k' ORDER BY status) AS statuses,
            (SELECT jsonb_agg(jsonb_build_object('id',v.id,'kind',v.kind,'statuses',v.statuses,
              'cutoffDate',to_char(v.period_end AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD'))
              ORDER BY v.period_end DESC,v.created_at DESC)
              FROM okr_week_versions v WHERE v.due_snapshot_id=s.id AND v.rule_number IS NULL) AS weeks,
            (SELECT jsonb_build_object(
               'count', count(*) FILTER (WHERE extra=0),
               'reasons', jsonb_agg(DISTINCT time_missing_reason),
               'cutoffs', jsonb_agg(DISTINCT business_date + (12-extract(isodow FROM business_date)::int)%7 + extra))
             FROM okr_logs CROSS JOIN (VALUES (0),(7)) offsets(extra)
             WHERE snapshot_id=s.id AND filled_at IS NULL AND body ~ '[^[:space:]]'
               AND (extra=0 OR extract(isodow FROM business_date)=5)
             HAVING count(*) > 0) AS time_gaps
           FROM snapshots s LEFT JOIN okr_snapshots o ON o.snapshot_id=s.id
           LEFT JOIN LATERAL (SELECT purpose FROM sync_runs WHERE snapshot_id=s.id ORDER BY purpose DESC LIMIT 1) r ON true
           ORDER BY s.created_at DESC LIMIT 100`,
      );
      const legacy = rows.filter((r) => r.legacy);
      if (legacy.length) {
        const old = await query(
          `SELECT id,data->>'source' AS source,data#>'{graph,snapshot}' AS metadata,
            (SELECT jsonb_agg(DISTINCT n->>'status') FROM jsonb_each(data#>'{graph,nodes}') AS x(k,n) WHERE n->>'type'='k') AS statuses
            FROM snapshots WHERE id=ANY($1::uuid[])`,
          [legacy.map((s) => s.id)],
        );
        for (const row of legacy)
          Object.assign(
            row,
            old.find((o) => o.id === row.id),
          );
      }
      return json(rows);
    }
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
    if (path === "admin/instructions/progress-weeks" && method === "GET")
      return json(await transaction(progressWeeks));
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
      if (j) return json(j, 202);
      const [manual] = await query(
        `SELECT * FROM jobs WHERE kind='sync' AND status IN ('queued','running')
         AND NOT (input ? 'syncRunId') AND input->>'configId'=$1`,
        [cfg.id],
      );
      if (!manual)
        throw new HttpError(409, "已有其他同步任务，请待其结束后再手动拉取");
      return json(manual, 202);
    }
    if (path === "admin/report-runs" && method === "POST") {
      const body = runSchema.strict().parse(await req.json());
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
      const job = await transaction((c) => retryReport(c, id));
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
    if (/^admin\/reports\/[^/]+$/.test(path) && method === "GET")
      return json(await reviewReport(z.uuid().parse(parts[2]), user.id));
    if (/^admin\/reports\/[^/]+\/update$/.test(path) && method === "POST")
      return json(
        await requestWeekUpdate(
          z.uuid().parse(parts[2]),
          await req.json().catch(() => null),
          user.id,
          digest(cookie(req)),
        ),
        202,
      );
    if (
      /^admin\/reports\/[^/]+\/(revisions|focus|publish)$/.test(path) &&
      method === "POST"
    )
      return json(
        await updateReport(
          parts[3],
          z.uuid().parse(parts[2]),
          await req.json().catch(() => null),
          user.id,
          digest(cookie(req)),
        ),
      );
    if (path === "admin/reports" && method === "GET") {
      const { limit, offset } = reportPageInput.parse(searchInput(req));
      return json(
        await query(
          `${adminReports} ORDER BY r.created_at DESC,r.id LIMIT $1 OFFSET $2`,
          [limit, offset],
        ),
      );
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
