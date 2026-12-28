import { useState, type ReactNode } from "react";
import type { WeekPeriod } from "../../lib/week-calendar";
import { beijingTime, duration } from "../../public/report-format.js";
export { duration };

export type Submit = (path: string, body: object, success: string) => void;
export type Audit<T> = {
  actorName: string;
  at: string;
  before: T | null;
  after: T;
  action?: string;
};

export const stamp = (value?: string | null) =>
  value ? beijingTime(value, "second") : "—";
export const minute = (value: string) => stamp(value).slice(0, 16);

export function periodLabel(p: WeekPeriod) {
  return [
    minute(p.end) + " 截止",
    p.ruleNumber ? "规则 v" + p.ruleNumber : "旧版规则",
    p.transition && "过渡期",
    duration(p.durationMinutes),
  ]
    .filter(Boolean)
    .join(" · ");
}

export function WeekList<T>({
  items,
  render,
}: {
  items: T[];
  render: (item: T, index: number) => ReactNode;
}) {
  const [count, setCount] = useState(8);
  return (
    <>
      {items.slice(0, count).map(render)}
      {count < items.length && (
        <button className="queue-more" onClick={() => setCount(count + 16)}>
          显示更多（剩余 {items.length - count} 条）
        </button>
      )}
    </>
  );
}

const actions: Record<string, string> = {
  "task-settings": "任务设置",
  "task-model": "绑定模型与指令",
  "task-run": "手动执行",
  "task-retry": "失败重试",
  "task-update": "主动更新",
  publish: "发布周报",
  "set-current": "设为当前周报",
};

export function History<T>({
  title,
  items,
  describe,
}: {
  title: string;
  items: Audit<T>[];
  describe: (value: T) => ReactNode;
}) {
  return (
    <details className="week-history">
      <summary>
        {title}（{items.length}）
      </summary>
      {!items.length && <p>暂无记录。</p>}
      <WeekList
        items={items}
        render={(item, i) => (
          <article key={item.at + i}>
            <strong>
              {item.actorName} · {stamp(item.at)}{" "}
              {item.action && actions[item.action]}
            </strong>
            <div>变更前　{item.before ? describe(item.before) : "未设置"}</div>
            <div>变更后　{describe(item.after)}</div>
          </article>
        )}
      />
    </details>
  );
}
