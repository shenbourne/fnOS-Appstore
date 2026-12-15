(() => {
  const pageSize = 24;
  const searchDelay = 200;
  const imageTypes = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'bmp', 'ico', 'svg', 'heic', 'heif', 'tif', 'tiff']);
  const labels = { github: 'GitHub', 'aws-s3-plist': 'S3 兼容', local: '本地', webdavplist: 'WebDAV', sftpplist: 'SFTP' };
  const element = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };

  function webUrl(value) {
    try {
      const url = new URL(value);
      if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href;
    } catch {}
    return '';
  }

  function urlName(value) {
    const url = webUrl(value);
    if (!url) return '';
    const name = new URL(url).pathname.split('/').pop();
    try { return decodeURIComponent(name); } catch { return name; }
  }

  const extension = name => name?.split('.').pop().toLowerCase();
  const isImage = entry => !entry.deletedAt && (entry.hasLocalPreview || entry.hasSignedPreview ||
    imageTypes.has(extension(entry.name)) || imageTypes.has(extension(urlName(entry.url))));

  function picture(entry, lazy) {
    const holder = element('div', 'history-picture');
    const external = webUrl(entry.url);
    const temporary = external && new URL(external).searchParams.has('X-Amz-Signature');
    const original = entry.hasLocalPreview || (entry.hasSignedPreview && (!external || temporary))
      ? `/api/history/preview?id=${encodeURIComponent(entry.id)}` : external;
    const placeholder = element('span', 'hint', '图片预览不可用');
    if (!original) {
      holder.append(placeholder);
      return holder;
    }
    const image = element('img');
    image.alt = entry.name;
    image.decoding = 'async';
    image.loading = lazy ? 'lazy' : 'eager';
    image.referrerPolicy = 'no-referrer';
    image.addEventListener('error', () => {
      const alternative = original === external && entry.hasSignedPreview
        ? `/api/history/preview?id=${encodeURIComponent(entry.id)}` : entry.hasLocalPreview ? external : '';
      if (alternative && image.getAttribute('src') !== alternative) {
        image.src = alternative;
        return;
      }
      image.replaceWith(placeholder);
    });
    image.src = original;
    holder.append(image);
    return holder;
  }

  function create({ api, copy, toast, formatLinks, providers }) {
    const byId = id => document.getElementById(id);
    const search = byId('history-search'), provider = byId('history-provider');
    const grid = byId('history-items'), status = byId('history-status');
    const previous = byId('history-prev'), next = byId('history-next'), page = byId('history-page');
    const preview = byId('history-preview'), confirm = byId('history-delete');
    const cancel = byId('history-delete-cancel'), submit = byId('history-delete-submit');
    const failure = byId('history-delete-error'), refresh = byId('refresh-history');
    const gridMode = byId('history-grid-mode'), listMode = byId('history-list-mode');
    const seenProviders = new Set();
    let providerLabels = new Map();
    let entries = [], trail = [], currentCursor = null, nextCursor = null, total = null;
    let request, deleteRequest, pending, searchTimer, loadError = '', mode = 'grid';

    function providerLabel(id) {
      return providerLabels.get(id) || id || '旧上传记录';
    }

    function action(text, handler, className = 'text-button') {
      const button = element('button', className, text);
      button.type = 'button';
      button.addEventListener('click', handler);
      return button;
    }

    function openPreview(entry) {
      byId('history-preview-title').textContent = entry.name;
      byId('history-preview-image').replaceChildren(picture(entry, false));
      preview.showModal();
    }

    function card(entry) {
      const item = element('article', 'history-card history-row');
      item.dataset.id = entry.id;
      const image = isImage(entry);
      let visual;
      if (image) {
        visual = action('', () => openPreview(entry), 'history-open');
        visual.setAttribute('aria-label', `预览 ${entry.name}`);
        visual.append(picture(entry, true));
      } else {
        visual = element('div', 'history-open history-placeholder');
        const name = entry.name?.includes('.') ? entry.name : urlName(entry.url);
        const fileType = name.includes('.') ? extension(name) : 'file';
        visual.append(element('span', 'file-icon', fileType.slice(0, 5).toUpperCase()));
      }
      const details = element('div', 'history-details');
      const title = element('h2', '', entry.name);
      title.title = entry.name;
      const date = new Date(entry.at);
      const time = Number.isNaN(date.getTime()) ? '' : date.toLocaleString('zh-CN');
      details.append(title, element('p', 'hint', [
        providerLabel(entry.provider), time, entry.deletedAt && '已删除云端文件'
      ].filter(Boolean).join(' · ')));
      const actions = element('div', 'history-card-actions');
      actions.append(action('复制链接', () => copy(formatLinks([entry.url], image, entry.name))));
      if (entry.canDelete && !entry.deletedAt) {
        actions.append(action('删除云端', () => {
          pending = entry;
          byId('history-delete-message').textContent =
            `将从 ${providerLabel(entry.provider)} 删除「${entry.name}」。引用此文件的链接可能失效。`;
          failure.textContent = '';
          confirm.showModal();
        }, 'text-button history-error'));
      } else {
        actions.append(element('span', 'hint', entry.deletedAt ? '已删除' : '仅查看'));
      }
      details.append(actions);
      item.append(visual, details);
      return item;
    }

    function render() {
      const loading = Boolean(request || searchTimer);
      const pageNumber = trail.length + 1;
      if (loading) {
        status.textContent = '正在加载上传记录…';
      } else if (loadError) {
        status.textContent = `加载失败：${loadError}`;
      } else if (!entries.length) {
        status.textContent = search.value.trim() || provider.value ? '没有符合条件的上传记录' :
          '还没有上传记录。完成一次上传后，链接会出现在这里。';
      } else {
        status.textContent = `第 ${pageNumber} 页，本页 ${entries.length} 项${total == null ? '' : `，共 ${total} 项`}`;
      }
      grid.dataset.mode = mode;
      grid.replaceChildren(...entries.map(card));
      page.textContent = total === null ? '' : `第 ${pageNumber} 页`;
      previous.disabled = loading || trail.length === 0;
      next.disabled = loading || !nextCursor;
      gridMode.setAttribute('aria-pressed', String(mode === 'grid'));
      listMode.setAttribute('aria-pressed', String(mode === 'list'));
    }

    function updateProviderOptions() {
      const current = provider.value;
      providerLabels = new Map(Object.entries(labels));
      for (const { id, name } of providers()) providerLabels.set(id, name);
      for (const id of seenProviders) {
        if (!providerLabels.has(id)) providerLabels.set(id, id);
      }
      provider.replaceChildren(new Option('全部图床', ''),
        ...Array.from(providerLabels, ([id, name]) => new Option(name, id)));
      provider.value = providerLabels.has(current) ? current : '';
    }

    function cancelLoad() {
      clearTimeout(searchTimer);
      searchTimer = undefined;
      request?.abort();
      request = undefined;
    }

    async function load(cursor = null, requestedTrail = []) {
      cancelLoad();
      const controller = new AbortController();
      request = controller;
      loadError = '';
      render();
      const query = new URLSearchParams({ limit: String(pageSize) });
      const keyword = search.value.trim();
      if (keyword) query.set('search', keyword);
      if (provider.value) query.set('provider', provider.value);
      if (cursor) query.set('cursor', cursor);
      try {
        const data = await api(`/api/history?${query}`, { signal: controller.signal });
        if (request !== controller) return;
        entries = Array.isArray(data.items) ? data.items : [];
        trail = requestedTrail;
        currentCursor = cursor;
        nextCursor = data.nextCursor || null;
        total = Number.isFinite(data.total) ? data.total : null;
        for (const entry of entries) {
          if (entry.provider) seenProviders.add(entry.provider);
        }
        updateProviderOptions();
      } catch (error) {
        if (request === controller) loadError = error.message;
      } finally {
        if (request === controller) {
          request = undefined;
          render();
        }
      }
    }

    function clearPage() {
      entries = [];
      trail = [];
      currentCursor = null;
      nextCursor = null;
      total = null;
      loadError = '';
    }

    function changeFilters(debounce) {
      cancelLoad();
      clearPage();
      if (debounce) {
        searchTimer = setTimeout(() => load(), searchDelay);
        render();
      } else {
        load();
      }
    }

    function setDeleteRequest(controller) {
      deleteRequest = controller;
      submit.disabled = cancel.disabled = Boolean(controller);
    }

    function close() {
      cancelLoad();
      deleteRequest?.abort();
      setDeleteRequest(undefined);
      pending = null;
      preview.close();
      confirm.close();
      byId('history-preview-image').replaceChildren();
      failure.textContent = '';
    }

    function reset() {
      close();
      clearPage();
      seenProviders.clear();
      search.value = '';
      provider.value = '';
      updateProviderOptions();
      render();
    }

    function open() {
      updateProviderOptions();
      return load();
    }

    refresh.addEventListener('click', () => load());
    search.addEventListener('input', () => changeFilters(true));
    provider.addEventListener('change', () => changeFilters(false));
    gridMode.addEventListener('click', () => { mode = 'grid'; render(); });
    listMode.addEventListener('click', () => { mode = 'list'; render(); });
    previous.addEventListener('click', () => {
      if (request || searchTimer || !trail.length) return;
      load(trail.at(-1), trail.slice(0, -1));
    });
    next.addEventListener('click', () => {
      if (request || searchTimer || !nextCursor) return;
      load(nextCursor, [...trail, currentCursor]);
    });

    preview.addEventListener('close', () => byId('history-preview-image').replaceChildren());
    cancel.addEventListener('click', () => confirm.close());
    confirm.addEventListener('cancel', event => { if (deleteRequest) event.preventDefault(); });
    byId('history-delete-form').addEventListener('submit', async event => {
      event.preventDefault();
      if (deleteRequest || !pending) return;
      const controller = new AbortController();
      setDeleteRequest(controller);
      failure.textContent = '';
      try {
        await api('/api/history', {
          method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: pending.id }),
          signal: controller.signal
        });
        if (deleteRequest !== controller) return;
        confirm.close();
        await load(currentCursor, trail);
        if (deleteRequest !== controller) return;
        refresh.focus();
        toast('已删除云端文件');
      } catch (error) {
        if (deleteRequest === controller) failure.textContent = error.message;
      } finally {
        if (deleteRequest === controller) setDeleteRequest(undefined);
      }
    });
    return { open, close, reset };
  }

  window.PicListHistory = { create };
})();
