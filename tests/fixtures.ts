import type { Source, Run } from "../lib/types";
import { normalize } from "../lib/feishu";
export const source: Source = {
  name: "测试来源",
  url: "https://example.feishu.cn/base/test",
  appId: "test",
  encryptedSecret: "",
  tables: Object.fromEntries(
    ["objectives", "keyResults", "people", "logs"].map((r) => [
      r,
      { id: "tbl" + r, fields: {}, progressUnit: "text" },
    ]),
  ) as Source["tables"],
};
export const raw = {
  objectives: [
    { record_id: "o1", fields: { title: "目标一", krIds: ["k1"] } },
    { record_id: "o2", fields: { title: "目标二" } },
  ],
  keyResults: [
    {
      record_id: "k1",
      fields: {
        title: "共享 KR",
        objectiveIds: ["o1", "o2"],
        owner: ["p1"],
        status: "进行中",
        progress: 0,
        baseline: 0,
      },
    },
    {
      record_id: "k2",
      fields: {
        title: "子 KR",
        parentResultIds: ["k1"],
        owner: ["p1"],
        status: "进行中",
      },
    },
    { record_id: "k3", fields: { title: "孤立 KR", status: "" } },
  ],
  people: [{ record_id: "p1", fields: { name: "负责人" } }],
  logs: [
    {
      record_id: "l1",
      fields: {
        date: "2026-10-26",
        krIds: ["k1", "k2"],
        author: [{ id: "ou_helper", name: "协助人" }],
        body: "本周无进展",
        reportedProgress: 0,
      },
    },
    {
      record_id: "l2",
      fields: { date: "2026-10-27", krIds: ["k1"], body: "  " },
    },
    {
      record_id: "l3",
      fields: { date: "2026-10-25", krIds: ["k2"], body: "上周内容" },
    },
  ],
};
export const snapshot = () =>
  normalize(source, structuredClone(raw), {
    objectives: 1,
    keyResults: 1,
    people: 1,
    logs: 1,
  });
export const run: Run = {
  snapshotId: "11111111-1111-4111-8111-111111111111",
  modelId: "22222222-2222-4222-8222-222222222222",
  workflowId: "33333333-3333-4333-8333-333333333333",
  start: "2026-10-26",
  end: "2026-11-01",
  statuses: ["进行中"],
};
export const mockModel =
  (badEvidence = false): typeof fetch =>
  async (_url, init) => {
    const payload = JSON.parse(String(init?.body)),
      msg = payload.messages.find((m: any) => m.role === "user");
    if (!msg) return modelResponse("OK");
    const input = JSON.parse(msg.content);
    if (input.phase === "meetingFocus")
      return modelResponse({
        missing: [],
        risks: [],
        resources: [],
        changes: [],
      });
    return modelResponse({
      items: input.data.map((d: any) => ({
        krId: d.kr.id,
        summary: "【分析】暂无实际进展",
        signals: {
          delay: "未提及",
          resources: "未提及",
          conflict: "未提及",
          risk: "未提及",
        },
        evidenceIds: badEvidence
          ? ["invented"]
          : d.logs.map((l: any) => l.recordId),
      })),
    });
  };

export function modelResponse(value: unknown) {
  const content = typeof value === "string" ? value : JSON.stringify(value);
  return Response.json({ choices: [{ message: { content } }] });
}

export function modelInput(init?: RequestInit) {
  const { messages } = JSON.parse(String(init?.body));
  const message = messages.find(
    (entry: { role: string }) => entry.role === "user",
  );
  return JSON.parse(message.content);
}
