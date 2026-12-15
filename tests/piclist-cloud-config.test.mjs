import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfigStore } from '../piclist/app/panel/config-store.mjs';
import { createCloudConfig } from '../piclist/app/panel/cloud-config.mjs';

const examples = [
  ['aws-s3-plist', { bucketName: 'images', accessKeyID: 'access-id-fixture', secretAccessKey: 'access-secret-fixture', uploadPath: 'pictures' }, 'uploadPath', 'https://images.example/s3', 'urlPrefix'],
  ['github', { repo: 'owner/images', token: 'github-token-fixture', path: 'pictures' }, 'path', 'https://images.example/git', 'customUrl'],
  ['local', { path: '/srv/pictures' }, 'path', 'https://images.example/local', 'customUrl'],
  ['webdavplist', { host: 'https://dav.example/storage', username: 'user', password: 'dav-password-fixture', path: 'pictures' }, 'path', 'https://images.example/dav', 'customUrl'],
  ['sftpplist', { host: 'ssh.example', port: 22, username: 'user', password: 'ssh-password-fixture', uploadPath: '/srv/pictures' }, 'uploadPath', 'https://images.example/ssh', 'customUrl']
];
const secrets = ['access-id-fixture', 'access-secret-fixture', 'github-token-fixture', 'dav-password-fixture', 'ssh-password-fixture', 'signed-query-fixture'];

test('SFTP host fingerprints are set explicitly on the independent management profile', async t => {
  const fingerprint = 'SHA256:' + Buffer.alloc(32, 7).toString('base64').slice(0, -1);
  const source = { _id: 'ssh', _configName: 'SSH', host: 'ssh.example', username: 'user', password: 'fixture', hostFingerprint: fingerprint };
  const { configs } = await setup(t, { uploader: { sftpplist: { configList: [source] } } });
  const imported = await configs.importUpload({ provider: 'sftpplist', profileId: 'ssh' });
  assert.equal(imported.values.hostFingerprint, '');
  for (const bad of ['sha256:' + fingerprint.slice(7), fingerprint + '=', fingerprint.slice(0, -1) + 'B']) {
    await assert.rejects(configs.update({ id: imported.id, revision: imported.revision, values: { hostFingerprint: bad } }), { status: 400 });
  }
  const edited = await configs.update({ id: imported.id, revision: imported.revision, values: { hostFingerprint: fingerprint } });
  assert.equal(edited.values.hostFingerprint, fingerprint);
  assert.equal((await configs.resolve(edited.id)).values.hostFingerprint, fingerprint);
  assert.equal(source.hostFingerprint, fingerprint);
});

async function setup(t, upload = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'piclist-cloud-config-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const options = { dataDir, uploadStore: { inspect: read => read(upload) } };
  return { dataDir, options, configs: createCloudConfig(options) };
}

function assertRedacted(value) {
  for (const secret of secrets) assert.ok(!JSON.stringify(value).includes(secret));
}

for (const [provider, sourceValues, rootField, publicUrl, urlField] of examples) {
  test(`${provider}: named import, independent CRUD, duplicate and secret projection`, async t => {
    const source = { ...sourceValues, [urlField]: `${publicUrl}?X-Amz-Signature=signed-query-fixture`, _id: 'named', _configName: '上传配置', unused: 'ignored' };
    const upload = { uploader: { [provider]: { defaultId: 'other', configList: [{ _id: 'other' }, source] } } };
    const { configs, options } = await setup(t, upload);
    const original = await configs.importUpload({ provider, profileId: 'named' });
    assert.equal(original.name, '上传配置');
    assert.equal(original.publicUrl, publicUrl);
    assert.equal(original.values.unused, undefined);
    assert.equal(original.values.baseDir, sourceValues[rootField]);
    for (const [key, value] of Object.entries(sourceValues)) {
      if (!secrets.includes(value)) continue;
      assert.deepEqual(original.values[key], { hasSecret: true });
      assert.equal((await configs.resolve(original.id)).values[key], value);
    }
    assertRedacted(original);
    assertRedacted(await configs.get(original.id, { reveal: true }));
    assertRedacted(await configs.list());

    const target = await configs.update({ ...original, values: { ...original.values, baseDir: '/changed' } });
    assert.equal(source[rootField], sourceValues[rootField]);
    source[rootField] = '/upload-edited';
    assert.equal((await configs.resolve(target.id)).values.baseDir, '/changed');
    const clone = await configs.duplicate({ id: target.id, revision: target.revision, name: '副本' });
    assert.notEqual(clone.id, target.id);
    assert.deepEqual((await configs.resolve(clone.id)).values, (await configs.resolve(target.id)).values);
    assertRedacted(clone);

    const fresh = await configs.create({ name: '新配置', provider, values: (await configs.resolve(target.id)).values, publicUrl });
    await configs.remove({ id: fresh.id, revision: fresh.revision });
    await assert.rejects(configs.get(fresh.id), { status: 404 });
    assert.equal((await createCloudConfig(options).list()).length, 2);
  });
}

test('validation and version conflicts leave the last valid state intact', async t => {
  const { configs, dataDir } = await setup(t);
  const input = { name: ' Images ', provider: 'local', values: { baseDir: '/data/images' } };
  const original = await configs.create(input);
  await assert.rejects(configs.create({ ...input, name: 'images' }), { status: 409 });
  await assert.rejects(configs.create({ ...input, values: { ...input.values, unexpected: secrets[0] } }), error => {
    assertRedacted({ ...error, message: error.message, stack: error.stack });
    return error.status === 400;
  });
  for (const publicUrl of ['garbage', 'https://example.test/?sig=signed-query-fixture', 'https://user:dav-password-fixture@example.test/', 'https://example.test/#signed-query-fixture']) {
    await assert.rejects(configs.update({ id: original.id, revision: original.revision, publicUrl }), error => {
      assertRedacted({ ...error, message: error.message, stack: error.stack });
      return error.status === 400;
    });
  }
  const primary = join(dataDir, 'manage.json');
  const before = await readFile(primary, 'utf8');
  const results = await Promise.allSettled(['First', 'Second'].map(name => configs.update({ id: original.id, revision: original.revision, name })));
  assert.deepEqual(results.map(result => result.status), ['fulfilled', 'rejected']);
  assert.equal(results[1].reason.status, 409);
  await assert.rejects(configs.duplicate({ id: original.id, revision: original.revision, name: 'copy' }), { status: 409 });
  await assert.rejects(configs.remove({ id: original.id, revision: original.revision }), { status: 409 });
  const files = await readdir(dataDir);
  assert.equal(files.filter(file => file.includes('.tmp-')).length, 0);
  const backups = await Promise.all(files.filter(file => file.startsWith('manage.json.backup-')).map(file => readFile(join(dataDir, file), 'utf8')));
  assert.ok(backups.includes(before));
});

test('read failures stay distinct from an empty list and expose no raw data', async t => {
  const { configs, dataDir } = await setup(t);
  assert.deepEqual(await configs.list(), []);
  await writeFile(join(dataDir, 'manage.json'), 'invalid github-token-fixture');
  await assert.rejects(configs.list(), error => {
    assertRedacted({ ...error, message: error.message, stack: error.stack });
    return error.status === 500;
  });
});

test('management writes never enter the upload store write lifecycle', async t => {
  const { dataDir } = await setup(t);
  const uploadFile = join(dataDir, 'data.json');
  const upload = { uploader: { webdavplist: { configList: [{
    _id: 'dav', _configName: 'DAV', host: 'dav.example/storage', sslEnabled: true,
    username: 'user', password: 'dav-password-fixture'
  }] } } };
  const original = JSON.stringify(upload);
  await writeFile(uploadFile, original);
  let lifecycleCalls = 0;
  const count = () => { lifecycleCalls++; };
  const uploadStore = createConfigStore(uploadFile, count, { beforeMutation: count, onAborted: count });
  const configs = createCloudConfig({ dataDir, uploadStore });
  const imported = await configs.importUpload({ provider: 'webdavplist', profileId: 'dav' });
  assert.equal(imported.values.host, 'https://dav.example/storage');
  await configs.update({ id: imported.id, revision: imported.revision, values: { password: 'new-password-fixture' } });
  assert.equal((await configs.resolve(imported.id)).values.password, 'new-password-fixture');
  assert.equal(lifecycleCalls, 0);
  assert.equal(await readFile(uploadFile, 'utf8'), original);
  await assert.rejects(configs.importUpload({ provider: 'webdavplist', profileId: 'missing' }), { status: 404 });
  const inaccessible = createCloudConfig({ dataDir, uploadStore: {
    inspect: async () => { throw new Error('dav-password-fixture'); }
  } });
  await assert.rejects(inaccessible.importUpload({ provider: 'webdavplist', profileId: 'dav' }), error => {
    assertRedacted({ ...error, message: error.message, stack: error.stack });
    return error.status === 500;
  });
});

test('import retains Core SFTP, WebDAV and S3 public URL semantics', async t => {
  const uploader = {};
  const { configs } = await setup(t, { uploader });
  const cases = [
    ['sftpplist', { host: '2001:db8::1', username: 'user', password: 'fixture', uploadPath: 'nested/images' }, 'https://[2001:db8::1]', '/nested/images'],
    ['webdavplist', { host: 'https://dav.example/storage/', path: '/images' }, 'http://dav.example/storage', '/images'],
    ['aws-s3-plist', { bucketName: 'images', accessKeyID: 'id', secretAccessKey: 'fixture', urlPrefix: 'https://cdn.example/?sig=signed-query-fixture', pathStyleAccess: true }, 'https://cdn.example/images', ''],
    ['aws-s3-plist', { bucketName: 'images', accessKeyID: 'id', secretAccessKey: 'fixture', urlPrefix: 'https://cdn.example/', pathStyleAccess: true, disableBucketPrefixToURL: 'TRUE' }, 'https://cdn.example', '']
  ];
  for (const [index, [provider, values, publicUrl, baseDir]] of cases.entries()) {
    uploader[provider] = { configList: [{ _id: 'source', ...values }] };
    const profile = await configs.importUpload({ provider, profileId: 'source', name: 'Import ' + index });
    assert.equal(profile.publicUrl, publicUrl);
    assert.equal(profile.values.baseDir, baseDir);
  }
});

test('secret marker spoofing and unsafe URL or prototype fields leave stored secrets intact', async t => {
  const { configs, dataDir } = await setup(t);
  const profile = await configs.create({ name: 'S3', provider: 'aws-s3-plist', values: {
    bucketName: 'images', accessKeyID: 'access-id-fixture', secretAccessKey: 'access-secret-fixture'
  } });
  const update = values => configs.update({ id: profile.id, revision: profile.revision, values });
  for (const values of [
    { secretAccessKey: { hasSecret: false } }, { sessionToken: { hasSecret: true } },
    { secretAccessKey: { hasSecret: true, value: 'injected' } },
    { endpoint: 'https://server.example/?sig=signed-query-fixture' },
    JSON.parse('{"__proto__":{"secretAccessKey":"injected"}}'),
    JSON.parse('{"constructor":{"prototype":{"secretAccessKey":"injected"}}}')
  ]) {
    await assert.rejects(update(values), { status: 400 });
  }
  const next = await update(profile.values);
  assert.equal((await configs.resolve(next.id)).values.secretAccessKey, 'access-secret-fixture');
  assertRedacted(next);
  if (process.platform === 'linux') {
    const { stat } = await import('node:fs/promises');
    for (const file of await readdir(dataDir)) assert.equal((await stat(join(dataDir, file))).mode & 0o777, 0o600);
  }
});

test('concurrent stores cannot silently overwrite each other', async t => {
  const { configs, options } = await setup(t);
  const second = createCloudConfig(options);
  const profile = await configs.create({ name: 'Original', provider: 'local', values: { baseDir: '/images' } });
  const results = await Promise.allSettled([configs, second].map((store, i) =>
    store.update({ id: profile.id, revision: profile.revision, name: 'Write ' + i })));
  const winner = results.find(result => result.status === 'fulfilled');
  const loser = results.find(result => result.status === 'rejected');
  assert.equal(loser?.reason.status, 409);
  assert.equal((await configs.get(profile.id)).name, winner.value.name);
});

test('configuration writes do not require hard links', async t => {
  const fs = (await import('node:fs/promises')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const { configs } = await setup(t);
  const profile = await configs.create({ name: 'Original', provider: 'local', values: { baseDir: '/images' } });
  const mock = t.mock.method(fs, 'link', async () => { throw Object.assign(new Error(), { code: 'ENOTSUP' }); });
  syncBuiltinESMExports();
  try {
    await configs.update({ id: profile.id, revision: profile.revision, name: 'Updated' });
    assert.equal((await configs.get(profile.id)).name, 'Updated');
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('reads reject a live lock even when the main file exists', async t => {
  const { mkdir } = await import('node:fs/promises');
  const { configs, dataDir } = await setup(t);
  const profile = await configs.create({ name: 'Original', provider: 'local', values: { baseDir: '/images' } });
  const lock = join(dataDir, 'manage.json.lock');
  await mkdir(join(lock, 'owner-' + process.pid + '-00000000-0000-4000-8000-000000000000'), { recursive: true });
  await assert.rejects(configs.list(), { status: 409 });
  await assert.rejects(configs.get(profile.id), { status: 409 });
  await assert.rejects(configs.resolve(profile.id), { status: 409 });
});

test('first access recovers an interrupted writer and discards only uncommitted staging', async t => {
  const { mkdir } = await import('node:fs/promises');
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  for (const persisted of [false, true]) {
    const { configs, dataDir, options } = await setup(t);
    if (persisted) await configs.create({ name: 'Original', provider: 'local', values: { baseDir: '/images' } });
    const child = spawn(process.execPath, ['-e', 'process.exit(0)']);
    await once(child, 'exit');
    const owner = join(dataDir, 'manage.json.lock', 'owner-' + child.pid + '-00000000-0000-4000-8000-000000000000');
    await mkdir(join(owner, 'lease-' + (Date.now() - 1000) + '-00000000-0000-4000-8000-000000000000'), { recursive: true });
    await writeFile(join(owner, 'next'), 'uncommitted');
    const restarted = createCloudConfig(options);
    assert.deepEqual((await restarted.list()).map(profile => profile.name), persisted ? ['Original'] : []);
    assert.ok(!(await readdir(dataDir)).includes('manage.json.lock'));
    await restarted.create({ name: 'New', provider: 'local', values: { baseDir: '/images' } });
  }
});

test('a foreign file observed before or after publication is kept on conflict', async t => {
  const fs = (await import('node:fs/promises')).default;
  const syncFs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  for (const point of ['before publication', 'after publication']) {
    const { configs, dataDir } = await setup(t);
    const file = join(dataDir, 'manage.json');
    const profile = await configs.create({ name: 'Original', provider: 'local', values: { baseDir: '/images' } });
    const external = (await readFile(file, 'utf8')).replace('Original', 'Foreign');
    const rename = fs.rename;
    const mock = t.mock.method(fs, 'rename', async (source, target) => {
      await rename(source, target);
      if (point === 'before publication' && target.startsWith(file + '.backup-')) await writeFile(file, external);
    });
    const renameSync = syncFs.renameSync;
    const publication = t.mock.method(syncFs, 'renameSync', (source, target) => {
      renameSync(source, target);
      if (point === 'after publication' && target === file) syncFs.writeFileSync(file, external);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(configs.update({ id: profile.id, revision: profile.revision, name: 'Update' }), { status: 409 });
      assert.equal(await readFile(file, 'utf8'), external);
    } finally {
      mock.mock.restore();
      publication.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

test('a reader observing ENOENT owns the lock and excludes the first write', async t => {
  const fs = (await import('node:fs/promises')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const { configs, dataDir, options } = await setup(t);
  const writer = createCloudConfig(options);
  const input = { name: 'First', provider: 'local', values: { baseDir: '/images' } };
  const file = join(dataDir, 'manage.json');
  const read = fs.readFile;
  let injected = false;
  const mock = t.mock.method(fs, 'readFile', async (...args) => {
    try { return await read(...args); }
    catch (error) {
      if (!injected && args[0] === file && error.code === 'ENOENT') {
        injected = true;
        await assert.rejects(writer.create(input), { status: 409 });
      }
      throw error;
    }
  });
  syncBuiltinESMExports();
  try { assert.deepEqual(await configs.list(), []); }
  finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  await writer.create(input);
  assert.deepEqual((await configs.list()).map(profile => profile.name), ['First']);
});

test('an expired lease is recovered even if its recorded PID is alive', async t => {
  const { mkdir } = await import('node:fs/promises');
  const { configs, dataDir } = await setup(t);
  const owner = join(dataDir, 'manage.json.lock', 'owner-' + process.pid + '-00000000-0000-4000-8000-000000000000');
  await mkdir(join(owner, 'lease-' + (Date.now() - 1000) + '-00000000-0000-4000-8000-000000000000'), { recursive: true });
  assert.deepEqual(await configs.list(), []);
});

test('a live writer renews its lease and another instance cannot reclaim it', async t => {
  const fs = (await import('node:fs/promises')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const { configs, options, dataDir } = await setup(t);
  const reader = createCloudConfig(options);
  const lock = join(dataDir, 'manage.json.lock');
  const baseTime = Date.now();
  let elapsed = 0;
  const clock = t.mock.method(Date, 'now', () => baseTime + elapsed);
  const realSetInterval = globalThis.setInterval;
  const timer = t.mock.method(globalThis, 'setInterval', (callback, _delay, ...args) =>
    realSetInterval(callback, 5, ...args));
  const write = fs.writeFile;
  const mock = t.mock.method(fs, 'writeFile', async (...args) => {
    if (String(args[0]).endsWith('next')) {
      const [owner] = await readdir(lock);
      const leases = async () => (await readdir(join(lock, owner))).filter(name => name.startsWith('lease-'));
      const before = await leases();
      assert.equal(before.length, 1);
      const expires = name => Number(name.split('-')[1]);
      elapsed = 25_000;
      for (let i = 0; i < 50 && expires((await leases())[0]) <= expires(before[0]); i++) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.ok(expires((await leases())[0]) > expires(before[0]));
      elapsed = expires(before[0]) - baseTime + 1;
      await assert.rejects(reader.list(), { status: 409 });
    }
    return write(...args);
  });
  syncBuiltinESMExports();
  try { await configs.create({ name: 'First', provider: 'local', values: { baseDir: '/images' } }); }
  finally {
    mock.mock.restore();
    timer.mock.restore();
    clock.mock.restore();
    syncBuiltinESMExports();
  }
});
