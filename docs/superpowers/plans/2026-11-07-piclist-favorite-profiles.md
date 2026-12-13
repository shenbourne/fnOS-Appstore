# PicList 配置收藏与上传栏 Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans. Follow the supplied screenshot and the acceptance checks below.

**Goal:** 在每张图床配置卡片的复制、删除按钮下增加收藏按钮，上传栏按用户截图展示当前配置和可横向滚动的收藏配置。

**Architecture:** 收藏以 `{providerId, profileId}` 存入 `data.json` 的 `fnosPanel.favorites`，复用配置事务、版本校验与备份。当前目标和收藏按钮复用已有命名配置切换操作。收藏本身不重启内核。

**Tech Stack:** 原生 JavaScript、Node.js、CSS、node:test、Playwright。

**Spec:** 用户 2026-11-07 的截图与本轮指令。

## Global Constraints

- 复制、删除、收藏依次纵向排列；收藏按钮支持取消和可访问的状态。
- 左侧展示当前图床、配置名称及编辑入口；右侧只展示收藏的配置，标签为“图床-配置”。
- 收藏按加入顺序显示；当前目标描边高亮；点击收藏切换实际上传目标。
- 仅收藏栏溢出且仍可滚动时将滚轮转换为横向滚动；支持触摸、触控板与键盘。
- 重命名保留收藏；复制不自动收藏；删除移除收藏；失效引用不显示；不可用图床保留收藏但不可切换。
- 修改现有工作区；不创建分支、不提交、不打包或部署。

## Review Focus

- 同名配置属于不同图床时必须按稳定 ID 区分。
- 没有收藏、没有当前配置、长名称、320px 宽度时界面仍可用。
- 保存冲突和切换失败不得假装成功，原上传目标应保留。
- 收藏不重启上传服务，也不把未就绪服务误报为已连接。
- 在收藏栏两端和未溢出时保留页面正常纵向滚动；Ctrl+滚轮保留缩放。

## Tasks

- [x] Task 1: 先写后端收藏、持久化和接口鉴权测试并确认失败；实现 favorites 模块、管理接口和删除清理，运行测试。
- [x] Task 2: 先写浏览器验收；实现卡片收藏及上传目标栏、切换和滚轮逻辑。
- [x] Task 3: 跑完整面板测试及 1440/780/390/320px 浏览器验证，保存截图，独立复核后交付。

## Progress

- 初始：已核对现有命名配置操作、配置事务、页面样式与测试入口。
- Task 1：收藏模块与接口完成，7 项收藏测试通过；补测先复现了内核误用 `input.id` 和遗留 ID 被拒的问题，再修复。不可用插件的存量配置仍可收藏或取消，只禁用上传切换。
- Task 2：复制、删除、收藏纵向排列；当前目标进入真实配置编辑；右侧仅展示收藏，点击调用默认配置切换；横向滚轮在边界放行，支持触控板及键盘。
- Task 3 验证：完整 `node --test tests/piclist-*.test.mjs` 启用本地 PicList-Core 3.0.2 实际内核，193 项中 192 通过、0 失败、1 跳过（当前 Windows 账户不能创建文件软链接）。真实内核验证了收藏、复制不自动收藏、删除清理、重命名保留，以及关闭第二图床后切换到收藏配置的实际上传落点。
- Task 3 浏览器：`tests/verify_piclist_favorites.py` 两组本地接口 fixture 场景、1440/780/390/320px、正反滚轮、两端边界、原生横向滚动、快捷键、失败保持原目标全部通过，无浏览器报错。`tests/verify_piclist_browser.py` 现有完整管理回归同样通过。
- 证据：`.verify/piclist-favorites-node-tests.log`、`.verify/piclist-favorites-desktop.png`、`.verify/piclist-favorites-mobile.png`、`.verify/piclist-favorite-card.png`。截图为本地实际前端与示例数据，已逐张检查。
- 复核修复：先复现斜向触控板反向滚动、重启失败警告被覆盖、按钮重建丢失焦点，再修复；同一浏览器验收复跑全部通过。新增真实内核用例断言切换后上传 URL 与文件目录均为新配置，旧目录无新文件。
- 终审：复核通过，无 P1/P2。残余 P3：复制、删除和设为默认完成后仍未恢复配置卡片键盘焦点，属于既有交互且不影响本轮收藏操作；记录不扩展本轮范围。
- Ruling：保持原工作区与现有未提交改动，不创建分支、不提交、不打包、不部署；本轮范围为本地实现和验收。
