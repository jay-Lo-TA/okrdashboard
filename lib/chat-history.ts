import type { SharedPlan } from "./chat-shared";
import type { RiskDisplay } from "./agent-risk";
import { HttpError } from "./auth";
import { requestParts, styleInstruction } from "./chat-intent";
import { mixed, notice } from "./chat-access";
import type { ChatCategories, readPublishedChatPolicy } from "./chat-policy";
import { expiredReportSource, type ChatSource } from "./conversations";
import { query, transaction } from "./db";
import { memorySchema } from "./memory-schema";
import { digest } from "./security";
import { querySourceReports, type WeekReference } from "./week-query";

type Policy = Awaited<ReturnType<typeof readPublishedChatPolicy>>;
export type ReuseScope = {
  version: number;
  rules: string;
  required: (keyof ChatCategories)[];
  sources: ChatSource[];
  pins: WeekReference[];
  preferences: Record<string, string>;
  unknown?: boolean;
  shared?: SharedPlan;
};

export function scopeFor(policy: Policy): ReuseScope {
  return {
    version: policy.version,
    rules: digest(JSON.stringify(policy.rules.filter((r) => r.enabled))),
    required: [],
    sources: [],
    pins: [],
    preferences: {},
  };
}

export function permitted(
  scope: ReuseScope | null,
  policy: Policy,
  preferences: Record<string, string>,
) {
  return (
    !!scope &&
    !scope.shared &&
    !scope.sources.some((s) => s.type === "shared") &&
    !scope.unknown &&
    scope.rules === scopeFor(policy).rules &&
    scope.required.every((key) => policy.categories[key]) &&
    Object.entries(scope.preferences).every(
      ([id, stamp]) => preferences[id] === stamp,
    )
  );
}

export function inherit(
  scope: ReuseScope,
  prior: ReuseScope | null,
  editId?: string,
) {
  if (!prior) {
    scope.unknown = true;
    return;
  }
  if (prior.unknown || prior.rules !== scope.rules) scope.unknown = true;
  scope.required = [...new Set([...scope.required, ...prior.required])];
  for (const source of prior.sources)
    if (
      !scope.sources.some(
        (s) => s.type === source.type && s.versionId === source.versionId,
      )
    )
      scope.sources.push(source);
  for (const pin of prior.pins)
    if (!scope.pins.some((p) => p.reportId === pin.reportId))
      scope.pins.push(pin);
  for (const [id, stamp] of Object.entries(prior.preferences)) {
    // An edit supersedes only this memory's own revision.
    if (id === editId) continue;
    if (scope.preferences[id] && scope.preferences[id] !== stamp)
      scope.unknown = true;
    scope.preferences[id] = stamp;
  }
}

export function expiredPins(
  pins: WeekReference[],
  visible: Awaited<ReturnType<typeof querySourceReports>>,
) {
  return pins.some((pin) => {
    const week = visible.get(pin.reportId)?.week;
    return (
      !week ||
      week.weekVersionId !== pin.weekVersionId ||
      week.cutoffDate !== pin.cutoffDate
    );
  });
}

// Visibility follows the original publications, independently of AI policy.
export async function visibleMemories(accountId: string) {
  const rows = await query<{
    id: string;
    content: string;
    scope: ReuseScope | null;
  }>(
    "SELECT id,content,reuse_scope AS scope FROM memories WHERE account_id=$1 ORDER BY updated_at DESC,id",
    [accountId],
  );
  const invalid = await expiredScopes(rows.map((r) => r.scope));
  return rows.map(({ id, content }, i) =>
    invalid[i]
      ? { id, content: "该记忆的来源已失效。", expired: true }
      : { id, content },
  );
}

async function expiredScopes(scopes: (ReuseScope | null)[]) {
  const ids = new Set<string>();
  for (const scope of scopes) {
    for (const s of scope?.sources ?? [])
      if (s.type !== "graph" && s.type !== "shared") ids.add(s.versionId);
    for (const p of scope?.pins ?? []) ids.add(p.reportId);
  }
  const visible = ids.size
    ? await transaction(async (c) => {
        await c.query(
          "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
        );
        return querySourceReports(c, [...ids], new Date());
      })
    : new Map();
  return scopes.map(
    (scope) =>
      scope &&
      (expiredReportSource(scope.sources, visible) ||
        expiredPins(scope.pins, visible)),
  );
}

const normalize = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/[\s\p{Cf}]/gu, "")
    .toLowerCase();

// Compare locally: a question awaiting review cannot be bound as a SQL
// argument. Restrict comparisons to this account, including other chats.
async function originals(
  accountId: string,
  content: string,
  rules?: string,
  { messageId, directKr }: { messageId?: string; directKr?: string } = {},
) {
  const saving = rules === undefined;
  const rows = await query<{
    selected: boolean;
    fromQuestion: boolean;
    questionScope: ReuseScope | null;
    prompt: string;
    answer: string;
    risk: boolean;
    blocked: boolean;
    display: RiskDisplay | null;
    clarified: boolean;
    scope: ReuseScope | null;
    pending: boolean;
    sources: ChatSource[];
  }>(
    `SELECT $2::uuid IN (a.id,q.id) AS selected,$2=q.id AS "fromQuestion",q.reuse_scope AS "questionScope",q.content AS prompt,a.content AS answer,
  r.answer_id IS NOT NULL AS risk,i.answer_id IS NOT NULL AS blocked,r.display,r.context->>'clarify'='true' AS clarified,
  a.reuse_scope AS scope,a.status<>'completed' AS pending,a.sources
  FROM chat_messages a JOIN chat_messages q USING(account_id,conversation_id,request_id)
  LEFT JOIN chat_risk_turns r ON r.answer_id=a.id LEFT JOIN chat_input_checks i ON i.answer_id=a.id
  WHERE a.account_id=$1 AND a.role='assistant' AND q.role='user'
    AND (a.status='completed' OR r.answer_id IS NOT NULL OR $2 IN (a.id,q.id))
    AND ($3::text IS NULL OR a.chat_route IS DISTINCT FROM 'ordinary'
      OR a.reuse_scope->>'rules' IS DISTINCT FROM $3 OR a.reuse_scope ? 'unknown'
      OR a.reuse_scope->'required'<>'[]' OR a.reuse_scope->'preferences'<>'{}'
      OR a.reuse_scope->'sources'<>'[]' OR a.reuse_scope->'pins'<>'[]')`,
    [accountId, messageId, rules],
  );
  if (messageId && !rows.some((r) => r.selected))
    throw new HttpError(404, "消息不存在");
  const copied = fragments(content);
  const quotation = /转述|复述|引用|复制|摘录/.test(content)
    ? normalize(content)
    : "";
  return rows.filter((r) => {
    if (r.selected) return true;
    // Short selectors can be embedded in a quotation with no word breaks.
    const previous = r.questionScope?.shared;
    if (
      quotation &&
      previous?.view === "submitters" &&
      previous.field === "kr" &&
      previous.filter &&
      quotation.includes(normalize(previous.filter))
    )
      return true;
    if (
      copied(r.answer) ||
      r.display?.drafts.some((d) => copied(d.text)) ||
      r.sources.some((s) => {
        if (!s.title) return false;
        // Ignore only the selected graph label, never risk prose, drafts
        // or the original prompt. The current reader still resolves the KR.
        if (
          r.risk &&
          !r.blocked &&
          !r.pending &&
          s.type === "graph" &&
          directKr &&
          (s.title === directKr ||
            s.title.normalize("NFKC").replace(/\s/g, "") === directKr)
        )
          return false;
        return (
          (saving || !normalize(r.prompt).includes(normalize(s.title))) &&
          copied(s.title)
        );
      })
    )
      return true;
    const q = r.questionScope;
    if (
      (saving ||
        (r.risk && !r.clarified) ||
        (!r.risk &&
          (q
            ? q.unknown ||
              q.required.length ||
              q.sources.length ||
              Object.keys(q.preferences).length
            : !r.scope))) &&
      copied(r.prompt)
    ) {
      r.fromQuestion = true;
      return true;
    }
    return false;
  });
}

// Match complete copies, delimited excerpts and contiguous text even when
// embedded in a longer sentence. Split before collapsing line boundaries.
function fragments(content: string) {
  const value = normalize(content);
  const formatting = styleInstruction.test(value);
  // A date in a longer question is a selector in its own right.
  const meaningful = (s: string) => /[\p{L}%]/u.test(s);
  const pieces = content
    .normalize("NFKC")
    .split(/[\s\p{Pi}\p{Pf}\p{Ps}\p{Pe}'"`>:,。!?]+/u)
    .map(normalize)
    .filter((p) => p.length >= 3 && meaningful(p));
  const spans = new Set<string>();
  for (let i = 0; i + 6 <= value.length; i++) {
    const part = value.slice(i, i + 6);
    if (meaningful(part)) spans.add(part);
  }
  return (original: string) => {
    const raw = normalize(original);
    if (!value || !raw) return false;
    if (
      value === raw ||
      (value.length >= 4 && raw.includes(value)) ||
      (raw.length >= 4 && value.includes(raw))
    )
      return true;
    // Do not link two distinct preferences just because they share a
    // formatting clause. Full copies and explicit source links still count.
    if (formatting) return false;
    if (pieces.some((p) => raw.includes(p))) return true;
    for (let i = 0; i + 6 <= raw.length; i++)
      if (spans.has(raw.slice(i, i + 6))) return true;
    return false;
  };
}

// A failed attempt may outlive the original message or memory. Carry its
// dependencies into the new decision, before any semantic request.
export async function quotationScope(
  accountId: string,
  content: string,
  policy: Policy,
  prior?: ReuseScope | null,
  shared?: SharedPlan,
) {
  const missing = mixed.filter((c) => !policy.categories[c]);
  const limited =
    missing.length ||
    !policy.categories.progress ||
    policy.rules.some((r) => r.enabled);
  if (prior === null && limited)
    return "无法确认旧问题的来源，请在当前开放范围内重新提问。";
  const scope = scopeFor(policy);
  if (prior !== undefined) inherit(scope, prior);
  // Compare only the material supplied for reuse. Retries keep their pins.
  const { material, direct } = requestParts(content);
  if (material) {
    const fresh =
      direct &&
      shared?.view === "submitters" &&
      shared.weekly &&
      !shared.unclear &&
      shared.field === direct.field &&
      shared.filter === direct.filter &&
      !shared.previousId;
    const directKr = fresh && direct.field === "kr" ? direct.filter : undefined;
    const history = await originals(accountId, material, scope.rules, {
      directKr,
    });
    for (const r of history) {
      if (r.questionScope?.shared && normalize(r.prompt) === normalize(content))
        continue;
      if (
        r.scope?.sources.some((s) => s.type === "shared") ||
        r.questionScope?.shared
      ) {
        // A complete local selector can overlap a title shown earlier. Its
        // value is masked for review and only today's grant supplies data.
        if (fresh && !r.risk && !r.blocked) continue;
        return "请直接查询共享来源，无法转述该历史内容。";
      }
      if (r.risk || r.blocked) return "无法引用受限对话的内容，请另行提问。";
      inherit(scope, r.fromQuestion ? r.questionScope : r.scope);
      if (!r.scope && r.sources.length)
        inherit(scope, { ...scopeFor(policy), sources: r.sources });
    }
    const chars = Array.from(normalize(material));
    const keys = new Set<string>();
    for (const part of material.normalize("NFKC").split(/[\s\p{P}>]+/u)) {
      const short = normalize(part);
      if (short && short.length < 4) keys.add(digest(accountId + short));
    }
    for (let i = 0; i < Math.max(1, chars.length - 3); i++)
      keys.add(digest(accountId + chars.slice(i, i + 4).join("")));
    const matches = await transaction(async (c) => {
      const schema = await memorySchema(c);
      const { rows } = await c.query<{
        id: string;
        stamp: string;
        scope: ReuseScope | null;
      }>(
        `SELECT id,stamp,scope FROM ${schema}.chat_memory_matches($1::uuid,$2::text[])`,
        [accountId, [...keys]],
      );
      return rows;
    });
    for (const row of matches) {
      inherit(scope, row.scope);
      if (scope.preferences[row.id] && scope.preferences[row.id] !== row.stamp)
        return "无法引用旧版记忆，请重新提问。";
      scope.preferences[row.id] = row.stamp;
    }
  }
  if (
    (limited && scope.unknown) ||
    scope.required.some((key) => !policy.categories[key])
  )
    return (
      (missing.length ? notice(missing) : "") +
      "无法引用该历史内容，请重新查询。"
    );
  return scope;
}

export async function currentPreferences(accountId: string, scope: ReuseScope) {
  if (!Object.keys(scope.preferences).length) return true;
  const [revoked] = await query(
    `SELECT 1 FROM jsonb_each_text($2) p WHERE NOT EXISTS(
     SELECT FROM memories m JOIN admins a ON a.id=m.account_id
     WHERE m.account_id=$1 AND a.memory_enabled AND m.id=p.key::uuid AND m.updated_at::text=p.value)`,
    [accountId, scope.preferences],
  );
  return !revoked;
}

export async function memoryScope(
  accountId: string,
  content: string,
  policy: Policy,
  messageId?: string,
  editId?: string,
) {
  const scope = scopeFor(policy);
  const copied = fragments(content);
  const matches = await originals(accountId, content, undefined, { messageId });
  for (const r of matches) {
    if (
      r.risk ||
      r.blocked ||
      r.pending ||
      r.questionScope?.shared ||
      r.scope?.sources.some((s) => s.type === "shared")
    )
      throw new HttpError(403, "该消息不能保存为记忆");
    const fromPrompt = r.fromQuestion && !copied(r.answer);
    inherit(scope, fromPrompt ? r.questionScope : r.scope, editId);
    if (!r.scope && r.sources.length)
      inherit(scope, { ...scopeFor(policy), sources: r.sources });
  }
  const existing = await query<{
    id: string;
    content: string;
    scope: ReuseScope | null;
    stamp: string;
  }>(
    "SELECT id,content,reuse_scope AS scope,updated_at::text AS stamp FROM memories WHERE account_id=$1",
    [accountId],
  );
  for (const row of existing)
    if (row.id === editId || copied(row.content)) {
      inherit(scope, row.scope, editId);
      if (row.id !== editId) {
        if (
          scope.preferences[row.id] &&
          scope.preferences[row.id] !== row.stamp
        )
          scope.unknown = true;
        scope.preferences[row.id] = row.stamp;
      }
    }

  if (
    !styleInstruction.test(normalize(content)) &&
    !matches.some((r) => r.selected && r.answer === content && r.scope)
  ) {
    scope.required = [...mixed, "progress"];
    if (policy.rules.some((r) => r.enabled)) scope.unknown = true;
  }
  if ((await expiredScopes([scope]))[0])
    throw new HttpError(403, "该记忆的来源已失效");
  return { scope, stamp: existing.find((m) => m.id === editId)?.stamp };
}
