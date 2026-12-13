import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfigStore } from '../piclist/app/panel/config-store.mjs';
import { createPanelServer } from '../piclist/app/panel/server.mjs';

async function fixture(run, onSaved) {
  const dir = await mkdtemp(join(tmpdir(), 'piclist-store-'));
  const file = join(dir, 'data.json');
  await writeFile(file, '{"unknown":{"keep":0},"count":0}');
  try { await run(createConfigStore(file, onSaved), file, dir); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

test('all mutations use revisions, backups and preserve unknown keys', async () => {
  await fixture(async (store, file, dir) => {
    const before = await store.getConfig();
    await assert.rejects(store.mutate({}, config => { config.count++; }), error => error.status === 409);
    const result = await store.mutate(before, config => { config.count++; return { count: config.count }; });
    assert.equal(result.count, 1);
    assert.deepEqual(JSON.parse((await store.getConfig()).text).unknown, { keep: 0 });
    assert.equal(await readFile(join(dir, result.backup), 'utf8'), before.text);
    await assert.rejects(store.mutate(before, () => {}), error => error.status === 409);
  });
});

test('concurrent stale writers cannot overwrite a successful mutation', async () => {
  await fixture(async store => {
    const before = await store.getConfig();
    const results = await Promise.allSettled([
      store.mutate(before, async config => { await new Promise(resolve => setTimeout(resolve, 20)); config.count = 1; }),
      store.mutate(before, config => { config.count = 2; })
    ]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(JSON.parse((await store.getConfig()).text).count, 1);
  });
});

test('callback failure restores intermediate writes but restart failure preserves committed config', async () => {
  await fixture(async store => {
    const before = await store.getConfig();
    await assert.rejects(store.transaction(before, async ({ config, persist }) => {
      config.count = 9; await persist(); throw new Error('file operation failed');
    }), /file operation failed/);
    assert.equal((await store.getConfig()).text, before.text);
    const saved = await store.mutate(before, config => { config.count = 3; });
    assert.equal(saved.serviceReady, false);
    assert.match(saved.warning, /已保存/);
    assert.equal(JSON.parse((await store.getConfig()).text).count, 3);
  }, async () => { throw new Error('not ready'); });
});

test('external edits during an async transaction are not overwritten', async () => {
  await fixture(async (store, file) => {
    const before = await store.getConfig();
    await assert.rejects(store.mutate(before, async config => {
      config.count = 1;
      await writeFile(file, '{"external":true}');
    }), error => error.status === 409);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { external: true });
  });
});

test('aborted writes expose service recovery failure without exposing internal errors', async () => {
  await fixture(async (unused, file) => {
    const store = createConfigStore(file, async () => {}, {
      beforeMutation: async () => {},
      onAborted: async () => { throw new Error('sensitive recovery detail'); }
    });
    const before = await store.getConfig();
    await assert.rejects(store.transaction(before, async ({ config, persist }) => {
      config.count = 8;
      await persist();
      throw Object.assign(new Error('原操作校验失败'), { status: 400 });
    }), error => {
      assert.equal(error.status, 400);
      assert.equal(error.serviceReady, false);
      assert.equal(error.configurationRestored, true);
      assert.match(error.message, /原操作校验失败/);
      assert.match(error.message, /上传服务未就绪/);
      assert.doesNotMatch(error.message, /sensitive/);
      assert.ok(error.backup);
      return true;
    });
    assert.equal((await store.getConfig()).text, before.text);
  });
});

test('management endpoints authenticate, reject cross-origin writes and carry revisions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'piclist-endpoints-'));
  const calls = [];
  const adapter = Object.fromEntries(['getSettings', 'saveSettings', 'getPlugins', 'togglePlugin', 'savePluginConfig', 'pluginOperation', 'getCatalog', 'refreshCatalog', 'listScripts', 'readScript', 'saveScript', 'moveScript', 'deleteScript', 'toggleScript', 'getJob', 'restartService', 'previewForm'].map(name => [name, async input => { calls.push({ name, input }); return { ok: true, revision: 'new', items: [] }; }]));
  const server = createPanelServer({ key: 'Test_Management_Key_123456', dataDir: dir, adapter });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const path of ['/api/settings', '/api/plugins', '/api/catalog', '/api/scripts', '/api/jobs?id=a']) assert.equal((await fetch(base + path)).status, 401);
    const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: 'Test_Management_Key_123456' }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    for (const [method, path, name] of [
      ['PUT', '/api/settings', 'saveSettings'], ['PUT', '/api/plugins/config', 'savePluginConfig'],
      ['PUT', '/api/plugins/toggle', 'togglePlugin'], ['POST', '/api/plugins/operation', 'pluginOperation'],
      ['POST', '/api/catalog/refresh', 'refreshCatalog'], ['PUT', '/api/scripts', 'saveScript'],
      ['POST', '/api/scripts/move', 'moveScript'], ['POST', '/api/scripts/delete', 'deleteScript'],
      ['POST', '/api/scripts/toggle', 'toggleScript'], ['POST', '/api/scripts/read', 'readScript']
    ]) {
      const options = { method, headers: { cookie, origin: base, 'Content-Type': 'application/json' }, body: '{"revision":"previous"}' };
      assert.equal((await fetch(base + path, { ...options, headers: { ...options.headers, origin: 'https://evil.test' } })).status, 403);
      const response = await fetch(base + path, options);
      assert.equal(response.status, 200, path);
      assert.equal((await response.json()).revision, 'new');
      assert.equal(calls.at(-1).name, name);
      assert.equal(calls.at(-1).input.revision, 'previous');
    }
    const settings = await fetch(base + '/api/settings?scope=provider&providerId=local', { headers: { cookie } });
    assert.equal(settings.status, 200);
    assert.deepEqual(calls.at(-1).input, { scope: 'provider', providerId: 'local' });
    adapter.saveSettings = async () => {
      throw Object.assign(new Error('原配置已恢复；上传服务未就绪'), {
        status: 400, serviceReady: false, configurationRestored: true, backup: 'data.json.backup-test'
      });
    };
    const failed = await fetch(base + '/api/settings', {
      method: 'PUT', headers: { cookie, origin: base, 'Content-Type': 'application/json' }, body: '{}'
    });
    assert.equal(failed.status, 400);
    assert.deepEqual(await failed.json(), {
      error: '原配置已恢复；上传服务未就绪', serviceReady: false,
      configurationRestored: true, backup: 'data.json.backup-test'
    });
  } finally { await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }); }
});

test('management adapter commits worker changes and preserves revision conflicts', async () => {
  const { createManagementAdapter } = await import('../piclist/app/panel/application.mjs');
  await fixture(async (store, file, dir) => {
    const adapter = createManagementAdapter({
      store, configPath: file, dataDir: dir, controller: { status: () => ({ ready: true }) },
      worker: async ({ config, operation }) => {
        config.count++;
        return { config, result: { operation } };
      }
    });
    const before = await store.getConfig();
    const result = await adapter.saveSettings({ revision: before.revision });
    assert.equal(result.operation, 'settings.save');
    assert.equal(JSON.parse((await store.getConfig()).text).count, 1);
    await assert.rejects(adapter.saveSettings({ revision: before.revision }), error => error.status === 409);
  });
});

test('script reads carry the revision required for the next safe write', async () => {
  const { createScriptManager } = await import('../piclist/app/panel/scripts.mjs');
  await fixture(async (store, file, dir) => {
    const manager = createScriptManager({ dataDir: dir, store });
    const listing = await manager.list();
    assert.equal(listing.revision, (await store.getConfig()).revision);
    await manager.save({ stage: 'preProcess', name: 'test.js', content: 'async function main(ctx) {}', revision: listing.revision });
    const script = await manager.read({ stage: 'preProcess', name: 'test.js' });
    assert.equal(script.revision, (await store.getConfig()).revision);
  });
});

test('a broken Core leaves authenticated configuration recovery available', async () => {
  const { createManagementAdapter } = await import('../piclist/app/panel/application.mjs');
  await fixture(async (store, file, dir) => {
    const adapter = createManagementAdapter({
      store, configPath: file, dataDir: dir, controller: { status: () => ({ ready: false }) },
      worker: async () => { throw new Error('broken plugin with sensitive output'); }
    });
    const state = await adapter.getState();
    assert.deepEqual(state.providers, []);
    assert.equal(state.service.ready, false);
    assert.ok(state.warning);
    assert.doesNotMatch(JSON.stringify(state), /sensitive/);
    assert.equal((await adapter.getConfig()).revision, state.revision);
  });
});
