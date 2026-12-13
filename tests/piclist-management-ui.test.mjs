import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

class Element {
  constructor(tagName, document) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = document;
    this.children = [];
    this.dataset = {};
    this.attributes = {};
    this.listeners = new Map();
    this.className = '';
    this._text = '';
    this.disabled = false;
    this.hidden = false;
    this.checked = false;
    this.selected = false;
    this.files = [];
    this.classList = {
      add: name => { this.className = [...new Set([...this.className.split(' '), name])].join(' ').trim(); },
      remove: name => { this.className = this.className.split(' ').filter(value => value !== name).join(' '); },
      toggle: (name, enabled) => {
        const active = enabled ?? !this.className.split(' ').includes(name);
        this.classList[active ? 'add' : 'remove'](name);
        return active;
      },
      contains: name => this.className.split(' ').includes(name)
    };
  }
  get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
  set textContent(value) { this._text = String(value); this.children = []; }
  set innerHTML(_) { throw new Error('Management UI must render API content as text, not HTML'); }
  get value() { return this._value ?? (this.tagName === 'SELECT' ? this.children[0]?.value ?? '' : ''); }
  set value(value) { this._value = String(value); }
  get options() { return this.children.filter(child => child.tagName === 'OPTION'); }
  get selectedOptions() { return this.options.filter(option => this.multiple ? option.selected : option.value === this.value); }
  get isConnected() { return this === this.ownerDocument.body || Boolean(this.parentElement?.isConnected); }
  append(...children) {
    for (let child of children) {
      if (typeof child !== 'object') {
        const text = new Element('span', this.ownerDocument);
        text.textContent = child;
        child = text;
      }
      child.remove();
      child.parentElement = this;
      this.children.push(child);
    }
  }
  replaceChildren(...children) {
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    this._text = '';
    this.append(...children);
  }
  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter(child => child !== this);
    this.parentElement = null;
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === 'id') this.id = String(value);
    if (name === 'class') this.className = String(value);
  }
  getAttribute(name) { return this.attributes[name] ?? null; }
  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }
  matches(selector) {
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    if (selector.startsWith('.')) return this.className.split(' ').includes(selector.slice(1));
    const attribute = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(selector);
    if (attribute) {
      const key = attribute[1];
      const value = key.startsWith('data-')
        ? this.dataset[key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())]
        : this.getAttribute(key);
      return attribute[2] === undefined ? value != null : value === attribute[2];
    }
    return this.tagName.toLowerCase() === selector.toLowerCase();
  }
  querySelectorAll(selector) {
    const selectors = selector.split(',').map(value => value.trim());
    return this.children.flatMap(child => [
      ...(selectors.some(value => child.matches(value)) ? [child] : []),
      ...child.querySelectorAll(selector)
    ]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  focus() { this.ownerDocument.activeElement = this; }
  async fire(type, extra = {}) {
    if (this.disabled) return false;
    const event = { type, target: this, preventDefault() { this.defaultPrevented = true; }, ...extra };
    let current = this;
    while (current) {
      event.currentTarget = current;
      for (const listener of current.listeners.get(type) || []) await listener(event);
      current = current.parentElement;
    }
    return event;
  }
  click() { return this.fire('click'); }
}

const stages = [
  ...['preProcess', 'beforeTransform', 'transform', 'beforeUpload', 'upload', 'afterUpload']
    .map(id => ({ id, label: id, description: `${id} description` })),
  { id: 'advancedplist', label: '自定义图床上传', description: '由配置绑定' }
];
const pluginName = '@example/picgo-plugin-store';
const installed = () => [
  { name: pluginName, packageName: pluginName, version: '1.0.0', installed: true, enabled: true, loaded: true,
    fields: [{ name: 'token', type: 'password', value: '' }, { name: 'enabled', type: 'confirm', value: false },
      { name: 'count', type: 'number', value: 0 }],
    values: { token: '', enabled: false, count: 0 }, errors: {}, protectedBy: [], canDisable: true, canUninstall: true },
  { name: 'picgo-plugin-needed', packageName: 'picgo-plugin-needed', version: '2.0.0', installed: true,
    enabled: true, loaded: false, error: '加载失败', fields: [], values: {},
    protectedBy: ['当前主图床'], canDisable: false, canUninstall: false },
  { name: 'picgo-plugin-missing', packageName: 'picgo-plugin-missing', version: null, installed: false,
    enabled: false, loaded: false, error: '插件包文件缺失', fields: [], values: {},
    protectedBy: [], canDisable: true, canUninstall: true }
];
const catalog = () => ({
  items: [
    { name: 'CLI Store', packageName: pluginName, description: '存储插件', repository: 'https://example.com/store', cli: true, gui: false },
    { name: 'GUI Only', packageName: 'picgo-plugin-gui', description: '仅界面', repository: 'https://example.com/gui', cli: false, gui: true },
    { name: '<img src=x onerror=alert(1)>', packageName: 'picgo-plugin-extra', description: '其他插件', repository: 'javascript:alert(1)', cli: false, gui: false }
  ],
  source: { repository: 'https://example.com/catalog', commit: 'pinned' }, updatedAt: '2026-11-05T00:00:00Z'
});
const scriptItems = () => [
  { stage: 'upload', name: 'one.js', version: 'file-one', enabled: true },
  { stage: 'afterUpload', name: 'two.js', version: 'file-two', enabled: false },
  { stage: 'advancedplist', name: 'bound.js', version: 'file-bound', enabled: null, boundTo: [{ path: 'picBed.advancedplist', name: 'Blog' }] }
];
const plain = value => JSON.parse(JSON.stringify(value));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const flush = () => new Promise(resolve => setImmediate(resolve));

async function harness(options = {}) {
  const document = {
    createElement(tag) { return new Element(tag, this); },
    createElementNS(namespace, tag) { return new Element(tag, this); },
    getElementById(id) { return this.body.querySelector(`#${id}`); },
    querySelector(selector) { return this.body.querySelector(selector); }
  };
  document.body = document.createElement('body');
  for (const id of ['plugins-content', 'scripts-content']) {
    const container = document.createElement('section');
    container.id = id;
    document.body.append(container);
  }
  const calls = [], messages = [], saved = [], dirty = [], confirmations = [], downloads = [], revoked = [];
  const timers = new Map(), events = new Map();
  let timerId = 0, revision = 1, reloads = 0, now = 0;
  const api = async (path, request = {}) => {
    const input = request.body ? JSON.parse(request.body) : undefined;
    calls.push({ path, ...request, input });
    const overridden = await options.respond?.(path, request, input, calls);
    if (overridden !== undefined) return overridden;
    if (path === '/api/config') return { text: '{}', revision: `r${revision}` };
    if (path === '/api/plugins') return { items: installed(), revision: `r${revision}` };
    if (path === '/api/catalog') return catalog();
    if (path === '/api/catalog/refresh') return { ...catalog(), warning: '刷新失败，保留原目录' };
    if (path === '/api/scripts' && !request.method) return { items: scriptItems(), stages, revision: `r${revision}` };
    if (path === '/api/scripts/read') {
      return { ...scriptItems().find(item => item.stage === input.stage && item.name === input.name), revision: `r${revision}`, content: `async function main() { return "${input.name}"; }\n` };
    }
    if (path === '/api/plugins/operation') return { id: 'job/one', status: 'waiting', message: '等待处理' };
    if (path.startsWith('/api/jobs?id=')) return { id: 'job/one', status: 'success', message: '任务完成', result: { revision: `r${++revision}`, serviceReady: true } };
    return { stage: input?.targetStage || input?.stage, name: input?.targetName || input?.name,
      version: 'saved-version', revision: `r${++revision}`, enabled: false, serviceReady: options.serviceReady !== false,
      ...(input?.stage === 'advancedplist' ? { enabled: null, boundTo: [] } : {}) };
  };
  const window = {
    document, Blob, TextDecoder, TextEncoder, Uint8Array, console,
    URL: { createObjectURL(blob) { downloads.push({ blob }); return `blob:${downloads.length}`; }, revokeObjectURL(url) { revoked.push(url); } },
    setTimeout(callback) { timers.set(++timerId, callback); return timerId; },
    clearTimeout(id) { timers.delete(id); },
    addEventListener(type, callback) { events.set(type, callback); },
    confirm(message) { confirmations.push(message); return options.confirm !== false; },
    Date: class extends Date { static now() { return now; } }
  };
  window.window = window;
  const source = await readFile(new URL('../piclist/app/panel/management.js', import.meta.url), 'utf8');
  vm.runInNewContext(source, window, { filename: 'management.js' });
  if (options.realForm) {
    const forms = await readFile(new URL('../piclist/app/panel/forms.js', import.meta.url), 'utf8');
    vm.runInNewContext(forms, window, { filename: 'forms.js' });
  }
  const manager = window.PicListManagement.create({
    api, toast: (message, error) => messages.push({ message, error }),
    reloadState: async () => { reloads++; await options.reloadState?.(); },
    confirmLeave: async message => { confirmations.push(message); return options.leave ? options.leave(message) : options.allowLeave !== false; },
    markDirty: value => dirty.push(value),
    onSaved: async result => { saved.push(plain(result)); },
    ...(options.renderForm || options.realForm ? { renderForm: options.renderForm || window.PicListForms.render } : {})
  });
  const root = view => document.getElementById(`${view}-content`);
  const control = name => document.body.querySelector(`[data-control="${name}"]`);
  const actions = name => document.body.querySelectorAll(`[data-action="${name}"]`);
  const action = (name, identity) => {
    const found = actions(name).find(node => !identity || node.dataset.name === identity);
    assert.ok(found, `Missing UI action ${name} ${identity || ''}`);
    return found;
  };
  const change = async (name, value, type = 'input') => {
    const node = control(name);
    assert.ok(node, `Missing control ${name}`);
    if (node.type === 'checkbox') node.checked = value;
    else node.value = value;
    await node.fire(type);
  };
  const nextTimer = async () => {
    const first = timers.entries().next().value;
    assert.ok(first, 'Expected a scheduled poll or URL cleanup');
    timers.delete(first[0]);
    await first[1]();
    await flush();
  };
  return { manager, window, document, root, control, action, actions, change, calls, messages, saved, dirty,
    confirmations, downloads, revoked, events, nextTimer, setNow: value => { now = value; }, reloads: () => reloads };
}

test('plugin tabs show only one panel, count installed packages and keep separate searches', async () => {
  const ui = await harness();
  await ui.manager.open('plugins');
  const installedTab = ui.action('show-installed');
  const storeTab = ui.action('show-store');
  const installedPanel = ui.root('plugins').querySelector('#installed-plugins-panel');
  const storePanel = ui.root('plugins').querySelector('#plugin-store-panel');
  assert.equal(installedTab.getAttribute('aria-selected'), 'true');
  assert.equal(storeTab.getAttribute('aria-selected'), 'false');
  assert.equal(installedPanel.hidden, false);
  assert.equal(storePanel.hidden, true);
  assert.equal(installedTab.querySelector('.plugin-count').textContent, '2');
  await ui.change('catalog-search', 'needed');
  assert.equal(ui.actions('configure-plugin').length, 1);
  await storeTab.click();
  assert.equal(installedPanel.hidden, true);
  assert.equal(storePanel.hidden, false);
  assert.equal(ui.control('catalog-search').value, '');
  assert.equal(ui.control('catalog-filter').value, 'cli');
  await ui.change('catalog-search', 'Store');
  await installedTab.click();
  assert.equal(ui.control('catalog-search').value, 'needed');
  assert.equal(ui.actions('configure-plugin').length, 1);
  await storeTab.click();
  assert.equal(ui.control('catalog-search').value, 'Store');
  assert.equal(ui.calls.filter(call => call.method).length, 0);
});

test('plugin tab keyboard navigation preserves a dirty configuration form', async () => {
  const ui = await harness();
  await ui.manager.open('plugins');
  await ui.action('configure-plugin', pluginName).click();
  const token = ui.root('plugins').querySelector('[data-field="token"]');
  token.value = 'unsaved secret';
  await token.fire('input');
  const installedTab = ui.action('show-installed');
  const storeTab = ui.action('show-store');
  await installedTab.fire('keydown', { key: 'ArrowRight' });
  assert.equal(storeTab.getAttribute('aria-selected'), 'true');
  assert.equal(ui.document.activeElement, storeTab);
  assert.equal(installedTab.tabIndex, -1);
  assert.equal(ui.manager.isDirty(), true);
  await storeTab.fire('keydown', { key: 'Home' });
  assert.equal(installedTab.getAttribute('aria-selected'), 'true');
  assert.equal(ui.root('plugins').querySelector('[data-field="token"]'), token);
  assert.equal(token.value, 'unsaved secret');
  assert.equal(ui.confirmations.length, 0);
});

test('plugin cards keep installed state and controls after a job finishes from the store', async () => {
  const ui = await harness();
  await ui.manager.open('plugins');
  await ui.action('show-store').click();
  const install = ui.action('install-catalog', pluginName);
  assert.equal(install.disabled, true);
  assert.match(install.textContent, /已安装/);
  await ui.change('manual-package', 'picgo-plugin-custom');
  await ui.action('install-manual').click();
  await ui.action('show-installed').click();
  assert.match(ui.root('plugins').querySelector('.management-job').textContent, /任务完成/);
  await ui.change('catalog-search', 'nothing-matches');
  assert.match(ui.root('plugins').querySelector('.plugin-grid').textContent, /没有匹配/);
  await ui.change('catalog-search', '');
  assert.equal(ui.actions('configure-plugin').length, 3);
});

test('ordinary script exposes the required factory and filters the complete store without rendering HTML', async () => {
  const ui = await harness();
  assert.deepEqual(Object.keys(ui.manager).sort(), ['clearDirty', 'isDirty', 'open']);
  await ui.manager.open('plugins');
  await ui.action('show-store').click();
  assert.equal(ui.actions('install-catalog').length, 1);
  await ui.change('catalog-filter', 'all', 'change');
  assert.equal(ui.actions('install-catalog').length, 3);
  assert.match(ui.root('plugins').textContent, /<img src=x onerror=alert\(1\)>/);
  assert.ok(ui.root('plugins').querySelectorAll('img').every(image => image.src === '/logos/piclist.png'));
  assert.ok(ui.root('plugins').querySelectorAll('a').every(anchor => !String(anchor.href).startsWith('javascript:')));
  await ui.change('catalog-filter', 'gui', 'change');
  assert.equal(ui.actions('install-catalog').length, 1);
  assert.equal(ui.actions('install-catalog')[0].dataset.name, 'picgo-plugin-gui');
  await ui.change('catalog-filter', 'all', 'change');
  await ui.change('catalog-search', '其他');
  assert.equal(ui.actions('install-catalog').length, 1);
  assert.equal(ui.actions('install-catalog')[0].dataset.name, 'picgo-plugin-extra');
});

test('catalog refresh carries the revision and preserves filters, cache warning and the full catalog', async () => {
  const ui = await harness();
  await ui.manager.open('plugins');
  await ui.action('show-store').click();
  await ui.change('catalog-filter', 'all', 'change');
  await ui.change('catalog-search', 'GUI');
  await ui.action('refresh-catalog').click();
  assert.equal(ui.calls.find(call => call.path === '/api/catalog/refresh').input.revision, 'r1');
  assert.equal(ui.control('catalog-search').value, 'GUI');
  assert.equal(ui.control('catalog-filter').value, 'all');
  assert.match(ui.root('plugins').textContent, /保留原目录/);
  await ui.change('catalog-search', '');
  assert.equal(ui.actions('install-catalog').length, 3);
});

test('plugin dynamic configuration preserves typed values and literal package keys through a revisioned save', async () => {
  let receivedFields;
  const ui = await harness({
    serviceReady: false,
    renderForm(container, fields) {
      receivedFields = plain(fields);
      const input = container.ownerDocument.createElement('input');
      input.dataset.control = 'injected-plugin-input';
      container.append(input);
      return { values: () => ({ token: 'changed', enabled: false, count: 0 }) };
    }
  });
  await ui.manager.open('plugins');
  await ui.action('configure-plugin', pluginName).click();
  assert.equal(receivedFields.find(field => field.name === 'enabled').value, false);
  assert.equal(receivedFields.find(field => field.name === 'count').value, 0);
  await ui.change('injected-plugin-input', 'changed');
  assert.equal(ui.manager.isDirty(), true);
  await ui.action('save-plugin-config').click();
  const write = ui.calls.find(call => call.path === '/api/plugins/config');
  assert.equal(write.method, 'PUT');
  assert.deepEqual(write.input, { name: pluginName, revision: 'r1', values: { token: 'changed', enabled: false, count: 0 } });
  assert.equal(ui.manager.isDirty(), false);
  assert.equal(ui.saved.at(-1).serviceReady, false);
  assert.equal(ui.reloads(), 1);
});

test('fallback plugin fields support booleans, numbers and typed single/multiple choices', async () => {
  const fields = [
    { name: 'flag', type: 'confirm', value: false },
    { name: 'count', type: 'number', value: 0 },
    { name: 'choice', type: 'list', choices: [{ name: 'Zero', value: 0 }, { name: 'No', value: false }], value: 0 },
    { name: 'many', type: 'checkbox', choices: [{ name: 'A', value: 1 }, { name: 'B', value: 2 }], value: [1] },
    { name: 'hidden', type: 'input', value: 'preserve', visible: false },
    { name: 'heading', type: 'heading', message: '分组说明' }
  ];
  const ui = await harness({ respond: path => path === '/api/plugins' ? { items: [{ ...installed()[0], fields, values: {} }], revision: 'r1' } : undefined });
  await ui.manager.open('plugins');
  await ui.action('configure-plugin', pluginName).click();
  const controls = ui.root('plugins').querySelectorAll('[data-field]');
  const find = name => controls.find(input => input.dataset.field === name);
  assert.equal(find('hidden'), undefined);
  assert.equal(find('heading'), undefined);
  find('flag').checked = true;
  await find('flag').fire('change');
  find('count').value = '12';
  find('choice').value = '1';
  for (const option of find('many').options) option.selected = true;
  await ui.action('save-plugin-config').click();
  assert.deepEqual(ui.calls.find(call => call.path === '/api/plugins/config').input.values, { flag: true, count: 12, choice: false, many: [1, 2] });
});

test('plugin protection and missing/broken states remain visible and toggle uses its list revision', async () => {
  const ui = await harness();
  await ui.manager.open('plugins');
  assert.match(ui.root('plugins').textContent, /加载失败/);
  assert.match(ui.root('plugins').textContent, /文件缺失/);
  assert.equal(ui.action('toggle-plugin', 'picgo-plugin-needed').disabled, true);
  assert.equal(ui.action('uninstall-plugin', 'picgo-plugin-needed').disabled, true);
  assert.equal(ui.action('toggle-plugin', 'picgo-plugin-missing').disabled, true);
  await ui.action('toggle-plugin', pluginName).click();
  assert.deepEqual(ui.calls.find(call => call.path === '/api/plugins/toggle').input, { name: pluginName, enabled: false, revision: 'r1' });
  assert.equal(ui.reloads(), 1);
});

test('manual install passes scoped names and explicit version, polls a bounded job and reports committed service status', async () => {
  let polls = 0;
  const ui = await harness({ respond(path) {
    if (!path.startsWith('/api/jobs?id=')) return undefined;
    polls++;
    return polls === 1 ? { id: 'job/one', status: 'running', message: '正在安装' }
      : { id: 'job/one', status: 'success', message: '完成', result: { revision: 'r2', serviceReady: false, warning: '上传服务未就绪' } };
  } });
  await ui.manager.open('plugins');
  await ui.change('manual-package', '@scope/picgo-plugin-custom');
  await ui.change('manual-version', '1.2.3');
  await ui.action('install-manual').click();
  await flush();
  assert.deepEqual(ui.calls.find(call => call.path === '/api/plugins/operation').input,
    { name: '@scope/picgo-plugin-custom', version: '1.2.3', action: 'install', revision: 'r1' });
  assert.match(ui.root('plugins').textContent, /正在安装/);
  assert.ok(ui.calls.some(call => call.path === '/api/jobs?id=job%2Fone'));
  await ui.nextTimer();
  assert.equal(ui.saved.at(-1).serviceReady, false);
  assert.equal(ui.reloads(), 1);
  assert.match(ui.root('plugins').textContent, /完成|未就绪/);
});

test('update and uninstall confirm full package names and cancellation performs no mutation', async () => {
  const ui = await harness({ confirm: false });
  await ui.manager.open('plugins');
  await ui.action('update-plugin', pluginName).click();
  await ui.action('uninstall-plugin', pluginName).click();
  assert.ok(ui.confirmations.length >= 2);
  assert.ok(ui.confirmations.every(message => message.includes(pluginName)));
  assert.equal(ui.calls.filter(call => call.path === '/api/plugins/operation').length, 0);
});

test('job query failure stops automatic polling and exposes retry without reinstalling', async () => {
  let failed = true;
  const ui = await harness({ respond(path) {
    if (path.startsWith('/api/jobs?id=') && failed) throw new Error('连接中断');
  } });
  await ui.manager.open('plugins');
  await ui.change('manual-package', 'picgo-plugin-custom');
  await ui.action('install-manual').click();
  await flush();
  assert.match(ui.root('plugins').textContent, /连接中断/);
  failed = false;
  await ui.action('retry-job').click();
  await flush();
  assert.equal(ui.calls.filter(call => call.path === '/api/plugins/operation').length, 1);
  assert.equal(ui.reloads(), 1);
});

test('a job that never finishes stops polling at the client deadline and allows an explicit status retry', async () => {
  const ui = await harness({ respond: path => path.startsWith('/api/jobs?id=') ? { id: 'job/one', status: 'running', message: '处理中' } : undefined });
  await ui.manager.open('plugins');
  await ui.change('manual-package', 'picgo-plugin-custom');
  await ui.action('install-manual').click();
  await flush();
  ui.setNow(12 * 60 * 1000);
  await ui.nextTimer();
  assert.match(ui.root('plugins').textContent, /超时|超过/);
  assert.ok(ui.action('retry-job'));
});

test('new scripts use stage/name/content and null content version, then expose separate enablement', async () => {
  const ui = await harness();
  await ui.manager.open('scripts');
  await ui.action('new-script').click();
  assert.equal(ui.manager.isDirty(), true);
  await ui.change('script-stage', 'upload', 'change');
  await ui.change('script-name', 'new.js');
  await ui.change('script-content', 'async function main(ctx) { return ctx; }\n');
  await ui.action('save-script').click();
  const write = ui.calls.find(call => call.path === '/api/scripts' && call.method === 'PUT');
  assert.deepEqual(write.input, { stage: 'upload', name: 'new.js', content: 'async function main(ctx) { return ctx; }\n', version: null, revision: 'r1' });
  assert.equal(ui.manager.isDirty(), false);
  assert.equal(ui.saved.length, 1);
  assert.equal(ui.reloads(), 1);
  assert.ok(ui.actions('toggle-script').length);
});

test('script content save uses the exact read hash and conflict preserves its draft', async () => {
  const ui = await harness({ respond(path, request) {
    if (path === '/api/scripts' && request.method === 'PUT') throw Object.assign(new Error('配置版本冲突'), { status: 409 });
  } });
  await ui.manager.open('scripts');
  await ui.action('edit-script', 'one.js').click();
  await ui.change('script-content', 'draft survives');
  await ui.action('save-script').click();
  const write = ui.calls.find(call => call.path === '/api/scripts' && call.method === 'PUT');
  assert.equal(write.input.version, 'file-one');
  assert.equal(write.input.revision, 'r1');
  assert.equal(ui.control('script-content').value, 'draft survives');
  assert.equal(ui.manager.isDirty(), true);
  assert.equal(ui.reloads(), 0);
  assert.match(ui.root('scripts').textContent, /冲突/);
});

test('move sends original and destination identities while retaining unsaved script content', async () => {
  const ui = await harness();
  await ui.manager.open('scripts');
  await ui.action('edit-script', 'one.js').click();
  await ui.change('script-content', 'still unsaved');
  await ui.change('script-stage', 'afterUpload', 'change');
  await ui.change('script-name', 'renamed.js');
  await ui.action('move-script').click();
  assert.deepEqual(ui.calls.find(call => call.path === '/api/scripts/move').input,
    { stage: 'upload', name: 'one.js', version: 'file-one', revision: 'r1', targetStage: 'afterUpload', targetName: 'renamed.js' });
  assert.equal(ui.control('script-content').value, 'still unsaved');
  assert.equal(ui.control('script-name').value, 'renamed.js');
  assert.equal(ui.manager.isDirty(), true);
  await ui.action('save-script').click();
  const saved = ui.calls.find(call => call.path === '/api/scripts' && call.method === 'PUT');
  assert.equal(saved.input.stage, 'afterUpload');
  assert.equal(saved.input.name, 'renamed.js');
  assert.equal(saved.input.version, 'saved-version');
  assert.equal(saved.input.revision, 'r2');
});

test('lifecycle toggle is independent; advanced bindings have no fake toggle and prevent deletion', async () => {
  const ui = await harness();
  await ui.manager.open('scripts');
  assert.equal(ui.actions('toggle-script').some(button => button.dataset.name === 'bound.js'), false);
  assert.match(ui.root('scripts').textContent, /Blog/);
  assert.equal(ui.action('delete-script', 'bound.js').disabled, true);
  await ui.action('toggle-script', 'one.js').click();
  assert.deepEqual(ui.calls.find(call => call.path === '/api/scripts/toggle').input,
    { stage: 'upload', name: 'one.js', version: 'file-one', enabled: false, revision: 'r1' });
});

test('delete confirms the filename and includes both versions', async () => {
  const ui = await harness();
  await ui.manager.open('scripts');
  await ui.action('delete-script', 'two.js').click();
  assert.ok(ui.confirmations.some(message => message.includes('two.js')));
  assert.deepEqual(ui.calls.find(call => call.path === '/api/scripts/delete').input,
    { stage: 'afterUpload', name: 'two.js', version: 'file-two', revision: 'r1' });
  assert.equal(ui.reloads(), 1);
});

test('download reads the selected file without overwriting an unrelated draft and revokes its object URL', async () => {
  const ui = await harness();
  await ui.manager.open('scripts');
  await ui.action('edit-script', 'one.js').click();
  await ui.change('script-content', 'keep this draft');
  await ui.action('download-script', 'two.js').click();
  assert.equal(ui.downloads.length, 1);
  assert.match(await ui.downloads[0].blob.text(), /two\.js/);
  assert.equal(ui.control('script-content').value, 'keep this draft');
  assert.equal(ui.manager.isDirty(), true);
  await ui.nextTimer();
  assert.deepEqual(ui.revoked, ['blob:1']);
});

test('multiple uploads report individual outcomes and advance revisions after each successful file', async () => {
  const ui = await harness({ respond(path, request, input) {
    if (path === '/api/scripts' && request.method === 'PUT' && input.name === 'bad.js') throw new Error('JavaScript 语法错误');
  } });
  await ui.manager.open('scripts');
  await ui.change('script-upload-stage', 'beforeUpload', 'change');
  const files = ui.control('script-upload');
  files.files = ['first.js', 'bad.js', 'last.js'].map(name => {
    const bytes = new TextEncoder().encode('async function main() {}');
    return { name, size: bytes.length, arrayBuffer: async () => bytes.buffer };
  });
  await files.fire('change');
  const writes = ui.calls.filter(call => call.path === '/api/scripts' && call.method === 'PUT');
  assert.deepEqual(writes.map(call => [call.input.name, call.input.revision, call.input.stage, call.input.version]),
    [['first.js', 'r1', 'beforeUpload', null], ['bad.js', 'r2', 'beforeUpload', null], ['last.js', 'r2', 'beforeUpload', null]]);
  assert.match(ui.root('scripts').textContent, /first\.js/);
  assert.match(ui.root('scripts').textContent, /bad\.js.*语法错误/);
  assert.match(ui.root('scripts').textContent, /last\.js/);
  assert.equal(ui.saved.length, 2);
});

test('unsaved editor prevents refresh, target switches and cross-view navigation when leave is declined', async () => {
  const ui = await harness({ allowLeave: false });
  await ui.manager.open('scripts');
  await ui.action('edit-script', 'one.js').click();
  await ui.change('script-content', 'precious draft');
  const before = ui.calls.length;
  await ui.action('edit-script', 'two.js').click();
  await ui.action('refresh-scripts').click();
  assert.equal(await ui.manager.open('plugins'), false);
  assert.equal(ui.calls.length, before);
  assert.equal(ui.control('script-content').value, 'precious draft');
  const unload = { preventDefault() { this.prevented = true; } };
  ui.events.get('beforeunload')(unload);
  assert.equal(unload.prevented, true);
  ui.manager.clearDirty();
  assert.equal(ui.manager.isDirty(), false);
  assert.equal(ui.dirty.at(-1), false);
});

test('a late script read cannot replace the newer selected script', async () => {
  const late = deferred();
  const ui = await harness({ respond(path, request, input) {
    if (path === '/api/scripts/read' && input.name === 'one.js') return late.promise;
  } });
  await ui.manager.open('scripts');
  const older = ui.action('edit-script', 'one.js').click();
  await flush();
  await ui.action('edit-script', 'two.js').click();
  late.resolve({ stage: 'upload', name: 'one.js', content: 'STALE', version: 'old', enabled: true });
  await older;
  assert.equal(ui.control('script-name').value, 'two.js');
  assert.doesNotMatch(ui.control('script-content').value, /STALE/);
});

test('a late read cannot discard typing that began in the current editor while it was pending', async () => {
  const late = deferred();
  const ui = await harness({ respond(path, request, input) {
    if (path === '/api/scripts/read' && input.name === 'one.js') return late.promise;
  } });
  await ui.manager.open('scripts');
  await ui.action('edit-script', 'two.js').click();
  const older = ui.action('edit-script', 'one.js').click();
  await flush();
  await ui.change('script-content', 'typed while loading');
  late.resolve({ stage: 'upload', name: 'one.js', content: 'STALE', version: 'old', enabled: true });
  await older;
  assert.equal(ui.control('script-name').value, 'two.js');
  assert.equal(ui.control('script-content').value, 'typed while loading');
  assert.equal(ui.manager.isDirty(), true);
});

test('late plugin list responses cannot overwrite a newer open request', async () => {
  const late = deferred();
  let count = 0;
  const ui = await harness({ respond(path) {
    if (path === '/api/plugins' && ++count === 1) return late.promise;
  } });
  const older = ui.manager.open('plugins');
  await flush();
  await ui.manager.open('plugins');
  late.resolve({ items: [{ ...installed()[0], name: 'STALE-plugin' }], revision: 'stale' });
  await older;
  assert.doesNotMatch(ui.root('plugins').textContent, /STALE-plugin/);
  assert.match(ui.root('plugins').textContent, /picgo-plugin-needed/);
});

test('job completion refreshes list state without discarding a script draft opened during the job', async () => {
  let polls = 0;
  const ui = await harness({ respond(path) {
    if (!path.startsWith('/api/jobs?id=')) return undefined;
    return ++polls === 1 ? { id: 'job/one', status: 'running', message: '处理中' }
      : { id: 'job/one', status: 'success', result: { revision: 'r2', serviceReady: true } };
  } });
  await ui.manager.open('plugins');
  await ui.change('manual-package', 'picgo-plugin-custom');
  await ui.action('install-manual').click();
  await flush();
  await ui.manager.open('scripts');
  await ui.action('edit-script', 'one.js').click();
  await ui.change('script-content', 'newer script draft');
  await ui.nextTimer();
  assert.equal(ui.control('script-content').value, 'newer script draft');
  assert.equal(ui.manager.isDirty(), true);
  assert.equal(ui.saved.at(-1).revision, 'r2');
});

test('typing while a script save is pending preserves the newer draft and updates its version', async () => {
  const pending = deferred();
  const ui = await harness({ respond(path, request) {
    if (path === '/api/scripts' && request.method === 'PUT') return pending.promise;
  } });
  await ui.manager.open('scripts');
  await ui.action('edit-script', 'one.js').click();
  await ui.change('script-content', 'first draft');
  const saving = ui.action('save-script').click();
  await flush();
  await ui.change('script-content', 'newer draft');
  pending.resolve({ stage: 'upload', name: 'one.js', version: 'new-hash', revision: 'r2', serviceReady: true });
  await saving;
  assert.equal(ui.control('script-content').value, 'newer draft');
  assert.equal(ui.manager.isDirty(), true);
});

test('catalog displays declared compatibility and installed status', async () => {
  const ui = await harness();
  await ui.manager.open('plugins');
  assert.match(ui.root('plugins').textContent, /已安装/);
  assert.match(ui.root('plugins').textContent, /CLI/);
});

test('moving a script retains edits made while the move is pending', async () => {
  const pending = deferred();
  const ui = await harness({ respond: path => path === '/api/scripts/move' ? pending.promise : undefined });
  await ui.manager.open('scripts');
  await ui.action('edit-script', 'one.js').click();
  await ui.change('script-name', 'renamed.js');
  const moving = ui.action('move-script').click();
  await flush();
  await ui.change('script-name', 'next-name.js');
  await ui.change('script-content', 'new content');
  pending.resolve({ stage: 'upload', name: 'renamed.js', version: 'file-one', revision: 'r2' });
  await moving;
  assert.equal(ui.control('script-name').value, 'next-name.js');
  assert.equal(ui.control('script-content').value, 'new content');
  assert.equal(ui.manager.isDirty(), true);
  await ui.change('script-name', 'renamed.js');
  await ui.action('save-script').click();
  assert.equal(ui.calls.find(call => call.path === '/api/scripts' && call.method === 'PUT').input.name, 'renamed.js');
});

test('plugin preview sends all values and ignores stale results without remounting the form', async () => {
  const first = deferred(), second = deferred(), updates = [];
  let handler, current = {}, mounts = 0;
  const ui = await harness({
    renderForm(container, fields, options) {
      mounts++;
      handler = options.onChange;
      return { values: () => current, allValues: () => current, update: fields => updates.push(plain(fields)) };
    },
    respond(path, request, input, calls) {
      if (path === '/api/forms/preview') return calls.filter(call => call.path === path).length === 1 ? first.promise : second.promise;
    }
  });
  await ui.manager.open('plugins');
  await ui.action('configure-plugin', pluginName).click();
  current = { token: 'first', enabled: false, count: 0 };
  handler({ dirty: true, valid: true });
  current = { token: 'second', enabled: false, count: 0 };
  handler({ dirty: true, valid: true });
  second.resolve({ fields: [{ name: 'second', type: 'input' }], values: {}, errors: {} });
  await flush();
  first.resolve({ fields: [{ name: 'stale', type: 'input' }], values: {}, errors: {} });
  await flush();
  assert.equal(mounts, 1);
  assert.deepEqual(updates, [[{ name: 'second', type: 'input' }]]);
  assert.deepEqual(ui.calls.filter(call => call.path === '/api/forms/preview').map(call => call.input),
    [{ kind: 'plugin', id: pluginName, values: { token: 'first', enabled: false, count: 0 } },
      { kind: 'plugin', id: pluginName, values: { token: 'second', enabled: false, count: 0 } }]);
});

test('script list and read revisions are used without reading config, including after a refresh', async () => {
  let lists = 0;
  const ui = await harness({ respond(path, request) {
    if (path === '/api/scripts' && !request.method) return { items: scriptItems(), stages, revision: `list-${++lists}` };
    if (path === '/api/scripts/read') return { ...scriptItems()[0], content: 'original', revision: 'read-revision' };
  } });
  await ui.manager.open('scripts');
  assert.equal(ui.calls.some(call => call.path === '/api/config'), false);
  await ui.action('edit-script', 'one.js').click();
  await ui.change('script-content', 'new');
  await ui.action('save-script').click();
  assert.equal(ui.calls.find(call => call.path === '/api/scripts' && call.method === 'PUT').input.revision, 'read-revision');
  await ui.action('toggle-script', 'one.js').click();
  assert.equal(ui.calls.find(call => call.path === '/api/scripts/toggle').input.revision, 'list-2');
});

test('late plugin save cannot refresh a new editor of the same plugin', async () => {
  const pending = deferred();
  const ui = await harness({ respond(path) { if (path === '/api/plugins/config') return pending.promise; } });
  await ui.manager.open('plugins');
  await ui.action('configure-plugin', pluginName).click();
  const oldSave = ui.action('save-plugin-config').click();
  await flush();
  await ui.action('configure-plugin', pluginName).click();
  const field = ui.root('plugins').querySelectorAll('[data-field]').find(node => node.dataset.field === 'token');
  field.value = 'new draft';
  await field.fire('input');
  const listCount = ui.calls.filter(call => call.path === '/api/plugins').length;
  pending.resolve({ revision: 'r2', serviceReady: true });
  await oldSave;
  assert.equal(ui.manager.isDirty(), true);
  assert.equal(field.value, 'new draft');
  assert.equal(ui.calls.filter(call => call.path === '/api/plugins').length, listCount);
});

test('failed plugin job refreshes installed state and reports service status', async () => {
  const ui = await harness({ respond: path => path.startsWith('/api/jobs?id=')
    ? { id: 'job/one', status: 'failed', message: '安装失败', result: { serviceReady: false, warning: '服务未就绪' } } : undefined });
  await ui.manager.open('plugins');
  await ui.change('manual-package', 'picgo-plugin-custom');
  await ui.action('install-manual').click();
  assert.equal(ui.calls.filter(call => call.path === '/api/plugins').length, 2);
  assert.equal(ui.saved.at(-1).serviceReady, false);
  assert.match(ui.root('plugins').textContent, /安装失败/);
});

test('plugin save resets the form baseline and invalidates an earlier preview', async () => {
  const preview = deferred(), updates = [];
  let handler, resets = 0;
  const ui = await harness({
    renderForm(container, fields, options) {
      handler = options.onChange;
      return { values: () => ({ token: 'new' }), allValues: () => ({ token: 'new' }),
        update: fields => updates.push(fields), resetDirty: () => { resets++; } };
    },
    respond: path => path === '/api/forms/preview' ? preview.promise : undefined
  });
  await ui.manager.open('plugins');
  await ui.action('configure-plugin', pluginName).click();
  handler({ dirty: true, valid: true });
  await ui.action('save-plugin-config').click();
  preview.resolve({ fields: [{ name: 'stale' }], errors: {} });
  await flush();
  assert.equal(resets, 1);
  assert.deepEqual(updates, []);
});

test('real form integration previews all values and saves only changed fields', async () => {
  const ui = await harness({ realForm: true, respond(path, request, input) {
    if (path === '/api/forms/preview') return { fields: installed()[0].fields.map(field => ({ ...field, value: input.values[field.name] })), errors: {} };
  } });
  await ui.manager.open('plugins');
  await ui.action('configure-plugin', pluginName).click();
  const field = ui.root('plugins').querySelectorAll('[data-field]').find(node => node.dataset.field === 'token');
  const input = field.querySelector('input');
  input.value = 'secret';
  await input.fire('input');
  await flush();
  assert.deepEqual(ui.calls.find(call => call.path === '/api/forms/preview').input.values, { token: 'secret', enabled: false, count: 0 });
  await ui.action('save-plugin-config').click();
  assert.deepEqual(ui.calls.find(call => call.path === '/api/plugins/config').input.values, { token: 'secret' });
});

test('new scripts start with a main template and explain disabled and advanced binding semantics', async () => {
  const ui = await harness();
  await ui.manager.open('scripts');
  await ui.action('new-script').click();
  const template = ui.control('script-content').value;
  assert.match(template, /^async function main\(ctx,\s*extra\)\s*\{/);
  assert.doesNotThrow(() => new vm.Script(template));
  assert.match(ui.root('scripts').textContent, /默认禁用.*手动启用/);
  await ui.change('script-stage', 'advancedplist', 'change');
  assert.match(ui.root('scripts').textContent, /在高级自定义图床配置中选择此脚本并保存/);
  assert.equal(ui.control('script-content').value, template);
});

test('plugins without declared fields provide a working entry to the existing data.json editor', async () => {
  const ui = await harness();
  const navigation = ui.document.createElement('button');
  navigation.dataset.view = 'preferences';
  let navigations = 0;
  navigation.addEventListener('click', () => { navigations++; });
  const editor = ui.document.createElement('textarea');
  editor.id = 'config-json';
  ui.document.body.append(navigation, editor);
  await ui.manager.open('plugins');
  await ui.action('configure-plugin', 'picgo-plugin-needed').click();
  await ui.action('open-config-editor').click();
  assert.equal(navigations, 1);
  assert.equal(ui.document.activeElement, editor);
  assert.equal(ui.calls.some(call => call.method === 'PUT' || call.method === 'POST'), false);
});
