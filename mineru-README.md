# MinerU 飞牛 FPK

安装包：`dist/mineru-1.0.0.fpk`。只制作 FPK，保留现有 1Panel 模板。

## 安装

需要支持 Docker 的飞牛系统、NVIDIA GPU、兼容 CUDA 13.0 的驱动及已配置 Docker GPU 支持的 NVIDIA Container Toolkit。模板申请一块 GPU；amd64 和 arm64 镜像均存在，但实际设备支持需自行验证。VLM 建议至少 8 GB 可用显存，具体需求随后端和文档变化。

在飞牛应用中心手动安装 FPK。应用启动时拉取 `windoze/mineru:latest`，内置模型，压缩下载约 13–14 GB；请额外预留解压和运行空间。FPK 本身不包含该镜像，不适用于离线安装。

通过飞牛桌面 MinerU 图标或 `http://飞牛IP:7860` 打开网页，上传文档并选择后端。7860 端口须空闲。本包只运行 Web 界面，不单独运行 REST API 服务。不配置登录认证，请通过局域网、防火墙或带认证反向代理限制访问。

## 镜像与版本

- 上游：https://github.com/opendatalab/MinerU
- 镜像：https://hub.docker.com/r/windoze/mineru
- 社区构建：https://github.com/windoze/mineru-docker ，不是 MinerU 官方镜像。
- 本轮 2026-11-02 核验 `latest` 更新于 2026-08-10，不保证包含 MinerU 最新软件版本。官方当前文档采用本地构建 `mineru:4`。
- 核验时索引摘要：`sha256:df8535167794a0a6ca30e66f9f4816daf1686e2158b5e33340e3fb0b8d13be90`。
- `latest` 是可变标签。重装 FPK 不保证重新拉取已有标签；需要更新时先备份数据，停止应用，在 Docker 项目中拉取新镜像并重建容器。
- `1.0.0` 是 FPK 包装版本，不是 MinerU 软件版本。

## 数据与备份

命名卷 `fnos-mineru-data` 挂载到 `/data`；Gradio 临时目录为 `/data/gradio`。临时结果可能自动清理，重要结果请及时下载。模型在镜像内。卸载前停止应用并备份数据卷及重要结果，不要在 Docker 中删除数据卷，除非确定不再需要。

## 构建及验证

执行 `powershell -File scripts/pack-mineru.ps1` 重新生成 FPK。包内脚本使用 LF 和可执行权限，打包后修复并核对内嵌校验和。

本地检查范围：Compose 配置、包结构、JSON、图标、脚本权限、内嵌校验和；尚未在飞牛设备实际安装、拉取镜像或进行 GPU 文档解析。
