import { asksRate } from "./chat-period";

// Distinguish the material to consult from the requested output format.
// Columns in a blank template do not identify evidence. A follow-up plan
// based on actual reports or progress still needs the protected route.
export function drafting(q: string) {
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
export function weeklyFollow(q: string) {
  return relative.test(q) || relative.test(q.replace(polite, ""));
}
export function asksSelf(q: string) {
  const subject = q.replace(/(?:帮|给|告诉)我(?!的)/g, "");
  return /(?:我(?:自己)?|本人|自己)(?:的|所)?(?:OKR|KR|关键结果|负责|名下|的呢|部门|[本这上下]周|填报|填写|进度|完成情况)|(?:只看|仅看)(?:我|本人|自己)/i.test(
    subject,
  );
}

export function businessQuestion(q: string, follow: boolean) {
  if (drafting(q)) return false;
  if (
    asksRate(q) ||
    /OKR|KR|关键结果|支撑.*目标|关系图|负责人|负责哪些|我负责的|的目标(?:有|和|及|与|呢|[?。!]|$)|周报|发布报告|发布草稿|补采|补填|填报|[已未没]填|缺报|进度日志|周日志|全部日志|按日志|日志原文|会议重点|统计周|统计期|完成的工作|填写依据/i.test(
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
    /(?:\bKR|关键结果)[:「“《"]?(?!的|[本上这下那该](?:周|期|个?星期)|未填|没填|已填|填写|填报|日志|进度|支撑|负责|哪些|有|从|相比|出现|新增|怎么|如何|为什么|卡住|风险|延期|阻塞)([\p{Script=Han}][\p{Script=Han}\w·-]*?)(?=的|本周|上周|这周|日志|原文|填写率|填报率|风险|[」”》",。?!、;]|$)/iu,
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
