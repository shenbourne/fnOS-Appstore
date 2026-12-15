import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import { Readable } from 'node:stream';
import { problem } from './config-store.mjs';
import { coreDependency } from './gallery-cloud.mjs';
import {
  cloudCapabilities, cloudItem, cloudPath, destinationPath, encodeCloudPath, joinCloudPath,
  managedStream, newCloudPath, objectIdentity, paging, parentCloudPath, publicPreview, remoteSignal
} from './cloud-adapter.mjs';

const responseLimit = 4 * 1024 * 1024;
const maximumEntries = 5000;
const requestScope = new AsyncLocalStorage();
const transports = new WeakMap();
const conflict = () => problem('WebDAV 文件已变化或目标已存在，请刷新列表', 409);
const invalidResponse = () => problem('WebDAV 返回了无效或越界的资源信息', 502);
const propertyQuery = '<D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getcontentlength/><D:getlastmodified/><D:getetag/></D:prop></D:propfind>';

function davPath(path, options) {
  cloudPath(path, options);
  if (/[\\:]|%(?:2f|5c)|(?:^|\/)(?:\.|%2e){1,2}(?=\/|$)/i.test(path)) {
    throw problem('WebDAV 路径无效', 400);
  }
  if (path.split('/').some(part => {
    const unwrapped = part.replace(/%(?:25)+/gi, '%');
    return /%(?:2f|5c)|^(?:\.|%2e){1,2}$/i.test(unwrapped);
  })) throw problem('WebDAV 路径无效', 400);
  return path;
}

function uriParts(raw, origin) {
  if (typeof raw !== 'string' || /[\\?#\u0000-\u0020\u007f]/u.test(raw)) throw invalidResponse();
  const match = /^(?:(https?:)?\/\/([^/]+))?(\/(?!\/).*)?$/i.exec(raw);
  if (!match || (!match[2] && !match[3]) || match[2]?.includes('@')) throw invalidResponse();
  if (match[2] && new URL(raw, origin).origin !== origin) throw invalidResponse();
  const path = (match[3] ?? '/').slice(1).replace(/\/$/, '');
  try {
    return path ? path.split('/').map(part => davPath(decodeURIComponent(part), { segment: true })) : [];
  } catch { throw invalidResponse(); }
}

function webdavRoot(profile) {
  try {
    const { host, baseDir = '' } = profile.values;
    const url = new URL(host);
    if (!/^https?:$/.test(url.protocol) || !/^https?:\/\//i.test(host)) throw invalidResponse();
    const mount = uriParts(host, url.origin);
    const directory = davPath(baseDir.replace(/^\/|\/$/g, ''), { empty: true });
    const parts = [...mount, ...(directory ? directory.split('/') : [])];
    return { origin: url.origin, parts, directory };
  } catch { throw problem('WebDAV 服务地址或管理根目录无效', 400); }
}

function resourceUrl(root, path, collection = false) {
  davPath(path, { empty: true });
  const fullPath = joinCloudPath(root.parts.join('/'), path);
  return root.origin + '/' + encodeCloudPath(fullPath) + (collection && fullPath ? '/' : '');
}

function scopedPath(root, url) {
  const parts = uriParts(url, root.origin);
  if (root.parts.some((part, index) => parts[index] !== part)) throw invalidResponse();
  return parts.slice(root.parts.length).join('/');
}

function transport(webdav) {
  const patcher = webdav.getPatcher();
  if (transports.has(patcher)) return transports.get(patcher);
  const requireFromPanel = createRequire(import.meta.url);
  const core = process.env.PICLIST_CORE_MODULE || '/usr/local/lib/node_modules/piclist/dist/index.js';
  const requireFromCore = createRequire(isAbsolute(core) ? core : requireFromPanel.resolve(core));
  const requireFromDav = createRequire(requireFromCore.resolve('webdav'));
  const { fetch } = requireFromDav('@buttercup/fetch');
  const { XMLParser } = requireFromDav('fast-xml-parser');
  const parser = new XMLParser({
    ignoreAttributes: false, parseTagValue: false, trimValues: false, alwaysCreateTextNode: true
  });
  const previousFetch = patcher.get('fetch') ?? fetch;
  patcher.patch('fetch', async (url, options) => {
    const scope = requestScope.getStore();
    if (!scope) return previousFetch(url, options);
    if (url !== scope.url || scopedPath(scope.root, url) !== scope.path) throw invalidResponse();
    if (scope.streamed && scope.sent) throw problem('WebDAV 上传认证已失效，请重试上传', 401);
    scope.sent = true;
    const response = await fetch(url, { ...options, redirect: 'manual', compress: false });
    if (response.status === 401) response.body?.destroy();
    return response;
  });
  transports.set(patcher, parser);
  return parser;
}

function configuredClient(profile, callerSignal) {
  const root = webdavRoot(profile);
  const webdav = coreDependency('webdav');
  const parser = transport(webdav);
  const { username, password, authType } = profile.values;
  const client = webdav.createClient(root.origin, {
    username, password, authType: authType === 'digest' ? webdav.AuthType.Digest : undefined
  });
  const signal = remoteSignal(callerSignal);

  async function request(method, path, { collection = false, headers, data, streamSignal = signal } = {}) {
    const url = resourceUrl(root, path, collection);
    if (scopedPath(root, url) !== path) throw invalidResponse();
    streamSignal.throwIfAborted();
    let response;
    try {
      response = await requestScope.run({ url, path, root, streamed: data instanceof Readable }, () =>
        client.customRequest('/', { url, method, signal: streamSignal, data, headers: { 'Apply-To-Redirect-Ref': 'T', ...headers } }));
    } catch (error) {
      if (!error.response) throw error;
      error.response.body?.destroy();
      if (error.status === 412 || error.status === 423) throw conflict();
      if ([401, 403, 404, 405, 409, 413, 429].includes(error.status)) {
        throw problem('WebDAV 请求被拒绝（HTTP ' + error.status + '）', error.status);
      }
      throw problem('WebDAV 请求失败（HTTP ' + error.status + '）', 502);
    }
    if (response.status >= 300 && response.status < 400) {
      response.body?.destroy();
      throw problem('WebDAV 拒绝重定向（HTTP ' + response.status + '）', 502);
    }
    return response;
  }

  return { root, parser, request, signal, digest: authType === 'digest' };
}

function expectStatus(response, ...statuses) {
  if (statuses.includes(response.status)) return;
  response.body?.destroy();
  throw problem('WebDAV 返回意外状态（HTTP ' + response.status + '）', 502);
}

async function boundedText(response, limit) {
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body ?? []) {
    length += chunk.length;
    if (length > limit) throw problem('WebDAV 响应过大', 413);
    chunks.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}

function davChildren(parent, localName) {
  const result = [];
  for (const [name, entries] of Object.entries(parent.node)) {
    const separator = name.indexOf(':');
    const prefix = separator < 0 ? '' : name.slice(0, separator);
    if (name.slice(separator + 1) !== localName) continue;
    for (const node of [entries].flat()) {
      if (!node || typeof node !== 'object') continue;
      const scope = new Map(parent.scope);
      for (const [key, value] of Object.entries(node)) {
        if (key === '@_xmlns') scope.set('', value);
        else if (key.startsWith('@_xmlns:')) scope.set(key.slice(8), value);
      }
      if (scope.get(prefix) === 'DAV:') result.push({ node, scope });
    }
  }
  return result;
}

const davText = (parent, name) => davChildren(parent, name)[0]?.node['#text']?.trim();
const httpStatus = value => Number(/^HTTP\/\d(?:\.\d)?\s+(\d{3})\b/.exec(value)?.[1]);
const strongTag = tag => typeof tag === 'string' && /^"[\x21\x23-\x7e]*"$/.test(tag);

function parseMultiStatus(dav, xml) {
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) throw invalidResponse();
  const tree = dav.parser.parse(xml, true);
  const [root] = davChildren({ node: tree, scope: new Map() }, 'multistatus');
  if (!root) throw invalidResponse();
  const responses = davChildren(root, 'response');
  if (responses.length > maximumEntries) throw problem('WebDAV 目录条目过多，请缩小目录', 413);
  const results = [];
  for (const response of responses) {
    const path = scopedPath(dav.root, davText(response, 'href'));
    const status = httpStatus(davText(response, 'status'));
    if ([401, 403, 404, 429].includes(status)) throw problem('WebDAV 无法读取资源（HTTP ' + status + '）', status);
    const props = davChildren(response, 'propstat')
      .filter(entry => Math.floor(httpStatus(davText(entry, 'status')) / 100) === 2)
      .flatMap(entry => davChildren(entry, 'prop'));
    const type = props.flatMap(prop => davChildren(prop, 'resourcetype'))[0];
    if (!type || davChildren(type, 'redirectref').length) throw invalidResponse();
    const propText = name => props.map(prop => davText(prop, name)).find(value => value !== undefined);
    results.push({
      path, kind: davChildren(type, 'collection').length ? 'folder' : 'file',
      etag: propText('getetag') ?? null, size: contentLength(propText('getcontentlength')),
      lastmod: propText('getlastmodified') ?? null
    });
  }
  return results;
}

function contentLength(value) {
  return typeof value === 'string' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

async function propfind(dav, path, depth, collection) {
  const response = await dav.request('PROPFIND', path, {
    collection, headers: { Depth: depth, 'Content-Type': 'application/xml; charset=utf-8' }, data: propertyQuery
  });
  expectStatus(response, 207);
  return parseMultiStatus(dav, await boundedText(response, responseLimit));
}

async function stat(dav, path, collection = false) {
  const results = await propfind(dav, path, '0', collection || !path);
  if (results.length !== 1 || results[0].path !== path) throw invalidResponse();
  return results[0];
}

const identity = info => [info.etag, info.size, info.lastmod];

function statItem(profile, info) {
  const time = Date.parse(info.lastmod);
  const publicBase = (profile.values.webPath || profile.values.baseDir || '').replace(/^\/+|\/+$/g, '');
  return cloudItem(profile, info.path, {
    kind: info.kind, size: info.kind === 'file' ? info.size : null,
    modifiedAt: Number.isFinite(time) ? new Date(time).toISOString() : null,
    identity: identity(info), publicPath: joinCloudPath(publicBase, info.path)
  });
}

async function selected(dav, profile, item) {
  const expected = objectIdentity(profile, item);
  const info = await stat(dav, item.path, item.kind === 'folder');
  if (item.kind !== info.kind || JSON.stringify(expected) !== JSON.stringify(identity(info))) throw conflict();
  return info;
}

function mutationHeaders(info) {
  if (!strongTag(info.etag)) throw problem('WebDAV 资源缺少强 ETag，无法安全移动或删除', 409);
  return { 'If-Match': info.etag };
}

function mapped(operation) {
  return async input => {
    input.signal?.throwIfAborted();
    try { return await operation(input); }
    catch (error) {
      if (input.signal?.aborted) input.signal.throwIfAborted();
      if (error.status || error.name === 'AbortError') throw error;
      throw problem('WebDAV 操作失败，请检查服务地址和权限', 502);
    }
  };
}

async function createCollection(dav, path) {
  try {
    const response = await dav.request('MKCOL', path, { collection: true, headers: { 'If-None-Match': '*' } });
    expectStatus(response, 201);
    response.body?.destroy();
  } catch (error) {
    if (error.status === 405) throw conflict();
    throw error;
  }
}

export function createWebdavAdapter() {
  const read = preview => mapped(async ({ profile, item, signal }) => {
    davPath(item.path);
    if (item.kind !== 'file') throw problem('请选择文件', 400);
    const dav = configuredClient(profile, signal);
    const info = await selected(dav, profile, item);
    const fresh = statItem(profile, info);
    if (preview && fresh.url) return publicPreview(fresh);
    const controller = new AbortController();
    const streamSignal = AbortSignal.any([dav.signal, controller.signal]);
    const response = await dav.request('GET', item.path, {
      headers: strongTag(info.etag) ? { 'If-Match': info.etag } : {}, streamSignal
    });
    expectStatus(response, 200);
    return {
      stream: managedStream(response.body, streamSignal, () => controller.abort()),
      length: contentLength(response.headers.get('content-length')),
      type: response.headers.get('content-type') || undefined
    };
  });

  const relocate = rename => mapped(async ({ profile, item, target, signal }) => {
    const path = davPath(destinationPath(item, target, rename));
    if (path === item.path || path.startsWith(item.path + '/')) throw conflict();
    const dav = configuredClient(profile, signal);
    const info = await selected(dav, profile, item);
    const collection = info.kind === 'folder';
    const response = await dav.request('MOVE', item.path, {
      collection, headers: {
        ...mutationHeaders(info), Destination: resourceUrl(dav.root, path, collection), Overwrite: 'F'
      }
    });
    expectStatus(response, 201, 204);
    response.body?.destroy();
    return statItem(profile, await stat(dav, path, collection));
  });

  return {
    capabilities: () => cloudCapabilities({
      createFolder: true, rename: true, move: true, recursiveDelete: true, modifiedTime: true, metadata: true
    }),
    list: mapped(async ({ profile, prefix = '', cursor, limit, signal }) => {
      const page = paging(profile, prefix, cursor, limit, davPath);
      const dav = configuredClient(profile, signal);
      const entries = new Map();
      for (const info of await propfind(dav, prefix, '1', true)) {
        if (info.path === prefix) {
          if (info.kind !== 'folder') throw problem('WebDAV 路径不是目录', 404);
          continue;
        }
        if (!info.path || parentCloudPath(info.path) !== prefix || entries.has(info.path)) throw invalidResponse();
        entries.set(info.path, info);
      }
      const names = [...entries.keys()].sort().filter(path => !page.position || path > page.position);
      const selected = names.slice(0, page.limit);
      return {
        items: selected.map(path => statItem(profile, entries.get(path))),
        nextCursor: page.next(names.length > page.limit ? selected.at(-1) : null)
      };
    }),
    upload: mapped(async ({ profile, prefix = '', name, stream, size, signal }) => {
      const path = davPath(newCloudPath(prefix, name));
      if (!Number.isSafeInteger(size) || size < 0) throw problem('上传大小无效', 400);
      const dav = configuredClient(profile, signal);
      if (dav.digest) await stat(dav, '', true);
      let directory = '';
      for (const part of prefix ? prefix.split('/') : []) {
        directory = joinCloudPath(directory, part);
        try {
          if ((await stat(dav, directory, true)).kind !== 'folder') throw conflict();
        } catch (error) {
          if (error.status !== 404) throw error;
          await createCollection(dav, directory);
        }
      }
      let received = 0;
      let wrongSize = false;
      const body = Readable.from((async function* () {
        for await (const chunk of stream) {
          const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          received += data.length;
          if (received > size) break;
          yield data;
        }
        if (received !== size) {
          wrongSize = true;
          throw problem('上传数据与声明大小不一致', 400);
        }
      })());
      try {
        const response = await dav.request('PUT', path, {
          data: body, headers: { 'Content-Length': String(size), 'If-None-Match': '*' }
        });
        expectStatus(response, 200, 201, 204);
        response.body?.destroy();
        if (wrongSize || received !== size) throw problem('上传数据与声明大小不一致', 400);
      } catch (error) {
        if (wrongSize) throw problem('上传数据与声明大小不一致', 400);
        throw error;
      } finally { body.destroy(); }
      return statItem(profile, await stat(dav, path));
    }),
    download: read(false),
    preview: read(true),
    createFolder: mapped(async ({ profile, prefix = '', target, signal }) => {
      const path = davPath(newCloudPath(prefix, target));
      const dav = configuredClient(profile, signal);
      await createCollection(dav, path);
      return statItem(profile, await stat(dav, path, true));
    }),
    rename: relocate(true),
    move: relocate(false),
    remove: mapped(async ({ profile, item, signal }) => {
      const dav = configuredClient(profile, signal);
      const info = await selected(dav, profile, item);
      const collection = info.kind === 'folder';
      const response = await dav.request('DELETE', item.path, {
        collection, headers: { ...mutationHeaders(info), ...(collection ? { Depth: 'infinity' } : {}) }
      });
      if (response.status === 207) {
        await boundedText(response, 256 * 1024);
        throw problem('WebDAV 未能删除全部内容，请刷新目录', 403);
      }
      expectStatus(response, 200, 204);
      response.body?.destroy();
      return { ok: true };
    })
  };
}
