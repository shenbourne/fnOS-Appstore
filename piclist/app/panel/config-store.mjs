import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import { basename } from 'node:path';

export const problem = (message, status = 400) => Object.assign(new Error(message), { status });
export const revisionOf = text => createHash('sha256').update(text).digest('hex');

export function validateConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw problem('配置必须是 JSON 对象');
  function inspect(value, depth = 0) {
    if (depth > 60) throw problem('配置嵌套过深');
    if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) {
      if (['__proto__', 'prototype', 'constructor'].includes(key)) throw problem('配置包含不允许的字段');
      inspect(item, depth + 1);
    }
  }
  inspect(config);
}

export async function atomicWrite(file, text) {
  const temporary = `${file}.tmp-${randomBytes(8).toString('hex')}`;
  try {
    await writeFile(temporary, text, { mode: 0o600, flag: 'wx' });
    await rename(temporary, file);
  } finally { await rm(temporary, { force: true }); }
}

export function createConfigStore(file, onSaved = async () => {}, options = {}) {
  let queue = Promise.resolve();
  const enqueue = operation => {
    const result = queue.catch(() => {}).then(operation);
    queue = result;
    return result;
  };
  const snapshot = async () => {
    const text = await readFile(file, 'utf8');
    return { text, revision: revisionOf(text) };
  };
  const transaction = (input, operation, transactionOptions = {}) => enqueue(async () => {
    const original = await snapshot();
    if (transactionOptions.requireRevision !== false && input?.revision !== original.revision) {
      throw problem('配置已变化，请重新加载后再保存；草稿仍保留', 409);
    }
    let config;
    try { config = JSON.parse(original.text); } catch { throw problem('服务器配置不是有效 JSON'); }
    validateConfig(config);
    const backup = `${file}.backup-${Date.now()}-${randomBytes(4).toString('hex')}`;
    await writeFile(backup, original.text, { flag: 'wx', mode: 0o600 });
    let expected = original.revision, wrote = false, paused = false;
    const persist = async () => {
      validateConfig(config);
      if ((await snapshot()).revision !== expected) throw problem('配置被外部修改，已阻止覆盖，请重新加载', 409);
      const text = JSON.stringify(config, null, 2) + '\n';
      if (Buffer.byteLength(text) > 256 * 1024) throw problem('配置内容过大', 413);
      await atomicWrite(file, text);
      expected = revisionOf(text);
      wrote = true;
    };
    let result;
    try {
      if (transactionOptions.restart !== false) { await options.beforeMutation?.(); paused = true; }
      result = await operation({ config, persist });
      await persist();
    } catch (error) {
      let configurationRestored = !wrote, restoreFailed = false, serviceReady = true;
      try {
        if (wrote && (await snapshot()).revision === expected) {
          await atomicWrite(file, original.text);
          configurationRestored = true;
        }
      } catch { restoreFailed = true; }
      if (paused) {
        try { await options.onAborted?.(); }
        catch { serviceReady = false; }
      }
      if (restoreFailed || !serviceReady) {
        const details = [error.status ? error.message : '配置保存失败'];
        if (restoreFailed) details.push('原配置恢复失败，请使用备份修复');
        else if (configurationRestored) details.push('原配置已恢复');
        if (!serviceReady) details.push('上传服务未就绪，请重试启动并检查日志');
        throw Object.assign(problem(details.join('；'), error.status || 500), {
          serviceReady, configurationRestored, backup: basename(backup)
        });
      }
      throw error;
    }
    let serviceReady = true, warning;
    if (transactionOptions.restart !== false) {
      try { await onSaved(); }
      catch { serviceReady = false; warning = '配置已保存，但上传服务未就绪，请重试启动并检查日志'; }
    }
    return { ...result, ok: true, backup: basename(backup), ...(await snapshot()), serviceReady, ...(warning ? { warning } : {}) };
  });
  const mutate = (input, update, transactionOptions) => transaction(input, ({ config }) => update(config), transactionOptions);
  return {
    transaction,
    mutate,
    getConfig: () => enqueue(snapshot),
    inspect: reader => enqueue(async () => {
      const current = await snapshot();
      return reader(JSON.parse(current.text), current);
    }),
    saveConfig(input) {
      if (!input || typeof input.text !== 'string') return Promise.reject(problem('请提交 JSON 文本'));
      let replacement;
      try { replacement = JSON.parse(input.text); validateConfig(replacement); }
      catch (error) { return Promise.reject(error.status ? error : problem('JSON 格式不正确')); }
      return mutate(input, config => {
        for (const key of Object.keys(config)) delete config[key];
        Object.assign(config, replacement);
      });
    }
  };
}
