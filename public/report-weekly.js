import { sessionFetch } from "./session.js";
import {
  beijingTime,
  weekReportPath,
  weekRule,
  weekSourcePath,
} from "./report-format.js";
import { h } from "./report-view.js";

const picker = document.getElementById("week-publications");
const select = picker.querySelector("select");
const keys = ["cutoffDate", "reportId", "weekVersionId"];
const invalid = () =>
  Object.assign(new Error("周日志来源无效"), { status: 400 });

export async function loadPublication(signal) {
  const params = new URLSearchParams(location.search);
  const p = Object.fromEntries(params);
  const pinned = [...keys, "start", "end", "anchor", "krId", "logId"].some(
    (k) => k in p,
  );
  if (
    params.size !== Object.keys(p).length ||
    (pinned && !keys.every((k) => p[k]))
  )
    throw invalid();
  async function get(path) {
    const response = await sessionFetch("/api/" + path, { signal });
    if (!response.ok)
      throw Object.assign(new Error(), { status: response.status });
    return response.json();
  }
  const list = await get("weeks/list");
  const { weeks, currentReportId } = list;
  // An explicitly selected current report may be older than the list window.
  let ref = pinned ? p : weeks.find((w) => w.reportId === currentReportId);
  if (!ref && currentReportId) {
    const { report } = await get(
      "reports/" + encodeURIComponent(currentReportId),
    );
    if (report?.id !== currentReportId || !report.page.weekVersionId)
      throw invalid();
    ref = {
      reportId: report.id,
      weekVersionId: report.page.weekVersionId,
      cutoffDate:
        report.page.week?.cutoffDate ??
        beijingTime(report.data.run.end).slice(0, 10),
    };
  }
  if (!ref) return { list };
  const query = new URLSearchParams(keys.map((k) => [k, ref[k]]));
  const source = await get("weeks/source?" + query);
  const { week, report, hasUpdate } = source;
  if (
    keys.some((k) => week[k] !== ref[k]) ||
    report.id !== ref.reportId ||
    (("start" in p || "end" in p) &&
      (p.start !== week.start || p.end !== week.end))
  )
    throw invalid();
  const listed = weeks.find((w) => w.cutoffDate === week.cutoffDate);
  let latest = listed;
  if (hasUpdate && !latest) {
    const range = await get(
      "weeks/range?count=1&cutoffDate=" + encodeURIComponent(week.cutoffDate),
    );
    latest = range.weeks[0];
  }
  return { ...source, list, p, pinned, latest, listed };
}

export function showPicker(data) {
  picker.hidden = !data;
  if (!data) return;
  const {
    list: { weeks, from, to, currentReportId },
    pinned,
    report,
  } = data;
  const options = weeks.map((week) => {
    const label = [
      week.cutoffDate + " 截止",
      weekRule(week, false),
      week.rateLabel,
    ].join(" · ");
    return new Option(
      label,
      week.reportId,
      false,
      week.reportId === report?.id,
    );
  });
  if (!options.some((o) => o.selected)) {
    const placeholder = new Option(
      weeks.length ? "选择其他统计期" : "窗口内暂无周报",
      "",
      false,
      true,
    );
    placeholder.disabled = true;
    options.unshift(placeholder);
  }
  select.replaceChildren(...options);
  select.disabled = !weeks.length;
  picker.querySelector("span").textContent =
    from + " 至 " + to + " · 已发布 " + weeks.length + " 期";
  picker.querySelector("a").hidden = !pinned || !currentReportId;
  select.onchange = () => {
    const item = weeks.find((w) => w.reportId === select.value);
    if (item) location.assign(weekReportPath(item));
  };
}

export function publicationHeader(data) {
  const { week, hasUpdate, latest, listed, list } = data;
  const label = hasUpdate
    ? "历史发布版 · 本期已有更新"
    : week.reportId === list.currentReportId
      ? "当前周报"
      : "已发布周报";
  const links = [
    [weekReportPath(week), "本版链接"],
    [weekSourcePath({ ...week, kind: "all" }), "查看填写依据"],
  ];
  if (hasUpdate && latest?.reportId && latest.reportId !== week.reportId)
    links.unshift([weekReportPath(latest), "查看最新发布"]);
  const reason =
    listed?.changeReason ||
    (week.transition ? "口径或周期长度不同，不可直接比较" : "");
  return `<div class="week-release"><strong>${label}</strong>
    ${reason ? `<span>${h(reason)}</span>` : ""}
    <nav class="report-edit-controls" aria-label="周报来源">${links.map(([url, title]) => `<a href="${h(url)}">${title}</a>`).join("")}</nav>
    </div>`;
}

export function supplementHtml({ supplements, report }) {
  const { confirmed, unverifiedCount } = supplements;
  const titles = new Map(
    [...report.data.missing, ...report.data.entries.map((e) => e.node)].map(
      (n) => [n.id, n.title],
    ),
  );
  return `<section class="section week-supplements" id="supplements">
  <div class="section-heading"><h2>补填</h2><span>已确认补填 ${confirmed.length} 条 · 待核实 ${h(unverifiedCount)} 条</span></div>
  <p>补填和本期创建的待核实记录不计入填写率。确认结果单独更新。</p>
  ${confirmed
    .map(
      (log) => `<article data-log-id="${h(log.recordId)}">
    <h3>${log.krIds.map((id) => h(titles.get(id) ?? id)).join("、") || "未关联 KR"}</h3>
    <p class="log-meta">填报人 ${h(log.author || "未填写")} · 业务日期 ${h(log.businessDate)} · ${h(beijingTime(log.confirmedAt, "second"))} 确认（北京时间）</p>
    <pre class="progress-log-text">${h(log.body.trim() ? log.body : "正文为空")}</pre><p>日志 ID ${h(log.recordId)} · 关联 KR ${h(log.krIds.join("、") || "无")}</p>
    </article>`,
    )
    .join("")}</section>`;
}

export function locatePublication(view, { p }) {
  if (!p?.anchor && !p?.krId && !p?.logId) return;
  const anchor = p.anchor;
  const krId = p.krId || anchor?.match(/^report-kr-(.+)$/)?.[1];
  let target =
    anchor === "missing"
      ? view.querySelector("#missing")
      : anchor === "supplements"
        ? view.querySelector("#supplements")
        : view;
  if (krId && anchor !== "supplements") {
    target =
      target &&
      [
        ...target.querySelectorAll(
          anchor === "missing" ? "[data-missing-id]" : "[data-kr-id]",
        ),
      ].find((el) => (el.dataset.krId ?? el.dataset.missingId) === krId);
  }
  if (p.logId && target)
    target = [...target.querySelectorAll("[data-log-id]")].find(
      (el) => el.dataset.logId === p.logId,
    );
  if (!target) return "本版没有匹配的 KR 或日志。";
  if (target === view) return;
  target.tabIndex = -1;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: "center", behavior: "instant" });
}
