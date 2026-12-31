import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { applyMigrations } from "../lib/migrations";
import { digest } from "../lib/security";
import { recoveryDatabase } from "./recovery-db";
import { scheduledSource } from "./scheduled-feishu";
import { Feishu, sourceKey } from "../lib/feishu";
import { snapshot } from "./fixtures";
import { writeSnapshot } from "../lib/okr-snapshot";

test("首页共享来源须经管理员核实当前同步并确认发布", async (t) => {
  const open = await recoveryDatabase(t);
  const expected = await open("sharing", null, async (db) => {
    await db.query("BEGIN");
    await applyMigrations({
      query: db.query.bind(db),
      exec: (s) => db.query(s),
    });
    await db.query("COMMIT");
    const origin = (process.env.APP_ORIGIN = "https://app.invalid");
    const admin = randomUUID(),
      member = randomUUID(),
      other = randomUUID();
    for (const id of [admin, member, other]) {
      await db.query(
        "INSERT INTO admins(id,username,password_hash,role) VALUES($1,$2,'unused',$3)",
        [id, id, id === member ? "member" : "admin"],
      );
      await db.query("INSERT INTO sessions VALUES($1,$2,'infinity')", [
        digest(id),
        id,
      ]);
    }
    const { handle } = await import("../lib/api");
    const { currentSharedSource } = await import("../lib/shared-source");
    const { pool } = await import("../lib/db");
    try {
      const call = async (
        action = "",
        data?: unknown,
        status = 200,
        token: string = admin,
        from = origin,
      ) => {
        const path = "admin/source-sharing" + (action ? "/" + action : "");
        const r = await handle(
          new Request(origin + "/api/" + path, {
            method: action ? "POST" : "GET",
            headers: { origin: from, cookie: "okr_session=" + token },
            body: JSON.stringify(data),
          }),
          path.split("/"),
        );
        const text = await r.text();
        assert.equal(r.status, status, action + " " + text);
        assert.doesNotMatch(
          text,
          /encryptedSecret|secret-marker|feishu:|https:|raw|日志内容/,
        );
        return JSON.parse(text);
      };
      for (const action of ["", "preview", "publish", "cancel"]) {
        await call(action, undefined, 401, "");
        await call(action, undefined, 403, member);
        if (action) await call(action, {}, 403, admin, "https://other.invalid");
      }
      const blank = await call();
      assert.deepEqual(blank, {
        revision: 0,
        current: null,
        shared: false,
        designated: null,
      });
      const cfg = structuredClone(scheduledSource);
      cfg.encryptedSecret = "secret-marker";
      async function save(version: number) {
        const id = randomUUID();
        await db.query(
          "INSERT INTO configurations(id,name,kind,version,data) VALUES($1,'同名','source',$2,$3)",
          [id, version, cfg],
        );
        return id;
      }
      const activate = async (id: string | null) =>
        db.query("UPDATE app_state SET snapshot_id=$1", [id]);
      const capture = async (configId: string, base = "test") => {
        const data = snapshot();
        data.source = data.graph.snapshot.source = cfg.url;
        data.sourceKey = sourceKey(cfg, base);
        data.graph.snapshot.readStartedAt = data.extractedAt;
        const id = randomUUID();
        await db.query("BEGIN");
        await writeSnapshot(db, id, data, configId);
        await activate(id);
        await db.query("COMMIT");
        return id;
      };
      const first = await save(1);
      assert.equal((await call()).current, null);
      const old = await capture(first);
      const state = await call();
      assert.equal(state.shared, false);
      assert.equal(state.current.configId, first);
      const propose = (s: typeof state) => ({
        revision: s.revision,
        target: s.current.fingerprint,
      });
      const preview = (s: typeof state) => call("preview", propose(s));
      const publish = (p: object, status = 200, token: string = admin) =>
        call("publish", { ...p, confirm: true }, status, token);
      const draft = await preview(state);
      assert.deepEqual(await call(), state);
      await call("publish", draft, 400);
      await publish(draft, 409, other);
      await publish({ ...draft, target: null }, 409);
      await call("cancel", draft);
      await publish(draft, 409);
      assert.deepEqual(await call(), state);
      const stale = await preview(state);
      const latest = await capture(first);
      await publish(stale, 409);
      const fresh = await preview(await call());
      assert.equal(await currentSharedSource(db), null);
      await publish({ ...fresh, token: randomUUID() }, 409);
      await publish(fresh);
      await publish(fresh, 409);
      assert.equal((await currentSharedSource(db))?.snapshotId, latest);
      assert.equal((await call()).shared, true);
      await capture(first);
      assert.equal((await call()).shared, true);
      await activate(old);
      assert.equal((await call()).shared, false);
      await activate(latest);
      assert.equal((await call()).shared, false);
      await capture(first);
      await publish(await preview(await call()));
      cfg.tables.logs.fields.body.id = "replaced";
      const second = await save(2);
      const pending = await call();
      assert.equal(pending.current, null);
      assert.equal(pending.shared, false);
      await call("preview", propose(state), 409);
      await capture(second);
      const replaced = await call();
      assert.equal(replaced.shared, false);
      assert.notEqual(replaced.current.fingerprint, state.current.fingerprint);
      await publish(await preview(replaced));
      const active = await call();
      assert.equal(active.shared, true);
      await publish(
        await call("preview", { revision: active.revision, target: null }),
      );
      assert.equal((await call()).designated, null);
      await capture(second);
      assert.equal((await call()).shared, false);
      await capture(second, "unmatched");
      assert.equal((await call()).current, null);
      cfg.url = "https://example.feishu.cn/wiki/synthetic";
      const wiki = await save(3);
      await capture(wiki, "before");
      await publish(await preview(await call()));
      await capture(wiki, "after");
      assert.equal(await currentSharedSource(db), null);
      await capture(wiki, "before");
      assert.equal(await currentSharedSource(db), null);
      const { beginWikiCheck, invalidateWikiTarget, activateSnapshot } =
        await import("../lib/shared-source");
      const aKey = sourceKey(cfg, "before");
      const failedSync = async (type: string, base?: string) => {
        const f = new Feishu("test", "test", async (url) => {
          const path = new URL(String(url)).pathname;
          if (path.includes("/auth/"))
            return Response.json({
              code: 0,
              tenant_access_token: "test",
              expire: 7200,
            });
          if (path.includes("/wiki/"))
            return Response.json({
              code: 0,
              data: { node: { obj_type: type, obj_token: base } },
            });
          return Response.json({ code: 99991672 });
        });
        const attempt = await beginWikiCheck(db, wiki);
        assert.ok(attempt);
        await assert.rejects(
          f.sync(
            cfg,
            async () => {},
            undefined,
            (resolved) =>
              invalidateWikiTarget(
                db,
                attempt,
                resolved && sourceKey(cfg, resolved),
              ),
          ),
          /飞书权限不足|Wiki/,
        );
      };
      await failedSync("bitable");
      assert.equal((await call()).verification, "unknown");
      await capture(wiki, "before");
      const draftA = await preview(await call());
      const oldCheck = await beginWikiCheck(db, wiki);
      assert.ok(oldCheck);
      assert.equal((await call()).verification, "unknown");
      await publish(draftA, 409);
      await failedSync("bitable", "after");
      assert.equal((await call()).verification, "changed");
      assert.equal((await call()).current, null);
      await capture(wiki, "before");
      assert.equal((await call()).shared, false);
      await publish(await preview(await call()));
      const transient = await beginWikiCheck(db, wiki);
      assert.ok(transient);
      assert.equal(await currentSharedSource(db), null);
      assert.ok((await call()).designated);
      await capture(wiki, "before");
      assert.equal((await call()).shared, true);
      const slow = await beginWikiCheck(db, wiki);
      const fast = await beginWikiCheck(db, wiki);
      assert.ok(slow && fast);
      await invalidateWikiTarget(db, slow, null);
      assert.equal((await call()).verification, "unknown");
      await assert.rejects(activateSnapshot(db, old, slow), /来源/);
      await invalidateWikiTarget(db, fast, aKey);
      await capture(wiki, "before");
      assert.equal((await call()).shared, true);
      await invalidateWikiTarget(db, slow, null);
      assert.equal((await call()).shared, true);
      await failedSync("docx");
      assert.equal((await call()).verification, "changed");
      assert.equal((await call()).designated, null);
      await capture(wiki, "before");
      assert.equal((await call()).shared, false);
      const next = await preview(await call());
      await db.query("UPDATE admins SET enabled=false WHERE id=$1", [admin]);
      await publish(next, 401);
      assert.equal(await currentSharedSource(db), null);
      const candidate = await call("", undefined, 200, other);
      const approved = await call("preview", propose(candidate), 200, other);
      await publish(approved, 200, other);
      await db.query("UPDATE admins SET enabled=true WHERE id=$1", [admin]);
      await t.test(
        "历史配置只可报告同一 Wiki 的目标变化，不得推进指针或复活旧授权",
        async () => {
          const original = cfg.url,
            logsId = cfg.tables.logs.id;
          cfg.url = "https://example.feishu.cn/wiki/unrelated";
          const unrelated = await save(4);
          const appId = cfg.appId;
          cfg.url = original;
          cfg.appId = "separate-app";
          const separate = await save(5);
          cfg.appId = appId;
          cfg.url = original + "?view=previous";
          cfg.tables.logs.id = "tblPrevious";
          const history = await save(6);
          cfg.url = original;
          cfg.tables.logs.id = logsId;
          const latest = await save(7);
          const snapshotId = await capture(latest, "before");
          await publish(await preview(await call()));
          const approved = await currentSharedSource(db);
          assert.equal(approved?.snapshotId, snapshotId);
          assert.equal(await beginWikiCheck(db, unrelated), undefined);
          assert.equal(await beginWikiCheck(db, separate), undefined);
          assert.equal(await beginWikiCheck(db, first), undefined);
          const observe = async () => {
            const check = await beginWikiCheck(db, history);
            assert.ok(check?.historical);
            return { ...check, historical: check.historical };
          };
          const same = await observe();
          await invalidateWikiTarget(
            db,
            same,
            sourceKey(same.historical, "before"),
          );
          assert.deepEqual(await currentSharedSource(db), approved);
          const historicalId = randomUUID();
          const past = snapshot();
          past.source = past.graph.snapshot.source =
            original + "?view=previous";
          const older = structuredClone(cfg);
          older.tables.logs.id = "tblPrevious";
          past.sourceKey = sourceKey(older, "before");
          await writeSnapshot(db, historicalId, past, history);
          await activateSnapshot(db, historicalId, same);
          await activateSnapshot(db, historicalId);
          assert.deepEqual(await currentSharedSource(db), approved);

          const late = await observe();
          const current = await beginWikiCheck(db, latest);
          assert.ok(current);
          await invalidateWikiTarget(db, late, null);
          assert.equal((await call()).verification, "unknown");
          await activateSnapshot(db, historicalId, await observe());
          assert.equal(await currentSharedSource(db), null);
          await capture(latest, "before");
          const fresh = await currentSharedSource(db);
          assert.ok(fresh);
          await invalidateWikiTarget(db, late, null);
          assert.deepEqual(await currentSharedSource(db), fresh);

          await publish(
            await call("preview", { revision: fresh.revision, target: null }),
          );
          const pendingB = await preview(await call());
          await invalidateWikiTarget(
            db,
            await observe(),
            sourceKey(cfg, "after"),
          );
          await publish(pendingB, 409);
          await capture(latest, "before");
          await publish(await preview(await call()));
          const switched = await observe();
          await invalidateWikiTarget(
            db,
            switched,
            sourceKey(switched.historical, "after"),
          );
          assert.equal((await call()).verification, "changed");
          assert.equal((await call()).designated, null);
          await capture(latest, "before");
          assert.equal(await currentSharedSource(db), null);
          const pending = await preview(await call());
          await invalidateWikiTarget(db, await observe(), null);
          await publish(pending, 409);
          assert.equal((await call()).current, null);
          await capture(latest, "before");
          const delayed = await observe();
          await publish(await preview(await call()));
          await invalidateWikiTarget(db, delayed, null);
          assert.equal((await currentSharedSource(db))?.configId, latest);
        },
      );
      const live = await currentSharedSource(db);
      assert.ok(live);
      assert.equal(live.sourceKey, sourceKey(cfg, "before"));
      return live;
    } finally {
      await pool.end();
    }
  });
  await open("restored", "sharing", async (db) => {
    const { currentSharedSource } = await import("../lib/shared-source");
    assert.deepEqual(await currentSharedSource(db), expected);
    await db.query(
      "UPDATE configurations SET data=jsonb_set(data,'{tables,logs,fields,body,id}',to_jsonb('different'::text)) WHERE id=$1",
      [expected.configId],
    );
    assert.equal(await currentSharedSource(db), null);
  });
});
