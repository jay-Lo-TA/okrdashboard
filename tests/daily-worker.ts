// Only the clock and transport differ from the production worker.
import { mock } from "node:test";
import { install, scheduledSource } from "./scheduled-feishu";

const now = Date.parse(process.env.OKR_TEST_SYNC_NOW!);
mock.timers.enable({ apis: ["Date"], now });
scheduledSource.tables.logs.fields.filledAt = { id: "filledAt", type: 5 };
await install();
const transport = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = new URL(String(url));
  process.send?.(u.pathname);
  if (u.hostname !== "open.feishu.cn") throw new Error("禁止非飞书调用");
  const mode = process.env.OKR_TEST_SYNC_MODE;
  if (mode === "offline") throw new Error("模拟断网");
  if (u.pathname.includes("/wiki/"))
    return Response.json({
      code: 0,
      data: {
        node: {
          obj_type: "bitable",
          obj_token: mode === "drift" ? "other" : "test",
        },
      },
    });
  if (u.pathname.endsWith("/tbllogs/records")) {
    const filledAt = "2026-12-27T09:00:00.123+08:00";
    const items =
      now < Date.parse(filledAt)
        ? []
        : [
            {
              record_id: "sunday",
              fields: {
                date: "2026-12-26",
                filledAt,
                krIds: ["k1"],
                body: "周末未发布内容",
                author: "代填人",
              },
            },
          ];
    return Response.json({ code: 0, data: { items } });
  }
  return transport(url, init);
};
await import("../scripts/worker");
