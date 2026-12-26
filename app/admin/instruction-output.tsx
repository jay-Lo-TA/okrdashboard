import { useRef, useState } from "react";
import type { Rules } from "../../lib/instruction-rules";

export const moduleLabels = {
  meeting: { risks: "风险预警", resources: "资源需求", changes: "变更信号" },
  signals: {
    delay: "延期",
    resources: "资源需求",
    conflict: "冲突",
    risk: "风险",
  },
};

export function ruleGroups({ meeting, signals }: Rules) {
  return [
    {
      group: "meeting",
      title: "例会前重点",
      rows: Object.entries(moduleLabels.meeting).map(
        ([key, name]) =>
          [key, name, meeting[key as keyof typeof meeting]] as const,
      ),
    },
    {
      group: "signals",
      title: "逐 KR 信号",
      rows: Object.entries(moduleLabels.signals).map(
        ([key, name]) =>
          [key, name, signals[key as keyof typeof signals]] as const,
      ),
    },
  ] as const;
}

export function InstructionOutput({
  rules,
  onChange,
  preview,
  onValidate,
  onReset,
  disabled,
}: {
  rules: Rules;
  onChange: (rules: Rules) => void;
  preview: string;
  onValidate: () => Promise<void>;
  onReset: () => void;
  disabled: boolean;
}) {
  const schema = useRef<HTMLTextAreaElement>(null);
  const [copyStatus, setCopyStatus] = useState("");
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState({ text: "", error: false });
  async function validate() {
    setChecking(true);
    try {
      await onValidate();
      setResult({ text: "配置校验通过", error: false });
    } catch (e) {
      setResult({
        text: e instanceof Error ? e.message : "校验失败，请重试",
        error: true,
      });
    } finally {
      setChecking(false);
    }
  }
  return (
    <div className="instruction-output">
      <div className="instruction-actions">
        <p>
          未填报由程序按日志统计，固定展示。其余栏目可调整输出上限和分析要求。
        </p>
        <button
          type="button"
          className="secondary"
          disabled={disabled || checking}
          onClick={() => {
            setResult({ text: "", error: false });
            setCopyStatus("");
            onReset();
          }}
        >
          恢复默认输出配置
        </button>
      </div>
      {ruleGroups(rules).map(({ group, title, rows }) => (
        <fieldset key={group} disabled={disabled || checking}>
          <legend>{title}</legend>
          {rows.map(([key, name, rule]) => {
            const label =
              group === "signals" && key === "resources"
                ? "逐 KR 资源需求"
                : name;
            function update(values: Partial<typeof rule>) {
              setResult({ text: "", error: false });
              setCopyStatus("");
              onChange({
                ...rules,
                [group]: { ...rules[group], [key]: { ...rule, ...values } },
              });
            }
            const lengthLabel =
              group === "meeting" ? "每条字数上限" : "字数上限";
            return (
              <div key={key} className="instruction-rule">
                <strong>{name}</strong>
                {"maxItems" in rule && (
                  <label className="field">
                    条数上限
                    <input
                      type="number"
                      min={1}
                      max={40}
                      required
                      aria-label={label + "条数上限"}
                      value={rule.maxItems || ""}
                      onChange={(e) =>
                        update({ maxItems: Number(e.target.value) })
                      }
                    />
                  </label>
                )}
                <label className="field">
                  {lengthLabel}
                  <input
                    type="number"
                    min={3}
                    max={2000}
                    required
                    aria-label={label + lengthLabel}
                    value={rule.maxLength || ""}
                    onChange={(e) =>
                      update({ maxLength: Number(e.target.value) })
                    }
                  />
                </label>
                <label className="field">
                  分析要求
                  <textarea
                    rows={2}
                    required
                    maxLength={2000}
                    aria-label={label + "分析要求"}
                    value={rule.description}
                    onChange={(e) => update({ description: e.target.value })}
                  />
                </label>
              </div>
            );
          })}
        </fieldset>
      ))}
      <div className="instruction-actions">
        <button
          type="button"
          className="secondary"
          disabled={disabled || checking || !preview}
          onClick={validate}
        >
          {checking ? "正在校验…" : "校验配置"}
        </button>
        {result.text && (
          <span
            className={result.error ? "error notice" : ""}
            role={result.error ? "alert" : "status"}
          >
            {result.text}
          </span>
        )}
      </div>
      <details className="output-schema-editor">
        <summary>JSON Schema（只读）</summary>
        <label className="field">
          AI 输出 JSON Schema
          <textarea
            ref={schema}
            readOnly
            spellCheck={false}
            value={preview}
            placeholder="请先修正输出配置。"
          />
        </label>
        <div className="instruction-actions">
          <button
            type="button"
            className="secondary"
            disabled={!preview}
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(preview);
                setCopyStatus("已复制");
              } catch {
                schema.current?.select();
                setCopyStatus("已选中 JSON，请手动复制。");
              }
            }}
          >
            复制 JSON
          </button>
          <span role="status">{copyStatus}</span>
        </div>
      </details>
    </div>
  );
}
