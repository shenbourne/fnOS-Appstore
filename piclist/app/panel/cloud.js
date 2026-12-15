(function () {
  'use strict';

  const providers = [
    {
      id: 'aws-s3-plist', label: 'Amazon S3',
      fields: [
        ['bucketName', '存储桶', 'text', ''],
        ['region', '区域', 'text', 'auto'],
        ['endpoint', 'Endpoint', 'url', ''],
        ['baseDir', '根目录', 'path', ''],
        ['pathStyleAccess', 'Path style 访问', 'checkbox', false],
        ['rejectUnauthorized', '验证 TLS 证书', 'checkbox', true],
        ['acl', 'ACL（可选）', 'text', '']
      ],
      secrets: [['accessKeyID', 'Access Key ID'], ['secretAccessKey', 'Secret Access Key'], ['sessionToken', 'Session Token'], ['proxy', '代理地址']],
      required: ['bucketName', 'accessKeyID', 'secretAccessKey']
    },
    {
      id: 'github', label: 'GitHub',
      fields: [['repo', '仓库（owner/repo）', 'text', ''], ['branch', '分支', 'text', 'main'], ['baseDir', '目录', 'path', ''], ['webPath', '公开路径', 'path', '']],
      secrets: [['token', '访问令牌']], required: ['repo', 'token', 'branch']
    },
    {
      id: 'local', label: '本地目录',
      fields: [['baseDir', '绝对根目录', 'absolutePath', ''], ['webPath', '公开路径', 'path', '']],
      secrets: [], required: ['baseDir']
    },
    {
      id: 'webdavplist', label: 'WebDAV',
      fields: [
        ['host', '服务地址', 'url', ''], ['username', '用户名', 'text', ''],
        ['baseDir', '根目录', 'path', '/'], ['webPath', '公开路径', 'path', ''],
        ['authType', '认证方式', 'select', 'basic', [['basic', 'Basic'], ['digest', 'Digest']]]
      ],
      secrets: [['password', '密码']], required: ['host']
    },
    {
      id: 'sftpplist', label: 'SFTP',
      fields: [
        ['host', '主机', 'text', ''], ['port', '端口', 'number', 22], ['username', '用户名', 'text', ''],
        ['hostFingerprint', '主机密钥指纹（可选）', 'fingerprint', ''],
        ['baseDir', '绝对根目录', 'absolutePath', '/'], ['webPath', '公开路径', 'path', '']
      ],
      secrets: [['password', '密码'], ['privateKey', '私钥'], ['passphrase', '私钥口令']],
      required: ['host', 'username']
    }
  ];
  const providerById = new Map(providers.map(provider => [provider.id, provider]));
  const statusNames = { running: '传输中', succeeded: '已完成', partial: '部分完成', failed: '失败', cancelled: '已取消', interrupted: '已中断' };
  const imageTypes = /\.(?:avif|bmp|gif|jpe?g|png|svg|webp)(?:$|\?)/i;
  const sshFingerprint = /^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/;
  const escapeHtml = value => String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const escapeMarkdown = value => String(value).replace(/[\\[\]]/g, '\\$&');
  const abortError = () => Object.assign(new Error('操作已取消'), { name: 'AbortError' });
  const isAbort = error => error?.name === 'AbortError';
  const errorText = error => typeof error === 'string' ? error : error?.message || '';
  const isRevisionConflict = error => error?.status === 409 &&
    /^管理配置(?:或文件身份)?已变化(?:，|$)/u.test(errorText(error));

  function template() {
    return `<div id="cloud-app">
      <div class="page-heading">
        <div><p class="eyebrow">CLOUD / 03</p><h1>云端相册</h1><p id="cloud-subtitle" class="muted">管理存储服务中的真实文件，与上传记录分开。</p></div>
        <div class="history-modes cloud-heading-actions" role="group" aria-label="云端相册操作">
          <button id="cloud-refresh" class="secondary" type="button">刷新</button>
          <button id="cloud-upload" class="secondary" type="button">上传</button>
          <button id="cloud-new-folder" class="secondary" type="button">新建目录</button>
        </div>
      </div>
      <div class="history-toolbar cloud-connection-toolbar">
        <select id="cloud-connection" aria-label="管理配置"></select>
        <div class="history-card-actions" aria-label="管理配置操作">
          <button id="cloud-edit" class="text-button" type="button" title="编辑管理配置">编辑</button>
          <button id="cloud-test" class="text-button" type="button" title="测试连接">测试</button>
          <button id="cloud-duplicate" class="text-button" type="button" title="复制管理配置">复制</button>
          <button id="cloud-import" class="text-button" type="button" title="从上传配置导入">导入</button>
          <button id="cloud-delete-profile" class="text-button" type="button" title="删除管理配置">删除</button>
        </div>
      </div>
      <p id="cloud-connection-status" class="hint" role="status"></p>
      <nav id="cloud-breadcrumbs" class="history-pagination" aria-label="目录位置"></nav>
      <div class="history-toolbar cloud-search-toolbar">
        <input id="cloud-search" type="search" placeholder="搜索当前目录全部分页" aria-label="搜索当前目录">
        <div class="history-modes" role="group" aria-label="搜索">
          <button id="cloud-search-submit" class="secondary" type="button">搜索</button>
          <button id="cloud-search-cancel" class="secondary" type="button" disabled>取消</button>
        </div>
        <select id="cloud-copy-format" aria-label="复制链接格式"><option>URL</option><option>markdown</option><option>HTML</option></select>
      </div>
      <div class="history-toolbar cloud-mode-toolbar">
        <span></span>
        <div class="history-modes" role="group" aria-label="显示方式">
          <button id="cloud-grid" class="secondary" type="button" aria-pressed="true" aria-controls="cloud-items">网格</button>
          <button id="cloud-list" class="secondary" type="button" aria-pressed="false" aria-controls="cloud-items">列表</button>
        </div>
      </div>
      <p id="cloud-status" role="status" class="hint" tabindex="-1"></p>
      <div id="cloud-empty" class="empty" hidden>
        <span>◎</span><p>还没有管理配置。新建连接，或从已有上传配置导入。</p>
        <button id="cloud-new" class="primary" type="button">新建管理配置</button>
        <button id="cloud-empty-import" class="secondary" type="button">从上传配置导入</button>
      </div>
      <div id="cloud-files" class="history-list history-list-compat"><div id="cloud-items" class="history-items" data-mode="grid"></div></div>
      <div class="history-pagination" role="group" aria-label="云端文件分页">
        <button id="cloud-prev" class="secondary" type="button" disabled>上一页</button>
        <span id="cloud-page" aria-hidden="true"></span>
        <button id="cloud-next" class="secondary" type="button" disabled>下一页</button>
      </div>
      <div class="section-heading"><h2>传输任务</h2><button id="cloud-jobs-refresh" class="text-button" type="button">刷新任务</button></div>
      <div id="cloud-jobs" class="queue" aria-live="polite"></div>
      <input id="cloud-upload-input" type="file" multiple hidden aria-label="选择要上传的文件">
      <dialog id="cloud-profile-dialog" class="history-dialog" aria-labelledby="cloud-profile-title">
        <h2 id="cloud-profile-title">管理配置</h2>
        <p id="cloud-profile-note" class="hint" role="status" hidden></p>
        <form id="cloud-profile-form">
          <div class="field"><label for="cloud-name">配置名称</label><input id="cloud-name" maxlength="120" required></div>
          <div class="field"><label for="cloud-provider">图床类型</label><select id="cloud-provider"></select></div>
          <div id="cloud-fields"></div>
          <div class="field"><label for="cloud-public-url">公开地址（可选）</label><input id="cloud-public-url" type="url" placeholder="https://files.example"></div>
          <p id="cloud-profile-error" class="history-error" role="alert"></p>
          <div class="history-dialog-actions">
            <button id="cloud-profile-cancel" class="secondary" type="button">取消</button>
            <button id="cloud-profile-reload" class="secondary" type="button">载入最新</button>
            <button id="cloud-profile-save" class="primary" type="submit">保存配置</button>
          </div>
        </form>
      </dialog>
      <dialog id="cloud-operation-dialog" class="history-dialog" aria-labelledby="cloud-operation-title">
        <h2 id="cloud-operation-title"></h2><p id="cloud-operation-detail"></p>
        <form id="cloud-operation-form">
          <div id="cloud-operation-target-field" class="field"><label for="cloud-operation-target">目标</label><input id="cloud-operation-target" maxlength="4096"></div>
          <label id="cloud-operation-recursive-field" class="field" hidden><input id="cloud-operation-recursive" type="checkbox"> 我确认递归删除该目录及其中的全部文件</label>
          <p id="cloud-operation-error" class="history-error" role="alert"></p>
          <div class="history-dialog-actions">
            <button id="cloud-operation-cancel" class="secondary" type="button">取消</button>
            <button id="cloud-operation-submit" class="history-danger" type="submit">确认</button>
          </div>
        </form>
      </dialog>
      <dialog id="cloud-import-dialog" class="history-dialog" aria-labelledby="cloud-import-title">
        <h2 id="cloud-import-title">从上传配置导入</h2>
        <p class="hint">导入只复制连接参数；导入后请核对账号、区域、endpoint、桶／仓库／根目录和公开地址。</p>
        <form id="cloud-import-form">
          <div class="field"><label for="cloud-import-profile">上传配置</label><select id="cloud-import-profile"></select></div>
          <div class="field"><label for="cloud-import-name">管理配置名称</label><input id="cloud-import-name" maxlength="120"></div>
          <p id="cloud-import-error" class="history-error" role="alert"></p>
          <div class="history-dialog-actions">
            <button id="cloud-import-cancel" class="secondary" type="button">取消</button>
            <button id="cloud-import-submit" class="primary" type="submit">导入配置</button>
          </div>
        </form>
      </dialog>
      <dialog id="cloud-preview" class="history-dialog" aria-labelledby="cloud-preview-title">
        <div class="history-dialog-header"><h2 id="cloud-preview-title"></h2><form method="dialog"><button class="secondary" type="submit" autofocus>关闭</button></form></div>
        <div id="cloud-preview-image" class="history-preview-image"><img alt=""></div>
      </dialog>
    </div>`;
  }

  function create({ api, copy, toast }) {
    if (typeof api !== 'function') throw new TypeError('PicListCloud requires api');
    const safeToast = typeof toast === 'function' ? toast : () => {};
    const safeCopy = typeof copy === 'function' ? copy : async () => {};
    let root, ui = {};
    let profiles = [];
    let selectedId = null;
    let capabilities = null;
    let items = [];
    let jobs = [];
    let currentPrefix = '';
    let currentResult = null;
    let directoryOutdated = false;
    let profilesRefreshFailed = false;
    const maxDirectoryRetries = 2;
    let cursorTrail = [null];
    let cursorIndex = 0;
    let generation = 0;
    let listController = null;
    let searchController = null;
    let testController = null;
    let jobController = null;
    let pendingUploads = [];
    const uploadControllers = new Set();
    let searching = false;
    let searchSerial = 0;
    let lastListItems = [];
    let profileEditing = null;
    let profileDirty = false;
    let profileSaving = false;
    let profileSerial = 0;
    let profileController = null;
    let profilesController = null;
    let importProfiles = new Map();
    let importController = null;
    let importSubmitController = null;
    let importSerial = 0;
    let operationMode = null;
    let operationItem = null;
    let operationConfirmation = null;
    let operationController = null;
    let operationSerial = 0;
    let lastFocus = null;
    let boundRoot = null;

    const byId = id => document.getElementById(id);
    const setText = (id, value) => { const element = byId(id); if (element) element.textContent = value || ''; };
    const setStatus = value => { setText('cloud-status', value); };
    const jsonOptions = (method, value, signal) => ({
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
      ...(signal ? { signal } : {})
    });

    async function request(path, options = {}) {
      try {
        const result = await api(path, options);
        if (options.signal?.aborted) throw abortError();
        return result;
      } catch (error) {
        if (options.signal?.aborted) throw abortError();
        throw error;
      }
    }

    function ensureRoot() {
      root = byId('cloud-view');
      if (!root) {
        const main = document.querySelector('main') || document.body;
        root = document.createElement('section');
        root.id = 'cloud-view';
        root.className = 'view';
        main.append(root);
      }
      root.querySelector('#cloud-app')?.remove();
      root.insertAdjacentHTML('beforeend', template());
      ui = {};
      root.querySelectorAll('[id]').forEach(element => { ui[element.id.replace(/^cloud-/, '').replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = element; });
      bindRoot();
      bind();
    }

    function bindRoot() {
      if (boundRoot === root) return;
      boundRoot = root;
      root.addEventListener('dragover', event => {
        if (capabilities?.upload) event.preventDefault();
      });
      root.addEventListener('drop', event => {
        if (!capabilities?.upload) return;
        event.preventDefault();
        uploadFiles([...event.dataTransfer?.files || []]);
      });
    }

    function bind() {
      ui.refresh.addEventListener('click', () => {
        if (directoryOutdated) {
          if (!listController) refreshProfiles(captureJobScope());
        } else if (profilesRefreshFailed) {
          refreshProfiles(captureJobScope(), { reloadDirectory: true });
        } else loadPage(null, { resetTrail: true });
      });
      ui.upload.addEventListener('click', () => { if (!ui.upload.disabled) ui.uploadInput.click(); });
      ui.uploadInput.addEventListener('change', () => uploadFiles([...ui.uploadInput.files]));
      ui.newFolder.addEventListener('click', () => openItemDialog('createFolder'));
      ui.connection.addEventListener('change', switchConnection);
      ui.edit.addEventListener('click', () => openProfile(selectedProfile()));
      ui.duplicate.addEventListener('click', openDuplicate);
      ui.import.addEventListener('click', openImport);
      ui.emptyImport.addEventListener('click', openImport);
      ui.deleteProfile.addEventListener('click', openDeleteProfile);
      ui.test.addEventListener('click', testConnection);
      ui.new.addEventListener('click', () => openProfile(null));
      ui.searchSubmit.addEventListener('click', startSearch);
      ui.searchCancel.addEventListener('click', cancelSearch);
      ui.search.addEventListener('keydown', event => {
        if (event.key === 'Enter') { event.preventDefault(); startSearch(); }
      });
      ui.grid.addEventListener('click', () => setMode('grid'));
      ui.list.addEventListener('click', () => setMode('list'));
      ui.prev.addEventListener('click', () => movePage(-1));
      ui.next.addEventListener('click', () => movePage(1));
      ui.jobsRefresh.addEventListener('click', () => loadJobs(generation));
      ui.profileCancel.addEventListener('click', () => closeProfile(true));
      ui.profileReload.addEventListener('click', reloadProfile);
      ui.profileForm.addEventListener('submit', saveProfile);
      ui.fields.addEventListener('input', dirtyProfile);
      ui.fields.addEventListener('change', dirtyProfile);
      ui.name.addEventListener('input', dirtyProfile);
      ui.publicUrl.addEventListener('input', dirtyProfile);
      ui.provider.addEventListener('change', () => { dirtyProfile(); renderFields(); });
      ui.profileDialog.addEventListener('cancel', event => {
        if (profileDirty && !window.confirm('有未保存的管理配置修改，确定放弃？')) event.preventDefault();
      });
      ui.profileDialog.addEventListener('close', () => {
        if (ui.profileDialog.open) return;
        invalidateProfileRequest();
        profileEditing = null;
        profileDirty = false;
      });
      ui.operationCancel.addEventListener('click', () => closeOperation());
      ui.operationDialog.addEventListener('close', () => {
        if (!ui.operationDialog.open) closeOperation();
      });
      ui.operationRecursive.addEventListener('change', updateOperationSubmit);
      ui.operationForm.addEventListener('submit', submitOperation);
      ui.importCancel.addEventListener('click', closeImport);
      ui.importDialog.addEventListener('close', () => {
        if (ui.importDialog.open) return;
        invalidateImportRequests();
      });
      ui.importForm.addEventListener('submit', submitImport);
      ui.preview.addEventListener('close', () => { if (lastFocus?.isConnected) lastFocus.focus(); });
      ui.preview.querySelector('img').addEventListener('error', () => {
        ui.preview.querySelector('img').alt = '无法加载预览';
      });
    }

    function begin() {
      const token = ++generation;
      stopSearch();
      listController?.abort();
      testController?.abort();
      jobController?.abort();
      abortAllUploads();
      abortProfilesRefresh();
      profilesRefreshFailed = false;
      invalidateProfileRequest();
      closeOperation();
      invalidateImportRequests();
      listController = testController = jobController = null;
      return token;
    }

    function isCurrent(token) {
      return token === generation;
    }

    function stopSearch({ restore = false } = {}) {
      searchController?.abort();
      searchController = null;
      searchSerial++;
      searching = false;
      if (ui.searchCancel) ui.searchCancel.disabled = true;
      if (ui.searchSubmit) ui.searchSubmit.disabled = !selectedId || !capabilities?.list || directoryOutdated;
      if (restore) {
        items = lastListItems.slice();
        renderItems();
      }
      if (ui.prev) renderPagination();
    }

    function abortAllUploads() {
      for (const controller of uploadControllers) controller.abort();
      uploadControllers.clear();
      pendingUploads = [];
      if (ui.uploadInput) ui.uploadInput.value = '';
      if (ui.jobs) renderJobs();
    }

    function invalidateProfileRequest() {
      profileSerial++;
      profileController?.abort();
      profileController = null;
      setProfileBusy(false);
    }

    function setProfileBusy(busy) {
      profileSaving = Boolean(busy);
      if (ui.profileSave) ui.profileSave.disabled = profileSaving;
    }

    function abortProfilesRefresh() {
      profilesController?.abort();
      profilesController = null;
    }

    function invalidateOperationRequest() {
      operationSerial++;
      operationController?.abort();
      operationController = null;
    }

    function invalidateImportRequests() {
      importSerial++;
      importController?.abort();
      importController = null;
      importSubmitController?.abort();
      importSubmitController = null;
    }

    function selectedProfile() {
      return profiles.find(profile => profile.id === selectedId) || null;
    }

    function renderConnections() {
      ui.connection.replaceChildren();
      for (const profile of profiles) {
        const option = document.createElement('option');
        option.value = profile.id;
        option.textContent = `${profile.name} · ${providerById.get(profile.provider)?.label || profile.provider}`;
        ui.connection.append(option);
      }
      if (selectedId && profiles.some(profile => profile.id === selectedId)) ui.connection.value = selectedId;
      ui.connection.disabled = !profiles.length;
      ui.empty.hidden = Boolean(profiles.length);
      ui.files.hidden = !profiles.length;
    }

    function renderCapabilities() {
      const has = Boolean(selectedId);
      const profile = selectedProfile();
      const fingerprintMissing = profile?.provider === 'sftpplist' && !sshFingerprint.test(String(profile.values?.hostFingerprint || ''));
      ui.upload.disabled = !has || !capabilities?.upload || directoryOutdated;
      renderOperationControls();
      ui.search.disabled = !has || !capabilities?.list || directoryOutdated;
      ui.searchSubmit.disabled = ui.search.disabled;
      ui.edit.disabled = !has;
      ui.test.disabled = !has || fingerprintMissing;
      ui.upload.title = has && !capabilities?.upload ? '当前存储不支持上传' : '';
      ui.newFolder.title = has && !capabilities?.createFolder ? '当前存储不支持新建目录' : '';
      ui.test.title = fingerprintMissing ? 'SFTP 需要有效的 SHA256 主机密钥指纹' : '';
      if (fingerprintMissing) {
        ui.connectionStatus.textContent = 'SFTP 尚未配置有效的主机密钥指纹；请编辑配置后重试。';
      }
      if (has && !capabilities?.list) setStatus('当前连接不支持浏览文件；已明确显示该限制，不会用本机上传记录代替远端列表。');
    }

    function canCreateFolder() {
      const profile = selectedProfile();
      return Boolean(profile && !profilesController && !directoryOutdated && capabilities?.createFolder &&
        (!capabilities.list || (currentResult?.profileId === profile.id && currentResult.revision === profile.revision)));
    }

    function isProfileOperation(mode) {
      return mode === 'duplicate' || mode === 'delete-profile';
    }

    function renderOperationControls() {
      ui.newFolder.disabled = !canCreateFolder();
      ui.duplicate.disabled = ui.deleteProfile.disabled = !selectedId || Boolean(profilesController);
      if (operationController) return;
      if (operationMode === 'item:createFolder') ui.operationSubmit.disabled = ui.newFolder.disabled;
      if (isProfileOperation(operationMode)) ui.operationSubmit.disabled = ui.duplicate.disabled;
    }

    function updateSubtitle() {
      const profile = selectedProfile();
      setText('cloud-subtitle', profile ? `${profile.name} · ${providerById.get(profile.provider)?.label || profile.provider}` : '管理存储服务中的真实文件，与上传记录分开。');
    }

    async function open() {
      ensureRoot();
      const token = begin();
      profiles = [];
      selectedId = null;
      capabilities = null;
      items = [];
      currentPrefix = '';
      currentResult = null;
      directoryOutdated = false;
      cursorTrail = [null];
      cursorIndex = 0;
      jobs = [];
      renderConnections();
      renderItems();
      renderJobs();
      renderBreadcrumbs();
      renderCapabilities();
      setText('cloud-connection-status', '正在读取管理配置…');
      setStatus('正在加载…');
      const controller = new AbortController();
      profilesController = controller;
      try {
        const response = await request('/api/cloud/profiles', { signal: controller.signal });
        if (!isCurrent(token)) return;
        profiles = Array.isArray(response?.profiles) ? response.profiles : [];
        selectedId = profiles[0]?.id || null;
        renderConnections();
        updateSubtitle();
        if (!profiles.length) {
          setText('cloud-connection-status', '尚未配置云端连接');
          setStatus('请新建管理配置或从上传配置导入。');
          renderCapabilities();
          return;
        }
        await activate(selectedId);
      } catch (error) {
        if (!isAbort(error) && isCurrent(token)) {
          setStatus(error.message);
          setText('cloud-connection-status', '无法读取管理配置');
          safeToast(error.message, true);
        }
      } finally {
        if (profilesController === controller) profilesController = null;
      }
    }

    async function activate(id, { preserveLocalJobs = false, recoveringDirectory = false, revisionRetries = maxDirectoryRetries } = {}) {
      const token = begin();
      selectedId = id;
      capabilities = null;
      items = [];
      lastListItems = [];
      currentPrefix = '';
      currentResult = null;
      directoryOutdated = recoveringDirectory;
      cursorTrail = [null];
      cursorIndex = 0;
      renderConnections();
      updateSubtitle();
      renderItems();
      renderBreadcrumbs();
      renderPagination();
      renderCapabilities();
      if (!id) {
        setText('cloud-connection-status', '尚未配置云端连接');
        setStatus('请新建管理配置或从上传配置导入。');
        return;
      }
      setText('cloud-connection-status', '正在测试权限与能力…');
      setStatus('正在加载连接能力…');
      const controller = new AbortController();
      listController = controller;
      const revision = selectedProfile()?.revision;
      try {
        const response = await request(`/api/cloud/capabilities?id=${encodeURIComponent(id)}`, { signal: controller.signal });
        if (!isCurrent(token) || controller.signal.aborted || selectedProfile()?.revision !== revision) return;
        if (response?.profileId !== id) throw new Error('连接能力响应与当前管理配置不匹配');
        if (response.revision !== revision) {
          await recoverDirectory({ token, profileId: id }, revisionRetries);
          return;
        }
        capabilities = response?.capabilities || {};
        if (!capabilities.list) directoryOutdated = false;
        renderCapabilities();
        if (!(selectedProfile()?.provider === 'sftpplist' &&
              !sshFingerprint.test(String(selectedProfile()?.values?.hostFingerprint || '')))) {
          setText('cloud-connection-status', '连接能力已读取');
        }
        loadJobs(token, { preserveLocalJobs });
        if (!capabilities.list) {
          setStatus('当前连接不支持列出远端文件。');
          return;
        }
        await loadPage(null, { token, resetTrail: true, revisionRetries });
      } catch (error) {
        if (!isAbort(error) && isCurrent(token)) {
          directoryOutdated = true;
          setText('cloud-connection-status', error.message);
          setStatus(`读取连接失败：${error.message}。请手动刷新后重试。`);
          safeToast(error.message, true);
        }
      } finally {
        if (listController === controller) listController = null;
      }
    }

    async function switchConnection() {
      const wanted = ui.connection.value;
      if (wanted === selectedId) return;
      if (isDirty()) {
        if (!window.confirm('有未保存的修改，确定切换管理连接并放弃？')) {
          ui.connection.value = selectedId || '';
          safeToast('已保留未保存的修改');
          return;
        }
        closeProfile(true);
      }
      await activate(wanted);
    }

    function openProfile(profile, { importNote = false } = {}) {
      if (!profile && !profileByIdAllowed()) return;
      invalidateProfileRequest();
      setProfileBusy(false);
      profileEditing = profile ? { ...profile, values: { ...(profile.values || {}) } } : null;
      profileDirty = !profile;
      setText('cloud-profile-title', profile ? '编辑管理配置' : '新建管理配置');
      setText('cloud-profile-error', '');
      ui.name.value = profile?.name || '';
      ui.publicUrl.value = profile?.publicUrl || '';
      ui.provider.replaceChildren();
      for (const provider of providers) {
        const option = document.createElement('option');
        option.value = provider.id;
        option.textContent = provider.label;
        ui.provider.append(option);
      }
      ui.provider.value = profile?.provider || 'local';
      ui.provider.disabled = Boolean(profile);
      ui.profileNote.hidden = !importNote;
      ui.profileNote.textContent = importNote ? '已从上传配置复制参数。请核对账号、区域、endpoint、桶／仓库／根目录和公开地址，再保存。' : '';
      renderFields();
      if (!ui.profileDialog.open) ui.profileDialog.showModal();
      ui.name.focus();
    }

    function profileByIdAllowed() {
      return true;
    }

    function renderFields() {
      const schema = providerById.get(ui.provider.value);
      ui.fields.replaceChildren();
      if (!schema) return;
      const values = profileEditing?.provider === schema.id ? profileEditing.values || {} : {};
      for (const [key, label, type, defaultValue, choices] of schema.fields) {
        const field = document.createElement('div');
        field.className = 'field';
        const id = `cloud-field-${key}`;
        const caption = document.createElement('label');
        caption.htmlFor = id;
        caption.textContent = label;
        field.append(caption);
        let control;
        if (type === 'checkbox') {
          control = document.createElement('input');
          control.type = 'checkbox';
          control.checked = Object.hasOwn(values, key) ? Boolean(values[key]) : Boolean(defaultValue);
        } else if (type === 'select') {
          control = document.createElement('select');
          for (const [value, text] of choices || []) control.append(new Option(text, value));
          control.value = Object.hasOwn(values, key) ? values[key] : defaultValue;
        } else {
          control = document.createElement('input');
          control.type = type === 'number' ? 'number' : type === 'url' ? 'url' : 'text';
          control.value = Object.hasOwn(values, key) ? values[key] : defaultValue;
          if (type === 'number') { control.min = '1'; control.max = '65535'; }
          if (type === 'absolutePath') control.placeholder = '/absolute/path';
          if (type === 'fingerprint') control.placeholder = 'SHA256:<43 位标准 Base64>';
        }
        control.id = id;
        control.name = key;
        control.dataset.kind = type;
        field.append(control);
        if (type === 'fingerprint') {
          const hint = document.createElement('p');
          hint.className = 'hint';
          hint.textContent = 'OpenSSH 主机密钥指纹，格式为 SHA256: 加 43 位标准 Base64，无等号。为空时禁止连接测试。';
          field.append(hint);
        }
        ui.fields.append(field);
      }
      for (const [key, label] of schema.secrets) {
        const saved = values[key] && typeof values[key] === 'object' && values[key].hasSecret;
        const field = document.createElement('div');
        field.className = 'field';
        const id = `cloud-field-${key}`;
        const caption = document.createElement('label');
        caption.htmlFor = id;
        caption.textContent = label;
        field.append(caption);
        const control = document.createElement('input');
        control.type = 'password';
        control.id = id;
        control.name = key;
        control.autocomplete = 'new-password';
        control.placeholder = saved ? '已保存（留空则不修改）' : '';
        control.dataset.secret = 'true';
        control.dataset.saved = saved ? 'true' : 'false';
        field.append(control);
        if (saved) {
          const hint = document.createElement('p');
          hint.className = 'hint';
          hint.textContent = '已保存安全值；界面不会回显密钥，留空保持不变。';
          field.append(hint);
        }
        ui.fields.append(field);
      }
    }

    function dirtyProfile() {
      if (profileEditing !== null || profileDirty) profileDirty = true;
    }

    function profilePayload() {
      const schema = providerById.get(ui.provider.value);
      if (!schema) throw new Error('请选择图床类型');
      const values = {};
      for (const [key, , type] of schema.fields) {
        const control = ui.fields.querySelector(`[name="${key}"]`);
        if (!control) continue;
        values[key] = type === 'checkbox' ? Boolean(control.checked)
          : type === 'number' ? Number(control.value)
            : control.value;
      }
      for (const [key] of schema.secrets) {
        const control = ui.fields.querySelector(`[name="${key}"]`);
        if (control?.value) values[key] = control.value;
      }
      const name = ui.name.value.trim();
      if (!name) throw new Error('请填写配置名称');
      const missing = schema.required.filter(key => {
        if (values[key]) return false;
        return !(schema.secrets.some(([secret]) => secret === key) && profileEditing?.values?.[key]?.hasSecret);
      });
      if (missing.length) throw new Error(`请填写：${missing.map(key => [...schema.fields, ...schema.secrets].find(field => field[0] === key)?.[1] || key).join('、')}`);
      if (schema.id === 'sftpplist' && values.hostFingerprint && !sshFingerprint.test(values.hostFingerprint)) {
        throw new Error('主机密钥指纹格式不正确，应为 SHA256: 加 43 位标准 Base64，无等号');
      }
      const payload = {
        provider: schema.id, name, values, publicUrl: ui.publicUrl.value.trim()
      };
      if (profileEditing) {
        payload.id = profileEditing.id;
        payload.revision = profileEditing.revision;
      }
      return payload;
    }

    async function saveProfile(event) {
      event.preventDefault();
      if (profileSaving) return;
      setText('cloud-profile-error', '');
      let payload;
      try { payload = profilePayload(); }
      catch (error) { setText('cloud-profile-error', error.message); return; }
      invalidateProfileRequest();
      const token = generation;
      const serial = profileSerial;
      const controller = new AbortController();
      profileController = controller;
      const editing = profileEditing ? { id: profileEditing.id, revision: profileEditing.revision } : null;
      setProfileBusy(true);
      try {
        const response = await request('/api/cloud/profiles', {
          ...jsonOptions(editing ? 'PUT' : 'POST', payload),
          signal: controller.signal
        });
        if (!isCurrent(token) || serial !== profileSerial || controller.signal.aborted || !ui.profileDialog.open) return;
        if (editing && (!profileEditing || profileEditing.id !== editing.id || profileEditing.revision !== editing.revision)) return;
        const profile = response?.profile || response;
        if (!profile?.id) throw new Error('服务未返回管理配置');
        profiles = editing
          ? profiles.map(current => current.id === profile.id ? profile : current)
          : [profile, ...profiles.filter(current => current.id !== profile.id)];
        selectedId = profile.id;
        profileDirty = false;
        setProfileBusy(false);
        profileEditing = null;
        ui.profileDialog.close();
        renderConnections();
        updateSubtitle();
        safeToast('管理配置已保存');
        await activate(profile.id, { recoveringDirectory: Boolean(editing) });
      } catch (error) {
        if (isAbort(error)) return;
        if (!isCurrent(token) || serial !== profileSerial) return;
        setText('cloud-profile-error', error.message);
        if (error.status === 409 || /已变化|revision|版本/i.test(error.message)) {
          setText('cloud-profile-error', `${error.message}；草稿已保留，可载入最新版本后再次保存。`);
        }
      } finally {
        if (serial === profileSerial) {
          setProfileBusy(false);
        }
      }
    }

    async function reloadProfile() {
      if (!profileEditing) { setText('cloud-profile-error', '请先打开要编辑的配置'); return; }
      invalidateProfileRequest();
      const token = generation;
      const serial = profileSerial;
      const controller = new AbortController();
      profileController = controller;
      const editing = { id: profileEditing.id, revision: profileEditing.revision };
      setProfileBusy(true);
      setText('cloud-profile-error', '正在载入最新版本…');
      try {
        const response = await request('/api/cloud/profiles', { signal: controller.signal });
        if (!isCurrent(token) || serial !== profileSerial || controller.signal.aborted || !ui.profileDialog.open) return;
        if (!profileEditing || profileEditing.id !== editing.id || profileEditing.revision !== editing.revision) return;
        const latest = (response?.profiles || []).find(profile => profile.id === editing.id);
        if (!latest) throw new Error('该管理配置已被删除');
        const revisionChanged = selectedId === latest.id && selectedProfile()?.revision !== latest.revision;
        profiles = Array.isArray(response.profiles) ? response.profiles : [];
        profileEditing = { ...profileEditing, revision: latest.revision, provider: latest.provider };
        profileDirty = true;
        setText('cloud-profile-error', '已载入最新配置版本，当前草稿已保留，请再次保存。');
        if (revisionChanged) await activate(latest.id, { preserveLocalJobs: true, recoveringDirectory: true });
        else renderConnections();
      } catch (error) {
        if (!isAbort(error) && isCurrent(token) && serial === profileSerial) setText('cloud-profile-error', error.message);
      } finally {
        if (serial === profileSerial) {
          setProfileBusy(false);
        }
      }
    }

    function closeProfile(force = false) {
      if (!force && profileDirty && !window.confirm('有未保存的管理配置修改，确定放弃？')) return false;
      invalidateProfileRequest();
      profileDirty = false;
      profileEditing = null;
      if (ui.profileDialog?.open) ui.profileDialog.close();
      return true;
    }

    function openDuplicate() {
      const profile = selectedProfile();
      if (!profile || profilesController) return;
      showOperation({
        mode: 'duplicate', title: '复制管理配置',
        detail: `从「${profile.name}」复制一份独立配置；之后修改互不影响。`,
        label: '新配置名称', value: `${profile.name}（副本）`, submit: '复制'
      });
    }

    function openDeleteProfile() {
      const profile = selectedProfile();
      if (!profile || profilesController) return;
      showOperation({
        mode: 'delete-profile', title: '删除管理配置',
        detail: `删除「${profile.name}」？只删除本机管理配置，不会删除远端文件，也不改变默认上传目标。`,
        submit: '删除配置', danger: true
      });
    }

    function showOperation({ mode, title, detail, label, value = '', submit, danger = false, prefix }) {
      invalidateOperationRequest();
      operationMode = mode;
      operationItem = null;
      operationConfirmation = { ...captureJobScope(), revision: selectedProfile().revision, prefix };
      setText('cloud-operation-title', title);
      setText('cloud-operation-detail', detail);
      setText('cloud-operation-error', '');
      ui.operationTargetField.hidden = !label;
      const caption = ui.operationTargetField.querySelector('label');
      if (caption) caption.textContent = label || '目标';
      ui.operationTarget.value = value;
      ui.operationRecursiveField.hidden = true;
      ui.operationRecursive.checked = false;
      ui.operationSubmit.classList.toggle('history-danger', Boolean(danger));
      ui.operationSubmit.classList.toggle('primary', !danger);
      ui.operationSubmit.textContent = submit;
      ui.operationSubmit.disabled = false;
      if (!ui.operationDialog.open) ui.operationDialog.showModal();
      ui.operationCancel.focus();
    }

    function openItemDialog(action, item = null) {
      if (!selectedProfile() || !capabilities || directoryOutdated) return;
      const folder = item?.kind === 'folder';
      if (action === 'createFolder') {
        if (!canCreateFolder()) return;
        const prefix = currentPrefix;
        showOperation({ mode: 'item:createFolder', title: '新建文件夹', detail: `将在「${prefix || '根目录'}」中创建文件夹。`, label: '文件夹名称', submit: '创建', prefix });
        return;
      }
      if (action === 'rename') {
        showOperation({ mode: 'item:rename', title: '重命名', detail: `源路径：${item.path}。公开链接可能失效。`, label: '新名称', value: item.name, submit: '重命名' });
      } else if (action === 'move') {
        showOperation({ mode: 'item:move', title: '移动', detail: `源路径：${item.path}。请输入同一连接内的目标相对路径。链接可能失效。`, label: '目标路径', value: item.path, submit: '移动' });
      } else if (action === 'remove') {
        const recursive = capabilities?.recursiveDelete === true;
        showOperation({
          mode: 'item:remove', title: folder ? (recursive ? '递归删除文件夹' : '删除文件夹') : '删除文件',
          detail: folder
            ? (recursive ? `将删除「${item.path}」及其中全部子项，无法撤销。` : `将删除「${item.path}」；当前连接不支持递归删除，非空目录会被远端拒绝。`)
            : `将删除「${item.path}」，无法撤销。`,
          submit: '确认删除', danger: true
        });
      }
      operationItem = item;
      operationMode = `item:${action}`;
      if (action === 'remove' && folder && capabilities?.recursiveDelete === true) {
        ui.operationRecursiveField.hidden = false;
        ui.operationSubmit.disabled = true;
      }
    }

    function updateOperationSubmit() {
      if (operationMode === 'item:remove' && operationItem?.kind === 'folder') {
        ui.operationSubmit.disabled = capabilities?.recursiveDelete === true && !ui.operationRecursive.checked;
      }
    }

    function closeOperation() {
      invalidateOperationRequest();
      operationMode = null;
      operationItem = null;
      operationConfirmation = null;
      if (ui.operationDialog.open) ui.operationDialog.close();
    }

    async function submitOperation(event) {
      event.preventDefault();
      const confirmation = operationConfirmation;
      if (!confirmation || !operationMode || !ui.operationDialog.open || operationController) return;
      const mode = operationMode;
      const currentItem = operationItem;
      const configOperation = isProfileOperation(mode);
      const createFolder = mode === 'item:createFolder';
      const { profileId, revision, prefix } = confirmation;
      const sameProfile = () => isJobScopeCurrent(confirmation) && selectedProfile()?.revision === revision;
      if (!sameProfile() || (configOperation && profilesController) || (!configOperation && directoryOutdated)) return;
      if (createFolder && (prefix !== currentPrefix || !canCreateFolder())) return;
      const serial = operationSerial;
      const controller = new AbortController();
      operationController = controller;
      const valid = () => sameProfile() && serial === operationSerial && !controller.signal.aborted && ui.operationDialog.open;
      setText('cloud-operation-error', '');
      ui.operationSubmit.disabled = true;
      try {
        if (mode === 'duplicate') {
          const name = ui.operationTarget.value.trim();
          if (!name) throw new Error('请填写新配置名称');
          const response = await request('/api/cloud/profiles', jsonOptions('POST', {
            action: 'duplicate', id: profileId, revision, name
          }, controller.signal));
          if (!valid()) return;
          const duplicate = response?.profile || response;
          if (!duplicate?.id) throw new Error('服务未返回复制后的管理配置');
          profiles = [...profiles, duplicate];
          renderConnections();
          safeToast('已复制管理配置');
          closeOperation();
          return;
        }
        if (mode === 'delete-profile') {
          const response = await request('/api/cloud/profiles', jsonOptions('DELETE', { id: profileId, revision }, controller.signal));
          if (!valid()) return;
          if (!response?.ok) throw new Error('删除管理配置失败');
          profiles = profiles.filter(current => current.id !== profileId);
          closeOperation();
          safeToast('管理配置已删除，远端文件未受影响');
          await activate(profiles[0]?.id || null);
          return;
        }
        const action = mode.replace(/^item:/, '');
        const payload = { id: profileId, revision, action };
        if (createFolder) {
          payload.prefix = prefix;
          payload.target = ui.operationTarget.value.trim();
          if (!payload.target) throw new Error('请填写文件夹名称');
        } else {
          payload.item = itemIdentity(currentItem);
          if (action === 'rename' || action === 'move') {
            payload.target = ui.operationTarget.value.trim();
            if (!payload.target) throw new Error('请填写目标路径');
          }
          if (action === 'remove' && currentItem.kind === 'folder' && capabilities?.recursiveDelete === true) {
            if (!ui.operationRecursive.checked) throw new Error('请先确认递归删除');
            payload.recursive = true;
          }
        }
        const response = await request('/api/cloud/item', jsonOptions('POST', payload, controller.signal));
        if (!valid()) return;
        let job = response?.job || response;
        if (!job?.id) throw new Error('服务未返回任务');
        upsertJob(job);
        closeOperation();
        if (job.status === 'running') {
          job = await waitForJob(job.id, confirmation);
          if (!job) return;
        }
        if (job.status === 'succeeded') {
          safeToast('云端操作已完成');
          await loadPage(null, { resetTrail: true });
        } else {
          safeToast(jobErrorSummary(job) || `云端操作${statusNames[job.status] || '未完成'}`, true);
          if (createFolder && job.items?.some(item => item.error?.status === 409)) {
            if (job.items.some(item => isRevisionConflict(item.error))) await recoverDirectory(confirmation);
            else await refreshProfiles(confirmation);
          }
        }
      } catch (error) {
        if (isAbort(error) || !valid()) return;
        if ((createFolder || configOperation) && error.status === 409) {
          closeOperation();
          safeToast(error.message, true);
          if (isRevisionConflict(error)) await recoverDirectory(confirmation);
          else await refreshProfiles(confirmation);
        } else {
          operationController = null;
          setText('cloud-operation-error', error.message);
          ui.operationSubmit.disabled = false;
          renderOperationControls();
        }
      }
    }

    function openImport() {
      invalidateImportRequests();
      importProfiles = new Map();
      ui.importProfile.replaceChildren();
      setText('cloud-import-error', '');
      ui.importName.value = '';
      ui.importSubmit.disabled = true;
      if (!ui.importDialog.open) ui.importDialog.showModal();
      const token = generation;
      const serial = importSerial;
      importController = new AbortController();
      loadImportSources(importController.signal, { token, serial });
    }

    async function loadImportSources(signal, { token, serial }) {
      try {
        const state = await request('/api/state', { signal });
        if (signal.aborted || !isCurrent(token) || serial !== importSerial || !ui.importDialog.open) return;
        for (const provider of providers) {
          const source = (state?.providers || []).find(item => item.id === provider.id);
          for (const profile of source?.profiles || []) {
            if (!profile?._id) continue;
            const value = `${provider.id}::${profile._id}`;
            importProfiles.set(value, { provider: provider.id, profileId: profile._id, name: profile._configName || profile._id });
            ui.importProfile.append(new Option(`${provider.label} · ${profile._configName || profile._id}`, value));
          }
        }
        ui.importSubmit.disabled = !importProfiles.size;
        if (!importProfiles.size) setText('cloud-import-error', '没有可导入的已保存上传配置');
        else {
          const first = importProfiles.get(ui.importProfile.value);
          ui.importName.value = first?.name || '';
        }
      } catch (error) {
        if (!isAbort(error) && isCurrent(token) && serial === importSerial) setText('cloud-import-error', error.message);
      }
    }

    async function submitImport(event) {
      event.preventDefault();
      const source = importProfiles.get(ui.importProfile.value);
      if (!source) { setText('cloud-import-error', '请选择上传配置'); return; }
      if (ui.importSubmit.disabled) return;
      invalidateImportRequests();
      const token = generation;
      const serial = importSerial;
      const controller = new AbortController();
      importSubmitController = controller;
      setText('cloud-import-error', '');
      ui.importSubmit.disabled = true;
      try {
        const response = await request('/api/cloud/import', jsonOptions('POST', {
          provider: source.provider, profileId: source.profileId, name: ui.importName.value.trim() || source.name
        }, controller.signal));
        if (!isCurrent(token) || serial !== importSerial || controller.signal.aborted || !ui.importDialog.open) return;
        const profile = response?.profile || response;
        if (!profile?.id) throw new Error('服务未返回导入的管理配置');
        profiles = [profile, ...profiles.filter(current => current.id !== profile.id)];
        selectedId = profile.id;
        renderConnections();
        updateSubtitle();
        ui.importDialog.close();
        openProfile(profile, { importNote: true });
        activate(profile.id).catch(() => {});
      } catch (error) {
        if (!isAbort(error) && isCurrent(token) && serial === importSerial) setText('cloud-import-error', error.message);
      } finally {
        if (serial === importSerial) ui.importSubmit.disabled = false;
      }
    }

    function closeImport() {
      invalidateImportRequests();
      if (ui.importDialog?.open) ui.importDialog.close();
    }

    async function testConnection() {
      const profile = selectedProfile();
      if (!profile) return;
      if (profile.provider === 'sftpplist' && !sshFingerprint.test(String(profile.values?.hostFingerprint || ''))) {
        ui.connectionStatus.textContent = 'SFTP 尚未配置有效的主机密钥指纹；请编辑配置后重试。';
        safeToast('请先填写有效的 SFTP 主机密钥指纹', true);
        return;
      }
      testController?.abort();
      testController = new AbortController();
      const controller = testController;
      ui.connectionStatus.textContent = '正在测试连接…';
      try {
        const result = await request('/api/cloud/test', jsonOptions('POST', {
          id: profile.id, revision: profile.revision
        }, controller.signal));
        if (controller.signal.aborted || selectedId !== profile.id || selectedProfile()?.revision !== profile.revision) return;
        const count = result?.capabilities ? Object.values(result.capabilities).filter(value => value === true).length : 0;
        ui.connectionStatus.textContent = `连接正常，延迟 ${result?.latencyMs ?? 0} ms；可执行能力 ${count} 项`;
        safeToast('连接测试成功');
      } catch (error) {
        if (!isAbort(error) && selectedId === profile.id && selectedProfile()?.revision === profile.revision) {
          ui.connectionStatus.textContent = `连接失败：${error.message}`;
          safeToast(error.message, true);
        }
      }
    }

    function renderBreadcrumbs() {
      ui.breadcrumbs.replaceChildren();
      const rootButton = document.createElement('button');
      rootButton.type = 'button';
      rootButton.className = 'text-button';
      rootButton.textContent = '根目录';
      rootButton.addEventListener('click', () => navigate(''));
      ui.breadcrumbs.append(rootButton);
      let path = '';
      for (const segment of currentPrefix.split('/').filter(Boolean)) {
        path = path ? `${path}/${segment}` : segment;
        const target = path;
        const separator = document.createElement('span');
        separator.textContent = '/';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'text-button';
        button.textContent = segment;
        button.addEventListener('click', () => navigate(target));
        ui.breadcrumbs.append(separator, button);
      }
    }

    function navigate(prefix) {
      if (prefix === currentPrefix || directoryOutdated || profilesController) return;
      if (operationMode === 'item:createFolder') closeOperation();
      stopSearch();
      currentPrefix = prefix;
      currentResult = null;
      renderBreadcrumbs();
      renderOperationControls();
      loadPage(null, { resetTrail: true });
    }

    function listUrl(cursor = null, { profileId = selectedId, prefix = currentPrefix } = {}) {
      const query = new URLSearchParams({ id: profileId, prefix, limit: '50' });
      if (cursor !== null && cursor !== undefined) query.set('cursor', cursor);
      return `/api/cloud/list?${query}`;
    }

    async function recoverDirectory(scope, revisionRetries = maxDirectoryRetries) {
      if (!isJobScopeCurrent(scope)) return;
      directoryOutdated = true;
      begin();
      capabilities = null;
      currentResult = null;
      items = [];
      lastListItems = [];
      currentPrefix = '';
      cursorTrail = [null];
      cursorIndex = 0;
      renderItems();
      renderBreadcrumbs();
      renderPagination();
      renderCapabilities();
      if (revisionRetries <= 0) {
        setStatus('管理配置持续变化，无法同步目录。请手动刷新后重试。');
        return;
      }
      setStatus('管理配置已变化，正在同步目录…');
      await refreshProfiles(captureJobScope(), { revisionRetries: revisionRetries - 1 });
    }

    async function loadPage(cursor, { token = generation, resetTrail = false, revisionRetries = maxDirectoryRetries } = {}) {
      if (!isCurrent(token) || !selectedId || !capabilities?.list || profilesController) return;
      stopSearch();
      const profileId = selectedId;
      const revision = selectedProfile()?.revision;
      const prefix = currentPrefix;
      const scope = { token, profileId };
      if (resetTrail) {
        cursorTrail = [null];
        cursorIndex = 0;
      }
      listController?.abort();
      const controller = new AbortController();
      listController = controller;
      const valid = () => isJobScopeCurrent(scope) && !controller.signal.aborted &&
        selectedProfile()?.revision === revision && currentPrefix === prefix;
      searching = false;
      ui.searchCancel.disabled = true;
      setStatus('正在读取目录…');
      try {
        const result = await request(listUrl(cursor, { profileId, prefix }), { signal: controller.signal });
        if (!valid()) return;
        if (result?.profileId !== profileId) throw new Error('目录响应与当前管理配置不匹配');
        if (result.revision !== revision) {
          await recoverDirectory(scope, revisionRetries);
          return;
        }
        currentResult = result;
        const wasOutdated = directoryOutdated;
        directoryOutdated = false;
        items = Array.isArray(result?.items) ? result.items : [];
        lastListItems = items.slice();
        renderItems();
        renderPagination();
        if (wasOutdated) renderCapabilities();
        else renderOperationControls();
        if (!items.length) setStatus(`目录为空：${currentPrefix || '根目录'}（远端返回 0 项）`);
        else setStatus(`共 ${items.length} 项 · 第 ${cursorIndex + 1} 页 · ${currentPrefix || '根目录'}`);
      } catch (error) {
        if (!isAbort(error) && valid()) {
          currentResult = null;
          items = [];
          lastListItems = [];
          renderItems();
          renderPagination();
          renderOperationControls();
          setStatus(`读取目录失败：${error.message}`);
        }
      } finally {
        if (listController === controller) listController = null;
      }
    }

    async function movePage(direction) {
      if (!currentResult) return;
      if (direction > 0) {
        if (!currentResult.nextCursor) return;
        const next = cursorIndex + 1;
        if (!cursorTrail[next]) cursorTrail[next] = currentResult.nextCursor;
        cursorIndex = next;
      } else {
        if (cursorIndex <= 0) return;
        cursorIndex--;
      }
      renderPagination();
      await loadPage(cursorTrail[cursorIndex]);
    }

    function renderPagination() {
      ui.prev.disabled = !currentResult || cursorIndex <= 0 || searching;
      ui.next.disabled = !currentResult?.nextCursor || searching;
      ui.page.textContent = currentResult ? `第 ${cursorIndex + 1} 页` : '';
    }

    async function startSearch() {
      if (!selectedId || !capabilities?.list || profilesController || directoryOutdated) return;
      const query = ui.search.value.trim();
      if (!query) {
        stopSearch();
        await loadPage(null, { resetTrail: true });
        return;
      }
      const token = generation;
      const profileId = selectedId;
      const revision = selectedProfile()?.revision;
      const prefix = currentPrefix;
      const scope = { token, profileId };
      listController?.abort();
      listController = null;
      stopSearch();
      const controller = new AbortController();
      searchController = controller;
      const serial = searchSerial;
      searching = true;
      ui.searchCancel.disabled = false;
      ui.searchSubmit.disabled = true;
      ui.prev.disabled = true;
      ui.next.disabled = true;
      setStatus('正在扫描第 0 页…');
      const matches = [];
      let cursor = null;
      let scanned = 0;
      const valid = () => serial === searchSerial && isJobScopeCurrent(scope) &&
        selectedProfile()?.revision === revision && currentPrefix === prefix && !controller.signal.aborted;
      try {
        do {
          const response = await request(listUrl(cursor, { profileId, prefix }), { signal: controller.signal });
          if (!valid()) return;
          if (response?.profileId !== profileId) throw new Error('目录响应与当前管理配置不匹配');
          if (response.revision !== revision) {
            await recoverDirectory(scope, maxDirectoryRetries);
            return;
          }
          scanned++;
          for (const item of response?.items || []) {
            if (String(item.name || '').toLocaleLowerCase().includes(query.toLocaleLowerCase()) ||
                String(item.path || '').toLocaleLowerCase().includes(query.toLocaleLowerCase())) {
              matches.push(item);
            }
          }
          cursor = response?.nextCursor || null;
          items = matches.slice();
          renderItems();
          setStatus(`正在扫描第 ${scanned} 页…已找到 ${matches.length} 项${cursor ? '' : '，扫描完成'}`);
        } while (cursor);
        if (!valid()) return;
        searching = false;
        ui.searchCancel.disabled = true;
        ui.searchSubmit.disabled = false;
        renderPagination();
        setStatus(matches.length ? `搜索「${query}」找到 ${matches.length} 项（已扫描 ${scanned} 页）` : `未找到匹配「${query}」的文件（已扫描 ${scanned} 页）`);
      } catch (error) {
        if (!isAbort(error) && valid()) {
          searching = false;
          ui.searchCancel.disabled = true;
          ui.searchSubmit.disabled = false;
          renderPagination();
          setStatus(`搜索失败：${error.message}`);
        }
      }
    }

    function cancelSearch() {
      if (!searching) return;
      stopSearch({ restore: true });
      setStatus('搜索已取消，已恢复当前目录列表。');
    }

    function setMode(mode) {
      ui.items.dataset.mode = mode;
      ui.grid.setAttribute('aria-pressed', String(mode === 'grid'));
      ui.list.setAttribute('aria-pressed', String(mode === 'list'));
    }

    function itemAllows(item, action) {
      if (item?.displayOnly) return false;
      const key = action === 'remove' ? 'delete' : action;
      const source = item?.capabilities && Object.hasOwn(item.capabilities, key) ? item.capabilities : capabilities;
      if (!source?.[key]) return false;
      if (item?.kind !== 'folder') return true;
      if (key === 'preview' || key === 'download') return false;
      const folderKey = `${key}Folder`;
      const folderAllowed = item?.capabilities && Object.hasOwn(item.capabilities, folderKey)
        ? item.capabilities[folderKey] : capabilities?.[folderKey];
      if (folderAllowed === false) return false;
      return folderAllowed === true || capabilities?.recursiveDelete === true;
    }

    function itemIdentity(item) {
      return {
        id: item.id, path: item.path, kind: item.kind, size: item.size ?? null,
        modifiedAt: item.modifiedAt ?? null, url: item.url ?? null, preview: item.preview ?? null
      };
    }

    function formatSize(size) {
      if (!Number.isFinite(size)) return '';
      if (size < 1024) return `${size} B`;
      if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
      return `${(size / 1024 / 1024).toFixed(1)} MB`;
    }

    function renderItems() {
      ui.items.replaceChildren();
      if (!items.length) return;
      for (const item of items) {
        const card = document.createElement('article');
        card.className = 'history-card';
        card.dataset.id = item.id;
        const displayOnly = Boolean(item.displayOnly);
        const media = document.createElement(item.kind === 'folder' && !displayOnly ? 'button' : 'div');
        media.className = 'history-open';
        if (item.kind === 'folder' && !displayOnly) {
          media.type = 'button';
          media.dataset.action = 'open';
          media.setAttribute('aria-label', `打开 ${item.name}`);
          media.addEventListener('click', () => navigate(item.path));
          const icon = document.createElement('span');
          icon.className = 'file-icon';
          icon.textContent = 'DIR';
          media.append(icon);
        } else if (!displayOnly && itemAllows(item, 'preview') && item.preview !== 'none') {
          const preview = document.createElement('button');
          preview.type = 'button';
          preview.className = 'history-picture';
          preview.dataset.action = 'preview';
          preview.setAttribute('aria-label', `预览 ${item.name}`);
          preview.addEventListener('click', () => openPreview(item, preview));
          const image = document.createElement('img');
          image.loading = 'lazy';
          image.alt = '';
          image.src = previewUrl(item);
          preview.append(image);
          media.append(preview);
        } else {
          media.classList.add('history-placeholder');
          const icon = document.createElement('span');
          icon.className = 'file-icon';
          icon.textContent = (item.name.split('.').at(-1) || 'FILE').slice(0, 4).toUpperCase();
          media.append(icon);
        }
        const details = document.createElement('div');
        details.className = 'history-details';
        const heading = document.createElement('h2');
        heading.textContent = item.name;
        const description = document.createElement('p');
        description.textContent = [formatSize(item.size), item.modifiedAt, item.path, displayOnly ? '仅展示' : '']
          .filter(Boolean).join(' · ');
        const actions = document.createElement('div');
        actions.className = 'history-card-actions';
        if (!displayOnly && item.kind === 'file' && item.url) {
          actions.append(actionButton('复制', 'copy', item, () => copyItem(item)));
        }
        if (item.kind === 'file' && itemAllows(item, 'download')) {
          const link = document.createElement('a');
          link.className = 'text-button';
          link.dataset.action = 'download';
          link.href = downloadUrl(item);
          link.download = item.name;
          link.textContent = '下载';
          actions.append(link);
        }
        if (itemAllows(item, 'rename')) actions.append(actionButton('重命名', 'rename', item, () => openItemDialog('rename', item)));
        if (itemAllows(item, 'move')) actions.append(actionButton('移动', 'move', item, () => openItemDialog('move', item)));
        if (itemAllows(item, 'remove')) actions.append(actionButton('删除', 'remove', item, () => openItemDialog('remove', item)));
        details.append(heading, description, actions);
        card.append(media, details);
        ui.items.append(card);
      }
    }

    function actionButton(label, action, item, handler) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'text-button';
      button.dataset.action = action;
      button.textContent = label;
      button.addEventListener('click', handler);
      return button;
    }

    function previewUrl(item) {
      const query = new URLSearchParams({
        id: selectedId, item: item.id, path: item.path, kind: item.kind
      });
      return `/api/cloud/preview?${query}`;
    }

    function downloadUrl(item) {
      const query = new URLSearchParams({
        id: selectedId, item: item.id, path: item.path, kind: item.kind
      });
      return `/api/cloud/download?${query}`;
    }

    function openPreview(item, trigger) {
      lastFocus = trigger;
      setText('cloud-preview-title', item.name);
      const image = ui.preview.querySelector('img');
      image.alt = item.name;
      image.src = previewUrl(item);
      if (!ui.preview.open) ui.preview.showModal();
    }

    async function copyItem(item) {
      const format = ui.copyFormat.value;
      let value;
      if (format === 'markdown') value = `${imageTypes.test(item.name) ? '!' : ''}[${escapeMarkdown(item.name)}](${item.url})`;
      else if (format === 'HTML') value = imageTypes.test(item.name)
        ? `<img src="${escapeHtml(item.url)}" alt="${escapeHtml(item.name)}">`
        : `<a href="${escapeHtml(item.url)}">${escapeHtml(item.name)}</a>`;
      else value = item.url;
      await safeCopy(value);
    }

    function baseName(path) {
      const normalized = String(path || '').replace(/\/+$/, '');
      return normalized.split('/').at(-1) || normalized;
    }

    function jobItems(job) {
      return Array.isArray(job?.items) ? job.items : [];
    }

    function jobDisplayName(job) {
      const paths = jobItems(job).map(item => item?.path).filter(Boolean);
      if (!paths.length) return '未命名文件';
      return paths.length === 1 ? baseName(paths[0]) : `${baseName(paths[0])} 等 ${paths.length} 项`;
    }

    function jobTypeLabel(job) {
      if (job?.type === 'upload') return '上传';
      if (job?.type === 'download') return '下载';
      return ({ createFolder: '新建目录', rename: '重命名', move: '移动', remove: '删除' })[job?.action] || '文件操作';
    }

    function jobErrorSummary(job) {
      return jobItems(job)
        .filter(item => item?.error)
        .map(item => `${baseName(item.path)}：${errorText(item.error)}`)
        .filter(Boolean)
        .join('；');
    }

    function downloadRetryUrl(id) {
      const query = new URLSearchParams({ retryJobId: id });
      return `/api/cloud/download?${query}`;
    }

    function renderJobs() {
      if (!ui.jobs) return;
      ui.jobs.replaceChildren();
      const entries = [...pendingUploads, ...jobs];
      if (!entries.length) {
        const empty = document.createElement('div');
        empty.className = 'empty';
        empty.textContent = '暂无传输任务。';
        ui.jobs.append(empty);
        return;
      }
      for (const job of entries) {
        const row = document.createElement('div');
        row.className = 'file-row';
        row.dataset.job = job.id;
        const icon = document.createElement('span');
        icon.className = 'file-icon';
        icon.textContent = job.type === 'upload' ? 'UP' : job.type === 'download' ? 'DL' : 'JOB';
        const info = document.createElement('div');
        info.className = 'file-info';
        const title = document.createElement('strong');
        title.textContent = `${jobTypeLabel(job)} · ${jobDisplayName(job)}`;
        const state = document.createElement('small');
        const count = job.counts ? ` · ${job.counts.succeeded || 0}/${job.counts.total ?? 0}` : '';
        const detail = jobErrorSummary(job);
        state.textContent = `${statusNames[job.status] || job.status || '未知'}${count}${detail ? ` · ${detail}` : ''}`;
        if (job.status === 'failed' || job.status === 'partial') state.classList.add('error');
        info.append(title, state);
        if (job.requiresFileSelection && job.status === 'failed') {
          const hint = document.createElement('p');
          hint.className = 'hint';
          hint.textContent = '需要重新选择源文件后才能重试。';
          info.append(hint);
        }
        const actions = document.createElement('div');
        actions.className = 'history-card-actions';
        if (job.canRetry) {
          if (job.type === 'download') {
            const link = document.createElement('a');
            link.className = 'text-button';
            link.dataset.action = 'retry';
            link.href = downloadRetryUrl(job.id);
            link.textContent = '重试';
            actions.append(link);
          } else {
            actions.append(jobButton('重试', 'retry', () => retryJob(job)));
          }
        }
        if (job.status === 'running' && !job.local) actions.append(jobButton('取消', 'cancel', () => cancelJob(job)));
        if (job.requiresFileSelection && job.status === 'failed') actions.append(jobButton('重新选择', 'reselect', () => ui.uploadInput.click()));
        row.append(icon, info, actions);
        ui.jobs.append(row);
      }
    }

    function jobButton(label, action, handler) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'text-button';
      button.dataset.action = action;
      button.textContent = label;
      button.addEventListener('click', handler);
      return button;
    }

    function upsertJob(job) {
      if (!job?.id) return;
      jobs = [...jobs.filter(current => current.id !== job.id), job];
      renderJobs();
    }

    async function loadJobs(token, { preserveLocalJobs = false } = {}) {
      if (!isCurrent(token)) return;
      jobController?.abort();
      const controller = new AbortController();
      jobController = controller;
      try {
        const response = await request('/api/cloud/jobs', { signal: controller.signal });
        if (!isCurrent(token) || controller.signal.aborted) return;
        const localJobs = preserveLocalJobs ? jobs.filter(job => job.local) : [];
        jobs = [...localJobs, ...(Array.isArray(response?.jobs) ? response.jobs : [])];
        renderJobs();
      } catch (error) {
        if (!isAbort(error) && isCurrent(token)) safeToast(`读取任务失败：${error.message}`, true);
      }
    }

    async function retryJob(job) {
      if (job.type === 'download') {
        window.location.assign(downloadRetryUrl(job.id));
        return;
      }
      if (job.type === 'upload' || job.requiresFileSelection) {
        ui.uploadInput.click();
        return;
      }
      const scope = captureJobScope();
      try {
        const response = await request('/api/cloud/jobs', jsonOptions('POST', { id: job.id, action: 'retry' }));
        if (!isJobScopeCurrent(scope)) return;
        const updated = response?.job || response;
        if (updated?.id) upsertJob(updated);
        safeToast(updated?.status === 'succeeded' ? '任务已完成' : '已重新提交任务');
      } catch (error) {
        if (!isAbort(error) && isJobScopeCurrent(scope)) safeToast(error.message, true);
      }
    }

    async function cancelJob(job) {
      const scope = captureJobScope();
      try {
        const response = await request('/api/cloud/jobs', jsonOptions('POST', { id: job.id, action: 'cancel' }));
        if (!isJobScopeCurrent(scope)) return;
        const updated = response?.job || response;
        if (updated?.id) upsertJob(updated);
        safeToast('任务已取消');
      } catch (error) {
        if (!isAbort(error) && isJobScopeCurrent(scope)) safeToast(error.message, true);
      }
    }

    function captureJobScope() {
      return { token: generation, profileId: selectedId };
    }

    function isJobScopeCurrent(scope) {
      return scope.token === generation && scope.profileId === selectedId;
    }

    async function refreshProfiles(scope, { revisionRetries = maxDirectoryRetries, reloadDirectory = false } = {}) {
      if (!isJobScopeCurrent(scope) || profilesController) return;
      const controller = new AbortController();
      profilesController = controller;
      if (isProfileOperation(operationMode)) closeOperation();
      renderOperationControls();
      try {
        const response = await request('/api/cloud/profiles', { signal: controller.signal });
        if (!isJobScopeCurrent(scope) || controller.signal.aborted) return;
        profilesRefreshFailed = false;
        const previousRevision = selectedProfile()?.revision;
        profiles = Array.isArray(response?.profiles) ? response.profiles : [];
        const latest = selectedProfile();
        if (directoryOutdated || !latest || latest.revision !== previousRevision) {
          safeToast('管理配置已变化，请查看重新加载的目录后再确认操作。', true);
          await activate(latest?.id || profiles[0]?.id || null, {
            preserveLocalJobs: directoryOutdated || Boolean(latest), recoveringDirectory: true, revisionRetries
          });
          return;
        }
        renderConnections();
        updateSubtitle();
        renderCapabilities();
      } catch (error) {
        if (!isAbort(error) && isJobScopeCurrent(scope) && !controller.signal.aborted) {
          profilesRefreshFailed = true;
          if (directoryOutdated) setStatus(`同步管理配置失败：${error.message}。请手动刷新后重试。`);
          safeToast(`刷新管理配置失败：${error.message}`, true);
        }
      } finally {
        if (profilesController === controller) {
          profilesController = null;
          renderOperationControls();
        }
      }
      if (reloadDirectory && !profilesRefreshFailed && isJobScopeCurrent(scope) && !controller.signal.aborted) {
        await loadPage(null, { resetTrail: true });
      }
    }

    async function waitForJob(id, scope = captureJobScope()) {
      for (let attempt = 0; attempt < 1800; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        if (!isJobScopeCurrent(scope)) return null;
        const response = await request(`/api/cloud/jobs?id=${encodeURIComponent(id)}`);
        if (!isJobScopeCurrent(scope)) return null;
        const job = response?.job || response;
        if (!job?.id) continue;
        upsertJob(job);
        if (job.status !== 'running') return job;
      }
      safeToast('任务仍在后台运行，可稍后刷新任务状态', true);
      return null;
    }

    function addPendingUpload(pending) {
      pendingUploads = [pending, ...pendingUploads];
      renderJobs();
    }

    function removePendingUpload(id) {
      const before = pendingUploads.length;
      pendingUploads = pendingUploads.filter(job => job.id !== id);
      if (pendingUploads.length !== before) renderJobs();
    }

    async function uploadFiles(files) {
      if (!files.length || !selectedId || directoryOutdated) return;
      if (!capabilities?.upload) { safeToast('当前连接不支持上传', true); return; }
      const scope = captureJobScope();
      const profile = selectedProfile();
      if (!profile) return;
      const prefix = currentPrefix;
      const pathFor = name => prefix ? `${prefix}/${name}` : name;
      try {
        for (const file of files) {
          if (!isJobScopeCurrent(scope) || directoryOutdated) return;
          const pendingId = `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`;
          addPendingUpload({
            id: pendingId, local: true, type: 'upload', status: 'running',
            items: [{ path: pathFor(file.name), status: 'running' }]
          });
          const controller = new AbortController();
          uploadControllers.add(controller);
          try {
            const form = new FormData();
            form.append('profileId', profile.id);
            form.append('revision', profile.revision);
            form.append('prefix', prefix);
            form.append('size', String(file.size));
            form.append('file', file, file.name);
            const response = await request('/api/cloud/upload', { method: 'POST', body: form, signal: controller.signal });
            if (!isJobScopeCurrent(scope) || controller.signal.aborted) return;
            let job = response?.job || response;
            if (!job?.id) throw new Error('服务未返回上传任务');
            removePendingUpload(pendingId);
            upsertJob(job);
            if (job.status === 'running') job = await waitForJob(job.id, scope);
            if (!job) continue;
            if (job.status === 'succeeded') safeToast(`${file.name} 上传完成`);
            else {
              const detail = jobErrorSummary(job);
              safeToast(`${file.name} ${statusNames[job.status] || '上传未完成'}${detail ? `：${detail}` : ''}`, true);
            }
            if (job.status === 'succeeded' && capabilities.list) await loadPage(null, { resetTrail: true });
          } catch (error) {
            if (!isJobScopeCurrent(scope)) return;
            if (isAbort(error)) continue;
            const staleRevision = isRevisionConflict(error);
            const message = staleRevision ? '管理配置已变化，请刷新后重新上传' : error.message;
            upsertJob({
              id: pendingId, local: true, type: 'upload', status: 'failed', requiresFileSelection: true,
              items: [{ path: pathFor(file.name), status: 'failed', error: { message } }]
            });
            safeToast(`${file.name} 上传失败：${message}`, true);
            if (staleRevision) {
              await recoverDirectory(scope);
              return;
            }
          } finally {
            uploadControllers.delete(controller);
            removePendingUpload(pendingId);
          }
        }
      } finally {
        if (isJobScopeCurrent(scope)) ui.uploadInput.value = '';
      }
    }

    function reset() {
      ++generation;
      stopSearch();
      listController?.abort(); testController?.abort(); jobController?.abort();
      listController = testController = jobController = null;
      abortAllUploads();
      abortProfilesRefresh();
      profilesRefreshFailed = false;
      invalidateProfileRequest();
      invalidateOperationRequest();
      invalidateImportRequests();
      profileDirty = false;
      profileEditing = null;
      setProfileBusy(false);
      operationMode = null;
      operationItem = null;
      operationConfirmation = null;
      profiles = [];
      selectedId = null;
      capabilities = null;
      items = [];
      lastListItems = [];
      jobs = [];
      currentPrefix = '';
      currentResult = null;
      directoryOutdated = false;
      cursorTrail = [null];
      cursorIndex = 0;
      if (ui.profileDialog?.open) ui.profileDialog.close();
      if (ui.operationDialog?.open) ui.operationDialog.close();
      if (ui.importDialog?.open) ui.importDialog.close();
      if (ui.preview?.open) ui.preview.close();
      if (!ui.items) return;
      ui.items.replaceChildren();
      ui.jobs.replaceChildren();
      ui.breadcrumbs.replaceChildren();
      ui.connection.replaceChildren();
      ui.empty.hidden = true;
      ui.files.hidden = false;
      setStatus('');
      setText('cloud-connection-status', '');
      setText('cloud-subtitle', '管理存储服务中的真实文件，与上传记录分开。');
      renderCapabilities();
      ui.page.textContent = '';
      ui.prev.disabled = true;
      ui.next.disabled = true;
    }

    function isDirty() {
      return Boolean(profileEditing || profileDirty || ui.importDialog?.open || ui.operationDialog?.open);
    }

    function close() {
      if (isDirty()) {
        safeToast('有未保存的修改，请先处理当前对话框', true);
        return false;
      }
      reset();
      return true;
    }

    return { open, reset, close, isDirty };
  }

  window.PicListCloud = { create };
})();
