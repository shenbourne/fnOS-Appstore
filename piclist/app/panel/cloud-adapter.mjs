import { Readable, addAbortSignal } from 'node:stream';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { problem } from './config-store.mjs';
import { createS3Adapter } from './cloud-s3.mjs';
import { createGithubAdapter } from './cloud-github.mjs';
import { createLocalAdapter } from './cloud-local.mjs';

const signingKey = randomBytes(32);
const mac = (domain, value) => createHmac('sha256', signingKey).update(domain + '.' + value).digest('base64url');

function seal(domain, data) {
  const payload = Buffer.from(JSON.stringify(data)).toString('base64url');
  return payload + '.' + mac(domain, payload);
}

function unseal(domain, token) {
  if (typeof token !== 'string' || token.length > 32768) throw new Error();
  const [payload, signature, extra] = token.split('.');
  if (extra !== undefined || !signature || !/^[A-Za-z0-9_-]{43}$/.test(signature) ||
      !timingSafeEqual(Buffer.from(signature), Buffer.from(mac(domain, payload)))) throw new Error();
  return unpack(payload, 32768);
}

/**
 * Adapters receive the server-side profile from cloud config resolve(id).
 * Prefixes and item paths are relative to that profile's storage root.
 * createFolder uses prefix + target basename, rename uses a target basename,
 * and move uses a complete destination path relative to the same root.
 * Download and preview own their returned stream until it ends or is destroyed.
 * A URL-based preview returns { stream: null, url }.
 */
export function createCloudAdapters(extra = {}) {
  const adapters = new Map(Object.entries({
    'aws-s3-plist': createS3Adapter(),
    github: createGithubAdapter(),
    local: createLocalAdapter(),
    ...extra
  }));
  return provider => {
    const adapter = adapters.get(provider);
    if (!adapter) throw problem('不支持的管理图床类型', 400);
    return adapter;
  };
}

export function cloudCapabilities(overrides = {}) {
  return {
    list: true, upload: true, download: true, preview: true, delete: true,
    createFolder: false, rename: false, move: false, recursiveDelete: false,
    metadata: false, signedUrl: false, paging: 'cursor', serverSort: false,
    serverSearch: false, modifiedTime: false, folders: true, ...overrides
  };
}

export function cloudPath(value, { empty = false, segment = false } = {}) {
  if (typeof value !== 'string' || (!value && !empty) ||
      Buffer.byteLength(value) > 4096 || /[\u0000-\u001f\u007f]/u.test(value) ||
      (segment && value.includes('/')) ||
      (value && value.split('/').some(part => !part || part === '.' || part === '..'))) {
    throw problem('云端路径无效', 400);
  }
  try { encodeURIComponent(value); } catch { throw problem('云端路径无效', 400); }
  return value;
}

export const joinCloudPath = (...parts) => parts.filter(Boolean).join('/');
export const encodeCloudPath = path => path.split('/').map(encodeURIComponent).join('/');
export const parentCloudPath = path => path.slice(0, Math.max(0, path.lastIndexOf('/')));

export function newCloudPath(prefix = '', name) {
  return cloudPath(joinCloudPath(cloudPath(prefix, { empty: true }), cloudPath(name, { segment: true })));
}

export function destinationPath(item, target, rename) {
  return rename ? newCloudPath(parentCloudPath(item.path), target) : cloudPath(target);
}

export function cloudItem(profile, path, { kind = 'file', size = null, modifiedAt = null, identity = null, transport = 'stream', publicPath = path, usePublicPreview = true } = {}) {
  const url = kind === 'file' && profile.publicUrl
    ? profile.publicUrl.replace(/\/+$/, '') + '/' + encodeCloudPath(publicPath)
    : null;
  return {
    id: seal('item', [profile.id, profile.revision ?? null, path, kind, identity, profile.provider ?? null]),
    name: path.split('/').at(-1), path, kind, size, modifiedAt, url,
    preview: kind === 'folder' ? 'none' : url && usePublicPreview ? 'public' : transport
  };
}

function unpack(token, maxLength) {
  if (typeof token !== 'string' || token.length > maxLength || !/^[A-Za-z0-9_-]+$/.test(token)) throw new Error();
  const bytes = Buffer.from(token, 'base64url');
  if (bytes.toString('base64url') !== token) throw new Error();
  return JSON.parse(bytes.toString());
}

export function objectIdentity(profile, item) {
  try {
    const data = unseal('item', item.id);
    if (!Array.isArray(data) || data.length !== 6 || data[0] !== profile.id ||
        data[1] !== (profile.revision ?? null) || data[2] !== item.path || data[5] !== (profile.provider ?? null) ||
        data[3] !== item.kind || !['file', 'folder'].includes(item.kind)) throw new Error();
    return data[4];
  } catch { throw problem('文件标识无效，请刷新列表', 400); }
}

export function paging(profile, prefix, cursor, limit = 100, validate = cloudPath) {
  validate(prefix, { empty: true });
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw problem('分页大小无效', 400);
  const scope = [profile.id, profile.revision ?? null, prefix];
  let position;
  if (cursor != null) {
    try {
      const data = unseal('cursor', cursor);
      if (JSON.stringify(data.slice(0, 3)) !== JSON.stringify(scope) ||
          data.length !== 4 || typeof data[3] !== 'string' || !data[3]) throw new Error();
      position = data[3];
    } catch { throw problem('分页游标无效', 400); }
  }
  return {
    limit, position,
    next: value => value ? seal('cursor', [...scope, value]) : null
  };
}

export function remoteSignal(signal, milliseconds = 120_000) {
  const timeout = AbortSignal.timeout(milliseconds);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export function managedStream(body, signal, close = () => {}) {
  if (!body) {
    close();
    throw problem('存储服务未返回文件内容', 502);
  }
  const stream = typeof body.getReader === 'function' ? Readable.fromWeb(body) : body;
  stream.once('close', close);
  if (signal) addAbortSignal(signal, stream);
  return stream;
}

export function publicPreview(item) {
  return { stream: null, url: item.url };
}

export function unsupported() {
  throw problem('存储服务不支持此操作', 409);
}
