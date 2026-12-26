import { sessionFetch } from "./session.js";
const bar = document.querySelector("[data-publish-report]");
if (bar) {
  const button = bar.querySelector("button");
  const message = bar.querySelector("[role=status]");
  button.addEventListener("click", async () => {
    button.disabled = true;
    button.textContent = "正在发布…";
    message.hidden = true;
    try {
      const response = await sessionFetch(
        `/api/admin/reports/${bar.dataset.publishReport}/publish`,
        { method: "POST" },
      );
      if (!response.ok) {
        const { error } = await response.json();
        throw new Error(error || "发布失败，请重试");
      }
      button.textContent = "当前已发布";
      message.textContent = "已发布此版本，公开看板已更新。";
    } catch (error) {
      button.disabled = false;
      button.textContent = "发布报告";
      message.textContent =
        error instanceof Error ? error.message : "发布失败，请重试";
    }
    message.hidden = false;
  });
}
