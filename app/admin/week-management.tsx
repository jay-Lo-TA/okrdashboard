import { useEffect, useState, type ComponentProps } from "react";
import type {
  WeekPeriod,
  WeekRule,
  WeekSettings,
  planWeekRule,
} from "../../lib/week-calendar";
import { SelectField, StatusChecks } from "./fields";
import { SyncSchedule } from "./sync-schedule";
import {
  duration,
  minute,
  periodLabel,
  History,
  type Audit,
  type Submit,
} from "./week-display";
import { TaskPanel, type Tasks } from "./week-tasks";
import { SupplementPanel, type Supplements } from "./week-supplements";
import "./week-management.css";

export type RuleState = {
  sourceKey: string | null;
  baseVersion: string | null;
  latest: WeekRule | null;
  current: WeekPeriod | null;
  history: Audit<WeekRule>[];
};
type Request = <T>(path: string, method?: string, body?: unknown) => Promise<T>;
type Props = Omit<ComponentProps<typeof SyncSchedule>, "request"> & {
  request: Request;
  statuses: string[];
  rules: RuleState | null;
  setRules: (data: RuleState) => void;
};

const sections = ["任务与执行", "统计周设置", "补填复核"] as const;
const endpoint = "admin/week-rules";
const errorText = (e: unknown) =>
  e instanceof Error && !(e instanceof TypeError) && !(e instanceof SyntaxError)
    ? e.message
    : "连接中断，请检查网络后刷新统计周。";

export function WeekManagement({ rules, setRules, statuses, ...props }: Props) {
  const { request } = props;
  const [section, setSection] =
    useState<(typeof sections)[number]>("任务与执行");
  const [tasks, setTasks] = useState<Tasks>();
  const [supplements, setSupplements] = useState<Supplements>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [revision, setRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  const view = rules?.latest ? section : "统计周设置";
  const sourceKey = rules?.sourceKey;
  useEffect(() => {
    if (saving) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        if (view === "统计周设置") {
          const data = await request<RuleState>(endpoint);
          if (!stopped) setRules(data);
        } else {
          const data =
            view === "任务与执行"
              ? await request<Tasks>("admin/week-tasks")
              : await request<Supplements>("admin/week-supplements");
          if (stopped) return;
          if (
            data.sourceKey !== sourceKey ||
            ("configured" in data && !data.configured)
          ) {
            const state = await request<RuleState>(endpoint);
            if (stopped) return;
            setRules(state);
            throw new Error("统计周或来源已变更，请刷新后核对。");
          }
          if ("runs" in data) {
            setTasks(data);
            timer = setTimeout(() => void load(), 15000);
          } else setSupplements(data);
        }
      } catch (e) {
        if (!stopped) setError(errorText(e));
      } finally {
        if (!stopped) setLoading(false);
      }
    }
    void load();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [request, saving, revision, setRules, sourceKey, view]);

  function refresh(next = section) {
    setError("");
    setNotice("");
    setLoading(true);
    setSection(next);
    setRevision(revision + 1);
  }
  const submit: Submit = (path, body, message) => {
    setSaving(true);
    setError("");
    setNotice("");
    request<{ rule?: WeekRule }>(path, "POST", body)
      .then(({ rule }) => {
        setNotice(message);
        if (path === endpoint && rules && rule) {
          setRules({ ...rules, latest: rule, baseVersion: rule.ruleVersion });
          setSection("任务与执行");
        }
      })
      .catch((e) => setError(errorText(e)))
      .finally(() => {
        setLoading(true);
        setSaving(false);
      });
  };
  const busy = saving || loading;
  const current =
    view === "任务与执行" && tasks ? tasks.current : rules?.current;
  return (
    <>
      <section className="panel week-management" aria-label="统计周管理">
        <div className="week-line">
          <h3>{rules?.latest ? "统计周管理" : "统计周设置"}</h3>
          <button
            className="secondary"
            disabled={busy}
            onClick={() => refresh()}
          >
            刷新统计周
          </button>
        </div>
        {current && (
          <div className="week-current">
            <strong>当期 · {periodLabel(current)}</strong>
            <div>
              {minute(current.start)} 起 · 应填 KR{" "}
              {current.statuses === "all"
                ? "全部状态"
                : current.statuses.join("、")}
            </div>
          </div>
        )}
        {view === "任务与执行" &&
          rules?.latest &&
          current &&
          current.ruleNumber < rules.latest.ruleNumber && (
            <p>下一期　{describeRule(rules.latest)}</p>
          )}
        <p>时间均为北京时间。统计区间含起点，不含截止点。</p>
        {rules?.latest && (
          <div className="queue-tabs" role="group" aria-label="统计周管理分区">
            {sections.map((name) => (
              <button
                key={name}
                aria-pressed={view === name}
                disabled={saving}
                onClick={() => refresh(name)}
              >
                {name}
              </button>
            ))}
          </div>
        )}
        {error && (
          <p className="notice error" role="alert">
            {error}
          </p>
        )}
        {(busy || notice) && (
          <p role="status" className="notice">
            {saving ? "正在提交…" : loading ? "正在读取统计周…" : notice}
          </p>
        )}
        <fieldset className="week-controls" disabled={busy}>
          {view === "统计周设置" &&
            rules &&
            (sourceKey ? (
              <RuleEditor
                key={
                  (rules.baseVersion || sourceKey) + (rules.current?.end || "")
                }
                rules={rules}
                statuses={statuses}
                request={request}
                submit={submit}
                onPreview={() => setError("")}
              />
            ) : (
              <p>
                请先在「数据源」保存飞书配置并手动拉取。完成后刷新统计周，即可预览首期。
              </p>
            ))}
          {view === "任务与执行" && tasks?.sourceKey === sourceKey && tasks && (
            <TaskPanel {...props} data={tasks} submit={submit} />
          )}
          {view === "补填复核" &&
            supplements?.sourceKey === sourceKey &&
            supplements && (
              <SupplementPanel data={supplements} submit={submit} />
            )}
        </fieldset>
      </section>
      {rules && !rules.latest && <SyncSchedule {...props} />}
    </>
  );
}

const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
function describeRule(rule: WeekRule) {
  return (
    <>
      {rule.ruleNumber ? "规则 v" + rule.ruleNumber : "旧版规则"} ·{" "}
      {weekdays[rule.weekday]} {rule.time} ·{" "}
      {rule.statuses === "all" ? "全部状态" : rule.statuses.join("、")}
      {rule.ruleNumber > 0 && (
        <>
          <br />
          {minute(rule.effectiveAt)} 生效 · {minute(rule.firstCutoff)} 首次截止
          · {rule.transition && "过渡期 "}
          {duration(rule.durationMinutes)}
        </>
      )}
    </>
  );
}

function RuleEditor({
  rules,
  statuses,
  request,
  submit,
  onPreview,
}: Pick<Props, "statuses" | "request"> & {
  rules: RuleState;
  submit: Submit;
  onPreview: () => void;
}) {
  const { latest, sourceKey, baseVersion } = rules;
  const [settings, setSettings] = useState<WeekSettings>(() => ({
    weekday: latest?.weekday ?? 5,
    time: latest?.time ?? "07:00",
    statuses: latest?.statuses ?? ["进行中"],
  }));
  const [preview, setPreview] = useState<ReturnType<typeof planWeekRule>>();
  const [choice, setChoice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const body = { sourceKey, baseVersion, ...settings };
  const options = [
    ...new Set([
      "进行中",
      ...statuses.filter((s) => s?.trim()),
      ...(latest && latest.statuses !== "all" ? latest.statuses : []),
    ]),
  ];
  function edit(patch: Partial<WeekSettings>) {
    setSettings({ ...settings, ...patch });
    setPreview(undefined);
    setError("");
  }
  function plan() {
    onPreview();
    setBusy(true);
    setError("");
    setPreview(undefined);
    request<ReturnType<typeof planWeekRule>>(
      endpoint + "/preview",
      "POST",
      body,
    )
      .then((data) => {
        setPreview(data);
        setChoice(data.defaultCutoff);
      })
      .catch((e) => setError(errorText(e)))
      .finally(() => setBusy(false));
  }
  return (
    <>
      {latest ? (
        <p>
          <strong>已保存</strong>　{describeRule(latest)}
        </p>
      ) : (
        <p>
          先预览首期，确认启用后在这里管理每日同步、周采集和 AI
          出稿。原有草稿和已发布统计保持不变。
        </p>
      )}
      <p>
        按飞书记录创建时间判断是否按时填写，空白日志也计入。一个应填 KR
        只计一次。
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          plan();
        }}
      >
        <fieldset className="week-controls" disabled={busy}>
          <div className="grid">
            <SelectField
              label="截止星期"
              value={settings.weekday}
              onChange={(v) => edit({ weekday: Number(v) })}
            >
              {[1, 2, 3, 4, 5, 6, 0].map((i) => (
                <option key={i} value={i}>
                  {weekdays[i]}
                </option>
              ))}
            </SelectField>
            <label className="field">
              截止时间
              <input
                type="time"
                required
                value={settings.time}
                onChange={(e) => edit({ time: e.target.value })}
              />
            </label>
          </div>
          <fieldset>
            <legend>应填 KR 状态</legend>
            <label className="check">
              <input
                type="checkbox"
                checked={settings.statuses === "all"}
                onChange={(e) =>
                  edit({ statuses: e.target.checked ? "all" : ["进行中"] })
                }
              />
              全部状态
            </label>
            {settings.statuses !== "all" && (
              <StatusChecks
                options={options}
                selected={settings.statuses}
                onChange={(s) => edit({ statuses: s })}
              />
            )}
          </fieldset>
          {!settings.statuses.length && (
            <p role="alert">请至少选择一种应填状态。</p>
          )}
          <button
            className="secondary"
            disabled={!settings.statuses.length || !settings.time}
          >
            {busy ? "正在预览…" : "预览统计期"}
          </button>
        </fieldset>
      </form>
      {error && (
        <p role="alert" className="notice error">
          {error}
        </p>
      )}
      {preview &&
        (preview.changed ? (
          <fieldset className="week-preview">
            <legend>首次截止时间</legend>
            <p>
              {preview.current
                ? "当前期按原计划结束，已排队采集时间不变。"
                : "首期按预览区间统计。"}
              新规则从 {minute(preview.effectiveAt)} 开始。
            </p>
            {preview.candidates.map((c) => (
              <label key={c.firstCutoff} className="week-option">
                <input
                  type="radio"
                  name="firstCutoff"
                  checked={choice === c.firstCutoff}
                  onChange={() => setChoice(c.firstCutoff)}
                />
                <span>
                  {minute(c.firstCutoff)} · {c.transition ? "过渡期 " : "首期 "}
                  {duration(c.durationMinutes)}
                </span>
              </label>
            ))}
            <p>过渡期不足 24 小时的选项已排除。首次截止后每 7 天一期。</p>
            <button
              onClick={() => {
                setPreview(undefined);
                submit(
                  endpoint,
                  {
                    ...body,
                    effectiveAt: preview.effectiveAt,
                    firstCutoff: choice,
                  },
                  latest
                    ? "已保存规则变更。"
                    : "已启用统计周，请核对任务设置。",
                );
              }}
            >
              {latest ? "保存规则变更" : "确认启用统计周"}
            </button>
          </fieldset>
        ) : (
          <p role="status">设置未变，无需新增规则版本。</p>
        ))}
      {latest && (
        <History
          title="规则变更历史"
          items={rules.history}
          describe={describeRule}
        />
      )}
    </>
  );
}
