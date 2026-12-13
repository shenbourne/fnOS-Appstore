import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createBackendController, createJobs, runCoreWorker } from '../piclist/app/panel/runtime.mjs';
import { mkdtemp, writeFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { coreFields, executeCoreOperation } from '../piclist/app/panel/core-worker.mjs';

function settingsEngine(config) {
  return {
    VERSION: 'test', getConfig: key => key ? config[key] : config,
    helper: {
      uploader: { getIdList: () => ['local'], get: () => ({ name: 'Local' }) },
      transformer: { getIdList: () => ['custom'], get: () => ({ name: 'Custom', config: () => [{ name: 'count', type: 'number', default: 1, validate: value => value > 0 || '须大于零' }] }) }
    },
    configManager: { getAllUploaderConfigs: () => [], getCurrentUploaderConfig: () => undefined },
    i18n: { getLanguageList: () => ['zh-CN', 'en', 'custom-language'] }
  };
}

test('uploader and transformer multi-select defaults remain arrays and reject scalar submissions', async () => {
  const declaration = [{ name: 'targets', type: 'checkbox', default: ['a', 'b'], choices: ['a', 'b'] }];
  const form = await coreFields({}, declaration, {}, true);
  assert.deepEqual(form.fields[0].default, ['a', 'b']);
  assert.deepEqual(form.values.targets, ['a', 'b']);
  const empty = await coreFields({}, [{ ...declaration[0], default: [] }], {}, true);
  assert.deepEqual(empty.values.targets, []);
  await assert.rejects(coreFields({}, declaration, { targets: 'a' }, true), /targets/);
});

test('settings operations use registered Core capabilities and validate transformer callbacks', async () => {
  const config = { picBed: {}, transformer: { custom: { unknown: false } } };
  const engine = settingsEngine(config);
  const response = await executeCoreOperation(engine, 'settings.read');
  assert.ok(response.result.fields.find(field => field.key === 'settings.language').choices.includes('custom-language'));
  assert.deepEqual(response.result.fields.find(field => field.key === 'picBed.transformer').choices, [{ name: 'Custom', value: 'custom' }]);
  await assert.rejects(executeCoreOperation(engine, 'settings.save', { scope: 'global', changes: { 'transformer.custom': { value: { count: 0 } } } }), /须大于零/);
  const saved = await executeCoreOperation(engine, 'settings.save', { scope: 'global', changes: { 'transformer.custom': { value: { count: 2 } } } });
  assert.deepEqual(saved.config.transformer.custom, { unknown: false, count: 2 });
});

test('jobs report native package failures rather than presenting a successful task', async () => {
  const jobs = createJobs();
  const job = jobs.start('install', async () => ({ success: false, error: '安装失败' }));
  await jobs.wait(job.id);
  assert.equal(jobs.get(job.id).status, 'failed');
  assert.equal(jobs.get(job.id).message, '安装失败');
});

test('a drain timeout restores admission for the still-running service', async () => {
  const controller = createBackendController({
    start: () => Object.assign(new EventEmitter(), { kill() { this.emit('exit'); } }),
    waitReady: async () => {}, timeoutMs: 10
  });
  await controller.start();
  controller.lifecycle.beginUpload();
  await assert.rejects(controller.drain(), /已有上传/);
  assert.equal(controller.status().accepting, true);
  controller.lifecycle.endUpload();
  await controller.close();
});

test('backend drain rejects new uploads, waits active uploads and survives restart failure', async () => {
  let starts = 0, fail = false;
  const controller = createBackendController({
    start() {
      starts++;
      const child = new EventEmitter();
      child.kill = () => { queueMicrotask(() => child.emit('exit', 0)); return true; };
      return child;
    },
    waitReady: async () => { if (fail) throw new Error('not ready'); },
    timeoutMs: 1000
  });
  await controller.start();
  controller.lifecycle.beginUpload();
  let drained = false;
  const waiting = controller.drain().then(() => { drained = true; });
  await assert.rejects(controller.lifecycle.waitReady(), error => error.status === 503);
  assert.equal(drained, false);
  controller.lifecycle.endUpload();
  await waiting;
  fail = true;
  await assert.rejects(controller.restart(), /not ready/);
  assert.equal(controller.status().ready, false);
  fail = false;
  await controller.restart();
  assert.equal(controller.status().ready, true);
  assert.equal(starts, 3);
  await controller.close();
});

test('backend restart waits for initial startup and never overlaps child processes', async () => {
  let releaseStartup, launches = 0, live = 0, maximum = 0;
  const startup = new Promise(resolve => { releaseStartup = resolve; });
  const controller = createBackendController({
    start() {
      launches++;
      live++;
      maximum = Math.max(maximum, live);
      const child = Object.assign(new EventEmitter(), { exitCode: null });
      child.kill = () => {
        live--;
        child.exitCode = 0;
        queueMicrotask(() => child.emit('exit', 0));
        return true;
      };
      return child;
    },
    waitReady: async () => { if (launches === 1) await startup; }
  });
  const starting = controller.start();
  const restarting = controller.restart();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(launches, 1, 'restart must await initial readiness');
  releaseStartup();
  await Promise.all([starting, restarting]);
  assert.equal(maximum, 1);
  await controller.close();
  assert.equal(live, 0);
});

test('plugin jobs expose bounded public progress and finish both success and failure', async () => {
  const jobs = createJobs();
  const job = jobs.start('install', async () => ({ ok: true }));
  assert.ok(job.id);
  await jobs.wait(job.id);
  assert.equal(jobs.get(job.id).status, 'success');
  const failure = jobs.start('update', async () => { throw new Error('unexpected secret output'); });
  await jobs.wait(failure.id);
  assert.equal(jobs.get(failure.id).status, 'failed');
  assert.doesNotMatch(JSON.stringify(jobs.get(failure.id)), /secret/);
  assert.throws(() => jobs.get('missing'), error => error.status === 404);
});

test('disposable worker isolates stdout and removes its temporary configuration', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'piclist-transport-'));
  const fake = join(dir, 'core.mjs');
  await writeFile(fake, `import {readFile} from 'node:fs/promises';
export const PicGo={create:async path=>{console.log('plugin noise'); const config=JSON.parse(await readFile(path,'utf8')); return {VERSION:'test',getConfig:key=>key?config[key]:config,helper:{uploader:{getIdList:()=>[]},transformer:{getIdList:()=>[]}},configManager:{}};}};`);
  try {
    const result = await runCoreWorker({ configPath: join(dir, 'data.json'), config: { picBed: { uploader: 'local' } }, operation: 'state', modulePath: pathToFileURL(fake).href });
    assert.equal(result.result.version, 'test');
    assert.equal(result.result.current, 'local');
    assert.deepEqual(await readdir(dir), ['core.mjs']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
