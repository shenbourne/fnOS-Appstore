(() => {
  const pageSize = 24;
  const labels = { github: 'GitHub', 'aws-s3-plist': 'S3 兼容', local: '本地', webdavplist: 'WebDAV', sftpplist: 'SFTP' };
  const providerName = provider => labels[provider] || provider || '旧上传记录';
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

  function picture(entry, lazy) {
    const holder = element('div', 'gallery-picture');
    const external = webUrl(entry.url);
    const temporary = external && new URL(external).searchParams.has('X-Amz-Signature');
    const original = entry.hasLocalPreview || (entry.hasSignedPreview && (!external || temporary))
      ? `/api/gallery/preview?id=${encodeURIComponent(entry.id)}` : external;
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
        ? `/api/gallery/preview?id=${encodeURIComponent(entry.id)}` : entry.hasLocalPreview ? external : '';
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

  function create({ api, copy, toast }) {
    const byId = id => document.getElementById(id);
    const search = byId('gallery-search'), provider = byId('gallery-provider');
    const grid = byId('gallery-grid'), status = byId('gallery-status'), more = byId('gallery-more');
    const preview = byId('gallery-preview'), confirm = byId('gallery-delete');
    const cancel = byId('gallery-delete-cancel'), submit = byId('gallery-delete-submit');
    const failure = byId('gallery-delete-error'), refresh = byId('gallery-refresh');
    let items = [], visible = pageSize, sequence = 0, pending, deleting = false, loading = false, loadError = '';

    function action(text, handler, className = 'text-button') {
      const button = element('button', className, text);
      button.type = 'button';
      button.addEventListener('click', handler);
      return button;
    }

    function card(entry) {
      const item = element('article', 'gallery-card');
      const open = action('', () => {
        byId('gallery-preview-title').textContent = entry.name;
        byId('gallery-preview-image').replaceChildren(picture(entry, false));
        preview.showModal();
      }, 'gallery-open');
      open.setAttribute('aria-label', `预览 ${entry.name}`);
      open.append(picture(entry, true));
      const details = element('div', 'gallery-details');
      const title = element('h2', '', entry.name);
      title.title = entry.name;
      const date = new Date(entry.at);
      const time = Number.isNaN(date.getTime()) ? '' : date.toLocaleString('zh-CN');
      details.append(title, element('p', 'hint', [providerName(entry.provider), time].filter(Boolean).join(' · ')));
      const actions = element('div', 'gallery-card-actions');
      actions.append(action('复制链接', () => copy(entry.url)));
      if (entry.canDelete) {
        actions.append(action('删除云端', () => {
          pending = entry;
          byId('gallery-delete-message').textContent = `将从 ${providerName(entry.provider)} 删除「${entry.name}」。引用此图片的链接可能失效。`;
          failure.textContent = '';
          confirm.showModal();
        }, 'text-button gallery-error'));
      } else {
        actions.append(element('span', 'hint', '仅查看'));
      }
      details.append(actions);
      item.append(open, details);
      return item;
    }

    function render() {
      const keyword = search.value.trim().toLowerCase();
      const matches = items.filter(entry => (!provider.value || (entry.provider || 'legacy') === provider.value) &&
        (!keyword || `${entry.name} ${entry.url}`.toLowerCase().includes(keyword)));
      status.textContent = loading ? '正在加载相册…' : loadError ||
        (matches.length ? `共 ${matches.length} 张图片` : items.length ? '没有符合条件的图片' : '相册里还没有图片');
      grid.replaceChildren(...matches.slice(0, visible).map(card));
      more.hidden = visible >= matches.length;
    }

    function filters() {
      const previous = provider.value;
      const keys = [...new Set(items.map(entry => entry.provider || 'legacy'))];
      provider.replaceChildren(new Option('全部图床', ''), ...keys.map(key => new Option(providerName(key === 'legacy' ? '' : key), key)));
      provider.value = keys.includes(previous) ? previous : '';
    }

    async function load() {
      const request = ++sequence;
      loading = true;
      loadError = '';
      refresh.disabled = true;
      status.textContent = '正在加载相册…';
      try {
        const data = await api('/api/gallery');
        if (request !== sequence) return;
        items = data.items.filter(entry => !entry.deletedAt);
        filters();
      } catch (error) {
        if (request === sequence) loadError = error.message;
      } finally {
        if (request === sequence) {
          loading = false;
          refresh.disabled = false;
          render();
        }
      }
    }

    function reset() {
      sequence++;
      loading = false;
      loadError = '';
      items = [];
      visible = pageSize;
      search.value = '';
      preview.close();
      confirm.close();
      filters();
      render();
    }

    refresh.addEventListener('click', load);
    const filter = () => { visible = pageSize; render(); };
    search.addEventListener('input', filter);
    provider.addEventListener('change', filter);
    more.addEventListener('click', () => { visible += pageSize; render(); });
    preview.addEventListener('close', () => byId('gallery-preview-image').replaceChildren());
    cancel.addEventListener('click', () => confirm.close());
    confirm.addEventListener('cancel', event => { if (deleting) event.preventDefault(); });
    byId('gallery-delete-form').addEventListener('submit', async event => {
      event.preventDefault();
      if (deleting || !pending) return;
      deleting = submit.disabled = cancel.disabled = true;
      failure.textContent = '';
      try {
        await api('/api/gallery', {
          method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: pending.id })
        });
        confirm.close();
        await load();
        refresh.focus();
        toast('已删除云端图片');
      } catch (error) {
        failure.textContent = error.message;
      } finally {
        deleting = submit.disabled = cancel.disabled = false;
      }
    });
    return { load, reset };
  }

  window.PicListGallery = { create };
})();
