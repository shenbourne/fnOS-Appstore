import { createCloudAdapters, cloudItem, cloudPath, newCloudPath, objectIdentity, parentCloudPath, remoteSignal } from './cloud-adapter.mjs';
import { createSftpAdapter } from './cloud-sftp.mjs';
import { createWebdavAdapter } from './cloud-webdav.mjs';
import { cloudFailure } from './cloud-jobs.mjs';
import { problem } from './config-store.mjs';

export const MAX_CLOUD_FILE = 100 * 1024 * 1024;
export const MAX_CLOUD_DOWNLOAD = 10 * 1024 * 1024 * 1024;
export const MAX_UPLOAD_FILES = 16;
const actions = new Map([['createFolder', 'createFolder'], ['rename', 'rename'], ['move', 'move'], ['remove', 'delete']]);
const changed = () => problem('管理配置或文件身份已变化，请刷新列表', 409);
const unsupported = () => problem('存储服务不支持此操作', 409);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function abortRejection(signal) {
  if (!signal) return new Promise(() => {});
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

function retryParameter(input) {
  const hasRetry = isObject(input) && Object.hasOwn(input, 'retryJobId');
  if (!hasRetry) return false;
  if (typeof input.retryJobId !== 'string' || !input.retryJobId.trim()) {
    throw problem('retryJobId 不能为空', 400);
  }
  if (['id', 'item', 'path', 'kind'].some(name => input[name] !== undefined)) {
    throw problem('retryJobId 不能与下载对象参数同时使用', 400);
  }
  return true;
}

export function productionCloudAdapters() {
  return createCloudAdapters({ webdavplist: createWebdavAdapter(), sftpplist: createSftpAdapter() });
}

function bounded(value, limit) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > limit) throw problem('云端请求参数无效', 400);
  try { encodeURIComponent(value); } catch { throw problem('云端请求参数无效', 400); }
  return value;
}

function requireFields(input, fields) {
  if (!isObject(input) || Object.keys(input).some(field => !fields.includes(field))) throw problem('云端请求参数无效', 400);
}

function requireRevision(input) {
  if (!Object.hasOwn(input, 'revision') || typeof input.revision !== 'string' || !input.revision.trim()) {
    throw problem('管理配置版本无效', 400);
  }
  return bounded(input.revision, 200);
}

function prefixPath(profile, prefix = '') {
  return profile.provider === 'aws-s3-plist' ? bounded(prefix, 1024) : cloudPath(prefix, { empty: true });
}

function sourceItem(profile, item) {
  if (!isObject(item) || !['file', 'folder'].includes(item.kind) || !bounded(item.id, 32768)) throw problem('文件标识无效', 400);
  const path = bounded(item.path, profile.provider === 'aws-s3-plist' ? 1024 : 4096);
  const source = { path, kind: item.kind };
  try { return { ...source, identity: objectIdentity(profile, { ...source, id: item.id }) }; }
  catch { throw changed(); }
}

function externalUrl(value, { signed = false, publicUrl = '' } = {}) {
  let url;
  try {
    if (!/^https?:\/\//iu.test(value) || /[\s\u0000-\u001f\u007f\\]/u.test(value)) throw new Error();
    url = new URL(bounded(value, 16 * 1024));
    if (url.username || url.password || url.hash) throw new Error();
    if (signed) {
      if (!url.searchParams.has('X-Amz-Signature') || !url.searchParams.has('X-Amz-Expires')) throw new Error();
    } else {
      const base = new URL(publicUrl);
      if (url.origin !== base.origin || url.search || !url.pathname.startsWith(base.pathname.replace(/\/+$/u, '') + '/')) throw new Error();
    }
  } catch { throw problem('存储服务返回的访问地址无效', 502); }
  return url.href;
}

function publicItem(profile, item) {
  if (item.url) {
    try { item = { ...item, url: externalUrl(item.url, profile) }; }
    catch { item = { ...item, url: null, preview: item.preview === 'public' ? 'stream' : item.preview }; }
  }
  const { id, name, path, kind, size, modifiedAt, url, preview, displayOnly } = item;
  const capabilities = isObject(item.capabilities)
    ? Object.fromEntries(Object.entries(item.capabilities)
      .filter(([key, value]) => typeof value === 'boolean' && /^[A-Za-z][A-Za-z0-9]*$/.test(key))
      .slice(0, 32))
    : undefined;
  return {
    id, name, path, kind, size, modifiedAt, url, preview,
    ...(displayOnly ? { displayOnly: true } : {}),
    ...(capabilities && Object.keys(capabilities).length ? { capabilities } : {})
  };
}

export function createCloudManager({ configs, adapters, jobs }) {
  const writes = new Map();

  async function resolve(id, revision) {
    if (!bounded(id, 200) || revision !== undefined && !bounded(revision, 200)) throw problem('请选择管理配置', 400);
    const profile = await configs.resolve(id);
    if (revision !== undefined && profile.revision !== revision) throw changed();
    return { profile, adapter: adapters(profile.provider) };
  }

  async function invoke(adapter, action, args, milliseconds = 120_000) {
    const signal = remoteSignal(args.signal, milliseconds);
    try {
      signal.throwIfAborted();
      return await adapter[action]({ ...args, signal });
    } catch (error) { throw cloudFailure(signal.aborted ? signal.reason : error); }
  }

  function serialize(id, signal, operation) {
    const previous = writes.get(id) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(() => {
      signal?.throwIfAborted();
      return operation();
    });
    writes.set(id, pending);
    return pending.finally(() => { if (writes.get(id) === pending) writes.delete(id); });
  }

  function supports(adapter, action, source, recursive) {
    const capabilities = adapter.capabilities();
    if (!capabilities[action]) throw unsupported();
    if (source?.kind === 'folder') {
      if (capabilities[action + 'Folder'] === false || ['preview', 'download'].includes(action)) throw unsupported();
      if (action === 'delete' && capabilities.recursiveDelete && recursive !== true) {
        throw problem('请确认递归删除目录及其内容', 400);
      }
    }
  }

  async function prepareItem(input) {
    requireFields(input, ['id', 'revision', 'action', 'item', 'prefix', 'target', 'recursive', 'signal']);
    const { id, action, item, recursive } = input;
    const revision = requireRevision(input);
    const capability = actions.get(action);
    if (!capability || recursive !== undefined && (action !== 'remove' || typeof recursive !== 'boolean')) {
      throw problem('请选择有效的文件操作', 400);
    }
    const { profile, adapter } = await resolve(id, revision);
    const source = action === 'createFolder' ? undefined : sourceItem(profile, item);
    supports(adapter, capability, source, recursive);
    const prefix = action === 'createFolder' ? cloudPath(input.prefix ?? '', { empty: true }) : undefined;
    const target = action === 'remove' ? undefined : cloudPath(input.target, { segment: action !== 'move' });
    const path = source?.path ?? newCloudPath(prefix, target);
    return { profileId: id, revision: profile.revision, action, prefix, target, recursive, source, items: [{ path }] };
  }

  async function mutate(input, signal) {
    const { profileId, revision, action, prefix, target, recursive, source } = input;
    return serialize(profileId, signal, async () => {
      const { profile, adapter } = await resolve(profileId, revision);
      supports(adapter, actions.get(action), source, recursive);
      const item = source && cloudItem({ ...profile, publicUrl: '' }, source.path, source);
      return invoke(adapter, action, { profile, prefix, target, item, signal });
    });
  }

  async function prepareRead({ id, item }) {
    const { profile, adapter } = await resolve(id);
    const source = sourceItem(profile, item);
    if (source.kind !== 'file') throw problem('请选择文件', 400);
    return { profile, adapter, source };
  }

  async function read(adapter, profile, source, action, signal) {
    supports(adapter, action, source);
    const item = cloudItem({ ...profile, publicUrl: '' }, source.path, source);
    const result = await invoke(adapter, action, { profile, item, signal }, 30 * 60_000);
    if (action === 'preview' && result?.url) {
      result.stream?.destroy();
      const signed = !!adapter.capabilities().signedUrl &&
        URL.canParse(result.url) && new URL(result.url).searchParams.has('X-Amz-Signature');
      return { url: externalUrl(result.url, { publicUrl: profile.publicUrl, signed }), ...(signed ? { expiresIn: 300 } : {}) };
    }
    if (!result?.stream || typeof result.stream.pipe !== 'function') throw problem('存储服务未返回文件内容', 502);
    if (Number.isSafeInteger(result.length) && result.length > MAX_CLOUD_DOWNLOAD) {
      result.stream.destroy();
      throw problem('文件超过下载大小限制', 413);
    }
    return { stream: result.stream, length: result.length, type: result.type };
  }

  async function prepareUpload({ id, revision, prefix = '', files }) {
    const { profile, adapter } = await resolve(id, revision);
    supports(adapter, 'upload');
    const directory = cloudPath(prefix, { empty: true });
    if (!Array.isArray(files) || files.length < 1 || files.length > MAX_UPLOAD_FILES) throw problem('请选择有效数量的文件', 400);
    const maxBytes = profile.provider === 'github' ? 10 * 1024 * 1024 : MAX_CLOUD_FILE;
    const paths = new Set();
    const items = files.map(({ name, size }) => {
      const path = newCloudPath(directory, name);
      if (paths.has(path)) throw problem('上传文件名重复', 409);
      paths.add(path);
      if (!Number.isSafeInteger(size) || size < 0) throw problem('上传大小无效', 400);
      if (size > maxBytes) throw problem('文件超过当前图床的上传大小限制', 413);
      return { path };
    });
    return { profileId: id, revision: profile.revision, action: 'upload', items, prefix: directory };
  }

  async function sendUpload(input, { name, size, stream }, signal) {
    return serialize(input.profileId, signal, async () => {
      const { profile, adapter } = await resolve(input.profileId, input.revision);
      supports(adapter, 'upload');
      try {
        return await Promise.race([
          invoke(adapter, 'upload', { profile, prefix: input.prefix, name, size, stream, signal }, 30 * 60_000),
          abortRejection(signal)
        ]);
      } finally {
        if (stream && !stream.destroyed) {
          stream.destroy();
        }
      }
    });
  }

  const changeItem = action => async input => mutate(await prepareItem({ ...input, action }), input.signal);

  return {
    jobs,
    async listProfiles() { return { profiles: await configs.list() }; },
    getProfile: id => configs.get(id),
    createProfile: input => configs.create(input),
    updateProfile: input => configs.update(input),
    removeProfile: input => configs.remove(input),
    duplicateProfile: input => configs.duplicate(input),
    importProfile: input => configs.importUpload(input),
    async capabilities(id) {
      const { profile, adapter } = await resolve(id);
      return { profileId: id, revision: profile.revision, provider: profile.provider, capabilities: adapter.capabilities() };
    },
    async test(input, signal) {
      requireFields(input, ['id', 'revision']);
      const revision = requireRevision(input);
      const { profile, adapter } = await resolve(input.id, revision);
      supports(adapter, 'list');
      const start = Date.now();
      await invoke(adapter, typeof adapter.test === 'function' ? 'test' : 'list',
        { profile, prefix: '', limit: 1, signal }, 30_000);
      return { ok: true, profileId: profile.id, revision: profile.revision, provider: profile.provider,
        latencyMs: Date.now() - start, capabilities: adapter.capabilities() };
    },
    async list(input, signal) {
      requireFields(input, ['id', 'prefix', 'cursor', 'limit']);
      const { id, cursor, limit: inputLimit = 100 } = input;
      const limit = /^(?:[1-9]\d{0,2}|1000)$/u.test(String(inputLimit)) ? Number(inputLimit) : NaN;
      if (!Number.isInteger(limit) || cursor !== undefined && !bounded(cursor, 32768)) throw problem('分页参数无效', 400);
      if (!bounded(id, 200)) throw problem('请选择管理配置', 400);
      const { profile, adapter } = await resolve(id);
      const prefix = prefixPath(profile, input.prefix);
      supports(adapter, 'list');
      const result = await invoke(adapter, 'list', { profile, prefix, cursor, limit, signal });
      if (!Array.isArray(result?.items) || result.items.length > limit) throw problem('存储服务返回的列表无效', 502);
      return { profileId: id, revision: profile.revision,
        items: result.items.map(item => publicItem(profile, item)), nextCursor: result.nextCursor ?? null };
    },
    async upload({ id, revision, prefix, name, size, stream, signal }) {
      const input = await prepareUpload({ id, revision, prefix, files: [{ name, size }] });
      return sendUpload(input, { name, size, stream }, signal);
    },
    async uploadJob({ id, revision, prefix, files }) {
      const input = await prepareUpload({ id, revision, prefix, files });
      return jobs.start('upload', input, async (signal, { index }) => {
        const { name, size, open } = files[index];
        const stream = open();
        try { await sendUpload(input, { name, size, stream }, signal); }
        finally { stream.destroy(); }
      });
    },
    async download(input) {
      const { profile, adapter, source } = await prepareRead(input);
      return read(adapter, profile, source, 'download', input.signal);
    },
    async preview(input) {
      if (isObject(input) && Object.hasOwn(input, 'retryJobId')) {
        throw problem('预览不支持 retryJobId', 400);
      }
      const { profile, adapter, source } = await prepareRead(input);
      return read(adapter, profile, source, 'preview', input.signal);
    },
    async downloadJob(input, send) {
      let descriptor;
      const { retryJobId, signal } = input ?? {};
      const retrying = retryParameter(input ?? {});
      if (retrying) {
        const job = jobs.get(retryJobId);
        if (job.type !== 'download' || !job.canRetry) throw problem('当前任务无法重试下载', 409);
        descriptor = { ...job, ...jobs.operation(retryJobId) };
        await resolve(job.profileId, job.revision);
      } else {
        const { profile, adapter, source } = await prepareRead(input);
        supports(adapter, 'download', source);
        descriptor = { profileId: profile.id, revision: profile.revision, action: 'download', source, items: [{ path: source.path }] };
      }
      let failure;
      const run = async (jobSignal, { id }) => {
        const activeSignal = AbortSignal.any([signal, jobSignal]);
        try {
          const { profile, adapter } = await resolve(descriptor.profileId, descriptor.revision);
          const result = await read(adapter, profile, descriptor.source, 'download', activeSignal);
          try { await send(result, id, descriptor.source.path, activeSignal); }
          finally { result.stream.destroy(); }
        } catch (error) {
          failure = error;
          throw error;
        }
      };
      const job = retrying ? await jobs.retry(retryJobId, run) : await jobs.start('download', descriptor, run);
      const finished = await jobs.wait(job.id);
      if (failure) throw failure?.cloudFailure ? failure : cloudFailure(failure);
      if (finished.status !== 'succeeded') throw problem('下载已中断', 499);
    },
    createFolder: changeItem('createFolder'),
    rename: changeItem('rename'),
    move: changeItem('move'),
    remove: changeItem('remove'),
    async itemJob(input) {
      const descriptor = await prepareItem(input);
      return jobs.start('item', descriptor, signal => mutate(descriptor, signal));
    },
    async retryJob(id) {
      const job = jobs.get(id);
      if (job.type === 'upload') throw problem('请重新选择本地文件后上传', 409);
      if (job.type === 'download') throw problem('请使用下载重试链接', 409);
      if (!job.canRetry) throw problem('当前任务无法重试', 409);
      await resolve(job.profileId, job.revision);
      const descriptor = { ...job, ...jobs.operation(id) };
      return jobs.retry(id, signal => mutate(descriptor, signal));
    },
    cancelJob: id => jobs.cancel(id)
  };
}
