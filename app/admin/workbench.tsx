import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { manualRunSchema, type ManualRun } from "../../lib/types";
import { reportPeriod } from "../../lib/schedule-time";
import { ModelOptions, SelectField, StatusChecks } from "./fields";
import { Icon } from "./icons";
import {
  ReportDetails,
  ReportPeriod,
  type ReportRow,
  type AdminSnapshot,
} from "./report-details";
import { reviewLabels } from "../../public/report-format.js";
import { requestId } from "../../public/session.js";
import { TaskAssistant, type InboxFilter } from "./task-assistant";
import type { TaskSuggestion } from "../../lib/workbench-assistant";

type Mode = ManualRun["mode"];
type Version = { id: string; name: string; version: number; model?: string };
export type Job = {
  id: string;
  kind: string;
  status: string;
  stage: string;
  created_at: string;
  error?: string;
  input?: {
    syncBefore?: boolean;
    snapshotId?: string;
    start?: string;
    end?: string;
    scheduledAt?: string;
    purpose?: string;
    weekVersionId?: string;
    weekUpdate?: boolean;
    weekKind?: string;
  };
  output?: { reportId?: string; snapshotId?: string; weekStatus?: string };
  saved_batches?: number;
};
type Props = {
  children: ReactNode;
  active: boolean;
  stale: boolean;
  userId: string;
  source?: Version;
  instruction?: { id: string; version: number };
  models: Version[];
  snapshots: AdminSnapshot[];
  reports: ReportRow[];
  jobs: Job[];
  weeklyActive: boolean;
  sourceStatuses: string[];
  sourceVersions: (Version & { statuses?: string[] })[];
  busy: boolean;
  enqueue: (run: ManualRun) => Promise<void>;
  retry: (id: string) => void;
  navigate: (tab: string, retryJobId?: string) => void;
};
const commands = [
  {
    mode: "sync-report",
    title: "同步飞书并生成草稿",
  },
  { mode: "sync", title: "仅同步飞书" },
  { mode: "report", title: "用已有快照生成" },
] as const;
const jobStates: Record<string, string> = {
  queued: "排队中",
  running: "执行中",
  succeeded: "已完成",
  failed: "失败",
  interrupted: "已中断",
};
const running = (job: Job) =>
  job.status === "queued" || job.status === "running";
const stopped = (job: Job) =>
  job.status === "failed" || job.status === "interrupted";
const syncing = (job: Job) => job.input?.syncBefore && !job.input.snapshotId;
const dateTime = (value: string) =>
  new Date(value).toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    dateStyle: "short",
    timeStyle: "short",
  });
const normalized = (value: string) =>
  value.normalize("NFKC").trim().toLowerCase();
function matchVersion(versions: Version[], reference?: string) {
  if (!reference) return versions[0]?.id || "";
  const value = normalized(reference);
  const matches = versions.filter(({ id, name, version, model }) =>
    [id, name, model, `${name} v${version}`, `${name} · v${version}`].some(
      (label) => label && normalized(label) === value,
    ),
  );
  return matches.length === 1 ? matches[0].id : "";
}
const snapshotDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
function matchSnapshot(snapshots: AdminSnapshot[], reference?: string) {
  if (!reference) return snapshots[0]?.id || "";
  const value = normalized(reference);
  const matches = snapshots.filter(
    ({ id, created_at }) =>
      normalized(id) === value ||
      normalized(id.slice(0, 8)) === value ||
      snapshotDate.format(new Date(created_at)) === value,
  );
  return matches.length === 1 ? matches[0].id : "";
}
export function Workbench({
  children,
  userId,
  active,
  stale,
  source,
  instruction,
  models,
  snapshots,
  reports,
  jobs,
  weeklyActive,
  sourceStatuses,
  sourceVersions,
  busy,
  enqueue,
  retry,
  navigate,
}: Props) {
  const key = `okr:workbench:confirmation:${userId}`;
  const [form, setForm] = useState<ManualRun | null>(null);
  const [pending, setPending] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<InboxFilter>("all");
  const [limit, setLimit] = useState(8);
  const [instructionText, setInstructionText] = useState("");
  const [connection, setConnection] = useState("");
  const modelIdForAssistant =
    models.find((m) => m.id === connection)?.id || models[0]?.id;
  const inbox = useRef<HTMLHeadingElement>(null);
  function showInbox(next: InboxFilter, focus = false) {
    setFilter(next);
    setLimit(8);
    if (focus) requestAnimationFrame(() => inbox.current?.focus());
  }
  const heading = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const submitting = useRef(false);
  useEffect(() => {
    try {
      const saved = manualRunSchema.safeParse(
        JSON.parse(sessionStorage.getItem(key) || "null"),
      );
      if (saved.success) {
        setForm(saved.data);
        setPending(true);
      }
    } catch {}
  }, [key]);
  useEffect(() => {
    if (form?.mode) heading.current?.focus();
  }, [form?.mode]);
  function remember(payload: ManualRun | null) {
    setPending(!!payload);
    try {
      if (payload) sessionStorage.setItem(key, JSON.stringify(payload));
      else sessionStorage.removeItem(key);
    } catch {}
  }
  const options = (mode: Mode, selection?: string) =>
    (mode === "report"
      ? snapshots.find((s) => s.id === selection)?.statuses
      : selection && selection !== source?.id
        ? sourceVersions.find((version) => version.id === selection)?.statuses
        : sourceStatuses
    )?.filter((v): v is string => typeof v === "string") || [];
  const statusOptions = (mode: Mode, selection?: string) => {
    const list = options(mode, selection);
    return list.length ? list : ["进行中"];
  };
  const defaultStatuses = (mode: Mode, selection?: string) => {
    const list = statusOptions(mode, selection);
    return [list.includes("进行中") ? "进行中" : list[0]];
  };
  function open(
    mode: Mode,
    button: HTMLButtonElement | null,
    suggestion?: TaskSuggestion,
    original = "",
  ) {
    if (mode !== "report" && !source) return "请先保存飞书数据源。";
    if (mode !== "sync" && !models.length)
      return "请先在「AI 模型」保存模型连接。";
    if (mode !== "sync" && !instruction)
      return "请先在「系统指令」保存报告生成指令。";
    if (mode === "report" && !snapshots.length)
      return "暂无可用快照。请先同步飞书，或选择同步后生成。";
    trigger.current = button;
    setInstructionText(original);
    const notices: string[] = [];
    const configId = suggestion?.source
      ? matchVersion(sourceVersions, suggestion.source)
      : source?.id || "";
    if (mode !== "report" && !configId) notices.push("请选择数据源及版本");
    const id = requestId();
    if (mode === "sync") {
      setError(notices.join("，"));
      setForm({ mode, requestId: id, configId });
      return;
    }
    const draftPlan = suggestion?.action === "sync" ? undefined : suggestion;
    const progressWeek = draftPlan?.period.progressWeek;
    const snapshotId = progressWeek
      ? draftPlan.snapshot!
      : matchSnapshot(snapshots, draftPlan?.snapshot);
    const modelId = matchVersion(
      models,
      draftPlan?.model || modelIdForAssistant,
    );
    if (mode === "report" && !snapshotId) notices.push("请选择输入快照");
    if (!modelId) notices.push("请选择模型及版本");
    const selection = mode === "report" ? snapshotId : configId;
    const available = statusOptions(mode, selection);
    const requested = draftPlan?.statuses;
    let statuses = defaultStatuses(mode, selection);
    if (progressWeek && Array.isArray(requested)) statuses = requested;
    else if (requested === "all") statuses = available;
    else if (
      requested &&
      requested.every((status) => available.includes(status))
    )
      statuses = [...new Set(requested)];
    else if (requested) {
      statuses = [];
      notices.push("请核对并选择 KR 状态");
    }
    const report = {
      requestId: id,
      ...(draftPlan?.period || reportPeriod("currentWeek", new Date())),
      statuses,
      modelId,
      workflowId: instruction?.id || "",
    };
    setError(notices.join("，"));
    setForm(
      mode === "report"
        ? { ...report, mode, snapshotId }
        : { ...report, mode, configId },
    );
  }
  function close() {
    setForm(null);
    setError("");
    requestAnimationFrame(() => trigger.current?.focus());
  }
  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!form || submitting.current) return;
    if (form.mode !== "sync") {
      if (form.start > form.end) return setError("开始日期不能晚于结束日期");
      if (!form.statuses.length) return setError("请至少选择一种 KR 状态");
    }
    submitting.current = true;
    setSaving(true);
    setError("");
    remember(form);
    try {
      await enqueue(form);
      remember(null);
      showInbox("all", true);
      close();
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (status === 400 || status === 409) {
        remember(null);
        setForm({ ...form, requestId: requestId() });
      }
      setError(e instanceof Error ? e.message : "提交失败，请重试");
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  }
  const required = [
    ...(!source ? ["数据源"] : []),
    ...(!models.length ? ["AI 模型"] : []),
    ...(!instruction ? ["系统指令"] : []),
  ];
  const draft = form?.mode !== "sync" ? form : null;
  const progress =
    draft?.mode === "report" && draft.progressWeek ? draft : null;
  const selected =
    draft?.mode === "report" ? draft.snapshotId : draft?.configId;
  const formStatuses = draft
    ? [...new Set([...statusOptions(draft.mode, selected), ...draft.statuses])]
    : [];
  const pendingReports = reports.filter(
    (report) => report.review_status === "pending",
  );
  const reportIndex = new Map(
    reports
      .filter((r) => r.id === r.latest_report_id)
      .map((report) => [report.original_report_id, report]),
  );
  const activeJobs = jobs.filter(running);
  const failedJobs = jobs.filter(stopped);
  const queue =
    filter === "active" ? activeJobs : filter === "failed" ? failedJobs : jobs;
  const tabs = [
    ["all", "全部任务", jobs.length],
    ["review", "待审阅", pendingReports.length],
    ["active", "执行中", activeJobs.length],
    ["failed", "需处理", failedJobs.length],
  ] as const;
  const count = filter === "review" ? pendingReports.length : queue.length;
  const latest = snapshots[0];
  const published = reports.find((report) => report.published);
  return (
    <section className="workbench" aria-labelledby="workbench-title">
      <div className="workbench-heading">
        <h2 id="workbench-title">任务工作台</h2>
        <span>
          <Icon name="clock" size={15} />
          {latest ? "最近同步 " + dateTime(latest.created_at) : "暂无同步记录"}
        </span>
      </div>
      {children}
      {stale && (
        <p role="alert" className="notice error">
          任务状态更新失败，正在重连。当前显示上次读取的结果。
        </p>
      )}
      <div className="workbench-top">
        <div className="workbench-start" hidden={!!form}>
          <TaskAssistant
            models={models}
            modelId={modelIdForAssistant}
            setConnection={setConnection}
            snapshots={snapshots}
            active={active && !form}
            showInbox={(next) => showInbox(next, true)}
            apply={(plan, button, original) =>
              open(plan.action, button, plan, original)
            }
          />
          <section className="quick-tasks" aria-label="快捷操作">
            <h3>快捷操作</h3>
            <div className="workbench-commands">
              {commands.map(({ mode, title }) => (
                <button
                  key={mode}
                  type="button"
                  disabled={
                    busy ||
                    pending ||
                    (mode !== "report" && !source) ||
                    (mode !== "sync" && (!models.length || !instruction)) ||
                    (mode === "report" && !snapshots.length)
                  }
                  onClick={(e) => open(mode, e.currentTarget)}
                >
                  <Icon name={mode} size={19} />
                  <span>{title}</span>
                  <Icon name="arrow" size={16} />
                </button>
              ))}
            </div>
            {required.length > 0 ? (
              <div className="workbench-setup">
                <span>待配置</span>
                {required.map((tab) => (
                  <button type="button" key={tab} onClick={() => navigate(tab)}>
                    {tab} ↗
                  </button>
                ))}
              </div>
            ) : !snapshots.length ? (
              <p>完成首次同步后可使用快照。</p>
            ) : null}
          </section>
        </div>
        {form && (
          <form
            className="workbench-confirm"
            onSubmit={confirm}
            aria-labelledby="workbench-confirm-title"
          >
            <h3 id="workbench-confirm-title" ref={heading} tabIndex={-1}>
              确认任务
            </h3>
            {instructionText && <blockquote>{instructionText}</blockquote>}
            <ol className="task-steps">
              {form.mode !== "report" && <li>同步飞书并更新关系图</li>}
              {draft && (
                <>
                  <li>
                    {draft.mode === "report"
                      ? "用所选快照生成草稿"
                      : "用本次新快照生成草稿"}
                  </li>
                  <li>等待你审阅发布</li>
                </>
              )}
            </ol>
            {pending && !saving && (
              <p role="status">
                上次提交结果尚未确认。再次提交会检查同一任务。
              </p>
            )}
            <fieldset
              disabled={pending || busy || saving}
              className="workbench-fields"
            >
              {draft && (
                <dl className="workbench-versions">
                  <div>
                    <dt>系统指令版本</dt>
                    <dd>
                      {instruction?.id === draft.workflowId
                        ? `v${instruction.version}`
                        : "上次确认的系统指令版本"}
                    </dd>
                  </div>
                </dl>
              )}
              <div className="grid">
                {form.mode !== "report" && (
                  <SelectField
                    label="飞书数据源"
                    required
                    value={form.configId}
                    onChange={(configId) =>
                      setForm(
                        form.mode === "sync"
                          ? { ...form, configId }
                          : {
                              ...form,
                              configId,
                              statuses: defaultStatuses(form.mode, configId),
                            },
                      )
                    }
                  >
                    <option value="">请选择</option>
                    {form.configId &&
                      !sourceVersions.some(
                        (source) => source.id === form.configId,
                      ) && (
                        <option value={form.configId}>已选数据源版本</option>
                      )}
                    {sourceVersions.map(({ id, name, version }) => (
                      <option key={id} value={id}>
                        {name} · v{version}
                      </option>
                    ))}
                  </SelectField>
                )}
                {draft?.mode === "report" && !progress && (
                  <SelectField
                    label="输入快照"
                    value={draft.snapshotId}
                    required
                    onChange={(snapshotId) =>
                      setForm({
                        ...draft,
                        snapshotId,
                        statuses: defaultStatuses(draft.mode, snapshotId),
                      })
                    }
                  >
                    <option value="">请选择</option>
                    {snapshots.map((snapshot) => (
                      <option key={snapshot.id} value={snapshot.id}>
                        {dateTime(snapshot.created_at)} ·{" "}
                        {snapshot.id.slice(0, 8)}
                      </option>
                    ))}
                  </SelectField>
                )}
                {draft && (
                  <>
                    <SelectField
                      label="模型连接"
                      value={draft.modelId}
                      required
                      onChange={(modelId) => setForm({ ...draft, modelId })}
                    >
                      <ModelOptions models={models} />
                    </SelectField>
                    {progress ? (
                      <div className="field">
                        <strong>
                          进度查询 · 快照 {progress.snapshotId.slice(0, 8)}
                        </strong>
                        <span>
                          <ReportPeriod run={progress} />
                        </span>
                        <span>
                          按日志日期 · KR 状态 {progress.statuses.join("、")}
                        </span>
                      </div>
                    ) : (
                      <>
                        <label className="field">
                          开始日期（上海时区）
                          <input
                            type="date"
                            value={draft.start}
                            required
                            onChange={(e) =>
                              setForm({ ...draft, start: e.target.value })
                            }
                          />
                        </label>
                        <label className="field">
                          结束日期（含）
                          <input
                            type="date"
                            value={draft.end}
                            required
                            onChange={(e) =>
                              setForm({ ...draft, end: e.target.value })
                            }
                          />
                        </label>
                      </>
                    )}
                  </>
                )}
              </div>
              {draft && !progress && (
                <div className="agent-suggestions">
                  <span>快速调整周期</span>
                  {(["previousWeek", "currentWeek", "last7days"] as const).map(
                    (period, i) => (
                      <button
                        key={period}
                        type="button"
                        onClick={() =>
                          setForm({
                            ...draft,
                            ...reportPeriod(period, new Date()),
                          })
                        }
                      >
                        {["上周", "本周", "近七天"][i]}
                      </button>
                    ),
                  )}
                </div>
              )}
              {draft && !progress && (
                <fieldset className="workbench-status">
                  <legend>KR 主表状态</legend>
                  <StatusChecks
                    options={formStatuses}
                    selected={draft.statuses}
                    onChange={(statuses) => setForm({ ...draft, statuses })}
                  />
                </fieldset>
              )}
            </fieldset>
            {error && (
              <p className="notice error" role="alert">
                {error}
              </p>
            )}
            <div className="workbench-confirm-actions">
              <button disabled={busy || saving}>
                {saving
                  ? "正在提交…"
                  : pending
                    ? "重新提交同一任务"
                    : "确认执行"}
              </button>
              <button
                type="button"
                className="secondary"
                disabled={pending || saving}
                onClick={close}
              >
                取消
              </button>
            </div>
          </form>
        )}
      </div>
      <section className="task-inbox" aria-labelledby="workbench-activity">
        <div className="workbench-list-heading">
          <h3 id="workbench-activity" tabIndex={-1} ref={inbox}>
            任务与报告
          </h3>
          <button type="button" onClick={() => navigate("报告管理")}>
            报告版本 <Icon name="arrow" size={15} />
          </button>
        </div>
        <div className="queue-tabs" role="group" aria-label="筛选任务与报告">
          {tabs.map(([key, label, n]) => (
            <button
              key={key}
              aria-pressed={key === filter}
              type="button"
              onClick={() => showInbox(key)}
            >
              {label}
              <span>{n}</span>
            </button>
          ))}
        </div>
        {(filter === "review" ? reports : jobs).length === 100 && (
          <p className="queue-scope">
            当前筛选范围为最近 100 {filter === "review" ? "份报告" : "条任务"}
          </p>
        )}
        {!count && (
          <div className="workbench-empty" role="status">
            <Icon name="inbox" size={26} />
            <span>
              {filter === "review"
                ? "暂无待审阅草稿"
                : filter === "active"
                  ? "当前没有排队或执行中的任务"
                  : filter === "failed"
                    ? "暂无失败或中断的任务"
                    : "暂无任务，发起后可在这里查看进度"}
            </span>
          </div>
        )}
        {filter === "review" ? (
          <ul className="workbench-jobs">
            {pendingReports.slice(0, limit).map((report) => (
              <li key={report.id} className="workbench-job">
                <Icon name="报告管理" />
                <ReportDetails report={report} />
                <div className="workbench-job-stage">
                  <span className="badge pending">待复核</span>
                  {published &&
                    published.original_report_id ===
                      report.original_report_id && (
                      <p>
                        线上仍显示
                        {published.revision_number
                          ? `修订 ${published.revision_number}`
                          : "原版"}
                      </p>
                    )}
                </div>
                <a href={`/preview/${report.id}`}>
                  打开报告预览 <Icon name="arrow" size={15} />
                </a>
              </li>
            ))}
          </ul>
        ) : (
          <ul className="workbench-jobs">
            {queue.slice(0, limit).map((job) => {
              const reportId = job.output?.reportId;
              const report = reportId ? reportIndex.get(reportId) : undefined;
              const timeout = stopped(job) && job.error?.includes("超时");
              const friday = job.input?.purpose === "friday";
              const weekly = !!job.input?.weekVersionId;
              const title = job.input?.weekUpdate
                ? "更新周日志"
                : weekly
                  ? job.input?.weekKind === "correction"
                    ? "生成漏采更正稿"
                    : "生成周报草稿"
                  : friday
                    ? "周采集"
                    : job.kind === "sync"
                      ? "同步飞书"
                      : job.input?.syncBefore
                        ? "同步飞书并生成草稿"
                        : "生成报告草稿";
              const state =
                job.output?.weekStatus === "gap"
                  ? "证据缺口"
                  : timeout
                    ? "已暂停"
                    : report
                      ? reviewLabels[report.review_status]
                      : jobStates[job.status] || job.status;
              return (
                <li
                  key={job.id}
                  className="workbench-job"
                  data-status={job.status}
                >
                  <Icon
                    name={
                      stopped(job) ? "warning" : running(job) ? "clock" : "done"
                    }
                    size={20}
                  />
                  <div>
                    <strong>{title}</strong>
                    <p>
                      {dateTime(job.created_at)} ·{" "}
                      {weeklyActive && (weekly || job.input?.purpose)
                        ? weekly
                          ? "周日志"
                          : friday
                            ? "周采集"
                            : "每日同步"
                        : job.input?.scheduledAt &&
                            job.input.weekKind !== "correction"
                          ? "定时"
                          : "手动"}
                      {job.input?.start && job.input.end && (
                        <span className="job-period">
                          {" "}
                          ·{" "}
                          <ReportPeriod
                            run={{
                              ...job.input,
                              start: job.input.start,
                              end: job.input.end,
                            }}
                          />
                        </span>
                      )}
                    </p>
                    {job.error && (
                      <p className="workbench-job-error">{job.error}</p>
                    )}
                  </div>
                  <div className="workbench-job-stage">
                    <span className={`badge ${job.status}`}>{state}</span>
                    {job.status !== "succeeded" && (
                      <p>
                        {job.stage}
                        {job.saved_batches
                          ? ` · 已保存 ${job.saved_batches} 批`
                          : ""}
                      </p>
                    )}
                  </div>
                  {reportId ? (
                    <a href={`/preview/${report?.id || reportId}`}>
                      打开报告预览 <Icon name="arrow" size={15} />
                    </a>
                  ) : weeklyActive && weekly && stopped(job) ? (
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => navigate("同步记录", job.id)}
                    >
                      查看执行记录
                    </button>
                  ) : job.kind === "report" && stopped(job) ? (
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      onClick={() => retry(job.id)}
                    >
                      {syncing(job)
                        ? "重新同步"
                        : timeout || job.saved_batches
                          ? "继续生成"
                          : "重试生成"}
                    </button>
                  ) : job.kind === "sync" && stopped(job) ? (
                    <button
                      type="button"
                      className="secondary"
                      onClick={() =>
                        job.input?.purpose
                          ? navigate("同步记录", job.id)
                          : navigate("数据源")
                      }
                    >
                      {friday
                        ? "查看采集记录"
                        : job.input?.purpose === "daily"
                          ? "查看同步记录"
                          : "检查数据源"}
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        {count > limit && (
          <button
            type="button"
            className="queue-more"
            onClick={() => setLimit(limit + 12)}
          >
            显示更多任务
          </button>
        )}
      </section>
      {published?.run && (
        <div className="published-summary">
          <Icon name="报告管理" size={16} />
          当前公开报告
          <a href={`/preview/${published.id}`}>
            <ReportPeriod run={published.run} />
            <Icon name="external" size={14} />
          </a>
        </div>
      )}
    </section>
  );
}
