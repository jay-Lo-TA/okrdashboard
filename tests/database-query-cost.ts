import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { PoolClient } from "pg";
import { normalize, sourceKey, type RecordRow } from "../lib/feishu";
import { calculateCoverage } from "../lib/okr-coverage";
import { writeSnapshot } from "../lib/okr-snapshot";
import { archiveWeek } from "../lib/okr-week";
import { statistics } from "../lib/reports";
import type { Snapshot } from "../lib/types";
import { queryWeekDetails, queryWeeks } from "../lib/week-query";
import { weeklySnapshot, weeklySource } from "./database-fixtures";

const day = 86400000;
const now = new Date("2027-01-01T09:00:00+08:00");
const date = (n: number) =>
  new Date(Date.UTC(2027, 0, 1) - n * day).toISOString().slice(0, 10);
type Read = Parameters<typeof queryWeeks>[0];

// Measure application reads separately from EXPLAIN and JSON byte counting.
export async function compareReads(t: TestContext, c: PoolClient) {
  const source = structuredClone(weeklySource);
  source.tables.logs.fields.filledAt = {
    id: "filledAt",
    type: 5,
    verifiedFirstFill: true,
  };
  const key = sourceKey(source, "cost"),
    admin = randomUUID(),
    config = randomUUID();
  await c.query(
    "INSERT INTO admins(id,username,role,password_hash) VALUES($1,'模拟','admin','unused')",
    [admin],
  );
  await c.query(
    "INSERT INTO configurations(id,kind,name,version,data) VALUES($1,'source','模拟',1,'{}')",
    [config],
  );
  await c.query(
    "INSERT INTO sync_schedule(purpose,source_key,config_id) VALUES ('friday',$1,$2)",
    [key, config],
  );
  const snapshots: string[] = [];
  const raw = weeklySnapshot(1).raw as Record<string, RecordRow[]>;
  const copies = Array.from({ length: 40 }, (_, i) => "-" + i);
  const keyResults = raw.keyResults.flatMap((kr) =>
    copies.map((s) => ({ ...kr, record_id: kr.record_id + s })),
  );
  for (let i = 0; i < 52; i++) {
    const shift = (3 - i) * 7 * day;
    const logs = raw.logs.flatMap((l) =>
      copies.map((s) => {
        const time = Number(l.fields.date) + shift;
        return {
          record_id: l.record_id + s + "-" + i,
          fields: {
            ...l.fields,
            date: time,
            filledAt: time,
            krIds: (l.fields.krIds as string[]).map((id) => id + s),
          },
        };
      }),
    );
    const input = normalize(source, { ...raw, keyResults, logs }, {});
    const cutoffDate = date(i * 7);
    input.sourceKey = key;
    input.graph.snapshot.readStartedAt = cutoffDate + "T07:00:00+08:00";
    input.graph.snapshot.extractedAt = input.extractedAt =
      cutoffDate + "T07:05:00+08:00";
    const snapshotId = randomUUID();
    snapshots.push(snapshotId);
    await writeSnapshot(c, snapshotId, input, config);
    const week = await archiveWeek(
      c,
      { sourceKey: key, snapshotId, cutoffDate },
      now,
    );
    assert.deepEqual(week.stats, {
      total: 120,
      filled: 80,
      missing: 40,
      logCount: 120,
      rate: 66.7,
    });
    await c.query(
      "INSERT INTO reports(id,snapshot_id,week_version_id,data) VALUES($1,$2,$3,'{}')",
      [randomUUID(), snapshotId, week.id],
    );
    await c.query(
      `INSERT INTO publications(id,report_id,admin_id,reviewer_id,created_at,reviewed_at,week_version_id,publication_order,preview_hash)
    SELECT $1,id,$2,$2,$3,$3,$4,$5,'mock' FROM reports WHERE week_version_id=$4`,
      [randomUUID(), admin, cutoffDate + "T08:00:00+08:00", week.id, i + 1],
    );
    const count = snapshots.length;
    if (count !== 12 && count !== 52) continue;
    await c.query(
      "ANALYZE snapshots,okr_snapshots,okr_logs,okr_nodes,okr_node_people,okr_log_krs,okr_week_versions,okr_week_krs,okr_week_hits,okr_week_logs,publications,reports,sync_schedule",
    );
    async function measure<T>(
      name: string,
      queries: number,
      read: (db: Read) => Promise<T>,
    ) {
      const calls = new Map<string, unknown[] | undefined>();
      let bytes = 0,
        issued = 0;
      const db: Read = {
        async query(sql, params) {
          calls.set(sql, params);
          const result = await c.query(sql, params);
          ++issued;
          bytes += Buffer.byteLength(JSON.stringify(result.rows));
          return result;
        },
      };
      const result = await read(db);
      assert.equal(issued, queries);
      const elapsed = [];
      for (let round = 0; round < 7; round++) {
        const begin = performance.now();
        const repeat = await read(c);
        elapsed.push(performance.now() - begin);
        assert.deepEqual(repeat, result);
      }
      const plans = [];
      for (const [sql, params] of calls) {
        const plan = (
          await c.query("EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) " + sql, params)
        ).rows[0]["QUERY PLAN"][0];
        const text = JSON.stringify(plan);
        if (name !== "legacy")
          assert.doesNotMatch(text, /"Relation Name":"snapshots"/);
        if (name === "trend")
          assert.doesNotMatch(
            text,
            /"Relation Name":"(?:okr_logs|okr_week_krs|okr_week_hits)"/,
          );
        const names = (key: string) => [
          ...new Set(
            Array.from(
              text.matchAll(new RegExp('"' + key + '":"([^"]+)"', "g")),
              (m) => m[1],
            ),
          ),
        ];
        plans.push({
          ms: plan["Execution Time"],
          blocks: plan.Plan["Shared Hit Blocks"],
          nodes: names("Node Type"),
          relations: names("Relation Name"),
        });
      }
      t.diagnostic(
        JSON.stringify({
          count,
          name,
          issued,
          medianMs: +elapsed.sort((a, b) => a - b)[3].toFixed(2),
          rowBytes: bytes,
          jsonBytes: Buffer.byteLength(JSON.stringify(result)),
          plans,
        }),
      );
      return result;
    }
    const trend = await measure("trend", 1, (db) =>
      queryWeeks(db, { count }, now),
    );
    assert.equal(trend.weeks.length, count);
    assert.ok(trend.weeks.every((w) => w.stats?.rate === 66.7));
    const selected = trend.weeks.at(-1)!;
    assert.equal(selected.status, "published");
    const { reportId, weekVersionId } = selected;
    const page = await measure("logs", 1, (db) =>
      queryWeekDetails(
        db,
        {
          reportId,
          weekVersionId,
          cutoffDate: date(0),
          kind: "logs",
          limit: 20,
        },
        now,
      ),
    );
    assert.equal(page?.total, 120);
    assert.equal(page?.items.length, 20);
    const byDate = async (db: Read, legacy: boolean) => {
      const stats = [];
      for (const [j, id] of snapshots.entries()) {
        const range = {
          start: date(j * 7 + 6),
          end: date(j * 7),
          statuses: ["进行中"],
        };
        if (legacy) {
          const [row] = (
            await db.query("SELECT data FROM snapshots WHERE id=$1", [id])
          ).rows as { data: Snapshot }[];
          stats.push(statistics(row.data, range).stats);
        } else {
          const result = await calculateCoverage(db, {
            sourceKey: key,
            dueSnapshotId: id,
            logSnapshotId: id,
            period: { kind: "dates", start: range.start, end: range.end },
            statuses: range.statuses,
          });
          assert.equal(result.status, "complete");
          stats.push(result.stats);
        }
      }
      return stats;
    };
    const old = await measure("legacy", count, (db) => byDate(db, true));
    const current = await measure("dates", 3 * count, (db) =>
      byDate(db, false),
    );
    assert.deepEqual(current, old);
    assert.ok(current.every((s) => s.filled === 120 && s.rate === 100));
  }
}
