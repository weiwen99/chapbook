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
 *   不是第四种浏览视图. 显示偏好 (cb-browse-view / cb-sort / cb-hidden) 只在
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

  function persistView(view) {
    writePref(PREF_VIEW, view);
  }
  function persistSort(sort) {
    writePref(PREF_SORT, sort);
  }
  function persistHidden(hidden) {
    writePref(PREF_HIDDEN, hidden ? '1' : '0');
  }

  /* ---------- 浏览状态 ---------- */

  // kind: 内容区语义 (directory|search|reading); view: 活跃浏览视图或 null;
  // path: 内容区目标的编码 identity ('' 为服务根; search 恒为 '');
  // q: 搜索查询 (仅 search); opened/openedKind: 预览区打开条目; selected: 选中条目.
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

  // 列表请求仅允许当前规则版本提交。
  let optionsVersion = 0;
  let initialized = false;
  // 本次文档加载是否消费了有效 managed 快照 (冷访问才回落共享偏好).

  function isBrowseView() {
    return state.view === 'list' || state.view === 'grid';
  }

  // 服务器页面语义 (body data-cb-surface); 缺失时不激活浏览增强 (fail-closed).
  function bodySurface() {
    const body = document.body;
    const explicit = body && body.dataset ? body.dataset.cbSurface : null;
    if (explicit === 'directory' || explicit === 'search' || explicit === 'reading') {
      return explicit;
    }
    return null;
  }

  // 当前 URL 的路径 identity (canonical 编码, 无前导斜杠; 非法 → null).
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

  // 显式 URL 规则: 缺失/非法返回 null (非法值服务端已 404, 不会到达这里).
  function explicitUrlRules() {
    const params = urlParams();
    const sort = params.get('sort');
    const hidden = params.get('hidden');
    return {
      sort: isValidSort(sort) ? sort : null,
      hidden: isValidHidden(hidden) ? hidden === '1' : null,
    };
  }

  // 浏览上下文 URL: 只带 q (search) 与 sort/hidden, 绝不携带 layout/fragment/
  // download/view 等传输模式; hash 由调用方决定 (同文档延续, 新文档丢弃).
  // sort/hidden 手工拼装: 保持服务端 `Column:Order` 字面冒号形式 (URLSearchParams
  // 会把 ':' 编码为 %3A); q 经 form 语义编码 (与搜索表单提交一致).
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

  // UI 导航沿用有效条目规则; transport identity 始终由纯 actionUrl 构造.
  function browseActionUrl(encodedPath, mode) {
    const url = actionUrl(encodedPath, mode);
    if (url && mode !== 'download') {
      url.search += (url.search ? '&' : '') +
        'sort=' + state.rules.sort + '&hidden=' + (state.rules.hidden ? '1' : '0');
    }
    return url;
  }

  // 当前 URL 就地更新为有效规则 (保留其他参数与 hash); 用于同位置控件变化.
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

  // 独立阅读位置 (px): 只有阅读表面 (阅读目标且无浏览视图) 记录窗口滚动 —
  function readingScrollY() {
    if (state.kind !== 'reading' || state.view !== null) return null;
    const y = window.scrollY;
    return Number.isFinite(y) && y > 0 ? Math.round(y) : 0;
  }

  // 恢复窗口滚动位置: 立即应用一次, 文档未完全加载时在 load 后再应用一次
  // (图片/字体撑高文档后 scrollTo 不被截断到旧高度). 显式 instant: 文档页 CSS
  // 的 scroll-behavior: smooth 不得把恢复变成动画 (恢复必须是确定落点).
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
      sort: state.rules.sort,
      hidden: state.rules.hidden ? 1 : 0,
      opened: state.opened,
      openedKind: state.openedKind,
      selected: state.selected,
    };
  }

  // 同位置控件变化: 只更新当前历史项 (URL 与快照), 不新增历史, 不写偏好.
  function replaceCurrentEntry(url) {
    history.replaceState({ cb: snapshotNow() }, '', url ? url.href : location.href);
  }

  // 真实路径/搜索导航: 新增一个携带快照的目标项.
  function pushEntry(url) {
    history.pushState({ cb: snapshotNow() }, '', url.href);
  }

  // 所有入口（包括书桌自己的 popstate/pageshow）在应用历史前先验地址。
  // 旧阅读项必须借完整文件页确认身份，再交接给父目录，不能请求文件的目录 JSON。
  function readSnapshot() {
    const raw = history.state?.cb;
    if (!isValidSnapshot(raw) || !snapshotMatchesLocation(raw)) return null;
    // v1 只传递浏览字段。丢弃额外字段，不把它们带到交接或未来的恢复中。
    const { v, surface, view, path, q, hash, scroll, sort, hidden, opened, openedKind, selected } = raw;
    const value = { v, surface, view, path, q, hash, scroll, sort, hidden, opened, openedKind, selected };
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

  // 快照只有在与当前 URL 上下文一致时才可消费 (reload/popstate/BFCache).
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

  // 升级旧项或原地切换布局用 replace；用户主动进入另一页用 push。
  function handoff(target, view) {
    state.view = view;
    state.kind = target.kind;
    state.path = target.path;
    state.q = target.kind === 'search' ? state.q : null;
    state.opened = target.opened;
    state.openedKind = target.openedKind || null;
    state.selected = target.locate;
    const sameLocation = target.sameLocation === true;
    const url = contextUrl(
      target.kind,
      target.path,
      target.kind === 'search' ? state.q : null,
      target.hash ?? (sameLocation ? location.hash : '')
    );
    const cb = snapshotNow();
    if (view === 'desk' && state.opened) cb.scroll = target.scroll ?? null;
    if (sameLocation) history.replaceState({ cb }, '', url.href);
    else history.pushState({ cb }, '', url.href);
    location.reload();
  }

  /* ---------- 工具区控件 (视图 / 隐藏 / 排序) ---------- */

  function viewButtons() {
    return $$('[data-cb-view]');
  }

  function hiddenToggle() {
    return $('[data-cb-hidden-toggle]');
  }

  function sortControl() {
    return $('.cb-sort');
  }

  // 排序入口 = 顶部 12 个菜单链接 + 表头快捷入口: 只认可交互 anchor (body 与
  // fragment wrapper 用同名 data-cb-sort 携带元数据, 绝不能被当成控件).
  function sortLinks() {
    return $$('a[data-cb-sort]');
  }

  // 搜索表单 = 共享工具区 + 独立阅读导航的桌面/移动副本 (同一 action, 各自
  // 独立 id): 显示规则字段逐份同步, 任一可见表单提交都携带当前规则.
  function searchForms() {
    return $$('form.cb-search');
  }

  // 客户端就绪后启用浏览控件，同步有效规则。
  function syncControlState() {
    viewButtons().forEach(function (btn) {
      btn.removeAttribute('aria-disabled');
      btn.setAttribute('data-cb-tip', btn.getAttribute('aria-label'));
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
    }, open ? 'desk' : loadViewPref());
  }

  function installReadingNav() {
    const nav = readingNav();
    if (!nav) return;
    enableReadingActions();
    installReadingSearch();
    installReadingNavHeight(nav);
  }

  /* ---------- 列表/网格条目与选中 ---------- */

  const ENTRY_SELECTOR = '[data-browser-entry]';
  const ACTION_SELECTOR = '[data-cb-action]';
  const PANEL_SELECTOR = '#cb-preview';
  // 需要 panel target 才能启用的工具栏按钮 (close 永远可用)
  const TARGET_ACTIONS = { full: true, new: true, download: true, native: true };

  let selectedIndex = -1; // 内存光标: 当前视图内选中行下标 (identity 镜像进 state)

  function entryHost() {
    return state.view === 'grid' ? $('#cb-view-grid') : $('#cb-view-list');
  }

  function visibleEntries() {
    const host = entryHost();
    return host ? $$(ENTRY_SELECTOR, host) : [];
  }

  // 行/面板唯一 action target: 属性缺失或非法 → null (禁用全部 action)。
  function encodedPathOf(el) {
    if (!el || !el.dataset) return null;
    const value = el.dataset.nativePathEncoded;
    if (value === undefined || !isValidEncodedPath(value)) return null;
    return value;
  }

  function entryKindOf(el) {
    return el && el.dataset ? el.dataset.kind || null : null;
  }

  function findEntryByIdentity(identity) {
    if (identity === null) return null;
    const found = visibleEntries().find(function (el) {
      return encodedPathOf(el) === identity;
    });
    return found || null;
  }

  function removeEntrySelection() {
    visibleEntries().forEach(function (el) {
      el.classList.remove('cb-selected');
    });
  }

  // 该行在新 hidden 规则下是否仍可见: 无 identity 的显示行不可判定 → 视为可见
  // (非 UTF-8 display-only 行由服务端过滤规则决定).
  function entryHiddenByRules(el) {
    const identity = encodedPathOf(el);
    if (identity === null || identity === '') return false;
    return isHiddenEncodedPath(identity);
  }

  // Q17 隐藏焦点回退候选: 从当前光标起最近可见条目 (优先向后); 无选中 → null.
  function fallbackSelectionForHide() {
    if (selectedIndex < 0) return null;
    const entries = visibleEntries();
    const visible = entries.map(function (el) {
      return !entryHiddenByRules(el);
    });
    const idx = nearestVisibleIndex(visible, selectedIndex);
    return idx < 0 ? null : encodedPathOf(entries[idx]);
  }

  function clearEntrySelection(opts) {
    removeEntrySelection();
    selectedIndex = -1;
    state.selected = null;
    if (!(opts && opts.silent)) replaceCurrentEntry();
  }

  function selectIndex(index, opts) {
    const entries = visibleEntries();
    if (entries.length === 0) {
      clearEntrySelection(opts);
      return;
    }
    const clamped = Math.max(0, Math.min(index, entries.length - 1));
    removeEntrySelection();
    selectedIndex = clamped;
    const entry = entries[clamped];
    entry.classList.add('cb-selected');
    entry.scrollIntoView({ block: 'nearest' });
    state.selected = encodedPathOf(entry);
    // 选中非 actionable 行立即清空 panel target (绝不复用 stale target);
    // 打开条目的 identity 不受选中影响.
    panelTarget = panelTargetForSelection(state.selected, panelTarget);
    if (panelTarget === null) setActionsEnabled(false);
    if (!(opts && opts.silent)) replaceCurrentEntry();
  }

  function selectEntry(entry) {
    const idx = visibleEntries().indexOf(entry);
    if (idx >= 0) selectIndex(idx);
  }

  // 按编码 identity 恢复选中 (视图切换/内容重取后; 不猜 index).
  function selectByIdentity(identity, opts) {
    if (identity === null || identity === undefined) {
      clearEntrySelection(opts);
      return;
    }
    const idx = visibleEntries().findIndex(function (el) {
      return encodedPathOf(el) === identity;
    });
    if (idx >= 0) {
      selectIndex(idx, opts);
    } else {
      clearEntrySelection(opts);
    }
  }

  // 有界移动: 到边界停, 不循环。
  function moveSelection(delta) {
    const entries = visibleEntries();
    if (entries.length === 0) return;
    const base = selectedIndex < 0 ? (delta > 0 ? -1 : 0) : selectedIndex;
    selectIndex(base + delta);
  }

  function selectedTarget() {
    const entries = visibleEntries();
    if (selectedIndex < 0 || selectedIndex >= entries.length) return null;
    return encodedPathOf(entries[selectedIndex]);
  }

  // 选中条目的 data-kind (dir|file): PDF 判定需要 kind + 后缀双条件 —
  // 目录名 `folder.pdf` 必须按目录处理.
  function selectedEntryKind() {
    const entries = visibleEntries();
    if (selectedIndex < 0 || selectedIndex >= entries.length) return null;
    return entryKindOf(entries[selectedIndex]);
  }

  // 视图 DOM: list/grid 容器互斥显示 (阅读页无容器); 书桌独立安装.
  function applyViewContainers() {
    const list = $('#cb-view-list');
    const grid = $('#cb-view-grid');
    if (state.view === 'list') {
      if (list) list.hidden = false;
      if (grid) grid.hidden = true;
    } else if (state.view === 'grid') {
      if (list) list.hidden = true;
      if (grid) grid.hidden = false;
    }
  }

  // 重取/视图切换后重标选中行 (identity 驱动, 不用 selectedIndex 反推).
  function applyEntrySelection(opts) {
    if (state.selected === null) {
      clearEntrySelection(opts);
      return;
    }
    selectByIdentity(state.selected, opts);
  }

  /* ---------- 视图/规则状态转移 ---------- */

  function switchToView(next, opts) {
    if ((next !== 'list' && next !== 'grid') || next === state.view) return;
    if (opts && opts.user) persistView(next);
    state.view = next;
    syncControlState();
    applyViewContainers();
    applyEntrySelection();
    replaceCurrentEntry();
  }

  // 隐藏/排序控件变化: 立即提交新规则、当前历史项与用户改动的偏好字段.
  function applyRulesChange(next) {
    const change = {};
    if (next.sort !== undefined && next.sort !== null && next.sort !== state.rules.sort) {
      change.sort = next.sort;
    }
    if (next.hidden !== undefined && next.hidden !== null && next.hidden !== state.rules.hidden) {
      change.hidden = next.hidden;
    }
    if (change.sort === undefined && change.hidden === undefined) return;
    if (change.hidden === false) {
      // Q17 焦点回退: 只重标选中/焦点, 不打开回退项, 不改变 pathname/q/hash.
      state.selected = selectedIndex < 0 ? null : fallbackSelectionForHide();
    }
    if (change.sort !== undefined) {
      state.rules.sort = change.sort;
      persistSort(change.sort);
    }
    if (change.hidden !== undefined) {
      state.rules.hidden = change.hidden;
      persistHidden(change.hidden);
    }
    optionsVersion += 1;
    syncControlState();
    replaceCurrentEntry(currentEntryUrlWithRules());
    // 只安装服务器生成的条目区, 保留已打开文档的 live DOM 与本机打开能力.
    refreshListingForRules();
    if (state.opened !== null && state.openedKind === 'directory') {
      openPreview(state.opened, 'dir', { silent: true });
    }
  }

  let listingAbort = null;

  function cancelListingRefresh() {
    if (listingAbort) listingAbort.abort();
    listingAbort = null;
    const status = $('[data-cb-listing-status]');
    if (status) status.remove();
    const main = $('main.cb-main');
    if (main) {
      main.hidden = false;
      main.removeAttribute('aria-busy');
    }
  }

  // 完整可信页只取 main/面包屑, 不安装 head、token、工具区或预览面板.
  // 显示规则变化不重建文档正文; 新旧版本的成功/失败采用同一提交守卫.
  function refreshListingForRules() {
    cancelListingRefresh();
    const main = $('main.cb-main');
    if (!main) return;
    const version = optionsVersion;
    const kind = state.kind;
    const path = state.path;
    const query = state.q;
    const sort = state.rules.sort;
    const hidden = state.rules.hidden ? '1' : '0';
    const focusInMain = main.contains(document.activeElement);
    const current = function () {
      return (
        version === optionsVersion &&
        (state.view === 'list' || state.view === 'grid') &&
        kind === state.kind && path === state.path && query === state.q
      );
    };
    const status = document.createElement('p');
    status.setAttribute('data-cb-listing-status', '');
    status.setAttribute('role', 'status');
    status.textContent = '正在更新条目…';
    main.before(status);
    main.hidden = true;
    main.setAttribute('aria-busy', 'true');
    const ac = new AbortController();
    listingAbort = ac;
    fetch(contextUrl(kind, path, query, location.hash), {
      headers: { Accept: 'text/html' },
      signal: ac.signal,
    })
      .then(function (res) {
        if (!current()) return null;
        if (!res.ok) throw new Error('HTTP ' + res.status);
        if (
          !(res.headers.get('Content-Type') || '').toLowerCase().startsWith('text/html') ||
          res.headers.get('X-Frame-Options') !== 'DENY'
        ) throw new Error('无效的条目响应');
        return res.text();
      })
      .then(function (html) {
        if (html === null || !current()) return;
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const data = doc.body.dataset;
        const nextMain = doc.querySelector('main.cb-main');
        if (
          !nextMain || data.cbSurface !== kind || data.nativePathEncoded !== path ||
          data.cbSort !== sort || data.cbHidden !== hidden ||
          (kind === 'search' && data.cbQuery !== query)
        ) throw new Error('条目响应与当前上下文不一致');
        main.replaceWith(nextMain);
        const breadcrumb = $('.cb-breadcrumb');
        const nextBreadcrumb = doc.querySelector('.cb-breadcrumb');
        if (breadcrumb && nextBreadcrumb) breadcrumb.replaceWith(nextBreadcrumb);
        document.body.dataset.cbSort = sort;
        document.body.dataset.cbHidden = hidden;
        status.remove();
        listingAbort = null;
        applyViewContainers();
        applyEntrySelection({ silent: true });
        if (focusInMain) {
          const selected = findEntryByIdentity(state.selected);
          nextMain.tabIndex = -1;
          (selected || nextMain).focus();
        }
        replaceCurrentEntry();
      })
      .catch(function (err) {
        if (!current() || (err && err.name === 'AbortError')) return;
        const error = document.createElement('p');
        error.setAttribute('role', 'alert');
        error.textContent = '无法更新条目：' + (err && err.message ? err.message : String(err));
        main.replaceChildren(error);
        main.hidden = false;
        main.removeAttribute('aria-busy');
        status.remove();
        listingAbort = null;
      });
  }

  /* ---------- 预览面板 (list/grid) ---------- */

  let disposePanelPaper;
  let panelTarget = null; // 合法 encodedPath 或 null (fail-closed)
  let panelSource = false; // 当前面板显示 HTML 源码 (false = 原生页面)
  let panelCommittedKey = null; // 最近成功安装的内容键 (含上下文与规则)
  const previewGuard = createGenerationGuard();

  function panel() {
    return $(PANEL_SELECTOR);
  }

  function panelContent() {
    return $('#cb-preview-content');
  }

  function panelTitle() {
    return $('#cb-preview-title');
  }

  // 内容键: 目录/搜索内容依赖上下文、查询与显示规则; 文档正文与规则无关
  // (绝不因排序/隐藏重转换已打开文档).
  function contentKey(kind, encodedPath, query) {
    const parts = [kind, encodedPath, query || ''];
    if (kind === 'directory' || kind === 'search') {
      parts.push(state.rules.sort);
      parts.push(state.rules.hidden ? '1' : '0');
    }
    return parts.join('|');
  }

  function setActionsEnabled(enabled) {
    $$(PANEL_SELECTOR + ' ' + ACTION_SELECTOR).forEach(function (btn) {
      if (TARGET_ACTIONS[btn.getAttribute('data-cb-action')]) {
        btn.disabled = !enabled;
      }
    });
  }

  // 下载按钮单独禁用: 目录 target 的 download 被服务端忽略 (返回目录页),
  // 其余 target 相关 action (full/new/native) 对目录仍有效.
  function setDownloadEnabled(enabled) {
    const btn = $(PANEL_SELECTOR + ' [data-cb-action="download"]');
    if (btn) btn.disabled = !enabled;
  }

  function clearPanelTarget() {
    panelTarget = null;
    setActionsEnabled(false);
    updatePanelSourceToggle();
  }

  function installPanelTarget(encodedPath) {
    if (!isValidEncodedPath(encodedPath) || encodedPath === '') {
      clearPanelTarget();
      return;
    }
    panelTarget = encodedPath;
    setActionsEnabled(true);
    updatePanelSourceToggle();
  }

  // 源码切换按钮: 只对 HTML 文件目标显示; 目录名 *.html 由 openedKind 排除.
  // 按钮默认由服务端 hidden, 无 JS 时永不出现.
  function updatePanelSourceToggle() {
    const btn = $(PANEL_SELECTOR + ' [data-cb-action="source"]');
    if (!btn) return;
    const visible =
      panelTarget !== null &&
      state.openedKind !== 'directory' &&
      isHtmlFile(panelTarget, 'file');
    btn.hidden = !visible;
    if (!visible) return;
    btn.textContent = panelSource ? '页面' : '源码';
    btn.title = panelSource ? '查看页面' : '查看源码';
    btn.setAttribute('aria-pressed', panelSource ? 'true' : 'false');
  }

  // 切换 HTML 页面/源码: 同一 target、同一 reading surface, 只换 fragment 内容.
  // 强制重取 (内容键含 source), 不新增历史项; 关闭面板/换文件回到页面.
  function togglePanelSource() {
    if (panelTarget === null || state.openedKind === 'directory') return;
    if (!isHtmlFile(panelTarget, 'file')) return;
    openPreview(panelTarget, 'file', { force: true, source: !panelSource });
  }

  // 预览标题纯文本 (错误/清空): textContent, 绝不注入 HTML.
  function setPanelTitleText(text) {
    const el = panelTitle();
    if (!el) return;
    const bdi = el.querySelector('bdi');
    if (bdi) {
      bdi.textContent = text;
    } else {
      el.textContent = text;
    }
  }

  // 预览标题 markup (fragment 携带的逐段 bdi 安全 label): 移动节点而非
  // 字符串注入; 来源是服务端 maud 生成且经显示 codec 转义的 markup.
  function installPanelTitleMarkup(titleEl) {
    const el = panelTitle();
    if (!el) return;
    el.replaceChildren();
    if (titleEl) {
      el.append(...titleEl.childNodes);
    }
  }

  function openPanel() {
    const el = panel();
    if (!el) return;
    el.hidden = false;
    document.body.classList.add('cb-panel-open');
  }

  function closePanel() {
    disposePanelPaper?.();
    disposePanelPaper = null;
    previewGuard.invalidate(); // 迟到的预览响应/错误不得安装状态
    const el = panel();
    if (el) el.hidden = true;
    document.body.classList.remove('cb-panel-open');
    panelSource = false;
    clearPanelTarget();
    panelCommittedKey = null;
    setPanelTitleText('');
    const host = panelContent();
    if (host) {
      host.textContent = '';
      host.removeAttribute('data-cb-content-state');
    }
    if (state.opened !== null || state.openedKind !== null) {
      state.opened = null;
      state.openedKind = null;
      replaceCurrentEntry();
    }
  }

  function showPanelError(message) {
    const host = panelContent();
    if (!host) return;
    const priorError = host.querySelector('[data-cb-preview-error]');
    if (priorError) priorError.remove();
    const error = document.createElement('p');
    error.setAttribute('data-cb-preview-error', '');
    error.setAttribute('role', 'alert');
    error.textContent = message;
    host.append(error);
    // 导航失败不破坏先前安装的正文与 identity; 没有旧目标时仍禁用 actions.
    if (state.opened !== null && isValidEncodedPath(state.opened)) {
      installPanelTarget(state.opened);
      setDownloadEnabled(state.openedKind !== 'directory');
    }
  }

  function flashNativeFeedback(text) {
    const el = $('.cb-native-feedback');
    if (!el) return;
    el.textContent = text;
    clearTimeout(flashNativeFeedback._timer);
    flashNativeFeedback._timer = setTimeout(function () {
      el.textContent = '';
    }, 1600);
  }

  // fragment wrapper 恒为响应的根元素; 面板/内容区 identity 只从根 wrapper 自身
  // 的 data 读取, 绝不从后代元素 (迷你列表条目等) 反推.
  function findFragmentWrapper(host) {
    return host.firstElementChild;
  }

  function wrapperSurface(wrapper) {
    const value = wrapper && wrapper.dataset ? wrapper.dataset.cbSurface : null;
    if (value === 'directory' || value === 'search' || value === 'reading') return value;
    return null;
  }

  // 非成功内容 (占位/忙/错误 body) 绝不是可跳过重取的成功安装: 标记可能落在
  // wrapper 自身 (fragment 错误根) 或 wrapper 内的 no_preview 根 (文件包装).
  function wrapperIsPlaceholder(wrapper) {
    if (!wrapper || !wrapper.matches) return false;
    return (
      wrapper.matches('[data-cb-content-state="placeholder"]') ||
      wrapper.querySelector('[data-cb-content-state="placeholder"]') !== null
    );
  }

  // 安装 side metadata: 内容状态镜像到宿主 (成功内容移除 placeholder 标记).
  function mirrorContentState(host, wrapper) {
    if (!host) return;
    if (wrapperIsPlaceholder(wrapper)) {
      host.setAttribute('data-cb-content-state', 'placeholder');
    } else {
      host.removeAttribute('data-cb-content-state');
    }
  }

  // 预览: 先清空旧 target/actions 再 fetch; 要求 ok + text/html 才 innerHTML,
  // 错误用 textContent; target 只从返回 wrapper 的合法 encoded data 安装。
  // generation 守卫: 新请求/面板关闭使在途请求过期, 旧响应/错误不得安装状态。
  function openPreview(encodedPath, kind, opts) {
    if (!isValidEncodedPath(encodedPath) || encodedPath === '') return; // fail-closed
    const silent = !!(opts && opts.silent);
    const source = !!(opts && opts.source);
    // panelSource 只在成功安装后更新: 请求失败时旧内容的页面/源码标签保持真实.
    // PDF: 面板承载不了原生查看器 — 用户操作时新 tab 打开并返回; 恢复不触发.
    if (isPdfFile(encodedPath, kind)) {
      if (!silent) {
        window.open(browseActionUrl(encodedPath, 'full').href, '_blank', 'noopener');
      }
      return;
    }
    // 预览内容键: 目录预览随显示规则失效, 文档正文与规则无关 (绝不重转换).
    const requestedKind = kind === 'file' ? 'reading' : 'directory';
    // 源码与页面是同一 reading identity 的两个内容键 (不互相复用缓存).
    const key =
      contentKey(requestedKind, encodedPath, null) + (source ? '|source' : '');
    const sort = state.rules.sort;
    const hidden = state.rules.hidden ? '1' : '0';
    const gen = previewGuard.begin(); // 新请求作废所有在途请求
    clearPanelTarget();
    openPanel();
    const priorError = panelContent() && panelContent().querySelector('[data-cb-preview-error]');
    if (priorError) priorError.remove();
    if (panelCommittedKey === key && !(opts && opts.force)) {
      // 内容未变 (同 identity 同规则): 不重取, 仅恢复 target/打开条目.
      installPanelTarget(encodedPath);
      state.opened = encodedPath;
      state.openedKind = requestedKind;
      panelSource = source;
      updatePanelSourceToggle();
      replaceCurrentEntry();
      return;
    }
    const url = browseActionUrl(encodedPath, 'fragment');
    if (source) url.searchParams.set('source', '1');
    fetch(url, { headers: { Accept: 'text/html' } })
      .then(function (res) {
        if (!previewGuard.isCurrent(gen)) return null; // 过期响应: 丢弃
        return readFragmentResponse(res);
      })
      .then(function (html) {
        if (html === null || !previewGuard.isCurrent(gen)) return; // 过期响应: 丢弃
        const host = panelContent();
        if (!host) return;
        const parsed = document.createElement('div');
        parsed.innerHTML = html;
        const wrapper = findFragmentWrapper(parsed);
        if (!wrapper) throw new Error('无效的预览响应');
        const identity =
          typeof wrapper.dataset.nativePathEncoded === 'string' &&
          isValidEncodedPath(wrapper.dataset.nativePathEncoded) &&
          wrapper.dataset.nativePathEncoded !== ''
            ? wrapper.dataset.nativePathEncoded
            : null;
        const surface = wrapperSurface(wrapper);
        if (
          identity !== encodedPath || surface !== requestedKind ||
          (surface === 'directory' &&
            (wrapper.dataset.cbSort !== sort || wrapper.dataset.cbHidden !== hidden))
        ) throw new Error('预览响应与请求上下文不一致');
        disposePanelPaper?.();
        disposePanelPaper = null;
        host.replaceChildren(wrapper);
        installPanelTarget(identity);
        mirrorContentState(host, wrapper);
        // 打开条目 identity: 只接受与服务端 wrapper 一致的合法目标.
        state.opened = identity;
        state.openedKind = surface === 'directory' ? 'directory' : surface === 'reading' ? 'reading' : null;
        panelSource = source;
        updatePanelSourceToggle();
        replaceCurrentEntry();
        if (panelTarget !== null) {
          setDownloadEnabled(surface !== 'directory');
        }
        installPanelTitleMarkup(wrapper.querySelector('.cb-frag-title'));
        if (surface === 'reading') disposePanelPaper = enhancePaper(host, identity, host);
        renderMermaidIn(host); // 预览面板 fragment 内的 mermaid 容器
        renderJsonIn(host);
        // 只有一致且非占位内容才记为可跳过重取的成功安装.
        if (!wrapperIsPlaceholder(wrapper)) {
          panelCommittedKey = key;
        } else {
          panelCommittedKey = null;
        }
      })
      .catch(function (err) {
        if (!previewGuard.isCurrent(gen)) return; // 过期错误: 丢弃
        clearPanelTarget();
        showPanelError('无法预览：' + (err && err.message ? err.message : String(err)));
      });
  }

  // native-open: 单次 decode + URLSearchParams form; 204 给短暂反馈。
  function openNative(encodedPath) {
    if (nativeToken === null) return;
    if (!isValidEncodedPath(encodedPath)) return;
    const params = nativeOpenParams(encodedPath, nativeToken);
    if (params === null) {
      clearPanelTarget(); // decode 失败: 清状态, 不发送请求
      return;
    }
    fetch('/__/native-open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    })
      .then(function (res) {
        if (res.status === 204) {
          flashNativeFeedback('已用本机应用打开');
        } else {
          flashNativeFeedback('打开失败（HTTP ' + res.status + '）');
        }
      })
      .catch(function () {
        flashNativeFeedback('打开失败');
      });
  }

  function handleAction(event, btn) {
    const action = btn.getAttribute('data-cb-action');
    if (action === 'native' && !isBrowseView()) return;
    if (action === 'close') {
      event.preventDefault();
      closePanel();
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
      openPreview(target, entry ? entryKindOf(entry) : null);
    } else if (action === 'full') {
      location.href = browseActionUrl(target, 'full').href;
    } else if (action === 'new') {
      window.open(browseActionUrl(target, 'full').href, '_blank', 'noopener');
    } else if (action === 'source') {
      togglePanelSource();
    } else if (action === 'download') {
      location.href = browseActionUrl(target, 'download').href;
    } else if (action === 'native') {
      openNative(target);
    }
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

  // 书桌复用目录 JSON 接口。
  function treeUrl(path) {
    const base = path === '' ? '/__/tree' : '/__/tree/' + path;
    return (
      base + '?sort=' + state.rules.sort + '&hidden=' + (state.rules.hidden ? '1' : '0')
    );
  }

  function treePathFromHref(href) {
    // '/a%20b/c.md' -> 'a%20b/c.md'; 必须过合法 encodedPath 校验 (fail-closed)
    if (typeof href !== 'string' || href[0] !== '/') return null;
    const rel = href.slice(1);
    return isValidEncodedPath(rel) ? rel : null;
  }

  // 书桌不持有本机打开能力，切回列表或网格时由完整页重新取得。
  function clearNativeCapability() {
    nativeToken = null;
    const tokenMeta = document.querySelector('meta[name="cb-native-open-token"]');
    if (tokenMeta) tokenMeta.remove();
    $$('[data-cb-action="native"]').forEach(function (el) {
      el.remove();
    });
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

  /* ---------- 键盘 ---------- */

  function isEditableTarget(el) {
    if (!el) return false;
    const tag = el.tagName;
    return (
      tag === 'INPUT' ||
      tag === 'TEXTAREA' ||
      tag === 'SELECT' ||
      el.isContentEditable
    );
  }

  function topbarSearchInput() {
    return $('#cb-search-q');
  }

  function onKeydown(event) {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    // v 键: 浏览视图内循环 list↔grid; 输入框/可编辑区/修饰键不触发.
    if (event.key === 'v' && !isEditableTarget(event.target) && isBrowseView()) {
      event.preventDefault();
      switchToView(nextBrowseView(state.view), { user: true });
      return;
    }
    // 面板打开时关闭; handled 时在返回前恰好一次 preventDefault, 未处理不取消;
    // 其余快捷键在可编辑元素内仍被忽略。
    if (event.key === 'Escape') {
      const input = topbarSearchInput();
      const action = escapeAction(
        document.activeElement === input,
        panel() ? !panel().hidden : false
      );
      if (action === null) return; // 未处理: 不取消默认行为
      event.preventDefault(); // handled: 恰好一次, 先于任何动作
      if (action === 'blur-search') {
        input.blur();
      } else if (action === 'close-panel') {
        closePanel();
      }
      return;
    }
    if (isEditableTarget(event.target)) return;
    // Enter 在聚焦的链接/按钮/summary 上必须走原生激活 (文件名、排序与工具栏的
    // 键盘可达性契约), 全局 Enter 只服务于无交互焦点时的选中行打开.
    if (event.key === 'Enter' && event.target.closest('a, button, summary')) return;
    switch (event.key) {
      case 'j':
      case 'ArrowDown':
        moveSelection(1);
        event.preventDefault();
        break;
      case 'k':
      case 'ArrowUp':
        moveSelection(-1);
        event.preventDefault();
        break;
      case 'Enter': {
        const target = selectedTarget();
        if (target !== null) location.href = browseActionUrl(target, 'full').href;
        event.preventDefault();
        break;
      }
      case 'o': {
        const target = selectedTarget();
        if (target !== null) {
          window.open(browseActionUrl(target, 'full').href, '_blank', 'noopener');
        }
        event.preventDefault();
        break;
      }
      case 'p':
        togglePreview();
        event.preventDefault();
        break;
      case 'Backspace': {
        const parent = $('[data-cb-parent]');
        if (parent) location.href = parent.getAttribute('href');
        event.preventDefault();
        break;
      }
      case '/': {
        if (!focusSearchInput()) return; // 无可用搜索入口: 不取消默认行为
        event.preventDefault();
        break;
      }
      default:
        break;
    }
  }

  /* ---------- 指针/文档事件 ---------- */

  function onDocumentClick(event) {
    const target = event.target;
    // 独立阅读导航: 书桌 / 复制链接 / 所在目录. 动作按钮在客户端启用前保持
    // 服务端 hidden (未启用即 no-op); 所在目录是真实链接, 只拦截主键无修饰点击.
    const deskAction = target.closest('[data-cb-reading-desk]');
    if (deskAction) {
      event.preventDefault();
      if (!deskAction.hidden) readingDirectory(true);
      return;
    }
    const copyAction = target.closest('[data-cb-reading-copy]');
    if (copyAction) {
      event.preventDefault();
      if (!copyAction.hidden) {
        // 反馈区 (状态/手动选择字段) 在导航栏内, 不能藏在窄屏"更多"弹层之下.
        const panel = copyAction.closest('details');
        if (panel) panel.open = false;
        copyReadingLink();
      }
      return;
    }
    const parentAction = target.closest('[data-cb-reading-parent]');
    if (parentAction) {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return; // 修饰点击/中键: 保留原生链接语义 (新 tab/新窗口)
      }
      event.preventDefault();
      readingDirectory(false);
      return;
    }
    // 顶部工具区: 视图组 / 隐藏开关 / 排序 (同一状态流程, 无第二份偏好)
    const viewBtn = target.closest('[data-cb-view]');
    if (viewBtn) {
      event.preventDefault();
      switchToView(viewBtn.getAttribute('data-cb-view'), { user: true });
      return;
    }
    const hiddenBtn = target.closest('[data-cb-hidden-toggle]');
    if (hiddenBtn) {
      event.preventDefault();
      if (isBrowseView()) applyRulesChange({ hidden: !state.rules.hidden });
      return;
    }
    const sortLink = target.closest('a[data-cb-sort]');
    if (sortLink) {
      event.preventDefault();
      const value = sortLink.getAttribute('data-cb-sort');
      if (isValidSort(value) && isBrowseView()) applyRulesChange({ sort: value });
      const details = sortLink.closest('details');
      if (details) details.open = false;
      return;
    }
    const actionBtn = target.closest(ACTION_SELECTOR);
    if (actionBtn) {
      handleAction(event, actionBtn);
      return;
    }
    // 预览面板内的目录迷你列表。
    const miniLink = target.closest('.cb-dir-mini a[data-native-path-encoded]');
    if (miniLink) {
      if (event.detail > 1) return;
      event.preventDefault();
      const path = encodedPathOf(miniLink);
      if (path === null || path === '') return;
      const li = miniLink.closest('li');
      const kind = li ? li.dataset.kind : null;
      if (kind === 'file' && isPdfFile(path, 'file')) {
        window.open(browseActionUrl(path, 'full').href, '_blank', 'noopener');
        return;
      }
      if (panelContent() && panelContent().contains(miniLink)) {
        openPreview(path, kind);
        return;
      }
      location.href = browseActionUrl(path, 'full').href;
      return;
    }
    // 非链接点击: 选中行 (文件名 anchor 保持原生行为)
    const entry = target.closest(ENTRY_SELECTOR);
    if (entry && !target.closest('a')) {
      selectEntry(entry);
    }
  }

  function onDocumentDblclick(event) {
    // 双击落在任何 action/button/control/link 上绝不触发行 Full 导航.
    if (
      event.target.closest('a, button, input, select, textarea, [data-cb-action]')
    ) {
      return;
    }
    const entry = event.target.closest(ENTRY_SELECTOR);
    if (entry) {
      const target = encodedPathOf(entry);
      if (target !== null && target !== '') location.href = browseActionUrl(target, 'full').href;
    }
  }

  /* ---------- 历史/生命周期 ---------- */

  // 活内存状态是否已对应该快照目标 (BFCache 恢复/锚点导航等幂等场景).
  function snapshotMatchesState(snapshot) {
    if (snapshot.surface !== state.kind || snapshot.view !== state.view) return false;
    if (snapshot.surface === 'search') return (snapshot.q || '') === (state.q || '');
    return (
      canonicalTransportKey(snapshot.path) === canonicalTransportKey(state.path)
    );
  }

  function restorePage() {
    if (!initialized) return;
    const snapshot = readSnapshot();
    if (snapshot) {
      // 不把另一个页面的状态套在当前 DOM 上。特别是阅读页不能沿用列表的能力。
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
      if (changed && isBrowseView()) applyEntrySelection({ silent: true });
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
    document.addEventListener('keydown', onKeydown);
    window.addEventListener('popstate', restorePage);
    window.addEventListener('pageshow', e => { if (e.persisted) restorePage(); });
    window.addEventListener('pagehide', onPageHide);
    if (window.matchMedia) {
      window
        .matchMedia('(prefers-color-scheme: dark)')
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
      // 完整页缺少规范 identity 时 fail-closed, 不从 location 或可见标题猜 action.
      initialized = true;
      installListeners();
      return;
    }
    // 独立阅读导航: 只有合法 identity 才启用服务端 hidden 的依赖 JS 动作
    // (上一分支 fail-closed 时不触及任何控件).
    if (surface === 'reading') installReadingNav();
    // 1) 有效状态: managed 快照优先 (reload/popstate/BFCache 按该项恢复);
    //    否则显式 URL > 保存偏好 > 默认.
    const snapshot = readSnapshot();
    const useSnapshot = snapshot?.surface === surface;
    if (useSnapshot) {
      applySnapshot(snapshot);
      // 独立阅读位置: 只消费快照记录的窗口滚动 (进入书桌前的真实位置), 不依赖
      // 浏览器对锚点或历史项的默认滚动恢复.
      if (snapshot.openInDesk) {
        readingDirectory(true, snapshot);
        return;
      }
      if (snapshot.surface === 'reading') {
        restoreReadingScroll(snapshot.scroll);
      }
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
    // 2) 服务器渲染内容与有效规则不一致 (URL 未显式携带、偏好覆盖默认):
    //    浏览布局整页重取一次对齐内容 (同位置 replace, 不写偏好, 不新增历史).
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
    // 3) 初始化规范化 (先于消费快照之后的 DOM 应用): 浏览页 URL 显式携带有效
    //    规则与快照; 独立阅读页 URL 不变只补写快照.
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
    // 书桌与旧壳不共享事件监听器。切壳经完整页交接，历史只传身份和规则。
    if (state.view === 'desk' && surface === 'directory') {
      initialized = true;
      clearNativeCapability();
      installDesk({
        state, readPref, writePref, persistHidden, persistSort, treeUrl, treePathFromHref,
        isValidEncodedPath, parentEncodedPath, actionUrl, browseActionUrl, contextUrl,
        replaceCurrentEntry, pushEntry, readSnapshot, applySnapshot, initialScroll: useSnapshot ? snapshot.scroll : null,
        handoff, persistView, readFragmentResponse, wrapperSurface, wrapperIsPlaceholder,
        isHtmlFile, isPdfFile, renderMermaidIn, renderJsonIn, installTocSpy,
        enhancePaper, canStartDeskResize, ownsDeskResize,
      });
      return;
    }
    if (surface === 'reading' && state.view === null) {
      if (enhancePaper(document.body, pagePath, window, useSnapshot && snapshot.scroll)) {
        fullPageSpyDisposer?.();
        initFullPageTocSpy();
      }
    }
    // 4) 应用视图与控件.
    if (isBrowseView()) {
      syncControlState();
      applyViewContainers();
      applyEntrySelection({ silent: true });
      restoreOpenedPanel();
    } else {
      syncControlState();
    }
    initialized = true;
    installListeners();
    installDeskLink();
  }

  function installDeskLink() {
    const group = document.querySelector('.cb-topbar .cb-view-group');
    if (!isBrowseView() || !group) return;
    const button = document.createElement('button');
    button.className = 'cb-icon-btn cb-desk-link';
    button.textContent = '书桌';
    button.onclick = () => {
      persistView('desk');
      const directory = state.kind === 'directory';
      const file = directory && state.openedKind === 'reading' && state.opened;
      handoff({ kind: 'directory', path: state.path, locate: directory ? state.selected : null,
        opened: file || null, openedKind: file ? 'reading' : null, sameLocation: directory }, 'desk');
    };
    group.append(button);
  }

  function enhancePaper(root, path, scroller, scroll, hash) {
    if (!/\.(md|org)$/i.test(path)) return;
    const doc = root.querySelector('.cb-doc');
    if (!doc || doc.classList.contains('cb-paper')) return;
    installDocLayout(doc);
    return installPaper({ doc, path, scroller, scroll, hash, readPref, writePref, actionUrl });
  }

  // 恢复已打开条目 (reload/popstate/BFCache): 不打开回退项; PDF 不自动新 tab.
  function restoreOpenedPanel() {
    const opened = state.opened;
    if (opened === null || opened === '' || !isValidEncodedPath(opened)) return;
    const entry = findEntryByIdentity(opened);
    const domKind = entry ? entryKindOf(entry) : null;
    const kind = domKind !== null ? domKind : state.openedKind === 'directory' ? 'dir' : 'file';
    // 目录名 *.pdf 不是 PDF: kind 双条件保证 (DOM kind=dir 从不匹配).
    if (isPdfFile(opened, kind)) return;
    openPreview(opened, kind, { silent: true });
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
