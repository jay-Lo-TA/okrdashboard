# PostgreSQL 18 升级、恢复与读图回退

[本次结果](../VERIFICATION.md) · [应用操作](../README.md#每日同步统计周采集与-ai-草稿) · [Windows 部署](WINDOWS-DEPLOYMENT.md) · [发布与来源](DATABASE-WEEKS.md)

> **统计周 V1.1（027）升级**　从 020 升级请按[统计周切换清单](weekly-tasks/S13.md)保留原计划和下次执行时间。可复用下方的全库导出与恢复命令。请跳过停用计划和清空 `next_run_at` 的旧步骤。在隔离副本完成[创建时间补全与核对](weekly-tasks/S01.md)后，再由管理员确认启用统计周。

适用于 V2.1（001–004）、010 和原固定周版本（020）。正式库使用 PostgreSQL 18。PGlite 只在本地调试，并在相同运行库中恢复。两者的数据目录不能互挂。下文区分已执行的隔离演练与实际部署前的操作步骤。

## 1. 在空白副本复跑

使用 Node.js 24、锁文件对应的依赖和独立源码目录，排除 `.env*`、`.local`、备份和已有构建。下列命令不读取环境文件。原生演练使用非 root 用户，将 `PG18_BIN` 指向同一套 PostgreSQL 18 的 `postgres`、`initdb`、`pg_ctl` 所在绝对路径，临时目录选无空格的短路径。

```sh
set -eu
: "${PG18_BIN:?请指定 PostgreSQL 18 的 bin 目录}"
env -i PATH="$PATH" HOME="$HOME" TMPDIR=/tmp TZ=UTC \
  OKR_D18_PG_BIN="$PG18_BIN" node --import tsx --test tests/database-recovery.test.ts
env -i PATH="$PATH" HOME="$HOME" TMPDIR=/tmp TZ=Asia/Shanghai \
  node --import tsx --test tests/database-recovery.test.ts tests/upgrade.test.ts
```

[演练用例](../tests/database-recovery.test.ts)与[临时库助手](../tests/recovery-db.ts)自行生成密钥和数据，不接受现有库连接。指定 `OKR_D18_PG_BIN` 时，每个样例都新建集群，禁用 TCP，只在私有临时目录开 Unix socket，启动后校验实际数据目录。未指定时启动文件型 PGlite 和随机回环端口。两组结果分开看，原生日志须显示 `PostgreSQL) 18.`。

两次冷备均先关闭客户端并正常停库，把完整目录复制为备份，再从备份复制到全新目录启动。先从原版恢复后增量升级，再从升级版恢复后重跑迁移。逐表比较按行排序的数据库文本摘要，保留微秒。结束后清理测试目录。此方法适用于这些无外部表空间、同平台同版本的测试集群。未演练 Docker 内的逻辑备份或跨引擎转换。

## 2. 停写、全库备份与恢复

以下为正式变更前的操作清单。先在获准的隔离环境验证。确认实例名、数据库、版本、磁盘空间和对应密钥，先记录来源 ID、配置版本、计划时间、当前图与报告指针和待处理任务。

1. 暂停人工写入及其他定时器。在「同步记录」分别点「停用每日同步」「停用周五采集」。在「报告管理 → 定时生成草稿」取消启用并点「保存定时设置」。旧版仅处理已有项目。
2. 等待 `jobs` 中 `queued`、`running` 清空。停用采集不会取消已有任务，绑定周报模型后也会补排完整周。核对待生成和中断记录，停止全部 Web、Worker，保持数据库运行。不能排空时记录作业、周版本和阶段，停止变更并处理。不要删除任务或改成成功。
3. 备份整个数据库、对应源码和镜像版本，原 `APP_ENCRYPTION_KEY`、数据库凭证和站点配置另行安全保管。账号、密码哈希、个人对话、记忆、日志和模型配置均属受保护数据。避免截取旧表清单，禁止把备份和密钥放进代码、镜像或验收日志。
4. 只向全新空库恢复。Linux Compose 示例沿用仓库中的数据库名和角色 `okr`。设置经核验的源项目名 `SOURCE_PROJECT` 和受保护的备份父目录 `BACKUP_ROOT`。新项目名须未使用，确认不存在同名卷。整个检查期间不启动恢复副本的 Web、Worker，也不要让它访问飞书和模型。

```sh
set -eu
umask 077
: "${SOURCE_PROJECT:?请核对源项目名}" "${BACKUP_ROOT:?请指定备份目录}"
archive=$(mktemp -d "$BACKUP_ROOT/okr.XXXXXXXX")
docker compose -p "$SOURCE_PROJECT" stop web worker
docker compose -p "$SOURCE_PROJECT" exec -T db pg_dump -U okr -d okr -Fc > "$archive/okr.dump"
docker compose -p "$SOURCE_PROJECT" exec -T db pg_restore --list < "$archive/okr.dump" > "$archive/catalog"
candidate="okr-restore-$(date +%Y%m%d%H%M%S)"
test "$candidate" != "$SOURCE_PROJECT"
docker compose -p "$candidate" up -d --wait db
docker compose -p "$candidate" exec -T db pg_restore -U okr -d okr \
  --single-transaction --exit-on-error < "$archive/okr.dump"
```

原项目保留不动。恢复后比对迁移清单、原表行数、原始记录和指针。清单可读不代表恢复成功。恢复失败时保留现场，换全新目标重试。不要向使用中的数据库执行覆盖恢复。容器路线的 `pg_dump` 只含应用数据库，若另外使用其他数据库角色或外部配置，需单独保留并先在目标端重建。

## 3. 增量迁移和两次回填

仅向隔离目标执行。原生 Node 路线在无环境文件的项目副本中，把经核对的候选库连接通过受保护的环境变量 `CANDIDATE_URL` 提供。迁移读 `DATABASE_URL`，回填只读 `OKR_BACKFILL_DATABASE_URL`。禁止输出连接串。Compose 的数据库不对宿主机开放，容器执行方式见本节末。

```sh
set -eu
umask 077
: "${CANDIDATE_URL:?请核对候选库地址}" "${BACKUP_ROOT:?请指定日志父目录}"
export DATABASE_URL="$CANDIDATE_URL" OKR_BACKFILL_DATABASE_URL="$CANDIDATE_URL"
logs=$(mktemp -d "$BACKUP_ROOT/reconcile.XXXXXXXX")
node --import tsx scripts/migrate.ts
npm run --silent backfill:snapshots -- --check --limit 100 > "$logs/snapshot-check-1.jsonl"
```

迁移按 `schema_migrations` 追加，004 从 005 开始，010 从 011 开始，旧版到 020，当前代码会继续到 027。旧管理员保留原 ID 和密码。018 会建立历史报告页面投影，另两次回填须显式执行。迁移失败先排查事务、空间、权限和旧数据，再核对清单重跑。下方 SQL 仅适用于明确需要停用旧计划的隔离恢复演练，先记录原值。升级或恢复统计周时保留原计划，请跳过这段 SQL。

```sql
BEGIN;
UPDATE sync_schedule SET next_run_at=NULL WHERE purpose IN ('daily','friday');
UPDATE report_schedule SET config=jsonb_set(config,'{enabled}','false'),next_run_at=NULL;
COMMIT;
```

每阶段先检查全部批次，经核对后从头执行写入，最后再从头检查。阶段之间也从头开始。以下是每一步的首批命令，逐条执行并核对输出。

```sh
npm run --silent backfill:snapshots -- --apply --limit 100 > "$logs/snapshot-apply-1.jsonl"
npm run --silent backfill:snapshots -- --check --limit 100 > "$logs/snapshot-repeat-1.jsonl"
npm run --silent backfill:reports -- --check --limit 100 > "$logs/report-check-1.jsonl"
npm run --silent backfill:reports -- --apply --limit 100 > "$logs/report-apply-1.jsonl"
npm run --silent backfill:reports -- --check --limit 100 > "$logs/report-repeat-1.jsonl"
```

- **断点。** 每份记录一个事务。对同一阶段、同一模式在下一批追加 `--after UUID`，使用上批末行 `after`，输出另存新文件。中断时用最后一条完整结果的 `id`，没有完整结果则重跑本批。按 `created_at,id` 前进，直到新批的 `success + skipped + error` 为零。失败项也会推进游标，须单列。重复执行应只剩 `skipped`，新增记录另行核验。
- **快照。** 先核对来源、原图、边和字段，再核对 `recovered/dateOnly/modifiedOnly/otherMissing`。只有日期、仅最后修改时间或语义未确认的记录，按快照保留缺失原因，不能推成午夜或 0%。如 `mismatch:okr_nodes`，先停切换，检查原快照、映射和恢复来源。用 `--snapshot UUID` 替代整组分页参数单项复查。
- **报告。** `dates` 按原日期展示，`draft` 不公开，`friday` 还须核对同源、同规则、精确区间、明细和发布证据。`gap` 逐份登记 ID、受影响周、原因和处置。旧范围或确实缺少证据时保留旧权限和原报告，不补造历史周。用 `--report UUID` 替代分页参数复查。原因查明并修复后才对单项执行 `--apply`，最后全量复核。
- **停切条件。** 命令失败、`error>0`、`statistics-mismatch`、`snapshot-mismatch` 或任何未解释差异均须暂停相关路径。即使进程退出 0、`error=0`，报告仍可能 `gap>0`。必须核对逐条 JSONL 和最终数据库结果。禁止涂改原始记录、指针或发布事件来消除差异。

使用 Compose 时在独立构建环境核对新镜像，原库保持停写。将迁移和每一次回填分别换成下列调用，照上方更换命令、模式、游标和输出文件。容器从 `migrate` 服务继承候选项目内的连接。

```sh
docker compose -p "$candidate" build migrate
docker compose -p "$candidate" run --rm --no-deps -T migrate
docker compose -p "$candidate" run --rm --no-deps -T migrate sh -ec \
  'export OKR_BACKFILL_DATABASE_URL="$DATABASE_URL"; exec npm run --silent backfill:snapshots -- --check --limit 100' \
  > "$archive/snapshot-check-1.jsonl"
```

## 4. 对账、切换和重启

在升级后的目标库执行下列只读检查。将结果与迁移前、两阶段回填后、重启及再次同步后的记录对比。时戳可能以数据库会话时区显示，核对计划时统一换算到北京时间。只在受控位置保留最少必要的结果。

```sql
BEGIN READ ONLY;
SELECT current_database(), current_user, current_setting('server_version');
SELECT name FROM schema_migrations ORDER BY name;
SELECT snapshot_id, report_id, report_epoch, chat_model_id FROM app_state;
SELECT purpose, config_id, source_key, next_run_at FROM sync_schedule ORDER BY purpose;
SELECT config->>'enabled' AS enabled, next_run_at, last_job_id FROM report_schedule;
SELECT id, kind, status FROM jobs WHERE status IN ('queued','running','interrupted');
SELECT d.week_version_id, d.job_id, j.status, j.output->>'reportId' AS draft_id
FROM friday_drafts d LEFT JOIN jobs j ON j.id=d.job_id;
SELECT count(*) AS missing_projection FROM snapshots s
LEFT JOIN okr_snapshots o ON o.snapshot_id=s.id WHERE o.snapshot_id IS NULL;
SELECT count(*) AS missing_audit FROM reports r
LEFT JOIN report_reconciliations a ON a.report_id=r.id
WHERE r.week_version_id IS NULL AND a.report_id IS NULL;
SELECT classification, reason, count(*) FROM report_reconciliations GROUP BY 1,2;
SELECT id, original_report_id, latest_report_id, revision_number, review_status
FROM report_review_state WHERE review_status IN ('current','pending');
SELECT source_key, period_start, period_end, report_id, week_version_id, published_at
FROM reconciled_weeks ORDER BY period_end;
COMMIT;
```

- 重复迁移应无新增，缺投影和缺对账数应为零。回填不移动图、报告或默认模型指针。逐个核对有效账号、密码验证、原配置解密、会话与记忆归属。用未登录、管理员、两个成员核对页面和原引用，见[权限矩阵](DATABASE-ACCEPTANCE.md)。
- 同一快照比较原图和结构化图。根和子节点顺序、边、负责人 ID、状态和条数均须一致。页面按集合使用筛选 ID，仅该集合忽略排列。比较时间时按带时区的等值时刻核对，保留原精度、字段来源与原值。不得容忍正文、作者、版本或实际时刻不同。
- 逐期核对原始日志、实际采集起止、应填名单、命中、未填、独立日志数、分子和分母。确认 `publications`、`report_focus_edits`、`report_review_state` 和 `week_releases` 对应同一报告和周版本。原生周不经过旧报告回填。成员按绑定的周五来源和可见时点查询，未发布和未来周不可见。
- 核对无误后只让一个目标接收写入。若演练期间源库曾恢复写入，必须在最终停写后重新备份并从新副本重做，不直接切到旧演练副本。Web 与 Worker 同版本、同库、同密钥。先在维护范围验证登录和指针，核准待执行任务后再启动 Worker。新同步在一次事务内保存原快照和结构化记录并更新图，不能切换报告。重启后复查，再按 [README](../README.md#每日同步统计周采集与-ai-草稿)绑定飞书、模型、指令并分别启用两项计划。

## 5. 回退时保留新写入

1. 停写并按第 2 节停用两项采集及重复的按日任务。保存**切换后的最新全库备份**及其密钥，记录新增同步、发布、修订、会话和任务。保留迁移、双写、原始快照、全部证据及鉴权。
2. 仅关系图读取异常且原快照完整时，在同一个升级库上给 Web 和 Worker 设置 `OKR_GRAPH_READ=legacy` 并重启进程。Compose 修改两服务共同读取的受保护环境文件后重新创建容器。普通 `restart` 不会重载环境文件。只读图切回原 JSON，发布、周查询、权限校验保持本版。周证据不足时不降级为按日报告。若问题涉及授权、报告或数据损坏，暂停受影响入口并在最新副本修复，不运行旧版匿名服务。
3. 对照第 4 节复核相同快照和发布 ID。管理员从「报告管理」按 `latest_report_id` 重新打开 `pending` 的预览，检查「查看修改」中的三类文字与只读证据，原已发布版继续可见。不要把待复核 ID 写入 `app_state`。重新预览后才可「确认复核并发布」。若无法恢复最新写入，保留两个副本并停在维护状态，先解决差异。
4. 修复后重新核对两阶段输出，移除 `OKR_GRAPH_READ`，同样重建进程。确认新旧图、历史引用、发布、草稿和调度绑定，再恢复原定计划并核对下次执行时间。两项停用期间不会凭空补出历史数据。每日失败可当日重试，周五采集失败可在下次截止前重试。已有快照用「重试留档」，模型失败用「继续生成」，不要重抓或新建同一周任务。旧按日配置独立运行，应保持重复项停用。
