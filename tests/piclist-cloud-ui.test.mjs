import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const panel = new URL('../piclist/app/panel/', import.meta.url);
const local = { id: 'local-id', provider: 'local', name: '本地', revision: 'revision-old', values: { baseDir: '/files' }, publicUrl: '' };
const git = {
  id: 'git-id', provider: 'github', name: '仓库', revision: 'git-revision',
  values: { repo: 'owner/repo', branch: 'main', token: { hasSecret: true } }, publicUrl: 'https://files.example'
};
const sftp = {
  id: 'sftp-id', provider: 'sftpplist', name: 'SFTP', revision: 'sftp-revision',
  values: {
    host: 'sftp.example', port: 22, username: 'user', password: { hasSecret: true },
    baseDir: '/', webPath: '', hostFingerprint: ''
  }, publicUrl: ''
};
const photo = {
  id: 'opaque +/&', path: '照片 [1].png', name: '照片 [1].png', kind: 'file', size: 20, modifiedAt: null,
  url: 'https://files.example/photo.png', preview: 'stream'
};
const folder = { id: 'folder-id', path: '资料 A', name: '资料 A', kind: 'folder', preview: 'none' };
const full = { list: true, upload: true, createFolder: true, folders: true, download: true, preview: true, rename: true, move: true, delete: true, recursiveDelete: true };

async function until(check, message) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = await check();
    if (result) return result;
    await delay(20);
  }
  assert.fail(message);
}

function installFixture() {
  window.calls = [];
  window.copied = [];
  window.toasts = [];
  window.confirmResult = false;
  window.confirm = () => window.confirmResult;
  window.start = () => {
    window.cloud?.reset();
    window.calls.length = 0;
    window.copied.length = 0;
    window.toasts.length = 0;
    window.cloud = window.PicListCloud.create({
      api(url, options = {}) {
        return new Promise((resolve, reject) => {
          window.calls.push({ url, options, resolve, reject });
        });
      },
      copy: text => window.copied.push(text),
      toast: (...args) => window.toasts.push(args)
    });
    window.cloud.open();
  };
  window.reply = (index, value, status) => {
    const request = window.calls[index];
    if (status) request.reject(Object.assign(new Error(value.error), { status }));
    else request.resolve(value);
  };
}

async function browserFixture(t) {
  const code = await readFile(new URL('cloud.js', panel), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const css = await readFile(new URL('style.css', panel), 'utf8');
  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    if (path === '/cloud.js') return response.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' }).end(code);
    if (path === '/style.css') return response.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' }).end(css);
    if (path === '/fixture.js') return response.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' }).end(`(${installFixture})();`);
    if (path === '/api/cloud/preview') return response.writeHead(200, { 'Content-Type': 'image/png' }).end(
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR2sAAAAASUVORK5CYII=', 'base64')
    );
    if (path !== '/') return response.writeHead(204).end();
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html>
      <html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <link rel="stylesheet" href="/style.css"><main><section class="view" id="cloud-view"></section></main>
      <script src="/cloud.js"></script><script src="/fixture.js"></script></html>`);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const profile = await mkdtemp(join(tmpdir(), 'piclist-cloud-ui-'));
  const chrome = process.env.PICLIST_TEST_CHROME ||
    (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : 'chromium');
  const browser = spawn(chrome, ['--headless', '--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'],
    { stdio: 'ignore', windowsHide: true });
  const browserClosed = once(browser, 'close');
  t.after(async () => {
    browser.kill();
    await browserClosed.catch(() => {});
    await rm(profile, { recursive: true, force: true, maxRetries: 4 });
  });
  const port = await Promise.race([
    until(async () => (await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0], 'Chromium did not start'),
    browserClosed.then(() => assert.fail('Chromium exited before starting'))
  ]);
  const [tab] = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const socket = new WebSocket(tab.webSocketDebuggerUrl);
  await once(socket, 'open');
  t.after(() => socket.close());
  const commands = new Map();
  let sequence = 0;
  socket.addEventListener('message', ({ data }) => {
    const { id, result, error } = JSON.parse(data);
    const command = commands.get(id);
    commands.delete(id);
    if (error) command?.reject(new Error(error.message));
    else command?.resolve(result);
  });
  function send(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      commands.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async function evaluate(expression) {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    assert.ok(!exceptionDetails, exceptionDetails?.exception?.description || exceptionDetails?.text);
    return result.value;
  }
  const origin = `http://127.0.0.1:${server.address().port}`;
  await send('Page.navigate', { url: origin });
  await until(() => evaluate('Boolean(window.start)'), 'Browser fixture did not load');
  return { evaluate, send, origin };
}

const node = selector => `document.querySelector(${JSON.stringify(selector)})`;
const literal = value => JSON.stringify(value);
const fileAction = action => `.history-card [data-action="${action}"]`;

test('panel integration keeps the cloud gallery as a separate wired view', async () => {
  const [html, script, css] = await Promise.all([
    readFile(new URL('index.html', panel), 'utf8'),
    readFile(new URL('app.js', panel), 'utf8'),
    readFile(new URL('style.css', panel), 'utf8')
  ]);
  assert.match(html, /button data-view="cloud"/);
  assert.match(html, /id="cloud-view" class="view" hidden/);
  assert.ok(html.indexOf('src="/cloud.js"') >= 0, 'cloud.js must be loaded');
  assert.ok(html.indexOf('src="/cloud.js"') < html.indexOf('src="/app.js"'), 'cloud.js must load before app.js');
  assert.match(script, /cloud=window\.PicListCloud\?\.create\(\{api,copy,toast\}\)/);
  assert.match(script, /cloud\?\.isDirty\(\)/);
  assert.match(script, /if\(activeView==='cloud'\)cloud\.reset\(\)/);
  assert.match(script, /if\(name==='cloud'\)cloud\.open\(\)/);
  assert.match(script, /history:'上传记录',cloud:'云端相册'/);
  assert.match(css, /#cloud-view \.cloud-connection-toolbar/);
});

test('panel server serves the cloud controller as a static asset', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'piclist-cloud-route-'));
  const { createPanelServer } = await import('../piclist/app/panel/server.mjs');
  const server = createPanelServer({ key: 'CloudRouteKey123456', dataDir: dir, backendPort: 1, adapter: {} });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const page = await fetch(base + '/');
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.ok(html.indexOf('src="/cloud.js"') >= 0);
  const response = await fetch(base + '/cloud.js');
  const code = await response.text();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /javascript/);
  assert.match(code, /window\.PicListCloud/);
});

test('cloud gallery DOM', async t => {
  const { evaluate, send, origin } = await browserFixture(t);
  assert.equal(await evaluate('typeof window.PicListCloud?.create'), 'function', 'cloud controller is loaded');
  const wait = expr => until(() => evaluate(expr), expr);
  const click = selector => evaluate(`${node(selector)}.click()`);
  const text = selector => evaluate(`${node(selector)}.textContent`);
  const input = (selector, value, event = 'input') =>
    evaluate(`{ const control = ${node(selector)}; control.value = ${literal(value)}; control.dispatchEvent(new Event(${literal(event)}, { bubbles: true })); }`);
  const key = async (key, code) => {
    await send('Input.dispatchKeyEvent', {
      type: 'keyDown', key, windowsVirtualKeyCode: code,
      ...(key === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {})
    });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode: code });
  };
  const find = (path, start = 0) => until(() => evaluate(`calls.findIndex((call, index) => index >= ${start} && new URL(call.url, location.href).pathname === ${literal(path)})`)
    .then(index => index < 0 ? null : { index }), `Expected ${path}`).then(result => result.index);
  const reply = (index, value, status = null) => evaluate(`reply(${index}, ${literal(value)}, ${literal(status)})`);
  const url = async index => new URL(await evaluate(`calls[${index}].url`), origin);
  const json = index => evaluate(`JSON.parse(calls[${index}].options.body)`);
  const list = (index, profile, items, nextCursor = null) => reply(index, { profileId: profile.id, revision: profile.revision, items, nextCursor });
  const dispatchUpload = name => evaluate(`{
    const field = ${node('#cloud-upload-input')};
    const data = new DataTransfer();
    data.items.add(new File(['x'], ${literal(name)}));
    field.files = data.files;
    field.dispatchEvent(new Event('change', { bubbles: true }));
  }`);
  async function open(profiles, capabilities = full, items = [], nextCursor = null) {
    await evaluate('start()');
    await reply(await find('/api/cloud/profiles'), { profiles });
    if (!profiles.length) return wait(`!${node('#cloud-empty')}.hidden`);
    const first = profiles[0];
    await reply(await find('/api/cloud/capabilities'), { profileId: first.id, revision: first.revision, capabilities });
    await reply(await find('/api/cloud/jobs'), { jobs: [] });
    if (!capabilities.list) return;
    await list(await find('/api/cloud/list'), first, items, nextCursor);
    await wait(`${node('#cloud-status')}.textContent.includes('项') || ${node('#cloud-status')}.textContent.includes('为空')`);
  }

  await t.test('creates a connection and renders the five provider forms', async () => {
    await open([]);
    assert.match(await text('#cloud-empty'), /新建|导入/);
    await click('#cloud-new');
    for (const [provider, field] of [
      ['aws-s3-plist', 'accessKeyID'], ['github', 'token'], ['webdavplist', 'authType'],
      ['sftpplist', 'privateKey'], ['local', 'baseDir']
    ]) {
      await input('#cloud-provider', provider, 'change');
      assert.ok(await evaluate(`Boolean(${node(`#cloud-fields [name="${field}"]`)})`));
      if (provider === 'sftpplist') {
        assert.ok(await evaluate(`Boolean(${node('#cloud-fields [name="hostFingerprint"]')})`));
        assert.match(await text('#cloud-fields'), /SHA256:.*Base64/);
      }
    }
    await input('#cloud-name', local.name);
    await input('#cloud-fields [name="baseDir"]', '/files');
    await click('#cloud-profile-save');
    const request = await find('/api/cloud/profiles', 1);
    assert.deepEqual(await json(request), { provider: 'local', name: '本地', publicUrl: '', values: { baseDir: '/files', webPath: '' } });
    await reply(request, local);
    await wait(`!${node('#cloud-profile-dialog')}.open`);
    assert.equal(await evaluate(`${node('#cloud-connection')}.value`), local.id);

    await click('#cloud-edit');
    assert.equal(await evaluate(`${node('#cloud-profile-dialog')}.open`), true);
    assert.equal(await evaluate(`${node('#cloud-profile-save')}.disabled`), false, 'reopened save button must be enabled');
    await input('#cloud-name', '本地改名');
    const editStart = await evaluate('calls.length');
    await click('#cloud-profile-save');
    const edited = await find('/api/cloud/profiles', editStart);
    assert.equal(await evaluate(`calls[${edited}].options.method`), 'PUT');
    assert.equal((await json(edited)).id, local.id);
    await reply(edited, { ...local, revision: 'revision-new', name: '本地改名' });
    await wait(`!${node('#cloud-profile-dialog')}.open`);
    assert.match(await text('#cloud-connection'), /本地改名/);
  });

  await t.test('renders display-only files and folders without links or actions', async () => {
    const readonlyFile = {
      ...photo, id: 'readonly-file', name: '仅展示.png', path: '仅展示.png',
      url: 'https://files.example/readonly.png', preview: 'none', displayOnly: true
    };
    const readonlyFolder = {
      ...folder, id: 'readonly-folder', name: '仅展示目录', path: '仅展示目录', displayOnly: true
    };
    await open([local], full, [readonlyFile, readonlyFolder]);
    for (const id of ['readonly-file', 'readonly-folder']) {
      const card = `[data-id="${id}"]`;
      assert.equal(await evaluate(`Boolean(${node(`${card} [data-action]`)})`), false);
      assert.equal(await evaluate(`Boolean(${node(`${card} a`)})`), false);
      assert.match(await text(card), /仅展示/);
    }
  });

  await t.test('uses kind-specific folder capabilities and sends recursive deletes explicitly', async () => {
    const restrictedFolder = { ...folder, capabilities: { rename: false, move: false, delete: false } };
    await open([local], { ...full, renameFolder: false, moveFolder: false, deleteFolder: false }, [restrictedFolder, photo]);
    const folderCard = `[data-id="${folder.id}"]`;
    for (const action of ['rename', 'move', 'remove']) {
      assert.equal(await evaluate(`Boolean(${node(`${folderCard} [data-action="${action}"]`)})`), false);
    }
    assert.equal(await evaluate(`Boolean(${node(`[data-id="${photo.id}"] [data-action="rename"]`)})`), true);
    await click(`[data-id="${photo.id}"] [data-action="remove"]`);
    assert.equal(await text('#cloud-operation-title'), '删除文件');
    await key('Escape', 27);
    await wait(`!${node('#cloud-operation-dialog')}.open`);

    await open([local], full, [folder]);
    await click(fileAction('remove'));
    await click('#cloud-operation-recursive');
    await click('#cloud-operation-submit');
    const operation = await find('/api/cloud/item');
    const payload = await json(operation);
    assert.equal(payload.action, 'remove');
    assert.equal(payload.revision, local.revision);
    assert.equal(payload.item.id, folder.id);
    assert.equal(payload.recursive, true);
  });

  await t.test('keeps masked secrets off payloads and preserves drafts on 409 or cancelled navigation', async () => {
    await open([git, local]);
    await click('#cloud-edit');
    const token = '#cloud-fields [name="token"]';
    assert.equal(await evaluate(`${node(token)}.value`), '');
    assert.equal(await evaluate(`${node(token)}.type`), 'password');
    assert.match(await text('#cloud-fields'), /已保存/);
    await input('#cloud-name', '未保存的编辑');
    assert.equal(await evaluate('cloud.isDirty()'), true);
    assert.equal(await evaluate('cloud.close()'), false);
    await evaluate(`{ const connection = ${node('#cloud-connection')}; connection.value = ${literal(local.id)}; connection.dispatchEvent(new Event('change')); }`);
    assert.equal(await evaluate(`${node('#cloud-connection')}.value`), git.id);
    await click('#cloud-profile-save');
    const index = await find('/api/cloud/profiles', 1);
    assert.equal((await json(index)).revision, git.revision);
    assert.equal(Object.hasOwn((await json(index)).values, 'token'), false);
    await reply(index, { error: '管理配置已变化，请重新加载' }, 409);
    await wait(`${node('#cloud-profile-error')}.textContent.includes('已变化')`);
    assert.equal(await evaluate(`${node('#cloud-profile-save')}.disabled`), false, 'failed save must restore the save button');
    assert.equal(await evaluate(`${node('#cloud-name')}.value`), '未保存的编辑');
    await click('#cloud-profile-reload');
    const reload = await find('/api/cloud/profiles', index + 1);
    await reply(reload, { profiles: [{ ...git, revision: 'new-revision' }, local] });
    await wait(`${node('#cloud-profile-error')}.textContent.includes('已载入')`);
    assert.equal(await evaluate(`${node('#cloud-profile-save')}.disabled`), false, 'reload must restore the save button');
    assert.equal(await evaluate(`${node('#cloud-name')}.value`), '未保存的编辑');
    await click('#cloud-profile-save');
    const updated = await find('/api/cloud/profiles', reload + 1);
    assert.equal((await json(updated)).revision, 'new-revision');
    await reply(updated, { ...git, revision: 'another-revision', name: '未保存的编辑' });
    await wait(`!${node('#cloud-profile-dialog')}.open`);
  });

  await t.test('duplicates, imports by upload profile identity, tests and deletes management connections', async () => {
    await open([git]);
    await click('#cloud-duplicate');
    await input('#cloud-operation-target', 'GitHub 副本');
    await click('#cloud-operation-submit');
    const duplicate = await find('/api/cloud/profiles', 1);
    assert.deepEqual(await json(duplicate), { action: 'duplicate', id: git.id, revision: git.revision, name: 'GitHub 副本' });
    await reply(duplicate, { ...git, id: 'copy-id', name: 'GitHub 副本' });
    await wait(`!${node('#cloud-operation-dialog')}.open`);
    await click('#cloud-import');
    await reply(await find('/api/state'), { providers: [{ id: 'local', profiles: [{ _id: 'upload-id', _configName: '默认上传', password: 'ignored' }] }] });
    await wait(`${node('#cloud-import-profile')}.options.length === 1`);
    await input('#cloud-import-name', '导入的配置');
    await click('#cloud-import-submit');
    const imported = await find('/api/cloud/import');
    assert.deepEqual(await json(imported), { provider: 'local', profileId: 'upload-id', name: '导入的配置' });
    await reply(imported, local);
    await wait(`!${node('#cloud-import-dialog')}.open && ${node('#cloud-profile-dialog')}.open`);
    assert.match(await text('#cloud-profile-note'), /核对/);
    await click('#cloud-profile-cancel');
    await click('#cloud-test');
    const tested = await find('/api/cloud/test');
    assert.deepEqual(await json(tested), { id: local.id, revision: local.revision });
    await reply(tested, { ok: true, profileId: local.id, revision: local.revision, latencyMs: 12, capabilities: full });
    await wait(`${node('#cloud-connection-status')}.textContent.includes('12')`);
    await click('#cloud-delete-profile');
    assert.equal(await evaluate('document.activeElement.id'), 'cloud-operation-cancel');
    await click('#cloud-operation-submit');
    const removed = await find('/api/cloud/profiles', duplicate + 1);
    assert.equal(await evaluate(`calls[${removed}].options.method`), 'DELETE');
    assert.deepEqual(await json(removed), { id: local.id, revision: local.revision });
    await reply(removed, { ok: true });
    await wait(`!${node('#cloud-operation-dialog')}.open`);
  });

  await t.test('blocks SFTP connection tests until a valid SHA256 host fingerprint is saved', async () => {
    await open([sftp]);
    assert.equal(await evaluate(`${node('#cloud-test')}.disabled`), true);
    assert.match(await text('#cloud-connection-status'), /主机密钥指纹/);
    await click('#cloud-edit');
    await input('#cloud-fields [name="hostFingerprint"]', 'SHA256:invalid');
    await click('#cloud-profile-save');
    await wait(`${node('#cloud-profile-error')}.textContent.includes('格式不正确')`);
    await input('#cloud-fields [name="hostFingerprint"]', `SHA256:${'A'.repeat(42)}B`);
    await click('#cloud-profile-save');
    await wait(`${node('#cloud-profile-error')}.textContent.includes('格式不正确')`);
    assert.equal(await evaluate("calls.filter(call => new URL(call.url, location.href).pathname === '/api/cloud/profiles').length"), 1);
    const fingerprint = `SHA256:${'A'.repeat(43)}`;
    await input('#cloud-fields [name="hostFingerprint"]', fingerprint);
    await click('#cloud-profile-save');
    const saved = await find('/api/cloud/profiles', 1);
    assert.equal((await json(saved)).values.hostFingerprint, fingerprint);
    assert.equal(Object.hasOwn((await json(saved)).values, 'password'), false);
    await reply(saved, { ...sftp, revision: 'sftp-revision-new', values: { ...sftp.values, hostFingerprint: fingerprint } });
    await wait(`!${node('#cloud-profile-dialog')}.open`);
    assert.equal(await evaluate(`${node('#cloud-test')}.disabled`), false);
  });

  await t.test('rejects stale capability, listing and connection-test responses on switches and reset', async () => {
    await open([local, git], full, [folder]);
    await click('#cloud-test');
    const tested = await find('/api/cloud/test');
    await click('#cloud-refresh');
    const stale = await find('/api/cloud/list', tested + 1);
    await input('#cloud-connection', git.id, 'change');
    assert.equal(await evaluate(`calls[${tested}].options.signal.aborted && calls[${stale}].options.signal.aborted`), true);
    const capabilities = await find('/api/cloud/capabilities', stale + 1);
    await reply(capabilities, { profileId: git.id, revision: git.revision, capabilities: full });
    const fresh = await find('/api/cloud/list', capabilities + 1);
    await list(fresh, git, [photo]);
    await wait(`${node('#cloud-items')}.textContent.includes('照片')`);
    await list(stale, local, [folder]);
    await reply(tested, { ok: true, profileId: local.id, revision: local.revision, latencyMs: 99 });
    assert.doesNotMatch(await text('#cloud-items'), /资料 A/);
    assert.doesNotMatch(await text('#cloud-connection-status'), /99/);
    await click('#cloud-refresh');
    const pending = await find('/api/cloud/list', fresh + 1);
    await evaluate('cloud.reset()');
    await list(pending, git, [photo]);
    assert.equal(await evaluate(`calls[${pending}].options.signal.aborted`), true);
    assert.equal(await text('#cloud-items'), '');
  });

  await t.test('ignores a connection-test result after the profile revision changes', async () => {
    await open([local], full, [photo]);
    await click('#cloud-test');
    const tested = await find('/api/cloud/test');
    assert.deepEqual(await json(tested), { id: local.id, revision: local.revision });
    const revisionChanged = { error: '管理配置或文件身份已变化，请刷新列表' };
    await evaluate(`reply(${tested}, ${literal(revisionChanged)}, 409)`);
    await wait(`${node('#cloud-connection-status')}.textContent.includes('管理配置或文件身份已变化')`);
    assert.doesNotMatch(await text('#cloud-connection-status'), /123/);
  });

  await t.test('does not apply a running job response that arrives after reset', async () => {
    await open([local], full, [folder]);
    await click('#cloud-new-folder');
    await input('#cloud-operation-target', '迟到目录');
    await click('#cloud-operation-submit');
    const operation = await find('/api/cloud/item');
    await reply(operation, {
      id: 'late-job', type: 'item', profileId: local.id, action: 'createFolder', status: 'running'
    });
    const poll = await find('/api/cloud/jobs', operation + 1);
    const toasts = await evaluate('toasts.length');
    await evaluate('cloud.reset()');
    await reply(poll, {
      id: 'late-job', type: 'item', profileId: local.id, action: 'createFolder', status: 'succeeded',
      counts: { total: 1, succeeded: 1, failed: 0 }
    });
    await delay(150);
    assert.equal(await evaluate('toasts.length'), toasts);
    assert.equal(await evaluate(`Boolean(${node('[data-job="late-job"]')})`), false);
  });

  await t.test('does not apply a running job response that arrives after switching connections', async () => {
    await open([local, git], full, [folder]);
    await click('#cloud-new-folder');
    await input('#cloud-operation-target', '切换目录');
    await click('#cloud-operation-submit');
    const operation = await find('/api/cloud/item');
    await reply(operation, {
      id: 'switch-job', type: 'item', profileId: local.id, action: 'createFolder', status: 'running'
    });
    const poll = await find('/api/cloud/jobs', operation + 1);
    const toasts = await evaluate('toasts.length');
    await input('#cloud-connection', git.id, 'change');
    await reply(poll, {
      id: 'switch-job', type: 'item', profileId: local.id, action: 'createFolder', status: 'succeeded',
      counts: { total: 1, succeeded: 1, failed: 0 }
    });
    await delay(150);
    assert.equal(await evaluate('toasts.length'), toasts);
    assert.match(await text('[data-job="switch-job"]'), /传输中/);
    assert.doesNotMatch(await text('[data-job="switch-job"]'), /已完成/);
  });

  await t.test('navigates, pages, scans every cursor and cancels without showing stale matches', async () => {
    await open([local], full, [folder, photo], 'page /2+');
    const first = await find('/api/cloud/list');
    await click('#cloud-next');
    const next = await find('/api/cloud/list', first + 1);
    assert.equal((await url(next)).searchParams.get('cursor'), 'page /2+');
    await list(next, local, [photo]);
    await wait(`${node('#cloud-prev')}.disabled === false`);
    await click('#cloud-prev');
    const previous = await find('/api/cloud/list', next + 1);
    assert.equal((await url(previous)).searchParams.has('cursor'), false);
    await list(previous, local, [folder, photo], 'page /2+');
    await wait(`Boolean(${node(fileAction('open'))})`);
    await click(fileAction('open'));
    const child = await find('/api/cloud/list', previous + 1);
    assert.equal((await url(child)).searchParams.get('prefix'), folder.path);
    await list(child, local, []);
    await wait(`${node('#cloud-status')}.textContent.includes('为空')`);
    assert.match(await text('#cloud-breadcrumbs'), /根目录.*资料 A/);
    await click('#cloud-breadcrumbs button');
    const root = await find('/api/cloud/list', child + 1);
    await list(root, local, [folder, photo], 'page /2+');
    await input('#cloud-search', '晚到');
    await click('#cloud-search-submit');
    const scan = await find('/api/cloud/list', root + 1);
    await list(scan, local, [photo], 'page /2+');
    const more = await find('/api/cloud/list', scan + 1);
    assert.match(await text('#cloud-status'), /扫描.*1 页/);
    assert.equal((await url(more)).searchParams.get('cursor'), 'page /2+');
    await click('#cloud-search-cancel');
    assert.equal(await evaluate(`calls[${more}].options.signal.aborted`), true);
    const match = { ...photo, name: '晚到.png', path: '晚到.png' };
    await list(more, local, [match]);
    assert.doesNotMatch(await text('#cloud-items'), /晚到/);
    await click('#cloud-search-submit');
    const restart = await find('/api/cloud/list', more + 1);
    await list(restart, local, [photo], 'new-cursor');
    const finalPage = await find('/api/cloud/list', restart + 1);
    await list(finalPage, local, [match]);
    await wait(`${node('#cloud-items')}.textContent.includes('晚到.png')`);
    assert.doesNotMatch(await text('#cloud-items'), /照片/);
  });

  await t.test('stops in-flight all-page searches on navigation and connection switches', async () => {
    await open([local, git], full, [folder]);
    const childStart = await evaluate('calls.length');
    await click(fileAction('open'));
    const child = await find('/api/cloud/list', childStart);
    await list(child, local, [photo]);
    await wait(`${node('#cloud-breadcrumbs')}.textContent.includes('资料 A')`);

    const searchStart = await evaluate('calls.length');
    await input('#cloud-search', '迟到');
    await click('#cloud-search-submit');
    const searchFirst = await find('/api/cloud/list', searchStart);
    await list(searchFirst, local, [photo], 'search-page-2');
    const searchSecond = await find('/api/cloud/list', searchFirst + 1);
    assert.equal((await url(searchSecond)).searchParams.get('cursor'), 'search-page-2');

    const rootStart = await evaluate('calls.length');
    await click('#cloud-breadcrumbs button');
    assert.equal(await evaluate(`calls[${searchSecond}].options.signal.aborted`), true);
    const root = await find('/api/cloud/list', rootStart);
    assert.equal((await url(root)).searchParams.get('prefix'), '');
    await list(root, local, [folder]);
    await wait(`${node('#cloud-status')}.textContent.includes('共 1 项')`);
    await list(searchSecond, local, [{ ...photo, id: 'late-search', name: '迟到搜索.png', path: '迟到搜索.png' }]);
    await delay(100);
    assert.doesNotMatch(await text('#cloud-items'), /迟到搜索/);
    assert.doesNotMatch(await text('#cloud-status'), /搜索「迟到」/);

    const leakStart = await evaluate('calls.length');
    await input('#cloud-search', '泄漏');
    await click('#cloud-search-submit');
    const leakFirst = await find('/api/cloud/list', leakStart);
    await list(leakFirst, local, [], 'leak-page-2');
    const leakSecond = await find('/api/cloud/list', leakFirst + 1);
    const switchStart = await evaluate('calls.length');
    await input('#cloud-connection', git.id, 'change');
    const capabilities = await find('/api/cloud/capabilities', switchStart);
    assert.equal(await evaluate(`calls[${leakSecond}].options.signal.aborted`), true);
    await reply(capabilities, { profileId: git.id, revision: git.revision, capabilities: full });
    const jobs = await find('/api/cloud/jobs', capabilities + 1);
    await reply(jobs, { jobs: [] });
    const gitList = await find('/api/cloud/list', capabilities + 1);
    await list(gitList, git, [photo]);
    await wait(`${node('#cloud-items')}.textContent.includes('照片')`);
    await list(leakSecond, local, [{ ...photo, id: 'leak-result', name: '泄漏结果.png', path: '泄漏结果.png' }]);
    await delay(100);
    assert.doesNotMatch(await text('#cloud-items'), /泄漏结果/);
    assert.equal(await evaluate(`${node('#cloud-connection')}.value`), git.id);
  });

  await t.test('renders public job items and retries downloads with the download endpoint', async () => {
    await open([local], full, []);
    const firstJobs = await find('/api/cloud/jobs');
    await click('#cloud-jobs-refresh');
    const refresh = await find('/api/cloud/jobs', firstJobs + 1);
    await reply(refresh, { jobs: [
      {
        id: 'download-job', type: 'download', profileId: local.id, revision: local.revision, action: 'download',
        status: 'failed', canRetry: true, counts: { total: 1, succeeded: 0, failed: 1 },
        items: [{ path: '相册/下载失败.png', status: 'failed', error: { status: 499, message: '下载已中断' } }]
      },
      {
        id: 'partial-job', type: 'upload', profileId: local.id, revision: local.revision, action: 'upload',
        status: 'partial', canRetry: false, requiresFileSelection: false, counts: { total: 4, succeeded: 2, failed: 2 },
        items: [
          { path: '批次/a.png', status: 'succeeded' },
          { path: '批次/b.png', status: 'failed', error: { status: 403, message: '远端拒绝写权限' } },
          { path: '批次/c.png', status: 'succeeded' },
          { path: '批次/d.png', status: 'failed', error: { status: 409, message: '目标已存在' } }
        ]
      },
      {
        id: 'item-job', type: 'item', profileId: local.id, revision: local.revision, action: 'rename',
        status: 'failed', canRetry: true, counts: { total: 1, succeeded: 0, failed: 1 },
        items: [{ path: '资料 A/旧.png', status: 'failed', error: { status: 502, message: '重命名未完成' } }]
      }
    ] });
    await wait(`${node('#cloud-jobs')}.textContent.includes('部分完成')`);

    const downloadText = await text('[data-job="download-job"]');
    assert.match(downloadText, /下载失败\.png/);
    assert.match(downloadText, /下载已中断/);
    assert.doesNotMatch(downloadText, /download-job/);
    const partialText = await text('[data-job="partial-job"]');
    assert.match(partialText, /a\.png 等 4 项/);
    assert.match(partialText, /b\.png：远端拒绝写权限/);
    assert.match(partialText, /d\.png：目标已存在/);
    assert.doesNotMatch(partialText, /\[object Object\]|partial-job/);
    const itemText = await text('[data-job="item-job"]');
    assert.match(itemText, /旧\.png/);
    assert.match(itemText, /重命名未完成/);

    const retrySelector = '[data-job="download-job"] [data-action="retry"]';
    assert.equal(await evaluate(`${node(retrySelector)}.tagName`), 'A');
    const retryUrl = new URL(await evaluate(`${node(retrySelector)}.href`), origin);
    assert.equal(retryUrl.pathname, '/api/cloud/download');
    assert.equal(retryUrl.searchParams.get('retryJobId'), 'download-job');
    const before = await evaluate('calls.length');
    await evaluate(`{ const link = ${node(retrySelector)}; link.addEventListener('click', event => event.preventDefault()); link.click(); }`);
    await delay(50);
    assert.equal(await evaluate('calls.length'), before);

    await click('[data-job="item-job"] [data-action="retry"]');
    const itemRetry = await find('/api/cloud/jobs', refresh + 1);
    assert.deepEqual(await json(itemRetry), { id: 'item-job', action: 'retry' });
    await reply(itemRetry, {
      id: 'item-job', type: 'item', profileId: local.id, action: 'rename', status: 'running',
      counts: { total: 1, succeeded: 0, failed: 0 }, items: [{ path: '资料 A/旧.png', status: 'running' }]
    });
    await wait(`${node('[data-job="item-job"]')}.textContent.includes('传输中')`);
  });

  await t.test('ignores a late profile save after switching connections', async () => {
    await open([git, local], full, [photo]);
    await click('#cloud-edit');
    await input('#cloud-name', '迟到保存');
    const saveStart = await evaluate('calls.length');
    await click('#cloud-profile-save');
    const save = await find('/api/cloud/profiles', saveStart);
    assert.equal(await evaluate(`calls[${save}].options.method`), 'PUT');
    await evaluate('window.confirmResult = true');
    const switchStart = await evaluate('calls.length');
    await input('#cloud-connection', local.id, 'change');
    assert.equal(await evaluate(`calls[${save}].options.signal?.aborted === true`), true);
    assert.equal(await evaluate(`${node('#cloud-profile-dialog')}.open`), false);
    const capabilities = await find('/api/cloud/capabilities', switchStart);
    await reply(capabilities, { profileId: local.id, revision: local.revision, capabilities: full });
    const jobs = await find('/api/cloud/jobs', capabilities + 1);
    await reply(jobs, { jobs: [] });
    const localList = await find('/api/cloud/list', capabilities + 1);
    await list(localList, local, [photo]);
    await wait(`${node('#cloud-items')}.textContent.includes('照片')`);
    const laterStart = await evaluate('calls.length');
    await reply(save, { ...git, revision: 'late-save', name: '迟到保存' });
    await delay(120);
    assert.equal(await evaluate(`${node('#cloud-connection')}.value`), local.id);
    assert.equal(await evaluate(`${node('#cloud-profile-dialog')}.open`), false);
    assert.equal(await evaluate(`calls.slice(${laterStart}).filter(call => new URL(call.url, location.href).pathname === '/api/cloud/capabilities').length`), 0);
  });

  await t.test('ignores a late reload that belongs to a closed profile dialog', async () => {
    await open([git, local], full, [photo]);
    await click('#cloud-edit');
    const reloadStart = await evaluate('calls.length');
    await click('#cloud-profile-reload');
    const reload = await find('/api/cloud/profiles', reloadStart);
    await click('#cloud-profile-cancel');
    assert.equal(await evaluate(`calls[${reload}].options.signal?.aborted === true`), true);
    const switchStart = await evaluate('calls.length');
    await input('#cloud-connection', local.id, 'change');
    const capabilities = await find('/api/cloud/capabilities', switchStart);
    await reply(capabilities, { profileId: local.id, revision: local.revision, capabilities: full });
    const jobs = await find('/api/cloud/jobs', capabilities + 1);
    await reply(jobs, { jobs: [] });
    const localList = await find('/api/cloud/list', capabilities + 1);
    await list(localList, local, [photo]);
    await wait(`${node('#cloud-items')}.textContent.includes('照片')`);
    await click('#cloud-edit');
    assert.equal(await evaluate(`${node('#cloud-profile-save')}.disabled`), false, 'reopened dialog must allow saving after a cancelled request');
    await reply(reload, { profiles: [{ ...git, revision: 'stale-git' }, { ...local, revision: 'stale-local' }] });
    await delay(120);
    assert.equal(await evaluate(`${node('#cloud-name')}.value`), local.name);
    await input('#cloud-name', '本地改名');
    const saveStart = await evaluate('calls.length');
    await click('#cloud-profile-save');
    const save = await find('/api/cloud/profiles', saveStart);
    assert.equal((await json(save)).revision, local.revision);
    await reply(save, { ...local, revision: 'local-new', name: '本地改名' });
    await wait(`!${node('#cloud-profile-dialog')}.open`);
  });

  await t.test('ignores late import, duplicate and delete responses after their dialogs close', async () => {
    await open([git], full, []);
    const sourceStart = await evaluate('calls.length');
    await click('#cloud-import');
    const state = await find('/api/state', sourceStart);
    await reply(state, { providers: [{ id: 'github', profiles: [{ _id: 'upload-id', _configName: '默认' }] }] });
    await wait(`${node('#cloud-import-profile')}.options.length === 1 && ${node('#cloud-import-submit')}.disabled === false`);
    await input('#cloud-import-name', '迟到导入');
    const importStart = await evaluate('calls.length');
    await click('#cloud-import-submit');
    const imported = await find('/api/cloud/import', importStart);
    await click('#cloud-import-cancel');
    assert.equal(await evaluate(`calls[${imported}].options.signal?.aborted === true`), true);
    const importLater = await evaluate('calls.length');
    await reply(imported, { id: 'imported-late', provider: 'github', name: '迟到导入', revision: 'r', values: git.values, publicUrl: '' });
    await delay(120);
    assert.equal(await evaluate(`${node('#cloud-import-dialog')}.open`), false);
    assert.equal(await evaluate(`${node('#cloud-profile-dialog')}.open`), false);
    assert.equal(await evaluate(`${node('#cloud-connection')}.options.length`), 1);
    assert.equal(await evaluate(`${node('#cloud-connection')}.value`), git.id);
    assert.equal(await evaluate(`calls.slice(${importLater}).filter(call => new URL(call.url, location.href).pathname === '/api/cloud/capabilities').length`), 0);

    await open([git], full, []);
    await click('#cloud-duplicate');
    await input('#cloud-operation-target', '迟到副本');
    const duplicateStart = await evaluate('calls.length');
    await click('#cloud-operation-submit');
    const duplicate = await find('/api/cloud/profiles', duplicateStart);
    await click('#cloud-operation-cancel');
    assert.equal(await evaluate(`calls[${duplicate}].options.signal?.aborted === true`), true);
    await reply(duplicate, { ...git, id: 'duplicate-late', name: '迟到副本' });
    await delay(120);
    assert.equal(await evaluate(`${node('#cloud-operation-dialog')}.open`), false);
    assert.equal(await evaluate(`${node('#cloud-connection')}.options.length`), 1);

    await open([git, local], full, []);
    await click('#cloud-delete-profile');
    const deleteStart = await evaluate('calls.length');
    await click('#cloud-operation-submit');
    const removed = await find('/api/cloud/profiles', deleteStart);
    assert.equal(await evaluate(`calls[${removed}].options.method`), 'DELETE');
    await click('#cloud-operation-cancel');
    assert.equal(await evaluate(`calls[${removed}].options.signal?.aborted === true`), true);
    await reply(removed, { ok: true });
    await delay(120);
    assert.equal(await evaluate(`${node('#cloud-connection')}.options.length`), 2);
    assert.equal(await evaluate(`${node('#cloud-connection')}.value`), git.id);
  });

  await t.test('keeps concurrent upload batches independent and removes pending jobs on leave', async () => {
    await open([local], full, []);
    const dispatch = name => evaluate(`{ const field = ${node('#cloud-upload-input')}; const data = new DataTransfer();
      data.items.add(new File(['x'], ${literal(name)}, { type: 'image/png' })); field.files = data.files;
      field.dispatchEvent(new Event('change')); }`);
    const firstStart = await evaluate('calls.length');
    await dispatch('one.png');
    const first = await find('/api/cloud/upload', firstStart);
    const secondStart = await evaluate('calls.length');
    await dispatch('two.png');
    const second = await find('/api/cloud/upload', secondStart);
    assert.equal(await evaluate(`calls[${first}].options.signal?.aborted === false`), true);
    assert.equal(await evaluate(`calls[${second}].options.signal?.aborted === false`), true);
    assert.equal(await evaluate(`document.querySelectorAll('[data-job^="pending-"]').length`), 2);
    assert.match(await text('#cloud-jobs'), /one\.png/);
    assert.match(await text('#cloud-jobs'), /two\.png/);
    await reply(first, {
      id: 'job-one', type: 'upload', profileId: local.id, action: 'upload', status: 'succeeded',
      counts: { total: 1, succeeded: 1, failed: 0 }, items: [{ path: 'one.png', status: 'succeeded' }]
    });
    await reply(second, {
      id: 'job-two', type: 'upload', profileId: local.id, action: 'upload', status: 'succeeded',
      counts: { total: 1, succeeded: 1, failed: 0 }, items: [{ path: 'two.png', status: 'succeeded' }]
    });
    await wait(`document.querySelectorAll('[data-job^="pending-"]').length === 0`);
    assert.equal(await evaluate(`document.querySelectorAll('[data-job="job-one"], [data-job="job-two"]').length`), 2);

    await open([local, git], full, []);
    const switchUploadStart = await evaluate('calls.length');
    await dispatch('switch.png');
    const switchUpload = await find('/api/cloud/upload', switchUploadStart);
    const switchStart = await evaluate('calls.length');
    await input('#cloud-connection', git.id, 'change');
    const capabilities = await find('/api/cloud/capabilities', switchStart);
    assert.equal(await evaluate(`calls[${switchUpload}].options.signal.aborted`), true);
    assert.equal(await evaluate(`document.querySelectorAll('[data-job^="pending-"]').length`), 0);
    await reply(capabilities, { profileId: git.id, revision: git.revision, capabilities: full });
    await reply(await find('/api/cloud/jobs', capabilities + 1), { jobs: [] });
    await list(await find('/api/cloud/list', capabilities + 1), git, []);

    await open([local], full, []);
    const leaveStart = await evaluate('calls.length');
    await dispatch('leave.png');
    const leaveUpload = await find('/api/cloud/upload', leaveStart);
    assert.equal(await evaluate('cloud.close()'), true);
    assert.equal(await evaluate(`calls[${leaveUpload}].options.signal.aborted`), true);
    assert.equal(await evaluate(`document.querySelectorAll('[data-job^="pending-"]').length`), 0);
    assert.doesNotMatch(await text('#cloud-jobs'), /leave\.png/);
  });

  await t.test('binds root drag and drop handlers only once across repeated opens', async () => {
    await open([local], full, []);
    const reopenStart = await evaluate('calls.length');
    await evaluate('void cloud.open()');
    await reply(await find('/api/cloud/profiles', reopenStart), { profiles: [local] });
    await reply(await find('/api/cloud/capabilities', reopenStart), { profileId: local.id, revision: local.revision, capabilities: full });
    await reply(await find('/api/cloud/jobs', reopenStart), { jobs: [] });
    await list(await find('/api/cloud/list', reopenStart), local, []);
    await wait(`${node('#cloud-status')}.textContent.includes('为空')`);
    const dropStart = await evaluate('calls.length');
    await evaluate(`{ const view = ${node('#cloud-view')}; const data = new DataTransfer();
      data.items.add(new File(['drop'], 'drop.png', { type: 'image/png' }));
      const event = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: data });
      view.dispatchEvent(event); }`);
    const upload = await find('/api/cloud/upload', dropStart);
    assert.equal(await evaluate(`calls.slice(${dropStart}).filter(call => new URL(call.url, location.href).pathname === '/api/cloud/upload').length`), 1);
    await reply(upload, {
      id: 'drop-job', type: 'upload', profileId: local.id, action: 'upload', status: 'succeeded',
      counts: { total: 1, succeeded: 1, failed: 0 }, items: [{ path: 'drop.png', status: 'succeeded' }]
    });
    await wait(`document.querySelectorAll('[data-job^="pending-"]').length === 0`);
  });

  await t.test('uses explicit capabilities and handles keyboard, safe copy formats, browser download and file changes', async () => {
    await open([local], full, [{ ...photo, capabilities: { delete: false, move: false } }, folder]);
    const first = await find('/api/cloud/list');
    assert.equal(await evaluate(`Boolean(${node(`.history-card:first-child [data-action="remove"]`)})`), false);
    await click('#cloud-list');
    assert.equal(await evaluate(`${node('#cloud-items')}.dataset.mode`), 'list');
    await click('#cloud-grid');
    assert.equal(await evaluate(`${node('#cloud-items')}.dataset.mode`), 'grid');
    await evaluate(`${node(fileAction('preview'))}.focus()`);
    await key('Enter', 13);
    await wait(`${node('#cloud-preview')}.open`);
    const preview = new URL(await evaluate(`${node('#cloud-preview img')}.src`));
    assert.equal(preview.pathname, '/api/cloud/preview');
    assert.equal(preview.searchParams.get('item'), photo.id);
    await key('Escape', 27);
    await wait(`!${node('#cloud-preview')}.open`);
    assert.equal(await evaluate(`document.activeElement === ${node(fileAction('preview'))}`), true);
    for (const [format, expected] of [
      ['URL', photo.url], ['markdown', `![照片 \\[1\\].png](${photo.url})`], ['HTML', `<img src="${photo.url}" alt="照片 [1].png">`]
    ]) {
      await input('#cloud-copy-format', format, 'change');
      await click(fileAction('copy'));
      assert.equal(await evaluate('copied.at(-1)'), expected);
    }
    const download = new URL(await evaluate(`${node(fileAction('download'))}.href`));
    assert.equal(download.pathname, '/api/cloud/download');
    assert.deepEqual(Object.fromEntries(download.searchParams), { id: local.id, item: photo.id, path: photo.path, kind: 'file' });
    for (const [selector, action, target] of [
      ['#cloud-new-folder', 'createFolder', '新目录'],
      [fileAction('rename'), 'rename', 'new.png'],
      [fileAction('move'), 'move', 'target/资料 A'],
      [fileAction('remove'), 'remove', null]
    ]) {
      await click(selector);
      if (target) await input('#cloud-operation-target', target);
      else {
        assert.match(await text('#cloud-operation-detail'), /递归|子项/);
        assert.equal(await evaluate('document.activeElement.id'), 'cloud-operation-cancel');
        await key('Escape', 27);
        await wait(`!${node('#cloud-operation-dialog')}.open`);
        await click(selector);
        assert.equal(await evaluate(`${node('#cloud-operation-submit')}.disabled`), true);
        await click('#cloud-operation-recursive');
      }
      const start = await evaluate('calls.length');
      await click('#cloud-operation-submit');
      const operation = await find('/api/cloud/item', Math.max(first + 1, start));
      const payload = await json(operation);
      assert.equal(payload.action, action);
      assert.equal(payload.id, local.id);
      if (target) assert.equal(payload.target, target);
      assert.equal(action === 'createFolder' ? payload.prefix : payload.item.id,
        action === 'createFolder' ? '' : action === 'rename' ? photo.id : folder.id);
      await reply(operation, {
        id: action, status: 'succeeded', type: 'item', profileId: local.id, action,
        counts: { total: 1, succeeded: 1, failed: 0 },
        items: [{ path: target || payload.item?.path || '操作项', status: 'succeeded' }]
      });
      const reload = await find('/api/cloud/list', operation + 1);
      await list(reload, local, [{ ...photo, capabilities: { delete: false, move: false } }, folder]);
      await wait(`!${node('#cloud-operation-dialog')}.open && Boolean(${node(selector)})`);
    }
    await open([local], { list: false, upload: false, createFolder: false });
    assert.match(await text('#cloud-status'), /不支持/);
    assert.equal(await evaluate(`${node('#cloud-upload')}.disabled`), true);
  });

  await t.test('uploads fields before files and renders persistent reselect, retry and cancel controls', async () => {
    await open([local], full, []);
    const firstJobs = await find('/api/cloud/jobs');
    await click('#cloud-jobs-refresh');
    const refresh = await find('/api/cloud/jobs', firstJobs + 1);
    await reply(refresh, { jobs: [
      { id: 'retry-id', type: 'item', profileId: local.id, action: 'rename', status: 'interrupted', canRetry: true,
        counts: { total: 1, succeeded: 0, failed: 1 },
        items: [{ path: '旧文件.png', status: 'failed', error: { status: 502, message: '重命名未完成' } }] },
      { id: 'cancel-id', type: 'item', profileId: local.id, action: 'move', status: 'running', canRetry: false,
        counts: { total: 1, succeeded: 0, failed: 0 },
        items: [{ path: '取消中的文件.png', status: 'running' }] },
      { id: 'failed-id', type: 'item', profileId: local.id, action: 'remove', status: 'failed', canRetry: false,
        counts: { total: 1, succeeded: 0, failed: 1 },
        items: [{ path: '失败.png', status: 'failed', error: { status: 502, message: '远端拒绝操作' } }] },
      { id: 'reselect-id', type: 'upload', profileId: local.id, status: 'failed', requiresFileSelection: true,
        counts: { total: 1, succeeded: 0, failed: 1 },
        items: [{ path: 'again.png', status: 'failed', error: { status: 502, message: '上传中断，需要重新选择文件' } }] }
    ] });
    await wait(`${node('#cloud-jobs')}.textContent.includes('已中断')`);
    assert.match(await text('[data-job="failed-id"]'), /远端拒绝操作/);
    assert.doesNotMatch(await text('[data-job="failed-id"]'), /\[object Object\]/);
    await click('[data-job="retry-id"] [data-action="retry"]');
    const retry = await find('/api/cloud/jobs', refresh + 1);
    assert.deepEqual(await json(retry), { id: 'retry-id', action: 'retry' });
    await reply(retry, {
      id: 'retry-id', type: 'item', profileId: local.id, action: 'rename', status: 'running',
      counts: { total: 1, succeeded: 0, failed: 0 }, items: [{ path: '旧文件.png', status: 'running' }]
    });
    await click('[data-job="cancel-id"] [data-action="cancel"]');
    const cancel = await find('/api/cloud/jobs', retry + 1);
    assert.deepEqual(await json(cancel), { id: 'cancel-id', action: 'cancel' });
    await reply(cancel, {
      id: 'cancel-id', type: 'item', profileId: local.id, action: 'move', status: 'cancelled',
      counts: { total: 1, succeeded: 0, failed: 0 }, items: [{ path: '取消中的文件.png', status: 'cancelled' }]
    });
    assert.match(await text('[data-job="reselect-id"]'), /重新选择/);
    await evaluate(`{ const field = ${node('#cloud-upload-input')}; const data = new DataTransfer();
      data.items.add(new File(['test'], 'again.png', { type: 'image/png' })); field.files = data.files;
      field.dispatchEvent(new Event('change')); }`);
    const upload = await find('/api/cloud/upload');
    assert.deepEqual(await evaluate(`Array.from(calls[${upload}].options.body.keys())`), ['profileId', 'revision', 'prefix', 'size', 'file']);
    assert.equal(await evaluate(`calls[${upload}].options.body.get('profileId')`), local.id);
    assert.equal(await evaluate(`calls[${upload}].options.body.get('revision')`), local.revision);
    assert.match(await text('#cloud-jobs'), /上传中|传输中/);
    await reply(upload, {
      id: 'uploaded', type: 'upload', profileId: local.id, action: 'upload', status: 'succeeded',
      counts: { total: 1, succeeded: 1, failed: 0 }, items: [{ path: 'again.png', status: 'succeeded' }]
    });
    await wait(`${node('#cloud-jobs')}.textContent.includes('已完成')`);
  });

  await t.test('sends the profile revision and treats a stale-revision 409 as a failed upload', async () => {
    await open([local], full, []);
    const start = await evaluate('calls.length');
    await evaluate(`{ const field = ${node('#cloud-upload-input')}; const data = new DataTransfer();
      data.items.add(new File(['stale'], 'stale.png', { type: 'image/png' })); field.files = data.files;
      field.dispatchEvent(new Event('change')); }`);
    const upload = await find('/api/cloud/upload', start);
    assert.equal(await evaluate(`calls[${upload}].options.body.get('revision')`), local.revision);
    await reply(upload, { error: '管理配置或文件身份已变化，请刷新列表' }, 409);
    const refresh = await find('/api/cloud/profiles', upload + 1);
    const updated = { ...local, revision: 'local-new' };
    await reply(refresh, { profiles: [updated] });
    const capabilities = await find('/api/cloud/capabilities', refresh + 1);
    await reply(capabilities, { profileId: updated.id, revision: updated.revision, capabilities: full });
    await reply(await find('/api/cloud/jobs', capabilities + 1), { jobs: [] });
    await list(await find('/api/cloud/list', capabilities + 1), updated, []);
    await wait(`${node('#cloud-jobs')}.textContent.includes('管理配置已变化')`);
    const jobsText = await text('#cloud-jobs');
    assert.match(jobsText, /失败/);
    assert.doesNotMatch(jobsText, /已完成/);
    assert.equal(await evaluate('toasts.some(([message]) => /上传完成/.test(message))'), false);

    const retryStart = await evaluate('calls.length');
    await evaluate(`{ const field = ${node('#cloud-upload-input')}; const data = new DataTransfer();
      data.items.add(new File(['retry'], 'retry.png', { type: 'image/png' })); field.files = data.files;
      field.dispatchEvent(new Event('change')); }`);
    const retried = await find('/api/cloud/upload', retryStart);
    assert.equal(await evaluate(`calls[${retried}].options.body.get('revision')`), 'local-new');
  });

  await t.test('recovers a nested upload revision conflict after profile sync fails and the profile disappears', async () => {
    await open([local, git], full, [folder]);
    await click(fileAction('open'));
    const child = await find('/api/cloud/list', (await find('/api/cloud/list')) + 1);
    await list(child, local, [photo], 'old-cursor');
    await wait(`${node('#cloud-items')}.textContent.includes('照片')`);
    await input('#cloud-search', '照片');
    await click('#cloud-search-submit');
    const oldSearch = await find('/api/cloud/list', child + 1);
    await dispatchUpload('迟到的上传.png');
    const oldUpload = await find('/api/cloud/upload', oldSearch + 1);
    await dispatchUpload('冲突.png');
    const upload = await find('/api/cloud/upload', oldUpload + 1);
    const uploadContext = index => evaluate(`['profileId', 'revision', 'prefix'].map(key => calls[${index}].options.body.get(key))`);
    assert.deepEqual(await uploadContext(upload), [local.id, local.revision, folder.path]);
    await click('#cloud-new-folder');
    await input('#cloud-operation-target', '旧确认');
    await reply(upload, { error: '管理配置或文件身份已变化，请刷新列表' }, 409);
    const refresh = await find('/api/cloud/profiles', upload + 1);
    await reply(refresh, { error: '暂时无法读取配置' }, 502);
    await wait('toasts.some(([message]) => message.includes("刷新管理配置失败"))');
    const afterFailure = await evaluate('calls.length');
    await dispatchUpload('不得发送.png');
    await evaluate(`${node('#cloud-operation-form')}.dispatchEvent(new Event('submit', { cancelable: true }))`);
    assert.equal(await evaluate('calls.length'), afterFailure, 'blocked writes must not use A after its revision becomes stale');
    assert.equal(await evaluate(`${node('#cloud-operation-dialog')}.open`), false);
    assert.equal(await evaluate(`${node('#cloud-upload')}.disabled && ${node('#cloud-next')}.disabled`), true);
    assert.doesNotMatch(await text('#cloud-breadcrumbs'), /资料 A/);
    assert.doesNotMatch(await text('#cloud-items'), /照片/);
    assert.match(await text('#cloud-jobs'), /冲突\.png.*失败.*重新选择/);

    const replacement = { ...git, revision: 'replacement-r2' };
    await click('#cloud-refresh');
    const retry = await find('/api/cloud/profiles', refresh + 1);
    assert.equal(retry, refresh + 1, 'manual refresh must fetch profiles before fetching a directory');
    await reply(retry, { profiles: [replacement] });
    const caps = await find('/api/cloud/capabilities', retry + 1);
    assert.equal((await url(caps)).searchParams.get('id'), replacement.id);
    await reply(caps, { profileId: replacement.id, revision: replacement.revision, capabilities: full });
    await reply(await find('/api/cloud/jobs', caps + 1), { jobs: [] });
    const root = await find('/api/cloud/list', caps + 1);
    assert.equal((await url(root)).searchParams.get('id'), replacement.id);
    assert.equal((await url(root)).searchParams.get('prefix'), '');
    assert.equal((await url(root)).searchParams.has('cursor'), false);
    await dispatchUpload('根目录未就绪.png');
    assert.equal(await evaluate(`${node('#cloud-upload')}.disabled`), true);
    assert.equal(await evaluate(`calls.slice(${upload + 1}).some(call => call.url === '/api/cloud/upload')`), false);
    await list(root, replacement, [{ ...photo, id: 'replacement-photo', name: '新连接图片', path: '新连接图片.png' }]);
    await wait(`!${node('#cloud-upload')}.disabled`);

    assert.equal(await evaluate(`calls[${oldSearch}].options.signal.aborted && calls[${oldUpload}].options.signal.aborted`), true);
    await list(oldSearch, local, [photo], 'late-cursor');
    await reply(oldUpload, { id: 'old-upload', type: 'upload', profileId: local.id, status: 'succeeded',
      items: [{ path: '迟到的上传.png', status: 'succeeded' }] });
    assert.equal(await evaluate(`${node('#cloud-connection')}.value`), replacement.id);
    assert.match(await text('#cloud-items'), /新连接图片/);
    assert.doesNotMatch(await text('#cloud-items'), /照片/);
    assert.doesNotMatch(await text('#cloud-jobs'), /迟到的上传/);
    assert.match(await text('#cloud-jobs'), /冲突\.png.*失败.*重新选择/);
    await evaluate(`${node('#cloud-upload-input')}.click = () => { window.reselected = true; }`);
    await click('#cloud-jobs [data-action="reselect"]');
    assert.equal(await evaluate('window.reselected'), true);
    await dispatchUpload('重新选择.png');
    const retried = await find('/api/cloud/upload', root + 1);
    assert.deepEqual(await uploadContext(retried), [replacement.id, replacement.revision, '']);
  });

  await t.test('retains the directory and upload capability after an ordinary upload error or target conflict', async () => {
    await open([local], full, [photo]);
    for (const [status, message] of [[502, '远端认证失败，请检查管理配置'], [409, '上传文件名重复']]) {
      const start = await evaluate('calls.length');
      await dispatchUpload(`${status}.png`);
      const upload = await find('/api/cloud/upload', start);
      await reply(upload, { error: message }, status);
      await wait(`${node('#cloud-jobs')}.textContent.includes(${literal(message)})`);
      assert.equal(await evaluate('calls.length'), upload + 1);
      assert.equal(await evaluate(`${node('#cloud-upload')}.disabled`), false);
      assert.match(await text('#cloud-items'), /照片/);
    }
  });

  await t.test('discards a nested create-folder confirmation when upload conflict refreshes the storage root', async () => {
    await open([local], full, [folder]);
    await click(fileAction('open'));
    const child = await find('/api/cloud/list', (await find('/api/cloud/list')) + 1);
    await list(child, local, [photo], 'old-cursor');
    await wait(`${node('#cloud-items')}.textContent.includes('照片')`);
    await click('#cloud-refresh');
    const oldList = await find('/api/cloud/list', child + 1);
    await evaluate(`{ const field = ${node('#cloud-upload-input')}; const data = new DataTransfer();
      data.items.add(new File(['stale'], 'stale.png')); field.files = data.files;
      field.dispatchEvent(new Event('change')); }`);
    const upload = await find('/api/cloud/upload', oldList + 1);
    assert.equal(await evaluate(`calls[${upload}].options.body.get('prefix')`), folder.path);
    await click('#cloud-new-folder');
    assert.match(await text('#cloud-operation-detail'), /资料 A/);
    await input('#cloud-operation-target', '旧确认');

    const updated = { ...local, name: '本地新根', revision: 'local-new', values: { baseDir: '/new-files' } };
    await reply(upload, { error: '管理配置或文件身份已变化，请刷新列表' }, 409);
    const refresh = await find('/api/cloud/profiles', upload + 1);
    const submit = () => evaluate(`${node('#cloud-operation-form')}.dispatchEvent(new Event('submit', { cancelable: true }))`);
    const writes = () => evaluate("calls.filter(call => call.url === '/api/cloud/item' && call.options.method === 'POST').length");
    await submit();
    assert.equal(await writes(), 0, 'do not submit while the config refresh is pending');
    await reply(refresh, { profiles: [updated] });
    await wait(`${node('#cloud-connection')}.textContent.includes('本地新根')`);
    await submit();
    assert.equal(await writes(), 0, 'the old confirmation must not submit under the new revision');
    assert.equal(await evaluate(`${node('#cloud-operation-dialog')}.open`), false);
    assert.equal(await evaluate(`calls[${oldList}].options.signal.aborted`), true);
    await list(oldList, local, [photo], 'old-cursor');
    assert.doesNotMatch(await text('#cloud-items'), /照片/);
    assert.doesNotMatch(await text('#cloud-breadcrumbs'), /资料 A/);

    const capabilities = await find('/api/cloud/capabilities', refresh + 1);
    await reply(capabilities, { profileId: updated.id, revision: updated.revision, capabilities: full });
    const root = await find('/api/cloud/list', capabilities + 1);
    assert.equal((await url(root)).searchParams.get('prefix'), '');
    assert.equal((await url(root)).searchParams.has('cursor'), false);
    await click('#cloud-new-folder');
    assert.equal(await evaluate(`${node('#cloud-operation-dialog')}.open`), false, 'wait for the new directory listing');
    const newFolder = { ...folder, id: 'new-folder', name: '新目录', path: '新目录' };
    await list(root, updated, [newFolder]);
    await wait(`Boolean(${node(fileAction('open'))})`);
    await click(fileAction('open'));
    const freshChild = await find('/api/cloud/list', root + 1);
    await list(freshChild, updated, []);
    await wait(`!${node('#cloud-new-folder')}.disabled`);
    await click('#cloud-new-folder');
    assert.match(await text('#cloud-operation-detail'), /新目录/);
    await input('#cloud-operation-target', '新确认');
    await click('#cloud-operation-submit');
    const created = await find('/api/cloud/item', freshChild + 1);
    assert.equal(await writes(), 1);
    assert.deepEqual(await json(created), {
      id: updated.id, revision: updated.revision, action: 'createFolder', prefix: newFolder.path, target: '新确认'
    });
  });

  await t.test('ignores cancelled create-folder conflicts and aborts a current conflict refresh on connection switch', async () => {
    await open([local, git]);
    const start = await evaluate('calls.length');
    const conflict = { error: '管理配置或文件身份已变化，请刷新列表' };
    await click('#cloud-new-folder');
    await input('#cloud-operation-target', '取消');
    await click('#cloud-operation-submit');
    const cancelled = await find('/api/cloud/item', start);
    await click('#cloud-operation-cancel');
    await click('#cloud-new-folder');
    await input('#cloud-operation-target', '重开');
    await reply(cancelled, conflict, 409);
    assert.equal(await evaluate(`calls[${cancelled}].options.signal.aborted`), true);
    assert.equal(await evaluate(`${node('#cloud-operation-dialog')}.open`), true);
    assert.equal(await evaluate(`${node('#cloud-operation-target')}.value`), '重开');
    assert.equal(await evaluate(`${node('#cloud-operation-submit')}.disabled`), false);
    assert.equal(await evaluate(`calls.slice(${start}).some(call => call.url === '/api/cloud/profiles')`), false);

    await click('#cloud-operation-submit');
    const submitted = await find('/api/cloud/item', cancelled + 1);
    assert.equal((await json(submitted)).revision, local.revision);
    await reply(submitted, conflict, 409);
    const refresh = await find('/api/cloud/profiles', submitted + 1);
    assert.equal(await evaluate(`${node('#cloud-operation-dialog')}.open`), false);
    assert.equal(await evaluate(`${node('#cloud-new-folder')}.disabled`), true);
    await input('#cloud-connection', git.id, 'change');
    const capabilities = await find('/api/cloud/capabilities', refresh + 1);
    assert.equal(await evaluate(`calls[${refresh}].options.signal.aborted`), true);
    await reply(refresh, { profiles: [{ ...local, name: '迟到的新根', revision: 'local-late' }] });
    await reply(capabilities, { profileId: git.id, revision: git.revision, capabilities: full });
    await list(await find('/api/cloud/list', capabilities + 1), git, []);
    await wait(`!${node('#cloud-new-folder')}.disabled`);
    assert.equal(await evaluate(`${node('#cloud-connection')}.value`), git.id);
    assert.doesNotMatch(await text('#cloud-connection'), /迟到的新根/);
    assert.equal(await evaluate(`${node('#cloud-operation-dialog')}.open`), false);
    assert.equal(await evaluate(`calls.slice(${start}).filter(call => call.url === '/api/cloud/item').length`), 2);
  });

  await t.test('keeps stale configuration blocked when a management write conflict cannot sync', async () => {
    await open([local, git], full, [folder]);
    await click('#cloud-delete-profile');
    await click('#cloud-operation-submit');
    const removed = await find('/api/cloud/profiles', 1);
    assert.equal(await evaluate(`calls[${removed}].options.method`), 'DELETE');
    await reply(removed, { error: '管理配置已变化，请重新加载' }, 409);
    const failed = await find('/api/cloud/profiles', removed + 1);
    await reply(failed, { error: '配置暂时不可用' }, 502);
    await wait('toasts.some(([message]) => message.includes("刷新管理配置失败"))');
    assert.equal(await evaluate(`${node('#cloud-upload')}.disabled`), true);
    await click('#cloud-refresh');
    const refresh = await find('/api/cloud/profiles', failed + 1);
    assert.equal(refresh, failed + 1);
    await reply(refresh, { profiles: [git] });
    const caps = await find('/api/cloud/capabilities', refresh + 1);
    await reply(caps, { profileId: git.id, revision: git.revision, capabilities: full });
    await list(await find('/api/cloud/list', caps + 1), git, []);
    await wait(`!${node('#cloud-upload')}.disabled`);
  });

  await t.test('retries failed profile sync for an ambiguous folder job conflict without invalidating a matching directory', async () => {
    await open([local, git], full, [photo]);
    const start = await evaluate('calls.length');
    await click('#cloud-new-folder');
    await input('#cloud-operation-target', '同名目录');
    await click('#cloud-operation-submit');
    const created = await find('/api/cloud/item', start);
    await reply(created, { id: 'object-conflict', type: 'item', action: 'createFolder', status: 'failed',
      profileId: local.id, revision: local.revision,
      items: [{ path: '同名目录', status: 'failed', error: {
        status: 409, message: '目标已存在、对象已变化或服务不支持此操作，请刷新核对'
      } }]
    });
    const failed = await find('/api/cloud/profiles', created + 1);
    await reply(failed, { error: '配置暂时不可用' }, 502);
    await wait('toasts.some(([message]) => message.includes("刷新管理配置失败"))');
    assert.equal(await evaluate(`${node('#cloud-upload')}.disabled`), false);
    assert.match(await text('#cloud-items'), /照片/);
    await click('#cloud-refresh');
    const refresh = await find('/api/cloud/profiles', failed + 1);
    assert.equal(refresh, failed + 1);
    await reply(refresh, { profiles: [local, git] });
    const listing = await find('/api/cloud/list', refresh + 1);
    assert.equal(listing, refresh + 1, 'same revision does not require another activation');
    await list(listing, local, []);
    await wait(`${node('#cloud-status')}.textContent.includes('目录为空')`);
  });

  for (const action of ['delete-profile', 'duplicate']) {
    await t.test(`discards an old ${action} confirmation when a folder job conflict selects another profile`, async () => {
      await open([local, git]);
      const start = await evaluate('calls.length');
      await click('#cloud-new-folder');
      await input('#cloud-operation-target', '排队目录');
      await click('#cloud-operation-submit');
      const created = await find('/api/cloud/item', start);
      const job = {
        id: 'queued-mkdir', type: 'item', profileId: local.id, revision: local.revision,
        action: 'createFolder', status: 'running', items: [{ path: '排队目录', status: 'running' }]
      };
      await reply(created, job);
      await wait(`!${node('#cloud-operation-dialog')}.open`);
      await click(`#cloud-${action}`);
      assert.match(await text('#cloud-operation-detail'), /本地/);
      const poll = await find('/api/cloud/jobs', created + 1);
      await reply(poll, { ...job, status: 'failed', items: [{
        path: '排队目录', status: 'failed', error: { status: 409, message: '管理配置已变化' }
      }] });
      const refresh = await find('/api/cloud/profiles', poll + 1);
      const submit = () => evaluate(`${node('#cloud-operation-form')}.dispatchEvent(new Event('submit', { cancelable: true }))`);
      const writes = () => evaluate(`calls.slice(${start}).filter(call => call.url === '/api/cloud/profiles' && call.options.method).length`);
      await submit();
      assert.equal(await writes(), 0, 'configuration writes must wait for the refresh');
      await reply(refresh, { profiles: [git] });
      const capabilities = await find('/api/cloud/capabilities', refresh + 1);
      await reply(capabilities, { profileId: git.id, revision: git.revision, capabilities: full });
      await list(await find('/api/cloud/list', capabilities + 1), git, []);
      await wait(`!${node('#cloud-new-folder')}.disabled`);
      await submit();
      assert.equal(await evaluate(`${node('#cloud-connection')}.value`), git.id);
      assert.equal(await evaluate(`${node('#cloud-operation-dialog')}.open`), false);
      assert.equal(await writes(), 0, 'confirmation for A cannot modify B');

      await click(`#cloud-${action}`);
      await click('#cloud-operation-submit');
      const confirmed = await find('/api/cloud/profiles', capabilities + 1);
      const body = await json(confirmed);
      assert.equal(body.id, git.id);
      assert.equal(body.revision, git.revision);
      assert.equal(await writes(), 1);
      await reply(confirmed, action === 'duplicate' ? { ...git, id: 'fresh-copy' } : { ok: true });
      await wait(`!${node('#cloud-operation-dialog')}.open`);
    });

    await t.test(`invalidates ${action} on unchanged and failed profile refreshes`, async () => {
      for (const failedRefresh of [false, true]) {
        for (const submitted of [false, true]) {
          await open([local]);
          const start = await evaluate('calls.length');
          await click('#cloud-new-folder');
          await input('#cloud-operation-target', '同名目录');
          await click('#cloud-operation-submit');
          const created = await find('/api/cloud/item', start);
          const folderJob = {
            id: 'refresh-trigger', type: 'item', action: 'createFolder', profileId: local.id,
            revision: local.revision, status: 'running', items: [{ path: '同名目录', status: 'running' }]
          };
          await reply(created, folderJob);
          await wait(`!${node('#cloud-operation-dialog')}.open`);
          await click(`#cloud-${action}`);
          if (submitted) await click('#cloud-operation-submit');
          const staleWrite = submitted ? await find('/api/cloud/profiles', created + 1) : created;
          const writes = () => evaluate(`calls.slice(${start}).filter(call => call.url === '/api/cloud/profiles' && call.options.method).length`);
          const forceSubmit = () => evaluate(`${node('#cloud-operation-form')}.dispatchEvent(new Event('submit', { cancelable: true }))`);
          const poll = await find('/api/cloud/jobs', staleWrite + 1);
          await reply(poll, { ...folderJob, status: 'failed', items: [{ path: '同名目录', status: 'failed',
            error: { status: 409, message: '目标已存在、对象已变化或服务不支持此操作，请刷新核对' } }] });
          const refresh = await find('/api/cloud/profiles', poll + 1);
          await forceSubmit();
          assert.equal(await writes(), Number(submitted));
          await reply(refresh, failedRefresh ? { error: '配置暂时不可用' } : { profiles: [local] }, failedRefresh ? 502 : null);
          await wait(`!${node(`#cloud-${action}`)}.disabled`);
          await forceSubmit();
          assert.equal(await writes(), Number(submitted), '旧确认在刷新结束后也不能提交');
          assert.equal(await evaluate(`${node('#cloud-operation-dialog')}.open`), false);
          if (submitted) assert.equal(await evaluate(`calls[${staleWrite}].options.signal.aborted`), true);

          await click(`#cloud-${action}`);
          if (submitted) {
            await reply(staleWrite, action === 'duplicate' ? { ...local, id: 'late-copy' } : { ok: true });
            assert.equal(await evaluate(`${node('#cloud-operation-dialog')}.open`), true);
            assert.equal(await evaluate(`${node('#cloud-connection')}.options.length`), 1);
            assert.equal(await evaluate(`${node('#cloud-connection')}.value`), local.id);
          }
          await click('#cloud-operation-submit');
          const confirmed = await find('/api/cloud/profiles', refresh + 1);
          const payload = await json(confirmed);
          assert.equal(payload.id, local.id);
          assert.equal(payload.revision, local.revision);
          assert.equal(await writes(), Number(submitted) + 1);
          await reply(confirmed, action === 'duplicate' ? { ...local, id: 'fresh-copy' } : { ok: true });
          await wait(`!${node('#cloud-operation-dialog')}.open`);
        }
      }
    });
  }

  await t.test('synchronizes newer directory revisions from the root with bounded recovery and manual retry', async () => {
    await open([local], full, [folder]);
    await click(fileAction('open'));
    const start = await find('/api/cloud/list', (await find('/api/cloud/list')) + 1);
    await list(start, local, [photo]);
    await wait(`${node('#cloud-items')}.textContent.includes('照片')`);
    await click('#cloud-refresh');
    let pending = await find('/api/cloud/list', start + 1);
    assert.equal((await url(pending)).searchParams.get('prefix'), folder.path);

    const revision = number => ({ ...local, revision: `revision-${number}` });
    const stale = { ...photo, name: '跨版本条目' };
    for (const number of [2, 3, 4]) {
      const fresh = revision(number);
      await list(pending, fresh, [stale], 'stale-cursor');
      if (number === 4) break;
      const refresh = await find('/api/cloud/profiles', pending + 1);
      assert.doesNotMatch(await text('#cloud-items'), /跨版本条目|照片/);
      assert.equal(await evaluate(`${node('#cloud-new-folder')}.disabled`), true);
      await reply(refresh, { profiles: [fresh] });
      const capabilities = await find('/api/cloud/capabilities', refresh + 1);
      await reply(capabilities, { profileId: fresh.id, revision: fresh.revision, capabilities: full });
      pending = await find('/api/cloud/list', capabilities + 1);
      const requested = await url(pending);
      assert.equal(requested.searchParams.get('prefix'), '');
      assert.equal(requested.searchParams.has('cursor'), false);
    }
    await wait(`${node('#cloud-status')}.textContent.includes('请手动刷新')`);
    assert.equal(await evaluate(`calls.slice(${start}).filter(call => call.url === '/api/cloud/profiles').length`), 2);
    assert.doesNotMatch(await text('#cloud-items'), /跨版本条目/);
    assert.equal(await evaluate(`${node('#cloud-next')}.disabled`), true);
    assert.equal(await evaluate(`${node('#cloud-new-folder')}.disabled`), true);

    await click('#cloud-refresh');
    const newest = revision(4);
    const refreshed = await find('/api/cloud/profiles', pending + 1);
    assert.equal(refreshed, pending + 1, '手动恢复先读取配置');
    await reply(refreshed, { profiles: [newest] });
    const capabilities = await find('/api/cloud/capabilities', refreshed + 1);
    await reply(capabilities, { profileId: newest.id, revision: newest.revision, capabilities: full });
    await list(await find('/api/cloud/list', capabilities + 1), newest, [{ ...photo, name: '已同步目录' }]);
    await wait(`${node('#cloud-items')}.textContent.includes('已同步目录')`);
    assert.equal(await evaluate(`${node('#cloud-new-folder')}.disabled`), false);
    assert.equal(await evaluate(`${node('#cloud-upload')}.disabled`), false);
  });

  await t.test('discards a search page from an updated revision and leaves recovery scoped to the connection', async () => {
    await open([local, git], full, [photo]);
    await input('#cloud-search', '照片');
    await click('#cloud-search-submit');
    const previous = await find('/api/cloud/list');
    const first = await find('/api/cloud/list', previous + 1);
    await list(first, local, [photo], 'search-next');
    const second = await find('/api/cloud/list', first + 1);
    await list(second, { ...local, revision: 'search-new' }, [{ ...photo, name: '照片更新' }]);
    const refresh = await find('/api/cloud/profiles', second + 1);
    assert.doesNotMatch(await text('#cloud-items'), /照片/);
    await input('#cloud-connection', git.id, 'change');
    const caps = await find('/api/cloud/capabilities', refresh + 1);
    assert.equal(await evaluate(`calls[${refresh}].options.signal.aborted`), true);
    await reply(refresh, { profiles: [{ ...local, revision: 'search-new' }] });
    await reply(caps, { profileId: git.id, revision: git.revision, capabilities: full });
    await list(await find('/api/cloud/list', caps + 1), git, [folder]);
    await wait(`${node('#cloud-items')}.textContent.includes('资料 A')`);
    assert.equal(await evaluate(`${node('#cloud-connection')}.value`), git.id);
    assert.doesNotMatch(await text('#cloud-items'), /照片/);
  });

  await t.test('can retry recovery when refreshed connection capabilities fail to load', async () => {
    await open([local], full, [photo]);
    await click('#cloud-refresh');
    const first = await find('/api/cloud/list');
    const listing = await find('/api/cloud/list', first + 1);
    const updated = { ...local, revision: 'updated' };
    await list(listing, updated, []);
    const refresh = await find('/api/cloud/profiles', listing + 1);
    await reply(refresh, { profiles: [updated] });
    const caps = await find('/api/cloud/capabilities', refresh + 1);
    await reply(caps, { error: '连接暂时不可用' }, 502);
    await wait(`${node('#cloud-status')}.textContent.includes('请手动刷新')`);
    assert.equal(await evaluate(`${node('#cloud-new-folder')}.disabled`), true);
    assert.equal(await evaluate(`${node('#cloud-upload')}.disabled`), true);
    await click('#cloud-refresh');
    const retry = await find('/api/cloud/profiles', caps + 1);
    await reply(retry, { profiles: [updated] });
    const retriedCaps = await find('/api/cloud/capabilities', retry + 1);
    await reply(retriedCaps, { profileId: updated.id, revision: updated.revision, capabilities: full });
    await list(await find('/api/cloud/list', retriedCaps + 1), updated, []);
    await wait(`!${node('#cloud-new-folder')}.disabled`);
    assert.equal(await evaluate(`${node('#cloud-upload')}.disabled`), false);
  });

  await t.test('manually recovers from failed drift sync when the old profile has been removed', async () => {
    await open([local, git], full, [folder]);
    await click(fileAction('open'));
    const nested = await find('/api/cloud/list', (await find('/api/cloud/list')) + 1);
    await list(nested, local, [photo], 'old-cursor');
    await wait(`${node('#cloud-items')}.textContent.includes('照片')`);
    await click('#cloud-refresh');
    const listing = await find('/api/cloud/list', nested + 1);
    await list(listing, { ...local, revision: 'r2' }, []);
    const refresh = await find('/api/cloud/profiles', listing + 1);
    await reply(refresh, { error: '配置暂时不可用' }, 502);
    await wait(`${node('#cloud-status')}.textContent.includes('同步管理配置失败')`);
    assert.equal(await evaluate(`${node('#cloud-upload')}.disabled`), true);
    await click('#cloud-refresh');
    const retry = await find('/api/cloud/profiles', refresh + 1);
    assert.equal(retry, refresh + 1);
    await reply(retry, { profiles: [git] });
    const caps = await find('/api/cloud/capabilities', retry + 1);
    await reply(caps, { profileId: git.id, revision: git.revision, capabilities: full });
    const root = await find('/api/cloud/list', caps + 1);
    const query = (await url(root)).searchParams;
    assert.equal(query.get('id'), git.id);
    assert.equal(query.get('prefix'), '');
    assert.equal(query.has('cursor'), false);
    await list(root, git, []);
    await wait(`!${node('#cloud-upload')}.disabled`);
  });

  await t.test('refresh retries a failed initial capability request', async () => {
    await evaluate('start()');
    await reply(await find('/api/cloud/profiles'), { profiles: [local] });
    const caps = await find('/api/cloud/capabilities');
    await click('#cloud-refresh');
    assert.equal(await evaluate('calls.length'), caps + 1, '能力读取在途时不重复请求');
    await reply(caps, { error: '连接暂时不可用' }, 502);
    await wait(`${node('#cloud-status')}.textContent.includes('读取连接失败')`);
    await click('#cloud-refresh');
    const retry = await find('/api/cloud/profiles', caps + 1);
    await reply(retry, { profiles: [local] });
    const fresh = await find('/api/cloud/capabilities', retry + 1);
    await reply(fresh, { profileId: local.id, revision: local.revision, capabilities: full });
    await list(await find('/api/cloud/list', fresh + 1), local, []);
    await wait(`!${node('#cloud-new-folder')}.disabled`);
  });

  for (const pendingCapabilities of [false, true]) {
    await t.test(`reloads an edited revision through fresh activation with ${pendingCapabilities ? 'pending capabilities' : 'a nested directory'}`, async () => {
      let oldCaps;
      if (pendingCapabilities) {
        await evaluate('start()');
        await reply(await find('/api/cloud/profiles'), { profiles: [local] });
        oldCaps = await find('/api/cloud/capabilities');
      } else {
        await open([local], full, [folder]);
        await click(fileAction('open'));
        const nested = await find('/api/cloud/list', (await find('/api/cloud/list')) + 1);
        await list(nested, local, [photo], 'old-cursor');
        await wait(`${node('#cloud-items')}.textContent.includes('照片')`);
      }
      const start = await evaluate('calls.length');
      await click('#cloud-edit');
      await input('#cloud-name', '保留草稿');
      await click('#cloud-profile-reload');
      const reload = await find('/api/cloud/profiles', start);
      const fresh = { ...local, revision: 'reloaded-r2' };
      await reply(reload, { profiles: [fresh] });
      await wait(`${node('#cloud-profile-error')}.textContent.includes('已载入最新')`);
      assert.equal(await evaluate(`${node('#cloud-name')}.value`), '保留草稿');
      await click('#cloud-profile-cancel');
      if (pendingCapabilities) {
        await reply(oldCaps, { profileId: local.id, revision: local.revision, capabilities: full });
        assert.equal(await evaluate(`calls[${oldCaps}].options.signal.aborted`), true);
        assert.equal(await evaluate(`calls.slice(${start}).some(call => call.url.startsWith('/api/cloud/list'))`), false);
      }
      await dispatchUpload('不应上传.txt');
      assert.equal(await evaluate(`calls.slice(${start}).some(call => call.url === '/api/cloud/upload')`), false);
      assert.equal(await evaluate(`${node('#cloud-upload')}.disabled`), true);
      assert.doesNotMatch(await text('#cloud-items'), /照片/);

      const caps = await find('/api/cloud/capabilities', reload + 1);
      await reply(caps, { profileId: fresh.id, revision: fresh.revision, capabilities: full });
      const root = await find('/api/cloud/list', caps + 1);
      assert.equal((await url(root)).searchParams.get('prefix'), '');
      assert.equal((await url(root)).searchParams.has('cursor'), false);
      await dispatchUpload('目录未就绪.txt');
      assert.equal(await evaluate(`calls.slice(${start}).some(call => call.url === '/api/cloud/upload')`), false);
      await list(root, fresh, []);
      await wait(`!${node('#cloud-upload')}.disabled`);
      await dispatchUpload('新根上传.txt');
      const upload = await find('/api/cloud/upload', root + 1);
      assert.deepEqual(await evaluate(`['profileId', 'revision', 'prefix'].map(key => calls[${upload}].options.body.get(key))`),
        [fresh.id, fresh.revision, '']);
    });
  }

  await t.test('file, controls and open dialogs fit at 1440, 780, 390 and 320 pixels', async () => {
    await open([local], full, [{ ...photo, name: '长文件名'.repeat(70) }, folder]);
    const fits = 'document.documentElement.scrollWidth <= innerWidth';
    for (const width of [1440, 780, 390, 320]) {
      await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
      await click('#cloud-grid');
      assert.ok(await evaluate(fits), `grid overflow at ${width}px`);
      await click('#cloud-list');
      assert.ok(await evaluate(fits), `list overflow at ${width}px`);
      await click('#cloud-edit');
      assert.ok(await evaluate(`${node('#cloud-profile-dialog')}.scrollWidth <= ${node('#cloud-profile-dialog')}.clientWidth`),
        `profile dialog overflow at ${width}px`);
      await click('#cloud-profile-cancel');
    }
  });
});
