import { sessionFetch } from "./session.js";
import { renderReport } from "./report-view.js";
import {
  loadPublication,
  locatePublication,
  publicationHeader,
  showPicker,
  supplementHtml,
} from "./report-weekly.js";
import "./report-weeks.js";
const view = document.getElementById("report-view");
let version = view.dataset.reportId || "";
let inflight;
let publicationKey = "";
const note = document.createElement("p");
note.className = "report-update-note";
note.setAttribute("role", "status");
note.hidden = true;
view.before(note);
function displayReport(report, publication) {
  const key = publication
    ? JSON.stringify([
        publication.hasUpdate,
        publication.latest?.reportId,
        !report && publication.list.weeks.length,
        publication.supplements,
        publication.list.currentReportId,
        publication.listed?.changeReason,
      ])
    : "";
  if ((report?.id || "") === version && key === publicationKey) return;
  publicationKey = key;

  const top = view.scrollTop;
  const boundary = view.getBoundingClientRect().top + 80;
  const anchor = [...view.querySelectorAll(".kr-item")].find(
    (e) => e.getBoundingClientRect().bottom > boundary,
  );
  const anchorId = anchor?.dataset.krId;
  const offset = anchor?.getBoundingClientRect().top;
  const focused = view.contains(document.activeElement)
    ? document.activeElement.closest(".kr-item")?.dataset.krId
    : null;
  // Values are escaped by the fixed renderer; the API contains report data, never AI HTML.
  view.innerHTML = renderReport(report?.data || null, false, report?.page);
  if (publication) {
    const wrap = view.querySelector(".wrap");
    if (report) {
      wrap.insertAdjacentHTML("afterbegin", publicationHeader(publication));
      (
        view.querySelector(".stats") ?? view.querySelector(".section")
      ).insertAdjacentHTML("afterend", supplementHtml(publication));
    } else {
      wrap.querySelector("h1").textContent = "暂无当前周报";
      wrap.querySelector("p").textContent = publication.list.weeks.length
        ? "可从近六个月周日志中选择已发布的统计期。"
        : "近六个月暂无已发布周日志。";
    }
  }
  view.scrollTop = top;
  const target = [...view.querySelectorAll(".kr-item")].find(
    (e) => e.dataset.krId === anchorId,
  );
  if (target && offset !== undefined)
    view.scrollTop += target.getBoundingClientRect().top - offset;
  if (focused)
    [...view.querySelectorAll(".kr-item")]
      .find((e) => e.dataset.krId === focused)
      ?.focus({ preventScroll: true });
  version = report?.id || "";
  view.dataset.reportId = version;
  view.dispatchEvent(new Event("report:updated"));
}
async function refresh(reset = false) {
  const weekly = view.dataset.section === "weekly";
  if (reset) {
    inflight?.abort();
    inflight = null;
    showPicker(null);
    version = view.dataset.reportId = "";
    publicationKey = null;
    view.innerHTML =
      '<div class="wrap empty-report" role="status">正在读取报告…</div>';
    note.hidden = true;
    note.textContent = "";
  }
  if (inflight || document.hidden || view.hidden || view.dataset.readingFocus)
    return;
  const controller = new AbortController();
  inflight = controller;
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(15000),
  ]);
  const requestedSearch = location.search;
  try {
    let report, publication;
    if (weekly) {
      publication = await loadPublication(signal);
      report = publication.report;
    } else {
      const response = await sessionFetch("/api/reports/current", { signal });
      if (!response.ok) throw new Error("unavailable");
      ({ report } = await response.json());
    }
    if (
      controller.signal.aborted ||
      view.dataset.readingFocus ||
      requestedSearch !== location.search
    )
      return;
    const sections = document.getElementById("report-sections");
    if (!weekly && sections.dataset.default === "weekly")
      sections.querySelector('[data-section="daily"]').textContent = report
        ?.page.weekVersionId
        ? "原当期报告"
        : "按日报告";
    showPicker(view.hidden ? null : publication);
    const initial = publicationKey === null;
    displayReport(report, publication);
    note.hidden = true;
    note.textContent = "";
    if (weekly && initial) {
      const missing = locatePublication(view, publication);
      if (missing) {
        note.hidden = false;
        note.textContent = missing;
      }
    }
  } catch (error) {
    if (controller.signal.aborted) return;
    const invalid = weekly && [400, 403, 404].includes(error.status);
    if (invalid || !version) {
      version = view.dataset.reportId = "";
      publicationKey = null;
      view.replaceChildren();
      showPicker(null);
    }
    note.textContent = invalid
      ? "该周日志来源已失效或无权查看。"
      : version
        ? "暂时无法检查报告更新，当前内容仍可阅读。"
        : "暂时无法读取报告。";
    const retry = document.createElement("button");
    retry.textContent = invalid ? "返回周日志" : "重试";
    retry.onclick = () =>
      invalid
        ? location.assign("/dashboard?view=report&section=weekly")
        : refresh(!version);
    note.append(" ", retry);
    note.hidden = view.hidden;
  } finally {
    if (inflight === controller) inflight = null;
  }
}
view.addEventListener("report:editing-ended", () => refresh());
document.addEventListener("visibilitychange", () => {
  if (!view.hidden) refresh();
});
window.addEventListener("focus", () => {
  if (!view.hidden) refresh();
});
setInterval(() => {
  if (!view.hidden) refresh();
}, 15000);
let section;
function restore() {
  if (view.hidden) {
    inflight?.abort();
    inflight = null;
  }
  const next = view.dataset.section;
  const reset = section !== next && (!!section || next === "weekly");
  section = next;
  const picker = document.getElementById("week-publications");
  picker.hidden = view.hidden || next !== "weekly" || !publicationKey;
  note.hidden = view.hidden || !note.textContent;
  if (!view.hidden || reset) refresh(reset);
}
const observer = new MutationObserver(restore);
observer.observe(view, {
  attributes: true,
  attributeFilter: ["hidden", "data-section"],
});
window.addEventListener("popstate", () => {
  observer.takeRecords();
  if (view.dataset.section === "weekly") section = "";
  restore();
});
restore();
