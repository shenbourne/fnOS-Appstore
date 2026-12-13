# PicList Settings, Plugins and Scripts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement every supported Core 3.0.2 setting, the plugin store and script management in the existing fnOS panel.

**Architecture:** Retain the native frontend and Node HTTP server. Share typed setting definitions, serialize configuration operations, and execute plugin code in disposable Core worker processes. Independent helper modules can be delegated; the controller owns server integration and browser code.

**Tech Stack:** Node.js built-ins, HTML/CSS/browser JavaScript, node:test, existing fnpack packaging.

**Spec:** ../specs/2026-11-05-piclist-settings-plugins-scripts-design.md

## Global Constraints

- Fixed PicList-Core 3.0.2 and existing pinned Docker image; product version 1.3.0.
- No new framework, database, Git branch, commit, push, deployment or user-device plugin installation.
- Preserve unrelated files and unknown configuration keys. No real credentials in test artifacts.
- Keep the existing feature branch: all application sources are untracked and a fresh Git worktree would omit them. This is an execution ruling based on repository state and the prohibition on unsolicited branches.
- User explicitly approved proceeding through planning and development; execute continuously without a second plan approval.
- Every write requires the last read revision, backs up configuration, and uses the shared queue.
- New lifecycle scripts remain disabled; advanced uploader scripts require explicit binding.

## Review Focus

- External configuration edits during a long operation must not be silently overwritten (Task 1).
- Falsy setting overrides and unknown nested keys survive editing and profile copies (Tasks 2, 4).
- A missing advanced uploader script reference must not execute a newly created namesake (Task 3).
- Plugin package changes and backend failures leave the management panel usable (Tasks 4, 6).
- Late async responses and unsaved drafts must not change a different editor target (Task 5).

## Shared interfaces

- `createConfigStore(file, onSaved, options)` retains `getConfig()` and `saveConfig(input)` and adds `transaction(input, operation, options)`.
- `transaction({revision}, async ({config, persist}) => result, {restart=true})` serializes a mutable parsed configuration, checks revision, and supplies `persist()` for a safe intermediate write. The callback must clean up its own file changes on failure. Callback failure restores original config; callback success is the commit boundary. Restart failure after commit yields `serviceReady:false` and a warning, preserving new config.
- `mutate(input, update, options)` wraps `transaction`, calling `update(config)` and persisting once.
- Settings input: `{scope:'global'|'provider'|'profile', providerId?, profileId?, changes:{[fieldKey]:{value}|{inherit:true}}}`.
- `readSettings(config, target, capabilities?) -> {fields:[{key,label,group,type,value,inherited,effective,...}]}`; `applySettings(config,input)` mutates only submitted supported keys. `SETTINGS_FIELDS` is the authoritative field inventory.
- `createScriptManager({dataDir,store}) -> {list(),read(input),save(input),move(input),remove(input),toggle(input)}`. Script identity `{stage,name}`; content version `version`, configuration version `revision`. Methods return plain JSON. `list` returns `{items,stages}`; `read` returns `{stage,name,content,version,enabled}`; mutations return store revision, backup and operation result.
- `getPluginState(engine,dataDir)` returns installed plugin states and evaluated forms. `savePluginConfig(engine,input)` and `togglePlugin(engine,input)` validate inside the worker. `runPluginOperation(engine,input)` supports install/update/uninstall.
- `createCatalog({dataDir,fetchImpl?}) -> {get(),refresh()}` returns `{items,source,updatedAt,warning?}`. Catalog entries `{name,packageName,description,repository,cli,gui}`.
- `runCoreWorker({configPath,operation,input})` spawns a short lived process, returning `{result,config}` from a temporary config in the same directory; plugin stdout is isolated from the result channel.

## Task 1: Serialized configuration and lifecycle

**Files:** Modify `piclist/app/panel/server.mjs`; create `piclist/app/panel/config-store.mjs`, `piclist/app/panel/runtime.mjs`; test `tests/piclist-management.test.mjs`.

**Interfaces:** Produces the shared store and disposable worker transport; retains exported legacy helpers for compatibility.

- [x] Write tests for missing/stale revisions, serialized read-modify-write, unknown keys, backups, callback rollback and post-commit restart failure.
- [x] Run `node --test tests/piclist-management.test.mjs`; expect the new contracts to fail before implementation.
- [x] Implement the shared store with SHA-256 revisions, bounded JSON validation, unique atomic temp files, read coordination and explicit service status.
- [x] Implement runtime drain/restart/readiness without exiting the management server on backend failure; reject new uploads while busy.
- [x] Run the focused tests; expect all assertions to pass.

## Task 2: Settings definitions and layers

**Files:** Create `piclist/app/panel/settings.mjs`; test `tests/piclist-settings.test.mjs`.

**Interfaces:** Produces `SETTINGS_FIELDS`, `readSettings`, `applySettings`; consumes plain config only.

- [x] Add failing round-trip tests for the full spec field inventory, all three scopes, `false`, `0`, empty strings, inheritance and unknown sibling keys.
- [x] Run `node --test tests/piclist-settings.test.mjs`; expect missing module/API failures.
- [x] Implement exact Core mappings and typed validation using verified source, including language/log combinations and second uploader selector fields.
- [x] Test unsupported layers and invalid values are rejected; valid updates preserve all other profiles.
- [x] Run the focused suite; expect PASS.

## Task 3: Script file management

**Files:** Create `piclist/app/panel/scripts.mjs`; test `tests/piclist-scripts.test.mjs`.

**Interfaces:** Produces `createScriptManager` consuming the shared store.

- [x] Write failing temporary-directory tests for six stages, disabled-by-default creation, syntax rejection, stale file versions, rename/move, delete, backups and explicit enable.
- [x] Include traversal, symlink, namesake dangling reference and advanced script rename/reference tests.
- [x] Run `node --test tests/piclist-scripts.test.mjs`; expect missing implementation.
- [x] Implement bounded UTF-8 JS editing, nonexecuting syntax checks, atomic writes and reference protection, coordinating all writes through store transactions.
- [x] Run the focused suite; expect PASS.

## Task 4: Plugins, catalog and Core worker

**Files:** Create `piclist/app/panel/plugins.mjs`, `catalog.mjs`, `plugin-catalog.json`, `core-worker.mjs`; modify `server.mjs`; test `tests/piclist-plugins.test.mjs`, `tests/piclist-worker.test.mjs`.

**Interfaces:** Produces plugin helpers and catalog; worker consumes settings/plugin modules and existing profile mutation helpers; server consumes worker and store.

- [x] Add failing tests for package names/versions, disabled/missing/broken packages, callback forms, target dependency protection and CLI/GUI catalog parsing/cache fallback.
- [x] Run the focused suites; expect missing implementation.
- [x] Implement all plugin entries from the pinned Awesome-PicGo table and manual refresh with last-good cache.
- [x] Implement worker state/settings/profile/plugin operations on a temporary sibling config; collect updated config and isolate plugin logs.
- [x] Add bounded in-memory jobs for install/update/uninstall, timeout, drain, status redaction and accurate load failures.
- [x] Add second-uploader snapshot synchronization and processing-layer copy/delete integration.
- [x] Run focused tests with fake adapters and an isolated actual Core when available.

## Task 5: Complete native frontend

**Files:** Modify `index.html`, `app.js`, `style.css`; create `forms.js`, `management.js`; update `tests/piclist-panel.test.mjs`.

**Interfaces:** Consumes `/api/settings`, `/api/plugins`, `/api/catalog`, `/api/scripts`, `/api/jobs`, revisioned existing APIs.

- [x] Add failing API integration tests for auth/origin checks and revision handling on new management endpoints.
- [x] Render grouped typed settings, inheritance, dynamic plugin/transformer forms, second uploader/profile selectors, and editable format mappings.
- [x] Add plugin and script navigation, store filters, installation jobs, editor/upload/stage/enable flows and advanced binding choices.
- [x] Sort configured providers stably and show current profile beside upload target.
- [x] Track dirty editors, protect navigation/reloads, and discard stale async responses.
- [x] Run API tests and check every browser script syntax; then use a real browser at desktop/narrow widths.

## Task 6: Review, documentation and package

**Files:** Modify `piclist-README.md`, `piclist/manifest`, `scripts/pack-piclist.ps1`; add verification report under this plan directory.

- [x] Run all PicList tests and existing packaging/lifecycle checks; distinguish baseline failures.
- [x] Run independent review against the approved design; fix material findings with regression tests.
- [x] Verify actual Core operations where available, explicitly recording unavailable Docker/fnOS validation.
- [x] Document settings layering, plugin compatibility, script execution and restart recovery.
- [x] Build 1.3.0 FPK; verify contents, wizard template restoration and SHA-256.
- [x] Update this checklist and execution ledger; report deliverable and validation boundaries.

Final evidence and remaining environment limitations: [verification report](2026-11-05-piclist-verification.md).
