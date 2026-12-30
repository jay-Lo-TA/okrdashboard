import { useEffect, useRef, useState } from "react";
import type {
  ChatCategories,
  previewChatPolicy,
  readChatPolicy,
} from "../../lib/chat-policy";

type Policy = Awaited<ReturnType<typeof readChatPolicy>>;
type Preview = Awaited<ReturnType<typeof previewChatPolicy>>;
type Category = keyof ChatCategories;
const path = "admin/chat-policy";
const options = {
  nodes: ["OKR 目标与 KR", "目标和关键结果的名称、内容、状态与看板进度"],
  relations: ["OKR 关系", "支撑路径与上下游关联"],
  people: ["人员与组织", "业务负责人、协助人、部门及对应筛选"],
  statistics: ["填报统计", "应填、已填、未填数量，填写率与历史趋势"],
  logs: ["进度日志明细", "日志正文、实际填报人、填报时间与单条日志自报进度"],
  analysis: ["已发布报告分析", "已发布的 AI 摘要、风险分析与会议重点"],
  progress: [
    "未发布当期进度",
    "仅限已有授权的管理员在受限风险分析中核对当期进度，不含其他草稿。普通聊天和成员不可用。",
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

export function ChatAccessSettings({
  api,
  accountId,
}: {
  api: <T>(path: string, method?: string, body?: unknown) => Promise<T>;
  accountId: string;
}) {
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
    let active = true;
    api<Policy>(path)
      .then(async (result) => {
        if (attempt && active) {
          const account = await api<{ id: string }>("admin/session");
          if (!active) return;
          if (account.id !== accountId) {
            setError("登录账号已更换，请刷新管理后台。");
            return;
          }
        }
        if (!active) return;
        setValues(result.draft.categories);
        setPolicy(result);
      })
      .catch((e) => {
        if (!active) return;
        setError(
          e?.status === 403
            ? "当前账号没有管理员权限，请检查登录账号。"
            : "数据访问权限加载失败，当前版本和草稿尚未核实，请重新加载。",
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
    } else if (error || message) feedback.current?.focus();
  }, [preview, error, message]);

  const heading = <h2>数据访问权限</h2>;
  const failure = error && (
    <div className="notice error">
      <p role="alert" tabIndex={-1} ref={feedback}>
        {error}
      </p>
      <button
        className="secondary"
        onClick={() => {
          setPolicy(undefined);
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
            {busy === "发布" ? "正在核实发布结果…" : "正在加载数据访问权限…"}
          </p>
        )}
      </section>
    );

  const { draft, published } = policy;
  const base = { version: published.version, revision: draft.revision };
  const dirty = keys.some((k) => values[k] !== draft.categories[k]);
  const changed = keys.filter((k) => values[k] !== published.categories[k]);
  const rulesChanged =
    JSON.stringify(draft.rules) !== JSON.stringify(published.rules);
  const ruleWarning = rulesChanged && (
    <p className="notice">
      草稿还包含话题与意图限制变更。保存会清除已有试测结果，须重新试测正反例并一并确认，不能在此单独发布。
    </p>
  );

  function cancel() {
    dialog.current?.close();
    setPreview(undefined);
    previewButton.current?.focus();
  }

  const run = async (action: "保存草稿" | "预览" | "发布") => {
    setBusy(action);
    setError("");
    setMessage("");
    try {
      if (action === "保存草稿") {
        const next = await api<Policy["draft"]>(path + "/draft", "POST", {
          ...base,
          categories: values,
          rules: draft.rules,
        });
        setPolicy({ published, draft: next, passed: [] });
        setValues(next.categories);
        setMessage("草稿已保存，当前生效配置未变。");
      } else if (action === "预览") {
        const next = await api<Preview>(path + "/preview", "POST", base);
        if (
          next.version !== base.version ||
          next.revision !== base.revision ||
          !next.changes.length
        )
          throw new Error();
        setPreview(next);
      } else if (preview && !rulesChanged) {
        // The server can commit even if the browser never gets a reply.
        setPolicy(undefined);
        const next = await api<Policy["published"]>(path + "/publish", "POST", {
          version: preview.version,
          revision: preview.revision,
          confirm: true,
        });
        if (
          next.version !== preview.version + 1 ||
          keys.some((key) => next.categories[key] !== draft.categories[key])
        )
          throw new Error();
        setPolicy({ published: next, draft, passed: [] });
        setPreview(undefined);
        setMessage("已发布 v" + next.version + "，下次提问起生效。");
      }
    } catch (e) {
      setPreview(undefined);
      if (e instanceof Error && "status" in e) {
        if (e.status === 409 || e.status === 403) setPolicy(undefined);
        setError(action + "失败，" + e.message);
      } else {
        setError("未能确认" + action + "结果，请重新加载核对当前版本和草稿。");
      }
    } finally {
      setBusy("");
    }
  };

  return (
    <section className="chat-access">
      {heading}
      <p>
        全员使用同一套设置，仅能收窄 AI
        可用范围。开放后仍受个人原有业务权限和查询场景限制，高敏数据始终隔离。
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
        {failure}
        {message && (
          <p ref={feedback} role="status" tabIndex={-1} className="notice">
            {message}
          </p>
        )}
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
            预览数据权限变更
          </h3>
          <p>
            当前生效 v{preview.version}，待发布草稿修订 {preview.revision}
            。确认后，全员从下一次提问起使用新设置。
          </p>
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
          <p className="notice">{impact(draft.categories)}</p>
          {ruleWarning}
          <div className="access-actions">
            <button className="secondary" disabled={!!busy} onClick={cancel}>
              取消
            </button>
            <button
              disabled={!!busy || rulesChanged}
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
