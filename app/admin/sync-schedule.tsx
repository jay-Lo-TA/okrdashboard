import { useEffect, useState } from "react";
import { ModelOptions, SelectField } from "./fields";
import type { ReportRow } from "./report-details";
import { reviewLabels } from "../../public/report-format.js";

type Source = { id: string; version: number; name: string };
type Stats = { total: number; filled: number; rate: number | null };
type Draft = {
  week_version_id: string;
  kind: string;
  stats: Stats;
  created_at: string;
  status: string | null;
  stage: string | null;
  error: string | null;
  report_id: string | null;
  model_version: number | null;
  instruction_version: number | null;
};
type Schedule = {
  config_id?: string;
  source_key?: string;
  name?: string;
  version?: number;
  next_run_at: string | null;
  reportSettings?: {
    modelId: string;
    modelName: string;
    modelVersion: number;
    workflowId: string;
    instructionVersion: number;
  };
  runs: {
    id: string;
    job_id: string | null;
    snapshot_id: string | null;
    scheduled_at: string;
    period_start: string | null;
    read_started_at: string | null;
    observed_at: string | null;
    gaps: { reason: string; logId?: string }[] | null;
    stats: Stats | null;
    drafts?: Draft[];
    version: number;
    status: string;
    started_at: string | null;
    finished_at: string | null;
    error: string | null;
    retryable: boolean;
  }[];
};
const status: Record<string, string> = {
  pending: "等待空闲",
  queued: "排队中",
  running: "执行中",
  failed: "失败",
  interrupted: "中断",
  succeeded: "已完成",
  missed: "已错过",
  gap: "证据缺口",
};
const time = (value: string | null) =>
  value
    ? new Date(value).toLocaleString("zh-CN", {
        timeZone: "Asia/Shanghai",
        hour12: false,
      })
    : "—";

type Props = {
  reports: ReportRow[];
  retryTarget?: string;
  source: Source | null;
  models: Source[];
  instruction?: { id: string; version: number };
  request: (path: string, method?: string, body?: unknown) => Promise<Schedule>;
};

export function SyncSchedule(props: Props) {
  return (
    <>
      <SchedulePanel {...props} />
      <SchedulePanel {...props} friday />
    </>
  );
}

function SchedulePanel({
  reports,
  retryTarget,
  source,
  models,
  instruction,
  request,
  friday = false,
}: Props & { friday?: boolean }) {
  const endpoint = friday ? "admin/friday-schedule" : "admin/sync-schedule";
  const label = friday ? "周五采集" : "每日同步";
  const titleId = friday ? "friday-schedule-title" : "sync-schedule-title";
  const [schedule, setSchedule] = useState<Schedule | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [selection, setSelection] = useState<string>();
  useEffect(() => {
    if (busy) return;
    let stopped = false;
    async function load() {
      try {
        const data = await request(endpoint);
        if (!stopped) setSchedule(data);
      } catch {
        if (!stopped) setError(label + "记录读取失败，请刷新重试");
      }
    }
    void load();
    const timer = setInterval(() => void load(), 15000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [busy, request, endpoint, label]);
  async function submit(body: object, path = endpoint) {
    setBusy(true);
    setError("");
    try {
      await request(path, "POST", body);
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存失败");
    } finally {
      setBusy(false);
    }
  }
  const enabled = !!schedule?.next_run_at;
  const binding = schedule?.reportSettings;
  const modelId = selection ?? binding?.modelId ?? "";
  return (
    <section className="panel" aria-labelledby={titleId}>
      <h3 id={titleId}>{friday ? "周五飞书采集" : "每日飞书同步"}</h3>
      <p>
        {friday
          ? "每周五北京时间 07:00 重新读取「团队目标管理」四表，统计上周五 07:00（含）至本周五 07:00（不含）的首次有效填写。原有定时报告按日期统计，独立运行。"
          : "每天北京时间 00:00 同步「团队目标管理」四表，更新关系图。不会生成或发布报告。"}
      </p>
      {schedule && (
        <>
          <p>
            {enabled
              ? "下次执行 " + time(schedule.next_run_at)
              : label + "未启用"}
            {schedule.source_key && (
              <>
                {" "}
                · 已绑定 {schedule.name} v{schedule.version}（
                {schedule.source_key.slice(7, 19)}）
              </>
            )}
          </p>
          {!source ? (
            <p>请先在数据源中保存四表映射并手动拉取数据。</p>
          ) : (
            (!enabled || source.id !== schedule.config_id) && (
              <>
                <p>
                  请核对当前数据源 {source.name} v{source.version}{" "}
                  已成功手动拉取，启用后固定此版本。更换配置需确认四表来源一致。
                </p>
                <button
                  disabled={busy}
                  onClick={() =>
                    void submit({ enabled: true, configId: source.id })
                  }
                >
                  {enabled ? "更新绑定版本" : "启用" + label}
                </button>
              </>
            )
          )}
          {enabled && (
            <button
              className="secondary"
              disabled={busy}
              onClick={() => void submit({ enabled: false })}
            >
              停用{label}
            </button>
          )}
          <p className="muted">
            停用后已排队和执行中的任务继续。
            {friday
              ? "下次周五七点前可重试采集。已保存快照可继续留档，缺少证据的期次不出稿。"
              : "当天可重试或恢复待排队任务，跨日不补抓历史快照。"}
          </p>
          {friday && (
            <>
              <h4>周报自动出稿</h4>
              <p>
                {binding
                  ? `已绑定${binding.modelName} v${binding.modelVersion} · 系统指令 v${binding.instructionVersion}。`
                  : "尚未绑定周报模型和系统指令。"}
                绑定后自动生成已采集待生成的常规草稿，完成后等待复核。继续生成沿用原模型、指令和周记录。
              </p>
              {models.length && instruction ? (
                <div className="grid">
                  <SelectField
                    label="周报模型"
                    value={modelId}
                    onChange={setSelection}
                  >
                    <ModelOptions models={models} />
                  </SelectField>
                  <div>
                    <p className="muted">
                      本次绑定已保存的系统指令 v{instruction.version}
                    </p>
                    <button
                      disabled={
                        busy ||
                        !modelId ||
                        (modelId === binding?.modelId &&
                          instruction.id === binding.workflowId)
                      }
                      onClick={() =>
                        void submit(
                          { modelId, workflowId: instruction.id },
                          "admin/friday-report-settings",
                        )
                      }
                    >
                      绑定周报配置
                    </button>
                  </div>
                </div>
              ) : (
                <p>请先在后台保存模型和系统指令。</p>
              )}
            </>
          )}
          {schedule.runs.length > 0 && (
            <div className="table-wrap">
              <table className="daily-sync-runs">
                <thead>
                  <tr>
                    <th>{friday ? "统计区间（北京）" : "计划时间（北京）"}</th>
                    <th>配置</th>
                    <th>状态</th>
                    <th>{friday ? "读取开始" : "开始"}</th>
                    <th>{friday ? "读取结束" : "结束"}</th>
                    <th>{friday ? "填写情况及处理" : "原因及处理"}</th>
                  </tr>
                </thead>
                <tbody>
                  {schedule.runs.map((run) => (
                    <tr key={run.id}>
                      <td data-label={friday ? "统计区间" : "计划时间"}>
                        {friday ? (
                          <div>
                            {time(run.period_start)}
                            <br />
                            {time(run.scheduled_at)}
                          </div>
                        ) : (
                          time(run.scheduled_at)
                        )}
                      </td>
                      <td data-label="配置">v{run.version}</td>
                      <td data-label="状态">
                        {friday && run.status === "failed"
                          ? run.snapshot_id
                            ? "留档失败"
                            : "采集失败"
                          : status[run.status]}
                      </td>
                      <td data-label={friday ? "读取开始" : "开始"}>
                        {time(friday ? run.read_started_at : run.started_at)}
                      </td>
                      <td data-label={friday ? "读取结束" : "结束"}>
                        {time(friday ? run.observed_at : run.finished_at)}
                      </td>
                      <td data-label={friday ? "填写情况" : "原因及处理"}>
                        <div>
                          {run.stats
                            ? run.stats.rate === null
                              ? "无应填"
                              : `${run.stats.filled}/${run.stats.total} 已填 · ${run.stats.rate.toFixed(1)}%`
                            : run.gaps?.length
                              ? run.gaps.map((gap, i) => (
                                  <div key={i}>
                                    {gap.logId && gap.logId + " · "}
                                    {gap.reason}
                                  </div>
                                ))
                              : run.error ||
                                (run.status === "missed"
                                  ? "错过当日同步"
                                  : "—")}
                          {enabled && run.retryable && (
                            <button
                              autoFocus={retryTarget === run.job_id}
                              disabled={busy}
                              className="secondary"
                              onClick={() =>
                                void submit(
                                  {},
                                  endpoint + "/" + run.job_id + "/retry",
                                )
                              }
                            >
                              {friday
                                ? run.snapshot_id
                                  ? "重试留档"
                                  : "重试采集"
                                : "重试同步"}
                            </button>
                          )}
                          {run.drafts?.map((draft) => (
                            <DraftStatus
                              key={draft.week_version_id}
                              draft={draft}
                              report={reports.find(
                                (r) =>
                                  r.original_report_id === draft.report_id &&
                                  r.id === r.latest_report_id,
                              )}
                              disabled={busy || !binding}
                              generate={() =>
                                void submit(
                                  { weekVersionId: draft.week_version_id },
                                  endpoint + "/" + run.id + "/generate",
                                )
                              }
                            />
                          ))}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

function DraftStatus({
  draft,
  report,
  disabled,
  generate,
}: {
  draft: Draft;
  report?: ReportRow;
  disabled: boolean;
  generate: () => void;
}) {
  const correction = draft.kind === "correction";
  const failed = draft.status === "failed" || draft.status === "interrupted";
  return (
    <div className="friday-draft">
      {correction && (
        <div>
          漏采更正 · {time(draft.created_at)} · {draft.stats.filled}/
          {draft.stats.total} 已填
        </div>
      )}
      {draft.model_version && (
        <div className="muted">
          模型 v{draft.model_version} · 指令 v{draft.instruction_version}
        </div>
      )}
      {draft.report_id ? (
        <a href={"/preview/" + (report?.id || draft.report_id)}>
          {report ? reviewLabels[report.review_status] : "待复核"}
        </a>
      ) : failed || !draft.status ? (
        <>
          {failed ? (
            <div>
              生成{status[draft.status!]} · {draft.error}
            </div>
          ) : (
            !correction && <div>已采集待生成</div>
          )}
          <button className="secondary" disabled={disabled} onClick={generate}>
            {correction && !failed ? "生成更正稿" : "继续生成"}
          </button>
        </>
      ) : (
        <div>
          生成{status[draft.status]} · {draft.stage}
        </div>
      )}
    </div>
  );
}
