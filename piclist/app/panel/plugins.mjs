import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?picgo-plugin-[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor']);
const own = (object, key) => Object.hasOwn(object, key);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const empty = value => value === undefined || value === null ||
  (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length);
const displayOnly = field => ['note', 'separator', 'heading', 'group'].includes(field?.type);

function pluginName(name) {
  if (typeof name !== 'string' || name.length > 214 || !PACKAGE.test(name)) {
    throw fail('请提供完整、有效的 PicGo 插件包名');
  }
  return name;
}

function pluginVersion(version) {
  if (version === undefined || version === '') return '';
  if (typeof version !== 'string' || version.length > 128) throw fail('插件版本或标签无效');
  const numeric = '(?:0|[1-9]\\d*)';
  const identifier = '(?:0|[1-9]\\d*|\\d*[a-zA-Z-][a-zA-Z0-9-]*)';
  const semver = new RegExp(`^v?${numeric}\\.${numeric}\\.${numeric}(?:-${identifier}(?:\\.${identifier})*)?(?:\\+[a-zA-Z0-9-]+(?:\\.[a-zA-Z0-9-]+)*)?$`);
  if (!semver.test(version) && !/^[a-zA-Z][a-zA-Z0-9._-]*$/.test(version)) {
    throw fail('插件版本须为完整版本号或 npm 标签');
  }
  return version;
}

function jsonValue(value) {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (Array.isArray(value)) return value.map(item => jsonValue(item) ?? null);
  if (record(value)) return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !FORBIDDEN.has(key))
    .map(([key, item]) => [key, jsonValue(item)])
    .filter(([, item]) => item !== undefined));
  return undefined;
}

function fieldError(field, value) {
  if (field.required && empty(value)) return '请填写必填字段';
  if (value === undefined || value === null) return undefined;
  if (['confirm', 'boolean', 'switch'].includes(field.type) && typeof value !== 'boolean') return '请选择布尔值';
  if (field.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) return '请输入有效数字';
  if (['input', 'text', 'password', 'textarea', 'string'].includes(field.type) && typeof value !== 'string') return '请输入文本';
  const choices = field.choices?.filter(choice => !record(choice) || choice.type !== 'separator')
    .filter(choice => !record(choice) || !choice.disabled)
    .map(choice => record(choice) ? choice.value ?? choice.name : choice);
  if (['checkbox', 'multiselect'].includes(field.type)) {
    if (!Array.isArray(value) || (choices && value.some(item => !choices.some(choice => isDeepStrictEqual(choice, item))))) {
      return '请选择有效的多选值';
    }
  } else if (['list', 'rawlist', 'select', 'expand'].includes(field.type) &&
    choices && !choices.some(choice => isDeepStrictEqual(choice, value))) return '请选择有效选项';
  return undefined;
}

export async function evaluateFields(engine, fields, values = {}) {
  if (!Array.isArray(fields) || !record(values)) throw fail('插件配置表单格式无效');
  const evaluated = [];
  const filtered = jsonValue(values);
  const answers = { ...filtered };
  const errors = {};
  const names = new Set();
  for (const original of fields) {
    if (!record(original) || (!displayOnly(original) &&
        (typeof original.name !== 'string' || !original.name ||
          FORBIDDEN.has(original.name) || names.has(original.name)))) throw fail('插件配置字段名称无效或重复');
    if (!displayOnly(original)) names.add(original.name);
    const field = {};
    try {
      for (const [key, value] of Object.entries(original)) {
        if (FORBIDDEN.has(key) || ['when', 'filter', 'validate', 'transformer'].includes(key)) continue;
        const resolved = typeof value === 'function' ? await value.call(original, answers, engine) : value;
        const serial = jsonValue(resolved);
        if (serial !== undefined) field[key] = serial;
      }
      field.visible = original.when === undefined ? true :
        Boolean(typeof original.when === 'function' ? await original.when(answers) : original.when);
      if (displayOnly(original)) {
        evaluated.push(field);
        continue;
      }
      if (!own(answers, original.name) && own(field, 'default')) answers[original.name] = field.default;
      let value = answers[original.name];
      if (field.visible) {
        if (original.filter && value !== undefined) {
          value = await original.filter(value, answers);
          const serial = jsonValue(value);
          if (serial === undefined && value !== undefined) throw fail('字段过滤结果无效');
          value = serial;
          answers[original.name] = value;
          if (own(values, original.name)) filtered[original.name] = value;
        }
        let error = fieldError(field, value);
        if (!error && original.validate) {
          const result = await original.validate(value, answers);
          if (result === false || typeof result === 'string') error = '字段未通过插件校验';
        }
        if (error) errors[original.name] = error;
      }
      if (value !== undefined) field.value = jsonValue(value);
    } catch {
      if (original.name) field.name = original.name;
      field.type = typeof original.type === 'string' ? original.type : 'input';
      field.visible = true;
      errors[original.name || `hint:${evaluated.length}`] = '插件字段回调执行失败，请检查配置';
    }
    evaluated.push(field);
  }
  return { fields: evaluated, values: filtered, errors };
}

async function readManifest(file) {
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  if (!record(manifest)) throw new Error('插件 package.json 格式无效');
  return manifest;
}

async function inventory(engine, dataDir) {
  const names = new Set();
  const add = name => {
    if (typeof name === 'string' && name.length <= 214 && PACKAGE.test(name)) names.add(name);
  };
  let warning;
  try {
    const manifest = await readManifest(join(dataDir, 'package.json'));
    for (const group of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      Object.keys(manifest[group] || {}).forEach(add);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') warning = '无法读取用户插件 package.json，请检查文件格式';
  }
  const config = engine.getConfig() || {};
  Object.keys(config.picgoPlugins || {}).forEach(add);
  for (const name of await engine.pluginLoader.getFullList()) add(name);
  for (const name of await engine.pluginLoader.getList()) add(name);
  try {
    const modules = join(dataDir, 'node_modules');
    for (const entry of await readdir(modules, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (entry.name.startsWith('@')) {
        try {
          for (const scoped of await readdir(join(modules, entry.name), { withFileTypes: true })) {
            if (scoped.isDirectory() || scoped.isSymbolicLink()) add(`${entry.name}/${scoped.name}`);
          }
        } catch { warning ||= '部分 scoped 插件目录无法读取'; }
      } else add(entry.name);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') warning ||= '用户插件目录无法读取';
  }
  return { names: [...names].sort(), config, warning };
}

function summary(error, config) {
  let message = String(error?.message || error || '插件未成功加载').slice(0, 1000);
  function redact(value) {
    if (!record(value)) return;
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === 'string' && item && /password|secret|token|credential|authorization|key/i.test(key)) {
        message = message.split(item).join('[已隐藏]');
      } else if (record(item)) redact(item);
    }
  }
  redact(config);
  return message.replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[已隐藏]@')
    .replace(/((?:token|password|secret|authorization|api.?key)=)[^&\s]+/gi, '$1[已隐藏]').slice(0, 500);
}

function protections(engine, name, plugin, config) {
  const owned = type => {
    const ids = new Set(engine.helper?.[type]?.pluginIdMap?.get(name) || []);
    const declared = plugin?.[type];
    for (const id of Array.isArray(declared) ? declared : [declared]) if (typeof id === 'string') ids.add(id);
    return ids;
  };
  const uploaderIds = owned('uploader'), transformerIds = owned('transformer');
  const bed = config.picBed || {}, reasons = [];
  if (uploaderIds.has(bed.uploader || bed.current)) reasons.push('当前主图床');
  if (config.settings?.enableSecondUploader && uploaderIds.has(bed.secondUploader)) reasons.push('已启用的第二图床');
  if (transformerIds.has(bed.transformer || 'path')) reasons.push('当前转换器');
  return reasons;
}

async function pluginState(engine, dataDir, name, config, loaded) {
  let metadata, plugin, error;
  let registered = loaded.includes(name);
  try {
    metadata = await readManifest(join(dataDir, 'node_modules', name, 'package.json'));
  } catch (failure) {
    error = failure.code === 'ENOENT' ? '插件包文件缺失，请重新安装或卸载安装记录' : '插件包 package.json 无法读取';
  }
  const enabled = !own(config.picgoPlugins || {}, name) || config.picgoPlugins[name] === true;
  let form = { fields: [], values: jsonValue(config[name]) || {}, errors: {} };
  if (metadata) {
    try {
      plugin = await engine.pluginLoader.getPlugin(name);
    } catch (failure) {
      registered = false;
      error ||= summary(failure, config);
    }
    if (plugin?.config) {
      try { form = await evaluateFields(engine, await plugin.config(engine), record(config[name]) ? config[name] : {}); }
      catch { error ||= '插件配置表单读取失败，请检查插件兼容性'; }
    }
    if (enabled && !registered) error ||= '插件未成功加载，请检查插件兼容性和内核日志';
  }
  const protectedBy = protections(engine, name, plugin, config);
  return {
    name, packageName: name, version: metadata?.version || null, installed: Boolean(metadata),
    enabled, loaded: Boolean(metadata) && registered, error: error || null,
    fields: form.fields, values: form.values, errors: form.errors,
    protectedBy, canDisable: !protectedBy.length, canUninstall: !protectedBy.length
  };
}

export async function getPluginState(engine, dataDir = engine.baseDir) {
  const { names, config, warning } = await inventory(engine, dataDir);
  const loaded = await engine.pluginLoader.getList();
  const items = [];
  for (const name of names) items.push(await pluginState(engine, dataDir, name, config, loaded));
  return { items, ...(warning ? { warning } : {}) };
}

async function findPlugin(engine, name) {
  pluginName(name);
  const { names, config } = await inventory(engine, engine.baseDir);
  if (!names.includes(name)) throw fail('插件不存在，请刷新列表', 404);
  return pluginState(engine, engine.baseDir, name, config, await engine.pluginLoader.getList());
}

export async function savePluginConfig(engine, input) {
  const name = pluginName(input?.name);
  if (!record(input?.values)) throw fail('插件配置必须是字段对象');
  const current = await findPlugin(engine, name);
  if (!current.installed) throw fail('插件包文件缺失，请先重新安装', 404);
  let plugin;
  try { plugin = await engine.pluginLoader.getPlugin(name); }
  catch { throw fail('插件加载失败，无法读取配置表单'); }
  if (typeof plugin?.config !== 'function') throw fail('插件未声明配置表单，请使用 data.json 编辑器');
  let fields;
  try { fields = await plugin.config(engine); }
  catch { throw fail('插件配置表单读取失败，请检查插件兼容性'); }
  if (!Array.isArray(fields)) throw fail('插件配置表单格式无效');
  const allowed = new Set(fields.filter(field => !displayOnly(field)).map(field => field.name));
  for (const key of Object.keys(input.values)) {
    if (FORBIDDEN.has(key) || !allowed.has(key)) throw fail('提交了插件未声明的配置字段');
  }
  const stored = engine.getConfig()?.[name];
  const candidate = { ...(record(stored) ? stored : {}), ...input.values };
  const evaluated = await evaluateFields(engine, fields, candidate);
  if (Object.keys(evaluated.errors).length) {
    throw Object.assign(fail('插件配置无效，请检查必填项、字段类型及插件校验'), { fields: evaluated.errors });
  }
  const next = { ...(record(stored) ? stored : {}) };
  for (const key of Object.keys(input.values)) {
    if (evaluated.fields.find(field => field.name === key)?.visible !== false) {
      next[key] = evaluated.values[key];
    }
  }
  engine.saveConfig({ [`[${JSON.stringify(name)}]`]: next });
  return { name, values: jsonValue(next), fields: evaluated.fields };
}

function guardDependency(state) {
  if (state.protectedBy.length) throw fail(`请先为${state.protectedBy.join('、')}选择可用替代项，再禁用或卸载此插件`, 409);
}

export async function togglePlugin(engine, input) {
  const name = pluginName(input?.name);
  if (typeof input?.enabled !== 'boolean') throw fail('插件启用状态须为布尔值');
  const current = await findPlugin(engine, name);
  if (!input.enabled) guardDependency(current);
  if (input.enabled && !current.installed) throw fail('插件包文件缺失，请先重新安装', 404);
  const flags = { ...engine.getConfig()?.picgoPlugins, [name]: input.enabled };
  if (!input.enabled) engine.pluginLoader.unregisterPlugin(name);
  engine.saveConfig({ picgoPlugins: flags });
  let registrationError;
  if (input.enabled) {
    try { await engine.pluginLoader.registerPlugin(name); }
    catch (error) { registrationError = summary(error, engine.getConfig()); }
  }
  engine.saveConfig({ picgoPlugins: flags });
  const result = await findPlugin(engine, name);
  if (registrationError) result.error = registrationError;
  return result;
}

export async function runPluginOperation(engine, input) {
  const name = pluginName(input?.name);
  if (!['install', 'update', 'uninstall'].includes(input?.action)) throw fail('插件操作无效');
  const version = pluginVersion(input.version);
  if (input.action === 'uninstall' && version) throw fail('卸载操作不能指定版本');
  let current;
  if (input.action !== 'install') {
    current = await findPlugin(engine, name);
    if (input.action === 'uninstall') guardDependency(current);
  }
  let result;
  const config = structuredClone(engine.getConfig() || {});
  try {
    if ((input.action === 'update' && version) ||
        (input.action === 'install' && engine.pluginLoader.hasPlugin(name))) {
      engine.pluginLoader.unregisterPlugin(name);
      engine.saveConfig({ picgoPlugins: config.picgoPlugins || {} });
      try { result = await engine.pluginHandler.install([version ? `${name}@${version}` : name], { silent: true }); }
      finally {
        const flags = { ...engine.getConfig()?.picgoPlugins, ...config.picgoPlugins };
        if (flags[name] === false) engine.pluginLoader.unregisterPlugin(name);
        engine.saveConfig({ picgoPlugins: flags });
      }
    } else {
      result = await engine.pluginHandler[input.action](
        [version ? `${name}@${version}` : name], { silent: true }
      );
    }
  } catch (error) {
    result = { success: false, body: summary(error, config) };
  }
  if (input.action !== 'uninstall' || result?.success === true) {
    const flags = { ...config.picgoPlugins };
    if (input.action === 'uninstall') delete flags[name];
    else if (result?.success === true && !own(flags, name)) flags[name] = true;
    if (own(flags, name) && flags[name] !== true) engine.pluginLoader.unregisterPlugin(name);
    engine.saveConfig({ picgoPlugins: flags });
  }
  const response = {
    action: input.action, name, success: result?.success === true,
    body: result?.success === true ? result.body : summary(result?.body || '插件操作失败', config),
    reloadRequired: result?.success === true
  };
  if (!response.success) response.error = response.body;
  if (input.action !== 'uninstall' || !response.success) {
    const state = await pluginState(engine, engine.baseDir, name, engine.getConfig() || {}, await engine.pluginLoader.getList());
    response.loaded = state.loaded;
    if (response.success && state.error) response.error = state.error;
  }
  return response;
}
