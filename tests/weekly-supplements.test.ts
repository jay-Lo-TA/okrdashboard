import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { normalize, sourceKey, type RecordRow } from "../lib/feishu";
import { applyMigrations } from "../lib/migrations";
import { writeSnapshot } from "../lib/okr-snapshot";
import { archiveWeek, readWeek } from "../lib/okr-week";
import { digest } from "../lib/security";
import { readWeekCalendar } from "../lib/week-calendar";
import {
  collectWeekSupplements,
  excludedSupplementIds,
  readPublishedSupplements,
} from "../lib/week-supplements";
import {
  fridayPeriods,
  weeklySnapshot,
  weeklySource,
} from "./database-fixtures";

const key = sourceKey(weeklySource, "team");
const other = sourceKey(weeklySource, "other");
const { first, second } = fridayPeriods;
const start = Date.parse(first.end);
const end = Date.parse(second.end);
const origin = "http://localhost:3000";
const path = "admin/week-supplements";

function log(id: string, date: string | null = "2026-12-10", created = start) {
  return {
    record_id: id,
    created_time: created,
    fields: { date, krIds: ["B", "A"], author: ["p1"], body: "补填 " + id },
  };
}

test("S03 · 按创建所在期复核补填", async (t) => {
  const db = await PGlite.create();
  await db.transaction(applyMigrations);
  const server = new PGLiteSocketServer({ db, port: 0, maxConnections: 10 });
  await server.start();
  process.env.OKR_PGLITE = "1";
  process.env.APP_ORIGIN = origin;
  process.env.DATABASE_URL = `postgres://postgres:postgres@${server.getServerConn()}/postgres`;
  const { pool, query, transaction } = await import("../lib/db");
  t.after(async () => {
    await pool.end();
    await server.stop();
    await db.close();
  });
  const { handle } = await import("../lib/api");
  const admin = randomUUID(),
    member = randomUUID(),
    config = randomUUID();
  for (const [id, role] of [
    [admin, "admin"],
    [member, "member"],
  ]) {
    await query(
      "INSERT INTO admins(id,username,role,password_hash) VALUES ($1,$2,$2,'test')",
      [id, role],
    );
    await query("INSERT INTO sessions VALUES ($1,$2,'infinity')", [
      digest(id),
      id,
    ]);
  }
  const request = (
    body?: unknown,
    token: string = admin,
    route = path,
    from = origin,
  ) =>
    handle(
      new Request(origin + "/api/" + route, {
        method: body ? "POST" : "GET",
        headers: { origin: from, cookie: "okr_session=" + token },
        body: body ? JSON.stringify(body) : undefined,
      }),
      route.split("/"),
    );
  const ok = async (body?: unknown, route = path) => {
    const res = await request(body, admin, route);
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data));
    return data;
  };
  const capture = async (logs: RecordRow[], source = key) => {
    const raw = weeklySnapshot(1).raw as Record<string, RecordRow[]>;
    raw.logs = logs;
    const id = randomUUID();
    await transaction((tx) =>
      writeSnapshot(tx, id, {
        ...normalize(weeklySource, raw, {}),
        sourceKey: source,
      }),
    );
    return id;
  };
  t.mock.timers.enable({ apis: ["Date"], now: start - 3600000 });
  await query(
    "INSERT INTO configurations(id,kind,name,version,data) VALUES ($1,'source','模拟',1,'{}')",
    [config],
  );
  await query(
    "INSERT INTO sync_schedule(purpose,source_key,config_id) VALUES('friday',$1,$2)",
    [key, config],
  );
  const { rule } = await ok(
    {
      sourceKey: key,
      baseVersion: null,
      weekday: 5,
      time: "07:00",
      effectiveAt: first.end,
      firstCutoff: second.end,
    },
    "admin/week-rules",
  );
  t.mock.timers.setTime(start + 2 * 3600000);
  const old = weeklySnapshot(1);
  old.sourceKey = key;
  old.filledAtField = { id: "filledAt", type: 5, verifiedFirstFill: true };
  for (const l of old.raw!.logs as RecordRow[])
    l.fields.filledAt = l.fields.date;
  const oldId = randomUUID();
  const original = await transaction(async (tx) => {
    await writeSnapshot(tx, oldId, old);
    return archiveWeek(tx, {
      snapshotId: oldId,
      sourceKey: key,
      cutoffDate: "2026-12-11",
    });
  });
  assert.equal(original.stats?.rate, 66.7);
  const draft = async (cutoffDate: string, weekVersionId: string) => {
    const reportId = randomUUID();
    await query(
      "INSERT INTO reports(id,snapshot_id,week_version_id,data) SELECT $1,due_snapshot_id,id,'{}' FROM okr_week_versions WHERE id=$2",
      [reportId, weekVersionId],
    );
    return { cutoffDate, reportId, weekVersionId };
  };
  const publish = async (
    ref: Awaited<ReturnType<typeof draft>>,
    order: number,
    at: string,
  ) =>
    query(
      `INSERT INTO publications(id,report_id,admin_id,reviewer_id,created_at,reviewed_at,week_version_id,publication_order,preview_hash)
      VALUES ($1,$2,$3,$3,$4,$4,$5,$6,'test')`,
      [randomUUID(), ref.reportId, admin, at, ref.weekVersionId, order],
    );
  const ref = await draft("2026-12-11", original.id);
  const unpublished = await draft(ref.cutoffDate, original.id);
  await publish(ref, 1, first.readEnd);
  const releases = await query("SELECT * FROM week_releases");
  const visible = (reference = ref, at = new Date()) =>
    transaction((tx) => readPublishedSupplements(tx, reference, at));
  const confirm = (recordId: string, targetCutoffDate = ref.cutoffDate) => ({
    sourceKey: key,
    recordId,
    decision: "confirm",
    targetCutoffDate,
  });
  const reject = (recordId: string) => ({
    sourceKey: key,
    recordId,
    decision: "reject",
  });
  const records = [
    log("yes"),
    log("no"),
    log("late"),
    log("cross", "2026-12-04"),
    log("race"),
    log("previous", "2026-12-01", start - 1),
    log("same", "2026-12-11"),
    log("after", "2026-12-11", start + 3600000),
    log("future", "2026-12-12"),
    log("noDate", null),
    log("noTime", "2026-12-10", 0),
  ];
  const proof = await capture(records);
  const period = (await readWeekCalendar(pool, key)).at(start)!;
  const excluded = async () =>
    [...(await excludedSupplementIds(pool, period))].sort();
  const expected = ["cross", "late", "no", "race", "yes"];
  await t.test(
    "W02 / W04 / W08 · 截止当日工作、旧期、无日期与无有效创建时间均不误报",
    async () => {
      const { items } = await ok();
      assert.deepEqual(
        items.map((r: { recordId: string }) => r.recordId).sort(),
        expected,
      );
      assert.deepEqual(await excluded(), expected);
      assert.equal(items[0].reviewBy, second.end);
      const crossing = items.find(
        (r: { recordId: string }) => r.recordId === "cross",
      );
      assert.deepEqual(
        crossing.targets.map((p: { cutoffDate: string }) => p.cutoffDate),
        ["2026-12-04", "2026-12-11"],
      );
    },
  );
  await t.test(
    "W13 · 未登录、成员、异源、伪造参数和无效期均不能复核",
    async () => {
      for (const body of [undefined, confirm("yes")]) {
        assert.equal((await request(body, member)).status, 403);
        assert.equal((await request(body, "")).status, 401);
      }
      assert.equal(
        (await request(confirm("yes"), admin, path, "https://example.org"))
          .status,
        403,
      );
      assert.equal(
        (await request({ ...confirm("yes"), sourceKey: other })).status,
        409,
      );
      assert.equal((await request(confirm("same"))).status, 404);
      for (const body of [
        { ...confirm("yes"), actorId: member },
        { ...reject("no"), targetCutoffDate: ref.cutoffDate },
        { ...confirm("cross"), targetCutoffDate: undefined },
        ...[
          "2026-12-04",
          "2026-12-18",
          "2026-12-25",
          "2026-02-30",
          "2026-12-10",
        ].map((date) => confirm("yes", date)),
      ])
        assert.equal((await request(body)).status, 400);
      assert.deepEqual((await ok()).history, []);
      assert.deepEqual(await visible(), { unverifiedCount: 0, confirmed: [] });
    },
  );
  await t.test(
    "W04 / W21 · 并发仅一次成功，审计失败回滚，否定仍待核实",
    async () => {
      const results = await Promise.all([
        request(confirm("yes")),
        request(confirm("yes")),
      ]);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
      assert.equal((await request(reject("yes"))).status, 409);
      const { reviewWeekSupplement } =
        await import("../lib/week-supplement-review");
      await query(
        "ALTER TABLE okr_week_audit ADD CONSTRAINT simulate_failure CHECK (action <> 'supplement') NOT VALID",
      );
      await assert.rejects(
        reviewWeekSupplement(reject("no"), { id: admin, username: "admin" }),
        /simulate_failure/,
      );
      await query(
        "ALTER TABLE okr_week_audit DROP CONSTRAINT simulate_failure",
      );
      await ok(reject("no"));
      await ok(confirm("cross", "2026-12-04"));
      const { items, history } = await ok();
      const denied = items.find(
        (r: { recordId: string }) => r.recordId === "no",
      );
      assert.equal(denied.status, "unverified");
      assert.equal(denied.canReview, false);
      assert.equal(history.length, 3);
      assert.equal(history[0].after.target.cutoffDate, "2026-12-04");
      assert.equal(history[1].after.decision, "reject");
      for (const event of history) {
        assert.equal(event.actorId, admin);
        assert.equal(event.actorName, "admin");
        assert.equal(Date.parse(event.at), Date.now());
        assert.equal(event.before.decision, null);
        assert.equal(event.before.snapshotId, proof);
        assert.equal(event.before.recordId, event.after.recordId);
      }
      assert.deepEqual(await excluded(), expected);
    },
  );
  await t.test(
    "W04 · 编辑、删除、重放及矛盾证据不覆盖原补填或已发布统计",
    async () => {
      const changed = log("yes", "2026-12-11");
      changed.fields.body = "后来改写";
      changed.fields.krIds = ["C"];
      await capture([changed, log("race", "2026-12-10", start + 1)]);
      await capture([]);
      await transaction((tx) => collectWeekSupplements(tx, proof, key));
      assert.deepEqual(await excluded(), expected);
      assert.equal((await request(confirm("race"))).status, 409);
      assert.equal(await visible(unpublished), null);
      assert.equal(await visible({ ...ref, cutoffDate: "2026-12-04" }), null);
      assert.equal(
        await visible({ ...ref, weekVersionId: randomUUID() }),
        null,
      );
      assert.equal(await visible(ref, new Date(start)), null);
      assert.deepEqual(await visible(ref, new Date(Date.now() - 1)), {
        unverifiedCount: 0,
        confirmed: [],
      });
      assert.deepEqual(await visible(), {
        unverifiedCount: 0,
        confirmed: [
          {
            recordId: "yes",
            body: "补填 yes",
            krIds: ["B", "A"],
            businessDate: "2026-12-10",
            author: "同名",
            confirmedAt: new Date().toISOString(),
          },
        ],
      });
      assert.deepEqual(await readWeek(pool, original.id), original);
      assert.deepEqual(await query("SELECT * FROM week_releases"), releases);
    },
  );
  await t.test("W04 · 截止整点逾期，已发布创建期仅提示待核实数量", async () => {
    await ok(
      {
        sourceKey: key,
        baseVersion: rule.ruleVersion,
        weekday: 1,
        time: "09:00",
        effectiveAt: second.end,
        firstCutoff: "2026-12-21T09:00:00+08:00",
      },
      "admin/week-rules",
    );
    t.mock.timers.setTime(end);
    assert.equal((await request(confirm("late"))).status, 409);
    assert.equal((await request(reject("late"))).status, 409);
    const { items, history } = await ok();
    const late = items.find((r: { recordId: string }) => r.recordId === "late");
    assert.equal(late.expired, true);
    assert.equal(late.status, "unverified");
    assert.equal(history.length, 3);
    assert.deepEqual(await excluded(), expected);
    t.mock.timers.setTime(Date.parse(second.readEnd));
    const snapshot = await capture([log("new", "2026-12-11", end)]);
    const [transition] = (await ok()).items;
    assert.equal(transition.reviewBy, "2026-12-21T09:00:00+08:00");
    assert.deepEqual(
      transition.targets.map((p: { ruleNumber: number }) => p.ruleNumber),
      [0, 1],
    );
    await ok(confirm("new", "2026-12-18"));
    // A reviewed release is the visibility boundary even for an already confirmed supplement.
    const [version] = await query(
      `INSERT INTO okr_week_versions(source_key,rule_version,period_start,period_end,statuses,
      kind,due_snapshot_id,log_snapshot_id,read_started_at,observed_at,stats,gaps)
      VALUES($1,$2,$3,$4,'["进行中"]','regular',$5,$5,$4,$6,'{}','[]') RETURNING id`,
      [
        key,
        rule.ruleVersion,
        second.start,
        second.end,
        snapshot,
        second.readEnd,
      ],
    );
    const current = await draft("2026-12-18", version.id);
    assert.equal(await visible(current), null);
    await publish(current, 2, second.readEnd);
    const content = await visible(current);
    assert.equal(content?.unverifiedCount, 3);
    assert.deepEqual(
      content?.confirmed.map((c) => c.recordId),
      ["new"],
    );
    t.mock.timers.setTime(Date.now() + 1000);
    await capture([log("recovered")]);
    assert.equal((await visible(current))?.unverifiedCount, 4);
    assert.deepEqual(await visible(current, new Date(second.readEnd)), content);
    assert.equal((await request(confirm("recovered"))).status, 409);
  });
  await t.test(
    "W04 / W13 · 首次配置前的观测补归集，同 ID 异源互不影响",
    async () => {
      const earlier = await capture([log("yes", "2026-12-17", end)], other);
      await query("UPDATE app_state SET snapshot_id=$1", [earlier]);
      await query("DELETE FROM sync_schedule WHERE purpose='friday'");
      assert.equal(await visible(), null);
      assert.deepEqual((await ok()).items, []);
      await ok(
        {
          sourceKey: other,
          baseVersion: null,
          weekday: 5,
          time: "07:00",
          effectiveAt: second.end,
          firstCutoff: "2026-12-25T07:00:00+08:00",
        },
        "admin/week-rules",
      );
      await transaction(async (tx) => {
        await collectWeekSupplements(tx, earlier, key);
        await collectWeekSupplements(tx, earlier, other);
        await collectWeekSupplements(tx, earlier, other);
      });
      const { items, history } = await ok();
      assert.equal(items.length, 1);
      assert.equal(items[0].snapshotId, earlier);
      assert.deepEqual(items[0].targets, []);
      assert.deepEqual(history, []);
      assert.equal((await request(reject("yes"))).status, 409);
      assert.equal(
        (await request({ ...confirm("yes"), sourceKey: other })).status,
        400,
      );
      assert.deepEqual(await excluded(), [...expected, "recovered"].sort());
    },
  );
});
