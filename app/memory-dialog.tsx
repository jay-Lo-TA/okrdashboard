import { useEffect, useRef, useState } from "react";
import { sessionFetch } from "../public/session.js";

type Memory = { id: string; content: string; expired?: boolean };
type Settings = { enabled: boolean; memories: Memory[] };
type Draft = Memory & { fromChat?: boolean };

export function MemoryDialog({
  suggestion,
  accountId,
  checkAccount,
  onClose,
}: {
  suggestion?: Memory;
  accountId: string;
  checkAccount: (signal: AbortSignal) => Promise<boolean>;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const active = useRef<AbortController | null>(null);
  const [settings, setSettings] = useState<Settings>();
  const [draft, setDraft] = useState<Draft | undefined>(
    suggestion
      ? { id: "", content: suggestion.content, fromChat: true }
      : undefined,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    dialog.current!.showModal();
    request("GET");
    return () => active.current?.abort();
  }, []);

  function edit(item?: Memory) {
    setError("");
    setNotice("");
    setDraft(item);
  }

  async function request(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    id = "",
    data?: { content: string; messageId?: string } | { enabled: boolean },
  ) {
    if (active.current && !active.current.signal.aborted) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setBusy(true);
    setNotice("");
    setError("");
    try {
      if (!(await checkAccount(signal))) throw new Error();
      const response = await sessionFetch(
        "/api/memories" + (id ? "/" + id : ""),
        {
          method,
          signal,
          headers: {
            "Content-Type": "application/json",
            "X-Chat-Account": accountId,
          },
          body: JSON.stringify(data),
        },
      );
      if (response.status === 403) {
        setError("该内容不能保存为记忆。");
        return;
      }
      if (response.status === 409 && settings) {
        setSettings({ ...settings, enabled: false });
        return;
      }
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (signal.aborted || !(await checkAccount(signal))) return;
      if (method === "GET") {
        setSettings(result);
      } else if (settings) {
        if (method === "PATCH" && !id) {
          setSettings({ ...settings, enabled: result.enabled });
        } else {
          const others = settings.memories.filter((item) => item.id !== id);
          const removed = method === "DELETE";
          setSettings({
            ...settings,
            memories: removed ? others : [result, ...others],
          });
          setDraft(undefined);
          setNotice(removed ? "已删除" : "已保存");
        }
      }
    } catch {
      if (!signal.aborted)
        setError(method === "GET" ? "记忆加载失败。" : "更新失败，请重试。");
    } finally {
      if (!signal.aborted) {
        setBusy(false);
        active.current = null;
      }
    }
  }

  const content = draft?.content.trim() ?? "";
  return (
    <dialog
      ref={dialog}
      className="memory-dialog"
      aria-labelledby="memory-title"
      onClose={onClose}
    >
      <div className="memory-row">
        <h2 id="memory-title">记忆管理</h2>
        <button
          aria-label="关闭记忆管理"
          onClick={() => dialog.current?.close()}
        >
          ×
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {!settings ? (
        error ? (
          <button onClick={() => request("GET")}>重试</button>
        ) : (
          <p role="status">正在加载记忆…</p>
        )
      ) : draft && (draft.id || settings.enabled) ? (
        <>
          <label htmlFor="memory-content">
            {draft.id ? "编辑记忆" : draft.fromChat ? "记住这条" : "添加记忆"}
          </label>
          <textarea
            id="memory-content"
            aria-label="记忆内容"
            autoFocus
            rows={4}
            value={draft.content}
            disabled={busy}
            onChange={(event) =>
              setDraft({ ...draft, content: event.target.value })
            }
            placeholder="例如，周报先列风险，再列成果。"
          />
          <p>
            {content.length > 500
              ? "请将内容缩短至 500 个字符以内。"
              : settings.enabled
                ? "确认后保存到个人记忆。仅在来源有效且当前范围允许时用于回答。"
                : "记忆已关闭，重新开启后才会使用修改后的内容。"}
          </p>
          <div className="memory-actions">
            <button
              disabled={busy}
              onClick={() =>
                draft.fromChat ? dialog.current?.close() : edit()
              }
            >
              取消
            </button>
            <button
              className="primary"
              disabled={busy || !content || content.length > 500}
              onClick={() =>
                request(draft.id ? "PATCH" : "POST", draft.id, {
                  content,
                  messageId: draft.fromChat ? suggestion?.id : undefined,
                })
              }
            >
              {busy ? "保存中…" : "确认保存"}
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="memory-row">
            <strong>个人记忆</strong>
            <button
              role="switch"
              aria-label="个人记忆"
              aria-checked={settings.enabled}
              disabled={busy}
              onClick={() =>
                request("PATCH", "", { enabled: !settings.enabled })
              }
            />
          </div>
          <p>
            {settings.enabled
              ? "回答时只参考当前允许的偏好。来源不明或权限收窄时，相关记忆会暂停使用。"
              : "记忆已关闭，回答时不再参考记忆，也无法新增。使用上方开关重新开启。"}
          </p>
          <div className="memory-row">
            <span role="status">{busy ? "更新中…" : notice}</span>
            <button
              className="primary"
              disabled={busy || !settings.enabled}
              onClick={() => edit({ id: "", content: "" })}
            >
              添加记忆
            </button>
          </div>
          {settings.memories.length === 0 && <p>暂无记忆</p>}
          {settings.memories.map((item) => (
            <div className="memory-row memory-item" key={item.id}>
              <span>{item.content}</span>
              <button
                aria-label="编辑记忆"
                disabled={busy || item.expired}
                onClick={() => edit(item)}
              >
                编辑
              </button>
              <button
                aria-label="删除记忆"
                disabled={busy}
                onClick={() => {
                  if (
                    confirm(
                      "确定删除这条记忆？历史消息仍会保留，原话可能出现在当前对话的上下文中。",
                    )
                  )
                    request("DELETE", item.id);
                }}
              >
                删除
              </button>
            </div>
          ))}
        </>
      )}
    </dialog>
  );
}
