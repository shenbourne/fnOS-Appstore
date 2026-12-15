import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { posix } from 'node:path';
import { addAbortSignal } from 'node:stream';
import { problem } from './config-store.mjs';
import { coreDependency } from './gallery-cloud.mjs';
import { validSftpFingerprint } from './cloud-config.mjs';
import {
  cloudCapabilities, cloudItem, cloudPath, destinationPath, joinCloudPath, newCloudPath,
  objectIdentity, paging, parentCloudPath
} from './cloud-adapter.mjs';

const tempPrefix = '.piclist-cloud-upload-';
const defaultTimeoutMs = 120_000;
const conflictCodes = new Set([4, 11, 18]);
const escape = () => problem('SFTP 路径超出管理根目录或经过符号链接', 400);
const conflict = () => problem('SFTP 文件已变化或目标已存在，请刷新列表', 409);
const timedOut = () => problem('SFTP 请求超时，请检查主机和目录响应', 504);
const missingFingerprint = () => problem('SFTP 主机指纹缺失或格式无效，请填写可信的 SHA256 指纹', 400);
const mismatchedFingerprint = () => problem('SFTP 主机指纹不匹配，已拒绝连接', 403);

function sftpRoot(profile) {
  const configured = String(profile.values.baseDir ?? '/').replace(/\\/g, '/');
  const root = posix.resolve('/', configured);
  if (!root.startsWith('/') || root.includes('\0')) throw escape();
  return root === '/' ? '' : root.replace(/\/+$/, '');
}

function relativePath(path) {
  if (/^\/|\\|:|\0/.test(path)) throw escape();
  cloudPath(path, { empty: true });
  return path;
}

function absolutePath(root, path) {
  relativePath(path);
  return '/' + [root.replace(/^\/+/, ''), path].filter(Boolean).join('/');
}

function sftpCode(error) {
  return error?.code ?? error?.errno;
}

async function readDirectory(connection, handle) {
  try {
    return await connection.call('readdir', handle);
  } catch (error) {
    if (sftpCode(error) === 1 || error?.status === 1) return null;
    throw error;
  }
}

function mapped(operation) {
  return async input => {
    input.signal?.throwIfAborted();
    try { return await operation(input); }
    catch (error) {
      if (error.status || error.name === 'AbortError') throw error;
      const code = sftpCode(error);
      if (code === 2) throw problem('SFTP 文件或目录不存在', 404);
      if (code === 3 || error.level === 'client-authentication' || /permission denied/i.test(error.message ?? '')) {
        throw problem('SFTP 权限不足或认证失败', error.level === 'client-authentication' ? 401 : 403);
      }
      throw problem('SFTP 操作失败，请检查连接和目录权限', 502);
    }
  };
}

function isFolder(attrs) {
  return attrs.isDirectory?.() ?? Boolean((attrs.mode & 0o170000) === 0o040000);
}

function isFile(attrs) {
  return attrs.isFile?.() ?? Boolean((attrs.mode & 0o170000) === 0o100000);
}

function isLink(attrs) {
  return attrs.isSymbolicLink?.() ?? Boolean((attrs.mode & 0o170000) === 0o120000);
}

function identityOf(attrs) {
  return [attrs.size ?? null, attrs.mtime ?? null, attrs.mode ?? null];
}

const sameIdentity = (left, right) => JSON.stringify(left) === JSON.stringify(right);

function itemFrom(profile, path, attrs) {
  const kind = isFolder(attrs) ? 'folder' : 'file';
  const modifiedAt = Number.isFinite(attrs.mtime) ? new Date(attrs.mtime * 1000).toISOString() : null;
  const publicBase = profile.values.webPath || profile.values.baseDir;
  return cloudItem(profile, path, {
    kind, size: kind === 'file' ? attrs.size ?? null : null, modifiedAt, identity: identityOf(attrs),
    publicPath: joinCloudPath(publicBase.replace(/^\/+|\/+$/g, ''), path)
  });
}

export class SftpCandidateWindow {
  constructor(limit, after = '') {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError('limit must be a positive integer');
    this.capacity = limit + 1;
    this.after = after;
    this.names = [];
    this.unique = new Set();
    this.peakSize = 0;
  }

  add(name) {
    if (typeof name !== 'string' || !name || (this.after && name <= this.after) || this.unique.has(name)) return false;
    if (this.names.length === this.capacity && name >= this.names.at(-1)) return false;
    let low = 0;
    let high = this.names.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.names[middle] < name) low = middle + 1;
      else high = middle;
    }
    this.names.splice(low, 0, name);
    this.unique.add(name);
    if (this.names.length > this.capacity) {
      this.unique.delete(this.names.pop());
    }
    this.peakSize = Math.max(this.peakSize, this.names.length);
    return true;
  }

  get size() {
    return this.names.length;
  }

  toArray() {
    return [...this.names];
  }
}

function expectIdentity(profile, item, attrs) {
  const identity = objectIdentity(profile, item);
  const kind = isFolder(attrs) ? 'folder' : 'file';
  if (!sameIdentity(identity, identityOf(attrs)) || item.kind !== kind) throw conflict();
}

function fingerprintMatches(key, expected) {
  if (!Buffer.isBuffer(key) && !(key instanceof Uint8Array)) return false;
  const actual = 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

async function realpathMatches(connection, absolute) {
  const value = await connection.call('realpath', absolute);
  if (typeof value !== 'string' || !value.startsWith('/')) throw escape();
  if (posix.resolve('/', value) !== posix.resolve('/', absolute)) throw escape();
  return value;
}

async function inspect(connection, root, path) {
  const parts = [
    ...(root ? root.split('/').filter(Boolean) : []),
    ...(path ? path.split('/') : [])
  ];
  const target = absolutePath(root, path);
  let current = '';
  let attrs = null;
  for (const part of parts) {
    current += '/' + part;
    attrs = await connection.call('lstat', current);
    if (isLink(attrs)) throw escape();
    await realpathMatches(connection, current);
    if (current !== target && !isFolder(attrs)) throw problem('SFTP 路径不是目录', 404);
  }
  if (!attrs) {
    attrs = await connection.call('lstat', '/');
    if (isLink(attrs) || !isFolder(attrs)) throw escape();
    await realpathMatches(connection, '/');
  }
  return attrs;
}

async function walk(connection, root, path, visit) {
  connection.checkAbort();
  const absolute = absolutePath(root, path);
  const attrs = await connection.call('lstat', absolute);
  if (isLink(attrs)) throw escape();
  await realpathMatches(connection, absolute);
  await visit(path, attrs, absolute);
  if (!isFolder(attrs)) return;
  const handle = await connection.call('opendir', absolute);
  try {
    for (;;) {
      connection.checkAbort();
      const entries = await readDirectory(connection, handle);
      if (!entries?.length) break;
      for (const entry of entries) {
        connection.checkAbort();
        if (entry.filename === '.' || entry.filename === '..') continue;
        try { cloudPath(entry.filename, { segment: true }); } catch { throw escape(); }
        const child = joinCloudPath(path, entry.filename);
        relativePath(child);
        if (entry.attrs && isLink(entry.attrs)) throw escape();
        await walk(connection, root, child, visit);
      }
    }
  } finally {
    await connection.call('close', handle).catch(() => {});
  }
}

async function exists(connection, path) {
  try {
    await connection.call('lstat', path);
    return true;
  } catch (error) {
    if (sftpCode(error) === 2) return false;
    throw error;
  }
}

async function renameNoOverwrite(connection, source, destination) {
  if (await exists(connection, destination)) throw conflict();
  try {
    await connection.call('rename', source, destination);
  } catch (error) {
    if (!conflictCodes.has(sftpCode(error))) throw error;
    let destinationExists = false;
    let sourceExists = false;
    try { destinationExists = await exists(connection, destination); } catch {}
    try { sourceExists = await exists(connection, source); } catch {}
    if (destinationExists || !sourceExists) throw conflict();
    throw error;
  }
  if (!(await exists(connection, destination)) || await exists(connection, source)) throw conflict();
}

async function cleanupStaged(connection, parent, temporary, expected) {
  try {
    const parentAttrs = await connection.call('lstat', parent);
    if (isLink(parentAttrs) || !isFolder(parentAttrs)) return;
    await realpathMatches(connection, parent);
    const attrs = await connection.call('lstat', temporary);
    if (isLink(attrs) || isFolder(attrs) || !sameIdentity(identityOf(attrs), expected)) return;
    await connection.call('unlink', temporary);
  } catch {}
}

async function openRead(connection, profile, item) {
  const path = cloudPath(item.path);
  const root = sftpRoot(profile);
  const attrs = await inspect(connection, root, path);
  if (isFolder(attrs)) throw problem('请选择文件', 400);
  expectIdentity(profile, item, attrs);
  const absolute = absolutePath(root, path);
  const handle = await connection.call('open', absolute, 'r');
  try {
    await realpathMatches(connection, absolute);
    const opened = await connection.call('fstat', handle);
    if (isLink(opened) || isFolder(opened) || !isFile(opened)) throw escape();
    if (!sameIdentity(identityOf(opened), identityOf(attrs))) throw conflict();
    const stream = connection.sftp.createReadStream(absolute, { handle, autoClose: true });
    return { stream, length: opened.size ?? null };
  } catch (error) {
    await connection.call('close', handle).catch(() => {});
    throw error;
  }
}

export function createSftpAdapter({ createSSH, timeoutMs = defaultTimeoutMs } = {}) {
  const makeClient = () => createSSH?.() ?? new (coreDependency('node-ssh-no-cpu-features').NodeSSH)();
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : defaultTimeoutMs;
  const run = (profile, signal, operation) => runConnection(makeClient, profile, signal, operation, limit);

  return {
    capabilities: () => cloudCapabilities({
      createFolder: true, rename: true, move: true, recursiveDelete: true,
      modifiedTime: true, metadata: true, paging: 'cursor'
    }),
    list: mapped(async ({ profile, prefix = '', cursor, limit: pageLimit, signal }) => {
      const page = paging(profile, prefix, cursor, pageLimit, relativePath);
      const root = sftpRoot(profile);
      return run(profile, signal, async connection => {
        const attrs = await inspect(connection, root, prefix);
        if (!isFolder(attrs)) throw problem('SFTP 路径不是目录', 404);
        const candidates = new SftpCandidateWindow(page.limit, page.position);
        const handle = await connection.call('opendir', absolutePath(root, prefix));
        try {
          for (;;) {
            connection.checkAbort();
            const entries = await readDirectory(connection, handle);
            if (!entries?.length) break;
            for (const entry of entries) {
              connection.checkAbort();
              if (entry.filename === '.' || entry.filename === '..') continue;
              if (entry.attrs && (isLink(entry.attrs) || (!isFolder(entry.attrs) && !isFile(entry.attrs)))) continue;
              try {
                cloudPath(entry.filename, { segment: true });
                relativePath(joinCloudPath(prefix, entry.filename));
              } catch { continue; }
              candidates.add(entry.filename);
            }
          }
        } finally {
          await connection.call('close', handle).catch(() => {});
        }
        const ordered = candidates.toArray();
        const selected = ordered.slice(0, page.limit);
        const items = [];
        for (const name of selected) {
          connection.checkAbort();
          const path = joinCloudPath(prefix, name);
          const child = await connection.call('lstat', absolutePath(root, path));
          if (!isLink(child) && (isFolder(child) || isFile(child))) items.push(itemFrom(profile, path, child));
        }
        return { items, nextCursor: page.next(ordered.length > page.limit ? selected.at(-1) : null) };
      });
    }),
    upload: mapped(async ({ profile, prefix = '', name, stream, size, signal }) => {
      const path = newCloudPath(prefix, name);
      if (!Number.isSafeInteger(size) || size < 0) throw problem('上传大小无效', 400);
      if (path.includes(tempPrefix)) throw escape();
      const root = sftpRoot(profile);
      return run(profile, signal, async connection => {
        await inspect(connection, root, parentCloudPath(path));
        const destination = absolutePath(root, path);
        if (await exists(connection, destination)) throw conflict();
        const parent = absolutePath(root, parentCloudPath(path));
        const temporary = absolutePath(root, joinCloudPath(parentCloudPath(path), tempPrefix + randomUUID()));
        let handle = null;
        let staged = null;
        let published = false;
        let failure = null;
        try {
          handle = await connection.call('open', temporary, 'wx');
          const input = addAbortSignal(connection.signal, stream);
          let received = 0;
          try {
            for await (const chunk of input) {
              connection.checkAbort();
              const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              if (received + data.length > size) throw problem('上传数据与声明大小不一致', 400);
              if (data.length) await connection.call('write', handle, data, 0, data.length, received);
              received += data.length;
            }
            if (received !== size) throw problem('上传数据与声明大小不一致', 400);
          } catch (error) {
            failure = error;
          }
          try { staged = identityOf(await connection.call('fstat', handle)); } catch {}
          try { await connection.call('close', handle); } catch (error) { failure ??= error; }
          handle = null;
          if (failure) throw failure;
          if (!staged) throw problem('SFTP 临时文件状态未知，未发布上传', 502);
          await renameNoOverwrite(connection, temporary, destination);
          published = true;
          const attrs = await connection.call('lstat', destination);
          if (isLink(attrs) || !isFile(attrs)) throw problem('SFTP 上传结果不可信', 502);
          return itemFrom(profile, path, attrs);
        } finally {
          if (handle) await connection.call('close', handle).catch(() => {});
          if (!published && staged) await cleanupStaged(connection, parent, temporary, staged);
        }
      });
    }),
    download: mapped(async ({ profile, item, signal }) => run(profile, signal,
      connection => openRead(connection, profile, item))),
    preview: mapped(async ({ profile, item, signal }) => {
      if (item.kind !== 'file') throw problem('请选择文件', 400);
      const root = sftpRoot(profile);
      return run(profile, signal, async connection => {
        const attrs = await inspect(connection, root, cloudPath(item.path));
        expectIdentity(profile, item, attrs);
        const fresh = itemFrom(profile, item.path, attrs);
        if (fresh.url) return { stream: null, url: fresh.url };
        return openRead(connection, profile, item);
      });
    }),
    createFolder: mapped(async ({ profile, prefix = '', target, signal }) => {
      const path = newCloudPath(prefix, target);
      const root = sftpRoot(profile);
      return run(profile, signal, async connection => {
        await inspect(connection, root, parentCloudPath(path));
        const absolute = absolutePath(root, path);
        if (await exists(connection, absolute)) throw conflict();
        try {
          await connection.call('mkdir', absolute);
        } catch (error) {
          if (conflictCodes.has(sftpCode(error)) && await exists(connection, absolute).catch(() => false)) throw conflict();
          throw error;
        }
        return itemFrom(profile, path, await connection.call('lstat', absolute));
      });
    }),
    rename: mapped(args => relocate(makeClient, args, true, limit)),
    move: mapped(args => relocate(makeClient, args, false, limit)),
    remove: mapped(async ({ profile, item, signal }) => {
      const path = cloudPath(item.path);
      const root = sftpRoot(profile);
      return run(profile, signal, async connection => {
        const attrs = await inspect(connection, root, path);
        expectIdentity(profile, item, attrs);
        const visited = [];
        await walk(connection, root, path, (relative, entry, absolute) => {
          visited.push({ relative, entry, absolute });
        });
        for (const entry of visited) {
          connection.checkAbort();
          const current = await connection.call('lstat', entry.absolute);
          if (isLink(current)) throw escape();
          if (!sameIdentity(identityOf(current), identityOf(entry.entry))) throw conflict();
        }
        for (const entry of visited.reverse()) {
          connection.checkAbort();
          const current = await connection.call('lstat', entry.absolute);
          if (isLink(current)) throw escape();
          if (!sameIdentity(identityOf(current), identityOf(entry.entry))) throw conflict();
          try {
            if (isFolder(current)) await connection.call('rmdir', entry.absolute);
            else await connection.call('unlink', entry.absolute);
          } catch (error) {
            if (conflictCodes.has(sftpCode(error))) throw conflict();
            throw error;
          }
        }
        return { ok: true };
      });
    })
  };
}

async function relocate(makeClient, { profile, item, target, signal }, renameOnly, timeoutMs) {
  const source = cloudPath(item.path);
  const path = destinationPath(item, target, renameOnly);
  if (path === source || (item.kind === 'folder' && path.startsWith(source + '/'))) throw conflict();
  return runConnection(makeClient, profile, signal, async connection => {
    const root = sftpRoot(profile);
    await inspect(connection, root, parentCloudPath(path));
    const attrs = await inspect(connection, root, source);
    expectIdentity(profile, item, attrs);
    const destination = absolutePath(root, path);
    if (await exists(connection, destination)) throw conflict();
    await renameNoOverwrite(connection, absolutePath(root, source), destination);
    const moved = await connection.call('lstat', destination);
    if (isLink(moved)) throw escape();
    return itemFrom(profile, path, moved);
  }, timeoutMs);
}

function connectionFor(ssh, sftp, controller, externalSignal, deadline) {
  const sources = externalSignal ? [controller.signal, externalSignal] : [controller.signal];
  const signal = AbortSignal.any(sources);
  const isTimedOut = () => deadline.timedOut && !externalSignal?.aborted;
  const abortError = () => {
    if (isTimedOut()) return timedOut();
    return externalSignal?.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' });
  };
  const checkAbort = () => {
    if (isTimedOut()) throw timedOut();
    externalSignal?.throwIfAborted();
  };
  const abortable = promise => new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      callback(value);
    };
    const onAbort = () => finish(reject, abortError());
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(value => finish(resolve, value), error => finish(reject, error));
  });
  const call = (method, ...args) => {
    checkAbort();
    return abortable(new Promise((resolve, reject) => {
      try {
        sftp[method](...args, (error, value) => error ? reject(error) : resolve(value));
      } catch (error) {
        reject(error);
      }
    }));
  };
  return { ssh, sftp, signal, call, checkAbort, abortable, timedOut: isTimedOut };
}

async function runConnection(makeClient, profile, externalSignal, operation, timeoutMs) {
  const fingerprint = profile.values.hostFingerprint;
  if (!validSftpFingerprint(fingerprint)) throw missingFingerprint();
  const ssh = makeClient(profile);
  const controller = new AbortController();
  const deadline = { timedOut: false };
  const timer = setTimeout(() => {
    deadline.timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();
  const initial = connectionFor(ssh, null, controller, externalSignal, deadline);
  const verifierState = { rejected: false };
  let disposed = false;
  let heldStream = null;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    ssh.dispose?.();
  };
  const clear = () => clearTimeout(timer);
  const abort = () => {
    clear();
    const reason = initial.timedOut() ? timedOut() :
      externalSignal?.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' });
    if (heldStream && !heldStream.destroyed) heldStream.destroy(reason);
    dispose();
  };
  if (initial.signal.aborted) abort();
  else initial.signal.addEventListener('abort', abort, { once: true });
  try {
    initial.checkAbort();
    await initial.abortable(ssh.connect({
      host: profile.values.host, port: profile.values.port || 22, username: profile.values.username,
      password: profile.values.password || undefined, privateKey: profile.values.privateKey || undefined,
      passphrase: profile.values.passphrase || undefined, readyTimeout: Math.min(20_000, timeoutMs),
      keepaliveInterval: 10_000,
      hostVerifier(key) {
        const matched = fingerprintMatches(key, fingerprint);
        if (!matched) verifierState.rejected = true;
        return matched;
      }
    }));
    initial.checkAbort();
    const sftp = await initial.abortable(ssh.requestSFTP());
    initial.checkAbort();
    const active = connectionFor(ssh, sftp, controller, externalSignal, deadline);
    const result = await operation(active);
    if (result?.stream) {
      heldStream = result.stream;
      const closed = () => {
        heldStream = null;
        clear();
        initial.signal.removeEventListener('abort', abort);
        dispose();
      };
      result.stream.once('close', closed);
      result.stream.once('error', closed);
      if (initial.signal.aborted) closed();
      return result;
    }
    clear();
    initial.signal.removeEventListener('abort', abort);
    dispose();
    return result;
  } catch (error) {
    clear();
    initial.signal.removeEventListener('abort', abort);
    dispose();
    if (verifierState.rejected) throw mismatchedFingerprint();
    throw error;
  }
}
