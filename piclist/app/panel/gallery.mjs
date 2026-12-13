import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { atomicWrite, problem } from './config-store.mjs';

const imageTypes = new Map(Object.entries({
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon', svg: 'image/svg+xml',
  heic: 'image/heic', heif: 'image/heif', tif: 'image/tiff', tiff: 'image/tiff'
}));
const imageType = name => imageTypes.get(name?.split('.').pop().toLowerCase());

function fileName(url) {
  const name = url.split(/[?#]/)[0].split(/[/\\]/).pop() || '图片';
  try { return decodeURIComponent(name); } catch { return name; }
}

function cachePath(value) {
  const match = /^http:\/\/localhost:36699\/(local|sftpplist|webdavplist)\/([a-f0-9]{64})\/(.+)$/.exec(value);
  if (!match) return undefined;
  try {
    const parts = match[3].split('/').map(decodeURIComponent);
    if (parts.some(part => !part || part === '.' || part === '..' || /[/\\:\x00]/.test(part))) return undefined;
    return [match[1], match[2], ...parts];
  } catch { return undefined; }
}

function publicItem(item) {
  const { id, url, at, name, provider, remote, cache, deletedAt } = item;
  return { id, url, at, name, provider, deletedAt, canDelete: !!remote && !deletedAt,
    hasLocalPreview: !!cache, hasSignedPreview: remote?.provider === 'aws-s3-plist' };
}

function sameObject(first, second) {
  return first?.provider === second.provider && first.key === second.key &&
    JSON.stringify(first.target) === JSON.stringify(second.target) &&
    (second.sha ? first.sha === second.sha : second.versionId ? first.versionId === second.versionId :
      !first.versionId && first.etag === second.etag);
}

export function createGallery({ dataDir, readHistory, cloud }) {
  const file = join(dataDir, 'fnos-gallery.json');
  const pending = new Map();
  let queue = Promise.resolve();
  function enqueue(run) {
    const operation = queue.catch(() => {}).then(run);
    queue = operation;
    return operation;
  }

  function add(entries) {
    return entries.flatMap(entry => {
      if (typeof entry?.url !== 'string' || !entry.url.trim()) return [];
      const name = entry.name || fileName(entry.url);
      if (!imageType(name) && !imageType(fileName(entry.url))) return [];
      const cache = cachePath(entry.cache);
      return [{ id: randomUUID(), url: entry.url, name, at: entry.at || new Date().toISOString(),
        provider: entry.provider, cache, remote: entry.remote }];
    });
  }

  async function write(items) {
    await mkdir(dataDir, { recursive: true });
    await atomicWrite(file, JSON.stringify(items) + '\n');
  }

  async function read() {
    try { return JSON.parse(await readFile(file, 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const items = add(await readHistory());
      await write(items);
      return items;
    }
  }

  return {
    record: entries => enqueue(async () => {
      const added = add(entries);
      if (added.length) await write([...added, ...await read()]);
    }),
    list: () => enqueue(async () => (await read()).map(publicItem)),
    async remove(id) {
      const item = await enqueue(async () => (await read()).find(entry => entry.id === id));
      if (!item) throw problem('图片记录不存在', 404);
      if (item.deletedAt) return { ok: true };
      if (!item.remote || !cloud) throw problem('这张图片没有可用于云端删除的对象标识', 409);
      const { provider, target, key, sha, versionId, etag } = item.remote;
      const identity = JSON.stringify([provider, target, key, sha || versionId || etag]);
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
      if (!item || item.deletedAt) throw problem('图片预览不存在', 404);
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
