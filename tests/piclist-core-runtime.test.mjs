import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { startApplication } from '../piclist/app/panel/application.mjs';
import { createPanelServer } from '../piclist/app/panel/server.mjs';

test('actual Core saves layered settings, isolates plugin flags and executes scripts only after explicit enable', { skip: !process.env.PICLIST_TEST_CORE, timeout: 240000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'piclist-real-core-'));
  const dataDir = join(root, 'data'), destination = join(root, 'uploads'), alternate = join(root, 'alternate');
  await mkdir(dataDir); await mkdir(destination); await mkdir(alternate);
  const configPath = join(dataDir, 'data.json');
  const name = '@fixture/picgo-plugin-literal.test';
  const pluginDir = join(dataDir, 'node_modules', name);
  await mkdir(pluginDir, { recursive: true });
  await writeFile(join(pluginDir, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.cjs' }));
  await writeFile(join(pluginDir, 'index.cjs'), `module.exports=ctx=>({register(){ctx.helper.transformer.register('fixture-transform',{name:'Fixture',handle:async ctx=>ctx});},config(){return [{name:'token',type:'password',default:''}];}});`);
  await writeFile(join(dataDir, 'package.json'), JSON.stringify({ dependencies: { [name]: '1.0.0' } }));
  await writeFile(configPath, JSON.stringify({ picgoPlugins: { [name]: false }, unknown: { keep: false } }));
  const probe = createServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const previous = { ...process.env };
  const core = resolve(process.env.PICLIST_TEST_CORE);
  Object.assign(process.env, {
    PICLIST_DATA_DIR: dataDir, PICLIST_BACKEND_PORT: String(port), PORT: '0', USERPROFILE: root, HOME: root,
    PICLIST_CORE_MODULE: core, PICLIST_BACKEND_BIN: join(dirname(dirname(core)), 'bin', 'picgo-server')
  });
  let application;
  try {
    application = await startApplication({ key: 'Actual_Core_Test_Key_12345', createPanelServer });
    if (!application.server.listening) await once(application.server, 'listening');
    const adapter = application.adapter;
    let state = await adapter.getState();
    assert.ok(state.providers.find(provider => provider.id === 'local'), state.warning);
    assert.ok(!state.transformers.some(transformer => transformer.id === 'fixture-transform'));
    let saved = await adapter.saveProvider({
      revision: state.revision, id: 'local', name: 'Notes', values: { path: destination, customUrl: 'https://example.test/images' },
      makeDefault: true, processing: { 'buildIn.compress.isFlip': { value: false } }
    });
    assert.equal(saved.serviceReady, true);
    state = await adapter.getState();
    const profile = state.providers.find(provider => provider.id === 'local').profiles[0];
    assert.equal(state.current, 'local');
    const favorite = await adapter.setFavorite({
      providerId: 'local', profileId: profile._id, favorite: true, revision: state.revision
    });
    assert.deepEqual((await adapter.getState()).favorites, [{ providerId: 'local', profileId: profile._id }]);
    const copied = await adapter.changeProfile({
      id: 'local', profileId: profile._id, action: 'copy', revision: favorite.revision
    });
    state = await adapter.getState();
    const copy = state.providers.find(provider => provider.id === 'local').profiles.find(item => item._id !== profile._id);
    assert.deepEqual(state.favorites, [{ providerId: 'local', profileId: profile._id }]);
    const copiedFavorite = await adapter.setFavorite({
      providerId: 'local', profileId: copy._id, favorite: true, revision: copied.revision
    });
    const removed = await adapter.changeProfile({
      id: 'local', profileId: copy._id, action: 'delete', revision: copiedFavorite.revision
    });
    state = await adapter.getState();
    assert.equal(state.revision, removed.revision);
    assert.deepEqual(state.favorites, [{ providerId: 'local', profileId: profile._id }]);
    await assert.rejects(adapter.setFavorite({
      providerId: 'local', profileId: copy._id, favorite: true, revision: state.revision
    }), error => error.status === 404);
    let settings = await adapter.getSettings({ scope: 'global' });
    assert.ok(settings.fields.find(field => field.key === 'buildIn.compress.convertFormat').choices.length > 0);
    saved = await adapter.saveSettings({
      revision: settings.revision, scope: 'global', changes: {
        'buildIn.compress.quality': { value: 83 }, 'picBed.secondUploader': { value: 'local' },
        'picBed.secondUploaderConfig': { value: profile._id }, 'settings.enableSecondUploader': { value: true }
      }
    });
    assert.equal(saved.serviceReady, true);
    saved = await adapter.saveProvider({ revision: saved.revision, id: 'local', profileId: profile._id, name: 'Renamed', values: {} });
    assert.deepEqual((await adapter.getState()).favorites, [{ providerId: 'local', profileId: profile._id }]);
    let config = JSON.parse((await adapter.getConfig()).text);
    assert.equal(config.picBed.secondUploaderConfig._configName, 'Renamed');
    assert.equal(config.buildIn.list.find(entry => entry.id === profile._id).compress.isFlip, false);
    assert.deepEqual(config.unknown, { keep: false });
    const enabled = await adapter.togglePlugin({ name, enabled: true, revision: saved.revision });
    state = await adapter.getState();
    assert.ok(state.transformers.some(transformer => transformer.id === 'fixture-transform'));
    await adapter.togglePlugin({ name, enabled: false, revision: state.revision });
    state = await adapter.getState();
    assert.ok(!state.transformers.some(transformer => transformer.id === 'fixture-transform'));
    const created = await adapter.saveScript({
      revision: state.revision, stage: 'preProcess', name: 'explicit.js', version: null,
      content: "async function main(ctx) { fs.writeFileSync(path.join(ctx.baseDir, 'script-ran.txt'), 'yes'); }"
    });
    assert.equal(created.enabled, false);
    const base = `http://127.0.0.1:${application.server.address().port}`;
    const upload = async filename => {
      const form = new FormData(); form.append('file', new Blob(['fixture content']), filename);
      const response = await fetch(`${base}/upload?key=Actual_Core_Test_Key_12345`, { method: 'POST', body: form });
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      assert.equal(result.success, true, JSON.stringify(result));
    };
    await upload('disabled.txt');
    await assert.rejects(readFile(join(dataDir, 'script-ran.txt')), { code: 'ENOENT' });
    await adapter.toggleScript({ stage: 'preProcess', name: 'explicit.js', enabled: true, version: created.version, revision: created.revision });
    await upload('enabled.txt');
    assert.equal(await readFile(join(dataDir, 'script-ran.txt'), 'utf8'), 'yes');
    assert.equal(await readFile(join(destination, 'enabled.txt'), 'utf8'), 'fixture content');
    state = await adapter.getState();
    const secondaryDisabled = await adapter.saveSettings({
      revision: state.revision, scope: 'global', changes: { 'settings.enableSecondUploader': { value: false } }
    });
    const alternateProfile = await adapter.saveProvider({
      revision: secondaryDisabled.revision, id: 'local', name: 'Alternate',
      values: { path: alternate, customUrl: 'https://example.test/alternate' }
    });
    const favored = await adapter.setFavorite({
      providerId: 'local', profileId: alternateProfile.profile._id, favorite: true, revision: alternateProfile.revision
    });
    const switched = await adapter.changeProfile({
      id: 'local', profileId: alternateProfile.profile._id, action: 'default', revision: favored.revision
    });
    assert.equal(switched.serviceReady, true);
    await upload('switched.txt');
    assert.equal(await readFile(join(alternate, 'switched.txt'), 'utf8'), 'fixture content');
    await assert.rejects(readFile(join(destination, 'switched.txt')), { code: 'ENOENT' });
    state = await adapter.getState();
    assert.equal(state.providers.find(provider => provider.id === 'local').defaultProfileId, alternateProfile.profile._id);
    assert.deepEqual(state.favorites, [
      { providerId: 'local', profileId: profile._id },
      { providerId: 'local', profileId: alternateProfile.profile._id }
    ]);
  } finally {
    if (application) { await application.controller.close(); await new Promise(resolve => application.server.close(resolve)); }
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
    await rm(root, { recursive: true, force: true });
  }
});
