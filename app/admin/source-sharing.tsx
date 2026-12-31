import { useEffect, useRef, useState } from "react";
import type { readSourceSharing } from "../../lib/shared-source";

type State = Awaited<ReturnType<typeof readSourceSharing>>;
type Preview = { revision: number; target: string | null; token: string };
const path = "admin/source-sharing";
const readError = "无法核实共享状态，请刷新状态后重试。";
const scope =
  "指定后，首页共享范围包括该来源已同步的目标、KR、关系、人员、未发布的进度日志，以及可核实来源的统计与摘要。全体登录成员都将能查询这些业务数据，包括此前个人不可见的内容。";

export function SourceSharing({
  api,
  configId,
  dirty,
  refreshKey,
}: {
  refreshKey: number;
  api: <T>(
    path: string,
    method?: string,
    body?: unknown,
    signal?: AbortSignal,
  ) => Promise<T>;
  configId?: string;
  dirty: boolean;
}) {
  const [received, setState] = useState<{ key: number; state: State }>();
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const state =
    received?.key === refreshKey || preview || busy
      ? received?.state
      : undefined;

  useEffect(() => {
    if (preview || busy) return;
    let active = true;
    api<State>(path, "GET", undefined, AbortSignal.timeout(15000))
      .then((current) => {
        if (!active) return;
        if (typeof current?.shared !== "boolean") throw Error();
        setState({ key: refreshKey, state: current });
        setError((previous) => (previous === readError ? "" : previous));
      })
      .catch(() => {
        if (active) setError(readError);
      });
    return () => {
      active = false;
    };
  }, [api, refresh, refreshKey, preview, busy]);

  useEffect(() => {
    if (preview) {
      const button = refreshButton.current;
      dialog.current?.showModal();
      return () => button?.focus();
    }
  }, [preview]);

  function reload() {
    setState(undefined);
    setRefresh((r) => r + 1);
  }

  async function run(
    action: "preview" | "publish" | "cancel",
    target: string | null = null,
  ) {
    if (!state || busy) return;
    setError("");
    setBusy(true);
    try {
      const body =
        action === "preview"
          ? { revision: state.revision, target }
          : action === "publish"
            ? { ...preview, confirm: true }
            : preview;
      const result = await api<Preview>(
        path + "/" + action,
        "POST",
        body,
        AbortSignal.timeout(15000),
      );
      if (action === "preview") {
        if (
          result?.revision !== state.revision ||
          result.target !== target ||
          !result.token
        )
          throw Error();
        setPreview(result);
      }
    } catch (e) {
      if (action === "preview") reload();
      setError(
        e instanceof Error && "status" in e && e.status === 409
          ? "设置或同步来源已变化，请核对后重新预览。"
          : action === "publish"
            ? "未收到发布确认，请核对下方最新共享状态。"
            : "操作未完成，请核对共享状态后重试。",
      );
    } finally {
      setBusy(false);
      if (action !== "preview") {
        setPreview(undefined);
        reload();
      }
    }
  }

  const current = state?.current;
  const designated = state?.designated;
  return (
    <section className="chat-access" aria-label="首页全员共享">
      <div className="panel">
        <div className="section-heading">
          <h3>首页全员共享</h3>
          <button
            type="button"
            ref={refreshButton}
            className="secondary"
            disabled={busy}
            onClick={() => {
              setError("");
              reload();
            }}
          >
            刷新状态
          </button>
        </div>
        {error && (
          <p className="notice error" role="alert">
            {error}
          </p>
        )}
        {state ? (
          <>
            <p role="status">
              <strong>{state.shared ? "已指定共享" : "未共享"}</strong>
              {state.verification === "changed" &&
                " · Wiki 目标已变化或不再是多维表格，请重新同步并指定。"}
              {state.verification === "unknown" &&
                " · 暂时无法核实 Wiki 来源，共享已暂停。请等待或重试同步。"}

              {designated &&
                ` · ${designated.name} v${designated.version}${state.shared || state.verification === "unknown" ? "" : "（原指定来源已失效）"}`}
            </p>
            <p>{scope}凭据、系统密钥和私人会话及记忆不在共享范围内。</p>
            {current && current.configId !== configId && (
              <p role="alert">
                页面配置与当前同步来源不一致，请重新加载数据源。
              </p>
            )}
            <p>
              此处仅保存共享授权，首页查询接入前仍沿用原权限。保存新版配置后需重新同步并确认共享。
            </p>
            <div className="access-actions">
              <span>
                {current
                  ? `当前同步来源 · ${current.name} v${current.version} · 同步标识 ${current.fingerprint.slice(0, 12)} · ${new Date(current.syncedAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}（北京时间）`
                  : "请先保存并成功同步最新配置，核实来源后才能指定共享。"}
              </span>
              {designated && (
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() => void run("preview")}
                >
                  撤销共享
                </button>
              )}
              {current && !state.shared && (
                <button
                  type="button"
                  disabled={busy || dirty || configId !== current.configId}
                  onClick={() => void run("preview", current.fingerprint)}
                >
                  {designated ? "变更共享来源" : "指定为共享来源"}
                </button>
              )}
            </div>
          </>
        ) : (
          !error && <p role="status">正在核实共享状态…</p>
        )}
      </div>
      {preview && (
        <dialog
          ref={dialog}
          aria-labelledby="sharing-title"
          onCancel={(event) => {
            event.preventDefault();
            if (!busy) void run("cancel");
          }}
        >
          <h3 id="sharing-title">
            {preview.target ? "确认全员共享" : "确认撤销共享"}
          </h3>
          {designated && (
            <p>
              原指定来源 · {designated.name} v{designated.version}
            </p>
          )}
          {preview.target && current ? (
            <>
              <p>
                将指定{" "}
                <strong>
                  {current.name} v{current.version}
                </strong>
                ，同步标识 {current.fingerprint.slice(0, 12)}。
              </p>
              <p>{scope}</p>
              <p>
                请确认此来源的业务内容均可向全员开放。系统秘密与私人信息仍受保护。
              </p>
            </>
          ) : (
            <p>确认后将取消此来源的首页全员共享授权。看板和导出权限不变。</p>
          )}
          <div className="access-actions">
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => void run("cancel")}
            >
              取消
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void run("publish")}
            >
              确认发布
            </button>
          </div>
        </dialog>
      )}
    </section>
  );
}
