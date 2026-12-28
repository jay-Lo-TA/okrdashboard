import { useState, type MouseEventHandler, type ReactNode } from "react";
import type { RiskDisplay } from "../lib/agent-risk";
import { beijingTime } from "../public/report-format.js";

function Draft({ text }: { text: string }) {
  const [label, setLabel] = useState("复制文案");
  async function copy(button: HTMLButtonElement) {
    try {
      if (navigator.clipboard) await navigator.clipboard.writeText(text);
      else {
        // Local HTTP deployments may only support selection-based copying.
        const selection = window.getSelection();
        selection?.selectAllChildren(button.previousElementSibling!);
        if (!selection || !document.execCommand("copy")) throw new Error();
        selection.removeAllRanges();
      }
      setLabel("已复制");
    } catch {
      setLabel("请手动复制");
    }
  }
  return (
    <div className="risk-draft">
      <span>{text}</span>
      <button
        onClick={(event) => void copy(event.currentTarget)}
        aria-live="polite"
      >
        {label}
      </button>
    </div>
  );
}

export function RiskSteps({
  agent,
  pending,
}: {
  agent: RiskDisplay;
  pending: boolean;
}) {
  const { depth, summary, steps } = agent;
  const label = depth === "quick" ? "快查" : "深度分析";
  const list = (
    <ol>
      {steps.map((step) => (
        <li key={step.index} data-status={step.status}>
          {step.status === "started" && !pending
            ? step.summary.replace(/中$/, "") + "未完成"
            : step.summary}
        </li>
      ))}
    </ol>
  );
  if (pending)
    return (
      <div className="risk-steps">
        {label}
        {list}
      </div>
    );
  return (
    <details className="risk-steps">
      <summary>
        {label} · {steps.length} 个步骤
        {steps.some((step) => step.status === "failed") && " · 有步骤失败"}
      </summary>
      {summary}
      {list}
    </details>
  );
}

export function RiskAnswer({
  agent,
  content,
  children,
  rememberReading,
}: {
  agent: RiskDisplay;
  content: string;
  children: ReactNode;
  rememberReading: MouseEventHandler<HTMLAnchorElement>;
}) {
  const { drafts, previews } = agent;
  // Remove only the exact compatibility copy, never split on a quoted log.
  const draftTitle = "跟进文案 · 未发送";
  const text = drafts.length
    ? content.replace(
        ["", draftTitle, ...drafts.map((d) => d.text)].join("\n"),
        "",
      )
    : content;
  const boundary = "\n初步预警 · 本周未发布，";
  const at = text.indexOf(boundary);
  const published = at < 0 ? text : text.slice(0, at);
  const lines = published.split("\n");
  return (
    <>
      {published.startsWith("已发布周报 · ") ? (
        <section className="risk-published" aria-label="已发布周报">
          <h3>{lines[0]}</h3>
          {lines.slice(1).map((line, i) => {
            if (line.includes(" · 判断 "))
              return (
                <div key={i} className="risk-finding">
                  {line}
                </div>
              );
            if (line.startsWith("事实 ") || line.startsWith("当前关系图"))
              return <small key={i}>{line}</small>;
            const version = line.match(
              /^\d{4}-.*，版本 ([\da-f-]{36})，发布于 /,
            )?.[1];
            return version ? (
              <small key={i} title={version}>
                {line.replace(version, version.slice(0, 8))}
              </small>
            ) : (
              <div key={i}>{line}</div>
            );
          })}
          {children}
        </section>
      ) : (
        <>
          {published}
          {children}
        </>
      )}
      {at >= 0 && (
        <section className="risk-warning" aria-label="初步预警">
          <h3>初步预警 · 本周未发布</h3>
          {text.slice(at + boundary.length)}
          {previews.map((p) => (
            <a
              key={JSON.stringify([p.reportId, p.krId, p.logId])}
              href={
                "/preview/" +
                encodeURIComponent(p.reportId) +
                (previews.some((other) => other !== p && other.krId === p.krId)
                  ? "?logId=" + encodeURIComponent(p.logId)
                  : "") +
                "#report-kr-" +
                encodeURIComponent(p.krId)
              }
              onClick={rememberReading}
            >
              预览原文 · {p.title} · 业务时间{" "}
              {beijingTime(p.businessMs, "second")} · 同步于{" "}
              {beijingTime(p.syncedAt, "second")}（北京时间）
            </a>
          ))}
        </section>
      )}
      {!!drafts.length && (
        <section className="risk-drafts" aria-label="跟进文案">
          <h3>{draftTitle}</h3>
          {drafts.map((d) => (
            <Draft key={d.krId} text={d.text} />
          ))}
        </section>
      )}
    </>
  );
}
