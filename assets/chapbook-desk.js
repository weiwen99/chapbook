/* 单层书桌: 统一的顶栏 + 文件栏 + 阅读栏. 目录与阅读各自拥有请求和提交点,
 * 刷新目录不触碰正文; 打开/移除/更新只影响阅读栏的当前文件。 */
function installDesk(api) {
  const { state, readPref, writePref, parentEncodedPath, actionUrl, browseActionUrl } = api;
  const svg = (cls, path) => `<svg class="${cls}" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
  const G_DESK = 'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2M10 4v16M6 8h1m-1 4h1';
  const G_LIST = 'M4 5h1m4 0h11M4 12h1m4 0h11M4 19h1m4 0h11';
  const G_GRID = 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z';
  const G_SEARCH = 'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0ZM16 16l5 5';
  const G_FILTER = 'M3 6h18M6 12h12m-9 6h6';
  const G_REFRESH = 'M20 10a8 8 0 1 0-1 7m-4-7h5V5';
  const G_UP = 'M12 20V4m-7 7 7-7 7 7';
  const G_LEFT = 'M15 5l-7 7 7 7';
  const G_FOLDER = 'M2 7q0-1 1-1h6l2.5 3H21q1 0 1 1v9q0 1-1 1H3q-1 0-1-1zM2 11h20';
  const G_FILE = 'M4 2h10l6 6v14H4zM14 2v6h6';
  const G_PDF = 'M7 17Q15 3 12 11T17 16Q11 14 7 17';
  const G_IMG = 'M5 18l5-5 3 3 2-2 4 4 M8 9h1';
  const G_CODE = 'M10 10l-3 3 3 3m4-6 3 3-3 3';
  const G_TABLE = 'M4 11h16M4 16h16M10 11v10';
  const G_TXT = 'M8 10h6m-6 4h8m-8 4h5';
  const dots = (cls) => `<svg class="${cls}" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false" fill="currentColor" stroke="none"><circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/></svg>`;

  const desk = document.createElement('div');
  desk.className = 'cb-desk-shell';
  desk.innerHTML = `
    <header class="cb-topbar">
      <a class="cb-brand" id="desk-brand" href="/" aria-label="Chapbook 首页">
        <span class="cb-brand-mark" aria-hidden="true"></span>
        <span class="cb-brand-name">Chapbook</span>
      </a>
      <div class="cb-path">
        <a class="cb-icon-btn cb-path-up" id="desk-up" data-cb-parent aria-label="上级目录" title="上级目录">${svg('cb-ui-icon', G_UP)}</a>
        <nav class="cb-breadcrumb" id="desk-crumbs" aria-label="面包屑"></nav>
      </div>
      <div class="cb-view-group" role="group" aria-label="浏览视图">
        <button type="button" class="cb-view-btn cb-desk-link" data-cb-view="desk" data-view="desk" aria-pressed="true" aria-label="书桌视图" data-cb-tip="书桌视图">${svg('cb-ui-icon', G_DESK)}<span class="cb-view-label">书桌</span></button>
        <button type="button" class="cb-view-btn" data-cb-view="list" data-view="list" aria-pressed="false" aria-label="列表视图" data-cb-tip="列表视图">${svg('cb-ui-icon', G_LIST)}<span class="cb-view-label">列表</span></button>
        <button type="button" class="cb-view-btn" data-cb-view="grid" data-view="grid" aria-pressed="false" aria-label="网格视图" data-cb-tip="网格视图">${svg('cb-ui-icon', G_GRID)}<span class="cb-view-label">网格</span></button>
      </div>
      <details class="cb-finder">
        <summary class="cb-icon-btn cb-finder-summary" aria-label="搜索所有目录" title="搜索所有目录" data-cb-tip="搜索所有目录">${svg('cb-ui-icon', G_SEARCH)}</summary>
        <div class="cb-finder-pop">
          <form class="cb-search" action="/__/search" method="get" role="search">
            <label class="cb-filter">
              <span class="cb-scope">全部目录</span>
              ${svg('cb-ui-icon', G_SEARCH)}
              <input type="search" name="q" id="cb-desk-search-q" placeholder="搜索所有目录" aria-label="搜索所有目录" autocomplete="off">
            </label>
            <input type="hidden" name="sort" value="">
            <input type="hidden" name="hidden" value="">
            <button type="submit" class="cb-btn cb-search-submit">搜索</button>
          </form>
        </div>
      </details>
      <button type="button" class="cb-icon-btn cb-refresh" id="desk-refresh" aria-label="刷新" title="刷新" data-cb-tip="刷新">${svg('cb-ui-icon', G_REFRESH)}</button>
      <details class="cb-more">
        <summary class="cb-icon-btn cb-more-btn" id="desk-more" aria-label="浏览选项" title="浏览选项" data-cb-tip="浏览选项">${dots('cb-ui-icon')}</summary>
        <div class="cb-menu-panel cb-more-menu" role="group" aria-label="浏览选项">
          <h4>浏览选项</h4>
          <div id="desk-settings">
            <button type="button" class="cb-menu-item cb-menu-check" id="desk-hidden" data-cb-hidden-toggle aria-pressed="false">${svg('cb-ui-icon', 'M2 12C6 2 18 2 22 12 18 22 6 22 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0')}<span>显示隐藏项</span></button>
            <button type="button" class="cb-menu-item cb-menu-check" id="desk-group" aria-pressed="true"><span>文件夹优先</span></button>
            <button type="button" class="cb-menu-item" id="desk-modes">新增文件的查看方式 <span></span> <span aria-hidden="true">›</span></button>
            <button type="button" class="cb-menu-item" id="desk-clear"><span>清除新增标记</span></button>
          </div>
          <div id="desk-method" hidden>
            <button type="button" class="cb-menu-item" id="desk-return"><span>‹ 新增文件的查看方式</span></button>
            <button type="button" class="cb-menu-item" data-mode="step"><span>逐个定位</span></button>
            <button type="button" class="cb-menu-item" data-mode="only"><span>只看新增</span></button>
            <button type="button" class="cb-menu-item" data-mode="float"><span>浮层速览</span></button>
          </div>
        </div>
      </details>
    </header>
    <div class="cb-desk-body">
      <aside class="desk-files" aria-label="文件栏">
        <div class="desk-tools">
          <label class="cb-filter">
            ${svg('cb-ui-icon', G_FILTER)}
            <input type="search" id="desk-filter" aria-label="筛选当前目录" placeholder="筛选当前目录" autocomplete="off">
            <kbd>/</kbd>
          </label>
          <select id="desk-sort" class="desk-sort-select" aria-label="排序"></select>
          <button type="button" id="desk-new" hidden></button>
          <span class="cb-gap"></span>
          <button type="button" id="desk-dirs" class="cb-count-btn"></button>
          <button type="button" id="desk-count" class="cb-count-btn"></button>
        </div>
        <div class="desk-stack">
          <div class="desk-list" tabindex="0" aria-label="当前目录"></div>
          <div class="desk-float" hidden>
            <div>新增文件<button type="button" id="desk-close-float">收起</button></div>
            <div class="desk-recent"></div>
          </div>
        </div>
        <div class="desk-foot">
          <span role="status" id="desk-status"></span>
          <span id="desk-paging" hidden>
            <button type="button" id="desk-prev" aria-label="上一个新增文件">↑</button>
            <button type="button" id="desk-next" aria-label="下一个新增文件">↓</button>
            <button type="button" id="desk-exit">返回原处</button>
          </span>
        </div>
      </aside>
      <div class="desk-split" tabindex="0" role="separator" aria-label="文件栏宽度，回车复原" aria-orientation="vertical" title="拖动调整，双击复原"></div>
      <main class="desk-reader">
        <div class="desk-bar">
          <button type="button" id="desk-back" aria-label="返回文件栏">${svg('cb-ui-icon', G_LEFT)}<span>文件</span></button>
          <bdi dir="auto" id="desk-title"></bdi>
          <span data-cb-paper-tools></span>
          <span class="desk-bar-actions">
            <button type="button" id="desk-locate" disabled>定位当前</button>
            <button type="button" id="desk-focus" title="专注阅读">专注</button>
            <button type="button" id="desk-source" hidden>源码</button>
            <a id="desk-open" target="_blank" rel="noopener" title="在新标签打开">新标签</a>
            <a id="desk-download" title="下载原文件" aria-label="下载原文件">下载</a>
          </span>
          <button type="button" class="cb-icon-btn desk-bar-more" id="desk-bar-more" aria-label="阅读操作" aria-expanded="false">${dots('cb-ui-icon')}</button>
        </div>
        <div id="desk-update" role="status" hidden><span></span><button type="button">重新加载</button></div>
        <div class="desk-content" tabindex="0"></div>
      </main>
    </div>`;
  const $ = selector => desk.querySelector(selector);
  const bodyEl = $('.cb-desk-body');
  const list = $('.desk-list');
  const recent = $('.desk-recent');
  const content = $('.desk-content');
  const filter = $('#desk-filter');
  const status = $('#desk-status');
  const moreDetails = $('details.cb-more');
  const readerBar = $('.desk-bar');
  const narrow = matchMedia('(max-width: 760px)');
  const positions = new Map();
  const modes = Array.from(desk.querySelectorAll('[data-mode]'));
  let mode = modes.find(b => b.dataset.mode === readPref('cb-new-mode')) || modes[0];
  let grouped = readPref('cb-group') !== '0';
  let entries = [];
  let shown = [];
  let baseline = null;
  let additions = new Set();
  let tour = null;
  let restore = null;
  let mobileAnchor;
  let request = null;
  let timer;
  let preview = null;
  let revision = null;
  let source = false;
  let dispose;
  let paperHandle = null;

  function ordinary(event) {
    return !event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey &&
      !event.shiftKey && !event.altKey;
  }

  // 所有文件系统字符串按安全显示文本写入，链接单独使用规范 identity。
  function label(text) {
    const node = document.createElement('bdi');
    node.dir = 'auto';
    node.textContent = text;
    return node;
  }

  function linkDirectory(link, path) {
    link.href = api.contextUrl('directory', path);
    link.onclick = event => {
      if (!ordinary(event)) return;
      event.preventDefault();
      navigate(path);
    };
  }

  function breadcrumbs(directory) {
    const crumbs = $('#desk-crumbs');
    const parent = parentEncodedPath(state.path);
    $('#desk-up').hidden = !state.path;
    if (state.path) linkDirectory($('#desk-up'), parent);
    crumbs.replaceChildren();
    const parts = state.path.split('/');
    const names = directory ? ['根目录', ...directory.split('/')] : ['根目录'];
    names.forEach((name, i) => {
      const link = document.createElement('a');
      link.append(label(name));
      linkDirectory(link, parts.slice(0, i).join('/'));
      if (i) {
        const sep = document.createElement('span');
        sep.className = 'cb-crumb-sep';
        sep.textContent = '/';
        crumbs.append(sep);
      }
      const current = i === names.length - 1;
      if (current) {
        link.className = 'cb-current';
        link.removeAttribute('href');
        link.onclick = null;
      }
      crumbs.append(link);
    });
    crumbs.title = '/' + directory;
    crumbs.scrollLeft = crumbs.scrollWidth;
  }

  // 与服务端 render::entry_tone 保持同一分类表; 无点或点开头的名称没有扩展名.
  function entryTone(entry) {
    if (entry.dir) return 'folder';
    const dot = entry.name.lastIndexOf('.');
    const ext = dot > 0 ? entry.name.slice(dot + 1).toLowerCase() : '';
    if (ext === 'pdf') return 'pdf';
    if (/^(png|jpe?g|gif|webp|svg|avif|ico|bmp)$/.test(ext)) return 'image';
    if (/^(csv|tsv|xls|xlsx|xlsm|xlsb|ods|numbers)$/.test(ext)) return 'data';
    if (/^(html?|xml|css|js|mjs|cjs|ts|json|rs|py|go|java|c|h|cpp|hpp|sh|yaml|yml|toml|nix|svelte|vue|rb|php|kt|swift|dart|zig)$/.test(ext)) return 'code';
    if (ext === 'md') return 'md';
    if (ext === 'org') return 'org';
    if (/^(mp3|wav|flac|m4a|ogg|mp4|mov|mkv|webm)$/.test(ext)) return 'media';
    return 'text';
  }

  function fileIcon(entry) {
    const tone = entryTone(entry);
    const mark = tone === 'folder' ? G_FOLDER :
      tone === 'pdf' ? G_PDF :
      tone === 'image' ? G_IMG :
      tone === 'code' ? G_CODE :
      tone === 'data' ? G_TABLE :
      tone === 'media' ? G_TXT : G_TXT;
    const inner = entry.dir
      ? `<path d="${mark}"/>`
      : `<path d="${G_FILE}"/>${mark ? `<path d="${mark}"/>` : ''}`;
    const icon = document.createElement('span');
    icon.className = 'cb-symbol cb-tone-' + tone;
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = `<svg class="cb-symbol-svg" viewBox="0 0 24 24" width="19" height="19" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;
    return icon;
  }

  function splitName(name, dir) {
    if (dir) return [name, ''];
    const dot = name.lastIndexOf('.');
    if (dot > 0 && dot < name.length - 1) return [name.slice(0, dot), name.slice(dot)];
    return [name, ''];
  }

  function row(entry) {
    const { name, path, dir } = entry;
    const node = document.createElement(path ? 'a' : 'div');
    node.className = 'desk-row';
    node.title = name;
    node.setAttribute('aria-label', (dir ? '文件夹 ' : '文件 ') + name);
    if (path) {
      node.dataset.browserEntry = '';
      node.dataset.kind = dir ? 'dir' : 'file';
      node.dataset.nativePathEncoded = path;
    }
    const nameWrap = document.createElement('span');
    nameWrap.className = 'cb-name';
    const split = splitName(name, dir);
    const stem = document.createElement('bdi');
    stem.className = 'cb-name-stem';
    stem.dir = 'auto';
    stem.textContent = split[0];
    const titleWrap = document.createElement('span');
    titleWrap.className = 'desk-row-title';
    titleWrap.append(stem);
    if (split[1]) {
      const suffix = document.createElement('bdi');
      suffix.className = 'cb-name-suffix';
      suffix.dir = 'auto';
      suffix.textContent = split[1];
      titleWrap.append(suffix);
    }
    const wrap = document.createElement('span');
    wrap.className = 'cb-name-wrap';
    wrap.append(titleWrap);
    nameWrap.append(fileIcon(entry), wrap);
    if (path && additions.has(path)) {
      const badge = document.createElement('small');
      badge.className = 'cb-new-tag';
      badge.textContent = '新';
      nameWrap.append(badge);
    }
    node.append(nameWrap);
    if (!path) return node;
    if (dir) linkDirectory(node, path);
    else {
      node.href = browseActionUrl(path);
      node.onclick = event => {
        if (!ordinary(event)) return;
        event.preventDefault();
        openFileEntry(entry);
      };
    }
    return node;
  }

  function openFileEntry(entry, pushOverride) {
    const path = entry.path;
    if (!path) return;
    if (tour && additions.has(path)) {
      tour.target = path;
      status.textContent = mode.textContent + ' ' +
        (orderedNew().findIndex(e => e.path === path) + 1) + ' / ' + additions.size;
      if (baseline) baseline.message = status.textContent;
    }
    const push = pushOverride !== undefined ? pushOverride : path !== state.opened;
    state.selected = path;
    state.opened = path;
    state.openedKind = 'reading';
    if (push) api.pushEntry(currentUrl());
    else api.replaceCurrentEntry();
    if (push || !preview) readFile(path, entry);
    else showReader(true);
    mark();
  }

  function mark() {
    api.refreshEntryStates();
    $('#desk-locate').disabled = !state.opened;
    $('#desk-modes span').textContent = mode.textContent;
  }

  function height() {
    return list.firstElementChild?.getBoundingClientRect().height || 31;
  }

  function anchor() {
    const y = list.scrollTop;
    const h = height();
    return { path: shown[Math.floor(y / h)]?.path, offset: y % h, y, query: filter.value };
  }

  function place(saved) {
    const index = saved?.path ? shown.findIndex(e => e.path === saved.path) : -1;
    list.scrollTop = index < 0 ? saved?.y || 0 : index * height() + saved.offset;
  }

  function center(path) {
    const host = tour && mode.dataset.mode === 'float' ? recent : list;
    const node = Array.from(host.children).find(n => n.dataset.nativePathEncoded === path);
    if (node) node.scrollIntoView({ block: 'center', inline: 'nearest' });
  }

  function orderedNew() {
    return entries.filter(e => e.path && additions.has(e.path));
  }

  function replaceRows(host, items) {
    const fragment = document.createDocumentFragment();
    items.forEach(item => fragment.append(row(item)));
    host.replaceChildren(fragment);
  }

  function draw(saved) {
    const active = document.activeElement;
    const focusHost = [list, recent].find(host => host.contains(active) && host !== active);
    const fresh = orderedNew();
    const floating = tour && mode.dataset.mode === 'float';
    const term = filter.value.toLowerCase();
    shown = tour && mode.dataset.mode === 'only' ? fresh :
      entries.filter(e => e.name.toLowerCase().includes(term) || (tour && !floating && additions.has(e.path)));
    replaceRows(list, shown);
    replaceRows(recent, floating ? fresh : []);
    $('.desk-float').hidden = !floating;
    $('#desk-new').hidden = !fresh.length;
    $('#desk-new').textContent = '新增 ' + fresh.length;
    $('#desk-clear').disabled = !fresh.length;
    $('#desk-paging').hidden = !tour;
    const folders = shown.filter(e => e.dir).length;
    $('#desk-dirs').innerHTML = '<b>' + folders + '</b> 文件夹';
    $('#desk-count').innerHTML = '<b>' + (shown.length - folders) + '</b> 文件';
    $('#desk-dirs').disabled = !grouped || !folders;
    $('#desk-count').disabled = !grouped || shown.length === folders;
    $('#desk-dirs').title = grouped ? '跳到文件夹' : '文件夹数';
    $('#desk-count').title = grouped ? '跳到文件' : '文件数';
    status.textContent = tour ? mode.textContent + ' ' + (fresh.findIndex(e => e.path === tour.target) + 1) +
      ' / ' + fresh.length : (shown.length ? '共 ' + shown.length + ' 项' : term ? '无匹配项' : '空目录');
    if (baseline) baseline.message = status.textContent;
    mark();
    place(saved);
    if (focusHost) {
      const match = Array.from(focusHost.children).find(n =>
        n.dataset.nativePathEncoded === active.dataset.nativePathEncoded);
      (match || list).focus({ preventScroll: true });
    }
  }

  function step(delta) {
    const fresh = orderedNew();
    if (!fresh.length) return;
    if (!tour) tour = { saved: anchor(), target: fresh[0].path };
    const i = fresh.findIndex(e => e.path === tour.target);
    tour.target = fresh[(Math.max(0, i) + delta + fresh.length) % fresh.length].path;
    state.selected = tour.target;
    draw(tour.saved);
    center(tour.target);
    api.replaceCurrentEntry();
  }

  function exitTour() {
    const saved = tour?.saved || anchor();
    tour = null;
    filter.value = saved.query;
    draw(saved);
  }

  function menu(open, secondary = false) {
    if (open) moreDetails.open = true;
    else moreDetails.open = false;
    $('#desk-more').setAttribute('aria-expanded', String(open));
    $('#desk-settings').hidden = secondary;
    $('#desk-method').hidden = !secondary;
    $('#desk-modes span').textContent = mode.textContent;
    modes.forEach(b => b.setAttribute('aria-pressed', String(mode === b)));
  }

  function currentUrl() {
    return api.contextUrl('directory', state.path);
  }

  function controls() {
    $('#desk-sort').value = state.rules.sort;
    $('#desk-hidden').setAttribute('aria-pressed', String(state.rules.hidden));
    $('#desk-group').setAttribute('aria-pressed', String(grouped));
    const form = $('.cb-topbar form.cb-search');
    if (form) {
      const sortField = form.querySelector('input[name="sort"]');
      const hiddenField = form.querySelector('input[name="hidden"]');
      if (sortField) sortField.value = state.rules.sort;
      if (hiddenField) hiddenField.value = state.rules.hidden ? '1' : '0';
    }
    document.body.dataset.cbSort = state.rules.sort;
    document.body.dataset.cbHidden = state.rules.hidden ? '1' : '0';
    document.body.dataset.nativePathEncoded = state.path;
    mark();
  }

  function navigate(path, locate = null, historyRestore = false) {
    if (!api.isValidEncodedPath(path)) return;
    if (baseline) positions.set(baseline.path, tour?.saved || anchor());
    state.path = path;
    state.selected = locate;
    if (!historyRestore) api.pushEntry(currentUrl());
    baseline = null;
    entries = [];
    additions.clear();
    tour = null;
    restore = { saved: positions.get(path), locate };
    filter.value = locate ? '' : restore.saved?.query || '';
    $('#desk-crumbs').replaceChildren();
    $('#desk-up').hidden = !path;
    if (path) linkDirectory($('#desk-up'), parentEncodedPath(path));
    draw();
    status.textContent = '读取目录…';
    controls();
    refresh(true);
  }

  // 仅比较同一路径下的相邻成功快照；显式显示隐藏项不算新增。
  function commit(data, url) {
    const before = baseline;
    const same = before?.url === url && before.json === data;
    if (same) {
      if (status.textContent !== before.message) status.textContent = before.message;
      return;
    }
    const payload = JSON.parse(data);
    const next = payload.entries.map(e => {
      const path = api.treePathFromHref(e.href);
      if (path && parentEncodedPath(path) !== state.path) throw new Error('目录不匹配');
      return { ...e, path: path || null };
    });
    const files = new Map(next.filter(e => !e.dir && e.path).map(e => [e.path, e.revision]));
    const saved = restore?.saved || (list.clientHeight ? anchor() : mobileAnchor);
    const locate = restore?.locate;
    if (before && before.hidden === state.rules.hidden) {
      for (const path of files.keys()) if (!before.files.has(path)) additions.add(path);
    }
    for (const path of additions) if (!files.has(path)) additions.delete(path);
    if (tour && !additions.size) {
      restore = { saved: tour.saved };
      tour = null;
    }
    entries = next;
    if (tour && !additions.has(tour.target)) tour.target = orderedNew()[0].path;
    baseline = { path: state.path, url, json: data, files, hidden: state.rules.hidden };
    breadcrumbs(payload.directory);
    draw(restore?.saved || saved);
    if (locate) center(locate);
    restore = null;
    checkRevision();
  }

  async function refresh(restart = false) {
    if (request && !restart) return;
    request?.abort();
    clearTimeout(timer);
    const owner = new AbortController();
    request = owner;
    const timeout = setTimeout(() => owner.abort(), 15000);
    const url = api.treeUrl(state.path) + '&natural=1&group=' + Number(grouped);
    try {
      const res = await fetch(url, { cache: 'no-store', signal: owner.signal });
      if (!res.ok || !res.headers.get('Content-Type')?.includes('application/json')) throw new Error();
      const data = await res.text();
      if (request === owner) commit(data, url);
    } catch (_) {
      if (request === owner) status.textContent = '刷新失败，请重试';
    } finally {
      clearTimeout(timeout);
      if (request === owner) {
        request = null;
        if (!document.hidden) timer = setTimeout(refresh, 10000);
      }
    }
  }

  function checkRevision() {
    if (!state.opened || parentEncodedPath(state.opened) !== baseline?.path) return;
    const rev = baseline.files.get(state.opened);
    if (!baseline.hidden && state.opened.split('/').pop().startsWith('.')) return;
    if (revision == null && rev) revision = rev;
    const titleEl = $('#desk-title');
    if (rev && (titleEl.textContent === '阅读' || !titleEl.textContent)) {
      titleEl.textContent = entries.find(e => e.path === state.opened).name;
    }
    $('#desk-update').hidden = !!rev && rev === revision;
    $('#desk-update span').textContent = rev ? '文件已更新' : '文件已移除';
    $('#desk-update button').hidden = !rev;
  }

  function showReader(show) {
    if (narrow.matches && show && !bodyEl.classList.contains('desk-reading')) mobileAnchor = anchor();
    bodyEl.classList.toggle('desk-reading', show);
    if (narrow.matches && !show && mobileAnchor) place(mobileAnchor);
    if (narrow.matches) (show ? $('#desk-back') : list).focus({ preventScroll: true });
  }

  function empty() {
    preview?.abort();
    preview = null;
    dispose?.();
    dispose = null;
    paperHandle = null;
    bodyEl.classList.add('desk-empty');
    bodyEl.classList.remove('desk-reading');
    $('#desk-update').hidden = true;
    $('#desk-title').textContent = '书桌';
    const welcome = document.createElement('div');
    welcome.className = 'desk-welcome';
    const mark = document.createElement('div');
    mark.innerHTML = svg('cb-ui-icon', G_DESK);
    const text = document.createElement('div');
    text.textContent = '从文件栏选择文件阅读';
    welcome.append(mark, text);
    content.replaceChildren(welcome);
  }

  async function readFile(path, entry, asSource = false, scroll, hash, anchor) {
    if (!path || !api.isValidEncodedPath(path)) return;
    preview?.abort();
    const owner = new AbortController();
    preview = owner;
    dispose?.();
    dispose = null;
    paperHandle = null;
    source = asSource;
    revision = entry?.revision || baseline?.files.get(path);
    const pdf = api.isPdfFile(path, 'file');
    const html = api.isHtmlFile(path, 'file');
    const raw = actionUrl(path);
    raw.searchParams.set('raw', '1');
    $('#desk-open').href = pdf || html ? raw : browseActionUrl(path);
    $('#desk-download').href = actionUrl(path, 'download');
    $('#desk-source').hidden = !html;
    $('#desk-source').textContent = source ? '页面' : '源码';
    $('#desk-update').hidden = true;
    const titleEl = $('#desk-title');
    const fallbackName = entry?.name || entries.find(e => e.path === path)?.name || '阅读';
    titleEl.textContent = fallbackName;
    titleEl.title = fallbackName;
    bodyEl.classList.remove('desk-empty');
    const slot = $('[data-cb-paper-tools]');
    if (slot) slot.replaceChildren();
    content.textContent = '正在打开…';
    readerBar.classList.remove('cb-actions-open');
    $('#desk-bar-more').setAttribute('aria-expanded', 'false');
    showReader(true);
    content.scrollTop = 0;
    state.opened = path;
    state.openedKind = 'reading';
    mark();
    if (pdf && navigator.pdfViewerEnabled === false) {
      content.textContent = '此浏览器不支持内嵌 PDF，请在新标签打开或下载。';
      return;
    }
    if (pdf) {
      const frame = document.createElement('iframe');
      frame.className = 'desk-pdf';
      frame.title = 'PDF 预览';
      frame.src = raw;
      content.replaceChildren(frame);
      return;
    }
    const url = browseActionUrl(path, 'fragment');
    if (source) url.searchParams.set('source', '1');
    try {
      const res = await fetch(url, { cache: 'no-store', signal: owner.signal });
      const text = await api.readFragmentResponse(res);
      if (preview !== owner) return;
      // template 惰性解析，验证根节点与 identity 后才连接（包括沙箱 iframe）。
      const template = document.createElement('template');
      template.innerHTML = text;
      const wrapper = template.content.firstElementChild;
      if (api.wrapperSurface(wrapper) !== 'reading' || wrapper.dataset.nativePathEncoded !== path) {
        throw new Error('响应与预览目标不符');
      }
      const title = wrapper.querySelector('.cb-frag-title')?.textContent;
      if (title) {
        titleEl.textContent = title;
        titleEl.title = title;
      }
      // 文档相对链接以文件而非当前文件栏目录为基准。锚点留在本页。
      for (const node of wrapper.querySelectorAll('a[href],img[src]')) {
        const attr = node.matches('a') ? 'href' : 'src';
        const value = node.getAttribute(attr);
        if (!value || value.startsWith('#')) continue;
        try { node.setAttribute(attr, new URL(value, raw).href); } catch (_) { /* 保留原链接 */ }
      }
      content.replaceChildren(wrapper);
      if (!api.wrapperIsPlaceholder(wrapper)) {
        const paper = api.enhancePaper(wrapper, path, content, scroll, hash, slot, anchor);
        paperHandle = paper || null;
        const toc = wrapper.querySelector('.cb-doc-toc nav');
        const media = matchMedia('(min-width: 75rem)');
        let spy;
        function track() {
          spy?.();
          spy = toc && api.installTocSpy(wrapper.querySelector('.cb-doc'), toc, content);
        }
        track();
        media.addEventListener('change', track);
        dispose = () => {
          media.removeEventListener('change', track);
          paper?.();
          if (paperHandle === paper) paperHandle = null;
          spy?.();
          if (slot) slot.replaceChildren();
        };
      }
      api.renderJsonIn(wrapper);
      api.renderMermaidIn(wrapper);
    } catch (_) {
      if (preview === owner) {
        preview = null;
        content.textContent = '无法预览。请重试或在新标签打开。';
      }
    }
  }

  function changeRules() {
    controls();
    api.replaceCurrentEntry(currentUrl());
    refresh(true);
  }

  function visibility() {
    if (!document.hidden) refresh();
    else {
      clearTimeout(timer);
      request?.abort();
      request = null;
    }
  }

  function historyRestore() {
    const snapshot = api.readSnapshot();
    if (!snapshot || snapshot.view !== 'desk') {
      location.reload();
      return;
    }
    const prior = { path: state.path, opened: state.opened };
    api.applySnapshot(snapshot);
    if (snapshot.legacy) api.replaceCurrentEntry();
    if (state.path !== prior.path) navigate(state.path, state.selected, true);
    else {
      controls();
      refresh(true);
    }
    if (prior.opened !== state.opened) {
      if (state.opened) {
        readFile(state.opened, entries.find(e => e.path === state.opened), false,
          snapshot.scroll ?? undefined, location.hash, snapshot.anchor ?? null);
      } else empty();
    }
    mark();
  }

  $('#desk-more').addEventListener('click', () => {
    queueMicrotask(() => {
      const open = moreDetails.open;
      $('#desk-more').setAttribute('aria-expanded', String(open));
      if (open) {
        $('#desk-settings').hidden = false;
        $('#desk-method').hidden = true;
        $('#desk-modes span').textContent = mode.textContent;
        modes.forEach(b => b.setAttribute('aria-pressed', String(mode === b)));
      }
    });
  });
  $('#desk-modes').onclick = () => { menu(true, true); mode.focus(); };
  $('#desk-return').onclick = () => { menu(true); $('#desk-modes').focus(); };
  document.addEventListener('click', event => {
    if (moreDetails.open && !event.target.closest('details.cb-more')) menu(false);
    const finder = $('details.cb-finder');
    if (finder && finder.open && !event.target.closest('details.cb-finder')) finder.open = false;
    if (readerBar.classList.contains('cb-actions-open') && !event.target.closest('.desk-bar')) {
      readerBar.classList.remove('cb-actions-open');
      $('#desk-bar-more').setAttribute('aria-expanded', 'false');
    }
  });
  document.addEventListener('keydown', event => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
    const target = event.target;
    if (event.key === 'Escape') {
      if (moreDetails.open) {
        const inside = moreDetails.contains(document.activeElement);
        menu(false);
        if (inside) $('#desk-more').focus();
        event.preventDefault();
        return;
      }
      const finder = $('details.cb-finder');
      if (finder && finder.open) {
        finder.open = false;
        finder.querySelector('summary')?.focus();
        event.preventDefault();
        return;
      }
      if (readerBar.classList.contains('cb-actions-open')) {
        readerBar.classList.remove('cb-actions-open');
        $('#desk-bar-more').setAttribute('aria-expanded', 'false');
        $('#desk-bar-more').focus();
        event.preventDefault();
        return;
      }
      if (target && target.matches && target.matches('#desk-filter')) {
        if (target.value) {
          target.value = '';
          tour = null;
          draw();
        } else target.blur();
        event.preventDefault();
        return;
      }
      if (tour && $('.desk-files').contains(target)) {
        exitTour();
        event.preventDefault();
      }
      return;
    }
    if (api.isEditableTarget(target)) return;
    if (target && target.closest && target.closest('details[open]')) return;
    if (event.key === 'j' || event.key === 'ArrowDown') {
      if (api.moveSelection(1)) { mark(); event.preventDefault(); }
      return;
    }
    if (event.key === 'k' || event.key === 'ArrowUp') {
      if (api.moveSelection(-1)) { mark(); event.preventDefault(); }
      return;
    }
    if (event.key === 'Enter' && target && target.closest &&
        target.closest('a, button, summary')) return;
    if (event.key === 'Enter') {
      const path = state.selected;
      if (path) {
        const entry = entries.find(e => e.path === path);
        if (entry) {
          event.preventDefault();
          if (entry.dir) navigate(path, path);
          else openFileEntry(entry);
        }
      }
      return;
    }
    if (event.key === 'Backspace') {
      if (state.path) {
        event.preventDefault();
        const parent = parentEncodedPath(state.path);
        if (parent !== null) navigate(parent, null);
      }
      return;
    }
    if (event.key === '/') {
      filter.focus();
      event.preventDefault();
    }
  });
  modes.forEach(b => b.onclick = () => {
    mode = b;
    writePref('cb-new-mode', mode.dataset.mode);
    menu(false);
    $('#desk-more').focus();
    if (tour) step(0);
  });
  $('#desk-clear').onclick = () => { additions.clear(); menu(false); exitTour(); };
  $('#desk-new').onclick = () => step(0);
  $('#desk-prev').onclick = () => step(-1);
  $('#desk-next').onclick = () => step(1);
  $('#desk-exit').onclick = $('#desk-close-float').onclick = exitTour;
  $('#desk-refresh').onclick = () => refresh(true);
  $('#desk-hidden').onclick = () => {
    state.rules.hidden = !state.rules.hidden;
    api.persistHidden(state.rules.hidden);
    changeRules();
  };
  $('.cb-topbar form.cb-search').onsubmit = event => {
    event.preventDefault();
    location.href = api.contextUrl('search', '', event.target.elements.q.value);
  };
  for (const view of desk.querySelectorAll('[data-cb-view]')) {
    view.onclick = () => {
      const next = view.dataset.cbView;
      if (next === 'desk') return;
      api.persistView(next);
      const readingOpened = state.opened && state.openedKind === 'reading' ? state.opened : null;
      const scroll = readingOpened && content.getClientRects().length ? content.scrollTop : null;
      const anchor = readingOpened && paperHandle && typeof paperHandle.captureAnchor === 'function'
        ? paperHandle.captureAnchor() : null;
      api.handoff({
        kind: 'directory', path: state.path, locate: state.selected,
        opened: readingOpened, openedKind: readingOpened ? 'reading' : null,
        sameLocation: true, hash: location.hash, scroll, anchor,
      }, next);
    };
  }
  $('#desk-brand').onclick = event => {
    if (!ordinary(event)) return;
    event.preventDefault();
    navigate('');
  };
  for (const [key, text] of Object.entries({ Name: '名称', Type: '类型', Size: '大小',
    LastModified: '修改时间', LastAccess: '访问时间', Creation: '创建时间' })) {
    $('#desk-sort').add(new Option(text + ' ↑', key + ':Asc'));
    $('#desk-sort').add(new Option(text + ' ↓', key + ':Desc'));
  }
  $('#desk-sort').onchange = event => {
    state.rules.sort = event.target.value;
    api.persistSort(state.rules.sort);
    changeRules();
  };
  $('#desk-group').onclick = () => {
    grouped = !grouped;
    writePref('cb-group', String(Number(grouped)));
    changeRules();
  };
  $('#desk-dirs').onclick = () => { list.scrollTop = 0; };
  $('#desk-count').onclick = () => { list.scrollTop = shown.findIndex(e => !e.dir) * height(); };
  filter.oninput = () => { tour = null; draw(); };
  $('#desk-locate').onclick = () => {
    if (!state.opened) return;
    const path = parentEncodedPath(state.opened);
    if (path !== state.path) navigate(path, state.opened);
    else {
      tour = null;
      filter.value = '';
      state.selected = state.opened;
      draw();
      center(state.opened);
    }
  };
  $('#desk-back').onclick = () => showReader(false);
  $('#desk-source').onclick = () => readFile(state.opened, null, !source);
  $('#desk-update button').onclick = () => readFile(state.opened,
    entries.find(e => e.path === state.opened), source);
  $('#desk-focus').onclick = event => {
    const focused = bodyEl.classList.toggle('desk-focused');
    event.currentTarget.textContent = focused ? '文件栏' : '专注';
  };
  $('#desk-bar-more').onclick = event => {
    event.stopPropagation();
    const open = readerBar.classList.toggle('cb-actions-open');
    event.currentTarget.setAttribute('aria-expanded', open ? 'true' : 'false');
  };
  $('.desk-bar-actions').addEventListener('click', event => {
    if (event.target.closest('a, button')) {
      readerBar.classList.remove('cb-actions-open');
      $('#desk-bar-more').setAttribute('aria-expanded', 'false');
    }
  });
  narrow.onchange = () => {
    bodyEl.classList.remove('desk-focused');
    $('#desk-focus').textContent = '专注';
  };
  document.body.replaceChildren(desk);
  installDeskDivider(desk, $('.desk-split'), api);
  installScrollThumb(list, 3); // 文件栏右侧留给分隔线
  installScrollThumb(content, 0);
  menu(false);
  controls();
  if (state.opened) readFile(state.opened, null, false, api.initialScroll, location.hash, api.initialAnchor);
  else empty();
  restore = { locate: state.selected };
  refresh();
  window.addEventListener('popstate', historyRestore);
  window.addEventListener('focus', visibility);
  document.addEventListener('visibilitychange', visibility);
  window.addEventListener('pageshow', e => { if (e.persisted) historyRestore(); });
}

function installDeskDivider(desk, split, api) {
  let width = Number(api.readPref('cb-desk-width')) || 360;
  let pointer = null;
  function apply(next, save) {
    const max = Math.max(290, Math.min(680, innerWidth - 360));
    if (save) {
      width = Math.max(290, Math.min(max, next));
      api.writePref('cb-desk-width', String(width));
    }
    const actual = Math.round(Math.max(290, Math.min(max, next)));
    desk.style.setProperty('--file-width', actual + 'px');
    split.setAttribute('aria-valuenow', String(actual));
    split.setAttribute('aria-valuemin', '290');
    split.setAttribute('aria-valuemax', String(max));
  }
  split.onpointerdown = event => {
    if (!api.canStartDeskResize(event, pointer)) return;
    pointer = event.pointerId;
    split.setPointerCapture(pointer);
  };
  split.onpointermove = event => {
    if (api.ownsDeskResize(event, pointer)) apply(event.clientX, false);
  };
  split.onpointerup = event => {
    if (!api.ownsDeskResize(event, pointer)) return;
    pointer = null;
    apply(event.clientX, true);
  };
  split.onlostpointercapture = () => { pointer = null; apply(width, false); };
  split.ondblclick = () => apply(360, true);
  split.onkeydown = event => {
    const current = Number(split.getAttribute('aria-valuenow'));
    if (event.key === 'Enter') apply(360, true);
    else if (event.key === 'ArrowLeft') apply(current - 16, true);
    else if (event.key === 'ArrowRight') apply(current + 16, true);
    else return;
    event.preventDefault();
  };
  window.addEventListener('resize', () => apply(width, false));
  apply(width, false);
}

// 原生滚动区各安装一次。浮标不截获滚轮或行点击，只从滑块上开始拖动。
function installScrollThumb(pane, inset) {
  if (!window.ResizeObserver || !window.PointerEvent || !pane.setPointerCapture ||
      !window.CSS?.supports('scrollbar-width', 'none')) return;
  const desktop = matchMedia('(hover:hover) and (pointer:fine) and (forced-colors:none) and (prefers-contrast:no-preference)');
  const touch = matchMedia('(any-pointer:coarse)');
  if (!desktop.addEventListener) return;
  const thumb = document.createElement('div');
  thumb.className = 'desk-thumb';
  thumb.setAttribute('aria-hidden', 'true');
  thumb.style.right = inset + 4 + 'px';
  pane.after(thumb);
  let drag, timer, travel, range;

  function stop() {
    if (drag && pane.hasPointerCapture(drag.id)) pane.releasePointerCapture(drag.id);
    drag = null;
    thumb.classList.remove('hot');
  }
  function place() {
    thumb.style.top = pane.offsetTop + 4 + travel * pane.scrollTop / range + 'px';
  }
  function measure() {
    const height = pane.clientHeight;
    const enabled = desktop.matches && !touch.matches && height > 40;
    pane.classList.toggle('desk-overlay', enabled);
    range = pane.scrollHeight - height;
    thumb.hidden = !enabled || range <= 0;
    if (thumb.hidden) {
      stop();
      clearTimeout(timer);
      thumb.classList.remove('moving');
      return;
    }
    const length = Math.max(32, (height - 8) * height / pane.scrollHeight);
    travel = height - 8 - length;
    thumb.style.height = length + 'px';
    place();
  }
  // 文件切换时只观察新的 fragment；列表行等高，增删和行高变化都要重算。
  const observer = new ResizeObserver(measure);
  function watch() {
    stop();
    observer.disconnect();
    observer.observe(pane);
    if (pane.firstElementChild) observer.observe(pane.firstElementChild);
    measure();
  }
  new MutationObserver(watch).observe(pane, { childList: true });
  desktop.addEventListener('change', measure);
  touch.addEventListener('change', measure);
  watch();
  pane.addEventListener('scroll', () => {
    if (thumb.hidden) return;
    place();
    thumb.classList.add('moving');
    clearTimeout(timer);
    timer = setTimeout(() => thumb.classList.remove('moving'), 900);
  }, { passive: true });

  function near(event) {
    if (thumb.hidden || event.pointerType !== 'mouse') return false;
    const distance = pane.getBoundingClientRect().right - inset - event.clientX;
    return distance >= 0 && distance < 16;
  }
  pane.addEventListener('pointermove', event => {
    if (!drag) thumb.classList.toggle('hot', near(event));
    else if (event.pointerId === drag.id) {
      pane.scrollTop = drag.top + (event.clientY - drag.y) * range / travel;
    }
  });
  pane.addEventListener('pointerleave', () => { if (!drag) thumb.classList.remove('hot'); });
  pane.addEventListener('pointerdown', event => {
    if (drag || event.button || !near(event)) return;
    const rect = thumb.getBoundingClientRect();
    if (event.clientY < rect.top || event.clientY > rect.bottom) return;
    event.preventDefault();
    pane.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, y: event.clientY, top: pane.scrollTop };
    thumb.classList.add('hot');
  }, true);
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    pane.addEventListener(type, event => {
      if (drag?.id !== event.pointerId) return;
      stop();
      if (type === 'pointerup' && near(event)) thumb.classList.add('hot');
    });
  }
  window.addEventListener('blur', stop);
}
