import { randomUUID } from "node:crypto";
import { z } from "zod";
import { verifyAgentSources, type AgentReference } from "./agent-evidence";
import { riskPlan, type RiskContext, type RiskDisplay } from "./agent-risk";
import { HttpError } from "./auth";
import { query, transaction } from "./db";
import { querySourceReports, type WeekReference } from "./week-query";

export type WeekContext = {
  count: number;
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
  expiredSource?: "week" | "report";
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
) {
  const [conversation] = await query<
    Conversation & {
      messages: (ChatMessage & {
        weekContext?: WeekContext;
        riskRefs?: AgentReference[];
      })[];
    }
  >(
    `SELECT c.id,c.title,c.updated_at AS "updatedAt",
       jsonb_agg(jsonb_build_object('id',m.id,'role',m.role,'content',m.content,
         'requestId',m.request_id,'status',m.status,'attempt',m.attempt,'sources',m.sources)
         || CASE WHEN r.answer_id IS NULL THEN '{}'::jsonb ELSE
           jsonb_build_object('riskRefs',r.context->'refs','agent',r.display) END
         || CASE WHEN $3 AND m.week_context IS NOT NULL THEN jsonb_build_object('weekContext',m.week_context) ELSE '{}'::jsonb END
         ORDER BY m.position) AS messages
     FROM conversations c JOIN chat_messages m ON m.conversation_id=c.id
     LEFT JOIN chat_risk_turns r ON r.answer_id=m.id
     WHERE c.account_id=$1 AND c.id=$2 GROUP BY c.id`,
    [accountId, id, includeWeekContext],
  );
  if (!conversation) throw new HttpError(404, "会话不存在");
  await checkSources(conversation.messages, now);
  const reader = {
    kind: "home" as const,
    accountId,
    conversationId: id,
    token,
  };
  const verified = new Map<string, boolean>();
  for (const [index, answer] of conversation.messages.entries()) {
    const refs = answer.riskRefs;
    if (!refs) continue;
    delete answer.riskRefs;
    const prompt = conversation.messages[index - 1];
    prompt.noMemory = answer.noMemory = true;
    if (!answer.agent) delete answer.agent;
    const key = JSON.stringify(refs);
    if (!verified.has(key))
      verified.set(
        key,
        !!token &&
          (!refs.length || (await verifyAgentSources(reader, refs, now))),
      );
    if (!verified.get(key) || answer.expiredSource) {
      prompt.content = "该问题涉及的来源已失效。";
      answer.content = "这条回答的来源已失效，请重新查询。";
      answer.expiredSource = "week";
      answer.sources = [];
      delete answer.agent;
    }
  }
  return conversation;
}

async function checkSources(messages: ChatMessage[], now: Date) {
  const reports = new Set<string>();
  for (const { sources } of messages)
    for (const source of sources)
      if (source.type !== "graph") reports.add(source.versionId);
  if (!reports.size) return;
  const visible = await transaction(async (c) => {
    await c.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    return querySourceReports(c, [...reports], now);
  });
  for (const message of messages) {
    const expired = message.sources.find((s) => {
      if (s.type === "graph") return false;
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
) {
  const { requestId, content, conversationId, retryAttempt } =
    question.parse(input);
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
      }
    >(
      `SELECT q.conversation_id AS "conversationId",q.id AS "questionId",q.content,
         a.id AS "answerId",a.status,a.attempt,r.context AS risk
       FROM chat_messages q JOIN chat_messages a USING(account_id,conversation_id,request_id)
       LEFT JOIN chat_risk_turns r ON r.answer_id=a.id
       WHERE q.account_id=$1 AND q.request_id=$2 AND q.role='user' AND a.role='assistant'`,
      [accountId, requestId],
    );
    if (prior) {
      if (
        prior.content !== content ||
        (conversationId && prior.conversationId !== conversationId)
      )
        throw new HttpError(409, "请求编号已用于其他问题");
      if (
        retryAttempt !== prior.attempt ||
        !["failed", "stopped"].includes(prior.status)
      )
        return { ...prior, started: false };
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
    if (prior) {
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
      await c.query(touchConversation, [accountId, prior.conversationId]);
      return {
        ...prior,
        started: true,
        attempt: prior.attempt + 1,
        status: "pending" as const,
      };
    }
    const id = conversationId ?? randomUUID();
    const previous =
      conversationId &&
      (
        await c.query<{ context: RiskContext }>(
          `SELECT r.context FROM chat_messages a JOIN chat_risk_turns r ON r.answer_id=a.id
       WHERE a.conversation_id=$1 AND a.account_id=$2 ORDER BY a.position DESC LIMIT 1`,
          [id, accountId],
        )
      ).rows[0];
    const risk = riskPlan(
      { kind: "home", accountId, conversationId: id },
      content,
      previous ? previous.context : undefined,
    );
    if (conversationId) await c.query(touchConversation, [accountId, id]);
    else
      await c.query(
        "INSERT INTO conversations(account_id,id,title) VALUES($1,$2,$3)",
        [
          accountId,
          id,
          risk ? "跨周风险分析" : Array.from(content).slice(0, 30).join(""),
        ],
      );
    const questionId = randomUUID(),
      answerId = randomUUID();
    await c.query(
      `INSERT INTO chat_messages(account_id,conversation_id,request_id,id,role,content,status)
       VALUES($1,$2,$3,$4,'user',$5,'completed'),($1,$2,$3,$6,'assistant','','pending')`,
      [accountId, id, requestId, questionId, content, answerId],
    );
    if (risk)
      await c.query(
        "INSERT INTO chat_risk_turns(answer_id,context) VALUES($1,$2)",
        [answerId, risk],
      );
    return {
      risk,
      conversationId: id,
      questionId,
      content,
      answerId,
      attempt: 1,
      status: "pending" as const,
      started: true,
    };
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
      }
    | { status: "failed" | "stopped"; content?: string }
  ) & { context?: RiskContext; agent?: RiskDisplay },
) {
  return transaction(async (c) => {
    const owner = [accountId, conversationId];
    if (!(await c.query(lockConversation, owner)).rowCount) return false;
    const sources = result.status === "completed" ? (result.sources ?? []) : [];
    const updated = await c.query(
      `UPDATE chat_messages SET status=$5,content=$6,sources=$7,week_context=$8
       WHERE account_id=$1 AND conversation_id=$2 AND id=$3 AND attempt=$4
         AND role='assistant' AND status='pending'`,
      [
        ...owner,
        answerId,
        attempt,
        result.status,
        result.content ?? "",
        JSON.stringify(sources),
        result.status === "completed" ? (result.weekContext ?? null) : null,
      ],
    );
    if (!updated.rowCount) return false;
    if (result.context)
      await c.query(
        "UPDATE chat_risk_turns SET context=$2,display=$3 WHERE answer_id=$1",
        [answerId, result.context, result.agent ?? null],
      );
    await c.query(touchConversation, owner);
    return true;
  });
}
