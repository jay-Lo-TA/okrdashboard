import { installMeetingDetails } from "./meeting-focus-details.js";
import { focusLabels } from "./meeting-focus.js";

const view = document.getElementById("report-view");
// Also embedded in the standalone HTML. Keep this function self-contained.
function installReportNavigation(view) {
  function jump(id) {
    const target = document.getElementById(id);
    if (!target || !view.contains(target)) return;
    // Keep keyboard focus on the first KR while showing its group heading.
    const start = target.matches(".progress-log")
      ? target
      : target.closest(".owner-group") || target;
    const top =
      start.getBoundingClientRect().top -
      view.getBoundingClientRect().top +
      view.scrollTop -
      view.querySelector(".topbar").offsetHeight -
      16;
    view.scrollTo({ top: Math.max(0, top) });
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
  }
  view.addEventListener("click", (event) => {
    const link = event.target.closest('a[href^="#"]');
    if (!link) return;
    event.preventDefault();
    link.closest("dialog")?.close();
    jump(decodeURIComponent(link.hash.slice(1)));
  });
  view.addEventListener("change", (event) => {
    if (!event.target.matches(".owner-select")) return;
    // Joint owners can share a destination. Keep the exact option throughout
    // the smooth jump, including while other groups cross the top edge.
    selected = event.target.selectedOptions[0];
    jumping = true;
    jump(selected.value);
  });
  let groups, links, select, bar, current, selected, jumping;
  function highlight() {
    if (!bar || view.hidden) return;
    const boundary = bar.getBoundingClientRect().bottom + 64;
    const group = groups.find(
      (el) => el.getBoundingClientRect().bottom > boundary,
    );
    const next =
      group && group.getBoundingClientRect().top <= boundary
        ? group.querySelector(".kr-item").id
        : "";
    if (jumping && next !== selected.value) return;
    jumping = false;
    if (next === current) return;
    current = next;
    for (const link of links) {
      if (decodeURIComponent(link.hash.slice(1)) === current)
        link.setAttribute("aria-current", "location");
      else link.removeAttribute("aria-current");
    }
    if (current === selected?.value) selected.selected = true;
    else select.value = current;
  }
  function update() {
    bar = view.querySelector(".topbar");
    groups = [...view.querySelectorAll(".owner-group")];
    links = view.querySelectorAll(".owner-jump");
    select = view.querySelector(".owner-select");
    current = null;
    selected = null;
    jumping = false;
    highlight();
  }
  view.addEventListener("report:updated", update);
  view.addEventListener("scroll", highlight, { passive: true });
  view.addEventListener("scrollend", () => {
    jumping = false;
    highlight();
  });
  new ResizeObserver(highlight).observe(view);
  update();
}
installReportNavigation(view);
view.addEventListener("click", (event) => {
  if (!event.target.closest(".report-download-button")) return;
  if (view.dataset.editing) return;
  // Export the displayed version, including confirmed manual changes, without
  // fetching a newer report or carrying any dashboard data or admin controls.
  const copy = view.cloneNode(true);
  copy.removeAttribute("hidden");
  copy.removeAttribute("role");
  copy.removeAttribute("aria-labelledby");
  for (const key of Object.keys(copy.dataset)) delete copy.dataset[key];
  copy
    .querySelectorAll(
      "dialog,.report-edit-controls,.meeting-edit-button,.report-download-button",
    )
    .forEach((el) => el.remove());
  const dates = copy
    .querySelector("#report-summary")
    .textContent.match(/\d{4}-\d{2}-\d{2}/g);
  const title =
    "进度日志汇总" + (dates?.length >= 2 ? `_${dates[0]}至${dates[1]}` : "");
  const output = document.implementation.createHTMLDocument(title);
  output.documentElement.lang = "zh-CN";
  const charset = output.createElement("meta");
  charset.setAttribute("charset", "utf-8");
  const viewport = output.createElement("meta");
  viewport.name = "viewport";
  viewport.content = "width=device-width,initial-scale=1";
  const style = output.createElement("style");
  style.textContent = [...document.querySelectorAll("style")]
    .map((el) => el.textContent)
    .join("\n");
  output.head.prepend(charset, viewport);
  output.head.append(style);
  output.body.append(copy);
  const script = output.createElement("script");
  script.textContent = `(${installMeetingDetails.toString()})(document.getElementById("report-view"),${JSON.stringify(focusLabels)});
    (${installReportNavigation.toString()})(document.getElementById("report-view"));`;
  output.body.append(script);
  const blob = new Blob(
    ["<!doctype html>\n", output.documentElement.outerHTML],
    { type: "text/html;charset=utf-8" },
  );
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${title}.html`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
