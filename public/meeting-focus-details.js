import { focusLabels } from "./meeting-focus.js";

export function installMeetingDetails(view, focusLabels) {
  function openDetails(column) {
    // close() is synchronous, but the previous dialog's close event may still be queued.
    const previous = view.querySelector(".meeting-detail-dialog");
    if (previous?.open || column.querySelector(".review-input")) return;
    previous?.remove();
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
    items
      .querySelectorAll(".report-edit-controls")
      .forEach((item) => item.remove());
    items.className = "meeting-detail-items";
    items.hidden = false;
    dialog.querySelector(".meeting-detail-content").append(items);
    view.dataset.readingFocus = "true";
    view.append(dialog);
    dialog.addEventListener("close", () => {
      if (!dialog.isConnected) return;
      dialog.remove();
      delete view.dataset.readingFocus;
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
    // Native close restores focus synchronously, including after a double-click.
    column
      .querySelector(".meeting-details-button")
      ?.focus({ preventScroll: true });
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
