# PostgreSQL 18 升级与全站回归

2026-12-27 · [升级、恢复与回退手册](docs/DATABASE-RECOVERY.md) · [21 张任务卡](docs/database-tasks/README.md) · [D17 权限、对账和查询开销](docs/DATABASE-ACCEPTANCE.md)

本轮只使用隔离目录、合成数据、模拟飞书和模型。正式数据库路径在 PostgreSQL 18.7 上验证，PGlite 0.5.11 用于本地兼容和回归。未操作使用中的数据库，未部署。

## 环境和结果

macOS，Node.js 24.20.0，Next.js 16.4.6。副本排除 `.env*`、`.local`、原构建和备份。类型检查、Lint、格式检查及生产构建通过。分项复跑和两类数据库专项不重复累加。

| 项目 | [D01](docs/database-tasks/D01.md) | [D17](docs/database-tasks/D17.md) | D18 |
| --- | ---: | ---: | ---: |
| `npm test`，单元和集成 | 85/85 | 188/188 | 190/190 |
| `npm run test:browser`，生产构建 | 106/106 | 122/122 | 122/122 |
| `typecheck`、`lint`、`format:check`、`build` | 通过 | 通过 | 通过 |

本轮比 D01 多 105 项单元与集成、16 项浏览器用例，比 D17 多 2 项恢复用例，均无新增失败。集成库使用 55439，浏览器服务及数据库使用 3420 和 55473。沿用 D01 验证过的 Chromium headless shell 1243。复跑前须确认端口空闲，`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 指向当前机器已有的可执行文件。

```sh
unset DATABASE_URL PGHOST PGPORT PGPASSWORD PGOPTIONS APP_ORIGIN APP_ENCRYPTION_KEY
unset OKR_PGLITE OKR_GRAPH_READ OKR_D17_PG_SOCKET OKR_D18_PG_BIN OKR_BACKFILL_DATABASE_URL
export NEXT_TELEMETRY_DISABLED=1 OKR_BROWSER_PORT=3420 OKR_BROWSER_DB_PORT=55473
npm run typecheck
npm run lint
npm run format:check
TZ=UTC npm test
npm run build
npm run test:browser
```

## 升级、切换和恢复

[持久化演练](tests/database-recovery.test.ts)按[手册第 1 节](docs/DATABASE-RECOVERY.md#1-在空白副本复跑)分开执行。私有 socket PostgreSQL 18.7 和文件型 PGlite 均为 2/2。两轮备份都在正常停库后进行，先备份，再另复制一份启动。对照数据库生成的逐行文本摘要，升级版的 37 张 public 表全部一致。

| 检查点 | 实测结果 |
| --- | --- |
| V2.1 及 010 | 原库冷备恢复后分别从 005、011 追加至 020。新备份再恢复，无迁移重放。账号仍启用，原密码验证、模型密钥解密、原发布和旧重点修订通过，未发布报告不可见。 |
| 两阶段回填 | 010 的 3 个快照共 19 条日志，3 条只有日期，16 条缺少已核实的时刻。报告为 2 份按日、1 份草稿，未生成虚假历史周。中断后从已提交 ID 继续，两阶段重跑各跳过 3 份，当前指针不变。 |
| 切换后新增写入 | 010 更新模拟时间映射，停掉旧的周五同刻按日计划，实际 Worker 先手动同步，再做零点和周五抓取。重复调度不新增任务。常规初稿 1 份，先保存校订，再对同一预览确认两次，只新增 1 条发布。发布后再次修订，保留待复核稿。 |
| 跨年精度 | 2026-12-25 07:00（含）至 2027-01-01 07:00（不含），北京时间共 168 小时。07:05 读完，06:59:59.999 的 shared 同时命中 A、B，07:00 的 cutoff 不计入。恢复后原始字段、来源、毫秒精度和周明细保持一致。3 条独立日志，2/3、66.7%，未填 C。 |
| 回退及重启 | 暂停两项采集保留绑定，在同库切换旧图及结构化图。重开新备份后，原引用、成员会话和记忆、默认模型及周报告仍可核对。已核、待核版本的摘要、分析、会议重点分别保留，源正文相同，成员读不到待核版本。下次执行分别为 1 月 2 日 00:00、1 月 8 日 07:00。1 月 2 日再同步只切图，报告 ID、1 份周草稿任务和 2 条累计发布记录保持不变。 |

另在隔离 PostgreSQL 18.7 的 010 副本上直接执行 `node --import tsx scripts/migrate.ts` 两次、[手册中的停用与只读 SQL](docs/DATABASE-RECOVERY.md#3-增量迁移和两次回填)和两套回填 CLI。每套均验证 `--check`、`--apply --limit 1`、`--after UUID` 续跑 2 份、重检 3 份和单项重验。缺快照投影和缺报告对账数均为 0。另在两种引擎中演练升级后先用 `writeSnapshot` 双写一份跨年快照，再回填旧记录。3 份历史快照写入、1 份新快照跳过，复查跳过 4 份，7 个新增填写时刻均可核实。再次停库恢复后，06:59:59.999999 与 07:00:00 的原始时刻及精度仍可区分，归档保持 2/3。

## 失败、解释和边界

- 在临时副本故意改坏节点，快照检查退出 1，报 `mismatch:okr_nodes`。故意改坏报告分子，报告检查退出 0 但 `gap=1`，原因是 `statistics-mismatch`。测试保留原值并在复原后重验。运维中必须查明差异，不能只看退出状态。
- 开发中首次类型检查发现新测试未先区分周查询是否已发布，已加状态断言。新增 V2.1 图全字段对比时两种引擎都出现筛选 ID 排列差异。核对页面按集合使用它们后，仅对该集合排序，并把等值时刻统一到 UTC。节点、根与子节点顺序、关联和证据仍按原值核对。修正后两库复跑通过。
- 回归中的模拟断网、错误模型证据、来源不符及写入失败为主动注入的反例。浏览器最后一项模拟模型超时，继续生成并发布确切草稿成功。另有 `NO_COLOR` 与 `FORCE_COLOR` 同时设置的终端颜色警告。
- 真实飞书「团队目标管理」的授权、首次有效正文写入字段、时区、原值精度和编辑语义仍须核验。只有日期时先完善映射。真实模型、Windows、Docker 逻辑备份恢复、跨引擎转换和生产切换均未执行。

## 前序验收核对

逐卡检查「实际交接」和验收条目。D01 至 D17 共 20 张卡、76 项已有记录。D18 的独立验收结论见[末卡](docs/database-tasks/D18.md)。

| 证据 | 核对范围 |
| --- | --- |
| [D01](docs/database-tasks/D01.md) · [D02](docs/database-tasks/D02.md) · [D03](docs/database-tasks/D03.md) · [D04](docs/database-tasks/D04.md) | 固定旧库样例、来源和约束、原件与业务明细双写、分批回填 |
| [D05](docs/database-tasks/D05.md) · [D06](docs/database-tasks/D06.md) · [D07](docs/database-tasks/D07.md) · [D07A](docs/database-tasks/D07A.md) | 时间边界、应填清单与更正、每日和周五独立采集 |
| [D08](docs/database-tasks/D08.md) · [D08A](docs/database-tasks/D08A.md) · [D08B](docs/database-tasks/D08B.md) · [D09](docs/database-tasks/D09.md) | AI 草稿、复核接口、管理员页面、历史发布和证据对账 |
| [D10](docs/database-tasks/D10.md) · [D11](docs/database-tasks/D11.md) · [D12](docs/database-tasks/D12.md) | 关系图、日志、后台试跑及预览读同一指定版本 |
| [D13](docs/database-tasks/D13.md) · [D14](docs/database-tasks/D14.md) · [D15](docs/database-tasks/D15.md) · [D16](docs/database-tasks/D16.md) · [D17](docs/database-tasks/D17.md) | 周查询、趋势页面、问答、旧来源和跨身份权限、查询成本 |

---

以下是此前版本的历史记录，当前状态以上述演练为准。

# AI 对话首页与整站登录验收记录

2026-12-26 · [T18 全站回归](docs/ai-home-tasks/T18.md) · [使用与回退说明](README.md)

在 macOS、Node.js 24.20.0 和本机 Chromium 上依次执行以下命令。使用临时 PGlite、模拟飞书和模拟模型，浏览器访问生产构建的测试实例。集成库端口 55439，浏览器服务及数据库端口 3110、55442。

| 命令 | 本版结果 | 本机临时日志 |
| --- | --- | --- |
| `npm run typecheck` | 通过 | `/tmp/okr-t18-final-typecheck.log` |
| `npm test` | 85/85 通过 | `/tmp/okr-t18-final-test.log` |
| `npm run build` | 通过 | `/tmp/okr-t18-final-build.log` |
| `npm run test:browser` | 105/105 通过 | `/tmp/okr-t18-final-browser.log` |

[T01 基线](docs/ai-home-tasks/T01.md)为 70 项单元及集成、66 项浏览器测试，均通过。本版已替换旧版允许匿名阅读的断言。[T17](docs/ai-home-tasks/T17.md) 发现的改密后迟到回复问题修复后已复测。分阶段复跑不重复计数。

## 发现与复测

- 首轮全量浏览器 105 项通过，但服务端出现一次接口错误。定向复跑时 14/15 通过，刷新后读取历史详情返回 503。在仅含合成数据的 PGlite 中复现了两个客户端交叉处理不同查询参数，登录查询中的文本被当作 UUID，报 `22P02`。见 `/tmp/okr-t18-first-browser.log`、`/tmp/okr-t18-recheck.log` 和 `/tmp/okr-t18-concurrency-red.log`。
- 本机调试和隔离测试在使用 PGlite 时设置 `OKR_PGLITE=1`。Web 和 Worker 使用同一设置，带参数的独立查询复用显式事务，常规 PostgreSQL 路径不变。`node --import tsx --test tests/conversations.test.ts` 复测 2/2 通过，含新增登录身份与历史列表并发检查。独立四客户端检查由 7/32 提升至 64/64，另有 208 次 HTTP 读取身份与会话均正确。见 `/tmp/okr-t18-4client-smoke-review.log` 和 `/tmp/okr-t18-read-review.log`。
- 修复后首次定向复跑另有 1 项测试导航冲突。清除登录时，历史请求触发了自动登录跳转。调整测试顺序，先核实已回到原对话，再离开页面并清除登录。来源与首页用例重跑 15/15 通过，见 `/tmp/okr-t18-check-browser.log` 和 `/tmp/okr-t18-focus.log`。

## 实测范围

- **账号与对话**　管理员分配成员、首次登录改密、提问和追问、来源往返、停止重试、会话与记忆管理均通过。匿名、两名成员与管理员交叉验证，成员不能管理，共享看板不共享私聊。详见 `tests/integration.test.ts` 和 `tests/browser/` 下的 `members`、`auth`、`chat-*`、`conversations`、`memories` 用例。
- **五种宽度**　1440、1280、950、620、390 像素下检查首页、个人菜单、关系图和日志，确认键盘导航、输入焦点、缩小视口和打印样式。截图保存在 `test-results/{home,menu,map,report}-*.png`，再次运行会覆盖。
- **团队看板**　搜索和筛选、共享 KR 路径与独立拖动、缩放、报告更新后的位置和焦点、例会编辑及冲突提示通过。断网打开独立 HTML 可读四栏详情及原文、跳转负责人。成员导出未发现测试中的账号、对话、记忆、草稿或管理控件。
- **后台与任务**　覆盖数据源映射、模型版本选择、文字助手确认、定时及手动任务、系统指令试跑、草稿预览及手动发布。工作台模拟一次模型响应超时，继续生成并从预览页发布指定草稿通过。发布仅影响临时库。

## 升级、恢复与停用对话演练

1. 运行 `node --import tsx --test tests/upgrade.test.ts`。用 `tests/v21.ts` 在空临时目录建 001～004 样例，关闭后复制，在副本增量执行 005～010。旧管理员 ID、密码哈希、登录权限和发布、人工修订关联均保留，当前版本仍为人工修订版，草稿未发布。
2. 同一用例用旧管理员保存默认模型版本、个人记忆及一组问答，关闭数据库并复制到新目录。重开原升级库与恢复副本，均无迁移重放，报告版本、模型选择、记忆和问答归属及内容一致。结束后删除临时目录。
3. 构建后运行 `npm run test:browser -- tests/browser/chat-sources.spec.ts -g '停用对话模型后'`。在临时库清空默认模型选择，确认新问题提示未配置，历史回答仍能打开两类来源并返回。未登录访问来源会转到登录页，看板、报告、会话和记忆接口均返回 401。结束后恢复原选择。用独立合成成员连续复跑 2/2 通过，见 `/tmp/okr-t18-offline.log`。

主代理独立复核的日志为 `/tmp/okr-t18-upgrade-review.log` 和 `/tmp/okr-t18-e2e-review.log`。本轮未迁移真实库、接入真实飞书、调用付费模型、发布真实报告或部署。尚未验证目标 PostgreSQL 备份恢复、Docker、Windows、域名和 HTTPS、多 Web 进程、实体手机及物理打印机。

以下为旧版历史记录，其中的访问方式已由整站登录取代。

# V2.1 验收记录

| 验收项 | 结果 |
| --- | --- |
| 类型与生产构建 | `npm run typecheck` 和 `npm run build` 通过 |
| 规则、报告和任务 | `npm test` 共 70 项通过，含临时数据库、模拟模型与独立 Worker 集成 |
| 浏览器回归 | `npm run test:browser` 共 66 项通过，覆盖桌面和窄屏、键盘、打印、离线 HTML、关系图及管理后台 |
| 历史版本兼容 | 本机 v1 到 v6 均可读取。旧版缺少 Schema 时沿用旧约束。恢复版本时创建新记录，过期编辑不能覆盖较新的配置 |
| 测试隔离 | 试跑未保存指令、按负责人和单 KR 选择、仅例会、完整报告、同条件两版对比、错误证据、超时手动继续、预览权限及正式报告不变均已覆盖 |

自动化用例使用隔离数据库与模拟接口。浏览器中的发布操作只影响临时测试库。本次未向真实模型发送业务数据，未同步真实飞书或发布本机业务报告。服务商未返回 Token 用量时界面显示“—”。使用方法见 [系统指令](README.md#v21-系统指令)。

# V1 验证记录

日期：2026-10-26。

| 检查                         | 结果                                         |
| ---------------------------- | -------------------------------------------- |
| TypeScript 类型检查          | 通过：`npm run typecheck`                    |
| Next.js 生产构建             | 通过：`npm run build`                        |
| 单元及数据库/Worker 集成     | 10 项通过：`npm test`                        |
| 浏览器交互及布局             | 6 项通过：Playwright + 本机缓存 Chromium     |
| 原始 DEMO                    | 保留原文件；公开页面模板单独提取至 `assets/` |
| Docker Compose 实际启动      | 未验证；开发机无 Docker                      |
| 真实飞书授权、表结构、分页   | 未联调；未提供应用凭证                       |
| 真实模型服务                 | 未联调；未提供模型配置和 API key             |
| Linux、域名、HTTPS、备份恢复 | 已提供部署说明，需在目标环境验收             |

自动化覆盖共享 KR、多父级与孤立分组、真实零值、循环/悬空引用、字段改名和类型变化、分页、同步版本变化重试、代填、空日志、无进展、独立日志去重、周期边界、零分母、凭证加密及篡改检测、密码校验、HTML/JSON 转义、模型限流/无效 JSON/错误证据、登录退出、管理员接口鉴权、密钥不回显、单同步任务约束、显式发布与旧快照保留。

独立 Worker 测试通过本机测试模型 HTTP 服务完成实际队列领取和草稿保存，并确认不自动发布；失去心跳的任务标记为中断。

浏览器验证公开关系图搜索/筛选/缩放/详情/页签状态、后台登录及五页导航、受保护报告预览、1440/950/620/390 宽度的报告布局和打印样式。截图保存在 `test-results/`，日志及原始数据只存在于隔离测试数据库。

所有飞书和模型网络测试均使用测试替身；数据库集成使用 PGlite PostgreSQL 运行库，不替代目标 PostgreSQL/Docker 环境验收。正式应用没有默认管理员密码，也不自动导入 DEMO 历史业务数据。
