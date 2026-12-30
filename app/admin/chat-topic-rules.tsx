import { useEffect, useRef, useState } from "react";
import type { readChatPolicy, testChatPolicy } from "../../lib/chat-policy";

type Policy = Awaited<ReturnType<typeof readChatPolicy>>;
type Rule = Policy["draft"]["rules"][number];
export type RuleInput = Omit<Rule, "id" | "order">;
export type Trial = Awaited<ReturnType<typeof testChatPolicy>> & {
  question: string;
};

export function ruleChanges({ draft, published }: Policy) {
  return draft.rules.flatMap((rule) => {
    const old = published.rules.find((item) => item.id === rule.id);
    if (JSON.stringify(old) === JSON.stringify(rule)) return [];
    const retiring = !!old?.enabled && !rule.enabled;
    return [
      {
        rule,
        action: retiring
          ? "停用"
          : !old
            ? "新增"
            : !old.enabled && rule.enabled
              ? "启用"
              : "修改",
        examples: retiring ? old : rule,
      },
    ];
  });
}

const fields = {
  name: "规则名称",
  intent: "限制意图",
  positive: "应拦截示例",
  negative: "应允许示例",
  reply: "固定回复",
};
const sides = ["positive", "negative"] as const;

export function RuleEditor({
  rule,
  busy,
  save,
  cancel,
}: {
  rule?: Rule;
  busy: boolean;
  save: (rule: RuleInput) => void;
  cancel: () => void;
}) {
  const [invalid, setInvalid] = useState("");
  return (
    <form
      className="rule-form"
      onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const data = new FormData(form);
        const value = (name: string) => String(data.get(name));
        for (const [key, label] of Object.entries(fields)) {
          const error = !value(key).trim()
            ? "请填写" + label
            : key === "negative" &&
                value(key).trim() === value("positive").trim()
              ? "应允许示例不能与应拦截示例相同"
              : "";
          if (error) {
            setInvalid(error);
            (form.elements.namedItem(key) as HTMLElement).focus();
            return;
          }
        }
        setInvalid("");
        save({
          ...rule,
          name: value("name"),
          intent: value("intent"),
          positive: value("positive"),
          negative: value("negative"),
          reply: value("reply"),
          priority: Number(value("priority")),
          enabled: data.has("enabled"),
        });
      }}
    >
      <h3>{rule ? "编辑规则" : "新增规则"}</h3>
      <p>仅填写模拟材料。保存后须重新试测所有变更规则，确认发布后才生效。</p>
      <fieldset disabled={busy}>
        <label className="field">
          规则名称
          <input autoFocus name="name" required defaultValue={rule?.name} />
        </label>
        <div className="grid">
          <label className="field">
            优先级
            <input
              type="number"
              name="priority"
              required
              step="1"
              min={Number.MIN_SAFE_INTEGER}
              max={Number.MAX_SAFE_INTEGER}
              defaultValue={rule?.priority ?? 1}
            />
          </label>
          <label className="check">
            <input
              type="checkbox"
              name="enabled"
              defaultChecked={rule?.enabled ?? true}
            />
            启用规则
          </label>
        </div>
        <label className="field">
          限制意图
          <textarea name="intent" required defaultValue={rule?.intent} />
        </label>
        <div className="grid">
          {sides.map((key) => (
            <label key={key} className="field">
              {fields[key]}
              <textarea name={key} required defaultValue={rule?.[key]} />
            </label>
          ))}
        </div>
        <label className="field">
          固定回复
          <textarea name="reply" required defaultValue={rule?.reply} />
        </label>
        {invalid && (
          <p className="notice error" role="alert">
            {invalid}
          </p>
        )}
        <div className="access-actions">
          <button type="button" className="secondary" onClick={cancel}>
            取消编辑
          </button>
          <button>保存草稿</button>
        </div>
      </fieldset>
    </form>
  );
}

export function TopicRules({
  policy,
  busy,
  edit,
  test,
  trial,
}: {
  policy: Policy;
  busy: boolean;
  edit: (index: number, button: HTMLButtonElement) => void;
  test: (question: string) => void;
  trial?: Trial;
}) {
  const { draft, published, passed } = policy;
  const changes = ruleChanges(policy);
  const [question, setQuestion] = useState("");
  const result = useRef<HTMLDivElement>(null);
  useEffect(() => {
    result.current?.focus();
  }, [trial]);
  const selected = draft.rules.find((r) => r.id === trial?.ruleId);
  return (
    <>
      <section className="published-rules" aria-label="当前生效">
        <h3>当前生效 v{published.version}</h3>
        {published.rules.length === 0 && <p>暂无已发布规则。</p>}
        {published.rules.map((rule) => (
          <div className="published-rule" key={rule.id}>
            <div>
              <strong>
                #{rule.order} · {rule.name}
              </strong>
              <span className={rule.enabled ? "badge succeeded" : "badge"}>
                {rule.enabled ? "已启用" : "已停用"}
              </span>
              <span>优先级 {rule.priority}</span>
            </div>
            <p className="rule-text">限制意图 · {rule.intent}</p>
            <p className="rule-text">固定回复 · {rule.reply}</p>
          </div>
        ))}
      </section>
      <div className="section-heading">
        <h3>草稿 · 修订 {draft.revision}</h3>
        <button
          disabled={busy}
          onClick={(e) => edit(draft.rules.length, e.currentTarget)}
        >
          新增规则
        </button>
      </div>
      <p>
        高敏保护优先。多条规则命中时，优先级数字大的先匹配，同级取最早创建的一条。
      </p>
      <p>
        仅使用模拟问题，试测可能调用管理员设置的默认对话模型。不会查询业务数据、创建会话或写入记忆。
      </p>
      {!draft.rules.length && <p>尚未添加规则。</p>}
      {draft.rules.map((rule, index) => {
        const change = changes.find((c) => c.rule.id === rule.id);
        const examples = change?.examples ?? rule;
        return (
          <section className="topic-rule" key={rule.id} aria-label={rule.name}>
            <div className="section-heading">
              <h3>
                #{rule.order} · {rule.name}
              </h3>
              <button
                className="secondary"
                disabled={busy}
                onClick={(e) => edit(index, e.currentTarget)}
              >
                编辑规则
              </button>
            </div>
            <p>
              草稿{rule.enabled ? "启用" : "停用"} · 优先级 {rule.priority}
              {change && (
                <span className="badge pending">{change.action}待发布</span>
              )}
            </p>
            <p className="rule-text">{rule.intent}</p>
            <strong>固定回复</strong>
            <p className="rule-text">{rule.reply}</p>
            {change?.action === "停用" && (
              <p>
                请试测生效版本的原正反例，核实本条退出匹配。其他规则仍可命中。
              </p>
            )}
            {sides.map((side) => (
              <div className="rule-example" key={side}>
                <div>
                  <strong>{fields[side]}</strong>
                  <div className="rule-text">{examples[side]}</div>
                </div>
                {change && (
                  <span>
                    {passed.includes(rule.id + ":" + side)
                      ? "已通过"
                      : "待试测"}
                  </span>
                )}
                <button
                  className="secondary"
                  disabled={busy}
                  onClick={() => test(examples[side])}
                >
                  {side === "positive" ? "试测正例" : "试测反例"}
                </button>
              </div>
            ))}
          </section>
        );
      })}
      <form
        className="rule-form"
        onSubmit={(e) => {
          e.preventDefault();
          test(question);
        }}
      >
        <h3>试测草稿</h3>
        <label className="field">
          模拟问题
          <textarea
            disabled={busy}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
          />
        </label>
        <button className="secondary" disabled={busy || !question.trim()}>
          开始试测
        </button>
      </form>
      {trial && (
        <div
          className={
            "notice" + (trial.matchedExpectation === false ? " error" : "")
          }
          role="status"
          tabIndex={-1}
          ref={result}
        >
          <strong>
            {selected
              ? "拦截 · 命中 #" + selected.order + " " + selected.name
              : "放行 · 未命中规则"}
          </strong>
          <div className="rule-text">{trial.question}</div>
          {selected && (
            <>
              <strong>固定回复</strong>
              <div className="rule-text">{trial.reply}</div>
            </>
          )}
          {trial.matchedExpectation === false
            ? "未符合预期，请检查规则后重新试测。"
            : trial.matchedExpectation
              ? "符合预期"
              : "自定义问题不计入示例通过数"}
        </div>
      )}
    </>
  );
}
