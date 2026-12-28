# 已发布周的查询与核对

> 下文记录原周五固定周期与首次有效填写的历史口径。启用统计周后，请以 [V1.1 周查询与来源](weekly-tasks/S09.md)、[成员页](weekly-tasks/S11.md)和[首页问答](weekly-tasks/S12.md)为准。旧版归档明细的筛选、定位和分页约定继续适用。

页面、首页问答和历史引用共用 [lib/week-query.ts](../lib/week-query.ts)。服务端先验证登录，成员和管理员在这里使用同一团队范围。站内 GET 入口由 `requireAccount` 校验会话并设置 `Cache-Control: no-store`。内部调用方也须先鉴权，不能把客户端输入当成身份或交给后台预览接口。

## 时间轴

`GET /api/weeks?count=12&cutoffDate=2026-12-18` 对应 `queryWeeks(db, {count: 12, cutoffDate: "2026-12-18"}, now?)`。只查一期传 `count=1`。两种查询的 `db` 接受 pg 客户端，`now` 是可供测试固定的服务端 Date，浏览器不能传入。

| 字段 | 含义 |
| --- | --- |
| count | 1–52，默认 12。按截止时刻升序返回恰好这些连续区间。 |
| cutoffDate | 最后一期计划截止的北京时间周五，YYYY-MM-DD，年份 0002–9999。省略取最近一个已到 07:00 的周五。显式指定未来周五时保留该位置的缺口。 |
| owner | 可选，使用负责人分组返回的 `person:<人员记录 ID>`、`unknown` 或 `unassigned`。后两者分别表示只有显示名、无人负责。同名按 ID 区分，只有姓名的记录不能推断为某人。 |
| dept | 可选，按当期 KR 的部门名精确匹配。多个部门沿用 D05 的中文分号拆分。传 `dept=` 只看空部门，省略表示不限。和 owner 同传时取交集。 |

返回 `{weeks, largestDrops}`。每个位置含 `cutoffDate, start, end, bounds, status, stats, change`。例如 2026-12-11 对应 `[2026-12-04T07:00:00+08:00, 2026-12-11T07:00:00+08:00)`，`bounds` 固定为 `"[)"`。延迟采集不移动这两个时刻。

- `status="published"` 时另有 `reportId`、`weekVersionId`、`kind`（regular、delayed 或 correction）、`edited`（该报告有人工修订记录）、`readStartedAt`、`observedAt`、`publishedAt`。后三项为实际读源起止和实际发布时间，使用 UTC、保留六位小数。更正沿用原应填快照的采集时间，补证据的日志在明细中另标识。
- `stats={total, filled, missing, logCount, rate}` 依次为应填 KR、已填 KR、未填 KR、去重有效日志和一位小数的填写率百分值。联合负责人、多部门、共享日志在每个筛选范围内重做去重。分母为零时 rate 为 null，显示“无应填”。分母大于零且无人填写时为 0。
- `status="unavailable"` 统一显示“该期暂无可用的已发布数据”。stats 与 change 均为 null，省略所有发布标识、采集和修订信息。不尝试用更早一期、按日报告或当前关系图补齐。
- `change` 单位为百分点。只比较本次查询中相邻、均已发布且分母非零的两期。两期同来源、同规则、同筛选，时间相接且各长 168 小时。先用原始分数相减，最后对绝对值四舍五入至一位并保留方向。首期、缺口、无应填及紧邻它们之后无法比较的位置为 null。按未舍入降幅选出所有并列最大项，`largestDrops` 按顺序列出下降发生的截止日期，没有下降时为空数组。

## 固定某次发布的明细

从已发布位置复制 `cutoffDate, reportId, weekVersionId` 三个必填值。两种 ID 都是 UUID。不要仅按周号或日期重新选版。浏览器可用下列方式查该期未填项。

```js
const { cutoffDate, reportId, weekVersionId } = selectedWeek;
const query = new URLSearchParams({
  cutoffDate, reportId, weekVersionId, kind: "missing", offset: "0", limit: "20"
});
const response = await fetch("/api/weeks/details?" + query);
```

`GET /api/weeks/details` 对应 `queryWeekDetails(db, input, now?)`。返回 `{week, kind, total, offset, limit, items}`。week 是固定版按 owner 和 dept 筛选的已发布周，单期明细不附带跨期变化。total 是下表所选清单在定位条件内、分页前的项数。limit 为 1–100，默认 20。offset 为 0–2147483647，默认 0，超出清单时 items 为空，total 不变。翻页时保留三个固定值、kind 和全部筛选。

| kind | items 与排序 | 额外定位条件 |
| --- | --- | --- |
| all（默认）、filled、missing | 按应填快照中的位置列出全部、已填、未填 KR。每项含 id、title、status、dept、owners、logIds。owners 保留当时的 kind、personId 和 name，未填项的 logIds 为空。 | 可传 krId |
| logs | 逐条列出 recordId、krIds、body、author、date、filledAt、filledAtPrecision、reportedProgress、corrected。按归档位置和日志 ID 排序。date 是可空的业务日期，filledAt 是可信的首次有效填写时间。corrected 标记历次更正补入的证据。共享日志仅列一次，krIds 只含当前范围的命中。 | 可传 krId、logId，合用取交集 |
| owners | 按 owner 键排序。每项含 owner、kind、personId、name、stats。姓名相同时用 personId 提供选择。 | 只接受共用筛选 |
| departments | 按 dept 排序。每项含 dept、stats。空字符串代表空部门。 | 只接受共用筛选 |

各组可使用返回的 owner 或 dept 再查对应清单。一个 KR 可以参与多个分组，分组数量不能直接相加。定位条件 krId、logId 只缩小清单，不改变 week.stats。定位无命中时返回空页，不会查找其他周。

## 权限和输入限制

- [019_week_releases.sql](../migrations/019_week_releases.sql) 保留 D09 的所有合法发布候选及其优先级。`reconciled_weeks` 继续给出每周首选版。查询先限定周五同步绑定的来源、`friday-first-fill-v1`、`["进行中"]` 和区间。没有来源绑定则没有可见周。关闭调度但保留绑定不会抹去历史。
- 计划截止、采集完成和发布事件都必须不晚于请求时点。在这些候选中，原生复核按 publication_order 优先，同周旧导入沿用发布事件和合法即时修订顺序。更正或重发尚不可见时原版仍可见。指定历史版必须同时匹配来源、日期、报告和周版本，并复核发布依据。对账记录本身不授予权限。
- 未登录、登录失效或账号停用返回 401。不存在、跨来源、日期或版本错配、尚未发布、发布依据失效、未来期的固定明细，函数返回 null，HTTP 统一返回 404 和“该期暂无可用的已发布数据”。旧引用失效时不可静默重定向到新版。
- 只接受上列字段。重复键、未知键、不支持的字段组合及非法格式返回 400。HTTP 数字必须是无符号十进制整数，不含空格、小数、指数或多余前导零。可选值省略时使用默认值，只有 dept 允许空串。owner、dept、krId、logId 最多 200 个 UTF-16 单元，不含首尾空白或 NUL，人员 ID 内不含空白。

## 首页提问与历史追问

首页沿用 `POST /api/chat`。以登录账号、会话、当前问题位置之前的最后一条已完成回答确定追问范围。模型在 `phase=plan` 可返回 `{"kind":"weeks","view":"trend"}`，view 还可为 drop、missing、filled、logs 或 boundary。可选的 dept、owner 和 node 从提问原文中提取。周数、截止日期、发布版本和统计值都由服务端确定。明确的周问即使收到旧的 stats 计划或非法模型指令，也不进入模型自由回答阶段。

- “本周”和“上周”的填写率、未填项按所在自然周的周五定位。最近 N 周按上方时间轴，指定日期建议使用完整年份。省略年份时先在上轮范围内查找，其他情况取距提问日期最近的同月同日。查询负责人本周的进展按北京时间自然周，在当前发布的按日报告中筛选日期交集内的日志原文。自然周、旧版近七天和自定义日期的统计须匹配当前报告的完整周期。范围不清或问未绑定的本人时，先澄清。
- “过去 12 周每周五的进度日志填写率”按期展示北京时间区间、已填/应填和变化。缺期显示“该期暂无可用的已发布数据”。追问“哪周下降最多”取 D13 的 largestDrops，并列时列出候选，可按截止日或序号选择。“那周哪些 KR 没填，负责人是谁”“只看研发部门呢”沿用选中日期及原版本。负责人同名时须选定当时的身份。
- 服务端内部可向 `queryWeeks(db, input, now, pinned)` 传入当次可见的 `{cutoffDate, reportId, weekVersionId}[]`。每次重新校验三者，空数组会保持所有缺口。请求体和网页周查询接口不接受 pinned。查询、翻页与已发布校订文字在同一个只读事务内完成。重新指定最近 N 周或明确重新查某个截止日可获得新的发布版。
- 例如 12 月 11 日截止期实际在 07:05 读完，仍为 2/3、66.7%，未填 C。追问周日时说明计入随后周五截止的一期。询问 12 月 11 日 07:00 整时说明归 12 月 18 日截止期。后一周未发布时不确认 C 的原文或作者。后一周发布后可按 KR、首次有效填写时刻及日志标识核实。

### 答案来源

`chat_messages.sources` 保留原有 graph、report 格式。新增的 week 来源中，versionId 与 reportId 相同。period 含完整的北京时间起止时刻，observedAt 与 publishedAt 沿用 D13 精度。kind 使用 all、missing、filled、logs。可选 owner、dept（含空字符串）、krId、logId 直接对应 D14 的同名查询参数。target 供旧报告定位逻辑识别。示例中的 UUID 为占位符。

```json
{
  "type": "week",
  "versionId": "<已发布报告 UUID>",
  "reportId": "<已发布报告 UUID>",
  "weekVersionId": "<周版本 UUID>",
  "cutoffDate": "2026-12-11",
  "period": {"start": "2026-12-04T07:00:00+08:00", "end": "2026-12-11T07:00:00+08:00"},
  "observedAt": "2026-12-10T23:05:00.000000Z",
  "publishedAt": "2026-12-11T00:00:00.000000Z",
  "dept": "研发",
  "kind": "missing",
  "krId": "C",
  "title": "结果 C",
  "target": {"type": "missing"}
}
```

12 月 18 日的整点日志使用该期自己的三个固定标识，并带 `kind=logs&krId=C&logId=cutoff`。日志来源可另存 `filledAt` 与 `filledAtPrecision`，便于区分同一 KR 的多次填写。首页按北京时间显示，重复指向同一目标的链接只展示一次。未发布位置没有可点击来源。内部 `week_context` 单独保存时间轴、固定发布列表、选择和筛选，不进入链接、模型、NDJSON 或普通会话历史。

### 点击、重放和返回

- [周来源链接](../public/report-format.js) 使用 `/dashboard?view=report&section=weeks`，只追加上述三个固定标识、kind、筛选与定位字段。打开时周明细重新核验权限。更正发布后，原版仍按原来的抓取及发布时间展示。撤权后提示来源已失效，可主动查看最近 12 期。
- 旧 report 链接继续使用 `version` 与 `anchor`。当期报告按原锚点定位。切换后，[看板入口](../app/dashboard/route.ts) 仅在原报告已发布、含完整时刻且能核对同一报告的周版本时补齐周链接。普通按日报告和关系图仍沿用换版提示。
- [本人会话读取](../lib/conversations.ts) 和相同请求的重放通过 `querySourceReports` 批量复查原发布。合并回答中有来源失效时，保留消息位置，原文和引用不再下发，返回 `expiredSource`（week 或 report）供首页展示对应的当前入口。后续模型请求跳过该回答。原始消息不改写。
- 阅读位置保存在当前标签页，返回时核对账号和会话，再恢复消息、来源列表滚动位置和链接焦点。分享团队来源不会携带私有对话。回归使用 `TZ=UTC node --import tsx --test tests/chat-{data,answer,api,weeks}.test.ts tests/conversations.test.ts`，以及隔离构建后的 `npx playwright test tests/browser/{chat-sources,conversations,weeks}.spec.ts`。

## 隔离样例和执行计划

运行 `TZ=UTC node --import tsx --test tests/database-week-query.test.ts`。测试使用内存 PGlite 和临时端口，按 D01 归属生成 52 份归档，固定北京时间 2027-01-01 09:00 读取。下表为追加更正前的时间轴。草稿、其他规则、状态和来源分别留空。

| 区间 | 已发布 | 缺口 | 业务 SELECT 数 |
| --- | ---: | ---: | ---: |
| 2026-10-16 至 2027-01-01，12 期 | 9 | 3 | 1 |
| 2026-01-09 至 2027-01-01，52 期 | 48 | 4 | 1 |

11 月 6 日与 20 日各从 2/3 降到 1/3，并列下降 33.3 个百分点。11 月 27 日无应填，12 月 4 日 0%。12 月 11 日 2/3、3 条日志、未填 C，12 月 18 日 3/3，提升 33.3 个百分点。12 月 25 日留空，跨年期为 2/3 且不计算变化。12 月 11 日更正发布后为 3/3、4 条日志，原引用仍是 2/3。

本地 `EXPLAIN (ANALYZE, FORMAT JSON)` 的两次时间轴计划都从 sync_schedule 和 okr_week_versions 索引限定范围，关联一次 publications 扫描，通过 WindowAgg 和 Unique 选版，得到 9 行和 48 行。未筛选趋势不访问 snapshots、okr_week_krs、okr_week_hits、okr_logs。筛选和明细按授权版本查应填、命中与历史归属，分页内容及总数在同一条 SQL 中读取。此处查询计数不含 HTTP 会话读取及事务控制。正式 PostgreSQL 18 的独立复验记录见 [D13](database-tasks/D13.md)。
