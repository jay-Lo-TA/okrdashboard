import assert from "node:assert/strict";
import { test } from "node:test";
import { riskFinding, riskPlan } from "../lib/agent-risk";

test("双期变化和未发布问题的变体在首轮就受保护，追问可以改变深度", () => {
  const identity = {
    kind: "home",
    accountId: "one",
    conversationId: "one",
  } as const;
  for (const question of [
    "对比近两个星期有哪些进度变差的 KR",
    "这期相对上期有哪些风险？",
    "两份已发布的周报中，有什么新隐患？",
    "哪几个 KR 的交付风险比之前高了？",
    "本周未发布进度里有哪些需要提醒的事项？",
    "对比上一次发布的周报，哪些 KR 出现新的阻塞？",
    "从上期到本期，哪些 KR 的交付压力更大？",
    "最近两周哪些 KR 进度下滑？",
    "上周跟这周的 KR 相比，哪些卡住了？",
  ]) {
    const first = riskPlan(identity, question);
    assert.equal(first?.depth, "deep", question);
    const quick = riskPlan(identity, "本周情况也简单说下 PRIVATE", first);
    assert.equal(quick?.depth, "quick");
  }
});

test("最新进展问法保持进度意图，只看已发布后需明确重新加入", () => {
  const identity = {
    kind: "home",
    accountId: "one",
    conversationId: "one",
  } as const;
  const first = riskPlan(identity, "根据最新进展判断风险");
  assert.equal(first?.progress, true);
  const published = riskPlan(identity, "只看已发布", first);
  assert.equal(
    riskPlan(identity, "再深入分析本周风险", published)?.progress,
    false,
  );
  assert.equal(
    riskPlan(identity, "重新结合本周进度", published)?.progress,
    true,
  );
});

test("单条否定或混杂描述不推断变化，明确未解除仍视为持续", () => {
  for (const body of [
    "项目未阻塞",
    "设备没有受阻",
    "尚未发生阻塞",
    "未出现延期或阻塞",
    "没有出现阻塞",
    "不存在阻塞",
    "没有被卡住",
    "设备未受阻，但接口阻塞",
    "联调正常，设备受阻",
    "接口阻塞，测试正常",
    "正常但受阻",
    "设备已恢复，联调受阻",
    "设备阻塞尚未解除，测试正常",
    "阻塞已解除，联调又受阻",
    "并非阻塞已解除",
    "阻塞已解除，但测试未恢复",
    "阻塞原因尚未确认",
    "设备阻塞，另一个故障尚未解除",
  ]) {
    for (const prior of ["正常", "阻塞"])
      assert.match(riskFinding([prior], [body], true), /^变化未知/, body);
    assert.match(riskFinding([body], ["阻塞"], true), /^变化未知/, body);
  }
  for (const body of [
    "设备阻塞仍未解除",
    "阻塞尚未解除",
    "设备阻塞还没有解决",
    "设备仍未解除阻塞",
    "设备阻塞，尚未解除",
  ])
    assert.match(riskFinding(["阻塞"], [body], true), /^持续阻塞/, body);
});

test("只从明确状态识别变化，空白、缺报、矛盾和不可比不作推断", () => {
  for (const [before, after, expected] of [
    ["正常", "联调受阻", "新增阻塞"],
    ["联调受阻", "仍有阻塞", "持续阻塞"],
    ["设备阻塞", "设备阻塞已解除", "阻塞已解除"],
    ["设备阻塞", "设备未解除阻塞", "持续阻塞"],
    ["设备阻塞", "设备阻塞尚未解除", "持续阻塞"],
    ["正常", "设备暂无阻塞", "未知"],
    ["正常", "是否阻塞？", "未知"],
    ["正常", "可能阻塞", "未知"],
    ["正常", "阻塞风险较大", "未知"],
    ["正常", "阻塞已解除，但出现新阻塞", "未知"],
    [" ", "阻塞", "未知"],
    ["阻塞", "原因未知", "未知"],
  ]) {
    assert.match(
      riskFinding([before], [after], true).split("，")[0],
      new RegExp(expected),
    );
    assert.doesNotMatch(
      riskFinding([before], [after], false),
      /新增|持续|已解除/,
    );
  }
  assert.match(riskFinding([], ["阻塞"], true), /^变化未知/);
  assert.match(
    riskFinding(["正常"], ["阻塞", "已解除阻塞"], true),
    /^变化未知/,
  );
});
test("明确必要依赖与交付日期冲突是待核实的推断", () => {
  for (const body of [
    "必要依赖预计 2027-01-03 到位，交付日 2027-01-01",
    "交付日期为2027年1月1日，前置条件要到2027年1月3日才能完成",
  ]) {
    const result = riskFinding([], [body], true);
    assert.match(result, /2027-01-03.*2027-01-01.*潜在冲突.*待确认/);
    assert.doesNotMatch(result, /已延期/);
  }
  for (const body of [
    "必要依赖 2027-01-01，交付日 2027-01-02",
    "非必要依赖 2027-01-03，交付日 2027-01-01",
    "必要依赖时间未知，交付日 2027-02-01",
    "必要依赖 2027-02-30，交付日 2027-02-01",
  ])
    assert.doesNotMatch(riskFinding([], [body], true), /冲突/);
});
