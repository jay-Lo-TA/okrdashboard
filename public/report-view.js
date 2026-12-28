import { beijingTime, periodBounds, weekRule } from "./report-format.js";
import { focusKeys, focusLabels } from "./meeting-focus.js";
// Fixed report layout shared by the server preview and the public API client.
export const h = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const pct = (p) => (p === undefined ? "未填写百分比" : `${p}%`);
function mainProgress(value) {
  const text = String(value ?? "").trim();
  if (!text) return "未填写";
  const match = text.match(
    /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*([%％]?)$/i,
  );
  if (!match || !Number.isFinite(Number(match[1]))) return text;
  return Number(match[1]).toFixed(3) + match[2];
}
export const stamp = (s) =>
  new Date(s).toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
  });
export const signalLabels = {
  delay: "延期",
  resources: "资源需求",
  conflict: "冲突",
  risk: "风险",
};
export function periodHtml(run) {
  const [start, end] = periodBounds(run);
  return run.weekVersionId || run.progressWeek
    ? `<span class="report-time">${h(start)}</span>至 <span class="report-time">${h(end)}</span> · 北京时间`
    : `${h(start)} 至 ${h(end)}`;
}

function revisionNote(r) {
  return `<small class="revision-note">${r.run.contentSnapshotId ? "与初稿不同" : "人工校订"}</small>`;
}
function weekEvidence(week, run) {
  if (!week) return "";
  const roles = {
    captureSnapshotId: "采集",
    beforeSnapshotId: "截止前",
    afterSnapshotId: "截止后",
    dueSnapshotId: "应填范围",
    logSnapshotId: "日志",
    contentSnapshotId: "正文更新",
  };
  const observations = week.observations
    ?.map((o) => {
      const role =
        Object.keys(roles)
          .filter((key) => week[key] === o.snapshotId)
          .map((key) => roles[key])
          .join("、") || "正文";
      return `<li>${role} · ${o.readStartedAt ? h(beijingTime(o.readStartedAt, "second")) : "开始时间缺失"} 至 ${h(beijingTime(o.observedAt, "second"))}<br>观测 ${h(o.snapshotId)}</li>`;
    })
    .join("");
  return `<details class="week-evidence"><summary>统计依据与版本</summary>
    <p>按飞书记录创建时间判断。空白正文计已填，不推测具体进展；补填和待核实记录不计入填写率。</p>
    <p>规则版本 ${h(week.ruleVersion)} · 统计版本 ${h(run.weekVersionId)}</p>
    ${observations ? `<p>实际读源时间（北京时间）</p><ul>${observations}</ul>` : ""}
    ${week.observations && run.modelVersion ? `<p>模型 v${h(run.modelVersion)} · 系统指令 v${h(run.instructionVersion)}</p>` : ""}
    </details>`;
}
function logEvidence(log, krId) {
  return `<details class="log-evidence"><summary>日志依据</summary>
  <p>日志 ${h(log.recordId)} · 关联 KR ${h(krId)}</p>
  <p>正文快照 ${h(log.snapshotId)}</p><p>创建时间依据 ${h(log.creationSnapshotId)}</p></details>`;
}
function renderMeeting(r, display, columns, meetingOnly = false) {
  function evidence(item) {
    if (meetingOnly || !item.refs.length) return "";
    return `<div class="focus-evidence">依据${item.refs
      .map(
        ({ target, title, createdAt, filledAt, precision, date }) =>
          `<a href="#${h(target)}">${display(title)} · ${h(createdAt ? beijingTime(createdAt) : filledAt ? beijingTime(filledAt, precision) : date || "未填写日期")}</a>`,
      )
      .join("")}</div>`;
  }
  const legacy = !r.meetingFocus && r.focus?.length;
  return `<div class="meeting-grid">${focusKeys.map((k) => `<section class="meeting-column" data-focus-category="${k}" title="双击查看完整内容"><h3>${focusLabels[k]} <span>${k === "missing" ? `${r.stats.missing} 条 KR` : `${columns[k].length} 项`}</span><button type="button" class="meeting-details-button" aria-label="查看${focusLabels[k]}详情">详情</button></h3><ul>${columns[k].map((item) => `<li><p>${display(item.text)}</p>${item.manual ? "<small>人工编辑</small>" : item.edited ? revisionNote(r) : ""}${evidence(item)}</li>`).join("") || `<li class="meeting-empty">${k === "missing" ? (r.stats.missing ? "暂无未填报提醒；实际未填报请见下方清单" : r.stats.total ? "本期均已填报" : "本次筛选无 KR") : legacy ? "旧版报告尚未做四栏整体分析" : "未提及"}</li>`}</ul><div class="meeting-detail-hint">双击查看完整内容</div></section>`).join("")}</div>${legacy ? `<details class="legacy-focus"><summary>旧版未分类重点 · ${r.focus.length} 条</summary>${r.focus.map((t) => `<p>${display(t)}</p>`).join("")}</details>` : ""}`;
}
export function displayLabel(value, labels) {
  return String(value ?? "").replace(
    /\b(?:rec(?=[A-Za-z0-9]*[A-Z0-9])[A-Za-z0-9]{8,}|opt(?=[A-Za-z0-9]*[A-Z0-9])[A-Za-z0-9]{6,}|(?:ou_|on_|fld|tbl|cli_)[A-Za-z0-9_]{6,})\b/g,
    (id) => labels.get(id) || "名称待确认",
  );
}
export function renderReport(r, meetingOnly = false, page) {
  if (!r)
    return '<div class="wrap empty-report"><h1>暂无已发布报告</h1><p>管理员生成并发布报告后，将在这里展示。</p></div>';
  const run = { ...r.run, weekVersionId: page.weekVersionId };
  const weekly = !!run.weekVersionId;
  const week =
    page.week ?? (run.ruleNumber ? { ...run, timing: run.weekKind } : null);
  const timeRule = week
    ? "飞书记录创建时间（含起点、不含终点）和关联的应填 KR 统计，空白正文计已填"
    : (run.progressWeek
        ? "日志日期原始时刻（含起点、不含终点）"
        : weekly
          ? "首次有效填写时刻（含起点、不含终点，截止周五 07:00 起归下一期）"
          : "日志日期（含首尾日期）") + "、KR 记录 ID 与非空正文筛选";
  const rule = week
    ? `${h(weekRule(week))} · ${week.timing === "delayed" ? "延迟采集" : week.timing === "regular" ? "按时采集" : "采集时间待核实"} / `
    : "";
  const edited = revisionNote(r);
  const evidence = weekEvidence(week, run);
  const updated = !!run.contentSnapshotId;
  const summary = `${rule}${periodHtml(run)} / KR 状态：${run.statuses === "all" ? "全部" : h(run.statuses.map((s) => s || "未填写").join("、"))} / 生成于 ${h(stamp(r.generatedAt))}`;
  const labels = new Map();
  for (const node of [...r.entries.map((entry) => entry.node), ...r.missing])
    labels.set(node.id, node.title);
  const display = (value) => h(displayLabel(value, labels));
  const { owners: rows, groups, items, ongoing } = page;
  const entries = new Map(r.entries.map((e) => [e.node.id, e]));
  const differences = page.differences.map((id) => entries.get(id));
  const when = (value) => h(beijingTime(value, "second"));
  const capture =
    (page.readStartedAt ? when(page.readStartedAt) + " 至 " : "") +
    (page.extractedAt ? when(page.extractedAt) : "暂无记录");
  if (r.stats === null || week?.status === "gap")
    return `<div class="wrap" id="top"><header class="hero"><div><h1>进度日志汇总</h1><p class="subtitle" id="report-summary">${summary}</p><p>实际抓取 ${capture}</p>${page.publishedAt ? `<p>发布时间 ${when(page.publishedAt)}</p>` : ""}</div><button type="button" class="report-download-button">下载独立 HTML</button></header>
    <section class="section week-gap"><h2>数据不足</h2>${(week?.gaps ?? r.gaps ?? []).map((g) => `<p>${h(g.reason)}${g.logId ? " · 日志 " + h(g.logId) : ""}${g.krIds?.length ? " · KR " + h(g.krIds.join("、")) : ""}</p>`).join("")}</section>
    ${evidence}
    ${focusKeys
      .filter((key) => key !== "missing")
      .map(
        (key) =>
          `<section class="gap-focus" data-focus-category="${key}"><h3>${focusLabels[key]} · 人工说明</h3><ul>${page.focus[
            key
          ]
            .filter((item) => item.manual)
            .map((item) => `<li><p>${display(item.text)}</p></li>`)
            .join("")}</ul></section>`,
      )
      .join("")}</div>`;
  if (meetingOnly)
    return `<div class="wrap"><section class="section"><h2>例会前重点</h2><p>${summary}</p>${renderMeeting(r, display, page.focus, true)}</section></div>`;
  let index = 0;
  const ownerOptions = rows.map((o) => {
    const target = o.target || "";
    return `<option value="${h(target)}" ${target ? "" : "disabled"}>${display(o.label)} · 已填 ${o.filled}/${o.total}</option>`;
  });
  return `<div class="topbar"><div class="topbar-inner">
    <nav class="nav" aria-label="报告导航">
      <a class="brand" href="#top"><span>报告</span>概况</a>
      <a href="#missing">未填写 · ${r.stats.missing}</a>
      <a href="#filled">${week ? "本版正文 · " + r.entries.length : "已填写 · " + r.stats.filled}</a>
      <select class="owner-select" aria-label="跳转负责人"><option value="">负责人</option>${ownerOptions.join("")}</select>
    </nav>
    <button type="button" class="report-download-button">下载独立 HTML</button>
  </div></div><div class="wrap" id="top"><header class="hero"><div><h1>进度日志汇总</h1><p class="subtitle" id="report-summary">${summary}</p></div><div class="stamp"><p>实际抓取 ${capture}</p>${page.publishedAt ? `<p>发布时间 ${when(page.publishedAt)}</p>` : ""}<p>${ongoing ? "统计周期尚未结束" : "统计周期已结束"}</p></div></header>${evidence}${updated ? '<p class="week-change">正文已更新。填写率、负责人统计与未填清单按截止时的证据冻结，可能与本版正文不同。</p>' : ""}<div class="stats">${[
    [week ? "截止应填 KR 数" : "本次筛选 KR 数", r.stats.total],
    ["已填写", r.stats.filled],
    ["未填写", r.stats.missing],
    [
      "填写率",
      week?.rateLabel ??
        (r.stats.rate === null
          ? weekly
            ? "无应填"
            : "—"
          : (weekly ? r.stats.rate.toFixed(1) : r.stats.rate) + "%"),
    ],
  ]
    .map(
      ([label, value], index) =>
        `<div class="stat"><div class="label">${label}</div><div class="value">${h(value)}</div>${index === 3 && r.stats.rate !== null ? `<progress aria-label="填写率" max="100" value="${h(r.stats.rate)}"></progress>` : ""}</div>`,
    )
    .join(
      "",
    )}</div><div class="layout"><aside class="sidebar"><div class="sidebar-title">负责人填报概况</div><table class="mini-table"><thead><tr><th>负责人</th><th>总计</th><th>已填</th><th>未填</th></tr></thead><tbody>${rows.map((o) => `<tr><td>${o.target ? `<a class="owner-jump" href="#${encodeURIComponent(o.target)}" title="跳转到${display(o.label)}的${week ? "本版正文" : "已填写总结"}">${display(o.label)}</a>` : display(o.label)}</td><td>${o.total}</td><td>${o.filled}</td><td class="${o.missing ? "outstanding" : ""}">${o.missing}</td></tr>`).join("")}</tbody></table><p class="aside-note">${r.stats.logCount} 条独立日志；按 KR 统计填写情况。代填有效；无进展说明计已填。</p>${r.source ? `<a class="source-link" href="${h(r.source)}" target="_blank" rel="noopener">查看飞书数据源</a>` : ""}</aside><main><section class="section"><div class="section-heading"><h2>例会前重点</h2>${updated ? '<span class="section-note">更新稿</span>' : r.editedAt ? '<span class="section-note">人工校订稿</span>' : ""}</div>${renderMeeting(r, display, page.focus)}</section><section class="section" id="missing"><div class="section-heading"><h2>一、${week ? "截止时" : ""}未填写列表</h2><span>${r.stats.missing} 条 KR</span></div><div class="panel table-wrap"><table class="report-table"><thead><tr><th>负责人</th><th>关键结果</th><th>主表进度</th></tr></thead><tbody>${r.missing.map((n) => `<tr data-missing-id="${h(n.id)}"><td>${display(n.owner || "未填写")}</td><td>${display(n.title)}</td><td>${h(mainProgress(n.progress))}</td></tr>`).join("") || '<tr><td colspan="3">没有未填写 KR</td></tr>'}</tbody></table></div></section><section class="section" id="filled"><div class="section-heading"><h2>二、${week ? "本版正文" : "已填写总结"}</h2><span>${week ? r.entries.length : r.stats.filled} 条 KR</span></div>${
    groups
      .map(
        ({ name, krIds, count }) =>
          `<section class="owner-group"><h3 class="owner-heading">${display(name)} <span>${count} 条 KR</span></h3>${krIds
            .map((id) => entries.get(id))
            .map(
              (e) =>
                `<article class="kr-item" id="report-kr-${h(e.node.id)}" tabindex="-1" data-kr-id="${h(e.node.id)}"><div class="kr-head"><div class="index">${++index}</div><div><h3>${display(e.node.title)}</h3><div class="meta">${display(e.node.owner || "未填写")}${e.node.dept ? " · " + display(e.node.dept) : ""}</div></div></div><div class="percent"><span>日志自报 <b>${pct(e.reportedProgress)}</b></span><span>主表进度 <b>${h(mainProgress(e.node.progress))}</b></span></div><div class="kr-body"><div class="progress"><p class="label">飞书原文 · 进度说明</p>${e.logs.map((l, i) => `<div class="progress-log" data-log-id="${h(l.recordId)}" id="${h(items[e.node.id].logs[i].id)}"><div class="log-meta"><span>填报人 ${display(l.author || "未填写")}</span>${l.createdAt ? `<span>记录创建 <time datetime="${h(l.createdAt)}">${h(beijingTime(l.createdAt))}</time>（北京时间）</span>` : l.filledAt ? `<span>首次有效填写 <time datetime="${h(l.filledAt)}">${h(beijingTime(l.filledAt, l.filledAtPrecision))}</time>（北京时间）</span>` : ""}<span class="report-time">业务日期 ${h(l.date || "未填写")}</span>${items[e.node.id].logs[i].evidence ? '<span class="evidence-note">分析依据</span>' : ""}</div><pre class="progress-log-text">${h(l.body)}</pre>${week && !l.body.trim() ? '<p class="empty-log">正文为空，无法据此判断进展。</p>' : ""}${week ? logEvidence(l, e.node.id) : ""}</div>`).join("") || "<p>本期暂无有效日志。</p>"}</div><div class="signals">${e.analysis.summary ? `<p class="label">${week ? "摘要" : "AI 摘要"}${items[e.node.id].changes.includes("summary") ? edited : ""}</p><p class="ai-summary">${display(e.analysis.summary)}</p>` : ""}<p class="label">${week ? "分析" : "AI 分析"}</p><dl>${Object.entries(
                  signalLabels,
                )
                  .map(
                    ([k, label]) =>
                      `<div class="signal" data-signal="${k}"><dt>${label}</dt><dd><span>${display(e.analysis.signals[k])}</span>${items[e.node.id].changes.includes(k) ? edited : ""}</dd></div>`,
                  )
                  .join("")}</dl></div></div></article>`,
            )
            .join("")}</section>`,
      )
      .join("") || "<p>本周期暂无有效日志。</p>"
  }</section><section class="section"><div class="section-heading"><h2>进度字段待核对</h2></div><div class="panel method">${differences.map((e) => `<p>${display(e.node.owner)} · ${display(e.node.title)}：日志 ${pct(e.reportedProgress)} / 主表 ${h(mainProgress(e.node.progress))}</p>`).join("") || "暂无已识别的进度差异。"}</div></section><section class="section"><div class="section-heading"><h2>统计口径、数据核对与边界</h2></div><div class="panel method"><p>时区 Asia/Shanghai；按${timeRule}。主表状态以输入快照为准。${r.stats.total} = ${r.stats.filled} + ${r.stats.missing}；独立日志 ${r.stats.logCount} 条。同一日志可关联多个 KR。无进展计已填，代填计已填。</p><p>自报百分比仅取明确字段或无歧义的单 KR 日志原文，缺失不从主表推算。AI 分析须由管理员预览；信号未提及不表示不存在。模型：${h(r.model)}；系统指令版本：${r.instructionVersion === 0 ? "当前编辑内容（未保存）" : (r.instructionVersion ?? r.workflowVersion)}。</p></div></section></main></div><footer class="footer">${r.source ? `<a class="compact-source" href="${h(r.source)}" target="_blank" rel="noopener">查看飞书数据源</a>` : ""}<p>只读汇总 · 未修改飞书源数据</p></footer></div>`;
}
