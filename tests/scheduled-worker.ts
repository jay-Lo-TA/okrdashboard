import { install } from "./scheduled-feishu";
import { mockModel, modelInput } from "./fixtures";
await install();
if (process.env.OKR_TEST_MODEL_TIMEOUT_ONCE === "1") {
  const transport = globalThis.fetch;
  let timedOut = false;
  globalThis.fetch = async (url, init) => {
    if (new URL(String(url)).hostname !== "model.invalid")
      return transport(url, init);
    if (!timedOut && modelInput(init).phase === "meetingFocus") {
      timedOut = true;
      throw new DOMException("模拟模型超时", "TimeoutError");
    }
    return mockModel()(url, init);
  };
}
await import("../scripts/worker");
