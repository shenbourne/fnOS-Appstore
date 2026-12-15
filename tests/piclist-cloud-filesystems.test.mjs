import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { posix } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import test from 'node:test';
import { createWebdavAdapter } from '../piclist/app/panel/cloud-webdav.mjs';
import { createSftpAdapter, SftpCandidateWindow } from '../piclist/app/panel/cloud-sftp.mjs';

const stamp = 'Wed, 16 Dec 2020 12:00:00 GMT';
const rootUrlPath = '/dav/root';
const multi = (...responses) => `<?xml version="1.0"?>
  <D:multistatus xmlns:D="DAV:" xmlns:other="urn:test">${responses.join('')}</D:multistatus>`;
const davEntry = (href, folder = false, content = '', etag = '"version"') => `
  <D:response><D:href>${href}</D:href>
    <D:propstat><D:prop><other:unavailable/></D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>
    <D:propstat><D:prop><D:resourcetype>${folder ? '<D:collection/>' : ''}</D:resourcetype>
    <D:getcontentlength>${Buffer.byteLength(content)}</D:getcontentlength>
    <D:getlastmodified>${stamp}</D:getlastmodified><D:getetag>${etag}</D:getetag></D:prop>
    <D:status>HTTP/1.1 200 OK</D:status></D:propstat>
  </D:response>`;

async function davDouble(t) {
  const calls = [];
  const files = new Map([
    [rootUrlPath, { folder: true }],
    [rootUrlPath + '/folder', { folder: true }],
    [rootUrlPath + '/a%20%23%25%E4%B8%AD.txt', { data: 'abc' }],
    [rootUrlPath + '/rock%20&amp;%20roll.txt', { data: 'r' }],
    [rootUrlPath + '/folder/existing', { data: 'existing' }]
  ]);
  const state = {};
  const server = createServer(async (req, res) => {
    const path = req.url.replace(/\/$/, '');
    calls.push({ method: req.method, url: req.url, headers: req.headers });
    if (state.status) return res.writeHead(state.status).end('sensitive error response');
    if (state.redirect && req.url !== '/outside') return res.writeHead(307, { Location: '/outside' }).end();
    if (state.authorize && !state.authorize(req.headers.authorization)) {
      return res.writeHead(401, {
        'WWW-Authenticate': 'Digest realm="loopback", nonce="test-nonce", qop="auth"'
      }).end('digest challenge');
    }
    const entry = files.get(path);
    if (req.method === 'PROPFIND') {
      if (!entry) return res.writeHead(404).end();
      const selected = req.headers.depth === '1'
        ? [...files].filter(([child]) => child === path || posix.dirname(child) === path)
        : [[path, entry]];
      const responses = selected.map(([key, value]) => {
        const href = key + (value.folder ? '/' : '');
        return davEntry(value.folder ? href : `http://${req.headers.host}${href}`, value.folder, value.data, value.etag);
      });
      if (state.extra && req.headers.depth === '1') responses.push(state.extra);
      const xml = state.large ? ' '.repeat(4 * 1024 * 1024 + 1) : multi(...responses);
      return res.writeHead(207, { 'Content-Type': 'application/xml' }).end(xml);
    }
    if (req.method === 'MKCOL') {
      if (entry) return res.writeHead(405).end();
      files.set(path, { folder: true });
      return res.writeHead(201).end();
    }
    if (req.method === 'PUT') {
      if (entry) return res.writeHead(412).end();
      files.set(path, { data: (await buffer(req)).toString() });
      return res.writeHead(201).end();
    }
    if (!entry) return res.writeHead(404).end();
    if (['DELETE', 'MOVE'].includes(req.method) && req.headers['if-match'] !== (entry.etag ?? '"version"')) {
      return res.writeHead(412).end();
    }
    if (req.method === 'GET') {
      const headers = state.noLength ? {} : { 'Content-Length': Buffer.byteLength(entry.data) };
      res.writeHead(200, { ...headers, 'Content-Type': 'text/plain' });
      if (state.stall) {
        res.write(entry.data[0]);
        res.once('close', state.stall);
        return;
      }
      return res.end(entry.data);
    }
    if (req.method === 'MOVE') {
      const to = new URL(req.headers.destination).pathname.replace(/\/$/, '');
      if (files.has(to)) return res.writeHead(412).end();
      for (const [key, value] of [...files]) {
        if (key === path || key.startsWith(path + '/')) {
          files.delete(key);
          files.set(to + key.slice(path.length), value);
        }
      }
      return res.writeHead(201).end();
    }
    if (req.method === 'DELETE') {
      if (state.partial) return res.writeHead(207).end(multi(
        `<D:response><D:href>${path}/existing</D:href><D:status>HTTP/1.1 403 Forbidden</D:status></D:response>`
      ));
      for (const key of files.keys()) if (key === path || key.startsWith(path + '/')) files.delete(key);
      return res.writeHead(204).end();
    }
    res.writeHead(405).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const profile = {
    id: 'dav', revision: '1', provider: 'webdavplist', publicUrl: 'https://example.test/dav',
    values: { host: `http://127.0.0.1:${server.address().port}/dav/`, baseDir: '/root/', username: 'loopback', password: 'dummy' }
  };
  const adapter = createWebdavAdapter();
  return { adapter, profile, calls, files, state, call: (method, args) => adapter[method]({ profile, ...args }) };
}

const coreRequired = { skip: !process.env.PICLIST_TEST_CORE && 'requires isolated PicList Core' };
if (process.env.PICLIST_TEST_CORE) process.env.PICLIST_CORE_MODULE = process.env.PICLIST_TEST_CORE;

test('WebDAV lists immediate children using depth 1 and preserves encoded names and slashes', coreRequired, async t => {
  const { call, calls } = await davDouble(t);
  const first = await call('list', { limit: 1 });
  assert.equal(first.items[0].path, 'a #%中.txt');
  assert.equal(first.items[0].url, 'https://example.test/dav/root/a%20%23%25%E4%B8%AD.txt');
  assert.equal(first.items[0].size, 3);
  const second = await call('list', { limit: 1, cursor: first.nextCursor });
  assert.equal(second.items[0].kind, 'folder');
  const third = await call('list', { limit: 1, cursor: second.nextCursor });
  assert.equal(third.items[0].path, 'rock & roll.txt');
  assert.equal(third.nextCursor, null);
  assert.ok(calls.some(call => call.method === 'PROPFIND' && call.url === '/dav/root/' && call.headers.depth === '1'));
  assert.ok(calls.every(call => ['0', '1'].includes(call.headers.depth)));
  const child = await call('list', { prefix: 'folder' });
  assert.deepEqual(child.items.map(item => item.path), ['folder/existing']);
  assert.equal(third.items[0].url, 'https://example.test/dav/root/rock%20%26%20roll.txt');
});

test('WebDAV enforces conditional streaming writes, identities and recursive operations', coreRequired, async t => {
  const { adapter, call, files, calls, state } = await davDouble(t);
  assert.equal(adapter.capabilities().recursiveDelete, true);
  const folder = await call('createFolder', { target: 'new' });
  assert.equal(folder.path, 'new');
  await assert.rejects(call('createFolder', { target: 'new' }), { status: 409 });
  const item = await call('upload', { name: 'upload.txt', size: 3, stream: Readable.from(['abc']) });
  await assert.rejects(call('upload', { name: 'upload.txt', size: 1, stream: Readable.from(['z']) }), { status: 409 });
  await assert.rejects(call('move', { item, target: 'folder/existing' }), { status: 409 });
  assert.equal(files.get('/dav/root/folder/existing').data, 'existing');
  const renamed = await call('rename', { item, target: 'new name' });
  const moved = await call('move', { item: renamed, target: 'folder/moved' });
  assert.equal((await buffer((await call('download', { item: moved })).stream)).toString(), 'abc');
  assert.deepEqual(await call('preview', { item: moved }), { stream: null, url: moved.url });
  assert.ok(calls.filter(call => call.method === 'MOVE').every(call => call.headers.overwrite === 'F'));
  assert.ok(calls.filter(call => call.method === 'MKCOL').every(call => call.headers['if-none-match'] === '*'));
  assert.ok(calls.filter(call => call.method === 'PUT').every(call => call.headers['if-none-match'] === '*'));
  await assert.rejects(call('remove', { item: { ...moved, id: 'invalid' } }), { status: 400 });
  files.set('/dav/root/folder/moved', { data: 'new', etag: '"changed"' });
  await assert.rejects(call('remove', { item: moved }), { status: 409 });
  const currentFolder = (await call('list', {})).items.find(entry => entry.path === 'folder');
  state.partial = true;
  await assert.rejects(call('remove', { item: currentFolder }), { status: 403 });
  state.partial = false;
  assert.deepEqual(await call('remove', { item: currentFolder }), { ok: true });
  assert.ok(!files.has('/dav/root/folder/existing'));
  assert.equal(calls.findLast(call => call.method === 'DELETE').headers.depth, 'infinity');
});

test('WebDAV bounds responses, rejects unsafe hrefs and maps remote failures', coreRequired, async t => {
  const { call, calls, state } = await davDouble(t);
  for (const prefix of ['/outside', '../outside', 'C:/outside', 'a\\b', '%2Foutside', '%252e%252e']) {
    await assert.rejects(call('list', { prefix }), { status: 400 });
  }
  assert.equal(calls.length, 0);
  for (const href of ['/dav/root/encoded%2Fslash', '/dav/root/%2e%2e', '/outside', 'http://example.test/dav/root/elsewhere', '//example.test/dav/root/elsewhere']) {
    state.extra = davEntry(href);
    await assert.rejects(call('list', {}), { status: 502 });
  }
  delete state.extra;
  state.large = true;
  await assert.rejects(call('list', {}), { status: 413 });
  delete state.large;
  for (const status of [401, 403, 404, 429]) {
    state.status = status;
    await assert.rejects(call('list', {}), error => error.status === status && !error.message.includes('sensitive'));
  }
  delete state.status;
  assert.ok(calls.every(call => call.url.startsWith('/dav/root')));
});

test('WebDAV blocks redirects before sending and preserves missing versus zero Content-Length', coreRequired, async t => {
  const { call, files, calls, state } = await davDouble(t);
  state.redirect = true;
  await assert.rejects(call('list', {}), error => error.status === 502 && /307/.test(error.message) && !error.message.includes('/outside'));
  assert.equal(calls.length, 1);
  state.redirect = false;
  files.set('/dav/root/empty', { data: '' });
  const item = (await call('list', {})).items.find(item => item.path === 'empty');
  state.noLength = true;
  let result = await call('download', { item });
  assert.equal(result.length, null);
  await buffer(result.stream);
  state.noLength = false;
  result = await call('download', { item });
  assert.equal(result.length, 0);
  await buffer(result.stream);
});

test('WebDAV rejects modifications without a strong resource validator', coreRequired, async t => {
  const { call, files, calls } = await davDouble(t);
  for (const etag of ['', 'W/"weak"']) {
    files.set('/dav/root/unversioned', { data: 'a', etag });
    const item = (await call('list', {})).items.find(item => item.path === 'unversioned');
    await assert.rejects(call('remove', { item }), { status: 409 });
    await assert.rejects(call('rename', { item, target: 'renamed' }), { status: 409 });
  }
  assert.ok(!calls.some(call => ['DELETE', 'MOVE'].includes(call.method)));
});

test('WebDAV primes digest before sending a one-shot upload stream and aborts open downloads', coreRequired, async t => {
  const { call, calls, profile, state } = await davDouble(t);
  profile.values.authType = 'digest';
  state.authorize = authorization => authorization?.startsWith('Digest ');
  const item = await call('upload', { name: 'digest.txt', size: 3, stream: Readable.from(['abc']) });
  assert.equal(calls.filter(call => call.method === 'PUT').length, 1);
  const controller = new AbortController();
  const closed = new Promise(resolve => { state.stall = resolve; });
  const download = await call('download', { item, signal: controller.signal });
  const outcome = assert.rejects(buffer(download.stream), { name: 'AbortError' });
  controller.abort();
  await Promise.all([outcome, closed]);
});

const hostKey = Buffer.from('fixture host key');
const fingerprint = 'SHA256:' + createHash('sha256').update(hostKey).digest('base64').slice(0, -1);

function sftpDouble(options = {}) {
  const files = new Map([
    ['/', { kind: 'folder' }],
    ['/storage', { kind: 'folder' }],
    ['/storage/root', { kind: 'folder' }],
    ['/storage/root/folder', { kind: 'folder' }],
    ['/storage/root/a #中.txt', { kind: 'file', data: 'abc' }],
    ['/storage/root/escape', { kind: 'link' }],
    ['/storage/root/folder/old', { kind: 'file', data: 'old' }]
  ]);
  const calls = [];
  const connections = [];
  const fail = code => Object.assign(new Error('sensitive SSH response'), { code });
  const eof = () => Object.assign(new Error('End of file'), { code: 1 });
  const attrs = entry => ({
    isFile: () => entry.kind === 'file', isDirectory: () => entry.kind === 'folder', isSymbolicLink: () => entry.kind === 'link',
    size: Buffer.byteLength(entry.data ?? ''), mtime: entry.mtime ?? 1608120000, mode: entry.kind === 'folder' ? 0o40755 : 0o100644
  });
  const entryAt = path => {
    if (!files.has(path)) throw fail(2);
    return files.get(path);
  };
  const methods = {
    lstat: path => attrs(entryAt(path)),
    realpath: path => options.realpath?.(path) ?? (entryAt(path).kind === 'link' ? '/outside' : path),
    open: (path, flags) => {
      if (flags === 'wx') {
        if (files.has(path)) throw fail(4);
        files.set(path, { kind: 'file', data: '' });
      }
      return { path, entry: entryAt(path) };
    },
    fstat: handle => attrs(handle.entry),
    write: (handle, chunk, offset, length) => { handle.entry.data += chunk.subarray(offset, offset + length).toString(); },
    opendir: path => {
      assert.equal(entryAt(path).kind, 'folder');
      return { path, offset: 0 };
    },
    readdir: handle => {
      if (options.readdirError) throw options.readdirError(handle);
      if (!handle.entries) {
        const source = options.directoryEntries ?? [...files]
          .filter(([path]) => path !== handle.path && posix.dirname(path) === handle.path)
          .map(([path, entry]) => ({ filename: posix.basename(path), attrs: attrs(entry) }));
        handle.entries = source.map(entry => {
          if (typeof entry !== 'string') return entry.kind ? { filename: entry.filename, attrs: attrs(entry) } : entry;
          const path = posix.join(handle.path, entry);
          return { filename: entry, attrs: files.has(path) ? attrs(entryAt(path)) : attrs({ kind: 'file', data: '' }) };
        });
      }
      const batchSize = options.directoryBatchSize ?? handle.entries.length;
      const batch = handle.entries.slice(handle.offset, handle.offset + batchSize);
      handle.offset += batch.length;
      if (!batch.length) throw eof();
      return batch;
    },
    close: () => {},
    mkdir: path => {
      if (files.has(path)) throw fail(4);
      files.set(path, { kind: 'folder' });
    },
    unlink: path => { entryAt(path); files.delete(path); },
    rmdir: path => {
      if ([...files.keys()].some(key => key.startsWith(path + '/'))) throw fail(4);
      files.delete(path);
    },
    rename: (source, target) => {
      entryAt(source);
      options.beforeRename?.(source, target, files);
      if (files.has(target)) throw fail(4);
      for (const [key, value] of [...files]) {
        if (key === source || key.startsWith(source + '/')) {
          files.delete(key);
          files.set(target + key.slice(source.length), value);
        }
      }
    }
  };
  const sftp = Object.fromEntries(Object.entries(methods).map(([name, method]) => [name, (...args) => {
    const callback = args.pop();
    calls.push([name, ...args]);
    if (options.hang?.(name)) return;
    queueMicrotask(() => {
      let value;
      try { value = method(...args); }
      catch (error) { callback(error); return; }
      callback(null, value);
    });
  }]));
  sftp.ext_openssh_rename = () => assert.fail('overwrite extension was used');
  sftp.createReadStream = (path, { handle }) => options.stall ? new PassThrough() : Readable.from([handle.entry.data]);
  const adapter = createSftpAdapter({ timeoutMs: options.timeoutMs, createSSH: () => {
    const ssh = {
      disposals: 0,
      async connect(config) {
        this.config = config;
        if (!config.hostVerifier?.(options.hostKey ?? hostKey)) throw new Error('host verification failed');
        return options.connect?.();
      },
      async requestSFTP() { return sftp; },
      dispose() { this.disposals++; }
    };
    connections.push(ssh);
    return ssh;
  } });
  const profile = {
    id: 'sftp', revision: '1', provider: 'sftpplist', publicUrl: 'https://example.test',
    values: { host: 'loopback.invalid', username: 'test-user', password: 'dummy', baseDir: '/storage//root/', webPath: 'assets/', hostFingerprint: fingerprint }
  };
  return { adapter, call: (method, args) => adapter[method]({ profile, ...args }), profile, options, files, calls, connections };
}

test('SFTP requires a trusted host key before authenticating or opening the subsystem', async () => {
  const missing = sftpDouble();
  delete missing.profile.values.hostFingerprint;
  await assert.rejects(missing.call('list', {}), error => error.status === 400 && /指纹/.test(error.message));
  assert.equal(missing.connections.length, 0);
  const mismatched = sftpDouble({ hostKey: Buffer.from('different fixture host key') });
  await assert.rejects(mismatched.call('list', {}), error => error.status === 403 && /指纹/.test(error.message));
  assert.equal(mismatched.connections[0].disposals, 1);
  assert.equal(mismatched.calls.length, 0);
});

test('SFTP standard rename preserves both sides of a concurrent conflict and cleans unpublished uploads', async () => {
  const { call, files } = sftpDouble({
    beforeRename(_source, target, files) { files.set(target, { kind: 'file', data: 'concurrent' }); }
  });
  const item = (await call('list', {})).items[0];
  await assert.rejects(call('rename', { item, target: 'occupied' }), { status: 409 });
  assert.equal(files.get('/storage/root/occupied').data, 'concurrent');
  assert.equal(files.get('/storage/root/' + item.path).data, 'abc');
  await assert.rejects(call('upload', { name: 'new', stream: Readable.from(['new']), size: 3 }), { status: 409 });
  assert.equal(files.get('/storage/root/new').data, 'concurrent');
  assert.ok(![...files.keys()].some(path => path.includes('.piclist-cloud-upload-')));
});

test('SFTP rejects canonical paths outside the anchor and stops a stalled directory request', async () => {
  const shifted = sftpDouble({ realpath: path => path.endsWith('/root') ? '/storage/another' : path });
  await assert.rejects(shifted.call('list', {}), { status: 400 });
  assert.ok(!shifted.calls.some(([method]) => method === 'opendir'));
  const stalled = sftpDouble({ hang: method => method === 'readdir', timeoutMs: 200 });
  const keepAlive = setTimeout(() => {}, 500);
  try { await assert.rejects(stalled.call('list', {}), { status: 504 }); }
  finally { clearTimeout(keepAlive); }
  assert.ok(stalled.calls.some(([method]) => method === 'readdir'));
  assert.equal(stalled.connections[0].disposals, 1);
  const controller = new AbortController();
  const canceled = sftpDouble({ hang: method => {
    if (method === 'readdir') { queueMicrotask(() => controller.abort()); return true; }
    return false;
  } });
  await assert.rejects(canceled.call('list', { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(canceled.connections[0].disposals, 1);
});

test('SFTP treats directory status 1 as EOF and propagates other readdir errors', async () => {
  const listed = sftpDouble();
  listed.files.set('/storage/root/empty', { kind: 'folder' });
  const root = await listed.call('list', {});
  assert.ok(root.items.some(entry => entry.path === 'empty'));
  assert.ok(listed.calls.filter(([method]) => method === 'readdir').length >= 2);
  const empty = await listed.call('list', { prefix: 'empty' });
  assert.deepEqual(empty.items, []);
  assert.equal(empty.nextCursor, null);
  const emptyItem = (await listed.call('list', {})).items.find(entry => entry.path === 'empty');
  assert.deepEqual(await listed.call('remove', { item: emptyItem }), { ok: true });
  assert.ok(!listed.files.has('/storage/root/empty'));
  const failingWalk = sftpDouble();
  const folder = (await failingWalk.call('list', {})).items.find(entry => entry.path === 'folder');
  failingWalk.options.readdirError = () => Object.assign(new Error('directory unavailable'), { code: 13 });
  await assert.rejects(failingWalk.call('remove', { item: folder }), { status: 502 });
  assert.ok(failingWalk.files.has('/storage/root/folder/old'));
  const failing = sftpDouble({
    readdirError: () => Object.assign(new Error('directory unavailable'), { code: 13 })
  });
  await assert.rejects(failing.call('list', {}), { status: 502 });
});

test('SFTP candidate window stays bounded and sorted across 50,000 duplicate names', () => {
  const limit = 100;
  const window = new SftpCandidateWindow(limit);
  const names = Array.from({ length: 50_000 }, (_, index) =>
    String(50_000 - index).padStart(6, '0') + '.txt');
  for (const name of [...names, names[0], names.at(-1)]) window.add(name);
  assert.equal(window.peakSize, limit + 1);
  assert.ok(window.size <= limit + 1);
  assert.equal(new Set(window.toArray()).size, window.size);
  assert.deepEqual(window.toArray().slice(0, 3), ['000001.txt', '000002.txt', '000003.txt']);

  const afterCursor = new SftpCandidateWindow(1, '000005.txt');
  for (const name of ['000005.txt', '000007.txt', '000004.txt', '000006.txt']) afterCursor.add(name);
  assert.equal(afterCursor.peakSize, 2);
  assert.deepEqual(afterCursor.toArray(), ['000006.txt', '000007.txt']);
});

test('SFTP pages a 10,000-entry multi-batch directory with bounded per-request work', async () => {
  const valid = Array.from({ length: 10_000 }, (_, index) =>
    String(index + 1).padStart(6, '0') + '.txt');
  const entries = [
    { filename: '.', kind: 'folder' },
    { filename: '..', kind: 'folder' },
    { filename: '000000.link', kind: 'link' },
    { filename: '000000.socket', kind: 'socket' },
    ...[...valid].reverse(),
    valid[0],
    valid.at(-1)
  ];
  const fixture = sftpDouble({ directoryBatchSize: 197, directoryEntries: entries });
  for (const name of valid) fixture.files.set('/storage/root/' + name, { kind: 'file', data: '' });

  const first = await fixture.call('list', { limit: 100 });
  assert.deepEqual(first.items.map(item => item.path), valid.slice(0, 100));
  assert.ok(first.nextCursor);
  assert.equal(fixture.calls.filter(([method, path]) =>
    method === 'lstat' && path.startsWith('/storage/root/')).length, 100);
  assert.ok(fixture.calls.filter(([method]) => method === 'readdir').length > 1);

  const second = await fixture.call('list', { limit: 100, cursor: first.nextCursor });
  assert.deepEqual(second.items.map(item => item.path), valid.slice(100, 200));
  assert.ok(second.nextCursor);

  const oneFirst = await fixture.call('list', { limit: 1 });
  assert.deepEqual(oneFirst.items.map(item => item.path), valid.slice(0, 1));
  assert.ok(oneFirst.nextCursor);
  const oneSecond = await fixture.call('list', { limit: 1, cursor: oneFirst.nextCursor });
  assert.deepEqual(oneSecond.items.map(item => item.path), valid.slice(1, 2));
  assert.ok(oneSecond.nextCursor);

  const pages = [first, second];
  let cursor = second.nextCursor;
  while (cursor) {
    const page = await fixture.call('list', { limit: 100, cursor });
    pages.push(page);
    cursor = page.nextCursor;
  }
  assert.equal(pages.length, valid.length / 100);
  assert.ok(pages.every(page => page.items.length === 100));
  assert.equal(pages.at(-1).nextCursor, null);
  assert.deepEqual(pages.flatMap(page => page.items.map(item => item.path)), valid);
});

test('SFTP speaks POSIX paths, filters symlinks, and rejects invalid operations before touching files', async () => {
  const { call, connections, calls, files } = sftpDouble();
  const first = await call('list', { limit: 1 });
  assert.equal(first.items[0].path, 'a #中.txt');
  assert.equal(first.items[0].url, 'https://example.test/assets/a%20%23%E4%B8%AD.txt');
  assert.ok(calls.some(([method, path]) => method === 'opendir' && path === '/storage/root'));
  const second = await call('list', { limit: 1, cursor: first.nextCursor });
  assert.deepEqual(second.items.map(entry => entry.path), ['folder']);
  assert.equal(second.nextCursor, null);
  for (const prefix of ['/absolute', 'a/../folder', '../walk', 'C:/outside', '\\\\remote\\path']) {
    await assert.rejects(call('list', { prefix }), { status: 400 });
  }
  await assert.rejects(call('list', { prefix: 'escape/child' }), { status: 400 });
  assert.ok(calls.every(([, path]) => path !== '/storage/root/escape/child'));
  files.set('/storage', { kind: 'link' });
  await assert.rejects(call('list', {}), { status: 400 });
  assert.ok(connections.every(ssh => ssh.disposals === 1));
});

test('SFTP streams, refuses overwrite, verifies identities, and uses standard rename and recursive deletion', async () => {
  const { adapter, call, connections, files, calls } = sftpDouble();
  assert.equal(adapter.capabilities().recursiveDelete, true);
  const folder = await call('createFolder', { target: 'new' });
  assert.equal(folder.path, 'new');
  await assert.rejects(call('createFolder', { target: 'new' }), { status: 409 });
  const item = await call('upload', { name: 'upload.txt', size: 3, stream: Readable.from(['abc']) });
  await assert.rejects(call('upload', { name: 'upload.txt', size: 3, stream: Readable.from(['def']) }), { status: 409 });
  await assert.rejects(call('upload', { name: 'short', size: 3, stream: Readable.from(['x']) }), { status: 400 });
  assert.ok(![...files.keys()].some(path => path.includes('.piclist-cloud-upload-')));
  const opened = await call('download', { item });
  const active = connections.at(-1);
  assert.equal(active.disposals, 0);
  const closed = once(opened.stream, 'close');
  assert.equal((await buffer(opened.stream)).toString(), 'abc');
  await closed;
  assert.equal(active.disposals, 1);
  await assert.rejects(call('move', { item, target: 'folder/old' }), { status: 409 });
  const renamed = await call('rename', { item, target: 'renamed' });
  const moved = await call('move', { item: renamed, target: 'folder/moved' });
  assert.ok(calls.some(([method, from, to]) => method === 'rename' &&
    from === '/storage/root/renamed' && to === '/storage/root/folder/moved'));
  files.set('/storage/root/folder/moved', { kind: 'file', data: 'changed' });
  await assert.rejects(call('remove', { item: moved }), { status: 409 });
  const selected = (await call('list', {})).items.find(entry => entry.path === 'folder');
  files.set('/storage/root/folder/escape', { kind: 'link' });
  await assert.rejects(call('remove', { item: selected }), { status: 400 });
  assert.ok(files.has('/storage/root/folder/old'));
  files.delete('/storage/root/folder/escape');
  assert.deepEqual(await call('remove', { item: selected }), { ok: true });
  assert.ok(!files.has('/storage/root/folder/old'));
  assert.ok(connections.every(ssh => ssh.disposals === 1));
});

test('SFTP disconnects on authentication failure, hung connection, and aborted download', async () => {
  const failing = sftpDouble({ connect() { throw Object.assign(new Error('sensitive password'), { level: 'client-authentication' }); } });
  await assert.rejects(failing.call('list', {}), error => error.status === 401 && !error.message.includes('sensitive'));
  assert.equal(failing.connections[0].disposals, 1);
  const hung = sftpDouble({ connect: () => new Promise(() => {}) });
  const connecting = new AbortController();
  const tryList = assert.rejects(hung.call('list', { signal: connecting.signal }), { name: 'AbortError' });
  connecting.abort();
  await tryList;
  assert.equal(hung.connections[0].disposals, 1);
  const downloading = sftpDouble({ stall: true });
  const item = (await downloading.call('list', {})).items[0];
  const controller = new AbortController();
  const download = await downloading.call('download', { item, signal: controller.signal });
  const outcome = assert.rejects(buffer(download.stream), { name: 'AbortError' });
  controller.abort();
  await outcome;
  assert.equal(downloading.connections.at(-1).disposals, 1);
});
