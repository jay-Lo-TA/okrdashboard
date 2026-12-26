# Windows 部署说明

本文最初为 OKR Dashboard V1 整理。2026-12-26 更新了对话首页的登录和验收说明。第 6 节仅保留旧版迁移记录。

本文按“在另一台 Windows 11 电脑上长期运行，局域网内其他电脑通过浏览器访问”编写。使用 Docker Desktop 的 WSL 2 后端和 **Linux 容器**，容器内运行 Web、Worker 和 PostgreSQL 18。Windows 不需要另装 Node.js、npm 或 PostgreSQL。

当前仓库已核对启动、迁移、认证与数据持久化配置；本说明尚未在你的目标 Windows 机器上实际验收。最后一节提供验收清单。

## 1. 准备 Windows 电脑

- 推荐至少 4 核 CPU、8 GB 内存、20 GB 可用磁盘空间；这是本项目部署建议，不是 Docker 官方最低要求。
- 在 BIOS/UEFI 中启用硬件虚拟化，安装并更新 WSL 2。
- 安装 Docker Desktop，启用 `Use the WSL 2 based engine`，保持 Linux containers 模式。
- 电脑需要能访问 npm、Docker 镜像仓库、飞书 API 和所选模型 API。
- 为电脑设置固定局域网 IP，或在路由器中设置 DHCP 地址保留。

管理员 PowerShell 中执行（安装/更新后按提示重启）：

```powershell
wsl --install
wsl --update
wsl --status
```

启动 Docker Desktop，待引擎就绪后，在普通 PowerShell 中检查：

```powershell
docker version
docker compose version
docker info --format '{{.OSType}}'
```

最后一条应输出 `linux`。安装条件和受支持的 Windows 版本以 [Docker 官方 Windows 安装文档](https://docs.docker.com/desktop/setup/install/windows-install/) 为准。

**如果目标机器是 Windows Server：** 不使用本说明的 Docker Desktop 安装路线。Docker Desktop 不支持 Windows Server，建议在 Hyper-V 的 Linux 虚拟机中安装 Docker Engine，沿用项目 README 的 Linux 部署流程。参见 [Docker 官方说明](https://docs.docker.com/desktop/troubleshoot-and-support/faqs/windowsfaqs/)。

## 2. 复制项目

建议目标目录为 `C:\apps\okr-dashboard`，后续 PowerShell 命令均在此目录执行：

```powershell
Set-Location C:\apps\okr-dashboard
```

复制源代码时保留 `package-lock.json`、Dockerfile、compose.yaml、`.dockerignore`、`.env.example` 以及 `app/`、`assets/`、`public/`、`lib/`、`migrations/`、`scripts/` 等目录。整份源码复制即可，`tests/` 可保留，不会自动运行。

不要复制 Mac 的 `node_modules/`、`.next/` 或 `.env` 作为 Windows 运行环境。依赖和产物由 Docker 在 Linux 容器中重新构建。不要将 `.local/` 数据库目录作为 PostgreSQL 数据目录直接使用。第 6 节的旧版导出脚本会遗漏对话首页数据。

`.dockerignore` 已排除 `.local/`、`.env`、备份和依赖目录，避免本机调试数据及密钥进入镜像。数据迁移文件也不要放进源码构建目录。

## 3. 生成部署配置

下面示例 IP 为 `192.168.1.50`，请替换为 Windows 电脑的实际局域网地址。外部端口使用 `3100`，容器内部仍为 `3000`。

**只在新部署且尚无 `.env` 时运行此段。升级、重启不能重新生成加密密钥。**

```powershell
if (Test-Path .env) { throw '.env 已存在，请先检查现有配置，不要覆盖密钥。' }
function New-RandomHex {
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $bytes = New-Object byte[] 32
        $rng.GetBytes($bytes)
        return ([BitConverter]::ToString($bytes)).Replace('-', '').ToLowerInvariant()
    } finally { $rng.Dispose() }
}
$dbPassword = New-RandomHex
$appKey = New-RandomHex
$settings = @"
POSTGRES_PASSWORD=$dbPassword
APP_ENCRYPTION_KEY=$appKey
APP_ORIGIN=http://192.168.1.50:3100
WEB_BIND_ADDRESS=0.0.0.0
WEB_PORT=3100
ADMIN_USERNAME=admin
"@
[IO.File]::WriteAllText((Join-Path $PWD '.env'), $settings, [Text.UTF8Encoding]::new($false))
Remove-Variable dbPassword, appKey, settings
```

变量说明：

| 变量 | 含义 |
| --- | --- |
| `POSTGRES_PASSWORD` | 随机十六进制数据库密码；Compose 自动构造容器内数据库地址 |
| `APP_ENCRYPTION_KEY` | 64 位十六进制主密钥，用于解密已保存的飞书和模型凭证 |
| `APP_ORIGIN` | 浏览器实际访问地址，包含协议、IP/域名及端口 |
| `WEB_BIND_ADDRESS` | `0.0.0.0` 允许网络访问；仅本机使用时改为 `127.0.0.1` |
| `WEB_PORT` | Windows 对外端口，本例 `3100` |
| `ADMIN_USERNAME` | 创建/重置管理员时使用的用户名 |

Compose 会将 `DATABASE_URL` 设置为容器内部的 `db:5432/okr`，此路线无需手动填写。数据库端口不会映射到 Windows 或局域网。

管理员必须用与 `APP_ORIGIN` 完全一致的地址访问。例如配置了局域网 IP，就用 `http://192.168.1.50:3100/admin`；用 `localhost` 登录或保存可能提示“请求来源不匹配”。

已有正式 PostgreSQL 数据库的备份和更新见第 7、8 节。第 4 节只适用于全新安装。

## 4. 全新安装与首次登录

```powershell
docker compose build migrate
if ($LASTEXITCODE -ne 0) { throw '构建失败，请先处理错误。' }
docker compose up -d db
docker compose run --rm migrate
if ($LASTEXITCODE -ne 0) { throw '数据库迁移失败，请先处理错误。' }
```

创建管理员，密码至少 12 个字符。下面通过临时环境变量传入，不把密码写入 `.env` 或命令文本：

```powershell
$password = Read-Host '设置管理员密码（至少 12 个字符）' -AsSecureString
try {
    $env:ADMIN_PASSWORD = [Net.NetworkCredential]::new('', $password).Password
    docker compose run --rm --no-deps -e ADMIN_PASSWORD web npm run admin:create
    if ($LASTEXITCODE -ne 0) { throw '管理员创建失败。' }
} finally {
    Remove-Item Env:ADMIN_PASSWORD -ErrorAction SilentlyContinue
    Remove-Variable password -ErrorAction SilentlyContinue
}
docker compose up -d web worker
docker compose ps -a
Invoke-RestMethod http://localhost:3100/api/health
```

健康接口应返回 `ok: True`；`db`、`web`、`worker` 应在运行，`migrate` 执行完成后退出码为 0 是正常状态。

打开 `http://192.168.1.50:3100/admin`，使用刚设置的账号密码登录。正式安装没有默认管理员，也不会自动导入 DEMO 数据。

首次配置顺序：

1. 数据源：填写飞书应用和 Base/Wiki，测试连接、选择表与字段，点击保存配置。
2. 同步记录：手动拉取，确认成功后检查关系图。
3. 在「AI 模型」中选择服务商、模型及 API key，保存后测试连接。为首页单独选定一个版本并点击「设为默认对话模型」。
4. 系统指令：核对初版指令及输出结构，点击保存系统指令。
5. 报告管理：生成草稿、预览、发布。发布后可在前台编辑例会重点。
6. 在「成员管理」分配账号和初始密码。成员首次登录时须自行改密，然后进入对话首页。

从另一台电脑迁移通常不需要因 Windows 地址变化修改飞书回调 URL：本项目使用企业自建应用凭证直接读取 API。但新机器仍须能访问飞书，且应用对 Base 的授权必须有效。

## 5. 允许局域网访问与日常运行

项目根目录的 `启动服务.bat` 用于本地测试环境（`npm run dev:local`），不是本节的 Docker 正式部署入口。正式部署使用下方的 Compose 启停命令；更新代码按第 8 节重新构建。

如果 Windows 防火墙阻止访问，可在管理员 PowerShell 中添加仅限专用网络、同子网访问的规则：

```powershell
New-NetFirewallRule -DisplayName 'OKR Dashboard LAN 3100' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 3100 -Profile Private -RemoteAddress LocalSubnet
```

仅在可信公司网络中将网卡设置为“专用网络”。其他电脑通过浏览器访问配置的站点地址。登录后可查看团队关系图和已发布日志，个人对话和记忆仅本人可见。只有管理员可进入后台。

如需互联网访问，应配置 HTTPS 域名和反向代理，将 `APP_ORIGIN` 改为对应 HTTPS 地址；不直接把本说明的 HTTP 端口映射到公网。

```powershell
# 查看运行状态与最近日志
docker compose ps -a
docker compose logs --tail=100 web worker migrate

# 普通服务重启
docker compose restart web worker

# 停止 / 再次启动
docker compose stop web worker
docker compose up -d
```

修改 `.env` 后，用 `docker compose up -d --force-recreate web worker` 重新创建容器，使变量生效；`restart` 不会重新加载环境变量。已有数据库卷初始化后，仅修改 `POSTGRES_PASSWORD` 不会修改数据库中的真实密码，不能把它当作改密操作。

设置 Docker Desktop 登录时启动，Windows 接通电源时关闭自动睡眠。`restart: unless-stopped` 在 Docker 引擎启动后恢复服务；手动停止的服务需再执行启动命令。Docker Desktop 的登录启动不等于无人登录时可提供服务；若要求断电重启后无人值守运行，使用可自动启动的 Linux 虚拟机/服务器部署方案。

## 6. 将 Mac 数据迁移到 Windows（旧版记录）

> **对话首页版本请勿使用本节脚本。** 旧版逐表导出清单遗漏 `conversations`、`chat_messages`、`memories` 和 `chat_limits`，无法完整迁移。旧表结构也不能跨版本直接导入。本次只验证了临时 PGlite 旧库副本升级与恢复，未验证 Mac 到 Windows 的跨库迁移。下文为旧版操作记录。

迁移范围：数据源及字段映射、模型、系统指令的全部版本、快照、任务历史、报告、发布记录和人工修改日志。管理员账号保留，但登录会话不迁移。导入后定时生成暂时关闭，核对后自行启用。

Mac 目前使用 `.local/postgres` 中的 PGlite，不能将这个目录直接挂给正式 PostgreSQL。下面通过当前 Mac 本地数据库连接导出逻辑 SQL，在 Windows 新数据库中导入。整个切换期间不要再修改 Mac 后台数据，也不要两台机器同时启用定时生成。

### 6.1 在 Mac 导出

1. 在 Mac 后台关闭定时生成，等待所有同步、报告任务完成。
2. 保持 Mac 测试服务运行，以便连接本地数据库；不要点击生成或保存配置。
3. 在 Mac 项目根目录的终端执行以下命令。它只读取本地数据库，导出到已被构建忽略的 `.local/`。

```bash
node --input-type=module <<'NODE'
import pg from 'pg';
import { writeFile, copyFile, chmod } from 'node:fs/promises';
const tables = ['admins', 'configurations', 'snapshots', 'jobs', 'reports', 'app_state', 'publications', 'report_schedule', 'report_batches', 'report_focus_edits'];
const c = new pg.Client({ connectionString: 'postgres://postgres:postgres@127.0.0.1:55440/postgres' });
await c.connect();
try {
  await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const active = await c.query("SELECT id FROM jobs WHERE status IN ('queued','running') LIMIT 1");
  if (active.rows.length) throw new Error('还有未完成任务，请等待完成后再导出');
  const checks = tables.filter(t => t !== 'app_state').map(t => `EXISTS(SELECT 1 FROM ${t})`).join(' OR ');
  let sql = `BEGIN;\nSET LOCAL standard_conforming_strings=on;\nDO $$ BEGIN IF ${checks} THEN RAISE EXCEPTION 'Target database must be empty'; END IF; END $$;\nDELETE FROM app_state;\n`;
  for (const table of tables) {
    const { rows: [{ data }] } = await c.query(`SELECT coalesce(json_agg(t), '[]'::json) AS data FROM ${table} t`);
    const json = JSON.stringify(data).replaceAll("'", "''");
    sql += `INSERT INTO ${table} SELECT * FROM json_populate_recordset(NULL::${table}, '${json}'::json);\n`;
  }
  sql += "UPDATE report_schedule SET config=jsonb_set(config,'{enabled}','false'::jsonb),next_run_at=NULL;\nCOMMIT;\n";
  await c.query('COMMIT');
  await writeFile('.local/windows-migration.sql', sql, { mode: 0o600 });
  await copyFile('.local/encryption-key', '.local/windows-app-encryption-key.txt');
  await chmod('.local/windows-app-encryption-key.txt', 0o600);
  console.log('已导出 SQL 和主密钥文件，请通过受保护方式传输。');
} finally { await c.end(); }
NODE
```

这两个文件包含业务数据、密码哈希和用于解密凭证的主密钥，应通过受保护方式传输。不要上传代码仓库或发送到公开渠道。

### 6.2 在 Windows 导入

将上面的两个文件放到源码目录之外，例如 `C:\okr-transfer\`。先完成第 2、3 节，再在项目目录执行：

```powershell
$oldKey = (Get-Content C:\okr-transfer\windows-app-encryption-key.txt -Raw).Trim()
if ($oldKey -notmatch '^[a-fA-F0-9]{64}$') { throw '原主密钥格式不正确。' }
$settings = (Get-Content .env -Raw) -replace '(?m)^APP_ENCRYPTION_KEY=.*$', "APP_ENCRYPTION_KEY=$oldKey"
[IO.File]::WriteAllText((Join-Path $PWD '.env'), $settings, [Text.UTF8Encoding]::new($false))
Remove-Variable oldKey, settings

docker compose build migrate
if ($LASTEXITCODE -ne 0) { throw '构建失败。' }
docker compose up -d db
docker compose run --rm migrate
if ($LASTEXITCODE -ne 0) { throw '迁移建表失败。' }
docker compose cp C:\okr-transfer\windows-migration.sql db:/tmp/windows-migration.sql
if ($LASTEXITCODE -ne 0) { throw 'SQL 复制失败。' }
docker compose exec -T db psql -U okr -d okr -v ON_ERROR_STOP=1 -f /tmp/windows-migration.sql
if ($LASTEXITCODE -ne 0) { throw '导入失败，请检查日志，不要启动业务服务。' }
docker compose exec -T db rm /tmp/windows-migration.sql
```

目标须为刚迁移建表的空数据库，不能先创建管理员或添加业务数据。SQL 会拒绝导入非空数据库，并在事务中执行。

导入成功后，执行第 4 节的“创建管理员”密码设置片段，将 Mac 调试账号的密码改为正式强密码，再执行 `docker compose up -d web worker`。核对数据源、映射、全部模型、快照、已发布报告和人工修改记录。重新测试飞书及模型连接，确认原主密钥能正常解密凭证。迁移过来的本机模拟模型地址 `127.0.0.1:3101` 在正式容器中不可用，报告请选择真实模型。

确认切换后，停止 Mac 测试服务；Windows 按需重新启用定时生成。保留 Mac 原始数据作为切换前备份，迁移 SQL 和密钥文件移入受保护备份位置。

## 7. 正式数据库备份和恢复

备份至少包括：数据库备份文件、`.env`（特别是原 `APP_ENCRYPTION_KEY`）、对应版本源码。Docker 命名卷 `postgres_data` 保存实际数据库，容器重建不会删除它。不要执行 `docker compose down -v`，该命令会删除数据库卷。

### 备份

在 Windows 项目目录执行。先在后台关闭定时任务并等待进行中任务完成，再备份；之后可按需恢复定时设置。

```powershell
New-Item -ItemType Directory -Force backups | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
docker compose exec -T db pg_dump -U okr -d okr -Fc -f /tmp/okr.dump
if ($LASTEXITCODE -ne 0) { throw '备份失败。' }
docker compose cp db:/tmp/okr.dump "backups/okr-$stamp.dump"
if ($LASTEXITCODE -ne 0) { throw '备份复制失败。' }
Copy-Item .env "backups/env-$stamp.txt"
docker compose exec -T db rm /tmp/okr.dump
```

采用容器内文件加 `docker compose cp`，避免旧 PowerShell 对二进制重定向的编码处理损坏备份。PowerShell 7.4 才更改原生命令二进制输出重定向行为，参见 [Microsoft 官方说明](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_Redirection)。备份目录含密钥，限制访问，并另存一份到受保护的其他设备。

### 恢复

以下操作会替换目标数据库内容，先备份当前库。将文件名替换为实际备份文件；恢复前保证 `.env` 使用备份对应的原主密钥。若当前服务已运行，先关闭定时并等待任务结束。

```powershell
docker compose stop web worker
docker compose up -d db
docker compose cp .\backups\okr-实际时间.dump db:/tmp/okr-restore.dump
if ($LASTEXITCODE -ne 0) { throw '备份复制失败。' }
docker compose exec -T db pg_restore -U okr -d okr --clean --if-exists --single-transaction --exit-on-error /tmp/okr-restore.dump
if ($LASTEXITCODE -ne 0) { throw '恢复失败，保持业务服务停止并检查原因。' }
docker compose exec -T db psql -U okr -d okr -v ON_ERROR_STOP=1 -c "UPDATE report_schedule SET config=jsonb_set(config,'{enabled}','false'::jsonb),next_run_at=NULL;"
if ($LASTEXITCODE -ne 0) { throw '暂停定时任务失败。' }
docker compose exec -T db rm /tmp/okr-restore.dump
docker compose run --rm migrate
if ($LASTEXITCODE -ne 0) { throw '迁移失败。' }
docker compose up -d --force-recreate web worker
```

恢复后检查健康接口、后台登录和原报告，核对完毕再启用定时生成。保留备份对应版本源码；数据库结构若有后续升级，不要随意降级镜像。

## 8. 更新应用

1. 暂停定时生成，等待运行中任务完成，执行第 7 节备份。
2. 保留 `.env`、数据库卷和原 Compose 项目名，另存旧版源码。使用完整的新版源码树构建，确认原来的 `app/route.ts` 没有残留，否则它会与新版 `app/page.tsx` 占用同一路径。
3. 按顺序执行，任何一步失败都停止下一步：

```powershell
docker compose stop web worker
docker compose build migrate
if ($LASTEXITCODE -ne 0) { throw '构建失败。' }
docker compose run --rm migrate
if ($LASTEXITCODE -ne 0) { throw '数据库迁移失败。' }
docker compose up -d --force-recreate web worker
docker compose ps -a
Invoke-RestMethod http://localhost:3100/api/health
```

升级后按第 9 节检查身份和权限。若只有问答异常，保留新版登录和团队看板，避免把允许匿名访问的旧版网站重新开放。

不要在 Windows 上执行 `npm run dev:local` 作为正式部署，也不要在有当前服务占用端口时运行默认浏览器测试。部署验收无需运行 `tests/`。

## 9. 故障排查与验收

| 现象 | 检查方法 |
| --- | --- |
| Docker 无法连接 | Docker Desktop 是否启动、WSL 是否正常、容器模式是否为 Linux |
| 构建失败 | 看 `docker compose build migrate` 输出；检查镜像仓库和 npm 网络访问 |
| `migrate` 退出码为 0 | 正常，一次性数据库迁移任务已完成 |
| 只有本机能访问 | 检查绑定地址、Windows 专用网络防火墙、局域网 IP 和端口 |
| 登录/保存报请求来源不匹配 | 浏览器地址与 `APP_ORIGIN` 是否完全一致；修改后重新创建容器 |
| 密钥解密失败 | 是否沿用 Mac/备份对应的原主密钥，不要重新随机生成 |
| 数据库认证失败 | 已有卷的真实数据库密码是否与 `.env` 一致 |
| 任务一直排队 | `docker compose logs --tail=100 worker`，确认 Worker 正在运行 |
| 重启后站点不可访问 | Docker 是否已启动、电脑是否睡眠、手动停止后是否重新启动容器 |
| 飞书权限错误 | 检查应用发布、读取权限与 Base 授权；Windows 部署不会替代飞书授权 |

交付前逐项验收：

- [ ] 本机健康检查通过。另一台电脑未登录需先登录，成员可查看看板且看不到后台入口，管理员可进入后台。
- [ ] 成员使用分配的账号完成改密、提问、追问和来源跳转。换号后无法打开前一账号的会话和记忆。
- [ ] 管理员使用正式密码，数据源、字段映射和系统指令刷新后保留。
- [ ] 飞书同步成功；部门、周期名称正确，进度显示三位小数。
- [ ] 真实模型生成草稿成功，预览后发布，团队看板更新。
- [ ] 前台例会重点编辑确认成功，数据库保留修改记录。
- [ ] Web/Worker 重启后配置和已发布报告仍在。
- [ ] Windows 重启并启动 Docker 后服务恢复；明确是否需要人工登录。
- [ ] 已做数据库和主密钥备份，并在隔离环境演练恢复。

本次已检查 Compose YAML 结构、端口默认值及构建排除项；文档中的 Mac 导出 SQL 已在临时 PGlite 数据库中验证外键、中文/引号/换行、JSON 数据保留、非空目标拒绝和未完成任务拒绝。没有对当前业务数据库执行导入或迁移。

Windows PowerShell 命令、Docker 镜像构建及 PostgreSQL 18 实际导入尚未在目标机器执行。真实飞书同步、模型调用和 Windows 防火墙/重启行为，也需要在目标 Windows 机器上完成以上验收。
