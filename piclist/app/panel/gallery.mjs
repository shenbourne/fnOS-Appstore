import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { atomicWrite, problem } from './config-store.mjs';

const imageTypes = new Map(Object.entries({
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon', svg: 'image/svg+xml',
  heic: 'image/heic', heif: 'image/heif', tif: 'image/tiff', tiff: 'image/tiff'
}));
const imageType = name => imageTypes.get(name?.split('.').pop().toLowerCase());

function fileName(url) {
  let name = url.split(/[?#]/)[0].split(/[/\\]/).pop();
  try { name = decodeURIComponent(name); } catch { /* Keep the original spelling. */ }
  return validText(name) ? name : '上传文件';
}

const validCacheSegment = part => typeof part === 'string' && part.length > 0 &&
  part !== '.' && part !== '..' && !/[/\\:\x00]/.test(part);

function cachePath(value) {
  if (typeof value !== 'string') return undefined;
  const match = /^http:\/\/localhost:36699\/(local|sftpplist|webdavplist)\/([a-f0-9]{64})\/(.+)$/.exec(value);
  if (!match) return undefined;
  try {
    const parts = match[3].split('/').map(decodeURIComponent);
    if (!parts.every(validCacheSegment)) return undefined;
    return [match[1], match[2], ...parts];
  } catch { return undefined; }
}

const isImage = item => !!(imageType(item.name) || imageType(fileName(item.url)));

function publicItem(item) {
  const { id, url, at, name, provider, remote, cache, deletedAt } = item;
  return { id, url, at, name, provider, deletedAt, canDelete: !!remote && !deletedAt,
    hasLocalPreview: !!cache && isImage(item), hasSignedPreview: isImage(item) && remote?.provider === 'aws-s3-plist' };
}

function compatibleEtag(first, second) {
  return !first.etag || !second.etag || first.etag === second.etag;
}

function sameObject(first, second) {
  if (first?.provider !== second.provider || first.key !== second.key ||
      !isDeepStrictEqual(first.target, second.target)) return false;
  if (second.sha) return first.sha === second.sha;
  if (second.versionId) return first.versionId === second.versionId && compatibleEtag(first, second);
  return !first.versionId && first.etag === second.etag;
}

const queues = new Map();
const validText = value => typeof value === 'string' && !!value.trim();
const validUrl = entry => validText(entry?.url);

function validStoredItem(item, legacy) {
  if (!validUrl(item) || !validText(item.at) || !Number.isFinite(Date.parse(item.at))) return false;
  if ((!legacy || item.id !== undefined) && !validText(item.id)) return false;
  if ((!legacy || item.name !== undefined) && !(legacy ? typeof item.name === 'string' : validText(item.name))) return false;
  if (['provider', 'deletedAt'].some(key => item[key] !== undefined && !validText(item[key]))) return false;
  if (item.cache !== undefined && (!Array.isArray(item.cache) ||
      !item.cache.every(validCacheSegment))) return false;
  const remote = item.remote;
  return remote === undefined || !!(remote && validText(remote.provider) && validText(remote.profileId) &&
    validText(remote.key) && remote.target && typeof remote.target === 'object' &&
    !Array.isArray(remote.target) &&
    ['sha', 'versionId', 'etag'].some(key => validText(remote[key])) &&
    ['sha', 'versionId', 'etag'].every(key => remote[key] === undefined || validText(remote[key])));
}

async function readItems(file, legacy = false) {
  let source;
  try { source = await readFile(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }

  let items;
  try { items = JSON.parse(source); }
  catch { throw new Error('Invalid PicList upload history JSON: ' + file); }
  if (!Array.isArray(items) || items.some(item => !validStoredItem(item, legacy))) {
    throw new Error('Invalid PicList upload history: ' + file);
  }
  return items;
}

function compatibleLegacyItems(first, second) {
  const { remote: left } = first, { remote: right } = second;
  const protectedFields = ['remote', 'cache', 'deletedAt'];
  if (first.url !== second.url && protectedFields.some(key => first[key] || second[key])) return false;
  if (first.provider && second.provider && first.provider !== second.provider) return false;
  if (first.cache && second.cache && !isDeepStrictEqual(first.cache, second.cache)) return false;
  if (!left || !right) return !(first.deletedAt && !left && right || second.deletedAt && !right && left);
  return left.provider === right.provider && left.profileId === right.profileId && left.key === right.key &&
    isDeepStrictEqual(left.target, right.target) && left.sha === right.sha && left.versionId === right.versionId &&
    compatibleEtag(left, right);
}

function mergeLegacy(gallery, history) {
  const byId = new Map(), byUpload = new Map(), galleryProviders = new Map();
  const urlAndTime = item => JSON.stringify([item.url, Date.parse(item.at)]);
  for (const item of gallery) {
    const key = urlAndTime(item);
    const providers = galleryProviders.get(key) || new Set();
    providers.add(item.provider);
    galleryProviders.set(key, providers);
  }

  const entries = [...gallery, ...history];
  const parent = entries.map((_, index) => index);
  function root(index) {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]];
      index = parent[index];
    }
    return index;
  }
  function merge(first, second) {
    first = root(first);
    second = root(second);
    if (first === second) return true;
    const earliest = Math.min(first, second), latest = Math.max(first, second);
    const retained = entries[earliest], duplicate = entries[latest];
    if (!compatibleLegacyItems(retained, duplicate)) return false;
    for (const field of ['name', 'provider', 'cache', 'remote', 'deletedAt']) {
      if (retained[field] === undefined) retained[field] = duplicate[field];
    }
    if (retained.remote && duplicate.remote?.etag && !retained.remote.etag) {
      retained.remote = { ...retained.remote, etag: duplicate.remote.etag };
    }
    parent[latest] = earliest;
    return true;
  }

  const uploadKeys = entries.map((item, index) => {
    const key = urlAndTime(item);
    const providers = galleryProviders.get(key);
    // Old proxy history had no provider. A single exact gallery match supplies it.
    const provider = item.provider ?? (index >= gallery.length && providers?.size === 1
      ? providers.values().next().value : undefined);
    return JSON.stringify([key, provider]);
  });

  // Resolve stable IDs first so a tuple match cannot hide a conflict under an ID.
  entries.forEach((item, index) => {
    if (!item.id) return;
    const previous = byId.get(item.id);
    if (previous === undefined) byId.set(item.id, index);
    else if (!merge(previous, index)) throw new Error('Conflicting legacy PicList gallery records share an ID');
  });

  uploadKeys.forEach((key, index) => {
    const candidates = byUpload.get(key) || [];
    for (const candidate of candidates) merge(candidate, index);
    if (!candidates.some(candidate => root(candidate) === root(index))) candidates.push(index);
    byUpload.set(key, candidates);
  });

  return entries.filter((_, index) => root(index) === index).map(item => ({
    ...item, id: item.id || randomUUID(), name: validText(item.name) ? item.name : fileName(item.url)
  })).sort((first, second) => Date.parse(second.at) - Date.parse(first.at));
}

export function createUploadHistory({ dataDir, cloud }) {
  const file = resolve(dataDir, 'fnos-upload-history-v2.json');
  const pending = new Map();
  function enqueue(run) {
    const operation = (queues.get(file) || Promise.resolve()).catch(() => {}).then(run);
    queues.set(file, operation);
    const clear = () => { if (queues.get(file) === operation) queues.delete(file); };
    operation.then(clear, clear);
    return operation;
  }

  async function write(items) {
    if (items.some(item => !validStoredItem(item, false))) throw new Error('Invalid PicList upload history write');
    await mkdir(dataDir, { recursive: true });
    await atomicWrite(file, JSON.stringify(items) + '\n');
  }

  async function read() {
    const current = await readItems(file);
    if (current) return current;
    const [history, gallery] = await Promise.all([
      readItems(join(dataDir, 'fnos-upload-history.json'), true),
      readItems(join(dataDir, 'fnos-gallery.json'), true)
    ]);
    const items = mergeLegacy(gallery || [], history || []);
    await write(items);
    return items;
  }

  return {
    record: entries => enqueue(async () => {
      const at = new Date().toISOString();
      const added = entries.filter(validUrl).map(entry => ({
        id: randomUUID(), url: entry.url, name: validText(entry.name) ? entry.name : fileName(entry.url),
        at: entry.at ?? at, provider: entry.provider, cache: cachePath(entry.cache), remote: entry.remote
      })).filter(item => validStoredItem(item, false));
      if (added.length) await write([...added, ...await read()]);
    }),
    list: ({ cursor, limit, search, provider } = {}) => enqueue(async () => {
      const maximum = Number(limit ?? 50);
      const pageSize = Number.isNaN(maximum) ? 50 : Math.min(100, Math.max(1, Math.trunc(maximum)));
      const query = search?.trim().toLowerCase();
      const matches = (await read()).filter(item =>
        (!provider || item.provider === provider) &&
        (!query || item.name.toLowerCase().includes(query) || item.url.toLowerCase().includes(query)));
      const offset = cursor ? matches.findIndex(item => item.id === cursor) + 1 : 0;
      if (cursor && !offset) throw problem('无效的上传记录分页游标');
      const page = matches.slice(offset, offset + pageSize);
      return {
        items: page.map(publicItem),
        nextCursor: offset + page.length < matches.length ? page.at(-1).id : null,
        total: matches.length
      };
    }),
    listImages: () => enqueue(async () => (await read()).filter(isImage).map(publicItem)),
    async remove(id) {
      const item = await enqueue(async () => (await read()).find(entry => entry.id === id));
      if (!item) throw problem('图片记录不存在', 404);
      if (item.deletedAt) return { ok: true };
      if (!item.remote || !cloud) throw problem('这张图片没有可用于云端删除的对象标识', 409);
      const { provider, profileId, target, key, sha, versionId, etag } = item.remote;
      const identity = JSON.stringify([provider, profileId, target, key, sha, versionId, etag]);
      if (pending.has(identity)) return pending.get(identity);
      const operation = (async () => {
        await cloud.remove(item.remote);
        return enqueue(async () => {
          const items = await read();
          const at = new Date().toISOString();
          for (const entry of items) {
            if (!entry.deletedAt && sameObject(entry.remote, item.remote)) entry.deletedAt = at;
          }
          await write(items);
          return { ok: true };
        });
      })();
      pending.set(identity, operation);
      try {
        return await operation;
      } finally {
        pending.delete(identity);
      }
    },
    async preview(id) {
      const item = await enqueue(async () => (await read()).find(entry => entry.id === id));
      if (!item || item.deletedAt || !isImage(item)) throw problem('图片预览不存在', 404);
      if (item.cache) {
        try {
          const root = await realpath(join(dataDir, 'imgTemp'));
          const path = await realpath(join(root, ...item.cache));
          const location = relative(root, path);
          const type = imageType(path);
          if (location && !location.startsWith('..' + sep) && location !== '..' && !isAbsolute(location) &&
              type && type !== 'image/svg+xml') {
            const handle = await open(path, 'r');
            try {
              const info = await handle.stat();
              if (info.isFile()) return { stream: handle.createReadStream(), length: info.size, type };
            } catch (error) {
              await handle.close();
              throw error;
            }
            await handle.close();
          }
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      if (item.remote?.provider === 'aws-s3-plist' && cloud) return { url: await cloud.preview(item.remote) };
      throw problem('图片预览不可用', 404);
    }
  };
}
