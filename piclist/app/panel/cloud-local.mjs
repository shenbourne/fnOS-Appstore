import { closeSync, constants, fstatSync, openSync, statfsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { addAbortSignal } from 'node:stream';
import { problem } from './config-store.mjs';
import {
  cloudCapabilities, cloudItem, cloudPath, destinationPath, joinCloudPath, newCloudPath,
  objectIdentity, paging, parentCloudPath
} from './cloud-adapter.mjs';

const stagingName = '.piclist-cloud-staging';
const noFollow = constants.O_NOFOLLOW;
const pathOnly = constants.O_PATH ?? 0o10000000;
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | noFollow;
const statOptions = { bigint: true };
const escape = () => problem('本地路径超出管理根目录或经过符号链接', 400);
const conflict = () => problem('文件已变化或目标已存在，请刷新列表', 409);
const unavailable = () => problem('本地图床要求 Linux procfs 目录句柄支持', 409);
const folderUnsupported = () => problem('本地图床无法安全地移动、重命名或删除目录', 409);
const fdPath = handle => '/proc/self/fd/' + handle.fd;
const entryPath = (handle, name) => fdPath(handle) + '/' + name;
const basename = path => path.split('/').at(-1);
const sameInode = (first, second) => first.dev === second.dev && first.ino === second.ino &&
  first.birthtimeNs === second.birthtimeNs;

function hasDirectoryHandles() {
  if (process.platform !== 'linux' || !noFollow || !constants.O_DIRECTORY) return false;
  let directory;
  let link;
  try {
    if (statfsSync('/proc/self/fd').type !== 0x9fa0) return false;
    directory = openSync('/', directoryFlags);
    link = openSync(fdPath({ fd: directory }), pathOnly | noFollow);
    return fstatSync(link).isSymbolicLink();
  }
  catch { return false; }
  finally {
    if (link !== undefined) closeSync(link);
    if (directory !== undefined) closeSync(directory);
  }
}

function localPath(path) {
  cloudPath(path, { empty: true });
  if (path.split('/').some(part => /[\\:]/.test(part) || part === stagingName ||
      part.startsWith('.piclist-cloud-upload-'))) throw escape();
  return path;
}

async function openDirectory(path) {
  try { return await fs.open(path, directoryFlags); }
  catch (error) {
    if (error.code === 'ELOOP' || error.code === 'ENOTDIR') throw escape();
    throw error;
  }
}

async function walkDirectory(start, parts) {
  let parent = start;
  try {
    for (const part of parts) {
      const child = await openDirectory(entryPath(parent, part));
      if (parent !== start) await parent.close();
      parent = child;
    }
    return parent;
  } catch (error) {
    if (parent !== start) await parent.close();
    throw error;
  }
}

function directoryParts(path) {
  return path ? path.split('/') : [];
}

const version = info => [
  String(info.dev), String(info.ino), String(info.birthtimeNs),
  info.isFile() ? String(info.mtimeNs) : null, info.isFile() ? String(info.size) : null
];

function localItem(profile, path, info, parentInfo) {
  return cloudItem(profile, path, {
    kind: info.isDirectory() ? 'folder' : 'file',
    size: info.isFile() ? Number(info.size) : null,
    modifiedAt: info.mtime.toISOString(),
    identity: [version(parentInfo), version(info)],
    publicPath: joinCloudPath(profile.values.webPath?.replace(/^\/+|\/+$/g, ''), path),
    usePublicPreview: false
  });
}

function expectFile(info, identity) {
  if (!info.isFile() || JSON.stringify(identity) !== JSON.stringify(version(info))) throw conflict();
}

async function selectedFile(parent, name, identity) {
  const [parentVersion, fileVersion] = identity;
  if (JSON.stringify(parentVersion) !== JSON.stringify(version(await parent.stat(statOptions)))) throw conflict();
  const file = await fs.open(entryPath(parent, name), pathOnly | noFollow);
  try {
    const info = await file.stat(statOptions);
    if (info.isSymbolicLink()) throw escape();
    expectFile(info, fileVersion);
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function pinnedEntry(path, handle) {
  const info = await handle.stat(statOptions);
  if (!sameInode(info, await fs.lstat(path, statOptions))) throw conflict();
  return info;
}

async function withStaging(root, operation) {
  const path = entryPath(root, stagingName);
  await fs.mkdir(path, { mode: 0o700 }).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  const staging = await openDirectory(path);
  try {
    const info = await staging.stat();
    if (info.uid !== process.geteuid() || (info.mode & 0o077) !== 0) {
      throw problem('本地暂存目录必须仅允许面板用户访问', 409);
    }
    const name = '.piclist-cloud-upload-' + randomBytes(16).toString('hex');
    return await operation({
      path: entryPath(staging, name),
      recoveryPath: stagingName + '/' + name
    });
  } finally { await staging.close(); }
}

async function cleanStagedFile(slot, file) {
  await pinnedEntry(slot.path, file).catch(() => {
    throw problem('暂存条目已变化，请检查 ' + slot.recoveryPath, 409);
  });
  await fs.unlink(slot.path);
}

async function withIsolatedFile(root, parent, name, identity, signal, verify, operation) {
  const source = entryPath(parent, name);
  const selected = await selectedFile(parent, name, identity);
  try {
    return await withStaging(root, async slot => {
      const reserved = await fs.open(slot.path, 'wx', 0o600);
      let staged = reserved;
      try {
        await verify();
        expectFile(await selected.stat(statOptions), identity[1]);
        signal?.throwIfAborted();
        await fs.rename(source, slot.path);
        staged = null;
        try { staged = await fs.open(slot.path, pathOnly | noFollow); }
        catch {
          throw problem('无法确认隔离条目，已保留在 ' + slot.recoveryPath, 409);
        }
        try {
          await verify();
          const info = await pinnedEntry(slot.path, staged);
          if (!sameInode(info, await selected.stat(statOptions))) throw conflict();
          expectFile(info, identity[1]);
          signal?.throwIfAborted();
          return await operation(slot.path, info);
        } catch (error) {
          try {
            await pinnedEntry(slot.path, staged);
            await fs.link(slot.path, source);
          } catch {
            const retained = staged;
            staged = null;
            await retained.close();
            throw problem('无法无覆盖地恢复源条目，已保留在 ' + slot.recoveryPath, 409);
          }
          throw error;
        }
      } finally {
        try {
          if (staged) await cleanStagedFile(slot, staged);
        } finally {
          try { if (staged !== reserved) await staged?.close(); }
          finally { await reserved.close(); }
        }
      }
    });
  } finally { await selected.close(); }
}

export function createLocalAdapter() {
  const supported = hasDirectoryHandles();
  const rootAnchors = new Map();
  const mapped = operation => async args => {
    if (!supported) throw unavailable();
    args.signal?.throwIfAborted();
    try { return await operation(args); }
    catch (error) {
      if (error.status || error.name === 'AbortError') throw error;
      if (error.code === 'ENOENT') throw problem('本地文件或目录不存在', 404);
      if (error.code === 'ELOOP') throw escape();
      if (error.code === 'EXDEV') throw problem('本地暂存、源和目标必须位于同一文件系统', 409);
      if (['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR'].includes(error.code)) throw conflict();
      throw problem('本地文件操作失败，请检查目录权限与文件系统是否支持硬链接', 502);
    }
  };

  async function withRoot(profile, operation) {
    const configured = profile.values.baseDir;
    if (typeof configured !== 'string' || !configured.startsWith('/') || configured.startsWith('//')) throw escape();
    const parts = directoryParts(localPath(configured.slice(1).replace(/\/+$/, '')));
    const systemRoot = await openDirectory('/');
    let root = systemRoot;
    try {
      root = await walkDirectory(systemRoot, parts);
      const info = await root.stat(statOptions);
      const known = rootAnchors.get(profile.id);
      if (known?.revision === profile.revision && known?.configured === configured &&
          !sameInode(info, known.info)) throw escape();
      rootAnchors.set(profile.id, { revision: profile.revision, configured, info });
      const verifyRoot = async () => {
        let current;
        try { current = await walkDirectory(systemRoot, parts); }
        catch (error) { if (error.code === 'ENOENT' || error.status === 400) throw conflict(); throw error; }
        try {
          if (!sameInode(info, await current.stat(statOptions))) throw conflict();
        } finally { if (current !== systemRoot) await current.close(); }
      };
      return await operation(root, verifyRoot);
    } finally {
      if (root !== systemRoot) await root.close();
      await systemRoot.close();
    }
  }

  async function withDirectory(root, path, operation) {
    const parts = directoryParts(path);
    const parent = await walkDirectory(root, parts);
    try {
      const verify = async () => {
        let current;
        try { current = await walkDirectory(root, parts); }
        catch (error) { if (error.code === 'ENOENT' || error.status === 400) throw conflict(); throw error; }
        try {
          if (!sameInode(await current.stat(statOptions), await parent.stat(statOptions))) throw conflict();
        } finally { if (current !== root) await current.close(); }
      };
      return await operation(parent, verify);
    } finally { if (parent !== root) await parent.close(); }
  }

  const read = mapped(async ({ profile, item, signal }) => {
    const path = cloudPath(localPath(item.path));
    const identity = objectIdentity(profile, item);
    if (item.kind !== 'file') throw problem('请选择文件');
    return withRoot(profile, root => withDirectory(root, parentCloudPath(path), async parent => {
      const selected = await selectedFile(parent, basename(path), identity);
      try {
        signal?.throwIfAborted();
        const file = await fs.open(fdPath(selected), constants.O_RDONLY);
        try {
          const info = await file.stat(statOptions);
          expectFile(info, identity[1]);
          signal?.throwIfAborted();
          return { stream: file.createReadStream({ signal }), length: Number(info.size) };
        } catch (error) { await file.close(); throw error; }
      } finally { await selected.close(); }
    }));
  });

  const relocate = rename => mapped(async ({ profile, item, target, signal }) => {
    const sourcePath = cloudPath(localPath(item.path));
    const identity = objectIdentity(profile, item);
    if (item.kind === 'folder') throw folderUnsupported();
    const destination = localPath(destinationPath(item, target, rename));
    if (sourcePath === destination) throw conflict();
    return withRoot(profile, (root, verifyRoot) => withDirectory(root, parentCloudPath(sourcePath), (source, verifySource) =>
      withDirectory(root, parentCloudPath(destination), async (parent, verifyDestination) => {
        const parentInfo = await parent.stat(statOptions);
        return withIsolatedFile(root, source, basename(sourcePath), identity, signal, async () => {
          await verifyRoot();
          await verifySource();
          await verifyDestination();
        }, async (isolated, info) => {
          const result = localItem(profile, destination, info, parentInfo);
          await fs.link(isolated, entryPath(parent, basename(destination)));
          return result;
        });
      })));
  });

  return {
    capabilities: () => cloudCapabilities({
      list: supported, upload: supported, download: supported, preview: supported, delete: supported,
      createFolder: supported, rename: supported, move: supported, modifiedTime: supported,
      metadata: supported, folders: supported, renameFolder: false, moveFolder: false, deleteFolder: false
    }),
    list: mapped(async ({ profile, prefix = '', cursor, limit, signal }) => {
      const page = paging(profile, localPath(prefix), cursor, limit);
      return withRoot(profile, root => withDirectory(root, prefix, async directory => {
        const parentInfo = await directory.stat(statOptions);
        const names = [];
        for await (const entry of await fs.opendir(fdPath(directory))) {
          signal?.throwIfAborted();
          if ((!entry.isFile() && !entry.isDirectory()) || (page.position && entry.name <= page.position)) continue;
          try { localPath(entry.name); } catch { continue; }
          names.push(entry.name);
          names.sort();
          if (names.length > page.limit + 1) names.pop();
        }
        const more = names.length > page.limit;
        if (more) names.pop();
        const items = [];
        for (const name of names) {
          signal?.throwIfAborted();
          try {
            const info = await fs.lstat(entryPath(directory, name), statOptions);
            if (info.isFile() || info.isDirectory()) {
              items.push(localItem(profile, joinCloudPath(prefix, name), info, parentInfo));
            }
          } catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        return { items, nextCursor: page.next(more ? names.at(-1) : null) };
      }));
    }),
    upload: mapped(async ({ profile, prefix = '', name, stream, size, signal }) => {
      const path = localPath(newCloudPath(prefix, name));
      if (!Number.isSafeInteger(size) || size < 0) throw problem('上传大小无效');
      return withRoot(profile, (root, verifyRoot) => withDirectory(root, prefix, (parent, verify) => withStaging(root, async slot => {
        const file = await fs.open(slot.path, 'wx', 0o600);
        try {
          let remaining = size;
          const input = signal ? addAbortSignal(signal, stream) : stream;
          for await (const chunk of input) {
            signal?.throwIfAborted();
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            remaining -= bytes.length;
            if (remaining < 0) throw problem('上传数据与声明大小不一致');
            for (let offset = 0; offset < bytes.length;) {
              const { bytesWritten } = await file.write(bytes, offset, bytes.length - offset);
              if (!bytesWritten) throw problem('本地暂存写入未完成', 502);
              offset += bytesWritten;
            }
          }
          signal?.throwIfAborted();
          if (remaining !== 0) throw problem('上传数据与声明大小不一致');
          const parentInfo = await parent.stat(statOptions);
          await verifyRoot();
          await verify();
          const info = await pinnedEntry(slot.path, file);
          const result = localItem(profile, path, info, parentInfo);
          signal?.throwIfAborted();
          await fs.link(slot.path, entryPath(parent, name));
          return result;
        } finally {
          stream.destroy?.();
          try { await cleanStagedFile(slot, file); }
          finally { await file.close(); }
        }
      })));
    }),
    download: read,
    preview: read,
    createFolder: mapped(async ({ profile, prefix = '', target, signal }) => {
      const path = localPath(newCloudPath(prefix, target));
      return withRoot(profile, (root, verifyRoot) => withDirectory(root, prefix, async (parent, verify) => {
        const destination = entryPath(parent, target);
        const parentInfo = await parent.stat(statOptions);
        await verifyRoot();
        await verify();
        signal?.throwIfAborted();
        await fs.mkdir(destination, { mode: 0o700 });
        const directory = await openDirectory(destination);
        try { return localItem(profile, path, await directory.stat(statOptions), parentInfo); }
        finally { await directory.close(); }
      }));
    }),
    rename: relocate(true),
    move: relocate(false),
    remove: mapped(async ({ profile, item, signal }) => {
      const path = cloudPath(localPath(item.path));
      const identity = objectIdentity(profile, item);
      if (item.kind === 'folder') throw folderUnsupported();
      return withRoot(profile, (root, verifyRoot) => withDirectory(root, parentCloudPath(path), (parent, verify) =>
        withIsolatedFile(root, parent, basename(path), identity, signal, async () => {
          await verifyRoot();
          await verify();
          signal?.throwIfAborted();
        }, async () => ({ ok: true }))));
    })
  };
}
