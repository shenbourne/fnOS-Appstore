import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, link, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Script } from 'node:vm';

const MAX_BYTES = 256 * 1024;
const STAGES = [
  { id: 'preProcess', label: '预处理', description: '在内置图片处理之前运行' },
  { id: 'beforeTransform', label: '转换前', description: '在输入转换器之前运行' },
  { id: 'transform', label: '转换', description: '在输入转换阶段运行' },
  { id: 'beforeUpload', label: '上传前', description: '在图床上传之前运行' },
  { id: 'upload', label: '上传', description: '在图床上传阶段运行' },
  { id: 'afterUpload', label: '上传后', description: '在图床上传完成后运行' },
  { id: 'advancedplist', label: '自定义图床上传', description: '由高级自定义图床配置调用' }
];
const errorWithStatus = (message, status = 400) => Object.assign(new Error(message), { status });
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const advanced = identity => identity.stage === 'advancedplist';
const entry = identity => `${identity.stage}/${identity.name}`;

function identityOf(input) {
  if (!input || !STAGES.some(stage => stage.id === input.stage)) throw errorWithStatus('请选择有效的脚本阶段');
  const name = input.name;
  if (typeof name !== 'string' || name.length <= 3 || !name.endsWith('.js') || name.trim() !== name
    || Buffer.byteLength(name) > 240 || /[\\/:*?"<>|\u0000-\u001f\u007f]/u.test(name)
    || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) {
    throw errorWithStatus('脚本名称须为单个 .js 文件名，不得包含路径');
  }
  return { stage: input.stage, name };
}

function contentBytes(content, name) {
  if (typeof content !== 'string') throw errorWithStatus('请提供 UTF-8 JavaScript 内容');
  const bytes = Buffer.from(content, 'utf8');
  if (bytes.length > MAX_BYTES) throw errorWithStatus('单个脚本不能超过 256 KiB', 413);
  if (bytes.toString('utf8') !== content) throw errorWithStatus('脚本包含无效的 Unicode 字符');
  try { new Script(content, { filename: name }); }
  catch (error) { throw errorWithStatus(`JavaScript 语法错误：${error.message}`); }
  return bytes;
}

function disabledEntries(config) {
  if (config.scripts === undefined) return [];
  if (!isObject(config.scripts)) throw errorWithStatus('scripts 配置须为对象');
  if (config.scripts.disabledList === undefined) return [];
  if (!Array.isArray(config.scripts.disabledList) || !config.scripts.disabledList.every(value => typeof value === 'string')) {
    throw errorWithStatus('scripts.disabledList 配置须为字符串数组');
  }
  return config.scripts.disabledList;
}

function setDisabled(config, identity, disabled) {
  const values = disabledEntries(config).filter(value => value !== entry(identity));
  if (disabled) values.push(entry(identity));
  config.scripts ??= {};
  config.scripts.disabledList = values;
}

function references(config, name) {
  const candidates = [];
  const add = (value, path) => {
    if (!isObject(value) || typeof value.uploadScriptName !== 'string') return;
    const filename = value.uploadScriptName.endsWith('.js') ? value.uploadScriptName : `${value.uploadScriptName}.js`;
    if (filename === name) candidates.push({ value, path });
  };
  const profiles = config.uploader?.advancedplist?.configList;
  if (Array.isArray(profiles)) {
    profiles.forEach((profile, index) => add(profile, `uploader.advancedplist.configList[${index}]`));
  }
  add(config.picBed?.advancedplist, 'picBed.advancedplist');
  if (config.picBed?.secondUploader === 'advancedplist') add(config.picBed.secondUploaderConfig, 'picBed.secondUploaderConfig');
  return candidates;
}

function record(snapshot, config) {
  const result = { stage: snapshot.stage, name: snapshot.name, version: snapshot.version,
    enabled: advanced(snapshot) ? null : !disabledEntries(config).includes(entry(snapshot)) };
  if (advanced(snapshot)) {
    result.boundTo = references(config, snapshot.name).map(({ value, path }) => ({
      path, ...(typeof value._id === 'string' ? { profileId: value._id } : {}),
      ...(typeof value._configName === 'string' ? { name: value._configName } : {})
    }));
  }
  return result;
}

function checkVersion(snapshot, version) {
  if (typeof version !== 'string' || version !== snapshot.version) {
    throw errorWithStatus('脚本已被修改，请重新读取后保存', 409);
  }
}

export function createScriptManager({ dataDir, store }) {
  const root = resolve(dataDir);

  async function directory(parts, create = false) {
    let path = root;
    for (const part of [null, ...parts]) {
      if (part !== null) path = join(path, part);
      let info;
      try { info = await lstat(path); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        if (!create) return null;
        try { await mkdir(path); }
        catch (failure) { if (failure.code !== 'EEXIST') throw failure; }
        info = await lstat(path);
      }
      if (info.isSymbolicLink() || !info.isDirectory()) throw errorWithStatus('脚本或备份目录不得为符号链接或普通文件');
    }
    return path;
  }

  const stageParts = identity => advanced(identity)
    ? ['scripts', 'uploader', 'advancedplist'] : ['scripts', identity.stage];

  async function snapshot(identity, optional = false) {
    const folder = await directory(stageParts(identity));
    if (!folder) {
      if (optional) return null;
      throw errorWithStatus('脚本不存在，请刷新列表', 404);
    }
    const path = join(folder, identity.name);
    let handle;
    try {
      const info = await lstat(path);
      if (info.isSymbolicLink() || !info.isFile()) throw errorWithStatus('脚本必须是普通文件，不得为符号链接');
      handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const opened = await handle.stat();
      if (!opened.isFile()) throw errorWithStatus('脚本必须是普通文件');
      if (opened.size > MAX_BYTES) throw errorWithStatus('单个脚本不能超过 256 KiB', 413);
      const buffer = Buffer.alloc(MAX_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > MAX_BYTES) throw errorWithStatus('单个脚本不能超过 256 KiB', 413);
      const bytes = buffer.subarray(0, length);
      let content;
      try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
      catch { throw errorWithStatus('脚本不是有效的 UTF-8 文件'); }
      return { ...identity, path, bytes, content, version: digest(bytes) };
    } catch (error) {
      if (error.code === 'ENOENT') {
        if (optional) return null;
        throw errorWithStatus('脚本不存在，请刷新列表', 404);
      }
      if (error.code === 'ELOOP') throw errorWithStatus('脚本不得为符号链接');
      throw error;
    } finally {
      await handle?.close();
    }
  }

  async function atomicWrite(identity, bytes, expectedVersion = null) {
    const folder = await directory(stageParts(identity), true);
    const path = join(folder, identity.name);
    const temp = join(folder, `.piclist-${randomUUID()}.tmp`);
    let handle;
    try {
      handle = await open(temp, 'wx', 0o600);
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close();
      handle = null;
      const current = await snapshot(identity, true);
      if (expectedVersion === null && current) throw errorWithStatus('已存在同名脚本，请使用其他名称', 409);
      if (expectedVersion !== null) {
        if (!current) throw errorWithStatus('脚本已被删除，请重新读取', 409);
        checkVersion(current, expectedVersion);
        await rename(temp, path);
      } else {
        try { await link(temp, path); }
        catch (error) {
          if (error.code === 'EEXIST') throw errorWithStatus('已存在同名脚本，请使用其他名称', 409);
          throw error;
        }
      }
    } finally {
      await handle?.close();
      await unlink(temp).catch(() => {});
    }
  }

  async function erase(original) {
    const current = await snapshot(original);
    checkVersion(current, original.version);
    await unlink(current.path);
  }

  async function backup(original) {
    const folder = await directory(['fnos-script-backups', original.stage], true);
    const name = `${Date.now()}-${randomUUID()}.bak`;
    const handle = await open(join(folder, name), 'wx', 0o600);
    try {
      await handle.writeFile(original.bytes);
      await handle.sync();
    } finally { await handle.close(); }
    return ['fnos-script-backups', original.stage, name].join('/');
  }

  async function restore(original, expectedVersion) {
    const current = await snapshot(original, true);
    if (current?.version === original.version) return;
    if (current && current.version !== expectedVersion) throw errorWithStatus('脚本已被外部修改，无法自动恢复，请使用备份', 409);
    await atomicWrite(original, original.bytes, current?.version ?? null);
  }

  async function discard(identity, version) {
    const current = await snapshot(identity, true);
    if (!current) return;
    checkVersion(current, version);
    await erase(current);
  }

  async function mutate(input, operation) {
    const undo = [];
    async function rollback(error) {
      const failures = [];
      while (undo.length) {
        try { await undo.pop()(); }
        catch (failure) { failures.push(failure); }
      }
      if (failures.length) {
        throw Object.assign(new AggregateError([error, ...failures], '脚本操作失败且文件恢复失败，请使用脚本备份恢复'), { status: 500 });
      }
      throw error;
    }
    try {
      return await store.transaction({ revision: input?.revision }, async context => {
        try { return await operation(context, undo); }
        catch (error) { return rollback(error); }
      });
    } catch (error) { return rollback(error); }
  }

  async function list() {
    const current = await store.getConfig();
    const config = JSON.parse(current.text);
    const items = [];
    for (const stage of STAGES) {
      const identity = { stage: stage.id };
      const folder = await directory(stageParts(identity));
      if (!folder) continue;
      const files = await readdir(folder, { withFileTypes: true });
      for (const file of files.sort((first, second) => first.name.localeCompare(second.name))) {
        if (!file.name.endsWith('.js')) continue;
        if (file.isDirectory()) continue;
        const found = await snapshot(identityOf({ ...identity, name: file.name }));
        items.push(record(found, config));
      }
    }
    return { items, stages: STAGES.map(stage => ({ ...stage })), revision: current.revision };
  }

  async function read(input) {
    const identity = identityOf(input);
    const current = await store.getConfig();
    const config = JSON.parse(current.text);
    const found = await snapshot(identity);
    return { ...record(found, config), content: found.content, revision: current.revision };
  }

  async function save(input) {
    const identity = identityOf(input);
    const bytes = contentBytes(input.content, identity.name);
    return mutate(input, async ({ config, persist }, undo) => {
      const original = await snapshot(identity, true);
      let scriptBackup = null;
      if (original) {
        checkVersion(original, input.version);
        scriptBackup = await backup(original);
      } else {
        if (input.version !== undefined && input.version !== null) throw errorWithStatus('原脚本已不存在，请重新读取', 409);
        if (advanced(identity)) {
          if (references(config, identity.name).length) throw errorWithStatus('此名称已被配置引用，请使用其他名称并在配置中显式选定', 409);
        } else {
          setDisabled(config, identity, true);
          await persist();
        }
      }
      await atomicWrite(identity, bytes, original?.version ?? null);
      const version = digest(bytes);
      undo.push(original ? () => restore(original, version) : () => discard(identity, version));
      return { ...record({ ...identity, version }, config), scriptBackup };
    });
  }

  async function move(input) {
    const identity = identityOf(input);
    const target = identityOf({ stage: input.targetStage, name: input.targetName });
    return mutate(input, async ({ config, persist }, undo) => {
      const original = await snapshot(identity);
      checkVersion(original, input.version);
      if (identity.stage === target.stage && identity.name === target.name) return { ...record(original, config), scriptBackup: null };
      if (await snapshot(target, true)) throw errorWithStatus('已存在同名脚本，请使用其他名称', 409);
      const bound = advanced(identity) ? references(config, identity.name) : [];
      if (bound.length && !advanced(target)) throw errorWithStatus('脚本仍被图床配置引用，请先解除绑定再移动', 409);
      if (advanced(target) && references(config, target.name).length) {
        throw errorWithStatus('目标名称已被配置引用，请使用其他名称并在配置中显式选定', 409);
      }
      const enabled = !advanced(identity) && !disabledEntries(config).includes(entry(identity));
      const scriptBackup = await backup(original);
      if (!advanced(target)) {
        setDisabled(config, target, true);
        await persist();
      }
      await atomicWrite(target, original.bytes);
      undo.push(() => discard(target, original.version));
      await erase(original);
      undo.push(() => restore(original, null));
      if (!advanced(identity)) setDisabled(config, identity, false);
      if (!advanced(target)) setDisabled(config, target, !enabled);
      for (const { value } of bound) {
        const stem = target.name.slice(0, -3);
        value.uploadScriptName = value.uploadScriptName.endsWith('.js') || stem.endsWith('.js') ? target.name : stem;
      }
      return { ...record({ ...target, version: original.version }, config), scriptBackup };
    });
  }

  async function remove(input) {
    const identity = identityOf(input);
    return mutate(input, async ({ config }, undo) => {
      const original = await snapshot(identity);
      checkVersion(original, input.version);
      if (advanced(identity) && references(config, identity.name).length) throw errorWithStatus('脚本仍被图床配置引用，请先解除绑定再删除', 409);
      const scriptBackup = await backup(original);
      await erase(original);
      undo.push(() => restore(original, null));
      if (!advanced(identity)) setDisabled(config, identity, false);
      return { ...record(original, config), removed: true, scriptBackup };
    });
  }

  async function toggle(input) {
    const identity = identityOf(input);
    if (advanced(identity)) throw errorWithStatus('自定义图床脚本由图床配置绑定，不支持生命周期启停');
    if (typeof input.enabled !== 'boolean') throw errorWithStatus('请提供布尔类型的启用状态');
    return mutate(input, async ({ config }) => {
      const original = await snapshot(identity);
      checkVersion(original, input.version);
      setDisabled(config, identity, !input.enabled);
      return { ...record(original, config), scriptBackup: null };
    });
  }

  return { list, read, save, move, remove, toggle };
}
