# D01 · 001–010 旧库与周五统计基线

[总方案第 2 节](DATABASE-REFACTOR-PLAN.md) · [验收记录](database-tasks/D01.md) · [两期输入与人工预期](../tests/database-fixtures.ts) · [单独复算](../tests/database-baseline.test.ts) · [旧库构造](../tests/database-v10.ts)

以下时间均为北京时间。所有记录均为模拟数据。测试按独立给定的时刻筛选日志，只用现有 `statistics` 核对计数。周五定时采集、正式统计、复核与发布是后续验收目标。

## 如何独立复跑

在项目根目录使用已有依赖。第一条命令只用系统临时目录内的 PGlite，不开端口。第二条中的原 V2.1 升级测试会给自己的 PGlite 分配临时端口。均不加载项目环境文件。

```sh
env -i PATH="$PATH" HOME="$HOME" TMPDIR="$TMPDIR" TZ=UTC node --import tsx --test tests/database-baseline.test.ts
env -i PATH="$PATH" HOME="$HOME" TMPDIR="$TMPDIR" TZ=Asia/Shanghai node --import tsx --test tests/core.test.ts tests/schedule-time.test.ts tests/meeting-focus.test.ts tests/upgrade.test.ts
```

Node 24.20.0 下新增 6 项通过，切换为 `TZ=America/New_York` 仍为 6 项通过。上述 29 项旧测试通过。完整 `npm run typecheck`、`npm test`、`npm run build` 和 `npm run test:browser` 的隔离副本结果及已有失败以 [D01 实际交接](database-tasks/D01.md#实际交接) 为准。浏览器测试使用独立构建与空闲的 `OKR_BROWSER_PORT`、`OKR_BROWSER_DB_PORT`，不复用运行中的服务。

## 固定样例与人工复算

`weeklySnapshot(1)` 和 `weeklySnapshot(2)` 各模拟周五 07:00 启动、07:05 读完。两个区间分别为 **[12 月 4 日 07:00，12 月 11 日 07:00)** 和 **[12 月 11 日 07:00，12 月 18 日 07:00)**。各 168 小时。跨年反例从 2026 年 12 月 25 日 07:00 到 2027 年 1 月 1 日 07:00，元旦 06:59:59.999 仍在期内，07:00 进入下一期。

第一期 A、B、C 进行中，X 已结束。A 挂 o1、o2，由 p1、p3 负责。B 由 p2 负责，p1 与 p2 同名。C 无负责人，主表进度 80%。下一期 A 转给 p2，B 结项，新增 D 由 p3 负责。原始编号和时间取自 `logEvidence`，期望表 `expectedCoverage` 逐项手写。

| 试算或筛选 | 有效独立日志 | 已填 | 未填 | 已填 / 应填 | 填写率 |
| --- | --- | --- | --- | --- | --- |
| 12 月 11 日 00:00，日同步试算 | start、sunday | A | B、C | 1/3 | 33.3% |
| 12 月 11 日 07:00 截止 | start、sunday、shared | A、B | C | 2/3 | 66.7% |
| 12 月 18 日 07:00 截止 | cutoff、saturday、next | A、C、D | 无 | 3/3 | 100.0% |
| 只取 12 月 5 日周六，进行中 | 无 | 无 | A、B、C | 0/3 | 0.0% |
| 第一期改筛“暂停” | 无 | 无 | 无 | 0/0 | 空值，显示“无应填” |

- 12 月 4 日 06:59:59.999 的 previous 属于前一期。07:00 的 start 和周日“无进展”均计入 A。周六 blank 仅含空白，closed 属于 X。另一周的周六有有效日志 saturday。
- 协助人 p4 在 12 月 11 日 06:59:59.999 代填 shared，关联 A 和 B。A 有 3 条、B 有 1 条，去重后共 3 条。C 恰好 07:00 填写 cutoff，第一期快照虽已读到，统计与 AI 输入都应排除。
- 应填按真实 KR 和状态筛选。已填至少有一条去空白后有效正文。现有算法按记录 ID 去重日志，数值为 `Math.round(已填 / 应填 * 1000) / 10`。两期发布且可比时，按未舍入比例差 `(1 − 2/3) × 100` 得到上升 33.3 个百分点。
- **误算反例**　同一组第一期有效日志换用第二期的图，应填变为 A、C、D，仅 A 已填，得到 1/3、33.3%，A 归 p2。正确应填为 A、B、C，2/3、66.7%，A 归 p1、p3。只校验分母 3 查不出这个错误。

## 旧按日报告与时间证据

[现有周期](../lib/schedule-time.ts) 按上海日期取值，[原统计](../lib/reports.ts) 首尾日均计入。固定同一份 12 月 11 日 07:05 快照，按日查询结果如下。

| 旧查询 | 起止日期 | 已填 / 应填 | 独立日志 |
| --- | --- | --- | --- |
| 上个自然周 | 11 月 30 日至 12 月 6 日 | 2/3 | previous、start、sunday |
| 当前自然周 | 12 月 7 日至 13 日 | 3/3 | shared、cutoff |
| 按日近七天 | 12 月 5 日至 11 日 | 3/3 | sunday、shared、cutoff |
| 手工范围，进行中 | 12 月 5 日至 6 日 | 1/3 | sunday |
| 同一范围，已结束 | 12 月 5 日至 6 日 | 1/1 | closed |

[旧映射](../lib/feishu.ts) 校验日志 date 为类型 5，要求 krIds、author、body。模拟映射刻意把相差 1 毫秒的时间写入原字段，便于验证精度损失。原值 `raw.logs[].fields.date` 分别对应 UTC 12 月 10 日 22:59:59.999 和 23:00:00.000。经上海时区规范化后，[ProgressLog.date](../lib/types.ts) 均为 `2026-12-11`。旧近七天漏掉起点 start，又把截止时的 cutoff 纳入。日历日期和字段类型本身不能证明首次有效填写时刻。

**上线前待核验**　尚未访问真实飞书。需核对表和字段 ID、业务含义、原值单位、时区与精度，实测新建空行、首次录入有效正文、补选业务日期、后续编辑，确认是否能追溯当时正文与 KR 关联。模拟 `filledAt` 仅是测试依据。原始业务日期、创建时间、最后修改时间、读源起止与入库时间各自保留，不能互相代替。

| 独立反例 `timingExamples` | 归期及处理预期 |
| --- | --- |
| dateOnly 只有周五日期 | 无法判定前后两期的影响时列为证据缺口。保留按日报告与读图，禁止补成午夜或出具 0%。 |
| blank 于 06:59 建空行，07:01 首次填正文，业务日期选前一天 | 只进下一期。 |
| edited 于 06:57 有有效正文，07:02 又编辑 | 仍归原期一次。缺少原文版本时须标明缺口。 |
| omitted 于 06:58 已有效填 C，09:00 才采到 | 有原期证据才可另存 3/3 的更正版，原版 2/3 保留，需重新复核。仅凭后续发现时间不能更正。 |

## 旧库关联与复核目标

`seedV10(db)` 在空的隔离库中复用原 [seedV21](../tests/v21.ts)，随后仅追加 005–010。调用前在测试进程生成随机的 `APP_ENCRYPTION_KEY`，按 [基线用例](../tests/database-baseline.test.ts) 运行即可。每次生成独立 UUID，返回以下标识供后续迁移前后对照。测试关闭源库后复制冷备，从冷备恢复，分别重新打开并比较 `v10Links(db)` 和迁移清单，最后清理临时目录。

| 关联 | 核对依据 |
| --- | --- |
| 来源与当前图 | source_id 关联 first_id 与 graph_id 两个快照，app_state.snapshot_id 指向第二个 graph_id。 |
| 旧报告与发布 | 原 V2.1 报告仍引用 [run.snapshotId](../tests/fixtures.ts)。publication_id 由 admin_id 发布 published_id。 |
| 重点修订和草稿 | edit_id 从 published_id 指向 current_id，app_state.report_id 已切换。风险由空改为“人工核对”，没有第二次发布事件。draft_id 从未发布。 |
| 私有数据 | member_id 关联 conversation_id、message_id 和 memory_id。业务人员 p1 至 p4 与站内账号分开。 |

[旧重点接口](../lib/api.ts) 的保存会直接切换公开报告，[原集成测试](../tests/integration.test.ts) 覆盖该行为。下表是**第一期后续复核验收的人工对照**，与库中的旧 V2.1 报告分开。

| 项目 | AI 初稿 | 首次保存 | 再次保存并预览 | 始终只读的原文和关联 |
| --- | --- | --- | --- | --- |
| A 摘要 | 原型已完成 | 原型已完成，验证待办 | 原型完成，联合验证待安排 | p1 的 start“完成原型”、p3 的 sunday“无进展”、p4 的 shared“联合验证仍需测试环境” |
| A 分析 | 资源待定 | 待提供环境 | 联合验证需要测试环境 | A、原始进度、上述 3 条证据 |
| B 摘要 | 联合验证待办 | 尚缺环境 | 测试环境待协调 | p4 的 shared“联合验证仍需测试环境” |
| B 分析 | 存在阻塞风险 | 有资源依赖 | 环境到位前验证可能推迟 | B、原始进度、shared |
| 会议重点 | 协调资源 | 协调测试环境 | 确认 A、B 联合验证的测试环境 | A、B 和 shared |
| 统计与未填 | 2/3，66.7%，未填 C | 同左 | 同左 | 3 条独立日志，计划区间、填写时刻、作者、所属关系均不变 |

两次保存均只产生待复核稿。成员在首发前无本期可见数据，确认预览版本后才可见第二次修订。发布后再编辑须继续展示旧发布版，直至新版本再次确认。零点同步不生成周稿。
