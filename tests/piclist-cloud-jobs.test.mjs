import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCloudJobs, cloudFailure } from '../piclist/app/panel/cloud-jobs.mjs';

const secret = '{{SECRET_ujnvbiey}}';
const descriptor = (type = 'item', action = 'rename', paths = ['docs/report.txt']) => ({
  profileId: 'profile-one', revision: 'revision-one', action,
  ...(action === 'rename' ? { target: 'renamed.txt' } : {}),
  ...(type === 'item' ? { source: { path: paths[0], kind: 'file', identity: ['version-one'] } } : {}),
  items: paths.map(path => ({ path }))
});

async function setup(t, options = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'piclist-cloud-jobs-'));
  const jobs = await createCloudJobs({ dataDir, ...options });
  t.after(async () => { await jobs.close(); await rm(dataDir, { recursive: true, force: true }); });
  return { dataDir, jobs };
}

test('remote failures normalize to public API statuses and retain safe diagnostics', () => {
  for (const status of [401, 403, 405, 408, 504, 500]) {
    const error = cloudFailure(Object.assign(new Error(`remote ${secret}`), { status }));
    assert.equal(error.status, 502);
    assert.equal(error.cloudFailure, true);
    assert.equal(error.message.includes(secret), false);
  }
  assert.match(cloudFailure(Object.assign(new Error('denied'), { status: 401 })).message, /认证/);
  assert.match(cloudFailure(Object.assign(new Error('denied'), { status: 403 })).message, /权限/);
  assert.match(cloudFailure(Object.assign(new Error('denied'), { status: 405 })).message, /不支持/);
  assert.match(cloudFailure(Object.assign(new Error('timeout'), { name: 'TimeoutError' })).message, /超时/);
  assert.equal(cloudFailure(Object.assign(new Error('timeout'), { name: 'TimeoutError' })).status, 502);
  assert.equal(cloudFailure(Object.assign(new Error('aborted'), { name: 'AbortError' })).status, 499);
});

test('a failed state write degrades the job to a retryable terminal record', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'piclist-cloud-jobs-write-failure-'));
  let failWrites = false;
  let runs = 0;
  const jobs = await createCloudJobs({
    dataDir,
    fsOps: {
      writeFile: async (...args) => {
        if (failWrites) throw Object.assign(new Error('injected write failure'), { code: 'EIO' });
        return writeFile(...args);
      }
    }
  });
  t.after(async () => { await jobs.close(); await rm(dataDir, { recursive: true, force: true }); });
  const started = await jobs.start('item', descriptor(), async () => {
    runs++;
    if (runs === 1) failWrites = true;
  });
  const degraded = await jobs.wait(started.id);
  assert.notEqual(degraded.status, 'running');
  assert.equal(degraded.status, 'interrupted');
  assert.equal(degraded.error.status, 500);
  assert.match(degraded.error.message, /状态写入失败/);
  assert.equal(degraded.canRetry, true);
  await assert.rejects(jobs.cancel(started.id), error => error.status !== 500);

  failWrites = false;
  const retried = await jobs.retry(started.id, async () => {});
  assert.equal(retried.status, 'running');
  assert.equal((await jobs.wait(started.id)).status, 'succeeded');
  await jobs.close();
  const restarted = await createCloudJobs({ dataDir });
  assert.equal(restarted.get(started.id).status, 'succeeded');
  await restarted.close();
});

test('job item errors use the same public remote classification', async t => {
  const { jobs } = await setup(t);
  for (const status of [401, 403, 405, 408, 504]) {
    const job = await jobs.start('item', descriptor(), () => {
      throw Object.assign(new Error(`remote failure ${secret}`), { status });
    });
    const finished = await jobs.wait(job.id);
    assert.equal(finished.status, 'failed');
    assert.equal(finished.items[0].status, 'failed');
    assert.equal(finished.items[0].error.status, 502);
    assert.equal(JSON.stringify(finished).includes(secret), false);
  }
});

test('the write queue remains usable after a failed cancel', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'piclist-cloud-jobs-queue-'));
  let failWrites = false;
  let entered;
  const enteredPromise = new Promise(resolve => { entered = resolve; });
  const jobs = await createCloudJobs({
    dataDir,
    fsOps: {
      writeFile: async (...args) => {
        if (failWrites) throw Object.assign(new Error('injected write failure'), { code: 'EIO' });
        return writeFile(...args);
      }
    }
  });
  t.after(async () => { await jobs.close(); await rm(dataDir, { recursive: true, force: true }); });
  const started = await jobs.start('item', descriptor(), signal => new Promise((resolve, reject) => {
    entered();
    signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
  }));
  await enteredPromise;
  failWrites = true;
  await assert.rejects(jobs.cancel(started.id), { status: 500 });
  assert.equal(jobs.get(started.id).status, 'running');
  failWrites = false;
  const cancelled = await jobs.cancel(started.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal((await jobs.wait(started.id)).status, 'cancelled');
});

test('valid JSON with a broken job schema is rejected and preserved', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'piclist-cloud-jobs-schema-'));
  const file = join(dataDir, 'cloud-jobs.json');
  const now = new Date().toISOString();
  const broken = JSON.stringify({
    version: 1,
    jobs: [{
      id: randomUUID(), type: 'item', status: 'failed', profileId: 'profile-one', revision: 'revision-one',
      action: 'rename', attempt: 1, createdAt: now, updatedAt: now, operation: {},
      items: [{ path: 'docs/report.txt' }]
    }]
  });
  await writeFile(file, broken);
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await assert.rejects(createCloudJobs({ dataDir }), { status: 500 });
  assert.equal(await readFile(file, 'utf8'), broken);
});

test('persisted job errors normalize remote statuses before list and get exposure', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'piclist-cloud-jobs-restored-errors-'));
  const file = join(dataDir, 'cloud-jobs.json');
  const now = new Date().toISOString();
  const statuses = [401, 403, 405, 408, 504];
  const jobs = statuses.map((status, index) => ({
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
  await writeFile(file, JSON.stringify({ version: 1, jobs }) + '\n');
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const restored = await createCloudJobs({ dataDir });
  for (const listed of restored.list()) {
    assert.equal(listed.error.status, 502);
    assert.ok(!listed.error.message.includes(secret));
    assert.equal(listed.items[0].error.status, 502);
    assert.ok(!listed.items[0].error.message.includes(secret));
  }
  for (const job of jobs) {
    const fetched = restored.get(job.id);
    assert.equal(fetched.error.status, 502);
    assert.ok(!fetched.error.message.includes(secret));
    assert.equal(fetched.items[0].error.status, 502);
    assert.ok(!fetched.items[0].error.message.includes(secret));
  }
  await restored.close();

  const onDisk = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(onDisk.jobs.map(job => job.error.status), Array(statuses.length).fill(502));
  assert.deepEqual(onDisk.jobs.map(job => job.items[0].error.status), Array(statuses.length).fill(502));
  assert.ok(!JSON.stringify(onDisk).includes(secret));

  const reopened = await createCloudJobs({ dataDir });
  assert.deepEqual(reopened.list().map(job => job.error.status), Array(statuses.length).fill(502));
  await reopened.close();
});

test('capacity evicts the oldest finished job before enforcing the state limit', async t => {
  const probeDir = await mkdtemp(join(tmpdir(), 'piclist-cloud-jobs-capacity-probe-'));
  const probe = await createCloudJobs({ dataDir: probeDir });
  const longPath = 'a'.repeat(1024);
  const sample = await probe.start('item', descriptor('item', 'remove', [longPath]), async () => {});
  await probe.wait(sample.id);
  const sampleJob = JSON.parse(await readFile(join(probeDir, 'cloud-jobs.json'), 'utf8')).jobs[0];
  const maxStateBytes = Buffer.byteLength(JSON.stringify({ version: 1, jobs: Array(99).fill(sampleJob) }) + '\n') + 32;
  await probe.close();
  await rm(probeDir, { recursive: true, force: true });

  const { jobs } = await setup(t, { maxStateBytes });
  const ids = [];
  for (let index = 0; index < 99; index++) {
    const job = await jobs.start('item', descriptor('item', 'remove', [longPath]), async () => {});
    assert.equal((await jobs.wait(job.id)).status, 'succeeded');
    ids.push(job.id);
  }
  const fresh = await jobs.start('item', descriptor('item', 'remove', [longPath]), async () => {});
  assert.equal((await jobs.wait(fresh.id)).status, 'succeeded');
  assert.ok(jobs.list().some(job => job.id === fresh.id));
  assert.throws(() => jobs.get(ids[0]), { status: 404 });
  assert.equal(jobs.list().length, 99);
});

test('capacity failure is explicit and leaves old jobs queryable', async t => {
  const { dataDir, jobs } = await setup(t, { maxStateBytes: 4096 });
  const old = await jobs.start('item', descriptor('item', 'remove', ['old.txt']), async () => {});
  await jobs.wait(old.id);
  const before = await readFile(join(dataDir, 'cloud-jobs.json'), 'utf8');
  const paths = Array.from({ length: 16 }, (_, index) => `${index}-${'x'.repeat(4080)}`);
  await assert.rejects(
    jobs.start('item', descriptor('item', 'remove', paths), async () => {}),
    { status: 413 }
  );
  assert.equal(jobs.get(old.id).status, 'succeeded');
  await assert.rejects(jobs.cancel(old.id), error => error.status !== 404);
  assert.equal(await readFile(join(dataDir, 'cloud-jobs.json'), 'utf8'), before);
});

test('jobs persist across refresh, restart as interrupted and retry exact descriptors', async t => {
  const { dataDir, jobs } = await setup(t);
  let release;
  const started = await jobs.start('item', descriptor(), () => new Promise(resolve => { release = resolve; }));
  assert.equal(started.status, 'running');
  assert.equal(started.profileId, 'profile-one');
  assert.equal(started.revision, 'revision-one');
  assert.equal(started.items[0].status, 'pending');

  await jobs.close();
  const restarted = await createCloudJobs({ dataDir });
  const interrupted = restarted.get(started.id);
  assert.equal(interrupted.status, 'interrupted');
  assert.equal(interrupted.items[0].status, 'interrupted');
  assert.equal(interrupted.canRetry, true);

  const attempted = [];
  const retried = await restarted.retry(started.id, (signal, event) => { attempted.push(event.input); });
  assert.equal(retried.status, 'running');
  const finished = await restarted.wait(started.id);
  assert.equal(finished.status, 'succeeded');
  assert.deepEqual(attempted, [{ target: 'renamed.txt', source: { path: 'docs/report.txt', kind: 'file', identity: ['version-one'] } }]);
  await restarted.close();
});

test('browser upload failures require reselection and never retry without a file', async t => {
  const { jobs } = await setup(t);
  const started = await jobs.start('upload', { ...descriptor('upload', 'upload'), source: undefined }, () => {
    throw new Error(`Bearer ${secret} https://example.test/?X-Amz-Signature=${secret}`);
  });
  const failed = await jobs.wait(started.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.requiresFileSelection, true);
  assert.equal(failed.canRetry, false);
  assert.equal(JSON.stringify(failed).includes(secret), false);
  await assert.rejects(jobs.retry(started.id, () => {}), { status: 409 });
  await assert.rejects(jobs.retry('missing', () => {}), { status: 404 });
});

test('cancellation, partial item results and bounded concurrency stay observable', async t => {
  const { jobs } = await setup(t);
  let entered;
  const enteredPromise = new Promise(resolve => { entered = resolve; });
  const started = await jobs.start('item', descriptor(), signal => new Promise((resolve, reject) => {
    entered();
    signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
  }));
  await enteredPromise;
  const cancelled = await jobs.cancel(started.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal((await jobs.wait(started.id)).items[0].status, 'cancelled');

  const partial = await jobs.start('item', descriptor('item', 'remove', ['ok.txt', 'bad.txt']), (signal, { index }) => {
    if (index === 1) throw cloudFailure(Object.assign(new Error(secret), { status: 409 }));
  });
  const result = await jobs.wait(partial.id);
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.counts, { total: 2, succeeded: 1, failed: 1 });
  assert.equal(result.items[1].error.status, 409);
  assert.equal(JSON.stringify(result).includes(secret), false);

  const running = [];
  for (let index = 0; index < 16; index++) {
    running.push(await jobs.start('item', descriptor(), () => new Promise(() => {})));
  }
  await assert.rejects(jobs.start('item', descriptor(), () => {}), { status: 429 });
  await jobs.close();
  assert.deepEqual(running.map(job => jobs.get(job.id).status), Array(16).fill('interrupted'));
});
