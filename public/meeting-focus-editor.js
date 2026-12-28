import { focusLabels } from "./meeting-focus.js";

const view = document.getElementById("report-view");
function install() {
  const grid = view.querySelector(".meeting-grid");
  if (
    view.dataset.section === "weekly" ||
    !grid ||
    !view.querySelector(".kr-item") ||
    grid.parentElement.querySelector(".meeting-edit-button")
  )
    return;
  function add(target, key, label) {
    const button = document.createElement("button");
    button.className = "meeting-edit-button report-edit-controls";
    button.textContent = key === "report" ? label : "编辑";
    button.setAttribute("aria-label", label);
    button.onclick = () => {
      location.assign(`/preview/${view.dataset.reportId}?edit=${key}`);
    };
    target.append(button);
  }
  add(grid.previousElementSibling, "report", "修订报告");
  for (const column of grid.querySelectorAll(".meeting-column")) {
    const key = column.dataset.focusCategory;
    if (
      key !== "missing" &&
      column.querySelector("li:not(:has(small:not(.revision-note))) p")
    )
      add(column.querySelector("h3"), key, "编辑" + focusLabels[key]);
  }
}
view.addEventListener("report:updated", install);
install();
