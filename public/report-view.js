import { focusKeys, focusLabels, meetingForReport } from "./meeting-focus.js";
// Fixed report layout shared by the server preview and the public API client.
const h = (value) =>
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
function renderMeeting(r, display) {
  const columns = meetingForReport(r);
  const legacy = !r.meetingFocus && r.focus?.length;
  return `<div class="meeting-grid">${focusKeys.map((k) => `<section class="meeting-column" data-focus-category="${k}" title="双击查看完整内容"><h3>${focusLabels[k]} <span>${k === "missing" ? `${r.stats.missing} 条 KR` : `${columns[k].length} 项`}</span><button type="button" class="meeting-details-button" aria-label="查看${focusLabels[k]}详情">详情</button></h3><ul>${columns[k].map((item) => `<li><p>${display(item.text)}</p>${item.manual ? "<small>人工编辑</small>" : ""}</li>`).join("") || `<li class="meeting-empty">${k === "missing" ? (r.stats.missing ? "暂无未填报提醒；实际未填报请见下方清单" : r.stats.total ? "本期均已填报" : "本次筛选无 KR") : legacy ? "旧版报告尚未做四栏整体分析" : "未提及"}</li>`}</ul><div class="meeting-detail-hint">双击查看完整内容</div></section>`).join("")}</div>${legacy ? `<details class="legacy-focus"><summary>旧版未分类重点 · ${r.focus.length} 条</summary>${r.focus.map((t) => `<p>${display(t)}</p>`).join("")}</details>` : ""}`;
}
export function displayLabel(value, labels) {
  return String(value ?? "").replace(
    /\b(?:rec(?=[A-Za-z0-9]*[A-Z0-9])[A-Za-z0-9]{8,}|opt(?=[A-Za-z0-9]*[A-Z0-9])[A-Za-z0-9]{6,}|(?:ou_|on_|fld|tbl|cli_)[A-Za-z0-9_]{6,})\b/g,
    (id) => labels.get(id) || "名称待确认",
  );
}
function groupByOwner(r) {
  const byId = new Map();
  for (const entry of r.entries) {
    const name = entry.node.owner || "未填写";
    const key = JSON.stringify([name, ...(entry.node.ownerIds || [])]);
    if (!byId.has(key))
      byId.set(key, {
        name,
        entries: [],
        target: "report-kr-" + entry.node.id,
      });
    byId.get(key).entries.push(entry);
  }
  // 概况没有负责人 ID，同名时优先匹配已填数，再按首次出现顺序匹配。
  const remaining = [...byId.values()];
  const rows = r.owners.map((owner) => {
    const name = owner.name || "未填写";
    let index = remaining.findIndex(
      (g) => g.name === name && g.entries.length === owner.filled,
    );
    if (index < 0 && owner.filled)
      index = remaining.findIndex((g) => g.name === name);
    const group = index < 0 ? null : remaining.splice(index, 1)[0];
    return { ...owner, name, group };
  });
  const unassignedLast = (a, b) =>
    Number(a.name === "未填写") - Number(b.name === "未填写");
  const groups = rows
    .map((row) => row.group)
    .filter(Boolean)
    .concat(remaining);
  return {
    rows: rows.sort(unassignedLast),
    groups: groups.sort(unassignedLast),
  };
}
export function renderReport(r, meetingOnly = false) {
  if (!r)
    return '<div class="wrap empty-report"><h1>暂无已发布报告</h1><p>管理员生成并发布报告后，将在这里展示。</p></div>';
  const summary = `${r.run.start} 至 ${r.run.end} / KR 状态：${r.run.statuses.map((s) => s || "未填写").join("、")} / 生成于 ${stamp(r.generatedAt)}`;
  const labels = new Map();
  for (const node of [...r.entries.map((entry) => entry.node), ...r.missing])
    labels.set(node.id, node.title);
  const display = (value) => h(displayLabel(value, labels));
  if (meetingOnly)
    return `<div class="wrap"><section class="section"><h2>例会前重点</h2><p>${h(summary)}</p>${renderMeeting(r, display)}</section></div>`;
  const differences = r.entries.filter(
    (e) =>
      e.reportedProgress !== undefined &&
      e.node.progress &&
      e.node.progress !== `${e.reportedProgress}%`,
  );
  const { rows, groups } = groupByOwner(r);
  let index = 0;
  const ownerOptions = rows.map((o) => {
    const target = o.group?.target || "";
    return `<option value="${h(target)}" ${target ? "" : "disabled"}>${display(o.name)} · 已填 ${o.filled}/${o.total}</option>`;
  });
  return `<div class="topbar"><div class="topbar-inner">
    <nav class="nav" aria-label="报告导航">
      <a class="brand" href="#top"><span>报告</span>概况</a>
      <a href="#missing">未填写 · ${r.stats.missing}</a>
      <a href="#filled">已填写 · ${r.stats.filled}</a>
      <select class="owner-select" aria-label="跳转负责人"><option value="">负责人</option>${ownerOptions.join("")}</select>
    </nav>
    <button type="button" class="report-download-button">下载独立 HTML</button>
  </div></div><div class="wrap" id="top"><header class="hero"><div><h1>进度日志汇总</h1><p class="subtitle" id="report-summary">${h(summary)}</p></div><div class="stamp"><p>快照：${h(stamp(r.extractedAt))}</p><p>${r.run.end >= new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date()) ? "统计周期尚未结束" : "统计周期已结束"}</p></div></header><div class="stats">${[
    ["本次筛选 KR 数", r.stats.total],
    ["已填写", r.stats.filled],
    ["未填写", r.stats.missing],
    ["填写率", r.stats.rate === null ? "—" : r.stats.rate + "%"],
  ]
    .map(
      ([label, value], index) =>
        `<div class="stat"><div class="label">${label}</div><div class="value">${value}</div>${index === 3 && r.stats.rate !== null ? `<progress aria-label="填写率" max="100" value="${h(r.stats.rate)}"></progress>` : ""}</div>`,
    )
    .join(
      "",
    )}</div><div class="layout"><aside class="sidebar"><div class="sidebar-title">负责人填报概况</div><table class="mini-table"><thead><tr><th>负责人</th><th>总计</th><th>已填</th><th>未填</th></tr></thead><tbody>${rows.map((o) => `<tr><td>${o.group ? `<a class="owner-jump" href="#${encodeURIComponent(o.group.target)}" title="跳转到${display(o.name)}的已填写总结">${display(o.name)}</a>` : display(o.name)}</td><td>${o.total}</td><td>${o.filled}</td><td class="${o.total > o.filled ? "outstanding" : ""}">${o.total - o.filled}</td></tr>`).join("")}</tbody></table><p class="aside-note">${r.stats.logCount} 条独立日志；按 KR 统计填写情况。代填有效；无进展说明计已填。</p><a class="source-link" href="${h(r.source)}" target="_blank" rel="noopener">查看飞书数据源</a></aside><main><section class="section"><div class="section-heading"><h2>例会前重点</h2>${r.editedAt ? '<span class="section-note">人工校订稿</span>' : ""}</div>${renderMeeting(r, display)}</section><section class="section" id="missing"><div class="section-heading"><h2>一、未填写列表</h2><span>${r.stats.missing} 条 KR</span></div><div class="panel table-wrap"><table class="report-table"><thead><tr><th>负责人</th><th>关键结果</th><th>主表进度</th></tr></thead><tbody>${r.missing.map((n) => `<tr><td>${display(n.owner || "未填写")}</td><td>${display(n.title)}</td><td>${h(mainProgress(n.progress))}</td></tr>`).join("") || '<tr><td colspan="3">没有未填写 KR</td></tr>'}</tbody></table></div></section><section class="section" id="filled"><div class="section-heading"><h2>二、已填写总结</h2><span>${r.stats.filled} 条 KR</span></div>${
    groups
      .map(
        ({ name, entries }) =>
          `<section class="owner-group"><h3 class="owner-heading">${display(name)} <span>${entries.length} 条 KR</span></h3>${entries
            .map(
              (e) =>
                `<article class="kr-item" id="report-kr-${h(e.node.id)}" tabindex="-1" data-kr-id="${h(e.node.id)}"><div class="kr-head"><div class="index">${++index}</div><div><h3>${display(e.node.title)}</h3><div class="meta">${display(e.node.owner || "未填写")}${e.node.dept ? " · " + display(e.node.dept) : ""}</div></div></div><div class="percent"><span>日志自报 <b>${pct(e.reportedProgress)}</b></span><span>主表进度 <b>${h(mainProgress(e.node.progress))}</b></span></div><div class="kr-body"><div class="progress"><p class="label">进度说明</p>${e.logs.map((l) => `<div class="progress-log"><div class="log-meta">${h(l.date)} · ${display(l.author || "未填写")}</div><pre class="progress-log-text">${h(l.body)}</pre></div>`).join("") || "<p>本期暂无有效日志。</p>"}</div><div class="signals"><p class="label">AI 分析</p><dl>${Object.entries(
                  {
                    delay: "延期",
                    resources: "资源需求",
                    conflict: "冲突",
                    risk: "风险",
                  },
                )
                  .map(
                    ([k, label]) =>
                      `<div class="signal"><dt>${label}</dt><dd>${display(e.analysis.signals[k])}</dd></div>`,
                  )
                  .join("")}</dl></div></div></article>`,
            )
            .join("")}</section>`,
      )
      .join("") || "<p>本周期暂无有效日志。</p>"
  }</section><section class="section"><div class="section-heading"><h2>进度字段待核对</h2></div><div class="panel method">${differences.map((e) => `<p>${display(e.node.owner)} · ${display(e.node.title)}：日志 ${pct(e.reportedProgress)} / 主表 ${h(mainProgress(e.node.progress))}</p>`).join("") || "暂无已识别的进度差异。"}</div></section><section class="section"><div class="section-heading"><h2>统计口径、数据核对与边界</h2></div><div class="panel method"><p>时区 Asia/Shanghai；按日志日期（含首尾日期）、KR 记录 ID 与非空正文筛选。主表状态以输入快照为准。${r.stats.total} = ${r.stats.filled} + ${r.stats.missing}；独立日志 ${r.stats.logCount} 条。同一日志可关联多个 KR。无进展计已填，代填计已填。</p><p>自报百分比仅取明确字段或无歧义的单 KR 日志原文，缺失不从主表推算。AI 分析须由管理员预览；信号未提及不表示不存在。模型：${h(r.model)}；系统指令版本：${r.instructionVersion === 0 ? "当前编辑内容（未保存）" : (r.instructionVersion ?? r.workflowVersion)}。</p></div></section></main></div><footer class="footer"><a class="compact-source" href="${h(r.source)}" target="_blank" rel="noopener">查看飞书数据源</a><p>只读汇总 · 未修改飞书源数据</p></footer></div>`;
}
