import { safeBusinessText } from "./chat-input";
import { beijing } from "./chat-period";
import type { BusinessClient } from "./query-db";

type Pair = {
  person_id: string | null;
  kr_id: string | null;
  sample: string;
  business_ms: string;
  entries: number;
  total: number;
  people: number;
  gaps: number;
};

// Group before limiting. Keep unverifiable identities separate by log, and
// retain a representative record for each displayed pair. No body leaves SQL.
export async function submissionLines(
  db: BusinessClient,
  eligible: string,
  params: (string | number | null)[],
  nodes: Map<string, { title: string; owner: string }>,
  krIds: string[] | null,
  author: string | undefined,
  limit: number,
) {
  const { rows: people } = await db.query<{ record_id: string; name: string }>(
    "SELECT record_id,name FROM query_api.shared_people WHERE snapshot_id=$1 ORDER BY record_id",
    [params[0]],
  );
  const byName = new Map<string, string[]>();
  const names = new Map<string, string>();
  for (const { name, record_id } of people) {
    const group = byName.get(name) ?? [];
    group.push(record_id);
    byName.set(name, group);
    names.set(record_id, name);
  }
  const selected = author ? people.filter((p) => p.name.trim() === author) : [];
  if (author && selected.length !== 1) return;

  const { rows } = await db.query<Pair>(
    `
    WITH pairs AS (
      SELECT person_id,kr_id,count(DISTINCT l.record_id)::int AS entries,
        (array_agg(l.record_id ORDER BY business_ms DESC,l.position))[1] AS sample,
        max(business_ms) AS business_ms
      FROM query_api.shared_logs l
      LEFT JOIN LATERAL unnest(l.authors) a(person_id) ON true
      LEFT JOIN LATERAL unnest(l.kr_ids) k(kr_id) ON true
      WHERE ${eligible}
        AND ($4::text[] IS NULL OR kr_id=ANY($4))
        AND ($5::text IS NULL OR person_id=$5)
      GROUP BY person_id,kr_id,CASE WHEN person_id IS NULL THEN l.record_id END
    )
    SELECT pairs.*,totals.* FROM pairs CROSS JOIN (
      SELECT count(*)::int AS total,count(DISTINCT person_id)::int AS people,
        count(*) FILTER(WHERE person_id IS NULL OR kr_id IS NULL)::int AS gaps FROM pairs
    ) totals ORDER BY person_id,kr_id,sample LIMIT $6`,
    [...params, krIds, selected[0]?.record_id ?? null, limit],
  );
  const records: string[] = [];
  if (!rows.length) {
    // A missing key cannot disprove membership in a filtered result. Only
    // ask whether such evidence exists, without exposing unrelated records.
    if (author || krIds) {
      const keys = author ? "authors" : "kr_ids";
      const { rows: missing } = await db.query(
        `SELECT 1 FROM query_api.shared_logs WHERE ${eligible}
         AND (cardinality(${keys})=0 OR array_position(${keys},NULL) IS NOT NULL) LIMIT 1`,
        params,
      );
      if (missing.length)
        return {
          lines: [
            "本周已核实匹配 0 条。另有记录缺少" +
              (author ? "提交人身份" : "KR 关联") +
              "，无法判定是否符合筛选条件。",
          ],
          records,
        };
    }
    return {
      lines: ["当前查询范围内没有本周有效的进度日志（0 条）。"],
      records,
    };
  }
  const { total, people: count, gaps } = rows[0];
  const lines = [
    (count ? "已核实 " + count + " 位实际提交人。" : "提交人身份无法核实。") +
      "同一人同一 KR 合并展示，共 " +
      total +
      " 项" +
      (total > limit ? "，展示前 " + limit + " 项" : "") +
      "。",
  ];
  if (gaps)
    lines.push(
      "其中 " + gaps + " 项缺少可核实的提交人或 KR 关联，未推断缺失信息。",
    );
  const labelFor = (id: string) => {
    const name = names.get(id);
    const same = byName.get(name ?? "") ?? [];
    return (
      (name || "姓名未记录") +
      (same.length > 1 ? "（同名 " + (same.indexOf(id) + 1) + "）" : "")
    );
  };
  const { rows: responsible } = await db.query<{
    record_id: string;
    owner_ids: string[];
  }>(
    "SELECT record_id,owner_ids FROM query_api.people WHERE snapshot_id=$1 AND record_id=ANY($2::text[])",
    [params[0], rows.map((r) => r.kr_id).filter(Boolean)],
  );
  const owners = new Map(responsible.map((r) => [r.record_id, r.owner_ids]));
  let last: string | undefined;
  for (const row of rows) {
    const label = row.person_id ? labelFor(row.person_id) : "身份未核实";
    if (!row.person_id || row.person_id !== last)
      lines.push(safeBusinessText("实际提交人 · " + label));
    last = row.person_id ?? undefined;
    const kr = row.kr_id ? nodes.get(row.kr_id) : undefined;
    const ids = owners.get(row.kr_id ?? "") ?? [];
    const owner =
      ids.length && ids.map((id) => names.get(id)).join("；") === kr?.owner
        ? ids.map(labelFor).join("；")
        : kr?.owner;
    const item = kr
      ? "KR · " + kr.title + " ｜ KR 负责人 · " + (owner || "未注明")
      : "未关联可核实的 KR，负责人未知";
    lines.push(safeBusinessText("  • " + item));
    records.push(
      safeBusinessText(
        [
          label,
          item,
          row.entries + " 条日志",
          "示例 " + row.sample,
          "业务时间 " +
            beijing(new Date(Number(row.business_ms)).toISOString()),
        ].join(" · "),
      ),
    );
  }
  return { lines, records };
}
