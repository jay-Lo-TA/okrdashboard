# D17 · 跨角色与跨周复核记录

[验收用例](../tests/database-acceptance.test.ts)沿用 [D01 人工预期](DATABASE-BASELINE.md) 和 [模拟四表与模型](../tests/friday-worker.ts)。worker 在假时钟下运行。PostgreSQL 18.7 只监听私有 Unix socket，页面路由和 API 在测试进程内接收 Request。另用隔离构建与 PGlite 跑浏览器回归。全程使用模拟飞书与模型。

## 三周逐期核对

2026 年 12 月 5–25 日北京时间连续 21 个零点，另在三个周五 07:00 重新抓取，07:05 结束。24 份独立快照，每次读取四表。首期故意返回无效 AI 证据，两个继续请求分别返回 202、409。07:10 重试沿用任务、快照和周版本，无飞书请求。共 3 份常规初稿，0 次自动发布。

| 北京时间，含起点、不含终点 | 已填 / 应填 | 填写率 | 变化（百分点） | 独立日志 | 未填 |
| --- | ---: | ---: | ---: | --- | --- |
| 12 月 4 日 07:00 至 11 日 07:00 | 2/3 | 66.7% | — | start、sunday、shared | C |
| 12 月 11 日 07:00 至 18 日 07:00 | 3/3 | 100.0% | +33.3 | cutoff、saturday、next | 无 |
| 12 月 18 日 07:00 至 25 日 07:00 | 0/3 | 0.0% | −100.0 | 无 | A、C、D |

- 每期 168 小时，周末照计。11 日 06:59:59.999 的 shared 同时关联 A、B，07:00 的 cutoff 只在第二期命中 C。11 日零点重算仅 A 的 2 条，1/3、33.3%。
- 首期改动 A 的摘要、风险分析、会议重点，保存两次再确认，发布后另存第三次并重发。逐版核对原文、时间、作者、证据、计数和比例，只有这三段文字、汇总中的对应文字与修订元数据变化。首期两次、后两期各一次发布。并发读取只接受完整旧版或新版。
- 独立检查 2026 年 12 月 25 日至 2027 年 1 月 1 日跨年边界、1 月 8 日只有日期时留空，以及补入 12 月 11 日 06:58 已填写且有 06:59 观察证据的 C。后者另存 3/3、4 条日志，原版与已发布趋势保持 2/3。

## 请求和身份切换

| 入口 | 未登录 / 停用 | 成员甲、乙 | 管理员 |
| --- | --- | --- | --- |
| 看板、周来源、发布报告与明细 | 页面转登录，API 401 | 两人同版，旧引用仍指向旧发布 | 与成员共享发布范围 |
| 预览与管理 | 页面转登录，API 401 | 无入口，直达预览和管理 API 403，指定未发布稿或明细 404 | 可预览、修订、确认。越权改统计或原文 400 |
| 首页 AI | 401 | 发布前无本期结果，重发前仅上次确认稿 | 同成员，模型不收未发布版本 |
| 会话、记忆 | 401 | 只发送本人记忆。跨账号读取会话、追问或改记忆 404 | 同样无权访问成员私有内容 |
| 独立 HTML | 无在线导出入口 | 已发布版，无后台入口或私人对话 | 已确认版本可从预览导出，不含令牌或编辑控件 |

[登录](../tests/browser/auth.spec.ts)、[复核和导出](../tests/browser/report-review.spec.ts)、[来源与换号](../tests/browser/chat-sources.spec.ts)分别检查页面拦截、成员下载后离线打开、来源回放和账号切换。离线副本不会随站内撤权消失。

## PostgreSQL 18 查询开销

[测量脚本](../tests/database-query-cost.ts)按 D01 第一期扩展 40 组，每期 160 项 KR，120 项应填，280 条源日志。截止 2027 年 1 月 1 日，先测 12 期再扩至 52 期，全部发布。仅为周查询建立发布记录，不生成模型正文。每场景预热一次，取随后 7 次的应用层中位耗时，不含 EXPLAIN、统计字节、HTTP、会话和事务控制。字节数为 UTF-8 JSON，数据库结果行与最终返回值分别计量。

| 场景 | 期数 | SQL 次数 | 中位数 ms | 结果行字节 | 返回字节 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 周趋势 | 12 | 1 | 4.27 | 5,089 | 5,888 |
| 周趋势 | 52 | 1 | 3.33 | 22,049 | 25,408 |
| 首屏日志 | 12 | 1 | 10.72 | 4,870 | 4,923 |
| 首屏日志 | 52 | 1 | 8.25 | 4,870 | 4,923 |
| 按日旧读法 | 12 | 12 | 60.70 | 1,854,112 | 781 |
| 按日旧读法 | 52 | 52 | 193.22 | 8,053,152 | 3,381 |
| 按日结构化 | 12 | 36 | 75.09 | 833,360 | 781 |
| 按日结构化 | 52 | 156 | 229.66 | 3,616,560 | 3,381 |

- 趋势按每期 80/120、66.7% 核对，日志页固定最新周 120 条中的前 20 条。`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` 记录每种 SQL 的末次参数计划。12/52 期的趋势 SQL 执行 0.361/0.571 ms，日志页 5.474/6.122 ms。趋势通过 WindowAgg、Unique 选版，无快照、KR、周命中或日志表访问。明细在同一条 SQL 内核准版本、统计总数并分页。
- 旧系统没有周五趋势。共同场景为每份快照单独按业务日期取最近七个自然日，首尾都含。旧试跑取 `snapshots.data` 后执行 `statistics`，结构化路径用 `calculateCoverage` 的按日分支。两者逐期均为 120/120、100.0%，最终统计 JSON 相同。新路径每份快照查绑定、应填、日志各一次，无逐 KR 往返，不读原始快照。数据库行 JSON 减少约 55%，每份快照多两次往返，本次 12/52 份耗时分别增加约 24% 和 19%。本机测量仅供核对。

## 隔离复跑

执行目录为无 `.env`、`.local` 和旧构建的项目副本。Node 24.20.0，PostgreSQL 18.7。先将 `PG18_BIN` 指向含 initdb 和 pg_ctl 的 18 版目录。新建私有临时库，仅监听 Unix socket。验收进程忽略 DATABASE_URL，使用独立随机 schema，性能样例在单独事务内回滚。结束后删除该 schema 并停库。另用无建 schema 权限的账号验证失败退出，无残留 schema。

```sh
(
  set -eu
  unset DATABASE_URL PGPASSWORD PGOPTIONS OKR_PGLITE
  PGHOST="$(mktemp -d /tmp/okr-d17.XXXXXXXX)"
  export PGHOST PGPORT=57419 PGUSER=agent17 PGDATABASE=postgres LC_ALL=C
  export PGDATA="$PGHOST/db" OKR_D17_PG_SOCKET="$PGHOST"
  "$PG18_BIN/initdb" -D "$PGDATA" --no-locale -E UTF8 -U "$PGUSER" -A trust
  "$PG18_BIN/pg_ctl" -w -l "$PGHOST/server.log" -o "-h '' -p $PGPORT -k $PGHOST" start
  trap '"$PG18_BIN/pg_ctl" -w -m fast stop' EXIT
  TZ=UTC node --import tsx --test tests/database-acceptance.test.ts
)
```

补充回归使用 PGlite，先确认 55439、3420、55473 空闲。Chromium 通过 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 指定本机 1243。`npm test` 188/188，浏览器 122/122。新增的 PostgreSQL 专项包括并发确认、并行读取和查询计划。首期故意注入的“模型输出结构或证据引用校验失败”为预设反例。

```sh
unset OKR_D17_PG_SOCKET DATABASE_URL PGPASSWORD PGHOST PGPORT PGOPTIONS APP_ENCRYPTION_KEY APP_ORIGIN OKR_PGLITE
TZ=UTC npm test
npm run typecheck
npx eslint tests/database-acceptance.test.ts tests/database-query-cost.ts --max-warnings 0
npx prettier --check tests/database-acceptance.test.ts tests/database-query-cost.ts
npm run build && OKR_BROWSER_PORT=3420 OKR_BROWSER_DB_PORT=55473 npm run test:browser
```
