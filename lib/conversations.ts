import {
  deliveryScope,
  matchingGrant,
  planShared,
  verifySharedHistory,
  type SharedSource,
} from "./chat-shared";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { verifyAgentSources, type AgentReference } from "./agent-evidence";
import { riskPlan, type RiskContext, type RiskDisplay } from "./agent-risk";
import { HttpError } from "./auth";
import type { ReuseScope } from "./chat-history";
import type { ChatCategories } from "./chat-policy";
import { mixed, notice } from "./chat-access";
import {
  blockedQuestion,
  blockedReply,
  privateRequest,
  safeBusinessText,
} from "./chat-input";
import { query, transaction } from "./db";
import { businessQueries } from "./query-db";
import { digest } from "./security";
import { querySourceReports, type WeekReference } from "./week-query";

export type WeekContext = {
  count: number;
  authorCount?: boolean;
  submissionList?: boolean;
  sharedVersion?: string;
  cutoffDate: string;
  firstCutoff?: string;
  segments?: { from: string; to: string; count: number }[];
  pinned: WeekReference[];
  selected?: string[];
  owner?: string;
  ownerName?: string;
  dept?: string;
  krId?: string;
  view: "trend" | "drop" | "missing" | "filled" | "logs";
  details?: ("body" | "analysis" | "focus" | "supplements" | "evidence")[];
  ownerChoices?: string[];
};

export type WeekSource = WeekReference & {
  type: "week";
  versionId: string;
  title?: string;
  period: { start: string; end: string };
  observedAt: string | null;
  publishedAt: string;
  ruleNumber?: number;
  hasUpdate?: boolean;
  section?: "weekly";
  anchor?: "supplements";
  owner?: string;
  dept?: string;
  kind: "all" | "missing" | "filled" | "logs";
  krId?: string;
  logId?: string;
  createdAt?: string;
  filledAt?: string;
  filledAtPrecision?: string | null;
  target: { type: "kr"; id: string } | { type: "missing" | "summary" };
};

export type ChatSource =
  | SharedSource
  | WeekSource
  | {
      type: "graph";
      title?: string;
      versionId: string;
      syncedAt: string;
      target: { type: "node"; id: string };
    }
  | {
      type: "report";
      title?: string;
      versionId: string;
      period: { start: string; end: string };
      target: { type: "kr"; id: string } | { type: "missing" | "summary" };
    };

export type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  requestId: string;
  status: "pending" | "completed" | "failed" | "stopped";
  attempt: number;
  sources: ChatSource[];
  expiredSource?: "week" | "report" | "shared";
  noMemory?: boolean;
  agent?: RiskDisplay;
};

type Conversation = { id: string; title: string; updatedAt: Date };

// Both the memory editor and legacy model input use m.content and $1=account.
// Check the original stored text even if the source is no longer replayable.
export const riskMemoryCopy = `EXISTS (
  SELECT 1 FROM chat_messages a JOIN chat_risk_turns r ON r.answer_id=a.id
  JOIN chat_messages q USING(account_id,conversation_id,request_id)
  WHERE a.account_id=$1 AND q.role='user' AND (
    strpos(a.content,m.content)>0 OR strpos(q.content,m.content)>0
    OR (length(q.content)>=8 AND strpos(m.content,q.content)>0)
    OR EXISTS (SELECT FROM jsonb_array_elements(r.display->'drafts') d
               WHERE strpos(m.content,d->>'text')>0)
  )
)`;

export function listConversations(accountId: string) {
  return query<Conversation>(
    `SELECT id,title,updated_at AS "updatedAt" FROM conversations
     WHERE account_id=$1 ORDER BY updated_at DESC,id`,
    [accountId],
  );
}

export async function getConversation(
  accountId: string,
  id: string,
  includeWeekContext = false,
  now = new Date(),
  token = "",
  answerId?: string,
  categories?: ChatCategories,
  reauthorize?: () => Promise<void>,
) {
  const [conversation] = await query<
    Conversation & {
      messages: (ChatMessage & {
        weekContext?: WeekContext;
        riskRefs?: AgentReference[];
        dependencies?: ChatSource[];
      })[];
    }
  >(
    `SELECT c.id,c.title,c.updated_at AS "updatedAt",
       jsonb_agg(jsonb_build_object('id',m.id,'role',m.role,'content',m.content,
         'requestId',m.request_id,'status',m.status,'attempt',m.attempt,'sources',m.sources)
         || CASE WHEN m.reuse_scope IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('dependencies',m.reuse_scope->'sources') END
         || CASE WHEN i.answer_id IS NULL THEN '{}'::jsonb ELSE '{"noMemory":true}'::jsonb END
         || CASE WHEN r.answer_id IS NULL THEN '{}'::jsonb ELSE
           jsonb_build_object('riskRefs',r.context->'refs','agent',r.display) END
         || CASE WHEN $3 AND m.week_context IS NOT NULL THEN jsonb_build_object('weekContext',m.week_context) ELSE '{}'::jsonb END
         ORDER BY m.position) AS messages
     FROM conversations c JOIN chat_messages m ON m.conversation_id=c.id
     LEFT JOIN chat_input_checks i ON i.answer_id=m.id
     LEFT JOIN chat_risk_turns r ON r.answer_id=m.id AND i.answer_id IS NULL
     WHERE c.account_id=$1 AND c.id=$2 AND ($4::uuid IS NULL OR m.request_id=(
       SELECT request_id FROM chat_messages WHERE account_id=$1 AND conversation_id=$2 AND id=$4))
     GROUP BY c.id`,
    [accountId, id, includeWeekContext, answerId],
  );
  if (!conversation) throw new HttpError(404, "会话不存在");
  // Keep the original dependencies until final delivery. Risk turns
  // recheck their own pinned evidence separately.
  const ordinary = conversation.messages.filter((m) => !m.riskRefs);
  const reader = {
    kind: "home" as const,
    accountId,
    conversationId: id,
    token,
  };
  const sharedRows = new Map<ChatMessage, SharedSource>();
  const verified = new Map<string, boolean>();
  for (const [index, answer] of conversation.messages.entries()) {
    if (answer.role === "assistant" && answer.sources.length) {
      answer.content = safeBusinessText(answer.content);
      for (const ref of answer.sources)
        if (ref.title) ref.title = safeBusinessText(ref.title);
    }
    const shared = answer.sources.find((s) => s.type === "shared");
    if (shared) {
      answer.noMemory = true;
      if (
        token &&
        (await verifySharedHistory(
          accountId,
          id,
          token,
          shared,
          answer.content,
        ).catch(() => false))
      )
        sharedRows.set(answer, shared);
      else expireShared(answer);
    }
    if (answer.noMemory) conversation.messages[index - 1].noMemory = true;
    const refs = answer.riskRefs;
    if (!refs) continue;
    delete answer.riskRefs;
    const prompt = conversation.messages[index - 1];
    prompt.noMemory = answer.noMemory = true;
    if (!answer.agent) delete answer.agent;
    // A category opened during generation cannot grant a replay of earlier
    // evidence in this turn. Never expose an unverified question or answer.
    const closed =
      categories && refs.length ? mixed.filter((c) => !categories[c]) : [];
    if (
      categories &&
      !categories.progress &&
      refs.some((ref) => ref.type === "progress")
    )
      closed.push("progress");
    const key = JSON.stringify(refs);
    if (!verified.has(key))
      verified.set(
        key,
        !!token &&
          !closed.length &&
          (!refs.length || (await verifyAgentSources(reader, refs, now))),
      );
    if (!verified.get(key) || answer.expiredSource) {
      prompt.content = "该问题涉及的来源已失效。";
      answer.content =
        (closed.length
          ? notice(closed)
          : "这条回答的来源已失效，请重新查询。") + "其他话题请新建对话。";
      answer.expiredSource = "week";
      answer.sources = [];
      delete answer.agent;
    }
  }
  await reauthorize?.();
  await checkSources(ordinary, now, !!answerId, sharedRows, reader);
  for (const message of conversation.messages) delete message.dependencies;
  return conversation;
}

function expireShared(answer: ChatMessage) {
  answer.sources = [];
  answer.expiredSource = "shared";
  answer.content = "这条回答的共享来源已失效或暂时无法核实，请重新查询。";
}

export function expiredReportSource(
  sources: ChatSource[],
  visible: Awaited<ReturnType<typeof querySourceReports>>,
) {
  return sources.find((s) => {
    if (s.type === "graph" || s.type === "shared") return false;
    const report = visible.get(s.versionId);
    const week = report?.week;
    if (s.type === "report") {
      return (
        !report ||
        report.start !== s.period.start ||
        report.end !== s.period.end ||
        (report.end.includes("T") && !week)
      );
    }
    if (s.ruleNumber !== undefined || week?.hasUpdate)
      s.hasUpdate = week?.hasUpdate;
    return (
      !week ||
      (s.ruleNumber !== undefined && s.ruleNumber !== week.ruleNumber) ||
      s.reportId !== week.reportId ||
      s.weekVersionId !== week.weekVersionId ||
      s.cutoffDate !== week.cutoffDate ||
      s.period.start !== week.start ||
      s.period.end !== week.end ||
      s.observedAt !== week.observedAt ||
      s.publishedAt !== week.publishedAt
    );
  });
}

async function checkSources(
  messages: (ChatMessage & { dependencies?: ChatSource[] })[],
  now: Date,
  replay: boolean,
  sharedRows: Map<ChatMessage, SharedSource>,
  reader: { accountId: string; conversationId: string; token: string },
) {
  const reports = new Set<string>();
  for (const { sources, dependencies = [] } of messages)
    for (const source of [...sources, ...dependencies])
      if (source.type !== "graph" && source.type !== "shared")
        reports.add(source.versionId);
  if (!reports.size && !sharedRows.size) return;
  // Re-read all release pins once, after potentially slow per-message work.
  // A full history uses one final snapshot for releases and sharing.
  const ids = [...reports];
  const replayReports =
    replay && ids.length
      ? await businessQueries.read((db) => querySourceReports(db, ids, now))
      : undefined;
  const visible =
    replayReports && !sharedRows.size
      ? replayReports
      : await transaction(async (c) => {
          await c.query(
            "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
          );
          const result =
            replayReports ??
            (ids.length ? await querySourceReports(c, ids, now) : new Map());
          if (sharedRows.size) {
            const allowed = await deliveryScope(
              c,
              reader.accountId,
              reader.conversationId,
              reader.token,
            ).catch(() => null);
            for (const [answer, source] of sharedRows)
              if (!allowed?.(source)) expireShared(answer);
          }
          return result;
        });
  for (const message of messages) {
    const expired = expiredReportSource(
      [...message.sources, ...(message.dependencies ?? [])],
      visible,
    );
    // A merged answer cannot be safely split by source. Redact only the
    // replay, retaining its position and server-side pins for follow-ups.
    if (expired && expired.type !== "graph") {
      message.expiredSource = expired.type;
      message.content = "这条回答的来源已失效，请重新查询。";
      message.sources = [];
    }
  }
}

const text = z
  .string()
  .trim()
  .min(1)
  .refine((s) => !s.includes("\0"));
export const renameSchema = z.strictObject({ title: text.max(100) });
const question = z.strictObject({
  requestId: z.uuid(),
  conversationId: z.uuid().optional(),
  content: text,
  retryAttempt: z.int().positive().optional(),
});

type AnswerAttempt = {
  conversationId: string;
  answerId: string;
  attempt: number;
};

const lockConversation =
  "SELECT id FROM conversations WHERE account_id=$1 AND id=$2 FOR UPDATE";
const touchConversation =
  "UPDATE conversations SET updated_at=clock_timestamp() WHERE account_id=$1 AND id=$2";

export async function startQuestion(
  accountId: string,
  input: z.input<typeof question>,
  perMinute?: number,
  { deferReview = false } = {},
) {
  const { requestId, content, conversationId, retryAttempt } =
    question.parse(input);
  const fingerprint = () =>
    digest(accountId + requestId.toLowerCase() + content);
  return transaction(async (c) => {
    // Serialize the initial lookup even when no conversation exists yet.
    await c.query("SELECT id FROM admins WHERE id=$1 FOR UPDATE", [accountId]);
    if (
      conversationId &&
      !(await c.query(lockConversation, [accountId, conversationId])).rowCount
    )
      throw new HttpError(404, "会话不存在");
    // An interrupted server may leave a pending reply past the HTTP deadline.
    if (perMinute)
      await c.query(
        `UPDATE chat_messages SET status='failed' WHERE account_id=$1 AND status='pending'
         AND EXISTS (SELECT 1 FROM chat_limits WHERE account_id=$1 AND last_started<now()-interval '4 minutes')`,
        [accountId],
      );
    const {
      rows: [prior],
    } = await c.query<
      AnswerAttempt & {
        questionId: string;
        content: string;
        status: ChatMessage["status"];
        risk: RiskContext | null;
        fingerprint: string | null;
        savedReply: string | null;
        protectedTurn: boolean;
        priorScope: ReuseScope | null;
      }
    >(
      `SELECT q.conversation_id AS "conversationId",q.id AS "questionId",q.content,
         q.reuse_scope AS "priorScope",a.id AS "answerId",a.status,a.attempt,r.context AS risk,i.fingerprint,
         CASE WHEN i.answer_id IS NOT NULL THEN a.content END AS "savedReply",
         EXISTS (SELECT 1 FROM chat_messages m JOIN chat_risk_turns t ON t.answer_id=m.id
                 WHERE m.conversation_id=q.conversation_id AND m.account_id=q.account_id) AS "protectedTurn"
       FROM chat_messages q JOIN chat_messages a USING(account_id,conversation_id,request_id)
       LEFT JOIN chat_risk_turns r ON r.answer_id=a.id
       LEFT JOIN chat_input_checks i ON i.answer_id=a.id
       WHERE q.account_id=$1 AND q.request_id=$2 AND q.role='user' AND a.role='assistant'`,
      [accountId, requestId],
    );
    if (prior) {
      if (
        (prior.fingerprint
          ? prior.fingerprint !== fingerprint() &&
            !(prior.status === "completed" && content === blockedQuestion)
          : prior.content !== content) ||
        (conversationId && prior.conversationId !== conversationId)
      )
        throw new HttpError(409, "请求编号已用于其他问题");
      if (
        retryAttempt !== prior.attempt ||
        !["failed", "stopped"].includes(prior.status)
      )
        return {
          ...prior,
          shared: prior.priorScope?.shared,
          started: false,
          blocked: !!prior.fingerprint && prior.status === "completed",
          risk: prior.fingerprint ? null : prior.risk,
          withheld: !!prior.fingerprint,
        };
      if (!conversationId) throw new HttpError(400, "重试时请指定会话");
    } else if (retryAttempt) throw new HttpError(404, "问题不存在");
    if (perMinute) {
      const pending = await c.query(
        "SELECT 1 FROM chat_messages WHERE account_id=$1 AND status='pending' LIMIT 1",
        [accountId],
      );
      if (pending.rowCount)
        throw new HttpError(429, "已有回答正在生成，请先停止或等待完成。");
      const {
        rows: [limit],
      } = await c.query(
        `INSERT INTO chat_limits(account_id) VALUES($1)
         ON CONFLICT(account_id) DO UPDATE SET last_started=now(),
           attempts=CASE WHEN chat_limits.since<=now()-interval '1 minute' THEN 1 ELSE chat_limits.attempts+1 END,
           since=CASE WHEN chat_limits.since<=now()-interval '1 minute' THEN now() ELSE chat_limits.since END
         RETURNING attempts`,
        [accountId],
      );
      if (limit.attempts > perMinute)
        throw new HttpError(429, "提问过于频繁，请一分钟后重试。");
    }
    const blocked = privateRequest(content);
    const status = blocked ? ("completed" as const) : ("pending" as const);
    if (prior) {
      const withheld =
        blocked || !!prior.fingerprint || (deferReview && !prior.risk);
      if (withheld) {
        // A failed turn may predate the input check. Never bind its raw title.
        await c.query(
          `UPDATE conversations c SET title='新对话' FROM chat_messages q
           WHERE c.id=q.conversation_id AND q.id=$1 AND c.title=left(q.content,30)`,
          [prior.questionId],
        );
        await c.query("UPDATE chat_messages SET content=$2 WHERE id=$1", [
          prior.questionId,
          blocked ? blockedQuestion : "",
        ]);
        await c.query(
          "INSERT INTO chat_input_checks(answer_id,fingerprint) VALUES($1,$2) ON CONFLICT DO NOTHING",
          [prior.answerId, fingerprint()],
        );
      }
      if (blocked) {
        await c.query(
          "UPDATE chat_messages SET status='completed',attempt=attempt+1,content=$2,sources='[]',week_context=NULL WHERE id=$1",
          [prior.answerId, blockedReply],
        );
        if (prior.risk)
          await c.query(
            "UPDATE chat_risk_turns SET display=NULL,context=$2 WHERE answer_id=$1",
            [
              prior.answerId,
              {
                depth: prior.risk.depth,
                selection: prior.risk.selection,
                refs: [],
                draft: false,
                progress: false,
              },
            ],
          );
      } else {
        if (prior.risk)
          await c.query(
            "UPDATE chat_risk_turns SET display=NULL WHERE answer_id=$1",
            [prior.answerId],
          );
        await c.query(
          `UPDATE chat_messages SET status='pending',attempt=attempt+1,content=''
           WHERE account_id=$1 AND id=$2`,
          [accountId, prior.answerId],
        );
      }
      await c.query(touchConversation, [accountId, prior.conversationId]);
      return {
        ...prior,
        shared: prior.priorScope?.shared,
        started: true,
        blocked,
        savedReply: blocked ? blockedReply : null,
        withheld,
        risk: blocked ? null : prior.risk,
        content: blocked ? blockedQuestion : content,
        attempt: prior.attempt + 1,
        status,
      };
    }
    const id = conversationId ?? randomUUID();
    const previous =
      !blocked &&
      conversationId &&
      (
        await c.query<{ context: RiskContext }>(
          `SELECT r.context FROM chat_messages a JOIN chat_risk_turns r ON r.answer_id=a.id
       WHERE a.conversation_id=$1 AND a.account_id=$2 ORDER BY a.position DESC LIMIT 1`,
          [id, accountId],
        )
      ).rows[0];
    const shared =
      deferReview && !blocked && !previous
        ? await planShared(c, accountId, id, content)
        : undefined;
    const risk =
      blocked || shared
        ? undefined
        : riskPlan(
            { kind: "home", accountId, conversationId: id },
            content,
            previous ? previous.context : undefined,
          );
    const withheld = blocked || (deferReview && !risk);
    const stored = blocked ? blockedQuestion : withheld ? "" : content;
    if (conversationId) await c.query(touchConversation, [accountId, id]);
    else
      await c.query(
        "INSERT INTO conversations(account_id,id,title) VALUES($1,$2,$3)",
        [
          accountId,
          id,
          withheld
            ? "新对话"
            : risk
              ? "跨周风险分析"
              : Array.from(content).slice(0, 30).join(""),
        ],
      );
    const questionId = randomUUID(),
      answerId = randomUUID();
    await c.query(
      `INSERT INTO chat_messages(account_id,conversation_id,request_id,id,role,content,status)
       VALUES($1,$2,$3,$4,'user',$5,'completed'),($1,$2,$3,$6,'assistant',$7,$8)`,
      [
        accountId,
        id,
        requestId,
        questionId,
        stored,
        answerId,
        blocked ? blockedReply : "",
        status,
      ],
    );
    if (withheld)
      await c.query(
        "INSERT INTO chat_input_checks(answer_id,fingerprint) VALUES($1,$2)",
        [answerId, fingerprint()],
      );
    if (risk)
      await c.query(
        "INSERT INTO chat_risk_turns(answer_id,context) VALUES($1,$2)",
        [answerId, risk],
      );
    return {
      shared,
      risk,
      conversationId: id,
      questionId,
      content: blocked ? blockedQuestion : content,
      answerId,
      attempt: 1,
      status,
      blocked,
      priorScope: undefined,
      fingerprint: null,
      protectedTurn: !!previous,
      savedReply: blocked ? blockedReply : null,
      withheld,
      started: true,
    };
  });
}

// A decision may arrive after cancellation, deletion or a newer attempt.
export async function acceptQuestion(
  accountId: string,
  turn: AnswerAttempt & { questionId: string; content: string },
  signal: AbortSignal,
  scope: ReuseScope,
) {
  return transaction(async (c) => {
    const { conversationId, questionId, answerId, attempt, content } = turn;
    if (
      !(await c.query(lockConversation, [accountId, conversationId])).rowCount
    )
      return false;
    const accepted = await c.query(
      `DELETE FROM chat_input_checks i USING chat_messages a, chat_messages q
      WHERE q.id=$5 AND q.role='user' AND q.request_id=a.request_id
        AND q.account_id=a.account_id AND q.conversation_id=a.conversation_id
        AND i.answer_id=a.id AND a.account_id=$1 AND a.conversation_id=$2 AND a.id=$3
        AND a.attempt=$4 AND a.status='pending'`,
      [accountId, conversationId, answerId, attempt, questionId],
    );
    if (!accepted.rowCount) return false;
    signal.throwIfAborted();
    await c.query(
      "UPDATE chat_messages SET content=$2,reuse_scope=$3 WHERE id=$1",
      [questionId, content, scope],
    );
    await c.query(
      `UPDATE conversations SET title=$2 WHERE id=$1 AND title='新对话'
      AND (SELECT id FROM chat_messages WHERE conversation_id=$1 ORDER BY position LIMIT 1)=$3`,
      [
        conversationId,
        scope.shared ||
        scope.sources.length ||
        scope.pins.length ||
        scope.unknown
          ? "引用对话"
          : Array.from(content).slice(0, 30).join(""),
        questionId,
      ],
    );
    signal.throwIfAborted();
    return true;
  });
}

export async function finishAnswer(
  accountId: string,
  { conversationId, answerId, attempt }: AnswerAttempt,
  result: (
    | {
        status: "completed";
        content: string;
        sources?: ChatSource[];
        weekContext?: WeekContext;
        blocked?: boolean;
        route?: "ordinary" | "business";
        reuse?: ReuseScope;
      }
    | { status: "failed" | "stopped"; content?: string }
  ) & { context?: RiskContext; agent?: RiskDisplay },
  signal?: AbortSignal,
) {
  return transaction(async (c) => {
    const owner = [accountId, conversationId];
    if (!(await c.query(lockConversation, owner)).rowCount) return false;
    if (result.status === "completed" && result.blocked && signal?.aborted)
      result = { status: "stopped" };
    const shared =
      result.status === "completed" &&
      result.sources?.find((s) => s.type === "shared");
    let invalid = false;
    if (shared) {
      await c.query("SELECT pg_advisory_xact_lock(726452)");
      await c.query("SELECT id FROM app_state WHERE id=1 FOR SHARE");
      if (signal?.aborted || !(await matchingGrant(c, shared))) {
        invalid = true;
        result = { status: "stopped" };
      }
    }
    const sources = result.status === "completed" ? (result.sources ?? []) : [];
    const blocked = result.status === "completed" ? result.blocked : undefined;
    const updated = await c.query(
      `UPDATE chat_messages SET status=$5,content=$6,sources=$7,week_context=$8,chat_route=$10,reuse_scope=$11
       WHERE account_id=$1 AND conversation_id=$2 AND id=$3 AND attempt=$4
         AND role='assistant' AND status='pending'
         AND ($5<>'completed' OR $9::boolean = EXISTS (SELECT 1 FROM chat_input_checks WHERE answer_id=$3))`,
      [
        ...owner,
        answerId,
        attempt,
        result.status,
        result.content ?? "",
        JSON.stringify(sources),
        result.status === "completed" ? (result.weekContext ?? null) : null,
        !!blocked,
        result.status === "completed" ? (result.route ?? null) : null,
        result.status === "completed" ? (result.reuse ?? null) : null,
      ],
    );
    if (!updated.rowCount) return false;
    if (blocked) {
      await c.query(
        `UPDATE chat_messages q SET content=$2 FROM chat_messages a
        WHERE a.id=$1 AND q.request_id=a.request_id AND q.account_id=a.account_id
        AND q.conversation_id=a.conversation_id AND q.role='user'`,
        [answerId, blockedQuestion],
      );
    }
    if (result.context)
      await c.query(
        "UPDATE chat_risk_turns SET context=$2,display=$3 WHERE answer_id=$1",
        [answerId, result.context, result.agent ?? null],
      );
    await c.query(touchConversation, owner);
    return !invalid;
  });
}
