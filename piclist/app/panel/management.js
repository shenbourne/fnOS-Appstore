(function () {
  'use strict';

  function create({ api, toast = () => {}, reloadState = async () => {}, renderForm, confirmLeave, markDirty = () => {}, onSaved = () => {} }) {
    const doc = window.document;
    let view = '', dirty = false, generation = 0, targetGeneration = 0;
    let pluginRevision, scriptRevision, plugins = [], catalog = { items: [] }, scripts = [], stages = [];
    let scriptEditor = null, pluginEditor = null, job = null;
    let pluginList, catalogList, catalogWarning, jobArea, scriptList, scriptEditorArea, scriptNotice, uploadResults;
    let pluginTab = 'installed', pluginTabs, pluginPanels, pluginSearch, pluginCount;
    const pluginQueries = { installed: '', store: '' };

    const element = (tag, text, className) => {
      const node = doc.createElement(tag);
      if (text != null) node.textContent = String(text);
      if (className) node.className = className;
      return node;
    };
    const control = (tag, name, value) => {
      const node = element(tag);
      node.dataset.control = name;
      if (value != null) node.value = value;
      return node;
    };
    const button = (label, action, handler, name) => {
      const node = element('button', label, 'secondary');
      node.type = 'button';
      node.dataset.action = action;
      if (name != null) node.dataset.name = name;
      node.addEventListener('click', handler);
      return node;
    };
    const option = (select, value, label) => {
      const node = element('option', label);
      node.value = String(value);
      select.append(node);
    };
    const request = (path, method, body) => api(path, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const setDirty = value => { dirty = value; markDirty(value); };
    const changed = () => { targetGeneration++; setDirty(true); };
    const errorText = error => error?.message || String(error);
    const report = (error, area) => {
      const message = errorText(error);
      if (area) area.textContent = message;
      toast(message, true);
    };
    async function mayLeave() {
      if (!dirty) return true;
      return Boolean(await (confirmLeave ? confirmLeave('有未保存的修改，确定离开吗？') : window.confirm('有未保存的修改，确定离开吗？')));
    }
    async function saved(result) {
      await onSaved(result);
      await reloadState();
      if (result?.serviceReady === false) toast(result.warning || '已保存，但上传服务尚未就绪', true);
    }
    window.addEventListener('beforeunload', event => {
      if (dirty) { event.preventDefault(); event.returnValue = ''; }
    });

    function fallbackForm(container, fields) {
      const entries = [];
      for (const field of fields) {
        if (field.visible === false) continue;
        if (field.type === 'heading') { container.append(element('h4', field.message || field.label || field.name)); continue; }
        const wrap = element('div', null, 'field');
        wrap.append(element('label', field.label || field.message || field.name));
        const choices = Array.isArray(field.choices) ? field.choices : null;
        const multi = field.type === 'checkbox' && choices;
        let input;
        if (choices) {
          input = element('select');
          input.multiple = Boolean(multi);
          choices.forEach((choice, index) => {
            const value = choice && typeof choice === 'object' ? choice.value : choice;
            const label = choice && typeof choice === 'object' ? (choice.name ?? choice.label ?? value) : choice;
            option(input, index, label);
            if (multi && Array.isArray(field.value) && field.value.some(item => item === value)) input.options[index].selected = true;
            if (!multi && field.value === value) input.value = String(index);
          });
        } else {
          input = element('input');
          input.type = field.type === 'confirm' || field.type === 'checkbox' ? 'checkbox' : field.type === 'number' ? 'number' : field.type === 'password' ? 'password' : 'text';
          if (input.type === 'checkbox') input.checked = Boolean(field.value);
          else input.value = field.value ?? '';
        }
        input.dataset.field = field.name;
        wrap.append(input);
        container.append(wrap);
        entries.push({ field, input, choices, multi });
      }
      function values() {
        const values = {};
        for (const { field, input, choices, multi } of entries) {
          const choiceValue = index => {
            const choice = choices[Number(index)];
            return choice && typeof choice === 'object' ? choice.value : choice;
          };
          values[field.name] = choices ? (multi ? Array.from(input.selectedOptions, item => choiceValue(item.value)) : choiceValue(input.value))
            : input.type === 'checkbox' ? input.checked : input.type === 'number' && input.value !== '' ? Number(input.value) : input.value;
        }
        return values;
      }
      return { values, allValues: values, update(nextFields) {
        const current = values();
        container.replaceChildren();
        const next = fallbackForm(container, nextFields.map(field => ({
          ...field, value: Object.prototype.hasOwnProperty.call(current, field.name) ? current[field.name] : field.value
        })));
        entries.splice(0);
        return next;
      } };
    }

    function pluginIcon(kind) {
      const paths = {
        installed: 'M21 8l-9 5-9-5m9 5v9M3 7l9-5 9 5v10l-9 5-9-5V7zm4.5-2.5l9 5',
        store: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0zM16 8l-3 5-5 3 3-5 5-3z',
        search: 'M21 21l-5-5M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0z',
        download: 'M12 3v12m-5-5l5 5 5-5M4 15v6h16v-6'
      };
      const icon = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
      icon.setAttribute('viewBox', '0 0 24 24');
      icon.setAttribute('class', 'plugin-icon');
      icon.setAttribute('aria-hidden', 'true');
      icon.setAttribute('focusable', 'false');
      const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', paths[kind]);
      icon.append(path);
      return icon;
    }
    function matchesPlugin(item, query) {
      return [item.name, item.packageName, item.description].some(value => String(value || '').toLowerCase().includes(query.toLowerCase()));
    }
    function pluginCard(item, metadata = item) {
      const name = item.packageName || item.name;
      const card = element('article', null, 'plugin-card');
      card.dataset.pluginPackage = name;
      const header = element('div', null, 'plugin-card-header');
      const logo = element('div', null, 'plugin-logo');
      const image = element('img');
      image.src = '/logos/piclist.png'; image.alt = ''; image.loading = 'lazy';
      logo.append(image);
      const info = element('div', null, 'plugin-card-info');
      const title = element('div', null, 'plugin-card-title');
      const heading = element('h3', String(item.name || name).replace(/^picgo-plugin-/, ''));
      heading.title = name;
      title.append(heading);
      if (item.version) title.append(element('span', `v${item.version}`, 'plugin-version'));
      const subtitle = element('p', name, 'plugin-card-package');
      subtitle.title = name;
      info.append(title, subtitle); header.append(logo, info);
      const description = element('p', metadata.description || '', 'plugin-description');
      description.title = metadata.description || '';
      card.append(header, description);
      return card;
    }
    function pluginRepository(item) {
      if (!/^https?:\/\//i.test(item?.repository || '')) return null;
      const link = element('a', '项目主页 ↗', 'plugin-repository');
      link.href = item.repository; link.target = '_blank'; link.rel = 'noopener noreferrer';
      return link;
    }
    function selectPluginTab(next, focus = false) {
      pluginTab = next;
      for (const name of ['installed', 'store']) {
        const selected = next === name;
        pluginTabs[name].setAttribute('aria-selected', String(selected));
        pluginTabs[name].tabIndex = selected ? 0 : -1;
        pluginPanels[name].hidden = !selected;
      }
      pluginSearch.value = pluginQueries[next];
      pluginSearch.placeholder = next === 'installed' ? '搜索已安装的 PicGo 插件' : '搜索 PicGo 插件商店';
      pluginSearch.setAttribute('aria-label', next === 'installed' ? '搜索已安装插件' : '搜索插件商店');
      if (focus) pluginTabs[next].focus();
    }
    function buildPlugins(root) {
      root.replaceChildren();
      const toolbar = element('div', null, 'plugin-toolbar');
      const tabs = element('div', null, 'plugin-tabs');
      tabs.setAttribute('role', 'tablist'); tabs.setAttribute('aria-label', '插件管理');
      pluginTabs = {}; pluginPanels = {};
      for (const [name, label] of [['installed', '已安装插件'], ['store', '插件商店']]) {
        const tab = button('', `show-${name}`, () => selectPluginTab(name));
        tab.className = 'plugin-tab';
        tab.id = `plugin-tab-${name}`;
        tab.setAttribute('role', 'tab');
        tab.setAttribute('aria-controls', name === 'installed' ? 'installed-plugins-panel' : 'plugin-store-panel');
        tab.append(pluginIcon(name), element('span', label));
        if (name === 'installed') {
          pluginCount = element('span', '', 'plugin-count'); tab.append(pluginCount);
        }
        tab.addEventListener('keydown', event => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          selectPluginTab(event.key === 'Home' ? 'installed' : event.key === 'End' ? 'store' : name === 'installed' ? 'store' : 'installed', true);
        });
        pluginTabs[name] = tab; tabs.append(tab);
      }
      const searchBox = element('div', null, 'plugin-search');
      pluginSearch = control('input', 'catalog-search', '');
      pluginSearch.type = 'search';
      pluginSearch.addEventListener('input', () => {
        pluginQueries[pluginTab] = pluginSearch.value;
        if (pluginTab === 'installed') drawPlugins(); else drawCatalog();
      });
      searchBox.append(pluginIcon('search'), pluginSearch);
      toolbar.append(tabs, searchBox);
      const installedCard = element('section', null, 'plugin-panel');
      installedCard.id = 'installed-plugins-panel';
      installedCard.setAttribute('role', 'tabpanel');
      installedCard.setAttribute('aria-labelledby', 'plugin-tab-installed');
      pluginList = element('div', null, 'plugin-grid');
      const editor = element('div', null, 'config-card management-editor');
      installedCard.append(pluginList, editor);
      pluginEditor = { area: editor };
      const store = element('section', null, 'plugin-panel');
      store.id = 'plugin-store-panel';
      store.setAttribute('role', 'tabpanel');
      store.setAttribute('aria-labelledby', 'plugin-tab-store');
      const filters = element('div', null, 'plugin-store-filters');
      const filterLabel = element('label', '兼容性');
      filterLabel.setAttribute('for', 'plugin-catalog-filter');
      const filter = control('select', 'catalog-filter');
      filter.id = 'plugin-catalog-filter';
      option(filter, 'cli', '支持 CLI'); option(filter, 'gui', '支持 GUI'); option(filter, 'all', '全部插件');
      filter.value = 'cli';
      filter.addEventListener('change', drawCatalog);
      const refresh = button('刷新目录', 'refresh-catalog', async () => {
        try {
          catalog = await request('/api/catalog/refresh', 'POST', { revision: pluginRevision });
          drawCatalog();
        } catch (error) { report(error, catalogWarning); }
      });
      filters.append(filterLabel, filter, refresh);
      catalogWarning = element('p', '', 'hint');
      catalogWarning.setAttribute('role', 'status');
      catalogList = element('div', null, 'plugin-grid');
      const manualSection = element('details', null, 'plugin-manual config-card');
      manualSection.append(element('summary', '手动安装插件'));
      const manual = element('div', null, 'management-controls');
      const name = control('input', 'manual-package', '');
      name.placeholder = '插件包名';
      name.setAttribute('aria-label', '插件包名');
      const version = control('input', 'manual-version', '');
      version.placeholder = '版本（可选）';
      version.setAttribute('aria-label', '插件版本（可选）');
      manual.append(name, version, button('安装', 'install-manual', () => startJob(name.value.trim(), 'install', version.value.trim())));
      manualSection.append(manual);
      jobArea = element('div', null, 'management-job');
      jobArea.setAttribute('role', 'status');
      store.append(filters, catalogWarning, catalogList, manualSection);
      pluginPanels = { installed: installedCard, store };
      root.append(toolbar, jobArea, installedCard, store);
      selectPluginTab(pluginTab);
      drawPlugins(); drawCatalog(); drawJob();
    }
    function drawPlugins() {
      if (!pluginList) return;
      pluginList.replaceChildren();
      pluginCount.textContent = String(plugins.filter(item => item.installed).length);
      for (const item of plugins) {
        const name = item.packageName || item.name;
        const metadata = catalog.items.find(entry => entry.packageName === name) || item;
        if (!matchesPlugin({ ...metadata, ...item }, pluginQueries.installed)) continue;
        const row = pluginCard(item, metadata);
        const status = element('div', null, 'plugin-card-status');
        status.append(element('span', item.installed ? item.enabled ? '已启用' : '已禁用' : '未安装', `plugin-status${item.installed && item.enabled ? ' is-enabled' : ''}`));
        if (item.loaded) status.append(element('span', '已加载', 'hint'));
        const repository = pluginRepository(metadata);
        if (repository) status.append(repository);
        row.append(status);
        if (item.error) row.append(element('p', item.error, 'plugin-card-notice'));
        if (item.protectedBy?.length) row.append(element('p', `被使用：${item.protectedBy.join('、')}`, 'plugin-card-notice'));
        const actions = element('div', null, 'plugin-card-footer management-actions');
        const configure = button('配置', 'configure-plugin', () => editPlugin(item), name);
        configure.disabled = !item.installed;
        const toggle = button(item.enabled ? '停用' : '启用', 'toggle-plugin', () => togglePlugin(item), name);
        toggle.disabled = !item.installed || (item.enabled && item.canDisable === false);
        const update = button('更新', 'update-plugin', () => {
          if (window.confirm(`更新插件 ${name}？`)) return startJob(name, 'update');
        }, name);
        update.disabled = !item.installed;
        const uninstall = button('卸载', 'uninstall-plugin', () => {
          if (window.confirm(`卸载插件 ${name}？`)) return startJob(name, 'uninstall');
        }, name);
        uninstall.disabled = item.canUninstall === false;
        actions.append(configure, toggle, update, uninstall); row.append(actions); pluginList.append(row);
      }
      if (!pluginList.children.length) pluginList.append(element('p', plugins.length ? '没有匹配的已安装插件' : '暂无插件，可前往插件商店安装。', 'empty'));
    }
    async function editPlugin(item) {
      if (!(await mayLeave())) return;
      targetGeneration++;
      setDirty(false);
      const area = pluginEditor.area;
      area.replaceChildren(element('h3', `配置 ${item.packageName || item.name}`));
      const fields = (item.fields || []).map(field => ({ ...field, value: Object.prototype.hasOwnProperty.call(item.values || {}, field.name) ? item.values[field.name] : field.value }));
      const formArea = element('div');
      const notice = element('p', '', 'hint');
      const editorToken = targetGeneration;
      let previewSequence = 0, form;
      const onChange = async event => {
        changed();
        if (typeof event?.dirty === 'boolean') setDirty(event.dirty);
        const sequence = ++previewSequence, current = generation;
        if (event?.valid === false || !form?.allValues || !form?.update) return;
        try {
          const result = await request('/api/forms/preview', 'POST', {
            kind: 'plugin', id: item.packageName || item.name, values: form.allValues()
          });
          if (current !== generation || editorToken !== pluginEditor.token || sequence !== previewSequence || view !== 'plugins') return;
          if (!Array.isArray(result.fields)) throw new Error('插件表单预览响应异常');
          const updated = form.update(result.fields);
          if (updated && updated !== form && typeof updated.allValues === 'function') form = updated;
          notice.textContent = Object.values(result.errors || {}).filter(Boolean).join('；');
        } catch (error) {
          if (current === generation && editorToken === pluginEditor.token && sequence === previewSequence && view === 'plugins') report(error, notice);
        }
      };
      pluginEditor.token = editorToken;
      form = renderForm ? renderForm(formArea, fields, { onChange }) : fallbackForm(formArea, fields);
      if (!fields.length) {
          formArea.append(element('p', '在 data.json 中编辑插件配置。', 'hint'));
        formArea.append(button('前往 data.json 编辑器', 'open-config-editor', () => {
          const navigation = doc.querySelector('[data-view="preferences"]');
          if (!navigation) { report(new Error('未找到通用设置入口'), notice); return; }
          navigation.click();
          doc.getElementById('config-json')?.focus();
        }));
      }
      if (!renderForm || !form.allValues || !form.update) {
        formArea.addEventListener('input', event => { if (!renderForm) onChange(event); else changed(); });
        formArea.addEventListener('change', event => { if (!renderForm) onChange(event); else changed(); });
      }
      let revision = pluginRevision;
      area.append(formArea, notice, button('保存配置', 'save-plugin-config', async () => {
        try {
          const editGeneration = targetGeneration, viewGeneration = generation;
          previewSequence++;
          const result = await request('/api/plugins/config', 'PUT', { name: item.packageName || item.name, values: form.values(), revision });
          revision = result.revision || revision;
          if (editGeneration === targetGeneration && viewGeneration === generation && editorToken === pluginEditor.token) {
            if (typeof form.resetDirty === 'function') form.resetDirty();
            setDirty(false);
          }
          if (result.revision) pluginRevision = result.revision;
          await saved(result);
          if (view === 'plugins' && editorToken === pluginEditor.token && editGeneration === targetGeneration && viewGeneration === generation) await refreshPlugins();
        } catch (error) { report(error, notice); }
      }));
    }
    async function refreshPlugins() {
      const current = generation;
      const data = await api('/api/plugins');
      if (current !== generation || view !== 'plugins') return;
      plugins = data.items || []; pluginRevision = data.revision;
      drawPlugins(); drawCatalog();
    }
    async function togglePlugin(item) {
      try {
        const result = await request('/api/plugins/toggle', 'PUT', { name: item.packageName || item.name, enabled: !item.enabled, revision: pluginRevision });
        if (result.revision) pluginRevision = result.revision;
        await saved(result); await refreshPlugins();
      } catch (error) { report(error, pluginEditor.area); }
    }
    function drawCatalog() {
      if (!catalogList) return;
      const root = doc.getElementById('plugins-content');
      const filter = root.querySelector('[data-control="catalog-filter"]')?.value || 'cli';
      const search = pluginQueries.store;
      catalogWarning.textContent = catalog.warning || '';
      catalogList.replaceChildren();
      for (const item of catalog.items || []) {
        if (filter !== 'all' && !item[filter]) continue;
        if (!matchesPlugin(item, search)) continue;
        const row = pluginCard(item);
        const present = plugins.find(plugin => (plugin.packageName || plugin.name) === item.packageName && plugin.installed);
        const footer = element('div', null, 'plugin-card-footer');
        const details = element('div', null, 'plugin-card-details');
        details.append(element('span', [item.cli && 'CLI', item.gui && 'GUI'].filter(Boolean).join(' / ') || '兼容性未声明', 'plugin-compatibility'));
        const repository = pluginRepository(item);
        if (repository) details.append(repository);
        const install = button('', 'install-catalog', () => startJob(item.packageName, 'install'), item.packageName);
        install.classList.add('plugin-install');
        install.disabled = Boolean(present);
        if (present) install.append(element('span', '已安装'));
        else install.append(pluginIcon('download'), element('span', '安装'));
        if (present?.version) install.title = `已安装 ${present.version}`;
        footer.append(details, install);
        row.append(footer);
        catalogList.append(row);
      }
      if (!catalogList.children.length) catalogList.append(element('p', '没有匹配的插件', 'empty'));
    }
    function drawJob() {
      if (!jobArea) return;
      jobArea.replaceChildren();
      if (!job) return;
      jobArea.append(element('p', job.message || job.status, 'hint'));
      if (job.retry) jobArea.append(button('重试查询', 'retry-job', () => { job.retry = false; job.started = Date.now(); return pollJob(job); }));
    }
    async function startJob(name, action, version) {
      if (!name) { report(new Error('请输入插件包名'), jobArea); return; }
      if (job && !['success', 'failed'].includes(job.status)) { report(new Error('已有任务正在处理，请先查询任务状态'), jobArea); return; }
      try {
        const body = { name, action, revision: pluginRevision };
        if (version) body.version = version;
        const result = await request('/api/plugins/operation', 'POST', body);
        job = { ...result, started: Date.now() }; drawJob();
        await pollJob(job);
      } catch (error) { report(error, jobArea); }
    }
    async function pollJob(activeJob) {
      if (job !== activeJob) return;
      if (Date.now() - activeJob.started > 11 * 60 * 1000) {
        activeJob.message = '查询超过时间限制，请重试查询'; activeJob.retry = true; drawJob(); return;
      }
      try {
        const result = await api(`/api/jobs?id=${encodeURIComponent(activeJob.id)}`);
        if (job !== activeJob) return;
        Object.assign(activeJob, result);
        drawJob();
        if (result.status === 'success') {
          await saved(result.result || result);
          if (view === 'plugins') await refreshPlugins();
        } else if (result.status === 'failed') {
          await saved(result.result || result);
          if (view === 'plugins') await refreshPlugins();
        } else if (result.status !== 'failed') {
          window.setTimeout(() => pollJob(activeJob), 1500);
        }
      } catch (error) {
        activeJob.message = `查询失败：${errorText(error)}`; activeJob.retry = true; drawJob();
      }
    }

    function stageSelect(name, value) {
      const select = control('select', name);
      for (const stage of stages) option(select, stage.id, stage.label || stage.id);
      if (value) select.value = value;
      return select;
    }
    function buildScripts(root) {
      root.replaceChildren();
      const head = element('section', null, 'config-card management-section');
      head.append(element('h2', '脚本管理'));
      const tools = element('div', null, 'management-controls');
      tools.append(button('新建脚本', 'new-script', newScript), button('刷新', 'refresh-scripts', async () => {
        if (!(await mayLeave())) return;
        setDirty(false); scriptEditor = null; targetGeneration++;
        await loadScripts();
      }));
      const uploadStage = stageSelect('script-upload-stage');
      const upload = control('input', 'script-upload');
      upload.type = 'file'; upload.multiple = true; upload.accept = '.js,text/javascript';
      upload.addEventListener('change', async () => {
        for (const file of Array.from(upload.files || [])) {
          try {
            if (file.size > 256 * 1024) throw new Error('文件超过 256 KiB');
            const content = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
            const result = await request('/api/scripts', 'PUT', { stage: uploadStage.value, name: file.name, content, version: null, revision: scriptRevision });
            if (result.revision) scriptRevision = result.revision;
            uploadResults.append(element('p', `${file.name}：上传成功`));
            await saved(result);
          } catch (error) { uploadResults.append(element('p', `${file.name}：${errorText(error)}`)); }
        }
        await refreshScriptList();
      });
      tools.append(uploadStage, upload); uploadResults = element('div', null, 'management-results');
      scriptNotice = element('p', '', 'hint');
      scriptList = element('div', null, 'management-list');
      scriptEditorArea = element('section', null, 'config-card management-editor');
      head.append(tools, uploadResults, scriptNotice, scriptList); root.append(head, scriptEditorArea);
      drawScripts();
      if (scriptEditor) drawScriptEditor();
    }
    function drawScripts() {
      if (!scriptList) return;
      scriptList.replaceChildren();
      for (const item of scripts) {
        const row = element('article', null, 'management-item');
        const bindings = (item.boundTo || []).map(binding => typeof binding === 'string' ? binding : (binding.name || binding.path)).join('、');
        row.append(element('strong', item.name), element('p', `${item.stage} · ${item.enabled === null ? '配置绑定' : item.enabled ? '已启用' : '已禁用'}${bindings ? ` · ${bindings}` : ''}`, 'hint'));
        const actions = element('div', null, 'management-actions');
        actions.append(button('编辑', 'edit-script', () => editScript(item), item.name));
        actions.append(button('下载', 'download-script', () => downloadScript(item), item.name));
        if (item.stage !== 'advancedplist' && item.enabled !== null) actions.append(button(item.enabled ? '停用' : '启用', 'toggle-script', () => toggleScript(item), item.name));
        const remove = button('删除', 'delete-script', () => deleteScript(item), item.name);
        remove.disabled = Boolean(item.boundTo?.length);
        actions.append(remove); row.append(actions); scriptList.append(row);
      }
      if (!scripts.length) scriptList.append(element('p', '暂无脚本', 'empty'));
    }
    async function refreshScriptList() {
      const current = generation;
      const data = await api('/api/scripts');
      if (view !== 'scripts' || current !== generation) return;
      scripts = data.items || []; stages = data.stages || stages; scriptRevision = data.revision; drawScripts();
    }
    async function loadScripts() {
      const current = ++generation;
      try {
        const data = await api('/api/scripts');
        if (view !== 'scripts' || current !== generation) return;
        scripts = data.items || []; stages = data.stages || []; scriptRevision = data.revision;
        buildScripts(doc.getElementById('scripts-content'));
      } catch (error) { report(error, doc.getElementById('scripts-content')); }
    }
    async function newScript() {
      if (!(await mayLeave())) return;
      targetGeneration++;
      scriptEditor = { stage: stages[0]?.id || '', name: '', content: 'async function main(ctx, extra) {\n  return ctx;\n}\n', version: null, revision: scriptRevision, isNew: true };
      setDirty(true); drawScriptEditor();
    }
    async function editScript(item) {
      if (!(await mayLeave())) return;
      const target = ++targetGeneration, current = generation;
      try {
        const result = await request('/api/scripts/read', 'POST', { stage: item.stage, name: item.name });
        if (target !== targetGeneration || current !== generation || view !== 'scripts') return;
        scriptEditor = { ...result, isNew: false };
        setDirty(false); drawScriptEditor();
      } catch (error) { if (target === targetGeneration) report(error, scriptNotice); }
    }
    function drawScriptEditor() {
      const editor = scriptEditor;
      if (!editor) { scriptEditorArea.replaceChildren(); return; }
      scriptEditorArea.replaceChildren(element('h3', editor.isNew ? '新建脚本' : `编辑 ${editor.name}`));
      const stage = stageSelect('script-stage', editor.stage);
      const name = control('input', 'script-name', editor.name);
      const content = control('textarea', 'script-content', editor.content);
      const notice = element('p', '', 'hint');
      const stageHint = element('p', '', 'hint');
      const updateStageHint = () => {
        const description = stages.find(item => item.id === stage.value)?.description || '';
        const activation = stage.value === 'advancedplist'
          ? '在高级自定义图床配置中选择此脚本并保存。'
          : '默认禁用，保存后手动启用。';
        stageHint.textContent = `${description} ${activation}`;
      };
      stage.addEventListener('change', updateStageHint);
      updateStageHint();
      for (const input of [stage, name, content]) {
        input.addEventListener('input', changed); input.addEventListener('change', changed);
      }
      scriptEditorArea.append(element('label', '阶段'), stage, stageHint, element('label', '文件名'), name, element('label', '脚本内容'), content, notice);
      const actions = element('div', null, 'management-actions');
      actions.append(button('保存内容', 'save-script', async () => {
        try {
          if (!editor.isNew && (stage.value !== editor.stage || name.value !== editor.name)) throw new Error('请先移动或重命名脚本');
          const submitted = { stage: stage.value, name: name.value, content: content.value };
          const editGeneration = targetGeneration, viewGeneration = generation;
          const result = await request('/api/scripts', 'PUT', { ...submitted, version: editor.version, revision: editor.revision });
          Object.assign(editor, { ...submitted, version: result.version, revision: result.revision || editor.revision, isNew: false });
          scriptRevision = result.revision || scriptRevision;
          if (editGeneration === targetGeneration && viewGeneration === generation) setDirty(false);
          await saved(result);
          if (view === 'scripts') await refreshScriptList();
          if (scriptEditor === editor && editGeneration === targetGeneration && viewGeneration === generation) drawScriptEditor();
        } catch (error) { report(error, notice); }
      }));
      if (!editor.isNew) {
        const move = button('移动或重命名', 'move-script', async () => {
          try {
            if (editor.boundTo?.length && stage.value !== editor.stage) throw new Error('被引用的脚本不能跨阶段移动');
            const targetStage = stage.value, targetName = name.value, viewGeneration = generation;
            const result = await request('/api/scripts/move', 'POST', { stage: editor.stage, name: editor.name, version: editor.version, revision: editor.revision, targetStage, targetName });
            Object.assign(editor, { stage: targetStage, name: targetName, version: result.version || editor.version, revision: result.revision || editor.revision });
            scriptRevision = result.revision || scriptRevision;
            if (scriptEditor === editor && viewGeneration === generation) setDirty(content.value !== editor.content || stage.value !== targetStage || name.value !== targetName);
            await saved(result);
            if (view === 'scripts') await refreshScriptList();
          } catch (error) { report(error, notice); }
        });
        actions.append(move);
      }
      scriptEditorArea.append(actions);
    }
    async function downloadScript(item) {
      try {
        const result = await request('/api/scripts/read', 'POST', { stage: item.stage, name: item.name });
        const url = window.URL.createObjectURL(new Blob([result.content], { type: 'text/javascript;charset=utf-8' }));
        const link = element('a'); link.href = url; link.download = item.name; doc.body.append(link); link.click(); link.remove();
        window.setTimeout(() => window.URL.revokeObjectURL(url), 1000);
      } catch (error) { report(error, scriptNotice); }
    }
    async function toggleScript(item) {
      try {
        const result = await request('/api/scripts/toggle', 'POST', { stage: item.stage, name: item.name, version: item.version, enabled: !item.enabled, revision: scriptRevision });
        scriptRevision = result.revision || scriptRevision;
        await saved(result); await refreshScriptList();
      } catch (error) { report(error, scriptNotice); }
    }
    async function deleteScript(item) {
      if (!window.confirm(`删除脚本 ${item.name}？`)) return;
      try {
        const result = await request('/api/scripts/delete', 'POST', { stage: item.stage, name: item.name, version: item.version, revision: scriptRevision });
        scriptRevision = result.revision || scriptRevision;
        await saved(result); await refreshScriptList();
      } catch (error) { report(error, scriptNotice); }
    }
    async function open(next) {
      if (!['plugins', 'scripts'].includes(next)) throw new Error('未知管理页面');
      if (!(await mayLeave())) return false;
      setDirty(false); scriptEditor = null; targetGeneration++;
      view = next;
      const current = ++generation;
      if (next === 'scripts') { await loadScripts(); return true; }
      try {
        const [data, store] = await Promise.all([api('/api/plugins'), api('/api/catalog')]);
        if (current !== generation || view !== next) return false;
        plugins = data.items || []; pluginRevision = data.revision; catalog = store;
        buildPlugins(doc.getElementById('plugins-content'));
      } catch (error) { if (current === generation) report(error, doc.getElementById('plugins-content')); }
      return true;
    }
    return { open, isDirty: () => dirty, clearDirty: () => setDirty(false) };
  }
  window.PicListManagement = { create };
}());
