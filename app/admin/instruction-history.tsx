import { useState } from "react";
import { rulesFromSchema } from "../../lib/instruction-rules";
import type { InstructionVersion } from "./system-instruction-editor";
import { ruleGroups } from "./instruction-output";

export function versionTime(version: InstructionVersion) {
  return new Date(version.created_at).toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
  });
}

function outputLines({ data }: InstructionVersion) {
  const rules = data.rules ?? rulesFromSchema(data.outputSchema);
  return ruleGroups(rules).flatMap(({ title, rows }) =>
    rows.map(([, name, rule]) => [
      title + " · " + name,
      ("maxItems" in rule ? `最多 ${rule.maxItems} 条，每条` : "") +
        `最多 ${rule.maxLength} 字 · ${rule.description}`,
    ]),
  );
}

function Difference({
  before,
  after,
}: {
  before: InstructionVersion;
  after: InstructionVersion;
}) {
  const left = before.data.systemPrompt.split("\n");
  const right = after.data.systemPrompt.split("\n");
  let start = 0;
  while (start < left.length && left[start] === right[start]) start++;
  while (
    left.length > start &&
    right.length > start &&
    left.at(-1) === right.at(-1)
  ) {
    left.pop();
    right.pop();
  }
  const original = outputLines(before);
  const changed = outputLines(after);
  const outputMatches = changed.every(
    ([, value], i) => value === original[i][1],
  );
  const schemaChanged =
    JSON.stringify(before.data.outputSchema) !==
    JSON.stringify(after.data.outputSchema);
  return (
    <div className="instruction-diff">
      {start === left.length && start === right.length ? (
        <p>系统指令相同</p>
      ) : (
        <>
          <strong>系统指令 · 从第 {start + 1} 行起有变化</strong>
          {left.length > start && (
            <pre>
              <del>
                v{before.version} − {left.slice(start).join("\n")}
              </del>
            </pre>
          )}
          {right.length > start && (
            <pre>
              <ins>
                v{after.version} + {right.slice(start).join("\n")}
              </ins>
            </pre>
          )}
        </>
      )}
      {outputMatches && (
        <p>
          {schemaChanged
            ? "可视化规则相同，原始输出结构有变化。请展开版本详情查看。"
            : "输出配置相同"}
        </p>
      )}
      {changed.map(
        ([name, value], i) =>
          value !== original[i][1] && (
            <div key={name}>
              <strong>{name}</strong>
              <del>
                v{before.version} − {original[i][1]}
              </del>
              <ins>
                v{after.version} + {value}
              </ins>
            </div>
          ),
      )}
    </div>
  );
}

export function InstructionHistory({
  history,
  currentId,
  saving,
  onRestore,
  onCompare,
}: {
  history: InstructionVersion[];
  currentId?: string;
  saving: boolean;
  onRestore: (row: InstructionVersion) => void;
  onCompare: (ids: string[]) => void;
}) {
  const [beforeId, setBeforeId] = useState("");
  const [afterId, setAfterId] = useState("");
  const [selected, setSelected] = useState("");
  const before = history.find((v) => v.id === beforeId) ?? history[1];
  const after = history.find((v) => v.id === afterId) ?? history[0];
  if (!history.length)
    return <p className="panel">暂无历史版本。保存系统指令后可在此查看。</p>;
  return (
    <>
      {before && after && (
        <section className="panel">
          <h3>版本对比</h3>
          <div className="instruction-actions">
            <label className="field">
              基准版本
              <select
                value={before.id}
                onChange={(e) => setBeforeId(e.target.value)}
              >
                {history.map((row) => (
                  <option key={row.id} value={row.id}>
                    v{row.version}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              对比版本
              <select
                value={after.id}
                onChange={(e) => setAfterId(e.target.value)}
              >
                {history.map((row) => (
                  <option key={row.id} value={row.id}>
                    v{row.version}
                  </option>
                ))}
              </select>
            </label>
            <button
              disabled={before.id === after.id}
              onClick={() => onCompare([before.id, after.id])}
            >
              用同一批日志测试两版
            </button>
          </div>
          {before.id === after.id ? (
            <p>请选择两个不同版本。</p>
          ) : (
            <Difference before={before} after={after} />
          )}
        </section>
      )}
      <section className="panel">
        <h3>已保存版本</h3>
        {history.map((row) => (
          <div className="instruction-version" key={row.id}>
            <div className="instruction-actions">
              <strong>
                v{row.version}
                {row.id === currentId && " · 当前"}
              </strong>
              <time className="muted" dateTime={row.created_at}>
                {versionTime(row)}
              </time>
              <p>{row.data.note || "无版本说明"}</p>
              <button
                className="secondary"
                aria-expanded={selected === row.id}
                onClick={() => setSelected(selected === row.id ? "" : row.id)}
              >
                {selected === row.id ? "收起" : "查看"} v{row.version}
              </button>
            </div>
            {selected === row.id && (
              <div>
                <h4>系统指令</h4>
                <pre>{row.data.systemPrompt}</pre>
                <h4>输出配置</h4>
                {outputLines(row).map(([label, value]) => (
                  <p key={label}>
                    <strong>{label}</strong>　{value}
                  </p>
                ))}
                {row.data.outputSchema && (
                  <details className="output-schema-editor">
                    <summary>JSON Schema（只读）</summary>
                    <pre>{JSON.stringify(row.data.outputSchema, null, 2)}</pre>
                  </details>
                )}
                {row.id !== currentId && (
                  <button disabled={saving} onClick={() => onRestore(row)}>
                    恢复为新版本
                  </button>
                )}
              </div>
            )}
          </div>
        ))}
      </section>
    </>
  );
}
