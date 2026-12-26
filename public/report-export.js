import { installMeetingDetails } from "./meeting-focus-details.js";
import { focusLabels } from "./meeting-focus.js";

const view = document.getElementById("report-view");
// Also embedded in the standalone HTML. Keep this function self-contained.
function installReportNavigation(view) {
  function jump(id) {
    const target = document.getElementById(id);
    if (!target || !view.contains(target)) return;
    // Keep keyboard focus on the first KR while showing its group heading.
    const start = target.closest(".owner-group") || target;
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
    jump(decodeURIComponent(link.hash.slice(1)));
  });
  view.addEventListener("change", (event) => {
    if (event.target.matches(".owner-select")) jump(event.target.value);
  });
  let groups, links, select, bar, current;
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
    if (next === current) return;
    current = next;
    for (const link of links) {
      if (decodeURIComponent(link.hash.slice(1)) === current)
        link.setAttribute("aria-current", "location");
      else link.removeAttribute("aria-current");
    }
    select.value = current;
  }
  function update() {
    bar = view.querySelector(".topbar");
    groups = [...view.querySelectorAll(".owner-group")];
    links = view.querySelectorAll(".owner-jump");
    select = view.querySelector(".owner-select");
    current = null;
    highlight();
  }
  view.addEventListener("report:updated", update);
  view.addEventListener("scroll", highlight, { passive: true });
  new ResizeObserver(highlight).observe(view);
  update();
}
installReportNavigation(view);
view.addEventListener("click", (event) => {
  if (!event.target.closest(".report-download-button")) return;
  if (view.dataset.editingFocus) {
    alert("请先确认或取消正在编辑的例会重点，再下载报告。");
    return;
  }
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
  const range = copy
    .querySelector("#report-summary")
    .textContent.match(/\d{4}-\d{2}-\d{2} 至 \d{4}-\d{2}-\d{2}/)?.[0];
  const title = `进度日志汇总${range ? "_" + range.replace(" 至 ", "至") : ""}`;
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
