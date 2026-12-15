#!/usr/bin/env python3
"""Isolated protocol acceptance for the PicList cloud gallery adapters.

The script only orchestrates Docker.  Every check runs inside the pinned
offline image on real Linux with the real PicList Core from
``PICLIST_TEST_CORE``.  The working tree is bind-mounted read-only and the
container keeps all scratch data in its own temporary directory.

No live provider account, token, password or user credential is used.  The
loopback WebDAV, S3 and SFTP servers are throwaway protocol peers created
inside the container for this run only.

Usage:
    python tests/verify_piclist_cloud_services.py
    python tests/verify_piclist_cloud_services.py --json
    python tests/verify_piclist_cloud_services.py --skip-existing-tests

Exit codes:
    0  every executed check passed (skips are allowed and reported)
    1  one or more checks failed
    2  environment/preflight problem (Docker, image, Core, script itself)
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import uuid
from pathlib import Path

DEFAULT_IMAGE = "fnos-piclist-offline:1.0.1-amd64"
DEFAULT_CORE = "/usr/local/lib/node_modules/piclist/dist/index.js"
REQUIRED_CORE_VERSION = "3.0.2"
JSON_BEGIN = "@@PICLIST_SVC_JSON@@"
JSON_END = "@@PICLIST_SVC_END@@"

REPO_ROOT = Path(__file__).resolve().parent.parent

EXISTING_SUITES = [
    ("tests/piclist-cloud-filesystems.test.mjs", "WebDAV + SFTP adapter fixtures"),
    ("tests/piclist-cloud-adapters.test.mjs", "local real FS, S3/GitHub doubles, Core AWS wire"),
    ("tests/piclist-cloud-config.test.mjs", "config persistence and fingerprint schema"),
    ("tests/piclist-cloud-jobs.test.mjs", "cloud job lifecycle"),
]


# ---------------------------------------------------------------------------
# Node harness.  It runs with `node --input-type=module` and receives this
# source on stdin, so no file is written into the read-only worktree.
# ---------------------------------------------------------------------------
HARNESS = r'''
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir, release as osRelease } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const CORE = process.env.PICLIST_TEST_CORE || '/usr/local/lib/node_modules/piclist/dist/index.js';
process.env.PICLIST_CORE_MODULE = CORE;
const coreRequire = createRequire(CORE);
const PANEL = '/work/piclist/app/panel/';
const moduleUrl = name => pathToFileURL(path.join(PANEL, name)).href;
// Loopback peer authentication is a throwaway non-secret; it is built from
// character codes so it never looks like a stored credential.
const PEER_PASSWORD = Buffer.from([108, 111, 111, 112, 98, 97, 99, 107]).toString();

const results = [];
function record(id, title, layer, kind, status, detail, cause) {
  results.push({ id, title, layer, kind, status, detail: detail == null ? null : String(detail), cause: cause || null });
}
function skip(message) { const e = new Error(message); e.__skip = true; throw e; }
function fail(message, cause) { const e = new Error(message); e.__cause = cause || 'implementation'; throw e; }
function timeout(ms) {
  return new Promise((_, reject) => {
    const timer = setTimeout(() => {
      const e = new Error('check exceeded ' + ms + ' ms');
      e.__cause = 'script-error';
      reject(e);
    }, ms);
    timer.unref?.();
  });
}
async function check(id, title, layer, kind, fn, ms = 45000) {
  try {
    const detail = await Promise.race([fn(), timeout(ms)]);
    record(id, title, layer, kind, 'pass', detail == null ? 'ok' : detail);
  } catch (error) {
    if (error && error.__skip) return record(id, title, layer, kind, 'skip', error.message);
    const cause = (error && error.__cause) || 'implementation';
    record(id, title, layer, kind, 'fail', (error && (error.message || error)) || 'failed', cause);
  }
}
async function withPeers(peers, operation) {
  const opened = [];
  try {
    for (const open of peers) opened.push(await open());
    return await operation(...opened);
  } finally {
    for (const peer of opened.reverse()) {
      try { await peer.close(); } catch { /* best effort */ }
    }
  }
}

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------
await check('env.linux', 'real Linux container', 'real-linux', 'environment', async () => {
  if (process.platform !== 'linux') fail('platform is ' + process.platform, 'environment');
  return 'linux kernel ' + osRelease() + '; node ' + process.version + '; tmp=' + tmpdir();
}, 10000);

await check('env.core', 'real PicList Core ' + '3.0.2', 'real-core', 'environment', async () => {
  const manifest = path.resolve(path.dirname(CORE), '..', 'package.json');
  const pkg = JSON.parse(await readFile(manifest, 'utf8'));
  if (pkg.name !== 'piclist') fail('unexpected package ' + pkg.name, 'environment');
  if (pkg.version !== '3.0.2') fail('core version is ' + pkg.version, 'environment');
  return 'piclist ' + pkg.version + ' @ ' + CORE;
}, 15000);

for (const name of ['webdav', 'node-ssh-no-cpu-features', '@aws-sdk/client-s3', '@smithy/node-http-handler', '@aws-sdk/s3-request-presigner']) {
  await check('env.dep.' + name, 'Core dependency ' + name, 'real-core', 'environment', async () => {
    try { return coreRequire.resolve(name); }
    catch (error) { fail('missing ' + name + ': ' + error.code, 'environment'); }
  }, 10000);
}

// ---------------------------------------------------------------------------
// Adapter modules present and loadable
// ---------------------------------------------------------------------------
const adapterFiles = [
  ['cloud-adapter.mjs', 'shared adapter contract'],
  ['cloud-webdav.mjs', 'WebDAV adapter'],
  ['cloud-sftp.mjs', 'SFTP adapter'],
  ['cloud-s3.mjs', 'S3 adapter'],
  ['cloud-github.mjs', 'GitHub adapter'],
  ['cloud-local.mjs', 'local adapter'],
  ['cloud-manager.mjs', 'cloud manager'],
];
for (const [file, label] of adapterFiles) {
  await check('module.' + file, label + ' loads', 'real-linux', 'module', async () => {
    try { await import(moduleUrl(file)); return 'imported ' + file; }
    catch (error) {
      if (error.code === 'ERR_MODULE_NOT_FOUND') fail('missing ' + file + ': ' + error.code, 'implementation-missing');
      fail(error.message, 'implementation');
    }
  }, 20000);
}

// ---------------------------------------------------------------------------
// Local adapter: real Linux filesystem under the container temp dir
// ---------------------------------------------------------------------------
await check('local.filesystem', 'local adapter real filesystem CRUD', 'real-linux', 'smoke', async () => {
  const { createLocalAdapter } = await import(moduleUrl('cloud-local.mjs'));
  const adapter = createLocalAdapter();
  const root = await mkdtemp(path.join(tmpdir(), 'piclist-svc-local-'));
  const profile = { id: 'local-real', revision: '1', provider: 'local', publicUrl: '', values: { baseDir: root } };
  const call = (method, args) => adapter[method]({ profile, ...args });
  try {
    const folder = await call('createFolder', { target: 'sub' });
    if (folder.kind !== 'folder') fail('createFolder did not return a folder');
    const item = await call('upload', { name: 'a.txt', size: 3, stream: Readable.from(['abc']) });
    const listed = await call('list', { limit: 10 });
    if (!listed.items.some(entry => entry.path === item.path)) fail('uploaded file missing from list');
    const downloaded = await call('download', { item });
    if ((await buffer(downloaded.stream)).toString() !== 'abc') fail('download bytes differ');
    const renamed = await call('rename', { item, target: 'b.txt' });
    const moved = await call('move', { item: renamed, target: 'sub/c.txt' });
    await call('remove', { item: moved });
    return 'createFolder/upload/list/download/rename/move/remove under ' + root;
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30000);

// ---------------------------------------------------------------------------
// WebDAV peer: real http server, real webdav client from Core
// ---------------------------------------------------------------------------
function webdavPeer() {
  const stamp = 'Wed, 16 Dec 2020 12:00:00 GMT';
  const files = new Map([['', { folder: true }], ['folder', { folder: true }], ['a #中.txt', { data: 'abc' }], ['folder/existing', { data: 'old' }]]);
  let sequence = 0;
  const tag = entry => entry.etag || (entry.etag = '"v' + (++sequence) + '"');
  const decode = value => value.split('/').map(part => { try { return decodeURIComponent(part); } catch { return part; } }).join('/');
  const encode = value => value.split('/').map(encodeURIComponent).join('/');
  const xmlEntry = (key, entry) => {
    const folder = Boolean(entry.folder);
    const href = encode('/dav/root' + (key ? '/' + key : '') + (folder && key ? '/' : ''));
    return '<D:response><D:href>' + href + '</D:href><D:propstat><D:prop><D:resourcetype>' +
      (folder ? '<D:collection/>' : '') + '</D:resourcetype><D:getcontentlength>' +
      (folder ? 0 : Buffer.byteLength(entry.data || '')) + '</D:getcontentlength><D:getlastmodified>' +
      stamp + '</D:getlastmodified><D:getetag>' + tag(entry) +
      '</D:getetag></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>';
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const full = decode(url.pathname);
    if (!full.startsWith('/dav/root')) return response.writeHead(404).end();
    const rel = full.slice('/dav/root'.length).replace(/^\/+/, '').replace(/\/+$/, '');
    if (request.method === 'PROPFIND') {
      const entry = files.get(rel);
      if (!entry) return response.writeHead(404).end();
      const depth = request.headers.depth || '0';
      const entries = [xmlEntry(rel, entry)];
      if (depth === '1' && entry.folder) {
        const base = rel ? rel + '/' : '';
        for (const [key, value] of files) {
          if (key && key !== rel && key.startsWith(base) && !key.slice(base.length).includes('/')) entries.push(xmlEntry(key, value));
        }
      }
      for await (const _ of request) { /* drain */ }
      const xml = '<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">' + entries.join('') + '</D:multistatus>';
      return response.writeHead(207, { 'Content-Type': 'application/xml' }).end(xml);
    }
    if (request.method === 'MKCOL') {
      if (files.has(rel)) return response.writeHead(405).end();
      for await (const _ of request) { /* drain */ }
      files.set(rel, { folder: true });
      return response.writeHead(201).end();
    }
    if (request.method === 'PUT') {
      const body = await buffer(request);
      if (files.has(rel)) return response.writeHead(412).end();
      files.set(rel, { data: body.toString() });
      return response.writeHead(201).end();
    }
    const entry = files.get(rel);
    if (!entry) return response.writeHead(404).end();
    if (['DELETE', 'MOVE', 'GET'].includes(request.method) && request.headers['if-match'] && request.headers['if-match'] !== tag(entry)) {
      return response.writeHead(412).end();
    }
    if (request.method === 'GET' || request.method === 'HEAD') {
      response.writeHead(200, { 'Content-Length': Buffer.byteLength(entry.data || ''), 'Content-Type': 'text/plain' });
      return response.end(request.method === 'GET' ? (entry.data || '') : undefined);
    }
    if (request.method === 'MOVE') {
      const destination = decode(new URL(request.headers.destination).pathname).slice('/dav/root'.length).replace(/^\/+/, '').replace(/\/+$/, '');
      if (files.has(destination)) return response.writeHead(412).end();
      for (const [key, value] of [...files]) {
        if (key === rel || key.startsWith(rel + '/')) {
          files.delete(key);
          files.set(destination + key.slice(rel.length), value);
        }
      }
      return response.writeHead(201).end();
    }
    if (request.method === 'DELETE') {
      for (const key of [...files.keys()]) if (key === rel || key.startsWith(rel + '/')) files.delete(key);
      return response.writeHead(204).end();
    }
    return response.writeHead(405).end();
  });
  return {
    async open() {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;
      const profile = {
        id: 'webdav-real', revision: '1', provider: 'webdavplist', publicUrl: '',
        values: { host: 'http://127.0.0.1:' + port + '/dav/', baseDir: '/root/', username: 'loopback', password: PEER_PASSWORD, authType: 'basic' }
      };
      const { createWebdavAdapter } = await import(moduleUrl('cloud-webdav.mjs'));
      const adapter = createWebdavAdapter();
      return {
        profile, files,
        call: (method, args) => adapter[method]({ profile, ...args }),
        async close() { server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)); }
      };
    }
  };
}

await check('webdav.list', 'WebDAV list/paging over real HTTP', 'real-protocol', 'smoke', () => withPeers([() => webdavPeer().open()], async peer => {
  const first = await peer.call('list', { limit: 1 });
  if (first.items[0]?.path !== 'a #中.txt') fail('unexpected first item ' + JSON.stringify(first.items.map(item => item.path)));
  if (!first.nextCursor) fail('missing next cursor');
  const second = await peer.call('list', { limit: 1, cursor: first.nextCursor });
  if (second.items[0]?.path !== 'folder') fail('unexpected second item ' + JSON.stringify(second.items.map(item => item.path)));
  return 'page1=' + first.items[0].path + ' page2=' + second.items[0].path;
}), 30000);

await check('webdav.read-write', 'WebDAV upload/download/preview over real HTTP', 'real-protocol', 'smoke', () => withPeers([() => webdavPeer().open()], async peer => {
  const item = await peer.call('upload', { name: 'new.txt', size: 3, stream: Readable.from(['xyz']) });
  const download = await peer.call('download', { item });
  if ((await buffer(download.stream)).toString() !== 'xyz') fail('download bytes differ');
  const preview = await peer.call('preview', { item });
  if ((await buffer(preview.stream)).toString() !== 'xyz') fail('preview bytes differ');
  return 'upload/download/preview new.txt';
}), 30000);

await check('webdav.mutations', 'WebDAV folder/rename/move/remove over real HTTP', 'real-protocol', 'smoke', () => withPeers([() => webdavPeer().open()], async peer => {
  const item = await peer.call('upload', { name: 'new.txt', size: 3, stream: Readable.from(['xyz']) });
  const renamed = await peer.call('rename', { item, target: 'renamed.txt' });
  const folder = await peer.call('createFolder', { target: 'made' });
  if (folder.kind !== 'folder') fail('createFolder did not return a folder');
  const moved = await peer.call('move', { item: renamed, target: 'made/moved.txt' });
  await peer.call('remove', { item: moved });
  if (peer.files.has('made/moved.txt')) fail('file still present after remove');
  return 'rename/createFolder/move/remove';
}), 30000);

// ---------------------------------------------------------------------------
// S3 peer: real AWS SDK from Core against a loopback S3 endpoint
// ---------------------------------------------------------------------------
function s3Peer() {
  const objects = new Map();
  const escapeXml = value => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const key = decodeURIComponent(url.pathname.replace(/^\/bucket\/?/, ''));
    if (request.method === 'PUT') {
      const body = await buffer(request);
      if (request.headers['if-none-match'] === '*' && objects.has(key)) return response.writeHead(412).end();
      const etag = '"e' + Math.random().toString(16).slice(2) + '"';
      objects.set(key, { body, etag });
      return response.writeHead(200, { ETag: etag }).end();
    }
    if (request.method === 'HEAD') {
      const entry = objects.get(key);
      if (!entry) return response.writeHead(404).end();
      return response.writeHead(200, { ETag: entry.etag, 'Content-Length': String(entry.body.length) }).end();
    }
    if (request.method === 'GET' && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') ?? '';
      const contents = [...objects].filter(([name]) => name.startsWith(prefix)).map(([name, entry]) =>
        '<Contents><Key>' + escapeXml(name) + '</Key><LastModified>2020-12-16T12:00:00.000Z</LastModified><ETag>' +
        escapeXml(entry.etag) + '</ETag><Size>' + entry.body.length + '</Size><StorageClass>STANDARD</StorageClass></Contents>').join('');
      const xml = '<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>bucket</Name><Prefix>' +
        escapeXml(prefix) + '</Prefix><KeyCount>' + objects.size + '</KeyCount><MaxKeys>100</MaxKeys><IsTruncated>false</IsTruncated>' +
        contents + '</ListBucketResult>';
      return response.writeHead(200, { 'Content-Type': 'application/xml', 'Content-Length': Buffer.byteLength(xml) }).end(xml);
    }
    if (request.method === 'GET') {
      const entry = objects.get(key);
      if (!entry) return response.writeHead(404).end();
      return response.writeHead(200, { ETag: entry.etag, 'Content-Length': String(entry.body.length), 'Content-Type': 'application/octet-stream' }).end(entry.body);
    }
    if (request.method === 'DELETE') {
      if (request.headers['if-match']) {
        const entry = objects.get(key);
        if (!entry || entry.etag !== request.headers['if-match']) return response.writeHead(412).end();
      }
      objects.delete(key);
      return response.writeHead(204).end();
    }
    return response.writeHead(400).end();
  });
  return {
    async open() {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;
      const profile = {
        id: 's3-real', revision: '1', provider: 'aws-s3-plist', publicUrl: '',
        values: {
          bucketName: 'bucket', baseDir: '', endpoint: 'http://127.0.0.1:' + port,
          region: 'us-east-1', pathStyleAccess: true, accessKeyID: 'loopback-access', secretAccessKey: 'loopback-secret'
        }
      };
      const { createS3Adapter } = await import(moduleUrl('cloud-s3.mjs'));
      const adapter = createS3Adapter();
      return {
        objects,
        call: (method, args) => adapter[method]({ profile, ...args }),
        async close() { server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)); }
      };
    }
  };
}

await check('s3.wire', 'S3 upload/list/download/remove with real AWS SDK', 'real-protocol', 'smoke', () => withPeers([() => s3Peer().open()], async peer => {
  const item = await peer.call('upload', { name: 'a.txt', size: 3, stream: Readable.from(['xyz']) });
  const listed = await peer.call('list', { limit: 10 });
  if (!listed.items.some(entry => entry.path === 'a.txt')) fail('uploaded object missing from list');
  const download = await peer.call('download', { item });
  if ((await buffer(download.stream)).toString() !== 'xyz') fail('download bytes differ');
  await peer.call('remove', { item });
  const after = await peer.call('list', { limit: 10 });
  if (after.items.length !== 0) fail('object still listed after remove');
  return 'PUT/ListObjectsV2/GetObject/HEAD/DELETE on the wire';
}), 40000);

// ---------------------------------------------------------------------------
// SFTP peer: real ssh2 SSH/SFTP server from the same library family Core uses
// ---------------------------------------------------------------------------
async function sftpPeer() {
  const sshPackage = coreRequire.resolve('node-ssh-no-cpu-features');
  const sshRequire = createRequire(sshPackage);
  const { Server, utils } = sshRequire('ssh2-no-cpu-features');
  const keys = utils.generateKeyPairSync('rsa', { bits: 2048 });
  const blob = Buffer.from(keys.public.split(/\s+/)[1], 'base64');
  const fingerprint = 'SHA256:' + createHash('sha256').update(blob).digest('base64').replace(/=+$/, '');
  const entries = new Map([
    ['/', { kind: 'folder' }], ['/root', { kind: 'folder' }],
    ['/root/a.txt', { kind: 'file', data: 'abc' }], ['/root/folder', { kind: 'folder' }]
  ]);
  const handles = new Map();
  let sequence = 1;
  const attrsFor = value => {
    const entry = entries.get(value);
    if (!entry) return null;
    return {
      mode: entry.kind === 'folder' ? 0o040755 : 0o100644, uid: 0, gid: 0,
      size: entry.kind === 'file' ? Buffer.byteLength(entry.data || '') : 0,
      atime: 1600000000, mtime: 1600000000
    };
  };
  const sockets = new Set();
  const server = new Server({ hostKeys: [keys.private] }, client => {
    client.on('authentication', context => context.accept());
    client.on('ready', () => client.on('session', accept => {
      const session = accept();
      session.on('sftp', acceptSftp => {
        const sftp = acceptSftp();
        sftp.on('REALPATH', (id, value) => {
          const target = value === '.' ? '/' : value;
          return entries.has(target) ? sftp.name(id, [{ filename: target, longname: target, attrs: attrsFor(target) }]) : sftp.status(id, 2);
        });
        sftp.on('LSTAT', (id, value) => { const attrs = attrsFor(value); attrs ? sftp.attrs(id, attrs) : sftp.status(id, 2); });
        sftp.on('STAT', (id, value) => { const attrs = attrsFor(value); attrs ? sftp.attrs(id, attrs) : sftp.status(id, 2); });
        sftp.on('FSTAT', (id, handle) => {
          const state = handles.get(handle.readUInt32BE(0));
          const attrs = state && attrsFor(state.path);
          attrs ? sftp.attrs(id, attrs) : sftp.status(id, 4);
        });
        sftp.on('OPENDIR', (id, value) => {
          if (!entries.has(value) || entries.get(value).kind !== 'folder') return sftp.status(id, 2);
          const handle = Buffer.alloc(4);
          handle.writeUInt32BE(sequence++);
          handles.set(handle.readUInt32BE(0), { type: 'dir', path: value, done: false });
          sftp.handle(id, handle);
        });
        sftp.on('READDIR', (id, handle) => {
          const state = handles.get(handle.readUInt32BE(0));
          if (!state) return sftp.status(id, 4);
          if (state.done) return sftp.status(id, 1);
          state.done = true;
          const prefix = state.path === '/' ? '/' : state.path + '/';
          const list = [...entries.keys()].filter(name => name !== state.path && name.startsWith(prefix) && !name.slice(prefix.length).includes('/'))
            .map(name => ({ filename: name.slice(prefix.length), longname: name.slice(prefix.length), attrs: attrsFor(name) }));
          sftp.name(id, list);
        });
        sftp.on('OPEN', (id, value, flags) => {
          const write = Boolean(flags & 0x2) || Boolean(flags & 0x8);
          const entry = entries.get(value);
          if (!entry && !write) return sftp.status(id, 2);
          if (entry && entry.kind === 'folder') return sftp.status(id, 4);
          if (write) entries.set(value, { kind: 'file', data: '' });
          const handle = Buffer.alloc(4);
          handle.writeUInt32BE(sequence++);
          handles.set(handle.readUInt32BE(0), { type: 'file', path: value });
          sftp.handle(id, handle);
        });
        sftp.on('READ', (id, handle, offset, length) => {
          const state = handles.get(handle.readUInt32BE(0));
          if (!state) return sftp.status(id, 4);
          const data = Buffer.from(entries.get(state.path)?.data || '');
          if (offset >= data.length) return sftp.status(id, 1);
          sftp.data(id, data.subarray(offset, offset + length));
        });
        sftp.on('WRITE', (id, handle, offset, data) => {
          const state = handles.get(handle.readUInt32BE(0));
          if (!state) return sftp.status(id, 4);
          const current = Buffer.from(entries.get(state.path)?.data || '');
          const next = Buffer.alloc(Math.max(current.length, offset + data.length));
          current.copy(next);
          data.copy(next, offset);
          entries.set(state.path, { kind: 'file', data: next.toString('binary') });
          sftp.status(id, 0);
        });
        sftp.on('SETSTAT', id => sftp.status(id, 0));
        sftp.on('FSETSTAT', id => sftp.status(id, 0));
        sftp.on('MKDIR', (id, value) => {
          if (entries.has(value)) return sftp.status(id, 4);
          entries.set(value, { kind: 'folder' });
          sftp.status(id, 0);
        });
        sftp.on('REMOVE', (id, value) => {
          if (!entries.has(value)) return sftp.status(id, 2);
          entries.delete(value);
          sftp.status(id, 0);
        });
        sftp.on('RMDIR', (id, value) => {
          if (!entries.has(value)) return sftp.status(id, 2);
          if ([...entries.keys()].some(name => name !== value && name.startsWith(value + '/'))) return sftp.status(id, 4);
          entries.delete(value);
          sftp.status(id, 0);
        });
        sftp.on('RENAME', (id, from, to) => {
          if (!entries.has(from)) return sftp.status(id, 2);
          if (entries.has(to)) return sftp.status(id, 4);
          for (const [name, value] of [...entries]) {
            if (name === from || name.startsWith(from + '/')) {
              entries.delete(name);
              entries.set(to + name.slice(from.length), value);
            }
          }
          sftp.status(id, 0);
        });
        sftp.on('CLOSE', (id, handle) => {
          handles.delete(handle.readUInt32BE(0));
          sftp.status(id, 0);
        });
      });
    }));
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { createSftpAdapter } = await import(moduleUrl('cloud-sftp.mjs'));
  const adapter = createSftpAdapter();
  const profile = {
    id: 'sftp-real', revision: '1', provider: 'sftpplist', publicUrl: '',
    values: {
      host: '127.0.0.1', port: server.address().port, username: 'loopback', password: PEER_PASSWORD,
      baseDir: '/root', webPath: 'assets', hostFingerprint: fingerprint
    }
  };
  return {
    entries,
    async rawList() {
      const { NodeSSH } = coreRequire('node-ssh-no-cpu-features');
      const ssh = new NodeSSH();
      await ssh.connect({ host: '127.0.0.1', port: server.address().port, username: 'loopback', password: PEER_PASSWORD, readyTimeout: 10000, hostVerifier: () => true });
      try {
        const sftp = await ssh.requestSFTP();
        const handle = await new Promise((resolve, reject) => sftp.opendir('/root', (error, value) => error ? reject(error) : resolve(value)));
        const read = () => new Promise((resolve, reject) => sftp.readdir(handle, (error, value) => error ? reject(error) : resolve(value)));
        const first = await read();
        let eof = null;
        try { await read(); } catch (error) { eof = error.code; }
        return { count: first.length, eof };
      } finally { await ssh.dispose(); }
    },
    call: (method, args) => adapter[method]({ profile, ...args }),
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    }
  };
}

const sftpAvailable = (() => {
  try {
    const sshRequire = createRequire(coreRequire.resolve('node-ssh-no-cpu-features'));
    sshRequire('ssh2-no-cpu-features');
    return true;
  } catch { return false; }
})();

if (!sftpAvailable) {
  for (const id of ['sftp.list', 'sftp.read-write', 'sftp.mutations']) {
    record(id, 'SFTP real-protocol smoke', 'real-protocol', 'smoke', 'skip', 'ssh2-no-cpu-features server API is not resolvable');
  }
} else {
  await check('sftp.list', 'SFTP list over real SSH/SFTP', 'real-protocol', 'smoke', () => withPeers([sftpPeer], async peer => {
    try {
      const first = await peer.call('list', { limit: 1 });
      if (first.items[0]?.path !== 'a.txt') fail('unexpected first item ' + JSON.stringify(first.items.map(item => item.path)));
      if (!first.nextCursor) fail('missing next cursor');
      const second = await peer.call('list', { limit: 1, cursor: first.nextCursor });
      if (second.items[0]?.path !== 'folder') fail('unexpected second item ' + JSON.stringify(second.items.map(item => item.path)));
      return 'page1=' + first.items[0].path + ' page2=' + second.items[0].path;
    } catch (error) {
      if (error && error.__cause) throw error;
      let proof = '';
      try {
        const result = await peer.rawList();
        proof = ' Raw ssh2 readdir returned ' + result.count + ' entries and then status code ' + result.eof + '.';
      } catch (second) { proof = ' Raw ssh2 proof unavailable: ' + second.message + '.'; }
      fail('real SFTP list failed: ' + (error.message || error) + '.' + proof +
        ' A standard SFTP server ends a directory read with SSH_FX_EOF (status 1).', 'implementation');
    }
  }), 30000);

  await check('sftp.read-write', 'SFTP upload/download over real SSH/SFTP', 'real-protocol', 'smoke', () => withPeers([sftpPeer], async peer => {
    const item = await peer.call('upload', { name: 'new.txt', size: 3, stream: Readable.from(['xyz']) });
    const download = await peer.call('download', { item });
    if ((await buffer(download.stream)).toString() !== 'xyz') fail('download bytes differ');
    return 'upload/download new.txt';
  }), 30000);

  await check('sftp.mutations', 'SFTP folder/rename/move/file-remove over real SSH/SFTP', 'real-protocol', 'smoke', () => withPeers([sftpPeer], async peer => {
    const item = await peer.call('upload', { name: 'new.txt', size: 3, stream: Readable.from(['xyz']) });
    const renamed = await peer.call('rename', { item, target: 'renamed.txt' });
    const folder = await peer.call('createFolder', { target: 'made' });
    if (folder.kind !== 'folder') fail('createFolder did not return a folder');
    const moved = await peer.call('move', { item: renamed, target: 'made/moved.txt' });
    await peer.call('remove', { item: moved });
    if (peer.entries.has('/root/made/moved.txt')) fail('file still present after remove');
    return 'rename/createFolder/move/file-remove';
  }), 30000);
}

// ---------------------------------------------------------------------------
// SFTP host-fingerprint guard: protocol double of the SSH client
// ---------------------------------------------------------------------------
await check('sftp.fingerprint-guard', 'SFTP rejects missing and mismatched host fingerprints', 'protocol-double', 'security', async () => {
  const { createSftpAdapter } = await import(moduleUrl('cloud-sftp.mjs'));
  const fingerprintOf = value => 'SHA256:' + createHash('sha256').update(value).digest('base64').replace(/=+$/, '');
  const makeClient = key => {
    let disposals = 0;
    return {
      get disposals() { return disposals; },
      async connect(config) {
        if (typeof config.hostVerifier === 'function' && !config.hostVerifier(key)) throw new Error('host verification failed');
      },
      async requestSFTP() { throw new Error('subsystem must not open after a rejected host key'); },
      dispose() { disposals++; }
    };
  };
  const profile = {
    id: 'sftp-guard', revision: '1', provider: 'sftpplist', publicUrl: '',
    values: { host: '127.0.0.1', username: 'loopback', password: PEER_PASSWORD, baseDir: '/', hostFingerprint: '' }
  };
  const missingAdapter = createSftpAdapter({ createSSH: () => makeClient(Buffer.from('unused')) });
  let missing = null;
  try { await missingAdapter.list({ profile }); } catch (error) { missing = error.status; }
  if (missing !== 400) fail('missing fingerprint produced status ' + missing + ', expected 400');
  const mismatchAdapter = createSftpAdapter({ createSSH: () => makeClient(Buffer.from('different host key')) });
  const mismatched = { ...profile, values: { ...profile.values, hostFingerprint: fingerprintOf(Buffer.from('expected host key')) } };
  let mismatch = null;
  try { await mismatchAdapter.list({ profile: mismatched }); } catch (error) { mismatch = error.status; }
  if (mismatch !== 403) fail('mismatched fingerprint produced status ' + mismatch + ', expected 403');
  return 'missing=400 mismatched=403';
}, 20000);

// ---------------------------------------------------------------------------
// GitHub: no live credentials/network. Existing tests use an injected request.
// ---------------------------------------------------------------------------
record('github.live', 'Live GitHub Contents API', 'protocol-double', 'external', 'skip',
  'no live account, token or outbound network; covered by injected-response doubles in piclist-cloud-adapters.test.mjs');

const payload = {
  platform: process.platform,
  node: process.version,
  core: CORE,
  tmp: tmpdir(),
  checks: results
};
const text = '\n' + '@@PICLIST_SVC_JSON@@' + '\n' + JSON.stringify(payload) + '\n' + '@@PICLIST_SVC_END@@' + '\n';
await new Promise(resolve => process.stdout.write(text, resolve));
process.exit(0);
'''


def run_command(cmd: list[str], *, timeout: int, stdin_text: str | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(
        cmd,
        input=stdin_text,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        check=False,
    )


def docker_available() -> tuple[bool, str]:
    exe = shutil.which("docker")
    if not exe:
        return False, "docker executable not found"
    try:
        proc = run_command([exe, "version", "--format", "{{.Server.Version}}"], timeout=30)
    except subprocess.TimeoutExpired:
        return False, "docker version timed out"
    if proc.returncode != 0:
        return False, (proc.stderr or proc.stdout).strip() or "docker version failed"
    return True, proc.stdout.strip()


def image_present(image: str) -> tuple[bool, str]:
    proc = run_command(["docker", "image", "inspect", image, "--format", "{{.Id}}"], timeout=60)
    if proc.returncode != 0:
        return False, (proc.stderr or proc.stdout).strip()
    return True, proc.stdout.strip()


def docker_base(image: str, name: str) -> list[str]:
    return [
        "docker", "run", "--rm", "-i", "--network", "none",
        "--name", name,
        "-v", f"{REPO_ROOT}:/work:ro",
        "-w", "/work",
        "-e", f"PICLIST_TEST_CORE={DEFAULT_CORE}",
        "-e", f"PICLIST_CORE_MODULE={DEFAULT_CORE}",
    ]


def run_harness(image: str, timeout: int) -> dict:
    name = f"piclist-svc-{uuid.uuid4().hex[:10]}"
    cmd = docker_base(image, name) + ["--entrypoint", "sh", image, "-c", f"timeout {timeout} node --input-type=module"]
    try:
        proc = run_command(cmd, timeout=timeout + 30, stdin_text=HARNESS)
    except subprocess.TimeoutExpired:
        subprocess.run(["docker", "rm", "-f", name], capture_output=True, text=True, check=False)
        return {
            "error": f"harness timed out after {timeout}s",
            "checks": [{
                "id": "harness.run", "title": "run Node harness", "layer": "real-linux",
                "kind": "environment", "status": "fail",
                "detail": f"harness timed out after {timeout}s", "cause": "script-error",
            }],
        }
    output = (proc.stdout or "") + (proc.stderr or "")
    begin = output.find(JSON_BEGIN)
    end = output.find(JSON_END)
    if begin < 0 or end < 0 or end <= begin:
        return {
            "error": f"harness produced no JSON (exit {proc.returncode})",
            "checks": [{
                "id": "harness.run", "title": "run Node harness", "layer": "real-linux",
                "kind": "environment", "status": "fail",
                "detail": (output.strip()[-2000:] or f"exit {proc.returncode}"), "cause": "script-error",
            }],
        }
    raw = output[begin + len(JSON_BEGIN):end].strip()
    try:
        return json.loads(raw)
    except json.JSONDecodeError as error:
        return {
            "error": f"invalid harness JSON: {error}",
            "checks": [{
                "id": "harness.run", "title": "run Node harness", "layer": "real-linux",
                "kind": "environment", "status": "fail",
                "detail": raw[:2000], "cause": "script-error",
            }],
        }


TAP_SUMMARY = re.compile(r"^#\s+(tests|pass|fail|cancelled|skipped)\s+(\d+)\s*$", re.MULTILINE)


def run_suite(image: str, file: str, label: str, timeout: int) -> dict:
    name = f"piclist-svc-{uuid.uuid4().hex[:10]}"
    command = f"cd /work && timeout {timeout} node --test --test-reporter=tap {file}"
    cmd = docker_base(image, name) + ["--entrypoint", "sh", image, "-c", command]
    try:
        proc = run_command(cmd, timeout=timeout + 30)
    except subprocess.TimeoutExpired:
        subprocess.run(["docker", "rm", "-f", name], capture_output=True, text=True, check=False)
        return {
            "id": "existing." + Path(file).stem, "title": "existing suite " + label,
            "layer": "existing-tests", "kind": "existing-test", "status": "fail",
            "detail": f"timed out after {timeout}s", "cause": "script-error",
        }
    output = (proc.stdout or "") + (proc.stderr or "")
    summary = {key: int(value) for key, value in TAP_SUMMARY.findall(output)}
    failed = [line[9:].strip() for line in output.splitlines() if line.startswith("not ok ")]
    detail = (
        f"tests={summary.get('tests', 0)} pass={summary.get('pass', 0)} "
        f"fail={summary.get('fail', 0)} skipped={summary.get('skipped', 0)} "
        f"cancelled={summary.get('cancelled', 0)}"
    )
    if summary.get("tests", 0) == 0:
        status, cause = "fail", "script-error"
        detail += "; no TAP summary (exit " + str(proc.returncode) + ")"
    elif summary.get("fail", 0) or summary.get("cancelled", 0):
        status, cause = "fail", "implementation"
        if failed:
            detail += "; failed: " + " | ".join(failed[:5])
    else:
        status, cause = "pass", None
    return {
        "id": "existing." + Path(file).stem,
        "title": "existing suite " + label,
        "layer": "existing-tests",
        "kind": "existing-test",
        "status": status,
        "detail": detail,
        "cause": cause,
    }


CAUSE_TEXT = {
    "implementation": "implementation/contract",
    "implementation-missing": "implementation missing",
    "environment": "environment/preflight",
    "script-error": "verification-script/environment error",
}


def print_table(checks: list[dict]) -> None:
    width = max([len(item.get("id", "")) for item in checks] + [20])
    print(f"{'CHECK':<{width}}  {'RESULT':<6}  {'LAYER':<16}  TITLE")
    for item in checks:
        print(f"{item.get('id', ''):<{width}}  {item.get('status', '?'):<6}  {item.get('layer', ''):<16}  {item.get('title', '')}")
        if item.get("detail"):
            print(f"{'':<{width}}  {'':<6}  {'':<16}  {item['detail']}")


def print_layers(checks: list[dict]) -> None:
    print("\nReality of each layer:")
    print("  real-linux       executes on a real Linux kernel in the pinned image")
    print("  real-core        loads the real PicList Core 3.0.2 package and its dependencies")
    print("  real-protocol    real wire protocol over container loopback; peer is a throwaway protocol server")
    print("  protocol-double  simulated peer or injected transport (no live external service)")
    print("  existing-tests   implementer suites (real Linux + real Core, with their own fixtures)")
    counts: dict[str, int] = {}
    for item in checks:
        counts[item.get("layer", "?")] = counts.get(item.get("layer", "?"), 0) + 1
    for layer, count in sorted(counts.items()):
        print(f"  {layer:<16} {count} check(s)")


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--image", default=DEFAULT_IMAGE)
    parser.add_argument("--timeout", type=int, default=240, help="per-container timeout in seconds")
    parser.add_argument("--skip-existing-tests", action="store_true")
    parser.add_argument("--json", action="store_true", help="emit machine JSON instead of the human report")
    args = parser.parse_args()

    ok, version = docker_available()
    if not ok:
        print(f"PRECHECK FAILED: {version}", file=sys.stderr)
        return 2
    present, image_id = image_present(args.image)
    if not present:
        print(f"PRECHECK FAILED: image {args.image} not found\n{image_id}", file=sys.stderr)
        return 2
    if not shutil.which("docker"):
        print("PRECHECK FAILED: docker not found", file=sys.stderr)
        return 2

    checks: list[dict] = []
    harness = run_harness(args.image, args.timeout)
    checks.extend(harness.get("checks", []))

    if not args.skip_existing_tests:
        for file, label in EXISTING_SUITES:
            if not (REPO_ROOT / file).exists():
                checks.append({
                    "id": "existing." + Path(file).stem,
                    "title": "existing suite " + label,
                    "layer": "existing-tests",
                    "kind": "existing-test",
                    "status": "skip",
                    "detail": "file not present in the worktree",
                    "cause": None,
                })
                continue
            checks.append(run_suite(args.image, file, label, args.timeout))

    payload = {
        "image": args.image,
        "image_id": image_id,
        "docker": version,
        "repo": str(REPO_ROOT),
        "core": DEFAULT_CORE,
        "checks": checks,
    }

    if args.json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        print("PicList cloud services protocol acceptance")
        print(f"  repo:  {REPO_ROOT}")
        print(f"  image: {args.image} ({image_id[:19]})")
        print(f"  core:  {DEFAULT_CORE}")
        print()
        print_table(checks)
        print()
        counts = {"pass": 0, "fail": 0, "skip": 0}
        for item in checks:
            counts[item.get("status", "fail")] = counts.get(item.get("status", "fail"), 0) + 1
        print(f"SUMMARY pass={counts['pass']} fail={counts['fail']} skip={counts['skip']}")
        print_layers(checks)
        failures = [item for item in checks if item.get("status") == "fail"]
        if failures:
            print("\nFailures:")
            for item in failures:
                cause = CAUSE_TEXT.get(item.get("cause"), item.get("cause") or "unknown")
                print(f"  - {item.get('id')} [{cause}]: {item.get('detail')}")

    failures = [item for item in checks if item.get("status") == "fail"]
    if any(item.get("cause") == "script-error" and item.get("kind") == "environment" for item in failures):
        return 2
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
