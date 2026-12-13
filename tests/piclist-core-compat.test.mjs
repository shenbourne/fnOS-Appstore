import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { adaptCore } from '../piclist/app/panel/core-compat.mjs';

const execute = promisify(execFile);
const packageName = '@scope.with.dots/picgo-plugin-im.ge';

function pathParts(path) {
  if (Array.isArray(path)) return path;
  const parts = [];
  String(path).replace(/[^.[\]]+|\[(["'])((?:\\.|(?!\1).)*)\1\]/g, (match, quote, content) => {
    parts.push(quote ? content.replace(/\\(.)/g, '$1') : match);
    return match;
  });
  return parts;
}

function readPath(object, path) {
  const parts = typeof path === 'string' && Object.hasOwn(object, path) ? [path] : pathParts(path);
  return parts.reduce((value, part) => value?.[part], object);
}

function writePath(object, path, value) {
  const parts = typeof path === 'string' && Object.hasOwn(object, path) ? [path] : pathParts(path);
  if (parts.some(part => ['__proto__', 'constructor', 'prototype'].includes(part))) return;
  let target = object;
  for (const [index, part] of parts.entries()) {
    if (index === parts.length - 1) target[part] = structuredClone(value);
    else {
      if (target[part] === null || typeof target[part] !== 'object') {
        target[part] = /^\d+$/.test(parts[index + 1]) ? [] : {};
      }
      target = target[part];
    }
  }
}

function makeCore() {
  return class PicGo {
    constructor(config = {}, names = []) {
      this.disk = structuredClone(config);
      this._config = structuredClone(config);
      this.uploadConfig = new AsyncLocalStorage();
      this.runtimeConfigPaths = new Map();
      this.events = [];
      this.pluginLoader = { getFullList: () => names };
    }

    getConfig(name) {
      const snapshot = this.uploadConfig.getStore();
      if (snapshot) return structuredClone(name ? readPath(snapshot, name) : snapshot);
      const config = structuredClone(this.disk);
      for (const path of this.runtimeConfigPaths.values()) writePath(config, path, readPath(this._config, path));
      this._config = config;
      return name ? readPath(this._config, name) : this._config;
    }

    saveConfig(config) {
      if (config === null || typeof config !== 'object' || Array.isArray(config) || !Object.keys(config).length) {
        return 'invalid';
      }
      if (this.failSave) throw this.failSave;
      for (const [path, value] of Object.entries(config)) {
        writePath(this.disk, path, value);
        writePath(this._config, path, value);
        const snapshot = this.uploadConfig.getStore();
        if (snapshot) writePath(snapshot, path, value);
        const parts = pathParts(path);
        for (const [key, runtimePath] of this.runtimeConfigPaths) {
          if (parts.every((part, index) => part === runtimePath[index])) this.runtimeConfigPaths.delete(key);
        }
        this.events.push({ configName: path, value: structuredClone(value) });
      }
      return this.saveResult;
    }

    setConfig(config) {
      for (const [path, value] of Object.entries(config)) {
        writePath(this.uploadConfig.getStore() || this._config, path, value);
        if (!this.uploadConfig.getStore()) this.runtimeConfigPaths.set(path, pathParts(path));
      }
    }
  };
}

function client(config, names = []) {
  const Core = adaptCore(makeCore());
  return new Core(config, names);
}

test('unadapted Core path semantics reproduce the scoped dotted enablement mismatch', () => {
  const Core = makeCore();
  const engine = new Core({ picgoPlugins: { [packageName]: false } });
  assert.equal(engine.getConfig(`picgoPlugins.${packageName}`), undefined);
  engine.saveConfig({ [`picgoPlugins[${packageName}]`]: true });
  assert.deepEqual(engine.disk.picgoPlugins, {
    [packageName]: false, '@scope': { with: { 'dots/picgo-plugin-im': { ge: true } } }
  });
});

test('adapted loader reads literal flags before legacy nested flags, including falsy values', () => {
  for (const name of ['picgo-plugin-simple', 'picgo-plugin-im.ge', packageName]) {
    for (const value of [false, 0, '', undefined]) {
      const engine = client({ picgoPlugins: { [name]: value } });
      for (const path of [`picgoPlugins.${name}`, `picgoPlugins[${name}]`, `picgoPlugins[${JSON.stringify(name)}]`]) {
        assert.equal(engine.getConfig(path), value);
      }
    }
  }
  const engine = client({ picgoPlugins: { 'picgo-plugin-im.ge': false, 'picgo-plugin-im': { ge: true } } });
  assert.equal(engine.getConfig('picgoPlugins.picgo-plugin-im.ge'), false);
});

test('adapted loader writes exact package flags without altering legacy or sibling entries', () => {
  const engine = client({
    picgoPlugins: { 'picgo-plugin-im': { ge: false }, 'picgo-plugin-sibling': false }
  });
  engine.saveConfig({ 'picgoPlugins[picgo-plugin-im.ge]': true, [`picgoPlugins.${packageName}`]: false });
  assert.deepEqual(engine.disk.picgoPlugins, {
    'picgo-plugin-im': { ge: false }, 'picgo-plugin-sibling': false,
    'picgo-plugin-im.ge': true, [packageName]: false
  });
  assert.equal(engine.getConfig('picgoPlugins.picgo-plugin-im.ge'), true);
});

test('old nested flags and plugin configuration remain readable without eager migration', () => {
  const engine = client({
    picgoPlugins: { 'picgo-plugin-im': { ge: false } },
    'picgo-plugin-im': { ge: { token: 'legacy', sibling: 7 } }
  }, ['picgo-plugin-im.ge']);
  assert.equal(engine.getConfig('picgoPlugins.picgo-plugin-im.ge'), false);
  assert.deepEqual(engine.getConfig('picgo-plugin-im.ge'), { token: 'legacy', sibling: 7 });
  engine.saveConfig({ 'picgo-plugin-im.ge.token': 'updated' });
  assert.deepEqual(engine.disk['picgo-plugin-im'], { ge: { token: 'updated', sibling: 7 } });
  assert.equal(Object.hasOwn(engine.disk, 'picgo-plugin-im.ge'), false);
});

test('plugin whole-object saves create literal roots for dotted and scoped names', () => {
  for (const name of ['picgo-plugin-im.ge', packageName]) {
    const engine = client({});
    engine.saveConfig({ [name]: { token: '', enabled: false, count: 0 } });
    assert.deepEqual(engine.disk, { [name]: { token: '', enabled: false, count: 0 } });
    assert.deepEqual(engine.getConfig(name), { token: '', enabled: false, count: 0 });
  }
});

test('known plugin subpaths use the longest package name and preserve unrelated siblings', () => {
  const engine = client({
    picgoPlugins: { 'picgo-plugin-im': true, 'picgo-plugin-im.ge': true, [packageName]: true },
    'picgo-plugin-im.ge': { token: 'old', nested: { keep: 0 } },
    [packageName]: { token: 'scoped-old' }
  });
  assert.equal(engine.getConfig('picgo-plugin-im.ge.token'), 'old');
  engine.saveConfig({ 'picgo-plugin-im.ge.nested.enabled': false, [`${packageName}.token`]: 'new' });
  assert.deepEqual(engine.disk['picgo-plugin-im.ge'], { token: 'old', nested: { keep: 0, enabled: false } });
  assert.deepEqual(engine.disk[packageName], { token: 'new' });
});

test('discovered plugins can save new fields before a literal root exists', () => {
  const engine = client({}, [packageName]);
  engine.saveConfig({ [`${packageName}.token`]: 'new' });
  assert.deepEqual(engine.disk, { [packageName]: { token: 'new' } });
  const simultaneous = client({});
  simultaneous.saveConfig({ [`picgoPlugins[${packageName}]`]: true, [`${packageName}.token`]: 'batch' });
  assert.deepEqual(simultaneous.disk, { picgoPlugins: { [packageName]: true }, [packageName]: { token: 'batch' } });
});

test('ordinary lodash paths, explicit quoted paths and invalid input retain Core behavior', () => {
  const engine = client({ picBed: { uploader: 'smms' }, settings: { keep: 8 } });
  const patch = { 'settings.zero': 0, 'settings.enabled': false, 'settings.empty': '', 'items[0].value': 'first' };
  engine.saveConfig(patch);
  engine.saveConfig({ [`[${JSON.stringify(packageName)}].token`]: 'explicit' });
  assert.deepEqual(engine.getConfig('settings'), { keep: 8, zero: 0, enabled: false, empty: '' });
  assert.equal(engine.getConfig('items[0].value'), 'first');
  assert.equal(engine.getConfig(`['${packageName}'].token`), 'explicit');
  assert.equal(engine.getConfig('picBed.uploader'), 'smms');
  assert.deepEqual(patch, { 'settings.zero': 0, 'settings.enabled': false, 'settings.empty': '', 'items[0].value': 'first' });
  for (const input of [null, undefined, [], {}, 'invalid']) assert.equal(engine.saveConfig(input), 'invalid');
  assert.deepEqual(engine.getConfig(''), engine.getConfig());
});

test('explicit root writes override old nested values without deleting the legacy data', () => {
  const engine = client({ 'picgo-plugin-im': { ge: { token: 'legacy', sibling: 8 } } }, ['picgo-plugin-im.ge']);
  engine.saveConfig({ 'picgo-plugin-im.ge': { token: 'literal' } });
  assert.deepEqual(engine.getConfig('picgo-plugin-im.ge'), { token: 'literal' });
  assert.deepEqual(engine.disk['picgo-plugin-im'], { ge: { token: 'legacy', sibling: 8 } });
});

test('adaptation is idempotent and preserves the original constructor and save return value', () => {
  const Core = makeCore();
  assert.equal(adaptCore(Core), Core);
  const getConfig = Core.prototype.getConfig, saveConfig = Core.prototype.saveConfig;
  assert.equal(adaptCore(Core), Core);
  assert.equal(Core.prototype.getConfig, getConfig);
  assert.equal(Core.prototype.saveConfig, saveConfig);
  class Derived extends Core {}
  adaptCore(Derived);
  assert.equal(Derived.prototype.getConfig, getConfig);
  assert.equal(Derived.prototype.saveConfig, saveConfig);
  const engine = new Core({});
  engine.saveResult = 'original-result';
  assert.equal(engine.saveConfig({ [packageName]: { token: 'new' } }), 'original-result');
  assert.throws(() => adaptCore({}), /PicGo/);
  assert.throws(() => adaptCore(class {}), /PicGo/);
});

test('upload reads remain isolated clones and explicit saves update only the active snapshot', async () => {
  const engine = client({
    picgoPlugins: { [packageName]: false }, [packageName]: { token: 'original', sibling: 'old' },
    picBed: { uploader: 'default' }, settings: { keep: 0 }
  });
  const first = structuredClone(engine.getConfig()), second = structuredClone(first);
  first.picBed.uploader = 'first';
  second.picBed.uploader = 'second';
  const state = {};
  await Promise.all([
    engine.uploadConfig.run(first, async () => {
      await Promise.resolve();
      engine.getConfig(packageName).token = 'discarded-mutation';
      assert.equal(engine.getConfig(`${packageName}.token`), 'original');
      assert.equal(engine.getConfig(`picgoPlugins.${packageName}`), false);
      assert.equal(engine.getConfig('picBed.uploader'), 'first');
      engine.disk[packageName].sibling = 'external-update';
      engine.saveConfig({ [`${packageName}.token`]: 'saved', [`picgoPlugins.${packageName}`]: true });
      state.first = engine.getConfig(`${packageName}.token`);
      assert.equal(engine.getConfig(`${packageName}.sibling`), 'old');
    }),
    engine.uploadConfig.run(second, async () => {
      await Promise.resolve();
      state.second = engine.getConfig(`${packageName}.token`);
      assert.equal(engine.getConfig('picBed.uploader'), 'second');
      assert.equal(engine.getConfig(`picgoPlugins.${packageName}`), false);
    })
  ]);
  assert.deepEqual(state, { first: 'saved', second: 'original' });
  assert.deepEqual(engine.disk[packageName], { token: 'saved', sibling: 'external-update' });
  assert.equal(engine.getConfig('picBed.uploader'), 'default');
  assert.equal(engine.getConfig(`${packageName}.token`), 'saved');
});

test('unrelated runtime overrides survive saves and failed persistence changes no snapshot', () => {
  const engine = client({ settings: { mode: 'disk' }, [packageName]: { token: 'old' } });
  engine.setConfig({ 'settings.mode': 'runtime' });
  engine.saveConfig({ [packageName]: { token: 'new' } });
  assert.equal(engine.getConfig('settings.mode'), 'runtime');
  engine.saveConfig({ 'settings.mode': 'saved' });
  assert.equal(engine.getConfig('settings.mode'), 'saved');
  engine.failSave = new Error('disk failure');
  const snapshot = structuredClone(engine.getConfig());
  engine.uploadConfig.run(snapshot, () => {
    assert.throws(() => engine.saveConfig({ [`${packageName}.token`]: 'lost' }), /disk failure/);
    assert.equal(engine.getConfig(`${packageName}.token`), 'new');
  });
  assert.equal(engine.disk[packageName].token, 'new');
});

async function bootstrapFixture(context) {
  const directory = await mkdtemp(join(tmpdir(), 'piclist-core-compat-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const modulePath = join(directory, 'fake core.mjs');
  const fixture = [
    "import { AsyncLocalStorage } from 'node:async_hooks';",
    ...[pathParts, readPath, writePath, makeCore].map(factory => factory.toString()),
    'export const PicGo = makeCore();',
    `PicGo.create = async function () {
      const engine = new PicGo({ picgoPlugins: { ${JSON.stringify(packageName)}: false } });
      const enabled = engine.getConfig(${JSON.stringify(`picgoPlugins.${packageName}`)});
      if (enabled !== false) throw new Error('plugin loaded before adaptation');
      engine.saveConfig({ ${JSON.stringify(`picgoPlugins[${packageName}]`)}: true });
      return engine;
    };`
  ].join('\n');
  await writeFile(modulePath, fixture);
  return { directory, modulePath, moduleURL: pathToFileURL(modulePath).href };
}

test('Node --import adapts the same ESM constructor before the CLI creates its client', async context => {
  const fixture = await bootstrapFixture(context);
  const cli = join(fixture.directory, 'cli.mjs');
  await writeFile(cli, `
    import { PicGo } from ${JSON.stringify(fixture.moduleURL)};
    const engine = await PicGo.create();
    process.stdout.write(JSON.stringify(engine.disk));
  `);
  const bootstrap = fileURLToPath(new URL('../piclist/app/panel/core-bootstrap.mjs', import.meta.url));
  const output = await execute(process.execPath, ['--import', pathToFileURL(bootstrap).href, cli], {
    env: { ...process.env, PICLIST_CORE_MODULE: fixture.modulePath }, timeout: 15000
  });
  assert.deepEqual(JSON.parse(output.stdout), { picgoPlugins: { [packageName]: true } });
});

test('bootstrap exports the adapted Core for normal worker imports and accepts file URLs', async context => {
  const fixture = await bootstrapFixture(context);
  const bootstrap = new URL('../piclist/app/panel/core-bootstrap.mjs', import.meta.url).href;
  const output = await execute(process.execPath, ['--input-type=module', '-e', `
    import { PicGo } from ${JSON.stringify(bootstrap)};
    const engine = await PicGo.create();
    process.stdout.write(JSON.stringify(engine.disk));
  `], { env: { ...process.env, PICLIST_CORE_MODULE: fixture.moduleURL }, timeout: 15000 });
  assert.deepEqual(JSON.parse(output.stdout), { picgoPlugins: { [packageName]: true } });
});

test('bootstrap fails startup when the selected module lacks the required Core methods', async context => {
  const fixture = await bootstrapFixture(context);
  await writeFile(fixture.modulePath, 'export class PicGo {}');
  const bootstrap = new URL('../piclist/app/panel/core-bootstrap.mjs', import.meta.url).href;
  await assert.rejects(execute(process.execPath, ['--import', bootstrap, '-e', 'process.stdout.write("cli-started")'], {
    env: { ...process.env, PICLIST_CORE_MODULE: fixture.moduleURL }, timeout: 15000
  }), error => error.code !== 0 && !error.stdout.includes('cli-started') && /PicGo/.test(error.stderr));
});
