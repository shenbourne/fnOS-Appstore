import http from 'node:http';
import { timingSafeEqual, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Transform } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { createUploadHistory } from './gallery.mjs';
import { MAX_CLOUD_DOWNLOAD, MAX_CLOUD_FILE, MAX_UPLOAD_FILES } from './cloud-manager.mjs';
import { cloudFailure } from './cloud-jobs.mjs';
export { createConfigStore } from './config-store.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const MAX_CLOUD_BODY = 1024 * 1024 * 1024;
const equal = (a, b) => typeof a === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const profileError = (message, status = 400) => Object.assign(new Error(message), { status });
export function saveNamedProfile(engine, input, values) {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 80) throw profileError('配置名称须为 1–80 字');
  const manager = engine.configManager, profiles = manager.getAllUploaderConfigs(input.id);
  const editing = input.profileId !== undefined;
  const existing = editing && profiles.find(p => p._id === input.profileId);
  if (editing && !existing) throw profileError('原配置已不存在，请返回列表刷新', 404);
  if (profiles.some(p => p._configName.trim() === name && p._id !== existing?._id)) throw profileError('该图床已存在同名配置，请使用其他名称', 409);
  let profile;
  if (existing) {
    if (!manager.updateUploaderConfig(input.id, existing._id, { ...existing, ...values, _configName: name })) throw profileError('原配置已不存在，请返回列表刷新', 404);
    profile = manager.getAllUploaderConfigs(input.id).find(p => p._id === existing._id);
  } else profile = manager.addUploaderConfig(input.id, name, values);
  if (input.makeDefault) {
    manager.setDefaultConfig(input.id, profile._id);
    engine.changeCurrentUploader(input.id, profile);
  }
  return profile;
}
export function changeProfile(engine, input, ids) {
  if (!input || !ids.includes(input.id) || typeof input.profileId !== 'string' || !['copy', 'delete', 'default'].includes(input.action)) throw profileError('请选择有效图床、配置和操作');
  const manager = engine.configManager, profiles = manager.getAllUploaderConfigs(input.id);
  const profile = profiles.find(p => p._id === input.profileId);
  if (!profile) throw profileError('配置已不存在，请刷新列表', 404);
  if (input.action === 'copy') {
    let name, index = 1;
    do { const suffix = index === 1 ? '（副本）' : `（副本 ${index}）`; name = profile._configName.slice(0, 80 - suffix.length) + suffix; index++; } while (profiles.some(p => p._configName === name));
    const { _id, _configName, _createdAt, _updatedAt, ...values } = profile;
    return manager.addUploaderConfig(input.id, name, values);
  }
  if (input.action === 'default') {
    manager.setDefaultConfig(input.id, profile._id);
    engine.changeCurrentUploader(input.id, profile);
  } else if (!manager.deleteUploaderConfig(input.id, profile._id)) {
    throw profileError('无法删除默认配置或当前图床的唯一配置，请先设置其他默认配置', 409);
  }
  return { ok: true };
}
const json = (res, status, value) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); };
export function normalizeField(field) {
  const result = { ...field };
  if (Array.isArray(field.choices) && field.choices.length) {
    const valueOf = choice => typeof choice === 'object' ? choice.value : choice;
    if (field.type === 'checkbox' || field.type === 'multiselect') {
      result.default = Array.isArray(field.default) ? field.default.map(answer => {
        const matching = field.choices.find(choice => Object.is(valueOf(choice), answer))
          ?? field.choices.find(choice => typeof choice === 'object' && choice.name === answer);
        return matching === undefined ? answer : valueOf(matching);
      }) : [];
      return result;
    }
    const matching = field.choices.find(choice => String(valueOf(choice)) === String(field.default))
      ?? field.choices.find(choice => typeof choice === 'object' && choice.name === field.default)
      ?? field.choices[0];
    result.default = valueOf(matching);
  }
  return result;
}
async function readJson(req) {
  const contentType = req.headers['content-type'];
  if (typeof contentType !== 'string') throw Object.assign(new Error('请使用 JSON 格式提交'), { status: 415 });
  const [media, ...parameters] = contentType.split(';');
  const parameter = /^\s*[!#$%&'*+\-.^_`|~0-9A-Za-z]+\s*=\s*(?:"(?:[^"\\]|\\.)*"|[!#$%&'*+\-.^_`|~0-9A-Za-z]+)\s*$/u;
  if (media.trim().toLowerCase() !== 'application/json' || !parameters.every(value => parameter.test(value))) {
    throw Object.assign(new Error('请使用 JSON 格式提交'), { status: 415 });
  }
  let bytes = 0; const chunks = [];
  for await (const chunk of req) { bytes += chunk.length; if (bytes > 256 * 1024) throw Object.assign(new Error('配置内容过大'), { status: 413 }); chunks.push(chunk); }
  try { return JSON.parse(Buffer.concat(chunks).toString()); } catch { throw Object.assign(new Error('JSON 格式不正确'), { status: 400 }); }
}

function multipartBoundary(contentType) {
  if (typeof contentType !== 'string' || !/^multipart\/form-data\s*;/i.test(contentType)) {
    throw Object.assign(new Error('请使用 multipart/form-data 上传'), { status: 415 });
  }
  const match = /(?:^|;)\s*boundary=(?:"([^"]{1,200})"|([^;\s]{1,200}))/i.exec(contentType);
  if (!match) throw Object.assign(new Error('上传表单缺少分隔标识'), { status: 400 });
  return match[1] || match[2];
}

async function writeMultipart(stream, data) {
  if (!data.length || stream.destroyed) return;
  if (!stream.write(data)) {
    await new Promise(resolve => {
      const finish = () => { stream.off('drain', finish); stream.off('close', finish); resolve(); };
      stream.once('drain', finish);
      stream.once('close', finish);
    });
  }
}

async function closeWriteStream(stream, error) {
  if (!stream) return;
  if (!stream.destroyed) stream.destroy(error);
  await finished(stream).catch(() => {});
}

function partDisposition(value) {
  const name = /(?:^|;)\s*name="([^"]*)"/i.exec(value)?.[1];
  const filename = /(?:^|;)\s*filename="([^"]*)"/i.exec(value)?.[1];
  return { name, filename };
}

async function receiveMultipart(req, { boundary, directory, maxBytes = MAX_CLOUD_BODY, maxFieldBytes = 8192 }) {
  const delimiter = Buffer.from('\r\n--' + boundary);
  const initial = Buffer.from('--' + boundary);
  let buffer = Buffer.alloc(0);
  let total = 0;
  let state = 'start';
  let field = null;
  let file = null;
  const fields = {};
  const files = [];
  try {
    for await (const chunk of req) {
      total += chunk.length;
      if (total > maxBytes) throw Object.assign(new Error('上传内容超过大小限制'), { status: 413 });
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      for (;;) {
        if (state === 'done') { buffer = Buffer.alloc(0); break; }
        if (state === 'start') {
          const at = buffer.indexOf(initial);
          if (at < 0) {
            if (buffer.length > initial.length + 4) throw Object.assign(new Error('上传表单格式不正确'), { status: 400 });
            break;
          }
          buffer = buffer.subarray(at + initial.length);
          if (buffer.length < 2) break;
          if (buffer.subarray(0, 2).toString() === '--') { state = 'done'; continue; }
          if (buffer.subarray(0, 2).toString() !== '\r\n') throw Object.assign(new Error('上传表单格式不正确'), { status: 400 });
          buffer = buffer.subarray(2);
          state = 'headers';
          continue;
        }
        if (state === 'headers') {
          const end = buffer.indexOf('\r\n\r\n');
          if (end < 0) {
            if (buffer.length > 16384) throw Object.assign(new Error('上传表单头信息过大'), { status: 413 });
            break;
          }
          const lines = buffer.subarray(0, end).toString('utf8').split('\r\n');
          buffer = buffer.subarray(end + 4);
          const headers = {};
          for (const line of lines) {
            const separator = line.indexOf(':');
            if (separator < 1) throw Object.assign(new Error('上传表单头信息无效'), { status: 400 });
            headers[line.slice(0, separator).trim().toLowerCase()] = line.slice(separator + 1).trim();
          }
          const { name, filename } = partDisposition(headers['content-disposition'] || '');
          if (!name) throw Object.assign(new Error('上传字段缺少名称'), { status: 400 });
          if (filename === undefined) {
            field = { name, chunks: [], bytes: 0 };
            state = 'field';
          } else {
            if (name !== 'file' || files.length >= MAX_UPLOAD_FILES) throw Object.assign(new Error('上传文件数量超出限制'), { status: 400 });
            const path = join(directory, `file-${files.length + 1}`);
            const stream = createWriteStream(path, { mode: 0o600, flags: 'wx' });
            file = { name, filename, type: headers['content-type'] || 'application/octet-stream', size: 0, stream, path };
            files.push(file);
            state = 'file';
          }
          continue;
        }
        if (state === 'field') {
          const end = buffer.indexOf(delimiter);
          if (end >= 0) {
            const value = buffer.subarray(0, end);
            field.bytes += value.length;
            if (field.bytes > maxFieldBytes) throw Object.assign(new Error('上传字段内容过大'), { status: 413 });
            field.chunks.push(value);
            buffer = buffer.subarray(end + delimiter.length);
            if (Object.hasOwn(fields, field.name)) throw Object.assign(new Error('上传字段重复'), { status: 400 });
            fields[field.name] = Buffer.concat(field.chunks).toString('utf8');
            field = null;
            state = 'after';
            continue;
          }
          const safe = buffer.length - delimiter.length + 1;
          if (safe > 0) {
            const value = buffer.subarray(0, safe);
            field.bytes += value.length;
            if (field.bytes > maxFieldBytes) throw Object.assign(new Error('上传字段内容过大'), { status: 413 });
            field.chunks.push(value);
            buffer = buffer.subarray(safe);
          }
          break;
        }
        if (state === 'file') {
          const end = buffer.indexOf(delimiter);
          if (end >= 0) {
            const value = buffer.subarray(0, end);
            file.size += value.length;
            if (file.size > MAX_CLOUD_FILE) throw Object.assign(new Error('单个文件超过 100 MB 限制'), { status: 413 });
            await writeMultipart(file.stream, value);
            buffer = buffer.subarray(end + delimiter.length);
            file.stream.end();
            await finished(file.stream);
            delete file.stream;
            file = null;
            state = 'after';
            continue;
          }
          const safe = buffer.length - delimiter.length + 1;
          if (safe > 0) {
            const value = buffer.subarray(0, safe);
            file.size += value.length;
            if (file.size > MAX_CLOUD_FILE) throw Object.assign(new Error('单个文件超过 100 MB 限制'), { status: 413 });
            await writeMultipart(file.stream, value);
            buffer = buffer.subarray(safe);
          }
          break;
        }
        if (state === 'after') {
          if (buffer.length < 2) break;
          if (buffer.subarray(0, 2).toString() === '--') { state = 'done'; continue; }
          if (buffer.subarray(0, 2).toString() !== '\r\n') throw Object.assign(new Error('上传表单格式不正确'), { status: 400 });
          buffer = buffer.subarray(2);
          state = 'headers';
          continue;
        }
      }
    }
    if (state !== 'done') throw Object.assign(new Error('上传表单不完整'), { status: 400 });
    if (!files.length) throw Object.assign(new Error('上传表单缺少文件'), { status: 400 });
    for (const part of files) delete part.stream;
    return { fields, files };
  } catch (error) {
    const closing = [];
    for (const part of files) {
      if (!part.stream) continue;
      closing.push(closeWriteStream(part.stream, error));
      delete part.stream;
    }
    await Promise.allSettled(closing);
    throw error;
  }
}

function queryItem(searchParams) {
  return {
    id: searchParams.get('item'),
    path: searchParams.get('path'),
    kind: searchParams.get('kind')
  };
}

function safeContentType(value) {
  return typeof value === 'string' && /^[\w!#$&^_.+-]+\/[\w!#$&^_.+-]+$/u.test(value)
    ? value : 'application/octet-stream';
}

function contentDisposition(name) {
  const clean = typeof name === 'string' ? name.replace(/[^\w.\- ()\u0080-\uffff]/gu, '_').slice(0, 180) : 'download';
  return `attachment; filename="${clean.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
}
export function createPanelServer({
  key, dataDir, adapter, backendPort = 36678, lifecycle = {}, cloud, cloudManager,
  capturesUploads = false, uploadTempDir = tmpdir()
}) {
  if (!key || key.length < 16) throw new Error('PICLIST_KEY is missing or too short');
  const sessions = new Map(), attempts = new Map();
  const history = createUploadHistory({ dataDir, cloud });
  const uploadCleanups = new Set();
  function cleanupUpload(directory, jobId) {
    const cleanup = cloudManager.jobs.wait(jobId)
      .catch(() => {})
      .finally(() => rm(directory, { recursive: true, force: true }))
      .finally(() => uploadCleanups.delete(cleanup));
    uploadCleanups.add(cleanup);
    return cleanup;
  }
  function session(req) {
    const token = /(?:^|;\s*)piclist_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
    const expires = sessions.get(token);
    if (!expires || expires < Date.now()) { sessions.delete(token); return null; }
    return token;
  }
  function sameOrigin(req) {
    const origin = req.headers.origin;
    // Cross-origin browser requests must not use an administrator's cookie.
    return req.headers['sec-fetch-site'] !== 'cross-site' && (!origin || origin === `http://${req.headers.host}` || origin === `https://${req.headers.host}`);
  }
  async function proxy(req, res, url) {
    const isUpload = url.pathname === '/upload';
    if (isUpload && lifecycle.waitReady) await lifecycle.waitReady();
    if (isUpload && lifecycle.beginUpload) lifecycle.beginUpload();
    let uploadFinished = false;
    const finishUpload = () => { if (!isUpload || uploadFinished) return; uploadFinished = true; lifecycle.endUpload?.(); };
    if (url.pathname === '/upload') {
      if (req.method !== 'POST') { finishUpload(); return json(res, 405, { error: '请使用 POST 上传' }); }
      const validKey = equal(url.searchParams.get('key'), key);
      if (!validKey && !session(req)) { finishUpload(); return json(res, 401, { error: '密钥不正确，请重新登录' }); }
      if (!validKey && !sameOrigin(req)) { finishUpload(); return json(res, 403, { error: '请求来源不受信任' }); }
      if (Number(req.headers['content-length']) > 100 * 1024 * 1024) { finishUpload(); return json(res, 413, { error: '单次上传上限为 100 MB' }); }
      url.searchParams.set('key', key);
    }
    const headers = {};
    for (const name of ['content-type', 'content-length']) if (req.headers[name]) headers[name] = req.headers[name];
    const upstream = http.request({ hostname: '127.0.0.1', port: backendPort, path: url.pathname + url.search, method: req.method, headers }, incoming => {
      const chunks = []; let bytes = 0;
      incoming.on('data', chunk => { bytes += chunk.length; if (bytes <= 2 * 1024 * 1024) chunks.push(chunk); });
      incoming.on('error', () => { finishUpload(); if (!res.headersSent) json(res, 502, { error: '上传服务连接中断' }); });
      incoming.on('end', async () => {
        if (bytes > 2 * 1024 * 1024) { finishUpload(); return json(res, 502, { error: '服务响应过大' }); }
        const body = Buffer.concat(chunks);
        // Managed Core sends primary and backup metadata through IPC before responding.
        if (isUpload && !capturesUploads) {
          try {
            const result = JSON.parse(body);
            if (result.success && Array.isArray(result.result)) await history.record(result.result.map(url => ({ url })));
          } catch { /* A history write must not turn an already completed upload into a failure. */ }
        }
        finishUpload();
        if (!res.headersSent) { res.writeHead(incoming.statusCode, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(body); }
      });
    });
    upstream.setTimeout(120000, () => upstream.destroy());
    upstream.on('error', () => { finishUpload(); if (!res.headersSent) json(res, 502, { error: '上传服务尚未就绪，请稍后重试' }); });
    let size = 0;
    const limit = new Transform({ transform(chunk, encoding, callback) { size += chunk.length; callback(size > 100 * 1024 * 1024 ? new Error('limit') : null, chunk); } });
    limit.on('error', () => { finishUpload(); upstream.destroy(); if (!res.headersSent) json(res, 413, { error: '单次上传上限为 100 MB' }); });
    req.on('aborted', () => { finishUpload(); upstream.destroy(); });
    req.pipe(limit).pipe(upstream);
  }
  const server = http.createServer(async (req, res) => {
    let cloudRequest = false;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data: http: https:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      const url = new URL(req.url, 'http://localhost');
      cloudRequest = url.pathname.startsWith('/api/cloud/');
      if (url.pathname === '/upload' || url.pathname === '/heartbeat') {
        // Obsidian's remote uploader uses browser fetch from its app origin.
        // Limit CORS to the upload/heartbeat API; upload still requires its API key.
        if (req.headers.origin === 'app://obsidian.md') {
          res.setHeader('Access-Control-Allow-Origin', 'app://obsidian.md');
          res.setHeader('Vary', 'Origin');
          if (req.method === 'OPTIONS') {
            res.setHeader('Access-Control-Allow-Methods', url.pathname === '/upload' ? 'POST, OPTIONS' : 'GET, OPTIONS');
            res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
            res.writeHead(204); return res.end();
          }
        }
        if (url.pathname === '/heartbeat' && req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
        return await proxy(req, res, url);
      }
      if (url.pathname === '/api/login' && req.method === 'POST') {
        if (!sameOrigin(req)) return json(res, 403, { error: '请求来源不受信任' });
        const ip = req.socket.remoteAddress;
        const now = Date.now();
        for (const [address, entry] of attempts) if (entry.until < now) attempts.delete(address);
        for (const [token, expires] of sessions) if (expires < now) sessions.delete(token);
        const entry = attempts.get(ip) || { count: 0, until: now + 60000 };
        if (entry.count >= 10) return json(res, 429, { error: '尝试次数过多，请一分钟后重试' });
        const value = await readJson(req);
        if (!equal(value?.key, key)) { entry.count++; attempts.set(ip, entry); return json(res, 401, { error: 'API Key 不正确，请查看「初始密钥.txt」' }); }
        attempts.delete(ip);
        if (sessions.size >= 256) sessions.delete(sessions.keys().next().value);
        const token = randomBytes(32).toString('hex'); sessions.set(token, now + 12 * 3600000);
        res.setHeader('Set-Cookie', `piclist_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${req.socket.encrypted ? '; Secure' : ''}`);
        return json(res, 200, { ok: true });
      }
      if (url.pathname.startsWith('/api/')) {
        const token = session(req);
        if (!token) return json(res, 401, { error: '请先使用 API Key 登录' });
        if (!['GET', 'HEAD'].includes(req.method) && !sameOrigin(req)) return json(res, 403, { error: '请求来源不受信任' });
        if (url.pathname === '/api/state' && req.method === 'GET') return json(res, 200, await adapter.getState());
        if (url.pathname === '/api/config' && req.method === 'GET') return json(res, 200, await adapter.getConfig());
        if (url.pathname === '/api/config' && req.method === 'PUT') return json(res, 200, await adapter.saveConfig(await readJson(req)));
        if (url.pathname === '/api/preferences' && req.method === 'PUT') return json(res, 200, await adapter.savePreferences(await readJson(req)) || { ok: true });
        if (url.pathname === '/api/provider' && req.method === 'PUT') return json(res, 200, await adapter.saveProvider(await readJson(req)) || { ok: true });
        if (url.pathname === '/api/profile' && req.method === 'POST') return json(res, 200, await adapter.changeProfile(await readJson(req)));
        if (url.pathname === '/api/favorites' && req.method === 'PUT') return json(res, 200, await adapter.setFavorite(await readJson(req)));
        const managementRoutes = {
          'GET /api/settings': 'getSettings', 'PUT /api/settings': 'saveSettings',
          'GET /api/plugins': 'getPlugins', 'PUT /api/plugins/config': 'savePluginConfig',
          'PUT /api/plugins/toggle': 'togglePlugin', 'POST /api/plugins/operation': 'pluginOperation',
          'GET /api/catalog': 'getCatalog', 'POST /api/catalog/refresh': 'refreshCatalog',
          'GET /api/scripts': 'listScripts', 'POST /api/scripts/read': 'readScript',
          'PUT /api/scripts': 'saveScript', 'POST /api/scripts/move': 'moveScript',
          'POST /api/scripts/delete': 'deleteScript', 'POST /api/scripts/toggle': 'toggleScript',
          'GET /api/jobs': 'getJob', 'POST /api/service/restart': 'restartService',
          'POST /api/forms/preview': 'previewForm'
        };
        const managementMethod = managementRoutes[`${req.method} ${url.pathname}`];
        if (managementMethod) return json(res, 200, await adapter[managementMethod](req.method === 'GET' ? Object.fromEntries(url.searchParams) : await readJson(req)));
        if (url.pathname.startsWith('/api/cloud/')) {
          if (!cloudManager) return json(res, 503, { error: '云端管理暂不可用' });
          if (url.pathname === '/api/cloud/profiles' && req.method === 'GET') {
            const id = url.searchParams.get('id');
            return json(res, 200, id ? await cloudManager.getProfile(id) : await cloudManager.listProfiles());
          }
          if (url.pathname === '/api/cloud/profiles' && req.method === 'POST') {
            const input = await readJson(req);
            if (input?.action === 'duplicate') {
              const { action, ...values } = input;
              return json(res, 201, await cloudManager.duplicateProfile(values));
            }
            return json(res, 201, await cloudManager.createProfile(input));
          }
          if (url.pathname === '/api/cloud/profiles' && req.method === 'PUT') {
            return json(res, 200, await cloudManager.updateProfile(await readJson(req)));
          }
          if (url.pathname === '/api/cloud/profiles' && req.method === 'DELETE') {
            return json(res, 200, await cloudManager.removeProfile(await readJson(req)));
          }
          if (url.pathname === '/api/cloud/import' && req.method === 'POST') {
            return json(res, 201, await cloudManager.importProfile(await readJson(req)));
          }
          if (url.pathname === '/api/cloud/test' && req.method === 'POST') {
            return json(res, 200, await cloudManager.test(await readJson(req)));
          }
          if (url.pathname === '/api/cloud/capabilities' && req.method === 'GET') {
            return json(res, 200, await cloudManager.capabilities(url.searchParams.get('id')));
          }
          if (url.pathname === '/api/cloud/list' && req.method === 'GET') {
            const query = Object.fromEntries(url.searchParams);
            return json(res, 200, await cloudManager.list(query));
          }
          if (url.pathname === '/api/cloud/upload' && req.method === 'POST') {
            const length = Number(req.headers['content-length']);
            if (Number.isFinite(length) && length > MAX_CLOUD_BODY) return json(res, 413, { error: '上传请求超过大小限制' });
            const directory = await mkdtemp(join(uploadTempDir, 'piclist-cloud-upload-'));
            try {
              const { fields, files } = await receiveMultipart(req, {
                boundary: multipartBoundary(req.headers['content-type']), directory
              });
              const job = await cloudManager.uploadJob({
                id: fields.profileId,
                revision: fields.revision || undefined,
                prefix: fields.prefix || '',
                files: files.map(file => ({
                  name: file.filename,
                  size: file.size,
                  open: () => createReadStream(file.path)
                }))
              });
              cleanupUpload(directory, job.id);
              return json(res, 202, job);
            } catch (error) {
              await rm(directory, { recursive: true, force: true }).catch(() => {});
              throw error;
            }
          }
          if (url.pathname === '/api/cloud/download' && req.method === 'GET') {
            const controller = new AbortController();
            res.once('close', () => controller.abort());
            const hasRetry = url.searchParams.has('retryJobId');
            const retryJobId = url.searchParams.get('retryJobId');
            if (hasRetry && !retryJobId) {
              throw Object.assign(new Error('retryJobId 不能为空'), { status: 400 });
            }
            if (hasRetry && ['id', 'item', 'path', 'kind'].some(name => url.searchParams.has(name))) {
              throw Object.assign(new Error('retryJobId 不能与下载对象参数同时使用'), { status: 400 });
            }
            const send = async (result, jobId, path, signal) => {
              if (signal.aborted) throw Object.assign(new Error('下载已取消'), { name: 'AbortError' });
              res.writeHead(200, {
                'Content-Type': safeContentType(result.type),
                ...(Number.isSafeInteger(result.length) && result.length >= 0 && result.length <= MAX_CLOUD_DOWNLOAD ? { 'Content-Length': result.length } : {}),
                'Content-Disposition': contentDisposition(path?.split('/').at(-1)),
                'Content-Security-Policy': "default-src 'none'; sandbox",
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
                'X-PicList-Job-Id': jobId
              });
              await pipeline(result.stream, res);
            };
            return await cloudManager.downloadJob(hasRetry
              ? { retryJobId, signal: controller.signal }
              : { id: url.searchParams.get('id'), item: queryItem(url.searchParams), signal: controller.signal }, send);
          }
          if (url.pathname === '/api/cloud/preview' && req.method === 'GET') {
            if (url.searchParams.has('retryJobId')) {
              throw Object.assign(new Error('预览不支持 retryJobId'), { status: 400 });
            }
            const controller = new AbortController();
            res.once('close', () => controller.abort());
            const item = queryItem(url.searchParams);
            const result = await cloudManager.preview({ id: url.searchParams.get('id'), item, signal: controller.signal });
            if (result.url) {
              res.writeHead(302, { Location: result.url, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
              return res.end();
            }
            res.writeHead(200, {
              'Content-Type': safeContentType(result.type),
              ...(Number.isSafeInteger(result.length) && result.length >= 0 ? { 'Content-Length': result.length } : {}),
              'Content-Security-Policy': "default-src 'none'; sandbox",
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff'
            });
            return await pipeline(result.stream, res).catch(error => {
              controller.abort();
              if (!res.headersSent) throw error;
              res.destroy();
            });
          }
          if (url.pathname === '/api/cloud/item' && req.method === 'POST') {
            return json(res, 202, await cloudManager.itemJob(await readJson(req)));
          }
          if (url.pathname === '/api/cloud/jobs' && req.method === 'GET') {
            const id = url.searchParams.get('id');
            return json(res, 200, id ? cloudManager.jobs.get(id) : { jobs: cloudManager.jobs.list(url.searchParams.get('profileId')) });
          }
          if (url.pathname === '/api/cloud/jobs' && req.method === 'POST') {
            const input = await readJson(req);
            if (input?.action === 'cancel') return json(res, 200, cloudManager.cancelJob(input.id));
            if (input?.action === 'retry') return json(res, 202, await cloudManager.retryJob(input.id));
            throw Object.assign(new Error('请选择有效的任务操作'), { status: 400 });
          }
          return json(res, 404, { error: '云端接口不存在' });
        }
        if (url.pathname === '/api/history' && req.method === 'GET') {
          return json(res, 200, await history.list(Object.fromEntries(url.searchParams)));
        }
        const historyRoute = url.pathname === '/api/history' || url.pathname === '/api/gallery';
        if (url.pathname === '/api/gallery' && req.method === 'GET') return json(res, 200, { items: await history.listImages() });
        if (historyRoute && req.method === 'DELETE') {
          const input = await readJson(req);
          return json(res, 200, await history.remove(input?.id));
        }
        if (['/api/history/preview', '/api/gallery/preview'].includes(url.pathname) && req.method === 'GET') {
          const preview = await history.preview(url.searchParams.get('id'));
          if (preview.url) {
            res.writeHead(302, { Location: preview.url });
            return res.end();
          }
          res.writeHead(200, { 'Content-Type': preview.type, 'Content-Length': preview.length,
            'Content-Security-Policy': "default-src 'none'; sandbox" });
          return await pipeline(preview.stream, res).catch(() => {});
        }
        if (url.pathname === '/api/logout' && req.method === 'POST') { sessions.delete(token); res.setHeader('Set-Cookie', 'piclist_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0'); return json(res, 200, { ok: true }); }
        return json(res, 404, { error: '接口不存在' });
      }
      if (url.pathname === '/favicon.ico' && req.method === 'GET') { res.writeHead(204); return res.end(); }
      const files = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/cloud.js': ['cloud.js', 'text/javascript'], '/forms.js': ['forms.js', 'text/javascript'], '/management.js': ['management.js', 'text/javascript'], '/gallery.js': ['gallery.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };
      for (const name of ['local', 'github', 'aliyun', 'tcyun', 'qiniu', 'upyun', 'aws-s3-plist', 'imgur', 'smms', 'sftpplist', 'webdavplist']) files[`/logos/${name}.webp`] = [`logos/${name}.webp`, 'image/webp'];
      for (const [name, type] of [['piclist.png', 'image/png'], ['alistplist.svg', 'image/svg+xml'], ['lskyplist.ico', 'image/vnd.microsoft.icon']]) files[`/logos/${name}`] = [`logos/${name}`, type];
      const file = files[url.pathname];
      if (!file || req.method !== 'GET') return json(res, 404, { error: '页面不存在' });
      const body = await readFile(join(ROOT, file[0]));
      res.writeHead(200, { 'Content-Type': `${file[1]}; charset=utf-8` }); res.end(body);
    } catch (error) {
      if (cloudRequest && [401, 403, 405, 408, 504].includes(error.status)) {
        error = cloudFailure(error);
      }
      if (!error.status && !req.aborted && error.code !== 'ECONNRESET') console.error('Panel request failed:', error);
      if (!res.headersSent) json(res, error.status || 500, { error: error.status ? error.message : '操作失败，请检查服务日志和配置',
        ...(typeof error.serviceReady === 'boolean' ? { serviceReady: error.serviceReady, configurationRestored: error.configurationRestored, backup: error.backup } : {}) });
    }
  });
  server.recordGalleryUploads = history.record;
  server.drainCloudUploads = async () => {
    while (uploadCleanups.size) await Promise.allSettled([...uploadCleanups]);
  };
  return server;
}


export async function readApiKey({ key = process.env.PICLIST_KEY, file = process.env.PICLIST_KEY_FILE, timeoutMs = 300000, intervalMs = 250 } = {}) {
  if (key) return key;
  if (!file) throw new Error('API Key configuration is missing');
  const deadline = Date.now() + timeoutMs;
  do {
    try {
      const content = await readFile(file, 'utf8');
      const value = content.match(/^PICLIST_KEY=([^\r\n]+)$/m)?.[1];
      if (value) return value;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  } while (true);
  throw new Error('Timed out waiting for installation to create API Key configuration');
}


async function main() {
  const key = await readApiKey();
  const { startApplication } = await import('./application.mjs');
  await startApplication({ key, createPanelServer });
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main().catch(error => { console.error(error.message); process.exit(1); });
