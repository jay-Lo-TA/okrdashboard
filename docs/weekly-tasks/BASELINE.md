# S00 · 周日志 V1.1 升级前基线

2026-12-28，北京时间。基于 `d66a3cf` 及工作区已有未提交变更，Node.js 24.20.0、npm 11.19.0。使用临时 PGlite、模拟飞书和模型。未加载 `.env`、接入业务库或发布。以下结果只覆盖改造前行为，PostgreSQL 18 升级回退、并发及浏览器验收留待 S13–S14。

## 检查记录

- 修改断言前启动全量测试，37 个文件共 191 项全部通过（160.05 秒），失败、取消、跳过均为 0。含 004、010 隔离副本的迁移与回退演练。
- 首次 `npm run typecheck` 退出 2。原 `tests/chat-answer.test.ts:329` 直接读取 `ChatSource.period`，其中 `graph` 分支没有此字段（TS2339）。增加一条 `assert.ok("period" in reply.sources[0])`，保留原有来源版本和时间范围断言。修复后隔离副本和工作区类型检查均通过，单独复跑首页问答 3/3 通过。

从仓库根目录复验。日志和 TypeScript 增量缓存写入临时目录。

```sh
run=$(mktemp -d /tmp/okr-s00.XXXXXX)
env -i PATH="$PATH" HOME="$run" TMPDIR="$run" node --import tsx --test --test-concurrency=2 tests/*.test.ts >"$run/tests.log" 2>&1
tail -n 8 "$run/tests.log"
env -i PATH="$PATH" HOME="$run" TMPDIR="$run" node --import tsx --test --test-concurrency=2 tests/chat-answer.test.ts
env -i PATH="$PATH" HOME="$run" TMPDIR="$run" npm_config_update_notifier=false npm run typecheck -- --tsBuildInfoFile "$run/workspace.tsbuildinfo"
```

## 兼容检查点

- **迁移**　`lib/migrations.ts` 以 UTF-8 读取 SQL，按文件名字典序在事务锁下执行，按文件名登记。保留 001–020，从 `021_*.sql` 追加。012 限制周五 07:00、固定 168 小时和读源时限，013–014 限制每日零点、周五时刻及任务与快照的唯一绑定。015 的草稿绑定应填快照，016、019 的发布周视图排除 `gap`。
- **采集与回填**　`lib/feishu.ts` 当前只保留记录 ID 和映射字段。经 `okr-snapshot.ts` 写入的 `filled_at` 是首次有效填写证据。`okr-backfill.ts` 会按原快照逐列对账。新增记录创建时间需按来源与记录 ID 匹配，不能覆盖旧字段或导致旧快照复验失败。
- **统计与调度**　`schedule-time.ts`、`okr-coverage.ts`、`okr-week.ts` 以 `friday-first-fill-v1` 和非空正文归期。保留旧更正版、进行中旧期和旧草稿；按日 `business-date-v1` 独立。`sync-schedule.ts`、`scripts/worker.ts`、`friday-reports.ts` 对过期未读源任务只记缺口，完整周才自动出稿。
- **发布与读取**　`report-review.ts` 每次发布都移动 `app_state.report_id`，发布序号依赖 `report_epoch`。补发旧周及分离按日指针时须同时核对序号唯一性。`week-query.ts` 仅查旧规则并重算周五边界，`chat-period.ts` 和 `public/report-weeks.js` 按 7 天推移。`conversations.ts` 核对截止日、报告 ID、周版本 ID、实际起止和时间证据，历史来源须保持可读。
- **旧断言**　`tests/database-backfill.test.ts` 按整行比对 010 升级后的默认值。保留 `database-v10.ts`、`v21.ts` 的固定迁移清单。`database-coverage`、`database-week`、`database-friday*`、`database-week-query`、`chat-weeks` 测试含周五、168 小时、旧空行和缺口处理断言。按规则版本分别验证，保留旧路径回归。
