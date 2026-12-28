import { sessionFetch } from "./session.js";
import { beijingTime, weekReportPath, weekRule } from "./report-format.js";
import { h } from "./report-view.js";

const view = document.getElementById("week-view");
const filters = view.querySelector(".week-filters");
const message = document.getElementById("week-message");
const content = document.getElementById("week-content");
const axis = document.getElementById("week-axis");
const summary = document.getElementById("week-summary");
const roster = document.getElementById("week-roster");
const unavailable = "该期暂无可用的已发布数据";
const keys = ["cutoffDate", "reportId", "weekVersionId"];
const pick = (obj, ...names) =>
  Object.fromEntries(
    names.filter((k) => obj[k] !== undefined).map((k) => [k, obj[k]]),
  );
const scope = (p) => pick(p, "dept", "owner");
const reference = (week) => pick(week, ...keys);
const invalid = () => Object.assign(new Error("无效链接"), { status: 400 });
let current, pending;

async function get(path, query, signal) {
  const response = await sessionFetch(path + "?" + new URLSearchParams(query), {
    signal,
  });
  if (!response.ok)
    throw Object.assign(new Error(), { status: response.status });
  return response.json();
}

// Filter options belong to the selected release, independent of the active filters.
async function options(detail, kind) {
  const items = [];
  let total;
  do {
    const page = await detail({ kind, limit: 100, offset: items.length });
    items.push(...page.items);
    total = page.total;
  } while (items.length < total);
  return items;
}

async function read(p, signal) {
  const fixed = "reportId" in p || "weekVersionId" in p;
  const kind = p.kind ?? ("logId" in p ? "logs" : "all");
  if (
    (fixed && !keys.every((k) => p[k])) ||
    (!fixed && ("krId" in p || "logId" in p)) ||
    ("logId" in p && kind !== "logs") ||
    !["all", "filled", "missing", "logs"].includes(kind)
  )
    throw invalid();

  const dates = { count: 13, ...scope(p) };
  if ("until" in p || "cutoffDate" in p)
    dates.cutoffDate = p.until ?? p.cutoffDate;
  const result = await get("/api/weeks", dates, signal);
  const weeks = result.weeks.slice(-12);
  if (!weeks.length) {
    if (fixed) throw invalid();
    return { weeks };
  }
  const last = weeks.at(-1).cutoffDate;
  const slot = weeks.find((w) => w.cutoffDate === (p.cutoffDate ?? last));
  if (!slot) throw invalid();
  const latest = dates.cutoffDate
    ? (current?.latest ??
      (await get("/api/weeks", { count: 1 }, signal)).weeks[0].cutoffDate)
    : last;
  const base = {
    p,
    kind,
    latest,
    weeks,
    week: slot,
    previous: result.weeks.at(-13)?.cutoffDate,
  };
  if (!fixed && !slot.stats) return base;
  // A live poll needs no further reads for an unchanged release. Pinned
  // references still recheck their own publication, even if the trend is stable.
  if (
    !fixed &&
    current?.search === location.search &&
    current.week.reportId === slot.reportId
  )
    return { ...current, ...base };
  const ref = reference(fixed ? p : slot);
  const detail = (args) =>
    get("/api/weeks/details", { ...ref, ...args }, signal);
  async function rows() {
    const selection = { ...scope(p), ...pick(p, "krId") };
    let kr;
    if ("krId" in p) {
      const one = await detail({
        ...selection,
        kind: kind === "logs" ? "all" : kind,
      });
      kr = one.items[0];
      if (kind !== "logs" && !kr?.logIds.length) return { kr, page: one };
    }
    const page = await detail({
      ...selection,
      kind: kr ? "logs" : kind,
      ...pick(p, "logId", "offset"),
    });
    return { kr, page };
  }
  const same = current?.week.reportId === ref.reportId;
  const [data, owners, departments] = await Promise.all([
    rows(),
    same ? current.owners : options(detail, "owners"),
    same ? current.departments : options(detail, "departments"),
  ]);
  // A historical link must never inherit a new release's figures or comparison.
  const historical =
    slot.reportId !== ref.reportId || slot.weekVersionId !== ref.weekVersionId;
  const week = {
    ...data.page.week,
    change: historical ? null : slot.change,
    changeReason: slot.changeReason,
  };
  return { ...base, ...data, week, owners, departments, historical };
}

function filterOptions(select, entries, value, fallback) {
  const all = select.name === "owner" ? "全部负责人" : "全部部门";
  if (value !== undefined && !entries.some(([k]) => k === value))
    entries.push([value, fallback]);
  select.replaceChildren(
    new Option(all, ""),
    ...entries.map(([k, label]) => new Option(label, k, false, k === value)),
  );
  select.disabled = !entries.length;
}

function renderFilters({ p, week, owners = [], departments = [] }) {
  const names = new Set(),
    duplicates = new Set();
  for (const { name } of owners) {
    if (names.has(name)) duplicates.add(name);
    names.add(name);
  }
  filterOptions(
    filters.querySelector("[name=owner]"),
    owners.map((o) => [
      o.owner,
      duplicates.has(o.name) && o.personId
        ? o.name + " · " + o.personId
        : o.name,
    ]),
    p.owner,
    week.stats ? "本期无应填" : "所选负责人",
  );
  filterOptions(
    filters.querySelector("[name=dept]"),
    departments.map((d) => [d.dept, d.dept || "未填写部门"]),
    p.dept,
    p.dept || "未填写部门",
  );
  filters.hidden =
    !owners.length && !departments.length && !("owner" in p || "dept" in p);
}

function rate(stats) {
  if (!stats) return "—";
  return stats.rate === null ? "无应填" : stats.rate.toFixed(1) + "%";
}

function renderTrend({ weeks, week, latest, previous }) {
  const first = weeks[0].cutoffDate,
    last = weeks.at(-1).cutoffDate;
  document.getElementById("week-dates").textContent = first + " 至 " + last;
  view.querySelector('[data-action="later"]').disabled = last >= latest;
  view.querySelector('[data-action="earlier"]').disabled = !previous;
  axis.innerHTML = weeks
    .map((slot) => {
      const selected = slot.cutoffDate === week.cutoffDate;
      const point = selected ? week : slot;
      const { cutoffDate, stats } = point;
      const value =
        point.status === "published" ? (point.rateLabel ?? rate(stats)) : "—";
      const label =
        cutoffDate +
        " 截止 · " +
        (point.status === "published" ? value : unavailable) +
        (point.ruleVersion ? " · " + weekRule(point) : "");
      return `<button type="button" data-cutoff-date="${h(cutoffDate)}" aria-pressed="${selected}" aria-label="${h(label)}" title="${h(label)}">
      <strong>${h(value)}</strong>
      <span class="week-bar">${stats?.rate != null ? `<i style="height:${stats.rate.toFixed(1)}%"></i>` : ""}</span>
      <time datetime="${h(cutoffDate)}">${h(cutoffDate.slice(5))}</time></button>`;
    })
    .join("");
}

function renderSummary({ week, weeks, historical, p, kind }) {
  const { stats, change, cutoffDate, readStartedAt, observedAt, publishedAt } =
    week;
  const when = (value, bound = "") => {
    const stamp = beijingTime(value, "second");
    return `<time datetime="${h(value)}">${bound ? stamp.slice(0, 16) + bound : stamp}</time>`;
  };
  const label = historical ? "历史发布版 · 已有更新" : "";
  const revision =
    week.kind === "correction"
      ? "已发布更正"
      : week.edited
        ? week.ruleNumber
          ? "修订版"
          : "人工校订"
        : "";
  const diff =
    change == null
      ? h(
          week.changeReason ??
            (week.transition
              ? "口径或周期长度不同，不可直接比较"
              : "暂无可比数据"),
        )
      : (change > 0 ? "+" : "") + change.toFixed(1) + " 个百分点";
  const released = week.status === "published";
  const gap =
    weeks.some((w) => w.status === "published") || weeks.length !== 12
      ? unavailable
      : "这 12 期暂无可用的已发布数据";
  summary.innerHTML = `
    <div class="week-meta">
      <h2>${h(cutoffDate)} 截止${[label, revision]
        .filter(Boolean)
        .map((text) => `<small>${text}</small>`)
        .join("")}
        ${historical ? '<button type="button" data-action="live">查看最新发布</button>' : ""}</h2>
      <p>统计区间<span>${when(week.start, "（含）")} 至 ${when(week.end, "（不含）")} · 北京时间</span></p>
      ${week.ruleVersion ? `<p>本期规则<span>${h(weekRule(week))}${week.timing === "delayed" ? " · 延迟采集" : ""}</span></p>` : ""}
      ${
        released
          ? `<p>实际抓取<span>${readStartedAt ? when(readStartedAt) : "时间缺失"} 至 ${observedAt ? when(observedAt) : "时间缺失"}</span></p>
        <p>发布时间${when(publishedAt)}</p>
        ${week.ruleNumber ? `<p>另列记录<span>补填 ${week.supplementCount} 条 · 待核实 ${week.unverifiedCount} 条，不计入填写率</span></p>` : ""}
        <a href="${h(weekReportPath({ ...week, anchor: kind === "missing" ? "missing" : undefined, krId: p.krId, logId: p.logId }))}">查看本版周日志</a>`
          : ""
      }
    </div>
    ${
      stats
        ? `<div class="week-value">
      <strong>${rate(stats)}</strong><span>已填 ${stats.filled} / 应填 ${stats.total}　未填 ${stats.missing}</span>
      <p>较上期 <b class="${change < 0 ? "decrease" : ""}">${diff}</b></p>
    </div>`
        : released
          ? `<div class="week-empty"><h2>数据不足</h2>${week.gaps.map((g) => `<p>${h(g.reason)}</p>`).join("")}<p>${diff}</p></div>`
          : `<p class="week-empty">${week.status === "open" ? "该期尚未截止" : gap}</p>`
    }`;
}

function krInfo(kr) {
  return `<span><strong>${h(kr.title)}</strong><small>${h(kr.dept || "未填写部门")} · ${h(kr.owners.map((o) => o.name).join("、"))}</small></span>`;
}
function logHtml(log, selected) {
  return `<article data-log-id="${h(log.recordId)}" tabindex="-1">
    <div class="week-log-meta"><strong>填报人 ${h(log.author || "未填写")}</strong>
      <span>${log.createdAt ? "记录创建" : "首次有效填写"} <time datetime="${h(log.createdAt || log.filledAt)}">${h(beijingTime(log.createdAt || log.filledAt, log.filledAtPrecision))}</time>（北京时间）</span>
      <span>业务日期 ${h(log.date || "未填写")}</span>
      ${log.reportedProgress == null ? "" : `<span>日志自报 ${h(log.reportedProgress)}%</span>`}
      ${!log.createdAt && log.corrected ? "<b>更正补入</b>" : ""}
      ${selected ? "" : `<button type="button" data-log="${h(log.recordId)}">定位此日志</button>`}
    </div><pre>${h(log.body.trim() ? log.body : "正文为空，计入按时填写。")}</pre>
    ${log.createdAt ? `<details><summary>日志依据</summary>日志 ${h(log.recordId)} · 关联 KR ${h(log.krIds.join("、"))}<br>正文快照 ${h(log.snapshotId)}<br>创建时间依据 ${h(log.creationSnapshotId)}</details>` : ""}</article>`;
}

function renderRoster({ week: { stats }, kind, p, page, kr }) {
  if (!page || !stats) return "";
  const { total, items, limit, offset } = page;
  const targeted = "krId" in p || "logId" in p;
  const controls = [
    ["all", "应填", stats.total],
    ["filled", "已填", stats.filled],
    ["missing", "未填", stats.missing],
    ["logs", "独立日志", stats.logCount],
  ];
  const buttons = controls
    .map(
      ([value, text, count]) =>
        `<button type="button" data-kind="${value}" aria-pressed="${kind === value}">${text} ${count}</button>`,
    )
    .join("");
  let detail = "";
  if (!items.length && offset) detail = "本页暂无记录。";
  else if (!items.length)
    detail = targeted
      ? "该发布版本在所选范围内没有匹配的 KR 或日志。"
      : !stats.total
        ? "本期无应填 KR。"
        : {
            missing: "本期没有未填 KR。",
            filled: "本期没有已填 KR。",
            logs: "本期没有有效日志。",
          }[kind] || "本页暂无记录。";
  else if (kr)
    detail = `<div class="week-kr" data-kr-id="${h(kr.id)}" tabindex="-1">${krInfo(kr)}<b>${kr.logIds.length ? kr.logIds.length + " 条日志" : "未填"}</b></div>`;
  else if (page.kind !== "logs")
    detail = items
      .map(
        (item) => `
    <button type="button" class="week-kr" data-kr-id="${h(item.id)}" data-list="${item.logIds.length ? "logs" : "missing"}">
      ${krInfo(item)}<b>${item.logIds.length ? item.logIds.length + " 条日志" : "未填"} <span aria-hidden="true">›</span></b>
    </button>`,
      )
      .join("");
  if (page.kind === "logs")
    detail += items.map((log) => logHtml(log, p.logId)).join("");
  const pagination =
    total > limit || offset
      ? `<div class="week-page">
    <button type="button" data-offset="${Math.max(0, offset - limit)}" ${offset ? "" : "disabled"}>上一页</button>
    <span>第 ${Math.floor(offset / limit) + 1} 页 · 共 ${total} 项</span>
    <button type="button" data-offset="${offset + limit}" ${offset + limit < total ? "" : "disabled"}>下一页</button></div>`
      : "";
  const heading = p.logId
    ? "日志原文"
    : p.krId
      ? kind === "missing"
        ? "未填 KR"
        : "KR 明细"
      : "应填清单";
  return `<div class="week-list-head"><h2>${heading}</h2><div role="group" aria-label="清单类型">${buttons}</div></div>
    <div class="week-list">${detail}</div>${pagination}`;
}

function draw(data, focus, polling) {
  content.hidden = false;
  renderFilters(data);
  renderTrend(data);
  renderSummary(data);
  if (!polling || current?.week.reportId !== data.week.reportId)
    roster.innerHTML = renderRoster(data);
  const { p } = data;
  const target = p.logId
    ? roster.querySelector("[data-log-id]")
    : p.krId
      ? roster.querySelector("[data-kr-id]")
      : null;
  if (target && !polling) {
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: p.logId ? "start" : "center" });
  } else if (focus) {
    const next = view.querySelector(focus);
    next?.focus({ preventScroll: true });
    next?.scrollIntoView({ block: "nearest" });
  }
}

async function refresh(polling = false, focus = "") {
  if (view.hidden || document.hidden || (polling && pending)) return;
  const search = location.search;
  polling = polling && current?.search === search;
  pending?.abort();
  const controller = new AbortController();
  pending = controller;
  if (!polling) {
    view.setAttribute("aria-busy", "true");
    message.hidden = false;
    message.textContent = "正在读取每周填写率…";
    summary.replaceChildren();
    roster.replaceChildren();
  }
  try {
    const query = new URLSearchParams(search);
    const p = Object.fromEntries(query);
    if (query.size !== Object.keys(p).length) throw invalid();
    const data = await read(
      p,
      AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
    );
    if (controller.signal.aborted) return;
    if (!data.weeks.length) {
      current = null;
      content.hidden = filters.hidden = true;
      message.hidden = false;
      message.textContent = "暂无已截止的统计期。";
      return;
    }
    message.hidden = true;
    message.textContent = "";
    if (
      !polling ||
      JSON.stringify(current.weeks) !== JSON.stringify(data.weeks) ||
      JSON.stringify(current.week) !== JSON.stringify(data.week)
    )
      draw(data, focus, polling);
    current = { ...data, search };
  } catch (error) {
    if (controller.signal.aborted) return;
    const permanent = error.status === 400 || error.status === 404;
    if (!polling || permanent) {
      content.hidden = filters.hidden = true;
      for (const select of filters.querySelectorAll("select"))
        select.replaceChildren();
      summary.replaceChildren();
      roster.replaceChildren();
      axis.replaceChildren();
      current = null;
    }
    const reason =
      error.status === 404
        ? "引用来源已失效。" + unavailable
        : error.status === 400
          ? "周视图链接无效，请检查日期、版本和定位参数。"
          : "暂时无法读取每周填写率。";
    message.hidden = false;
    message.innerHTML = `${reason} ${permanent ? '<button type="button" data-action="reset">查看最近 12 期</button>' : '<button type="button" data-action="retry">重试</button>'}`;
  } finally {
    if (pending === controller) {
      pending = null;
      view.removeAttribute("aria-busy");
    }
  }
}

function navigate(params, focus) {
  const query = new URLSearchParams({ view: "report", section: "weeks" });
  for (const [key, value] of Object.entries(params))
    if (value !== undefined) query.set(key, value);
  const next = "?" + query;
  if (location.search !== next) history.pushState(history.state, "", next);
  refresh(false, focus);
}

filters.addEventListener("change", ({ target }) => {
  const p = Object.fromEntries(new URLSearchParams(location.search));
  navigate({
    ...pick(p, ...keys, "until", "kind"),
    ...scope(p),
    [target.name]: target.selectedIndex ? target.value : undefined,
  });
});

view.addEventListener("click", async (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  const { action, cutoffDate, kind, krId, log, offset, list } = button.dataset;
  if (action === "retry") return refresh();
  if (action === "reset") return navigate({});
  if (!current) return;
  const { weeks, week, latest } = current;
  const p = Object.fromEntries(new URLSearchParams(location.search));
  const filters = scope(p);
  const until = weeks.at(-1).cutoffDate;
  const base = { ...filters, ...pick(p, ...keys, "until") };
  const pinned = { ...filters, until, ...reference(week) };
  if (action === "latest") return navigate(filters);
  if (action === "earlier")
    return navigate({ ...filters, until: current.previous });
  if (action === "later") {
    const search = location.search;
    button.disabled = true;
    try {
      const range = await get(
        "/api/weeks/range",
        { from: until, to: latest },
        AbortSignal.timeout(15000),
      );
      if (search === location.search)
        navigate({ ...filters, until: range.weeks[12]?.cutoffDate });
    } catch {
      if (search === location.search) {
        message.hidden = false;
        message.textContent = "无法读取后续统计期，请重试。";
      }
    } finally {
      button.disabled = false;
    }
    return;
  }
  if (action === "live" || cutoffDate) {
    if (cutoffDate && cutoffDate === p.cutoffDate && p.reportId) return;
    const date = cutoffDate || week.cutoffDate;
    return navigate(
      { ...filters, until, cutoffDate: date },
      `[data-cutoff-date="${date}"]`,
    );
  }
  if (kind) return navigate({ ...base, kind }, `[data-kind="${kind}"]`);
  if (krId) return navigate({ ...pinned, kind: list, krId });
  if (log)
    return navigate({ ...pinned, kind: "logs", krId: p.krId, logId: log });
  if (offset)
    return navigate(
      { ...pinned, kind: current.page.kind, krId: p.krId, offset },
      "#week-roster button",
    );
});

function restore() {
  pending?.abort();
  pending = null;
  if (!view.hidden)
    refresh(
      current?.search === location.search && !view.hasAttribute("aria-busy"),
    );
}
const visibility = new MutationObserver(restore);
visibility.observe(view, {
  attributes: true,
  attributeFilter: ["hidden"],
});
window.addEventListener("popstate", () => {
  visibility.takeRecords();
  restore();
});
document.addEventListener("visibilitychange", () => refresh(true));
window.addEventListener("focus", () => refresh(true));
setInterval(() => refresh(true), 15000);
restore();
