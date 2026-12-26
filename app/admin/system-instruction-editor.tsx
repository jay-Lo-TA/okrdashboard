"use client";
import { useEffect, useState } from "react";
import {
  defaultRules,
  rulesFromSchema,
  rulesSchema,
  schemaFromRules,
} from "../../lib/instruction-rules";
import type { SystemInstruction } from "../../lib/types";
import { InstructionHistory, versionTime } from "./instruction-history";
import { InstructionOutput } from "./instruction-output";
import { InstructionTrial } from "./instruction-trial";
import "./instruction-editor.css";

export type InstructionVersion = {
  id: string;
  version: number;
  created_at: string;
  data: SystemInstruction;
};
type SaveInput = SystemInstruction & {
  baseId?: string | null;
  resetSchema?: boolean;
  restoreId?: string;
};
type Props = {
  current: InstructionVersion | null | undefined;
  initial: SystemInstruction | null;
  onSave: (value: SaveInput) => Promise<InstructionVersion>;
  onReload: () => void;
  api: (path: string, method?: string, body?: unknown) => Promise<any>;
  snapshots: Record<string, any>[];
  models: Record<string, any>[];
};
const tabs = ["系统指令", "输出配置", "测试运行", "历史版本"];
const endpoint = "admin/system-instruction";
function editorValues(data: SystemInstruction) {
  return {
    systemPrompt: data.systemPrompt,
    rules: data.rules ?? rulesFromSchema(data.outputSchema),
    note: "",
    resetSchema: false,
  };
}

export function SystemInstructionEditor(props: Props) {
  const { current, initial, onReload } = props;
  return (
    <section className="system-instruction-editor">
      <h2>系统指令</h2>
      {!initial || current === undefined ? (
        <div className="panel">
          <p>系统指令尚未加载。读取失败时可重试。</p>
          <button className="secondary" onClick={onReload}>
            重新加载系统指令
          </button>
        </div>
      ) : (
        <Editor {...props} initial={initial} current={current} />
      )}
    </section>
  );
}

function Editor({
  current,
  initial,
  onSave,
  api,
  models,
  snapshots,
}: Props & { current: InstructionVersion | null; initial: SystemInstruction }) {
  const [base, setBase] = useState(current);
  const [draft, setDraft] = useState(() =>
    editorValues(current?.data ?? initial),
  );
  const [tab, setTab] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [history, setHistory] = useState<InstructionVersion[]>();
  const [historyError, setHistoryError] = useState("");
  const [compareIds, setCompareIds] = useState<string[]>();
  const dirty =
    JSON.stringify(draft) !==
    JSON.stringify(editorValues(base?.data ?? initial));
  const needsHistory = tab >= 2 && !history && !historyError;
  useEffect(() => {
    if (!needsHistory) return;
    let active = true;
    api(endpoint + "/history")
      .then((rows) => {
        if (active) setHistory(rows);
      })
      .catch((e) => {
        if (active)
          setHistoryError(e instanceof Error ? e.message : "历史版本读取失败");
      });
    return () => {
      active = false;
    };
  }, [api, needsHistory]);
  useEffect(() => {
    if (!dirty) return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  const parsed = rulesSchema.safeParse(draft.rules);
  const valid =
    parsed.success &&
    !!draft.systemPrompt.trim() &&
    draft.systemPrompt.length <= 30000;
  const input = { ...draft, baseId: base?.id ?? null };
  const disabled = saving || !valid || (!dirty && !!base?.data.outputSchema);
  function open(index: number) {
    setTab(index);
    if (index === 2 && !compareIds) setCompareIds([]);
  }
  async function save(value: SaveInput) {
    setSaving(true);
    setError("");
    try {
      const saved = await onSave(value);
      setBase(saved);
      setDraft(editorValues(saved.data));
      setHistory(undefined);
      setHistoryError("");
      if (value.restoreId) setTab(0);
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存失败，请重试");
    } finally {
      setSaving(false);
    }
  }
  function restore(row: InstructionVersion) {
    if (
      window.confirm(
        "将 v" +
          row.version +
          " 恢复为新版本，历史记录将保留。" +
          (dirty ? "当前未保存的修改会丢失。" : "") +
          "确认恢复？",
      )
    )
      void save({
        ...row.data,
        restoreId: row.id,
        baseId: base?.id ?? null,
        note: "恢复自 v" + row.version,
      });
  }
  const historyNotice = historyError ? (
    <div className="error notice" role="alert">
      {historyError}{" "}
      <button className="secondary" onClick={() => setHistoryError("")}>
        重新加载历史版本
      </button>
    </div>
  ) : (
    needsHistory && <p role="status">正在加载历史版本…</p>
  );
  return (
    <>
      <div
        className="instruction-tabs"
        role="tablist"
        aria-label="系统指令管理"
      >
        {tabs.map((name, i) => (
          <button
            key={name}
            type="button"
            role="tab"
            id={"instruction-tab-" + i}
            aria-controls="instruction-panel"
            aria-selected={i === tab}
            tabIndex={i === tab ? 0 : -1}
            disabled={saving}
            onClick={() => open(i)}
            onKeyDown={(e) => {
              const next = {
                ArrowRight: (i + 1) % tabs.length,
                ArrowLeft: (i + tabs.length - 1) % tabs.length,
                Home: 0,
                End: tabs.length - 1,
              }[e.key];
              if (next === undefined) return;
              e.preventDefault();
              open(next);
              document.getElementById("instruction-tab-" + next)?.focus();
            }}
          >
            {name}
          </button>
        ))}
      </div>
      <div
        id="instruction-panel"
        role="tabpanel"
        aria-labelledby={"instruction-tab-" + tab}
      >
        {tab < 2 && (
          <form
            className="panel"
            aria-label="系统指令编辑器"
            onSubmit={(e) => {
              e.preventDefault();
              if (!disabled) void save(input);
            }}
          >
            {tab === 0 ? (
              <>
                <div className="instruction-actions">
                  <label htmlFor="instruction-prompt">
                    <strong>进度日志生成系统指令</strong>
                  </label>
                  <span className="system-instruction-count muted">
                    {draft.systemPrompt.length.toLocaleString()} / 30,000
                  </span>
                  <button
                    type="button"
                    className="secondary"
                    disabled={
                      saving || draft.systemPrompt === initial.systemPrompt
                    }
                    onClick={() => {
                      if (
                        draft.systemPrompt === base?.data.systemPrompt ||
                        window.confirm(
                          "将用默认指令替换当前未保存的指令，确认恢复？",
                        )
                      )
                        setDraft({
                          ...draft,
                          systemPrompt: initial.systemPrompt,
                        });
                    }}
                  >
                    恢复默认指令
                  </button>
                </div>
                <div className="field">
                  <textarea
                    id="instruction-prompt"
                    required
                    maxLength={30000}
                    spellCheck={false}
                    disabled={saving}
                    value={draft.systemPrompt}
                    onChange={(e) =>
                      setDraft({ ...draft, systemPrompt: e.target.value })
                    }
                    aria-describedby="system-instruction-note"
                  />
                </div>
              </>
            ) : (
              <InstructionOutput
                rules={draft.rules}
                disabled={saving}
                onChange={(rules) => setDraft({ ...draft, rules })}
                preview={
                  parsed.success
                    ? JSON.stringify(
                        schemaFromRules(
                          parsed.data,
                          draft.resetSchema
                            ? undefined
                            : base?.data.outputSchema,
                        ),
                        null,
                        2,
                      )
                    : ""
                }
                onValidate={async () => {
                  await api(endpoint + "/validate", "POST", input);
                }}
                onReset={() => {
                  if (
                    window.confirm(
                      "将恢复所有默认输出规则和结构。保存后生效，确认恢复？",
                    )
                  )
                    setDraft({
                      ...draft,
                      rules: defaultRules,
                      resetSchema: true,
                    });
                }}
              />
            )}
            {!valid && (
              <p className="error notice" role="alert">
                {!parsed.success
                  ? "请检查输出配置。条数须为 1 至 40 的整数，字数须为 3 至 2,000 的整数，分析要求必填且最多 2,000 字。"
                  : "请填写系统指令，最多 30,000 字。"}
              </p>
            )}
            <label className="field">
              版本说明
              <input
                disabled={saving}
                value={draft.note}
                maxLength={300}
                placeholder="选填，简述本次修改"
                onChange={(e) => setDraft({ ...draft, note: e.target.value })}
              />
            </label>
            <div className="system-instruction-footer">
              <button disabled={disabled}>
                {saving ? "正在保存…" : "保存系统指令"}
              </button>
              <span role="status">
                {saving
                  ? "正在保存"
                  : dirty
                    ? "有未保存修改"
                    : base
                      ? "已保存 v" + base.version + " · " + versionTime(base)
                      : "已填入初版指令，保存后用于报告生成"}
              </span>
            </div>
            <p id="system-instruction-note" className="system-instruction-note">
              系统指令和输出配置一起保存为新版本，仅用于后续生成的报告。历史报告保留原版本。
            </p>
          </form>
        )}
        {tab >= 2 && historyNotice}
        {compareIds && (
          <div hidden={tab !== 2}>
            <InstructionTrial
              api={api}
              models={models}
              snapshots={snapshots}
              draft={valid ? input : null}
              history={history ?? []}
              compareIds={compareIds}
            />
          </div>
        )}
        {history && (
          <div hidden={tab !== 3}>
            <InstructionHistory
              history={history}
              currentId={base?.id}
              saving={saving}
              onRestore={restore}
              onCompare={(ids) => {
                setCompareIds(ids);
                setTab(2);
              }}
            />
          </div>
        )}
        {error && (
          <p className="error notice" role="alert">
            {error}。当前修改已保留，可重试保存。
          </p>
        )}
      </div>
    </>
  );
}
