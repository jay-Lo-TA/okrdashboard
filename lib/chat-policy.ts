import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import { z } from "zod";
import { HttpError } from "./auth";
import { labels } from "./chat-access";
import {
  evaluateRules,
  restrictedInput,
  ReviewFailure,
  withinReviewLimit,
} from "./chat-review";
import { getDefaultChatModel, query, transaction } from "./db";
import { digest } from "./security";
import { lockReview } from "./week-publications";

const keys = Object.keys(labels) as (keyof typeof labels)[];
const categories = z.record(z.enum(keys), z.boolean());
export type ChatCategories = z.infer<typeof categories>;
const text = z.string().refine((s) => !!s.trim() && !s.includes("\0"));
const counter = z.int().positive();
const fields = {
  name: text,
  intent: text,
  positive: text,
  negative: text,
  reply: text,
  priority: z.int(),
  enabled: z.boolean(),
};
const rule = z
  .strictObject({ ...fields, id: z.uuid(), order: counter })
  .refine((r) => r.positive.trim() !== r.negative.trim(), "正反例不能相同");
type Rule = z.infer<typeof rule>;
const rules = z
  .array(rule)
  .refine(
    (list) =>
      new Set(list.map((r) => r.id)).size === list.length &&
      list.every((r, i) => !i || r.order > list[i - 1].order),
    "规则编号或顺序冲突",
  );
const policy = z.strictObject({ version: counter, categories, rules });
const draftSchema = z.strictObject({ revision: counter, categories, rules });
const base = z.strictObject({ version: counter, revision: counter });
const edit = base.extend({
  categories,
  rules: z.array(
    z.strictObject({
      ...fields,
      id: z.uuid().optional(),
      order: counter.optional(),
    }),
  ),
});
const trials = z.strictObject({
  binding: z.string(),
  passed: z.array(z.string()),
  pending: z.uuid().optional(),
  completed: z.uuid().optional(),
});
const state = z.strictObject({
  published: policy,
  draft: draftSchema,
  preview: z.string().nullable(),
  trials: trials.nullable(),
  modelId: z.uuid().nullable(),
  modelVersion: counter.nullable(),
});
type State = z.infer<typeof state>;
type Base = z.infer<typeof base>;
type Actor = { id: string; session: string };

// The server supplies both the evaluator and its version. No rule publication
// is possible without a configured evaluator, even with stored trial results.
type Reviewer = {
  version: string;
  select(
    question: string,
    rules: readonly Omit<Rule, "reply">[],
    modelId: string,
    options:
      "control" | { version: number; signal: AbortSignal; retiring: boolean },
  ): Promise<string | null>;
};
export const policyReview = {
  current(): Reviewer | null {
    // One selector per trial. Independent checks read only the validated batch.
    let checks: ((ruleId: string, question: string) => boolean) | undefined;
    return {
      version: "semantic-v2",
      async select(question, rules, modelId, options) {
        if (options === "control") {
          if (!checks) throw new Error();
          return checks(rules[0].id, question) ? rules[0].id : null;
        }
        if (!rules.length) return null;
        const model = await getDefaultChatModel();
        if (model?.id !== modelId || model.version !== options.version)
          unavailable();
        const result = await evaluateRules(
          question,
          rules,
          options.signal,
          model.data,
          options.retiring,
        );
        checks = result.checks;
        return result.selected;
      },
    };
  },
};

function unavailable(): never {
  throw new HttpError(503, "无法核实对话策略，请检查配置");
}

export async function chatActor(
  accountId: string,
  conversationId: string,
  token: string,
  required: readonly (keyof ChatCategories)[] = [],
) {
  if (
    !token ||
    !z.uuid().safeParse(accountId).success ||
    !z.uuid().safeParse(conversationId).success
  )
    return null;
  const [account] = await query<{ id: string; role: "admin" | "member" }>(
    `SELECT a.id,a.role FROM sessions s JOIN admins a ON s.admin_id=a.id
      JOIN conversations c ON c.account_id=a.id
      WHERE a.id=$1 AND c.id=$2 AND s.token_hash=$3 AND s.expires_at>now()
        AND a.enabled AND NOT a.must_change_password
        AND ($4::jsonb IS NULL OR EXISTS (SELECT FROM app_state
          WHERE id=1 AND chat_policy->'categories' @> $4::jsonb))`,
    [
      accountId,
      conversationId,
      digest(token),
      required.length
        ? Object.fromEntries(required.map((k) => [k, true]))
        : null,
    ],
  );
  return account ?? null;
}

export async function readPublishedChatPolicy() {
  const [row] = await query("SELECT chat_policy FROM app_state WHERE id=1");
  const result = policy.safeParse(row?.chat_policy);
  if (!result.success) unavailable();
  return result.data;
}

function enabledRules(list: Rule[]) {
  return list
    .filter((r) => r.enabled)
    .sort((a, b) => b.priority - a.priority || a.order - b.order);
}

export async function reviewPublishedQuestion(
  question: string,
  signal: AbortSignal,
  current?: Awaited<ReturnType<typeof readPublishedChatPolicy>>,
) {
  const policy = current ?? (await readPublishedChatPolicy());
  const rules = enabledRules(policy.rules);
  if (!rules.length) return;
  const model = await getDefaultChatModel();
  if (!model) unavailable();
  try {
    const { selected } = await withinReviewLimit(signal, (limit) =>
      evaluateRules(question, rules, limit, model.data),
    );
    return rules.find((r) => r.id === selected)?.reply;
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof ReviewFailure)) throw error;
    console.warn("语义审核故障", error.message);
  }
}

async function load(db: PoolClient, write?: { actor: Actor; input: Base }) {
  if (write) await lockReview(db, write.actor.id, write.actor.session);
  const { rows } = await db.query(
    `SELECT chat_policy AS published,chat_draft AS draft,
    chat_policy_preview AS preview,chat_policy_trials AS trials,
    c.id AS "modelId",c.version AS "modelVersion"
    FROM app_state a LEFT JOIN configurations c ON c.id=a.chat_model_id AND c.kind='model' WHERE a.id=1`,
  );
  const result = state.safeParse(rows[0]);
  if (!result.success) unavailable();
  const { published, draft } = result.data;
  if (
    write &&
    (published.version !== write.input.version ||
      draft.revision !== write.input.revision)
  )
    throw new HttpError(409, "策略或草稿已更新，请刷新后重试");
  if (
    !published.rules.every((old) =>
      draft.rules.some((r) => r.id === old.id && r.order === old.order),
    )
  )
    unavailable();
  return result.data;
}

function binding(s: State, reviewer: Reviewer | null) {
  return reviewer && s.modelId
    ? digest(
        JSON.stringify([
          "policy-trials-v4",
          s.published,
          s.draft,
          s.modelId,
          s.modelVersion,
          reviewer.version,
        ]),
      )
    : null;
}

function requirements({ published, draft }: State) {
  return draft.rules.flatMap((r) => {
    const old = published.rules.find((p) => p.id === r.id);
    if (isDeepStrictEqual(old, r)) return [];
    const retiring = !r.enabled && old?.enabled === true;
    const examples = retiring ? old : r;
    return [
      {
        key: r.id + ":positive",
        question: examples.positive,
        retiring,
        expected: r.enabled ? r.id : null,
      },
      {
        key: r.id + ":negative",
        question: examples.negative,
        retiring,
        expected: null,
      },
    ];
  });
}

function currentTrial(s: State) {
  return s.trials?.completed &&
    !s.trials.pending &&
    s.trials.binding === binding(s, policyReview.current())
    ? s.trials
    : undefined;
}

export function readChatPolicy() {
  return transaction(async (db) => {
    const s = await load(db);
    const trial = currentTrial(s);
    return {
      published: s.published,
      draft: s.draft,
      passed: trial?.passed ?? [],
      ...(trial && { trialId: trial.completed }),
    };
  });
}

export function saveChatDraft(raw: unknown, actor: Actor) {
  const input = edit.parse(raw);
  return transaction(async (db) => {
    const { published, draft } = await load(db, { actor, input });
    let order = draft.rules.at(-1)?.order ?? 0;
    const list = input.rules
      .map((r) => {
        if (!r.id && !r.order)
          return { ...r, id: randomUUID(), order: ++order };
        const previous = draft.rules.find((p) => p.id === r.id);
        if (!previous || (r.order !== undefined && r.order !== previous.order))
          throw new HttpError(400, "规则编号或创建顺序无效");
        return { ...r, id: previous.id, order: previous.order };
      })
      .sort((a, b) => a.order - b.order);
    if (published.rules.some((p) => !list.some((r) => r.id === p.id)))
      throw new HttpError(400, "已发布规则请通过停用变更");
    const next = draftSchema.parse({
      revision: draft.revision + 1,
      categories: input.categories,
      rules: list,
    });
    await db.query(
      "UPDATE app_state SET chat_draft=$1,chat_policy_trials=NULL,chat_policy_preview=NULL WHERE id=1",
      [next],
    );
    return next;
  });
}

function differences({ published, draft }: State) {
  return keys
    .filter((key) => published.categories[key] !== draft.categories[key])
    .map((key) => ({
      key,
      label: labels[key],
      before: published.categories[key],
      after: draft.categories[key],
      impact: draft.categories[key]
        ? "仅在原有权限和场景内开放"
        : "后续提问不能使用该类数据及依赖它的内容",
    }));
}

function previewBinding(s: State, session: string) {
  return digest(JSON.stringify([session, s.published, s.draft]));
}

export function previewChatPolicy(raw: unknown, actor: Actor) {
  const input = base.parse(raw);
  return transaction(async (db) => {
    const s = await load(db, { actor, input });
    await db.query("UPDATE app_state SET chat_policy_preview=$1 WHERE id=1", [
      previewBinding(s, actor.session),
    ]);
    return { ...input, changes: differences(s) };
  });
}

export function publishChatPolicy(raw: unknown, actor: Actor) {
  const input = base.extend({ confirm: z.literal(true) }).parse(raw);
  return transaction(async (db) => {
    const s = await load(db, { actor, input });
    const changes = differences(s);
    const needed = requirements(s);
    if (!changes.length && !needed.length)
      throw new HttpError(400, "没有待发布的变更");
    if (changes.length && s.preview !== previewBinding(s, actor.session))
      throw new HttpError(409, "请先预览当前草稿的数据权限变更");
    const verified = currentTrial(s)?.passed ?? [];
    if (needed.some((item) => !verified.includes(item.key)))
      throw new HttpError(409, "请重新试测变更规则的正反例");
    const published = {
      version: input.version + 1,
      categories: s.draft.categories,
      rules: s.draft.rules,
    };
    await db.query(
      "UPDATE app_state SET chat_policy=$1,chat_policy_trials=NULL,chat_policy_preview=NULL WHERE id=1",
      [published],
    );
    return published;
  });
}

export async function testChatPolicy(
  raw: unknown,
  actor: Actor,
  signal = new AbortController().signal,
) {
  try {
    // Only provisional writes may race the deadline. Await the actual
    // confirmation, including COMMIT, before reporting any publication credit.
    const { pending, key, input, checkActive, ...result } =
      await withinReviewLimit(signal, (limit, check) =>
        runTrial(raw, actor, limit, check),
      );
    const verify = async (db: PoolClient) => {
      const s = await load(db, { actor, input });
      if (
        s.trials?.completed !== pending ||
        s.trials.pending ||
        s.trials.binding !== key ||
        binding(s, policyReview.current()) !== key ||
        !isDeepStrictEqual(s.trials.passed, result.passed)
      )
        throw new HttpError(409, "试测或模型已更新，请重新试测");
    };
    let committing = false;
    try {
      await transaction(async (db) => {
        await boundWait(db, checkActive());
        await db.query("SET CONSTRAINTS ALL IMMEDIATE");
        const saved = await db.query(
          `UPDATE app_state SET chat_policy_trials=chat_policy_trials-'pending'||jsonb_build_object('completed',$1::text)
           WHERE id=1 AND chat_policy_trials->>'pending'=$1 AND chat_policy_trials->>'binding'=$2`,
          [pending, key],
        );
        if (!saved.rowCount)
          throw new HttpError(409, "试测或模型已更新，请重新试测");
        await boundWait(db, checkActive());
        await verify(db);
        // Past this point cancellation cannot undo a successful COMMIT.
        checkActive();
        committing = true;
      });
    } catch (error) {
      if (!committing) throw error;
      // A lost reply can mean either outcome. Reacquire the row lock and
      // require this exact attempt and revision, not merely the same score.
      await transaction(async (db) => {
        await boundWait(db, 2000);
        await verify(db);
      }).catch(() => {
        throw new HttpError(503, "未能确认试测结果，请刷新后重新试测");
      });
    }
    return { ...result, trialId: pending };
  } catch (error) {
    if (error instanceof HttpError || error instanceof z.ZodError) throw error;
    throw new HttpError(503, "规则试测失败，请重新试测");
  }
}

function boundWait(db: PoolClient, ms: number) {
  return db.query("SELECT set_config('statement_timeout',$1,true)", [
    String(ms),
  ]);
}

async function runTrial(
  raw: unknown,
  actor: Actor,
  signal: AbortSignal,
  checkActive: () => number,
) {
  const input = base
    .extend({ question: text, restartFrom: z.uuid().optional() })
    .parse(raw);
  const reviewer = policyReview.current();
  if (!reviewer) throw new HttpError(503, "语义审核未接入，不能试测");
  const pending = randomUUID();
  // Invalidate prior success before leaving the transaction. Never hold
  // the application state lock across a call to the evaluator.
  const start = await transaction(async (db) => {
    await boundWait(db, checkActive());
    const s = await load(db, { actor, input });
    checkActive();
    const key = binding(s, reviewer);
    if (!key || !s.modelId || !s.modelVersion)
      throw new HttpError(503, "请先配置默认对话模型");
    const previous = currentTrial(s)?.passed ?? [];
    if (input.restartFrom && input.restartFrom !== s.trials?.completed)
      throw new HttpError(409, "试测已更新，请刷新后重试");
    await db.query("SAVEPOINT trial_start");
    try {
      await db.query("SET CONSTRAINTS ALL IMMEDIATE");
      const saved = await db.query(
        "UPDATE app_state SET chat_policy_trials=$1 WHERE id=1",
        [{ binding: key, passed: [], pending }],
      );
      if (!saved.rowCount) throw new Error();
    } catch (error) {
      if (!previous.length) throw error;
      // Keep the row lock. If the trial column cannot be written, invalidate
      // both bindings by advancing only the revision of the unchanged draft.
      await db.query("ROLLBACK TO SAVEPOINT trial_start");
      await db.query("UPDATE app_state SET chat_draft=$1 WHERE id=1", [
        { ...s.draft, revision: s.draft.revision + 1 },
      ]);
      return null;
    }
    return {
      key,
      modelId: s.modelId,
      version: s.modelVersion,
      enabled: enabledRules(s.draft.rules).map(
        ({ reply, ...criteria }) => criteria,
      ),
      examples: requirements(s).filter(
        (item) => item.question === input.question,
      ),
      verified: input.restartFrom ? [] : previous,
    };
  });
  if (!start) throw new HttpError(503, "规则试测失败，请重新试测正反例");
  let ruleId: string | null;
  let remaining: string | null = null;
  try {
    checkActive();
    if (restrictedInput(input.question)) throw new Error();
    const retiring = start.examples.some((item) => item.retiring);
    ruleId = await reviewer.select(
      input.question,
      start.enabled,
      start.modelId,
      { signal, version: start.version, retiring },
    );
    // Either original example may still match. Cross-check the full decision
    // against the first independently matching rule in server priority order.
    if (retiring) {
      for (const candidate of start.enabled) {
        const check = (question: string) =>
          reviewer.select(question, [candidate], start.modelId, "control");
        const match = await check(input.question);
        // A constant answer must not corroborate itself. Use the candidate's
        // opposite example as a control, never as publication credit.
        if (match === null) {
          if ((await check(candidate.positive)) !== candidate.id)
            throw new Error();
          continue;
        }
        if (
          match !== candidate.id ||
          (await check(candidate.negative)) !== null
        )
          throw new Error();
        remaining = match;
        break;
      }
    }
  } catch {
    throw new HttpError(503, "规则试测失败，请重新试测");
  }
  return transaction(async (db) => {
    await boundWait(db, checkActive());
    const s = await load(db, { actor, input });
    if (
      s.trials?.pending !== pending ||
      start.key !== binding(s, policyReview.current())
    )
      throw new HttpError(409, "试测或模型已更新，请重新试测");
    checkActive();
    const selected = s.draft.rules.find((r) => r.enabled && r.id === ruleId);
    if (ruleId !== null && !selected)
      throw new HttpError(503, "规则试测返回无效编号，请重新试测");
    const { examples } = start;
    const matches = examples.every(
      (item) => (item.retiring ? remaining : item.expected) === ruleId,
    );
    const verified = matches
      ? [...new Set([...start.verified, ...examples.map((item) => item.key)])]
      : [];
    await db.query("UPDATE app_state SET chat_policy_trials=$1 WHERE id=1", [
      { binding: start.key, passed: verified, pending },
    ]);
    checkActive();
    return {
      pending,
      key: start.key,
      input,
      checkActive,
      ruleId,
      reply: selected?.reply ?? null,
      matchedExpectation: examples.length ? matches : null,
      passed: verified,
    };
  });
}
