import { sessionFetch } from "../../public/session.js";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type {
  AssistantResult,
  TaskSuggestion,
} from "../../lib/workbench-assistant";
import { Icon } from "./icons";

type Coverage = Extract<AssistantResult, { kind: "coverage" }>["data"];
export type InboxFilter = Extract<AssistantResult, { kind: "inbox" }>["filter"];
const questions = {
  task: "请明确要同步飞书、生成草稿，还是打开某份报告。",
  period: "请补充报告周期，例如「上周」或具体的起止日期。",
  report: "请补充报告周期或明确要打开哪一份报告。",
};
const periods = {
  currentWeek: "本周",
  previousWeek: "上周",
  last7days: "近七天",
} as const;

export function TaskAssistant({
  models,
  modelId,
  setConnection,
  active,
  apply,
  showInbox,
  hasSnapshot,
}: {
  models: { id: string; name: string; version: number }[];
  modelId?: string;
  setConnection: (id: string) => void;
  active: boolean;
  hasSnapshot: boolean;
  apply: (
    plan: TaskSuggestion,
    button: HTMLButtonElement | null,
    instruction: string,
  ) => string | undefined;
  showInbox: (filter: InboxFilter) => void;
}) {
  const [text, setText] = useState("");
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<AssistantResult | null>(null);
  const [previous, setPrevious] = useState("");
  const request = useRef<AbortController | null>(null);
  const submitter = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const choices = useRef<HTMLHeadingElement>(null);
  useEffect(() => () => request.current?.abort(), [active]);
  useEffect(() => {
    if (result?.kind === "preview" && result.candidates.length > 1)
      choices.current?.focus();
    if (result?.kind === "clarify") input.current?.focus();
  }, [result]);

  function reset() {
    setResult(null);
    setPrevious("");
    setText("");
    setError("");
    input.current?.focus();
  }
  async function interpret(reply: string, period?: keyof typeof periods) {
    const line = reply.trim();
    if (!active || request.current || (!period && (!line || !modelId))) return;
    const controller = new AbortController();
    request.current = controller;
    setWaiting(true);
    setError("");
    try {
      const body = period
        ? { period }
        : { text: line, modelId, previous: previous || undefined };
      const response = await sessionFetch(
        period
          ? "/api/admin/instructions/coverage"
          : "/api/admin/instructions/interpret",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal,
        },
      );
      const data = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok) throw new Error(data.error || "暂时无法解析指令。");
      const parsed: AssistantResult = data;
      const complete = [previous, line].filter(Boolean).join(" · ");
      if (parsed.kind === "clarify") {
        setPrevious(complete.slice(-600));
        setText("");
      } else if (parsed.kind === "task") {
        const problem = apply(parsed.plan, submitter.current, complete);
        if (problem) {
          setError(problem);
          return;
        }
        setPrevious("");
        setText(complete.slice(-600));
      } else if (parsed.kind === "preview" && parsed.candidates.length === 1) {
        window.location.assign(`/preview/${parsed.candidates[0].id}`);
      } else {
        setPrevious("");
        if (parsed.kind === "inbox") showInbox(parsed.filter);
      }
      setResult(parsed);
    } catch (e) {
      if (!controller.signal.aborted)
        setError(
          e instanceof Error && !(e instanceof TypeError)
            ? e.message
            : "连接中断，请重试或使用快捷操作。",
        );
    } finally {
      request.current = null;
      setWaiting(false);
    }
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void interpret(text);
  }
  function useCoverage(data: Coverage, button: HTMLButtonElement) {
    const problem = apply(
      {
        action: "report",
        snapshot: data.snapshotId,
        period: { start: data.start, end: data.end },
        statuses: data.statuses,
      },
      button,
      "按查询结果生成草稿",
    );
    setError(problem || "");
  }
  const candidates = result?.kind === "preview" ? result.candidates : null;
  const coverage = result?.kind === "coverage" ? result.data : null;
  return (
    <section className="task-assistant" aria-labelledby="task-assistant-title">
      <div className="agent-title">
        <Icon name="assistant" size={22} />
        <h3 id="task-assistant-title">文字助手</h3>
        {models.length > 0 && (
          <select
            aria-label="指令解析模型"
            value={modelId}
            disabled={waiting}
            onChange={(event) => {
              setConnection(event.target.value);
              setError("");
            }}
          >
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name} · v{m.version}
              </option>
            ))}
          </select>
        )}
      </div>
      {result?.kind === "clarify" && (
        <div className="agent-reply">
          <p>{previous}</p>
          <strong role="status">{questions[result.field]}</strong>
          {result.field === "period" && (
            <div className="agent-suggestions">
              {Object.values(periods).map((label) => (
                <button
                  type="button"
                  disabled={waiting}
                  key={label}
                  onClick={() => interpret(label)}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          <button
            type="button"
            className="agent-reset"
            onClick={reset}
            disabled={waiting}
          >
            重新提问
          </button>
        </div>
      )}
      <form onSubmit={submit} className="agent-composer">
        <textarea
          ref={input}
          aria-label="任务指令"
          rows={2}
          value={text}
          maxLength={600}
          placeholder={
            !modelId
              ? "保存 AI 模型后可输入指令"
              : previous
                ? "补充你的要求…"
                : "问问本周谁还没填，或输入「同步飞书并生成上周周报」"
          }
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing
            ) {
              e.preventDefault();
              e.currentTarget.form?.requestSubmit();
            }
          }}
          onChange={(e) => {
            setText(e.target.value);
            setError("");
            if (!previous) setResult(null);
          }}
          disabled={!modelId || waiting}
        />
        <div className="composer-foot">
          <span>
            {waiting ? "正在处理…" : "Enter 发送 · Shift + Enter 换行"}
          </span>
          {waiting ? (
            <button type="button" onClick={() => request.current?.abort()}>
              停止
            </button>
          ) : (
            <button
              ref={submitter}
              aria-label="解析指令"
              title="解析指令"
              disabled={!modelId || !text.trim()}
            >
              <Icon name="send" size={19} />
            </button>
          )}
        </div>
      </form>
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
      {coverage && (
        <section className="coverage-result" aria-label="填报查询结果">
          <div className="agent-title">
            <h4>
              {coverage.start} 至 {coverage.end}
            </h4>
            <button disabled={waiting} className="agent-reset" onClick={reset}>
              关闭结果
            </button>
          </div>
          <p>
            快照{" "}
            {new Date(coverage.extracted).toLocaleString("zh-CN", {
              timeZone: "Asia/Shanghai",
            })}{" "}
            · {coverage.statuses.map((s) => s || "未填写状态").join("、")}
          </p>
          {coverage.extracted &&
            new Date(coverage.extracted).getTime() <
              Date.parse(coverage.start + "T00:00:00+08:00") && (
              <p className="coverage-warning">
                快照早于查询周期。请先同步飞书，再核对缺报情况。
              </p>
            )}
          <strong role="status">
            {coverage.stats.total
              ? `已填 ${coverage.stats.filled} / ${coverage.stats.total} 条 KR · 填写率 ${coverage.stats.rate}%`
              : "这份快照没有符合条件的 KR"}
          </strong>
          {coverage.stats.total > 0 && (
            <progress
              value={coverage.stats.filled}
              max={coverage.stats.total}
              aria-label="填写进度"
            />
          )}
          {coverage.missing.length > 0 && (
            <details open>
              <summary>未填报的 KR · {coverage.missing.length}</summary>
              <ul>
                {coverage.missing.map(({ owner, title }, i) => (
                  <li key={i}>
                    <b>{owner || "未填写"}</b>
                    {title}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {coverage.stats.total > 0 && (
            <button
              disabled={waiting}
              onClick={(e) => useCoverage(coverage, e.currentTarget)}
            >
              按此范围生成草稿 <Icon name="arrow" size={15} />
            </button>
          )}
        </section>
      )}
      {candidates &&
        (candidates.length ? (
          <section
            className="assistant-choices"
            aria-labelledby="assistant-choices-title"
          >
            <h4 id="assistant-choices-title" ref={choices} tabIndex={-1}>
              选择要预览的报告
            </h4>
            <ul>
              {candidates.map((report) => (
                <li key={report.id}>
                  <a href={`/preview/${report.id}`}>
                    <strong>
                      {report.start} 至 {report.end}
                    </strong>
                    <span>
                      {report.published
                        ? "当前已发布"
                        : report.was_published
                          ? "历史版本"
                          : "待审阅"}
                      {" · "}
                      {new Date(report.created_at).toLocaleString("zh-CN", {
                        timeZone: "Asia/Shanghai",
                        hour12: false,
                      })}
                      {report.model && ` · ${report.model}`}
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          </section>
        ) : (
          <p className="notice" role="status">
            没有匹配的报告。可调整周期，或从「报告管理」查看全部版本。
          </p>
        ))}
      {!previous && hasSnapshot && (
        <div className="agent-suggestions">
          <span>查填报</span>
          {Object.entries(periods).map(([id, label]) => (
            <button
              type="button"
              disabled={waiting}
              key={id}
              onClick={() => interpret("", id as keyof typeof periods)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
