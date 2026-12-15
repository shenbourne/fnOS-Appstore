import { randomUUID } from 'node:crypto';
import * as defaultFs from 'node:fs/promises';
import { join } from 'node:path';
import { problem } from './config-store.mjs';

export const MAX_JOBS = 100;
export const MAX_RUNNING = 16;
export const MAX_STATE = 6 * 1024 * 1024;

const jobTypes = new Set(['upload', 'download', 'item']);
const jobStatuses = new Set(['running', 'succeeded', 'failed', 'partial', 'cancelled', 'interrupted']);
const itemStatuses = new Set(['pending', 'running', 'succeeded', 'failed', 'cancelled', 'interrupted']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

const errorMessages = {
  400: '云端请求或对象参数无效',
  404: '远端文件或目录不存在',
  409: '目标已存在、对象已变化或服务不支持此操作，请刷新核对',
  413: '文件或远端响应超过大小限制',
  429: '远端请求达到速率限制，请稍后重试',
  499: '云端操作已取消',
  502: '云端操作失败，请检查连接与服务状态'
};

const stateWriteFailureMessage = '云端任务状态写入失败，任务已中断；请检查数据目录后重试';
const closeWriteFailureMessage = '关闭时无法保存云端任务状态，任务已中断；重启后会再次恢复';
const closeInterruptedMessage = '云端任务未能正常结束，已标记为中断；重启后会再次恢复';
const localJobMessages = new Set([
  stateWriteFailureMessage,
  closeWriteFailureMessage,
  closeInterruptedMessage
]);

function remoteFailure(error) {
  if (error?.name === 'TimeoutError') return '云端操作超时，请检查连接与服务状态';
  const originalStatus = Number(error?.status);
  if (originalStatus === 401) return '远端认证失败，请检查管理配置';
  if (originalStatus === 403) return '远端拒绝访问，请检查账号权限';
  if (originalStatus === 405) return '远端不支持此操作，请检查服务与账号权限';
  if (originalStatus === 408 || originalStatus === 504) return '云端操作超时，请检查连接与服务状态';
  return errorMessages[502];
}

export function cloudFailure(error) {
  if (error?.cloudFailure && [400, 404, 409, 413, 429, 499, 502].includes(error.status)) return error;
  const status = error?.name === 'TimeoutError' ? 502 : error?.name === 'AbortError' ? 499 :
    ({
      400: 400,
      401: 502,
      403: 502,
      404: 404,
      405: 502,
      408: 502,
      409: 409,
      412: 409,
      413: 413,
      429: 429,
      499: 499,
      502: 502,
      504: 502
    })[error?.status] ?? 502;
  const partial = error?.status === 409 &&
    /^(?:S3 目标已写入，源对象删除未获确认|GitHub 目标已写入，源文件删除未获确认)/u.test(error.message);
  const recovery = error?.status === 409 &&
    /^(?:暂存条目已变化|无法确认隔离条目|无法无覆盖地恢复源条目)/u.test(error.message);
  const message = partial ? '目标已写入，源文件删除未获确认，可能存在两份文件，请刷新核对' :
    recovery ? '本地源文件可能仍在暂存目录，请核对源与目标' :
    status === 502 ? remoteFailure(error) : errorMessages[status];
  return Object.assign(problem(message, status), {
    cloudFailure: true,
    uncertain: partial || recovery
  });
}

function resultError(error) {
  const safe = error?.cloudFailure ? error : cloudFailure(error);
  return {
    status: safe.status,
    message: safe.message,
    ...(safe.uncertain ? { uncertain: true } : {})
  };
}

function text(value, max = 4096) {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value) > max) throw problem('任务参数无效', 400);
  return value;
}

function pathText(value, max = 8192) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > max) throw problem('任务参数无效', 400);
  return value;
}

function identity(value, depth = 0) {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') return text(value, 8192);
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value) && depth < 3 && value.length <= 16) return value.map(item => identity(item, depth + 1));
  throw problem('对象版本无效，请刷新列表', 409);
}

function normalize(type, input) {
  const { profileId, revision, action, prefix, target, recursive, source } = input ?? {};
  if (!jobTypes.has(type) || !profileId || !revision ||
      !Array.isArray(input.items) || !input.items.length || input.items.length > 16) {
    throw problem('任务参数无效', 400);
  }
  const items = input.items.map(item => ({ path: text(item.path), status: 'pending' }));
  const operation = {
    ...(prefix === undefined ? {} : { prefix: pathText(prefix) }),
    ...(target === undefined ? {} : { target: text(target) }),
    ...(recursive === true ? { recursive } : {}),
    ...(source === undefined ? {} : {
      source: { path: text(source.path), kind: text(source.kind, 12), identity: identity(source.identity) }
    })
  };
  return {
    type,
    profileId: text(profileId, 200),
    revision: text(revision, 200),
    action: text(action, 30),
    operation,
    items
  };
}

function retryable(job) {
  return ['failed', 'partial', 'cancelled', 'interrupted'].includes(job.status);
}

function snapshot(job) {
  const { operation, ...view } = job;
  const retry = retryable(job);
  return structuredClone({
    ...view,
    counts: {
      total: job.items.length,
      succeeded: job.items.filter(item => item.status === 'succeeded').length,
      failed: job.items.filter(item => item.status === 'failed').length
    },
    canRetry: retry && job.type !== 'upload',
    requiresFileSelection: retry && job.type === 'upload'
  });
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validDate(value) {
  return typeof value === 'string' && timestamp.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function validError(value) {
  return value === undefined || object(value) &&
    Number.isInteger(value.status) && value.status >= 400 && value.status <= 599 &&
    typeof value.message === 'string' && value.message.length > 0 &&
    (value.uncertain === undefined || typeof value.uncertain === 'boolean');
}

function normalizeStoredError(value) {
  if (value === undefined) return undefined;
  if (value.status === 500 && localJobMessages.has(value.message)) {
    return { status: 500, message: value.message };
  }
  return resultError({ status: value.status, message: value.message });
}

function normalizeStoredJob(job) {
  let changed = false;
  for (const holder of [job, ...job.items]) {
    if (holder.error === undefined) continue;
    const normalized = normalizeStoredError(holder.error);
    if (JSON.stringify(holder.error) !== JSON.stringify(normalized)) changed = true;
    holder.error = normalized;
  }
  return changed;
}

function validJob(job) {
  return object(job) && uuid.test(job.id) && jobTypes.has(job.type) && jobStatuses.has(job.status) &&
    typeof job.profileId === 'string' && job.profileId && Buffer.byteLength(job.profileId) <= 200 &&
    typeof job.revision === 'string' && job.revision && Buffer.byteLength(job.revision) <= 200 &&
    typeof job.action === 'string' && job.action && Buffer.byteLength(job.action) <= 30 &&
    Number.isSafeInteger(job.attempt) && job.attempt >= 1 &&
    validDate(job.createdAt) && validDate(job.updatedAt) &&
    object(job.operation) && Array.isArray(job.items) && job.items.length >= 1 && job.items.length <= 16 &&
    validError(job.error) && job.items.every(item =>
      object(item) && typeof item.path === 'string' && item.path && Buffer.byteLength(item.path) <= 4096 &&
      itemStatuses.has(item.status) && validError(item.error));
}

function stateFailure() {
  return Object.assign(problem('无法保存云端任务状态', 500), { jobStateFailure: true });
}

export async function createCloudJobs({
  dataDir,
  fsOps = {},
  maxJobs = MAX_JOBS,
  maxStateBytes = MAX_STATE
}) {
  if (!Number.isSafeInteger(maxJobs) || maxJobs < 1 ||
      !Number.isSafeInteger(maxStateBytes) || maxStateBytes < 1) {
    throw new Error('cloud job limits must be positive integers');
  }
  const io = { ...defaultFs, ...fsOps };
  const file = join(dataDir, 'cloud-jobs.json');
  await io.mkdir(dataDir, { recursive: true, mode: 0o700 });
  let records = [];
  let queue = Promise.resolve();
  let closed = false;
  const active = new Map();
  const runners = new Map();

  function pruneRunners() {
    for (const id of runners.keys()) if (!records.some(record => record.id === id)) runners.delete(id);
  }

  function serialized(next) {
    return JSON.stringify({ version: 1, jobs: next }) + '\n';
  }

  function evictAndSerialize(next) {
    let body = serialized(next);
    while (next.length > maxJobs || Buffer.byteLength(body) > maxStateBytes) {
      let expired = -1;
      let expiredAt = Infinity;
      for (const [index, job] of next.entries()) {
        if (job.status === 'running' || active.has(job.id)) continue;
        const at = Date.parse(job.createdAt) || 0;
        if (at < expiredAt || at === expiredAt && index > expired) {
          expired = index;
          expiredAt = at;
        }
      }
      if (expired < 0) break;
      next.splice(expired, 1);
      body = serialized(next);
    }
    if (next.length > maxJobs || Buffer.byteLength(body) > maxStateBytes) {
      throw Object.assign(problem('云端任务状态容量已满，请先清理旧任务', 413), { cloudJobsCapacity: true });
    }
    return body;
  }

  function change(update) {
    const result = queue.then(async () => {
      const next = structuredClone(records);
      const value = update(next);
      const body = evictAndSerialize(next);
      const temporary = file + '.tmp-' + randomUUID();
      try {
        await io.writeFile(temporary, body, { flag: 'wx', mode: 0o600 });
        await io.rename(temporary, file);
      } catch {
        await io.unlink(temporary).catch(() => {});
        throw stateFailure();
      }
      records = next;
      pruneRunners();
      return value;
    });
    queue = result.catch(() => {});
    return result;
  }

  function find(id, list = records) {
    const job = list.find(item => item.id === id);
    if (!job) throw problem('找不到云端任务', 404);
    return job;
  }

  function stop(job, status, error) {
    job.status = status;
    job.updatedAt = new Date().toISOString();
    if (error) job.error = error;
    for (const item of job.items) {
      if (item.status === 'running' || item.status === 'pending') {
        item.status = status;
        if (error) item.error = { ...error };
      }
    }
  }

  function degradeInMemory(job) {
    const record = records.find(item => item.id === job.id);
    if (!record || record.attempt !== job.attempt || record.status !== 'running') return;
    const diagnostic = {
      status: 500,
      message: stateWriteFailureMessage
    };
    stop(record, 'interrupted', diagnostic);
    active.get(record.id)?.controller.abort();
  }

  let previous;
  try { previous = await io.readFile(file, 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw problem('无法读取云端任务状态', 500); }
  if (previous !== undefined) {
    let normalized = false;
    try {
      if (Buffer.byteLength(previous) > maxStateBytes) throw new Error();
      const state = JSON.parse(previous);
      if (!object(state) || state.version !== 1 || !Array.isArray(state.jobs) ||
          state.jobs.length > maxJobs || !state.jobs.every(validJob)) throw new Error();
      records = state.jobs;
      normalized = records.reduce((changed, job) => normalizeStoredJob(job) || changed, false);
    } catch { throw problem('云端任务文件格式无效', 500); }
    if (normalized || records.some(job => job.status === 'running')) {
      await change(next => {
        for (const job of next) if (job.status === 'running') stop(job, 'interrupted');
      });
    }
  }

  function updateAttempt(job, update) {
    const current = records.find(item => item.id === job.id);
    if (!current || current.attempt !== job.attempt || current.status !== 'running') return Promise.resolve();
    return change(next => {
      const record = find(job.id, next);
      if (record.attempt !== job.attempt || record.status !== 'running') return;
      update(record);
      record.updatedAt = new Date().toISOString();
    }).catch(error => {
      if (error?.cloudJobsCapacity) throw stateFailure();
      throw error;
    });
  }

  function abortRace(signal) {
    if (signal.aborted) return Promise.reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(
        signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' })
      ), { once: true });
    });
  }

  function launch(job, run) {
    const controller = new AbortController();
    const execute = async () => {
      try {
        for (const [index, item] of job.items.entries()) {
          if (item.status === 'succeeded') continue;
          controller.signal.throwIfAborted();
          await updateAttempt(job, current => { current.items[index].status = 'running'; });
          controller.signal.throwIfAborted();
          let failure;
          try {
            await Promise.race([
              run(controller.signal, { id: job.id, index, input: structuredClone(job.operation) }),
              abortRace(controller.signal)
            ]);
          } catch (error) {
            if (error?.jobStateFailure) throw error;
            failure = resultError(error);
          }
          await updateAttempt(job, current => {
            current.items[index] = {
              path: item.path,
              ...(failure ? { status: 'failed', error: failure } : { status: 'succeeded' })
            };
          });
        }
        await updateAttempt(job, current => {
          const successes = current.items.filter(item => item.status === 'succeeded').length;
          current.status = successes === current.items.length ? 'succeeded' : successes ? 'partial' : 'failed';
        });
      } catch (error) {
        if (error?.jobStateFailure) {
          degradeInMemory(job);
          return;
        }
        try {
          await updateAttempt(job, current => stop(current, 'interrupted'));
        } catch (writeError) {
          if (writeError?.jobStateFailure) degradeInMemory(job);
        }
      }
    };
    const entry = { controller, done: null };
    entry.done = execute().finally(() => {
      if (active.get(job.id) === entry) active.delete(job.id);
    });
    active.set(job.id, entry);
  }

  return {
    async start(type, input, run) {
      if (typeof run !== 'function') throw problem('任务参数无效', 400);
      const data = normalize(type, input);
      const job = await change(next => {
        if (closed) throw problem('面板正在停止', 503);
        if (next.filter(item => item.status === 'running').length >= MAX_RUNNING) {
          throw problem('进行中的云端任务过多', 429);
        }
        const now = new Date().toISOString();
        const record = {
          ...data,
          id: randomUUID(),
          attempt: 1,
          status: 'running',
          createdAt: now,
          updatedAt: now
        };
        next.unshift(record);
        return record;
      });
      if (type === 'item') runners.set(job.id, run);
      launch(job, run);
      return snapshot(job);
    },
    get(id) { return snapshot(find(id)); },
    list(profileId) {
      return records.filter(job => !profileId || job.profileId === profileId).map(snapshot);
    },
    operation(id) { return structuredClone(find(id).operation); },
    async retry(id, run = runners.get(id)) {
      const job = await change(next => {
        const record = find(id, next);
        if (closed) throw problem('面板正在停止', 503);
        if (!retryable(record) || active.has(id)) throw problem('当前任务无法重试', 409);
        if (record.type === 'upload') throw problem('请重新选择本地文件后上传', 409);
        if (typeof run !== 'function') throw problem('该任务需要重新发起操作', 409);
        if (next.filter(item => item.status === 'running').length >= MAX_RUNNING) {
          throw problem('进行中的云端任务过多', 429);
        }
        record.status = 'running';
        record.attempt++;
        record.updatedAt = new Date().toISOString();
        delete record.error;
        record.items = record.items.map(item =>
          item.status === 'succeeded' ? item : { path: item.path, status: 'pending' });
        return record;
      });
      launch(job, run);
      return snapshot(job);
    },
    async cancel(id) {
      const job = await change(next => {
        const record = find(id, next);
        if (record.status !== 'running') throw problem('任务已结束', 409);
        stop(record, 'cancelled');
        return record;
      });
      active.get(id)?.controller.abort();
      return snapshot(job);
    },
    async wait(id) {
      await active.get(id)?.done;
      return snapshot(find(id));
    },
    async close() {
      closed = true;
      if (records.some(job => job.status === 'running')) {
        try {
          await change(next => {
            for (const job of next) if (job.status === 'running') stop(job, 'interrupted');
          });
        } catch {
          for (const job of records) {
            if (job.status === 'running') {
              stop(job, 'interrupted', {
                status: 500,
                message: closeWriteFailureMessage
              });
            }
          }
        }
      }
      const entries = [...active.values()];
      for (const { controller } of entries) controller.abort();
      await Promise.allSettled(entries.map(entry => entry.done));
      await queue.catch(() => {});
      for (const job of records) {
        if (job.status === 'running') {
          stop(job, 'interrupted', {
            status: 500,
            message: closeInterruptedMessage
          });
        }
      }
    }
  };
}
