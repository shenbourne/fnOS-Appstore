import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  assert.deepEqual((await (await fetch(base + '/api/history', { headers })).json()).items, history);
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
