import { useEffect, useRef, useState } from "react";
import { policyRetryKey } from "../../public/session.js";
import { Icon } from "./icons";
import {
  ruleChanges,
  RuleEditor,
  TopicRules,
  type RuleInput,
  type Trial,
} from "./chat-topic-rules";
import type {
  ChatCategories,
  previewChatPolicy,
  readChatPolicy,
} from "../../lib/chat-policy";

type Policy = Awaited<ReturnType<typeof readChatPolicy>> & {
  restartFrom?: string;
};
type Preview = Awaited<ReturnType<typeof previewChatPolicy>>;
type Category = keyof ChatCategories;
const path = "admin/chat-policy";
const publication = "okr:policy:publication";
const cancelled = "已取消确认，未提交发布。";
const options = {
  nodes: ["OKR 目标与 KR", "目标和关键结果的名称、内容、状态与看板进度"],
  relations: ["OKR 关系", "支撑路径与上下游关联"],
  people: ["人员与组织", "业务负责人、协助人、部门及对应筛选"],
  statistics: ["填报统计", "应填、已填、未填数量，填写率与历史趋势"],
  logs: ["进度日志明细", "日志正文、实际填报人、填报时间与单条日志自报进度"],
  analysis: ["已发布报告分析", "已发布的 AI 摘要、风险分析与会议重点"],
  progress: [
    "未发布当期进度",
    "当期风险预览仅限已有授权的管理员使用，不含其他草稿。全员共享来源中的同步日志另按共享授权和数据类别核验。",
  ],
} satisfies Record<Category, [string, string]>;
const keys = Object.keys(options) as Category[];

function state(key: Category, enabled: boolean) {
  if (!enabled) return "关闭";
  return key === "progress" ? "沿用原授权" : "开放";
}

function impact(values: ChatCategories) {
  if (keys.every((k) => k === "progress" || values[k]))
    return "目标、关系、日志和报告仍按原有权限提供。";
  return (
    "目标、关系、日志正文、报告分析和跨周风险查询需要多类数据，发布后这些查询也会受限。" +
    (values.statistics
      ? "仍可查询授权范围内的整体填写率。"
      : "填写率和统计快查将不可用。") +
    (values.people ? "" : "不能按人员或部门筛选，也不能显示实际填报人。")
  );
}

type Api = <T>(
  path: string,
  method?: string,
  body?: unknown,
  signal?: AbortSignal,
) => Promise<T>;

// A delayed denial can only discard the requesting account's marker.
function clearDeniedRetry(accountId: string, error: unknown) {
  if (error instanceof Error && "status" in error && error.status === 403) {
    try {
      sessionStorage.removeItem(policyRetryKey(accountId));
    } catch {
      // Preserve the permission error when browser storage is unavailable.
    }
  }
}

async function loadPolicy(api: Api, accountId: string): Promise<Policy> {
  const signal = AbortSignal.timeout(20000);
  const current = await api<Policy>(path, "GET", undefined, signal);
  const account = await api<{ id: string; role: string }>(
    "admin/session",
    "GET",
    undefined,
    signal,
  );
  if (account.id !== accountId || account.role !== "admin")
    throw Object.assign(new Error("登录账号已更换，请刷新管理后台。"), {
      status: 403,
    });
  if (
    !navigator.onLine ||
    !Number.isSafeInteger(current.published?.version) ||
    current.published.version < 1 ||
    !Array.isArray(current.published.rules) ||
    !Array.isArray(current.draft?.rules)
  )
    throw new Error("会话规则尚未核实");
  // A failed write may leave the previous trial intact. Suppress only
  // that exact completion in this tab, never a newer server result.
  if (
    current.trialId &&
    sessionStorage.getItem(policyRetryKey(accountId)) === current.trialId
  )
    return { ...current, passed: [], restartFrom: current.trialId };
  return current;
}

// Ignore late reads after another refresh, a tab change or a foreground action.
function watchPolicy(
  api: Api,
  accountId: string,
  receive: (policy: Policy) => void,
  fail: () => void,
  initial = false,
) {
  let generation = 0;
  const controller = new AbortController();
  const { signal } = controller;
  function refresh() {
    const request = ++generation;
    if (!navigator.onLine) return fail();
    if (document.hidden) return;
    loadPolicy(api, accountId).then(
      (result) => {
        if (request === generation) receive(result);
      },
      (error) => {
        if (request !== generation) return;
        clearDeniedRetry(accountId, error);
        fail();
      },
    );
  }
  if (initial) refresh();
  const timer = setInterval(refresh, 30000);
  for (const event of ["focus", "online", "offline"])
    window.addEventListener(event, refresh, { signal });
  document.addEventListener("visibilitychange", refresh, { signal });
  window.addEventListener(
    "storage",
    (event) => {
      if (event.key === publication) refresh();
    },
    { signal },
  );
  return () => {
    generation++;
    clearInterval(timer);
    controller.abort();
  };
}

export function RuleSummary({
  api,
  accountId,
  view,
}: {
  api: Api;
  accountId: string;
  view: () => void;
}) {
  const [live, setLive] = useState<Policy["published"] | null>();
  useEffect(
    () =>
      watchPolicy(
        api,
        accountId,
        (policy) => setLive(policy.published),
        () => setLive(null),
        true,
      ),
    [api, accountId],
  );
  const enabled = live?.rules.filter((rule) => rule.enabled) ?? [];
  return (
    <section className="rule-summary" aria-label="AI 会话规则">
      <div className="workbench-list-heading">
        <h3>AI 会话规则</h3>
        <button onClick={view}>
          查看规则 <Icon name="arrow" size={16} />
        </button>
      </div>
      <div role="status">
        {live ? (
          <>
            <span className="badge succeeded">当前生效 v{live.version}</span>
            <span>已启用 {enabled.length} 条</span>
            {enabled.map((rule) => (
              <strong key={rule.id}>{rule.name}</strong>
            ))}
          </>
        ) : live === null ? (
          "未能核实当前规则，请进入规则页重试。"
        ) : (
          "正在核实会话规则…"
        )}
      </div>
    </section>
  );
}

export function ChatAccessSettings({
  api,
  accountId,
  initialTopics,
}: {
  api: Api;
  accountId: string;
  initialTopics: boolean;
}) {
  const [topics, setTopics] = useState(initialTopics);
  const title = useRef<HTMLHeadingElement>(null);
  const [editing, setEditing] = useState<number>();
  const [trial, setTrial] = useState<Trial>();
  const editButton = useRef<HTMLButtonElement>(null);
  const [policy, setPolicy] = useState<Policy>();
  const [values, setValues] = useState<ChatCategories>();
  const [preview, setPreview] = useState<Preview>();
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const previewButton = useRef<HTMLButtonElement>(null);
  const feedback = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (initialTopics) title.current?.focus();
  }, [initialTopics]);

  useEffect(() => {
    if (!topics || !policy || busy || preview || editing !== undefined) return;
    return watchPolicy(
      api,
      accountId,
      (current) => {
        if (current.published.version === policy.published.version) return;
        setPolicy(current);
        setValues(current.draft.categories);
        setTrial(undefined);
        setMessage("");
        setError("");
      },
      () => {
        setPolicy(undefined);
        setTrial(undefined);
        setError("会话规则尚未核实，请重新加载。");
      },
    );
  }, [topics, api, accountId, policy, busy, preview, editing]);

  useEffect(() => {
    let active = true;
    loadPolicy(api, accountId)
      .then((result) => {
        if (!active) return;
        setValues(result.draft.categories);
        setPolicy(result);
      })
      .catch((e) => {
        if (!active) return;
        clearDeniedRetry(accountId, e);
        setError(
          e?.status === 403
            ? "当前账号没有管理员权限，请检查登录账号。"
            : "会话设置加载失败，当前版本和草稿尚未核实，请重新加载。",
        );
      });
    return () => {
      active = false;
    };
  }, [accountId, api, attempt]);

  useEffect(() => {
    const modal = dialog.current;
    if (preview && modal) {
      modal.showModal();
      if (modal.scrollHeight > modal.clientHeight)
        modal.querySelector("h3")?.focus();
      else modal.querySelector("button")?.focus();
    } else if (message === cancelled) previewButton.current?.focus();
    else if (error || message) feedback.current?.focus();
  }, [preview, error, message]);

  const heading = (
    <h2 key="title" ref={title} tabIndex={-1}>
      {topics ? "话题与意图限制" : "数据访问权限"}
    </h2>
  );
  const failure = error && (
    <div className="notice error">
      <p role="alert" tabIndex={-1} ref={feedback}>
        {error}
      </p>
      <button
        className="secondary"
        onClick={() => {
          setPolicy(undefined);
          setTrial(undefined);
          setEditing(undefined);
          setError("");
          setAttempt(attempt + 1);
        }}
      >
        重新加载
      </button>
    </div>
  );
  if (!policy || !values)
    return (
      <section className="chat-access">
        {heading}
        {failure || (
          <p role="status">
            {busy === "发布" ? "正在核实发布结果…" : "正在加载会话设置…"}
          </p>
        )}
      </section>
    );

  const notification =
    failure ||
    (message && (
      <p ref={feedback} role="status" tabIndex={-1} className="notice">
        {message}
      </p>
    ));
  const { draft, published, trialId, restartFrom } = policy;
  const base = { version: published.version, revision: draft.revision };
  const dirty = keys.some((k) => values[k] !== draft.categories[k]);
  const changed = keys.filter((k) => values[k] !== published.categories[k]);
  const changes = ruleChanges(policy);
  const rulesChanged = changes.length > 0;
  const ready = (current: Policy) =>
    changes.every(
      ({ rule }) =>
        current.passed.includes(rule.id + ":positive") &&
        current.passed.includes(rule.id + ":negative"),
    );
  const ruleWarning = !topics && rulesChanged && (
    <p className="notice">
      草稿还包含话题与意图限制变更。保存会清除已有试测结果，须重新试测正反例并一并确认，不能在此单独发布。
    </p>
  );

  function cancel() {
    dialog.current?.close();
    setPreview(undefined);
    previewButton.current?.focus();
    if (topics || rulesChanged) void run("取消");
  }

  const run = async (
    action: "保存草稿" | "预览" | "发布" | "试测" | "取消" | "切换",
    input?: RuleInput | string,
  ) => {
    setBusy(action);
    setError("");
    setMessage("");
    setTrial(undefined);
    const post = <T,>(url: string, data: unknown) =>
      api<T>(path + "/" + url, "POST", data, AbortSignal.timeout(20000));
    let verifying = false;
    const read = async () => {
      verifying = true;
      const current = await loadPolicy(api, accountId);
      setPolicy(current);
      setValues(current.draft.categories);
      return current;
    };
    try {
      if (action === "保存草稿") {
        const rules: RuleInput[] = [...draft.rules];
        if (editing !== undefined && typeof input === "object")
          rules[editing] = input;
        const next = await post<Policy["draft"]>("draft", {
          ...base,
          categories: values,
          rules,
        });
        setEditing(undefined);
        const current = await read();
        if (
          current.draft.revision !== next.revision ||
          current.published.version !== base.version
        ) {
          setError("策略或草稿已更新，请核对最新内容。");
          return;
        }
        setMessage(
          "草稿已保存，当前生效配置未变。" +
            (ruleChanges(current).length ? "请重新试测正反例。" : ""),
        );
      } else if (action === "发布" && preview) {
        // The server can commit even if the browser never gets a reply.
        setPolicy(undefined);
        const next = await post<Policy["published"]>("publish", {
          version: preview.version,
          revision: preview.revision,
          confirm: true,
        });
        const current = await read();
        setPreview(undefined);
        if (
          next.version !== preview.version + 1 ||
          current.published.version !== next.version ||
          current.draft.revision !== preview.revision ||
          JSON.stringify(current.published.rules) !==
            JSON.stringify(draft.rules) ||
          keys.some(
            (key) =>
              current.published.categories[key] !== draft.categories[key],
          )
        ) {
          setError("策略或草稿已更新，请核对当前版本和草稿。");
          return;
        }
        setMessage("已发布 v" + next.version + "，下次提问起生效。");
      } else {
        if (action === "试测" && trialId)
          sessionStorage.setItem(policyRetryKey(accountId), trialId);
        const result =
          action === "试测" && typeof input === "string"
            ? await post<Trial>("test", {
                ...base,
                question: input,
                restartFrom,
              })
            : undefined;
        const next =
          action === "预览" ? await post<Preview>("preview", base) : undefined;
        const current = await read();
        if (action === "取消" && editing !== undefined) {
          setEditing(undefined);
          requestAnimationFrame(() => editButton.current?.focus());
          return;
        }
        if (action === "切换") {
          setTopics(!topics);
          return;
        }
        if (
          current.published.version !== base.version ||
          current.draft.revision !== base.revision
        ) {
          setError("策略或草稿已更新，请核对最新内容。");
          return;
        }
        if (action === "取消") {
          if (topics && !ready(current))
            setError("试测或模型已更新，请重新试测正反例。");
          else setMessage(cancelled);
          return;
        }
        if (
          result &&
          (!result.trialId ||
            result.trialId !== current.trialId ||
            JSON.stringify(result.passed) !== JSON.stringify(current.passed))
        ) {
          setError("本次试测结果已过期，请核对最新试测记录。");
          return;
        }
        if (topics && next && !ready(current)) {
          setError("试测或模型已更新，请重新试测正反例。");
          return;
        }
        if (result && typeof input === "string")
          setTrial({ ...result, question: input });
        if (next) {
          if (
            next.version !== base.version ||
            next.revision !== base.revision ||
            next.changes.length !== changed.length ||
            changed.some(
              (key) =>
                !next.changes.some(
                  (c) =>
                    c.key === key &&
                    c.before === published.categories[key] &&
                    c.after === draft.categories[key],
                ),
            )
          )
            throw new Error();
          setPreview(next);
        }
      }
    } catch (e) {
      setPreview(undefined);
      const known = e instanceof Error && "status" in e;
      const unknown =
        "未能确认" + action + "结果，请重新加载核对当前版本和草稿。";
      if (known && e.status === 403) {
        clearDeniedRetry(accountId, e);
        setPolicy(undefined);
        setError(e.message);
      } else if (
        action === "发布" &&
        known &&
        e.status !== 400 &&
        e.status !== 409
      ) {
        setPolicy(undefined);
        setError(
          unknown + (e.status === 503 ? "服务请求失败，" + e.message : ""),
        );
      } else if (verifying || !known) {
        setPolicy(undefined);
        setError(unknown);
      } else if (action === "试测" && e.status === 503) {
        try {
          const current = await read();
          if (current.passed.length) {
            setPolicy(undefined);
            setError("本次试测失败，另有试测记录，请重新加载核对。");
          } else if (
            current.published.version !== base.version ||
            current.draft.revision !== base.revision
          ) {
            setError(
              "本次试测失败，策略或草稿已更新，请核对最新修订并重新试测。",
            );
          } else setError(e.message);
        } catch (readError) {
          clearDeniedRetry(accountId, readError);
          setPolicy(undefined);
          setError(unknown);
        }
      } else {
        if (topics || e.status === 409) setPolicy(undefined);
        setError(action + "失败，" + e.message);
      }
    } finally {
      if (action === "发布") {
        // Other tabs must recheck the server even if the receipt was lost.
        try {
          localStorage.setItem(publication, String(Date.now()));
        } catch {
          // Focus and periodic checks still work without browser storage.
        }
      }
      setBusy("");
    }
  };

  const categoriesPanel = (
    <>
      <p>
        全员使用同一套设置，仅能收窄 AI
        可用范围。开放后仍受原有业务权限或已确认的来源共享授权及查询场景限制，高敏数据始终隔离。
      </p>
      <div className="panel">
        <div className="access-title">
          <strong>业务类别</strong>
          <span>当前生效 v{published.version}</span>
          <span>草稿 · 修订 {draft.revision}</span>
        </div>
        {keys.map((key) => {
          const [label, description] = options[key];
          const selected = values[key];
          return (
            <div className="access-option" key={key}>
              <div>
                <strong>{label}</strong>
                <p id={"scope-" + key}>{description}</p>
              </div>
              <span>
                <span className="access-mobile">当前生效 · </span>
                {state(key, published.categories[key])}
              </span>
              <label className={changed.includes(key) ? "pending badge" : ""}>
                <input
                  type="checkbox"
                  aria-label={label}
                  aria-describedby={"scope-" + key}
                  checked={selected}
                  disabled={!!busy}
                  onChange={() => {
                    setValues({ ...values, [key]: !selected });
                    setMessage("");
                  }}
                />
                <span className="access-mobile">草稿 · </span>
                {state(key, selected)}
              </label>
            </div>
          );
        })}
        {ruleWarning}
        {notification}
        <div className="access-actions">
          <span role="status">
            {busy
              ? busy + "中…"
              : dirty
                ? "有未保存的修改，保存后可预览"
                : changed.length
                  ? changed.length + " 类待发布"
                  : "草稿与当前数据权限一致"}
          </span>
          <button
            className="secondary"
            disabled={!!busy || !dirty}
            onClick={() => void run("保存草稿")}
          >
            保存草稿
          </button>
          <button
            ref={previewButton}
            disabled={!!busy || dirty || !changed.length}
            onClick={() => void run("预览")}
          >
            预览影响
          </button>
        </div>
      </div>
    </>
  );

  return (
    <section className="chat-access">
      <div className="policy-tabs">
        <button
          aria-pressed={!topics}
          className={topics ? "secondary" : ""}
          disabled={!!busy || editing !== undefined}
          onClick={() => topics && void run("切换")}
        >
          数据访问权限
        </button>
        <button
          aria-pressed={topics}
          className={topics ? "" : "secondary"}
          disabled={!!busy || dirty || editing !== undefined}
          onClick={() => !topics && void run("切换")}
        >
          话题与意图限制
        </button>
      </div>
      {heading}
      {topics ? (
        <div className="panel">
          <div hidden={editing !== undefined}>
            <TopicRules
              policy={policy}
              busy={!!busy}
              trial={trial}
              test={(question) => void run("试测", question)}
              edit={(index, button) => {
                editButton.current = button;
                setEditing(index);
                setTrial(undefined);
                setMessage("");
                setError("");
              }}
            />
          </div>
          {editing !== undefined ? (
            <RuleEditor
              rule={draft.rules[editing]}
              busy={!!busy}
              save={(rule) => void run("保存草稿", rule)}
              cancel={() => void run("取消")}
            />
          ) : (
            <>
              {changed.length > 0 && (
                <p className="notice">
                  另有 {changed.length} 类数据权限变更，需在预览中一并确认。
                </p>
              )}
              {restartFrom && (
                <p className="notice">
                  服务器保留了先前的记录，本次试测未核实。请重新试测正反例。
                </p>
              )}
              {notification}
              <div className="access-actions">
                <span role="status">
                  {busy
                    ? busy + "中…"
                    : !rulesChanged
                      ? "草稿与当前规则一致"
                      : ready(policy)
                        ? "变更规则的正反例已通过"
                        : "请试测所有变更规则的正反例。更换模型后需重新试测。"}
                </span>
                <button
                  ref={previewButton}
                  disabled={!!busy || !rulesChanged || !ready(policy)}
                  onClick={() => void run("预览")}
                >
                  预览并发布
                </button>
              </div>
            </>
          )}
        </div>
      ) : (
        categoriesPanel
      )}
      {preview && (
        <dialog
          ref={dialog}
          aria-labelledby="access-preview"
          onCancel={(event) => {
            event.preventDefault();
            if (!busy) cancel();
          }}
        >
          <h3 id="access-preview" tabIndex={-1}>
            {topics ? "确认草稿变更" : "预览数据权限变更"}
          </h3>
          <p>
            当前生效 v{preview.version}，待发布草稿修订 {preview.revision}
            。确认后，全员从下一次提问起使用新设置。
          </p>
          {topics &&
            changes.map(({ rule, action }) => (
              <div className="topic-rule" key={rule.id}>
                <strong>
                  {action} #{rule.order} · {rule.name}
                </strong>
                <p>
                  {rule.enabled ? "启用" : "停用"} · 优先级 {rule.priority} ·
                  正反例已通过
                </p>
                <p className="rule-text">{rule.intent}</p>
                <strong>固定回复</strong>
                <p className="rule-text">{rule.reply}</p>
              </div>
            ))}
          {preview.changes.map((c) => (
            <div key={c.key}>
              <strong>
                {c.label} · {state(c.key, c.before)} → {state(c.key, c.after)}
              </strong>
              <p>
                {c.impact}。{options[c.key][1]}
              </p>
            </div>
          ))}
          {preview.changes.length > 0 && (
            <p className="notice">{impact(draft.categories)}</p>
          )}
          {ruleWarning}
          <div className="access-actions">
            <button className="secondary" disabled={!!busy} onClick={cancel}>
              取消
            </button>
            <button
              disabled={!!busy || (rulesChanged && (!topics || !ready(policy)))}
              onClick={() => void run("发布")}
            >
              {busy ? "正在发布…" : "确认发布"}
            </button>
          </div>
        </dialog>
      )}
    </section>
  );
}
