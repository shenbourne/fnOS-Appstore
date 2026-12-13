const SCOPES = ['global', 'provider', 'profile'];
const OUTPUT_FORMATS = ['avif', 'gif', 'heif', 'jpeg', 'jpg', 'jp2', 'jxl', 'png', 'tiff', 'tif', 'webp'];
const LOG_LEVELS = ['all', 'success', 'info', 'warn', 'error'];
const SKIP_EXTENSIONS = ['zip', 'rar', '7z', 'tar', 'gz', 'tar.gz', 'tar.bz2', 'tar.xz'];
const RESERVED_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const clone = value => structuredClone(value);
const present = value => value !== undefined && value !== null;

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function define(key, label, group, type, defaultValue, options = {}) {
  return { key, label, group, type, default: defaultValue, path: key.split('.'), scopes: ['global'], ...options };
}

function processing(module, name, label, type, defaultValue, description, options = {}) {
  return define(`buildIn.${module}.${name}`, label, {
    compress: '压缩和格式', watermark: '水印', rename: '重命名', skipProcess: '跳过处理'
  }[module], type, defaultValue, {
    scopes: module === 'compress' || (module === 'watermark' && name !== 'watermarkFontPath')
      ? SCOPES : ['global', 'profile'],
    description, ...options
  });
}

export const SETTINGS_FIELDS = freeze([
  define('fnosPanel.preferences.outputFormat', '复制链接格式', '复制行为', 'select', 'URL', {
    choices: ['URL', 'markdown', 'HTML'], description: '浏览器复制上传结果时使用的链接格式。'
  }),
  define('fnosPanel.preferences.autoCopy', '上传成功后复制', '复制行为', 'boolean', false, {
    description: '上传完成后自动复制浏览器中的链接。'
  }),
  define('picBed.proxy', '上传请求代理', '上传请求', 'text', '', {
    url: true, description: '内核 Request 请求使用的 HTTP/HTTPS 代理地址。'
  }),
  define('settings.encodeOutputURL', '编码成功日志中的链接', '输出日志编码', 'boolean', false, {
    description: '编码内核成功日志中的 URL。'
  }),
  define('settings.enableSecondUploader', '启用第二图床', '第二图床', 'boolean', false, {
    description: '同时上传到选定的第二图床配置；与主目标为同一配置时内核跳过第二次上传。'
  }),
  define('picBed.secondUploader', '第二图床类型', '第二图床', 'select', '', {
    choices: [], selector: 'provider', description: '选择已有命名配置的图床类型，可与主图床相同。'
  }),
  define('picBed.secondUploaderConfig', '第二图床配置', '第二图床', 'select', '', {
    choices: [], selector: 'profile', description: '选择第二图床使用的命名配置。'
  }),
  define('settings.secondPicBedMode', '第二图床处理方式', '第二图床', 'select', 'shared', {
    choices: [{ name: '共享主图床处理结果', value: 'shared' }, { name: '独立处理原文件', value: 'separate' }],
    description: '共享主图床处理后的文件，或按照第二图床的设置独立处理原文件。'
  }),
  define('silent', '关闭内核日志', '日志', 'boolean', false, {
    description: '关闭内核普通日志输出。'
  }),
  define('debug', '失败时抛出异常', '日志', 'boolean', false, {
    description: '上传失败时抛出异常。'
  }),
  define('settings.logLevel', '日志级别', '日志', 'multiselect', ['all'], {
    choices: LOG_LEVELS, description: '选择全部日志、组合 success/info/warn/error，或清空选择。'
  }),
  define('settings.logPath', '日志文件路径', '日志', 'text', '', {
    description: '容器内可写文件路径；留空使用数据目录中的 piclist.log。'
  }),
  define('settings.logFileSizeLimit', '日志文件大小上限', '日志', 'number', 10, {
    min: 0, unit: 'MB', description: '达到上限时轮转日志并保留上一份；设为 0 时使用 10 MB。'
  }),
  define('settings.language', '内核语言', '语言', 'select', 'zh-CN', {
    choices: ['zh-CN', 'zh-TW', 'en'], description: '选择内核使用的内置或扩展语言。'
  }),
  define('settings.registry', '插件 npm 源', '插件下载', 'text', '', {
    url: true, description: '插件安装和更新使用的 HTTP/HTTPS npm 源；留空沿用 npm 默认设置。'
  }),
  define('settings.proxy', '插件 npm 代理', '插件下载', 'text', '', {
    url: true, description: '插件下载使用的 HTTP/HTTPS 代理地址。'
  }),
  define('picBed.transformer', '输入转换器', '输入转换器', 'select', 'path', {
    choices: ['path', 'base64'], description: '选择文件输入转换器，默认使用 path。'
  }),
  processing('compress', 'quality', '图像质量', 'number', 0,
    '0 跳过质量压缩，1–99 设置压缩质量，100 保持质量。', {
      min: 0, max: 100, integer: true, placeholder: 100
    }),
  processing('compress', 'isConvert', '启用格式转换', 'boolean', false, '将图像转换为所选的输出格式。'),
  processing('compress', 'convertFormat', '输出格式', 'select', 'jpg',
    '选择容器支持的图像输出格式。', { choices: OUTPUT_FORMATS }),
  processing('compress', 'formatConvertObj', '按扩展名转换格式', 'map', {},
    '设置扩展名到输出格式的映射；扩展名由英文字母或数字组成，目标选择可用格式，svg → svg 保留 SVG。', { mapKind: 'formats' }),
  processing('compress', 'isReSize', '调整图像尺寸', 'boolean', false, '按指定宽度和高度调整图像尺寸。', { group: '尺寸' }),
  processing('compress', 'reSizeWidth', '目标宽度', 'number', 0,
    '单位为像素；0 表示未指定宽度。', { group: '尺寸', min: 0, integer: true, unit: 'px', placeholder: 500 }),
  processing('compress', 'reSizeHeight', '目标高度', 'number', 0,
    '单位为像素；0 表示未指定高度。', { group: '尺寸', min: 0, integer: true, unit: 'px', placeholder: 500 }),
  processing('compress', 'longEdgeAsHeight', '按长边作为高度', 'boolean', false,
    '宽度未指定、按高度等比缩放时，使用原图长边作为高度。', { group: '尺寸' }),
  processing('compress', 'skipReSizeOfSmallImg', '跳过小图缩放', 'boolean', false,
    '保持小于目标尺寸的图像原尺寸。', { group: '尺寸' }),
  processing('compress', 'isReSizeByPercent', '按百分比缩放', 'boolean', false,
    '使用原图尺寸百分比进行等比缩放。', { group: '尺寸' }),
  processing('compress', 'reSizePercent', '缩放比例', 'number', 0,
    '原图尺寸的百分比；0 表示未指定缩放比例。', { group: '尺寸', min: 0, unit: '%', placeholder: 50 }),
  processing('compress', 'isFlip', '上下翻转', 'boolean', false, '围绕水平轴翻转图像。', { group: '图像变换' }),
  processing('compress', 'isFlop', '左右翻转', 'boolean', false, '围绕垂直轴翻转图像。', { group: '图像变换' }),
  processing('compress', 'isRotate', '旋转图像', 'boolean', false, '按设定角度旋转图像。', { group: '图像变换' }),
  processing('compress', 'rotateDegree', '旋转角度', 'number', 0,
    '旋转角度，支持负数；0 保持原方向。', { group: '图像变换', unit: '°', placeholder: 90 }),
  processing('compress', 'isRemoveExif', '移除 EXIF', 'boolean', false,
    '删除内核支持格式中的 EXIF 元数据。', { group: '图像变换' }),
  processing('watermark', 'isAddWatermark', '启用水印', 'boolean', false, '为支持的图像添加文字或图片水印。'),
  processing('watermark', 'watermarkType', '水印类型', 'select', 'text',
    '选择文字或图片水印。', { choices: ['text', 'image'] }),
  processing('watermark', 'isFullScreenWatermark', '平铺水印', 'boolean', false, '在整张图像上平铺水印。'),
  processing('watermark', 'watermarkDegree', '水印旋转角度', 'number', 0, '水印旋转角度，支持负数。', { unit: '°' }),
  processing('watermark', 'watermarkText', '水印文字', 'text', '',
    '文字水印内容；留空使用“测试”。'),
  processing('watermark', 'watermarkFontPath', '水印字体路径', 'text', '',
    '容器可访问的字体文件路径；留空使用内核默认字体。'),
  processing('watermark', 'watermarkScaleRatio', '水印宽度比例', 'number', 0,
    '水印宽度占原图宽度的比例，范围 0–1；设为 0 时使用 0.15。', {
      min: 0, max: 1, placeholder: 0.15
    }),
  processing('watermark', 'watermarkColor', '水印文字颜色', 'text', 'rgba(204, 204, 204, 0.45)',
    'SVG 可用的颜色值；留空使用 rgba(204, 204, 204, 0.45)。'),
  processing('watermark', 'watermarkImagePath', '水印图片路径', 'text', '',
    '容器可访问的图片文件路径；留空使用内核自带图标。'),
  processing('watermark', 'watermarkImageOpacity', '图片水印透明度', 'number', 255,
    '0 完全透明，255 完全不透明。', { min: 0, max: 255, integer: true }),
  processing('watermark', 'watermarkPosition', '水印位置', 'select', 'southeast', '水印的图像对齐位置。', {
    choices: ['north', 'northeast', 'southeast', 'south', 'southwest', 'northwest', 'west', 'east', 'center', 'centre']
  }),
  processing('rename', 'enable', '启用重命名', 'boolean', false, '按照文件名模板重命名上传文件。'),
  processing('rename', 'format', '重命名模板', 'text', '{filename}',
    '支持 {filename}、{Y}、{y}、{m}、{d}、{h}、{i}、{s}、{ms}、{timestamp}、{timestampS}、{uuid}、{ulid}、{md5}、{md5-16}、{sha1}、{sha256}、{sha1-N}、{sha256-N}、{str-N}、{localFolder:N}；内核自动附加原扩展名。'),
  processing('skipProcess', 'skipProcessExtList', '跳过处理的扩展名', 'list', SKIP_EXTENSIONS,
    '跳过这些扩展名的文件处理；扩展名以逗号分隔，可带前导点，不区分大小写。留空使用全局列表或内置归档列表。')
]);

function at(object, path) {
  for (const key of path) {
    if (!isRecord(object) || !Object.hasOwn(object, key)) return undefined;
    object = object[key];
  }
  return object;
}

function identifier(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 256 || RESERVED_KEYS.has(value)) {
    fail(`${label}无效`);
  }
  return value;
}

function profilesFor(config, providerId) {
  const provider = at(config, ['uploader', providerId]);
  if (present(provider)) {
    if (!isRecord(provider) || !Array.isArray(provider.configList)) fail('图床命名配置格式不正确');
    return provider.configList.filter(item => isRecord(item) && typeof item._id === 'string');
  }
  const legacy = at(config, ['picBed', providerId]);
  return isRecord(legacy) && typeof legacy._id === 'string' ? [legacy] : [];
}

function resolveTarget(config, target = {}) {
  if (!isRecord(config) || !isRecord(target)) fail('设置对象格式不正确');
  const scope = target.scope ?? 'global';
  if (!SCOPES.includes(scope)) fail('设置范围无效');
  if (scope === 'global') return { scope };
  const providerId = identifier(target.providerId, '图床 ID');
  if (scope === 'provider') return { scope, providerId };
  const profileId = identifier(target.profileId, '配置 ID');
  if (!profilesFor(config, providerId).some(item => item._id === profileId)) fail('命名配置不存在', 404);
  return { scope, providerId, profileId };
}

function processingList(config) {
  const list = at(config, ['buildIn', 'list']);
  if (present(list) && !Array.isArray(list)) fail('命名配置处理设置格式不正确');
  return list || [];
}

function processingEntry(config, profileId) {
  const matches = processingList(config).filter(item => isRecord(item) && item.id === profileId);
  if (matches.length > 1) fail('命名配置处理设置存在重复 ID', 409);
  return matches[0];
}

function choicesFrom(entries) {
  return (entries || []).map(entry => {
    if (typeof entry === 'string') return entry;
    if (!isRecord(entry)) fail('能力选项格式不正确');
    const value = entry.value ?? entry.id;
    if (typeof value !== 'string') fail('能力选项缺少 ID');
    return { name: entry.name || value, value };
  });
}

const choiceValue = choice => typeof choice === 'string' ? choice : choice.value;

function uniqueChoices(choices) {
  const seen = new Set();
  return choices.filter(choice => {
    const value = choiceValue(choice);
    if (seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}

function availableFormats(capabilities) {
  if (capabilities.convertFormats === undefined) return [...OUTPUT_FORMATS];
  if (!Array.isArray(capabilities.convertFormats)) fail('编码格式能力格式不正确');
  return uniqueChoices(choicesFrom(capabilities.convertFormats)).filter(choice => OUTPUT_FORMATS.includes(choiceValue(choice)));
}

function definitions(config, capabilities = {}) {
  if (!isRecord(capabilities)) fail('内核能力格式不正确');
  const result = clone(SETTINGS_FIELDS);
  const formats = availableFormats(capabilities);
  result.find(item => item.key === 'buildIn.compress.convertFormat').choices = formats;
  result.find(item => item.key === 'settings.language').choices = uniqueChoices([
    'zh-CN', 'zh-TW', 'en', ...choicesFrom(capabilities.languages)
  ]);
  if (capabilities.transformers !== undefined) {
    result.find(item => item.key === 'picBed.transformer').choices = uniqueChoices(choicesFrom(capabilities.transformers));
  }
  const providerIds = [
    ...Object.keys(isRecord(config.uploader) ? config.uploader : {}),
    ...Object.entries(isRecord(config.picBed) ? config.picBed : {}).filter(([key, value]) =>
      key !== 'secondUploaderConfig' && isRecord(value) && typeof value._id === 'string'
    ).map(([key]) => key)
  ];
  const providerChoices = uniqueChoices([
    ...choicesFrom(capabilities.providers),
    ...providerIds.filter(id => !RESERVED_KEYS.has(id))
  ]).filter(choice => profilesFor(config, choiceValue(choice)).length > 0);
  result.find(item => item.key === 'picBed.secondUploader').choices = [{ name: '未选择', value: '' }, ...providerChoices];
  const secondaryId = at(config, ['picBed', 'secondUploader']);
  result.find(item => item.key === 'picBed.secondUploaderConfig').choices = secondaryId
    ? profilesFor(config, secondaryId).map(item => ({ name: item._configName || item._id, value: item._id })) : [];
  const transformers = new Map();
  for (const item of capabilities.transformers || []) {
    const id = typeof item === 'string' ? item : item.value ?? item.id;
    identifier(id, '转换器 ID');
    if (isRecord(item) && Array.isArray(item.fields) && item.fields.length) transformers.set(id, item);
  }
  for (const id of Object.keys(isRecord(config.transformer) ? config.transformer : {})) {
    identifier(id, '转换器 ID');
    if (!transformers.has(id)) transformers.set(id, { name: id, fields: [] });
  }
  for (const [id, item] of transformers) {
    result.push(define(`transformer.${id}`, `${item.name || id} 配置`, '输入转换器', 'map', {}, {
      path: ['transformer', id], mapKind: 'transformer', fields: clone(item.fields),
      description: '设置输入转换器的配置参数。'
    }));
  }
  return result;
}

function layerValue(config, definition, target) {
  if (target.scope === 'global') return at(config, definition.path);
  const [, module, name] = definition.path;
  if (target.scope === 'provider') return at(config, ['buildIn', module, `${name}Map`, target.providerId]);
  return at(processingEntry(config, target.profileId), [module, name]);
}

function resolvedValue(config, definition, target) {
  const own = layerValue(config, definition, target);
  if (definition.key === 'buildIn.skipProcess.skipProcessExtList') {
    return own || at(config, definition.path) || definition.default;
  }
  if (present(own)) return own;
  if (target.scope === 'profile' && definition.scopes.includes('provider')) {
    const parent = layerValue(config, definition, { ...target, scope: 'provider' });
    if (present(parent)) return parent;
  }
  return at(config, definition.path) ?? definition.default;
}

function displayValue(definition, value) {
  if (!present(value)) return null;
  if (definition.key === 'picBed.secondUploaderConfig') return typeof value === 'string' ? value : value._id || '';
  if (definition.key === 'settings.logLevel') return Array.isArray(value) ? clone(value) : [value];
  if (definition.type === 'list') {
    return Array.isArray(value) ? clone(value) : String(value).split(',').map(item => item.trim()).filter(Boolean);
  }
  if (definition.mapKind === 'formats' && typeof value === 'string') {
    try { return JSON.parse(value); } catch { return {}; }
  }
  return clone(value);
}

function effectiveValue(definition, value) {
  if (definition.key === 'settings.language') {
    return definition.choices.some(choice => choiceValue(choice) === value) ? value : 'zh-CN';
  }
  if (definition.type === 'boolean') return !!value;
  if (definition.type === 'number') {
    const numeric = Number(value);
    if (definition.key === 'settings.logFileSizeLimit') return Number.isFinite(numeric) && numeric > 0 ? numeric : 10;
    return Number.isFinite(numeric) ? numeric : 0;
  }
  if ([
    'buildIn.compress.convertFormat', 'buildIn.watermark.watermarkType', 'buildIn.watermark.watermarkColor',
    'buildIn.watermark.watermarkPosition', 'buildIn.rename.format', 'picBed.transformer'
  ].includes(definition.key)) return value || clone(definition.default);
  if (definition.key === 'settings.secondPicBedMode') return value === 'separate' ? 'separate' : 'shared';
  return displayValue(definition, value);
}

export function readSettings(config, target = {}, capabilities = {}) {
  const selected = resolveTarget(config, target);
  return {
    ...selected,
    fields: definitions(config, capabilities).filter(definition => definition.scopes.includes(selected.scope)).map(definition => {
      const stored = layerValue(config, definition, selected);
      return {
        ...definition, value: displayValue(definition, stored), inherited: !present(stored),
        effective: effectiveValue(definition, resolvedValue(config, definition, selected)),
        ...(selected.scope === 'global' ? {} : {
          parentValue: effectiveValue(definition, resolvedValue(config, definition, {
            ...selected, scope: selected.scope === 'profile' && definition.scopes.includes('provider') ? 'provider' : 'global'
          }))
        })
      };
    })
  };
}

function validateJson(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (Array.isArray(value)) { for (const child of value) validateJson(child); return; }
  if (isRecord(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    for (const child of Object.values(value)) validateJson(child);
    return;
  }
  fail('配置值必须为有效 JSON');
}

function validateValue(definition, value, capabilities) {
  if (!present(value)) fail(`${definition.label}不能为 null 或 undefined`);
  if (definition.type === 'boolean') {
    if (typeof value !== 'boolean') fail(`${definition.label}必须是布尔值`);
  } else if (definition.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)
      || (definition.integer && !Number.isInteger(value))
      || (definition.min !== undefined && value < definition.min)
      || (definition.max !== undefined && value > definition.max)) fail(`${definition.label}数值超出范围或格式不正确`);
  } else if (definition.type === 'text') {
    if (typeof value !== 'string' || value.length > 65536) fail(`${definition.label}必须是文本`);
    if (definition.url && value !== '') {
      let parsed;
      try { parsed = new URL(value); } catch { fail(`${definition.label}地址格式不正确`); }
      if (!['http:', 'https:'].includes(parsed.protocol)) fail(`${definition.label}仅支持 HTTP 或 HTTPS`);
    }
  } else if (definition.type === 'select') {
    if (definition.selector === 'profile') {
      if (isRecord(value)) value = value._id;
      if (typeof value !== 'string') fail('请选择有效的第二图床配置 ID');
    } else {
      if (typeof value !== 'string') fail(`${definition.label}必须是选项字符串`);
      const choices = definition.choices.map(choiceValue);
      if (definition.key === 'settings.language' && capabilities.languages === undefined) {
        if (!/^[\w-]+$/.test(value)) fail('内核语言 ID 格式不正确');
      } else if (definition.key === 'picBed.transformer' && capabilities.transformers === undefined) {
        identifier(value, '转换器 ID');
      } else if (!definition.selector && !choices.includes(value)) fail(`${definition.label}选项无效`);
    }
  } else if (definition.type === 'multiselect') {
    if (definition.key === 'settings.logLevel' && typeof value === 'string') {
      if (!LOG_LEVELS.includes(value)) fail('日志级别无效');
    } else if (!Array.isArray(value) || value.some(item => !definition.choices.map(choiceValue).includes(item))) {
      fail(`${definition.label}必须是有效选项数组`);
    }
  } else if (definition.type === 'list') {
    if (typeof value === 'string') return value;
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || item.includes(','))) {
      fail(`${definition.label}必须是扩展名字符串数组`);
    }
    return value.join(',');
  } else if (definition.type === 'map') {
    if (!isRecord(value)) fail(`${definition.label}必须是对象`);
    validateJson(value);
    if (definition.mapKind === 'formats') {
      const formats = availableFormats(capabilities).map(choiceValue);
      for (const [extension, format] of Object.entries(value)) {
        if (!/^[a-zA-Z0-9]+$/.test(extension) || typeof format !== 'string'
          || !(formats.includes(format) || (extension.toLowerCase() === 'svg' && format === 'svg'))) {
          fail('扩展名或目标编码格式无效');
        }
      }
    }
  }
  return clone(value);
}

function writePath(config, path, instruction) {
  let container = config;
  const parents = [];
  for (const key of path.slice(0, -1)) {
    if (!Object.hasOwn(container, key)) {
      if (instruction.inherit) return;
      container[key] = {};
    }
    if (!isRecord(container[key])) fail('已有设置容器格式不正确，请先检查 data.json');
    parents.push([container, key]);
    container = container[key];
  }
  const key = path.at(-1);
  if (!instruction.inherit) { container[key] = clone(instruction.value); return; }
  delete container[key];
  for (const [parent, child] of parents.reverse()) {
    if (Object.keys(parent[child]).length > 0) break;
    delete parent[child];
  }
}

function writeSetting(config, definition, target, instruction) {
  if (target.scope === 'global') {
    if (definition.mapKind === 'transformer' && !instruction.inherit) {
      const previous = at(config, definition.path);
      if (present(previous) && !isRecord(previous)) fail('转换器配置格式不正确');
      instruction = { value: { ...previous, ...instruction.value } };
    }
    writePath(config, definition.path, instruction);
    return;
  }
  const [, module, name] = definition.path;
  if (target.scope === 'provider') {
    writePath(config, ['buildIn', module, `${name}Map`, target.providerId], instruction);
    return;
  }
  let entry = processingEntry(config, target.profileId);
  if (!entry) {
    if (instruction.inherit) return;
    if (!Object.hasOwn(config, 'buildIn')) config.buildIn = {};
    if (!isRecord(config.buildIn)) fail('图片处理配置格式不正确');
    if (!present(config.buildIn.list)) config.buildIn.list = [];
    entry = { id: target.profileId };
    config.buildIn.list.push(entry);
  }
  writePath(entry, [module, name], instruction);
  if (Object.keys(entry).every(key => key === 'id')) config.buildIn.list.splice(config.buildIn.list.indexOf(entry), 1);
}

function synchronizeSecond(config, changed) {
  const providerChanged = changed.has('picBed.secondUploader');
  const profileChanged = changed.has('picBed.secondUploaderConfig');
  const enabledChanged = changed.has('settings.enableSecondUploader');
  if (!providerChanged && !profileChanged && !enabledChanged) return;
  const providerId = at(config, ['picBed', 'secondUploader']);
  const stored = at(config, ['picBed', 'secondUploaderConfig']);
  let profileId = typeof stored === 'string' ? stored : stored?._id;
  if (!providerId) {
    if ((profileChanged && profileId) || (enabledChanged && at(config, ['settings', 'enableSecondUploader']))) {
      fail('请先选择第二图床及命名配置');
    }
    if (providerChanged || profileChanged) {
      writePath(config, ['picBed', 'secondUploaderConfig'], { value: {} });
      if (at(config, ['settings', 'enableSecondUploader'])) writePath(config, ['settings', 'enableSecondUploader'], { value: false });
    }
    return;
  }
  identifier(providerId, '第二图床 ID');
  const profiles = profilesFor(config, providerId);
  if (!profiles.length) {
    if (providerChanged || profileChanged || at(config, ['settings', 'enableSecondUploader'])) fail('第二图床没有可用命名配置', 404);
    return;
  }
  if (providerChanged && !profileChanged && !profiles.some(item => item._id === profileId)) {
    profileId = at(config, ['uploader', providerId, 'defaultId']) || profiles[0]._id;
  }
  if (!providerChanged && !profileChanged && !at(config, ['settings', 'enableSecondUploader'])) return;
  const selected = profiles.find(item => item._id === profileId);
  if (!selected) fail('第二图床命名配置不存在', 404);
  writePath(config, ['picBed', 'secondUploaderConfig'], { value: selected });
}

export function applySettings(config, input, capabilities = {}) {
  if (!isRecord(input) || !isRecord(input.changes)) fail('设置变更格式不正确');
  const target = resolveTarget(config, input);
  const inventory = new Map(definitions(config, capabilities).map(definition => [definition.key, definition]));
  const operations = Object.entries(input.changes).map(([key, instruction]) => {
    const definition = inventory.get(key);
    if (!definition || !definition.scopes.includes(target.scope)) fail(`当前层不支持设置 ${key}`);
    if (!isRecord(instruction)) fail(`${key}的变更格式不正确`);
    const keys = Object.keys(instruction);
    if (keys.length !== 1 || (keys[0] !== 'value' && !(keys[0] === 'inherit' && instruction.inherit === true))) {
      fail(`${key}须明确指定 value 或 inherit:true`);
    }
    return { definition, instruction: instruction.inherit ? { inherit: true } : {
      value: validateValue(definition, instruction.value, capabilities)
    } };
  });
  const draft = clone(config);
  const roots = new Set();
  for (const operation of operations) {
    writeSetting(draft, operation.definition, target, operation.instruction);
    roots.add(target.scope === 'global' ? operation.definition.path[0] : 'buildIn');
  }
  if (target.scope === 'global') {
    const changed = new Set(operations.map(operation => operation.definition.key));
    synchronizeSecond(draft, changed);
    if (changed.has('picBed.secondUploader') || changed.has('picBed.secondUploaderConfig') || changed.has('settings.enableSecondUploader')) {
      roots.add('picBed');
      roots.add('settings');
    }
  }
  for (const root of roots) {
    if (Object.hasOwn(draft, root)) config[root] = draft[root];
    else delete config[root];
  }
  return config;
}

export function copyProfileSettings(config, sourceProfileId, targetProfileId) {
  identifier(sourceProfileId, '源配置 ID');
  identifier(targetProfileId, '目标配置 ID');
  if (sourceProfileId === targetProfileId) fail('源配置与目标配置不能相同', 409);
  const source = processingEntry(config, sourceProfileId);
  if (processingEntry(config, targetProfileId)) fail('目标配置已有处理设置', 409);
  if (source) config.buildIn.list.push({ ...clone(source), id: targetProfileId });
  return config;
}

export function removeProfileSettings(config, profileId) {
  identifier(profileId, '配置 ID');
  const list = processingList(config);
  if (list.some(item => isRecord(item) && item.id === profileId)) {
    config.buildIn.list = list.filter(item => !isRecord(item) || item.id !== profileId);
  }
  return config;
}
