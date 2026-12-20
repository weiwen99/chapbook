/* chapbook-browser.js — 目录/搜索/文档页渐进增强 (vanilla IIFE, 无依赖/构建).
 *
 * 安全契约 (docs/2026-08-12-design-readonly-file-browser.org, browser action path
 * contract): `element.dataset.nativePathEncoded` 是行/面板唯一的 action target.
 * - URL actions (当前 tab / 新 tab / 预览 / 目录下钻 / 下载) 全程不 decode
 *   encodedPath: 统一经 actionUrl() 构造 URL, 模式只经 URL.searchParams 添加;
 * - native-open 独占唯一一次 decodeURIComponent, 随后交给 URLSearchParams 做
 *   application/x-www-form-urlencoded 编码 (含 token);
 * - 缺失/非法 target 一律 fail-closed: 清空面板 target, 禁用全部 action,
 *   不发送请求, 不复用旧 target。
 *
 * 浏览状态模型 (浏览视图控件计划 issue 04):
 * - desk/list/grid 只有一个真源 state.view; 独立阅读页 state.view === null,
 *   不是第四种浏览视图. 显示偏好 (cb-browse-view / cb-sort / cb-hidden / cb-density / cb-extra-cols) 只在
 *   用户操作控件时写入; 显式 URL、初始化规范化和历史恢复绝不回写偏好.
 * - 有效恢复快照优先; 冷访问按显式 URL > 偏好 > 默认. 内容安装键包含上下文、
 *   查询与显示规则版本 (文档正文不含规则), 只有一致且成功安装才可跳过重取;
 *   过期成功与过期错误一律丢弃, 不加自动重试.
 * - managed 历史快照 (history.state.cb) 保存表面/视图/路径/查询/hash/规则以及
 *   打开与选中条目各自的 encoded identity; 绝不含 token 或正文, 分享 URL 不含
 *   layout. 同一位置控件变化 replace 当前历史项, 真实导航只新增一个目标项.
 *
 * 测试钩子: 纯函数在 CommonJS 环境 (Node/Bun) 下经 module.exports 暴露,
 * 浏览器环境无任何全局污染。
 */
(() => {
  'use strict';

  /* ---------- 纯函数: 可独立于 DOM 测试 ---------- */

  // 规范 ASCII transport: unreserved / 服务端原样保留的 RFC 3986 sub-delims
  // !$()* / %HH / '/'; 无前导斜杠; 无空段; 无字面或 percent-encoded 的 dot
  // segment (WHATWG 单/双 dot 的全部六种拼写, 大小写不敏感: `.`, `..`, `%2e`,
  // `%2e%2e`, `.%2e`, `%2e.` — URL 解析器都会折叠并改写目标, 必须 fail-closed;
  // 服务端对字面 `%` 编码为 `%25`, 故字面文件名 `%2e%2e` 传输为 `%252e%252e`,
  // 不在拒绝集)。其余 sub-delims (+ , ; = & ') 与 '#' '?' 空格等一律被服务端
  // 编码, raw 形态必须拒绝 (fail-closed)。
  // 空串合法 (root 的 encodedPath 是空字符串而不是属性缺失); 缺失/非法 → false。
  function isValidEncodedPath(value) {
    if (typeof value !== 'string') return false;
    if (value.length === 0) return true;
    if (value[0] === '/' || value[value.length - 1] === '/') return false;
    if (/[^A-Za-z0-9\-._~%!$()*/]/.test(value)) return false;
    if (/%(?![0-9A-Fa-f]{2})/.test(value)) return false;
    return value.split('/').every(function (seg) {
      return (
        seg.length > 0 &&
        // 整段恰好是 1~2 个 dot 单元 (`.` 或大小写不敏感 `%2e`) 的组合:
        // 单 dot `.`/`%2e`; 双 dot `..`/`%2e%2e`/`.%2e`/`%2e.`。混合拼写同样
        // 被 WHATWG 折叠, 必须与纯拼写一并拒绝; `%252e` 不匹配 (3 字符单元)。
        !/^(?:\.|\.\.|%2e|%2e%2e|\.%2e|%2e\.)$/i.test(seg)
      );
    });
  }
  const TRANSPORT_LITERAL_ASCII = /^[A-Za-z0-9\-._~!$()*]$/;

  function hexByte(byte) {
    return '%' + byte.toString(16).toUpperCase().padStart(2, '0');
  }

  // Canonical comparison key only: never used to construct an action URL.
  // Literal '/' is the only segment separator; encoded '/' is rejected.
  function canonicalTransportKey(value) {
    if (typeof value !== 'string') return null;
    if (value.length === 0) return '';
    if (value[0] === '/' || value[value.length - 1] === '/') return null;
    const out = [];
    for (const rawSegment of value.split('/')) {
      if (rawSegment.length === 0) return null;
      let segment = '';
      for (let i = 0; i < rawSegment.length; ) {
        const ch = rawSegment[i];
        if (ch === '%') {
          if (i + 2 >= rawSegment.length) return null;
          const pair = rawSegment.slice(i + 1, i + 3);
          if (!/^[0-9A-Fa-f]{2}$/.test(pair)) return null;
          const byte = parseInt(pair, 16);
          if (byte === 0x2f) return null;
          const ascii = byte < 0x80 ? String.fromCharCode(byte) : null;
          segment += ascii && TRANSPORT_LITERAL_ASCII.test(ascii) ? ascii : hexByte(byte);
          i += 3;
          continue;
        }
        const cp = rawSegment.codePointAt(i);
        if (cp >= 0xd800 && cp <= 0xdfff) return null; // 孤立代理项: 合法标量拒绝
        const scalar = String.fromCodePoint(cp);
        const bytes = new TextEncoder().encode(scalar);
        if (bytes.length === 1 && TRANSPORT_LITERAL_ASCII.test(scalar)) {
          segment += scalar;
        } else {
          bytes.forEach(function (byte) { segment += hexByte(byte); });
        }
        i += scalar.length;
      }
      if (segment === '.' || segment === '..') return null;
      out.push(segment);
    }
    return out.join('/');
  }

  // 单一 action URL 出口: 不 decode encodedPath, 直接放进 URL pathname;
  // 模式只经 URL.searchParams 添加 (fragment=1 / download=1); Full 无 query。
  // 非法 encodedPath 返回 null (fail-closed)。
  // baseUrl 仅供测试注入 origin; 浏览器默认 location.origin。
  function actionUrl(encodedPath, mode, baseUrl) {
    if (!isValidEncodedPath(encodedPath)) return null;
    const origin = baseUrl !== undefined ? baseUrl : location.origin;
    const url = new URL('/' + encodedPath, origin);
    if (mode === 'fragment') {
      url.searchParams.set('fragment', '1');
    } else if (mode === 'download') {
      url.searchParams.set('download', '1');
    }
    return url;
  }

  // native-open 独占 seam: 恰好一次 decodeURIComponent, 再经 URLSearchParams
  // 做 form 编码 (path + token)。decode 失败返回 null (清状态, 不发送请求)。
  function nativeOpenParams(encodedPath, token) {
    if (!isValidEncodedPath(encodedPath)) return null;
    let decoded;
    try {
      decoded = decodeURIComponent(encodedPath);
    } catch (err) {
      return null;
    }
    const params = new URLSearchParams();
    params.set('path', decoded);
    params.set('token', token);
    return params;
  }

  // Escape 决策 (DOM 无关 seam): 搜索框聚焦 → 先失焦 (blur-search 优先);
  // 否则面板打开 → 关闭; 两者皆否 → 不处理 (null, 调用方不得取消默认行为)。
  // 必须在通用 editable-target 守卫之前调用, 否则聚焦在搜索框时 Escape 会被
  // 守卫直接吞掉。
  function escapeAction(searchFocused, panelOpen) {
    if (searchFocused) return 'blur-search';
    if (panelOpen) return 'close-panel';
    return null;
  }

  // PDF 判定 (DOM 无关 seam): kind 必须为 'file' 且编码后缀匹配 .pdf
  // (大小写不敏感)。编码串后缀可直接判定 — percent-encoding 从不编码字面字母
  // 与点, 扩展名只可能来自末段 (`dir.pdf/file.txt` 以 .txt 结尾); decode 保持
  // native-open 独占 seam, 此处绝不 decode。
  function isPdfFile(encodedPath, kind) {
    return kind === 'file' && /\.pdf$/i.test(encodedPath);
  }

  // HTML 文件判定: kind 必须为 'file' 且编码后缀为 .html/.htm
  // (目录名 folder.html 不得显示源码切换; 后缀不匹配不误判).
  function isHtmlFile(encodedPath, kind) {
    return kind === 'file' && /\.html?$/i.test(encodedPath);
  }

  // 选择后的 panel target 决策 (DOM 无关 seam): 选中非 actionable 条目
  // (selectedEncoded === null) 必须立即清空旧 target, 绝不复用 stale target;
  // actionable 选择保持现有 panel target (只有预览安装 target)。
  function panelTargetForSelection(selectedEncoded, currentTarget) {
    return selectedEncoded === null ? null : currentTarget;
  }

  // 通用单调 generation 守卫 (预览/内容区共用) (DOM 无关 seam): begin() 使旧 generation 过期;
  // isCurrent(gen) 判定在途响应/错误是否仍属于最新请求; invalidate() 使一切
  // 在途响应/错误失效 (面板关闭时调用, 迟到的响应/错误不得安装任何状态)。
  function createGenerationGuard() {
    let gen = 0;
    return {
      begin: function () {
        return ++gen;
      },
      isCurrent: function (g) {
        return g === gen;
      },
      invalidate: function () {
        gen++;
      },
    };
  }

  // fragment 响应严格读取 (预览面板与内容区共用): ok + text/html 校验后返回文本.
  function readFragmentResponse(res) {
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const ct = res.headers.get('Content-Type') || '';
    if (!/text\/html/i.test(ct)) throw new Error('响应不是 HTML');
    return res.text();
  }

  // 文件栏拖拽手势所有权: 仅主指针左键可在无在途手势时开始 (右键/中键/副指针/
  // 多指一律拒绝); move/end 只认持有手势的 pointerId, 其他指针不得移动或
  // 结束在途拖拽. isPrimary 省略视同主指针 (合成事件/键盘可达).
  function canStartDeskResize(event, activePointerId) {
    return activePointerId === null && event.button === 0 && event.isPrimary !== false;
  }
  function ownsDeskResize(event, activePointerId) {
    return activePointerId !== null && event.pointerId === activePointerId;
  }

  /* ---------- 显示规则与偏好 (纯 seam) ---------- */

  const SORT_COLUMNS = ['Name', 'Type', 'Size', 'LastModified', 'LastAccess', 'Creation'];
  const SORT_ORDERS = ['Asc', 'Desc'];
  const DEFAULT_SORT = 'Name:Asc';
  const DEFAULT_VIEW = 'desk';
  const DEFAULT_HIDDEN = false;

  // sort 精确语法 `Column:Order` (大小写敏感; 非法值服务端 404, 客户端不入状态).
  function isValidSort(value) {
    if (typeof value !== 'string') return false;
    const parts = value.split(':');
    if (parts.length !== 2) return false;
    return SORT_COLUMNS.indexOf(parts[0]) >= 0 && SORT_ORDERS.indexOf(parts[1]) >= 0;
  }

  function isValidHidden(value) {
    return value === '0' || value === '1';
  }

  // v 在列表与网格之间切换，书桌有独立的导航和工具区。
  function nextBrowseView(view) {
    return view === 'list' ? 'grid' : 'list';
  }

  // 父目录 encoded path: 'a' → '', 'a/b' → 'a'; root/非法 → null.
  function parentEncodedPath(encodedPath) {
    if (!isValidEncodedPath(encodedPath) || encodedPath === '') return null;
    const idx = encodedPath.lastIndexOf('/');
    return idx < 0 ? '' : encodedPath.slice(0, idx);
  }

  // 隐藏项判定 (Q3): 名称以 '.' 开头. 编码路径接受原样 '.' (unreserved) 与
  // '%2E'/'%2e' 编码形态; 字面 '%' 在 transport 编码为 %25, 不会误判.
  function isHiddenName(name) {
    return typeof name === 'string' && name[0] === '.';
  }
  function isHiddenEncodedPath(encodedPath) {
    if (typeof encodedPath !== 'string' || encodedPath === '') return false;
    const idx = encodedPath.lastIndexOf('/');
    const last = idx < 0 ? encodedPath : encodedPath.slice(idx + 1);
    return last[0] === '.' || /^%2e/i.test(last);
  }

  // 最近可见条目索引 (Q17 隐藏焦点回退, DOM 无关 seam): 从 fromIndex 起优先
  // 向后找最近可见项, 其后向前找; 全部不可见返回 -1 (空列表落到容器).
  function nearestVisibleIndex(visible, fromIndex) {
    if (!Array.isArray(visible) || visible.length === 0) return -1;
    const start = Math.max(0, Math.min(Math.round(fromIndex), visible.length - 1));
    for (let i = start; i < visible.length; i++) {
      if (visible[i]) return i;
    }
    for (let i = start - 1; i >= 0; i--) {
      if (visible[i]) return i;
    }
    return -1;
  }

  const SNAPSHOT_VERSION = 1;
  const SNAPSHOT_SURFACES = ['directory', 'search', 'reading'];
  const SNAPSHOT_VIEWS = ['tree', 'list', 'grid', 'desk'];

  // v1 的 tree 只在输入校验时合法，读取后不再作为活动视图。
  function isValidSnapshot(value) {
    if (!value || typeof value !== 'object') return false;
    if (value.v !== SNAPSHOT_VERSION) return false;
    if (SNAPSHOT_SURFACES.indexOf(value.surface) < 0) return false;
    if (value.view !== null && SNAPSHOT_VIEWS.indexOf(value.view) < 0) return false;
    if (!isValidSort(value.sort)) return false;
    if (![0, 1].includes(value.hidden)) return false;
    if (typeof value.hash !== 'string') return false;
    // 阅读位置 (独立阅读表面的窗口滚动, px): 可选字段. 存在时必须是有限非负数;
    // 旧快照没有此键 — 缺失视为无恢复意图, 不视为失效.
    if (
      value.scroll !== undefined &&
      value.scroll !== null &&
      !(typeof value.scroll === 'number' && Number.isFinite(value.scroll) && value.scroll >= 0)
    ) {
      return false;
    }
    // 阅读段落锚点 (可选): 只含正文 DOM 结构路径与块内偏移, 不含正文或 token.
    if (value.anchor !== undefined && value.anchor !== null && !isValidPaperAnchor(value.anchor)) {
      return false;
    }
    if (value.opened !== null && (!isValidEncodedPath(value.opened) || /%2f/i.test(value.opened))) return false;
    if (value.openedKind !== null && value.openedKind !== 'reading' && value.openedKind !== 'directory') return false;
    if ((value.opened === null) !== (value.openedKind === null)) return false;
    if (value.selected !== null && (!isValidEncodedPath(value.selected) || /%2f/i.test(value.selected))) return false;
    if (value.view === 'desk' && (value.surface !== 'directory' ||
        (value.opened !== null && (!value.opened || value.openedKind !== 'reading' || value.opened === value.path)))) return false;
    if (value.surface === 'search') {
      if (typeof value.q !== 'string') return false;
      if (value.path !== '') return false;
      if (value.view === null) return false;
      return true;
    }
    if (value.q !== null && value.q !== undefined) return false;
    if (!isValidEncodedPath(value.path)) return false;
    if (value.surface === 'reading') {
      if (value.path === '') return false;
      return value.view === null || value.view === 'tree';
    }
    // directory 表面始终有活跃浏览视图.
    return value.view !== null;
  }

  /* ---------- DOM 小工具 ---------- */

  function $(sel, root) {
    return (root || document).querySelector(sel);
  }

  function $$(sel, root) {
    return Array.from((root || document).querySelectorAll(sel));
  }

  // 能力仅来自合法完整页; 进入书桌清除, 不进入快照或浏览器存储.
  let nativeToken = null;

  /* ---------- 偏好读写与一次性迁移 ---------- */

  const PREF_VIEW = 'cb-browse-view'; // 'desk' | 'list' | 'grid'
  const PREF_SORT = 'cb-sort'; // 'Column:Order'
  const PREF_HIDDEN = 'cb-hidden'; // '1' | '0'
  const PREF_DENSITY = 'cb-density'; // 'standard' | 'compact'
  const PREF_EXTRA_COLS = 'cb-extra-cols'; // '1' | '0'
  const LEGACY_MODE_KEY = 'cb-mode'; // 旧二级模式偏好: 'tree'
  const LEGACY_VIEW_KEY = 'cb-view'; // 旧列表/网格偏好: 'list' | 'grid'

  const volatilePrefs = new Map();
  function readPref(key) {
    if (volatilePrefs.has(key)) return volatilePrefs.get(key);
    try {
      return localStorage.getItem(key);
    } catch (err) {
      return null; // 隐私模式/存储禁用: 仅内存态可用
    }
  }

  function writePref(key, value) {
    try {
      localStorage.setItem(key, value);
      volatilePrefs.delete(key);
    } catch (err) {
      volatilePrefs.set(key, value);
    }
  }

  // 兼容旧键只读。旧标签的历史恢复、链接和冷启动都不替其他标签保存偏好。
  function loadViewPref() {
    const view = readPref(PREF_VIEW);
    if (view === 'desk' || view === 'tree') return 'desk';
    if (view === 'list' || view === 'grid') return view;
    if (readPref(LEGACY_MODE_KEY) === 'tree') return 'desk';
    const legacy = readPref(LEGACY_VIEW_KEY);
    return legacy === 'list' || legacy === 'grid' ? legacy : DEFAULT_VIEW;
  }

  function loadSortPref() {
    const value = readPref(PREF_SORT);
    return isValidSort(value) ? value : DEFAULT_SORT;
  }

  function loadHiddenPref() {
    const value = readPref(PREF_HIDDEN);
    return isValidHidden(value) ? value === '1' : DEFAULT_HIDDEN;
  }

  function loadDensityPref() {
    return readPref(PREF_DENSITY) === 'compact' ? 'compact' : 'standard';
  }

  function loadExtraColsPref() {
    return readPref(PREF_EXTRA_COLS) === '1';
  }

  function persistView(view) {
    writePref(PREF_VIEW, view);
  }
  function persistSort(sort) {
    writePref(PREF_SORT, sort);
  }
  function persistHidden(hidden) {
    writePref(PREF_HIDDEN, hidden ? '1' : '0');
  }
  function persistDensity(density) {
    writePref(PREF_DENSITY, density === 'compact' ? 'compact' : 'standard');
  }
  function persistExtraCols(enabled) {
    writePref(PREF_EXTRA_COLS, enabled ? '1' : '0');
  }

  /* ---------- 浏览状态 ---------- */

  // kind: 内容区语义 (directory|search|reading); view: 活跃浏览视图或 null;
  // path: 内容区目标的编码 identity ('' 为服务根; search 恒为 '');
  // q: 搜索查询 (仅 search); opened/openedKind: 预览/阅读打开的条目;
  // selected: 选中条目 (只移选, 不自动切换打开内容).
  const state = {
    kind: 'directory',
    view: null,
    path: '',
    q: null,
    rules: { sort: DEFAULT_SORT, hidden: DEFAULT_HIDDEN },
    opened: null,
    openedKind: null,
    selected: null,
  };

  let optionsVersion = 0;
  let initialized = false;
  let filterText = ''; // 当前目录筛选 (仅本页; 不写 URL/偏好/历史)
  let density = 'standard';
  let extraCols = false;
  const viewScrolls = { list: 0, grid: 0 };

  function isBrowseView() {
    return state.view === 'list' || state.view === 'grid';
  }

  function bodySurface() {
    const body = document.body;
    const explicit = body && body.dataset ? body.dataset.cbSurface : null;
    if (explicit === 'directory' || explicit === 'search' || explicit === 'reading') {
      return explicit;
    }
    return null;
  }

  function locationEncodedPath() {
    const pathname = location.pathname;
    if (pathname === '/' || pathname === '') return '';
    const rel = pathname.slice(1).replace(/\/+$/, '');
    return isValidEncodedPath(rel) ? rel : null;
  }

  function locationPathname() {
    const pathname = location.pathname.replace(/\/+$/, '');
    return pathname === '' ? '/' : pathname;
  }

  function isSearchLocation() {
    return locationPathname() === '/__/search';
  }

  function urlParams() {
    return new URL(location.href).searchParams;
  }

  function explicitUrlRules() {
    const params = urlParams();
    const sort = params.get('sort');
    const hidden = params.get('hidden');
    return {
      sort: isValidSort(sort) ? sort : null,
      hidden: isValidHidden(hidden) ? hidden === '1' : null,
    };
  }

  function contextUrl(kind, encodedPath, query, hash) {
    const base = kind === 'search' ? '/__/search' : '/' + encodedPath;
    const parts = [];
    if (kind === 'search') {
      const qParams = new URLSearchParams();
      qParams.set('q', query || '');
      parts.push(qParams.toString());
    }
    parts.push('sort=' + state.rules.sort);
    parts.push('hidden=' + (state.rules.hidden ? '1' : '0'));
    return new URL(base + '?' + parts.join('&') + (hash || ''), location.origin);
  }

  function browseActionUrl(encodedPath, mode) {
    const url = actionUrl(encodedPath, mode);
    if (url && mode !== 'download') {
      url.search += (url.search ? '&' : '') +
        'sort=' + state.rules.sort + '&hidden=' + (state.rules.hidden ? '1' : '0');
    }
    return url;
  }

  function currentEntryUrlWithRules() {
    const url = new URL(location.href);
    const rest = url.search
      ? url.search
          .slice(1)
          .split('&')
          .filter(function (pair) {
            const key = pair.split('=')[0];
            return key !== 'sort' && key !== 'hidden' && key !== 'q';
          })
      : [];
    if (state.kind === 'search') {
      const qParams = new URLSearchParams();
      qParams.set('q', state.q || '');
      rest.unshift(qParams.toString());
    }
    rest.push('sort=' + state.rules.sort);
    rest.push('hidden=' + (state.rules.hidden ? '1' : '0'));
    url.search = rest.join('&'); // search setter 不编码 ':'/'+' (保留字面形式)
    return url;
  }

  // 独立阅读位置 (px): 独立阅读页记录窗口滚动; 浏览视图的已打开文档位置
  // 由纸面脚本按同源路径偏好 (cb-offset:<path>) 持久化, 切换视图时另经 handoff
  // 的 scroll (旧像素回退) 与 anchor (段落+相对位置) 显式交接.
  let fullPagePaper = null;

  function currentSnapshotAnchor() {
    if (state.kind === 'reading' && state.view === null &&
        fullPagePaper && typeof fullPagePaper.captureAnchor === 'function') {
      return fullPagePaper.captureAnchor();
    }
    return null;
  }

  function readingScrollY() {
    if (state.kind !== 'reading' || state.view !== null) return null;
    const y = window.scrollY;
    return Number.isFinite(y) && y > 0 ? Math.round(y) : 0;
  }

  // 纸面滚动/卸载时只更新当前有效的已打开文档历史快照的位置字段;
  // 交接进行中不改写 (新目标快照由 handoff 自己写入).
  function updateReadingSnapshotPosition(path, anchor, y) {
    if (!initialized || handoffPending) return;
    const activePath = state.kind === 'reading' && state.view === null ? state.path : state.opened;
    if (activePath !== path) return;
    const raw = history.state && history.state.cb;
    if (!raw || raw.v !== SNAPSHOT_VERSION || raw.surface !== state.kind || raw.view !== state.view) return;
    if (raw.path !== state.path) return;
    if (raw.opened !== (state.kind === 'reading' && state.view === null ? null : state.opened)) return;
    const next = { ...raw, anchor: isValidPaperAnchor(anchor) ? anchor : null };
    if (state.kind === 'reading' && state.view === null) {
      next.scroll = Number.isFinite(y) && y > 0 ? Math.round(y) : 0;
    }
    history.replaceState({ cb: next }, '');
  }

  let handoffPending = false;

  function restoreReadingScroll(y) {
    if (typeof y !== 'number' || !Number.isFinite(y) || y <= 0) return;
    const apply = function () {
      window.scrollTo({ top: y, left: 0, behavior: 'instant' });
    };
    apply();
    if (document.readyState !== 'complete') {
      window.addEventListener('load', apply, { once: true });
    }
  }

  function snapshotNow() {
    return {
      v: SNAPSHOT_VERSION,
      surface: state.kind,
      view: state.view,
      path: state.path,
      q: state.kind === 'search' ? state.q : null,
      hash: location.hash,
      scroll: readingScrollY(),
      anchor: currentSnapshotAnchor(),
      sort: state.rules.sort,
      hidden: state.rules.hidden ? 1 : 0,
      opened: state.opened,
      openedKind: state.openedKind,
      selected: state.selected,
    };
  }

  function replaceCurrentEntry(url) {
    history.replaceState({ cb: snapshotNow() }, '', url ? url.href : location.href);
  }

  function pushEntry(url) {
    history.pushState({ cb: snapshotNow() }, '', url.href);
  }

  function readSnapshot() {
    const raw = history.state?.cb;
    if (!isValidSnapshot(raw) || !snapshotMatchesLocation(raw)) return null;
    const { v, surface, view, path, q, hash, scroll, anchor, sort, hidden, opened, openedKind, selected } = raw;
    const value = {
      v, surface, view, path, q, hash, scroll,
      anchor: anchor === undefined ? null : anchor,
      sort, hidden, opened, openedKind, selected,
    };
    if (Object.keys(raw).some(key => !Object.hasOwn(value, key))) {
      history.replaceState({ cb: value }, '');
    }
    if (view !== 'tree') return value;
    if (value.surface === 'reading') return { ...value, view: null, openInDesk: true };
    const search = value.surface === 'search';
    const file = value.openedKind === 'reading' && value.opened && value.opened !== value.path;
    return {
      ...value, legacy: true,
      view: search ? (loadViewPref() === 'grid' ? 'grid' : 'list') : 'desk',
      opened: file ? value.opened : null, openedKind: file ? 'reading' : null,
    };
  }

  function snapshotMatchesLocation(snapshot) {
    if (snapshot.surface === 'search') {
      if (!isSearchLocation()) return false;
      return (urlParams().get('q') || '') === (snapshot.q || '');
    }
    const urlPath = locationEncodedPath();
    if (urlPath === null) return false;
    const a = canonicalTransportKey(snapshot.path);
    const b = canonicalTransportKey(urlPath);
    return a !== null && a === b;
  }

  function applySnapshot(snapshot) {
    state.kind = snapshot.surface;
    state.view = snapshot.view;
    state.path = snapshot.path;
    state.q = snapshot.surface === 'search' ? snapshot.q : null;
    state.rules = { sort: snapshot.sort, hidden: snapshot.hidden === 1 };
    state.opened = snapshot.opened;
    state.openedKind = snapshot.openedKind;
    state.selected = snapshot.selected;
  }

  // 升级旧项或原地切换视图用 replace；用户主动进入另一页用 push。
  // 完整页边界: 任何涉及书桌的视图切换都经 location.reload() 重新取可信页/token.
  function handoff(target, view) {
    state.view = view;
    state.kind = target.kind;
    state.path = target.path;
    state.q = target.kind === 'search' ? state.q : null;
    state.opened = target.opened ?? null;
    state.openedKind = target.openedKind || null;
    state.selected = target.locate ?? null;
    filterText = '';
    const sameLocation = target.sameLocation === true;
    const url = contextUrl(
      target.kind,
      target.path,
      target.kind === 'search' ? state.q : null,
      target.hash ?? (sameLocation ? location.hash : '')
    );
    const cb = snapshotNow();
    if (target.scroll !== undefined && target.scroll !== null) cb.scroll = target.scroll;
    if (Object.prototype.hasOwnProperty.call(target, 'anchor')) {
      cb.anchor = isValidPaperAnchor(target.anchor) ? target.anchor : null;
    }
    handoffPending = true;
    if (sameLocation) history.replaceState({ cb }, '', url.href);
    else history.pushState({ cb }, '', url.href);
    location.reload();
  }

  /* ---------- 工具区控件 (视图 / 隐藏 / 排序 / 密度 / 额外列) ---------- */

  function viewButtons() {
    return $$('[data-cb-view]');
  }

  function hiddenToggle() {
    return $('[data-cb-hidden-toggle]');
  }

  function compactToggle() {
    return $('[data-cb-compact-toggle]');
  }

  function extraColsToggle() {
    return $('[data-cb-extra-cols-toggle]');
  }

  function sortControl() {
    return $('.cb-sort');
  }

  // 排序入口 = 顶部 12 个菜单链接 + 表头快捷入口: 只认可交互 anchor (body 与
  // fragment wrapper 用同名 data-cb-sort 携带元数据, 绝不能被当成控件).
  function sortLinks() {
    return $$('a[data-cb-sort]');
  }

  // 搜索表单 = 顶栏查找弹层 + 搜索页工具条 (同一 action, 各自独立 id):
  // 显示规则字段逐份同步, 任一可见表单提交都携带当前规则.
  function searchForms() {
    return $$('form.cb-search');
  }

  function applyDisplayPrefs() {
    const main = $('main.cb-main');
    if (!main) return;
    main.classList.toggle('cb-grid-active', state.view === 'grid');
    main.classList.toggle('cb-compact', density === 'compact');
    main.classList.toggle('cb-more-cols', extraCols);
  }

  function syncPreviewToggleButton() {
    const toggle = $('[data-cb-preview-toggle]');
    if (!toggle) return;
    const open = !!(panel() && !panel().hidden);
    toggle.setAttribute('aria-pressed', open ? 'true' : 'false');
    toggle.setAttribute('aria-label', open ? '收起预览' : '预览选中文件');
    toggle.setAttribute('data-cb-tip', open ? '收起预览' : '预览');
    const label = toggle.querySelector('.cb-btn-label');
    if (label) label.textContent = open ? '收起预览' : '预览';
  }

  // 客户端就绪后启用浏览控件，同步有效规则.
  function syncControlState() {
    $$('[data-cb-js-only]').forEach(function (el) {
      el.removeAttribute('hidden');
    });
    viewButtons().forEach(function (btn) {
      btn.removeAttribute('aria-disabled');
      const label = btn.getAttribute('aria-label') || '';
      if (label) btn.setAttribute('data-cb-tip', label);
      const active = btn.getAttribute('data-cb-view') === state.view;
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      // 视图入口的渐进增强 href (列表 anchor) 延续有效显示规则.
      if (btn.tagName === 'A') {
        btn.setAttribute(
          'href',
          hrefWithRules(btn.getAttribute('href') || location.href, {
            sort: state.rules.sort,
            hidden: state.rules.hidden,
          })
        );
      }
    });
    const toggle = hiddenToggle();
    if (toggle) {
      toggle.removeAttribute('aria-disabled');
      toggle.setAttribute('aria-pressed', state.rules.hidden ? 'true' : 'false');
      toggle.setAttribute(
        'data-cb-tip',
        state.rules.hidden ? '不显示隐藏项' : '显示隐藏项'
      );
      if (toggle.tagName === 'A') {
        toggle.setAttribute(
          'href',
          hrefWithRules(toggle.getAttribute('href') || location.href, {
            sort: state.rules.sort,
            hidden: !state.rules.hidden,
          })
        );
      }
    }
    const compact = compactToggle();
    if (compact) {
      compact.removeAttribute('aria-disabled');
      compact.setAttribute('aria-pressed', density === 'compact' ? 'true' : 'false');
    }
    const extras = extraColsToggle();
    if (extras) {
      extras.removeAttribute('aria-disabled');
      extras.setAttribute('aria-pressed', extraCols ? 'true' : 'false');
    }
    const control = sortControl();
    if (control) {
      control.removeAttribute('aria-disabled');
      const summary = control.querySelector('summary');
      if (summary) summary.setAttribute('data-cb-tip', '排序');
    }
    let currentLabel = null;
    sortLinks().forEach(function (link) {
      link.removeAttribute('aria-disabled');
      const value = link.getAttribute('data-cb-sort');
      // 表头链接表示下一次排序动作; 当前摘要只能取工具区内的选项标签.
      const current = !!control && control.contains(link) && value === state.rules.sort;
      if (current) {
        link.setAttribute('aria-current', 'true');
        currentLabel = link.textContent ? link.textContent.trim() : null;
      } else {
        link.removeAttribute('aria-current');
      }
      // 每个排序入口都是真实 anchor: href 延续有效显示规则 (保留 q).
      link.setAttribute(
        'href',
        hrefWithRules(link.getAttribute('href') || location.href, {
          sort: value,
          hidden: state.rules.hidden,
        })
      );
    });
    const sortState = $('[data-cb-sort-state]');
    if (sortState && currentLabel) sortState.textContent = currentLabel;
    searchForms().forEach(function (form) {
      const sortField = form.querySelector('input[name="sort"]');
      const hiddenField = form.querySelector('input[name="hidden"]');
      if (sortField) sortField.value = state.rules.sort;
      if (hiddenField) hiddenField.value = state.rules.hidden ? '1' : '0';
    });
    applyDisplayPrefs();
    syncPreviewToggleButton();
    syncReadingNav();
  }

  // 在既有 href 上就地替换 sort/hidden (保留 q 与其他必要字段; 非法 href 原样).
  // 手工拼装保持服务端 `Column:Order` 字面形式, 不重新编码其余参数.
  function hrefWithRules(href, rules) {
    if (typeof href !== 'string' || href === '') return href;
    let url;
    try {
      url = new URL(href, location.href);
    } catch (err) {
      return href;
    }
    if (url.origin !== location.origin) return href;
    const pairs = url.search
      ? url.search
          .slice(1)
          .split('&')
          .filter(function (pair) {
            const key = pair.split('=')[0];
            return key !== 'sort' && key !== 'hidden';
          })
      : [];
    if (rules.sort !== undefined && rules.sort !== null) {
      pairs.push('sort=' + rules.sort);
    }
    if (rules.hidden !== undefined && rules.hidden !== null) {
      pairs.push('hidden=' + (rules.hidden ? '1' : '0'));
    }
    return url.pathname + (pairs.length ? '?' + pairs.join('&') : '') + url.hash;
  }

  /* ---------- 独立阅读导航 (阅读页) ---------- */

  function isReadingSurface() {
    return state.kind === 'reading' && state.view === null;
  }

  function readingNav() {
    return $('header.cb-reading-nav');
  }

  // 依赖 JS 的动作 (书桌/复制链接) 在服务端保持 hidden; 只有合法 identity 的
  // 阅读页才启用 — identity 缺失时 init 已 fail-closed, 控件绝不解除 hidden.
  function enableReadingActions() {
    $$('[data-cb-reading-desk], [data-cb-reading-copy]').forEach(function (btn) {
      btn.hidden = false;
    });
  }

  // 阅读导航的规则延续: 面包屑/所在目录/下载等真实链接保持当前 sort/hidden
  // (服务端渲染时的规则可能已被偏好或显式 URL 覆盖).
  function syncReadingNav() {
    const nav = readingNav();
    if (!nav) return;
    $$('a[href]', nav).forEach(function (link) {
      const href = link.getAttribute('href');
      if (!href || href.charAt(0) === '#') return;
      link.setAttribute(
        'href',
        hrefWithRules(href, { sort: state.rules.sort, hidden: state.rules.hidden })
      );
    });
  }

  // 阅读导航高度 (sticky 顶栏 / scroll-padding / TOC 偏移): ResizeObserver
  // 同步根变量, CSS 兜底高度在变量缺席时仍可用.
  function installReadingNavHeight(nav) {
    const update = function () {
      document.documentElement.style.setProperty(
        '--cb-reading-nav-height',
        nav.offsetHeight + 'px'
      );
    };
    new ResizeObserver(update).observe(nav);
    update();
  }

  // 阅读搜索 (Q8): 原生 details 展开 + 原生表单提交; 展开时聚焦输入, 收起时把
  // 焦点交回入口; Escape 关闭. 输入/可编辑目标永不抢键 (全局处理器已先放行).
  function installReadingSearch() {
    $$('details.cb-reading-search').forEach(function (details) {
      details.addEventListener('toggle', function () {
        const input = details.querySelector('form.cb-search input[name="q"]');
        if (details.open) {
          if (input) input.focus();
          return;
        }
        if (details.contains(document.activeElement)) {
          const summary = details.querySelector('summary');
          if (summary) summary.focus();
        }
      });
      details.addEventListener('keydown', function (event) {
        if (event.key !== 'Escape' || !details.open) return;
        event.preventDefault();
        details.open = false; // toggle 处理器把焦点交回入口
      });
    });
  }

  // 阅读搜索展开并聚焦: 宽窄屏各有一份, 只打开并聚焦当前显示的那一份 (不复制
  // 输入, 表单仍是唯一真源). 窄屏那份藏在"更多"弹层里 — 宿主弹层先展开, 绝不
  // 把焦点交给不可见控件.
  function focusReadingSearch() {
    const groups = $$('details.cb-reading-search');
    if (groups.length === 0) return false;
    let group = groups.find(function (el) {
      return el.getClientRects().length > 0;
    });
    if (!group) {
      group =
        groups.find(function (el) {
          return el.closest('.cb-reading-more') !== null;
        }) || groups[0];
    }
    // 关闭的 <details> 后代仍可能有 layout rect; 不能据此跳过宿主展开。
    const host = group.closest('details.cb-reading-more');
    if (host) host.open = true;
    group.open = true;
    const input = group.querySelector('form.cb-search input[name="q"]');
    if (input) input.focus();
    return true;
  }

  // '/' 焦点入口: 阅读表面聚焦阅读搜索, 其余表面沿用共享工具区搜索框.
  function focusSearchInput() {
    if (isReadingSurface() && focusReadingSearch()) return true;
    const input = topbarSearchInput();
    if (!input) return false;
    input.focus();
    return true;
  }

  function setReadingStatus(text) {
    $$('[data-cb-reading-status]').forEach(function (el) {
      el.textContent = text;
    });
  }

  // 复制链接 (Q7): 复制当前页面真实 URL (含已有章节锚点, 绝不写入滚动高亮的
  // 章节); 剪贴板不可用或被拒绝时展开可手动选择的完整链接, 不显示虚假成功.
  function copyReadingLink() {
    const url = location.href;
    const fallback = $('[data-cb-reading-copy-fallback]');
    const fail = function () {
      if (fallback) {
        const input = fallback.querySelector('input');
        if (input) input.value = url;
        fallback.hidden = false;
        if (input) {
          input.focus();
          input.select();
        }
      }
      setReadingStatus('无法自动复制：请手动复制完整链接');
    };
    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
      fail();
      return;
    }
    navigator.clipboard.writeText(url).then(
      function () {
        if (fallback) fallback.hidden = true;
        setReadingStatus('已复制链接');
      },
      fail
    );
  }

  // 定位 identity: 当前文件被隐藏规则过滤 (hidden=0 时不显示隐藏项) 时不定位 —
  // 只进入所在目录, 不开启隐藏项、不注入过滤例外、不打开替代条目.
  function readingLocateIdentity() {
    if (!isValidEncodedPath(state.path) || state.path === '') return null;
    return isHiddenEncodedPath(state.path) && !state.rules.hidden ? null : state.path;
  }

  // 所在目录只定位；在书桌中打开则把当前文件交给阅读栏。
  // 用户导航先保存独立阅读项，旧版阅读历史升级则直接替换本项。
  function readingDirectory(open, upgrade = null) {
    if (!isReadingSurface()) return;
    const parent = parentEncodedPath(state.path);
    if (parent === null) return;
    if (!upgrade) {
      // 后退由阅读快照定位，避免浏览器在 pageshow 后再平滑滚向锚点。
      history.scrollRestoration = 'manual';
      replaceCurrentEntry();
      if (open) persistView('desk');
    }
    handoff({
      kind: 'directory', path: parent, locate: readingLocateIdentity(),
      opened: open ? state.path : null, openedKind: open ? 'reading' : null,
      sameLocation: !!upgrade, hash: open ? location.hash : '',
      scroll: upgrade ? upgrade.scroll : readingScrollY(),
      anchor: upgrade ? upgrade.anchor : currentSnapshotAnchor(),
    }, open ? 'desk' : loadViewPref());
  }

  function installReadingNav() {
    const nav = readingNav();
    if (!nav) return;
    enableReadingActions();
    installReadingSearch();
    installReadingNavHeight(nav);
  }


  /* ---------- 列表/网格条目、选择与按需筛选 ---------- */

  const ENTRY_SELECTOR = '[data-browser-entry]';
  let selectedIndex = -1;

  function entryHost() {
    if (state.view === 'desk') return $('.desk-list');
    if (state.view === 'grid') return $('#cb-view-grid');
    return $('#cb-view-list');
  }

  function visibleEntries() {
    const host = entryHost();
    if (!host) return [];
    return $$(ENTRY_SELECTOR, host).filter(function (el) {
      return !el.hidden && !el.hasAttribute('hidden');
    });
  }

  function encodedPathOf(el) {
    const value = el.getAttribute('data-native-path-encoded');
    return isValidEncodedPath(value) ? value : null;
  }

  function entryKindOf(el) {
    const kind = el.getAttribute('data-kind');
    return kind === 'dir' ? 'dir' : 'file';
  }

  function findEntryByIdentity(identity) {
    if (identity === null || identity === undefined) return null;
    const all = $$(ENTRY_SELECTOR);
    for (const el of all) {
      if (encodedPathOf(el) === identity) return el;
    }
    return null;
  }

  function entryHiddenByRules(identity) {
    return identity !== null && isHiddenEncodedPath(identity);
  }

  // 隐藏当前选中的最后一个可见项时，优先落到相邻可见项 (不自动打开).
  function fallbackSelectionForHide() {
    if (selectedIndex < 0) return null;
    const entries = visibleEntries();
    const visible = entries.map(function (el) {
      const identity = encodedPathOf(el);
      return identity === null || identity === '' || !isHiddenEncodedPath(identity);
    });
    const idx = nearestVisibleIndex(visible, selectedIndex);
    return idx < 0 ? null : encodedPathOf(entries[idx]);
  }

  function selectedEntry() {
    const entries = visibleEntries();
    if (!entries.length) return null;
    if (selectedIndex >= 0 && selectedIndex < entries.length) return entries[selectedIndex];
    if (state.selected !== null) {
      const found = entries.find(el => encodedPathOf(el) === state.selected);
      if (found) return found;
    }
    return null;
  }

  function selectedTarget() {
    const entry = selectedEntry();
    const identity = entry ? encodedPathOf(entry) : state.selected;
    return identity !== null && identity !== undefined ? identity : null;
  }

  function selectedEntryKind() {
    const entry = selectedEntry();
    return entry ? entryKindOf(entry) : (state.openedKind === 'directory' ? 'dir' : 'file');
  }

  function pinHostFor(entry) {
    if (entry.classList.contains('cb-grid-item')) return entry;
    return entry.querySelector('.cb-name') || entry;
  }

  function refreshEntryStates() {
    // 列表与网格是同一批条目的两份 DOM. 选中/打开状态只落在当前激活视图,
    // 避免隐藏副本里的同名行成为 querySelector/辅助技术的重复状态目标.
    $$(ENTRY_SELECTOR).forEach(function (el) {
      el.classList.remove('cb-selected', 'cb-opened');
      if (el.classList.contains('desk-row')) el.classList.remove('desk-target');
      el.removeAttribute('aria-current');
      el.querySelectorAll('.cb-pin[data-cb-state-pin]').forEach(function (node) { node.remove(); });
      if (el.hasAttribute('data-cb-base-label')) {
        el.setAttribute('aria-label', el.getAttribute('data-cb-base-label') || '');
      }
    });
    const scope = (state.view === 'list' || state.view === 'grid') ? entryHost() : document;
    if (!scope) return;
    $$(ENTRY_SELECTOR, scope).forEach(function (el) {
      const identity = encodedPathOf(el);
      const selected = identity !== null && state.selected !== null && identity === state.selected;
      const opened = identity !== null && state.opened !== null && identity === state.opened;
      el.classList.toggle('cb-selected', selected);
      if (el.classList.contains('desk-row')) el.classList.toggle('desk-target', selected);
      el.classList.toggle('cb-opened', opened);
      if (opened) el.setAttribute('aria-current', 'true');
      if (!el.hasAttribute('data-cb-base-label')) {
        el.setAttribute('data-cb-base-label', el.getAttribute('aria-label') || el.getAttribute('title') || '');
      }
      const base = el.getAttribute('data-cb-base-label') || '';
      let suffix = '';
      if (selected) suffix += '，已选中';
      if (opened) suffix += state.view === 'desk' ? '，正在阅读' : '，正在预览';
      el.setAttribute('aria-label', base + suffix);
      if (opened) {
        const pin = document.createElement('span');
        pin.className = 'cb-pin cb-pin-preview';
        pin.setAttribute('data-cb-state-pin', '');
        pin.innerHTML = '<svg class="cb-ui-icon" viewBox="0 0 24 24" width="15" height="15" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6q-5-3-10-1v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14"/></svg>';
        pin.append(document.createTextNode(state.view === 'desk' ? '阅读中' : '预览中'));
        const host = pinHostFor(el);
        if (host) host.append(pin);
      }
    });
  }

  function refreshFootStatus() {
    const chosen = $('[data-cb-foot-chosen]');
    if (!chosen) return;
    let target = null;
    let mode = '';
    if (state.selected !== null) {
      const selEntry = findEntryByIdentity(state.selected);
      if (selEntry) {
        target = selEntry;
        mode = 'selected';
      }
    }
    if (!target && state.opened !== null) {
      const openedEntry = findEntryByIdentity(state.opened);
      if (openedEntry) {
        target = openedEntry;
        mode = state.view === 'desk' ? 'reading' : 'opened';
      }
    }
    if (!target) {
      chosen.textContent = '';
      return;
    }
    const name = target.getAttribute('title') || '';
    const strong = document.createElement('strong');
    strong.textContent = name;
    chosen.replaceChildren(
      document.createTextNode(mode === 'selected' ? '已选 ' : (state.view === 'desk' ? '正在读 ' : '正在预览 ')),
      strong
    );
  }

  function clearEntrySelection(opts) {
    selectedIndex = -1;
    state.selected = null;
    refreshEntryStates();
    refreshFootStatus();
    if (!(opts && opts.silent)) replaceCurrentEntry();
  }

  function selectIndex(index, opts) {
    const entries = visibleEntries();
    if (!entries.length) {
      clearEntrySelection(opts);
      return;
    }
    const next = Math.max(0, Math.min(entries.length - 1, index));
    const entry = entries[next];
    selectedIndex = next;
    state.selected = encodedPathOf(entry);
    refreshEntryStates();
    refreshFootStatus();
    if (!(opts && opts.silent)) replaceCurrentEntry();
    if (!(opts && opts.noScroll)) {
      entry.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }

  function selectEntry(entry, opts) {
    if (!entry) return false;
    const entries = visibleEntries();
    const idx = entries.indexOf(entry);
    if (idx >= 0) {
      selectIndex(idx, opts);
      return true;
    }
    const identity = encodedPathOf(entry);
    if (identity !== null) {
      state.selected = identity;
      selectedIndex = -1;
      refreshEntryStates();
      refreshFootStatus();
      if (!(opts && opts.silent)) replaceCurrentEntry();
      return true;
    }
    return false;
  }

  function selectByIdentity(identity, opts) {
    if (identity === null || identity === undefined) {
      clearEntrySelection(opts);
      return false;
    }
    const entries = visibleEntries();
    const idx = entries.findIndex(el => encodedPathOf(el) === identity);
    if (idx < 0) {
      clearEntrySelection(opts);
      return false;
    }
    selectIndex(idx, opts);
    return true;
  }

  function moveSelection(delta) {
    const entries = visibleEntries();
    if (!entries.length) return false;
    if (selectedIndex < 0 || selectedIndex >= entries.length) {
      const current = state.selected !== null
        ? entries.findIndex(el => encodedPathOf(el) === state.selected)
        : -1;
      if (current >= 0) {
        selectedIndex = current;
      } else {
        selectIndex(delta > 0 ? 0 : entries.length - 1);
        return true;
      }
    }
    const next = selectedIndex + delta;
    if (next < 0 || next >= entries.length) return false;
    selectIndex(next);
    return true;
  }

  function updateViewCounts(dirs, docs, total) {
    const main = $('main.cb-main');
    if (!main) return;
    const dirButton = $('[data-cb-jump="dirs"] b', main);
    if (dirButton) dirButton.textContent = String(dirs);
    const fileButton = $('[data-cb-jump="files"] b', main);
    if (fileButton) fileButton.textContent = String(docs);
    const footCount = $('[data-cb-foot-count]', main);
    if (footCount) footCount.textContent = total + ' 项';
  }

  function clearFilter() {
    filterText = '';
    const input = $('[data-cb-filter]');
    if (input) input.value = '';
    applyFilter();
  }

  function applyFilter() {
    const main = $('main.cb-main');
    if (!main || state.view === 'desk') return;
    const term = filterText.trim().toLowerCase();
    $$(ENTRY_SELECTOR, main).forEach(function (el) {
      const label = (el.getAttribute('title') || '').toLowerCase();
      const match = !term || label.includes(term);
      el.hidden = !match;
    });
    // list/grid 是同一批条目在两个视图中的副本: 计数只取当前激活视图.
    const activeEntries = visibleEntries();
    let visibleTotal = activeEntries.length;
    let dirs = 0;
    let docs = 0;
    activeEntries.forEach(function (el) {
      if (el.getAttribute('data-kind') === 'dir') dirs += 1;
      else docs += 1;
    });
    // 网格分组标题/货架在筛选后为空时一起收起.
    $$('.cb-shelf', main).forEach(function (shelf) {
      const any = $$(ENTRY_SELECTOR, shelf).some(el => !el.hidden);
      shelf.hidden = !any;
      const label = shelf.previousElementSibling;
      if (label && label.classList && label.classList.contains('cb-group-label')) {
        label.hidden = !any;
      }
    });
    const stack = $('.cb-stack', main);
    let empty = $('.cb-filter-empty', main);
    if (term && visibleTotal === 0 && stack) {
      if (!empty) {
        empty = document.createElement('div');
        empty.className = 'cb-empty cb-filter-empty';
        const text = document.createElement('span');
        text.textContent = '没有匹配的条目';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cb-btn';
        btn.setAttribute('data-cb-clear-filter', '');
        btn.textContent = '清除筛选';
        empty.append(text, btn);
        stack.append(empty);
      }
      empty.hidden = false;
    } else if (empty) {
      empty.remove();
    }
    updateViewCounts(dirs, docs, visibleTotal);
    if (state.selected !== null) {
      const entries = visibleEntries();
      const idx = entries.findIndex(el => encodedPathOf(el) === state.selected);
      if (idx < 0) {
        selectedIndex = -1;
        state.selected = null;
        refreshEntryStates();
        replaceCurrentEntry();
      } else {
        selectedIndex = idx;
      }
    }
    refreshFootStatus();
  }

  function applyViewContainers() {
    const list = $('#cb-view-list');
    const grid = $('#cb-view-grid');
    if (list) list.hidden = state.view !== 'list';
    if (grid) grid.hidden = state.view !== 'grid';
  }

  function switchToView(next, opts) {
    if ((next !== 'list' && next !== 'grid') || next === state.view) return;
    const scroller = $('[data-cb-scroll]');
    if (isBrowseView() && scroller) viewScrolls[state.view] = scroller.scrollTop;
    if (opts && opts.user) persistView(next);
    state.view = next;
    syncControlState();
    applyViewContainers();
    if (scroller) scroller.scrollTop = viewScrolls[next] || 0;
    applyFilter();
    refreshEntryStates();
    refreshFootStatus();
    replaceCurrentEntry();
  }

  function jumpTo(kind) {
    const entries = visibleEntries();
    if (!entries.length) return;
    const want = kind === 'dirs' ? 'dir' : 'file';
    const target = entries.find(el => entryKindOf(el) === want);
    const scroller = $('[data-cb-scroll]');
    if (target && scroller) {
      target.scrollIntoView({ block: 'start', inline: 'nearest' });
    }
  }

  function prepareMain() {
    $$('[data-cb-js-only]').forEach(el => el.removeAttribute('hidden'));
    const input = $('[data-cb-filter]');
    if (input) input.value = filterText;
  }

  function showListingError(message, retry) {
    const main = $('main.cb-main');
    if (!main) return;
    const old = $('[data-cb-listing-error]', main);
    if (old) old.remove();
    const p = document.createElement('p');
    p.className = 'cb-listing-error';
    p.setAttribute('role', 'alert');
    p.setAttribute('data-cb-listing-error', '');
    p.textContent = message;
    if (retry) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cb-retry-btn';
      btn.setAttribute('data-cb-listing-retry', '');
      btn.textContent = '重试';
      p.append(' ', btn);
    }
    const tools = $('.cb-tools', main);
    if (tools) tools.after(p);
    else main.prepend(p);
  }

  let listingAbort = null;
  let listingGeneration = 0;

  // 同位置更新列表/网格 (排序/隐藏项): 取同一可信完整页的新主区, 保留预览面板、
  // 选中/打开 identity 与当前临时筛选; 过期响应在 DOM 替换前丢弃.
  function refreshListingForRules() {
    if (!isBrowseView()) return Promise.resolve(false);
    const gen = ++listingGeneration;
    if (listingAbort) listingAbort.abort();
    listingAbort = typeof AbortController === 'function' ? new AbortController() : null;
    const main = $('main.cb-main');
    if (!main) return Promise.resolve(false);
    main.setAttribute('aria-busy', 'true');
    showListingErrorRemove();
    const filterInput = document.activeElement && document.activeElement.matches && document.activeElement.matches('[data-cb-filter]')
      ? document.activeElement
      : null;
    const caretStart = filterInput ? filterInput.selectionStart : null;
    const caretEnd = filterInput ? filterInput.selectionEnd : null;
    const hadMainFocus = !!(document.activeElement && main.contains(document.activeElement));
    const oldScroller = $('[data-cb-scroll]', main);
    const oldScroll = oldScroller ? oldScroller.scrollTop : 0;
    const reqContext = statesEqualCurrent();

    function current() {
      return gen === listingGeneration && reqContext();
    }

    function statesEqualCurrent() {
      const nowKind = state.kind;
      const nowPath = state.path;
      const nowQ = state.q;
      const nowRules = state.rules.sort + '|' + (state.rules.hidden ? '1' : '0');
      const kindAt = nowKind;
      const pathAt = nowPath;
      const qAt = nowQ;
      const rulesAt = nowRules;
      return function () {
        return state.kind === kindAt && state.path === pathAt && state.q === qAt &&
          (state.rules.sort + '|' + (state.rules.hidden ? '1' : '0')) === rulesAt && isBrowseView();
      };
    }

    return fetch(contextUrl(state.kind, state.path, state.q, location.hash), {
      headers: { Accept: 'text/html' },
      signal: listingAbort ? listingAbort.signal : undefined,
    })
      .then(function (res) {
        if (!current()) return null;
        if (!res.ok) {
          return res.text().then(function (text) {
            throw new Error(res.status === 400 || res.status === 404 ? '目录不可用' : '读取失败 (' + res.status + ')');
          });
        }
        // 同位置更新必须来自可信完整页: 校验响应头后再解析正文.
        const contentType = (res.headers.get('Content-Type') || '').toLowerCase();
        const xfo = (res.headers.get('X-Frame-Options') || '').toUpperCase();
        if (!contentType.startsWith('text/html') || xfo !== 'DENY') {
          throw new Error('无效的条目响应');
        }
        return res.text();
      })
      .then(function (html) {
        if (html === null || !current()) return false;
        const parsed = new DOMParser().parseFromString(html, 'text/html');
        const nextMain = parsed.querySelector('main.cb-main');
        if (!nextMain) throw new Error('无效的列表响应');
        const sortAttr = parsed.body.getAttribute('data-cb-sort');
        const hiddenAttr = parsed.body.getAttribute('data-cb-hidden');
        const nextKind = parsed.body.getAttribute('data-cb-surface');
        const nextPath = parsed.body.getAttribute('data-native-path-encoded');
        const nextQuery = parsed.body.getAttribute('data-cb-query');
        if (sortAttr !== state.rules.sort || hiddenAttr !== (state.rules.hidden ? '1' : '0') ||
            nextKind !== state.kind || nextPath !== state.path ||
            (state.kind === 'search' && nextQuery !== state.q)) {
          throw new Error('列表响应与请求上下文不一致');
        }
        const live = $('main.cb-main');
        if (!live) return false;
        live.replaceWith(nextMain);
        liveMainReady(nextMain, oldScroll, filterInput, caretStart, caretEnd, hadMainFocus);
        return true;
      })
      .catch(function (err) {
        if (err && err.name === 'AbortError') return false;
        if (!current()) return false;
        const live = $('main.cb-main');
        if (live) live.removeAttribute('aria-busy');
        showListingError('无法刷新列表：' + (err && err.message ? err.message : String(err)), true);
        return false;
      });
  }

  function showListingErrorRemove() {
    const old = $('[data-cb-listing-error]');
    if (old) old.remove();
  }

  function liveMainReady(nextMain, oldScroll, filterInput, caretStart, caretEnd, hadMainFocus) {
    document.body.dataset.cbSort = state.rules.sort;
    document.body.dataset.cbHidden = state.rules.hidden ? '1' : '0';
    prepareMain();
    syncControlState();
    applyViewContainers();
    applyFilter();
    refreshEntryStates();
    refreshFootStatus();
    const scroller = $('[data-cb-scroll]', nextMain);
    if (scroller) scroller.scrollTop = oldScroll || 0;
    installPageScrollThumb();
    wireDetails(nextMain);
    nextMain.removeAttribute('aria-busy');
    const active = document.activeElement;
    if (filterInput) {
      const nextInput = $('[data-cb-filter]', nextMain);
      if (nextInput) {
        nextInput.focus();
        if (caretStart !== null && caretStart !== undefined) {
          try { nextInput.setSelectionRange(caretStart, caretEnd); } catch (err) { /* 忽略 */ }
        }
      }
    } else if (hadMainFocus) {
      const sel = selectedEntry() || $('[data-cb-filter]', nextMain) || nextMain;
      if (sel && typeof sel.focus === 'function') {
        if (!sel.hasAttribute('tabindex')) sel.setAttribute('tabindex', '-1');
        sel.focus({ preventScroll: true });
      }
    }
    replaceCurrentEntry();
    if (state.openedKind === 'directory' && state.opened) {
      openPreview(state.opened, 'dir', { silent: true });
    }
  }

  // 排序/隐藏项切换: 只写用户主动改动的偏好；选择 identity 保留, 隐藏选中项
  // 不打开替代条目; 列表内容从同 URL 信任页刷新 (桌面端另经 desk 增量刷新).
  function applyRulesChange(next) {
    const wantedSort = next.sort !== undefined ? next.sort : state.rules.sort;
    const wantedHidden = next.hidden !== undefined ? next.hidden : state.rules.hidden;
    if (!isValidSort(wantedSort) || typeof wantedHidden !== 'boolean') return;
    if (wantedSort === state.rules.sort && wantedHidden === state.rules.hidden) return;
    const sortChanged = wantedSort !== state.rules.sort;
    const hiddenChanged = wantedHidden !== state.rules.hidden;
    if (hiddenChanged && !wantedHidden) {
      // 隐藏当前选中项时先按旧 DOM 规则挑相邻可见项 (不打开).
      const fallback = fallbackSelectionForHide();
      state.selected = fallback;
      selectedIndex = -1;
    }
    state.rules.sort = wantedSort;
    state.rules.hidden = wantedHidden;
    if (sortChanged) persistSort(wantedSort);
    if (hiddenChanged) persistHidden(wantedHidden);
    optionsVersion += 1;
    document.body.dataset.cbSort = state.rules.sort;
    document.body.dataset.cbHidden = state.rules.hidden ? '1' : '0';
    syncControlState();
    replaceCurrentEntry(currentEntryUrlWithRules());
    if (isBrowseView()) refreshListingForRules();
    if (state.openedKind === 'directory' && isBrowseView()) {
      /* 刷新完成后 liveMainReady 会重取目录预览; 此处不并发发请求. */
    }
  }

  /* ---------- 按需预览面板 ---------- */

  const previewGuard = createGenerationGuard();
  let disposePanelPaper = null;
  let panelTarget = null;
  let panelSource = false;
  let panelPending = null;
  let panelCommittedKey = null;
  let panelReturnScroll = null;
  let previewThumbInstalled = false;

  function panel() {
    return document.getElementById('cb-preview');
  }

  function panelContent() {
    return document.getElementById('cb-preview-content');
  }

  function panelToolbar() {
    const el = panel();
    return el ? el.querySelector('.cb-preview-toolbar') : null;
  }

  function paperToolsSlot() {
    const el = panel();
    return el ? el.querySelector('[data-cb-paper-tools]') : null;
  }

  function contentKey(kind, encodedPath, query) {
    const parts = [kind, encodedPath, query || ''];
    if (kind === 'directory' || kind === 'search') {
      parts.push(state.rules.sort);
      parts.push(state.rules.hidden ? '1' : '0');
    }
    return parts.join('|');
  }

  function setActionsEnabled(enabled) {
    const el = panel();
    if (!el) return;
    el.querySelectorAll('[data-cb-action]').forEach(function (btn) {
      const action = btn.getAttribute('data-cb-action');
      if (action === 'close' || action === 'source') return;
      if (enabled) btn.removeAttribute('disabled');
      else btn.setAttribute('disabled', '');
    });
  }

  function setDownloadEnabled(enabled) {
    const el = panel();
    if (!el) return;
    const btn = el.querySelector('[data-cb-action="download"]');
    if (!btn) return;
    if (enabled) btn.removeAttribute('disabled');
    else btn.setAttribute('disabled', '');
  }

  function updatePanelSourceToggle() {
    const el = panel();
    if (!el) return;
    const btn = el.querySelector('[data-cb-action="source"]');
    if (!btn) return;
    const eligible = panelTarget !== null && panelTarget !== '' &&
      state.opened === panelTarget && state.openedKind === 'reading' && isHtmlFile(panelTarget, 'file');
    if (!eligible) {
      btn.hidden = true;
      btn.setAttribute('aria-pressed', 'false');
      btn.textContent = '源码';
      btn.title = '查看源码';
      return;
    }
    btn.hidden = false;
    btn.setAttribute('aria-pressed', panelSource ? 'true' : 'false');
    btn.textContent = panelSource ? '页面' : '源码';
    btn.title = panelSource ? '返回页面预览' : '查看源码';
  }

  function clearPanelTarget() {
    panelTarget = null;
    setActionsEnabled(false);
    updatePanelSourceToggle();
    syncPreviewToggleButton();
  }

  function installPanelTarget(encodedPath) {
    if (!isValidEncodedPath(encodedPath) || encodedPath === '') {
      clearPanelTarget();
      return;
    }
    panelTarget = encodedPath;
    setActionsEnabled(true);
    updatePanelSourceToggle();
    syncPreviewToggleButton();
  }

  function togglePanelSource() {
    if (panelTarget === null || panelTarget === '') return;
    openPreview(panelTarget, 'file', { force: true, source: !panelSource });
  }

  function setPanelTitleText(text) {
    const title = document.getElementById('cb-preview-title');
    if (!title) return;
    title.textContent = text || '';
  }

  function installPanelTitleMarkup(markup) {
    const title = document.getElementById('cb-preview-title');
    if (!title) return;
    title.replaceChildren();
    if (markup) title.append(...Array.from(markup.childNodes));
  }

  function showPanelError(message) {
    const host = panelContent();
    if (!host) return;
    const old = host.querySelector('[data-cb-preview-error]');
    if (old) old.remove();
    const paragraph = document.createElement('p');
    paragraph.setAttribute('data-cb-preview-error', '');
    paragraph.setAttribute('role', 'alert');
    paragraph.textContent = message;
    if (panelPending) {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'cb-retry-btn';
      retry.setAttribute('data-cb-preview-retry', '');
      retry.textContent = '重试';
      paragraph.append(' ', retry);
    }
    host.append(paragraph);
    if (state.opened && state.openedKind) {
      installPanelTarget(state.opened);
      setDownloadEnabled(state.openedKind !== 'directory');
    }
    updatePanelSourceToggle();
  }

  function openPanel() {
    const el = panel();
    if (!el) return;
    el.hidden = false;
    document.body.classList.add('cb-panel-open');
    const toolbar = panelToolbar();
    if (toolbar) toolbar.classList.remove('cb-actions-open');
    const more = el.querySelector('[data-cb-preview-more]');
    if (more) more.setAttribute('aria-expanded', 'false');
    syncPreviewToggleButton();
  }

  function closePanel() {
    const el = panel();
    if (!el) return;
    disposePanelPaper?.();
    disposePanelPaper = null;
    previewGuard.invalidate();
    const wasFocusInside = !!(document.activeElement && el.contains(document.activeElement));
    el.hidden = true;
    document.body.classList.remove('cb-panel-open');
    const toolbar = panelToolbar();
    if (toolbar) toolbar.classList.remove('cb-actions-open');
    const more = el.querySelector('[data-cb-preview-more]');
    if (more) more.setAttribute('aria-expanded', 'false');
    panelSource = false;
    panelCommittedKey = null;
    panelPending = null;
    panelTarget = null;
    setActionsEnabled(false);
    updatePanelSourceToggle();
    setPanelTitleText('');
    const slot = paperToolsSlot();
    if (slot) slot.replaceChildren();
    const host = panelContent();
    if (host) {
      host.replaceChildren();
      host.removeAttribute('data-cb-content-state');
    }
    const hadOpened = state.opened !== null || state.openedKind !== null;
    if (hadOpened) {
      state.opened = null;
      state.openedKind = null;
      refreshEntryStates();
      replaceCurrentEntry();
    }
    if (panelReturnScroll !== null) {
      const sc = $('[data-cb-scroll]');
      if (sc) sc.scrollTop = panelReturnScroll;
      panelReturnScroll = null;
    }
    if (wasFocusInside) {
      const target = (state.selected !== null && findEntryByIdentity(state.selected)) ||
        $('[data-cb-scroll]') || document.body;
      if (target && typeof target.focus === 'function') {
        if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
        target.focus({ preventScroll: true });
      }
    }
    syncPreviewToggleButton();
    refreshFootStatus();
  }

  function ensurePreviewThumb() {
    if (previewThumbInstalled) return;
    const content = panelContent();
    if (!content) return;
    previewThumbInstalled = true;
    installScrollThumb(content, 0);
  }

  function flashNativeFeedback(text) {
    const el = $('.cb-native-feedback');
    if (!el) return;
    el.textContent = text;
    clearTimeout(flashNativeFeedback._timer);
    flashNativeFeedback._timer = setTimeout(function () { el.textContent = ''; }, 1600);
  }

  // fragment wrapper 恒为响应的根元素; 面板 identity 只从根 wrapper 自身 data 读取.
  function findFragmentWrapper(host) {
    return host.firstElementChild;
  }

  function wrapperSurface(wrapper) {
    const value = wrapper && wrapper.dataset ? wrapper.dataset.cbSurface : null;
    if (value === 'directory' || value === 'search' || value === 'reading') return value;
    return null;
  }

  function wrapperIsPlaceholder(wrapper) {
    if (!wrapper || !wrapper.matches) return false;
    return (
      wrapper.matches('[data-cb-content-state="placeholder"]') ||
      wrapper.querySelector('[data-cb-content-state="placeholder"]') !== null
    );
  }

  function mirrorContentState(host, wrapper) {
    if (!host) return;
    if (wrapperIsPlaceholder(wrapper)) host.setAttribute('data-cb-content-state', 'placeholder');
    else host.removeAttribute('data-cb-content-state');
  }

  function openPreview(encodedPath, kind, opts) {
    if (!isValidEncodedPath(encodedPath) || encodedPath === '') return;
    const silent = !!(opts && opts.silent);
    const source = !!(opts && opts.source);
    const force = !!(opts && opts.force);
    const initialAnchor = opts && isValidPaperAnchor(opts.anchor) ? opts.anchor : null;
    if (isPdfFile(encodedPath, kind === 'dir' || kind === 'directory' ? 'dir' : 'file')) {
      // PDF 不进入预览层: 列表/网格/搜索打开浏览器原生 PDF (新 tab); silent 恢复不弹窗.
      if (!silent) window.open(browseActionUrl(encodedPath, 'full').href, '_blank', 'noopener');
      return;
    }
    const requestedKind = (kind === 'file' || kind === 'reading') ? 'reading' : 'directory';
    const urlKind = requestedKind === 'reading' ? 'file' : 'dir';
    const key = contentKey(requestedKind, encodedPath, null) + (source ? '|source' : '');
    const sort = state.rules.sort;
    const hidden = state.rules.hidden ? '1' : '0';
    const elBefore = panel();
    if (!elBefore || elBefore.hidden) {
      const sc = $('[data-cb-scroll]');
      panelReturnScroll = sc ? sc.scrollTop : null;
    }
    const gen = previewGuard.begin();
    const hostBefore = panelContent();
    if (hostBefore) {
      const priorError = hostBefore.querySelector('[data-cb-preview-error]');
      if (priorError) priorError.remove();
    }
    clearPanelTarget();
    openPanel();
    ensurePreviewThumb();
    panelPending = { encodedPath: encodedPath, kind: urlKind, source: source };
    if (panelCommittedKey === key && !force) {
      installPanelTarget(encodedPath);
      mirrorContentState(panelContent(), panelContent() ? panelContent().firstElementChild : null);
      state.opened = encodedPath;
      state.openedKind = requestedKind;
      panelSource = source;
      updatePanelSourceToggle();
      refreshEntryStates();
      replaceCurrentEntry();
      refreshFootStatus();
      return;
    }
    const url = browseActionUrl(encodedPath, 'fragment');
    if (source) url.searchParams.set('source', '1');
    fetch(url, { headers: { Accept: 'text/html' } })
      .then(function (res) {
        if (!previewGuard.isCurrent(gen)) return null;
        return readFragmentResponse(res);
      })
      .then(function (html) {
        if (html === null || !previewGuard.isCurrent(gen)) return;
        const host = panelContent();
        if (!host) return;
        let wrapper;
        try {
          const parsed = document.createElement('div');
          parsed.innerHTML = html;
          wrapper = findFragmentWrapper(parsed);
          if (!wrapper) throw new Error('无效的预览响应');
          const identity = typeof wrapper.dataset.nativePathEncoded === 'string' &&
            isValidEncodedPath(wrapper.dataset.nativePathEncoded) && wrapper.dataset.nativePathEncoded !== ''
            ? wrapper.dataset.nativePathEncoded : null;
          const surface = wrapperSurface(wrapper);
          if (identity !== encodedPath || surface !== requestedKind ||
              (surface === 'directory' && (wrapper.dataset.cbSort !== sort || wrapper.dataset.cbHidden !== hidden))) {
            throw new Error('预览响应与请求上下文不一致');
          }
          disposePanelPaper?.();
          disposePanelPaper = null;
          const slot = paperToolsSlot();
          if (slot) slot.replaceChildren();
          host.replaceChildren(wrapper);
          installPanelTarget(identity);
          mirrorContentState(host, wrapper);
          state.opened = identity;
          state.openedKind = surface === 'directory' ? 'directory' : surface === 'reading' ? 'reading' : null;
          panelSource = source;
          updatePanelSourceToggle();
          refreshEntryStates();
          replaceCurrentEntry();
          refreshFootStatus();
          if (panelTarget !== null) setDownloadEnabled(surface !== 'directory');
          installPanelTitleMarkup(wrapper.querySelector('.cb-frag-title'));
          if (surface === 'reading') {
            const tools = paperToolsSlot();
            const initialScroll = opts && typeof opts.scroll === 'number' && Number.isFinite(opts.scroll)
              ? opts.scroll : undefined;
            disposePanelPaper = enhancePaper(host, identity, host, initialScroll, undefined, tools, initialAnchor);
          }
          renderMermaidIn(host);
          renderJsonIn(host);
          panelCommittedKey = wrapperIsPlaceholder(wrapper) ? null : key;
          panelPending = null;
        } catch (err) {
          clearPanelTarget();
          showPanelError('无法预览：' + (err && err.message ? err.message : String(err)));
        }
      })
      .catch(function (err) {
        if (!previewGuard.isCurrent(gen)) return;
        clearPanelTarget();
        showPanelError('无法预览：' + (err && err.message ? err.message : String(err)));
      });
  }

  function restoreOpenedPanel(initialScroll, initialAnchor) {
    const opened = state.opened;
    if (opened === null || opened === '' || !isValidEncodedPath(opened)) return;
    const entry = findEntryByIdentity(opened);
    const domKind = entry ? entryKindOf(entry) : null;
    const kind = domKind !== null ? domKind : (state.openedKind === 'directory' ? 'dir' : 'file');
    if (isPdfFile(opened, kind)) return;
    openPreview(opened, kind, {
      silent: true,
      scroll: typeof initialScroll === 'number' && Number.isFinite(initialScroll) ? initialScroll : undefined,
      anchor: isValidPaperAnchor(initialAnchor) ? initialAnchor : null,
    });
  }

  // native-open: 单次 decode + URLSearchParams form; 204 给短暂反馈.
  function openNative(encodedPath) {
    if (nativeToken === null) return;
    if (!isValidEncodedPath(encodedPath)) return;
    const params = nativeOpenParams(encodedPath, nativeToken);
    if (params === null) {
      clearPanelTarget();
      return;
    }
    fetch('/__/native-open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    })
      .then(function (res) {
        if (res.status === 204) flashNativeFeedback('已用本机应用打开');
        else flashNativeFeedback('打开失败（HTTP ' + res.status + '）');
      })
      .catch(function () { flashNativeFeedback('打开失败'); });
  }



  /* ---------- TOC scroll-spy ---------- */

  // TOC 容器: markdown/org 自渲染为 #TOC; #table-of-contents 为 pandoc 兼容形态.
  function tocNavIn(root) {
    return root.querySelector('#TOC, #table-of-contents');
  }

  // 文档布局: TOC 与正文是 .cb-doc 下的真实兄弟列. 幂等 — 已装过直接返回现有
  // layout. 原 #TOC / #table-of-contents 节点被移动 (绝不克隆), 锚点 id / href /
  // slug 契约不变. 无 TOC 文档返回 null, 不建 wrapper.
  function installDocLayout(docEl) {
    if (!docEl) return null;
    const existing = docEl.querySelector(':scope > .cb-doc-layout');
    if (existing) return existing;
    const tocNav = tocNavIn(docEl);
    if (!tocNav) return null;
    const originalNodes = Array.from(docEl.childNodes);
    const layout = document.createElement('div');
    layout.className = 'cb-doc-layout';
    const tocHost = document.createElement('aside');
    tocHost.className = 'cb-doc-toc';
    tocHost.setAttribute('aria-label', '文档目录');
    const content = document.createElement('div');
    content.className = 'cb-doc-content';
    tocHost.append(tocNav); // 原节点移动: slug/href 配对与标题锚点不变
    originalNodes.forEach(function (node) {
      if (node !== tocNav) content.append(node);
    });
    layout.append(tocHost, content); // TOC-first DOM (a11y / 窄屏阅读序)
    docEl.replaceChildren(layout);
    return layout;
  }

  // 通用 scroll-spy: 观察被 TOC 收录的标题锚点 (hN > a[id] 且 id 出现在 TOC
  // href 中); 当前标题 = 阅读线 (root 顶部 20%) 之上且 top 最大 (文档序最靠后)
  // 的已收录标题. IntersectionObserver 只在任一标题越过阅读线时唤醒重算, 重算
  // 为廉价的 rect 全量扫描. rootEl 传 null 以视口为根 (完整页), 传元素以该
  // 滚动容器为根 (书桌阅读栏). 返回 disposer (observer disconnect + scroll 监听移除),
  // 调用方决定注册进哪个生命周期。
  function installTocSpy(docEl, tocNav, rootEl) {
    if (!docEl.classList.contains('cb-paper')) {
      return window.matchMedia('(min-width: 75rem)').matches ? trackHeadings(docEl, tocNav, rootEl) : null;
    }
    // Aa 或分栏可单独切换侧栏，跟随纸面布局而非视口断点。
    let dispose;
    function sync() {
      if (docEl.classList.contains('paper-side')) {
        if (!dispose) dispose = trackHeadings(docEl, tocNav, rootEl);
      } else {
        dispose?.();
        dispose = null;
      }
    }
    const observer = new MutationObserver(sync);
    observer.observe(docEl, { attributes: true, attributeFilter: ['class'] });
    sync();
    return () => { observer.disconnect(); dispose?.(); };
  }

  function trackHeadings(docEl, tocNav, rootEl) {
    const links = Object.create(null);
    $$('a[href*="#"]', tocNav).forEach(function (a) {
      const slug = a.getAttribute('href').split('#')[1];
      if (slug !== '') links[slug] = a;
    });
    const targets = [];
    $$('h1, h2, h3, h4, h5, h6', docEl).forEach(function (h) {
      const anchor = h.querySelector(':scope > a[id]');
      if (anchor && links[anchor.id]) targets.push(anchor);
    });
    if (targets.length === 0) return null; // 无收录标题: 不启用 spy
    let currentLink = null;
    function setCurrent(link) {
      if (link === currentLink) return;
      if (currentLink) currentLink.classList.remove('cb-toc-current');
      currentLink = link;
      if (link) link.classList.add('cb-toc-current');
    }
    function rootAtMaxScroll() {
      if (!rootEl) {
        return (
          window.scrollY + window.innerHeight >=
          document.documentElement.scrollHeight - 1
        );
      }
      return rootEl.scrollTop + rootEl.clientHeight >= rootEl.scrollHeight - 1;
    }
    function rootScrollable() {
      if (!rootEl) {
        return document.documentElement.scrollHeight > window.innerHeight + 1;
      }
      return rootEl.scrollHeight > rootEl.clientHeight + 1;
    }
    function compute() {
      const rootTop = rootEl ? rootEl.getBoundingClientRect().top : 0;
      const rootHeight = rootEl
        ? rootEl.getBoundingClientRect().height
        : window.innerHeight;
      // 阅读线为 root 相对坐标 (与标题 top 同一坐标系, 不混视口绝对坐标)
      const line = rootHeight * 0.2;
      const last = targets[targets.length - 1];
      if (!rootScrollable()) {
        setCurrent(links[targets[0].id] || null); // 短文档一屏放得下: 高亮首个标题
        return;
      }
      if (rootAtMaxScroll()) {
        setCurrent(links[last.id] || null); // 滚动到底: 末节即当前节
        return;
      }
      let best = null; // { anchor, top }
      targets.forEach(function (a) {
        const top = a.getBoundingClientRect().top - rootTop;
        if (top <= line && (best === null || top > best.top)) {
          best = { anchor: a, top: top };
        }
      });
      if (
        best === null &&
        last.getBoundingClientRect().bottom - rootTop <= rootHeight
      ) {
        best = { anchor: targets[0], top: -1 };
      }
      setCurrent(best === null ? null : links[best.anchor.id] || null);
    }
    const observer = new IntersectionObserver(compute, {
      root: rootEl || null,
      rootMargin: '0px 0px -80% 0px', // 观察带 = root 顶部 20%
      threshold: 0,
    });
    targets.forEach(function (a) {
      observer.observe(a);
    });
    const scrollRoot = rootEl || window;
    scrollRoot.addEventListener('scroll', compute, { passive: true });
    compute(); // 初始状态 (深链已滚动/短文档直接出结果)
    return function () {
      // 断开前清除当前高亮: 跨断点重装时旧实例的 .cb-toc-current 不得残留
      setCurrent(null);
      observer.disconnect();
      scrollRoot.removeEventListener('scroll', compute);
    };
  }

  function reinstallCurrentSpy() {
    if (document.body.classList.contains('cb-doc-page')) {
      if (fullPageSpyDisposer) {
        fullPageSpyDisposer();
        fullPageSpyDisposer = null;
      }
      initFullPageTocSpy();
    }
  }

  function installTocSpyMql() {
    const mql = window.matchMedia('(min-width: 75rem)');
    const handler = function () {
      reinstallCurrentSpy();
    };
    if (mql.addEventListener) {
      mql.addEventListener('change', handler);
    } else if (mql.addListener) {
      mql.addListener(handler);
    }
  }

  // 完整页 spy (目录模式文档页): root = 视口, 页面生命周期.
  let fullPageSpyDisposer = null;
  function initFullPageTocSpy() {
    if (!document.body.classList.contains('cb-doc-page')) return;
    const docEl = document.querySelector('.cb-doc');
    installDocLayout(docEl); // 先装布局 (TOC 移入 toc 列), 再按新 DOM 装 spy
    const tocNav = docEl ? tocNavIn(docEl) : null;
    if (!tocNav) return; // 无 TOC 页面 (代码/无标题文档): 不启用 spy
    fullPageSpyDisposer = installTocSpy(docEl, tocNav, null);
  }

  /* ---------- JSON 阅读 (保留词法原文; 不重新序列化或修改文件) ---------- */

  function formattedJson(source) {
    // 仅校验语法, 丢弃解析值: 大整数、重复键、键顺序与转义一律从原始 token 显示.
    JSON.parse(source);
    const tokens = source.matchAll(/"(?:\\.|[^"\\])*"|[^\s{}\[\],:]+|[{}\[\],:]/g);
    let current = tokens.next().value[0];
    let values = 0;
    function take() {
      const token = current;
      const next = tokens.next();
      current = next.done ? null : next.value[0];
      return token;
    }
    function colored(text, kind) {
      const span = document.createElement('span');
      span.className = kind;
      span.textContent = text;
      return span;
    }
    function value(key, depth) {
      // 限制新增 DOM 与递归深度; 达限时整棵树丢弃, 原文始终保留.
      if (++values > 20000 || depth > 64) throw new RangeError('JSON structure limit');
      const token = take();
      const closing = token === '{' ? '}' : token === '[' ? ']' : null;
      const branch = closing !== null && current !== closing;
      const row = document.createElement(branch ? 'details' : 'div');
      row.className = branch ? 'cb-json-node' : 'cb-json-value';
      const label = branch ? document.createElement('summary') : row;
      if (key !== null) label.append(colored(key, 'variable'), ': ');
      let collapsed = null;
      let end = null;
      if (branch) {
        row.open = true;
        label.append(token);
        collapsed = document.createElement('span');
        collapsed.className = 'cb-json-collapsed';
        collapsed.textContent = ' … ' + closing;
        label.append(collapsed);
        const children = document.createElement('div');
        children.className = 'cb-json-children';
        while (current !== closing) {
          const childKey = token === '{' ? take() : null;
          if (childKey !== null) take(); // 冒号; JSON.parse 已校验结构.
          children.append(value(childKey, depth + 1));
        }
        take(); // 闭括号
        end = document.createElement('div');
        end.className = 'cb-json-close';
        end.textContent = closing;
        row.append(label, children, end);
      } else if (closing !== null) {
        take(); // 空对象 / 数组不制造无内容的折叠控件.
        label.append(token + closing);
      } else {
        const kind = token[0] === '"' ? 'string'
          : token === 'true' || token === 'false' || token === 'null' ? 'keyword'
          : 'constant';
        label.append(colored(token, kind));
      }
      if (current === ',') {
        take();
        if (branch) {
          collapsed.append(',');
          end.append(',');
        } else {
          label.append(',');
        }
      }
      return row;
    }
    const tree = document.createElement('div');
    tree.className = 'cb-json-tree';
    tree.setAttribute('role', 'region');
    tree.setAttribute('aria-label', '格式化 JSON');
    tree.append(value(null, 1));
    return tree;
  }

  function renderJsonIn(root) {
    root.querySelectorAll('.cb-json').forEach(function (viewer) {
      if (viewer.dataset.cbJsonReady) return;
      const source = viewer.querySelector('.cb-json-source');
      if (!source) return;
      viewer.dataset.cbJsonReady = 'true';
      let tree;
      try {
        tree = formattedJson(source.textContent);
      } catch (error) {
        if (!(error instanceof SyntaxError) && !(error instanceof RangeError)) throw error;
        const notice = document.createElement('p');
        notice.className = 'cb-json-notice';
        notice.setAttribute('role', 'status');
        notice.textContent = error instanceof SyntaxError
          ? 'JSON 格式无效，显示高亮原文。'
          : 'JSON 结构超过 64 层或 20,000 个值，显示高亮原文。';
        viewer.prepend(notice);
        return;
      }
      const controls = document.createElement('div');
      controls.className = 'cb-json-controls';
      controls.setAttribute('role', 'group');
      controls.setAttribute('aria-label', 'JSON 预览');
      function button(action, text) {
        const el = document.createElement('button');
        el.type = 'button';
        el.dataset.cbJsonAction = action;
        el.textContent = text;
        controls.append(el);
        return el;
      }
      const formatted = button('formatted', '格式化');
      const original = button('source', '原文');
      const expand = button('expand', '全部展开');
      const collapse = button('collapse', '全部折叠');
      const branches = tree.querySelectorAll('details.cb-json-node');
      function showFormatted(show) {
        tree.hidden = !show;
        source.hidden = show;
        formatted.setAttribute('aria-pressed', show ? 'true' : 'false');
        original.setAttribute('aria-pressed', show ? 'false' : 'true');
        expand.disabled = collapse.disabled = !show || branches.length === 0;
      }
      controls.addEventListener('click', function (event) {
        const target = event.target.closest('button[data-cb-json-action]');
        if (!target || !controls.contains(target)) return;
        event.stopPropagation();
        const action = target.dataset.cbJsonAction;
        if (action === 'formatted' || action === 'source') {
          showFormatted(action === 'formatted');
        } else {
          branches.forEach(function (node) { node.open = action === 'expand'; });
        }
      });
      viewer.prepend(controls, tree);
      showFormatted(true);
    });
  }

  /* ---------- Mermaid 图表渲染 (懒加载; 事务式 render; 失败保留源码) ---------- */

  // 服务端把 md fence ```mermaid 与 org #+begin_src mermaid 渲染为
  // <pre class="mermaid">转义源码</pre> (textContent 即原始图源码)。
  // 这里发现容器才懒加载 mermaid.min.js (3.5MB, 全站只请求一次), 渲染为 SVG。
  // 降级约定 (与 math.rs 一致): 库加载失败/图语法错误 → 保留原始源码显示。
  const mermaidSources = new WeakMap(); // 元素 → 原始图源码
  const mermaidTickets = new WeakMap(); // 元素 → 渲染票号 (单调递增)
  let mermaidLoading = null; // 加载 Promise 缓存; 失败复位以允许下次重试
  let mermaidSeq = 0; // mermaid.render 要求的唯一 id 序列

  function mermaidConfig(el) {
    const style = window.getComputedStyle(document.documentElement);
    const dark =
      window.matchMedia &&
      window.matchMedia('(prefers-color-scheme: dark)').matches;
    function cbVar(name) {
      const v = style.getPropertyValue(name).trim();
      return v || undefined;
    }
    const host =
      (el && el.closest && el.closest('.cb-doc')) ||
      document.querySelector('.cb-doc') ||
      document.body;
    const fontFamily = window.getComputedStyle(host).fontFamily;
    const themeVariables = {
      // darkMode 必须在 themeVariables 内: theme-base 读 overrides.darkMode
      darkMode: !!dark,
      background: cbVar('--cb-bg'),
      primaryColor: cbVar('--cb-soft-bg'),
      primaryTextColor: cbVar('--cb-text'),
      primaryBorderColor: cbVar('--cb-border'),
      lineColor: cbVar('--cb-muted'),
      textColor: cbVar('--cb-text'),
      fontFamily: fontFamily || undefined,
    };
    return {
      startOnLoad: false, // 手动驱动; 库是懒加载的, load 事件早已过去
      securityLevel: 'strict', // 文件可来自局域网分享: 禁 click/HTML label
      suppressErrorRendering: true, // 错误图由 catch 分支的源码回退取代
      theme: 'base', // 官方自定义打底预设; 站点色板全靠 themeVariables (源自 CSS)
      themeVariables: themeVariables,
    };
  }

  function loadMermaid() {
    if (mermaidLoading !== null) return mermaidLoading;
    mermaidLoading = new Promise(function (resolve, reject) {
      const script = document.createElement('script');
      script.src = '/__/static/js/mermaid.min.js';
      script.onload = resolve;
      script.onerror = function () {
        mermaidLoading = null;
        reject(new Error('mermaid.min.js 加载失败'));
      };
      document.head.appendChild(script);
    });
    return mermaidLoading;
  }

  // mermaid.render 的工作节点 (id 为 'd'+id) 可能残留在 body 下, 清理.
  function removeMermaidStray(id) {
    const stray = document.getElementById('d' + id);
    if (stray && stray.parentNode) stray.parentNode.removeChild(stray);
  }

  // 事务式渲染: 不把容器元素交给 mermaid (v11 会先清空传入元素, 失败即丢源码),
  // 先用保存的源码 render 出 SVG, 成功、票号最新且节点仍在文档中才提交;
  // 任何失败都恢复原始源码 (suppressErrorRendering 已禁掉 mermaid 的错误图).
  function renderOneMermaid(el) {
    const source = mermaidSources.get(el);
    if (typeof source !== 'string') return;
    const ticket = (mermaidTickets.get(el) || 0) + 1;
    mermaidTickets.set(el, ticket);
    const id = 'cb-mermaid-' + mermaidSeq++;
    window.mermaid.render(id, source).then(
      function (out) {
        removeMermaidStray(id);
        if (mermaidTickets.get(el) !== ticket) return; // 已被更新的渲染取代
        if (!el.isConnected) return; // fragment 已被替换: 丢弃结果
        el.innerHTML = out.svg;
        el.classList.add('cb-mermaid-rendered');
        if (typeof out.bindFunctions === 'function') out.bindFunctions(el);
      },
      function () {
        removeMermaidStray(id);
        if (mermaidTickets.get(el) !== ticket) return;
        if (!el.isConnected) return;
        el.textContent = source; // 回退源码显示
        el.classList.remove('cb-mermaid-rendered');
      }
    );
  }

  // 扫描 root 内未渲染的 mermaid 容器并渲染; root 为 document 时覆盖全页.
  function renderMermaidIn(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    const els = Array.from(
      root.querySelectorAll('pre.mermaid:not(.cb-mermaid-rendered)')
    );
    if (els.length === 0) return;
    els.forEach(function (el) {
      if (!mermaidSources.has(el)) {
        mermaidSources.set(el, el.textContent || '');
      }
    });
    loadMermaid().then(
      function () {
        if (!window.mermaid) return;
        window.mermaid.initialize(mermaidConfig(els[0]));
        els.forEach(renderOneMermaid);
      },
      function () {
        /* 库加载失败: 源码保持显示; mermaidLoading 已复位, 下次扫描重试 */
      }
    );
  }

  // 系统主题切换: mermaid 主题色在渲染时烘焙进 SVG (无 CSS 变量可循),
  // 用保存的源码按新主题重渲全部仍在文档中的图.
  function rethemeMermaids() {
    if (!window.mermaid) return; // 从未加载: 下次扫描自会按新主题初始化
    window.mermaid.initialize(mermaidConfig());
    Array.from(document.querySelectorAll('pre.mermaid')).forEach(function (el) {
      el.classList.remove('cb-mermaid-rendered');
      renderOneMermaid(el);
    });
  }


  /* ---------- 动作分发、菜单、键盘与生命周期 ---------- */

  const PANEL_SELECTOR = '#cb-preview';

  function handleAction(event, btn) {
    const action = btn.getAttribute('data-cb-action');
    if (action === 'native' && !isBrowseView()) return;
    if (action === 'close') {
      event.preventDefault();
      closePanel();
      return;
    }
    if (action === 'source') {
      event.preventDefault();
      if (panelTarget !== null) togglePanelSource();
      return;
    }
    const entry = btn.closest(ENTRY_SELECTOR);
    const target = entry
      ? encodedPathOf(entry)
      : btn.closest(PANEL_SELECTOR)
        ? panelTarget
        : null;
    if (target === null) return; // 非 actionable: no-op
    event.preventDefault();
    if (action === 'preview') {
      if (entry && !entry.classList.contains('desk-row')) selectEntry(entry);
      openPreview(target, entry ? entryKindOf(entry) : 'file');
    } else if (action === 'full') {
      location.href = browseActionUrl(target, 'full').href;
    } else if (action === 'new') {
      window.open(browseActionUrl(target, 'full').href, '_blank', 'noopener');
    } else if (action === 'download') {
      location.href = browseActionUrl(target, 'download').href;
    } else if (action === 'native') {
      openNative(target);
    } else if (action === 'desk') {
      const parent = parentEncodedPath(target);
      if (parent === null) return;
      persistView('desk');
      const sameLocation = state.kind === 'directory' && state.path === parent;
      handoff({
        kind: 'directory', path: parent, locate: target,
        opened: target, openedKind: 'reading',
        sameLocation, hash: sameLocation ? location.hash : '', scroll: null,
      }, 'desk');
    } else if (action === 'locate') {
      if (state.kind === 'search') {
        const parent = parentEncodedPath(target);
        if (parent === null) return;
        handoff({
          kind: 'directory', path: parent, locate: target,
          opened: null, openedKind: null, sameLocation: false, hash: '',
        }, state.view === 'grid' ? 'grid' : 'list');
      } else {
        let entryEl = findEntryByIdentity(target);
        if (entryEl && entryEl.hidden) {
          clearFilter();
          entryEl = findEntryByIdentity(target);
        }
        if (entryEl) selectEntry(entryEl);
      }
    }
    const details = btn.closest('details');
    if (details) details.open = false;
  }

  function togglePreview() {
    const target = selectedTarget();
    if (target === null) return;
    const el = panel();
    if (el && !el.hidden && panelTarget === target) {
      closePanel();
      return;
    }
    openPreview(target, selectedEntryKind());
  }

  // 书桌复用目录 JSON 接口.
  function treeUrl(path) {
    const base = path === '' ? '/__/tree' : '/__/tree/' + path;
    return base + '?sort=' + state.rules.sort + '&hidden=' + (state.rules.hidden ? '1' : '0');
  }

  function treePathFromHref(href) {
    if (typeof href !== 'string' || href[0] !== '/') return null;
    const rel = href.slice(1);
    return isValidEncodedPath(rel) ? rel : null;
  }

  // 书桌不持有本机打开能力，切回列表或网格时由完整页重新取得.
  function clearNativeCapability() {
    nativeToken = null;
    const tokenMeta = document.querySelector('meta[name="cb-native-open-token"]');
    if (tokenMeta) tokenMeta.remove();
    $$('[data-cb-action="native"]').forEach(function (el) { el.remove(); });
  }

  function showToast(text) {
    let toast = document.getElementById('cb-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'cb-toast';
      toast.className = 'cb-toast';
      toast.setAttribute('role', 'status');
      document.body.append(toast);
    }
    toast.textContent = text;
    toast.hidden = false;
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(function () { toast.hidden = true; }, 2200);
  }

  function wireDetails(root) {
    $$('details.cb-item-menu, details.cb-more, details.cb-sort, details.cb-finder', root || document)
      .forEach(function (d) {
        if (d.dataset.cbDetailsWired === '1') return;
        d.dataset.cbDetailsWired = '1';
        d.addEventListener('toggle', function () { onDetailsToggle(d); });
      });
  }

  function closeOtherDetails(current) {
    $$('details[open]').forEach(function (d) {
      if (d !== current && d.matches('.cb-more, .cb-sort, .cb-finder, .cb-item-menu')) {
        d.open = false;
      }
    });
  }

  function onDetailsToggle(d) {
    if (!d.open) {
      const panelEl = d.querySelector('.cb-item-menu-panel');
      if (panelEl) {
        panelEl.style.position = '';
        panelEl.style.left = '';
        panelEl.style.top = '';
        panelEl.style.right = '';
      }
      return;
    }
    closeOtherDetails(d);
    if (d.matches('.cb-item-menu')) {
      const panelEl = d.querySelector('.cb-menu-panel');
      if (panelEl && window.innerWidth > 760) {
        panelEl.style.position = 'fixed';
        panelEl.style.right = 'auto';
        panelEl.style.left = '0px';
        panelEl.style.top = '0px';
        const summary = d.querySelector('summary');
        const rect = summary.getBoundingClientRect();
        const w = panelEl.offsetWidth || 234;
        const h = panelEl.offsetHeight || 0;
        let left = Math.min(window.innerWidth - w - 8, Math.max(8, rect.right - w));
        let top = rect.bottom + 6;
        if (h && top + h > window.innerHeight - 8) top = Math.max(8, rect.top - h - 6);
        panelEl.style.left = left + 'px';
        panelEl.style.top = top + 'px';
      }
    } else if (d.matches('.cb-finder')) {
      const input = d.querySelector('input[type=search]');
      if (input && window.innerWidth > 760) input.focus();
    }
  }

  function installPageScrollThumb() {
    const scroller = $('[data-cb-scroll]');
    if (!scroller) return;
    installScrollThumb(scroller, 0);
  }

  function topbarSearchInput() {
    return document.getElementById('cb-search-q');
  }

  function isEditableTarget(target) {
    if (!target || !target.closest) return false;
    return !!target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]');
  }

  function focusSearchShortcut() {
    if (isReadingSurface() && focusReadingSearch()) return true;
    if (state.kind === 'directory' || state.kind === 'search') {
      const filter = document.getElementById('cb-filter-input');
      if (filter && filter.getClientRects().length) {
        filter.focus();
        return true;
      }
      const tools = document.getElementById('cb-tools-q');
      if (tools && tools.getClientRects().length) {
        tools.focus();
        return true;
      }
      const finder = $('details.cb-finder');
      if (finder) {
        finder.open = true;
        const input = topbarSearchInput();
        if (input) {
          input.focus();
          return true;
        }
      }
    }
    return false;
  }

  function onDocumentClick(event) {
    if (event.defaultPrevented) return;
    const target = event.target;
    if (!target || !target.closest) return;
    // 关闭其他已展开菜单 / 点击外部关闭.
    const summary = target.closest('summary');
    if (summary) {
      const owner = summary.parentElement;
      $$('details[open]').forEach(function (d) {
        if (d !== owner && d.matches('.cb-more, .cb-sort, .cb-finder, .cb-item-menu')) d.open = false;
      });
    } else {
      $$('details[open]').forEach(function (d) {
        if (d.matches('.cb-more, .cb-sort, .cb-finder, .cb-item-menu') && !d.contains(target)) d.open = false;
      });
    }
    const openSheet = $('.cb-preview-toolbar.cb-actions-open');
    if (openSheet && !target.closest('.cb-preview-toolbar')) {
      openSheet.classList.remove('cb-actions-open');
      const more = openSheet.querySelector('[data-cb-preview-more]');
      if (more) more.setAttribute('aria-expanded', 'false');
    }
    if (target.closest('[data-cb-preview-more]')) {
      event.preventDefault();
      const toolbar = panelToolbar();
      if (toolbar) {
        const open = toolbar.classList.toggle('cb-actions-open');
        const btn = target.closest('[data-cb-preview-more]');
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      }
      return;
    }
    if (target.closest('[data-cb-preview-back]')) {
      event.preventDefault();
      closePanel();
      return;
    }
    if (target.closest('[data-cb-preview-retry]')) {
      event.preventDefault();
      if (panelPending) {
        const pending = panelPending;
        openPreview(pending.encodedPath, pending.kind, { force: true, source: pending.source });
      }
      return;
    }
    if (target.closest('[data-cb-listing-retry]')) {
      event.preventDefault();
      refreshListingForRules();
      return;
    }
    if (target.closest('[data-cb-clear-filter]')) {
      event.preventDefault();
      clearFilter();
      return;
    }
    const viewBtn = target.closest('[data-cb-view]');
    if (viewBtn) {
      event.preventDefault();
      const next = viewBtn.getAttribute('data-cb-view');
      if (next === state.view) return;
      if (next === 'desk') {
        if (state.kind !== 'directory') return;
        persistView('desk');
        const readingOpened = state.opened && state.openedKind === 'reading' ? state.opened : null;
        const content = panelContent();
        const scroll = readingOpened && content && content.getClientRects().length ? content.scrollTop : null;
        const anchor = readingOpened && disposePanelPaper && typeof disposePanelPaper.captureAnchor === 'function'
          ? disposePanelPaper.captureAnchor() : null;
        handoff({
          kind: 'directory', path: state.path, locate: state.selected,
          opened: readingOpened, openedKind: readingOpened ? 'reading' : null,
          sameLocation: true, hash: location.hash, scroll, anchor,
        }, 'desk');
        return;
      }
      if (next === 'list' || next === 'grid') {
        persistView(next);
        switchToView(next, { user: false });
      }
      return;
    }
    const deskLink = target.closest('.cb-desk-link');
    if (deskLink) {
      event.preventDefault();
      persistView('desk');
      handoff({
        kind: 'directory', path: '', locate: null,
        opened: null, openedKind: null, sameLocation: false, hash: '',
      }, 'desk');
      return;
    }
    const previewToggle = target.closest('[data-cb-preview-toggle]');
    if (previewToggle) {
      event.preventDefault();
      const el = panel();
      if (el && !el.hidden) {
        closePanel();
      } else if (selectedTarget() !== null) {
        togglePreview();
      } else {
        showToast('先选择文件或文件夹');
      }
      return;
    }
    const actionBtn = target.closest('[data-cb-action]');
    if (actionBtn) {
      handleAction(event, actionBtn);
      return;
    }
    const hiddenBtn = target.closest('[data-cb-hidden-toggle]');
    if (hiddenBtn) {
      event.preventDefault();
      const d = hiddenBtn.closest('details');
      if (d) d.open = false;
      if (isBrowseView()) applyRulesChange({ hidden: !state.rules.hidden });
      return;
    }
    const compactBtn = target.closest('[data-cb-compact-toggle]');
    if (compactBtn) {
      event.preventDefault();
      density = density === 'compact' ? 'standard' : 'compact';
      persistDensity(density);
      syncControlState();
      const d = compactBtn.closest('details');
      if (d) d.open = false;
      return;
    }
    const extraBtn = target.closest('[data-cb-extra-cols-toggle]');
    if (extraBtn) {
      event.preventDefault();
      extraCols = !extraCols;
      persistExtraCols(extraCols);
      syncControlState();
      const main = $('main.cb-main');
      if (extraCols && main && main.clientWidth <= 1170) {
        showToast('文件区宽于 1170 px 时显示两列时间');
      }
      const d = extraBtn.closest('details');
      if (d) d.open = false;
      return;
    }
    const sortLink = target.closest('a[data-cb-sort]');
    if (sortLink) {
      event.preventDefault();
      const value = sortLink.getAttribute('data-cb-sort');
      if (isValidSort(value) && isBrowseView()) applyRulesChange({ sort: value });
      const d = sortLink.closest('details');
      if (d) d.open = false;
      return;
    }
    const refresh = target.closest('.cb-refresh');
    if (refresh && isBrowseView()) {
      event.preventDefault();
      refreshListingForRules();
      return;
    }
    const jump = target.closest('[data-cb-jump]');
    if (jump) {
      event.preventDefault();
      jumpTo(jump.getAttribute('data-cb-jump'));
      return;
    }
    const mini = target.closest('.cb-dir-mini a[data-native-path-encoded]');
    if (mini) {
      if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const path = encodedPathOf(mini);
      if (path === null) return;
      const li = mini.closest('li');
      const kind = li && li.getAttribute('data-kind') === 'dir' ? 'dir' : 'file';
      event.preventDefault();
      if (isPdfFile(path, kind === 'dir' ? 'dir' : 'file')) {
        window.open(browseActionUrl(path, 'full').href, '_blank', 'noopener');
        return;
      }
      if (panelContent() && panelContent().contains(mini)) {
        openPreview(path, kind);
      } else {
        location.href = browseActionUrl(path, 'full').href;
      }
      return;
    }
    const readingDesk = target.closest('[data-cb-reading-desk]');
    if (readingDesk) {
      event.preventDefault();
      if (!readingDesk.hidden) readingDirectory(true);
      return;
    }
    const readingParent = target.closest('[data-cb-reading-parent]');
    if (readingParent) {
      if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      readingDirectory(false);
      return;
    }
    const readingCopy = target.closest('[data-cb-reading-copy]');
    if (readingCopy) {
      event.preventDefault();
      if (!readingCopy.hidden) {
        const panelEl = readingCopy.closest('details');
        if (panelEl) panelEl.open = false;
        copyReadingLink();
      }
      return;
    }
    const entry = target.closest(ENTRY_SELECTOR);
    if (entry && !target.closest('a, button, summary, details, input, label, kbd')) {
      selectEntry(entry);
    }
  }

  function onDocumentDblclick(event) {
    if (event.defaultPrevented) return;
    const target = event.target;
    if (!target || !target.closest) return;
    if (target.closest('a, button, summary, details, input, select, textarea, label')) return;
    const entry = target.closest(ENTRY_SELECTOR);
    if (!entry) return;
    const path = encodedPathOf(entry);
    if (path === null) return;
    location.href = browseActionUrl(path, 'full').href;
  }

  function onDocumentInput(event) {
    const target = event.target;
    if (target && target.matches && target.matches('[data-cb-filter]')) {
      filterText = target.value;
      applyFilter();
    }
  }

  function onDocumentSubmit(event) {
    const form = event.target;
    if (form && form.matches && form.matches('form.cb-search')) {
      const sortField = form.querySelector('input[name="sort"]');
      const hiddenField = form.querySelector('input[name="hidden"]');
      if (sortField) sortField.value = state.rules.sort;
      if (hiddenField) hiddenField.value = state.rules.hidden ? '1' : '0';
      $$('details[open]').forEach(function (d) { d.open = false; });
    }
  }

  function onKeydown(event) {
    if (event.defaultPrevented) return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
    const key = event.key;
    const target = event.target;
    if (key === 'Escape') {
      const openSheet = $('.cb-preview-toolbar.cb-actions-open');
      if (openSheet) {
        openSheet.classList.remove('cb-actions-open');
        const more = openSheet.querySelector('[data-cb-preview-more]');
        if (more) {
          more.setAttribute('aria-expanded', 'false');
          more.focus();
        }
        event.preventDefault();
        return;
      }
      const openDetails = $$('details[open]').filter(function (d) {
        return d.matches('.cb-more, .cb-sort, .cb-finder, .cb-item-menu');
      });
      if (openDetails.length) {
        const d = openDetails[openDetails.length - 1];
        const summary = d.querySelector('summary');
        const inside = d.contains(document.activeElement);
        d.open = false;
        if (inside && summary) summary.focus();
        event.preventDefault();
        return;
      }
      if (isEditableTarget(target)) {
        if (target.matches && target.matches('[data-cb-filter]') && target.value) {
          target.value = '';
          filterText = '';
          applyFilter();
        } else {
          target.blur();
          const finder = target.closest ? target.closest('details.cb-finder') : null;
          if (finder) {
            finder.open = false;
            const summary = finder.querySelector('summary');
            if (summary) summary.focus();
          }
        }
        event.preventDefault();
        return;
      }
      const el = panel();
      if (el && !el.hidden) {
        closePanel();
        event.preventDefault();
        return;
      }
      if (state.kind === 'directory' && filterText) {
        clearFilter();
        event.preventDefault();
        return;
      }
      return;
    }
    if (isEditableTarget(target)) return;
    if (target && target.closest &&
        target.closest('details[open].cb-more, details[open].cb-sort, details[open].cb-finder, details[open].cb-item-menu')) {
      return;
    }
    if (key === 'v' && isBrowseView()) {
      event.preventDefault();
      persistView(nextBrowseView(state.view));
      switchToView(nextBrowseView(state.view), { user: false });
      return;
    }
    if (key === 'Enter' && target && target.closest && target.closest('a, button, summary')) return;
    if (key === 'j' || key === 'ArrowDown') {
      if (moveSelection(1)) event.preventDefault();
      return;
    }
    if (key === 'k' || key === 'ArrowUp') {
      if (moveSelection(-1)) event.preventDefault();
      return;
    }
    if (key === 'p') {
      event.preventDefault();
      togglePreview();
      return;
    }
    if (key === 'o') {
      const path = selectedTarget();
      if (path !== null) {
        event.preventDefault();
        window.open(browseActionUrl(path, 'full').href, '_blank', 'noopener');
      }
      return;
    }
    if (key === 'Enter') {
      const path = selectedTarget();
      if (path !== null) {
        event.preventDefault();
        location.href = browseActionUrl(path, 'full').href;
      }
      return;
    }
    if (key === 'Backspace') {
      const parent = $('a[data-cb-parent][href]') || $('[data-cb-parent][href]');
      if (parent) {
        event.preventDefault();
        location.href = parent.getAttribute('href');
      }
      return;
    }
    if (key === '/') {
      if (focusSearchShortcut()) event.preventDefault();
    }
  }

  /* ---------- 历史/生命周期 ---------- */

  function snapshotMatchesState(snapshot) {
    if (snapshot.surface !== state.kind || snapshot.view !== state.view) return false;
    if (snapshot.surface === 'search') return (snapshot.q || '') === (state.q || '');
    return canonicalTransportKey(snapshot.path) === canonicalTransportKey(state.path);
  }

  function restorePage() {
    if (!initialized) return;
    const snapshot = readSnapshot();
    if (snapshot) {
      if (snapshot.openInDesk || !snapshotMatchesState(snapshot) ||
          snapshot.sort !== state.rules.sort || snapshot.hidden !== Number(state.rules.hidden) ||
          snapshot.opened !== state.opened || snapshot.openedKind !== state.openedKind) {
        initialized = false;
        location.reload();
        return;
      }
      const changed = snapshot.selected !== state.selected;
      applySnapshot(snapshot);
      if (snapshot.legacy) replaceCurrentEntry();
      if (isBrowseView()) {
        if (changed) {
          if (snapshot.selected !== null) selectByIdentity(snapshot.selected, { silent: true });
          else clearEntrySelection({ silent: true });
        }
        refreshEntryStates();
      }
      return;
    }
    const same = isSearchLocation()
      ? state.kind === 'search' && (urlParams().get('q') || '') === state.q
      : locationEncodedPath() === state.path;
    if (!same) {
      initialized = false;
      location.reload();
    }
  }

  function onPageHide() {
    if (!initialized || !isReadingSurface()) return;
    replaceCurrentEntry();
  }

  function installTopbarBounds(topbar) {
    const update = function () {
      document.body.style.setProperty(
        '--cb-topbar-bottom',
        topbar.offsetTop + topbar.offsetHeight + 'px'
      );
    };
    new ResizeObserver(update).observe(topbar);
    update();
  }

  function installListeners() {
    document.addEventListener('click', onDocumentClick);
    document.addEventListener('dblclick', onDocumentDblclick);
    document.addEventListener('input', onDocumentInput);
    document.addEventListener('submit', onDocumentSubmit);
    document.addEventListener('keydown', onKeydown);
    window.addEventListener('popstate', restorePage);
    window.addEventListener('pageshow', function (e) { if (e.persisted) restorePage(); });
    window.addEventListener('pagehide', onPageHide);
    if (window.matchMedia) {
      window.matchMedia('(prefers-color-scheme: dark)')
        .addEventListener('change', rethemeMermaids);
    }
    installTocSpyMql();
    const topbar = $('header.cb-topbar');
    if (topbar) installTopbarBounds(topbar);
  }

  function init() {
    if (initialized) return;
    const tokenMeta = document.querySelector('meta[name="cb-native-open-token"]');
    nativeToken = tokenMeta ? tokenMeta.getAttribute('content') : null;
    // 内容特性 (TOC/公式图表) 与浏览增强独立: 无显式页面语义时只保留内容特性.
    initFullPageTocSpy();
    renderMermaidIn(document);
    renderJsonIn(document);
    const surface = bodySurface();
    if (surface === null) {
      initialized = true;
      installListeners();
      return;
    }
    const pagePath = encodedPathOf(document.body);
    if (pagePath === null) {
      initialized = true;
      installListeners();
      return;
    }
    if (surface === 'reading') installReadingNav();
    const snapshot = readSnapshot();
    const useSnapshot = snapshot?.surface === surface;
    let initialScroll = null;
    let initialAnchor = null;
    if (useSnapshot) {
      applySnapshot(snapshot);
      initialScroll = typeof snapshot.scroll === 'number' && Number.isFinite(snapshot.scroll)
        ? snapshot.scroll : null;
      initialAnchor = isValidPaperAnchor(snapshot.anchor) ? snapshot.anchor : null;
      if (snapshot.openInDesk) {
        readingDirectory(true, snapshot);
        return;
      }
      if (snapshot.surface === 'reading' && initialAnchor === null) restoreReadingScroll(snapshot.scroll);
    } else {
      const explicit = explicitUrlRules();
      state.kind = surface;
      state.path = pagePath;
      state.q = surface === 'search' ? urlParams().get('q') || '' : null;
      state.rules.sort = explicit.sort !== null ? explicit.sort : loadSortPref();
      state.rules.hidden = explicit.hidden !== null ? explicit.hidden : loadHiddenPref();
      state.view = surface === 'reading' ? null : loadViewPref();
      if (surface === 'search' && state.view === 'desk') state.view = 'list';
      state.opened = null;
      state.openedKind = null;
      state.selected = null;
    }
    density = loadDensityPref();
    extraCols = loadExtraColsPref();
    filterText = '';
    const bodySort = document.body.dataset.cbSort;
    const bodyHidden = document.body.dataset.cbHidden;
    const rulesMismatch =
      (isValidSort(bodySort) && bodySort !== state.rules.sort) ||
      (isValidHidden(bodyHidden) && (bodyHidden === '1') !== state.rules.hidden);
    if (rulesMismatch && (state.view === 'list' || state.view === 'grid')) {
      initialized = true;
      replaceCurrentEntry(currentEntryUrlWithRules());
      location.reload();
      return;
    }
    if (surface === 'reading') {
      if (!useSnapshot || rulesMismatch) replaceCurrentEntry();
    } else {
      const params = urlParams();
      const canonical =
        params.get('sort') === state.rules.sort &&
        params.get('hidden') === (state.rules.hidden ? '1' : '0') &&
        (surface !== 'search' || params.get('q') === (state.q || ''));
      if (!canonical || !useSnapshot || snapshot.legacy || rulesMismatch) {
        replaceCurrentEntry(currentEntryUrlWithRules());
      }
    }
    if (state.view === 'desk' && surface === 'directory') {
      initialized = true;
      clearNativeCapability();
      installDesk({
        state, readPref, writePref, persistHidden, persistSort, treeUrl, treePathFromHref,
        isValidEncodedPath, parentEncodedPath, actionUrl, browseActionUrl, contextUrl,
        replaceCurrentEntry, pushEntry, readSnapshot, applySnapshot, initialScroll, initialAnchor,
        handoff, persistView, readFragmentResponse, wrapperSurface, wrapperIsPlaceholder,
        isHtmlFile, isPdfFile, renderMermaidIn, renderJsonIn, installTocSpy,
        enhancePaper, canStartDeskResize, ownsDeskResize,
        refreshEntryStates, findEntryByIdentity, selectEntry, selectByIdentity, selectedTarget,
        selectedEntryKind, moveSelection, clearEntrySelection, syncPreviewToggleButton,
        showToast, focusSearchShortcut, isEditableTarget,
      });
      return;
    }
    if (surface === 'reading' && state.view === null) {
      fullPagePaper = enhancePaper(
        document.body, pagePath, window,
        useSnapshot ? initialScroll : undefined,
        undefined, null,
        useSnapshot ? initialAnchor : null
      ) || null;
      if (fullPagePaper) {
        fullPageSpyDisposer?.();
        initFullPageTocSpy();
      }
    }
    if (isBrowseView()) {
      prepareMain();
      syncControlState();
      applyViewContainers();
      applyFilter();
      if (state.selected !== null) selectByIdentity(state.selected, { silent: true, noScroll: true });
      refreshEntryStates();
      refreshFootStatus();
      wireDetails(document);
      installPageScrollThumb();
      ensurePreviewThumb();
      restoreOpenedPanel(initialScroll, initialAnchor);
    } else {
      syncControlState();
    }
    initialized = true;
    installListeners();
    installDeskLink();
  }

  function installDeskLink() {
    const group = document.querySelector('.cb-topbar .cb-view-group');
    if (state.kind !== 'search' || !isBrowseView() || !group) return;
    if (group.querySelector('.cb-desk-link')) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'cb-view-btn cb-desk-link';
    button.setAttribute('aria-label', '书桌视图');
    button.setAttribute('data-cb-tip', '书桌视图');
    button.innerHTML = '<svg class="cb-ui-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2M10 4v16M6 8h1m-1 4h1"/></svg>';
    const label = document.createElement('span');
    label.className = 'cb-view-label';
    label.textContent = '书桌';
    button.append(label);
    group.append(button);
  }

  function enhancePaper(root, path, scroller, scroll, hash, barSlot, anchor) {
    if (!/\.(md|org)$/i.test(path)) return;
    const doc = root.querySelector('.cb-doc');
    if (!doc || doc.classList.contains('cb-paper')) return;
    installDocLayout(doc);
    return installPaper({
      doc, path, scroller, scroll, hash, readPref, writePref, actionUrl,
      barSlot: barSlot || null,
      anchor: isValidPaperAnchor(anchor) ? anchor : null,
      syncSnapshot: updateReadingSnapshotPosition,
    });
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', init);
    } else {
      init();
    }
  }

  /* ---------- 测试钩子 (仅 CommonJS 环境; 浏览器无 module, 不产生全局) ---------- */
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      isValidEncodedPath: isValidEncodedPath,
      actionUrl: actionUrl,
      nativeOpenParams: nativeOpenParams,
      escapeAction: escapeAction,
      panelTargetForSelection: panelTargetForSelection,
      createGenerationGuard: createGenerationGuard,
      canonicalTransportKey: canonicalTransportKey,
      canStartDeskResize: canStartDeskResize,
      ownsDeskResize: ownsDeskResize,
      isPdfFile: isPdfFile,
      isHtmlFile: isHtmlFile,
      isValidSort: isValidSort,
      isValidHidden: isValidHidden,
      nextBrowseView: nextBrowseView,
      parentEncodedPath: parentEncodedPath,
      isHiddenName: isHiddenName,
      isHiddenEncodedPath: isHiddenEncodedPath,
      nearestVisibleIndex: nearestVisibleIndex,
      isValidSnapshot: isValidSnapshot,
    };
  }
})();
