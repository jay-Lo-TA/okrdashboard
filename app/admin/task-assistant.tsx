import { sessionFetch } from "../../public/session.js";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type FormEvent,
} from "react";
import type {
  AssistantResult,
  TaskSuggestion,
  progressWeeks,
} from "../../lib/workbench-assistant";
import { minute } from "./week-display";
import { Icon } from "./icons";
import {
  ReportPeriod,
  archiveLabel,
  snapshotLabel,
  type AdminSnapshot,
} from "./report-details";
import { beijingTime, reviewLabels } from "../../public/report-format.js";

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
const weekLabels = {
  currentWeek: "本统计周 · 进行中",
  previousWeek: "上个统计周 · 已结束",
};
type WeekKey = keyof typeof weekLabels;
type ProgressWeeks = Awaited<ReturnType<typeof progressWeeks>>;

function WeekHint({ week }: { week: WeekKey }) {
  const [visible, setVisible] = useState(false);
  const [hint, setHint] = useState<ProgressWeeks["currentWeek"] | string>("");
  useEffect(() => {
    const controller = new AbortController();
    const delay = window.setTimeout(() => setVisible(true), 1000);
    let refresh: number;
    async function load() {
      try {
        const response = await sessionFetch(
          "/api/admin/instructions/progress-weeks",
          {
            signal: controller.signal,
          },
        );
        const data = await response.json();
        if (controller.signal.aborted) return;
        if (!response.ok) return setHint(data.error || "暂时无法读取统计周");
        const weeks: ProgressWeeks = data;
        setHint(weeks[week] ?? "没有上一统计周");
        refresh = window.setTimeout(
          () => {
            setHint("");
            void load();
          },
          Date.parse(weeks.currentWeek.end) - weeks.now,
        );
      } catch {
        if (!controller.signal.aborted) setHint("暂时无法读取统计周");
      }
    }
    void load();
    return () => {
      controller.abort();
      window.clearTimeout(delay);
      window.clearTimeout(refresh);
    };
  }, [week]);
  return visible ? (
    <div role="tooltip" id="progress-week-hint">
      {typeof hint === "string" ? (
        hint || "正在读取统计周…"
      ) : (
        <>
          <strong>{weekLabels[week]}</strong>
          <div>
            {minute(hint.start)} 至 {minute(hint.end)}
          </div>
          北京时间，截止时刻归入下一统计周。
        </>
      )}
    </div>
  ) : null;
}

export function TaskAssistant({
  models,
  modelId,
  setConnection,
  active,
  apply,
  showInbox,
  snapshots,
}: {
  models: { id: string; name: string; version: number }[];
  modelId?: string;
  setConnection: (id: string) => void;
  active: boolean;
  snapshots: AdminSnapshot[];
  apply: (
    plan: TaskSuggestion,
    button: HTMLButtonElement | null,
    instruction: string,
  ) => string | undefined;
  showInbox: (filter: InboxFilter) => void;
}) {
  const [hovered, setHovered] = useState<WeekKey | null>(null);
  const [weekVersionId, setWeekVersionId] = useState("");
  const weeks = snapshots.flatMap((s) => s.weeks ?? []);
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
  async function interpret(
    reply: string,
    period?: keyof typeof periods | "archive",
    refreshing = false,
  ) {
    const line = reply.trim();
    if (!active || request.current || (!period && (!line || !modelId))) return;
    const controller = new AbortController();
    request.current = controller;
    setWaiting(true);
    setError("");
    try {
      if (!refreshing) setResult(null);
      const body =
        period === "archive"
          ? { weekVersionId }
          : period
            ? period === "last7days"
              ? { period }
              : { progressWeek: period }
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
      if (!controller.signal.aborted) {
        setResult(null);
        setError(
          e instanceof Error && !(e instanceof TypeError)
            ? e.message
            : "连接中断，请重试或使用快捷操作。",
        );
      }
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
        period: {
          start: data.start,
          end: data.end,
          progressWeek: data.progressWeek,
        },
        statuses: data.statuses,
      },
      button,
      "按查询结果生成草稿",
    );
    setError(problem || "");
  }
  const candidates = result?.kind === "preview" ? result.candidates : null;
  const coverage = result?.kind === "coverage" ? result.data : null;
  const refreshWeek = useEffectEvent((week: WeekKey) => {
    if (active) void interpret("", week, true);
    else setResult(null);
  });
  useEffect(() => {
    const week = coverage?.progressWeek;
    if (!week || coverage.refreshInMs === undefined) return;
    const timer = window.setTimeout(
      () => refreshWeek(week),
      coverage.refreshInMs,
    );
    return () => window.clearTimeout(timer);
  }, [coverage]);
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
              {coverage.progressWeek
                ? weekLabels[coverage.progressWeek]
                : coverage.weekVersionId
                  ? "旧版周留档"
                  : "按日试算（含首尾日期）"}{" "}
              · <ReportPeriod run={coverage} />
            </h4>
            <button disabled={waiting} className="agent-reset" onClick={reset}>
              关闭结果
            </button>
          </div>
          <p>
            {snapshotLabel(coverage)} {coverage.snapshotId.slice(0, 8)} ·{" "}
            {beijingTime(coverage.extracted, "second")}（北京时间）
            {coverage.weekVersionId && (
              <>
                {" "}
                · {coverage.weekKind === "correction"
                  ? "漏采更正"
                  : "周版本"}{" "}
                {coverage.weekVersionId.slice(0, 8)}
              </>
            )}{" "}
            · {coverage.statuses.map((s) => s || "未填写状态").join("、")}
          </p>
          {!coverage.weekVersionId &&
            coverage.extracted &&
            new Date(coverage.extracted).getTime() <
              Date.parse(
                coverage.progressWeek
                  ? coverage.start
                  : coverage.start + "T00:00:00+08:00",
              ) && (
              <p className="coverage-warning">
                快照早于查询周期。请先同步飞书，再核对缺报情况。
              </p>
            )}
          <strong role="status">
            {coverage.stats.total
              ? `已填 ${coverage.stats.filled} / ${coverage.stats.total} 条 KR · 填写率 ${coverage.weekVersionId ? coverage.stats.rate?.toFixed(1) : coverage.stats.rate}% · ${coverage.stats.logCount} 条独立日志`
              : "无应填 · 这份快照没有符合条件的 KR"}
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
          {coverage.weekVersionId &&
            (coverage.reports.length ? (
              <ul>
                {coverage.reports.map((r) => (
                  <li key={r.id}>
                    <a href={"/preview/" + r.id}>
                      {reviewLabels[r.review_status]} · 打开复核页面 ·{" "}
                      {r.id.slice(0, 8)}
                    </a>
                  </li>
                ))}
              </ul>
            ) : (
              <p>本周版本暂无对应报告。可在「同步记录」核对出稿进度。</p>
            ))}
          {!coverage.weekVersionId && coverage.stats.total > 0 && (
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
                      <ReportPeriod run={report} />
                    </strong>
                    <span>
                      {report.review_status
                        ? reviewLabels[report.review_status]
                        : report.published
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
      {!previous && snapshots.length > 0 && (
        <>
          <div className="agent-suggestions progress-query">
            <span>进度查询</span>
            {(["currentWeek", "previousWeek"] as const).map((id) => (
              <button
                type="button"
                disabled={waiting}
                key={id}
                aria-describedby={
                  hovered === id ? "progress-week-hint" : undefined
                }
                onMouseEnter={() => setHovered(id)}
                onMouseLeave={() => setHovered(null)}
                onClick={() => {
                  setHovered(null);
                  void interpret("", id);
                }}
              >
                {periods[id]}
              </button>
            ))}
            <button
              type="button"
              disabled={waiting}
              onClick={() => interpret("", "last7days")}
            >
              {periods.last7days}
            </button>
            {active && hovered && <WeekHint key={hovered} week={hovered} />}
          </div>
          {weeks.length > 0 && (
            <div className="agent-suggestions">
              <span>旧版周留档</span>
              <select
                aria-label="旧版周五留档"
                disabled={waiting}
                value={weekVersionId}
                onChange={(e) => {
                  setWeekVersionId(e.target.value);
                  setResult(null);
                  setError("");
                }}
              >
                <option value="">选择截止日与版本</option>
                {weeks.map((w) => (
                  <option key={w.id} value={w.id}>
                    {archiveLabel(w)}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={waiting || !weekVersionId}
                onClick={() => void interpret("", "archive")}
              >
                查留档
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
