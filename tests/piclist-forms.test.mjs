import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../piclist/app/panel/forms.js', import.meta.url), 'utf8').catch(error => {
  if (error.code === 'ENOENT') return '';
  throw error;
});
const plain = value => JSON.parse(JSON.stringify(value));

class Element {
  constructor(tagName, document) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = document;
    this.children = [];
    this.dataset = {};
    this.attributes = new Map();
    this.listeners = new Map();
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.className = '';
    this._text = '';
    this.classList = {
      toggle: (name, enabled) => {
        const names = new Set(this.className.split(/\s+/).filter(Boolean));
        if (enabled ?? !names.has(name)) names.add(name);
        else names.delete(name);
        this.className = [...names].join(' ');
      }
    };
  }
  set textContent(value) { this.children = []; this._text = String(value); }
  get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
  get type() {
    if (this.tagName === 'TEXTAREA') return 'textarea';
    if (this.tagName === 'SELECT') return this.multiple ? 'select-multiple' : 'select-one';
    return this._type || (this.tagName === 'BUTTON' ? 'submit' : 'text');
  }
  set type(value) {
    if (['TEXTAREA', 'SELECT'].includes(this.tagName)) throw new TypeError('Control type is read-only');
    this._type = value;
  }
  append(...children) {
    for (const child of children) {
      child.parentNode = this;
      this.children.push(child);
    }
  }
  replaceChildren(...children) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._text = '';
    this.append(...children);
  }
  remove() {
    if (this.parentNode) this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
    this.parentNode = null;
  }
  setAttribute(key, value) { this.attributes.set(key, String(value)); }
  getAttribute(key) { return this.attributes.get(key) ?? null; }
  removeAttribute(key) { this.attributes.delete(key); }
  addEventListener(name, listener) {
    const listeners = this.listeners.get(name) || [];
    listeners.push(listener);
    this.listeners.set(name, listeners);
  }
  dispatchEvent(event) {
    event.target = this;
    event.preventDefault ||= () => {};
    for (const listener of this.listeners.get(event.type) || []) listener(event);
    return true;
  }
  setCustomValidity(message) { this.validationMessage = message; }
  checkValidity() { return !this.validationMessage; }
  focus() { this.ownerDocument.activeElement = this; }
}

function setup() {
  const document = { createElement: tagName => new Element(tagName, document) };
  const window = { document };
  const context = vm.createContext({ window, document });
  vm.runInContext(source, context, { filename: 'forms.js' });
  return { api: window.PicListForms, document, container: document.createElement('div') };
}

function all(container, predicate) {
  return container.children.flatMap(child => [child, ...all(child, predicate)]).filter(predicate);
}

function first(container, predicate) {
  const found = all(container, predicate)[0];
  assert.ok(found, 'Expected control was not rendered');
  return found;
}

const byClass = className => element => element.className.split(/\s+/).includes(className);
const wrapper = (container, key) => first(container, element => element.dataset.field === key && byClass('form-field')(element));
const control = (container, key) => first(wrapper(container, key), element => byClass('form-control')(element));
const inheritance = (container, key) => first(wrapper(container, key), byClass('form-inherit-input'));
const act = (element, property, value, type = 'input') => {
  assert.equal(element.disabled, false, 'Test must act on an enabled control');
  element[property] = value;
  element.dispatchEvent({ type });
};
const click = element => element.dispatchEvent({ type: 'click' });
const selectLabel = (select, label) => {
  const option = first(select, element => element.tagName === 'OPTION' && element.textContent === label);
  act(select, 'value', option.value, 'change');
};

test('scoped empty inputs inherit automatically and preserve explicit zero and false', () => {
  const { api, container } = setup();
  const form = api.render(container, [
    { key: 'quality', type: 'number', value: null, inherited: true, effective: 60, parentValue: 60 },
    { key: 'enabled', type: 'boolean', value: null, inherited: true, effective: true, parentValue: true },
    { key: 'caption', type: 'text', value: 'custom', inherited: false, effective: 'custom', parentValue: 'parent' }
  ], { scope: 'profile' });
  assert.equal(all(container, byClass('form-inherit-input')).length, 0);
  assert.equal(control(container, 'quality').disabled, false);
  assert.equal(control(container, 'quality').value, '');
  assert.equal(control(container, 'quality').placeholder, '60');
  assert.equal(control(container, 'caption').placeholder, 'parent');
  assert.deepEqual(plain(form.changes()), {});
  act(control(container, 'quality'), 'value', '0');
  selectLabel(control(container, 'enabled'), '关闭');
  act(control(container, 'caption'), 'value', '');
  assert.deepEqual(plain(form.changes()), {
    quality: { value: 0 }, enabled: { value: false }, caption: { inherit: true }
  });
  act(control(container, 'quality'), 'value', '');
  selectLabel(control(container, 'enabled'), '默认：开启');
  assert.deepEqual(plain(form.changes()), { caption: { inherit: true } });
});

test('scoped empty lists and maps inherit while untouched values survive redraws', () => {
  const { api, container } = setup();
  const fields = [
    { key: 'extensions', type: 'list', value: ['zip'], effective: ['zip'], parentValue: ['rar'] },
    { key: 'formats', type: 'map', label: '格式', value: { svg: 'png' }, effective: { svg: 'png' }, parentValue: { bmp: 'jpg' } }
  ];
  const form = api.render(container, fields, { scope: 'provider' });
  act(control(container, 'extensions'), 'value', '');
  click(first(container, byClass('form-map-remove')));
  assert.deepEqual(plain(form.changes()), { extensions: { inherit: true }, formats: { inherit: true } });
  form.update(fields);
  assert.equal(control(container, 'extensions').value, '');
  assert.equal(first(container, byClass('form-map-key')).value, '');
  assert.equal(first(container, byClass('form-map-key')).placeholder, 'bmp');
  assert.deepEqual(plain(form.changes()), { extensions: { inherit: true }, formats: { inherit: true } });
});

test('invalid input in an inherited numeric control blocks saving and clearing recovers', () => {
  const { api, container } = setup();
  const form = api.render(container, [
    { key: 'quality', type: 'number', inherited: true, effective: 60, min: 0, max: 100 }
  ], { scope: 'profile' });
  act(control(container, 'quality'), 'value', '150');
  assert.throws(() => form.changes(), /大于/);
  act(control(container, 'quality'), 'value', '');
  assert.deepEqual(plain(form.changes()), {});
});

test('ordinary script exposes the renderer and pure model helpers without starting work', () => {
  const { api } = setup();
  assert.equal(typeof api?.render, 'function');
  for (const name of ['normalizeField', 'normalizeChoices', 'createModel', 'mapToRows', 'rowsToMap', 'parseList']) {
    assert.equal(typeof api[name], 'function', name);
  }
});

test('normalization distinguishes dynamic checkbox/list from settings boolean/list and keeps falsy values', () => {
  const { api } = setup();
  const examples = [
    [{ name: 'modes', type: 'checkbox', default: [] }, 'multiselect', []],
    [{ name: 'permission', type: 'list', value: 0, default: 1 }, 'select', 0],
    [{ name: 'enabled', type: 'confirm', value: false, default: true }, 'boolean', false],
    [{ name: 'count', type: 'number', value: 0, default: 10 }, 'number', 0],
    [{ name: 'token.part', type: 'password', value: '', default: 'example' }, 'password', ''],
    [{ key: 'buildIn.skipProcess.skipProcessExtList', type: 'list', value: ['zip'], effective: ['zip'] }, 'list', ['zip']],
    [{ key: 'silent', type: 'boolean', value: false, inherited: false, effective: false }, 'boolean', false]
  ];
  for (const [input, type, value] of examples) {
    const result = api.normalizeField(input);
    assert.equal(result.type, type);
    assert.deepEqual(plain(result.value), value);
  }
});

test('pure model submits only changed literal dynamic keys and never materializes displayed defaults', () => {
  const { api } = setup();
  const fields = [
    { name: 'plugin.with.dots', type: 'input', default: 'shown only' },
    { name: 'token.part', type: 'password', value: '' },
    { name: 'enabled', type: 'confirm', value: false },
    { name: 'number', type: 'number', value: 0 },
    { name: 'invisible', type: 'input', value: 'keep', visible: false }
  ];
  const model = api.createModel(fields);
  assert.deepEqual(plain(model.values()), {});
  assert.deepEqual(plain(model.changes()), {});
  assert.equal(model.isDirty(), false);
  model.set('plugin.with.dots', 'new');
  assert.deepEqual(plain(model.values()), { 'plugin.with.dots': 'new' });
  assert.equal(Object.prototype.toString.call(model.values()), '[object Object]');
  assert.equal(Object.getPrototypeOf(Object.getPrototypeOf(model.values())), null);
  assert.equal(model.values().plugin, undefined);
  assert.equal(model.isDirty(), true);
  model.set('plugin.with.dots', 'shown only');
  assert.deepEqual(plain(model.values()), {});
  assert.equal(model.isDirty(), false);
  assert.throws(() => model.set('invisible', 'new'));
  assert.deepEqual(fields[0], { name: 'plugin.with.dots', type: 'input', default: 'shown only' });
});

test('settings changes explicitly distinguish inheritance from custom false, zero and empty text', () => {
  const { api } = setup();
  const model = api.createModel([
    { key: 'buildIn.compress.quality', type: 'number', value: null, inherited: true, effective: 60, default: 0 },
    { key: 'buildIn.compress.isFlip', type: 'boolean', value: true, inherited: false, effective: true },
    { key: 'buildIn.watermark.watermarkText', type: 'text', value: 'old', inherited: false, effective: 'old' }
  ], { scope: 'profile' });
  assert.deepEqual(plain(model.changes()), {});
  model.inherit('buildIn.compress.quality', false);
  assert.deepEqual(plain(model.changes()), { 'buildIn.compress.quality': { value: 60 } });
  model.set('buildIn.compress.quality', 0);
  model.set('buildIn.compress.isFlip', false);
  model.set('buildIn.watermark.watermarkText', '');
  assert.deepEqual(plain(model.changes()), {
    'buildIn.compress.quality': { value: 0 },
    'buildIn.compress.isFlip': { value: false },
    'buildIn.watermark.watermarkText': { value: '' }
  });
  model.inherit('buildIn.compress.quality', true);
  model.inherit('buildIn.compress.isFlip', true);
  assert.deepEqual(plain(model.changes()), {
    'buildIn.compress.isFlip': { inherit: true },
    'buildIn.watermark.watermarkText': { value: '' }
  });
  model.inherit('buildIn.compress.quality', false);
  assert.equal(model.changes()['buildIn.compress.quality'].value, 0);
  model.resetDirty();
  assert.deepEqual(plain(model.changes()), {});
  assert.equal(model.isDirty(), false);
});

test('choice normalization preserves typed values and appends unavailable saved choices', () => {
  const { api } = setup();
  const result = api.normalizeChoices([
    'public', { name: '零', value: 0 }, { name: '关闭', value: false }, { name: '空值', value: '' },
    { type: 'separator', name: '分隔' }, { name: '不能使用', value: 'blocked', disabled: true }
  ], 'old');
  assert.deepEqual(plain(result.map(item => item.value)), ['public', 0, false, '', 'blocked', 'old']);
  assert.equal(result[4].disabled, true);
  assert.equal(result[5].unknown, true);
  const multiple = api.normalizeChoices(['a'], ['a', 'missing', 0], true);
  assert.deepEqual(plain(multiple.map(item => item.value)), ['a', 'missing', 0]);
});

test('map helpers preserve untouched non-string values and literal keys while rejecting ambiguous rows', () => {
  const { api } = setup();
  const original = JSON.parse('{"svg":"png","quality":0,"enabled":false,"nested":{"keep":true},"__proto__":"literal"}');
  const rows = api.mapToRows(original);
  assert.deepEqual(plain(api.rowsToMap(rows)), original);
  rows.find(row => row.key === 'svg').text = 'webp';
  assert.deepEqual(plain(api.rowsToMap(rows)), { ...original, svg: 'webp' });
  assert.equal({}.literal, undefined);
  assert.throws(() => api.rowsToMap([{ key: 'a', text: '1' }, { key: 'a', text: '2' }]), /重复/);
  assert.throws(() => api.rowsToMap([{ key: '', text: 'png' }]), /名称|键/);
  assert.deepEqual(plain(api.rowsToMap([{ key: '', text: '' }])), {});
  assert.deepEqual(plain(api.parseList(' .ZIP,\ntar.gz\r\n webp , ')), ['.ZIP', 'tar.gz', 'webp']);
});

test('rendered groups are open details and safe Chinese descriptions never become HTML', () => {
  const { api, container } = setup();
  const form = api.render(container, [
    { key: 'quality', group: '压缩', label: '质量', type: 'number', value: 0, effective: 0, description: '0 表示不压缩' },
    { key: 'text', group: '水印', label: '<img src=x>', type: 'text', value: '', effective: '', description: '<script>unsafe()</script>' },
    { name: 'hidden', type: 'input', value: 'keep', visible: false }
  ]);
  const groups = all(container, element => element.tagName === 'DETAILS');
  assert.equal(groups.length, 2);
  assert.ok(groups.every(group => group.open === true));
  assert.match(container.textContent, /0 表示不压缩/);
  assert.match(container.textContent, /当前有效值/);
  assert.match(container.textContent, /<script>unsafe\(\)<\/script>/);
  assert.equal(all(container, element => ['SCRIPT', 'IMG'].includes(element.tagName)).length, 0);
  assert.equal(all(container, element => element.dataset.field === 'hidden').length, 0);
  assert.equal(all(container, byClass('form-inherit-input')).length, 0);
  assert.deepEqual(plain(form.changes()), {});
  assert.equal(form.isDirty(), false);
});

test('inherited controls stay editable and clearing a new override restores the clean baseline', () => {
  const { api, container } = setup();
  const notifications = [];
  const form = api.render(container, [
    { key: 'buildIn.compress.quality', group: '压缩', label: '质量', type: 'number', value: null, inherited: true, effective: 60, default: 0 }
  ], { scope: 'provider', onChange: event => notifications.push(event) });
  assert.equal(control(container, 'buildIn.compress.quality').disabled, false);
  assert.equal(control(container, 'buildIn.compress.quality').value, '');
  assert.equal(control(container, 'buildIn.compress.quality').placeholder, '60');
  assert.equal(notifications.length, 0);
  act(control(container, 'buildIn.compress.quality'), 'value', '60');
  assert.equal(control(container, 'buildIn.compress.quality').disabled, false);
  assert.equal(form.isDirty(), true);
  assert.deepEqual(plain(form.changes()), { 'buildIn.compress.quality': { value: 60 } });
  assert.equal(notifications.length, 1);
  act(control(container, 'buildIn.compress.quality'), 'value', '0');
  assert.deepEqual(plain(form.changes()), { 'buildIn.compress.quality': { value: 0 } });
  act(control(container, 'buildIn.compress.quality'), 'value', '');
  assert.equal(form.isDirty(), false);
  assert.deepEqual(plain(form.changes()), {});
});

test('switching an existing override to inheritance submits inherit and shows the parent value', () => {
  const { api, container } = setup();
  const form = api.render(container, [
    { key: 'buildIn.compress.quality', label: '质量', type: 'number', value: 40, inherited: false, effective: 40, parentValue: 60 }
  ], { scope: 'profile' });
  act(control(container, 'buildIn.compress.quality'), 'value', '');
  assert.deepEqual(plain(form.changes()), { 'buildIn.compress.quality': { inherit: true } });
  assert.equal(control(container, 'buildIn.compress.quality').placeholder, '60');
  assert.match(wrapper(container, 'buildIn.compress.quality').textContent, /60/);
});

test('dynamic text, password, number and booleans submit actual edits and notify current answers for conditions', () => {
  const { api, container } = setup();
  const notifications = [];
  const form = api.render(container, [
    { name: 'token.part', label: '凭据', type: 'password', value: '', required: true },
    { name: 'mode', message: '处理方式', type: 'input', default: 'simple' },
    { name: 'amount', type: 'number', value: 4 },
    { name: 'enabled', type: 'confirm', value: true }
  ], { onChange: event => notifications.push(plain(event)) });
  assert.equal(control(container, 'token.part').type, 'password');
  assert.equal(control(container, 'token.part').required, true);
  assert.equal(control(container, 'token.part').value, '');
  assert.deepEqual(plain(form.values()), {});
  act(control(container, 'token.part'), 'value', 'new');
  act(control(container, 'amount'), 'value', '0');
  act(control(container, 'enabled'), 'checked', false, 'change');
  assert.deepEqual(plain(form.values()), { 'token.part': 'new', amount: 0, enabled: false });
  assert.deepEqual(plain(form.changes()), {});
  assert.equal(notifications.length, 3);
  assert.equal(notifications.at(-1).allValues.mode, 'simple');
  assert.equal(notifications.at(-1).values.mode, undefined);
  assert.equal(notifications.at(-1).field, 'enabled');
  assert.equal(notifications.at(-1).valid, true);
});

test('select controls keep numeric, boolean, empty and unavailable original choices distinct', () => {
  const { api, container } = setup();
  const form = api.render(container, [
    { name: 'permission', type: 'list', value: 'old', choices: [
      { name: '数字零', value: 0 }, { name: '字符串零', value: '0' },
      { name: '关闭', value: false }, { name: '空值', value: '' }
    ] },
    { key: 'picBed.secondUploaderConfig', label: '第二图床配置', type: 'select', value: 'old-id', effective: 'old-id',
      choices: [{ name: '博客配置', value: 'blog-id' }] }
  ]);
  const dynamic = control(container, 'permission');
  assert.ok(all(dynamic, element => element.tagName === 'OPTION').some(option => /old/.test(option.textContent)));
  assert.deepEqual(plain(form.values()), {});
  selectLabel(dynamic, '数字零');
  assert.equal(form.values().permission, 0);
  selectLabel(dynamic, '字符串零');
  assert.equal(form.values().permission, '0');
  selectLabel(dynamic, '关闭');
  assert.equal(form.values().permission, false);
  selectLabel(dynamic, '空值');
  assert.equal(form.values().permission, '');
  selectLabel(control(container, 'picBed.secondUploaderConfig'), '博客配置');
  assert.deepEqual(plain(form.changes()), { 'picBed.secondUploaderConfig': { value: 'blog-id' } });
});

test('dynamic checkbox and settings multiselect render independent options rather than one boolean', () => {
  const { api, container } = setup();
  const form = api.render(container, [
    { name: 'features', type: 'checkbox', value: ['a', 'legacy'], choices: ['a', { name: '零', value: 0 }] },
    { key: 'settings.logLevel', label: '日志级别', type: 'multiselect', value: ['warn'], effective: ['warn'], choices: ['all', 'info', 'warn'] }
  ]);
  const boxes = all(wrapper(container, 'features'), element => element.type === 'checkbox');
  assert.equal(boxes.length, 3);
  assert.deepEqual(boxes.map(box => box.checked), [true, false, true]);
  act(boxes[1], 'checked', true, 'change');
  assert.deepEqual(plain(form.values()), { features: ['a', 0, 'legacy'] });
  const logBoxes = all(wrapper(container, 'settings.logLevel'), element => element.type === 'checkbox');
  act(logBoxes[2], 'checked', false, 'change');
  assert.deepEqual(plain(form.changes()), { 'settings.logLevel': { value: [] } });
});

test('list fields provide a non-JSON editor, preserve empty arrays and reset dirty only after acceptance', () => {
  const { api, container } = setup();
  const form = api.render(container, [
    { key: 'buildIn.skipProcess.skipProcessExtList', type: 'list', value: ['zip', 'tar.gz'], effective: ['zip', 'tar.gz'] }
  ]);
  const list = control(container, 'buildIn.skipProcess.skipProcessExtList');
  assert.equal(list.tagName, 'TEXTAREA');
  assert.equal(list.value, 'zip\ntar.gz');
  act(list, 'value', '');
  assert.deepEqual(plain(form.changes()), { 'buildIn.skipProcess.skipProcessExtList': { value: [] } });
  assert.equal(form.isDirty(), true);
  form.resetDirty();
  assert.equal(form.isDirty(), false);
  assert.deepEqual(plain(form.changes()), {});
  act(list, 'value', 'zip');
  assert.deepEqual(plain(form.changes()), { 'buildIn.skipProcess.skipProcessExtList': { value: ['zip'] } });
});

test('map editor adds, edits and removes rows without exposing a JSON textarea or losing unknown values', () => {
  const { api, container } = setup();
  const form = api.render(container, [
    { key: 'buildIn.compress.formatConvertObj', label: '扩展名映射', type: 'map', value: { svg: 'png', bmp: 'webp' }, effective: { svg: 'png', bmp: 'webp' } }
  ]);
  const map = wrapper(container, 'buildIn.compress.formatConvertObj');
  assert.equal(all(map, element => element.tagName === 'TEXTAREA').length, 0);
  const rows = () => all(map, byClass('form-map-row'));
  assert.equal(rows().length, 2);
  act(first(rows()[0], byClass('form-map-value')), 'value', 'webp');
  assert.deepEqual(plain(form.changes()), { 'buildIn.compress.formatConvertObj': { value: { svg: 'webp', bmp: 'webp' } } });
  click(first(map, byClass('form-map-add')));
  const added = rows()[2];
  act(first(added, byClass('form-map-key')), 'value', 'jpeg');
  act(first(added, byClass('form-map-value')), 'value', 'png');
  assert.equal(form.changes()['buildIn.compress.formatConvertObj'].value.jpeg, 'png');
  click(first(rows()[1], byClass('form-map-remove')));
  assert.deepEqual(plain(form.changes()), { 'buildIn.compress.formatConvertObj': { value: { svg: 'webp', jpeg: 'png' } } });
  assert.ok(all(map, element => element.tagName === 'BUTTON').every(button => button.type === 'button'));
});

test('duplicate or missing map keys and invalid numbers block collection and remain dirty until corrected', () => {
  const { api, container } = setup();
  const form = api.render(container, [
    { key: 'map', type: 'map', value: { svg: 'png' }, effective: { svg: 'png' } },
    { name: 'count', type: 'number', value: 3 }
  ]);
  const map = wrapper(container, 'map');
  click(first(map, byClass('form-map-add')));
  const added = all(map, byClass('form-map-row'))[1];
  act(first(added, byClass('form-map-key')), 'value', 'svg');
  act(first(added, byClass('form-map-value')), 'value', 'webp');
  assert.equal(form.isDirty(), true);
  assert.throws(() => form.changes(), /重复/);
  assert.ok(all(map, byClass('form-error')).some(error => !error.hidden && /重复/.test(error.textContent)));
  act(first(added, byClass('form-map-key')), 'value', 'jpg');
  assert.equal(form.changes().map.value.jpg, 'webp');
  act(control(container, 'count'), 'value', '');
  assert.throws(() => form.values(), /数字/);
  act(control(container, 'count'), 'value', '0');
  assert.deepEqual(plain(form.values()), { count: 0 });
});

test('display-only groups and notes do not become submitted values', () => {
  const { api, container } = setup();
  const form = api.render(container, [
    { type: 'group', label: '认证设置', message: '用于图床与转换器' },
    { name: 'key.part', type: 'input', value: 'old' },
    { type: 'note', message: '留空时遵循内核行为' },
    { type: 'separator', label: '高级选项' },
    { name: 'tail', type: 'confirm', default: false }
  ]);
  assert.match(container.textContent, /认证设置/);
  assert.match(container.textContent, /用于图床与转换器/);
  assert.match(container.textContent, /留空时遵循内核行为/);
  assert.match(container.textContent, /高级选项/);
  assert.deepEqual(plain(form.values()), {});
  act(control(container, 'key.part'), 'value', 'new');
  assert.deepEqual(plain(form.values()), { 'key.part': 'new' });
});

test('rerender replaces prior controls, ids stay unique across forms and reads cannot mutate drafts', () => {
  const { api, container, document } = setup();
  const fields = [{ name: 'items', type: 'checkbox', value: ['one'], choices: ['one', 'two'] }];
  const firstForm = api.render(container, fields);
  const other = document.createElement('div');
  api.render(other, fields);
  const ids = [...all(container, element => !!element.id), ...all(other, element => !!element.id)].map(element => element.id);
  assert.equal(new Set(ids).size, ids.length);
  const boxes = all(wrapper(container, 'items'), element => element.type === 'checkbox');
  act(boxes[1], 'checked', true, 'change');
  firstForm.values().items.push('mutated');
  assert.deepEqual(plain(firstForm.values()), { items: ['one', 'two'] });
  api.render(container, [{ name: 'replacement', type: 'input', value: '' }]);
  assert.equal(all(container, element => element.dataset.field === 'items').length, 0);
  assert.deepEqual(fields, [{ name: 'items', type: 'checkbox', value: ['one'], choices: ['one', 'two'] }]);
});

test('literal special names are ordinary own keys without modifying object prototypes', () => {
  const { api } = setup();
  const model = api.createModel([{ name: '__proto__', type: 'input', value: 'old' }]);
  model.set('__proto__', 'literal');
  const values = model.values();
  assert.equal(Object.hasOwn(values, '__proto__'), true);
  assert.equal(values.__proto__, 'literal');
  assert.equal(Object.getPrototypeOf(Object.getPrototypeOf(values)), null);
});

test('transformer maps use nested declared controls, preserve unknown keys and omit untouched defaults', () => {
  const { api, container } = setup();
  const notifications = [];
  const original = { 'token.part': '', unknown: { keep: true }, count: 0 };
  const form = api.render(container, [
    { key: 'transformer.remote', label: '远端转换器', group: '输入转换器', type: 'map', mapKind: 'transformer',
      value: original, effective: original, fields: [
        { type: 'group', label: '认证', message: '按转换器声明配置' },
        { name: 'token.part', type: 'password', default: 'sample' },
        { name: 'count', type: 'number', default: 10 },
        { name: 'mode', type: 'list', default: 'simple', choices: ['simple', 'advanced'] },
        { name: 'hidden', type: 'input', visible: false, default: 'never' }
      ] }
  ], { onChange: event => notifications.push(plain(event)) });
  const transformer = wrapper(container, 'transformer.remote');
  assert.equal(all(transformer, byClass('form-map-row')).length, 0);
  assert.equal(all(transformer, byClass('form-map-add')).length, 0);
  assert.equal(control(transformer, 'token.part').type, 'password');
  assert.equal(control(transformer, 'token.part').value, '');
  assert.equal(control(transformer, 'count').value, '0');
  assert.deepEqual(plain(form.changes()), {});
  assert.deepEqual(plain(form.values()), {});
  act(control(transformer, 'token.part'), 'value', 'changed');
  assert.deepEqual(plain(form.changes()), {
    'transformer.remote': { value: { 'token.part': 'changed', unknown: { keep: true }, count: 0 } }
  });
  assert.equal(notifications.at(-1).field, 'transformer.remote');
  assert.equal(notifications.at(-1).childField, 'token.part');
  assert.equal(notifications.at(-1).answers.mode, 'simple');
  assert.equal(form.isDirty(), true);
  act(control(transformer, 'token.part'), 'value', '');
  assert.equal(form.isDirty(), false);
  act(control(transformer, 'count'), 'value', '');
  assert.equal(notifications.at(-1).valid, false);
  assert.throws(() => form.changes(), /数字/);
  act(control(transformer, 'count'), 'value', '1');
  form.resetDirty();
  assert.equal(form.isDirty(), false);
  assert.deepEqual(original, { 'token.part': '', unknown: { keep: true }, count: 0 });
});

test('transformers without declarations display a hint and preserve their opaque config', () => {
  const { api, container } = setup();
  const form = api.render(container, [
    { key: 'transformer.legacy', type: 'map', mapKind: 'transformer', fields: [],
      value: { unknown: true }, effective: { unknown: true } }
  ]);
  assert.equal(all(container, byClass('form-map-add')).length, 0);
  assert.match(container.textContent, /暂无可配置项/);
  assert.deepEqual(plain(form.changes()), {});
});

test('refreshing dependent choices keeps all existing drafts, original values and dirty baselines', () => {
  const { api, container } = setup();
  const fields = [
    { key: 'picBed.secondUploader', type: 'select', value: 'first', effective: 'first', choices: ['first', 'second'] },
    { key: 'picBed.secondUploaderConfig', type: 'select', value: 'first-profile', effective: 'first-profile', choices: ['first-profile'] },
    { key: 'silent', type: 'boolean', value: false, effective: false }
  ];
  const notifications = [];
  let form;
  form = api.render(container, fields, { onChange: event => {
    notifications.push(plain(event));
    if (event.field === 'picBed.secondUploader') {
      form.update(fields.map(field => field.key === 'picBed.secondUploaderConfig'
        ? { ...field, choices: [{ name: '第二配置', value: 'second-profile' }] } : field));
    }
  } });
  act(control(container, 'silent'), 'checked', true, 'change');
  selectLabel(control(container, 'picBed.secondUploader'), 'second');
  assert.equal(notifications.length, 2);
  assert.ok(all(control(container, 'picBed.secondUploaderConfig'), element => element.tagName === 'OPTION')
    .some(option => /first-profile/.test(option.textContent)));
  selectLabel(control(container, 'picBed.secondUploaderConfig'), '第二配置');
  assert.deepEqual(plain(form.changes()), {
    'picBed.secondUploader': { value: 'second' },
    'picBed.secondUploaderConfig': { value: 'second-profile' },
    silent: { value: true }
  });
  form.update(fields);
  assert.equal(form.isDirty(), true);
  assert.deepEqual(plain(form.changes())['picBed.secondUploaderConfig'], { value: 'second-profile' });
  form.resetDirty();
  assert.deepEqual(plain(form.changes()), {});
});

test('remote dynamic form updates preserve edits while excluding fields hidden by conditions', () => {
  const { api, container } = setup();
  const fields = [
    { name: 'mode', type: 'list', default: 'basic', choices: ['basic', 'advanced'] },
    { name: 'detail', type: 'input', value: 'saved' }
  ];
  const form = api.render(container, fields);
  act(control(container, 'detail'), 'value', 'draft');
  form.update([{ ...fields[0] }, { ...fields[1], visible: false }]);
  assert.deepEqual(plain(form.values()), {});
  assert.equal(all(container, element => element.dataset.field === 'detail').length, 0);
  form.update(fields);
  assert.equal(control(container, 'detail').value, 'draft');
  assert.deepEqual(plain(form.values()), { detail: 'draft' });
});

test('returning list and multiselect controls to their displayed originals does not rewrite stored representations', () => {
  const { api, container } = setup();
  const form = api.render(container, [
    { key: 'settings.logLevel', type: 'multiselect', value: 'warn', effective: 'warn', choices: ['warn', 'error'] },
    { key: 'extensions', type: 'list', value: 'zip,rar', effective: 'zip,rar' }
  ]);
  const boxes = all(wrapper(container, 'settings.logLevel'), element => element.type === 'checkbox');
  act(boxes[1], 'checked', true, 'change');
  assert.equal(form.isDirty(), true);
  act(boxes[1], 'checked', false, 'change');
  assert.equal(form.isDirty(), false);
  act(control(container, 'extensions'), 'value', 'zip,\nrar');
  assert.equal(form.isDirty(), false);
  assert.deepEqual(plain(form.changes()), {});
});

test('nested transformer refresh excludes hidden edits and restores their draft when visible again', () => {
  const { api, container } = setup();
  const child = { name: 'detail', type: 'input', value: 'saved' };
  const field = { key: 'transformer.remote', type: 'map', mapKind: 'transformer',
    fields: [child], value: { detail: 'saved', unknown: 0 }, effective: { detail: 'saved', unknown: 0 } };
  const form = api.render(container, [field]);
  act(control(wrapper(container, field.key), 'detail'), 'value', 'draft');
  form.update([{ ...field, fields: [{ ...child, visible: false }] }]);
  assert.deepEqual(plain(form.changes()), {});
  assert.equal(form.isDirty(), false);
  form.update([field]);
  assert.equal(control(wrapper(container, field.key), 'detail').value, 'draft');
  assert.deepEqual(plain(form.changes()), { 'transformer.remote': { value: { detail: 'draft', unknown: 0 } } });
});

test('inheritance disables nested controls and accepting inherit does not validate an inactive custom draft', () => {
  const { api, container } = setup();
  const field = { key: 'transformer.custom', type: 'map', mapKind: 'transformer', inherited: false,
    value: { count: 4 }, effective: { count: 4 }, fields: [{ name: 'count', type: 'number', value: 4 }] };
  const form = api.render(container, [field], { scope: 'profile', inheritOnEmpty: false });
  const child = control(wrapper(container, field.key), 'count');
  act(child, 'value', '');
  assert.throws(() => form.changes(), /数字/);
  act(inheritance(container, field.key), 'checked', true, 'change');
  assert.equal(child.disabled, true);
  assert.deepEqual(plain(form.changes()), { 'transformer.custom': { inherit: true } });
  form.resetDirty();
  assert.equal(form.isDirty(), false);
  act(inheritance(container, field.key), 'checked', false, 'change');
  assert.equal(child.disabled, false);
  assert.throws(() => form.changes(), /数字/);
});

test('updated numeric constraints report invalid edits to the caller without losing the value', () => {
  const { api, container } = setup();
  const form = api.render(container, [{ name: 'count', type: 'number', value: 4, max: 10 }]);
  act(control(container, 'count'), 'value', '8');
  form.update([{ name: 'count', type: 'number', value: 4, max: 6 }]);
  assert.equal(control(container, 'count').value, '8');
  assert.match(container.textContent, /不能大于/);
  assert.throws(() => form.values(), /不能大于/);
});

test('dynamic textarea uses its native read-only type and submits literal multiline text', () => {
  const { api, container } = setup();
  const form = api.render(container, [{ name: 'template', type: 'textarea', default: 'first\nsecond' }]);
  const area = control(container, 'template');
  assert.equal(area.type, 'textarea');
  assert.equal(area.value, 'first\nsecond');
  act(area, 'value', 'new\nline');
  assert.deepEqual(plain(form.values()), { template: 'new\nline' });
});

test('setValue replaces an incompatible dirty second profile after refreshing choices and preserves other drafts', () => {
  const { api, container } = setup();
  const fields = [
    { key: 'picBed.secondUploader', type: 'select', value: 'first', effective: 'first', choices: ['first', 'second'] },
    { key: 'picBed.secondUploaderConfig', type: 'select', value: 'first-default', effective: 'first-default',
      choices: ['first-default', 'first-other'] },
    { key: 'silent', type: 'boolean', value: false, effective: false }
  ];
  const notifications = [];
  let form;
  form = api.render(container, fields, { onChange: event => {
    notifications.push(plain(event));
    if (event.field === 'picBed.secondUploader') {
      form.update(fields.map(field => field.key === 'picBed.secondUploaderConfig'
        ? { ...field, choices: [{ name: '第二图床默认配置', value: 'second-default' }] } : field));
      assert.equal(form.setValue('picBed.secondUploaderConfig', 'second-default'), form);
    }
  } });
  act(control(container, 'silent'), 'checked', true, 'change');
  selectLabel(control(container, 'picBed.secondUploaderConfig'), 'first-other');
  selectLabel(control(container, 'picBed.secondUploader'), 'second');
  assert.deepEqual(plain(form.changes()), {
    'picBed.secondUploader': { value: 'second' },
    'picBed.secondUploaderConfig': { value: 'second-default' },
    silent: { value: true }
  });
  const select = control(container, 'picBed.secondUploaderConfig');
  assert.equal(first(select, option => option.tagName === 'OPTION' && option.value === select.value).textContent, '第二图床默认配置');
  assert.equal(notifications.length, 4);
  assert.equal(notifications.at(-1).field, 'picBed.secondUploaderConfig');
  assert.equal(notifications.at(-1).value, 'second-default');
  assert.equal(notifications.at(-1).valid, true);
  assert.deepEqual(notifications.at(-1).changes, plain(form.changes()));
  assert.equal(form.isDirty(), true);
});

test('setValue preserves falsy literal values, original dirty baselines and rejects invalid updates', () => {
  const { api, container } = setup();
  const notifications = [];
  const form = api.render(container, [
    { name: 'flag', type: 'confirm', value: true },
    { name: 'count', type: 'number', value: 5 },
    { name: 'token.part', type: 'input', value: 'saved' }
  ], { onChange: event => notifications.push(plain(event)) });
  form.setValue('flag', false);
  form.setValue('count', 0);
  form.setValue('token.part', '');
  assert.deepEqual(plain(form.values()), { flag: false, count: 0, 'token.part': '' });
  assert.equal(control(container, 'flag').checked, false);
  assert.equal(control(container, 'count').value, '0');
  assert.equal(control(container, 'token.part').value, '');
  assert.throws(() => form.setValue('count', 'invalid'), /数字/);
  assert.throws(() => form.setValue('unknown', 'value'), /字段/);
  assert.equal(notifications.length, 3);
  assert.deepEqual(plain(form.values()), { flag: false, count: 0, 'token.part': '' });
  form.setValue('flag', true);
  form.setValue('count', 5);
  form.setValue('token.part', 'saved');
  assert.equal(form.isDirty(), false);
  assert.deepEqual(plain(form.values()), {});
});
