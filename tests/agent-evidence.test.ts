import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { normalize } from "../lib/feishu";
import { writeSnapshot } from "../lib/okr-snapshot";
import { archivePeriod } from "../lib/week-archive";
import { agentFixture, agentNow as now } from "./agent-fixtures";
import { weeklySnapshot, weeklySource } from "./database-fixtures";

test("只读业务查询及来源复验", async (t) => {
  const {
    db,
    admin,
    first,
    second,
    job,
    releases,
    reportId,
    jobId,
    snapshotId,
    start,
    end,
  } = await agentFixture(t);
  const {
    queryAgentWeeks: weeks,
    queryAgentRelations: relations,
    queryAgentProgress: progress,
    verifyAgentSources: verify,
  } = await import("../lib/agent-evidence");
  const latest = await weeks(first, "published", now);
  assert.equal(latest.comparable, true);
  assert.deepEqual(
    latest.reports.map((r) => r.week.reportId),
    releases.slice(1).map((r) => r.reportId),
  );
  assert.deepEqual(
    latest.reports[1].entries.map((e) => e.logs[0].body),
    ["联调阻塞，进度 40%", "测试环境仍阻塞", "设备阻塞已解除"],
  );
  const published = latest.reports.map((r) => r.source);
  await t.test("停止后不交付结果，越界的查询范围不回退为全历史", async () => {
    const signal = AbortSignal.abort();
    await assert.rejects(weeks(first, "published", now, signal), {
      name: "AbortError",
    });
    assert.deepEqual(
      (await weeks(first, "all" as "published", now)).reports,
      [],
    );
  });
  await t.test(
    "上一截止时刻不抢读未来发布，不暴露尚未核实的记录数量",
    async () => {
      const closed = await weeks(first, "calendar", new Date(start));
      assert.deepEqual(
        closed.reports.map((r) => r.week.cutoffDate),
        ["2026-12-18"],
      );
      assert.equal(closed.gaps[0].cutoffDate, "2026-12-25");
      assert.equal(closed.comparable, false);
      assert.doesNotMatch(JSON.stringify(latest), /unverifiedCount|PRIVATE_/);
    },
  );
  const graph = await relations(first, ["A", "B", "C"], now);
  assert.deepEqual(
    graph[0].objectives.map((o) => o.title),
    ["目标 A", "目标 B"],
  );
  assert.equal(graph[0].source.snapshotId, snapshotId);
  const rows = await progress(admin, now);
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.log.recordId, "log-3A");
  assert.equal(row.businessMs, Date.parse(start));
  assert.equal(row.log.reportedProgress, 90);
  assert.deepEqual([row.start, row.end], [start, end]);
  assert.equal(row.source.reportId, reportId);
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE_DRAFT_ANALYSIS/);
  const refs = [...published, graph[0].source, row.source];
  await t.test("快照原始字段、正文记录和预览 KR 必须一致", async () => {
    for (const [table, id, field, value] of [
      [
        "snapshots",
        "id",
        "data",
        "jsonb_set(data,'{raw,logs,0,fields,body}','\"other\"')",
      ],
      [
        "snapshots",
        "id",
        "data",
        "jsonb_set(data,'{raw,logs,0,fields,krIds}','[\"B\"]')",
      ],
      ["snapshots", "id", "data", "jsonb_set(data,'{sourceKey}','\"other\"')"],
      [
        "reports",
        "id",
        "data",
        "jsonb_set(data,'{entries,0,logs,0,body}','\"other\"')",
      ],
      ["report_page_krs", "report_id", "kr_id", "'B'"],
    ]) {
      const where =
        id + "=$1" + (table === "report_page_krs" ? " AND filled" : "");
      const key = table === "snapshots" ? snapshotId : reportId;
      const {
        rows: [saved],
      } = await db.query<Record<string, unknown>>(
        `SELECT ${field} FROM ${table} WHERE ${where}`,
        [key],
      );
      try {
        await db.query(`UPDATE ${table} SET ${field}=${value} WHERE ${where}`, [
          key,
        ]);
        assert.equal(await verify(admin, [row.source], now), false, value);
      } finally {
        await db.query(`UPDATE ${table} SET ${field}=$2 WHERE ${where}`, [
          key,
          saved[field],
        ]);
      }
    }
  });
  await t.test(
    "真实预览仅管理员可见，两个成员和后台无进度，后台公开范围与首页一致",
    async () => {
      const { GET } = await import("../app/preview/[id]/route");
      for (const actor of [admin, first, second]) {
        const res = await GET(
          new Request("http://localhost/preview/" + reportId, {
            headers: { cookie: "okr_session=" + actor.token },
          }),
          { params: Promise.resolve({ id: reportId }) },
        );
        assert.equal(res.status, actor === admin ? 200 : 403);
        if (actor === admin) assert.match(await res.text(), /PRIVATE_BODY/);
      }
      for (const actor of [admin, first, second, job]) {
        assert.deepEqual(await weeks(actor, "published", now), latest);
        assert.deepEqual(await relations(actor, ["A", "B", "C"], now), graph);
        assert.equal(await verify(actor, refs, now), actor === admin);
        if (actor !== admin) assert.deepEqual(await progress(actor, now), []);
      }
      assert.equal(
        await verify(admin, JSON.parse(JSON.stringify(refs)), now),
        true,
      );
      assert.equal(
        await verify(admin, [{ ...row.source, logId: "other" }], now),
        false,
      );
      assert.equal(
        await verify(admin, [{ ...graph[0].source, krId: "B" }], now),
        false,
      );
      assert.equal(
        await verify(
          admin,
          [{ ...published[0], weekVersionId: published[1].weekVersionId }],
          now,
        ),
        false,
      );
      for (const actor of [
        { ...job, sourceKey: "other" },
        { ...admin, token: first.token },
        { ...admin, conversationId: second.conversationId },
      ]) {
        assert.deepEqual((await weeks(actor, "published", now)).reports, []);
        assert.deepEqual(await relations(actor, ["A"], now), []);
        assert.deepEqual(await progress(actor, now), []);
      }
    },
  );
  await t.test("截止时刻、空白、草稿原文和记录关联逐条复核", async () => {
    assert.deepEqual(await progress(admin, new Date(end)), []);
    for (const [path, value] of [
      ["body", "PRIVATE_BODY"],
      ["author", "other"],
      ["date", "2026-12-24"],
      ["krIds", ["B"]],
      ["recordId", "log-3B"],
      ["reportedProgress", 1],
    ]) {
      await db.query(
        "UPDATE report_page_krs SET legacy_logs=jsonb_set(legacy_logs,ARRAY['0',$2],$3) WHERE report_id=$1 AND filled",
        [reportId, path, JSON.stringify(value)],
      );
      assert.deepEqual(await progress(admin, now), [], String(path));
      await db.query(
        "UPDATE report_page_krs SET legacy_logs=$2 WHERE report_id=$1 AND filled",
        [reportId, JSON.stringify([row.log])],
      );
    }
    for (const date of [
      Date.parse(start) - 1,
      Date.parse(start) + 1,
      Date.parse(end),
      null,
    ]) {
      await db.query(
        "UPDATE okr_logs SET business_date_raw=$2 WHERE snapshot_id=$1 AND record_id='log-3A'",
        [snapshotId, date],
      );
      assert.deepEqual(await progress(admin, now), []);
    }
    await db.query(
      "UPDATE okr_logs SET business_date_raw=$2 WHERE snapshot_id=$1 AND record_id='log-3A'",
      [snapshotId, Date.parse(start)],
    );
    assert.deepEqual(await progress(admin, now), rows);
  });
  await t.test(
    "待审失效、降权、停用、会话失效和活动快照更换立即撤销",
    async () => {
      for (const [table, condition, off, on] of [
        ["jobs", "id", "status='failed'", "status='succeeded'"],
        ["admins", "id", "role='member'", "role='admin'"],
        ["admins", "id", "enabled=false", "enabled=true"],
        [
          "admins",
          "id",
          "must_change_password=true",
          "must_change_password=false",
        ],
        ["sessions", "admin_id", "expires_at=now()", "expires_at='infinity'"],
      ]) {
        const id = table === "jobs" ? jobId : admin.accountId;
        await db.query(`UPDATE ${table} SET ${off} WHERE ${condition}=$1`, [
          id,
        ]);
        assert.deepEqual(await progress(admin, now), []);
        assert.equal(await verify(admin, refs, now), false);
        await db.query(`UPDATE ${table} SET ${on} WHERE ${condition}=$1`, [id]);
      }
      await db.query("UPDATE app_state SET snapshot_id=NULL");
      assert.equal(await verify(admin, [graph[0].source], now), false);
      assert.deepEqual(await progress(admin, now), []);
      await db.query("UPDATE app_state SET snapshot_id=$1", [snapshotId]);
      assert.equal(await verify(admin, refs, now), true);
    },
  );
  await t.test(
    "跨缺期取两份发布，显式两周保留日历缺口，旧引用不自动换版",
    async () => {
      await db.query("DELETE FROM publications WHERE report_id=$1", [
        releases[1].reportId,
      ]);
      const recent = await weeks(first, "published", now);
      assert.equal(recent.comparable, false);
      assert.deepEqual(
        recent.reports.map((r) => r.week.cutoffDate),
        ["2026-12-11", "2026-12-25"],
      );
      assert.deepEqual(
        recent.gaps.map((g) => g.cutoffDate),
        ["2026-12-18"],
      );
      assert.equal(await verify(first, published, now), false);
      const calendar = await weeks(first, "calendar", now);
      assert.equal(calendar.comparable, false);
      assert.equal(calendar.reports.length, 1);
      assert.deepEqual(calendar.gaps, recent.gaps);
    },
  );
  await t.test(
    "内容更新独立于冻结日志，追问固定旧版，来源切换全部失效",
    async () => {
      const base = releases[2],
        revision = randomUUID(),
        update = randomUUID();
      await db.query(
        "INSERT INTO jobs(id,kind,status,input) VALUES($1,'report','succeeded','{}')",
        [update],
      );
      await db.query(
        `INSERT INTO okr_week_updates(job_id,source_key,week_version_id,base_report_id,admin_id,preview_hash,config_id,snapshot_id,record_ids)
     SELECT $1,source_key,$2,$3,$4,'mock',config_id,$5,'{}' FROM sync_schedule WHERE purpose='friday'`,
        [
          update,
          base.weekVersionId,
          base.reportId,
          admin.accountId,
          snapshotId,
        ],
      );
      await db.query(
        `INSERT INTO reports(id,snapshot_id,week_version_id,data)
     SELECT $1,snapshot_id,week_version_id,jsonb_set(jsonb_set(data,'{entries}','[]'),'{run,contentSnapshotId}',to_jsonb($2::text)) FROM reports WHERE id=$3`,
        [revision, snapshotId, base.reportId],
      );
      await db.query(
        `INSERT INTO publications(id,report_id,admin_id,reviewer_id,created_at,reviewed_at,week_version_id,publication_order,preview_hash)
     VALUES(gen_random_uuid(),$1,$2,$2,$3,$3,$4,4,'mock')`,
        [revision, admin.accountId, now, base.weekVersionId],
      );
      const revised = (await weeks(admin, "published", now)).reports[1];
      assert.equal(revised.week.reportId, revision);
      assert.equal(revised.contentSnapshotId, snapshotId);
      assert.deepEqual(revised.entries, []);
      assert.equal(revised.week.stats?.filled, 3);
      assert.equal(revised.frozen?.logs.length, 3);
      const pinned = await weeks(admin, [base], now);
      assert.equal(pinned.reports[0].week.hasUpdate, true);
      assert.equal(pinned.reports[0].entries.length, 3);
      assert.equal(await verify(admin, [published[1]], now), true);
      await db.query(
        "UPDATE sync_schedule SET source_key=$1 WHERE purpose='friday'",
        ["feishu:" + "b".repeat(64)],
      );
      for (const ref of [published[1], graph[0].source, row.source])
        assert.equal(await verify(admin, [ref], now), false);
      assert.deepEqual(await progress(admin, now), []);
    },
  );
  await t.test(
    "换规则后的过渡期与相邻发布不可比，空白日志只参与冻结计数",
    async () => {
      const key = job.sourceKey,
        id = randomUUID(),
        cutoffDate = "2026-12-27",
        end = cutoffDate + "T07:00:00+08:00";
      await db.query(
        "UPDATE sync_schedule SET source_key=$1 WHERE purpose='friday'",
        [key],
      );
      await db.query(
        `INSERT INTO okr_week_rules(source_key,rule_version,rule_number,weekday,cutoff_time,statuses,boundary_version,coverage_version,effective_at,first_cutoff)
      VALUES($1,'weekly:agent2',2,0,'07:00','["进行中"]','shanghai-week-v1','log-created-v1',$2,$3)`,
        [key, start, end],
      );
      const raw = weeklySnapshot(1).raw;
      const at = Date.parse(end) - 1;
      const input = normalize(
        weeklySource,
        {
          ...raw,
          logs: [
            {
              record_id: "blank",
              created_time: at,
              fields: { date: at, krIds: ["A"], body: " " },
            },
          ],
        } as Parameters<typeof normalize>[1],
        {},
      );
      input.sourceKey = key;
      input.graph.snapshot.readStartedAt = end;
      input.extractedAt = input.graph.snapshot.extractedAt = new Date(
        at + 60000,
      ).toISOString();
      const week = await db.transaction(async (tx) => {
        await writeSnapshot(tx, id, input);
        return archivePeriod(
          tx,
          { snapshotId: id, sourceKey: key, cutoffDate },
          now,
        );
      });
      assert.equal(week.status, "complete");
      const report = randomUUID();
      const data = {
        run: { start, end, weekVersionId: week.id, statuses: ["进行中"] },
        focus: [],
        entries: [
          {
            node: input.graph.nodes.A,
            analysis: { krId: "A", signals: {}, summary: "无依据" },
          },
        ],
        missing: week.missing.map((k) => input.graph.nodes[k]),
      };
      await db.query(
        "INSERT INTO reports(id,snapshot_id,week_version_id,data) VALUES($1,$2,$3,$4)",
        [report, id, week.id, data],
      );
      await db.query(
        `INSERT INTO publications(id,report_id,admin_id,reviewer_id,created_at,reviewed_at,week_version_id,publication_order,preview_hash)
     VALUES(gen_random_uuid(),$1,$2,$2,$3,$3,$4,5,'mock')`,
        [report, admin.accountId, now, week.id],
      );
      const after = await weeks(first, "published", now);
      assert.equal(after.comparable, false);
      assert.equal(after.reports[1].week.transition, true);
      assert.equal(after.reports[1].week.stats?.filled, 1);
      assert.equal(after.reports[1].entries[0].logs[0].body.trim(), "");
    },
  );
});
