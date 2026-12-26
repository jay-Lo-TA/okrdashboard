import { randomUUID } from "node:crypto";
import { z } from "zod";
import { HttpError } from "./auth";
import { query, transaction } from "./db";

export type ChatSource =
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
};

type Conversation = { id: string; title: string; updatedAt: Date };

export function listConversations(accountId: string) {
  return query<Conversation>(
    `SELECT id,title,updated_at AS "updatedAt" FROM conversations
     WHERE account_id=$1 ORDER BY updated_at DESC,id`,
    [accountId],
  );
}

export async function getConversation(accountId: string, id: string) {
  const [conversation] = await query<
    Conversation & { messages: ChatMessage[] }
  >(
    `SELECT c.id,c.title,c.updated_at AS "updatedAt",
       jsonb_agg(jsonb_build_object('id',m.id,'role',m.role,'content',m.content,
         'requestId',m.request_id,'status',m.status,'attempt',m.attempt,'sources',m.sources)
         ORDER BY m.position) AS messages
     FROM conversations c JOIN chat_messages m ON m.conversation_id=c.id
     WHERE c.account_id=$1 AND c.id=$2 GROUP BY c.id`,
    [accountId, id],
  );
  if (!conversation) throw new HttpError(404, "会话不存在");
  return conversation;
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
      }
    >(
      `SELECT q.conversation_id AS "conversationId",q.id AS "questionId",q.content,
         a.id AS "answerId",a.status,a.attempt
       FROM chat_messages q JOIN chat_messages a USING(account_id,conversation_id,request_id)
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
    if (conversationId) await c.query(touchConversation, [accountId, id]);
    else
      await c.query(
        "INSERT INTO conversations(account_id,id,title) VALUES($1,$2,$3)",
        [accountId, id, Array.from(content).slice(0, 30).join("")],
      );
    const questionId = randomUUID(),
      answerId = randomUUID();
    await c.query(
      `INSERT INTO chat_messages(account_id,conversation_id,request_id,id,role,content,status)
       VALUES($1,$2,$3,$4,'user',$5,'completed'),($1,$2,$3,$6,'assistant','','pending')`,
      [accountId, id, requestId, questionId, content, answerId],
    );
    return {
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
  result:
    | { status: "completed"; content: string; sources?: ChatSource[] }
    | { status: "failed" | "stopped"; content?: string },
) {
  return transaction(async (c) => {
    const owner = [accountId, conversationId];
    if (!(await c.query(lockConversation, owner)).rowCount) return false;
    const sources = result.status === "completed" ? (result.sources ?? []) : [];
    const updated = await c.query(
      `UPDATE chat_messages SET status=$5,content=$6,sources=$7
       WHERE account_id=$1 AND conversation_id=$2 AND id=$3 AND attempt=$4
         AND role='assistant' AND status='pending'`,
      [
        ...owner,
        answerId,
        attempt,
        result.status,
        result.content ?? "",
        JSON.stringify(sources),
      ],
    );
    if (!updated.rowCount) return false;
    await c.query(touchConversation, owner);
    return true;
  });
}
