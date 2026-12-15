import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { mkdir, mkdtemp, readFile, readdir, rename as renamePath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import test from 'node:test';
import { createLocalAdapter } from '../piclist/app/panel/cloud-local.mjs';
import { createS3Adapter } from '../piclist/app/panel/cloud-s3.mjs';
import { createGithubAdapter } from '../piclist/app/panel/cloud-github.mjs';

async function exercise(adapter, profile) {
  const call = (method, args) => adapter[method]({ profile, ...args });
  if (adapter.capabilities().createFolder) {
    const folder = await call('createFolder', { prefix: '', target: 'sub' });
    assert.equal(folder.kind, 'folder');
  }
  const item = await call('upload', { prefix: '', name: 'a #%​.png', size: 3, stream: Readable.from([Buffer.from('abc')]) });
  assert.deepEqual(Object.keys(item).sort(), ['id', 'kind', 'modifiedAt', 'name', 'path', 'preview', 'size', 'url']);
  assert.equal(item.url, 'https://example.test/assets/a%20%23%25%E2%80%8B.png');
  if (item.preview === 'public') assert.deepEqual(await call('preview', { item }), { stream: null, url: item.url });
  assert.ok((await call('list', { prefix: '', limit: 10 })).items.some(entry => entry.path === item.path));
  const result = await call('download', { item });
  assert.equal((await buffer(result.stream)).toString(), 'abc');
  const renamed = adapter.capabilities().rename ? await call('rename', { item, target: 'renamed.png' }) : item;
  const moved = adapter.capabilities().move ? await call('move', { item: renamed, target: 'sub/moved.png' }) : renamed;
  assert.deepEqual(await call('remove', { item: moved }), { ok: true });
}

const linuxOnly = { skip: process.platform !== 'linux' && 'requires Linux directory handles and procfs' };

test('local adapter explicitly disables I/O outside Linux', {
  skip: process.platform === 'linux' && 'requires a non-Linux platform'
}, async () => {
  const adapter = createLocalAdapter();
  const profile = { id: 'unavailable', values: { baseDir: tmpdir() } };
  for (const [method, capability] of Object.entries({
    list: 'list', upload: 'upload', download: 'download', preview: 'preview',
    remove: 'delete', rename: 'rename', move: 'move', createFolder: 'createFolder'
  })) {
    assert.equal(adapter.capabilities()[capability], false);
    await assert.rejects(adapter[method]({ profile }), error => error.status === 409);
  }
});

test('local adapter contract and path confinement', linuxOnly, async t => {
  const root = await mkdtemp(join(tmpdir(), 'piclist-cloud-'));
  const outside = await mkdtemp(join(tmpdir(), 'piclist-outside-'));
  t.after(() => Promise.all([root, outside].map(path => rm(path, { recursive: true, force: true }))));
  const adapter = createLocalAdapter();
  const profile = { id: 'local', values: { baseDir: root }, publicUrl: 'https://example.test/assets' };
  await exercise(adapter, profile);
  const first = await adapter.upload({ profile, name: 'first.png', size: 1, stream: Readable.from([Buffer.from('x')]) });
  assert.equal(first.preview, 'stream');
  assert.equal((await buffer((await adapter.preview({ profile, item: first })).stream)).toString(), 'x');
  const page = await adapter.list({ profile, limit: 1 });
  assert.ok(page.nextCursor);
  assert.equal((await adapter.list({ profile, limit: 1, cursor: page.nextCursor })).items.length, 1);
  await symlink(outside, join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const prefix of ['escape', '../outside', '/absolute', 'C:/escape', '//server/share', '\\\\server\\share']) {
    await assert.rejects(adapter.list({ profile, prefix }), error => error.status === 400);
  }
  const abort = new AbortController();
  const download = await adapter.download({ profile, item: first, signal: abort.signal });
  abort.abort();
  await assert.rejects(buffer(download.stream));
  const halfway = new AbortController();
  await assert.rejects(adapter.upload({
    profile, name: 'aborted.png', size: 2, signal: halfway.signal,
    stream: Readable.from((async function* () { yield Buffer.from('x'); halfway.abort(); yield Buffer.from('y'); })())
  }));
  assert.deepEqual((await adapter.list({ profile })).items.map(item => item.name).sort(), ['first.png', 'sub']);
  await assert.rejects(adapter.upload({
    profile, name: 'short.png', size: 2, stream: Readable.from([Buffer.from('x')])
  }), error => error.status === 400);
  await assert.rejects(adapter.upload({
    profile, name: 'first.png', size: 1, stream: Readable.from([Buffer.from('y')])
  }), error => error.status === 409);
  assert.equal((await buffer((await adapter.download({ profile, item: first })).stream)).toString(), 'x');
  await assert.rejects(adapter.move({ profile, item: first, target: 'escape/file' }), error => error.status === 400);
  const folder = (await adapter.list({ profile })).items.find(item => item.kind === 'folder');
  assert.equal(adapter.capabilities().deleteFolder, false);
  await assert.rejects(adapter.remove({ profile, item: folder }), error => error.status === 409);
});

test('local adapter binds parent and source identity through mutations', linuxOnly, async t => {
  const root = await mkdtemp(join(tmpdir(), 'piclist-adversary-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(root + '-moved', { recursive: true, force: true }));
  const adapter = createLocalAdapter();
  const profile = { id: 'local-adversary', revision: 'r1', values: { baseDir: root }, publicUrl: '' };
  const victim = await adapter.upload({ profile, name: 'victim.txt', size: 1, stream: Readable.from(['a']) });
  await writeFile(join(root, 'evil.txt'), 'evil');
  await renamePath(join(root, 'evil.txt'), join(root, 'victim.txt'));
  await assert.rejects(adapter.remove({ profile, item: victim }), error => error.status === 409);
  assert.equal(await readFile(join(root, 'victim.txt'), 'utf8'), 'evil');
  await assert.rejects(adapter.download({ profile, item: victim }), error => error.status === 409);
  assert.equal(await readFile(join(root, 'victim.txt'), 'utf8'), 'evil');
  const folderA = await adapter.createFolder({ profile, target: 'a' });
  await adapter.createFolder({ profile, target: 'b' });
  assert.equal(adapter.capabilities().renameFolder, false);
  assert.equal(adapter.capabilities().moveFolder, false);
  await assert.rejects(adapter.rename({ profile, item: folderA, target: 'unused' }), error => error.status === 409);
  await assert.rejects(adapter.rename({ profile, item: folderA, target: 'b' }), error => error.status === 409);
  assert.deepEqual((await adapter.list({ profile })).items.map(item => item.name).sort(), ['a', 'b', 'victim.txt']);
  await adapter.createFolder({ profile, target: 'p' });
  const nested = await adapter.upload({ profile, prefix: 'p', name: 'f.txt', size: 1, stream: Readable.from(['n']) });
  await renamePath(join(root, 'p'), join(root, 'p-old'));
  await mkdir(join(root, 'p'));
  await writeFile(join(root, 'p', 'f.txt'), 'attacker');
  await assert.rejects(adapter.remove({ profile, item: nested }), error => error.status === 409);
  assert.equal(await readFile(join(root, 'p', 'f.txt'), 'utf8'), 'attacker');
  assert.equal(await readFile(join(root, 'p-old', 'f.txt'), 'utf8'), 'n');
  await assert.rejects(adapter.move({ profile, item: nested, target: 'b/unused' }), error => error.status === 409);
  await rm(join(root, 'p', 'f.txt'));
  await fs.link(join(root, 'p-old', 'f.txt'), join(root, 'p', 'f.txt'));
  await assert.rejects(adapter.remove({ profile, item: nested }), error => error.status === 409);
  assert.equal(await readFile(join(root, 'p', 'f.txt'), 'utf8'), 'n');
  await renamePath(root, root + '-moved');
  await mkdir(root);
  await assert.rejects(adapter.list({ profile }), error => error.status === 400);
  assert.deepEqual((await adapter.list({ profile: { ...profile, id: 'local-adversary-fresh' } })).items, []);
});

test('local publication stays bound to its original parent and preserves occupied names', linuxOnly, async t => {
  const root = await mkdtemp(join(tmpdir(), 'piclist-local-publish-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const adapter = createLocalAdapter();
  const profile = { id: 'publish', values: { baseDir: root } };
  await adapter.createFolder({ profile, target: 'sub' });
  const upload = (name, bytes, prefix = '') => adapter.upload({
    profile, prefix, name, size: bytes.length, stream: Readable.from([bytes])
  });
  const source = await upload('source', 'src');
  await upload('occupied', 'old');
  await assert.rejects(adapter.rename({ profile, item: source, target: 'occupied' }), error => error.status === 409);
  assert.equal(await readFile(join(root, 'source'), 'utf8'), 'src');
  assert.equal(await readFile(join(root, 'occupied'), 'utf8'), 'old');
  await assert.rejects(adapter.upload({
    profile, prefix: 'sub', name: 'new', size: 2, stream: Readable.from((async function* () {
      yield Buffer.from('a');
      await renamePath(join(root, 'sub'), join(root, 'former'));
      await mkdir(join(root, 'sub'));
      await writeFile(join(root, 'sub', 'new'), 'replacement');
      yield Buffer.from('b');
    })())
  }), error => error.status === 409);
  assert.equal(await readFile(join(root, 'sub', 'new'), 'utf8'), 'replacement');
  assert.deepEqual(await readdir(join(root, 'former')), []);
  const concurrent = await Promise.allSettled([upload('shared', 'one'), upload('shared', 'two')]);
  assert.equal(concurrent.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(concurrent.find(result => result.status === 'rejected').reason.status, 409);
  assert.ok(['one', 'two'].includes(await readFile(join(root, 'shared'), 'utf8')));
  assert.deepEqual(await readdir(join(root, '.piclist-cloud-staging')), []);
});

test('local isolation restores mismatches only when the source name is free', linuxOnly, async t => {
  const root = await mkdtemp(join(tmpdir(), 'piclist-restore-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const adapter = createLocalAdapter();
  const profile = { id: 'restore', values: { baseDir: root } };
  const upload = name => adapter.upload({ profile, name, size: 1, stream: Readable.from(['a']) });
  const plain = await upload('plain');
  const occupied = await upload('occupied');
  const directory = await upload('directory');
  t.mock.method(fs, 'rename', async (source, destination) => {
    const name = source.split('/').at(-1);
    if (source.startsWith('/proc/self/fd/') && destination.startsWith('/proc/self/fd/')) {
      await renamePath(join(root, name), join(root, name + '-selected'));
      if (name === 'directory') await mkdir(join(root, name));
      else await writeFile(join(root, name), 'replacement');
      await renamePath(source, destination);
      if (name === 'occupied') await writeFile(join(root, name), 'new occupant');
    } else {
      await renamePath(source, destination);
    }
  });
  await assert.rejects(adapter.remove({ profile, item: plain }), error => error.status === 409);
  assert.equal(await readFile(join(root, 'plain'), 'utf8'), 'replacement');
  await assert.rejects(adapter.remove({ profile, item: directory }), error => error.status === 409);
  assert.deepEqual(await readdir(join(root, 'directory')), []);
  let recovery;
  await assert.rejects(adapter.remove({ profile, item: occupied }), error => {
    recovery = error.message.split('已保留在 ')[1];
    return error.status === 409 && Boolean(recovery);
  });
  assert.equal(await readFile(join(root, 'occupied'), 'utf8'), 'new occupant');
  assert.equal(await readFile(join(root, recovery), 'utf8'), 'replacement');
  for (const name of ['plain', 'occupied', 'directory']) {
    assert.equal(await readFile(join(root, name + '-selected'), 'utf8'), 'a');
  }
  assert.deepEqual(await readdir(join(root, '.piclist-cloud-staging')), [recovery.split('/').at(-1)]);
});

test('local staging remains anchored through publication and cleanup', linuxOnly, async t => {
  const root = await mkdtemp(join(tmpdir(), 'piclist-anchored-stage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const adapter = createLocalAdapter();
  const profile = { id: 'anchored-stage', values: { baseDir: root } };
  const staging = join(root, '.piclist-cloud-staging');
  const former = join(root, 'former-staging');
  const link = fs.link;
  t.mock.method(fs, 'link', async (source, destination) => {
    assert.ok(source.startsWith('/proc/self/fd/'));
    assert.ok(destination.startsWith('/proc/self/fd/'));
    await renamePath(staging, former);
    await mkdir(staging, { mode: 0o700 });
    await writeFile(join(staging, source.split('/').at(-1)), 'existing');
    await link(source, destination);
  });
  const item = await adapter.upload({ profile, name: 'image', size: 3, stream: Readable.from(['abc']) });
  assert.equal((await buffer((await adapter.download({ profile, item })).stream)).toString(), 'abc');
  assert.deepEqual(await readdir(former), []);
  const [existing] = await readdir(staging);
  assert.equal(await readFile(join(staging, existing), 'utf8'), 'existing');
});

function s3Fixture({ includeSlashObjects = false, extraListed = [] } = {}) {
  const objects = new Map();
  const calls = [];
  const clients = [];
  let bodyFactory;
  const sdk = { S3Client: class {
    constructor(options) { this.options = options; clients.push(this); }
    destroy() { this.destroyed = true; }
    async send({ name, input }, { abortSignal }) {
      abortSignal.throwIfAborted();
      calls.push({ name, input });
      const entry = objects.get(input.Key);
      if (input.IfMatch && entry?.ETag !== input.IfMatch) {
        throw { $metadata: { httpStatusCode: 412 } };
      }
      if (input.IfNoneMatch && entry) throw { $metadata: { httpStatusCode: 412 } };
      switch (name) {
        case 'ListObjectsV2': {
          const matches = new Map();
          for (const [key, value] of objects) {
            if (!key.startsWith(input.Prefix)) continue;
            const tail = key.slice(input.Prefix.length);
            if (input.Delimiter && tail.includes('/')) {
              const Prefix = input.Prefix + tail.split('/')[0] + '/';
              matches.set('folder:' + Prefix, { Prefix });
              if (!includeSlashObjects || Prefix !== key) continue;
            }
            matches.set('file:' + key, { Key: key, Size: value.Body.length, ETag: value.ETag });
          }
          const start = input.ContinuationToken === 'opaque-next' ? 1 : 0;
          const page = [...matches.values()].slice(start, start + input.MaxKeys);
          const encode = entry => entry.Prefix
            ? { Prefix: encodeURIComponent(entry.Prefix) }
            : { ...entry, Key: encodeURIComponent(entry.Key) };
          return {
            EncodingType: 'url',
            CommonPrefixes: page.filter(entry => entry.Prefix).map(encode),
            Contents: [...page.filter(entry => entry.Key), ...extraListed].map(encode),
            IsTruncated: start + page.length < matches.size,
            NextContinuationToken: 'opaque-next'
          };
        }
        case 'PutObject': {
          const stored = { Body: input.Body, ETag: '"etag"', VersionId: 'version-1' };
          objects.set(input.Key, stored);
          return stored;
        }
        case 'GetObject':
          return { Body: bodyFactory ? bodyFactory() : Readable.from([entry.Body]), ContentLength: entry.Body.length };
        case 'HeadObject': return { ...entry, ContentLength: entry.Body.length };
        case 'DeleteObject': objects.delete(input.Key); return {};
        case 'CreateMultipartUpload': return { UploadId: 'upload-1' };
        case 'UploadPart': return { ETag: '"part"' };
        case 'AbortMultipartUpload': return {};
        default: assert.fail(name);
      }
    }
  } };
  for (const name of ['ListObjectsV2', 'PutObject', 'GetObject', 'HeadObject', 'DeleteObject',
    'CreateMultipartUpload', 'UploadPart', 'AbortMultipartUpload']) {
    sdk[name + 'Command'] = class { constructor(input) { this.name = name; this.input = input; } };
  }
  const dependency = name => {
    if (name === '@aws-sdk/client-s3') return sdk;
    if (name === '@smithy/node-http-handler') return { NodeHttpHandler: class {} };
    assert.equal(name, '@aws-sdk/s3-request-presigner');
    return { getSignedUrl: async (_client, command, options) => {
      assert.equal(command.input.VersionId, 'version-1');
      assert.equal(command.input.IfMatch, undefined);
      assert.equal(options.expiresIn, 300);
      return 'https://example.test/file?signature=short-lived';
    } };
  };
  return {
    adapter: createS3Adapter({ dependency }), objects, calls, clients,
    setBodyFactory: factory => { bodyFactory = factory; }
  };
}
const s3Profile = {
  id: 's3', publicUrl: 'https://example.test/assets',
  values: { bucketName: 'bucket', baseDir: '', endpoint: 'http://localhost:9000', pathStyleAccess: true,
    accessKeyID: 'id', secretAccessKey: 'secret', sessionToken: 'session' }
};

test('S3 adapter contract, delimiter, continuation token and ETag conflict', async () => {
  const { adapter, objects, calls, clients } = s3Fixture();
  await exercise(adapter, s3Profile);
  const profile = { ...s3Profile, publicUrl: '', values: { ...s3Profile.values, baseDir: 'base' } };
  const upload = name => adapter.upload({ profile, name, size: 1, stream: Readable.from([Buffer.from('x')]) });
  const original = await upload('a\\b:%.png');
  await upload('b.png');
  const first = await adapter.list({ profile, limit: 1 });
  const second = await adapter.list({ profile, limit: 1, cursor: first.nextCursor });
  assert.equal(first.items[0].path, 'a\\b:%.png');
  assert.equal(second.items[0].path, 'b.png');
  const forged = { ...second.items[0] };
  const payload = JSON.parse(Buffer.from(forged.id.split('.')[0], 'base64url').toString());
  payload[1] = 'new-revision';
  forged.id = Buffer.from(JSON.stringify(payload)).toString('base64url') + '.' + forged.id.split('.')[1];
  await assert.rejects(adapter.remove({ profile: { ...profile, revision: 'new-revision' }, item: forged }), error => error.status === 400);
  const preview = await adapter.preview({ profile, item: second.items[0] });
  assert.equal(await buffer(preview.stream).then(bytes => bytes.toString()), 'x');
  const list = calls.filter(call => call.name === 'ListObjectsV2').at(-1).input;
  assert.deepEqual(list, { Bucket: 'bucket', Prefix: 'base/', Delimiter: '/', MaxKeys: 1, EncodingType: 'url', ContinuationToken: 'opaque-next' });
  await assert.rejects(adapter.list({ profile, prefix: 'sub', cursor: first.nextCursor }), error => error.status === 400);
  assert.equal(clients.at(-1).options.forcePathStyle, true);
  assert.equal(clients.at(-1).options.credentials.sessionToken, 'session');
  assert.equal((await adapter.preview({ profile, item: original })).url, 'https://example.test/file?signature=short-lived');
  objects.get('base/a\\b:%.png').ETag = '"replacement"';
  await assert.rejects(adapter.remove({ profile, item: first.items[0] }), error => error.status === 409);
  await adapter.remove({ profile, item: second.items[0] });
  assert.equal(calls.at(-1).input.IfMatch, '"etag"');
  assert.ok(calls.some(call => call.name === 'DeleteObject' && call.input.VersionId === 'version-1'));
  const folder = await adapter.createFolder({ profile, target: 'folder' });
  await adapter.upload({ profile, prefix: 'folder', name: 'child', size: 0, stream: Readable.from([]) });
  await assert.rejects(adapter.remove({ profile, item: folder }), error => error.status === 409);
  const child = (await adapter.list({ profile, prefix: 'folder' })).items.find(item => item.path === 'folder/child');
  await adapter.remove({ profile, item: child });
  assert.deepEqual(await adapter.remove({ profile, item: folder }), { ok: true });
  objects.set('base/a//b.png', { Body: Buffer.from('q'), ETag: '"e2"', VersionId: 'v2' });
  objects.set('base/./dot.png', { Body: Buffer.from('d'), ETag: '"e3"', VersionId: 'v3' });
  const retained = await adapter.list({ profile, limit: 10 });
  assert.ok(retained.items.some(item => item.path === 'a/'));
  assert.ok(retained.items.some(item => item.path === './'));
  const ambiguous = retained.items.find(item => item.path === './');
  assert.equal(ambiguous.preview, 'none');
  await assert.rejects(adapter.remove({ profile, item: ambiguous }), error => error.status === 409);
  objects.set('base/plain.png', { Body: Buffer.from('p'), ETag: '"e4"', VersionId: null });
  const plain = (await adapter.list({ profile, limit: 10 })).items.find(item => item.path === 'plain.png');
  assert.equal(plain.preview, 'stream');
  const plainPreview = await adapter.preview({ profile, item: plain });
  assert.equal((await buffer(plainPreview.stream)).toString(), 'p');
});

test('S3 lists an exact-prefix object, an empty file and same-name folder independently', async () => {
  const { adapter, objects } = s3Fixture({
    includeSlashObjects: true,
    extraListed: [{ Key: 'base-other/not-in-root', Size: 0 }, { Key: 'base/neighbor/\n', Size: 0 }]
  });
  const profile = { ...s3Profile, values: { ...s3Profile.values, baseDir: 'base' } };
  for (const key of ['base/', 'base/same', 'base/same/', 'base/same/empty']) {
    objects.set(key, { Body: Buffer.alloc(0), ETag: '"empty"' });
  }
  const root = await adapter.list({ profile });
  assert.deepEqual(root.items.map(({ path, kind }) => [path, kind]).sort(), [
    ['', 'file'], ['same', 'file'], ['same/', 'file'], ['same/', 'folder']
  ]);
  const exactRoot = root.items.find(item => item.path === '');
  assert.equal(exactRoot.size, 0);
  assert.equal(exactRoot.preview, 'none');
  assert.equal(exactRoot.displayOnly, true);
  await assert.rejects(adapter.remove({ profile, item: exactRoot }), error => error.status === 409);
  const sameFolder = root.items.find(item => item.kind === 'folder');
  const nested = await adapter.list({ profile, prefix: sameFolder.path });
  assert.deepEqual(nested.items.map(({ path, size }) => [path, size]), [['same/', 0], ['same/empty', 0]]);
  const exactNested = nested.items.find(item => item.path === sameFolder.path);
  assert.notEqual(exactNested.id, sameFolder.id);
  assert.equal((await buffer((await adapter.download({ profile, item: exactNested })).stream)).length, 0);
  await assert.rejects(adapter.remove({ profile, item: sameFolder }), error => error.status === 409);
});

test('S3 rejects C0 and DEL characters in opaque keys without normalizing valid dot segments', async () => {
  const controlFixture = s3Fixture({ extraListed: [{ Key: 'base/control\nkey', Size: 0 }] });
  const controlAdapter = controlFixture.adapter;
  const profile = { ...s3Profile, values: { ...s3Profile.values, baseDir: 'base' } };
  for (const codePoint of [0x00, 0x1f, 0x7f]) {
    const control = String.fromCharCode(codePoint);
    await assert.rejects(controlAdapter.list({ profile, prefix: 'bad' + control + 'path' }), error => error.status === 400);
  }
  await assert.rejects(controlAdapter.list({ profile }), error => error.status === 400);

  const { adapter, objects } = s3Fixture();
  const encoded = await adapter.upload({
    profile, name: 'encoded %中.txt', size: 1, stream: Readable.from([Buffer.from('x')])
  });
  assert.equal(encoded.path, 'encoded %中.txt');
  objects.set('base/./dot.png', { Body: Buffer.from('d'), ETag: '"dot"', VersionId: 'v-dot' });
  const listed = await adapter.list({ profile });
  assert.ok(listed.items.some(item => item.path === 'encoded %中.txt'));
  assert.ok(listed.items.some(item => item.path === './'));
});

test('S3 releases streaming GET on abort and aborts multipart with independent cleanup signal', async () => {
  const fixture = s3Fixture();
  const { adapter, calls, clients } = fixture;
  const profile = s3Profile;
  const item = await adapter.upload({ profile, name: 'source', size: 1, stream: Readable.from([Buffer.from('x')]) });
  let reads = 0;
  fixture.setBodyFactory(() => new Readable({ read() { reads++; this.push(Buffer.from('x')); } }));
  const cancel = new AbortController();
  const result = await adapter.download({ profile, item, signal: cancel.signal });
  assert.equal(reads, 0);
  const client = clients.at(-1);
  assert.equal(client.destroyed, undefined);
  cancel.abort();
  await assert.rejects(buffer(result.stream));
  assert.equal(client.destroyed, true);
  const upload = new AbortController();
  const partSize = 8 * 1024 * 1024;
  await assert.rejects(adapter.upload({
    profile, name: 'large', size: partSize + 1, signal: upload.signal,
    stream: Readable.from((async function* () {
      yield Buffer.alloc(partSize);
      yield await new Promise(resolve => setImmediate(() => { upload.abort(); resolve(Buffer.alloc(1)); }));
    })())
  }));
  assert.equal(calls.at(-1).name, 'AbortMultipartUpload');
  assert.equal(calls.at(-1).input.UploadId, 'upload-1');
  assert.equal(clients.at(-1).destroyed, true);
});

function githubFixture() {
  const objects = new Map([['base/sub/seed', Buffer.from('seed')], ['base/other.txt', Buffer.from('other')]]);
  const calls = [];
  const commit = 'c'.repeat(40);
  const sha = 'a'.repeat(40);
  let rawBody;
  let rateLimited = false;
  async function request(url, options) {
    calls.push({ url, options });
    const parsed = new URL(url);
    const path = decodeURIComponent(parsed.pathname.replace('/repos/owner/repo/contents/', ''));
    const entry = (path, value) => ({ type: 'file', name: path.split('/').at(-1), path, sha, size: value.length });
    if (rateLimited) return new Response('private message', { status: 403, headers: { 'x-ratelimit-remaining': '0' } });
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer secret');
    if (parsed.pathname.startsWith('/repos/owner/repo/commits/')) {
      assert.ok(url.endsWith('/commits/topic%2Fbranch'));
      return Response.json({ sha: commit });
    }
    if (options.method === 'PUT') {
      assert.equal(options.duplex, 'half');
      const bytes = await buffer(Readable.from(options.body));
      assert.equal(Number(options.headers['Content-Length']), bytes.length);
      const body = JSON.parse(bytes.toString());
      assert.equal(body.branch, 'topic/branch');
      assert.equal(body.sha, undefined);
      const content = Buffer.from(body.content, 'base64');
      objects.set(path, content);
      return Response.json({ content: entry(path, content) });
    }
    if (options.method === 'DELETE') {
      const body = JSON.parse(options.body);
      assert.equal(body.branch, 'topic/branch');
      assert.equal(body.sha, sha);
      objects.delete(path);
      return Response.json({});
    }
    const ref = parsed.searchParams.get('ref');
    if (objects.has(path)) {
      assert.equal(ref, commit);
      return options.headers.Accept === 'application/vnd.github.raw+json'
        ? new Response(rawBody ? rawBody() : objects.get(path))
        : Response.json(entry(path, objects.get(path)));
    }
    assert.ok(ref === 'topic/branch' || ref === commit);
    const children = new Map();
    for (const [key, value] of objects) {
      const directory = path ? path.replace(/\/$/, '') + '/' : '';
      if (!key.startsWith(directory)) continue;
      const [name, nested] = key.slice(directory.length).split('/');
      if (nested) children.set(name, { type: 'dir', name, path: path ? path + '/' + name : name, sha });
      else children.set(name, entry(key, value));
    }
    return Response.json([...children.values()]);
  }
  return {
    adapter: createGithubAdapter({ request }), calls,
    setRawBody: factory => { rawBody = factory; },
    rateLimit: () => { rateLimited = true; }
  };
}

const githubProfile = { id: 'github', publicUrl: 'https://example.test/assets',
  values: { repo: 'owner/repo', branch: 'topic/branch', token: 'secret', baseDir: '' } };

test('GitHub Contents uses branch, immutable commit, file SHA and escaped paths', async () => {
  const contract = githubFixture();
  await exercise(contract.adapter, githubProfile);
  assert.ok(contract.calls.some(({ url }) => url.includes('/a%20%23%25%E2%80%8B.png')));
  const { adapter, setRawBody, rateLimit, calls } = githubFixture();
  const profile = { ...githubProfile, publicUrl: '', values: { ...githubProfile.values, baseDir: 'base' } };
  const item = await adapter.upload({ profile, name: 'new.png', size: 3,
    stream: Readable.from([Buffer.from('a'), Buffer.from('bc')]) });
  const first = await adapter.list({ profile, limit: 1 });
  const next = await adapter.list({ profile, limit: 1, cursor: first.nextCursor });
  assert.equal(first.items.length, 1);
  assert.equal(next.items.length, 1);
  assert.notEqual(next.items[0].name, first.items[0].name);
  assert.ok(calls.at(-1).url.includes('ref=' + 'c'.repeat(40)), 'next page pins the commit');
  let cancelled = false;
  setRawBody(() => new ReadableStream({ cancel() { cancelled = true; } }));
  const controller = new AbortController();
  const result = await adapter.download({ profile, item, signal: controller.signal });
  controller.abort();
  await assert.rejects(buffer(result.stream));
  assert.equal(cancelled, true);
  const uploading = new AbortController();
  const input = Readable.from((async function* () {
    yield Buffer.from('a');
    uploading.abort();
    yield Buffer.from('bc');
  })());
  await assert.rejects(adapter.upload({ profile, name: 'cancelled', size: 3, stream: input, signal: uploading.signal }));
  assert.equal(input.destroyed, true);
  assert.ok(!(await adapter.list({ profile })).items.some(item => item.name === 'cancelled'));
  rateLimit();
  await assert.rejects(adapter.list({ profile }), error => error.status === 429 && !error.message.includes('private'));
});

test('GitHub refuses incomplete listings at the Contents 1,000 item limit', async () => {
  const commit = 'c'.repeat(40);
  const adapter = createGithubAdapter({
    request: async url => url.includes('/commits/')
      ? Response.json({ sha: commit })
      : Response.json(Array.from({ length: 1000 }, (_, index) => ({
        type: 'file', name: 'f' + index, path: 'f' + index, sha: 'a'.repeat(40)
      })))
  });
  await assert.rejects(adapter.list({ profile: githubProfile }), error => error.status === 409 && error.message.includes('1,000'));
});

test('Core AWS SDK puts conditional headers on the wire', { skip: !process.env.PICLIST_TEST_CORE }, async t => {
  const requests = [];
  const service = createServer(async (request, response) => {
    for await (const _ of request) { /* Drain each request before responding. */ }
    requests.push({ method: request.method, url: request.url, headers: request.headers });
    const url = new URL(request.url, 'http://localhost');
    if (request.method === 'POST' && url.searchParams.get('uploads') !== null) {
      response.writeHead(200, { 'content-type': 'application/xml' });
      response.end('<InitiateMultipartUploadResult><UploadId>upload-1</UploadId></InitiateMultipartUploadResult>');
    } else if (request.method === 'PUT' && url.searchParams.has('partNumber')) {
      response.writeHead(200, { ETag: '"part-wire"' });
      response.end();
    } else if (request.method === 'POST' && url.searchParams.has('uploadId')) {
      response.writeHead(200, { 'content-type': 'application/xml' });
      response.end('<CompleteMultipartUploadResult><ETag>"complete-wire"</ETag></CompleteMultipartUploadResult>');
    } else {
      response.writeHead(request.method === 'DELETE' ? 204 : 200, { ETag: '"wire"' });
      response.end();
    }
  });
  await new Promise(resolve => service.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => service.close(resolve)));
  const previous = process.env.PICLIST_CORE_MODULE;
  process.env.PICLIST_CORE_MODULE = process.env.PICLIST_TEST_CORE;
  t.after(() => {
    if (previous === undefined) delete process.env.PICLIST_CORE_MODULE;
    else process.env.PICLIST_CORE_MODULE = previous;
  });
  const profile = {
    ...s3Profile,
    values: { ...s3Profile.values, endpoint: 'http://127.0.0.1:' + service.address().port }
  };
  const adapter = createS3Adapter();
  const item = await adapter.upload({ profile, name: 'a %.png', size: 1, stream: Readable.from([Buffer.from('x')]) });
  await adapter.remove({ profile, item });
  assert.deepEqual(requests.map(request => request.method), ['PUT', 'HEAD', 'DELETE']);
  assert.ok(requests.every(request => new URL(request.url, profile.values.endpoint).pathname === '/bucket/a%20%25.png'));
  assert.equal(requests[0].headers['if-none-match'], '*');
  assert.equal(requests[0].headers['x-amz-security-token'], 'session');
  assert.equal(requests[2].headers['if-match'], '"wire"');
  const large = Buffer.alloc(8 * 1024 * 1024 + 1, 7);
  requests.length = 0;
  await adapter.upload({ profile, name: 'large.bin', size: large.length, stream: Readable.from([large]) });
  const complete = requests.find(request =>
    request.method === 'POST' && new URL(request.url, 'http://localhost').searchParams.has('uploadId'));
  assert.ok(complete, 'CompleteMultipartUpload reached the wire');
  assert.equal(complete.headers['if-none-match'], '*');
});
