/* 共享阅读增强，保留服务端的标题锚点、TOC、代码和公式节点。 */

// 阅读位置锚点: 只含正文 DOM 中的块级结构路径与块内像素偏移, 不保存原文,
// 不依赖窗口宽度/字号/滚动像素; 供跨视图交接、历史快照与同源偏好共用.
function isValidPaperAnchor(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !Object.prototype.hasOwnProperty.call(value, 'p') ||
      !Object.prototype.hasOwnProperty.call(value, 'd')) return false;
  if (!Array.isArray(value.p) || value.p.length === 0 || value.p.length > 64) return false;
  for (const index of value.p) {
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > 100000) return false;
  }
  if (typeof value.d !== 'number' || !Number.isFinite(value.d) || value.d < 0 || value.d > 1000000) return false;
  return true;
}

// 同源偏好 cb-offset:<path>: 兼容旧的纯像素数字字符串; 新格式为
// {"v":1,"y":<px>,"a":<anchor|null>}. 无效记录返回 null, 锚点无效时保留像素回退.
function parseStoredReadingPosition(raw) {
  if (typeof raw !== 'string' || raw === '') return null;
  const trimmed = raw.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const y = Number(trimmed);
    return Number.isFinite(y) && y >= 0 ? { y: y, a: null } : null;
  }
  try {
    const value = JSON.parse(trimmed);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const y = typeof value.y === 'number' && Number.isFinite(value.y) && value.y >= 0 ? value.y : null;
    const a = isValidPaperAnchor(value.a) ? value.a : null;
    if (y === null && a === null) return null;
    return { y: y, a: a };
  } catch (_) {
    return null;
  }
}

function installPaper({ doc, path, scroller, scroll, hash, readPref, writePref, actionUrl, barSlot, anchor: initialAnchor, syncSnapshot }) {
  const full = scroller === window;
  const externalBar = !!barSlot;
  const key = 'cb-reading:' + path;
  const body = doc.querySelector('.cb-doc-content') || doc;
  const main = body.querySelector(':scope > main') || body;
  const startup = main.dataset.cbStartup;
  const sections = [];
  const stack = [];
  const bar = document.createElement('div');
  doc.classList.add('cb-paper');
  bar.className = 'paper-bar';
  bar.innerHTML = `
    <select aria-label="大纲层级">
      <option value="" disabled>大纲</option>
      <option value="7">全部展开</option>
      <option value="0">只看标题</option>
    </select>
    <details><summary aria-label="阅读排版">Aa</summary>
      <div class="paper-options"></div>
    </details>`;
  const level = bar.querySelector('select');
  const settings = bar.querySelector('.paper-options');
  const details = bar.querySelector('details');
  // 按阅读端而非服务端选择；局域网 HTTP 页面可能没有 User-Agent Client Hints。
  const platform = navigator.userAgentData?.platform || navigator.platform;
  const defaultFont = /^(Windows|Win32|Win64)$/i.test(platform) ? 'sans' : 'song';
  const fields = [
    ['font', '字体', { sans: '全黑体', song: '全宋体', mixed: '黑标题 · 宋正文' }, defaultFont],
    ['size', '字号', ['15px', '16px', '17px', '18px', '20px', '22px', '24px'], '17px'],
    ['line', '行距', ['1.5', '1.7', '1.9', '2.1', '2.3'], '1.9'],
    ['width', '正文宽度', { auto: '自适应', fill: '铺满', '540px': '540px', '600px': '600px',
      '680px': '680px', '760px': '760px', '880px': '880px' }, 'auto'],
    ['color', '纸色', { '#FFFFFF': '纯白', '#FCFAF5': '暖白', '#F6EED9': '浅米黄' }, '#FFFFFF'],
  ];
  for (const [field, name, values, fallback] of fields) {
    const label = document.createElement('label');
    const select = document.createElement('select');
    select.name = field;
    const pref = 'cb-paper-' + field;
    for (const [value, text] of Object.entries(values)) {
      select.add(new Option(text, Array.isArray(values) ? text : value));
    }
    label.append(name, select);
    settings.append(label);
    select.value = readPref(pref);
    if (!select.value) select.value = fallback;
    function paint() {
      if (field === 'font') doc.dataset.font = select.value;
      else if (field !== 'width') doc.style.setProperty('--paper-' + field, select.value);
    }
    paint();
    select.onchange = () => {
      const anchor = readingAnchor();
      paint();
      layout(anchor);
      writePref(pref, select.value);
    };
  }
  bar.onkeydown = event => {
    if (event.key === 'Escape') {
      details.open = false;
      bar.querySelector('summary').focus();
    }
  };
  doc.addEventListener('click', event => {
    if (!details.contains(event.target)) details.open = false;
  });

  // 每节正文与子节进入同一容器；关闭父节只隐藏该容器，不改子节开合。
  for (const node of Array.from(main.childNodes)) {
    const heading = node.nodeType === 1 && /^H[1-6]$/.test(node.tagName) &&
      node.querySelector(':scope > a[id]');
    if (!heading) {
      if (stack.length) stack.at(-1).body.append(node);
      continue;
    }
    const depth = Number(node.tagName[1]);
    while (stack.length && stack.at(-1).depth >= depth) stack.pop();
    const button = document.createElement('button');
    const inner = document.createElement('div');
    const section = document.createElement('div');
    inner.className = 'paper-body';
    section.className = 'paper-section';
    button.className = 'paper-fold';
    button.setAttribute('aria-label', '折叠或展开 ' + node.textContent);
    node.prepend(button);
    if (stack.length) stack.at(-1).body.append(section);
    else node.before(section);
    section.append(node, inner);
    const item = { depth, id: heading.id, body: inner, button,
      fold(closed) {
        inner.hidden = closed;
        button.setAttribute('aria-expanded', String(!closed));
        button.textContent = closed ? '▸' : '▾';
      } };
    button.onclick = () => {
      doc.classList.remove('paper-outline');
      level.value = '';
      item.fold(!inner.hidden);
      saveFolds();
    };
    stack.push(item);
    sections.push(item);
  }
  if (externalBar) {
    bar.classList.add('paper-bar-external');
    barSlot.replaceChildren(bar);
  } else {
    doc.prepend(bar);
  }
  level.hidden = !sections.length;
  for (const depth of new Set(sections.map(s => s.depth))) {
    level.add(new Option('展开至 ' + depth + ' 级', String(depth)));
  }
  function applyLevel(value) {
    level.value = value;
    doc.classList.toggle('paper-outline', value === '0');
    sections.forEach(s => s.fold(value !== '0' && s.depth >= Number(value)));
  }
  function saveFolds() {
    const closed = sections.filter(s => s.body.hidden).map(s => s.id);
    writePref(key, JSON.stringify({ closed, outline: doc.classList.contains('paper-outline') }));
  }
  level.onchange = () => { applyLevel(level.value); saveFolds(); };
  let saved;
  try { saved = JSON.parse(readPref(key)); } catch (_) { /* 损坏记录使用首次阅读规则 */ }
  if (startup !== undefined) applyLevel(startup);
  else if (saved?.outline) applyLevel('0');
  else {
    const closed = new Set(Array.isArray(saved?.closed) ? saved.closed : []);
    sections.forEach(s => s.fold(closed.has(s.id)));
    level.value = '';
  }

  function reveal(hash) {
    const id = hash.slice(1);
    const target = Array.from(doc.querySelectorAll('[id]')).find(node =>
      node.id === id || encodeURIComponent(node.id) === id);
    if (!target) return;
    doc.classList.remove('paper-outline');
    sections.forEach(s => { if (s.body.contains(target)) s.fold(false); });
    target.scrollIntoView({ block: 'start', behavior: 'instant' });
  }
  for (const link of doc.querySelectorAll('a[href^="#"]')) {
    const hash = link.getAttribute('href');
    if (!full) {
      const url = actionUrl(path);
      url.hash = hash;
      link.href = url;
    }
    link.addEventListener('click', event => {
      if (event.defaultPrevented || event.button || event.ctrlKey || event.metaKey ||
          event.shiftKey || event.altKey) return;
      if (!full) event.preventDefault();
      reveal(hash);
    });
  }
  const toc = doc.querySelector('.cb-doc-toc');
  if (toc) {
    const toggle = document.createElement('button');
    toggle.className = 'paper-toc-toggle';
    toggle.textContent = '文档目录';
    toggle.setAttribute('aria-expanded', 'false');
    toggle.onclick = () => toggle.setAttribute('aria-expanded', String(toggle.getAttribute('aria-expanded') !== 'true'));
    toc.prepend(toggle);
  }

  // 工具条与纸面内容盒等宽，且高度固定。正文换行不会再次触发尺寸观察。
  // 宿主工具栏承载时 (预览/书桌) 量的是纸面内容盒宽度，独立阅读仍量纸面工具条。
  const width = settings.querySelector('[name=width]');
  let lastWidth, scrollAnchor;
  function measureBar() {
    if (!externalBar) return bar.getBoundingClientRect().width;
    const rect = doc.getBoundingClientRect();
    const style = getComputedStyle(doc);
    const padLeft = parseFloat(style.paddingLeft) || 0;
    const padRight = parseFloat(style.paddingRight) || 0;
    return Math.max(0, rect.width - padLeft - padRight);
  }
  function layout(anchor) {
    lastWidth = measureBar();
    const style = getComputedStyle(doc);
    const limit = parseFloat(width.value) || 80 * parseFloat(style.fontSize);
    const tocMin = parseFloat(style.getPropertyValue('--paper-toc-min'));
    const tocMax = parseFloat(style.getPropertyValue('--paper-toc-max'));
    const tocGap = parseFloat(style.getPropertyValue('--paper-toc-gap'));
    // 目录只吃阅读区余宽：正文先保住 --paper-width，余宽在 210–330px 间伸展；
    // 「铺满」时正文占满其余宽度，目录保持最小值 210px；右侧目录出现阈值沿用原
    // 最小值 (210 + 30 间距)，不足时仍折为顶部「文档目录」。
    const fill = width.value === 'fill';
    const room = lastWidth - limit - tocGap;
    const side = toc && room >= tocMin;
    doc.classList.toggle('paper-side', Boolean(side));
    const tocWidth = side && !fill ? Math.min(tocMax, Math.max(tocMin, room)) : tocMin;
    doc.style.setProperty('--paper-toc-width', tocWidth + 'px');
    // 有目录的铺满也先停在 80em，避免目录移到右侧时正文反而缩窄。
    const fillWidth = fill && (!toc || side);
    doc.style.setProperty('--paper-width', fillWidth ? '100%' : limit + 'px');
    if (anchor?.node && anchor.node.getClientRects().length) {
      const line = readingLineY();
      const delta = anchor.node.getBoundingClientRect().top - (line - anchor.offset);
      scroller.scrollBy({ top: delta, behavior: 'instant' });
    }
    scrollAnchor = readingAnchor();
  }
  // 正文阅读线: 预览/书桌取宿主工具栏下方内容区上缘起算; 完整阅读页的纸面工具条
  // 在滚动后粘在阅读导航下方, 故按导航高 + 工具条高等价计算, 不随当前是否滚动漂移.
  function readingLineY() {
    if (full) {
      const nav = document.querySelector('header.cb-reading-nav');
      const navH = nav && nav.getClientRects().length ? nav.getBoundingClientRect().height : 0;
      return navH + bar.getBoundingClientRect().height + innerHeight / 3;
    }
    return bar.getBoundingClientRect().bottom + scroller.clientHeight / 3;
  }
  function readingLineHit() {
    const box = body.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = readingLineY();
    // 只命中视野内的块，不逐段扫描长文。段间空白取下一行。
    for (const line of [y, y + 24, y - 24]) {
      const node = document.elementFromPoint(x, line)?.closest('p,pre,li,tr,h1,h2,h3,h4,h5,h6');
      if (node && body.contains(node) && node.getClientRects().length) {
        const rect = node.getBoundingClientRect();
        return { node, line: y, rect };
      }
    }
    return null;
  }
  function anchorIndex(node) {
    let index = 0;
    for (let sib = node.previousElementSibling; sib; sib = sib.previousElementSibling) {
      if (!sib.classList.contains('paper-bar')) index += 1;
    }
    return index;
  }
  function anchorPathOf(node) {
    const path = [];
    let cur = node;
    while (cur && cur !== body) {
      const parent = cur.parentElement;
      if (!parent || cur.classList.contains('paper-bar')) return null;
      path.unshift(anchorIndex(cur));
      cur = parent;
      if (path.length > 64) return null;
    }
    return cur === body && path.length ? path : null;
  }
  function anchorNodeFor(path) {
    let cur = body;
    for (const wanted of path) {
      let index = 0, next = null;
      for (const child of cur.children) {
        if (child.classList.contains('paper-bar')) continue;
        if (index === wanted) { next = child; break; }
        index += 1;
      }
      if (!next) return null;
      cur = next;
    }
    return cur === body ? null : cur;
  }
  function captureAnchor() {
    const hit = readingLineHit();
    if (!hit) return null;
    const path = anchorPathOf(hit.node);
    if (!path) return null;
    const offset = Math.max(0, Math.min(hit.rect.height, hit.line - hit.rect.top));
    if (!Number.isFinite(offset)) return null;
    return { p: path, d: Math.round(offset * 100) / 100 };
  }
  function restoreAnchor(anchor) {
    if (!isValidPaperAnchor(anchor)) return false;
    const node = anchorNodeFor(anchor.p);
    if (!node || !node.getClientRects().length) return false;
    const rect = node.getBoundingClientRect();
    const scrollerRect = full ? { top: 0 } : scroller.getBoundingClientRect();
    const contentTop = rect.top - scrollerRect.top + (full ? scrollY : scroller.scrollTop);
    const line = readingLineY();
    const lineOffset = line - scrollerRect.top;
    const viewport = full ? innerHeight : scroller.clientHeight;
    const total = full
      ? Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)
      : scroller.scrollHeight;
    const offset = Math.max(0, Math.min(rect.height, anchor.d));
    const target = contentTop + offset - lineOffset;
    if (!Number.isFinite(target)) return false;
    const top = Math.max(0, Math.min(Math.max(0, total - viewport), target));
    if (full) window.scrollTo({ top, left: 0, behavior: 'instant' });
    else scroller.scrollTo({ top, left: 0, behavior: 'instant' });
    return true;
  }
  function readingAnchor() {
    if (!(full ? scrollY : scroller.scrollTop)) return null;
    const hit = readingLineHit();
    if (!hit) return null;
    return { node: hit.node, offset: Math.max(0, Math.min(hit.rect.height, hit.line - hit.rect.top)) };
  }
  function resize() {
    const available = measureBar();
    if (available && available !== lastWidth) layout(scrollAnchor);
  }
  layout();
  const observer = window.ResizeObserver && new ResizeObserver(resize);
  if (observer) observer.observe(externalBar ? doc : bar);
  else window.addEventListener('resize', resize);

  const offsetKey = 'cb-offset:' + path;
  const stored = parseStoredReadingPosition(readPref(offsetKey));
  const explicitScroll = typeof scroll === 'number' && Number.isFinite(scroll) ? scroll : null;
  const explicitAnchor = isValidPaperAnchor(initialAnchor) ? initialAnchor : null;
  const hasExplicit = explicitScroll !== null || explicitAnchor !== null;
  const position = hasExplicit ? { y: explicitScroll, a: explicitAnchor } : stored;
  const hashAnchor = full ? location.hash : hash;
  if (hashAnchor && !hasExplicit) reveal(hashAnchor);
  else if (position) {
    const restored = position.a ? restoreAnchor(position.a) : false;
    if (!restored && typeof position.y === 'number' && Number.isFinite(position.y) && position.y > 0) {
      scroller.scrollTo({ top: position.y, left: 0, behavior: 'instant' });
    }
  }
  scrollAnchor = readingAnchor();
  let timer;
  function saveOffset() {
    clearTimeout(timer);
    if (doc.isConnected && doc.getClientRects().length) {
      const y = full ? scrollY : scroller.scrollTop;
      const anchor = captureAnchor();
      writePref(offsetKey, JSON.stringify({
        v: 1,
        y: Math.round((Number.isFinite(y) ? y : 0) * 100) / 100,
        a: anchor,
      }));
      if (typeof syncSnapshot === 'function') {
        syncSnapshot(path, anchor, y);
      }
    }
  }
  function moved() {
    if (measureBar() === lastWidth) scrollAnchor = readingAnchor();
    clearTimeout(timer);
    timer = setTimeout(saveOffset, 150);
  }
  function onHash() { reveal(location.hash); }
  if (full) {
    window.addEventListener('hashchange', onHash);
    window.addEventListener('pagehide', saveOffset);
  }
  scroller.addEventListener('scroll', moved, { passive: true });
  const dispose = () => {
    saveOffset();
    observer?.disconnect();
    if (!observer) window.removeEventListener('resize', resize);
    scroller.removeEventListener('scroll', moved);
    if (externalBar) bar.remove();
  };
  dispose.captureAnchor = captureAnchor;
  return dispose;
}
