"use client";
import { useEffect, useState } from "react";
import {
  ReportPeriod,
  archiveLabel,
  snapshotLabel,
  type Archive,
} from "./report-details";
import { beijingTime } from "../../public/report-format.js";
import { reportPeriod, fridayPeriod } from "../../lib/schedule-time";
import { focusKeys, focusLabels } from "../../public/meeting-focus.js";
import { moduleLabels } from "./instruction-output";
import type { SystemInstruction } from "../../lib/types";
import type { TrialJob, TrialCall } from "../../lib/trial-types";
import type { InstructionVersion } from "./system-instruction-editor";
import { ModelOptions, SelectField, StatusChecks } from "./fields";
import "./instruction-trial.css";

type Props = {
  api: (path: string, method?: string, body?: unknown) => Promise<any>;
  models: Record<string, any>[];
  snapshots: Record<string, any>[];
  draft:
    | (SystemInstruction & { baseId?: string | null; resetSchema?: boolean })
    | null;
  history: InstructionVersion[];
  compareIds: string[];
};
type Kr = {
  id: string;
  title: string;
  owner: string;
  ownerKey: string;
  status: string;
};
const scopes = {
  kr: "单个 KR",
  owner: "按负责人",
  meeting: "仅例会重点",
  full: "完整报告",
};
const endpoint = "admin/trials";
const errorText = (e: unknown) =>
  e instanceof Error ? e.message : "请求失败，请重试";

export function InstructionTrial({
  api,
  models,
  snapshots,
  draft,
  history,
  compareIds,
}: Props) {
  const [versions, setVersions] = useState(compareIds);
  useEffect(() => setVersions(compareIds), [compareIds]);
  const [snapshotId, setSnapshotId] = useState<string>(snapshots[0]?.id || "");
  const [weekVersionId, setWeekVersionId] = useState("");
  const [modelId, setModelId] = useState<string>(models[0]?.id || "");
  const [period, setPeriod] = useState(() =>
    reportPeriod("currentWeek", new Date()),
  );
  const [selected, setSelected] = useState<string[]>();
  const [scope, setScope] = useState<keyof typeof scopes>("kr");
  const [target, setTarget] = useState("");
  const [krs, setKrs] = useState<Kr[]>();
  const [targetError, setTargetError] = useState("");
  const [reload, setReload] = useState(0);
  const [job, setJob] = useState<TrialJob | null>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const snapshot = snapshots.find((s) => s.id === snapshotId);
  const options: string[] = snapshot?.statuses?.length
    ? snapshot.statuses
    : ["进行中"];
  const weeks: Archive[] = snapshot?.weeks ?? [];
  const week = weeks.find((w) => w.id === weekVersionId);
  const statuses = week
    ? week.statuses === "all"
      ? options
      : week.statuses
    : (selected ?? [options.includes("进行中") ? "进行中" : options[0]]);
  const targeted = scope === "kr" || scope === "owner";

  useEffect(() => {
    if (!snapshotId || !targeted) return;
    let stopped = false;
    setTargetError("");
    setKrs(undefined);
    api(endpoint + "/targets/" + snapshotId)
      .then(({ krs }) => {
        if (!stopped) setKrs(krs);
      })
      .catch((e) => {
        if (!stopped) setTargetError(errorText(e));
      });
    return () => {
      stopped = true;
    };
  }, [api, snapshotId, targeted, reload]);

  const eligible = krs?.filter((kr) => statuses.includes(kr.status)) || [];
  const targets =
    scope === "kr"
      ? eligible.map((kr) => [
          kr.id,
          kr.title + " · " + (kr.owner || "未填写负责人"),
        ])
      : [
          ...new Map(
            eligible.map((kr) => [kr.ownerKey, kr.owner || "未填写负责人"]),
          ),
        ];

  const running = job?.status === "queued" || job?.status === "running";
  useEffect(() => {
    if (job !== undefined && !running) return;
    let stopped = false;
    const timer = setTimeout(
      () => {
        api(endpoint + "/" + (job?.id || "latest"))
          .then((result) => {
            if (stopped) return;
            setJob(result);
            setError("");
          })
          .catch((e) => {
            if (!stopped) setError(errorText(e));
          });
      },
      job ? 1800 : 0,
    );
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [api, job, running]);

  async function request(path: string, method = "GET", body?: unknown) {
    setBusy(true);
    setError("");
    try {
      setJob(await api(path, method, body));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  function validate() {
    if (!snapshot) return "请选择已有快照，暂无快照时请先同步飞书。";
    if (!models.some((m) => m.id === modelId))
      return "请先配置并选择 AI 模型。";
    if (!versions.length && !draft)
      return "请先修正当前编辑的系统指令或输出结构。";
    if (versions.some((id) => !history.some((v) => v.id === id)))
      return "请重新选择已保存的指令版本。";
    if (weekVersionId && !week) return "请重新选择可用的旧版周留档。";
    if (week?.kind === "gap") return "留档证据不足，无法试跑该期。";
    if (!week && (!period.start || !period.end || period.start > period.end))
      return "请检查日期，开始日期不能晚于结束日期。";
    if (!statuses.length) return "请至少选择一种 KR 状态。";
    if (!targeted) return "";
    if (!krs) return targetError || "正在读取快照…";
    if (!targets.length) return "该状态下没有 KR，请调整状态或快照。";
    if (!targets.some(([id]) => id === target))
      return scope === "kr" ? "请选择一个 KR。" : "请选择负责人。";
  }
  const issue = validate();
  const disabled = busy || running || job === undefined || !!issue;
  return (
    <section className="trial" aria-label="指令测试">
      <form
        className="panel"
        aria-label="测试设置"
        onSubmit={(e) => {
          e.preventDefault();
          if (disabled) return;
          void request(endpoint, "POST", {
            snapshotId,
            modelId,
            ...(week ? { weekVersionId } : { ...period, statuses }),
            scope,
            ...(targeted ? { target } : {}),
            ...(versions.length ? { versionIds: versions } : { draft }),
          });
        }}
      >
        <h3>测试设置</h3>
        <p>
          测试会将所选范围的 OKR
          和日志发送给所选模型，可能产生费用。测试记录仅本人可见，不创建指令版本或正式报告。
        </p>
        <div className="trial-fields">
          <SelectField
            label="测试指令"
            value={versions[0] || ""}
            onChange={(id) => setVersions(id ? [id] : [])}
          >
            <option value="">当前编辑内容（含未保存修改）</option>
            {history.map((v) => (
              <option key={v.id} value={v.id}>
                v{v.version}
              </option>
            ))}
          </SelectField>
          {versions.length > 0 && (
            <SelectField
              label="对比版本"
              value={versions[1] || ""}
              onChange={(id) =>
                setVersions(id ? [versions[0], id] : [versions[0]])
              }
            >
              <option value="">不对比</option>
              {history
                .filter((v) => v.id !== versions[0])
                .map((v) => (
                  <option key={v.id} value={v.id}>
                    v{v.version}
                  </option>
                ))}
            </SelectField>
          )}
          <SelectField
            label="输入快照"
            required
            value={snapshotId}
            onChange={(id) => {
              setSnapshotId(id);
              setWeekVersionId("");
              setSelected(undefined);
              setTarget("");
            }}
          >
            <option value="">请选择</option>
            {snapshots.map((s) => (
              <option key={s.id} value={s.id}>
                {snapshotLabel(s)} ·{" "}
                {beijingTime(s.metadata?.extractedAt || s.created_at, "second")}{" "}
                · {s.id.slice(0, 8)}
              </option>
            ))}
          </SelectField>
          <SelectField
            label="模型连接"
            required
            value={modelId}
            onChange={setModelId}
          >
            <ModelOptions
              models={models.map(({ id, name, version }) => ({
                id,
                name,
                version,
              }))}
            />
          </SelectField>
          <SelectField
            label="统计口径"
            value={weekVersionId}
            onChange={(id) => {
              setWeekVersionId(id);
              setTarget("");
            }}
          >
            <option value="">按日试算（含首尾日期）</option>
            {weeks.map((w) => (
              <option key={w.id} value={w.id}>
                {archiveLabel(w)}
              </option>
            ))}
          </SelectField>
          {!week && (
            <>
              <label className="field">
                开始日期（上海时区）
                <input
                  type="date"
                  required
                  value={period.start}
                  onChange={(e) =>
                    setPeriod({ ...period, start: e.target.value })
                  }
                />
              </label>
              <label className="field">
                结束日期（含）
                <input
                  type="date"
                  required
                  value={period.end}
                  onChange={(e) =>
                    setPeriod({ ...period, end: e.target.value })
                  }
                />
              </label>
            </>
          )}
        </div>
        {week ? (
          <p>
            旧版周留档 ·{" "}
            <ReportPeriod
              run={{ ...fridayPeriod(week.cutoffDate), weekVersionId }}
            />{" "}
            · 固定状态 {statuses.map((s) => s || "未填写状态").join("、")}
          </p>
        ) : (
          <fieldset>
            <legend>KR 状态</legend>
            <StatusChecks
              options={options}
              selected={statuses}
              onChange={(next) => {
                setSelected(next);
                setTarget("");
              }}
            />
          </fieldset>
        )}
        <div className="trial-fields">
          <SelectField
            label="测试范围"
            value={scope}
            onChange={(value) => {
              setScope(value as keyof typeof scopes);
              setTarget("");
            }}
          >
            {Object.entries(scopes).map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </SelectField>
          {targeted && (
            <SelectField
              label={scope === "kr" ? "关键结果（KR）" : "负责人"}
              required
              value={target}
              onChange={setTarget}
            >
              <option value="">请选择</option>
              {targets.map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </SelectField>
          )}
        </div>
        <div className="trial-actions">
          <button disabled={disabled}>
            {versions.length === 2 ? "运行两版对比" : "开始测试"}
          </button>
          <span className="muted">
            {issue ||
              (versions.length === 2
                ? "两版使用相同的快照、模型、日期和筛选条件。"
                : "")}
          </span>
          {targeted && targetError && (
            <button
              type="button"
              className="secondary"
              onClick={() => setReload(reload + 1)}
            >
              重新读取快照
            </button>
          )}
        </div>
      </form>
      {error && (
        <div className="notice error" role="alert">
          {error}
          <button
            className="secondary"
            disabled={busy}
            onClick={() => request(endpoint + "/" + (job?.id || "latest"))}
          >
            刷新测试状态
          </button>
        </div>
      )}
      {job && (
        <TrialResults
          job={job}
          busy={busy}
          retry={() => request(endpoint + "/" + job.id + "/retry", "POST")}
        />
      )}
    </section>
  );
}

const phases: Record<string, string> = {
  krAnalysis: "KR 分析",
  meetingFocus: "例会重点",
  focusRepair: "例会重点修正",
};
function CallDetails({ call, index }: { call: TrialCall; index: number }) {
  const { usage } = call;
  return (
    <div className="trial-call">
      <strong>
        {index + 1} · {phases[call.phase] || call.phase}
      </strong>
      <span className="muted">
        耗时 {call.durationMs} ms · Token 合计 {usage?.total_tokens ?? "—"}
        （输入 {usage?.prompt_tokens ?? "—"} / 输出{" "}
        {usage?.completion_tokens ?? "—"}）
      </span>
      {call.error ? (
        <p className="error notice">{call.error}</p>
      ) : (
        <span>校验通过</span>
      )}
      <details>
        <summary>请求参数</summary>
        <pre>{JSON.stringify(call.request, null, 2) ?? "—"}</pre>
      </details>
      <details>
        <summary>原始 JSON</summary>
        <pre>{call.raw || "—"}</pre>
      </details>
    </div>
  );
}

function Analysis({ results }: { results: TrialJob["results"] }) {
  const base = results.find((r) => r.report)?.report;
  if (!base) return null;
  const comparing = results.length > 1;
  const analyses = results.map(
    ({ report }) =>
      new Map(report?.entries.map(({ node, analysis }) => [node.id, analysis])),
  );
  return (
    <>
      <h3 className="trial-heading">
        {comparing ? "分析结果对比" : "分析结果"}
      </h3>
      {focusKeys.map((key) => (
        <div className="trial-focus" key={key}>
          <strong>{focusLabels[key]}</strong>
          <div className="trial-columns">
            {results.map(({ label, report }, index) => {
              const items = report?.meetingFocus?.[key];
              return (
                <div key={index}>
                  {comparing && <b>{label}</b>}
                  {items?.length ? (
                    <ul>
                      {items.map((item, i) => (
                        <li key={i}>{item.text}</li>
                      ))}
                    </ul>
                  ) : (
                    "—"
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ))}
      {base.entries
        .filter((row) => row.analysis)
        .map(({ node }) => (
          <div className="trial-kr" key={node.id}>
            <strong>
              {node.title} · {node.owner || "未填写负责人"}
            </strong>
            <div className="trial-columns">
              {results.map(({ label }, index) => {
                const analysis = analyses[index].get(node.id);
                return (
                  <div key={index}>
                    {comparing && <b>{label}</b>}
                    {analysis ? (
                      <>
                        <span>{analysis.summary}</span>
                        {Object.entries(moduleLabels.signals).map(
                          ([key, label]) => (
                            <div key={key}>
                              <span className="muted">{label}</span>　
                              {
                                analysis.signals[
                                  key as keyof typeof analysis.signals
                                ]
                              }
                            </div>
                          ),
                        )}
                      </>
                    ) : (
                      "—"
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ))}
    </>
  );
}

const states = {
  queued: "排队中",
  running: "运行中",
  succeeded: "测试完成",
  failed: "测试失败",
  interrupted: "测试中断",
};
function TrialResults({
  job,
  busy,
  retry,
}: {
  job: TrialJob;
  busy: boolean;
  retry: () => void;
}) {
  const { input, status, results } = job;
  const stopped = status === "failed" || status === "interrupted";
  return (
    <section className="panel" aria-label="最近测试" key={job.id}>
      <div className="trial-actions" role="status">
        <strong>最近测试</strong>
        <span className={"badge " + status}>{states[status]}</span>
        {job.stage !== states[status] && job.stage}
        {stopped && (
          <button disabled={busy} onClick={retry}>
            继续测试
          </button>
        )}
      </div>
      <p className="trial-meta">
        {new Date(job.created_at).toLocaleString("zh-CN", {
          timeZone: "Asia/Shanghai",
        })}{" "}
        · {scopes[input.scope]} ·{" "}
        {input.weekVersionId
          ? (input.weekKind === "correction" ? "漏采更正" : "旧版周留档") +
            " " +
            input.weekVersionId.slice(0, 8)
          : "按日试算"}{" "}
        · <ReportPeriod run={input} /> ·{" "}
        {input.statuses.map((s) => s || "未填写状态").join("、")} ·{" "}
        {snapshotLabel(input)} {input.snapshotId.slice(0, 8)}{" "}
        {input.extracted &&
          " · " + beijingTime(input.extracted, "second") + "（北京时间）"}
      </p>
      {job.error && <p className="error notice">{job.error}</p>}
      <div className="trial-columns">
        {results.map(({ label, calls, error, report }, index) => (
          <div key={index}>
            <div className="trial-actions">
              <strong>{label}</strong>
              {report && (
                <a
                  href={`/api/admin/trials/${job.id}/preview/${index}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  查看最终展示效果
                </a>
              )}
            </div>
            {error && error !== job.error && (
              <p className="error notice">{error}</p>
            )}
            {calls.map((call, i) => (
              <CallDetails key={i} index={i} call={call} />
            ))}
          </div>
        ))}
      </div>
      <Analysis results={results} />
    </section>
  );
}
