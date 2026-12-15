import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR2sAAAAASUVORK5CYII=', 'base64');
const entry = (id, name, provider, flags = {}) => ({
  id, name, provider, at: '2026-12-14T03:00:00Z', url: `https://files.example/${id}/${name}`, ...flags
});
const image = entry('photo', '照片.png', 'github', { canDelete: true, hasLocalPreview: true });
const pdf = entry('invoice', '结算.pdf', 'local');
const legacy = entry('legacy', 'archive.zip', undefined);
const deleted = entry('deleted', 'removed.png', 'github', { deletedAt: '2026-12-14', canDelete: true });
const longFile = entry('long', `${'very-long-name-'.repeat(18)}.pdf`, 'local');
const assets = {
  '/': ['index.html', 'text/html'],
  '/style.css': ['style.css', 'text/css'],
  ...Object.fromEntries(['forms', 'management', 'gallery', 'cloud', 'app'].map(name => [`/${name}.js`, [`${name}.js`, 'text/javascript']]))
};

async function until(check, message) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const result = await check();
    if (result) return result;
    await delay(20);
  }
  assert.fail(message);
}

async function browserFixture(t) {
  const chrome = process.env.PICLIST_TEST_CHROME ||
    (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : 'chromium');
  if (chrome.includes('/') || chrome.includes('\\')) {
    try { await access(chrome); }
    catch { assert.fail('Set PICLIST_TEST_CHROME to a Chromium or Chrome executable'); }
  }
  const profile = await mkdtemp(join(tmpdir(), 'piclist-history-ui-'));
  const browser = spawn(chrome, ['--headless', '--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'],
    { stdio: 'ignore', windowsHide: true });
  const browserClosed = once(browser, 'close');
  t.after(async () => {
    browser.kill();
    await browserClosed.catch(() => {});
    await rm(profile, { recursive: true, force: true, maxRetries: 4 });
  });
  const debugPort = await Promise.race([
    until(async () => (await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0],
      'Chromium did not start its debugging endpoint'),
    browserClosed.then(() => assert.fail('Chromium exited before starting'))
  ]);
  const [tab] = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  const socket = new WebSocket(tab.webSocketDebuggerUrl);
  await once(socket, 'open');
  t.after(() => socket.close());
  let commandId = 0;
  const commands = new Map();
  socket.addEventListener('message', ({ data }) => {
    const response = JSON.parse(data);
    const command = commands.get(response.id);
    if (!command) return;
    commands.delete(response.id);
    if (response.error) command.reject(new Error(response.error.message));
    else command.resolve(response.result);
  });
  function send(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++commandId;
      commands.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async function evaluate(code) {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression: code, awaitPromise: true, returnByValue: true });
    assert.ok(!exceptionDetails, exceptionDetails?.exception?.description || exceptionDetails?.text);
    return result.value;
  }
  const errors = [];
  socket.addEventListener('message', ({ data }) => {
    const event = JSON.parse(data);
    if (event.method === 'Runtime.exceptionThrown') errors.push(event.params.exceptionDetails.exception?.description || event.params.exceptionDetails.text);
    if (event.method === 'Runtime.consoleAPICalled' && event.params.type === 'error') {
      errors.push(event.params.args.map(arg => arg.value || arg.description).join(' '));
    }
  });
  await send('Runtime.enable');
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    if (path === '/test-fixture.js') {
      response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }).end(`(${installApiFixture})()`);
      return;
    }
    if (path === '/api/history/preview' || path === '/api/gallery/preview') {
      response.writeHead(200, { 'Content-Type': 'image/png' }).end(png);
      return;
    }
    const asset = assets[path];
    if (!asset) { response.writeHead(404).end(); return; }
    const [file, type] = asset;
    let body = await readFile(new URL(`../piclist/app/panel/${file}`, import.meta.url), 'utf8');
    if (path === '/') body = body.replace('<head>', '<head><script src="/test-fixture.js"></script>');
    response.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` }).end(body);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    send, evaluate,
    async open(format = 'URL') {
      await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/?format=${format}` });
      try {
        await until(() => evaluate(`location.search === '?format=${format}' && window.panelReady`), 'Panel did not open');
      } catch (error) {
        const state = await evaluate(`({ ready: document.readyState, body: document.body.innerText, requests: window.requests?.map(item => item.url) })`);
        assert.fail(`${error.message}: ${JSON.stringify(state)} ${errors.join(' | ')}`);
      }
      await evaluate(`document.querySelector('[data-view="history"]').click()`);
      await until(() => evaluate('window.requests.length === 1'), 'History did not request its first page');
    }
  };
}

function installApiFixture() {
  window.requests = [];
  window.copied = [];
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async value => copied.push(value) } });
  const outputFormat = new URLSearchParams(location.search).get('format');
  const respond = (data, status = 200) => new Response(JSON.stringify(data), { status });
  window.fetch = async (url, options = {}) => {
    const path = new URL(url, location.origin).pathname;
    if (path === '/api/state') {
      return respond({
        version: '3.0.2', preferences: { outputFormat }, service: { ready: true },
        providers: [{ id: 'custom-provider', name: '自定义图床', fields: [], profiles: [] }]
      });
    }
    if (path === '/heartbeat') { window.panelReady = true; return respond({ success: true }); }
    if (path === '/api/login' || path === '/api/logout') return respond({ ok: true });
    if (path === '/api/history' || path === '/api/gallery' || path.startsWith('/api/cloud/')) {
      return new Promise(resolve => window.requests.push({
        url, method: options.method || 'GET', body: options.body, signal: options.signal,
        finish: (data, status) => resolve(respond(data, status))
      }));
    }
    throw new Error(`Unexpected request ${url}`);
  };
}

test('upload history browser DOM', { timeout: 45000 }, async t => {
  const { send, evaluate, open } = await browserFixture(t);
  const node = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const wait = (code, message) => until(() => evaluate(code), message || code);
  const click = selector => evaluate(`${node(selector)}.click()`);
  const button = (container, label) =>
    `[...${node(container)}.querySelectorAll('button')].find(item => item.textContent === ${JSON.stringify(label)})`;
  const finish = (index, data, status = 200) => evaluate(`window.requests[${index}].finish(${JSON.stringify(data)}, ${status})`);
  const page = (index, items, nextCursor = null, total = items.length) => finish(index, { items, nextCursor, total });
  const requestUrl = async index => new URL(await evaluate(`window.requests[${index}].url`), 'http://localhost');
  const finishAndFlush = async (index, data, status = 200) => {
    await finish(index, data, status);
    await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))');
  };
  const cards = '#history-items article';
  const status = '#history-status';
  const itemText = () => evaluate(`${node('#history-items')}.textContent`);
  const select = (selector, value, type) => evaluate(`
    ${node(selector)}.value = ${JSON.stringify(value)};
    ${node(selector)}.dispatchEvent(new Event(${JSON.stringify(type)}, { bubbles: true }));
  `);
  const key = async (value, code) => {
    await send('Input.dispatchKeyEvent', {
      type: 'keyDown', key: value, windowsVirtualKeyCode: code,
      ...(value === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {})
    });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: value, windowsVirtualKeyCode: code });
  };
  const login = async () => {
    await evaluate(`${node('#key')}.value = 'history-test-key'`);
    await click('#login-form button[type=submit]');
    await wait(`!${node('#workspace')}.hidden`);
  };

  await t.test('one history entrance, all file types and responsive modes', async () => {
    await open();
    assert.equal(await evaluate("document.querySelectorAll('[data-view=\"history\"]').length"), 1);
    assert.equal(await evaluate("Boolean(document.querySelector('[data-view=\"gallery\"], #gallery-view'))"), false);
    await page(0, [image, pdf, legacy, deleted, longFile], 'next', 250);
    await wait(`document.querySelectorAll('${cards}').length === 5`);
    assert.equal(await evaluate("document.querySelectorAll('#history-list .history-row').length"), 5);
    assert.equal(await evaluate(`document.querySelectorAll('${cards} img').length`), 1);
    assert.equal(await evaluate(`document.querySelectorAll('${cards} .file-icon').length`), 4);
    assert.match(await itemText(), /已删除云端文件/);
    assert.match(await evaluate(`${node(status)}.textContent`), /250/);
    assert.match(await itemText(), /旧上传记录/);
    for (const mode of ['grid', 'list']) {
      await click(`#history-${mode}-mode`);
      assert.equal(await evaluate(`${node(`#history-${mode}-mode`)}.getAttribute('aria-pressed')`), 'true');
      assert.equal(await evaluate(`${node('#history-items')}.dataset.mode`), mode);
      for (const width of [1440, 780, 390, 320]) {
        await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
        const geometry = await evaluate(`({
          width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth,
          right: Math.max(...Array.from(document.querySelectorAll('${cards}, #history-next'), element => element.getBoundingClientRect().right))
        })`);
        assert.ok(geometry.scroll <= width && geometry.right <= width && geometry.width <= width, JSON.stringify(geometry));
      }
    }
    await send('Emulation.clearDeviceMetricsOverride');
  });

  await t.test('search and provider filtering cover the full history with stable options and scoped cursors', async () => {
    await open();
    const recent = Array.from({ length: 24 }, (_, index) => entry(`recent-${index}`, `recent-${index}.txt`, 'retired-plugin'));
    await page(0, recent, 'unfiltered-next', 250);
    await wait(`document.querySelectorAll('${cards}').length === 24`);
    const providerOptions = () => evaluate(`[...${node('#history-provider')}.options].map(option => option.value)`);
    assert.ok((await providerOptions()).includes('custom-provider'), 'A configured provider is missing before any of its records appear');
    assert.ok((await providerOptions()).includes('local'), 'A built-in provider is missing before any of its records appear');
    await click('#history-next');
    await select('#history-search', '  INVOICE  ', 'input');
    assert.equal(await evaluate('window.requests[1].signal.aborted'), true);
    await wait('window.requests.length === 3');
    const firstSearch = await requestUrl(2);
    assert.equal(firstSearch.searchParams.get('search'), 'INVOICE');
    assert.equal(firstSearch.searchParams.has('cursor'), false);
    await select('#history-provider', 'local', 'change');
    await wait('window.requests.length === 4');
    assert.equal(await evaluate('window.requests[2].signal.aborted'), true);
    const filtered = await requestUrl(3);
    assert.equal(filtered.searchParams.get('search'), 'INVOICE');
    assert.equal(filtered.searchParams.get('provider'), 'local');
    assert.equal(filtered.searchParams.has('cursor'), false);
    assert.equal(filtered.searchParams.get('limit'), firstSearch.searchParams.get('limit'));
    await page(3, [pdf], 'filtered-next', 25);
    await wait(`${node('#history-items')}.textContent.includes('结算.pdf')`);
    await finishAndFlush(1, { items: [image], nextCursor: 'obsolete', total: 250 });
    await finishAndFlush(2, { items: [image], nextCursor: 'obsolete', total: 25 });
    assert.doesNotMatch(await itemText(), /照片\.png/);
    assert.ok((await providerOptions()).includes('retired-plugin'));
    assert.equal(await evaluate(`${node('#history-provider')}.value`), 'local');
    assert.equal(await evaluate(`${node('#history-prev')}.disabled`), true);
    await click('#history-next');
    const filteredNext = await requestUrl(4);
    assert.equal(filteredNext.searchParams.get('cursor'), 'filtered-next');
    filteredNext.searchParams.delete('cursor');
    assert.equal(filteredNext.href, filtered.href);
    await page(4, [entry('second-invoice', '二期结算.pdf', 'local')], null, 25);
    await wait(`${node('#history-items')}.textContent.includes('二期结算.pdf')`);
    await click('#history-prev');
    assert.equal((await requestUrl(5)).href, filtered.href);
    await page(5, [pdf], 'filtered-next', 25);
    await wait(`${node('#history-items')}.textContent.includes('结算.pdf')`);
    await select('#history-provider', 'retired-plugin', 'change');
    await page(6, []);
    await wait(`${node(status)}.textContent.includes('没有符合条件')`);
    assert.equal(await evaluate(`${node('#history-provider')}.value`), 'retired-plugin');
    assert.equal(await evaluate(`${node('#history-next')}.disabled`), true);
  });

  await t.test('bounded cursor pagination, duplicate click suppression, error retry and previous page', async () => {
    await open();
    const first = new URL(await evaluate('window.requests[0].url'), 'http://localhost');
    assert.equal(first.pathname, '/api/history');
    assert.ok(+first.searchParams.get('limit') > 0 && +first.searchParams.get('limit') <= 100, first.href);
    assert.equal(first.searchParams.has('cursor'), false);
    await page(0, [image], 'cursor /+?', 205);
    await wait(`${node(status)}.textContent.includes('205')`);
    assert.equal(await evaluate(`${node('#history-prev')}.disabled`), true);
    await click('#history-next');
    await click('#history-next');
    assert.equal(await evaluate('window.requests.length'), 2);
    const second = new URL(await evaluate('window.requests[1].url'), 'http://localhost');
    assert.equal(second.searchParams.get('cursor'), 'cursor /+?');
    assert.equal(second.searchParams.get('limit'), first.searchParams.get('limit'));
    await finish(1, { error: '暂时无法读取' }, 503);
    await wait(`${node(status)}.textContent.includes('暂时无法读取')`);
    assert.match(await itemText(), /照片\.png/);
    assert.equal(await evaluate(`${node('#history-prev')}.disabled`), true);
    await click('#history-next');
    assert.equal(await evaluate('window.requests[2].url'), second.pathname + second.search);
    await page(2, [pdf], 'third', 205);
    await wait(`${node('#history-items')}.textContent.includes('结算.pdf')`);
    assert.doesNotMatch(await itemText(), /照片\.png/);
    await click('#history-prev');
    await click('#history-prev');
    await click('#history-next');
    assert.equal(await evaluate('window.requests.length'), 4);
    assert.equal(await evaluate('window.requests[3].url'), first.pathname + first.search);
    await finish(3, { error: '回页失败' }, 503);
    await wait(`${node(status)}.textContent.includes('回页失败')`);
    assert.equal(await evaluate(`${node('#history-prev')}.disabled`), false);
    await click('#history-prev');
    assert.equal((await requestUrl(4)).href, first.href);
    await page(4, [image], 'cursor /+?', 205);
    await wait(`${node('#history-items')}.textContent.includes('照片.png')`);
    assert.equal(await evaluate(`${node('#history-prev')}.disabled`), true);
  });

  await t.test('refresh supersedes a pending page; navigation and logout invalidate old results and 401s', async () => {
    await open();
    await page(0, [image], 'next', 2);
    await wait(`${node('#history-items')}.textContent.includes('照片.png')`);
    await click('#history-next');
    await click('#refresh-history');
    await wait('window.requests.length === 3');
    assert.equal(await evaluate('window.requests[1].signal.aborted'), true);
    await page(2, [pdf], null, 1);
    await wait(`${node('#history-items')}.textContent.includes('结算.pdf')`);
    await finishAndFlush(1, { items: [image], nextCursor: 'obsolete', total: 25 });
    assert.match(await itemText(), /结算\.pdf/);
    assert.equal(await evaluate(`${node('#history-next')}.disabled`), true);
    await click('#refresh-history');
    await click('[data-view="upload"]');
    await wait('window.requests[3]?.signal.aborted');
    await click('[data-view="history"]');
    await wait('window.requests.length === 5');
    await click('#logout');
    await wait(`${node('#workspace')}.hidden`);
    assert.equal(await itemText(), '');
    assert.equal(await evaluate('window.requests[4].signal.aborted'), true);
    await login();
    await click('[data-view="history"]');
    await wait('window.requests.length === 6');
    await page(5, [legacy]);
    await wait(`${node('#history-items')}.textContent.includes('archive.zip')`);
    await finishAndFlush(3, { error: 'expired session' }, 401);
    await finishAndFlush(4, { items: [image], total: 1, nextCursor: null });
    assert.equal(await evaluate(`${node('#workspace')}.hidden`), false);
    assert.match(await itemText(), /archive\.zip/);
    assert.doesNotMatch(await itemText(), /照片\.png/);
    await click('#refresh-history');
    await finish(6, { error: '请重新登录' }, 401);
    await wait(`${node('#workspace')}.hidden`);
    assert.equal(await itemText(), '');
  });

  await t.test('migrated URL image extensions open safely even when the display name differs', async () => {
    await open();
    const migrated = entry('migrated', '旧图片', undefined, {
      url: 'https://files.example/legacy/photo%2EPNG?download=1#preview', hasLocalPreview: true
    });
    const unsafe = entry('unsafe', '危险链接', undefined, { url: 'https://user@files.example/legacy/photo.png' });
    await page(0, [migrated, pdf, unsafe]);
    await wait(`document.querySelectorAll('${cards}').length === 3`);
    const migratedPreview = 'button[aria-label="预览 旧图片"]';
    assert.equal(await evaluate(`Boolean(${node(migratedPreview)})`), true);
    await click(migratedPreview);
    assert.equal(await evaluate(`${node('#history-preview img')}.getAttribute('src')`), '/api/history/preview?id=migrated');
    await key('Escape', 27);
    assert.equal(await evaluate(`${node('[data-id="invoice"] .file-icon')}.textContent`), 'PDF');
    assert.equal(await evaluate(`Boolean(${node('[data-id="unsafe"] img')})`), false);
  });

  await t.test('keyboard image preview, copy preferences and confirmed conditional deletion', async () => {
    for (const [format, expectedImage, expectedFile] of [
      ['URL', image.url, pdf.url],
      ['markdown', `![照片.png](${image.url})`, `[结算.pdf](${pdf.url})`],
      ['HTML', `<img src="${image.url}" alt="image">`, `<a href="${pdf.url}">结算.pdf</a>`]
    ]) {
      await open(format);
      await page(0, [image, pdf, deleted]);
      await wait(`document.querySelectorAll('${cards}').length === 3`);
      await evaluate(`${button('#history-items article:nth-child(1)', '复制链接')}.click()`);
      await evaluate(`${button('#history-items article:nth-child(2)', '复制链接')}.click()`);
      assert.deepEqual(await evaluate('copied'), [expectedImage, expectedFile]);
      assert.match(await evaluate(`${node('#toast')}.textContent`), /链接已复制/);
    }
    const previewButton = 'button[aria-label="预览 照片.png"]';
    await evaluate(`${node(previewButton)}.focus()`);
    await key('Enter', 13);
    await wait(`${node('#history-preview')}.open`);
    assert.equal(await evaluate(`${node('#history-preview img')}.getAttribute('src')`), '/api/history/preview?id=photo');
    await key('Escape', 27);
    await wait(`!${node('#history-preview')}.open`);
    assert.equal(await evaluate(`document.activeElement === ${node(previewButton)}`), true);
    assert.equal(await evaluate("document.querySelectorAll('#history-items article:nth-child(n+2) button[aria-label^=\"预览\"]').length"), 0);
    assert.equal(await evaluate("[...document.querySelectorAll('#history-items button')].filter(item => item.textContent === '删除云端').length"), 1);
    await evaluate(`${button('#history-items', '删除云端')}.click()`);
    assert.equal(await evaluate("document.activeElement.id"), 'history-delete-cancel');
    assert.match(await evaluate(`${node('#history-delete-message')}.textContent`), /链接可能失效/);
    await key('Escape', 27);
    await wait(`!${node('#history-delete')}.open`);
    assert.equal(await evaluate('window.requests.length'), 1);
    await evaluate(`${button('#history-items', '删除云端')}.click()`);
    await click('#history-delete-submit');
    assert.deepEqual(await evaluate('({ url: window.requests[1].url, method: window.requests[1].method, body: JSON.parse(window.requests[1].body) })'),
      { url: '/api/history', method: 'DELETE', body: { id: 'photo' } });
    await finish(1, { error: '远端对象已变化' }, 409);
    await wait(`${node('#history-delete-error')}.textContent.includes('远端对象已变化')`);
    assert.match(await itemText(), /照片\.png/);
    await click('#history-delete-submit');
    await finish(2, { ok: true });
    await wait('window.requests.length === 4');
    await page(3, [{ ...image, deletedAt: '2026-12-14', canDelete: false }, pdf, deleted]);
    await wait(`${node('#history-items article')}.textContent.includes('已删除云端文件')`);
    assert.equal(await evaluate(`${node('#history-delete')}.open`), false);
    assert.equal(await evaluate("[...document.querySelectorAll('#history-items button')].some(item => item.textContent === '删除云端')"), false);
  });

  await t.test('an authenticated reset invalidates a pending delete and its late success', async () => {
    await open();
    await page(0, [image], 'next', 2);
    await wait(`${node('#history-items')}.textContent.includes('照片.png')`);
    await click('#history-next');
    await evaluate(`${button('#history-items', '删除云端')}.click()`);
    await click('#history-delete-submit');
    await wait('window.requests.length === 3');
    await finishAndFlush(1, { error: '请重新登录' }, 401);
    await wait(`${node('#workspace')}.hidden`);
    await finishAndFlush(2, { ok: true });
    assert.equal(await evaluate('window.requests.length'), 3);
    assert.equal(await evaluate(`${node('#workspace')}.hidden`), true);
    assert.doesNotMatch(await evaluate(`${node('#toast')}.textContent`), /已删除云端文件/);
  });

  await t.test('a prior-session delete 401 cannot log out a new session or reset its delete dialog', async () => {
    await open();
    await page(0, [image]);
    await wait(`${node('#history-items')}.textContent.includes('照片.png')`);
    await evaluate(`${button('#history-items', '删除云端')}.click()`);
    await click('#history-delete-submit');
    await click('#logout');
    await wait(`${node('#workspace')}.hidden`);
    await login();
    await click('[data-view="history"]');
    await page(2, [image]);
    await wait(`${node('#history-items')}.textContent.includes('照片.png')`);
    await evaluate(`${button('#history-items', '删除云端')}.click()`);
    await click('#history-delete-submit');
    await finishAndFlush(1, { error: '旧会话过期' }, 401);
    assert.equal(await evaluate(`${node('#workspace')}.hidden`), false);
    assert.equal(await evaluate('window.requests[1].signal.aborted'), true);
    assert.equal(await evaluate('window.requests.length'), 4);
    assert.equal(await evaluate(`${node('#history-delete')}.open`), true);
    assert.equal(await evaluate(`${node('#history-delete-submit')}.disabled`), true);
    await finish(3, { error: '新操作冲突' }, 409);
    await wait(`${node('#history-delete-error')}.textContent.includes('新操作冲突')`);
    assert.equal(await evaluate(`${node('#history-delete-submit')}.disabled`), false);
  });

  await t.test('old cloud polling and task actions cannot affect a newly authenticated workspace', async () => {
    await open();
    const profile = { id: 'local', revision: 'r1', provider: 'local', name: '旧连接', values: {} };
    const folderJob = {
      id: 'folder-job', profileId: profile.id, revision: profile.revision, type: 'item', action: 'createFolder',
      status: 'running', canCancel: true, items: [{ path: '旧任务', status: 'running' }]
    };
    const retryJob = {
      ...folderJob, id: 'retry-job', status: 'failed', canCancel: false, canRetry: true,
      items: [{ path: '重试任务', status: 'failed' }]
    };
    const requestAt = async (index, path, method = 'GET') => {
      await wait(`window.requests.length > ${index}`);
      assert.equal((await requestUrl(index)).pathname, path);
      assert.equal(await evaluate(`requests[${index}].method`), method);
    };
    const openCloud = async (index, connection, jobs) => {
      await click('[data-view="cloud"]');
      await requestAt(index, '/api/cloud/profiles');
      await finish(index, { profiles: [connection] });
      await requestAt(index + 1, '/api/cloud/capabilities');
      await finish(index + 1, { profileId: connection.id, revision: connection.revision,
        capabilities: { list: true, createFolder: true } });
      await requestAt(index + 2, '/api/cloud/jobs');
      await requestAt(index + 3, '/api/cloud/list');
      await finish(index + 2, { jobs });
      await finish(index + 3, { profileId: connection.id, revision: connection.revision, items: [] });
      await wait(`!${node('#cloud-new-folder')}.disabled`);
    };
    const jobAction = action => evaluate(`${node(`#cloud-jobs [data-action="${action}"]`)}.click()`);
    await page(0, [image]);
    await openCloud(1, profile, [retryJob]);
    await click('#cloud-new-folder');
    await evaluate(`${node('#cloud-operation-target')}.value = '旧任务'`);
    await click('#cloud-operation-submit');
    await requestAt(5, '/api/cloud/item', 'POST');
    await finish(5, folderJob, 202);
    await requestAt(6, '/api/cloud/jobs');
    assert.equal((await requestUrl(6)).searchParams.get('id'), folderJob.id);
    await jobAction('cancel');
    await jobAction('retry');
    await requestAt(7, '/api/cloud/jobs', 'POST');
    await requestAt(8, '/api/cloud/jobs', 'POST');
    assert.equal(await evaluate('requests.slice(6, 9).every(request => !request.signal)'), true);
    await click('#cloud-jobs-refresh');
    await requestAt(9, '/api/cloud/jobs');
    await finish(9, { error: '当前会话过期' }, 401);
    await wait(`${node('#workspace')}.hidden`);
    await login();

    const fresh = { ...profile, name: '新连接', revision: 'r2' };
    const freshRetry = { ...retryJob, revision: fresh.revision };
    const freshRunning = { ...folderJob, revision: fresh.revision, items: [{ path: '新任务', status: 'running' }] };
    await openCloud(10, fresh, [freshRetry, freshRunning]);
    await click('#cloud-new-folder');
    await finishAndFlush(8, { ...retryJob, status: 'succeeded', items: [{ path: '迟到成功', status: 'succeeded' }] });
    await finishAndFlush(7, { error: '旧会话取消过期', serviceReady: false }, 401);
    await finishAndFlush(6, { error: '旧会话轮询过期', serviceReady: false }, 401);
    assert.equal(await evaluate(`${node('#workspace')}.hidden`), false);
    assert.equal(await evaluate(`${node('#cloud-view')}.hidden`), false);
    assert.equal(await evaluate(`${node('#cloud-operation-dialog')}.open`), true);
    assert.match(await evaluate(`${node('#cloud-connection')}.selectedOptions[0].textContent`), /新连接/);
    assert.match(await evaluate(`${node('#cloud-jobs')}.textContent`), /新任务/);
    assert.doesNotMatch(await evaluate(`${node('#cloud-jobs')}.textContent`), /旧任务|迟到成功/);
    assert.equal(await evaluate(`${node('#service-status')}.textContent`), '服务已连接');
    assert.doesNotMatch(await evaluate(`${node('#toast')}.textContent`), /旧会话|任务已完成|已重新提交/);
    await click('#cloud-operation-cancel');

    await jobAction('cancel');
    await requestAt(14, '/api/cloud/jobs', 'POST');
    assert.deepEqual(await evaluate('JSON.parse(requests[14].body)'), { id: folderJob.id, action: 'cancel' });
    await finish(14, { ...freshRunning, status: 'cancelled', canCancel: false });
    await wait(`${node('#cloud-jobs')}.textContent.includes('已取消')`);
    await jobAction('retry');
    await requestAt(15, '/api/cloud/jobs', 'POST');
    assert.deepEqual(await evaluate('JSON.parse(requests[15].body)'), { id: retryJob.id, action: 'retry' });
    await finish(15, { ...freshRetry, status: 'succeeded', canRetry: false,
      items: [{ path: '重试成功', status: 'succeeded' }] });
    await wait(`${node('#cloud-jobs')}.textContent.includes('重试成功')`);
  });
});
