import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createPanelServer } from '../piclist/app/panel/server.mjs';
import { createCloudGallery, cloudTarget } from '../piclist/app/panel/gallery-cloud.mjs';
import { startApplication } from '../piclist/app/panel/application.mjs';

const key = 'Gallery_Test_Key_2026';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHBoAAAAASUVORK5CYII=', 'base64');
const jsonHeaders = { 'Content-Type': 'application/json' };

async function listen(server, port = 0) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function login(base) {
  const response = await fetch(base + '/api/login', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ key }) });
  assert.equal(response.status, 200);
  return { ...jsonHeaders, cookie: response.headers.get('set-cookie').split(';')[0] };
}

test('gallery imports old links, protects deletion and keeps entries when providers fail', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'piclist-gallery-'));
  const history = [{ url: 'https://images.example/老图.png', at: '2026-10-12' }, { url: 'https://example.test/notes.txt', at: '2026-10-12' }];
  await writeFile(join(dataDir, 'fnos-upload-history.json'), JSON.stringify(history));
  const profile = { _id: 'github-test', repo: 'owner/photos', branch: 'main', token: 'fixture-token' };
  const requests = [];
  let status = 409;
  const store = { inspect: execute => execute({ uploader: { github: { configList: [profile] } } }) };
  const cloud = createCloudGallery(store, async (url, input) => {
    requests.push({ url, input });
    return new Response(null, { status });
  });
  const server = createPanelServer({ key, dataDir, adapter: {}, cloud });
  const base = await listen(server);
  t.after(async () => { await new Promise(resolveClose => server.close(resolveClose)); await rm(dataDir, { recursive: true, force: true }); });
  const headers = await login(base);
  const list = async () => (await (await fetch(base + '/api/gallery', { headers })).json()).items;
  const remove = (id, extra = {}) => fetch(base + '/api/gallery', {
    method: 'DELETE', headers: { ...headers, ...extra }, body: JSON.stringify({ id, url: 'https://ignored.invalid' })
  });
  assert.equal((await fetch(base + '/api/gallery')).status, 401);
  const [legacy] = await list();
  assert.equal(legacy.name, '老图.png');
  assert.equal(legacy.canDelete, false);
  assert.equal((await remove(legacy.id)).status, 409);
  const sha = 'e'.repeat(40);
  const remote = { profileId: profile._id, provider: 'github', target: cloudTarget('github', profile), key: 'folder/文件 #.png', sha };
  await server.recordGalleryUploads([
    { url: 'https://images.example/photo.png', remote },
    { url: 'https://cdn.example/photo.png', remote }
  ]);
  const [image] = await list();
  assert.equal(image.canDelete, true);
  assert.equal(Object.hasOwn(image, 'remote'), false);
  assert.equal((await remove(image.id, { origin: 'https://foreign.test' })).status, 403);
  assert.equal((await remove(image.id)).status, 409);
  assert.equal((await list())[0].canDelete, true);
  profile.repo = 'owner/different';
  status = 200;
  assert.equal((await remove(image.id)).status, 409);
  assert.equal(requests.length, 1);
  profile.repo = 'owner/photos';
  assert.equal((await remove(image.id)).status, 200);
  assert.equal((await remove(image.id)).status, 200);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url, 'https://api.github.com/repos/owner/photos/contents/folder/%E6%96%87%E4%BB%B6%20%23.png');
  assert.deepEqual(JSON.parse(requests[1].input.body), { message: 'Delete image from PicList gallery', sha, branch: 'main' });
  assert.equal((await list()).filter(entry => entry.deletedAt).length, 2);
  const unified = await (await fetch(base + '/api/history', { headers })).json();
  assert.equal(unified.total, 4);
  assert.equal(unified.items.filter(entry => entry.deletedAt).length, 2);
  assert.ok(unified.items.some(entry => entry.url === history[1].url));
  const deletedPreview = await fetch(base + '/api/history/preview?id=' + image.id, { headers });
  assert.equal(deletedPreview.status, 404);
});

test('real Core captures S3 ETag from the upload and deletes the same object conditionally', {
  skip: !process.env.PICLIST_TEST_CORE, timeout: 90000
}, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'piclist-s3-gallery-'));
  const requests = [];
  let etag = '"fixture-etag"';
  const service = createServer(async (request, response) => {
    for await (const chunk of request) assert.ok(chunk.length);
    requests.push({ method: request.method, path: new URL(request.url, 'http://localhost').pathname, match: request.headers['if-match'] });
    response.setHeader('ETag', etag);
    response.writeHead(request.method === 'DELETE' ? 204 : 200);
    response.end();
  });
  const endpoint = await listen(service);
  t.after(async () => {
    await new Promise(resolveClose => service.close(resolveClose));
    await rm(dataDir, { recursive: true, force: true });
  });
  const reserve = createServer();
  await listen(reserve);
  const backendPort = reserve.address().port;
  await new Promise(resolveClose => reserve.close(resolveClose));

  const core = resolve(process.env.PICLIST_TEST_CORE);
  const profile = {
    _id: 's3-fixture', _configName: '隔离图床', accessKeyID: 'fixture', secretAccessKey: 'fixture',
    endpoint, bucketName: 'gallery-test', region: 'us-east-1', uploadPath: 'nested/gallery', pathStyleAccess: true, acl: 'auto'
  };
  const provider = 'aws-s3-plist';
  const local = { _id: 'local-fixture', _configName: '本地备份', path: join(dataDir, 'images') };
  await writeFile(join(dataDir, 'data.json'), JSON.stringify({
    picBed: { current: provider, uploader: provider, [provider]: profile,
      secondUploader: 'local', secondUploaderConfig: local },
    settings: { enableSecondUploader: true, secondPicBedMode: 'separate' },
    uploader: { [provider]: { configList: [profile], defaultId: profile._id },
      local: { configList: [local], defaultId: local._id } }
  }));
  Object.assign(process.env, {
    PICLIST_DATA_DIR: dataDir, PICLIST_BACKEND_PORT: String(backendPort), PORT: '0',
    USERPROFILE: dataDir, HOME: dataDir, PICLIST_CORE_MODULE: core,
    PICLIST_BACKEND_BIN: join(dirname(dirname(core)), 'bin', 'picgo-server')
  });
  const { server, controller } = await startApplication({ key, createPanelServer });
  t.after(async () => {
    await controller.close();
    await new Promise(resolveClose => server.close(resolveClose));
  });
  if (!server.listening) await once(server, 'listening');
  await controller.start();
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = await login(base);
  const file = new FormData();
  file.append('file', new Blob([png], { type: 'image/png' }), 'sample.png');
  const upload = await fetch(base + '/upload?key=' + key, { method: 'POST', body: file }).then(response => response.json());
  assert.equal(upload.success, true);
  assert.equal(upload.result.length, 1);
  const { items } = await (await fetch(base + '/api/gallery', { headers })).json();
  assert.equal(items.length, 2);
  const historyPage = await (await fetch(base + '/api/history', { headers })).json();
  assert.equal(historyPage.total, 2);
  assert.deepEqual(historyPage.items, items);
  const [image, backup] = items;
  assert.equal(image.name, 'sample.png');
  assert.equal(image.canDelete, true);
  assert.equal(backup.provider, 'local');
  assert.equal(backup.hasLocalPreview, true);
  assert.equal(backup.canDelete, false);
  const localPreview = await fetch(base + '/api/gallery/preview?id=' + backup.id, { headers });
  assert.equal(localPreview.status, 200);
  assert.equal(localPreview.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await localPreview.arrayBuffer()), png);
  const preview = await fetch(base + '/api/gallery/preview?id=' + image.id, { headers, redirect: 'manual' });
  assert.equal(preview.status, 302);
  assert.equal(new URL(preview.headers.get('location')).pathname, '/gallery-test/nested/gallery/sample.png');
  const remove = () => fetch(base + '/api/gallery', { method: 'DELETE', headers, body: JSON.stringify({ id: image.id }) });
  etag = '"replacement"';
  assert.equal((await remove()).status, 409);
  assert.equal(requests.some(request => request.method === 'DELETE'), false);
  etag = '"fixture-etag"';
  assert.equal((await remove()).status, 200);
  assert.deepEqual(requests.at(-1), { method: 'DELETE', path: '/gallery-test/nested/gallery/sample.png', match: etag });
});


test('upload history merges legacy data once, retains all file types, and pages through filtered results', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'piclist-history-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const historyFile = join(dataDir, 'fnos-upload-history.json');
  const galleryFile = join(dataDir, 'fnos-gallery.json');
  const { createUploadHistory } = await import('../piclist/app/panel/gallery.mjs');
  const history = Array.from({ length: 205 }, (_, i) => ({
    url: `https://example.test/path/${i}.${i % 2 ? 'png' : 'txt'}`,
    at: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
    provider: i === 3 ? undefined : i % 2 ? 'github' : 'local'
  }));
  const old = { id: 'older-gallery-id', url: 'https://legacy.test/older.png', at: '2025-01-01', provider: 'github' };
  const gallery = [
    old, { ...old, url: 'https://legacy.test/moved.png' },
    { ...history[1], id: 'migrated-gallery-id', name: 'Unique Title.png' },
    { ...history[1], id: 'duplicate-url-id' },
    { ...history[1], id: 'other-provider-id', provider: 'local' },
    { ...history[3], id: 'providerless-history-match', provider: 'github' },
    { ...old, id: 'joined-gallery-id', url: 'https://legacy.test/alias.png' },
    { ...old, id: 'joined-gallery-id', url: 'https://legacy.test/moved.png' }
  ];
  const historyText = JSON.stringify(history), galleryText = JSON.stringify(gallery);
  await writeFile(historyFile, historyText);
  await writeFile(galleryFile, galleryText);

  const service = createUploadHistory({ dataDir });
  const maximum = await service.list({ limit: 100000 });
  assert.equal(maximum.total, 207);
  assert.ok(maximum.items.length > 0 && maximum.items.length <= 100);
  assert.ok(maximum.nextCursor);
  const options = { search: 'EXAMPLE.TEST/PATH', provider: 'github', limit: 13 };
  const first = await service.list(options);
  assert.equal(first.total, 102);
  assert.equal(first.items.length, 13);
  assert.ok(first.items.every(item => item.provider === 'github'));
  assert.equal((await service.list({ search: 'unique TITLE' })).items[0].id, 'migrated-gallery-id');
  assert.equal((await service.list({ search: 'legacy.test' })).items[0].id, old.id);

  const restarted = createUploadHistory({ dataDir });
  assert.deepEqual(await restarted.list(options), first);
  const more = Array.from({ length: 205 }, (_, i) => ({ url: `https://new.test/${i}.zip` }));
  await Promise.all([restarted.record(more), service.record([{ url: 'https://example.test/path/new.png', provider: 'github' }])]);
  const ids = new Set(first.items.map(item => item.id));
  let cursor = first.nextCursor;
  while (cursor) {
    const page = await restarted.list({ ...options, cursor });
    for (const item of page.items) {
      assert.ok(!ids.has(item.id));
      ids.add(item.id);
    }
    cursor = page.nextCursor;
  }
  assert.equal(ids.size, 102);
  assert.equal((await createUploadHistory({ dataDir }).list()).total, 413);
  assert.equal(await readFile(historyFile, 'utf8'), historyText);
  assert.equal(await readFile(galleryFile, 'utf8'), galleryText);
});

test('invalid migration source leaves both originals intact and can be retried', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'piclist-history-retry-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const { createUploadHistory } = await import('../piclist/app/panel/gallery.mjs');
  const original = '[{"url":"https://example.test/file.txt","at":"2026-11-10"}]';
  const invalid = '[{"url":15}]';
  const historyFile = join(dataDir, 'fnos-upload-history.json');
  const galleryFile = join(dataDir, 'fnos-gallery.json');
  await writeFile(historyFile, original);
  await writeFile(galleryFile, invalid);
  const service = createUploadHistory({ dataDir });
  await assert.rejects(service.list());
  await assert.rejects(readFile(join(dataDir, 'fnos-upload-history-v2.json')), { code: 'ENOENT' });
  assert.equal(await readFile(historyFile, 'utf8'), original);
  assert.equal(await readFile(galleryFile, 'utf8'), invalid);
  await writeFile(galleryFile, '[]');
  assert.equal((await service.list()).total, 1);
});

test('migration keeps distinct remote versions and their gallery IDs, cache and deletion state', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'piclist-history-versions-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const { createUploadHistory } = await import('../piclist/app/panel/gallery.mjs');
  const base = { url: 'https://example.test/file.png', at: '2026-11-10', provider: 'aws-s3-plist' };
  const s3 = { provider: base.provider, profileId: 'profile', target: { bucketName: 'images' }, key: 'file.png' };
  const github = { provider: 'github', profileId: 'github-profile', target: { repo: 'owner/images' }, key: 'file.png' };
  const gallery = [
    { ...base, id: 's3-old', remote: { ...s3, versionId: 'old', etag: '"old"' }, deletedAt: base.at },
    { ...base, id: 's3-current', remote: { ...s3, versionId: 'current' } },
    { ...base, id: 's3-duplicate', remote: { ...s3, versionId: 'current', etag: '"current"' }, cache: ['local', 'file.png'] },
    { ...base, id: 's3-etag-conflict', remote: { ...s3, versionId: 'current', etag: '"conflicting"' } },
    { ...base, id: 'github-old', provider: 'github', remote: { ...github, sha: 'a'.repeat(40) } },
    { ...base, id: 'github-current', provider: 'github', remote: { ...github, sha: 'b'.repeat(40) } }
  ];
  await writeFile(join(dataDir, 'fnos-gallery.json'), JSON.stringify(gallery));
  await writeFile(join(dataDir, 'fnos-upload-history.json'), JSON.stringify([base]));
  const removed = [];
  const cloud = { remove: async remote => { removed.push(remote); } };
  const service = createUploadHistory({ dataDir, cloud });
  const page = await service.list();
  assert.deepEqual(page.items.map(item => item.id), ['s3-old', 's3-current', 's3-etag-conflict', 'github-old', 'github-current']);
  assert.equal(page.items[0].canDelete, false);
  assert.equal(page.items[1].hasLocalPreview, true);
  await service.remove('s3-old');
  await service.remove('s3-current');
  await service.remove('github-current');
  assert.deepEqual(removed, [gallery[2].remote, gallery[5].remote]);
  const restarted = await createUploadHistory({ dataDir }).list();
  assert.deepEqual(restarted.items.filter(item => item.deletedAt).map(item => item.id),
    ['s3-old', 's3-current', 'github-current']);
});

test('conflicting remote versions under one legacy ID stop migration without publishing ambiguous records', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'piclist-history-id-conflict-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const { createUploadHistory } = await import('../piclist/app/panel/gallery.mjs');
  const remote = { provider: 'github', profileId: 'profile', target: { repo: 'owner/images' }, key: 'file.png' };
  const entry = { id: 'same-id', url: 'https://example.test/file.png', at: '2026-11-10', provider: 'github' };
  const original = JSON.stringify(['a', 'b'].map(letter => ({ ...entry, remote: { ...remote, sha: letter.repeat(40) } })));
  const file = join(dataDir, 'fnos-gallery.json');
  await writeFile(file, original);
  await assert.rejects(createUploadHistory({ dataDir }).list(), /conflicting/i);
  await assert.rejects(readFile(join(dataDir, 'fnos-upload-history-v2.json')), { code: 'ENOENT' });
  assert.equal(await readFile(file, 'utf8'), original);
});

test('record validates each entry and normalizes blank names without poisoning existing history', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'piclist-history-validation-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const { createUploadHistory } = await import('../piclist/app/panel/gallery.mjs');
  await writeFile(join(dataDir, 'fnos-upload-history.json'),
    JSON.stringify([{ url: 'https://example.test/legacy/%20', at: '2026-11-10' }]));
  const service = createUploadHistory({ dataDir });
  await service.record([
    { url: 'https://example.test/wrong-time.txt', at: 'tomorrow' },
    { url: 'https://example.test/wrong-provider.txt', provider: [] },
    { url: 'https://example.test/wrong-remote.txt', remote: { provider: 'github' } },
    { url: 'https://example.test/%20%09' },
    { url: 'https://example.test/readable.txt', name: '  ' }
  ]);
  const restarted = createUploadHistory({ dataDir });
  assert.deepEqual((await restarted.list()).items.map(item => item.name), ['上传文件', 'readable.txt', '上传文件']);
  await restarted.record([{ url: 'https://example.test/next.txt' }]);
  assert.equal((await service.list()).total, 4);
});

test('record preserves a decoded whitespace-only cache directory across restart', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'piclist-history-whitespace-cache-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const { createUploadHistory } = await import('../piclist/app/panel/gallery.mjs');
  const hash = 'a'.repeat(64);
  await createUploadHistory({ dataDir }).record([{
    url: 'https://example.test/file.png',
    cache: 'http://localhost:36699/local/' + hash + '/%20%20/file.png'
  }]);
  const { items } = await createUploadHistory({ dataDir }).list();
  assert.equal(items.length, 1);
  assert.equal(items[0].hasLocalPreview, true);
  const [stored] = JSON.parse(await readFile(join(dataDir, 'fnos-upload-history-v2.json'), 'utf8'));
  assert.deepEqual(stored.cache, ['local', hash, '  ', 'file.png']);
});

test('migration preserves a whitespace-only cache directory and its stable gallery ID', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'piclist-history-whitespace-migration-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const { createUploadHistory } = await import('../piclist/app/panel/gallery.mjs');
  const cache = ['local', 'b'.repeat(64), '  ', 'file.png'];
  const legacy = JSON.stringify([{ id: 'gallery-cache-id', url: 'https://example.test/file.png', at: '2026-11-10', cache }]);
  const legacyFile = join(dataDir, 'fnos-gallery.json');
  await writeFile(legacyFile, legacy);
  const migrated = await createUploadHistory({ dataDir }).list();
  assert.equal(migrated.items[0].id, 'gallery-cache-id');
  assert.equal(migrated.items[0].hasLocalPreview, true);
  assert.deepEqual(await createUploadHistory({ dataDir }).list(), migrated);
  const [stored] = JSON.parse(await readFile(join(dataDir, 'fnos-upload-history-v2.json'), 'utf8'));
  assert.deepEqual(stored.cache, cache);
  assert.equal(await readFile(legacyFile, 'utf8'), legacy);
});
