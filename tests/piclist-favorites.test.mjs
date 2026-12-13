import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfigStore } from '../piclist/app/panel/config-store.mjs';
import { createPanelServer } from '../piclist/app/panel/server.mjs';
import { readFavorites, setFavorite, removeFavorite, pruneFavorites } from '../piclist/app/panel/favorites.mjs';
import { createManagementAdapter } from '../piclist/app/panel/application.mjs';
import { executeCoreOperation } from '../piclist/app/panel/core-worker.mjs';

async function fixture(run) {
  const dir = await mkdtemp(join(tmpdir(), 'piclist-favorites-'));
  const file = join(dir, 'data.json');
  await writeFile(file, '{"picBed":{"current":"github"},"unknown":{"keep":0}}\n');
  try { await run(createConfigStore(file), file, dir); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

test('favorites keep their configured order and survive reads', () => {
  const config = { fnosPanel: { favorites: [
    { providerId: 'github', profileId: 'nav' },
    { providerId: 'local', profileId: 'notes' }
  ], preferences: { autoCopy: true } } };
  assert.deepEqual(readFavorites(config), config.fnosPanel.favorites);
  assert.deepEqual(setFavorite(config, { providerId: 'github', profileId: 'nav', favorite: true }).ok, true);
  assert.equal(readFavorites(config).length, 2);
  setFavorite(config, { providerId: 'github', profileId: 'icons', favorite: true });
  assert.deepEqual(readFavorites(config).at(-1), { providerId: 'github', profileId: 'icons' });
  assert.deepEqual(config.fnosPanel.preferences, { autoCopy: true });
  assert.equal(setFavorite(config, { providerId: 'github', profileId: 'nav', favorite: false }).ok, true);
  assert.deepEqual(readFavorites(config), [
    { providerId: 'local', profileId: 'notes' },
    { providerId: 'github', profileId: 'icons' }
  ]);
  assert.equal(config.unknown, undefined);
});

test('favorites remove data, reject invalid input and prune stale or malformed references', () => {
  const config = { fnosPanel: { favorites: [
    { providerId: 'github', profileId: 'nav' },
    { providerId: 'github', profileId: 'icons' },
    { providerId: 'local', profileId: 'notes' },
    { providerId: 'local', profileId: 'notes' },
    { providerId: '__proto__', profileId: 'bad' },
    { providerId: 'github' },
    'invalid'
  ] } };
  assert.deepEqual(readFavorites(config), [
    { providerId: 'github', profileId: 'nav' },
    { providerId: 'github', profileId: 'icons' },
    { providerId: 'local', profileId: 'notes' }
  ]);
  removeFavorite(config, { providerId: 'github', profileId: 'icons' });
  assert.deepEqual(readFavorites(config), [
    { providerId: 'github', profileId: 'nav' },
    { providerId: 'local', profileId: 'notes' }
  ]);
  pruneFavorites(config, { providerId: 'github', profileId: 'nav' });
  assert.deepEqual(readFavorites(config), [{ providerId: 'local', profileId: 'notes' }]);
  for (const input of [null, {}, { providerId: '', profileId: 'a' }, { providerId: 'github', profileId: '' },
    { providerId: 'github', profileId: 'a', favorite: 'yes' }]) {
    assert.throws(() => setFavorite(config, input), error => error.status === 400);
  }
  assert.deepEqual(readFavorites({}), []);
});

test('favorites accept existing plugin and legacy profile IDs while rejecting unsafe IDs', () => {
  const config = {};
  const item = { providerId: '@scope/custom-uploader', profileId: '_legacy: 笔记/一' };
  setFavorite(config, { ...item, favorite: true });
  assert.deepEqual(readFavorites(config), [item]);
  for (const profileId of ['', ' ', 'bad\u0000id', 'bad\nid', '__proto__', 'constructor', 'prototype']) {
    assert.throws(() => setFavorite(config, { providerId: 'github', profileId }), error => error.status === 400);
  }
});

test('Core favorites use providerId, validate the profile and allow unavailable plugin favorites', async () => {
  const config = { uploader: {
    github: { configList: [{ _id: 'nav' }] },
    offline: { configList: [{ _id: 'archive' }] }
  } };
  const engine = {
    getConfig: () => config,
    helper: { uploader: { getIdList: () => ['github'] } },
    configManager: { getAllUploaderConfigs: id => config.uploader[id]?.configList || [] }
  };
  const response = await executeCoreOperation(engine, 'favorites', {
    providerId: 'github', profileId: 'nav', favorite: true
  });
  assert.equal(response.result.ok, true);
  assert.deepEqual(response.config.fnosPanel.favorites, [{ providerId: 'github', profileId: 'nav' }]);
  await executeCoreOperation(engine, 'favorites', { providerId: 'offline', profileId: 'archive', favorite: true });
  await executeCoreOperation(engine, 'favorites', { providerId: 'offline', profileId: 'archive', favorite: false });
  assert.deepEqual(config.fnosPanel.favorites, [{ providerId: 'github', profileId: 'nav' }]);
  for (const input of [
    { providerId: 'missing', profileId: 'nav', favorite: true },
    { providerId: 'github', profileId: 'missing', favorite: true },
    { providerId: 'offline', profileId: 'missing', favorite: true }
  ]) {
    await assert.rejects(executeCoreOperation(engine, 'favorites', input), error => error.status === 404);
  }
  assert.deepEqual(config.fnosPanel.favorites, [{ providerId: 'github', profileId: 'nav' }]);
});

test('favorite persistence uses existing revisions, backup and unknown-key preservation', async () => {
  await fixture(async (store, file, dir) => {
    const before = await store.getConfig();
    const saved = await store.transaction(before, ({ config }) => setFavorite(config, {
      providerId: 'github', profileId: 'nav', favorite: true
    }), { restart: false });
    assert.equal(saved.ok, true);
    const written = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(written.fnosPanel.favorites, [{ providerId: 'github', profileId: 'nav' }]);
    assert.deepEqual(written.unknown, { keep: 0 });
    assert.ok(saved.backup);
    await assert.rejects(store.transaction(before, ({ config }) => setFavorite(config, {
      providerId: 'github', profileId: 'icons', favorite: true
    }), { restart: false }), error => error.status === 409);
  });
});

test('favorite endpoint authenticates, rejects cross-origin writes and forwards revisions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'piclist-favorites-endpoint-'));
  const calls = [];
  const adapter = { setFavorite: async input => { calls.push(input); return { ok: true, revision: 'new' }; } };
  const server = createPanelServer({ key: 'Test_Favorites_Key_123456', dataDir: dir, adapter });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const body = JSON.stringify({ providerId: 'github', profileId: 'nav', favorite: true, revision: 'old' });
  try {
    assert.equal((await fetch(base + '/api/favorites', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body })).status, 401);
    const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: 'Test_Favorites_Key_123456' }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    assert.equal((await fetch(base + '/api/favorites', { method: 'PUT', headers: { cookie, origin: 'https://evil.test', 'Content-Type': 'application/json' }, body })).status, 403);
    const response = await fetch(base + '/api/favorites', { method: 'PUT', headers: { cookie, origin: base, 'Content-Type': 'application/json' }, body });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, revision: 'new' });
    assert.deepEqual(calls, [{ providerId: 'github', profileId: 'nav', favorite: true, revision: 'old' }]);
  } finally { await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }); }
});

test('management adapter saves favorites without restarting uploads and exposes them in state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'piclist-favorites-adapter-'));
  const file = join(dir, 'data.json');
  await writeFile(file, '{"picBed":{"uploader":"github","current":"github"}}\n');
  let reloads = 0;
  try {
    const store = createConfigStore(file, async () => { reloads++; });
    const adapter = createManagementAdapter({
      store, configPath: file, dataDir: dir, controller: { status: () => ({ ready: true }) },
      worker: async ({ config, operation, input }) => {
        if (operation === 'favorites') setFavorite(config, input);
        return { config, result: operation === 'state' ? { current: 'github', providers: [] } : { ok: true } };
      }
    });
    const before = await store.getConfig();
    const result = await adapter.setFavorite({ providerId: 'github', profileId: 'nav', favorite: true, revision: before.revision });
    assert.equal(result.ok, true);
    assert.equal(reloads, 0);
    assert.deepEqual(readFavorites(JSON.parse(await readFile(file, 'utf8'))), [{ providerId: 'github', profileId: 'nav' }]);
    const state = await adapter.getState();
    assert.deepEqual(state.favorites, [{ providerId: 'github', profileId: 'nav' }]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
