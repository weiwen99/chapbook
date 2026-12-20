/* 共享阅读增强，保留服务端的标题锚点、TOC、代码和公式节点。 */
function installPaper({ doc, path, scroller, scroll, hash, readPref, writePref, actionUrl, barSlot }) {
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
  const fields = [
    ['font', '字体', { song: '全宋体', sans: '黑体', mixed: '黑标题 · 宋正文' }, 'song'],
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
    const side = toc && lastWidth >= limit + parseFloat(style.getPropertyValue('--paper-toc-space'));
    doc.classList.toggle('paper-side', Boolean(side));
    // 有目录的铺满也先停在 80em，避免目录移到右侧时正文反而缩窄。
    const fill = width.value === 'fill' && (!toc || side);
    doc.style.setProperty('--paper-width', fill ? '100%' : limit + 'px');
    if (anchor?.node.getClientRects().length) {
      const delta = anchor.node.getBoundingClientRect().top - anchor.top;
      scroller.scrollBy({ top: delta, behavior: 'instant' });
    }
    scrollAnchor = readingAnchor();
  }
  function readingAnchor() {
    if (!(full ? scrollY : scroller.scrollTop)) return null;
    const box = body.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = bar.getBoundingClientRect().bottom + (full ? innerHeight : scroller.clientHeight) / 3;
    // 只命中视野内的块，不逐段扫描长文。段间空白取下一行。
    for (const line of [y, y + 24, y - 24]) {
      const node = document.elementFromPoint(x, line)?.closest('p,pre,li,tr,h1,h2,h3,h4,h5,h6');
      if (node && body.contains(node)) return { node, top: node.getBoundingClientRect().top };
    }
    return null;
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
  const y = Number.isFinite(scroll) ? scroll : Number(readPref(offsetKey));
  const anchor = full ? location.hash : hash;
  if (anchor && !Number.isFinite(scroll)) reveal(anchor);
  else if (y > 0) scroller.scrollTo({ top: y, behavior: 'instant' });
  scrollAnchor = readingAnchor();
  let timer;
  function saveOffset() {
    clearTimeout(timer);
    if (doc.isConnected && doc.getClientRects().length) {
      writePref(offsetKey, String(full ? scrollY : scroller.scrollTop));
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
  return () => {
    saveOffset();
    observer?.disconnect();
    if (!observer) window.removeEventListener('resize', resize);
    scroller.removeEventListener('scroll', moved);
    if (externalBar) bar.remove();
  };
}
