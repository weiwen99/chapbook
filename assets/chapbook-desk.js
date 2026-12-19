/* 单层文件栏。目录与阅读各自拥有请求和提交点，目录刷新不接触正文。 */
function installDesk(api) {
  const { state, readPref, writePref, parentEncodedPath, actionUrl, browseActionUrl } = api;
  const desk = document.createElement('div');
  desk.className = 'cb-desk';
  desk.innerHTML = `
    <aside class="desk-files" aria-label="文件栏">
      <div class="desk-bar">
        <strong class="desk-brand">Chapbook</strong>
        <button id="desk-new" hidden></button>
        <button id="desk-refresh" title="刷新当前目录" aria-label="刷新当前目录">↻</button>
        <button id="desk-more" aria-label="文件栏选项" aria-expanded="false">⋯</button>
      </div>
      <div class="desk-menu" hidden>
        <div id="desk-settings">
          <button id="desk-modes">新增文件的查看方式 <span></span> ›</button>
          <button id="desk-clear">清除新增标记</button>
          <button id="desk-hidden">显示隐藏项</button>
          <form action="/__/search"><input type="search" name="q" aria-label="搜索所有目录" placeholder="搜索所有目录"><button>搜索</button></form>
          <div class="desk-views">切换到 <button data-view="list">列表</button><button data-view="grid">网格</button></div>
        </div>
        <div id="desk-method" hidden>
          <button id="desk-return">‹ 新增文件的查看方式</button>
          <button data-mode="step">逐个定位</button>
          <button data-mode="only">只看新增</button>
          <button data-mode="float">浮层速览</button>
        </div>
      </div>
      <div class="desk-path">
        <a id="desk-up" aria-label="上级目录" title="上级目录">↑</a>
        <div id="desk-crumbs"></div>
        <button id="desk-locate" disabled>定位当前</button>
      </div>
      <input type="search" id="desk-filter" aria-label="筛选当前目录" placeholder="筛选当前目录">
      <div class="desk-tools">
        <select id="desk-sort" aria-label="排序"></select>
        <button id="desk-group">文件夹优先</button>
        <button id="desk-dirs"></button><button id="desk-count"></button>
      </div>
      <div class="desk-stack">
        <div class="desk-list" tabindex="0" aria-label="当前目录"></div>
        <div class="desk-float" hidden>
          <div>新增文件<button id="desk-close-float">收起</button></div>
          <div class="desk-recent"></div>
        </div>
      </div>
      <div class="desk-foot">
        <span role="status" id="desk-status"></span>
        <span id="desk-paging" hidden>
          <button id="desk-prev" aria-label="上一个新增文件">↑</button>
          <button id="desk-next" aria-label="下一个新增文件">↓</button>
          <button id="desk-exit">返回原处</button>
        </span>
      </div>
    </aside>
    <div class="desk-split" tabindex="0" role="separator" aria-label="文件栏宽度，回车复原" aria-orientation="vertical" title="拖动调整，双击复原"></div>
    <main class="desk-reader">
      <div class="desk-bar">
        <button id="desk-back">‹ 文件</button>
        <button id="desk-focus" title="专注阅读">专注</button>
        <bdi dir="auto" id="desk-title"></bdi>
        <button id="desk-source">源码</button>
        <a id="desk-open" target="_blank" rel="noopener" title="在新标签打开">新标签 ↗</a>
        <a id="desk-download" title="下载原文件" aria-label="下载原文件">⇩</a>
      </div>
      <div id="desk-update" role="status" hidden><span></span><button>重新加载</button></div>
      <div class="desk-content" tabindex="0"></div>
    </main>`;
  const $ = selector => desk.querySelector(selector);
  const list = $('.desk-list');
  const recent = $('.desk-recent');
  const content = $('.desk-content');
  const filter = $('#desk-filter');
  const status = $('#desk-status');
  const narrow = matchMedia('(max-width: 740px)');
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
      if (i) crumbs.append(' / ');
      crumbs.append(link);
    });
    crumbs.title = '/' + directory;
    crumbs.scrollLeft = crumbs.scrollWidth;
  }

  function fileIcon(entry) {
    const ext = entry.name.split('.').pop().toLowerCase();
    const kind = entry.dir ? 'folder' : ext === 'pdf' ? 'pdf' :
      /^(html?|xml|css|js|rs|json)$/.test(ext) ? 'code' :
      /^(png|jpe?g|gif|svg|webp)$/.test(ext) ? 'image' :
      /^(md|org|txt)$/.test(ext) ? 'text' : 'file';
    const marks = {
      folder: 'M2 6h7l2 3h11v11H2z M2 11h20',
      pdf: 'M8 16q6-13 4-7t5 6q-6-2-9 1',
      code: 'M10 10l-3 3 3 3m4-6 3 3-3 3',
      image: 'M5 17l5-5 3 3 2-2 4 4 M9 8h1',
      text: 'M8 10h6m-6 4h8m-8 4h4', file: '',
    };
    const icon = document.createElement('span');
    icon.className = 'desk-icon icon-' + kind;
    icon.setAttribute('aria-hidden', 'true');
    const frame = entry.dir ? '' : 'M4 2h10l6 6v14H4z M14 2v6h6';
    icon.innerHTML = `<svg viewBox="0 0 24 24"><path d="${frame} ${marks[kind]}"/></svg>`;
    return icon;
  }

  function row(entry) {
    const { name, path, dir } = entry;
    const node = document.createElement(path ? 'a' : 'div');
    node.className = 'desk-row';
    node.title = name;
    node.setAttribute('aria-label', (dir ? '文件夹 ' : '文件 ') + name);
    const chars = Array.from(name);
    const filename = label('');
    const tail = chars.length > 14 ? chars.splice(-10).join('') : '';
    filename.append(label(chars.join('')), label(tail));
    node.append(fileIcon(entry), filename);
    if (!path) return node;
    node.dataset.nativePathEncoded = path;
    if (additions.has(path)) {
      const badge = document.createElement('small');
      badge.textContent = '新';
      node.append(badge);
    }
    if (dir) linkDirectory(node, path);
    else {
      node.href = browseActionUrl(path);
      node.onclick = event => {
        if (!ordinary(event)) return;
        event.preventDefault();
        if (tour && additions.has(path)) {
          tour.target = path;
          status.textContent = mode.textContent + ' ' +
            (orderedNew().findIndex(e => e.path === path) + 1) + ' / ' + additions.size;
          if (baseline) baseline.message = status.textContent;
        }
        const push = path !== state.opened;
        state.selected = path;
        state.opened = path;
        state.openedKind = 'reading';
        if (push) api.pushEntry(currentUrl());
        else api.replaceCurrentEntry();
        if (push || !preview) readFile(path, entry);
        else showReader(true);
        mark();
      };
    }
    return node;
  }

  function mark() {
    desk.querySelectorAll('.desk-row[data-native-path-encoded]').forEach(node => {
      const path = node.dataset.nativePathEncoded;
      node.setAttribute('aria-current', String(path === state.opened));
      node.classList.toggle('desk-target', path === (tour ? tour.target : state.selected));
    });
    $('#desk-locate').disabled = !state.opened;
  }

  function height() {
    return list.firstElementChild?.getBoundingClientRect().height || 30;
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
    return entries.filter(e => additions.has(e.path));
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
    $('#desk-dirs').textContent = '夹 ' + folders;
    $('#desk-count').textContent = '文件 ' + (shown.length - folders);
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
    draw(tour.saved);
    center(tour.target);
  }

  function exitTour() {
    const saved = tour?.saved || anchor();
    tour = null;
    filter.value = saved.query;
    draw(saved);
  }

  function menu(open, secondary = false) {
    $('.desk-menu').hidden = !open;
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
    document.body.dataset.cbSort = state.rules.sort;
    document.body.dataset.cbHidden = state.rules.hidden ? '1' : '0';
    document.body.dataset.nativePathEncoded = state.path;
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
      if (request === owner) {
        status.textContent = '刷新失败，请重试';
      }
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
    if (rev && $('#desk-title').textContent === '阅读') {
      $('#desk-title').textContent = entries.find(e => e.path === state.opened).name;
    }
    $('#desk-update').hidden = !!rev && rev === revision;
    $('#desk-update span').textContent = rev ? '文件已更新' : '文件已移除';
    $('#desk-update button').hidden = !rev;
  }

  function showReader(show) {
    if (narrow.matches && show && !desk.classList.contains('desk-reading')) mobileAnchor = anchor();
    desk.classList.toggle('desk-reading', show);
    if (narrow.matches && !show && mobileAnchor) place(mobileAnchor);
    if (narrow.matches) (show ? $('#desk-back') : list).focus({ preventScroll: true });
  }

  function empty() {
    preview?.abort();
    preview = null;
    dispose?.();
    dispose = null;
    desk.classList.add('desk-empty');
    $('#desk-update').hidden = true;
    $('#desk-title').textContent = '书桌';
    content.innerHTML = '<div class="desk-welcome">从文件栏选择文件阅读</div>';
    showReader(false);
  }

  async function readFile(path, entry, asSource = false, scroll, hash) {
    if (!path || !api.isValidEncodedPath(path)) return;
    preview?.abort();
    const owner = new AbortController();
    preview = owner;
    dispose?.();
    dispose = null;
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
    $('#desk-title').textContent = entry?.name || '阅读';
    $('#desk-title').title = entry?.name || '';
    desk.classList.remove('desk-empty');
    content.textContent = '正在打开…';
    showReader(true);
    content.scrollTop = 0;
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
        $('#desk-title').textContent = title;
        $('#desk-title').title = title;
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
        const paper = api.enhancePaper(wrapper, path, content, scroll, hash);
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
          spy?.();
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
      if (state.opened) readFile(state.opened, entries.find(e => e.path === state.opened));
      else empty();
    }
    mark();
  }

  $('#desk-more').onclick = () => menu($('.desk-menu').hidden);
  $('#desk-modes').onclick = () => { menu(true, true); mode.focus(); };
  $('#desk-return').onclick = () => { menu(true); $('#desk-modes').focus(); };
  desk.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (!$('.desk-menu').hidden) { menu(false); $('#desk-more').focus(); }
    else if (tour && $('.desk-files').contains(event.target)) exitTour();
  });
  desk.addEventListener('click', event => {
    if (!event.target.closest('.desk-menu, #desk-more')) menu(false);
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
  $('#desk-refresh').onclick = () => refresh();
  $('#desk-hidden').onclick = () => {
    state.rules.hidden = !state.rules.hidden;
    api.persistHidden(state.rules.hidden);
    changeRules();
  };
  $('.desk-menu form').onsubmit = event => {
    event.preventDefault();
    location.href = api.contextUrl('search', '', event.target.elements.q.value);
  };
  for (const view of desk.querySelectorAll('[data-view]')) {
    view.onclick = () => {
      api.persistView(view.dataset.view);
      api.handoff({ kind: 'directory', path: state.path, locate: state.selected,
        opened: null, sameLocation: true }, view.dataset.view);
    };
  }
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
    const focused = desk.classList.toggle('desk-focused');
    event.target.textContent = focused ? '文件栏' : '专注';
  };
  narrow.onchange = () => {
    desk.classList.remove('desk-focused');
    $('#desk-focus').textContent = '专注';
  };
  document.body.replaceChildren(desk);
  installDeskDivider(desk, $('.desk-split'), api);
  installScrollThumb(list, 3); // 文件栏右侧留给分隔线
  installScrollThumb(content, 0);
  menu(false);
  controls();
  if (state.opened) readFile(state.opened, null, false, api.initialScroll, location.hash);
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

// 两个原生滚动区各安装一次。浮标不截获滚轮或行点击，只从滑块上开始拖动。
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
