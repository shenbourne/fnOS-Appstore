# PicList Plugin Layout Implementation Plan

**Goal:** 按用户提供的两张参考图，将插件管理改为「已安装插件 / 插件商店」标签切换和三列卡片。

**Architecture:** 复用 management.js 的插件列表、目录、表单和任务接口，只调整插件页面视图；CSS 保持现有浅灰蓝和蓝色强调。卡片共用标题、图标、版本、说明和底部操作的结构，商店默认筛选 CLI。

**Tech Stack:** 原生 JavaScript、CSS、Node test、Playwright。

**Spec:** 本轮用户两张参考图与明确的标签切换、三列布局要求；原有插件操作保持可用。

## 实施范围

- 默认打开已安装插件，标签附实际安装数量；商店独立展示，搜索按标签分别保留。
- 顶部圆角工具栏包含标签组和搜索框；商店下方保留兼容性筛选、刷新目录和手动安装。
- 桌面三列、中等宽度两列、手机一列；卡片说明最多两行，长包名截断并保留完整提示。
- 卡片显示当前接口提供的信息；缺失版本、作者、日期和下载量不虚构。
- 未保存插件表单切换标签时保留；安装任务状态跨标签可见；切换标签不触发安装或配置写入。
- 本轮不修改后端接口、不提交或部署、不覆盖已有安装包。

## 执行

- [x] 扩充 `tests/piclist-management-ui.test.mjs`：标签互斥、计数、独立搜索、键盘切换、草稿和任务状态；先观察失败。
- [x] 修改 `piclist/app/panel/management.js` 和 `style.css`，实现切换与卡片，运行针对性测试。
- [x] 更新 `tests/verify_piclist_browser.py`，验证真实浏览器三/二/一列、长标题和窄屏及原有操作。
- [x] 运行完整 PicList 测试，记录浏览器验证与截图。

## 验证记录

- 新增 3 项管理界面测试先失败（缺少标签切换入口），实现后 35 项界面测试全部通过。
- `node --test tests/piclist-*.test.mjs`：186 项，184 通过、0 失败、2 跳过。日志：`.verify/piclist-plugin-layout-node-tests.log`。受限环境对脚本测试文件的硬链接报 EPERM，正常权限复测通过；两项跳过沿用真实内核测试显式开启和 Windows 文件符号链接限制。
- Chrome 使用固定接口数据验证操作，使用随包的真实 Awesome-PicGo 目录验证卡片；不进行远端 npm 安装或修改用户服务。
- 浏览器补充检查发现 320px 下工具栏标签自身溢出；隐藏该宽度的装饰图标，保留文字和数量，并加入 `scrollWidth <= clientWidth` 回归断言。
- 最终 Chrome 回归通过：1440px 三列、780px 两列、390px 和 320px 单列；标签栏自身及页面均无横向溢出，未发现页面异常，配置草稿和独立搜索保留。机器结果：`2026-11-07-piclist-plugin-layout-browser.json`；预览：`.verify/piclist-plugin-store-desktop.png`、`.verify/piclist-plugin-store-mobile.png`、`.verify/piclist-plugin-store-small.png`、`.verify/piclist-plugin-installed-desktop.png`。
- 独立只读审阅未发现可操作问题；审阅包含插件表单草稿在切换标签及商店任务结束后的保留行为。
- 未重新生成 FPK、未提交、未部署；已有 `dist/piclist-1.3.0.fpk` 仍为上一轮构建，不包含本次界面改动。
