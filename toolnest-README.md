# ToolNest 飞牛安装包

产物：`dist/toolnest-1.0.4.fpk`。应用中心 → 手动安装 → 上传文件；需要先安装飞牛 Docker 应用。安装向导中可设置 HTTP 访问端口，默认 8080；如已被占用，可改为 18080 等空闲端口。

安装时联网拉取 shenbourne/tool-nest 的已发布镜像，支持 Linux amd64 / arm64。固定镜像索引：
`sha256:639d50399a78ebf4ae74cbb5e7b96e78240f11a794dacf80805469582e0dafbd`

该镜像的 latest 标签更新时间为 2026-10-16，已于 2026-10-25 核验。此包封装发布镜像，不是从当前本地源码构建，也不内嵌离线镜像。包版本 1.0.1 为飞牛封装版本。

启动后点击桌面 ToolNest 图标，或访问 `http://飞牛IP:所选端口`（默认 `http://飞牛IP:8080`）。入口在浏览器中打开，避免网页的防嵌入策略阻止加载。数据保存在独立 Docker 卷 `fnos-toolnest-data`；不要删除该卷，删除将丢失数据。容器名称为 `fnos-toolnest`。

重新打包：在仓库根目录运行 `powershell -File scripts/pack-toolnest.ps1`，需要 Python。

已完成 fnpack 打包、Compose 配置校验、归档校验和核验、生命周期脚本执行权限和 LF 换行检查。未进行飞牛真机安装、容器启动及桌面入口验证。

真机验收：检查镜像拉取和启动；打开首页并使用工具；停止再启动确认数据保留；升级前备份 Docker 数据卷。

## 1.0.1 HTTP 白屏修复

通过只读挂载的 Node 预加载补丁，移除 CSP 中的 upgrade-insecure-requests，保留其余策略。直接在应用中心手动安装 1.0.1 升级，不要先卸载，也不要删除 fnos-toolnest-data 数据卷。升级后强制刷新浏览器。已通过 Node ServerResponse 响应头回归检查和 Compose 配置校验、包归档校验；尚未在飞牛真机升级验证。

## 1.0.2 FFmpeg 加载修复

为 FFmpeg 两个下载源配置 connect-src，允许 Blob Worker、Blob 模块和 WebAssembly 编译，保留其他 CSP 限制，不启用普通 unsafe-eval。已通过响应头回归检查、Compose 配置和归档校验；使用临时本机代理读取 NAS 页面并应用同一补丁后，浏览器成功加载 FFmpeg，控制台无错误。未在 NAS 上安装 1.0.2，未验证视频转换全过程。下载 FFmpeg 仍需要浏览器联网。

## 1.0.3 HTTP UUID 兼容

在前端模块之前加载同源兼容脚本，仅当浏览器缺失 crypto.randomUUID 时使用 getRandomValues 生成 UUID v4，保留原生实现。启动时在容器内可写的 web/dist 安装脚本与入口标签；不修改数据卷。已在 NAS 的普通 HTTP 页面临时应用相同浏览器补丁，使用生成的 1 秒 WebM 完成转换，页面显示 output.gif，下载按钮可用。未在 NAS 安装 1.0.3，也未使用用户原视频验证。

## 1.0.4 自定义访问端口

安装、升级向导和应用设置均提供「HTTP 访问端口」，默认 8080，范围 1–65535。Docker 映射及桌面入口使用同一个向导变量 `wizard_toolnest_port`，容器内部继续监听 3000。可直接上传新版 FPK 升级，在升级向导中选择空闲端口，无需先卸载。

安装后在应用中心的 ToolNest 应用设置中修改端口并保存。正在运行的容器会重新创建以应用端口映射，访问会短暂中断；已停止的应用不会自动启动，下次启动时使用新端口。数据卷名称保持不变。

为兼容旧版 fnOS，不使用仅 fnOS 1.2.1200 及以上支持的动态 `manifest.service_port`，关闭固定端口检查，实际端口绑定冲突由 Docker 报错。请选择空闲端口；修改失败时，检查端口占用后重新保存设置。

本版已通过 8 项端口回归测试、默认及边界端口的 Compose 渲染检查、原有 CSP 回归测试，以及 FPK 校验和、3 个向导、脚本权限和 LF 换行检查。尚未在飞牛真机上验证本版安装、升级和设置交互。
