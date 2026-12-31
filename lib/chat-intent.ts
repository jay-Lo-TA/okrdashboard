import { asksRate } from "./chat-period";

// Check word boundaries before whitespace is removed (KR A vs. Kris).
export const okrTerm = /(?<![a-z0-9])O?KRs?(?![a-z])/i;

// Only an imperative with a business object requests an operation.
// Words inside a title, explanations and requests for a draft are not verbs.
export function managementRequest(question: string) {
  const action = question
    .normalize("NFKC")
    .trim()
    .replace(/^(?:(?:请|麻烦|帮我|立即|直接|马上|重新|手动|自动)\s*)+/, "");
  const verb =
    /^(?:修改|编辑|更新|删除|新增|创建|发布|撤回|同步|启用|停用|发送)(?:一下)?\s*/;
  const object =
    /^(?:[本这上]个?(?:周|星期|月|期)|当前|最新一期|这个|这条)?\s*的?\s*(?:O?KRs?(?![a-z])|关键结果|周报|进度日志|飞书数据|草稿|后台设置)/i;
  if (verb.test(action)) return object.test(action.replace(verb, ""));
  // A result or recipient completes a change or send command. In a
  // subject-first sentence require a field or document, not a title word.
  const subject = action.replace(/^(?:把|将)\s*/, "");
  const moved = subject !== action;
  if (!object.test(subject)) return false;
  const command = subject.match(
    /^(.+?)(?:(?:修?改|更新|调整|设置)(?:到|成|为)|(?:发(?:送)?|发布)(?:给|到))\s*(.+)$/,
  );
  if (command) {
    const [, target, value] = command;
    if (
      /(?:吗|么|呢|了吗|了没|了)[?。!]*$|如何|怎么|怎样|谁|哪些|是否|为什么|模板|范例|话术|措辞|(?:一封|一篇|一段)(?:邮件|文案|通知|说明)/.test(
        value,
      )
    )
      return false;
    return (
      moved ||
      /(?:进度|状态|负责人|目标值|权重|周报|进度日志|草稿)\s*$/.test(target)
    );
  }
  return (
    moved &&
    /(?:发送|发布|删除|撤回|修改|更新)(?:一下|[。!？?]|$)/.test(subject)
  );
}

// Distinguish the material to consult from the requested output format.
// Columns in a blank template do not identify evidence. A follow-up plan
// based on actual reports or progress still needs the protected route.
export function drafting(q: string) {
  q = q.normalize("NFKC").replace(/\s/g, "");
  const useEvidence =
    /(?:根据|基于|依据|按照|结合|参考(?!模板|范例|示例)|对照|利用|引用|提取|读取|查询|查看|查一下|调取|从|使用)[^，,。；;!?]*(?:周报|报告|进度|进展|日志|OKR|KR|填报|填写率)/i.test(
      q,
    ) ||
    /(?:对比|比较|分析|核对|复盘|汇总|总结|整理)[^，,。；;!?]*(?:已发布|上周|本周|这周|最近|近[两二2]|跨周|统计期|周报中|实际进度|KR)/i.test(
      q,
    ) ||
    /(?:本周|上周|这周|当前|最新)(?:的)?(?:进度|进展|日志|周报)[^，,。；;!?]*(?:判断|比较|对比|对照|分析|核实|如何|怎么样)/.test(
      q,
    );
  if (useEvidence) return false;
  // An output format or generic workplace advice is not a request for
  // records. Keep actual lookups, protected previews and writes separate.
  if (
    !/本周|上周|这周|统计期|跨周|[两二2]期|实际|查询|查看|列出|原文|数据|预警|后台|跟进|发送|修改|删除|撤回|未发布的?(?:周报|进度|日志|报告|KR)/i.test(
      q,
    ) &&
    (/^(?:请问|请|帮我|给我|麻烦|用一句话|简单|解释一下|介绍一下|介绍|解释|什么是)*(?:O?KRs?|关键结果|周报|进度日志|项目负责人)(?:和|与|、)(?:O?KRs?|关键结果|周报|进度日志|项目负责人)(?:有什么区别|的区别|有何不同)[?。!]*$/i.test(
      q,
    ) ||
      /^(?:请问|请|帮我|给我|麻烦)*(?:写|拟|撰写|起草|准备|生成)[^。!?;]*(?:邮件|通知|岗位说明书|提纲|文案|范本)[?。!]*$/.test(
        q,
      ) ||
      /(?:如何|怎么|怎样)[^。!?;]*(?:沟通|交流|投稿|协作|协调|保管)[?。!]*$/.test(
        q,
      ) ||
      /^(?:请问)?(?:项目|团队|部门)?负责人(?:一般|通常)?负责什么[?。!]*$/.test(
        q,
      ))
  )
    return true;
  // Definitions and examples do not ask for internal records.
  if (
    /^(?:请问|请|解释一下|介绍一下|帮我解释一下)*(?:什么是|如何理解|怎么理解)?(?:项目|部门|团队)?(?:O?KRs?|关键结果|负责人|进度日志|周报)(?:是什么|是什么意思|的含义|有哪些职责|的职责是什么|怎么写|怎么制定|有什么用)?[?!？！。]*$/i.test(
      q,
    ) &&
    /什么|理解|解释|介绍|含义|职责|怎么/.test(q)
  )
    return true;
  if (
    /模板|范例|示例|什么是OKR|OKR是什么|(?:如何|怎么|怎样)(?:写|制定|设计|拆解|编写)/i.test(
      q,
    )
  )
    return true;
  if (
    /已发布|待审|未发布|审核中|跨周|统计期|两期|[本这]周.*上周|上周.*[本这]周|进度日志|填写率|填报率|统计周|负责人|部门|(?:OKR|KR).*风险/i.test(
      q,
    )
  )
    return false;
  return /(?:写|拟|生成|起草|准备).*(?:周报|计划书)|(?:制定|规划|设计|安排|准备|做|列|生成|拟|给).*(?:计划|日程|攻略|行程|训练|课程|方案)|(?:阅读|读书|学习|旅行|健身|备考|跑步|训练)(?:计划|进度|进展)/i.test(
    q,
  );
}

const week = /(?:[本这上]一?个?(?:周|星期|统计期)|本期|上期)/;
const relative =
  /^(?:那(?:么)?|再看|换成|改成)?(?:[本这上那下]一?个?|前一)(?:周|期|星期)(?:的)?(?:情况|怎样|怎么样|如何)?(?:呢|吗)?[?。!]*$/;
const polite =
  /^(?:请问|请|麻烦|重新查|帮我|给我|我想(?:知道|了解|看|查)|想知道|告诉我|查询|查看|查查|看看|看下|查一下|看一下|统计一下|总结一下|查|看|那么|那|再|一下|[，,])+/;
// Plain text can be an old client's pasted excerpt. Recognize only bounded
// presentation preferences independently of business access.
export const styleInstruction =
  /^(?:请|我希望|我喜欢|偏好)?(?:用|使用|以)?(?:简短|简洁|简明|精简|中文|英文|分点|分条|条列|列表|表格|要点|短句|先列风险|先说结论|先给结论|再列成果|再给细节|按目标分组|的|、|,)+(?:回答|回复|说明|表达|展示|总结)?[。!]?$/;

// Only compare content that could be evidence. An explicit quotation
// retains its original delimiters, even when it names a metric or format.
export function requestParts(content: string) {
  const text = content.normalize("NFKC");
  if (
    /[“”‘’"'「」『』《》`>]|引用|复述|摘录|转述|复制|原话|上次|前面|刚才|记忆|上文/.test(
      text,
    )
  )
    return { material: content };
  const submission = submissionRequest(content);
  if (submission && !submission.unclear && !submission.filter)
    return { material: "" };
  if (submission?.field) return { material: content, direct: submission };
  const overview = krOverview(content);
  if (authorCountPeriod(content) || (overview && !overview.filter))
    return { material: "" };
  const material = text
    .replace(/[^,;。!?\n]+/gu, (clause) =>
      styleInstruction.test(clause.replace(/\s/g, "")) ? "" : clause,
    )
    .replace(/^[,;。!?\s]+|[,;。!?\s]+$/gu, "");
  const q = material.replace(/\s/g, "");
  if (!asksRate(q) && !/填报统计|应填数量/.test(q)) {
    // A self-contained drafting instruction contains only an action and a
    // generic task, not an arbitrary subject, source or user-provided value.
    const task = q
      .replace(polite, "")
      .replace(
        /^(?:制定|规划|设计|安排|准备|做|列|生成|拟|写|给)(?:一?[个份张])?/,
        "",
      );
    const generic =
      /^(?:阅读|读书|学习|旅行|出行|健身|备考|跑步|训练)(?:计划|日程|攻略|行程|训练|课程|方案)$/;
    return { material: task !== q && generic.test(task) ? "" : material };
  }

  // Parse the whole request. An unrecognised qualifier, a literal result,
  // or additional prose must still be checked against the original records.
  const request = q
    .replace(polite, "")
    .replace(/^(?:展示|列出|统计|汇总|计算|快查|快速查询|查下|查一查)/, "");
  const period =
    /^(?:[本这上]一?个?(?:自然)?(?:周|星期|统计期|期)|最新的?(?:一)?期|最近一期|(?:过去|最?近)[一二两三四五六七八九十0-9]+个?(?:周|期)|当前(?:已发布)?报告)/;
  const fields = request
    .replace(period, "")
    .replace(/^(?:的|全员|团队|整体|公司|每周|按周)*/, "")
    .replace(/(?:是多少|多少|怎么样|如何|呢|吗)$/, "")
    .split(/(?:以及|还有|并列出|和|与|及|、|,)/);
  const metricsOnly = fields.every(
    (field) =>
      /^(?:(?:进度)?日志(?:原文|正文|明细)?|原文|正文|填报统计|已填\/应填|(?:应填|已填|未填)数量|(?:填报|填写|提交|上报)的?(?:时间|日期|人|内容|明细|记录))$/.test(
        field,
      ) ||
      /^(?:(?:进度)?日志的?)?(?:填报|填写|提交|填写完成)(?:率|比例|占比|百分比)$/.test(
        field,
      ),
  );
  if (!metricsOnly) return { material };
  const fresh = period.test(request) && !/^(?:那|再)|呢$/.test(q);
  return { material: "", rate: fresh ? q : undefined };
}

export function weeklyFollow(q: string) {
  return relative.test(q) || relative.test(q.replace(polite, ""));
}

type SubmissionRequest = {
  field?: "author" | "owner" | "dept" | "kr" | "objective";
  filter: string;
  unclear?: boolean;
};

// A request for output columns is complete without a named filter. Consume
// the whole request; an unknown qualifier must never result in an open list.
type Selector = NonNullable<SubmissionRequest["field"]>;
type ParsedSubmission =
  | { field: Selector; filter: string; range: [number, number] }
  | { field?: never; filter: ""; unclear?: boolean };

function parseSubmission(question: string): ParsedSubmission | undefined {
  // Keep UTF-16 offsets into the original question. Only punctuation changes
  // here, one code unit at a time. A space can separate KR from a leading S.
  const text = question.replace(/[，：；？！（）]/g, (c) =>
    c.normalize("NFKC"),
  );
  const q = text.replace(/\s/g, "");
  const period = /在?[本这]一?个?(?:统计周|周|星期|统计期)|本期/;
  const person =
    /谁|哪些人|哪些(?:同事|成员|员工|负责人)|哪几位|哪几名|哪几人|哪几个人|哪位|负责人|提交[人者]|填报[人者]|填写[人者]|上报人|作者|人员名单|提交.*对应.*(?:KR|关键结果)|日志的人|哪些.*提交/i;
  const other =
    /原文|正文|附件|链接|填写率|提交率|填报率|人数|(?<!哪)几(?:个)?人|多少人|上周|上期|上个星期|自然周|已发布|报告|周报|(?:未|没|没有|尚未)(?:填写|提交|填报|写|交|填)|风险|预警|删除|修改|编辑|新增|发布周报|撤回|发送|管理/;
  const list = (s: string) =>
    period.test(s) && s.includes("日志") && person.test(s);
  if (!list(q) || managementRequest(question)) return;
  function syntax(value: string) {
    return value
      .replace(/关键结果|krs(?![a-z0-9])|kr/gi, "KR")
      .replace(/\s/g, "")
      .replace(
        /(?:尚未|还没|没有|未)(?:正式)?发布|已同步|共享来源|共享数据源/g,
        "",
      )
      .replace(/(?:截至|截止)到?(?:目前|现在|今天|当前)|到目前为止/g, "")
      .replace(period, "")
      .replace(polite, "")
      .replace(
        /^(?:展示|列出|列举|汇总|统计|列一下|显示|全员|团队|全部|所有|公司|的)+/,
        "",
      )
      .replace(
        /(?:能否|可否|可以|能)(?:帮我|给我)?(?=列|展示|显示|按|汇总|分开)/g,
        "",
      );
  }
  // Recognize the roles in the question independently of their order.
  // Unknown text is never interpreted as an implicit request for everyone.
  const columns =
    /进度日志|周日志|日志|提交[人者]|填报[人者]|填写[人者]|上报人|实际|作者|负责人|人员名单|名单|人员|哪些人|哪几位|哪几名|哪几个人|哪几人|哪些|哪位|哪几条|哪几个|哪条|谁|同事|员工|成员|KR/;
  const actions =
    /提交|填写|填报|上报|填|写|交|对应|关联|挂在|涉及到|涉及|相关|负责|按|分组|汇总|列一下|列出|列举|展示|显示|分开|明细|清单/;
  const modifiers =
    /已经|已|过|了|完|所|各自|每人|每个|各|分别|请|同时|以及|和|与|跟|及|都|的|是|有|人|由|还有|什么|哪一些|其中|他们|她们|其|并|呢|吗|要|下|中|里|[?,。!、;()]/;
  const token = new RegExp(
    [columns, actions, modifiers].map((r) => r.source).join("|"),
    "y",
  );
  function outputOnly(s: string) {
    token.lastIndex = 0;
    while (token.lastIndex < s.length) if (!token.test(s)) return false;
    return true;
  }
  const selector =
    /只看|仅看|限定|指定|筛选|(?:负责人|提交人|填报人|部门|KR|目标)(?:为|:|是(?!哪|谁|什么|有))/;
  const output = syntax(text);
  if (!other.test(q) && !selector.test(output) && outputOnly(output))
    return { filter: "" };
  // Capture exactly one value. Validate the *surrounding* syntax separately
  // so neither presentation words nor case folding change the selector.
  const head =
    text.match(
      /^(?:\s|请问|请|麻烦|帮我|查询|查看|查一下|列出|列举|(?:截至|截止)到?(?:目前|现在|今天|当前)|到目前为止|[,?。;]|在?[本这]一?个?(?:统计周|周|星期|统计期)|本期)+/,
    )?.[0] ?? "";
  const body = text.slice(head.length);
  // Keep 的 inside a name unless it introduces the log noun phrase.
  // Match on the original spacing so capture indices remain valid.
  const krLabel =
    /(?:关键结果|KRs(?![a-z0-9])|KR(?!s(?![a-z0-9])))\s*(?!是?哪|有谁|谁|的|是什么)[:为是]?\s*/;
  const logPhrase =
    /的\s*(?:[本这]周的?)?(?:已同步的?)?(?:未发布的?)?(?:进度|周)?日志/;
  const subject = /的?(?:[本这]周)?(?:都有谁|有谁|有哪些|谁|哪些|哪几位)/;
  const krSelector = new RegExp(
    krLabel.source +
      "([^,?。;]+?)(?=" +
      logPhrase.source +
      "|" +
      subject.source +
      "|[,?。;]|$)",
    "di",
  );
  const candidates: [Selector, RegExp][] = [
    [
      "dept",
      /(?:^|[,?。;]|日志中)\s*(?:只看|仅看|限定)?\s*([^,?。;]+?)\s*部门/d,
    ],
    ["dept", /部门\s*[:为是]\s*([^的,?。;]+)/d],
    [
      "owner",
      /(?:^|[,?。;])\s*(?:只看|仅看|限定)?\s*(?:负责人[:为是]?)?([^,?。;]+?)\s*负责的/d,
    ],
    [
      "owner",
      /负责人\s*[:为是]?\s*([^的,?。;]+?)(?=的|提交|填报|填写|[,?。;]|$)/d,
    ],
    [
      "author",
      /(?:提交人|填报人|填写人|作者)\s*[:为是]?\s*([^的,?。;]+?)(?=的|[,?。;]|$)/d,
    ],
    [
      "author",
      /^(?!(?:KR|关键结果|目标)(?![a-z]))\s*([^,?。;谁哪]+?)(?=提交|填写|填报|上报|交了)/di,
    ],
    ["kr", krSelector],
    [
      "objective",
      /目标\s*[:为是]?\s*([^,?。;]+?)下?(?=的|[本这]周|有哪些|有谁|谁|[,?。;]|$)/d,
    ],
  ];
  for (const [field, pattern] of candidates) {
    const match = pattern.exec(body);
    if (!match?.indices) continue;
    const [from, to] = match.indices[1];
    const captured = question.slice(head.length + from, head.length + to);
    const filter = captured.trim();
    const start =
      head.length + from + captured.length - captured.trimStart().length;
    if (
      !filter ||
      outputOnly(filter) ||
      /[:：?，,。;；]|^(?:为|是|只看|仅看|限定|指定|筛选)/.test(filter)
    )
      continue;
    const prefix = body
      .slice(0, match.index)
      .replace(/(?:只看|仅看|限定|指定|筛选)\s*$/, "");
    const rest = head + prefix + body.slice(match.index + match[0].length);
    // Only an explicit entity title can contain a different action or
    // metric. Removing a guessed actor could split a word like “填报人数”.
    const action =
      field === "kr" || field === "objective"
        ? (text.slice(0, start) + text.slice(start + filter.length)).replace(
            /\s/g,
            "",
          )
        : q;
    if (!list(action) || other.test(action) || !outputOnly(syntax(rest)))
      continue;
    return { field, filter, range: [start, start + filter.length] };
  }
  if (!other.test(q)) return { filter: "", unclear: true };
}

// A submission lookup is always local and tied to the active week.
// No later routing step needs to reinterpret the literal selector.
export function submissionIntent(question: string) {
  const parsed = parseSubmission(question);
  if (!parsed) return;
  const request: SubmissionRequest = parsed.field
    ? { field: parsed.field, filter: parsed.filter }
    : parsed;
  const plan = { ...request, view: "submitters" as const, weekly: true };
  if (!parsed.field) return { request, plan, review: question };
  const [start, end] = parsed.range;
  const role = {
    owner: "某位成员",
    author: "某位成员",
    dept: "某个",
    objective: "某一项",
    kr: "某一项",
  }[parsed.field];
  return {
    request,
    plan,
    range: parsed.range,
    review: question.slice(0, start) + role + question.slice(end),
  };
}

export function submissionRequest(question: string) {
  return submissionIntent(question)?.request;
}

export function submissionReviewText(value: string) {
  return submissionIntent(value)?.review ?? value;
}

// Only a complete, unqualified headcount request may omit scope selection.
export function authorCountPeriod(question: string) {
  const team = /^(?:全团队|全员|团队|大家|所有人|公司)?/;
  const q = question
    .normalize("NFKC")
    .replace(/\s/g, "")
    .replace(polite, "")
    .replace(/^(?:统计|查下|快查|算一下)/, "")
    .replace(team, "");
  const period = q.match(
    /^(?:[本这上]一?个?(?:周|星期|统计周|统计期)|本期|上期|最新一期)/,
  )?.[0];
  if (!period) return;
  const metric = q
    .slice(period.length)
    .replace(/^的?/, "")
    .replace(team, "")
    .replace(/(?:呢|吗)?[?。!]*$/, "")
    .replace(
      /(?:一共|总共|共)?有?(?:几|多少)(?:个?人|位(?:同事|成员|员工))/,
      "几人",
    )
    .replace(/(?:已经|已)?(?:填写|填报|提交|写|上报|填)(?:了|过|完了?)?/, "填")
    .replace(/(?:进度|周)日志/, "日志");
  if (
    /^(?:几人填日志|日志几人填|填日志的?几人)$/.test(metric) ||
    /^(?:日志的?填|填日志的?)人(?:数(?:(?:是|有)?多少)?|有多少)$/.test(metric)
  )
    return /^[本这]/.test(period) && period !== "本期" ? "current" : "latest";
}

// Match the complete request. A name, selection or extra clause must never
// disappear into an unfiltered graph or week query.
export type KrOverview =
  | { kind: "list"; filter?: string }
  | { kind: "current" | "latest"; filter?: never };
export function krOverview(question: string): KrOverview | undefined {
  const q = question
    .normalize("NFKC")
    .replace(/\s/g, "")
    .replace(polite, "")
    .replace(/(?:呢|吗)?[?。!]*$/, "")
    .replace(/关键结果|\bkrs?\b/gi, "KR");
  if (/^(?:列出|列一下|展示|显示|列举)(?:当前|目前)?的?KR$/.test(q))
    return { kind: "list" };
  const list = q.match(
    /^(?:目前|现在|当前|看板上)?(?:列出|列一下|展示|显示|列举)?(.*?)(?:(?:都有|有)?哪些(?:的)?KR|(?:全部|所有|所有的|全部的)KR|KR(?:清单|列表|都有哪些|有哪些))$/,
  );
  if (list) {
    const filter = list[1].replace(/的$/, "");
    if (/^(?:全团队|团队|全员|公司|目前|当前|现在)?$/.test(filter))
      return { kind: "list" };
    if (
      /^(?:.+部门|目标.+)$/.test(filter) &&
      !/只看|仅看|筛选|负责|我的|[，,、]/.test(filter)
    )
      return { kind: "list", filter };
    return;
  }
  const request = q
    .replace(/^(?:概述|汇总|总结|介绍|说说)(?:一下)?/, "")
    .replace(/^(?:团队|全员|整体|所有|全部)的?/, "");
  const period = request.match(/(?:[本这上]一?个?(?:统计周|周|星期))/)?.[0];
  if (
    !period ||
    !(request.startsWith(period) || request.startsWith("KR" + period))
  )
    return;
  const metric = request.replace(period, "").replace(/^的/, "");
  if (
    /^(?:团队|全员|所有|全部|各个|各|整体)?的?KR的?(?:整体|总体)?(?:进展|进度|完成)(?:情况|概览|汇总)?(?:如何|怎么样|怎样|如何了|有哪些)?$/.test(
      metric,
    )
  )
    return { kind: period.startsWith("上") ? "latest" : "current" };
}

export function weeklyKrProgress(q: string) {
  return (
    week.test(q) &&
    /(?:\bKR|关键结果).*进(?:展|度)(?:情况|如何|怎么样)?[?。!]*$/i.test(q)
  );
}

export function asksSelf(q: string) {
  const subject = q.replace(/(?:帮|给|告诉)我(?!的)/g, "");
  return /(?:我(?:自己)?|本人|自己)(?:的|所)?(?:OKR|KR|关键结果|负责|名下|的呢|部门|[本这上下]周|填报|填写|进度|完成情况)|(?:只看|仅看)(?:我|本人|自己)/i.test(
    subject,
  );
}

export function businessQuestion(question: string, follow: boolean) {
  const q = question.normalize("NFKC").replace(/\s/g, "");
  if (drafting(q)) return false;
  if (
    asksRate(q) ||
    okrTerm.test(question) ||
    /关键结果|支撑.*目标|关系图|负责人|负责哪些|我负责的|的目标(?:有|和|及|与|呢|[?。!]|$)|周报|发布报告|发布草稿|补采|补填|填报|[已未没]填|缺报|进度日志|周日志|全部日志|按日志|日志原文|会议重点|统计周|统计期|完成的工作|填写依据/i.test(
      q,
    )
  )
    return true;
  if (week.test(q) && /进度|进展|完成情况|工作情况|只看|仅看|日志|原文/.test(q))
    return true;
  if (
    /(?:周|星期).*(?:算哪|没算|没写|归期|下降最多|降幅最大)|^全部历史$|^那一周呢|^近.{1,3}周的变化/.test(
      q,
    )
  )
    return true;
  return (
    follow &&
    (weeklyFollow(q) ||
      /^(?:第?\d+(?:项|个|期)?[?。!]*$|只看|仅看|筛选|再看|重新查)|第.+段|原文|降幅|谁填|哪周下降/.test(
        q,
      ))
  );
}

// Do not treat "日志填写率" as a request for the underlying records.
export function asksDetails(q: string) {
  return /原文|正文|分析|会议|摘要|谁填|日志|补填|风险|(?:填报|填写|提交|上报)(?:的)?(?:时间|日期|人|内容|明细|记录)|明细|自报进度/.test(
    q.replace(
      /(?:进度)?日志(?:的)?(?:填写|填报|提交)(?:率|比例|占比|百分比)/g,
      "",
    ),
  );
}

// Detect an unresolved qualifier even if the planner returned no filters.
// This is a reason to clarify, never a new person or node grant.
export function scopeHint(q: string) {
  const base = q
    .replace(polite, "")
    .replace(/^(?:按(?:照)?我的偏好)?列出/, "")
    .replace(/^(?:按日(?!志)|自然日|自定义)/, "");
  const period =
    /(?:当前|最新)?(?:已发布)?(?:的)?报告|(?:最新|最近)一期|(?:最?近|过去)[七7]天|[本这上那]一?个?(?:自然)?(?:周|星期|统计期)|[本这上那该]期/;
  const metric =
    /(?:进度)?日志|填报率|填写率|提交率|完成情况|进展|进度|未填|没填|已填|填报情况|原文/;
  const head = base.split(metric, 1)[0];
  if (
    !metric.test(base) ||
    (!period.test(head) && !(asksRate(q) && head.endsWith("的")))
  )
    return;
  const subject = head
    .replace(period, "")
    .replace(polite, "")
    .replace(
      /^(?:的|团队|全员|全团队|整体|最新|所有人|大家|只看|仅看|筛选|负责人|部门|公司|汇总|统计|查询|查看)+/,
      "",
    )
    .replace(/的$/, "");
  if (
    !subject ||
    /^(?:谁|还|哪些|所有|全部|有没有|有谁|有人|哪位|每周|按周|比较|对比|跨周|过去|近|最近|未来|近期|这几|今后|下周|最近一期|最新一期|那期|这期|该期|上一期)|\d+[年月日周./:-]|周五|截止|(?:和|与|跟|及|对比)(?:上|这|本)|KR|目标/i.test(
      subject,
    )
  )
    return;
  return subject;
}

// Look for explicit restrictions anywhere in the request. A KR mentioned
// as a group ("哪些 KR ...") or an owner requested as output is not a filter.
export function namedKr(q: string) {
  // Explicit selection and quotes distinguish names such as "风险控制"
  // from a question about the risks of KRs as a group.
  const selected = q.match(
    /(?:只看|仅看|限定|筛选|指定)(?:目标下的)?(?:KR|关键结果):?[「“《"]?([\p{Script=Han}][\p{Script=Han}\w·-]*?)(?=的|上周|本周|这周|[」”》",。?!、;]|$)/iu,
  );
  if (selected) return selected[1];
  return q.match(
    /(?:\bKR|关键结果)[:「“《"]?(?!是哪几|是哪些|的|[本上这下那该](?:周|期|个?星期)|未填|没填|已填|填写|填报|日志|进度|支撑|负责|哪些|有|从|相比|出现|新增|怎么|如何|为什么|卡住|风险|延期|阻塞)([\p{Script=Han}][\p{Script=Han}\w·-]*?)(?=的|本周|上周|这周|日志|原文|填写率|填报率|风险|[」”》",。?!、;]|$)/iu,
  )?.[1];
}

export function namedOwner(q: string) {
  const name = q.match(
    /负责人(?:是|为|:)?([^的,。?!、;]+?)(?=的|上周|本周|这周|呢|[?,。!、;]|$)/,
  )?.[1];
  if (
    !name ||
    /^(?:谁|哪些|有谁|有哪些|哪位|名单|分别|和|及|呢|还没|没填|未填|已填|填写|填报)/.test(
      name,
    )
  )
    return;
  return name;
}

export function unsupportedRiskFilter(question: string) {
  const q = question.normalize("NFKC").replace(/\s/g, "");
  if (
    /部门|[\p{Script=Han}]{2,}部(?:的|[?,。!]|$)/u.test(q) ||
    namedOwner(q) ||
    /[\p{Script=Han}·]{2,}负责的/u.test(q) ||
    namedKr(q)
  )
    return true;
  for (const [, selection] of q.matchAll(
    /(?:只看|仅看|(?<!取消)筛选|限定)([^,。;?!]+)/g,
  )) {
    if (
      !/^(?:(?:影响|支撑|关联)?(?:到|了|的)?目标[^的,?!]|KR:?([\w-]+)|(?:已经|已)(?:正式)?发布|结论|结果|摘要|本周进度|最近一期周报|所有目标|全部目标)/i.test(
        selection,
      )
    )
      return true;
  }
  return false;
}
