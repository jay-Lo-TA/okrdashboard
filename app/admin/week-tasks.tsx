import { useState, type ComponentProps } from "react";
import type { WeekPeriod } from "../../lib/week-calendar";
import type { SyncSchedule } from "./sync-schedule";
import { SelectField, ModelOptions } from "./fields";
import {
  History,
  WeekList,
  stamp,
  minute,
  periodLabel,
  type Audit,
  type Submit,
} from "./week-display";

type Plan = {
  enabled: boolean;
  configId: string | null;
  nextRunAt: string | null;
};
type Plans = {
  daily: Plan & { time: string };
  weekly: Plan;
  ai: { enabled: boolean };
};
type Run = {
  id: string | null;
  task: "daily" | "weekly";
  status: string;
  jobId?: string;
  scheduledAt: string;
  manual?: boolean;
  period?: WeekPeriod;
  error?: string;
  missedReason?: string;
  readStartedAt?: string;
  observedAt?: string;
  snapshotId?: string;
  weekVersionId?: string;
  dueSnapshotId?: string;
  timing?: string;
  kind?: string;
  published?: boolean;
  draftJobId?: string;
  draftStatus?: string;
  draftError?: string;
  reportId?: string;
  stats?: { filled: number; total: number; rate: number | null };
  gaps?: { reason: string; logId?: string; krIds?: string[] }[];
};
type Execution = {
  id: string;
  kind: string;
  status: string;
  stage: string;
  error?: string;
  runId?: string;
  dailyRunId?: string;
  weekVersionId?: string;
  modelId?: string;
  workflowId?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  baseId?: string;
  unchanged?: boolean;
};
type Change =
  | Plans
  | {
      task?: string;
      scheduledAt?: string;
      status?: string;
      error?: string;
      runId?: string;
      jobId?: string;
      modelId?: string;
      workflowId?: string;
      weekVersionId?: string;
      baseId?: string;
    };
export type Tasks = Plans & {
  configured: boolean;
  sourceKey: string;
  current: WeekPeriod | null;
  model: {
    modelId: string;
    modelName: string;
    modelVersion: number;
    workflowId: string;
    instructionVersion: number;
  } | null;
  runs: Run[];
  executions: Execution[];
  history: Audit<Change>[];
};
type Props = Omit<ComponentProps<typeof SyncSchedule>, "request"> & {
  data: Tasks;
  submit: Submit;
};
const path = "admin/week-tasks";
const names: Record<string, string> = {
  daily: "每日同步",
  weekly: "周采集",
  ai: "AI 出稿",
  update: "周日志更新",
};
const labels: Record<string, string> = {
  missed: "未执行",
  pending: "等待排队",
  queued: "排队中",
  running: "执行中",
  succeeded: "已完成",
  failed: "失败",
  interrupted: "已中断",
};
const reasons: Record<string, string> = {
  disabled: "原计划停用",
  limit: "超过自动补采范围",
  expired: "原执行时段已过",
};
const failed = (status?: string) =>
  status === "failed" || status === "interrupted";
const enabledLabel = (enabled: boolean) => (enabled ? "已启用" : "已停用");
const draftLabel = (run: Run) =>
  run.published
    ? "已发布"
    : run.reportId
      ? "已出稿"
      : run.draftStatus === "pending"
        ? "待出稿"
        : labels[run.draftStatus || ""] || "未出稿";
const describe = (change: Change) => {
  if ("daily" in change)
    return (
      <>
        每日 {change.daily.time} {enabledLabel(change.daily.enabled)} · 周采集
        {enabledLabel(change.weekly.enabled)} · AI 出稿
        {enabledLabel(change.ai.enabled)}
        <div>
          每日配置 {change.daily.configId || "未绑定"} · 周配置{" "}
          {change.weekly.configId || "未绑定"}
        </div>
      </>
    );
  return (
    [
      change.task && names[change.task],
      change.scheduledAt && stamp(change.scheduledAt),
      change.status && labels[change.status],
      change.error,
      change.runId && "记录 " + change.runId,
      change.jobId && "任务 " + change.jobId,
      change.weekVersionId && "周版本 " + change.weekVersionId,
      change.modelId && "模型 " + change.modelId,
      change.workflowId && "指令 " + change.workflowId,
      change.baseId && "原稿 " + change.baseId,
    ]
      .filter(Boolean)
      .join(" · ") || "未执行"
  );
};

export function TaskPanel({
  data,
  submit,
  source,
  models,
  instruction,
  reports,
  retryTarget,
}: Props) {
  const { sourceKey, daily, model, runs, executions, history } = data;
  const [time, setTime] = useState<string>();
  const [selection, setSelection] = useState<string>();
  const [target] = useState(() =>
    retryTarget
      ? runs.find(
          (r) => r.jobId === retryTarget || r.draftJobId === retryTarget,
        )
      : null,
  );
  const [filter, setFilter] = useState(
    () => target?.period?.cutoffDate || target?.id || "",
  );
  const modelId = selection ?? model?.modelId ?? "";
  const weeks = runs.filter((r) => r.period);
  const lastUpdate = executions.find((e) => e.baseId);
  const missed = weeks.filter((r) => r.status === "missed");
  const failures = runs.filter(
    (r) => failed(r.status) || failed(r.draftStatus),
  );
  const visible = runs.filter((r) => {
    if (!filter) return true;
    if (filter === "failed") return failed(r.status) || failed(r.draftStatus);
    if (filter === "missed") return r.status === "missed" && !!r.period;
    return (
      r.task === filter || r.period?.cutoffDate === filter || r.id === filter
    );
  });
  function showRecords(choice: string) {
    setFilter(choice);
    document.getElementById("week-runs")?.focus();
  }
  function save(
    task: "daily" | "weekly" | "ai",
    enabled: boolean,
    rebind = false,
  ) {
    const bind = task !== "ai" && (rebind || !data[task].configId);
    submit(
      path,
      {
        sourceKey,
        task,
        enabled,
        configId: bind ? source?.id : undefined,
        time: task === "daily" ? (time ?? daily.time) : undefined,
      },
      "已保存" + names[task] + "设置。",
    );
  }
  function run(task: string, cutoffDate?: string) {
    submit(
      path + "/run",
      { sourceKey, task, cutoffDate },
      names[task] + "请求已受理，请查看执行记录。",
    );
  }
  function retry(jobId: string) {
    submit(
      path + "/retry",
      { sourceKey, jobId },
      "已提交重试，请查看执行记录。",
    );
  }
  const hasQueue = runs.some(
    (r) =>
      r.task === "daily" && ["pending", "queued", "running"].includes(r.status),
  );
  return (
    <>
      {!!(failures.length || missed.length) && (
        <div className="week-actions week-attention">
          {failures.length > 0 && (
            <button onClick={() => showRecords("failed")} className="secondary">
              失败或中断 {failures.length} 条
            </button>
          )}
          {missed.length > 0 && (
            <button onClick={() => showRecords("missed")} className="secondary">
              未执行 {missed.length} 期
            </button>
          )}
        </div>
      )}
      {(["daily", "weekly", "ai"] as const).map((task) => {
        const plan = data[task],
          enabled = plan.enabled;
        const last =
          task === "ai"
            ? weeks.find((r) => r.draftStatus)
            : runs.find((r) => r.task === task);
        const config = "configId" in plan ? plan.configId : null;
        const next = "nextRunAt" in plan ? plan.nextRunAt : null;
        return (
          <section className="week-task" key={task} aria-label={names[task]}>
            <div>
              <strong>{names[task]}</strong>　
              <span className={"badge " + (enabled ? "succeeded" : "")}>
                {enabledLabel(enabled)}
              </span>
              <div>
                {task === "ai"
                  ? "周采集完成后生成待复核草稿，不自动发布。"
                  : next
                    ? "下次执行 " + minute(next)
                    : task === "weekly"
                      ? "按统计期截止点采集"
                      : "只同步飞书，不生成周稿"}
              </div>
              {last && (
                <p>
                  {task === "daily" ? "最近同步" : "最近截止"}{" "}
                  {minute(last.scheduledAt)} ·{" "}
                  {task === "ai" ? draftLabel(last) : labels[last.status]}
                </p>
              )}
              {task !== "ai" && (
                <p>
                  {config
                    ? "已绑定 " +
                      (config === source?.id
                        ? source.name + " v" + source.version
                        : config)
                    : "首次操作将绑定当前已同步的飞书配置"}
                </p>
              )}
              {task === "ai" && (
                <p>
                  {model
                    ? `已绑定${model.modelName} v${model.modelVersion} · 系统指令 v${model.instructionVersion}`
                    : "尚未绑定模型和系统指令。"}
                </p>
              )}
            </div>
            <div className="week-actions">
              {task === "daily" && (
                <>
                  <label className="field">
                    每日同步时间
                    <input
                      type="time"
                      required
                      value={time ?? daily.time}
                      onChange={(e) => setTime(e.target.value)}
                    />
                  </label>
                  {time !== undefined && time !== daily.time && (
                    <button
                      disabled={!time}
                      onClick={() => save(task, enabled)}
                    >
                      保存同步时间
                    </button>
                  )}
                  <button
                    className="secondary"
                    disabled={hasQueue}
                    onClick={() => run("daily")}
                  >
                    立即同步
                  </button>
                </>
              )}
              {task === "ai" &&
                (instruction && models.length ? (
                  <>
                    <SelectField
                      label={"周报模型 · 使用系统指令 v" + instruction.version}
                      value={modelId}
                      onChange={setSelection}
                    >
                      <ModelOptions models={models} />
                    </SelectField>
                    <button
                      className="secondary"
                      disabled={
                        !modelId ||
                        (modelId === model?.modelId &&
                          instruction.id === model.workflowId)
                      }
                      onClick={() =>
                        submit(
                          "admin/friday-report-settings",
                          { modelId, workflowId: instruction.id },
                          "已绑定周报模型和系统指令。",
                        )
                      }
                    >
                      绑定周报配置
                    </button>
                  </>
                ) : (
                  <span>请先保存模型和系统指令。</span>
                ))}
              {task !== "ai" && source && config && source.id !== config && (
                <button
                  className="secondary"
                  onClick={() => save(task, enabled, true)}
                >
                  绑定{source.name} v{source.version}
                </button>
              )}
              <button
                className={enabled ? "secondary" : ""}
                disabled={task === "daily" && time === ""}
                onClick={() => save(task, !enabled)}
              >
                {enabled ? "停用" : "启用"}
                {task === "ai" ? "自动出稿" : names[task]}
              </button>
            </div>
          </section>
        );
      })}
      <section aria-label="执行记录" id="week-runs" tabIndex={-1}>
        <div className="week-line">
          <h3>执行记录</h3>
          <SelectField
            label="筛选任务或统计期"
            value={filter}
            onChange={setFilter}
          >
            <option value="">全部记录</option>
            <option value="failed">失败或中断</option>
            <option value="missed">未执行的统计期</option>
            <option value="daily">每日同步</option>
            <option value="weekly">全部统计期</option>
            {target?.task === "daily" && target.id && (
              <option value={target.id}>
                每日同步 · {stamp(target.scheduledAt)}
              </option>
            )}
            {weeks.map((r) => (
              <option key={r.period!.cutoffDate} value={r.period!.cutoffDate}>
                {periodLabel(r.period!)} · {labels[r.status]}
              </option>
            ))}
          </SelectField>
        </div>
        <p>
          最近 52
          期应执行的遗漏任务会自动补采。停用期间或更早的遗漏期可手动补采。重试出稿沿用原模型与指令，不重新采集。
        </p>
        {!visible.length && <p>暂无符合条件的执行记录。</p>}
        <WeekList
          key={filter}
          items={visible}
          render={(r) => {
            const p = r.period;
            const gap = r.kind === "gap";
            const retryable = failed(r.status) && r.jobId && !r.published;
            const canFill =
              p?.ruleNumber &&
              !r.published &&
              !["queued", "running"].includes(r.draftStatus || "");
            const report = reports.find(
              (row) => row.original_report_id === r.reportId,
            );
            return (
              <article key={r.id ?? p!.cutoffDate} className="week-record">
                <div>
                  <strong>
                    {p ? periodLabel(p) : "每日同步 · " + stamp(r.scheduledAt)}
                  </strong>
                  {p && (
                    <div>
                      {minute(p.start)} 起 ·{" "}
                      {p.statuses === "all"
                        ? "全部状态"
                        : p.statuses.join("、")}
                    </div>
                  )}
                  <p>
                    {r.manual ? "手动" : "计划"} · {labels[r.status]}{" "}
                    {r.missedReason && "· " + reasons[r.missedReason]}
                    {r.timing &&
                      " · " +
                        (r.timing === "regular" ? "按时采集" : "延迟采集")}
                    {r.draftStatus && " · " + draftLabel(r)}
                  </p>
                  {r.stats && (
                    <div>
                      {r.stats.rate === null
                        ? "无应填"
                        : `${r.stats.filled}/${r.stats.total} 已填 · ${r.stats.rate.toFixed(1)}%`}
                    </div>
                  )}
                  {gap && <strong>数据不足</strong>}
                  {!!canFill && gap && r.status === "succeeded" && (
                    <p>请先同步或补全缺失证据，再用原采集核实。</p>
                  )}
                  {r.gaps?.map((item, i) => (
                    <p key={i}>
                      {item.reason} {item.logId} {item.krIds?.join("、")}
                    </p>
                  ))}
                  {r.error && <p className="week-problem">{r.error}</p>}
                  {r.draftError && (
                    <p className="week-problem">出稿失败 · {r.draftError}</p>
                  )}
                  {(r.readStartedAt || r.observedAt) && (
                    <p>
                      实际读源 {stamp(r.readStartedAt)} 至 {stamp(r.observedAt)}
                    </p>
                  )}
                  {r.id && (
                    <details>
                      <summary>任务与快照</summary>
                      <div>
                        记录 {r.id} · 任务 {r.jobId || "尚未排队"}
                      </div>
                      {r.snapshotId && <div>采集快照 {r.snapshotId}</div>}
                      {r.dueSnapshotId && <div>应填快照 {r.dueSnapshotId}</div>}
                      {r.weekVersionId && <div>周版本 {r.weekVersionId}</div>}
                      {r.draftJobId && <div>出稿任务 {r.draftJobId}</div>}
                    </details>
                  )}
                </div>
                <div className="week-actions">
                  {retryable && (
                    <button
                      autoFocus={r.jobId === retryTarget}
                      onClick={() => retry(r.jobId!)}
                    >
                      {p
                        ? r.snapshotId
                          ? "重试留档"
                          : "重试采集"
                        : "重试同步"}
                    </button>
                  )}
                  {!!canFill && r.status === "missed" && !r.weekVersionId && (
                    <button onClick={() => run("weekly", p!.cutoffDate)}>
                      补采本期
                    </button>
                  )}
                  {!!canFill && gap && r.status === "succeeded" && (
                    <button
                      className="secondary"
                      onClick={() => run("weekly", p!.cutoffDate)}
                    >
                      补充证据
                    </button>
                  )}
                  {p &&
                    !r.published &&
                    r.draftStatus === "pending" &&
                    r.status === "succeeded" &&
                    !r.draftJobId && (
                      <button
                        disabled={!model}
                        onClick={() => run("ai", p.cutoffDate)}
                      >
                        生成周日志
                      </button>
                    )}
                  {!r.published && failed(r.draftStatus) && r.draftJobId && (
                    <button
                      autoFocus={r.draftJobId === retryTarget}
                      onClick={() => retry(r.draftJobId!)}
                    >
                      重试出稿
                    </button>
                  )}
                  {r.reportId && (
                    <a
                      href={
                        "/preview/" + (report?.latest_report_id || r.reportId)
                      }
                    >
                      查看周稿
                    </a>
                  )}
                </div>
              </article>
            );
          }}
        />
      </section>
      <details
        className="week-history"
        open={executions.some((e) => e.baseId && e.id === retryTarget)}
      >
        <summary>执行明细（{executions.length}）</summary>
        {!executions.length && <p>暂无执行明细。</p>}
        <WeekList
          items={executions}
          render={(e) => (
            <article key={e.id}>
              <strong>
                {stamp(e.createdAt)} ·{" "}
                {e.baseId
                  ? "周日志更新"
                  : e.kind === "report"
                    ? "AI 出稿"
                    : e.dailyRunId
                      ? "每日同步与周采集合并"
                      : "同步飞书"}{" "}
                · {labels[e.status]}
              </strong>
              <p>
                {e.stage} {e.error} {e.unchanged && "内容未变化"}
              </p>
              <div>
                开始 {stamp(e.startedAt)} · 完成 {stamp(e.finishedAt)}
              </div>
              <div>
                任务 {e.id} {e.runId && "· 记录 " + e.runId}{" "}
                {e.dailyRunId && "· 每日记录 " + e.dailyRunId}
              </div>
              {e.weekVersionId && (
                <div>
                  周版本 {e.weekVersionId} · 模型 {e.modelId} · 指令{" "}
                  {e.workflowId}
                </div>
              )}
              {e === lastUpdate &&
                failed(e.status) &&
                e.weekVersionId === weeks[0]?.weekVersionId &&
                weeks[0]?.period?.end === data.current?.start && (
                  <button
                    className="secondary"
                    autoFocus={retryTarget === e.id}
                    onClick={() => retry(e.id)}
                  >
                    重试更新
                  </button>
                )}
            </article>
          )}
        />
      </details>
      <History title="任务操作历史" items={history} describe={describe} />
    </>
  );
}
