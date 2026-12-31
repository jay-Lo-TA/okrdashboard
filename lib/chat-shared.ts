import type { PoolClient } from "pg";
import { mixed } from "./chat-access";
import { agentRoute } from "./agent-runtime";
import {
  authorCountPeriod,
  submissionIntent,
  managementRequest,
  businessQuestion,
  drafting,
  krOverview,
  weeklyFollow,
} from "./chat-intent";
import { beijing } from "./chat-period";
import { chatActor } from "./chat-policy";
import { safeBusinessText } from "./chat-input";
import type { ChatSource, WeekContext } from "./conversations";
import { query, transaction } from "./db";
import { businessQueries, type BusinessClient } from "./query-db";
import { digest } from "./security";
import { currentSharedSource } from "./shared-source";
import { answerCalendarWeeks, answerKrOverview } from "./chat-weekly";
import { submissionLines } from "./chat-submitters";
import { memberCalendar } from "./week-history";

type Grant = NonNullable<Awaited<ReturnType<typeof currentSharedSource>>>;
type View =
  | "submitters"
  | "objectives"
  | "graph"
  | "people"
  | "logs"
  | "summary"
  | "authors"
  | "rate";
export type SharedPlan = {
  versionId: string;
  at: string;
  view: View;
  filter: string;
  field?: "dept" | "owner" | "author" | "node" | "kr" | "objective";
  weekly: boolean;
  previousId?: string;
  unclear?: boolean;
  unsynced?: boolean;
  attachments?: boolean;
  krList?: boolean;
  both?: boolean;
};
export type SharedSource = SharedPlan & {
  type: "shared";
  title: string;
  target: { type: "summary" };
  checksum: string;
  syncedAt: string;
};
type Database = Pick<PoolClient, "query">;
const stamp = (g: Grant) =>
  digest(JSON.stringify([g.configId, g.sourceKey, g.snapshotId, g.revision]));
const compact = (s: string) => s.normalize("NFKC").replace(/\s/g, "");
export function sharedCategories(view: View): typeof mixed {
  if (view === "rate") return ["statistics"];
  if (view === "authors") return ["people", "statistics", "logs"];
  return mixed;
}

async function sourceState(db: Database) {
  const {
    rows: [state],
  } = await db.query(
    "SELECT shared_source IS NOT NULL AS enabled,snapshot_id IS NULL AS unsynced FROM app_state WHERE id=1",
  );
  return {
    enabled: state?.enabled,
    unsynced: state?.unsynced,
    grant: state?.enabled ? await currentSharedSource(db) : null,
  };
}

// Only direct reads of synchronized records use this path. Keep published
// reports, calendar comparisons and risk analysis on their own routes.
export async function planShared(
  db: Database,
  accountId: string,
  conversationId: string,
  question: string,
): Promise<SharedPlan | undefined> {
  if (managementRequest(question)) return;
  const submission = submissionIntent(question);
  if (submission && !submission.request.unclear) {
    const { grant, unsynced } = await sourceState(db);
    return {
      ...submission.plan,
      at: new Date().toISOString(),
      versionId: grant ? stamp(grant) : "",
      unsynced,
    };
  }
  const q = compact(question).replace(/[?!。]+$/, "");
  if (
    /^(?:那|请问|请|这个|这条)*(?:它|该KR|此KR|这个KR|这条KR)(?:的)?(?:支撑|关联|对应|属于|上级|父目标)/i.test(
      q,
    )
  )
    return;
  const both =
    /(?:[本这]周(?:和|与|及|、)上周|上周(?:和|与|及|、)[本这]周)/.test(q) &&
    /日志|填报率|填写率|进展/.test(q);
  const direct = q
    .replace(both ? /上周/ : /^$/, "")
    .replace(/(?:尚未|未|还没|没有)(?:正式)?发布/g, "");
  if (
    agentRoute(
      { kind: "home", accountId, conversationId },
      submission ? question : direct,
    ).mode === "risk" ||
    drafting(q) ||
    /风险|预警|阻塞|延期|草稿|管理|^同步|编辑|更新|修改|删除|撤回|新增|创建|启用|停用|写入|发送|帮我写|^(?:请|帮我)?发布/.test(
      direct,
    ) ||
    (!/共享来源|共享数据源/.test(q) &&
      /已发布|已公开|周报|上周|上期|上一|上个|最近|过去|自然周|上星期|上统计周|趋势|环比|比较|对比|历史|发布/.test(
        direct,
      ))
  )
    return;
  let currentFollow: View | undefined;
  let priorVersion: string | undefined;
  const follow =
    /^(?:那|再看|继续|展开|查看|看|给我|它的|这些|对应的|刚才的)*(?:原文|正文|明细|详情|附件|链接|具体内容|日志|进度日志|进展|继续|负责人|提交人|来源|呢)(?:呢)?$/.test(
      q,
    ) || weeklyFollow(q);
  if (follow) {
    const {
      rows: [row],
    } = await db.query<{
      id: string;
      source: ChatSource;
      week: WeekContext | null;
    }>(
      `SELECT id,sources->0 AS source,week_context AS week FROM chat_messages WHERE account_id=$1 AND conversation_id=$2
      AND role='assistant' AND status='completed' ORDER BY position DESC LIMIT 1`,
      [accountId, conversationId],
    );
    const last = row?.source;
    const week = row?.week;
    if (
      last?.type === "week" &&
      week &&
      weeklyFollow(q) &&
      /[本这]/.test(q) &&
      !week.owner &&
      !week.ownerName &&
      week.dept === undefined &&
      !week.krId &&
      !week.ownerChoices
    ) {
      priorVersion = week.sharedVersion;
      if (week.submissionList) currentFollow = "submitters";
      else if (week.authorCount) currentFollow = "authors";
      else if (week.view === "logs")
        currentFollow = week.details?.includes("analysis") ? "summary" : "logs";
      else if (week.view === "trend") currentFollow = "rate";
    }
    if (last?.type === "shared") {
      const { versionId, filter, field, at, weekly } = last;
      const keepList =
        last.view === "submitters" &&
        !/原文|正文|附件|链接|日志|具体内容/.test(q);
      return {
        versionId,
        previousId: row.id,
        attachments: /附件|链接/.test(q),
        filter,
        field,
        at,
        weekly: weekly || weeklyFollow(q),
        view: keepList
          ? "submitters"
          : weeklyFollow(q)
            ? last.view === "graph"
              ? "summary"
              : last.view
            : /负责人/.test(q)
              ? ("graph" as const)
              : ("logs" as const),
      };
    }
  }
  const overview = krOverview(q);
  const authors = authorCountPeriod(q);
  if (overview?.kind === "latest" || authors === "latest") return;
  if (
    !submission &&
    !currentFollow &&
    !businessQuestion(question, false) &&
    !/共享来源|共享数据源|已同步|目标(?:清单|列表|[a-z0-9])|(?:有哪些|列出|全部|所有)(?:目标|成员|人员|日志|附件)|(?:本周|这周|这个星期).*(?:附件|链接|摘要|提交记录)/i.test(
      q,
    )
  )
    return;
  const { enabled, grant, unsynced } = await sourceState(db);
  if (
    !submission &&
    !enabled &&
    !priorVersion &&
    !/共享来源|共享数据源/.test(q)
  )
    return;
  if (submission)
    return {
      ...submission.plan,
      at: new Date().toISOString(),
      versionId: grant ? stamp(grant) : "",
      unsynced,
    };
  const relation = direct
    .replace(/^(?:查询|查查|查看|查一下|查)/, "")
    .match(/^(.+?)支撑(?:了)?哪些目标$/)?.[1];
  const weekly =
    /[本这]一?个?(?:周|星期|统计周|统计期)|本期|填写率|填报率/.test(q);
  let view: View = "graph";
  if (currentFollow) view = currentFollow;
  else if (authors) view = "authors";
  else if (/填(?:写|报)率|填报统计/.test(q)) view = "rate";
  else if (/人员|成员|员工/.test(q) && !/日志|KR|目标/i.test(q))
    view = "people";
  else if (/摘要|总结|汇总/.test(q)) view = "summary";
  else if (/日志|原文|正文|附件|链接|提交记录|填报记录/.test(q)) view = "logs";
  else if (/进展|完成情况/.test(q) || (weekly && /进度/.test(q)))
    view = "summary";
  else if (/有哪些目标|目标列表|目标清单|所有目标|全部目标/.test(q))
    view = "objectives";
  // Do not discard unknown qualifiers. A remaining name must resolve
  // unambiguously in this snapshot, never in the previous report.
  const filter =
    currentFollow || authors || (overview && !overview.filter)
      ? ""
      : (relation ??
        (overview?.filter ?? direct)
          .replace(
            /^(?:请问|请|给我|帮我|麻烦|快查|快速查询|查一下|查查|查看|查询|查|看看|看下|展示|列出|显示|列一下|统计|总结|汇总|说说|那|只看|仅看|看)+/,
            "",
          )
          .replace(
            /(?:[本这]一?个?(?:周|星期|统计周|统计期)|本期|当前|目前|已同步|共享数据源|共享来源|共享|全员|所有|全部|整体|团队|公司)/g,
            "",
          )
          .replace(
            /(?:已?(?:填写|提交|填报)(?:了|过)?(?=的?(?:进度)?日志)|(?:中|里|其中)的(?=附件|链接)|之间的关系|有哪些|有哪几条|多少条|都有哪些|是哪几条|多少|几条|是谁|谁负责|是什么|具体内容|哪些|如何|怎么样|情况|清单|列表|概览|汇总|统计|填报统计|填报率|填写率|关键结果|OKR|KRs?|进度日志|周日志|日志|进展|进度|完成情况|摘要|分析|明细|详情|原文|正文|附件|链接|内容|关联|关系图|关系|支撑|对应|人员|成员|员工|名单|提交记录|填报记录|提交人|填报人|协助人|负责人|负责|的|下|有|吗|呢|以及|和|及|、|,|:)/gi,
            "",
          )
          .replace(/部门$/, "")
          .replace(view === "objectives" ? /^目标$/ : /^$/, ""));
  let field: SharedPlan["field"];
  if (filter || /只看|仅看|筛选|指定|(?:负责人|部门)[:为是]/.test(q)) {
    if (q.includes("部门")) field = "dept";
    else if (
      /负责/.test(q) &&
      !/(?:谁负责|负责人是谁|的负责人(?:呢)?$)/.test(q)
    )
      field = "owner";
    else if (/提交人|填报人/.test(q)) field = "author";
    else if (!filter || /目标|KR|关键结果/i.test(q)) field = "node";
  }
  return {
    versionId: priorVersion ?? (grant ? stamp(grant) : ""),
    view,
    filter,
    field,
    weekly,
    both,
    krList: overview?.kind === "list",
    attachments: /附件|链接/.test(q),
    at: new Date().toISOString(),
  };
}

export async function matchingGrant(db: Database, plan: SharedPlan) {
  const grant = await currentSharedSource(db);
  return grant && stamp(grant) === plan.versionId ? grant : null;
}

type NodeRow = {
  record_id: string;
  kind: string;
  title: string;
  status: string;
  progress: string;
  owner: string;
  dept: string;
  assistants: string;
  description: string;
  measure: string;
  data_source: string;
  parents: string[];
  children: string[];
};
type LogRow = {
  record_id: string;
  author: string;
  body: string;
  business_ms: string | null;
  reported_progress: number | null;
  kr_ids: string[];
  links: string[];
  verified: boolean;
  total: number;
};
const limit = 10;
const shown = (n: number) => (n > limit ? "，展示前 " + limit + " 条" : "");
async function render(db: BusinessClient, grant: Grant, plan: SharedPlan) {
  const {
    rows: [snapshot],
  } = await db.query(
    "SELECT observed_at,log_count,node_count,people_count FROM query_api.shared_snapshot WHERE snapshot_id=$1 AND source_key=$2 AND share_revision=$3",
    [grant.snapshotId, grant.sourceKey, grant.revision],
  );
  if (!snapshot) return;
  const syncedAt = snapshot.observed_at.toISOString();
  const records: string[] = [];
  const lines = ["仅含当前共享来源 · 北京时间同步于 " + beijing(syncedAt)];
  const { view, filter, field } = plan;
  const calendar = plan.weekly ? await memberCalendar(db) : null;
  const at = new Date(plan.at);
  const period = calendar?.at(at);
  if (plan.weekly) {
    if (
      !period ||
      period.sourceKey !== grant.sourceKey ||
      Date.parse(syncedAt) < Date.parse(period.start)
    )
      return;
    lines.push(
      beijing(period.start) +
        "（含）至 " +
        beijing(period.end) +
        "（不含） · 统计周 v" +
        period.ruleNumber +
        "，本周尚未截止，未发布，仅截至最近同步。",
    );
  } else if (view === "logs" || view === "summary")
    lines.push("按同步记录查询，包含未发布日志。");
  const params = [
    grant.snapshotId,
    period ? Date.parse(period.start) : null,
    period ? Date.parse(period.end) : null,
  ];
  const range = String.raw`snapshot_id=$1 AND ($2::bigint IS NULL OR business_ms >= $2 AND business_ms < $3::bigint)`;
  const eligible =
    range +
    String.raw` AND btrim(body,U&'\0009\000A\000B\000C\000D \00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')<>''`;
  const complete = (
    await db.query(
      `SELECT (SELECT count(*) FROM query_api.shared_logs WHERE snapshot_id=$1)=$2 AS logs,
    (SELECT count(*) FROM query_api.shared_nodes WHERE snapshot_id=$1)=$3 AS nodes,
    (SELECT count(*) FROM query_api.shared_people WHERE snapshot_id=$1)=$4 AS people`,
      [
        grant.snapshotId,
        snapshot.log_count,
        snapshot.node_count,
        snapshot.people_count,
      ],
    )
  ).rows[0];
  if (
    !complete.people ||
    !complete.nodes ||
    (!complete.logs &&
      view !== "graph" &&
      view !== "objectives" &&
      view !== "people")
  )
    return;
  const clarify = { clarify: true as const };
  if (plan.unclear) return clarify;
  if (
    view !== "submitters" &&
    /上周|上期|上个星期|周报|已发布|历史/.test(filter)
  )
    return;
  if (filter === "目标" || (filter === "" && field)) return clarify;
  const match = (s: string) =>
    s
      .split("；")
      .some((x) =>
        view === "submitters" ? x.trim() === filter : compact(x) === filter,
      );
  if (view === "authors" || view === "rate") {
    if (filter || !period) return clarify;
    if (view === "authors") {
      const {
        rows: [counts],
      } = await db.query(
        `SELECT count(DISTINCT a.id)::int AS people,
        bool_or(a.id IS NULL) AS unknown FROM query_api.shared_logs l
        LEFT JOIN LATERAL unnest(l.authors) a(id) ON true WHERE ${eligible}`,
        params,
      );
      if (!counts.people && counts.unknown) return;
      lines.push(
        "已核实 " +
          counts.people +
          " 人填写了进度日志，同一填报人只计一次。" +
          (counts.unknown ? "部分填报人身份无法核实，未计入人数。" : ""),
      );
    } else {
      const {
        rows: [counts],
      } = await db.query(
        `SELECT count(*)::int AS total,count(*) FILTER(WHERE EXISTS(
        SELECT FROM query_api.shared_logs l WHERE ${eligible} AND n.record_id=ANY(l.kr_ids)))::int AS filled
        FROM query_api.shared_nodes n WHERE n.snapshot_id=$1 AND n.kind='k' AND ($4::text[] IS NULL OR n.status=ANY($4))`,
        [...params, period.statuses === "all" ? null : period.statuses],
      );
      lines.push(
        "按业务日期及同步时 KR 状态计算，应填 " +
          counts.total +
          "，已填 " +
          counts.filled +
          "，填写率" +
          (counts.total
            ? Math.round((counts.filled / counts.total) * 1000) / 10 + "%"
            : "暂无分母") +
          "。",
      );
    }
  } else if (view === "people") {
    const { rows } = await db.query(
      "SELECT name,dept FROM query_api.shared_people WHERE snapshot_id=$1 ORDER BY record_id",
      [grant.snapshotId],
    );
    const people = rows.filter(
      (r) => !filter || match(r.name) || match(r.dept),
    );
    if (filter && !people.length) return clarify;
    lines.push(
      "已同步人员 " + people.length + " 人" + shown(people.length),
      ...people
        .slice(0, limit)
        .map((p) =>
          safeBusinessText(
            [p.name || "姓名未知", p.dept].filter(Boolean).join(" · "),
          ),
        ),
    );
  } else {
    const listing = view === "submitters";
    const { rows: nodes } = await db.query<NodeRow>(
      `SELECT ${listing ? "n.record_id,n.title,n.kind,n.owner" + (field === "dept" ? ",n.dept" : "") : "n.*"}
      ${
        !listing || field === "objective"
          ? `,
      ARRAY(SELECT parent_id FROM query_api.edges WHERE snapshot_id=n.snapshot_id AND child_id=n.record_id ORDER BY parent_id) AS parents`
          : ""
      }
      ${
        !listing
          ? `,
      ARRAY(SELECT child_id FROM query_api.edges WHERE snapshot_id=n.snapshot_id AND parent_id=n.record_id ORDER BY child_id) AS children`
          : ""
      }
      FROM query_api.shared_nodes n WHERE n.snapshot_id=$1 ORDER BY n.position`,
      [grant.snapshotId],
    );
    const byId = new Map(nodes.map((n) => [n.record_id, n]));
    const names = (ids: string[]) =>
      ids.map((id) => byId.get(id)?.title || "关联未核实").join("、");
    const named =
      field === "kr" || field === "objective"
        ? nodes.filter(
            (n) =>
              n.kind === (field === "kr" ? "k" : "o") &&
              (n.title.trim() === filter ||
                compact(n.title) === filter ||
                n.record_id === filter ||
                (field === "objective" &&
                  (n.title.replace(/^目标\s*/, "") === filter ||
                    compact(n.title) === "目标" + filter))),
          )
        : !field || field === "node"
          ? nodes.filter((n) => match(n.title) || n.record_id === filter)
          : [];
    if ((field === "kr" || field === "objective") && named.length !== 1)
      return clarify;
    if (filter && (!field || field === "owner")) {
      const {
        rows: [owners],
      } = await db.query(
        "SELECT count(DISTINCT person_id) AS count FROM query_api.okr_node_people WHERE snapshot_id=$1 AND display_name=$2",
        [grant.snapshotId, filter],
      );
      if (+owners.count > 1) return clarify;
    }
    if (named.length > 1) return clarify;
    const scoped = nodes.filter(
      (n) =>
        !filter ||
        (named.length
          ? n === named[0] ||
            (named[0].kind === "o" && n.parents.includes(named[0].record_id))
          : ((!field || field === "dept") && match(n.dept)) ||
            ((!field || field === "owner") && match(n.owner))),
    );
    const ids = new Set(scoped.map((n) => n.record_id));
    if (view === "submitters") {
      if (!period) return;
      if (filter && field !== "author" && !scoped.length) return clarify;
      const result = await submissionLines(
        db,
        eligible,
        params,
        byId,
        filter && field !== "author" ? [...ids] : null,
        field === "author" ? filter : undefined,
        limit,
      );
      if (!result) return clarify;
      lines.push(...result.lines);
      records.push(...result.records);
    } else if (view === "graph" || view === "objectives") {
      if (filter && !scoped.length) return clarify;
      const list = scoped.filter((n) =>
        view === "objectives"
          ? n.kind === "o"
          : n.kind === "k" || (!plan.krList && filter && named.includes(n)),
      );
      lines.push(
        "同步关系图 · 共 " + list.length + " 项" + shown(list.length),
        ...list
          .slice(0, limit)
          .map((n) =>
            safeBusinessText(
              [
                n.title,
                n.status,
                n.progress,
                n.owner && "负责人 " + n.owner,
                n.dept,
                n.assistants && "协助人 " + n.assistants,
                n.parents.length ? "支撑 " + names(n.parents) : "",
                n.children.length ? "下级 " + names(n.children) : "",
                n.measure,
                n.description,
                n.data_source,
              ]
                .filter(Boolean)
                .join(" · "),
            ),
          ),
      );
    } else {
      if (filter && !scoped.length && field && field !== "author")
        return clarify;
      const { rows: logs } = await db.query<LogRow>(
        `SELECT count(*) OVER()::int AS total,record_id,body,business_ms,author,reported_progress,links,kr_ids,
        cardinality(authors)>0 AND array_position(authors,NULL) IS NULL AS verified
        FROM query_api.shared_logs WHERE ${plan.attachments ? range + " AND (cardinality(links)>0 OR body ~* 'https://[a-z0-9.-]+([/?#]|[[:space:]；]|$)')" : eligible}
        AND ($4::text='' OR kr_ids && $5::text[] OR (cardinality($5::text[])=0 AND $4=ANY(string_to_array(author,'；'))))
        ORDER BY business_ms DESC NULLS LAST,position LIMIT $6`,
        [...params, filter, [...ids], limit],
      );
      const total = logs[0]?.total ?? 0;
      if (filter && !scoped.length && !logs.length) return clarify;
      lines.push(
        (plan.attachments
          ? "带附件或链接的记录"
          : view === "summary"
            ? "按日志摘要"
            : "进度日志") +
          " · 共 " +
          total +
          " 条" +
          shown(total),
      );
      for (const l of logs) {
        records.push(
          safeBusinessText(
            "同步日志 " +
              l.record_id +
              " · " +
              (l.kr_ids.join("、") || "无关联") +
              "\n" +
              l.body,
          ),
        );
        const date = l.business_ms
          ? beijing(new Date(Number(l.business_ms)).toISOString())
          : "无业务日期";
        lines.push(
          safeBusinessText(
            [
              date,
              names(l.kr_ids) || "未关联 KR",
              l.verified ? l.author : l.author + "（身份未核实）",
              l.reported_progress === null
                ? ""
                : "自报 " + l.reported_progress + "%",
              view === "summary" && l.body.length > 120
                ? l.body.slice(0, 120) + "…"
                : l.body,
              ...l.links,
            ]
              .filter(Boolean)
              .join(" · "),
          ),
        );
      }
      if (logs.some((l) => l.links.length || /https:\/\//.test(l.body)))
        lines.push("附件和链接按原系统权限访问。");
    }
  }
  const content = lines.join("\n");
  const evidence = [content, "同步快照 " + grant.snapshotId, ...records].join(
    "\n\n",
  );
  return { content, evidence, syncedAt, checksum: digest(evidence) };
}

export async function sameSharedWeek(plan: SharedPlan, source?: ChatSource) {
  const grant = await transaction((c) => matchingGrant(c, plan));
  if (!grant || (source && source.type !== "week")) return false;
  return businessQueries.read(async (db) => {
    if ((await memberCalendar(db))?.sourceKey !== grant.sourceKey) return false;
    if (!source) return true;
    const result = await db.query(
      `SELECT 1 FROM query_api.week_releases r JOIN query_api.okr_week_versions v ON v.id=r.week_version_id AND v.source_key=r.source_key
        JOIN query_api.shared_snapshot s ON s.source_key=r.source_key
        WHERE s.snapshot_id=$1 AND s.share_revision=$2 AND r.report_id=$3 AND v.id=$4`,
      [grant.snapshotId, grant.revision, source.reportId, source.weekVersionId],
    );
    return result.rowCount === 1;
  });
}

async function readShared(plan: SharedPlan) {
  const grant = await transaction((c) => matchingGrant(c, plan));
  const result =
    grant && (await businessQueries.read((db) => render(db, grant, plan)));
  if (!result || "clarify" in result || !plan.both) return result;

  // A current capture cannot establish a previous week's total. Only
  // supplement it with an independently accessible same-source release.
  const now = new Date(plan.at);
  const rate = plan.view === "rate";
  const previous =
    plan.filter || plan.attachments || !(await sameSharedWeek(plan))
      ? null
      : plan.view === "summary"
        ? await answerKrOverview({ kind: "latest" }, now)
        : await answerCalendarWeeks(
            rate ? "上周填写率" : "上周进度日志原文",
            now,
            undefined,
            {},
            { people: !rate, details: !rate },
          );
  const week = previous?.sources[0];
  const valid =
    previous?.kind === "answer" &&
    week?.type === "week" &&
    (await sameSharedWeek(plan, week));
  const note = valid
    ? "上周 · 同源、独立授权的已发布周报\n" + safeBusinessText(previous.content)
    : "未核实同一范围的上周发布证据，仅显示本周。";
  const evidence =
    result.evidence +
    "\n\n" +
    note +
    (valid ? "\n发布版本 " + week.versionId : "");
  return {
    ...result,
    content: result.content + "\n" + note,
    evidence,
    checksum: digest(evidence),
  };
}
export async function sharedAnswer(plan: SharedPlan) {
  const required = sharedCategories(plan.view);
  if (!plan.versionId)
    return {
      kind: "unavailable" as const,
      content: plan.unsynced
        ? "当前尚无已同步且已确认共享的来源，暂时无法核对本周提交记录。"
        : plan.view === "submitters"
          ? "当前未指定可核实的共享来源，暂时无法查看本周未发布的提交记录。可另行查询已发布周报。"
          : "当前没有已核实的共享来源，无法查询共享数据。",
      sources: [],
      required,
    };
  const result = await readShared(plan);
  if (!result)
    return {
      kind: "unavailable" as const,
      content:
        "当前共享来源、同步证据或统计周无法核实，未使用其他来源或不一致的记录，请重新查询。",
      sources: [],
      required,
    };
  if ("clarify" in result)
    return {
      kind: "clarify" as const,
      content: "请核对共享来源中的目标、KR、人员或部门名称。",
      sources: [],
      required,
    };
  const source: SharedSource = {
    ...plan,
    type: "shared",
    target: { type: "summary" },
    title: "共享同步记录",
    checksum: result.checksum,
    syncedAt: result.syncedAt,
  };
  return {
    kind: "answer" as const,
    content: result.content,
    sources: [source],
    required,
  };
}

// One final decision for the entire response, after slower evidence checks.
// History uses the release check's read-only snapshot. Other requests
// keep the publication row locked through their final authorization.
export async function deliveryScope(
  db: Database,
  accountId: string,
  conversationId: string,
  token: string,
  lock = false,
) {
  const {
    rows: [row],
  } = await db.query(
    `SELECT a.chat_policy->'categories' AS categories
      FROM app_state a JOIN sessions s ON s.admin_id=$1 AND s.token_hash=$3 AND s.expires_at>clock_timestamp()
      JOIN admins u ON u.id=s.admin_id AND u.enabled AND NOT u.must_change_password
      JOIN conversations c ON c.account_id=u.id AND c.id=$2 WHERE a.id=1 ${lock ? "FOR SHARE OF a" : ""}`,
    [accountId, conversationId, digest(token)],
  );
  const grant = row && (await currentSharedSource(db));
  return (source: SharedSource) =>
    !!grant &&
    source.versionId === stamp(grant) &&
    sharedCategories(source.view).every((k) => row.categories?.[k] === true);
}

// Replay the server's stored selection against the same immutable version.
// Neither the caller nor the model supplies access rights or record IDs.
async function verifiedSelection(
  accountId: string,
  conversationId: string,
  token: string,
  source: SharedSource,
) {
  const allowed = () =>
    chatActor(accountId, conversationId, token, sharedCategories(source.view));
  if (!(await allowed())) return;
  const result = await readShared(source);
  if (!result || "clarify" in result || result.checksum !== source.checksum)
    return;
  return result;
}

// Only return a match here. The history response rechecks authorization
// for the whole batch after the last evidence read.
export async function verifySharedHistory(
  accountId: string,
  conversationId: string,
  token: string,
  source: SharedSource,
  content: string,
) {
  return (
    (await verifiedSelection(accountId, conversationId, token, source))
      ?.content === content
  );
}

export async function sharedEvidence(
  accountId: string,
  conversationId: string,
  token: string,
  source: SharedSource,
) {
  const result = await verifiedSelection(
    accountId,
    conversationId,
    token,
    source,
  );
  if (!result) return;
  const allowed = await transaction((db) =>
    deliveryScope(db, accountId, conversationId, token, true),
  );
  if (allowed(source)) return result;
}

export async function openSharedEvidence(
  accountId: string,
  token: string,
  answerId: string,
  rules?: string,
) {
  const [row] = await query<{ conversation_id: string; source: SharedSource }>(
    "SELECT conversation_id,sources->0 AS source FROM chat_messages WHERE account_id=$1 AND id=$2 AND role='assistant' AND status='completed' AND sources->0->>'type'='shared' AND ($3::text IS NULL OR reuse_scope->>'rules'=$3)",
    [accountId, answerId, rules ?? null],
  );
  if (row)
    return (
      await sharedEvidence(accountId, row.conversation_id, token, row.source)
    )?.evidence;
}
