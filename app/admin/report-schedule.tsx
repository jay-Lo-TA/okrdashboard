"use client";
import { sessionFetch } from "../../public/session.js";
import { useEffect, useState } from "react";
import { reportScheduleSchema, type ReportSchedule } from "../../lib/types";
import { ModelOptions, SelectField, StatusChecks } from "./fields";
import { defaultReportSchedule } from "../../lib/schedule-time";

type Model = { id: string; name: string; version: number };
export function ReportScheduleForm({
  models,
  statuses,
}: {
  models: Model[];
  statuses: string[];
}) {
  const [config, setConfig] = useState<ReportSchedule>(defaultReportSchedule);
  const [loaded, setLoaded] = useState(false),
    [saving, setSaving] = useState(false);
  const [next, setNext] = useState<string | null>(null),
    [error, setError] = useState(""),
    [message, setMessage] = useState("");
  async function load() {
    try {
      const r = await sessionFetch("/api/admin/report-schedule", {
        cache: "no-store",
      });
      if (!r.ok) throw new Error("读取失败");
      const data = await r.json();
      const value = reportScheduleSchema.parse(data.config);
      setConfig(value);
      setNext(data.next_run_at);
      setLoaded(true);
      setError("");
    } catch {
      setError("定时设置读取失败，请重试");
    }
  }
  useEffect(() => {
    void load();
  }, []);
  useEffect(() => {
    if (!loaded) return;
    let stopped = false;
    const timer = setInterval(async () => {
      try {
        const response = await sessionFetch("/api/admin/report-schedule", {
          cache: "no-store",
        });
        if (!response.ok) return;
        const data = await response.json();
        if (!stopped) setNext(data.next_run_at);
      } catch {
        /* Keep the last known schedule while temporarily offline. */
      }
    }, 15000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [loaded]);
  const set = (patch: Partial<ReportSchedule>) => {
    setConfig((old) => ({ ...old, ...patch }));
    setMessage("");
  };
  return (
    <details className="panel report-schedule">
      <summary>定时生成草稿</summary>
      <p>
        这里按日期生成草稿，生成后仍需预览并发布。执行时间使用北京时间。周采集在「同步记录」中单独设置。
      </p>
      {!loaded ? (
        <button type="button" className="secondary" onClick={load}>
          重新读取定时设置
        </button>
      ) : (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            const parsed = reportScheduleSchema.safeParse(config);
            if (!parsed.success) {
              setError("请检查时间、模型和 KR 状态");
              return;
            }
            setSaving(true);
            setError("");
            setMessage("");
            try {
              const r = await sessionFetch("/api/admin/report-schedule", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(parsed.data),
              });
              const data = await r.json();
              if (!r.ok) throw new Error(data.error || "保存失败");
              setConfig(data.config);
              setNext(data.next_run_at);
              setMessage(
                config.enabled
                  ? "定时生成已启用；只生成草稿，预览后手动发布。"
                  : "定时生成已关闭。",
              );
            } catch (e) {
              setError(e instanceof Error ? e.message : "保存失败");
            } finally {
              setSaving(false);
            }
          }}
        >
          <fieldset disabled={saving}>
            <label className="check">
              <input
                type="checkbox"
                checked={config.enabled}
                onChange={(e) => set({ enabled: e.target.checked })}
              />
              启用定时生成
            </label>
            <div className="grid">
              <SelectField
                label="执行频率"
                value={config.frequency}
                onChange={(value) =>
                  set({ frequency: value as ReportSchedule["frequency"] })
                }
              >
                <option value="weekly">每周</option>
                <option value="daily">每天</option>
              </SelectField>
              {config.frequency === "weekly" && (
                <SelectField
                  label="执行星期"
                  value={config.weekday}
                  onChange={(value) => set({ weekday: Number(value) })}
                >
                  {["日", "一", "二", "三", "四", "五", "六"].map((day, i) => (
                    <option key={day} value={i}>
                      星期{day}
                    </option>
                  ))}
                </SelectField>
              )}
              <label className="field">
                执行时间（上海时区）
                <input
                  type="time"
                  required
                  value={config.time}
                  onChange={(e) => set({ time: e.target.value })}
                />
              </label>
              <SelectField
                label="定时统计范围"
                value={config.period}
                onChange={(value) =>
                  set({ period: value as ReportSchedule["period"] })
                }
              >
                <option value="previousWeek">上一个完整自然周</option>
                <option value="currentWeek">当前自然周（截至本次读取）</option>
                <option value="last7days">最近七天（含执行当天）</option>
              </SelectField>
              <SelectField
                label="定时使用的模型"
                required={config.enabled}
                value={config.modelId}
                onChange={(modelId) => set({ modelId })}
              >
                <ModelOptions models={models} />
              </SelectField>
            </div>
            <label className="check">
              <input
                type="checkbox"
                checked={config.syncBefore}
                onChange={(e) => set({ syncBefore: e.target.checked })}
              />
              生成前同步飞书；同步失败则停止本次生成
            </label>
            <p className="muted">
              {config.syncBefore
                ? "执行时固定当前数据源配置，同步成功后分析新快照。"
                : "使用执行时最近一次成功同步的活动快照。"}
              系统指令使用触发时最近保存的版本。
            </p>
            <div role="group" aria-label="定时 KR 状态">
              <StatusChecks
                options={[...new Set([...statuses, ...config.statuses])]}
                selected={config.statuses}
                onChange={(statuses) => set({ statuses })}
              />
            </div>
            <button>保存定时设置</button>
          </fieldset>
          <p className="muted">
            {next
              ? `下次执行：${new Date(next).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}`
              : "当前未启用定时生成。"}
            服务重启后恢复设置，错过的执行点只补一次。关闭后已排队任务继续执行。
          </p>
        </form>
      )}
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
      {message && (
        <p className="notice" role="status">
          {message}
        </p>
      )}
    </details>
  );
}
