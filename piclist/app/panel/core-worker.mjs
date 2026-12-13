import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { dirname, isAbsolute } from 'node:path';
import { createRequire } from 'node:module';
import { problem } from './config-store.mjs';
import { normalizeField, saveNamedProfile, changeProfile } from './server.mjs';
import { adaptCore } from './core-compat.mjs';
import { setFavorite, pruneFavorites } from './favorites.mjs';

export async function coreFields(engine, rawFields, values = {}, validate = false) {
  const fields = [], result = {};
  const answers = { ...values };
  for (const raw of rawFields || []) {
    if (!raw || typeof raw.name !== 'string' || ['__proto__', 'constructor', 'prototype'].includes(raw.name)) continue;
    if (raw.when === false || (typeof raw.when === 'function' && !await raw.when(answers))) continue;
    const defaultValue = typeof raw.default === 'function' ? await raw.default(answers) : raw.default;
    const choices = typeof raw.choices === 'function' ? await raw.choices(answers) : raw.choices;
    const field = normalizeField({ name: raw.name, label: raw.alias || raw.name, type: /secret|token|password|accesskey|privatekey/i.test(raw.name) && ['input', undefined].includes(raw.type) ? 'password' : raw.type || 'input', required: !!raw.required, default: defaultValue, message: typeof raw.message === 'string' ? raw.message : '', ...(Array.isArray(choices) ? { choices: choices.filter(choice => choice != null && (typeof choice !== 'object' || Object.hasOwn(choice, 'value'))) } : {}) });
    let value = Object.hasOwn(values, raw.name) ? values[raw.name] : field.default;
    if (validate) {
      if (field.required && (value === '' || value === undefined || value === null)) throw problem(`请填写 ${field.label}`);
      if (typeof raw.filter === 'function') value = await raw.filter(value, answers);
      if (Array.isArray(choices) && ['checkbox', 'multiselect'].includes(field.type) && !Array.isArray(value)) throw problem(`${field.label} 必须是多选数组`);
      if (field.required && Array.isArray(value) && !value.length) throw problem(`请填写 ${field.label}`);
      if (value !== undefined && typeof raw.validate === 'function') {
        const validity = await raw.validate(value, answers);
        if (validity !== true && validity !== undefined) throw problem(typeof validity === 'string' ? validity : `${field.label} 校验失败`);
      }
      if (Array.isArray(choices) && value !== undefined) {
        const allowed = field.choices.map(choice => typeof choice === 'object' ? choice.value : choice);
        const selected = Array.isArray(value) ? value : [value];
        if (selected.some(item => !allowed.some(option => Object.is(option, item)))) throw problem(`请选择有效的 ${field.label}`);
      }
      if (value !== undefined && !['string', 'number', 'boolean'].includes(typeof value) && !Array.isArray(value)) throw problem(`${field.label} 格式不正确`);
    }
    if (value !== undefined) result[raw.name] = value;
    answers[raw.name] = value;
    fields.push({ ...field, value });
  }
  return { fields, values: result };
}

async function stateFor(engine) {
  const ids = engine.helper.uploader.getIdList();
  const providers = [];
  for (const id of ids) {
    const plugin = engine.helper.uploader.get(id);
    const profiles = engine.configManager.getAllUploaderConfigs(id);
    const current = engine.configManager.getCurrentUploaderConfig(id);
    const values = current || engine.getConfig('picBed')?.[id] || {};
    let form;
    try { form = await coreFields(engine, await plugin.config?.(engine), values); }
    catch { form = { fields: [], values, error: '扩展配置表单无法加载，请检查插件兼容性' }; }
    providers.push({ id, name: plugin.name || id, fields: form.fields, profiles, defaultProfileId: current?._id || '', values: { ...form.values, ...values } });
  }
  const config = engine.getConfig();
  for (const [id, entry] of Object.entries(config.uploader || {})) if (!ids.includes(id) && entry?.configList?.length) {
    providers.push({ id, name: `${id}（插件不可用）`, available: false, fields: [], profiles: entry.configList, defaultProfileId: entry.defaultId });
  }
  const transformers = [];
  for (const id of engine.helper.transformer.getIdList()) {
    const plugin = engine.helper.transformer.get(id);
    try { transformers.push({ id, name: plugin.name || id, ...(await coreFields(engine, await plugin.config?.(engine), config.transformer?.[id] || {})) }); }
    catch { transformers.push({ id, name: plugin.name || id, fields: [], error: '转换器表单无法加载' }); }
  }
  return {
    ...(config.fnosPanel?.favorites ? { favorites: config.fnosPanel.favorites } : {}),
    version: engine.VERSION, current: config.picBed?.uploader || config.picBed?.current || '',
    providers, transformers, capabilities: {
      providers: providers.filter(provider => provider.available !== false).map(({ id, name }) => ({ id, name })),
      transformers, languages: engine.i18n?.getLanguageList?.() || [], ...(engine.panelFormats ? { convertFormats: engine.panelFormats } : {})
    },
    preferences: { outputFormat: 'URL', autoCopy: false, ...config.fnosPanel?.preferences, encodeOutputURL: !!config.settings?.encodeOutputURL, proxy: config.picBed?.proxy || '' }
  };
}

export async function executeCoreOperation(engine, operation, input = {}, dataDir) {
  if (operation === 'state') return { result: await stateFor(engine), config: engine.getConfig() };
  if (operation === 'plugins.read' || operation.startsWith('plugins.')) {
    const plugins = await import('./plugins.mjs');
    let result;
    if (operation === 'plugins.read') result = await plugins.getPluginState(engine, dataDir);
    else if (operation === 'plugins.toggle') result = await plugins.togglePlugin(engine, input);
    else if (operation === 'plugins.config') result = await plugins.savePluginConfig(engine, input);
    else if (operation === 'plugins.operation') result = await plugins.runPluginOperation(engine, input);
    else throw problem('未知插件操作');
    if (operation !== 'plugins.read') await stateFor(engine);
    return { result, config: engine.getConfig() };
  }
  if (operation === 'form') {
    if (input.kind === 'plugin') {
      if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?picgo-plugin-[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(input.id || '')) throw problem('插件名称无效');
      const plugin = await engine.pluginLoader.getPlugin(input.id);
      if (typeof plugin?.config !== 'function') throw problem('插件未声明配置表单');
      const { evaluateFields } = await import('./plugins.mjs');
      return { result: await evaluateFields(engine, await plugin.config(engine), input.values), config: engine.getConfig() };
    }
    const kind = input.kind === 'transformer' ? 'transformer' : 'uploader';
    const plugin = engine.helper[kind].get(input.id);
    if (!plugin) throw problem('扩展不存在或未启用', 404);
    return { result: await coreFields(engine, await plugin.config?.(engine), input.values), config: engine.getConfig() };
  }
  if (operation === 'transformer.save') {
    if (!engine.helper.transformer.getIdList().includes(input.id)) throw problem('请选择有效转换器');
    const plugin = engine.helper.transformer.get(input.id);
    const form = await coreFields(engine, await plugin.config?.(engine), input.values, true);
    const config = engine.getConfig();
    config.transformer ||= {};
    config.transformer[input.id] = { ...config.transformer[input.id], ...form.values };
    return { result: { ok: true }, config };
  }
  const settings = await import('./settings.mjs');
  if (operation === 'settings.read') return { result: settings.readSettings(engine.getConfig(), input, (await stateFor(engine)).capabilities), config: engine.getConfig() };
  if (operation === 'settings.save') {
    const config = engine.getConfig();
    const validated = structuredClone(input);
    for (const [key, instruction] of Object.entries(validated.changes || {})) {
      if (!key.startsWith('transformer.') || instruction.inherit) continue;
      const id = key.slice('transformer.'.length);
      if (!engine.helper.transformer.getIdList().includes(id)) throw problem('转换器不可用');
      const plugin = engine.helper.transformer.get(id);
      const submitted = instruction.value;
      const values = (await coreFields(engine, await plugin.config?.(engine), { ...config.transformer?.[id], ...submitted }, true)).values;
      instruction.value = Object.fromEntries(Object.keys(submitted).filter(name => Object.hasOwn(values, name)).map(name => [name, values[name]]));
    }
    settings.applySettings(config, validated, (await stateFor(engine)).capabilities);
    if (input.secondTarget) {
      const { providerId, profileId } = input.secondTarget;
      if (!engine.helper.uploader.getIdList().includes(providerId)) throw problem('第二图床不可用');
      const profile = engine.configManager.getAllUploaderConfigs(providerId).find(item => item._id === profileId);
      if (!profile) throw problem('请选择有效的第二图床配置');
      config.picBed ||= {};
      config.picBed.secondUploader = providerId;
      config.picBed.secondUploaderConfig = profile;
    }
    return { result: { ok: true }, config };
  }
  const ids = engine.helper.uploader.getIdList();
  if (operation === 'favorites') {
    const config = engine.getConfig();
    const profiles = ids.includes(input.providerId) ? engine.configManager.getAllUploaderConfigs(input.providerId) :
      config.uploader?.[input.providerId]?.configList;
    if (!Array.isArray(profiles) || !profiles.some(profile => profile._id === input.profileId)) {
      throw problem('配置已不存在，请刷新列表', 404);
    }
    setFavorite(config, input);
    return { result: { ok: true }, config };
  }
  if (!ids.includes(input.id)) throw problem('图床不存在或插件不可用', 404);
  let result;
  if (operation === 'profile') {
    const before = engine.configManager.getAllUploaderConfigs(input.id).find(profile => profile._id === input.profileId);
    result = changeProfile(engine, input, ids);
    const config = engine.getConfig();
    if (input.action === 'copy' && settings.copyProfileSettings) settings.copyProfileSettings(config, before._id, result._id);
    if (input.action === 'delete' && settings.removeProfileSettings) {
      if (config.picBed?.secondUploaderConfig?._id === input.profileId && config.settings?.enableSecondUploader) throw problem('请先更换第二图床配置，再删除此配置', 409);
      settings.removeProfileSettings(config, input.profileId);
      pruneFavorites(config, { providerId: input.id, profileId: input.profileId });
    }
    return { result, config };
  }
  if (operation === 'provider') {
    const plugin = engine.helper.uploader.get(input.id);
    const existing = input.profileId ? engine.configManager.getAllUploaderConfigs(input.id).find(profile => profile._id === input.profileId) : {};
    const form = await coreFields(engine, await plugin.config?.(engine), { ...existing, ...input.values }, true);
    result = saveNamedProfile(engine, input, form.values);
    const config = engine.getConfig();
    if (config.picBed?.secondUploader === input.id && config.picBed?.secondUploaderConfig?._id === result._id) config.picBed.secondUploaderConfig = structuredClone(result);
    if (input.processing) settings.applySettings(config, { scope: 'profile', providerId: input.id, profileId: result._id, changes: input.processing });
    return { result: { profile: result }, config };
  }
  throw problem('未知内核操作');
}

async function main() {
  let response;
  try {
    let body = '';
    for await (const chunk of process.stdin) {
      body += chunk.toString();
      if (Buffer.byteLength(body) > 1024 * 1024) throw problem('内核请求过大', 413);
    }
    const request = JSON.parse(body);
    const modulePath = request.modulePath || process.env.PICLIST_CORE_MODULE || '/usr/local/lib/node_modules/piclist/dist/index.js';
    const { PicGo } = await import(isAbsolute(modulePath) ? pathToFileURL(modulePath).href : modulePath);
    if (typeof PicGo === 'function') adaptCore(PicGo);
    const engine = await PicGo.create(request.configPath);
    try {
      const sharp = createRequire(modulePath)('sharp');
      engine.panelFormats = Object.entries(sharp.format).filter(([, format]) => format.output?.buffer).map(([id]) => id);
    } catch {}
    response = await executeCoreOperation(engine, request.operation, request.input, dirname(request.configPath));
  } catch (error) {
    response = { error: error.status ? error.message : '内核操作失败，请检查配置或插件兼容性', status: error.status || 502 };
  }
  writeFileSync(3, JSON.stringify(response));
  process.exit(0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
