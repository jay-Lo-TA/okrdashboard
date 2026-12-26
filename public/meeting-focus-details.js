import { focusLabels } from "./meeting-focus.js";

export function installMeetingDetails(view, focusLabels) {
  function openDetails(column) {
    if (
      view.dataset.readingFocus ||
      column.querySelector(".meeting-column-editor")
    )
      return;
    const dialog = document.createElement("dialog");
    dialog.className = "meeting-detail-dialog";
    dialog.dataset.focusCategory = column.dataset.focusCategory;
    dialog.setAttribute("aria-labelledby", "meeting-detail-title");
    dialog.innerHTML =
      '<header><h2 id="meeting-detail-title"></h2><button type="button" aria-label="关闭栏目详情">关闭</button></header><div class="meeting-detail-content"></div>';
    dialog
      .querySelector("button")
      .addEventListener("click", () => dialog.close());
    dialog.querySelector("h2").textContent =
      focusLabels[column.dataset.focusCategory];
    const items = column.querySelector("ul").cloneNode(true);
    items.className = "meeting-detail-items";
    items.hidden = false;
    dialog.querySelector(".meeting-detail-content").append(items);
    view.dataset.readingFocus = "true";
    view.append(dialog);
    dialog.addEventListener("close", () => {
      dialog.remove();
      delete view.dataset.readingFocus;
      column
        .querySelector(".meeting-details-button")
        ?.focus({ preventScroll: true });
      view.dispatchEvent(new Event("report:editing-ended"));
    });
    dialog.addEventListener("click", (event) => {
      const r = dialog.getBoundingClientRect();
      if (
        event.target === dialog &&
        (event.clientX < r.left ||
          event.clientX > r.right ||
          event.clientY < r.top ||
          event.clientY > r.bottom)
      )
        dialog.close();
    });
    dialog.showModal();
  }
  view.addEventListener("dblclick", (event) => {
    if (event.target.closest("button,a,form,input,textarea,select")) return;
    const column = event.target.closest(".meeting-column");
    if (column) openDetails(column);
  });
  view.addEventListener("click", (event) => {
    const button = event.target.closest(".meeting-details-button");
    if (button) openDetails(button.closest(".meeting-column"));
  });
}
installMeetingDetails(document.getElementById("report-view"), focusLabels);
