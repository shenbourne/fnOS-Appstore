import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { problem } from './config-store.mjs';

export async function runCoreWorker({ configPath, config, operation, input, modulePath, timeoutMs = 60000 }) {
  const temporary = join(dirname(configPath), `.panel-worker-${randomBytes(12).toString('hex')}.json`);
  await writeFile(temporary, JSON.stringify(config), { flag: 'wx', mode: 0o600 });
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [fileURLToPath(new URL('./core-worker.mjs', import.meta.url))], { detached: process.platform !== 'win32', stdio: ['pipe', 'ignore', 'ignore', 'pipe'] });
      const terminate = () => {
        if (process.platform !== 'win32') { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
        else child.kill('SIGKILL');
      };
      let output = '', settled = false;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error); else resolve(result);
      };
      const timer = setTimeout(() => {
        terminate();
        finish(problem('内核操作超时，请检查插件或服务日志', 504));
      }, timeoutMs);
      child.stdio[3].on('data', chunk => {
        output += chunk.toString();
        if (Buffer.byteLength(output) > 4 * 1024 * 1024) {
          terminate(); finish(problem('内核返回数据过大', 502));
        }
      });
      child.on('error', () => finish(problem('无法启动内核工作进程', 503)));
      child.on('close', () => {
        try {
          const response = JSON.parse(output);
          if (response.error) finish(problem(response.error, response.status || 400));
          else if (!response.config || typeof response.config !== 'object') finish(problem('内核返回格式不正确', 502));
          else finish(null, response);
        } catch { finish(problem('内核工作进程未能完成，请检查插件兼容性', 502)); }
      });
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify({ configPath: temporary, operation, input, modulePath }));
    });
  } finally { await rm(temporary, { force: true }); }
}

export function createBackendController({ start, waitReady, timeoutMs = 120000 }) {
  let child, ready = false, accepting = false, active = 0, restarting, stopped = false;
  let operations = Promise.resolve();
  const enqueue = operation => {
    const result = operations.catch(() => {}).then(operation);
    operations = result;
    return result;
  };
  const waiters = new Set();
  const launch = async () => {
    if (stopped) throw problem('服务正在关闭', 503);
    child = start();
    const started = child;
    let failed = false;
    child.on('error', () => { failed = true; if (child === started) { ready = false; accepting = false; } });
    child.on('exit', () => { if (child === started) { ready = false; accepting = false; } });
    await waitReady();
    if (started.exitCode != null || failed || stopped) throw problem('上传服务已退出', 503);
    ready = true;
    accepting = true;
  };
  const drain = async () => {
    accepting = false;
    if (!active) return;
    let timer, notify;
    try {
      await new Promise((resolve, reject) => {
        notify = resolve; waiters.add(notify);
        timer = setTimeout(() => reject(problem('已有上传仍在进行，请稍后再试', 503)), timeoutMs);
      });
    } catch (error) { accepting = ready && !stopped; throw error; }
    finally { clearTimeout(timer); waiters.delete(notify); }
  };
  const stopChild = async () => {
    ready = false;
    if (!child || child.exitCode != null) return;
    await new Promise(resolve => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 5000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
      child.kill('SIGTERM');
    });
  };
  return {
    start: () => enqueue(async () => { if (!ready) { await stopChild(); await launch(); } }),
    drain: () => { accepting = false; return enqueue(drain); },
    status: () => ({ ready, accepting, activeUploads: active }),
    async restart() {
      if (stopped) throw problem('服务正在关闭', 503);
      if (restarting) return restarting;
      accepting = false;
      restarting = enqueue(async () => { await drain(); await stopChild(); await launch(); });
      try { await restarting; } finally { restarting = null; }
    },
    async close() { stopped = true; accepting = false; await enqueue(stopChild); },
    lifecycle: {
      async waitReady() { if (!ready || !accepting) throw problem('上传服务正在重载或尚未就绪，请稍后重试', 503); },
      beginUpload() { if (!ready || !accepting) throw problem('上传服务忙，请稍后重试', 503); active++; },
      endUpload() {
        active = Math.max(0, active - 1);
        if (!active) { for (const resolve of waiters) resolve(); waiters.clear(); }
      }
    }
  };
}

export function createJobs() {
  const jobs = new Map(), pending = new Map();
  let active;
  const publicJob = job => ({ id: job.id, action: job.action, status: job.status, message: job.message, startedAt: job.startedAt, finishedAt: job.finishedAt, result: job.result });
  return {
    start(action, operation) {
      if (active) throw problem('已有插件操作正在进行，请等待完成', 409);
      for (const [id, job] of jobs) if (jobs.size >= 50 && !['running', 'waiting'].includes(job.status)) jobs.delete(id);
      const job = { id: randomBytes(12).toString('hex'), action, status: 'waiting', message: '等待处理', startedAt: new Date().toISOString() };
      jobs.set(job.id, job);
      active = job.id;
      const task = Promise.resolve().then(async () => {
        job.status = 'running'; job.message = '正在处理插件并重新加载内核';
        try {
          const result = await operation();
          if (result.success === false) throw problem(typeof result.error === 'string' ? result.error : '插件操作失败，请刷新实际安装状态', 502);
          job.result = { serviceReady: result.serviceReady !== false, warning: result.warning, revision: result.revision, loaded: result.loaded, error: result.error };
          job.status = 'success'; job.message = result.warning || '操作完成，请查看插件加载状态';
        } catch (error) {
          job.status = 'failed'; job.message = error.status ? error.message : '插件操作失败，请检查插件状态并重试';
        } finally { job.finishedAt = new Date().toISOString(); active = null; pending.delete(job.id); }
      });
      pending.set(job.id, task);
      return publicJob(job);
    },
    get(id) { const job = jobs.get(id); if (!job) throw problem('任务不存在或已过期，请刷新插件状态', 404); return publicJob(job); },
    async wait(id) { await pending.get(id); }
  };
}
