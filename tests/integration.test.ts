import { applyMigrations } from "../lib/migrations";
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
import { snapshot, run, mockModel, modelResponse, source } from "./fixtures";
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
  process.env.DATABASE_URL =
    "postgres://postgres:postgres@127.0.0.1:55439/postgres";
  process.env.APP_ORIGIN = "http://localhost:3000";
  process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
  const { query, pool } = await import("../lib/db");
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
      "统一登录后成员共享看板，不能读写后台，注销立即失效",
      async () => {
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
          for (const path of [
            "admin/reports/id/focus",
            "admin/reports/id/publish",
          ])
            assert.equal((await request(path, "POST", {}, token)).status, 403);
        }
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
    await query("INSERT INTO snapshots(id,data) VALUES($1,$2)", [
      run.snapshotId,
      s,
    ]);
    await query("UPDATE app_state SET snapshot_id=$1", [run.snapshotId]);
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
      mockModel(),
    );
    const rid = randomUUID();
    await query("INSERT INTO reports(id,snapshot_id,data) VALUES($1,$2,$3)", [
      rid,
      run.snapshotId,
      report,
    ]);
    const before = await (await read("dashboard")).json();
    assert.equal(before.report, null);
    assert.equal((await (await read("reports/current")).json()).report, null);
    assert.equal(before.snapshot.id, run.snapshotId);
    const pub = await request(
      `admin/reports/${rid}/publish`,
      "POST",
      {},
      cookie,
    );
    assert.equal(pub.status, 200);
    const after = await (await read("dashboard")).json();
    assert.equal(after.report.id, rid);
    assert.equal((await (await read("reports/current")).json()).report.id, rid);
    assert.equal(after.report.data.stats.filled, 2);
    assert.equal((await request(`admin/reports/${rid}`)).status, 401);
    const changes = {
      missing: [],
      risks: ["人工核对：需要补充验收证据"],
      resources: ["协调一位支持人员"],
      changes: [],
    };
    assert.equal(
      (await request(`admin/reports/${rid}/focus`, "POST", changes)).status,
      401,
    );
    const detail = await (
      await request(`admin/reports/${rid}`, "GET", undefined, cookie)
    ).json();
    assert.equal(detail.meetingFocus.risks.length, 0);
    const editedResponse = await request(
      `admin/reports/${rid}/focus`,
      "POST",
      changes,
      cookie,
    );
    assert.equal(editedResponse.status, 200);
    const edited = await editedResponse.json();
    assert.notEqual(edited.id, rid);
    assert.equal(edited.published, true);
    assert.equal(edited.source_report_id, rid);
    assert.equal(
      (await (await read("reports/current")).json()).report.id,
      edited.id,
      "前台确认立即更新公开报告",
    );
    assert.equal(
      (await query("SELECT data FROM reports WHERE id=$1", [rid]))[0].data
        .meetingFocus.risks.length,
      0,
      "原报告不被覆盖",
    );
    const editedData = (
      await query("SELECT data FROM reports WHERE id=$1", [edited.id])
    )[0].data;
    assert.deepEqual(editedData.stats, report.stats);
    assert.deepEqual(editedData.entries, report.entries);
    assert.equal(editedData.meetingFocus.risks[0].manual, true);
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
    assert.equal(audit.before_report_id, rid);
    assert.equal(audit.admin_id, aid);
    assert.ok(audit.created_at);
    assert.deepEqual(audit.changes.risks, { before: [], after: changes.risks });
    const same = await (
      await request(`admin/reports/${edited.id}/focus`, "POST", changes, cookie)
    ).json();
    assert.equal(same.id, edited.id);
    assert.equal(same.unchanged, true);
    assert.equal(
      (await query("SELECT count(*)::int AS n FROM report_focus_edits"))[0].n,
      1,
    );
    assert.equal(
      (await request(`admin/reports/${rid}/focus`, "POST", changes, cookie))
        .status,
      409,
    );
    const attempts = await Promise.all(
      ["修改甲", "修改乙"].map((text) =>
        request(
          `admin/reports/${edited.id}/focus`,
          "POST",
          { ...changes, risks: [text] },
          cookie,
        ),
      ),
    );
    assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 409]);
    const latestEdit = await attempts.find((r) => r.status === 200)!.json();
    assert.equal(
      (await (await read("reports/current")).json()).report.id,
      latestEdit.id,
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
      1,
      "前台调整不走后台发布流程",
    );
    await request(`admin/reports/${rid}/publish`, "POST", {}, cookie);
    assert.equal(
      (
        await request(
          `admin/reports/${edited.id}/focus`,
          "POST",
          changes,
          cookie,
        )
      ).status,
      409,
      "只能调整当前公开报告",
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
    const badSource = await (
      await request(
        "admin/data-source",
        "POST",
        { ...scheduledSource, appId: "denied", secret: "test-only" },
        cookie,
      )
    ).json();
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
