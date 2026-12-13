import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  evaluateFields, getPluginState, savePluginConfig, togglePlugin, runPluginOperation
} from '../piclist/app/panel/plugins.mjs';
import { createCatalog, parseCatalog } from '../piclist/app/panel/catalog.mjs';

async function fixture(run) {
  const dataDir = await mkdtemp(join(tmpdir(), 'piclist-plugins-'));
  try { await run(dataDir); }
  finally { await rm(dataDir, { recursive: true, force: true }); }
}

async function packageFile(dataDir, name, metadata = {}) {
  const directory = join(dataDir, 'node_modules', name);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'package.json'), JSON.stringify({ name, version: '1.2.3', ...metadata }));
}

function engineFixture(dataDir, config = {}, interfaces = {}) {
  const state = structuredClone({ picBed: {}, picgoPlugins: {}, ...config });
  const loaded = new Set(Object.keys(interfaces).filter(name => state.picgoPlugins[name] !== false));
  const discovered = new Set(Object.keys(interfaces));
  const calls = [];
  const registry = () => ({
    pluginIdMap: new Map(),
    getIdList() { return [...this.pluginIdMap.values()].flat(); }
  });
  const engine = {
    baseDir: dataDir,
    helper: { uploader: registry(), transformer: registry() },
    getConfig(key) {
      if (!key) return structuredClone(state);
      return structuredClone(key.split('.').reduce((value, segment) => value?.[segment], state));
    },
    saveConfig(changes) {
      for (const [key, value] of Object.entries(changes)) {
        const literal = /^\["(.*)"\]$/.test(key) ? JSON.parse(key.slice(1, -1)) : key;
        state[literal] = structuredClone(value);
      }
    },
    pluginLoader: {
      getList: () => [...loaded],
      getFullList: () => [...discovered],
      hasPlugin: name => discovered.has(name),
      async getPlugin(name) {
        if (interfaces[name] instanceof Error) throw interfaces[name];
        return interfaces[name];
      },
      async registerPlugin(name) {
        discovered.add(name);
        if (state.picgoPlugins[name] !== false && interfaces[name] && !(interfaces[name] instanceof Error)) {
          loaded.add(name);
          state.picgoPlugins[name] = true;
        }
      },
      unregisterPlugin(name) {
        loaded.delete(name);
        discovered.delete(name);
        delete state.picgoPlugins[name];
        engine.helper.uploader.pluginIdMap.delete(name);
        engine.helper.transformer.pluginIdMap.delete(name);
      }
    },
    pluginHandler: Object.fromEntries(['install', 'update', 'uninstall'].map(action => [
      action, async (names, options) => {
        calls.push({ action, names, options });
        if (action === 'uninstall') engine.pluginLoader.unregisterPlugin(names[0]);
        if (action === 'install') {
          const name = names[0].replace(/@[^@/]+$/, '');
          if (!engine.pluginLoader.hasPlugin(name)) await engine.pluginLoader.registerPlugin(name);
        }
        return { success: true, body: names };
      }
    ]))
  };
  return { engine, state, calls, loaded };
}

const readme = `# Awesome-PicGo
## :rocket: Plugin for PicGo
| Name | Introduction | CLI | GUI |
| --- | --- | --- | --- |
| [picgo-plugin-alpha](https://github.com/example/alpha) | An **uploader** with [docs](https://example.com). | :white_check_mark: | :x: |
| [@scope/picgo-plugin-beta](https://github.com/example/beta) | Text with \\| pipe. | ❌ | ✅ |
| [picgo-plugin-alpha](https://github.com/example/fork) | Another repository. | ✔️ | ✘ |
## :hammer_and_wrench: Plugin for Other APPs
| Name | Introduction | CLI | GUI |
| --- | --- | --- | --- |
| [picgo-plugin-unrelated](https://github.com/example/unrelated) | Other app. | ✅ | ✅ |
`;

test('catalog parses only the full PicGo table, including GUI-only, scoped and duplicate names', () => {
  assert.deepEqual(parseCatalog(readme), [
    { name: 'picgo-plugin-alpha', packageName: 'picgo-plugin-alpha', description: 'An uploader with docs.', repository: 'https://github.com/example/alpha', cli: true, gui: false },
    { name: '@scope/picgo-plugin-beta', packageName: '@scope/picgo-plugin-beta', description: 'Text with | pipe.', repository: 'https://github.com/example/beta', cli: false, gui: true },
    { name: 'picgo-plugin-alpha', packageName: 'picgo-plugin-alpha', description: 'Another repository.', repository: 'https://github.com/example/fork', cli: true, gui: false }
  ]);
});

test('catalog rejects missing tables, malformed rows, unsafe links and unknown support flags', () => {
  for (const text of ['', readme.replace('Plugin for PicGo', 'Plugins elsewhere'),
    readme.replace(':white_check_mark:', 'maybe'), readme.replace('https://github.com/example/alpha', 'javascript:alert'),
    readme.replace('| :white_check_mark: | :x: |', '| :white_check_mark: |')]) {
    assert.throws(() => parseCatalog(text), /目录|表|标记|链接/);
  }
});

test('bundled catalog works offline and retains the pinned source commit and all 100 rows', async () => {
  await fixture(async dataDir => {
    const catalog = createCatalog({ dataDir, fetchImpl: () => { throw new Error('unexpected network'); } });
    const result = await catalog.get();
    assert.equal(result.items.length, 100);
    assert.match(JSON.stringify(result.source), /77961b44f7e234cb2c08874914d88583e8b6e21b/);
    assert.ok(Number.isFinite(Date.parse(result.updatedAt)));
    assert.ok(result.items.some(item => !item.cli && item.gui));
    assert.ok(result.items.some(item => item.packageName === 'picgo-plugin-im.ge-uploader'));
    assert.ok(result.items.every(item => /^picgo-plugin-/.test(item.packageName)));
    result.items.length = 0;
    assert.equal((await catalog.get()).items.length, 100);
  });
});

test('manual refresh persists the last good catalog and reports network/parse failures without replacing it', async () => {
  await fixture(async dataDir => {
    let failure;
    let responseText = readme;
    const fetchImpl = async (url, options) => {
      assert.match(url, /^https:\/\/raw\.githubusercontent\.com\/PicGo\/Awesome-PicGo\//);
      assert.ok(options.signal);
      if (failure) throw failure;
      return { ok: true, text: async () => responseText };
    };
    const catalog = createCatalog({ dataDir, fetchImpl });
    const refreshed = await catalog.refresh();
    assert.equal(refreshed.items.length, 3);
    assert.ok(!refreshed.warning);
    const cached = await createCatalog({ dataDir, fetchImpl }).get();
    assert.deepEqual(cached, refreshed);
    failure = new Error('offline');
    const failed = await catalog.refresh();
    assert.deepEqual(failed.items, refreshed.items);
    assert.equal(failed.updatedAt, refreshed.updatedAt);
    assert.match(failed.warning, /offline/);
    failure = undefined;
    responseText = readme.replace('Plugin for PicGo', 'Missing table');
    assert.match((await catalog.refresh()).warning, /表|目录/);
    assert.deepEqual((await createCatalog({ dataDir, fetchImpl }).get()).items, refreshed.items);
  });
});

test('unwritable cache and invalid HTTP responses preserve the bundled fallback', async () => {
  await fixture(async dataDir => {
    const blocked = join(dataDir, 'file');
    await writeFile(blocked, 'not a directory');
    const catalog = createCatalog({
      dataDir: blocked, fetchImpl: async () => ({ ok: true, text: async () => readme })
    });
    const result = await catalog.refresh();
    assert.equal(result.items.length, 100);
    assert.match(result.warning, /缓存|ENOTDIR|EEXIST/);
    const http = createCatalog({ dataDir, fetchImpl: async () => ({ ok: false, status: 503 }) });
    assert.match((await http.refresh()).warning, /503/);
  });
});

test('inventory merges manifest, disk, enablement and loader states without hiding broken or missing packages', async () => {
  await fixture(async dataDir => {
    await writeFile(join(dataDir, 'package.json'), JSON.stringify({
      dependencies: { 'picgo-plugin-good': '^1', 'picgo-plugin-missing': '^2', lodash: '^4' },
      devDependencies: { 'picgo-plugin-off': '^3' }
    }));
    for (const name of ['picgo-plugin-good', 'picgo-plugin-off', '@scope/picgo-plugin-broken', 'picgo-plugin-orphan']) {
      await packageFile(dataDir, name);
    }
    const { engine } = engineFixture(dataDir, { picgoPlugins: { 'picgo-plugin-off': false } }, {
      'picgo-plugin-good': { config: () => [{ name: 'key', type: 'password' }] },
      'picgo-plugin-off': {},
      '@scope/picgo-plugin-broken': new Error('entry not found')
    });
    const { items } = await getPluginState(engine, dataDir);
    assert.equal(items.length, 5);
    const byName = Object.fromEntries(items.map(item => [item.name, item]));
    assert.equal(byName['picgo-plugin-good'].version, '1.2.3');
    assert.equal(byName['picgo-plugin-good'].loaded, true);
    assert.equal(byName['picgo-plugin-off'].enabled, false);
    assert.equal(byName['picgo-plugin-off'].loaded, false);
    assert.match(byName['picgo-plugin-missing'].error, /缺失|不存在/);
    assert.match(byName['@scope/picgo-plugin-broken'].error, /entry not found/);
    assert.equal(byName['@scope/picgo-plugin-broken'].loaded, false);
    assert.equal(byName['picgo-plugin-orphan'].installed, true);
  });
});

test('field evaluation runs async callbacks on the server and returns JSON without executable functions', async () => {
  const { engine } = engineFixture('');
  const fields = [
    { name: 'mode', type: 'input', filter: async value => value.trim() },
    { name: 'count', type: 'number', required: true, default: 7, validate: async value => value >= 0 },
    { name: 'flag', type: 'confirm', required: true },
    { name: 'secret', type: 'password', when: async values => values.mode === 'advanced', validate: () => false },
    { name: 'choice', type: 'list', choices: async values => [{ name: values.mode, value: 'a' }] },
    { name: 'help', type: 'note', message: async values => `Mode: ${values.mode}` }
  ];
  const result = await evaluateFields(engine, fields, { mode: ' basic ', count: 0, flag: false, choice: 'a' });
  assert.equal(result.values.mode, 'basic');
  assert.equal(result.values.count, 0);
  assert.equal(result.values.flag, false);
  assert.equal(result.fields.find(field => field.name === 'secret').visible, false);
  assert.equal(result.fields.find(field => field.name === 'choice').choices[0].name, 'basic');
  assert.equal(result.fields.find(field => field.name === 'help').message, 'Mode: basic');
  assert.deepEqual(result.errors, {});
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  assert.equal(typeof result.fields[0].filter, 'undefined');
  assert.deepEqual(fields[0].name, 'mode');
});

test('configuration saves filtered literal keys, preserves unknown values and does not persist defaults', async () => {
  await fixture(async dataDir => {
    const name = '@scope/picgo-plugin-im.ge';
    await packageFile(dataDir, name);
    const { engine, state } = engineFixture(dataDir, {
      [name]: { 'literal.key': 'old', unknown: { keep: false }, flag: true },
      untouched: { keep: 0 }
    }, {
      [name]: { config: ctx => {
        assert.equal(ctx, engine);
        return [
          { name: 'literal.key', type: 'input', filter: value => value.trim() },
          { name: 'flag', type: 'confirm', required: true },
          { name: 'count', type: 'number', default: 8 }
        ];
      } }
    });
    await savePluginConfig(engine, { name, values: { 'literal.key': ' new ', flag: false } });
    assert.deepEqual(state[name], { 'literal.key': 'new', unknown: { keep: false }, flag: false });
    assert.deepEqual(state.untouched, { keep: 0 });
    assert.equal(state['@scope/picgo-plugin-im'], undefined);
    assert.equal(state[name].literal, undefined);
  });
});

test('invalid visible fields, callback failures and undeclared submitted keys cannot mutate configuration', async () => {
  await fixture(async dataDir => {
    const name = 'picgo-plugin-forms';
    await packageFile(dataDir, name);
    const secret = 'private-example-token';
    const { engine, state } = engineFixture(dataDir, { [name]: { token: secret, unknown: 1 } }, {
      [name]: { config: () => [
        { name: 'token', type: 'password', validate: value => `Bad token ${value}` },
        { name: 'count', type: 'number' },
        { name: 'choice', type: 'list', choices: ['yes', 'no'] }
      ] }
    });
    const before = structuredClone(state);
    for (const values of [{ token: secret }, { count: 'NaN' }, { choice: 'other' }, { unknown: 2 },
      JSON.parse('{"__proto__":{"polluted":true}}')]) {
      await assert.rejects(savePluginConfig(engine, { name, values }), error => {
        assert.equal(error.status, 400);
        assert.ok(!error.message.includes(secret));
        return true;
      });
      assert.deepEqual(state, before);
    }
    const result = await evaluateFields(engine, [
      { name: 'token', type: 'password', validate: () => { throw new Error(secret); } }
    ], { token: secret });
    assert.ok(result.errors.token);
    assert.ok(!JSON.stringify(result.errors).includes(secret));
    assert.equal({}.polluted, undefined);
  });
});

test('missing and form-less plugins reject configuration writes', async () => {
  await fixture(async dataDir => {
    await packageFile(dataDir, 'picgo-plugin-no-form');
    const { engine } = engineFixture(dataDir, {}, { 'picgo-plugin-no-form': {} });
    await assert.rejects(savePluginConfig(engine, { name: 'picgo-plugin-missing', values: {} }), /不存在|缺失/);
    await assert.rejects(savePluginConfig(engine, { name: 'picgo-plugin-no-form', values: { key: 1 } }), /表单|配置/);
  });
});

test('active primary, enabled secondary and transformer owners cannot be disabled or uninstalled', async () => {
  await fixture(async dataDir => {
    for (const role of ['primary', 'secondary', 'transformer']) {
      const name = `picgo-plugin-${role}`;
      await packageFile(dataDir, name);
      const { engine, state, calls } = engineFixture(dataDir, {
        picBed: { uploader: 'primary-id', current: 'ignored-id', secondUploader: 'secondary-id', transformer: 'transformer-id' },
        settings: { enableSecondUploader: true }
      }, { [name]: {} });
      const type = role === 'transformer' ? 'transformer' : 'uploader';
      engine.helper[type].pluginIdMap.set(name, [`${role}-id`]);
      const before = structuredClone(state);
      await assert.rejects(togglePlugin(engine, { name, enabled: false }), error => error.status === 409);
      await assert.rejects(runPluginOperation(engine, { action: 'uninstall', name }), error => error.status === 409);
      assert.deepEqual(state, before);
      assert.equal(calls.length, 0);
    }
  });
});

test('legacy primary fallback and declared handler names are protected; inactive secondary can be disabled', async () => {
  await fixture(async dataDir => {
    const name = 'picgo-plugin-owner';
    await packageFile(dataDir, name);
    const { engine, state } = engineFixture(dataDir, { picBed: { current: 'custom-id' } }, { [name]: { uploader: 'custom-id' } });
    await assert.rejects(togglePlugin(engine, { name, enabled: false }), error => error.status === 409);
    state.picBed.uploader = 'built-in';
    state.picBed.secondUploader = 'custom-id';
    state.settings = { enableSecondUploader: false };
    await togglePlugin(engine, { name, enabled: false });
    assert.equal(state.picgoPlugins[name], false);
    assert.equal(engine.pluginLoader.getList().includes(name), false);
  });
});

test('toggle persists literal enablement, preserves sibling records and reports registration failures', async () => {
  await fixture(async dataDir => {
    const name = 'picgo-plugin-im.ge';
    await packageFile(dataDir, name);
    const { engine, state } = engineFixture(dataDir, {
      picgoPlugins: { [name]: false, 'picgo-plugin-other': false },
      [name]: { key: 'retained' }
    }, { [name]: new Error('invalid entry') });
    const result = await togglePlugin(engine, { name, enabled: true });
    assert.equal(state.picgoPlugins[name], true);
    assert.equal(state.picgoPlugins['picgo-plugin-other'], false);
    assert.deepEqual(state[name], { key: 'retained' });
    assert.equal(result.loaded, false);
    assert.ok(result.error);
    await assert.rejects(togglePlugin(engine, { name, enabled: 'false' }), error => error.status === 400);
  });
});

test('package operations validate names, explicit versions and tags before invoking Core', async () => {
  await fixture(async dataDir => {
    const { engine, calls } = engineFixture(dataDir);
    for (const name of ['bad', '../picgo-plugin-bad', 'picgo-plugin-x;echo', 'picgo-plugin-x@next',
      '--registry=bad', '@scope/other', 'picgo-plugin-x/../../bad']) {
      await assert.rejects(runPluginOperation(engine, { action: 'install', name }), error => error.status === 400);
    }
    for (const version of ['--bad', '^1.2.3', '1;whoami', 'file:../x', 'https://x', 'next tag', '1.2', '1.2.3\n', '01.2.3']) {
      await assert.rejects(runPluginOperation(engine, { action: 'install', name: 'picgo-plugin-test', version }), error => error.status === 400);
    }
    assert.equal(calls.length, 0);
    for (const version of ['1.2.3', '1.2.3-beta.1+build.7', 'next', 'latest']) {
      await runPluginOperation(engine, { action: 'install', name: '@scope/picgo-plugin-test', version });
      assert.deepEqual(calls.at(-1), {
        action: 'install', names: [`@scope/picgo-plugin-test@${version}`], options: { silent: true }
      });
    }
    await assert.rejects(runPluginOperation(engine, { action: 'execute', name: 'picgo-plugin-test' }), error => error.status === 400);
  });
});

test('versioned updates actually use npm install after removing discovery, and preserve disabled state and config', async () => {
  await fixture(async dataDir => {
    const name = 'picgo-plugin-update';
    await packageFile(dataDir, name);
    const { engine, state, calls } = engineFixture(dataDir, {
      picgoPlugins: { [name]: false }, [name]: { token: 'kept', unknown: 0 }
    }, { [name]: {} });
    await runPluginOperation(engine, { action: 'update', name, version: '2.0.0' });
    assert.deepEqual(calls[0], { action: 'install', names: [`${name}@2.0.0`], options: { silent: true } });
    assert.equal(state.picgoPlugins[name], false);
    assert.deepEqual(state[name], { token: 'kept', unknown: 0 });
    await runPluginOperation(engine, { action: 'update', name });
    assert.equal(calls[1].action, 'update');
    await runPluginOperation(engine, { action: 'uninstall', name });
    assert.deepEqual(state[name], { token: 'kept', unknown: 0 });
  });
});

test('npm failure remains distinguishable from a successful install with a load failure', async () => {
  await fixture(async dataDir => {
    const name = 'picgo-plugin-failure';
    await packageFile(dataDir, name);
    const { engine } = engineFixture(dataDir, {}, { [name]: new Error('load failed') });
    engine.pluginHandler.update = async () => ({ success: false, body: 'registry unavailable' });
    const failed = await runPluginOperation(engine, { action: 'update', name });
    assert.equal(failed.success, false);
    assert.match(failed.error, /registry unavailable/);
    engine.pluginHandler.install = async () => ({ success: true, body: [name] });
    const installed = await runPluginOperation(engine, { action: 'install', name });
    assert.equal(installed.success, true);
    assert.equal(installed.loaded, false);
    assert.ok(installed.error);
  });
});

test('registration state is independent of a failing configuration form', async () => {
  await fixture(async dataDir => {
    const name = 'picgo-plugin-form-error';
    await packageFile(dataDir, name);
    const { engine } = engineFixture(dataDir, {}, {
      [name]: { config: () => { throw new Error('private-form-token'); } }
    });
    const result = (await getPluginState(engine, dataDir)).items[0];
    assert.equal(result.loaded, true);
    assert.ok(result.error);
    assert.ok(!result.error.includes('private-form-token'));
    await assert.rejects(savePluginConfig(engine, { name, values: {} }), error => {
      assert.ok(!error.message.includes('private-form-token'));
      assert.equal(error.status, 400);
      return true;
    });
  });
});

test('failed versioned update retains enablement even when Core exposes a live configuration object', async () => {
  await fixture(async dataDir => {
    const name = 'picgo-plugin-live-config';
    await packageFile(dataDir, name);
    const { engine, state } = engineFixture(dataDir, {
      picgoPlugins: { [name]: false, 'picgo-plugin-sibling': true }, [name]: { unknown: 0 }
    }, { [name]: {} });
    engine.getConfig = () => state;
    engine.pluginHandler.install = async () => { throw new Error('npm failed'); };
    const result = await runPluginOperation(engine, { action: 'update', name, version: '2.0.0' });
    assert.equal(result.success, false);
    assert.deepEqual(state.picgoPlugins, { [name]: false, 'picgo-plugin-sibling': true });
    assert.deepEqual(state[name], { unknown: 0 });
  });
});

test('reinstalling a disabled or missing discovered plugin actually invokes installation and preserves preferences', async () => {
  await fixture(async dataDir => {
    const name = 'picgo-plugin-repair';
    await writeFile(join(dataDir, 'package.json'), JSON.stringify({ dependencies: { [name]: '^1.0.0' } }));
    const { engine, state } = engineFixture(dataDir, { picgoPlugins: { [name]: false } }, { [name]: {} });
    engine.pluginHandler.install = async ([specifier]) => {
      if (!engine.pluginLoader.hasPlugin(name)) {
        await packageFile(dataDir, name, { version: specifier.endsWith('@2.0.0') ? '2.0.0' : '1.0.0' });
        await engine.pluginLoader.registerPlugin(name);
      }
      return { success: true, body: [name] };
    };
    const result = await runPluginOperation(engine, { action: 'install', name, version: '2.0.0' });
    assert.equal(result.success, true);
    assert.equal(JSON.parse(await readFile(join(dataDir, 'node_modules', name, 'package.json'), 'utf8')).version, '2.0.0');
    assert.equal(state.picgoPlugins[name], false);
  });
});

test('hidden fields are neither filtered nor overwritten, and defaults are read without being saved', async () => {
  await fixture(async dataDir => {
    const name = 'picgo-plugin-conditions';
    await packageFile(dataDir, name);
    const { engine, state } = engineFixture(dataDir, { [name]: { mode: false, secret: 'old' } }, {
      [name]: { config: () => [
        { name: 'mode', type: 'confirm' },
        { name: 'secret', type: 'password', required: true, when: values => values.mode,
          filter: () => { throw new Error('hidden callback ran'); } },
        { name: 'count', type: 'number', default: 5 }
      ] }
    });
    const result = await savePluginConfig(engine, { name, values: { mode: false, secret: 'new' } });
    assert.equal(result.values.secret, 'old');
    assert.equal(state[name].count, undefined);
    assert.equal(result.fields.find(field => field.name === 'count').value, 5);
  });
});

test('corrupted persistent catalog falls back to bundled data and can be repaired by a refresh', async () => {
  await fixture(async dataDir => {
    await writeFile(join(dataDir, 'fnos-plugin-catalog.json'), '{"items":[]}');
    const catalog = createCatalog({ dataDir, fetchImpl: async () => ({ ok: true, text: async () => readme }) });
    const before = await catalog.get();
    assert.equal(before.items.length, 100);
    assert.ok(before.warning);
    const refreshed = await catalog.refresh();
    assert.equal(refreshed.items.length, 3);
    assert.equal(refreshed.warning, undefined);
  });
});

test('native dotted package enablement writes cannot create nested records or leave an uninstalled flag', async () => {
  await fixture(async dataDir => {
    const name = 'picgo-plugin-im.ge';
    await packageFile(dataDir, name);
    const { engine, state } = engineFixture(dataDir, {
      picgoPlugins: { 'picgo-plugin-sibling': false }
    }, { [name]: {} });
    engine.pluginHandler.install = async () => {
      state.picgoPlugins['picgo-plugin-im'] = { ge: true };
      return { success: true, body: [name] };
    };
    engine.pluginHandler.uninstall = async () => {
      delete state.picgoPlugins['picgo-plugin-im'];
      return { success: true, body: [name] };
    };
    await runPluginOperation(engine, { action: 'install', name });
    assert.deepEqual(state.picgoPlugins, { 'picgo-plugin-sibling': false, [name]: true });
    await runPluginOperation(engine, { action: 'uninstall', name });
    assert.deepEqual(state.picgoPlugins, { 'picgo-plugin-sibling': false });
  });
});

test('an install cannot enable a previously disabled dotted package through Core path parsing', async () => {
  await fixture(async dataDir => {
    const name = 'picgo-plugin-im.ge';
    await packageFile(dataDir, name);
    const { engine, state, loaded } = engineFixture(dataDir, { picgoPlugins: { [name]: false } });
    engine.pluginHandler.install = async () => {
      loaded.add(name);
      state.picgoPlugins['picgo-plugin-im'] = { ge: true };
      return { success: true, body: [name] };
    };
    await runPluginOperation(engine, { action: 'install', name });
    assert.deepEqual(state.picgoPlugins, { [name]: false });
    assert.equal(engine.pluginLoader.getList().includes(name), false);
  });
});

test('field groups and separators are display-only and accept missing input names', async () => {
  const { engine } = engineFixture('');
  const result = await evaluateFields(engine, [
    { type: 'separator', message: 'Credentials' },
    { name: 'token', type: 'password', default: '' },
    { type: 'note', message: values => values.token ? 'Configured' : 'Empty' }
  ], {});
  assert.equal(result.fields[0].message, 'Credentials');
  assert.equal(result.fields[2].message, 'Empty');
  assert.deepEqual(result.values, {});
  assert.deepEqual(result.errors, {});
});
