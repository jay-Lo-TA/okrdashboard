import assert from "node:assert/strict";
import test from "node:test";
import {
  defaultRules,
  rulesFromSchema,
  rulesSchema,
  schemaFromRules,
} from "../lib/instruction-rules";
import { defaultOutputSchema } from "../lib/output-contract";
import { compileOutputSchema } from "../lib/output-schema";

test("初始规则使用三类例会重点和四类逐 KR 信号，未填报固定由程序填充", () => {
  const { meeting, signals } = rulesFromSchema();
  assert.deepEqual(meeting, defaultRules.meeting);
  assert.deepEqual(
    [meeting.risks, meeting.resources, meeting.changes].map((r) => [
      r.maxItems,
      r.maxLength,
    ]),
    [
      [5, 80],
      [3, 60],
      [3, 60],
    ],
  );
  assert.deepEqual(
    [signals.delay, signals.resources, signals.conflict, signals.risk].map(
      (r) => r.maxLength,
    ),
    [80, 80, 80, 100],
  );
  const schema = schemaFromRules(defaultRules);
  const { meetingFocus } = compileOutputSchema(schema);
  const item = { text: "字".repeat(80), krIds: ["k1"], evidenceIds: ["l1"] };
  const output = {
    missing: [],
    risks: Array(5).fill(item),
    resources: [],
    changes: [],
  };
  assert.equal(meetingFocus(output), true);
  assert.equal(meetingFocus({ ...output, missing: [item] }), false);
  assert.equal(meetingFocus({ ...output, risks: Array(6).fill(item) }), false);
  assert.equal(meetingFocus({ ...output, resources: [item] }), false);
});

test("各栏字数、条数和分析要求独立往返，保留旧结构的其他约束且不改原版本", () => {
  const legacy = JSON.parse(JSON.stringify(defaultOutputSchema));
  const fields = legacy.krAnalysis.properties.items.items.properties;
  fields.summary.maxLength = 350;
  fields.signals.properties.risk.description = "只保留明确风险";
  legacy.meetingFocus.properties.resources.items.properties.text.minLength = 5;
  const original = structuredClone(legacy);
  const rules = rulesFromSchema(legacy);
  assert.equal(rules.signals.risk.description, "只保留明确风险");
  assert.equal(rules.meeting.risks.maxItems, 40);
  rules.meeting.resources = {
    maxLength: 35,
    maxItems: 1,
    description: "具体协作需求",
  };
  rules.signals.resources.maxLength = 25;
  const schema = schemaFromRules(rules, legacy);
  assert.deepEqual(rulesFromSchema(schema), rules);
  assert.deepEqual(legacy, original);
  const focus = (schema.meetingFocus as any).properties;
  assert.deepEqual(focus.missing, legacy.meetingFocus.properties.missing);
  assert.deepEqual(focus.risks, legacy.meetingFocus.properties.risks);
  assert.equal(focus.resources.items.properties.text.minLength, 5);
  assert.equal(
    (schema.krAnalysis as any).properties.items.items.properties.summary
      .maxLength,
    350,
  );
  assert.doesNotThrow(() => compileOutputSchema(schema));
});

test("拒绝空白、超长要求、非法整数范围、增设未填报和逐 KR 条数", () => {
  for (const patch of [
    { description: "  " },
    { description: "字".repeat(2001) },
    { maxLength: 2 },
    { maxLength: 2001 },
    { maxLength: 4.5 },
    { maxItems: 0 },
    { maxItems: 41 },
    { maxItems: 1.5 },
  ]) {
    const rules = structuredClone(defaultRules);
    Object.assign(rules.meeting.changes, patch);
    assert.equal(rulesSchema.safeParse(rules).success, false);
    assert.throws(() => schemaFromRules(rules));
  }
  const rules = structuredClone(defaultRules);
  assert.equal(
    rulesSchema.safeParse({
      ...rules,
      meeting: { ...rules.meeting, missing: rules.meeting.risks },
    }).success,
    false,
  );
  Object.assign(rules.signals.delay, { maxItems: 1 });
  assert.equal(rulesSchema.safeParse(rules).success, false);
});

test("旧版下限与新上限冲突时拒绝长度或条数倒置，信号必须允许填写未提及", () => {
  const legacy = JSON.parse(JSON.stringify(defaultOutputSchema));
  const risk = legacy.meetingFocus.properties.risks;
  risk.minItems = 6;
  const check = () =>
    compileOutputSchema(schemaFromRules(defaultRules, legacy));
  assert.throws(check, /risks.*最小值不能超过最大值/);
  risk.minItems = 0;
  risk.items.properties.text.minLength = 81;
  assert.throws(check, /text.*最小值不能超过最大值/);
  risk.items.properties.text.minLength = 1;
  const delay =
    legacy.krAnalysis.properties.items.items.properties.signals.properties
      .delay;
  delay.minLength = 4;
  assert.throws(check, /delay.*未提及/);
  delay.minLength = 3;
  assert.doesNotThrow(check);
  delay.minLength = 1;
  delay.maxLength = 2;
  assert.throws(() => compileOutputSchema(legacy), /delay.*未提及/);
});

test("旧版规则不允许信号为空时填写未提及，校验阶段即拒绝", () => {
  const schema = JSON.parse(JSON.stringify(defaultOutputSchema));
  const risk =
    schema.krAnalysis.properties.items.items.properties.signals.properties.risk;
  risk.enum = ["低", "高"];
  assert.throws(() => compileOutputSchema(schema), /risk.*未提及/);
});
