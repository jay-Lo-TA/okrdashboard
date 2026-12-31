"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { catalogMetadata, fieldKeys, roles } from "../../lib/types";
import {
  modelProviders,
  providerForUrl,
  sameModelConnection,
} from "../../lib/model-providers";
import "./style.css";
import {
  requestId,
  sessionFetch,
  signOut,
  watchSession,
} from "../../public/session.js";
import { reportPeriod } from "../../lib/schedule-time";
import { ModelOptions, SelectField, StatusChecks } from "./fields";
import { ReportScheduleForm } from "./report-schedule";
import type { ReportRow } from "./report-details";
import { ReportHistory, WeekPublications } from "./report-history";
import { WeekManagement, type RuleState } from "./week-management";
import { Workbench, type Job } from "./workbench";
import { Icon } from "./icons";
import { SourceSharing } from "./source-sharing";
import { ChatAccessSettings, RuleSummary } from "./chat-access-settings";
import {
  SystemInstructionEditor,
  type InstructionVersion,
} from "./system-instruction-editor";
import type { ManualRun, SystemInstruction } from "../../lib/types";
type Row = Record<string, any>;
type Member = { id: string; username: string; enabled: boolean };
const roleNames = {
  objectives: "O 目标表",
  keyResults: "KR 关键结果表",
  people: "参与人表",
  logs: "进度日志表",
};
const fieldNames: Record<string, string> = {
  title: "标题",
  parentIds: "父目标",
  krIds: "关联 KR",
  owner: "负责人",
  dept: "部门",
  period: "周期",
  status: "状态",
  progress: "主表进度",
  start: "开始时间",
  end: "完成时间",
  objectiveIds: "所属目标",
  parentResultIds: "父 KR",
  assistants: "协助人",
  measure: "衡量标准",
  baseline: "当前基线值",
  dataSource: "数据来源",
  description: "详细说明",
  priority: "优先级",
  rating: "评级",
  name: "姓名",
  account: "账号",
  date: "填报日期",
  filledAt: "首次有效填写时间（可选）",
  author: "实际填报人",
  body: "进展说明",
  reportedProgress: "日志自报进度",
};
const initialSource = {
  name: "技术中心 OKR",
  url: "https://fcnpfto448dd.feishu.cn/wiki/P5wcw90OOiYxwlkAk06c5q5bnEg",
  appId: "",
  secret: "",
  tables: Object.fromEntries(
    roles.map((r, i) => [
      r,
      {
        id: [
          "tblcfWD5N9jT7jHq",
          "tblADS4aGhDrRA8p",
          "tbl7HbIW25lAL5xG",
          "tblIPIh5VTVj5olE",
        ][i],
        fields: {},
        progressUnit: "text",
      },
    ]),
  ),
};
const initialModel = {
  provider: "openai",
  name: "",
  baseUrl: "https://api.openai.com/v1",
  model: "",
  apiKey: "",
};
async function api(
  path: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
) {
  const r = await sessionFetch("/api/" + path, {
    signal,
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json();
  if (!r.ok)
    throw Object.assign(new Error(data.error || "请求失败"), {
      status: r.status,
    });
  return data;
}
export default function Admin() {
  const [user, setUser] = useState<Row | null>(null),
    [checking, setChecking] = useState(true),
    [tab, setTab] = useState("任务工作台"),
    [openTopics, setOpenTopics] = useState(false),
    [message, setMessage] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [source, setSource] = useState<Row>(initialSource),
    [catalog, setCatalog] = useState<Row | null>(null),
    [models, setModels] = useState<Row[]>([]),
    [model, setModel] = useState<Row>(initialModel),
    [instructionRecord, setInstructionRecord] = useState<
      InstructionVersion | null | undefined
    >(undefined),
    [initialInstruction, setInitialInstruction] =
      useState<SystemInstruction | null>(null),
    [jobs, setJobs] = useState<Job[]>([]),
    [members, setMembers] = useState<Member[]>([]),
    [snapshots, setSnapshots] = useState<Row[]>([]),
    [reports, setReports] = useState<ReportRow[]>([]);
  const [savedSource, setSavedSource] = useState<Row>(initialSource);
  const [sourceRecord, setSourceRecord] = useState<Row | null>(null);
  const [stale, setStale] = useState(false);
  const [retryTarget, setRetryTarget] = useState<string>();
  const [rules, setRules] = useState<RuleState | null>(null);
  const [sourceVersions, setSourceVersions] = useState<
    { id: string; name: string; version: number; statuses?: string[] }[]
  >([]);
  const [sourceLoaded, setSourceLoaded] = useState(false);
  const [sharingRefresh, setSharingRefresh] = useState(0);
  const [saveUnknown, setSaveUnknown] = useState(false);
  const edits = useRef(0);
  const sourceForSave = {
    ...source,
    catalog: catalog ? catalogMetadata(catalog) : undefined,
  };
  const sourceDirty =
    JSON.stringify(sourceForSave) !== JSON.stringify(savedSource);
  const provider = model.provider || providerForUrl(model.baseUrl);
  const selectedProvider = modelProviders.find((p) => p.id === provider)!;
  const loadedModel = models.find((m) => m.id === model.id)?.data;
  const canRetainKey =
    loadedModel?.keyConfigured &&
    sameModelConnection(loadedModel, model.baseUrl, provider);
  function applySourceRecord(record: Row | null, keepEdits = false) {
    const metadata = record?.data.catalog
      ? catalogMetadata(record.data.catalog)
      : undefined;
    const value = record
      ? { ...record.data, catalog: metadata, id: record.id, secret: "" }
      : initialSource;
    if (!keepEdits) {
      setSource(value);
      setCatalog(metadata || null);
    } else {
      setSource((current) => ({ ...current, id: value.id }));
    }
    setSaveUnknown(false);
    setSavedSource({ ...value, catalog: metadata });
    setSourceRecord(record);
    setSourceVersions(
      (old) =>
        record?.versions ||
        (record
          ? [
              {
                id: record.id,
                name: record.name || record.data.name,
                version: record.version,
              },
              ...old.filter((item) => item.id !== record.id),
            ]
          : []),
    );
    setSourceLoaded(true);
  }
  async function saveSource() {
    const saveRequestId = requestId();
    const start = edits.current;
    let saved;
    try {
      saved = await api(
        "admin/data-source",
        "POST",
        { ...sourceForSave, saveRequestId },
        AbortSignal.timeout(20000),
      );
      if (!saved?.id || saved.data?.saveRequestId !== saveRequestId)
        throw new Error("数据源保存回执不匹配");
    } catch (error) {
      // A disconnected response can follow a successful commit. Only the
      // matching attempt proves this save, even for identical Wiki names.
      setSharingRefresh((n) => n + 1);
      saved = await api(
        "admin/data-source",
        "GET",
        undefined,
        AbortSignal.timeout(15000),
      ).catch(() => undefined);
      if (!saved?.id || saved.data?.saveRequestId !== saveRequestId) {
        if (
          saved !== undefined &&
          saved?.id === sourceRecord?.id &&
          error instanceof Error &&
          "status" in error
        ) {
          setSaveUnknown(false);
          throw error;
        }
        setSaveUnknown(true);
        throw new Error(
          "无法核实本次保存结果，已保留输入。请核对最新配置后再操作。",
          { cause: error },
        );
      }
    }
    applySourceRecord(saved, edits.current !== start);
  }

  const [run, setRun] = useState<Row>({
    ...reportPeriod("currentWeek", new Date()),
    snapshotId: "",
    workflowId: "",
    modelId: "",
    statuses: ["进行中"],
  });
  useEffect(() => {
    const selected = snapshots.find((s) => s.id === run.snapshotId);
    const available: string[] = selected?.statuses?.length
      ? selected.statuses
      : ["进行中"];
    setRun((old) => {
      const retained = old.statuses.filter((status: string) =>
        available.includes(status),
      );
      const next = retained.length
        ? retained
        : [available.includes("进行中") ? "进行中" : available[0]];
      return JSON.stringify(next) === JSON.stringify(old.statuses)
        ? old
        : { ...old, statuses: next };
    });
  }, [run.snapshotId, snapshots]);
  async function reload() {
    const resources = [
      {
        path: "data-source",
        label: "数据源",
        apply: (value: Row | null) => applySourceRecord(value),
      },
      {
        path: "models",
        label: "模型配置",
        apply: (value: Row[]) => {
          setModels(value);
          setRun((old) => ({
            ...old,
            modelId: old.modelId || value[0]?.id || "",
          }));
        },
      },
      {
        path: "system-instruction",
        label: "系统指令",
        apply: (value: Row) => {
          setInstructionRecord(value.current);
          setInitialInstruction(value.initial);
          setRun((old) => ({
            ...old,
            workflowId: value.current?.id || "",
          }));
        },
      },
      { path: "jobs", label: "任务", apply: (value: Job[]) => setJobs(value) },
      { path: "week-rules", label: "统计周规则", apply: setRules },
      {
        path: "snapshots",
        label: "快照",
        apply: (value: Row[]) => {
          setSnapshots(value);
          setRun((old) => ({
            ...old,
            snapshotId: old.snapshotId || value[0]?.id || "",
          }));
        },
      },
      {
        path: "reports",
        label: "报告",
        apply: (value: ReportRow[]) => setReports(value),
      },
    ];
    const results = await Promise.allSettled(
      resources.map((r) => api("admin/" + r.path)),
    );
    const failures: string[] = [];
    results.forEach((result, i) => {
      if (result.status === "fulfilled") resources[i].apply(result.value);
      else {
        if (i === 0) setSourceLoaded(false);
        failures.push(
          resources[i].label +
            "：" +
            (result.reason instanceof Error
              ? result.reason.message
              : "读取失败"),
        );
      }
    });
    if (failures.length)
      throw new Error(
        "配置加载失败，已保留成功读取的配置。" + failures.join("；"),
      );
  }
  async function action(fn: () => Promise<unknown>, success: string) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await fn();
      setMessage(success);
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBusy(false);
    }
  }
  const submit =
    (save: () => Promise<unknown>, success: string) =>
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      return action(save, success);
    };
  function sync(openHistory = false) {
    return action(async () => {
      const job = await api("admin/syncs", "POST", {});
      setJobs((old) => [job, ...old.filter((row) => row.id !== job.id)]);
      if (openHistory) setTab("同步记录");
    }, "同步任务已排队");
  }
  function openTab(next: string, retryJobId?: string) {
    setRetryTarget(retryJobId);
    const topics = next === "话题与意图限制";
    setOpenTopics(topics);
    setTab(topics ? "AI 会话管理" : next);
    setError("");
    setMessage("");
    if (next === "成员管理")
      action(async () => setMembers(await api("admin/members")), "");
  }
  async function enqueue(run: ManualRun) {
    const job = await api("admin/manual-runs", "POST", run);
    setJobs((old) => [job, ...old.filter((row) => row.id !== job.id)]);
    setMessage("任务已提交，可在最近任务查看进度");
  }
  function retry(id: string) {
    return action(async () => {
      const job = await api(`admin/jobs/${id}/retry`, "POST", {});
      setJobs((old) => old.map((j) => (j.id === job.id ? job : j)));
    }, "任务已重新排队，保留已保存的进度");
  }
  useEffect(() => {
    api("admin/session")
      .then(async (u) => {
        setUser(u);
        try {
          await reload();
        } catch (e) {
          setError(e instanceof Error ? e.message : "配置加载失败");
        }
      })
      .catch(() => setError("登录状态暂不可用，请刷新重试"))
      .finally(() => setChecking(false));
  }, []);
  useEffect(() => {
    if (!user) return;
    const stopWatching = watchSession(user.id, user.role);
    let stopped = false,
      inflight = false,
      lastReports = 0,
      lastOutputs = "";
    async function refresh(force = false) {
      if (inflight) return;
      inflight = true;
      try {
        const rows = await api("admin/jobs");
        if (stopped) return;
        const outputs = JSON.stringify(
          rows.map((j: Row) => [
            j.id,
            j.status,
            j.output?.reportId,
            j.output?.snapshotId,
            j.input?.snapshotId,
          ]),
        );
        if (lastOutputs && outputs !== lastOutputs)
          setSharingRefresh((n) => n + 1);
        if (force || outputs !== lastOutputs) {
          const [sn, r] = await Promise.all([
            api("admin/snapshots"),
            api("admin/reports"),
          ]);
          if (!stopped) {
            lastOutputs = outputs;
            setSnapshots(sn);
            setReports(r);
            lastReports = Date.now();
            setRun((old) => ({
              ...old,
              snapshotId: old.snapshotId || sn[0]?.id || "",
            }));
          }
        } else if (Date.now() - lastReports >= 15000) {
          // A revision or publication has no new worker job.
          const r = await api("admin/reports");
          if (!stopped) setReports(r);
          lastReports = Date.now();
        }
        if (!stopped) {
          setJobs(rows);
          setStale(false);
        }
      } catch {
        if (!stopped) setStale(true);
      } finally {
        inflight = false;
      }
    }
    const onFocus = () => {
      setSharingRefresh((n) => n + 1);
      void refresh(true);
    };
    const timer = setInterval(() => void refresh(), 2500);
    window.addEventListener("focus", onFocus);
    window.addEventListener("pageshow", onFocus);
    return () => {
      stopped = true;
      stopWatching();
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("pageshow", onFocus);
    };
  }, [user]);
  const input = (
    label: string,
    value: string,
    onChange: (s: string) => void,
    type = "text",
    required = false,
  ) => (
    <label className="field">
      {label}
      <input
        value={value || ""}
        onChange={(e) => onChange(e.target.value)}
        type={type}
        required={required}
      />
    </label>
  );
  if (checking || !user)
    return (
      <main className="login">
        <p>{checking ? "正在检查会话…" : error}</p>
      </main>
    );
  const selectedSnapshot = snapshots.find((s) => s.id === run.snapshotId);
  const statuses: string[] = selectedSnapshot?.statuses?.length
    ? selectedSnapshot.statuses
    : ["进行中"];
  const savedKrTable = sourceRecord?.data.tables?.keyResults;
  const sourceStatuses: string[] = sourceRecord?.data.catalog?.tables
    ?.find((table: Row) => table.table_id === savedKrTable?.id)
    ?.fields?.find(
      (field: Row) => field.field_id === savedKrTable?.fields?.status?.id,
    )
    ?.property?.options?.map((option: { name: string }) => option.name) ||
    snapshots[0]?.statuses || [
      "进行中",
      "等待中",
      "已确认",
      "待讨论",
      "待评定",
      "已中止",
    ];
  return (
    <div className="admin">
      <header>
        <div className="admin-brand">
          <a href="/">
            <span className="brand-symbol" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <b>OKR Dashboard</b>
          </a>
          <h1>管理后台</h1>
        </div>
        <div className="admin-account">
          <a
            className="button secondary"
            href="/dashboard?view=canvas"
            target="_blank"
            rel="noopener"
          >
            打开看板
          </a>
          <button
            className="secondary"
            onClick={() => action(signOut, "已退出")}
          >
            退出 {user.username}
          </button>
        </div>
      </header>
      <div className="admin-layout">
        <nav aria-label="后台导航">
          {(
            [
              "任务工作台",
              "报告管理",
              "同步记录",
              "数据源",
              "AI 模型",
              "AI 会话管理",
              "系统指令",
              "成员管理",
            ] as const
          ).map((t) => (
            <button
              key={t}
              aria-current={t === tab ? "page" : undefined}
              onClick={() => openTab(t)}
            >
              <Icon name={t} />
              {t}
            </button>
          ))}
        </nav>
        <main>
          {error && (
            <p role="alert" className="notice error">
              {error}
            </p>
          )}
          {message && (
            <p role="status" className="notice">
              {message}
            </p>
          )}
          <div hidden={tab !== "任务工作台"}>
            <Workbench
              key={user.id}
              active={tab === "任务工作台"}
              stale={stale}
              userId={user.id}
              source={
                sourceRecord
                  ? {
                      id: sourceRecord.id,
                      name: sourceRecord.name,
                      version: sourceRecord.version,
                    }
                  : undefined
              }
              instruction={instructionRecord || undefined}
              models={models.map((m) => ({
                id: m.id,
                name: m.name,
                version: m.version,
                model: m.data?.model,
              }))}
              snapshots={
                snapshots as {
                  id: string;
                  created_at: string;
                  statuses?: string[];
                }[]
              }
              reports={reports}
              jobs={jobs}
              weeklyActive={!!rules?.latest}
              sourceStatuses={sourceStatuses}
              sourceVersions={sourceVersions}
              busy={busy}
              enqueue={enqueue}
              retry={retry}
              navigate={openTab}
            >
              {tab === "任务工作台" && (
                <RuleSummary
                  api={api}
                  accountId={user.id}
                  view={() => openTab("话题与意图限制")}
                />
              )}
            </Workbench>
          </div>
          {tab === "数据源" && (
            <>
              <div className="section-heading">
                <div>
                  <h2>飞书数据源</h2>
                  <p>
                    配置四张业务表及字段。新配置同步成功后，才切换公开看板。
                  </p>
                </div>
                <div>
                  <button
                    type="submit"
                    form="data-source-form"
                    disabled={busy || !sourceLoaded}
                  >
                    保存配置
                  </button>
                  <button
                    className="secondary"
                    disabled={
                      busy ||
                      saveUnknown ||
                      sourceDirty ||
                      !sourceLoaded ||
                      !sourceRecord
                    }
                    onClick={() => sync(true)}
                  >
                    手动拉取数据
                  </button>
                </div>
              </div>
              <div
                className="notice"
                data-testid="source-save-state"
                role="status"
              >
                {!sourceLoaded
                  ? "数据源配置尚未加载。"
                  : saveUnknown
                    ? "保存结果待核实，当前输入已保留。"
                    : sourceDirty
                      ? "有未保存更改。请先点击“保存配置”，再拉取数据。"
                      : sourceRecord
                        ? `已保存 v${sourceRecord.version} · ${new Date(sourceRecord.created_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })} · 已映射 ${Object.values(savedSource.tables).reduce((count: number, table: any) => count + Object.keys(table.fields || {}).length, 0)} 个字段。`
                        : "尚未保存数据源配置。"}
                <p>“测试连接”只读取表结构，不会保存配置或字段映射。</p>
                {!sourceLoaded && (
                  <button
                    className="secondary"
                    disabled={busy}
                    onClick={() => action(reload, "配置已重新加载")}
                  >
                    重新加载配置
                  </button>
                )}
              </div>
              <SourceSharing
                key={sourceRecord?.id ?? "new"}
                api={api}
                configId={sourceRecord?.id}
                dirty={busy || saveUnknown || sourceDirty || !sourceLoaded}
                refreshKey={sharingRefresh}
              />
              <form
                id="data-source-form"
                onChange={() => {
                  edits.current++;
                }}
                onSubmit={submit(saveSource, "数据源已保存，请手动拉取数据")}
              >
                <section className="panel">
                  <h3>连接设置</h3>
                  <div className="grid">
                    {input(
                      "配置名称",
                      source.name,
                      (v) => setSource({ ...source, name: v }),
                      "text",
                      true,
                    )}
                    {input(
                      "Base / Wiki 链接",
                      source.url,
                      (v) => {
                        const next = structuredClone(source);
                        delete next.tables.logs.fields.filledAt
                          ?.verifiedFirstFill;
                        setSource({ ...next, url: v });
                        setCatalog(null);
                      },
                      "url",
                      true,
                    )}
                    {input(
                      "App ID",
                      source.appId,
                      (v) => setSource({ ...source, appId: v }),
                      "text",
                      true,
                    )}
                    {input(
                      source.secretConfigured
                        ? "App Secret（已配置，留空保留）"
                        : "App Secret",
                      source.secret,
                      (v) => setSource({ ...source, secret: v }),
                      "password",
                    )}
                  </div>
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    onClick={() =>
                      action(async () => {
                        setCatalog(
                          await api("admin/data-source/test", "POST", {
                            id: source.id,
                            url: source.url,
                            appId: source.appId,
                            secret: source.secret || undefined,
                          }),
                        );
                      }, "连接成功，请检查表和字段映射")
                    }
                  >
                    测试连接并读取表结构
                  </button>
                  <p className="muted">
                    为企业应用开通 Wiki /
                    多维表格读取权限，并授予目标资源访问权限。高级权限可能限制可见记录，请核对预览。
                  </p>
                </section>
                {roles.map((role) => {
                  const table = source.tables[role],
                    remote = catalog?.tables.find(
                      (t: Row) => t.table_id === table.id,
                    );
                  const update = (t: Row) =>
                    setSource({
                      ...source,
                      tables: { ...source.tables, [role]: t },
                    });
                  return (
                    <section className="panel" key={role}>
                      <h3>{roleNames[role]}</h3>
                      <div className="grid">
                        {catalog ? (
                          <SelectField
                            label="数据表"
                            value={table.id}
                            onChange={(id) =>
                              update({ id, fields: {}, progressUnit: "text" })
                            }
                          >
                            <option value="">选择数据表</option>
                            {catalog.tables.map((t: Row) => (
                              <option key={t.table_id} value={t.table_id}>
                                {t.name} · {t.table_id}
                              </option>
                            ))}
                          </SelectField>
                        ) : (
                          input("数据表", table.id, (id) => {
                            const fields = structuredClone(table.fields);
                            delete fields.filledAt?.verifiedFirstFill;
                            update({ ...table, id, fields });
                          })
                        )}
                        <SelectField
                          label={
                            role === "logs" ? "日志百分比单位" : "进度单位"
                          }
                          value={table.progressUnit}
                          onChange={(progressUnit) =>
                            update({ ...table, progressUnit })
                          }
                        >
                          <option value="text">源文本 / 已格式化百分比</option>
                          <option value="percent">数值 0—100</option>
                          <option value="ratio">比例 0—1</option>
                        </SelectField>
                      </div>
                      <div className="mapping">
                        {fieldKeys[role].map((key) => (
                          <label className="field" key={key}>
                            {fieldNames[key]}
                            <select
                              value={table.fields[key]?.id || ""}
                              onChange={(e) => {
                                const fields = { ...table.fields };
                                const f = remote?.fields.find(
                                  (x: Row) => x.field_id === e.target.value,
                                );
                                if (f)
                                  fields[key] = {
                                    id: f.field_id,
                                    type: f.type,
                                    ...(f.property?.table_id
                                      ? { targetTable: f.property.table_id }
                                      : {}),
                                  };
                                else delete fields[key];
                                update({ ...table, fields });
                              }}
                            >
                              <option value="">未映射</option>
                              {table.fields[key] &&
                                !remote?.fields.some(
                                  (f: Row) =>
                                    f.field_id === table.fields[key].id,
                                ) && (
                                  <option value={table.fields[key].id}>
                                    {table.fields[key].id}
                                  </option>
                                )}
                              {remote?.fields.map((f: Row) => (
                                <option
                                  key={f.field_id}
                                  value={f.field_id}
                                  disabled={key === "filledAt" && f.type !== 5}
                                >
                                  {f.field_name} · 类型 {f.type}
                                </option>
                              ))}
                            </select>
                          </label>
                        ))}
                      </div>
                      {role === "logs" && table.fields.filledAt && (
                        <label>
                          <input
                            type="checkbox"
                            checked={
                              table.fields.filledAt.verifiedFirstFill === true
                            }
                            onChange={(e) =>
                              update({
                                ...table,
                                fields: {
                                  ...table.fields,
                                  filledAt: {
                                    ...table.fields.filledAt,
                                    verifiedFirstFill: e.target.checked,
                                  },
                                },
                              })
                            }
                          />
                          已核实此字段记录首次写入有效正文的时刻，精确到秒或更细，时区明确，建空行和后续编辑不会改变归期。此字段只用于旧版留档，新规则按飞书记录创建时间统计。
                        </label>
                      )}
                      {remote?.preview && (
                        <details>
                          <summary>查看数据预览（最多 3 条）</summary>
                          <pre>{JSON.stringify(remote.preview, null, 2)}</pre>
                        </details>
                      )}
                    </section>
                  );
                })}
              </form>
            </>
          )}
          {tab === "同步记录" && (
            <>
              <div className="section-heading">
                <div>
                  <h2>同步记录</h2>
                  <p>
                    完整校验后发布关系图，失败保留上一份成功快照。
                    {rules?.latest &&
                      "「手动拉取数据」使用最新保存的配置，「立即同步」使用每日任务绑定的配置。"}
                  </p>
                </div>
                <button disabled={busy} onClick={() => sync()}>
                  手动拉取数据
                </button>
              </div>
              <WeekManagement
                rules={rules}
                setRules={setRules}
                statuses={sourceStatuses}
                retryTarget={retryTarget}
                models={models.map(({ id, name, version }) => ({
                  id,
                  name,
                  version,
                }))}
                instruction={instructionRecord || undefined}
                source={
                  sourceRecord && sourceLoaded
                    ? {
                        id: sourceRecord.id,
                        name: sourceRecord.name,
                        version: sourceRecord.version,
                      }
                    : null
                }
                request={api}
                reports={reports}
              />
              {rules?.latest && <h3>其他同步记录</h3>}
              <JobList
                jobs={jobs.filter(
                  (j) =>
                    j.kind === "sync" && !(rules?.latest && j.input?.purpose),
                )}
              />
              <h3>已保存快照</h3>
              <div className="panel">
                {snapshots.length ? (
                  snapshots.map((s) => (
                    <div key={s.id}>
                      <p>
                        <b>
                          {new Date(s.created_at).toLocaleString("zh-CN", {
                            timeZone: "Asia/Shanghai",
                          })}
                        </b>{" "}
                        · {s.id}
                        <br />
                        <span className="muted">{s.source}</span>
                      </p>
                      {!rules?.latest && s.time_gaps && (
                        <details>
                          <summary>
                            {s.time_gaps.count} 条非空日志的周五 07:00
                            统计归期待核实
                          </summary>
                          {s.time_gaps.reasons.join("、")}
                          。按业务日期提示需核对的截止日为
                          {s.time_gaps.cutoffs
                            .map((day: string | null) => day || "日期缺失")
                            .join("、")}
                          。 补填可能影响其他期次。按日报告仍可用。
                        </details>
                      )}
                    </div>
                  ))
                ) : (
                  <p>暂无快照。</p>
                )}
              </div>
            </>
          )}
          {tab === "AI 会话管理" && (
            <ChatAccessSettings
              api={api}
              accountId={user.id}
              initialTopics={openTopics}
            />
          )}
          {tab === "成员管理" && (
            <>
              <h2>成员管理</h2>
              <p>
                成员首次登录时必须修改初始密码。已有账号仅限本人凭当前密码在登录页改密。
              </p>
              <form
                className="panel"
                method="post"
                onSubmit={(event) => {
                  event.preventDefault();
                  const form = event.currentTarget;
                  const data = Object.fromEntries(new FormData(form));
                  form.reset();
                  action(async () => {
                    const member = await api("admin/members", "POST", data);
                    setMembers((old) => [member, ...old]);
                  }, "成员已创建");
                }}
              >
                <div className="grid">
                  <label className="field">
                    成员账号
                    <input
                      name="username"
                      required
                      maxLength={200}
                      autoComplete="off"
                    />
                  </label>
                  <label className="field">
                    初始密码
                    <input
                      name="password"
                      type="password"
                      placeholder="至少 12 个字符"
                      required
                      minLength={12}
                      maxLength={1000}
                      autoComplete="new-password"
                    />
                  </label>
                </div>
                <button disabled={busy}>创建成员</button>
              </form>
              <section className="panel">
                <h3>成员列表</h3>
                {!members.length && !busy && !error && <p>暂无成员。</p>}
                {members.map(({ id, username, enabled }) => (
                  <div className="row" key={id}>
                    <b>{username}</b>
                    <div>
                      <span className={enabled ? "badge succeeded" : "badge"}>
                        {enabled ? "已启用" : "已停用"}
                      </span>
                      {enabled && (
                        <button
                          className="secondary"
                          aria-label={`停用 ${username}`}
                          disabled={busy}
                          onClick={() => {
                            if (
                              !confirm(
                                `停用成员「${username}」？该账号将从所有设备退出，无法再次登录。`,
                              )
                            )
                              return;
                            action(async () => {
                              await api(`admin/members/${id}/disable`, "POST");
                              setMembers((old) =>
                                old.map((m) =>
                                  m.id === id ? { ...m, enabled: false } : m,
                                ),
                              );
                            }, "成员已停用");
                          }}
                        >
                          停用
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </section>
            </>
          )}
          {tab === "AI 模型" && (
            <>
              <h2>AI 模型</h2>
              <p>
                选择模型服务商，填写模型名称和 API key。自定义选项支持 OpenAI
                兼容接口。
              </p>
              <form
                className="panel"
                onSubmit={submit(async () => {
                  const saved = await api("admin/models", "POST", model);
                  setModels((old) => [saved, ...old]);
                  setModel({ ...saved.data, id: saved.id, apiKey: "" });
                  setRun((old) => ({
                    ...old,
                    modelId: old.modelId || saved.id,
                  }));
                }, "模型配置已保存")}
              >
                <label className="field">
                  模型服务商
                  <select
                    value={provider}
                    onChange={(e) => {
                      const p = modelProviders.find(
                        (p) => p.id === e.target.value,
                      )!;
                      setModel({
                        provider: p.id,
                        name: p.id === "custom" ? "" : p.name,
                        baseUrl: p.baseUrl,
                        model: "",
                        apiKey: "",
                      });
                    }}
                  >
                    {modelProviders.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="grid">
                  {input(
                    "连接名称",
                    model.name,
                    (v) => setModel({ ...model, name: v }),
                    "text",
                    true,
                  )}
                  <label className="field">
                    API 地址
                    <input
                      type="url"
                      required
                      readOnly={provider !== "custom"}
                      value={model.baseUrl}
                      onChange={(e) =>
                        setModel({
                          ...model,
                          baseUrl: e.target.value,
                          apiKey: "",
                        })
                      }
                    />
                  </label>
                  {input(
                    "模型名称",
                    model.model,
                    (v) => setModel({ ...model, model: v }),
                    "text",
                    true,
                  )}
                  {input(
                    canRetainKey ? "API key（已配置，留空保留）" : "API key",
                    model.apiKey,
                    (v) => setModel({ ...model, apiKey: v }),
                    "password",
                    !canRetainKey,
                  )}
                </div>
                {selectedProvider.docs && (
                  <p className="muted">
                    <a
                      href={selectedProvider.docs}
                      target="_blank"
                      rel="noopener"
                    >
                      官方接入说明 ↗
                    </a>{" "}
                    · 模型名称以该平台已开通的模型 ID 为准。
                  </p>
                )}
                {provider === "deepseek" && (
                  <label className="field">
                    DeepSeek 思考模式
                    <select
                      value={model.thinking || "disabled"}
                      onChange={(e) =>
                        setModel({ ...model, thinking: e.target.value })
                      }
                    >
                      <option value="disabled">标准分析（关闭深度思考）</option>
                      <option value="enabled">深度思考（耗时更长）</option>
                    </select>
                  </label>
                )}
                <button disabled={busy}>保存为新版本</button>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => setModel(initialModel)}
                >
                  新建连接
                </button>
              </form>
              <div className="panel">
                <h3>已保存的连接版本</h3>
                <p>默认对话模型仅用于首页对话，不影响周报和定时任务。</p>
                {!models.some((m) => m.defaultChat) && (
                  <p>尚未指定默认对话模型。</p>
                )}
                {models.map((m) => (
                  <div className="row" key={m.id}>
                    <div>
                      <b>{m.name}</b>
                      {m.defaultChat && (
                        <span className="badge succeeded">默认对话模型</span>
                      )}
                      <p className="muted">
                        {m.data.model} · v{m.version} · {m.data.baseUrl}
                      </p>
                    </div>
                    <div>
                      {!m.defaultChat && (
                        <button
                          className="secondary"
                          disabled={busy}
                          onClick={() =>
                            action(async () => {
                              const { id } = await api(
                                "admin/models/default-chat",
                                "POST",
                                { id: m.id },
                              );
                              setModels((old) =>
                                old.map((item) => ({
                                  ...item,
                                  defaultChat: item.id === id,
                                })),
                              );
                            }, "默认对话模型已更新")
                          }
                        >
                          设为默认对话模型
                        </button>
                      )}
                      <button
                        className="secondary"
                        onClick={() =>
                          setModel({
                            ...m.data,
                            provider:
                              m.data.provider || providerForUrl(m.data.baseUrl),
                            id: m.id,
                            apiKey: "",
                          })
                        }
                      >
                        载入编辑
                      </button>
                      <button
                        className="secondary"
                        disabled={busy}
                        onClick={() =>
                          action(
                            () =>
                              api("admin/models/test", "POST", { id: m.id }),
                            "模型连接成功",
                          )
                        }
                      >
                        测试连接
                      </button>
                    </div>
                  </div>
                ))}
                {!models.length && <p>尚未配置模型。</p>}
              </div>
              <p className="muted">Codex 订阅登录属于后续独立阶段。</p>
            </>
          )}
          <div hidden={tab !== "系统指令"}>
            <SystemInstructionEditor
              api={api}
              models={models}
              snapshots={snapshots}
              current={instructionRecord}
              initial={initialInstruction}
              onReload={() => action(reload, "系统指令已重新加载")}
              onSave={async (value) => {
                const saved = await api(
                  "admin/system-instruction",
                  "POST",
                  value,
                );
                setInstructionRecord(saved);
                setRun((old) => ({ ...old, workflowId: saved.id }));
                return saved;
              }}
            />
          </div>
          {tab === "报告管理" && (
            <>
              <h2>报告管理</h2>
              <p>指定输入快照并生成草稿，预览确认后发布到公开看板。</p>
              <form
                className="panel"
                onSubmit={submit(async () => {
                  const j = await api("admin/report-runs", "POST", run);
                  setJobs((old) => [j, ...old]);
                }, "报告生成任务已排队")}
              >
                <div className="grid">
                  <SelectField
                    label="输入快照"
                    required
                    value={run.snapshotId}
                    onChange={(snapshotId) => setRun({ ...run, snapshotId })}
                  >
                    <option value="">请选择</option>
                    {snapshots.map((s) => (
                      <option key={s.id} value={s.id}>
                        {new Date(s.created_at).toLocaleString("zh-CN")} ·{" "}
                        {s.id}
                      </option>
                    ))}
                  </SelectField>
                  <SelectField
                    label="模型连接"
                    required
                    value={run.modelId}
                    onChange={(modelId) => setRun({ ...run, modelId })}
                  >
                    <ModelOptions
                      models={
                        models as {
                          id: string;
                          name: string;
                          version: number;
                        }[]
                      }
                    />
                  </SelectField>
                  <div className="field">
                    <span>系统指令版本</span>
                    <span>
                      {instructionRecord
                        ? `v${instructionRecord.version} · 最近保存的系统指令`
                        : "尚未保存，请先在系统指令页面保存"}
                    </span>
                  </div>
                  {input(
                    "开始日期（上海时区）",
                    run.start,
                    (v) => setRun({ ...run, start: v }),
                    "date",
                    true,
                  )}
                  {input(
                    "结束日期（含）",
                    run.end,
                    (v) => setRun({ ...run, end: v }),
                    "date",
                    true,
                  )}
                </div>
                <fieldset>
                  <legend>KR 主表状态</legend>
                  <StatusChecks
                    options={statuses}
                    selected={run.statuses}
                    onChange={(statuses) => setRun({ ...run, statuses })}
                  />
                </fieldset>
                <button
                  disabled={
                    busy ||
                    !snapshots.length ||
                    !models.length ||
                    !instructionRecord
                  }
                >
                  生成报告草稿
                </button>
              </form>
              <ReportScheduleForm
                models={models.map((m) => ({
                  id: m.id,
                  name: m.name,
                  version: m.version,
                  model: m.data?.model,
                }))}
                statuses={selectedSnapshot?.statuses || ["进行中"]}
              />
              <JobList
                jobs={jobs.filter((j) => j.kind === "report")}
                reports={reports}
                busy={busy}
                onRetry={retry}
                onWeeklyRetry={
                  rules?.latest ? (id) => openTab("同步记录", id) : undefined
                }
              />
              {rules?.latest && rules.sourceKey && (
                <WeekPublications sourceKey={rules.sourceKey} request={api} />
              )}
              <h3>报告版本</h3>
              <ReportHistory
                key={reports.at(-1)?.id}
                reports={reports}
                request={api}
              />
            </>
          )}
        </main>
      </div>
    </div>
  );
}
function JobList({
  jobs,
  reports,
  busy,
  onRetry,
  onWeeklyRetry,
}: {
  jobs: Row[];
  reports?: ReportRow[];
  busy?: boolean;
  onRetry?: (id: string) => void;
  onWeeklyRetry?: (id: string) => void;
}) {
  const names: Record<string, string> = {
    queued: "排队中",
    running: "执行中",
    succeeded: "已完成",
    failed: "失败",
    interrupted: "已中断",
  };
  return (
    <div className="panel table-wrap">
      <table className={onRetry ? "report-jobs" : undefined}>
        <thead>
          <tr>
            <th>创建时间</th>
            <th>触发方式</th>
            <th>状态</th>
            <th>当前阶段</th>
            <th>结果</th>
            {onRetry && <th>操作</th>}
          </tr>
        </thead>
        <tbody>
          {jobs.map((j) => (
            <tr key={j.id}>
              <td data-label="创建时间">
                {new Date(j.created_at).toLocaleString("zh-CN", {
                  timeZone: "Asia/Shanghai",
                })}
              </td>
              <td data-label="触发方式">
                {j.input?.weekVersionId
                  ? j.input.weekUpdate
                    ? "周日志更新"
                    : onWeeklyRetry
                      ? "周日志"
                      : "周五周报"
                  : j.input?.purpose === "friday"
                    ? "周五采集"
                    : j.input?.scheduledAt
                      ? "定时"
                      : "手动"}
              </td>
              <td data-label="状态">
                <span className={"badge " + j.status}>
                  {j.output?.weekStatus === "gap"
                    ? "证据缺口"
                    : names[j.status] || j.status}
                </span>
              </td>
              <td data-label="当前阶段">{j.stage}</td>
              <td data-label="结果">
                <div>
                  {j.output?.reportId ? (
                    <a
                      href={`/preview/${reports?.find((r) => r.original_report_id === j.output.reportId)?.latest_report_id || j.output.reportId}`}
                    >
                      打开报告预览
                    </a>
                  ) : (
                    j.error || j.output?.snapshotId || "—"
                  )}
                  {!!j.saved_batches && (
                    <p className="muted">已保存 {j.saved_batches} 批分析结果</p>
                  )}
                </div>
              </td>
              {onRetry && (
                <td data-label="操作">
                  {["failed", "interrupted"].includes(j.status) ? (
                    <button
                      className="secondary"
                      disabled={busy}
                      onClick={() =>
                        j.input?.weekVersionId && onWeeklyRetry
                          ? onWeeklyRetry(j.id)
                          : onRetry(j.id)
                      }
                    >
                      {j.input?.weekVersionId && onWeeklyRetry
                        ? "查看执行记录"
                        : j.input?.syncBefore && !j.input?.snapshotId
                          ? "重新同步"
                          : j.saved_batches || j.error?.includes("超时")
                            ? "继续生成"
                            : "重试生成"}
                    </button>
                  ) : (
                    "—"
                  )}
                </td>
              )}
            </tr>
          ))}
          {!jobs.length && (
            <tr>
              <td colSpan={onRetry ? 6 : 5}>暂无执行记录。</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
