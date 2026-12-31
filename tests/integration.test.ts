import { applyMigrations } from "../lib/migrations";
import { writeSnapshot } from "../lib/okr-snapshot";
import { weeklySnapshot } from "./database-fixtures";
import { defaultRules } from "../lib/instruction-rules";
import type { TrialJob } from "../lib/trial-types";
import { defaultOutputSchema } from "../lib/output-contract";
import { defaultReportSchedule, reportPeriod } from "../lib/schedule-time";
import { scheduledSource } from "./scheduled-feishu";
import { defaultSystemInstruction } from "../lib/system-instruction";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import {
  snapshot,
  run,
  mockModel,
  modelInput,
  modelResponse,
  source,
} from "./fixtures";
import { hashPassword, encrypt } from "../lib/security";
import { generate } from "../lib/reports";
test("数据库迁移、鉴权、快照保留、草稿隔离与显式发布", async (t) => {
  const db = await PGlite.create();
  const server = new PGLiteSocketServer({
    db,
    port: 55439,
    host: "127.0.0.1",
    maxConnections: 20,
  });
  await server.start();
  process.env.OKR_PGLITE = "1";
  process.env.DATABASE_URL =
    "postgres://postgres:postgres@127.0.0.1:55439/postgres";
  process.env.APP_ORIGIN = "http://localhost:3000";
  process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
  const { query, pool, transaction } = await import("../lib/db");
  const { handle } = await import("../lib/api");
  let worker: ChildProcess | undefined;
  let modelCalls = 0;
  const modelServer = createServer(async (req, res) => {
    modelCalls++;
    let body = "";
    for await (const chunk of req) body += chunk;
    const response = await mockModel()("http://test", { body });
    res.setHeader("Content-Type", "application/json");
    res.end(await response.text());
  });
  await new Promise<void>((resolve) =>
    modelServer.listen(0, "127.0.0.1", resolve),
  );
  try {
    await db.transaction(applyMigrations);
    await db.transaction((tx) =>
      applyMigrations(tx, (name) => assert.fail(`重复迁移 ${name}`)),
    );
    const createAdmin = (username: string, password: string) =>
      promisify(execFile)(
        process.execPath,
        ["--import", "tsx", "scripts/create-admin.ts"],
        {
          env: {
            ...process.env,
            ADMIN_USERNAME: username,
            ADMIN_PASSWORD: password,
          },
        },
      );
    const initialPassword = randomUUID();
    await createAdmin("admin", initialPassword);
    const [{ id: aid }] = await query(
      "SELECT id FROM admins WHERE username='admin'",
    );
    const request = (
      path: string,
      method = "GET",
      body?: unknown,
      token = "",
    ) =>
      handle(
        new Request("http://localhost:3000/api/" + path, {
          method,
          headers: {
            origin: "http://localhost:3000",
            cookie: token,
            "Content-Type": "application/json",
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
        path.split("/"),
      );
    assert.equal((await request("health")).status, 200);
    for (const path of [
      "dashboard",
      "reports/current",
      "session",
      "admin/jobs",
      "admin/trials/id/preview/0",
    ])
      assert.equal((await request(path)).status, 401, path);
    await t.test("管理员改密后旧凭证失效", async () => {
      const old = await request("admin/session", "POST", {
        username: "admin",
        password: initialPassword,
      });
      assert.equal(old.status, 200);
      const previous = old.headers.get("set-cookie")!.split(";")[0];
      await createAdmin("admin", "test-password-123");
      assert.equal(
        (await request("admin/session", "GET", undefined, previous)).status,
        401,
      );
    });
    assert.equal(
      (
        await request("admin/session", "POST", {
          username: "admin",
          password: initialPassword,
        })
      ).status,
      401,
    );
    const login = await request("admin/session", "POST", {
      username: "admin",
      password: "test-password-123",
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    assert.ok(login.headers.get("set-cookie")!.includes("HttpOnly"));
    const read = (path: string) => request(path, "GET", undefined, cookie);
    assert.equal((await (await read("session")).json()).role, "admin");
    await t.test(
      "成员分配、首次改密、本人改密与停用均由服务端强制",
      async () => {
        const path = "admin/members";
        const create = (body: unknown) => request(path, "POST", body, cookie);
        const username = "测试成员",
          password = randomUUID(),
          chosen = randomUUID(),
          changed = randomUUID();
        const credentials = { username, password };
        const signIn = (password: string, newPassword?: string) =>
          request("session", "POST", { username, password, newPassword });
        for (const input of [
          { ...credentials, role: "admin" },
          { ...credentials, username: " " },
          { ...credentials, username: "test\u0000" },
          { ...credentials, password: "short" },
          { ...credentials, password: password + "\n" },
          { ...credentials, password: " ".repeat(12) },
        ]) {
          const response = await create(input);
          assert.equal(response.status, 400);
          assert.ok(!(await response.text()).includes(password));
        }
        assert.equal(
          (await create({ username: "admin", password })).status,
          409,
        );
        const response = await create(credentials);
        assert.equal(response.status, 201);
        const member = await response.json();
        assert.deepEqual(member, { id: member.id, username, enabled: true });
        assert.deepEqual(await (await read(path)).json(), [member]);
        assert.equal((await create(credentials)).status, 409);
        assert.equal(
          (await request(`${path}/${aid}/disable`, "POST", {}, cookie)).status,
          404,
        );
        assert.equal(
          (await request("admin/session", "POST", credentials)).status,
          403,
        );
        const first = await signIn(password);
        assert.equal(first.status, 409);
        assert.equal(first.headers.get("set-cookie"), null);
        assert.equal((await signIn(password, password)).status, 400);
        assert.equal((await signIn(password, "short")).status, 400);
        assert.equal((await signIn("wrong", chosen)).status, 401);
        const token = async (current: string, next?: string) => {
          const result = await signIn(current, next);
          assert.equal(result.status, 200);
          assert.deepEqual(await result.json(), { ok: true });
          return result.headers.get("set-cookie")!.split(";")[0];
        };
        const a = await token(password, chosen),
          b = await token(chosen);
        assert.equal((await signIn(password)).status, 401);
        const disable = `${path}/${member.id}/disable`;
        for (const [session, status] of [
          ["", 401],
          [a, 403],
        ] as const) {
          assert.equal(
            (await request(path, "GET", undefined, session)).status,
            status,
          );
          assert.equal(
            (await request(path, "POST", credentials, session)).status,
            status,
          );
          assert.equal(
            (await request(disable, "POST", {}, session)).status,
            status,
          );
        }
        assert.equal(
          (
            await request(
              `${path}/${member.id}/password`,
              "POST",
              { password },
              cookie,
            )
          ).status,
          404,
        );
        assert.equal((await signIn("wrong", changed)).status, 401);
        const status = async (session: string) =>
          (await request("dashboard", "GET", undefined, session)).status;
        assert.equal(await status(a), 200);
        const replacement = await token(chosen, changed);
        assert.equal(await status(a), 401);
        assert.equal(await status(b), 401);
        assert.equal((await signIn(chosen)).status, 401);
        const other = await token(changed);
        assert.equal((await request(disable, "POST", {}, cookie)).status, 200);
        assert.equal(await status(replacement), 401);
        assert.equal(await status(other), 401);
        assert.equal((await signIn(changed)).status, 401);
        assert.deepEqual(await (await read(path)).json(), [
          { ...member, enabled: false },
        ]);
        assert.equal(await status(cookie), 200);
        assert.deepEqual(
          await query("SELECT admin_id FROM sessions WHERE admin_id=$1", [
            member.id,
          ]),
          [],
        );
      },
    );
    await t.test(
      "统一登录后成员共享看板，不能读写后台，注销立即失效",
      async (t) => {
        const members: string[] = [];
        for (const username of ["member-a", "member-b"]) {
          const id = randomUUID(),
            password = randomUUID();
          await query(
            "INSERT INTO admins(id,username,password_hash) VALUES($1,$2,$3)",
            [id, username, hashPassword(password)],
          );
          const signedIn = await request("session", "POST", {
            username,
            password,
          });
          assert.equal(signedIn.status, 200);
          const token = signedIn.headers.get("set-cookie")!.split(";")[0];
          members.push(token);
          const get = (path: string) => request(path, "GET", undefined, token);
          assert.deepEqual(await (await get("session")).json(), {
            id,
            username,
            role: "member",
          });
          for (const path of ["dashboard", "reports/current"]) {
            const response = await get(path);
            assert.equal(response.status, 200);
            assert.equal(response.headers.get("cache-control"), "no-store");
            assert.deepEqual(
              await response.json(),
              await (await read(path)).json(),
            );
          }
          for (const path of [
            "admin/session",
            "admin/jobs",
            "admin/trials/id/preview/0",
          ])
            assert.equal((await get(path)).status, 403);
          for (const [session, status] of [
            ["", 401],
            [token, 403],
          ] as const) {
            const models = "admin/models";
            assert.equal(
              (await request(models, "GET", undefined, session)).status,
              status,
            );
            for (const path of [
              models,
              models + "/test",
              models + "/default-chat",
            ])
              assert.equal(
                (await request(path, "POST", {}, session)).status,
                status,
              );
          }
          for (const path of [
            "admin/reports/id/focus",
            "admin/reports/id/publish",
          ])
            assert.equal((await request(path, "POST", {}, token)).status, 403);
        }
        await t.test(
          "两名成员和管理员互换会话、待回复消息和记忆 ID 均无效",
          async () => {
            const { startQuestion } = await import("../lib/conversations");
            const users = [];
            for (const token of [...members, cookie]) {
              const { id, username } = await (
                await request("session", "GET", undefined, token)
              ).json();
              const content = username + " 的个人偏好";
              const memory = await (
                await request("memories", "POST", { content }, token)
              ).json();
              const { conversationId, answerId, attempt } = await startQuestion(
                id,
                {
                  requestId: randomUUID(),
                  content: username + " 的私聊",
                },
              );
              users.push({
                token,
                memory,
                stop: { conversationId, answerId, attempt },
              });
            }
            for (const owner of users) {
              const conversation = "conversations/" + owner.stop.conversationId;
              const memory = "memories/" + owner.memory.id;
              for (const other of users) {
                if (other === owner) continue;
                for (const [path, method, body] of [
                  [conversation, "GET"],
                  [conversation, "PATCH", { title: "跨账号改名" }],
                  [conversation, "DELETE"],
                  [memory, "PATCH", { content: "跨账号修改" }],
                  [memory, "DELETE"],
                  ["chat/stop", "POST", owner.stop],
                  [
                    "chat/stop",
                    "POST",
                    { ...other.stop, answerId: owner.stop.answerId },
                  ],
                ] as const)
                  assert.equal(
                    (await request(path, method, body, other.token)).status,
                    404,
                  );
              }
            }
            for (const { token, memory, stop } of users) {
              assert.equal(
                (await request("chat/stop", "POST", stop, token)).status,
                200,
              );
              assert.deepEqual(
                (
                  await (
                    await request("memories", "GET", undefined, token)
                  ).json()
                ).memories,
                [memory],
              );
            }
          },
        );
        for (const token of members) {
          const result = await request("session", "DELETE", undefined, token);
          assert.match(result.headers.get("set-cookie")!, /Max-Age=0/);
          assert.equal(
            (await request("dashboard", "GET", undefined, token)).status,
            401,
          );
        }
      },
    );
    await t.test("成员权限、同名管理员冲突与登录失效", async () => {
      const auth = await import("../lib/auth");
      const id = randomUUID();
      const username = "member";
      const password = randomUUID();
      await query(
        "INSERT INTO admins(id,username,password_hash) VALUES($1,$2,$3)",
        [id, username, hashPassword(password)],
      );
      const origin = process.env.APP_ORIGIN!;
      const req = new Request(origin, { headers: { origin } });
      assert.equal(await auth.currentAccount(req), null);
      await assert.rejects(auth.requireAccount(req), { status: 401 });
      const signIn = async () => {
        const token = await auth.login(req, username, password);
        return new Request(origin, {
          headers: { origin, cookie: `okr_session=${token}` },
        });
      };
      const first = await signIn();
      const second = await signIn();
      const member = { id, username, role: "member" };
      assert.deepEqual(await auth.requireAccount(first), member);
      const denied = await request("admin/session", "POST", {
        username,
        password,
      });
      assert.equal(denied.status, 403);
      assert.equal(denied.headers.get("set-cookie"), null);
      for (const path of ["admin/session", "admin/jobs"])
        assert.equal(
          (await request(path, "GET", undefined, first.headers.get("cookie")!))
            .status,
          403,
        );
      await assert.rejects(createAdmin(username, randomUUID()), /同名成员/);
      assert.deepEqual(await auth.requireAccount(await signIn()), member);
      await auth.logout(first);
      assert.equal(await auth.currentAccount(first), null);
      assert.deepEqual(await auth.currentAccount(second), member);
      await query("UPDATE sessions SET expires_at=now() WHERE admin_id=$1", [
        id,
      ]);
      await assert.rejects(auth.requireAccount(second), { status: 401 });
      const third = await signIn();
      await query("UPDATE admins SET enabled=false WHERE id=$1", [id]);
      assert.equal(await auth.currentAccount(third), null);
      await assert.rejects(signIn(), { status: 401 });
      await query("UPDATE admins SET enabled=true WHERE id=$1", [id]);
      const fourth = await signIn();
      await auth.revokeSessions(id);
      assert.equal(await auth.currentAccount(third), null);
      assert.equal(await auth.currentAccount(fourth), null);
      assert.deepEqual(
        await auth.admin(new Request(origin, { headers: { cookie } })),
        {
          id: aid,
          username: "admin",
          role: "admin",
        },
      );
    });
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (url) =>
        Response.json(
          String(url).includes("/auth/")
            ? { code: 0, tenant_access_token: "private-token", expire: 7200 }
            : {
                code: 99991672,
                msg: "private-raw-response",
                error: {
                  permission_violations: [
                    {
                      type: "action_scope_required",
                      subject: "bitable:app:readonly",
                    },
                  ],
                },
              },
        );
      const denied = await request(
        "admin/data-source/test",
        "POST",
        {
          url: "https://example.feishu.cn/base/test",
          appId: "test",
          secret: "private-secret",
        },
        cookie,
      );
      assert.equal(denied.status, 403);
      const details = await denied.json();
      assert.equal(details.code, 99991672);
      assert.equal(details.stage, "读取数据表列表");
      assert.deepEqual(details.missingScopes, ["bitable:app:readonly"]);
      assert.ok(!JSON.stringify(details).includes("private-"));
    } finally {
      globalThis.fetch = originalFetch;
    }
    const savedSource = await request(
      "admin/data-source",
      "POST",
      {
        ...source,
        secret: "private-source-key",
        catalog: {
          tables: [
            {
              table_id: source.tables.objectives.id,
              name: "目标",
              fields: [
                {
                  field_id: "fldTitle",
                  field_name: "标题",
                  type: 1,
                  property: null,
                },
              ],
              preview: [{ record_id: "private-preview" }],
            },
          ],
        },
      },
      cookie,
    );
    assert.equal(savedSource.status, 200);
    const reloadedSource = await (
      await request("admin/data-source", "GET", undefined, cookie)
    ).json();
    assert.equal(
      reloadedSource.data.catalog.tables[0].fields[0].field_name,
      "标题",
    );
    assert.equal(reloadedSource.data.catalog.tables[0].preview, undefined);
    assert.ok(!JSON.stringify(reloadedSource).includes("private-"));
    const m = await request(
      "admin/models",
      "POST",
      {
        provider: "custom",
        name: "test",
        baseUrl: "https://model.invalid/v1",
        model: "test",
        apiKey: "private-model-key",
      },
      cookie,
    );
    assert.equal(m.status, 200);
    assert.ok(!(await m.text()).includes("private-model-key"));
    const models = await (
      await request("admin/models", "GET", undefined, cookie)
    ).json();
    assert.ok(!JSON.stringify(models).includes("encryptedKey"));
    assert.equal(models[0].data.provider, "custom");
    const s = snapshot();
    await transaction(async (tx) => {
      await writeSnapshot(tx, run.snapshotId, s);
      await tx.query("UPDATE app_state SET snapshot_id=$1", [run.snapshotId]);
    });
    const report = await generate(
      s,
      run,
      {
        name: "test",
        baseUrl: "https://model.invalid/v1",
        model: "test",
        encryptedKey: encrypt("private"),
      },
      defaultSystemInstruction,
      1,
      async () => {},
      async (url, init) => {
        if (modelInput(init).phase !== "meetingFocus")
          return mockModel()(url, init);
        const evidence = { krIds: ["k1"], evidenceIds: ["l1"] };
        return modelResponse({
          missing: [],
          risks: [{ ...evidence, text: "原稿风险" }],
          resources: [{ ...evidence, text: "原稿需求" }],
          changes: [],
        });
      },
    );
    const originalId = randomUUID(),
      sourceJob = randomUUID();
    await query(
      "INSERT INTO jobs(id,kind,status,input,output,finished_at) VALUES($1,'report','succeeded',$2,$3,now())",
      [sourceJob, run, { reportId: originalId }],
    );
    await query(
      "INSERT INTO reports(id,job_id,snapshot_id,data) VALUES($1,$2,$3,$4)",
      [originalId, sourceJob, run.snapshotId, report],
    );
    const before = await (await read("dashboard")).json();
    assert.equal(before.report, null);
    assert.equal((await (await read("reports/current")).json()).report, null);
    assert.equal(before.snapshot.id, run.snapshotId);
    const preview = async (baseId: string) => ({
      baseId,
      previewToken: (await (await read(`admin/reports/${baseId}`)).json())
        .review.previewToken,
    });
    const confirm = async (id: string) =>
      request(
        `admin/reports/${id}/publish`,
        "POST",
        { ...(await preview(id)), confirmed: true },
        cookie,
      );
    const pub = await request(
      `admin/reports/${originalId}/publish`,
      "POST",
      {},
      cookie,
    );
    assert.equal(pub.status, 409);
    assert.equal((await confirm(originalId)).status, 200);
    const after = await (await read("dashboard")).json();
    assert.equal(after.report.id, originalId);
    assert.equal(
      (await (await read("reports/current")).json()).report.id,
      originalId,
    );
    assert.equal(after.report.data.stats.filled, 2);
    assert.equal((await request(`admin/reports/${originalId}`)).status, 401);
    const changes = {
      risks: ["人工核对：需要补充验收证据"],
      resources: ["协调一位支持人员"],
      changes: [],
    };
    const editFocus = (id: string, body: object) =>
      request(`admin/reports/${id}/focus`, "POST", body, cookie);
    assert.equal(
      (await request(`admin/reports/${originalId}/focus`, "POST", changes))
        .status,
      401,
    );
    assert.equal(
      (await editFocus(originalId, { ...changes, missing: [] })).status,
      409,
    );
    const detail = await (
      await request(`admin/reports/${originalId}`, "GET", undefined, cookie)
    ).json();
    assert.equal(detail.meetingFocus.risks[0].text, "原稿风险");
    const firstEdit = { ...(await preview(originalId)), meetingFocus: changes };
    const editedResponse = await editFocus(originalId, firstEdit);
    assert.equal(editedResponse.status, 200);
    const edited = await editedResponse.json();
    assert.notEqual(edited.id, originalId);
    assert.equal(edited.published, false);
    assert.equal(edited.source_report_id, originalId);
    assert.equal(
      (await (await read("reports/current")).json()).report.id,
      originalId,
    );
    assert.equal((await confirm(edited.id)).status, 200);
    assert.equal(
      (await (await read("reports/current")).json()).report.id,
      edited.id,
      "复核确认后更新公开报告",
    );
    assert.equal(
      (await query("SELECT data FROM reports WHERE id=$1", [originalId]))[0]
        .data.meetingFocus.risks[0].text,
      "原稿风险",
      "原报告不被覆盖",
    );
    const editedData = (
      await query("SELECT data FROM reports WHERE id=$1", [edited.id])
    )[0].data;
    assert.deepEqual(editedData.stats, report.stats);
    assert.deepEqual(editedData.entries, report.entries);
    assert.deepEqual(editedData.meetingFocus.risks[0], {
      text: changes.risks[0],
      krIds: ["k1"],
      evidenceIds: ["l1"],
    });
    assert.equal(
      (await (await read("reports/current")).json()).report.data.meetingFocus
        .risks[0].text,
      changes.risks[0],
    );
    const audit = (
      await query("SELECT * FROM report_focus_edits WHERE after_report_id=$1", [
        edited.id,
      ])
    )[0];
    assert.equal(audit.before_report_id, originalId);
    assert.equal(audit.admin_id, aid);
    assert.ok(audit.created_at);
    assert.deepEqual(audit.changes.risks, {
      before: ["原稿风险"],
      after: changes.risks,
    });
    const base = await preview(edited.id);
    const same = await (
      await editFocus(edited.id, { ...base, meetingFocus: changes })
    ).json();
    assert.equal(same.id, edited.id);
    assert.equal(same.unchanged, true);
    assert.equal(
      (await query("SELECT count(*)::int AS n FROM report_focus_edits"))[0].n,
      1,
    );
    assert.equal((await editFocus(originalId, firstEdit)).status, 409);
    const attempts = await Promise.all(
      ["修改甲", "修改乙"].map((text) =>
        editFocus(edited.id, {
          ...base,
          meetingFocus: { ...changes, risks: [text] },
        }),
      ),
    );
    assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 409]);
    const latestEdit = await attempts.find((r) => r.status === 200)!.json();
    assert.equal(
      (await (await read("reports/current")).json()).report.id,
      edited.id,
    );
    assert.equal(
      (await query("SELECT count(*)::int AS n FROM report_focus_edits"))[0].n,
      2,
    );
    assert.deepEqual(
      (await query("SELECT data FROM reports WHERE id=$1", [edited.id]))[0]
        .data,
      editedData,
      "前一次人工版本也不可变",
    );
    assert.equal(
      (await query("SELECT count(*)::int AS n FROM publications"))[0].n,
      2,
      "保存修改不产生发布事件",
    );
    assert.equal((await confirm(latestEdit.id)).status, 200);
    const rid = latestEdit.id;
    assert.equal((await (await read("reports/current")).json()).report.id, rid);
    assert.equal(
      (await request(`admin/reports/${originalId}/publish`, "POST", {}, cookie))
        .status,
      409,
    );
    assert.equal(
      (await editFocus(edited.id, { ...base, meetingFocus: changes })).status,
      409,
      "只能调整当前公开报告或最新待复核版",
    );
    const jobId = randomUUID();
    await query(
      "INSERT INTO jobs(id,kind,status,input,error) VALUES($1,'sync','failed','{}','权限不足')",
      [jobId],
    );
    assert.equal(
      (await (await read("dashboard")).json()).snapshot.id,
      run.snapshotId,
    );
    const j1 = await query(
      "INSERT INTO jobs(id,kind,status,input) VALUES($1,'sync','queued','{}') ON CONFLICT DO NOTHING RETURNING id",
      [randomUUID()],
    );
    const j2 = await query(
      "INSERT INTO jobs(id,kind,status,input) VALUES($1,'sync','queued','{}') ON CONFLICT DO NOTHING RETURNING id",
      [randomUUID()],
    );
    assert.equal(j1.length, 1);
    assert.equal(j2.length, 0);
    await query("DELETE FROM jobs WHERE status='queued'");
    const addr = modelServer.address() as { port: number };
    const workerModel = {
      name: "worker-test",
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      model: "test",
      encryptedKey: encrypt("private"),
    };
    await query(
      "INSERT INTO configurations(id,kind,name,version,data) VALUES($1,'model','worker-test',2,$2)",
      [run.modelId, workerModel],
    );
    await query(
      "INSERT INTO configurations(id,kind,name,version,data) VALUES($1,'workflow','worker-flow',1,$2)",
      [run.workflowId, defaultSystemInstruction],
    );
    assert.equal((await request("admin/system-instruction")).status, 401);
    const initialInstruction = await (
      await request("admin/system-instruction", "GET", undefined, cookie)
    ).json();
    assert.equal(initialInstruction.current.id, run.workflowId);
    assert.equal(
      initialInstruction.initial.systemPrompt,
      defaultSystemInstruction.systemPrompt,
    );
    assert.equal(
      (
        await request(
          "admin/system-instruction",
          "POST",
          { systemPrompt: "   " },
          cookie,
        )
      ).status,
      400,
    );
    const invalidSchema = structuredClone(defaultOutputSchema) as any;
    delete invalidSchema.meetingFocus.properties.risks;
    assert.equal(
      (
        await request(
          "admin/system-instruction",
          "POST",
          { systemPrompt: "规则", outputSchema: invalidSchema },
          cookie,
        )
      ).status,
      400,
    );
    const customSchema = structuredClone(defaultOutputSchema) as any;
    customSchema.krAnalysis.properties.items.items.properties.summary.description =
      "保留具体完成事项";
    const updated = await request(
      "admin/system-instruction",
      "POST",
      {
        systemPrompt: "按日志生成进度总结，信号必须引用证据",
        outputSchema: customSchema,
      },
      cookie,
    );
    assert.equal(updated.status, 200);
    const savedInstruction = await updated.json();
    assert.equal(savedInstruction.version, 2);
    const currentInstruction = await (
      await request("admin/system-instruction", "GET", undefined, cookie)
    ).json();
    assert.equal(currentInstruction.current.id, savedInstruction.id);
    assert.deepEqual(
      currentInstruction.current.data.outputSchema,
      customSchema,
    );
    assert.equal(
      (
        await query("SELECT data FROM configurations WHERE id=$1", [
          run.workflowId,
        ])
      )[0].data.systemPrompt,
      defaultSystemInstruction.systemPrompt,
    );
    const { dispatchScheduledReport } = await import("../lib/report-schedule");
    assert.equal((await request("admin/report-schedule")).status, 401);
    const scheduleBefore = await (
      await request("admin/report-schedule", "GET", undefined, cookie)
    ).json();
    assert.equal(scheduleBefore.config.enabled, false);
    const off = await request(
      "admin/report-schedule",
      "POST",
      defaultReportSchedule,
      cookie,
    );
    assert.equal(off.status, 200);
    assert.equal((await off.json()).next_run_at, null);
    assert.equal(
      (
        await request(
          "admin/report-schedule",
          "POST",
          { ...defaultReportSchedule, enabled: true },
          cookie,
        )
      ).status,
      400,
    );
    // Keep the deliberately denied job on a historical revision. Only a
    // capture from the latest configuration can advance the current graph.
    const badSource = await (
      await request(
        "admin/data-source",
        "POST",
        { ...scheduledSource, appId: "denied", secret: "test-only" },
        cookie,
      )
    ).json();
    const sourceSaved = await (
      await request(
        "admin/data-source",
        "POST",
        { ...scheduledSource, secret: "test-only" },
        cookie,
      )
    ).json();
    const enabled = await request(
      "admin/report-schedule",
      "POST",
      {
        ...defaultReportSchedule,
        enabled: true,
        modelId: run.modelId,
        syncBefore: true,
      },
      cookie,
    );
    assert.equal(enabled.status, 200);
    await t.test(
      "模型密钥仅能在载入的同服务商、同地址连接上留空沿用",
      async () => {
        const path = "admin/models";
        const { id, data } = models[0];
        const loaded = { id, ...data, apiKey: "" };
        const nextUrl = "https://other.invalid/v1";
        const calls: [string, string | null][] = [];
        const save = (body: unknown) => request(path, "POST", body, cookie);
        const check = (id: string) =>
          request(path + "/test", "POST", { id }, cookie);
        try {
          globalThis.fetch = async (url, init) => {
            const auth = new Headers(init?.headers).get("authorization");
            calls.push([String(url), auth]);
            return Response.json({ choices: [{ message: { content: "OK" } }] });
          };
          const codes = [];
          for (const body of [
            data,
            { ...loaded, baseUrl: nextUrl },
            { ...loaded, provider: "openai" },
            { ...loaded, id: run.workflowId },
            { ...loaded, id: randomUUID() },
            { ...data, apiKey: "  " },
          ]) {
            const result = await save(body);
            codes.push(result.status);
            const value = await result.json();
            assert.doesNotMatch(
              JSON.stringify(value),
              /private-model-key|encryptedKey/,
            );
            if (result.ok) await check(value.id);
          }
          assert.deepEqual(codes, [400, 400, 400, 400, 400, 400]);
          assert.deepEqual(calls, []);
          for (const body of [
            { ...loaded, model: "another" },
            { ...workerModel, id: run.modelId, provider: "custom" },
            { ...loaded, baseUrl: nextUrl, apiKey: "replacement" },
          ]) {
            const result = await save(body);
            assert.equal(result.status, 200);
            const saved = await result.json();
            assert.doesNotMatch(
              JSON.stringify(saved),
              /private|replacement|encryptedKey/,
            );
            assert.equal((await check(saved.id)).status, 200);
          }
          assert.deepEqual(calls, [
            [data.baseUrl + "/chat/completions", "Bearer private-model-key"],
            [workerModel.baseUrl + "/chat/completions", "Bearer private"],
            [nextUrl + "/chat/completions", "Bearer replacement"],
          ]);
        } finally {
          globalThis.fetch = originalFetch;
        }
      },
    );
    await t.test(
      "默认对话模型按指定版本持久化，独立于其他版本与定时报告",
      async () => {
        const { getDefaultChatModel } = await import("../lib/db");
        const path = "admin/models";
        const choose = (id: string) =>
          request(path + "/default-chat", "POST", { id }, cookie);
        const { id, version, data } = models[0];
        assert.equal(await getDefaultChatModel(), null);
        assert.deepEqual(await (await choose(id)).json(), { id });
        for (const invalid of [run.workflowId, randomUUID(), "invalid"])
          assert.equal((await choose(invalid)).status, 400);
        assert.equal(
          (await request(path, "POST", { ...data, id }, cookie)).status,
          200,
        );
        const selected = await getDefaultChatModel();
        assert.equal(selected?.id, id);
        assert.equal(selected?.version, version);
        assert.equal(selected?.data.model, data.model);
        const list = await (await read(path)).json();
        assert.doesNotMatch(
          JSON.stringify(list),
          /encryptedKey|private|replacement/,
        );
        assert.deepEqual(
          list.filter((m: any) => m.defaultChat).map((m: any) => m.id),
          [id],
        );
        const { stdout } = await promisify(execFile)(process.execPath, [
          "--import",
          "tsx",
          "--input-type=module",
          "-e",
          `import { getDefaultChatModel, pool } from "./lib/db.ts";
         console.log((await getDefaultChatModel())?.id);
         await pool.end();`,
        ]);
        assert.equal(stdout.trim(), id);
      },
    );
    // Simulate a due slot without waiting for the clock. Concurrent dispatches create one job.
    await query("UPDATE report_schedule SET next_run_at=$1 WHERE id=1", [
      "2026-10-26T01:00:00Z",
    ]);
    const scheduled = await Promise.all([
      dispatchScheduledReport(new Date("2026-11-02T01:00:00Z")),
      dispatchScheduledReport(new Date("2026-11-02T01:00:00Z")),
    ]);
    const scheduledId = scheduled.find(Boolean)!;
    assert.equal(scheduled.filter(Boolean).length, 1);
    const scheduledJob = (
      await query("SELECT input FROM jobs WHERE id=$1", [scheduledId])
    )[0];
    assert.equal(scheduledJob.input.start, "2026-10-26");
    assert.equal(scheduledJob.input.end, "2026-11-01");
    assert.equal(scheduledJob.input.workflowId, savedInstruction.id);
    assert.equal(scheduledJob.input.modelId, run.modelId);
    assert.equal(scheduledJob.input.configId, sourceSaved.id);
    assert.equal(
      await dispatchScheduledReport(new Date("2026-11-02T01:00:00Z")),
      null,
    );
    await request(
      "admin/report-schedule",
      "POST",
      defaultReportSchedule,
      cookie,
    );
    assert.equal(
      await dispatchScheduledReport(new Date("2027-11-02T01:00:00Z")),
      null,
    );
    const failedScheduleId = randomUUID();
    await query(
      "INSERT INTO jobs(id,kind,status,input) VALUES($1,'report','queued',$2)",
      [failedScheduleId, { ...scheduledJob.input, configId: badSource.id }],
    );
    const staleId = randomUUID();
    await query(
      "INSERT INTO jobs(id,kind,status,input,heartbeat_at) VALUES($1,'sync','running','{}',now()-interval '3 minutes')",
      [staleId],
    );
    const busySyncId = randomUUID();
    await query(
      "INSERT INTO jobs(id,kind,status,input,heartbeat_at) VALUES($1,'report','running',$2,now())",
      [busySyncId, { syncBefore: true, configId: sourceSaved.id }],
    );
    const manualRun = {
      ...run,
      mode: "sync-report",
      requestId: randomUUID(),
      configId: sourceSaved.id,
      workflowId: savedInstruction.id,
    };
    const manualResponses = await Promise.all([
      request("admin/manual-runs", "POST", manualRun, cookie),
      request("admin/manual-runs", "POST", manualRun, cookie),
    ]);
    for (const response of manualResponses) {
      assert.equal(response.status, 202);
      const accepted = await response.json();
      assert.equal(accepted.id, manualRun.requestId);
      assert.equal(accepted.input.configId, sourceSaved.id);
      assert.equal(accepted.input.snapshotId, undefined);
    }
    assert.equal(
      (
        await request(
          "admin/manual-runs",
          "POST",
          { ...manualRun, statuses: ["待讨论"] },
          cookie,
        )
      ).status,
      409,
    );
    const job = await (
      await request(
        "admin/report-runs",
        "POST",
        { ...run, workflowId: savedInstruction.id },
        cookie,
      )
    ).json();
    assert.equal(job.input.modelId, run.modelId);
    await request(
      "admin/system-instruction",
      "POST",
      { systemPrompt: "后续版本的指令" },
      cookie,
    );
    worker = spawn(
      process.execPath,
      ["--import", "tsx", "tests/scheduled-worker.ts"],
      {
        env: process.env,
        stdio: "pipe",
      },
    );
    let status = "queued";
    for (let i = 0; i < 120; i++) {
      const [row] = await query("SELECT status,error FROM jobs WHERE id=$1", [
        job.id,
      ]);
      status = row.status;
      if (["succeeded", "failed"].includes(status)) {
        assert.equal(row.error, null);
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(status, "succeeded");
    for (const id of [scheduledId, manualRun.requestId, failedScheduleId]) {
      assert.equal(
        (await query("SELECT status FROM jobs WHERE id=$1", [id]))[0].status,
        "queued",
        "同源同步阶段互斥，已有快照的报告仍能生成",
      );
    }
    await query("UPDATE jobs SET status='interrupted' WHERE id=$1", [
      busySyncId,
    ]);
    let manualResult;
    for (let i = 0; i < 120; i++) {
      [manualResult] = await query("SELECT * FROM jobs WHERE id=$1", [
        manualRun.requestId,
      ]);
      if (["succeeded", "failed"].includes(manualResult.status)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(manualResult?.status, "succeeded", manualResult?.error);
    const [manualReport] = await query(
      "SELECT * FROM reports WHERE job_id=$1",
      [manualRun.requestId],
    );
    assert.equal(manualReport.id, manualResult?.output.reportId);
    assert.equal(manualReport.snapshot_id, manualResult?.input.snapshotId);
    assert.notEqual(manualReport.snapshot_id, run.snapshotId);
    assert.deepEqual(
      await query(
        "SELECT count(*)::int AS n FROM okr_log_krs WHERE snapshot_id=$1",
        [manualReport.snapshot_id],
      ),
      [{ n: 4 }],
    );
    assert.equal(manualReport.data.run.confirmed, undefined);
    const assistantPath = "admin/instructions/interpret";
    const ask = (text: string) =>
      request(
        assistantPath,
        "POST",
        {
          text,
          modelId: run.modelId,
        },
        cookie,
      );
    assert.equal(
      (
        await request(assistantPath, "POST", {
          text: "同步飞书",
          modelId: run.modelId,
        })
      ).status,
      401,
    );
    const beforeAssistantJobs = (
      await query("SELECT count(*) AS n FROM jobs")
    )[0].n;
    const coveragePath = "admin/instructions/coverage";
    assert.equal((await request(coveragePath, "POST", {})).status, 401);
    const coverage = await (
      await request(
        coveragePath,
        "POST",
        {
          period: { start: run.start, end: run.end },
        },
        cookie,
      )
    ).json();
    assert.equal(coverage.kind, "coverage");
    assert.equal(coverage.data.snapshotId, manualReport.snapshot_id);
    assert.equal(coverage.data.stats.filled, 2);
    assert.equal(coverage.data.stats.logCount, 1);
    assert.equal(coverage.data.missing.length, 0);
    assert.equal(
      (
        await request(
          coveragePath,
          "POST",
          { period: { start: run.end, end: run.start } },
          cookie,
        )
      ).status,
      400,
    );
    const emptyWeek = await (
      await request(
        coveragePath,
        "POST",
        {
          period: { start: "2020-01-01", end: "2020-01-02" },
        },
        cookie,
      )
    ).json();
    assert.equal(emptyWeek.data.missing.length, 2);
    assert.deepEqual(Object.keys(emptyWeek.data.missing[0]).sort(), [
      "owner",
      "title",
    ]);
    let modelOutput: unknown = {
      action: "sync-report",
      period: "previousWeek",
      statuses: ["进行中"],
    };
    try {
      globalThis.fetch = async (_url, init) => {
        const { messages } = JSON.parse(String(init?.body));
        const input = JSON.parse(messages[1].content);
        assert.deepEqual(Object.keys(input), ["today", "instruction"]);
        assert.match(input.today, /^\d{4}-\d{2}-\d{2}$/);
        return modelResponse(modelOutput);
      };
      const interpreted = await (
        await ask("同步飞书，生成上周进行中的 KR 周报")
      ).json();
      assert.equal(interpreted.kind, "task");
      assert.deepEqual(interpreted.plan, {
        action: "sync-report",
        period: reportPeriod("previousWeek", new Date()),
        statuses: ["进行中"],
      });
      modelOutput = {
        action: "coverage",
        period: { start: run.start, end: run.end },
      };
      assert.deepEqual(await (await ask("这周谁没填")).json(), coverage);
      modelOutput = { action: "inbox", filter: "failed" };
      assert.deepEqual(await (await ask("有哪些失败任务")).json(), {
        kind: "inbox",
        filter: "failed",
      });
      modelOutput = { action: "clarify", field: "period" };
      assert.deepEqual(await (await ask("生成最近一阵子的报告")).json(), {
        kind: "clarify",
        field: "period",
      });
      modelOutput = {
        action: "preview",
        scope: "draft",
        period: { start: run.start, end: run.end },
        latest: true,
      };
      const ambiguous = await (await ask("发布这份周报")).json();
      assert.equal(ambiguous.kind, "preview");
      assert.ok(ambiguous.candidates.length >= 2);
      assert.ok(
        ambiguous.candidates.some(
          (r: { id: string }) => r.id === manualReport.id,
        ),
      );
      assert.ok(
        ambiguous.candidates.every((r: { id: string }) => r.id !== rid),
      );
      assert.equal(
        (await (await ask("发布最新周报")).json()).candidates.length,
        1,
      );
      modelOutput = {
        action: "preview",
        scope: "draft",
        reportId: manualReport.id,
      };
      assert.equal((await (await ask("发布这份周报")).json()).kind, "clarify");
      assert.equal(
        (await (await ask("打开 " + manualReport.id)).json()).candidates[0].id,
        manualReport.id,
      );
      modelOutput = { action: "publish", reportId: manualReport.id };
      assert.equal((await ask("发布这份周报")).status, 502);
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.equal(
      (await query("SELECT count(*) AS n FROM jobs"))[0].n,
      beforeAssistantJobs,
    );
    assert.equal((await (await read("reports/current")).json()).report.id, rid);
    assert.equal(
      (await query("SELECT status FROM jobs WHERE id=$1", [scheduledId]))[0]
        .status,
      "succeeded",
    );
    const scheduledReport = (
      await query("SELECT data FROM reports WHERE job_id=$1", [scheduledId])
    )[0].data;
    assert.equal(scheduledReport.instructionVersion, 2);
    assert.equal(
      scheduledReport.stats.filled,
      2,
      "定时任务成功同步后使用新快照",
    );
    const failed = (
      await query("SELECT status,error FROM jobs WHERE id=$1", [
        failedScheduleId,
      ])
    )[0];
    assert.equal(failed.status, "failed");
    assert.match(failed.error, /认证失败/);
    assert.equal(
      (
        await query("SELECT id FROM reports WHERE job_id=$1", [
          failedScheduleId,
        ])
      ).length,
      0,
    );
    assert.equal(
      (await (await read("reports/current")).json()).report.id,
      rid,
      "定时草稿与失败任务不能进入公开API",
    );
    const generated = (
      await query("SELECT data FROM reports WHERE job_id=$1", [job.id])
    )[0].data;
    assert.equal(
      generated.instructionVersion,
      2,
      "排队任务使用创建时选择的系统指令版本",
    );
    assert.equal(
      (await query("SELECT status FROM jobs WHERE id=$1", [staleId]))[0].status,
      "interrupted",
    );
    assert.equal(
      (await (await read("dashboard")).json()).report.id,
      rid,
      "Worker 生成草稿不会自动发布",
    );
    assert.equal(
      (await request(`admin/jobs/${job.id}/retry`, "POST", {}, cookie)).status,
      409,
      "已完成任务不能重复提交",
    );
    for (const id of [job.id, scheduledId]) {
      assert.ok(
        (await query("SELECT * FROM report_batches WHERE job_id=$1", [id]))
          .length > 0,
      );
      const beforeCalls = modelCalls;
      const beforeSnapshots = (
        await query("SELECT count(*)::int AS n FROM snapshots")
      )[0].n;
      // Simulate interruption after validated batches, before a draft is committed.
      await query("DELETE FROM reports WHERE job_id=$1", [id]);
      await query(
        "UPDATE jobs SET status='interrupted',error='模拟中断' WHERE id=$1",
        [id],
      );
      const retries = await Promise.all([
        request(`admin/jobs/${id}/retry`, "POST", {}, cookie),
        request(`admin/jobs/${id}/retry`, "POST", {}, cookie),
      ]);
      assert.deepEqual(retries.map((r) => r.status).sort(), [202, 409]);
      let finished = false;
      for (let i = 0; i < 60; i++) {
        const row = (
          await query("SELECT status,error FROM jobs WHERE id=$1", [id])
        )[0];
        if (row.status === "succeeded") {
          finished = true;
          break;
        }
        assert.notEqual(row.status, "failed", row.error);
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(finished);
      assert.equal(
        modelCalls,
        beforeCalls,
        "继续生成复用已落库结果，不重复调用模型",
      );
      assert.equal(
        (await query("SELECT count(*)::int AS n FROM snapshots"))[0].n,
        beforeSnapshots,
        "已同步的快照不重复抓取",
      );
      assert.equal(
        (await (await read("reports/current")).json()).report.id,
        rid,
      );
    }
    // V2.1 使用独立的试运行任务，复用同一隔离数据库、模拟模型和 Worker。
    const get = async (path: string) =>
      (await request("admin/" + path, "GET", undefined, cookie)).json();
    const post = (path: string, body: unknown) =>
      request("admin/" + path, "POST", body, cookie);
    const history = await get("system-instruction/history");
    const edit = {
      systemPrompt: "新的可视化规则",
      baseId: history[0].id,
      rules: defaultRules,
      note: "精简风险",
    };
    assert.equal((await post("system-instruction/validate", edit)).status, 200);
    assert.equal(
      (await get("system-instruction/history")).length,
      history.length,
    );
    const invalid = structuredClone(edit);
    invalid.rules.meeting.risks.maxItems = 0;
    assert.equal((await post("system-instruction", invalid)).status, 400);
    const changed = await (await post("system-instruction", edit)).json();
    assert.equal(
      changed.data.outputSchema.meetingFocus.properties.risks.maxItems,
      5,
    );
    assert.equal(changed.data.note, edit.note);
    assert.equal((await post("system-instruction", edit)).status, 409);
    const restored = await (
      await post("system-instruction", {
        ...edit,
        baseId: changed.id,
        restoreId: savedInstruction.id,
      })
    ).json();
    assert.equal(restored.version, changed.version + 1);
    assert.deepEqual(restored.data.outputSchema, customSchema);
    assert.equal(
      restored.data.systemPrompt,
      savedInstruction.data.systemPrompt,
    );
    const count = (await get("reports")).length;
    const targets = await get("trials/targets/" + run.snapshotId);
    assert.ok(targets.krs.some((k: { id: string }) => k.id === "k1"));
    assert.equal((await request("admin/trials/latest")).status, 401);
    assert.equal(await get("trials/latest"), null);
    const draft = { ...run, scope: "kr", target: "k1", draft: edit };
    assert.equal(
      (await post("trials", { ...draft, target: "unknown" })).status,
      400,
    );
    assert.equal(
      (await post("trials", { ...draft, versionIds: [changed.id] })).status,
      400,
    );
    const single = await (await post("trials", draft)).json();
    const compare = await (
      await post("trials", {
        ...run,
        scope: "meeting",
        versionIds: [changed.id, restored.id],
      })
    ).json();
    const waitTrial = async (id: string): Promise<TrialJob> => {
      for (let i = 0; i < 120; i++) {
        const trial = await get("trials/" + id);
        assert.notEqual(trial.status, "failed", trial.error);
        if (trial.status === "succeeded") return trial;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error("测试运行未结束");
    };
    const trial = await waitTrial(single.id);
    assert.equal(trial.results[0].report?.stats.total, 1);
    assert.ok(trial.results[0].calls.length >= 2);
    assert.ok(
      JSON.stringify(trial.results[0].calls).includes(edit.systemPrompt),
    );
    assert.doesNotMatch(
      JSON.stringify(trial),
      /encryptedKey|private|Authorization/,
    );
    const pair = await waitTrial(compare.id);
    assert.deepEqual(
      pair.results.map((v) => v.version),
      [changed.version, restored.version],
    );
    assert.ok(pair.results.every((r) => r.report && r.calls.length === 1));
    assert.equal((await get("trials/latest")).id, pair.id);
    assert.equal(
      (await request("admin/jobs/" + single.id, "GET", undefined, cookie))
        .status,
      404,
    );
    assert.ok(
      !(await get("jobs")).some((j: { kind: string }) => j.kind === "trial"),
    );
    for (const [id, meeting] of [
      [single.id, false],
      [pair.id, true],
    ] as const) {
      const path = "admin/trials/" + id + "/preview/0";
      assert.equal((await request(path)).status, 401);
      const preview = await (
        await request(path, "GET", undefined, cookie)
      ).text();
      assert.match(preview, /例会前重点/);
      assert.equal(preview.includes("已填写总结"), !meeting);
      assert.doesNotMatch(preview, /data-publish-report=|report-publish.js/);
    }
    const calls = modelCalls;
    await query(
      "UPDATE jobs SET status='interrupted',output=jsonb_set(output,'{results,0}', (output->'results'->0)-'report') WHERE id=$1",
      [single.id],
    );
    assert.equal(
      (await post("trials/" + single.id + "/retry", {})).status,
      202,
    );
    await waitTrial(single.id);
    assert.equal(modelCalls, calls, "同一测试继续时复用通过校验的批次");
    assert.equal((await get("reports")).length, count);
    assert.equal(
      (await get("system-instruction/history")).length,
      history.length + 2,
    );
    assert.equal((await (await read("reports/current")).json()).report.id, rid);
    await t.test(
      "同步写入关联失败整批回滚，恢复后只切换到完整快照",
      async () => {
        const before = (await (await read("dashboard")).json()).snapshot.id;
        const counts = () =>
          query(`SELECT
        (SELECT count(*) FROM snapshots) AS snapshots,
        (SELECT count(*) FROM okr_snapshots) AS observations,
        (SELECT count(*) FROM okr_logs) AS logs,
        (SELECT count(*) FROM okr_log_krs) AS links`);
        const original = await counts();
        const sync = async () => {
          const id = randomUUID();
          assert.equal(
            (
              await post("manual-runs", {
                mode: "sync",
                requestId: id,
                configId: sourceSaved.id,
              })
            ).status,
            202,
          );
          for (let i = 0; i < 120; i++) {
            const job = await get("jobs/" + id);
            if (["succeeded", "failed"].includes(job.status)) return job;
            await new Promise((r) => setTimeout(r, 100));
          }
          throw new Error("模拟同步未结束");
        };
        await query(
          "ALTER TABLE okr_log_krs ADD CONSTRAINT simulated_failure CHECK(false) NOT VALID",
        );
        const failed = await sync();
        assert.equal(failed.status, "failed");
        assert.match(failed.error, /simulated_failure/);
        assert.deepEqual(await counts(), original);
        assert.equal(
          (await (await read("dashboard")).json()).snapshot.id,
          before,
        );
        await query(
          "ALTER TABLE okr_log_krs DROP CONSTRAINT simulated_failure",
        );
        const done = await sync();
        assert.equal(done.status, "succeeded", done.error);
        const current = (await (await read("dashboard")).json()).snapshot.id;
        assert.notEqual(current, before);
        assert.equal(done.output.snapshotId, current);
        assert.deepEqual(
          await query(
            "SELECT count(*)::int AS n FROM okr_log_krs WHERE snapshot_id=$1",
            [current],
          ),
          [{ n: 4 }],
        );
        const [latest] = await get("snapshots");
        assert.equal(latest.id, current);
        assert.equal(latest.time_gaps.count, 2);
        assert.deepEqual(latest.time_gaps.cutoffs, ["2026-10-30"]);
        assert.deepEqual(latest.time_gaps.reasons, ["未映射首次有效填写时间"]);
        const friday = randomUUID();
        await transaction((tx) => writeSnapshot(tx, friday, weeklySnapshot(1)));
        const [incomplete] = await get("snapshots");
        assert.equal(incomplete.id, friday);
        assert.equal(incomplete.time_gaps.count, 6);
        assert.deepEqual(incomplete.time_gaps.cutoffs, [
          "2026-12-04",
          "2026-12-11",
          "2026-12-18",
        ]);
      },
    );
    await request("admin/session", "DELETE", undefined, cookie);
    assert.equal(
      (await request("admin/jobs", "GET", undefined, cookie)).status,
      401,
    );
  } finally {
    if (worker) {
      const exited = new Promise((r) => worker!.once("exit", r));
      worker.kill("SIGTERM");
      await exited;
    }
    await new Promise<void>((resolve) => modelServer.close(() => resolve()));
    await pool.end();
    await server.stop();
    await db.close();
  }
});
