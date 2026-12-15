# PicList Cloud Gallery Stage 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 合并无限期上传记录与原相册，并交付带独立管理配置、真实远端文件管理及传输任务的 S3、GitHub、本地、WebDAV、SFTP 云端相册。

**Architecture:** 保留原生浏览器界面和 Node.js 面板。服务端以 `CloudAdapter` 统一五类存储，管理配置、历史记录和任务分别持久化；浏览器通过 `/api/cloud/*` 使用能力驱动的统一文件模型，不接触密钥。

**Tech Stack:** Node.js 22、原生 HTML/CSS/JavaScript、PicList-Core 3.0.2 固定镜像内的 AWS SDK、webdav、node-ssh-no-cpu-features、multer，Node test、Playwright、现有 Python 验证与 FPK 打包脚本。

**Spec:** `docs/superpowers/specs/2026-12-14-piclist-cloud-gallery-design.md`

## Global Constraints

- 本计划只交付设计中的阶段一；其余八种图床和通用批量操作在阶段二完成，不得用占位按钮冒充。
- 全部上传记录长期保留，取消 200 条上限；列表和搜索均分页。
- 管理配置独立存于 `manage.json`，从上传配置导入后互不影响；秘密不得通过 API 回显。
- 本地图床只访问容器已有的 `baseDir`，不新增飞牛共享目录挂载。
- 保持固定 PicList-Core 3.0.2 镜像、现有 API Key、上传 CORS、管理会话与同源写保护。
- 优先通过 `coreDependency()` 使用固定镜像已有依赖；不得新增前端框架或数据库。
- 不提交或推送 Git，不部署到用户设备，不修改无关文件；保留工作区已有改动。

## Review Focus

- 第 201 条及更早上传、重复旧相册项和迁移中途失败：历史不得丢失或重复，由任务 1 的迁移与重启测试覆盖。
- 本地符号链接、WebDAV 编码斜杠、SFTP `..`、S3 任意对象键：操作必须限制在选定根目录或精确对象，由任务 3、4 的恶意路径测试覆盖。
- 配置列表和任务日志中的密码、token、签名参数：不得回显，由任务 2、5 的响应序列化测试覆盖。
- 大目录、大文件和慢速远端：必须分页、流式传输并受超时／取消控制，由任务 3–6 的流与取消测试覆盖。
- 切换管理连接后迟到的列表响应、重启后未完成任务：旧响应不得覆盖新页面，任务必须标为已中断，由任务 5、7 的竞态和恢复测试覆盖。

---

### Task 1: 无限期统一上传记录

**Files:**
- Modify: `piclist/app/panel/gallery.mjs`
- Modify: `piclist/app/panel/server.mjs`
- Modify: `piclist/app/panel/application.mjs`
- Test: `tests/piclist-gallery.test.mjs`
- Test: `tests/piclist-panel.test.mjs`

**Interfaces:**
- Produces: `createUploadHistory({ dataDir })` with `record(entries)`, `list({ cursor?, limit?, search?, provider? })`, `remove(id)`, `preview(id)`.
- `list` returns `{ items, nextCursor: string|null, total: number }`; `record` retains existing gallery capture signatures.
- Persistent file: `fnos-upload-history-v2.json`; migration sources: `fnos-upload-history.json` and `fnos-gallery.json`.

- [ ] Write failing tests with 205 mixed records plus older gallery-only images; assert all survive repeated initialization, stable-ID/URL+time+provider duplicates collapse, new records are never truncated, and invalid migration data leaves originals intact.
- [ ] Add failing pagination tests proving `limit` is bounded, cursors are stable under filtering, search covers name/URL, provider filters work, and deleted remote items keep tombstones.
- [ ] Run `node --test tests/piclist-gallery.test.mjs tests/piclist-panel.test.mjs` and confirm failures reference truncation/missing pagination.
- [ ] Implement atomic idempotent migration and paginated `createUploadHistory`; preserve `captureGalleryUploads`, object identity, conditional delete and preview behavior. Keep legacy files read-only.
- [ ] Route `/api/history` to the new service while retaining `/api/gallery` as a compatibility adapter for existing callers until the UI task switches.
- [ ] Re-run the two test files and confirm PASS, including original GitHub/S3 deletion and CORS regressions.

### Task 2: 独立管理配置与秘密保护

**Files:**
- Create: `piclist/app/panel/cloud-config.mjs`
- Modify: `piclist/app/panel/application.mjs`
- Test: `tests/piclist-cloud-config.test.mjs`

**Interfaces:**
- Produces: `createCloudConfig({ dataDir, uploadStore })`.
- Methods: `list()`, `get(id, { reveal?: false })`, `create(input)`, `update(input)`, `remove(input)`, `duplicate(input)`, `importUpload(input)`, `resolve(id)`.
- Public profile: `{ id, name, provider, values, publicUrl, revision }` with secrets represented by `hasSecret` markers; `resolve(id)` is server-only and returns credentials.

- [ ] Write failing CRUD/import tests for all five provider schemas, duplicate names, stale revisions, unknown fields, malformed URLs, and independent edits after import.
- [ ] Add serialization tests asserting passwords, access secrets, tokens and signed query values never appear in `list/get` responses or thrown errors; wrong-password connection failures remain distinguishable from empty listings.
- [ ] Run `node --test tests/piclist-cloud-config.test.mjs` and confirm FAIL because the module is absent.
- [ ] Implement schema validation, atomic versioned `manage.json`, backups and import from named upload profiles; use per-operation revisions and do not restart the upload service for management-only edits.
- [ ] Re-run the config tests and confirm PASS.

### Task 3: 统一适配器及 S3、GitHub、本地实现

**Files:**
- Create: `piclist/app/panel/cloud-adapter.mjs`
- Create: `piclist/app/panel/cloud-s3.mjs`
- Create: `piclist/app/panel/cloud-github.mjs`
- Create: `piclist/app/panel/cloud-local.mjs`
- Modify: `piclist/app/panel/gallery-cloud.mjs`
- Test: `tests/piclist-cloud-adapters.test.mjs`

**Interfaces:**
- `capabilities()` returns explicit booleans plus paging/time/search properties.
- `list({ profile, prefix, cursor, limit, signal }) -> { items, nextCursor }`.
- `upload({ profile, prefix, name, stream, size, signal }) -> item`.
- `download({ profile, item, signal }) -> { stream, length?, type?, url? }`; `preview` uses the same result contract.
- `createFolder`, `rename`, `move`, `remove` accept `{ profile, item|prefix, target?, signal }` and return the resulting item or `{ ok: true }`.
- `item`: `{ id, name, path, kind: 'file'|'folder', size: number|null, modifiedAt: string|null, url: string|null, preview: 'public'|'signed'|'stream'|'none' }`.

- [ ] Write contract tests that run the same list/upload/download/create/rename/move/delete scenarios against all three adapters with mocked protocol services or isolated temp roots.
- [ ] Add S3 delimiter/cursor/path-style/version-or-ETag tests, GitHub Contents API branch/SHA/encoded-path/rate-limit tests, and local realpath/symlink/UNC/absolute-path escape tests.
- [ ] Add streaming and abort tests proving downloads are not buffered whole and cancellation closes SDK/network/file resources.
- [ ] Run `node --test tests/piclist-cloud-adapters.test.mjs` and confirm FAIL on missing adapters.
- [ ] Implement shared validation and the three adapters; extract reusable S3 client/profile logic from `gallery-cloud.mjs` without weakening existing conditional deletion.
- [ ] Re-run adapter and gallery tests and confirm PASS.

### Task 4: WebDAV 与 SFTP 适配器

**Files:**
- Create: `piclist/app/panel/cloud-webdav.mjs`
- Create: `piclist/app/panel/cloud-sftp.mjs`
- Test: `tests/piclist-cloud-filesystems.test.mjs`

**Interfaces:**
- Consumes and produces the exact `CloudAdapter` contract from task 3.
- Uses fixed image packages `webdav` and `node-ssh-no-cpu-features` through `coreDependency()`.

- [ ] Write WebDAV contract tests for PROPFIND depth, encoded names, trailing slashes, MOVE overwrite rejection, recursive delete and authentication failures.
- [ ] Write SFTP contract tests for POSIX path normalization, `..`/absolute escape rejection, symlink boundaries, streams, rename/move and connection cleanup.
- [ ] Run `node --test tests/piclist-cloud-filesystems.test.mjs` and confirm FAIL on missing modules.
- [ ] Implement both adapters with bounded requests and guaranteed SFTP disconnect; never concatenate user input into shell commands.
- [ ] Re-run filesystem and shared adapter contract tests and confirm PASS.

### Task 5: 云端 API 与可恢复任务状态

**Files:**
- Create: `piclist/app/panel/cloud-manager.mjs`
- Create: `piclist/app/panel/cloud-jobs.mjs`
- Modify: `piclist/app/panel/server.mjs`
- Modify: `piclist/app/panel/application.mjs`
- Test: `tests/piclist-cloud-api.test.mjs`
- Test: `tests/piclist-cloud-jobs.test.mjs`

**Interfaces:**
- `createCloudManager({ configs, adapters, jobs })` exposes profile operations plus `test`, `capabilities`, `list`, `upload`, `download`, `preview`, `createFolder`, `rename`, `move`, `remove`.
- `createCloudJobs({ dataDir })`: `start(type, input, run)`, `get(id)`, `list()`, `retry(id)`, `close()`; startup converts persisted running jobs to `interrupted`.
- Routes: `/api/cloud/profiles`, `/api/cloud/import`, `/api/cloud/test`, `/api/cloud/capabilities`, `/api/cloud/list`, `/api/cloud/upload`, `/api/cloud/download`, `/api/cloud/preview`, `/api/cloud/item`, `/api/cloud/jobs`.

- [ ] Write failing route tests for authentication, cross-origin writes, unknown profile/action, bounded list inputs, exact object identity, secret-free responses and 401/403/404/409/413/502 semantics.
- [ ] Write multipart streaming tests with a file larger than the test memory buffer, per-item size limits, cancellation and target conflict; assert no whole-file buffering and no silent overwrite.
- [ ] Write job tests for refresh-time requery, partial item results, retry, process restart marking running jobs interrupted, and browser-file uploads requiring reselection.
- [ ] Run both new test files and confirm FAIL on missing routes/modules.
- [ ] Implement manager, persistent jobs and routes; all remote calls use `resolve(id)` internally and abort signals. Stream downloads with safe content headers and redirect only validated signed/public URLs.
- [ ] Re-run cloud API/jobs plus existing panel security tests and confirm PASS.

### Task 6: 上传记录页面整合

**Files:**
- Modify: `piclist/app/panel/index.html`
- Modify: `piclist/app/panel/app.js`
- Modify: `piclist/app/panel/gallery.js`
- Modify: `piclist/app/panel/style.css`
- Test: `tests/piclist-history-ui.test.mjs`

**Interfaces:**
- Consumes task 1 paginated `/api/history` and existing `copy`, `toast`, login/reset lifecycle.
- Produces a single `history` view with grid/list modes; removes the local-gallery navigation semantics before the cloud view is added.

- [ ] Write failing DOM tests for all-file history, grid/list controls, search/provider filters, pagination, non-image icons, image preview and existing conditional delete.
- [ ] Run `node --test tests/piclist-history-ui.test.mjs` and confirm FAIL on missing controls/behavior.
- [ ] Implement one history controller with request sequencing and cursor pagination; do not load the unlimited dataset at once. Preserve copy formats and deletion confirmation.
- [ ] Re-run history UI and existing gallery/panel tests and confirm PASS.

### Task 7: 云端相册配置与文件管理界面

**Files:**
- Create: `piclist/app/panel/cloud.js`
- Modify: `piclist/app/panel/index.html`
- Modify: `piclist/app/panel/app.js`
- Modify: `piclist/app/panel/server.mjs`
- Modify: `piclist/app/panel/style.css`
- Test: `tests/piclist-cloud-ui.test.mjs`

**Interfaces:**
- Consumes all task 5 `/api/cloud/*` routes and task 3 capabilities.
- Produces `window.PicListCloud.create({ api, copy, toast }) -> { open(), reset() }`.

- [ ] Write failing DOM tests for empty state, create/edit/duplicate/delete/import/test, masked secrets, stale revision preservation and connection-scoped stale response rejection.
- [ ] Add file UI tests for capabilities, breadcrumbs, current-folder all-page search with progress/cancel, grid/list, preview, copy URL/Markdown/HTML, upload, download, create folder, rename, move and confirmed delete.
- [ ] Add keyboard/dialog and 1440/780/390/320 overflow assertions; unsupported operations must be absent or disabled with a reason.
- [ ] Run `node --test tests/piclist-cloud-ui.test.mjs` and confirm FAIL.
- [ ] Implement `cloud.js`, rename the navigation/title to `云端相册`, serve the script, and integrate dirty-form and logout/reset handling. Do not expose generic batch controls reserved for stage 2.
- [ ] Re-run cloud UI plus all panel UI unit tests and confirm PASS.

### Task 8: 第一阶段端到端验收与交付

**Files:**
- Modify: `tests/verify_piclist_browser.py`
- Modify: `piclist-README.md`
- Create: `tests/verify_piclist_cloud_services.py`
- Modify: `docs/superpowers/specs/2026-12-14-piclist-cloud-gallery-design.md`

- [x] Extend browser verification with >200 history fixtures, both history views, cloud profile import/edit, five provider capability states, directory/file operations, errors, cancellation and four viewport widths.
- [x] Add isolated real-protocol checks for available local/S3/WebDAV/SFTP/GitHub test doubles or containers; record precisely which are real services versus mocks and never require user credentials.
- [x] Run `node --test tests/piclist-*.test.mjs` and the relevant Python lifecycle/browser suites; require 0 failures and preserve explicitly environment-skipped tests as documented.
- [x] Update README with unlimited history, independent `manage.json`, five-provider management matrix, permissions, path boundaries, task interruption semantics and stage-two remaining scope.
- [x] Build with `powershell -ExecutionPolicy Bypass -File scripts/pack-piclist.ps1`; inspect the FPK for all new modules and record version, path and SHA-256. Do not deploy.
- [x] Mark only stage-one acceptance items complete in the design; leave all thirteen-provider and generic batch requirements open for stage two.
