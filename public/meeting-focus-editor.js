import { sessionFetch } from "./session.js";
import { focusKeys, focusLabels } from "./meeting-focus.js";

const view = document.getElementById("report-view");
let pending = false,
  editor = null;
async function request(path, data) {
  const response = await sessionFetch(`/api/${path}`, {
    method: data ? "POST" : "GET",
    headers: data ? { "Content-Type": "application/json" } : {},
    body: data ? JSON.stringify(data) : undefined,
    cache: "no-store",
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || "请求失败，请重试");
  return body;
}
function notice(text) {
  const section = view.querySelector(".meeting-grid")?.closest(".section");
  if (!section) return;
  section.querySelector(".report-edit-message")?.remove();
  const message = document.createElement("p");
  message.className = "report-edit-message report-edit-controls";
  message.setAttribute("role", "status");
  message.textContent = text;
  section.querySelector(".section-heading").after(message);
}
function dirty() {
  return editor && editor.field.value !== editor.baseline;
}
function closeEditor(refresh = true) {
  if (editor) {
    editor.form.remove();
    editor.column.querySelector(".meeting-details-button").disabled = false;
    editor.column.querySelector("ul").hidden = false;
  }
  editor = null;
  delete view.dataset.editingFocus;
  view
    .querySelectorAll(".meeting-edit-button")
    .forEach((button) => (button.disabled = false));
  if (refresh) view.dispatchEvent(new Event("report:editing-ended"));
}
async function openEditor(column, key) {
  if (pending || editor) return;
  pending = true;
  view.dataset.editingFocus = "true";
  view
    .querySelectorAll(".meeting-edit-button")
    .forEach((button) => (button.disabled = true));
  const id = view.dataset.reportId;
  try {
    const report = await request(`admin/reports/${id}`);
    const form = document.createElement("form");
    form.className = "meeting-column-editor report-edit-controls";
    form.setAttribute("aria-label", `编辑${focusLabels[key]}`);
    form.innerHTML =
      '<p>每行一条重点，确认后立即生效并记录变更。</p><textarea rows="8"></textarea><div><button type="submit">确认修改</button><button type="button">取消</button></div><p role="alert" hidden></p>';
    const field = form.querySelector("textarea");
    field.setAttribute("aria-label", focusLabels[key]);
    field.value = report.meetingFocus[key].map((row) => row.text).join("\n");
    editor = { form, column, field, baseline: field.value };
    column.querySelector(".meeting-details-button").disabled = true;
    form.querySelector("button[type=button]").onclick = () => {
      if (!pending) closeEditor();
    };
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (pending) return;
      const error = form.querySelector("[role=alert]");
      error.hidden = true;
      pending = true;
      form
        .querySelectorAll("button,textarea")
        .forEach((input) => (input.disabled = true));
      try {
        const rows = field.value
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean);
        if (rows.length > 50 || rows.some((text) => text.length > 2000))
          throw new Error(
            "每栏最多 50 条重点，每条最多 2,000 字，请检查当前内容",
          );
        const edits = Object.fromEntries(
          focusKeys.map((k) => [
            k,
            report.meetingFocus[k].map((row) => row.text),
          ]),
        );
        edits[key] = rows;
        const updated = await request(`admin/reports/${id}/focus`, edits);
        closeEditor(false);
        view.dispatchEvent(
          new CustomEvent("report:confirmed", { detail: updated }),
        );
        notice(
          updated.unchanged
            ? "内容没有变化。"
            : `${focusLabels[key]}已更新，修改记录已保存。`,
        );
        view
          .querySelector(`[data-focus-category="${key}"] .meeting-edit-button`)
          ?.focus({ preventScroll: true });
      } catch (e) {
        error.textContent = `${e.message || "保存失败，请重试"}。当前输入已保留。`;
        error.hidden = false;
      } finally {
        pending = false;
        form
          .querySelectorAll("button,textarea")
          .forEach((input) => (input.disabled = false));
      }
    };
    column.querySelector("ul").before(form);
    column.querySelector("ul").hidden = true;
    view.querySelector(".report-edit-message")?.remove();
    field.focus({ preventScroll: true });
  } catch (e) {
    closeEditor();
    notice(e.message || "读取失败，请重试");
  } finally {
    pending = false;
  }
}
function install() {
  if (view.dataset.reportPreview === "true") return;
  for (const column of view.querySelectorAll(".meeting-column")) {
    if (column.querySelector(".meeting-edit-button")) continue;
    const key = column.dataset.focusCategory;
    const button = document.createElement("button");
    button.className = "meeting-edit-button report-edit-controls";
    button.textContent = "编辑";
    button.setAttribute("aria-label", `编辑${focusLabels[key]}`);
    button.onclick = () => openEditor(column, key);
    button.disabled = !!editor;
    column.querySelector("h3").append(button);
  }
}
view.addEventListener("report:updated", install);
window.addEventListener("beforeunload", (event) => {
  if (dirty()) {
    event.preventDefault();
    event.returnValue = "";
  }
});
install();
