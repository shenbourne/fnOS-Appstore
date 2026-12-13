import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  SETTINGS_FIELDS, readSettings, applySettings, copyProfileSettings, removeProfileSettings
} from '../piclist/app/panel/settings.mjs';
const compressKeys = [
  'quality', 'isConvert', 'convertFormat', 'formatConvertObj', 'isReSize', 'reSizeWidth',
  'reSizeHeight', 'longEdgeAsHeight', 'skipReSizeOfSmallImg', 'isReSizeByPercent',
  'reSizePercent', 'isFlip', 'isFlop', 'isRotate', 'rotateDegree', 'isRemoveExif'
];
const watermarkKeys = [
  'isAddWatermark', 'watermarkType', 'isFullScreenWatermark', 'watermarkDegree',
  'watermarkText', 'watermarkFontPath', 'watermarkScaleRatio', 'watermarkColor',
  'watermarkImagePath', 'watermarkImageOpacity', 'watermarkPosition'
];
const globalKeys = [
  'fnosPanel.preferences.outputFormat', 'fnosPanel.preferences.autoCopy', 'picBed.proxy',
  'settings.encodeOutputURL', 'settings.enableSecondUploader', 'picBed.secondUploader',
  'picBed.secondUploaderConfig', 'settings.secondPicBedMode', 'silent', 'debug',
  'settings.logLevel', 'settings.logPath', 'settings.logFileSizeLimit', 'settings.language',
  'settings.registry', 'settings.proxy', 'picBed.transformer',
  ...compressKeys.map(key => `buildIn.compress.${key}`),
  ...watermarkKeys.map(key => `buildIn.watermark.${key}`),
  'buildIn.rename.enable', 'buildIn.rename.format', 'buildIn.skipProcess.skipProcessExtList'
];

function fixture() {
  return {
    unknown: { keep: [false, 0, ''] },
    fnosPanel: { preferences: { autoCopy: false, extra: 'keep' }, extra: 'keep' },
    settings: { language: 'en', logLevel: 'warn', extra: 'keep', autoRename: true },
    picBed: { uploader: 'local', current: 'webdav', local: { _id: 'one' }, extra: 'keep' },
    uploader: {
      local: {
        defaultId: 'one', extra: 'keep',
        configList: [
          { _id: 'one', _configName: 'Notes', path: '/notes', extra: { keep: true } },
          { _id: 'two', _configName: 'Blog', path: '/blog' }
        ]
      },
      webdav: { defaultId: 'three', configList: [{ _id: 'three', _configName: 'Web', url: 'https://example.test' }] }
    },
    buildIn: {
      extra: { keep: true },
      compress: { quality: 80, isFlip: true, qualityMap: { local: 60, webdav: 70 }, extra: 'keep' },
      watermark: { watermarkText: 'Global', watermarkFontPath: '/fonts/global.ttf', extra: 'keep' },
      rename: { enable: true, format: '{filename}', extra: 'keep' },
      skipProcess: { skipProcessExtList: 'zip,rar', extra: 'keep' },
      list: [
        { id: 'one', compress: { quality: 40, extra: 'keep' }, watermark: { extra: 'keep' }, extra: { keep: true } },
        { id: 'three', compress: { quality: 30 }, extra: 'other profile' }
      ]
    }
  };
}

const field = (result, key) => {
  const found = result.fields.find(item => item.key === key);
  assert.ok(found, `Missing field ${key}`);
  return found;
};

test('scoped placeholders resolve the real parent independently of the current override', () => {
  const config = fixture();
  const provider = readSettings(config, { scope: 'provider', providerId: 'local' });
  assert.equal(field(provider, 'buildIn.compress.quality').parentValue, 80);
  const profile = readSettings(config, { scope: 'profile', providerId: 'local', profileId: 'one' });
  assert.equal(field(profile, 'buildIn.compress.quality').effective, 40);
  assert.equal(field(profile, 'buildIn.compress.quality').parentValue, 60);
  assert.equal(field(profile, 'buildIn.watermark.watermarkFontPath').parentValue, '/fonts/global.ttf');
});
const provider = { scope: 'provider', providerId: 'local' };
const profile = { scope: 'profile', providerId: 'local', profileId: 'one' };
const update = (config, target, changes, capabilities) => applySettings(config, { ...target, changes }, capabilities);
const values = changes => Object.fromEntries(Object.entries(changes).map(([key, value]) => [key, { value }]));

test('exports the settings API and exposes every supported global setting without writing defaults', () => {
  assert.equal(typeof readSettings, 'function');
  assert.equal(typeof applySettings, 'function');
  assert.ok(Array.isArray(SETTINGS_FIELDS));
  const config = {};
  const result = readSettings(config);
  assert.deepEqual(result.fields.map(item => item.key).sort(), [...globalKeys].sort());
  for (const item of result.fields) {
    assert.ok(item.label && item.group && item.description);
    assert.ok(['boolean', 'number', 'text', 'select', 'multiselect', 'map', 'list'].includes(item.type));
    for (const key of ['default', 'value', 'inherited', 'effective']) assert.ok(Object.hasOwn(item, key), `${item.key}: ${key}`);
    assert.ok(SETTINGS_FIELDS.some(definition => definition.key === item.key));
  }
  assert.deepEqual(config, {});
  assert.equal(field(result, 'buildIn.compress.quality').effective, 0);
  assert.equal(field(result, 'buildIn.compress.reSizeWidth').effective, 0);
  assert.equal(field(result, 'buildIn.watermark.watermarkImageOpacity').effective, 255);
  assert.equal(field(result, 'buildIn.watermark.watermarkPosition').effective, 'southeast');
  assert.equal(field(result, 'settings.logFileSizeLimit').effective, 10);
  assert.deepEqual(field(result, 'settings.logLevel').effective, ['all']);
  assert.equal(field(result, 'picBed.transformer').effective, 'path');
  assert.equal(field(result, 'settings.language').effective, 'zh-CN');
  assert.ok(!result.fields.some(item => /autoRename|manualRename|settings\.rename/.test(item.key)));
});

test('limits the available fields to the scopes consumed by Core', () => {
  const config = fixture();
  const providerKeys = [
    ...compressKeys.map(key => `buildIn.compress.${key}`),
    ...watermarkKeys.filter(key => key !== 'watermarkFontPath').map(key => `buildIn.watermark.${key}`)
  ];
  const profileKeys = [
    ...compressKeys.map(key => `buildIn.compress.${key}`),
    ...watermarkKeys.map(key => `buildIn.watermark.${key}`),
    'buildIn.rename.enable', 'buildIn.rename.format', 'buildIn.skipProcess.skipProcessExtList'
  ];
  assert.deepEqual(readSettings(config, provider).fields.map(item => item.key).sort(), providerKeys.sort());
  assert.deepEqual(readSettings(config, profile).fields.map(item => item.key).sort(), profileKeys.sort());
  assert.equal(field(readSettings(config, provider), 'buildIn.compress.quality').effective, 60);
  assert.equal(field(readSettings(config, profile), 'buildIn.compress.quality').effective, 40);
});

test('round trips every compression and watermark override to the exact provider Map', () => {
  const config = fixture();
  const changes = {
    'buildIn.compress.quality': 0, 'buildIn.compress.isConvert': false,
    'buildIn.compress.convertFormat': 'png', 'buildIn.compress.formatConvertObj': { svg: 'png', bmp: 'webp' },
    'buildIn.compress.isReSize': false, 'buildIn.compress.reSizeWidth': 0,
    'buildIn.compress.reSizeHeight': 900, 'buildIn.compress.longEdgeAsHeight': false,
    'buildIn.compress.skipReSizeOfSmallImg': false, 'buildIn.compress.isReSizeByPercent': false,
    'buildIn.compress.reSizePercent': 0, 'buildIn.compress.isFlip': false,
    'buildIn.compress.isFlop': false, 'buildIn.compress.isRotate': false,
    'buildIn.compress.rotateDegree': 0, 'buildIn.compress.isRemoveExif': false,
    'buildIn.watermark.isAddWatermark': false, 'buildIn.watermark.watermarkType': 'image',
    'buildIn.watermark.isFullScreenWatermark': false, 'buildIn.watermark.watermarkDegree': 0,
    'buildIn.watermark.watermarkText': '', 'buildIn.watermark.watermarkScaleRatio': 0,
    'buildIn.watermark.watermarkColor': '', 'buildIn.watermark.watermarkImagePath': '',
    'buildIn.watermark.watermarkImageOpacity': 0, 'buildIn.watermark.watermarkPosition': 'center'
  };
  update(config, provider, values(changes));
  const result = readSettings(config, provider);
  for (const [key, value] of Object.entries(changes)) {
    const [, group, name] = key.split('.');
    assert.deepEqual(config.buildIn[group][`${name}Map`].local, value, key);
    assert.deepEqual(field(result, key).value, value, key);
    assert.equal(field(result, key).inherited, false, key);
  }
  assert.equal(config.buildIn.compress.quality, 80);
  assert.equal(config.buildIn.compress.qualityMap.webdav, 70);
  assert.equal(config.buildIn.compress.extra, 'keep');
  assert.equal(config.buildIn.list[0].compress.quality, 40);
});

test('profile settings use buildIn.list id and preserve falsy overrides and all unknown siblings', () => {
  const config = fixture();
  const before = structuredClone(config);
  const changes = {
    'buildIn.compress.quality': 0, 'buildIn.compress.isFlip': false,
    'buildIn.watermark.watermarkText': '', 'buildIn.watermark.watermarkFontPath': '',
    'buildIn.watermark.watermarkImageOpacity': 0, 'buildIn.rename.enable': false,
    'buildIn.rename.format': '', 'buildIn.skipProcess.skipProcessExtList': []
  };
  update(config, profile, values(changes));
  assert.deepEqual(config.buildIn.list[0], {
    id: 'one', compress: { quality: 0, isFlip: false, extra: 'keep' },
    watermark: { extra: 'keep', watermarkText: '', watermarkFontPath: '', watermarkImageOpacity: 0 },
    rename: { enable: false, format: '' }, skipProcess: { skipProcessExtList: '' }, extra: { keep: true }
  });
  const result = readSettings(config, profile);
  assert.equal(field(result, 'buildIn.compress.quality').effective, 0);
  assert.equal(field(result, 'buildIn.compress.isFlip').effective, false);
  assert.equal(field(result, 'buildIn.watermark.watermarkText').effective, '');
  assert.equal(field(result, 'buildIn.watermark.watermarkImageOpacity').effective, 0);
  assert.equal(field(result, 'buildIn.watermark.watermarkFontPath').value, '');
  assert.equal(field(result, 'buildIn.rename.format').value, '');
  assert.deepEqual(field(result, 'buildIn.skipProcess.skipProcessExtList').effective, ['zip', 'rar']);
  assert.deepEqual(config.buildIn.list[1], before.buildIn.list[1]);
  assert.deepEqual(config.uploader, before.uploader);
  assert.deepEqual(config.unknown, before.unknown);
  assert.deepEqual(config.settings, before.settings);
  assert.deepEqual(config.buildIn.compress, before.buildIn.compress);
});

test('every processing field round trips at profile scope without changing global or provider values', () => {
  const config = fixture();
  const changes = {
    'buildIn.compress.quality': 20, 'buildIn.compress.isConvert': true,
    'buildIn.compress.convertFormat': 'webp', 'buildIn.compress.formatConvertObj': { jpeg: 'png' },
    'buildIn.compress.isReSize': true, 'buildIn.compress.reSizeWidth': 100,
    'buildIn.compress.reSizeHeight': 200, 'buildIn.compress.longEdgeAsHeight': true,
    'buildIn.compress.skipReSizeOfSmallImg': true, 'buildIn.compress.isReSizeByPercent': true,
    'buildIn.compress.reSizePercent': 25, 'buildIn.compress.isFlip': true,
    'buildIn.compress.isFlop': true, 'buildIn.compress.isRotate': true,
    'buildIn.compress.rotateDegree': -90, 'buildIn.compress.isRemoveExif': true,
    'buildIn.watermark.isAddWatermark': true, 'buildIn.watermark.watermarkType': 'text',
    'buildIn.watermark.isFullScreenWatermark': true, 'buildIn.watermark.watermarkDegree': -20,
    'buildIn.watermark.watermarkText': 'Notes', 'buildIn.watermark.watermarkFontPath': '/fonts/custom.ttf',
    'buildIn.watermark.watermarkScaleRatio': 0.15, 'buildIn.watermark.watermarkColor': '#abcdef',
    'buildIn.watermark.watermarkImagePath': '/data/watermark.png',
    'buildIn.watermark.watermarkImageOpacity': 120, 'buildIn.watermark.watermarkPosition': 'centre',
    'buildIn.rename.enable': true, 'buildIn.rename.format': '{Y}/{filename}-{sha256-8}',
    'buildIn.skipProcess.skipProcessExtList': ['zip', 'tar.gz']
  };
  const otherProfile = structuredClone(config.buildIn.list[0]);
  update(config, { scope: 'profile', providerId: 'local', profileId: 'two' }, values(changes));
  const result = readSettings(config, { scope: 'profile', providerId: 'local', profileId: 'two' });
  for (const [key, value] of Object.entries(changes)) assert.deepEqual(field(result, key).value, value, key);
  assert.equal(config.buildIn.list.find(item => item.id === 'two').skipProcess.skipProcessExtList, 'zip,tar.gz');
  assert.deepEqual(config.buildIn.list[0], otherProfile);
  assert.equal(config.buildIn.compress.qualityMap.local, 60);
  assert.equal(config.buildIn.compress.quality, 80);
});

test('inherit deletes just the current layer and immediately reveals the next effective value', () => {
  const config = fixture();
  update(config, profile, { 'buildIn.compress.quality': { inherit: true } });
  assert.deepEqual(config.buildIn.list[0].compress, { extra: 'keep' });
  assert.equal(field(readSettings(config, profile), 'buildIn.compress.quality').inherited, true);
  assert.equal(field(readSettings(config, profile), 'buildIn.compress.quality').effective, 60);
  update(config, provider, { 'buildIn.compress.quality': { inherit: true } });
  assert.deepEqual(config.buildIn.compress.qualityMap, { webdav: 70 });
  assert.equal(field(readSettings(config, profile), 'buildIn.compress.quality').effective, 80);
  update(config, { scope: 'global' }, { 'buildIn.compress.quality': { inherit: true } });
  assert.equal(field(readSettings(config, profile), 'buildIn.compress.quality').effective, 0);
  assert.equal(config.buildIn.compress.extra, 'keep');
  const untouched = structuredClone(config);
  update(config, { scope: 'profile', providerId: 'local', profileId: 'two' }, {
    'buildIn.compress.isFlip': { inherit: true }
  });
  assert.deepEqual(config, untouched);
});

test('round trips global settings, keeps log strings on unrelated edits, and accepts log combinations and silence', () => {
  const config = fixture();
  update(config, { scope: 'global' }, values({
    'fnosPanel.preferences.outputFormat': 'HTML', 'fnosPanel.preferences.autoCopy': false,
    'picBed.proxy': '', 'settings.encodeOutputURL': false, 'silent': false, 'debug': true,
    'settings.logPath': '', 'settings.logFileSizeLimit': 0, 'settings.language': 'zh-TW',
    'settings.registry': 'https://registry.npmjs.org', 'settings.proxy': 'https://proxy.example.test:8443',
    'picBed.transformer': 'base64', 'settings.secondPicBedMode': 'separate',
    'buildIn.compress.quality': 0, 'buildIn.watermark.watermarkImageOpacity': 0,
    'buildIn.skipProcess.skipProcessExtList': ''
  }));
  assert.equal(config.settings.logLevel, 'warn');
  assert.deepEqual(field(readSettings(config), 'settings.logLevel').value, ['warn']);
  assert.equal(config.fnosPanel.preferences.extra, 'keep');
  assert.equal(config.fnosPanel.extra, 'keep');
  assert.equal(config.settings.extra, 'keep');
  assert.equal(config.settings.autoRename, true);
  assert.equal(config.settings.logFileSizeLimit, 0);
  assert.equal(field(readSettings(config), 'settings.logFileSizeLimit').effective, 10);
  update(config, { scope: 'global' }, { 'settings.logLevel': { value: ['info', 'warn', 'error'] } });
  assert.deepEqual(config.settings.logLevel, ['info', 'warn', 'error']);
  update(config, { scope: 'global' }, { 'settings.logLevel': { value: [] } });
  assert.deepEqual(config.settings.logLevel, []);
  assert.deepEqual(field(readSettings(config), 'settings.logLevel').effective, []);
  update(config, { scope: 'global' }, { 'settings.logLevel': { value: 'all' } });
  assert.equal(config.settings.logLevel, 'all');
  assert.deepEqual(field(readSettings(config), 'settings.logLevel').effective, ['all']);
});

test('capabilities determine encoder, language and transformer choices without sharing mutable metadata', () => {
  const capabilities = {
    convertFormats: ['jpg', 'png', 'webp'],
    languages: ['ja', { name: 'Français', value: 'fr' }],
    transformers: [{ id: 'path', name: '文件路径' }, { id: 'custom.v2', name: '自定义', fields: [
      { name: 'token.part', type: 'password', default: '', required: true }
    ] }]
  };
  const config = { transformer: { 'custom.v2': { 'token.part': '', extra: 'keep' } } };
  const result = readSettings(config, {}, capabilities);
  assert.deepEqual(field(result, 'buildIn.compress.convertFormat').choices, ['jpg', 'png', 'webp']);
  const choiceValues = choices => choices.map(choice => typeof choice === 'string' ? choice : choice.value);
  assert.deepEqual(choiceValues(field(result, 'settings.language').choices), ['zh-CN', 'zh-TW', 'en', 'ja', 'fr']);
  assert.deepEqual(choiceValues(field(result, 'picBed.transformer').choices), ['path', 'custom.v2']);
  const extension = field(result, 'transformer.custom.v2');
  assert.equal(extension.type, 'map');
  assert.deepEqual(extension.fields, capabilities.transformers[1].fields);
  assert.deepEqual(extension.value, { 'token.part': '', extra: 'keep' });
  update(config, {}, { 'transformer.custom.v2': { value: { 'token.part': 'new', extra: 'keep' } } }, capabilities);
  assert.deepEqual(config.transformer, { 'custom.v2': { 'token.part': 'new', extra: 'keep' } });
  extension.fields[0].name = 'changed';
  field(result, 'buildIn.compress.convertFormat').choices.push('raw');
  assert.equal(capabilities.transformers[1].fields[0].name, 'token.part');
  assert.deepEqual(field(readSettings({}, {}, capabilities), 'buildIn.compress.convertFormat').choices, ['jpg', 'png', 'webp']);
});

test('selects a secondary profile by identity and stores the complete fresh Core snapshot', () => {
  const config = fixture();
  update(config, {}, values({
    'picBed.secondUploader': 'local', 'picBed.secondUploaderConfig': 'two',
    'settings.enableSecondUploader': true
  }));
  assert.equal(config.picBed.secondUploader, 'local');
  assert.deepEqual(config.picBed.secondUploaderConfig, { _id: 'two', _configName: 'Blog', path: '/blog' });
  assert.notEqual(config.picBed.secondUploaderConfig, config.uploader.local.configList[1]);
  const result = readSettings(config);
  assert.equal(field(result, 'picBed.secondUploaderConfig').value, 'two');
  assert.deepEqual(field(result, 'picBed.secondUploaderConfig').choices, [
    { name: 'Notes', value: 'one' }, { name: 'Blog', value: 'two' }
  ]);
  update(config, {}, { 'picBed.secondUploaderConfig': { value: { _id: 'one', path: '/forged' } } });
  assert.deepEqual(config.picBed.secondUploaderConfig, config.uploader.local.configList[0]);
  update(config, {}, { 'picBed.secondUploader': { value: 'webdav' } });
  assert.deepEqual(config.picBed.secondUploaderConfig, config.uploader.webdav.configList[0]);
  update(config, {}, { 'picBed.secondUploader': { value: '' } });
  assert.deepEqual(config.picBed.secondUploaderConfig, {});
  assert.equal(config.settings.enableSecondUploader, false);
});

test('rejects an absent secondary profile and enabling a dangling target without partial writes', () => {
  const config = fixture();
  for (const changes of [
    values({ 'picBed.secondUploader': 'webdav', 'picBed.secondUploaderConfig': 'two' }),
    values({ 'settings.enableSecondUploader': true }),
    values({ 'picBed.secondUploader': 'missing' })
  ]) {
    const before = structuredClone(config);
    assert.throws(() => update(config, {}, changes), error => error.status === 400 || error.status === 404);
    assert.deepEqual(config, before);
  }
});

test('rejects invalid values, unsupported scopes and unknown keys before changing any configuration', () => {
  const config = fixture();
  const invalid = [
    [provider, 'buildIn.watermark.watermarkFontPath', '/font.ttf'],
    [provider, 'buildIn.rename.enable', true],
    [provider, 'buildIn.skipProcess.skipProcessExtList', []],
    [profile, 'settings.logLevel', []],
    [{}, 'buildIn.compress.quality', -1], [{}, 'buildIn.compress.quality', 101],
    [{}, 'buildIn.compress.quality', '20'], [{}, 'buildIn.compress.quality', NaN],
    [{}, 'buildIn.compress.isFlip', 'false'], [{}, 'buildIn.compress.reSizeWidth', 1.5],
    [{}, 'buildIn.watermark.watermarkScaleRatio', 2], [{}, 'buildIn.watermark.watermarkImageOpacity', 256],
    [{}, 'buildIn.watermark.watermarkPosition', 'nowhere'],
    [{}, 'buildIn.compress.convertFormat', 'raw'], [{}, 'buildIn.compress.formatConvertObj', { svg: 'raw' }],
    [{}, 'settings.logLevel', ['verbose']], [{}, 'settings.logLevel', false],
    [{}, 'settings.language', ''], [{}, 'picBed.proxy', 'file:///tmp/proxy'],
    [{}, 'settings.registry', 'not a url'], [{}, 'fnosPanel.preferences.outputFormat', 'bbcode'],
    [{}, 'buildIn.skipProcess.skipProcessExtList', [1]], [{}, 'notKnown', true]
  ];
  for (const [target, key, value] of invalid) {
    const before = structuredClone(config);
    const validKey = target.scope === 'profile' || target.scope === 'provider' ? 'buildIn.compress.isFlip' : 'silent';
    assert.throws(() => update(config, target, values({ [validKey]: false, [key]: value })), error => error.status === 400, key);
    assert.deepEqual(config, before, key);
  }
  for (const instruction of [{}, { inherit: false }, { value: false, inherit: true }, { value: null }, { value: undefined }]) {
    assert.throws(() => update(config, {}, { silent: instruction }), error => error.status === 400);
  }
  for (const target of [
    { scope: 'wrong' }, { scope: 'provider' }, { scope: 'profile', providerId: 'local', profileId: 'missing' },
    { scope: 'profile', providerId: 'webdav', profileId: 'one' }
  ]) assert.throws(() => readSettings(config, target), error => [400, 404].includes(error.status));
});

test('caps reject unavailable encoders while legacy JSON format maps and null overrides remain readable', () => {
  const config = fixture();
  config.buildIn.compress.formatConvertObj = '{"svg":"png"}';
  config.buildIn.compress.qualityMap.local = null;
  config.buildIn.list[0].compress.quality = null;
  assert.deepEqual(field(readSettings(config), 'buildIn.compress.formatConvertObj').value, { svg: 'png' });
  assert.equal(field(readSettings(config, profile), 'buildIn.compress.quality').effective, 80);
  assert.equal(field(readSettings(config, profile), 'buildIn.compress.quality').inherited, true);
  const before = structuredClone(config);
  assert.throws(() => update(config, {}, values({ 'buildIn.compress.convertFormat': 'jxl' }), {
    convertFormats: ['jpg', 'png']
  }), error => error.status === 400);
  assert.deepEqual(config, before);
});

test('profile processing copies retain unknown nested settings but never share objects', () => {
  const config = fixture();
  const source = structuredClone(config.buildIn.list[0]);
  copyProfileSettings(config, 'one', 'two');
  const copied = config.buildIn.list.find(item => item.id === 'two');
  assert.deepEqual(copied, { ...source, id: 'two' });
  copied.extra.keep = false;
  copied.compress.quality = 0;
  assert.deepEqual(config.buildIn.list[0], source);
  assert.equal(config.buildIn.list.find(item => item.id === 'three').extra, 'other profile');
  const before = structuredClone(config);
  assert.throws(() => copyProfileSettings(config, 'one', 'three'), error => error.status === 409);
  assert.deepEqual(config, before);
  removeProfileSettings(config, 'two');
  assert.deepEqual(config.buildIn.list.map(item => item.id), ['one', 'three']);
  assert.equal(config.buildIn.extra.keep, true);
  assert.deepEqual(config.uploader.local.configList.map(item => item._id), ['one', 'two']);
});

test('literal provider identifiers and inherited empty containers do not corrupt unrelated settings', () => {
  const config = { buildIn: { compress: { qualityMap: { other: 80 } }, extra: 'keep' } };
  update(config, { scope: 'provider', providerId: 'custom.provider' }, values({ 'buildIn.compress.quality': 0 }));
  assert.deepEqual(config.buildIn.compress.qualityMap, { other: 80, 'custom.provider': 0 });
  update(config, { scope: 'provider', providerId: 'custom.provider' }, { 'buildIn.compress.quality': { inherit: true } });
  assert.deepEqual(config.buildIn.compress.qualityMap, { other: 80 });
  for (const providerId of ['__proto__', 'constructor', 'prototype']) {
    assert.throws(() => update(config, { scope: 'provider', providerId }, values({ 'buildIn.compress.quality': 0 })));
  }
  assert.equal({}.quality, undefined);
  const before = structuredClone(config);
  assert.throws(() => update(config, {}, JSON.parse('{"__proto__":{"value":true}}')));
  assert.deepEqual(config, before);
});

test('an explicit empty skip list remains custom while its effective list follows Core fallback rules', () => {
  const config = fixture();
  update(config, profile, values({ 'buildIn.skipProcess.skipProcessExtList': '' }));
  const own = field(readSettings(config, profile), 'buildIn.skipProcess.skipProcessExtList');
  assert.equal(own.inherited, false);
  assert.deepEqual(own.value, []);
  assert.deepEqual(own.effective, ['zip', 'rar']);
  update(config, {}, values({ 'buildIn.skipProcess.skipProcessExtList': [] }));
  assert.equal(config.buildIn.skipProcess.skipProcessExtList, '');
  assert.deepEqual(field(readSettings(config, profile), 'buildIn.skipProcess.skipProcessExtList').effective, [
    'zip', 'rar', '7z', 'tar', 'gz', 'tar.gz', 'tar.bz2', 'tar.xz'
  ]);
});

test('legacy profile identifiers populate secondary choices without migrating or overwriting legacy data', () => {
  const config = { picBed: { uploader: 'legacy.provider', 'legacy.provider': {
    _id: 'legacy-one', _configName: 'Old', token: 'example', extra: 'keep'
  } } };
  const before = structuredClone(config);
  const choices = field(readSettings(config), 'picBed.secondUploader').choices;
  assert.ok(choices.some(choice => (typeof choice === 'string' ? choice : choice.value) === 'legacy.provider'));
  assert.deepEqual(config, before);
  update(config, {}, values({
    'picBed.secondUploader': 'legacy.provider',
    'picBed.secondUploaderConfig': 'legacy-one',
    'settings.enableSecondUploader': true
  }));
  assert.deepEqual(config.picBed.secondUploaderConfig, before.picBed['legacy.provider']);
  update(config, { scope: 'profile', providerId: 'legacy.provider', profileId: 'legacy-one' },
    values({ 'buildIn.compress.isFlip': false }));
  assert.deepEqual(config.buildIn.list, [{ id: 'legacy-one', compress: { isFlip: false } }]);
  assert.deepEqual(config.picBed['legacy.provider'], before.picBed['legacy.provider']);
  assert.equal(config.uploader, undefined);
});

test('an unavailable saved language keeps its stored value and reports the real built-in fallback', () => {
  const config = { settings: { language: 'missing-locale' } };
  const missing = field(readSettings(config), 'settings.language');
  assert.equal(missing.value, 'missing-locale');
  assert.equal(missing.effective, 'zh-CN');
  const available = field(readSettings(config, {}, { languages: ['missing-locale'] }), 'settings.language');
  assert.equal(available.effective, 'missing-locale');
  assert.equal(config.settings.language, 'missing-locale');
});

test('a later malformed container cannot leave an earlier valid update applied', () => {
  const config = { silent: true, buildIn: { compress: { qualityMap: 'not a map' }, extra: 'keep' } };
  const before = structuredClone(config);
  assert.throws(() => update(config, provider, values({
    'buildIn.compress.isFlip': false, 'buildIn.compress.quality': 0
  })), error => error.status === 400);
  assert.deepEqual(config, before);
});
