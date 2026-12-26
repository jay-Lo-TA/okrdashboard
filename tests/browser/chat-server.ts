import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { request } from "@playwright/test";
import { Client } from "pg";
import { expect, signIn } from "./login";
import { modelInput } from "../fixtures";

export async function startChatModel(
  baseURL: string,
  respond: (
    input: ReturnType<typeof modelInput>,
    response: ServerResponse,
  ) => void,
) {
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    respond(modelInput({ body }), res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const admin = await request.newContext({ baseURL });
  const headers = { origin: new URL(baseURL).origin };
  let modelId: string, previous: string | undefined;
  async function restore() {
    server.close();
    server.closeAllConnections();
    // Only the ephemeral Playwright DB. The admin API cannot unset a default.
    if (!modelId) return;
    const db = new Client({
      host: "127.0.0.1",
      port: Number(process.env.OKR_BROWSER_DB_PORT || 55442),
      database: "postgres",
      user: "postgres",
      password: "postgres",
    });
    await db.connect();
    try {
      await db.query(
        "UPDATE app_state SET chat_model_id=$1 WHERE chat_model_id=$2",
        [previous ?? null, modelId],
      );
      await db.query("DELETE FROM configurations WHERE id=$1", [modelId]);
    } finally {
      await db.end();
    }
  }
  try {
    await signIn(admin, baseURL);
    const models = await (await admin.get("/api/admin/models")).json();
    previous = models.find((m: { defaultChat: boolean }) => m.defaultChat)?.id;
    const model = await admin.post("/api/admin/models", {
      headers,
      data: {
        name: "本地问答模拟",
        model: "chat-test",
        apiKey: "test-only",
        baseUrl: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
      },
    });
    expect(model.ok()).toBe(true);
    modelId = (await model.json()).id;
    const selected = await admin.post("/api/admin/models/default-chat", {
      headers,
      data: { id: modelId },
    });
    expect(selected.ok()).toBe(true);
    return restore;
  } catch (error) {
    await restore();
    throw error;
  } finally {
    await admin.dispose();
  }
}
