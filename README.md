# 飞牛 fnOS 第三方应用包

FnDepot 应用源使用 [`fnpack.json`](https://raw.githubusercontent.com/shenbourne/fnOS-Appstore/main/fnpack.json)。

## Live-Monitor

直播监控 `1.4.1` 支持查看哔哩哔哩、虎牙、斗鱼和抖音的直播状态、接收开播推送和查询历史记录。通过 FnDepot 安装，或[下载 `live-monitor-1.4.1.fpk`](https://raw.githubusercontent.com/shenbourne/fnOS-Appstore/main/packages/live-monitor-1.4.1.fpk)后在飞牛应用中心手动安装。需启用 Docker，并预留宿主机 `8089` 端口。

`1.4.1` 将飞牛桌面入口改为官方 `type: "iframe"` 配置，点击「直播监控」默认在 fnOS 独立应用窗口打开，而不是在浏览器新标签页打开。本版发布包统一使用平台已注册的应用身份 `live-monitor`（`appname=live-monitor`、`desktop_applaunchname=live-monitor.main`），使用支持签名的 fnpack 1.3.4+ 与本机开发者证书进行真实签名，并继续使用 Docker 命名卷 `fnos-live-monitor-data`，老用户可原地升级并保留数据。

`1.4.0` 新增 KOOK 机器人与企业微信应用消息通知渠道；通知渠道弹窗改为带图标的胶囊单选组并在编辑时锁定渠道类型；渠道列表改用启停开关；推送投递日志支持按渠道、事件、结果和主播组合筛选；Web 品牌标题统一为「直播监控」。本版继续使用应用键 `apps.live-monitor`、`appname=live-monitor`、`desktop_applaunchname=live-monitor.main` 与 Docker 命名卷 `fnos-live-monitor-data`，老用户可原地升级并保留数据。

`1.3.3` 将历史页的开播规律改为日历热力图，默认显示全部历史，跨天直播的两个时段共用一条 24 小时轨道。概览直播卡片可直达历史页，甘特图突出午夜线并将当前时间线延伸至表头。

`1.3.2` 重排 Web 与微信小程序主播历史页，恢复概览页正在直播主播卡片并显示平台、标题和已播时长，固定 `shenbourne/live-monitor:1.3.2` 多架构镜像，并继续使用 Docker 命名卷 `fnos-live-monitor-data`。

`1.3.0` Web 和微信小程序新增开播记录甘特图模式与主播五视图历史日历，后端支持时间范围重叠查询与签名代理图，固定 `shenbourne/live-monitor:1.3.0` 多架构镜像，并继续使用 Docker 命名卷 `fnos-live-monitor-data`。

`1.2.3` 修复 FnDepot 原地升级时旧版向导配置残留导致继续运行旧版镜像的问题，直接锁定 `1.2.2` 多架构镜像，并保留 Docker 命名卷 `fnos-live-monitor-data` 持久化数据。

`1.2.2` 修复直播间列表开播状态列固定宽度与垂直对齐问题，适配后端跨源 JSON 登录，新增浏览器扩展，并支持小程序与浏览器扩展双端一键粘贴和导出 `lmcfg://` 连接配置。继续使用 Docker 命名卷 `fnos-live-monitor-data` 持久化数据。

`1.2.1` 将抖音检测改为串行（并发 1，请求间随机等待 3–6 秒），首个风控错误触发冷却，手动批量认证遇风控即熔断。自动引导访客 `ttwid` 并通过 `Set-Cookie` 滚动维护。Web 和微信小程序明确提示平台风控受限，小程序支持快捷更新平台 Cookie。

`1.2.0` 新增微信小程序 Bearer 会话鉴权和签名图片代理 `/api/v1/proxy/image`，继续使用 Docker 命名卷 `fnos-live-monitor-data` 持久化数据。

`1.1.1` 修复 fnOS 安装时创建数据目录失败（code 10237），改用 Docker 命名卷并沿用镜像内置的非 root 用户权限。

`1.1.0` 启用方案 A「信号播放核」品牌标志和透明圆角图标，支持统一设置检测间隔和超时，显示下播时间，点击上次检测时间可手动刷新，并修复 Docker 多架构构建。

安装向导可填写访问密码（可选）。启动后从飞牛桌面点击「直播监控」会在 fnOS 独立应用窗口内打开，也可访问 `http://飞牛IP:8089`。容器监听 `8080`，SQLite 数据库和加密密钥持久化在 Docker 命名卷 `fnos-live-monitor-data`，升级前请备份该卷。

从使用宿主机目录保存数据的旧版本升级时，旧数据不会自动迁移到新卷；请先备份数据库和加密密钥，再将两者一并迁移到新卷。

默认镜像为 Docker Hub `shenbourne/live-monitor:1.4.1`，固定多架构 OCI 索引 `sha256:b502bf12dc25235992ae5d7f5498e3c8998ab97543e772ea3be25a7bbda07033`，支持 Linux amd64（`sha256:e6546c5aa55f7ebf8890b4ac94bdaffb978c9bfa3c2d14b3db6f49d8aa1d80a0`）和 arm64（`sha256:4095b515635d1e634a19f155e1076c23d7c826526ffbf15b482c27386238e2a1`）。

打包模板位于 `packages/live-monitor/`。需使用支持签名的 fnpack 1.3.4 或更高版本，并提前通过 fnpack 导入本机开发者证书；在仓库根目录执行 `fnpack build -d packages/live-monitor` 进行真实签名（禁止使用 `--nosign`）。Linux 版 fnpack 会直接生成 LF 的 `manifest` 与 `0755` 的 `cmd/` 脚本；若在其他平台打包，需先确认包内 `manifest` 为 LF、脚本权限正确且 `META-INF` 签名完整，再将产物保存为 `packages/live-monitor-1.4.1.fpk`。`scripts/fix-perms.py <fpk>` 仅补齐外层 `cmd/` 脚本权限，不改写 `manifest`、`app.tgz`、`checksums.json` 或签名文件。

## PostgreSQL + pgAdmin 飞牛 fnOS 应用包

基于官方 `postgres:17-alpine` 与 `dpage/pgadmin4` 镜像的 fnOS `.fpk` 应用包，一个包同时包含数据库和可视化管理面板。

### 产物

- `postgres/postgres.fpk` — 可直接在飞牛应用中心「手动安装」上传安装

### 安装方式

1. 将 `postgres.fpk` 上传到飞牛 NAS 任意目录
2. 打开「应用中心」→ 右上角「手动安装」
3. 按安装向导填写：
   - 数据库超级用户名称（默认 postgres）、密码、初始数据库（**密码留空则自动生成 `postgres_` 开头的随机密码**）
   - pgAdmin 登录邮箱（默认 admin@fnos.local）与密码
4. 安装完成后两个容器自动启动（pgAdmin 等数据库健康检查通过后启动）

### 初始密码与配置修改

- 安装完成后，所有账号信息（含自动生成的随机密码）保存在**文件管理器 → 共享文件夹「postgres」→ `初始密码.txt`** 中，查看后可删除
- 在应用中心的应用「设置」中可随时修改：数据库超级用户密码、pgAdmin 登录密码（留空表示不修改，立即生效无需重启）
- 修改数据库密码后，需在 pgAdmin 中重新输入新密码连接

### 使用

| 服务 | 地址 | 说明 |
| --- | --- | --- |
| PostgreSQL | `飞牛IP:5432` | 连接时使用向导设置的用户/密码 |
| pgAdmin 面板 | `http://飞牛IP:5050` | 用向导设置的邮箱/密码登录；数据库已预配置（servers.json），首次连接输入数据库密码即可 |

桌面上会出现「pgAdmin 管理面板」图标（仅管理员可见），点击在系统窗口内打开。

### 包设计说明

| 项目 | 说明 |
| --- | --- |
| 镜像 | `postgres:17-alpine` + `dpage/pgadmin4:latest`（均官方多架构镜像，x86 / ARM 均可） |
| 端口 | 数据库 5432；pgAdmin 5050 → 容器 80 |
| 数据 | 数据库：`${TRIM_PKGVAR}/data`；pgAdmin：`${TRIM_PKGVAR}/pgadmin`。升级、卸载均保留 |
| 凭证 | 安装向导收集后由 `cmd/install_callback` 写入 `${TRIM_PKGETC}/database.env`（权限 600），compose 通过 `env_file` 读取；数据库密码留空自动生成 `postgres_` 随机密码 |
| 密码记录 | 账号信息写入 data-share 共享文件夹（文件管理器可见）的 `初始密码.txt`（权限 600） |
| 配置修改 | `wizard/config` + `cmd/config_callback`：容器内 `ALTER USER` / `setup.py update-user` 改密码，立即生效 |
| 预配置 | `install_callback` 生成 `pgadmin-servers.json`，pgAdmin 内自动注册数据库服务器（走 compose 内部网络，主机名 `postgres`） |
| 状态检查 | `cmd/main` 同时检查 `postgres` 与 `postgres-pgadmin` 两个容器 |
| 入口 | 桌面入口仅管理员可见（`allUsers=false` + `readonly`） |

### 目录结构

```
postgres/
├── manifest                      # 应用元数据（含桌面入口声明）
├── ICON.PNG / ICON_256.PNG       # 应用包图标（大象）
├── config/
│   ├── privilege                 # 运行身份（package 用户）
│   └── resource                  # docker-project 资源声明
├── app/
│   ├── docker/
│   │   └── docker-compose.yaml   # postgres + pgadmin4 双服务编排
│   └── ui/
│       ├── config                # 桌面入口（pgAdmin 面板）
│       └── images/               # 入口图标
├── cmd/
│   ├── main                      # status 状态检查（双容器）
│   ├── install_callback          # 向导值 → database.env + pgadmin-servers.json + 初始密码.txt
│   ├── config_callback           # 修改数据库/pgAdmin 密码（立即生效）
│   └── upgrade_callback          # 旧版升级时补齐 pgAdmin 配置
└── wizard/
    ├── install                   # 安装向导（数据库 + pgAdmin 账号，密码可留空自动生成）
    └── config                    # 配置向导（修改密码，留空不修改）
```

### 重新打包

修改 `postgres/` 内文件后，在仓库根目录执行：

```bash
scripts/pack.sh           # 按 manifest 当前版本打包
scripts/pack.sh 1.2.1     # 先更新版本号再打包（X.Y.Z 格式）
```

产物输出到 `dist/postgres-<版本>.fpk`。`fnpack.exe` 放在仓库根目录即可（不入库）。

### 版本发布流程

1. 修改 `postgres/` 内对应文件（compose、向导、脚本等）
2. `scripts/pack.sh X.Y.Z` 打包（自动更新 manifest 版本）
3. `git add -A && git commit -m "release: X.Y.Z" && git tag vX.Y.Z`
4. 将 `dist/postgres-X.Y.Z.fpk` 上传到飞牛 NAS 手动安装（或 attach 到 GitHub Release）

### 升级注意事项

- 升级 fpk 不会丢失数据库数据（数据在 `TRIM_PKGVAR`，卸载默认也保留）
- 修改 `manifest` 的 `version`（X.Y.Z 格式）即可作为新版本升级包
- 1.0.0 → 1.1.0 变更：新增 pgAdmin 4 管理面板与桌面入口
- 1.1.0 → 1.2.0 变更：新增配置向导（随时修改数据库 / pgAdmin 密码）；数据库超级用户密码支持留空自动生成 `postgres_` 开头随机密码；初始账号信息保存到共享文件夹；从 1.0.x 升级自动补齐 pgAdmin 配置
