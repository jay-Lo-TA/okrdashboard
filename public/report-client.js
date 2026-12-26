import { sessionFetch } from "./session.js";
import { renderReport } from "./report-view.js";
const view = document.getElementById("report-view");
let version = view.dataset.reportId || "";
let inflight = false;
const note = document.createElement("p");
note.className = "report-update-note";
note.setAttribute("role", "status");
note.hidden = true;
view.before(note);
function displayReport(report) {
  if ((report?.id || "") === version) return;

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
  view.innerHTML = renderReport(report?.data || null);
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
async function refresh() {
  if (
    inflight ||
    document.hidden ||
    view.dataset.editingFocus ||
    view.dataset.readingFocus
  )
    return;
  inflight = true;
  const requestedVersion = version;
  try {
    const response = await sessionFetch("/api/reports/current", {
      cache: "no-store",
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error("unavailable");
    const { report } = await response.json();
    if (
      view.dataset.editingFocus ||
      view.dataset.readingFocus ||
      requestedVersion !== version
    )
      return;
    displayReport(report);
    note.hidden = true;
    note.textContent = "";
  } catch {
    note.textContent = "暂时无法检查报告更新，当前内容仍可阅读。";
    note.hidden = view.hidden;
  } finally {
    inflight = false;
  }
}
document.getElementById("report-tab").addEventListener("click", refresh);
view.addEventListener("report:editing-ended", refresh);
view.addEventListener("report:confirmed", (event) =>
  displayReport(event.detail),
);
document.addEventListener("visibilitychange", () => {
  if (!view.hidden) refresh();
});
window.addEventListener("focus", () => {
  if (!view.hidden) refresh();
});
setInterval(() => {
  if (!view.hidden) refresh();
}, 15000);
refresh();

new MutationObserver(() => {
  note.hidden = view.hidden || !note.textContent;
  if (!view.hidden) refresh();
}).observe(view, { attributes: true, attributeFilter: ["hidden"] });
