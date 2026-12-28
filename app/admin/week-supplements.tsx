import { useState } from "react";
import type { WeekPeriod } from "../../lib/week-calendar";
import type { SupplementLog } from "../../lib/week-supplements";
import {
  History,
  WeekList,
  stamp,
  minute,
  periodLabel,
  type Audit,
  type Submit,
} from "./week-display";

type Review = {
  recordId: string;
  decision: "confirm" | "reject" | null;
  target: WeekPeriod | null;
};
type Item = SupplementLog &
  Omit<Review, "target"> & {
    createdAt: string;
    observedAt: string;
    snapshotId: string;
    periodStart: string;
    reviewBy: string;
    reviewedAt: string | null;
    targetCutoffDate: string | null;
    canReview: boolean;
    issue: "conflict" | "missing" | "unverified_source" | null;
    expired: boolean;
    targets: WeekPeriod[];
  };
export type Supplements = {
  sourceKey: string;
  items: Item[];
  history: Audit<Review>[];
};
const result = (decision: Review["decision"]) =>
  decision === "confirm"
    ? "已确认补填"
    : decision === "reject"
      ? "待核实 · 已否定补填"
      : "待核实";

export function SupplementPanel({
  data,
  submit,
}: {
  data: Supplements;
  submit: Submit;
}) {
  const [choices, setChoices] = useState<Record<string, string>>({});
  const { sourceKey, items, history } = data;
  const pending = items.filter((item) => item.canReview && item.targets.length);
  const others = items.filter(
    (item) => !item.canReview || !item.targets.length,
  );
  function row(item: Item) {
    const { recordId, targets } = item;
    const selected =
      targets.length === 1 ? targets[0].cutoffDate : choices[recordId];
    return (
      <article className="week-log" key={recordId}>
        <strong>
          {item.author || "未填写作者"} · {result(item.decision)}{" "}
          {item.expired && "· 已逾期"}
        </strong>
        <p>
          日志 {recordId} · 关联 KR {item.krIds.join("、") || "无"}
        </p>
        <div className="week-body">{item.body || "日志正文为空"}</div>
        <p>
          填报日期 {item.businessDate} · 飞书创建 {stamp(item.createdAt)}
        </p>
        <p>
          创建期 {minute(item.periodStart)} 起，复核截止 {minute(item.reviewBy)}
        </p>
        <details>
          <summary>首次观测</summary>
          {stamp(item.observedAt)} · 快照 {item.snapshotId}
        </details>
        {item.issue && (
          <p className="week-problem">
            创建证据异常 ·{" "}
            {
              {
                conflict: "创建时间冲突",
                missing: "缺少创建时间",
                unverified_source: "来源未核实",
              }[item.issue]
            }
          </p>
        )}
        {item.reviewedAt && (
          <p>
            {stamp(item.reviewedAt)} 已复核{" "}
            {item.targetCutoffDate &&
              "· 归属 " + item.targetCutoffDate + " 截止期"}
          </p>
        )}
        {item.canReview &&
          (targets.length ? (
            <>
              <fieldset>
                <legend>
                  {targets.length > 1 ? "填报日跨期，请指定归属" : "补填归属"}
                </legend>
                {targets.map((p) => (
                  <label className="week-option" key={p.cutoffDate}>
                    <input
                      type="radio"
                      name={"target-" + recordId}
                      checked={selected === p.cutoffDate}
                      onChange={() =>
                        setChoices({ ...choices, [recordId]: p.cutoffDate })
                      }
                    />
                    <span>
                      {periodLabel(p)}
                      <br />
                      {minute(p.start)} 起
                    </span>
                  </label>
                ))}
              </fieldset>
              <div className="week-actions">
                <button
                  disabled={!selected}
                  onClick={() =>
                    submit(
                      "admin/week-supplements",
                      {
                        sourceKey,
                        recordId,
                        decision: "confirm",
                        targetCutoffDate: selected,
                      },
                      "已确认补填，冻结填写率保持不变。",
                    )
                  }
                >
                  确认补填
                </button>
                <button
                  className="secondary"
                  onClick={() =>
                    submit(
                      "admin/week-supplements",
                      { sourceKey, recordId, decision: "reject" },
                      "已否定补填，记录保持待核实。",
                    )
                  }
                >
                  不属于补填
                </button>
              </div>
            </>
          ) : (
            <p>填报日期无对应历史统计期，保持待核实。</p>
          ))}
      </article>
    );
  }
  return (
    <section aria-label="补填复核">
      <h3>待复核（{pending.length}）</h3>
      <p>
        补填候选不计入任何一期按时填写。确认后单列在归属期，否定或逾期仍为待核实。提交后无法再次复核。
      </p>
      {!pending.length && <p>暂无待复核的补填记录。</p>}
      <WeekList items={pending} render={row} />
      <details className="week-history">
        <summary>已复核与待核实记录（{others.length}）</summary>
        <WeekList items={others} render={row} />
      </details>
      <History
        title="补填复核历史"
        items={history}
        describe={(event) =>
          [
            event.recordId,
            result(event.decision),
            event.target && periodLabel(event.target),
          ]
            .filter(Boolean)
            .join(" · ")
        }
      />
    </section>
  );
}
