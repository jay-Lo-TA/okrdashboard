import { requestId, sessionFetch } from "./session.js";
import { focusLabels } from "./meeting-focus.js";
import {
  beijingTime,
  reviewLabels,
  revisionLabel,
  weekRule,
} from "./report-format.js";
import { periodHtml, renderReport, signalLabels } from "./report-view.js";

const bar = document.querySelector(".preview-bar");
const view = document.getElementById("report-view");
const action = (name) => bar.querySelector(`[data-action=${name}]`);
const historyButton = action("history"),
  update = action("update"),
  current = action("current"),
  edit = action("edit"),
  cancel = action("cancel"),
  save = action("save"),
  publish = action("publish");
const status = bar.querySelector("[role=status]");
const error = bar.querySelector("[role=alert]");
const focusKeys = ["risks", "resources", "changes"];
const path = (id) => "/preview/" + encodeURIComponent(id);
let report,
  operation,
  busy = false;
const fields = new Map();

function element(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}
function link(id, label) {
  const anchor = element("a", label);
  anchor.href = path(id);
  anchor.target = "_blank";
  anchor.rel = "noopener";
  return anchor;
}
async function admin(path, data) {
  const response = await sessionFetch("/api/admin/" + path, {
    method: data ? "POST" : "GET",
    headers: data ? { "Content-Type": "application/json" } : {},
    body: data ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const result = await response.json();
  if (!response.ok)
    throw Object.assign(new Error(result.error || "请求失败，请重试"), {
      status: response.status,
    });
  return result;
}
function request(id, action = "", data) {
  return admin("reports/" + encodeURIComponent(id) + action, data);
}

function changesDialog() {
  const dialog = element("dialog", "", "review-history");
  dialog.setAttribute("aria-label", "修改记录");
  const head = element("header", "");
  const close = element("button", "关闭");
  close.onclick = () => dialog.close();
  head.append(
    element("strong", "修改记录"),
    link(report.review.originalId, "查看初稿"),
    close,
  );
  dialog.append(head);
  for (const revision of report.review.history.toReversed()) {
    const section = element("section", "");
    section.append(
      link(revision.after_report_id, `修订 ${revision.revision_number}`),
      ` · ${revision.username} · ${beijingTime(revision.created_at, "second")}（北京时间）`,
    );
    function diff(label, before, after) {
      if (before === after) return;
      section.append(
        element("h3", label),
        element("del", before),
        element("ins", after),
      );
    }
    if (revision.changes.update) {
      const { changedKrIds, snapshotId } = revision.changes.update;
      section.append(
        element("h3", "主动更新 · " + changedKrIds.length + " 项 KR"),
        element(
          "p",
          changedKrIds
            .map(
              (id) =>
                report.data.entries.find((e) => e.node.id === id)?.node.title ||
                id,
            )
            .join("、"),
        ),
        element("p", "正文快照 " + snapshotId),
      );
    }
    for (const { krId, before, after } of revision.changes.entries || []) {
      const title =
        report.data.entries.find((entry) => entry.node.id === krId)?.node
          .title ?? krId;
      diff(title + " · 摘要", before.summary, after.summary);
      for (const [key, label] of Object.entries(signalLabels))
        diff(title + " · " + label, before.signals[key], after.signals[key]);
    }
    for (const key of focusKeys) {
      const change = revision.changes[key];
      if (change)
        for (
          let i = 0;
          i < Math.max(change.before.length, change.after.length);
          i++
        )
          diff(
            focusLabels[key] + " · " + (i + 1),
            change.before[i] ?? "（新增）",
            change.after[i] ?? "（删除）",
          );
    }
    dialog.append(section);
  }
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

function addField(target, key, text, label, binding) {
  const field = element("textarea", text, "review-input report-edit-controls");
  field.dataset.field = key;
  field.setAttribute("aria-label", label);
  field.maxLength = 2000;
  field.rows = key === "summary" ? 3 : 2;
  field.required = true;
  fields.set(field, binding);
  target.after(field);
  return field;
}

const gap = () => report.data.run.ruleNumber && report.data.stats === null;
function manualFocus(column, key, rows) {
  const list = column.querySelector("ul");
  const add = element(
    "button",
    "添加" + focusLabels[key],
    "meeting-edit-button report-edit-controls",
  );
  column.append(add);
  function number() {
    add.disabled = list.children.length >= 40;
    [...list.children].forEach((item, index) => {
      const label = focusLabels[key] + " " + (index + 1);
      item.querySelector("textarea").setAttribute("aria-label", label);
      item.querySelector("button").setAttribute("aria-label", "删除" + label);
    });
  }
  function bind(item, text) {
    const field = addField(
      item.querySelector("p"),
      key,
      text,
      focusLabels[key],
      { manual: true },
    );
    const remove = element(
      "button",
      "删除",
      "meeting-edit-button report-edit-controls",
    );
    remove.onclick = () => {
      fields.delete(field);
      item.remove();
      number();
      add.focus();
      view.dispatchEvent(new Event("input"));
    };
    item.append(remove);
    return field;
  }
  rows.forEach((row, i) => bind(list.children[i], row.text));
  number();
  add.onclick = () => {
    const item = element("li", "");
    item.append(element("p", ""));
    list.append(item);
    bind(item, "").focus();
    number();
  };
}
function annotate() {
  for (const { node, analysis } of report.data.entries) {
    const item = document.getElementById("report-kr-" + node.id);
    const summary = item.querySelector(".ai-summary");
    if (summary)
      addField(
        summary,
        "summary",
        analysis.summary,
        node.title + " · AI 摘要",
        { krId: node.id },
      );
    for (const [key, label] of Object.entries(signalLabels))
      addField(
        item.querySelector(`[data-signal=${key}] dd span`),
        key,
        analysis.signals[key],
        node.title + " · " + label,
        { krId: node.id },
      );
  }
  for (const key of focusKeys) {
    const column = view.querySelector(`[data-focus-category=${key}]`);
    const rows = report.meetingFocus[key];
    if (gap()) {
      manualFocus(column, key, rows);
      continue;
    }
    rows.forEach((row, i) => {
      if (
        row.manual
          ? !report.data.run.contentSnapshotId
          : !row.krIds?.length || !row.evidenceIds?.length
      )
        return;
      const item = column.querySelector("ul").children[i];
      addField(
        item.querySelector("p"),
        key,
        row.text,
        focusLabels[key] + " " + (i + 1),
        { index: i },
      );
    });
  }
}

function showSuggestions({ suggestions, changedKrIds, baseId }, editing) {
  const notice = element(
    "p",
    `本次更新涉及 ${changedKrIds.length} 项 KR，保留人工修改。AI 建议仅供复核。`,
    "review-suggestion report-edit-controls",
  );
  notice.append(" ", link(baseId, "查看更新前版本"));
  view.querySelector(".week-change")?.after(notice);
  function suggest(target, text, field, label) {
    const suggestion = element(
      "aside",
      "",
      "review-suggestion report-edit-controls",
    );
    suggestion.append(
      element("strong", "AI 建议 · " + label),
      element("p", text),
    );
    if (editing && field) {
      const adopt = element(
        "button",
        "采用" + label + "建议",
        "meeting-edit-button report-edit-controls",
      );
      adopt.onclick = () => {
        field.value = text;
        field.dispatchEvent(new Event("input", { bubbles: true }));
        field.focus();
      };
      suggestion.append(adopt);
    }
    target.append(suggestion);
  }
  for (const entry of suggestions.entries) {
    const item = document.getElementById("report-kr-" + entry.krId);
    const saved = report.data.entries.find(
      (e) => e.node.id === entry.krId,
    )?.analysis;
    if (!item || !saved) continue;
    for (const [key, label] of Object.entries({
      summary: "摘要",
      ...signalLabels,
    })) {
      const summary = key === "summary";
      const text = summary ? entry.summary : entry.signals[key];
      if (text === (summary ? saved.summary : saved.signals[key])) continue;
      const container = item.querySelector(
        summary ? ".signals" : `[data-signal=${key}] dd`,
      );
      const field = item.querySelector(`textarea[data-field=${key}]`);
      suggest(container, text, field, label);
      if (summary)
        (field ?? container.querySelector(".ai-summary")).after(
          container.lastElementChild,
        );
    }
  }
  for (const key of focusKeys) {
    const column = view.querySelector(`[data-focus-category=${key}]`);
    const rows = report.meetingFocus[key];
    for (const item of suggestions.meetingFocus[key]) {
      if (rows.some((row) => row.text === item.text)) continue;
      const matches = rows.flatMap((row, i) =>
        row.krIds.some((id) => item.krIds.includes(id)) ? [i] : [],
      );
      // Meeting suggestions may merge or split KRs. Only offer one-click
      // adoption if the retained citations cover exactly the same evidence.
      const i = matches[0];
      const same =
        matches.length === 1 &&
        ["krIds", "evidenceIds"].every(
          (k) =>
            item[k].length === rows[i][k].length &&
            item[k].every((id) => rows[i][k].includes(id)),
        );
      const field =
        same &&
        column.querySelector("ul").children[i].querySelector("textarea");
      suggest(column, item.text, field, focusLabels[key]);
    }
  }
}
function render(editing = false, message = "") {
  const { review, data, id } = report;
  const week = review.week;
  const writable =
    review.latestId === id && review.previewToken && (!week || week.writable);
  const pending = review.status === "pending";
  fields.clear();
  if (editing) view.dataset.editing = "true";
  else delete view.dataset.editing;
  view.dataset.reportId = id;
  view.innerHTML = renderReport(data, false, report.page);
  // The KR header shows only the latest value. Keep individual reports beside their text.
  for (const { node, logs } of data.entries) {
    if (logs.length < 2) continue;
    logs.forEach(({ reportedProgress }, i) => {
      if (reportedProgress == null) return;
      const log = document.getElementById(
        report.page.items[node.id].logs[i].id,
      );
      log
        .querySelector(".log-meta")
        .append(element("span", "本条自报 " + reportedProgress + "%"));
    });
  }
  if (editing) annotate();
  if (review.update) showSuggestions(review.update, editing);
  view.querySelector(".report-download-button").disabled = editing;
  view.dispatchEvent(new Event("report:updated"));
  bar.querySelector("strong").textContent = [
    editing ? "编辑中" : reviewLabels[review.status],
    revisionLabel(review.revision, data.editedAt, data.run.weekKind),
  ].join(" · ");
  bar.querySelector(".review-period").innerHTML = periodHtml({
    ...data.run,
    weekVersionId: report.page.weekVersionId,
  });
  if (report.page.week)
    bar
      .querySelector(".review-period")
      .append(" · " + weekRule(report.page.week));
  historyButton.hidden = !review.history.length;
  historyButton.disabled = false;
  edit.disabled = cancel.disabled = false;
  edit.hidden = editing || !writable || (!data.entries.length && !gap());
  current.hidden =
    editing ||
    !week?.baseVersion ||
    !report.was_published ||
    week.reportId !== id ||
    week.currentReportId === id;
  update.hidden = editing || !data.run.ruleNumber || !week?.latest || !writable;
  update.textContent = "更新本期周报";
  update.disabled = current.disabled = false;
  edit.textContent = pending ? "编辑草稿" : "修订报告";
  save.hidden = cancel.hidden = !editing;
  save.disabled = true;
  publish.hidden =
    editing || !(review.status === "current" || (pending && writable));
  publish.disabled = !pending;
  publish.textContent = pending ? "确认复核并发布" : "当前已发布";
  const note = week
    ? [
        week.latest ? "最近已截止期" : "历史统计期",
        !review.previewToken
          ? "本版只读。"
          : !week.latest
            ? "首次发布后只读，不改变团队当前周报。"
            : pending && week.reportId
              ? "重新发布前，成员仍看到上次正式版。"
              : !data.run.ruleNumber
                ? "沿用旧版口径，复核与发布不重算统计。"
                : "更新只生成待复核稿，不改变冻结统计。",
        gap() && !week.reportId
          ? "需补充证据时，请在首次发布前前往同步记录。"
          : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  status.textContent = editing
    ? gap()
      ? "仅可添加、修改或删除人工会议说明，不能更改统计依据。"
      : "仅可改摘要、分析和会议重点。保存后仍需确认发布。"
    : [message, note].filter(Boolean).join(" ");
  if (review.latestId !== id)
    status.replaceChildren("本版只读。", link(review.latestId, "查看最新版本"));
  else if (!review.previewToken && !week)
    status.textContent = "此版本仅供核对，无法编辑或发布。";
  status.hidden = !status.textContent;
  error.hidden = true;
}
function beginEdit(key) {
  render(true);
  const field = gap()
    ? view.querySelector(".gap-focus :is(textarea,button)")
    : focusKeys.includes(key)
      ? view.querySelector(`[data-focus-category=${key}] textarea`)
      : view.querySelector(".kr-item textarea");
  field?.focus({ preventScroll: true });
  field?.scrollIntoView({ block: "center", behavior: "instant" });
}
function dirty() {
  if (!view.dataset.editing) return false;
  if (
    gap() &&
    focusKeys.some(
      (key) =>
        report.meetingFocus[key].length !==
        view.querySelectorAll(`textarea[data-field=${key}]`).length,
    )
  )
    return true;
  return [...fields.keys()].some((field) => field.value !== field.defaultValue);
}
function changes() {
  const entries = new Map(),
    meetingFocus = {};
  if (gap()) {
    for (const key of focusKeys) {
      const values = [
        ...view.querySelectorAll(`textarea[data-field=${key}]`),
      ].map((field) => {
        if (!field.value.trim()) {
          field.focus();
          throw new Error("请填写人工说明，或删除空白条目。");
        }
        return field.value.trim();
      });
      if (
        JSON.stringify(values) !==
        JSON.stringify(report.meetingFocus[key].map((row) => row.text))
      )
        meetingFocus[key] = values;
    }
    return { entries: [], meetingFocus };
  }
  for (const [field, { krId, index }] of fields) {
    if (field.value === field.defaultValue) continue;
    const value = field.value.trim(),
      key = field.dataset.field;
    if (!value || value.length > 2000) {
      field.focus();
      throw new Error("每项须填写 1 至 2,000 字。");
    }
    if (krId) {
      const entry = entries.get(krId) || { krId };
      if (key === "summary") entry.summary = value;
      else (entry.signals ??= {})[key] = value;
      entries.set(krId, entry);
    } else {
      meetingFocus[key] ??= report.meetingFocus[key].map((row) => row.text);
      meetingFocus[key][index] = value;
    }
  }
  return { entries: [...entries.values()], meetingFocus };
}
async function preview(id, message) {
  const result = await request(id);
  if (result.id !== id || !result.review)
    throw new Error("无法核对预览版本，请重新加载。");
  report = result;
  operation = null;
  const params = new URLSearchParams(location.search);
  const key = params.get("edit");
  if (key && report.review.latestId !== id) {
    location.replace(
      path(report.review.latestId) + "?edit=" + encodeURIComponent(key),
    );
    return;
  }
  const anchor =
    !message && !key && location.hash.startsWith("#report-kr-")
      ? location.hash
      : "";
  const logId = anchor && params.get("logId");
  const search = logId ? "?logId=" + encodeURIComponent(logId) : "";
  history.replaceState(null, "", path(id) + search + anchor);
  render(false, message);
  if (key && !edit.hidden) beginEdit(key);
  else if (message) view.scrollTo({ top: 0, behavior: "instant" });
  else if (anchor) {
    const item = document.getElementById(decodeURIComponent(anchor.slice(1)));
    if (item && view.contains(item)) {
      const target = logId
        ? [...item.querySelectorAll("[data-log-id]")].find(
            (el) => el.dataset.logId === logId,
          )
        : item;
      if (!target) return;
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
      target.scrollIntoView({
        block: logId ? "center" : "start",
        behavior: "instant",
      });
    }
  }
}
function lock() {
  busy = true;
  error.hidden = true;
  status.hidden = false;
  const controls = [
    ...bar.querySelectorAll("button:enabled"),
    ...view.querySelectorAll("button.report-edit-controls:enabled"),
  ];
  for (const control of controls) control.disabled = true;
  for (const field of fields.keys()) field.readOnly = true;
  return () => {
    for (const control of controls) control.disabled = false;
    for (const field of fields.keys()) field.readOnly = false;
  };
}

async function changeWeek(selecting) {
  if (busy || view.dataset.editing) return;
  const { id, review } = report;
  const { sourceKey, baseVersion } = review.week;
  const release = lock();
  try {
    if (selecting) {
      status.textContent = "正在切换团队当前周报…";
      await admin("week-publications", {
        sourceKey,
        reportId: id,
        baseVersion,
      });
      await preview(id, "已切换当前周报，按日报告保持不变。");
      return;
    }
    if (
      !review.previewToken ||
      !review.week.latest ||
      !review.week.writable ||
      id !== review.latestId
    )
      throw new Error("请核对最近已截止期的最新版本。");
    // Keep the request ID across a lost response. Once accepted, resume
    // reading that job instead of submitting another sync.
    operation ??= { requestId: requestId() };
    status.textContent = "正在同步飞书并核对本期变更…";
    if (!operation.jobId) {
      const result = await request(id, "/update", {
        baseId: id,
        previewToken: review.previewToken,
        requestId: operation.requestId,
      });
      operation.jobId = result.jobId;
    } else if (operation.failed) {
      operation.failed = false;
      await admin("week-tasks/retry", { sourceKey, jobId: operation.jobId });
    }
    while (true) {
      const job = await admin("jobs/" + encodeURIComponent(operation.jobId));
      if (job.status === "succeeded") {
        const { reportId, unchanged } = job.output;
        await preview(
          reportId,
          unchanged
            ? "本期内容没有变化，未生成新版本。"
            : "已生成新的待复核稿，尚未发布。",
        );
        return;
      }
      if (["failed", "interrupted"].includes(job.status)) {
        operation.failed = true;
        throw new Error(
          (job.error || "本期更新中断。") + " 已保留原草稿和正式版。",
        );
      }
      status.textContent =
        (job.stage || "等待处理") + " · 更新完成后仍需复核发布。";
      await new Promise((resolve) => setTimeout(resolve, 1800));
    }
  } catch (e) {
    release();
    status.hidden = true;
    error.hidden = false;
    error.textContent =
      e instanceof TypeError || e.name === "TimeoutError"
        ? "连接中断，请重试。"
        : e.message;
    if (e.status === 409) {
      error.append(" ", link(id, "重新预览"));
      operation = null;
      update.disabled =
        current.disabled =
        publish.disabled =
        edit.disabled =
          true;
    } else if (!selecting)
      update.textContent = operation?.failed
        ? "重试更新"
        : operation?.jobId
          ? "查看更新结果"
          : "重新提交更新";
  } finally {
    busy = false;
  }
}
async function submit(confirming) {
  if (
    busy ||
    !report.review.previewToken ||
    (confirming && view.dataset.editing)
  )
    return;
  const { id, review } = report;
  let updated, release;
  try {
    const body = {
      baseId: id,
      previewToken: review.previewToken,
      ...(confirming ? { confirmed: true } : changes()),
    };
    release = lock();
    status.textContent = confirming ? "正在发布…" : "正在保存…";
    status.hidden = false;
    updated = await request(id, confirming ? "/publish" : "/revisions", body);
    await preview(
      updated.id,
      confirming
        ? review.week && !review.week.latest
          ? "本期已首次发布，当前周报未改变。"
          : "已发布此版本，团队看板已更新。"
        : updated.unchanged
          ? "内容没有变化。"
          : "草稿已保存，请核对本版后再确认发布。",
    );
  } catch (e) {
    status.hidden = true;
    error.hidden = false;
    error.dataset.validation = String(!release);
    const detail =
      e instanceof TypeError || e.name === "TimeoutError"
        ? "网络异常，请重试。"
        : e.message;
    error.textContent = detail + (confirming ? "" : " 当前输入已保留。");
    if (updated) {
      error.replaceChildren(
        confirming ? "已发布。" : "草稿已保存。",
        link(updated.id, "查看最新版本"),
      );
    } else if (e.status === 409) {
      const anchor = link(id, "查看最新版本");
      error.append(" ", anchor);
      const latest = await request(id).catch(() => null);
      if (latest) anchor.href = path(latest.review.latestId);
    }
    release?.();
  } finally {
    busy = false;
  }
}
view.addEventListener("input", () => {
  if (!view.dataset.editing) return;
  if (error.dataset.validation === "true") {
    error.hidden = true;
    error.textContent = "";
  }
  save.disabled = !dirty();
  status.textContent = save.disabled
    ? "尚未修改。"
    : "有未保存的修改，保存后才能确认发布。";
  status.hidden = false;
});
window.addEventListener("beforeunload", (event) => {
  if (!dirty()) return;
  event.preventDefault();
  event.returnValue = "";
});
document.querySelector(".sign-out")?.addEventListener(
  "click",
  (event) => {
    if (dirty() && !confirm("有未保存的修改，确定退出并放弃修改吗？"))
      event.stopImmediatePropagation();
  },
  true,
);
edit.onclick = () => beginEdit("report");
cancel.onclick = () => {
  render();
  edit.focus();
};
historyButton.onclick = changesDialog;
current.onclick = () => changeWeek(true);
update.onclick = () => changeWeek(false);
save.onclick = () => submit(false);
publish.onclick = () => submit(true);
preview(view.dataset.reportId).catch(() => {
  status.replaceChildren(
    "复核版本读取失败。",
    link(view.dataset.reportId, "重新预览"),
  );
});
