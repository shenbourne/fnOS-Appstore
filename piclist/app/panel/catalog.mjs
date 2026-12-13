import { readFile, writeFile, rename, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const REPOSITORY = 'https://github.com/PicGo/Awesome-PicGo';
const README_URL = 'https://raw.githubusercontent.com/PicGo/Awesome-PicGo/master/README.md';
const PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?picgo-plugin-[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const copy = value => structuredClone(value);

function plainText(value) {
  return value.replace(/<[^>]*>/g, '')
    .replace(/!?\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/[*_`]/g, '').replace(/\\\|/g, '|')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
}

function support(value) {
  const mark = value.trim().replace(/\uFE0F/g, '');
  if (/^(?::white_check_mark:|:heavy_check_mark:|✅|✔|✓|☑)$/u.test(mark)) return true;
  if (/^(?::x:|:heavy_multiplication_x:|❌|✘|✗|×)$/u.test(mark)) return false;
  throw new Error('插件目录含无法识别的 CLI/GUI 标记');
}

function validRepository(repository) {
  try {
    const url = new URL(repository);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch { return false; }
}

export function parseCatalog(markdown) {
  if (typeof markdown !== 'string' || Buffer.byteLength(markdown) > 2 * 1024 * 1024) {
    throw new Error('插件目录内容无效或过大');
  }
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex(line => /^##\s+.*\bPlugin for PicGo\s*$/i.test(line));
  if (start < 0) throw new Error('未找到 PicGo 插件表');
  const table = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,2}\s/.test(line)) break;
    if (line.trim().startsWith('|')) {
      table.push(line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.trim()));
    }
  }
  if (table.length < 3 || table[0].join(',').toLowerCase() !== 'name,introduction,cli,gui' ||
      table[1].length !== 4 || table[1].some(cell => !/^:?-{3,}:?$/.test(cell))) {
    throw new Error('PicGo 插件表结构已改变或目录为空');
  }
  const items = table.slice(2).map(cells => {
    if (cells.length !== 4) throw new Error('PicGo 插件表列数不正确');
    const link = /^\[([^\]]+)\]\((https:\/\/[^)\s]+)\)$/.exec(cells[0]);
    if (!link || !PACKAGE.test(link[1]) || link[1].length > 214 || !validRepository(link[2])) {
      throw new Error('PicGo 插件表包名或仓库链接无效');
    }
    return {
      name: link[1], packageName: link[1], description: plainText(cells[1]),
      repository: link[2], cli: support(cells[2]), gui: support(cells[3])
    };
  });
  if (!items.length || items.length > 5000) throw new Error('PicGo 插件目录条目数量无效');
  return items;
}

function validateSnapshot(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.items) || !snapshot.items.length ||
      snapshot.items.length > 5000 || !Number.isFinite(Date.parse(snapshot.updatedAt)) ||
      snapshot.source?.repository !== REPOSITORY || snapshot.items.some(item =>
        !item || typeof item.name !== 'string' || !PACKAGE.test(item.packageName) ||
        item.packageName.length > 214 || typeof item.description !== 'string' ||
        !validRepository(item.repository) || typeof item.cli !== 'boolean' || typeof item.gui !== 'boolean')) {
    throw new Error('插件目录缓存格式无效');
  }
  return { items: snapshot.items, source: snapshot.source, updatedAt: snapshot.updatedAt };
}

export function createCatalog({ dataDir, fetchImpl = globalThis.fetch }) {
  const cachePath = join(dataDir, 'fnos-plugin-catalog.json');
  let current;
  let initialization;
  let queue = Promise.resolve();
  async function initialize() {
    if (!initialization) initialization = (async () => {
      current = validateSnapshot(JSON.parse(await readFile(new URL('./plugin-catalog.json', import.meta.url), 'utf8')));
      try {
        current = validateSnapshot(JSON.parse(await readFile(cachePath, 'utf8')));
      } catch (error) {
        if (error.code !== 'ENOENT') current.warning = `无法读取插件目录缓存：${error.message}`;
      }
    })();
    await initialization;
  }
  async function get() {
    await initialize();
    return copy(current);
  }
  function refresh() {
    const operation = queue.then(async () => {
      await initialize();
      let temporary;
      try {
        const response = await fetchImpl(README_URL, { signal: AbortSignal.timeout(20_000) });
        if (!response.ok) throw new Error(`目录请求失败（HTTP ${response.status}）`);
        const next = {
          items: parseCatalog(await response.text()),
          source: { repository: REPOSITORY, ref: 'master', url: README_URL },
          updatedAt: new Date().toISOString()
        };
        await mkdir(dataDir, { recursive: true });
        temporary = `${cachePath}.${randomUUID()}.tmp`;
        await writeFile(temporary, JSON.stringify(next, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
        await rename(temporary, cachePath);
        current = next;
      } catch (error) {
        current = { ...current, warning: `插件目录刷新失败，保留原目录：${String(error.message || error).slice(0, 500)}` };
      } finally {
        if (temporary) await rm(temporary, { force: true }).catch(() => {});
      }
      return copy(current);
    });
    queue = operation.catch(() => {});
    return operation;
  }
  return { get, refresh };
}
