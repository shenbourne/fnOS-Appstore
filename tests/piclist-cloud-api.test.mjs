import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPanelServer } from '../piclist/app/panel/server.mjs';
import { createCloudAdapters, cloudCapabilities, cloudItem } from '../piclist/app/panel/cloud-adapter.mjs';
import { createCloudConfig } from '../piclist/app/panel/cloud-config.mjs';
import { createCloudJobs } from '../piclist/app/panel/cloud-jobs.mjs';
import { createCloudManager } from '../piclist/app/panel/cloud-manager.mjs';
import { createWebdavAdapter } from '../piclist/app/panel/cloud-webdav.mjs';
import { createSftpAdapter } from '../piclist/app/panel/cloud-sftp.mjs';

const secret = '{{SECRET_fonlrm2b}}';
const signature = 'signed-query-fixture';
const providers = {
  'aws-s3-plist': { bucketName: 'images', accessKeyID: 'fixture-access', secretAccessKey: secret, baseDir: 'root' },
  github: { repo: 'owner/images', token: 'fixture-token', branch: 'main', baseDir: 'root' },
  local: { baseDir: '/srv/images' },
  webdavplist: { host: 'https://dav.example/storage', username: 'user', password: 'dav-password-fixture', baseDir: '/root' },
  sftpplist: { host: 'ssh.example', username: 'user', password: 'ssh-password-fixture', baseDir: '/srv/images' }
};

function remoteError(label, behavior) {
  const error = Object.assign(new Error(`remote ${label} ${behavior.message || ''}`.trim()), {
    status: behavior.status
  });
  if (behavior.name) error.name = behavior.name;
  return error;
}

function memoryAdapter(provider, calls, behavior) {
  const adapter = {
    capabilities: () => cloudCapabilities({ createFolder: true, rename: true, move: true, modifiedTime: true, signedUrl: true }),
    async test() {
      calls.push(['test', provider]);
      if (behavior.testStatus !== undefined || behavior.testName) {
        throw remoteError('test', { status: behavior.testStatus, name: behavior.testName, message: behavior.message });
      }
      return { ok: true };
    },
    async list({ profile, prefix, limit }) {
      calls.push(['list', provider, prefix, limit]);
      if (behavior.listStatus !== undefined) {
        throw remoteError('list', {
          status: behavior.listStatus,
          name: behavior.listName,
          message: behavior.message
        });
      }
      assert.ok(profile.values && Object.values(providers[provider]).some(value => profile.values[Object.keys(providers[provider]).find(key => providers[provider][key] === value)] === value));
      const items = [cloudItem(profile, prefix ? prefix + '/photo.txt' : 'photo.txt', { size: 5, modifiedAt: '2026-12-14T00:00:00.000Z', identity: 'object-version' })];
      if (behavior.itemCapabilities) items[0].capabilities = behavior.itemCapabilities;
      if (prefix === 'same') items.push(cloudItem(profile, 'same/', { kind: 'folder', identity: 'folder-version' }));
      return {
        items,
        nextCursor: null
      };
    },
    async upload({ name, stream, size, signal }) {
      if (behavior.uploadNever) {
        behavior.uploadStarted?.();
        return new Promise(() => {});
      }
      let bytes = 0, maxChunk = 0;
      for await (const chunk of stream) {
        if (signal.aborted) break;
        bytes += chunk.length;
        maxChunk = Math.max(maxChunk, chunk.length);
      }
      calls.push(['upload', provider, name, size, maxChunk]);
      if (name === 'missing.bin') throw Object.assign(new Error('目标已存在'), { status: 409 });
      if (bytes !== size) throw Object.assign(new Error(`上传数据与声明大小不一致：${bytes}/${size}`), { status: 409 });
      return { ok: true, bytes };
    },
    async download({ item }) {
      calls.push(['download', provider, item.path]);
      if (behavior.downloadStatus !== undefined) {
        throw remoteError('download', {
          status: behavior.downloadStatus,
          name: behavior.downloadName,
          message: behavior.message
        });
      }
      if (item.path.includes('broken')) throw Object.assign(new Error(`upstream failed: ${secret}`), { status: 500 });
      return { stream: Readable.from(['cloud bytes']), length: 11, type: 'text/plain' };
    },
    async preview({ item }) {
      calls.push(['preview', provider, item.path]);
      if (behavior.previewStatus !== undefined) {
        throw remoteError('preview', {
          status: behavior.previewStatus,
          name: behavior.previewName,
          message: behavior.message
        });
      }
      return { stream: null, url: `https://objects.example/${item.path}?X-Amz-Signature=${signature}&X-Amz-Expires=300`, expiresIn: 300 };
    },
    async createFolder({ prefix, target }) { calls.push(['createFolder', provider, prefix, target]); return { ok: true }; },
    async rename({ item, target, signal }) {
      calls.push(['rename', provider, item.path, target]);
      if (target === 'fail.txt') throw Object.assign(new Error(`rename failed: ${secret}`), { status: 409 });
      if (target === 'slow.txt') {
        await new Promise((resolve, reject) => signal.addEventListener('abort', () => { calls.push(['renameAborted', provider]); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true }));
      }
      return { ok: true };
    },
    async move({ item, target }) { calls.push(['move', provider, item.path, target]); return { ok: true }; },
    async remove({ item }) { calls.push(['remove', provider, item.path]); return { ok: true }; }
  };
  return adapter;
}

async function setup(t, overrides = {}, options = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'piclist-cloud-api-'));
  const uploadTempDir = await mkdtemp(join(tmpdir(), 'piclist-cloud-api-uploads-'));
  const calls = [];
  const behavior = { ...options.behavior };
  const extra = Object.fromEntries(Object.keys(providers).map(provider => [provider, memoryAdapter(provider, calls, behavior)]));
  const configs = createCloudConfig({ dataDir, uploadStore: { inspect: read => read({}) } });
  if (options.beforeJobs) await options.beforeJobs(dataDir);
  const jobs = await createCloudJobs({ dataDir, ...options.jobs });
  const cloudManager = createCloudManager({ configs, adapters: createCloudAdapters(extra), jobs, ...overrides });
  const server = createPanelServer({
    key: 'Example_Key_123456789', dataDir, backendPort: 1, adapter: {}, cloudManager, uploadTempDir
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await jobs.close();
    await server.drainCloudUploads?.();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    await rm(uploadTempDir, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: 'Example_Key_123456789' }) });
  assert.equal(login.status, 200);
  return {
    base, calls, configs, cookie: login.headers.get('set-cookie').split(';')[0], cloudManager,
    jobs, server, uploadTempDir, behavior
  };
}

function request(base, cookie, path, options = {}) {
  const method = options.method || (options.body ? 'POST' : 'GET');
  const headers = { cookie, origin: base, ...options.headers };
  let body = options.body;
  if (body !== undefined && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  return fetch(base + path, { method, headers, body, duplex: options.duplex, redirect: 'manual' });
}

function assertRedacted(value) {
  const text = JSON.stringify(value);
  assert.ok(!text.includes(secret));
  assert.ok(!text.includes(signature));
  assert.ok(!text.includes('fixture-token'));
}

function assertJsonNoStore(response) {
  assert.match(response.headers.get('content-type') || '', /^application\/json\b/i);
  assert.equal(response.headers.get('cache-control'), 'no-store');
}

async function eventually(assertion, message, timeout = 5000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      return await assertion();
    } catch (error) {
      last = error;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  throw new Error(message, { cause: last });
}

async function waitJob(base, cookie, id) {
  for (let attempt = 0; attempt < 500; attempt++) {
    const job = await (await request(base, cookie, `/api/cloud/jobs?id=${encodeURIComponent(id)}`)).json();
    if (job.status !== 'running') return job;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('job did not finish');
}

test('persisted remote job statuses cannot cross the jobs API boundary', async t => {
  const now = new Date().toISOString();
  const statuses = [401, 403, 405, 408, 504];
  const records = statuses.map((status, index) => ({
    id: randomUUID(),
    type: 'item',
    profileId: 'profile-one',
    revision: 'revision-one',
    action: 'remove',
    attempt: 1,
    status: 'failed',
    createdAt: now,
    updatedAt: now,
    operation: {},
    error: { status, message: `top-level ${status} ${secret}` },
    items: [{
      path: `secret-${index}.txt`,
      status: 'failed',
      error: { status, message: `item ${status} ${secret}`, cloudFailure: true }
    }]
  }));
  const { base, cookie } = await setup(t, {}, {
    beforeJobs: async dataDir => {
      await writeFile(
        join(dataDir, 'cloud-jobs.json'),
        JSON.stringify({ version: 1, jobs: records }) + '\n'
      );
    }
  });

  const listedResponse = await request(base, cookie, '/api/cloud/jobs');
  assert.equal(listedResponse.status, 200);
  assertJsonNoStore(listedResponse);
  const listed = await listedResponse.json();
  assert.equal(listed.jobs.length, statuses.length);
  for (const job of listed.jobs) {
    assert.equal(job.error.status, 502);
    assert.ok(!job.error.message.includes(secret));
    assert.equal(job.items[0].error.status, 502);
    assert.ok(!job.items[0].error.message.includes(secret));
  }
  for (const record of records) {
    const response = await request(base, cookie, `/api/cloud/jobs?id=${encodeURIComponent(record.id)}`);
    assert.equal(response.status, 200);
    assertJsonNoStore(response);
    const job = await response.json();
    assert.equal(job.error.status, 502);
    assert.ok(!job.error.message.includes(secret));
    assert.equal(job.items[0].error.status, 502);
    assert.ok(!job.items[0].error.message.includes(secret));
  }
});

test('authenticated cloud routes validate profile, limits, source and secret projection', async t => {
  const { base, calls, cookie, behavior } = await setup(t);
  assert.equal((await fetch(`${base}/api/cloud/profiles`)).status, 401);
  assert.equal((await request(base, cookie, '/api/cloud/test', {
    headers: { origin: 'https://evil.example' }, body: { id: 'missing', revision: 'missing-revision' }
  })).status, 403);
  assert.equal((await request(base, cookie, '/api/cloud/test', {
    body: { id: 'missing', revision: 'missing-revision' }
  })).status, 404);
  assert.equal((await fetch(`${base}/api/cloud/test`, {
    method: 'POST', headers: { cookie, origin: base, 'Content-Type': 'text/plain' }, body: '{}'
  })).status, 415);
  const uppercaseJson = await request(base, cookie, '/api/cloud/test', {
    headers: { 'Content-Type': 'Application/JSON; charset=utf-8' },
    body: '{"id":"missing","revision":"missing-revision"}'
  });
  assert.equal(uppercaseJson.status, 404);
  assertJsonNoStore(uppercaseJson);
  for (const contentType of ['application/jsonp', 'application/json-patch+json', 'text/application/json']) {
    const rejected = await request(base, cookie, '/api/cloud/test', {
      headers: { 'Content-Type': contentType }, body: '{"id":"missing"}'
    });
    assert.equal(rejected.status, 415, contentType);
    assertJsonNoStore(rejected);
  }
  assert.equal((await request(base, cookie, '/api/cloud/list?id=missing')).status, 404);
  assert.equal((await request(base, cookie, '/api/cloud/list?id=missing&limit=1001')).status, 400);
  assert.equal((await request(base, cookie, '/api/cloud/list?id=missing&prefix=' + encodeURIComponent('../escape'))).status, 404);

  const profile = await (await request(base, cookie, '/api/cloud/profiles', {
    body: { name: '对象存储', provider: 'aws-s3-plist', values: providers['aws-s3-plist'], publicUrl: 'https://cdn.example' }
  })).json();
  assertRedacted(profile);
  const profiles = await (await request(base, cookie, '/api/cloud/profiles')).json();
  assert.equal(profiles.profiles.length, 1);
  assertRedacted(profiles);

  const capability = await request(base, cookie, `/api/cloud/capabilities?id=${profile.id}`);
  assert.equal(capability.status, 200);
  assert.equal((await capability.json()).capabilities.createFolder, true);
  assert.equal((await request(base, cookie, '/api/cloud/test', { body: { id: profile.id } })).status, 400);
  assert.equal((await request(base, cookie, '/api/cloud/test', {
    body: { id: profile.id, revision: 'stale-revision' }
  })).status, 409);
  assert.equal((await request(base, cookie, '/api/cloud/test', {
    body: { id: profile.id, revision: profile.revision }
  })).status, 200);
  behavior.itemCapabilities = { rename: false, metadata: true };
  const list = await request(base, cookie, `/api/cloud/list?id=${profile.id}&prefix=root&limit=100`);
  assert.equal(list.status, 200);
  const result = await list.json();
  assert.equal(result.items[0].path, 'root/photo.txt');
  assert.deepEqual(result.items[0].capabilities, behavior.itemCapabilities);
  delete behavior.itemCapabilities;
  assertRedacted(result);
  const opaque = await request(base, cookie, `/api/cloud/list?id=${profile.id}&prefix=${encodeURIComponent('../opaque//')}&limit=10`);
  assert.equal(opaque.status, 200);
  assert.ok(calls.some(call => call[0] === 'list' && call[2] === '../opaque//'));

  const item = result.items[0];
  assert.equal((await request(base, cookie, '/api/cloud/item', {
    body: { action: 'createFolder', id: profile.id, prefix: 'root', target: 'missing-revision' }
  })).status, 400);
  assert.equal((await request(base, cookie, '/api/cloud/item', {
    body: { action: 'createFolder', id: profile.id, revision: 'stale-revision', prefix: 'root', target: 'stale-revision' }
  })).status, 409);
  for (const [action, body] of [
    ['/api/cloud/item', { action: 'createFolder', id: profile.id, revision: profile.revision, prefix: 'root', target: 'new-folder' }],
    ['/api/cloud/item', { action: 'rename', id: profile.id, revision: profile.revision, item, target: 'renamed.txt' }],
    ['/api/cloud/item', { action: 'move', id: profile.id, revision: profile.revision, item, target: 'root/moved.txt' }],
    ['/api/cloud/item', { action: 'remove', id: profile.id, revision: profile.revision, item }]
  ]) {
    const response = await request(base, cookie, action, { body });
    assert.equal(response.status, 202, action);
    const job = await response.json();
    assert.equal(job.profileId, profile.id);
    assertRedacted(job);
    assert.equal((await waitJob(base, cookie, job.id)).status, 'succeeded');
  }
  const preview = await request(base, cookie, `/api/cloud/preview?id=${profile.id}&item=${encodeURIComponent(item.id)}&path=${encodeURIComponent(item.path)}&kind=file`);
  assert.equal(preview.status, 302);
  assert.ok(preview.headers.get('location').includes(signature));
  const download = await request(base, cookie, `/api/cloud/download?id=${profile.id}&item=${encodeURIComponent(item.id)}&path=${encodeURIComponent(item.path)}&kind=file`);
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition'), /attachment/);
  assert.ok(download.headers.get('x-piclist-job-id'));
  assert.equal(await download.text(), 'cloud bytes');

  const changed = await request(base, cookie, '/api/cloud/profiles', {
    method: 'PUT',
    body: { ...profile, values: { ...profile.values, bucketName: 'images-updated' } }
  });
  assert.equal(changed.status, 200);
  const stale = await request(base, cookie, '/api/cloud/item', {
    body: { action: 'remove', id: profile.id, revision: profile.revision, item }
  });
  assert.equal(stale.status, 409);
  assertRedacted(await stale.json());
  assert.equal((await request(base, cookie, '/api/cloud/item', {
    body: { action: 'batchDelete', id: profile.id, revision: profile.revision }
  })).status, 400);

  const refreshed = await (await request(base, cookie, `/api/cloud/list?id=${profile.id}&prefix=root&limit=10`)).json();
  const freshItem = refreshed.items[0];
  const slow = await request(base, cookie, '/api/cloud/item', {
    body: { action: 'rename', id: profile.id, revision: refreshed.revision, item: freshItem, target: 'slow.txt' }
  });
  assert.equal(slow.status, 202);
  const slowJob = await slow.json();
  for (let attempt = 0; attempt < 200 && !calls.some(call => call[0] === 'rename' && call[3] === 'slow.txt'); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.ok(calls.some(call => call[0] === 'rename' && call[3] === 'slow.txt'));
  const cancelled = await request(base, cookie, '/api/cloud/jobs', { body: { action: 'cancel', id: slowJob.id } });
  assert.equal(cancelled.status, 200);
  assert.equal((await waitJob(base, cookie, slowJob.id)).status, 'cancelled');
  assert.ok(calls.some(call => call[0] === 'renameAborted'));

  const failed = await request(base, cookie, '/api/cloud/item', {
    body: { action: 'rename', id: profile.id, revision: refreshed.revision, item: freshItem, target: 'fail.txt' }
  });
  assert.equal(failed.status, 202, await failed.clone().text());
  const failedJob = await (await waitJob(base, cookie, (await failed.json()).id));
  assert.equal(failedJob.status, 'failed');
  assert.equal(failedJob.canRetry, true);
  assertRedacted(failedJob);
  const retry = await request(base, cookie, '/api/cloud/jobs', { body: { action: 'retry', id: failedJob.id } });
  assert.equal(retry.status, 202);
  const retried = await retry.json();
  assert.equal(retried.id, failedJob.id);
  assert.equal(retried.attempt, 2);
  assert.equal((await waitJob(base, cookie, failedJob.id)).status, 'failed');
});

test('session, cross-origin and remote failure statuses stay separated at the API boundary', async t => {
  const { base, cookie, behavior } = await setup(t);
  const profile = await (await request(base, cookie, '/api/cloud/profiles', {
    body: { name: '远端状态', provider: 'aws-s3-plist', values: providers['aws-s3-plist'] }
  })).json();

  const unauthenticated = await fetch(`${base}/api/cloud/profiles`);
  assert.equal(unauthenticated.status, 401);
  assertJsonNoStore(unauthenticated);
  assert.match((await unauthenticated.json()).error, /登录/);

  const crossOrigin = await request(base, cookie, '/api/cloud/test', {
    headers: { origin: 'https://evil.example' }, body: { id: profile.id, revision: profile.revision }
  });
  assert.equal(crossOrigin.status, 403);
  assertJsonNoStore(crossOrigin);

  for (const status of [401, 403, 405, 408, 504]) {
    behavior.testStatus = status;
    const response = await request(base, cookie, '/api/cloud/test', {
      body: { id: profile.id, revision: profile.revision }
    });
    assert.equal(response.status, 502, `remote ${status}`);
    assertJsonNoStore(response);
    const body = await response.json();
    assert.match(body.error, /云端|认证|权限|不支持|超时/);
    assertRedacted(body);
  }
  delete behavior.testStatus;
  behavior.testName = 'TimeoutError';
  const timeout = await request(base, cookie, '/api/cloud/test', {
    body: { id: profile.id, revision: profile.revision }
  });
  assert.equal(timeout.status, 502);
  assert.match((await timeout.json()).error, /超时/);
  delete behavior.testName;

  const dav = await (await request(base, cookie, '/api/cloud/profiles', {
    body: { name: 'WebDAV 内层状态', provider: 'webdavplist', values: providers.webdavplist }
  })).json();
  for (const status of [401, 403]) {
    behavior.listStatus = status;
    behavior.message = `WebDAV 无法读取资源（HTTP ${status}）`;
    const response = await request(base, cookie, `/api/cloud/list?id=${dav.id}&limit=10`);
    assert.equal(response.status, 502, `WebDAV Multi-Status inner ${status}`);
    assertJsonNoStore(response);
    assertRedacted(await response.json());
  }
});

test('download retry parameters are mutually exclusive and empty retry ids are rejected', async t => {
  const { base, cookie, cloudManager, jobs, behavior } = await setup(t);
  const profile = await (await request(base, cookie, '/api/cloud/profiles', {
    body: { name: '下载重试', provider: 'aws-s3-plist', values: providers['aws-s3-plist'] }
  })).json();
  const item = (await (await request(base, cookie, `/api/cloud/list?id=${profile.id}&limit=10`)).json()).items[0];
  const parameters = `id=${profile.id}&item=${encodeURIComponent(item.id)}&path=${encodeURIComponent(item.path)}&kind=file`;

  behavior.downloadStatus = 500;
  const failed = await request(base, cookie, `/api/cloud/download?${parameters}`);
  assert.equal(failed.status, 502);
  const failedJob = jobs.list(profile.id).find(job => job.type === 'download' && job.status === 'failed');
  assert.ok(failedJob);
  assert.equal(failedJob.attempt, 1);
  const before = jobs.list().length;

  const mixed = await request(base, cookie, `/api/cloud/download?retryJobId=${failedJob.id}&${parameters}`);
  assert.equal(mixed.status, 400);
  assert.equal(jobs.list().length, before);
  assert.equal(jobs.get(failedJob.id).attempt, 1);
  await assert.rejects(
    cloudManager.downloadJob({ retryJobId: failedJob.id, id: profile.id, item, signal: new AbortController().signal }, async () => {
      assert.fail('mixed parameters must not send a response');
    }),
    { status: 400 }
  );
  assert.equal(jobs.get(failedJob.id).attempt, 1);

  const empty = await request(base, cookie, '/api/cloud/download?retryJobId=');
  assert.equal(empty.status, 400);
  assert.equal(jobs.list().length, before);
  await assert.rejects(cloudManager.downloadJob({ retryJobId: '', signal: new AbortController().signal }, async () => {}), { status: 400 });

  const previewRetry = await request(base, cookie, `/api/cloud/preview?retryJobId=${failedJob.id}`);
  assert.equal(previewRetry.status, 400);
  await assert.rejects(cloudManager.preview({ retryJobId: failedJob.id }), { status: 400 });

  delete behavior.downloadStatus;
  const retried = await request(base, cookie, `/api/cloud/download?retryJobId=${failedJob.id}`);
  assert.equal(retried.status, 200);
  assert.equal(retried.headers.get('x-piclist-job-id'), failedJob.id);
  assert.match(retried.headers.get('content-disposition') || '', /attachment/);
  assert.equal(await retried.text(), 'cloud bytes');
  const retriedJob = await waitJob(base, cookie, failedJob.id);
  assert.equal(retriedJob.attempt, 2);
  assert.equal(retriedJob.status, 'succeeded');
});

test('S3 opaque keys stay opaque and route bounds match the adapter contract', async t => {
  const { base, calls, cookie } = await setup(t);
  const profile = await (await request(base, cookie, '/api/cloud/profiles', {
    body: { name: 'S3 opaque', provider: 'aws-s3-plist', values: providers['aws-s3-plist'], publicUrl: 'https://cdn.example' }
  })).json();

  const trailing = await (await request(base, cookie, `/api/cloud/list?id=${profile.id}&prefix=${encodeURIComponent('same/')}&limit=10`)).json();
  assert.ok(calls.some(call => call[0] === 'list' && call[2] === 'same/'));
  assert.equal(trailing.items[0].path, 'same//photo.txt');
  const preview = await request(base, cookie, `/api/cloud/preview?id=${profile.id}&item=${encodeURIComponent(trailing.items[0].id)}&path=${encodeURIComponent(trailing.items[0].path)}&kind=file`);
  assert.equal(preview.status, 302);

  const same = await (await request(base, cookie, `/api/cloud/list?id=${profile.id}&prefix=same&limit=10`)).json();
  assert.equal(same.items.length, 2);
  assert.equal(same.items[0].path, 'same/photo.txt');
  assert.equal(same.items[1].path, 'same/');
  assert.notEqual(same.items[0].id, same.items[1].id);
  const removed = await request(base, cookie, '/api/cloud/item', {
    body: { action: 'remove', id: profile.id, revision: same.revision, item: same.items[1] }
  });
  assert.equal(removed.status, 202);
  assert.equal((await waitJob(base, cookie, (await removed.json()).id)).status, 'succeeded');

  const longest = 'a'.repeat(1024);
  assert.equal((await request(base, cookie, `/api/cloud/list?id=${profile.id}&prefix=${longest}&limit=10`)).status, 200);
  assert.equal((await request(base, cookie, `/api/cloud/list?id=${profile.id}&prefix=${longest}a&limit=10`)).status, 400);
});

test('download failures map to a secret-free 502 response', async t => {
  const { base, cookie } = await setup(t);
  const profile = await (await request(base, cookie, '/api/cloud/profiles', {
    body: { name: 'S3 failures', provider: 'aws-s3-plist', values: providers['aws-s3-plist'] }
  })).json();
  const listed = await (await request(base, cookie, `/api/cloud/list?id=${profile.id}&prefix=broken&limit=10`)).json();
  const item = listed.items[0];
  const response = await request(base, cookie, `/api/cloud/download?id=${profile.id}&item=${encodeURIComponent(item.id)}&path=${encodeURIComponent(item.path)}&kind=file`);
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.match(body.error, /云端操作失败/);
  assertRedacted(body);
});

test('multipart upload streams files and returns an observable refresh-safe job', async t => {
  const { base, calls, cookie, configs, server, uploadTempDir } = await setup(t);
  const profile = await (await request(base, cookie, '/api/cloud/profiles', {
    body: { name: '本地', provider: 'local', values: providers.local }
  })).json();
  const boundary = '----piclist-test-boundary';
  const chunk = Buffer.alloc(3 * 1024 * 1024, 65);
  const stream = Readable.from([
    `--${boundary}\r\nContent-Disposition: form-data; name="profileId"\r\n\r\n${profile.id}\r\n`,
    `--${boundary}\r\nContent-Disposition: form-data; name="prefix"\r\n\r\nroot\r\n`,
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="large.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    chunk, chunk,
    `\r\n--${boundary}--\r\n`
  ].map(value => typeof value === 'string' ? Buffer.from(value) : value));
  const response = await request(base, cookie, '/api/cloud/upload', {
    body: stream,
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    duplex: 'half'
  });
  assert.equal(response.status, 202);
  const job = await response.json();
  assert.equal(job.type, 'upload');
  const finished = await waitJob(base, cookie, job.id);
  assert.equal(finished.status, 'succeeded', JSON.stringify(finished));
  assert.equal(finished.counts.succeeded, 1);
  const jobs = await (await request(base, cookie, '/api/cloud/jobs')).json();
  assert.equal(jobs.jobs[0].id, job.id);
  assert.deepEqual(calls.at(-1).slice(0, 3), ['upload', 'local', 'large.bin']);
  assert.equal(calls.at(-1)[3], 6 * 1024 * 1024);
  assert.ok(calls.at(-1)[4] < 6 * 1024 * 1024);

  const selectionResponse = await request(base, cookie, '/api/cloud/profiles', {
    body: { name: '上传', provider: 'github', values: providers.github }
  });
  assert.equal(selectionResponse.status, 201, await selectionResponse.clone().text());
  const selection = await selectionResponse.json();
  assert.ok(selection.id, JSON.stringify(selection));
  const failed = await request(base, cookie, '/api/cloud/upload', {
    body: `--${boundary}\r\nContent-Disposition: form-data; name="profileId"\r\n\r\n${selection.id}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="missing.bin"\r\nContent-Type: application/octet-stream\r\n\r\nx\r\n--${boundary}--\r\n`,
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` }
  });
  assert.equal(failed.status, 202, await failed.clone().text());
  const failedJob = await failed.json();
  const failedDone = await waitJob(base, cookie, failedJob.id);
  assert.equal(failedDone.status, 'failed');
  assert.equal(failedDone.requiresFileSelection, true);
  assert.equal(failedDone.canRetry, false);
  assert.equal((await request(base, cookie, '/api/cloud/jobs', { body: { action: 'retry', id: failedDone.id } })).status, 409);

  const oversizedStream = Readable.from([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="profileId"\r\n\r\n${selection.id}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="too-large.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    ...Array.from({ length: 101 }, () => Buffer.alloc(1024 * 1024, 65)),
    Buffer.from(`\r\n--${boundary}--\r\n`)
  ]);
  const oversized = await request(base, cookie, '/api/cloud/upload', {
    body: oversizedStream,
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    duplex: 'half'
  });
  assert.equal(oversized.status, 413);
  await server.drainCloudUploads();
  assert.deepEqual(await readdir(uploadTempDir), []);
});

test('multipart rejection and client disconnect await stream closure before cleanup', async t => {
  const { base, cookie, server, uploadTempDir } = await setup(t);
  const profile = await (await request(base, cookie, '/api/cloud/profiles', {
    body: { name: '清理', provider: 'local', values: providers.local }
  })).json();
  const boundary = '----piclist-cleanup-boundary';
  let body = `--${boundary}\r\nContent-Disposition: form-data; name="profileId"\r\n\r\n${profile.id}\r\n`;
  for (let index = 1; index <= 17; index++) {
    body += `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="file-${index}.bin"\r\nContent-Type: application/octet-stream\r\n\r\nx\r\n`;
  }
  body += `--${boundary}--\r\n`;
  const rejected = await request(base, cookie, '/api/cloud/upload', {
    body,
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` }
  });
  assert.equal(rejected.status, 400);
  await server.drainCloudUploads();
  assert.deepEqual(await readdir(uploadTempDir), []);

  const target = new URL(base);
  const client = http.request({
    hostname: target.hostname,
    port: target.port,
    path: '/api/cloud/upload',
    method: 'POST',
    headers: {
      cookie,
      origin: base,
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': 1024 * 1024
    }
  });
  client.on('error', () => {});
  client.write(
    `--${boundary}\r\nContent-Disposition: form-data; name="profileId"\r\n\r\n${profile.id}\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="partial.bin"\r\n` +
    'Content-Type: application/octet-stream\r\n\r\npartial-data'
  );
  await eventually(
    async () => assert.ok((await readdir(uploadTempDir)).length > 0),
    'multipart temporary directory was not created'
  );
  client.destroy();
  await eventually(
    async () => assert.deepEqual(await readdir(uploadTempDir), []),
    'multipart temporary directory remained after client disconnect'
  );
});

test('closing the panel during an upload waits for the runner and removes temp files', async t => {
  const { base, cookie, jobs, behavior, server, uploadTempDir } = await setup(t);
  const profile = await (await request(base, cookie, '/api/cloud/profiles', {
    body: { name: '停机上传', provider: 'local', values: providers.local }
  })).json();
  let entered;
  const enteredPromise = new Promise(resolve => { entered = resolve; });
  behavior.uploadNever = true;
  behavior.uploadStarted = entered;
  const boundary = '----piclist-shutdown-boundary';
  const response = await request(base, cookie, '/api/cloud/upload', {
    body: `--${boundary}\r\nContent-Disposition: form-data; name="profileId"\r\n\r\n${profile.id}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="held.bin"\r\nContent-Type: application/octet-stream\r\n\r\nx\r\n--${boundary}--\r\n`,
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` }
  });
  assert.equal(response.status, 202);
  const job = await response.json();
  await enteredPromise;
  await jobs.close();
  await server.drainCloudUploads();
  assert.equal(jobs.get(job.id).status, 'interrupted');
  assert.deepEqual(await readdir(uploadTempDir), []);
});

test('all five adapter integrations resolve profiles and preserve item identity', async t => {
  const { calls, cloudManager, configs } = await setup(t);
  for (const [provider, values] of Object.entries(providers)) {
    const profile = await configs.create({ name: provider, provider, values, publicUrl: 'https://cdn.example' });
    assert.equal((await cloudManager.capabilities(profile.id)).provider, provider);
    assert.equal((await cloudManager.test({ id: profile.id, revision: profile.revision })).ok, true);
    const listed = await cloudManager.list({ id: profile.id, prefix: 'root', limit: 50 });
    assert.equal(listed.items.length, 1);
    const item = listed.items[0];
    assert.equal((await cloudManager.rename({ id: profile.id, revision: profile.revision, item, target: 'renamed.txt' })).ok, true);
    assert.equal((await cloudManager.move({ id: profile.id, revision: profile.revision, item, target: 'root/moved.txt' })).ok, true);
    assert.equal((await cloudManager.remove({ id: profile.id, revision: profile.revision, item })).ok, true);
    const changed = await configs.update({ ...profile, name: provider + ' changed' });
    assert.ok(changed.revision);
    await assert.rejects(cloudManager.remove({ id: profile.id, revision: profile.revision, item }), { status: 409 });
    assert.equal(calls.filter(call => call[1] === provider).length >= 5, true);
  }
});

test('production adapter map resolves all five providers without exposing configuration', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'piclist-cloud-actual-'));
  const configs = createCloudConfig({ dataDir, uploadStore: { inspect: read => read({}) } });
  const jobs = await createCloudJobs({ dataDir });
  const cloudManager = createCloudManager({
    configs,
    adapters: createCloudAdapters({ webdavplist: createWebdavAdapter(), sftpplist: createSftpAdapter() }),
    jobs
  });
  for (const [provider, values] of Object.entries(providers)) {
    const profile = await configs.create({ name: `actual ${provider}`, provider, values });
    const result = await cloudManager.capabilities(profile.id);
    assert.equal(result.provider, provider);
    assert.equal(result.revision, profile.revision);
    if (provider !== 'local') assert.equal(result.capabilities.list, true);
    else assert.equal(typeof result.capabilities.list, 'boolean');
    assertRedacted(result);
  }
});
