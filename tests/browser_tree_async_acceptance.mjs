// 书桌的目录 JSON 与阅读 fragment 异步验收。沿用 CI 脚本名与 Mermaid 场景名。
//   cargo build --release && node tests/browser_tree_async_acceptance.mjs
//   CB_SCENARIO='M Mermaid lazy HTTP asset renders labeled SVG edges' node tests/browser_tree_async_acceptance.mjs
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
const scenarioFilter = process.env.CB_SCENARIO;
function rec(name, pass, facts) {
  results.push({ name, pass });
  console.log((pass ? 'PASS' : 'FAIL') + ' | ' + name + ' | ' + facts);
}

/* ---------- Chrome 定位 (CHROME_BIN 优先, 其次已知缓存/系统路径) ---------- */

function findChrome() {
  const env = process.env.CHROME_BIN;
  if (env && existsSync(env)) return env;
  const caches = [];
  if (process.platform === 'darwin') {
    caches.push(join(process.env.HOME || '', 'Library', 'Caches', 'ms-playwright'));
  }
  caches.push(join(process.env.HOME || '', '.cache', 'ms-playwright'));
  caches.push(join(process.env.HOME || '', '.cache', 'chrome-for-testing'));
  const found = [];
  for (const cache of caches) {
    if (!existsSync(cache)) continue;
    for (const dir of readdirSync(cache)) {
      const base = join(cache, dir);
      if (!dir.startsWith('chromium') && !dir.startsWith('chrome')) continue;
      const isShell = dir.startsWith('chromium_headless_shell') || dir.startsWith('headless_shell');
      const full = [
        join(base, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        join(base, 'chrome-mac', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        join(base, 'chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        join(base, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        join(base, 'chrome-linux64', 'chrome'),
        join(base, 'chrome-linux', 'chrome'),
        join(base, 'chrome-mac', 'Google Chrome for Testing'),
        join(base, 'chrome-win64', 'chrome.exe'),
      ];
      const shell = [
        join(base, 'chrome-mac-arm64', 'headless_shell'),
        join(base, 'chrome-mac', 'headless_shell'),
        join(base, 'chrome-linux64', 'headless_shell'),
        join(base, 'chrome-linux', 'headless_shell'),
        join(base, 'headless_shell'),
      ];
      const ver = parseInt((dir.match(/(\d+)\s*$/) || [])[1] || '0', 10);
      for (const c of (isShell ? shell : full)) {
        if (existsSync(c) && !found.some((f) => f.path === c)) {
          found.push({ path: c, isShell, ver });
        }
      }
    }
  }
  // 完整浏览器优先, 同类型取最新版本 (旧缓存可能是残缺 stub 安装)
  found.sort((a, b) => (a.isShell === b.isShell ? b.ver - a.ver : a.isShell ? 1 : -1));
  const picked = found.map((f) => f.path);
  const system = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/opt/google/chrome/chrome',
  ];
  for (const c of system) {
    if (existsSync(c) && !picked.includes(c)) picked.push(c);
  }
  return picked.length > 0 ? picked[0] : null;
}

/* ---------- CDP 客户端 (浏览器级 WebSocket, flatten session) ---------- */

class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
  }

  async open() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true });
      this.ws.addEventListener('error', () => reject(new Error('CDP websocket connect failed: ' + this.wsUrl)), { once: true });
    });
    this.ws.addEventListener('message', (ev) => this._onMessage(ev.data));
  }

  _onMessage(data) {
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (msg.id !== undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method) {
      const hs = this.handlers.get(msg.method);
      if (hs) {
        for (const h of [...hs]) h(msg.params, msg.sessionId);
      }
    }
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('CDP timeout: ' + method));
      }, 20000);
      this.pending.set(id, { resolve, reject, timer });
      const msg = { id, method, params };
      if (sessionId) msg.sessionId = sessionId;
      this.ws.send(JSON.stringify(msg));
    });
  }

  on(method, handler) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(handler);
  }

  remove(method, handler) {
    const hs = this.handlers.get(method);
    if (!hs) return;
    const i = hs.indexOf(handler);
    if (i >= 0) hs.splice(i, 1);
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* 已关闭 */
    }
  }
}

/* ---------- 页面封装 ---------- */

class Page {
  constructor(cdp, targetId, sessionId) {
    this.cdp = cdp;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this._listeners = [];
  }

  send(method, params) {
    return this.cdp.send(method, params, this.sessionId);
  }

  on(method, handler) {
    this.cdp.on(method, handler);
    this._listeners.push([method, handler]);
  }

  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails) {
      const d =
        (r.exceptionDetails.exception && r.exceptionDetails.exception.description) ||
        r.exceptionDetails.text;
      throw new Error('evaluate failed: ' + d);
    }
    return r.result ? r.result.value : undefined;
  }

  async goto(url) {
    await this.send('Page.navigate', { url });
    await this.waitLoad();
  }

  async waitLoad(timeoutMs = 15000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      try {
        if ((await this.evaluate('document.readyState')) === 'complete') return;
      } catch {
        /* 导航中: 上下文暂不可用 */
      }
      await sleep(50);
    }
    throw new Error('waitLoad timeout');
  }

  // 真实指针 + 命中检查, 不用 el.click() 绕过遮挡/闭合菜单/不可见控件.
  async click(selector) {
    for (let step = 0; step < 2; step++) {
      const point = await this.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) throw new Error('click: missing element');
        const details = el.closest('summary') ? null : el.closest('details:not([open])');
        const target = details ? details.querySelector('summary') : el;
        target.scrollIntoView({block:'nearest',inline:'nearest'});
        const r = target.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        const hit = document.elementFromPoint(x, y);
        if (!r.width || !r.height || !hit || !target.contains(hit)) {
          throw new Error('click: invisible or covered element ' + ${JSON.stringify(selector)});
        }
        return {x,y,opening:!!details};
      })()`);
      await this.send('Input.dispatchMouseEvent', {type:'mouseMoved',x:point.x,y:point.y});
      await this.send('Input.dispatchMouseEvent', {type:'mousePressed',x:point.x,y:point.y,button:'left',clickCount:1});
      await this.send('Input.dispatchMouseEvent', {type:'mouseReleased',x:point.x,y:point.y,button:'left',clickCount:1});
      if (!point.opening) return;
    }
    throw new Error('click: menu did not open for ' + selector);
  }

  // 非文本键: rawKeyDown + keyUp (与 Playwright keyboard.press 等价的 CDP 序列)
  async press(key, code, vk) {
    const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
    await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  async close() {
    // FETCH teardown: 先禁用 fetch 域 (释放全部被 held 的暂停请求 — 页面即将
    // 关闭, 任何失败路径都不得遗留 paused 请求/监听), 再移除监听并关闭目标.
    try {
      await this.send('Fetch.disable');
    } catch {
      /* fetch 域未启用 */
    }
    for (const [method, handler] of this._listeners) {
      this.cdp.remove(method, handler);
    }
    this._listeners = [];
    try {
      await this.cdp.send('Target.closeTarget', { targetId: this.targetId });
    } catch {
      /* 目标已销毁 */
    }
  }
}

/* ---------- fixture / server / chrome 生命周期 ---------- */

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'cb-tree-accept-fixture-'));
  writeFileSync(join(root, 'a.md'), '# A\n\npage a.\n');
  writeFileSync(join(root, '.hidden.md'), '# Hidden\n\nhidden page.\n');
  mkdirSync(join(root, 'adir', 'grand'), { recursive: true });
  writeFileSync(join(root, 'adir', 'child.md'), '# Child\n\nchild page.\n');
  writeFileSync(join(root, 'adir', 'grand', 'leaf.md'), '# Leaf\n\nleaf page.\n');
  mkdirSync(join(root, 'bdir'));
  writeFileSync(join(root, 'bdir', 'x.md'), '# X\n\nx page.\n');
  writeFileSync(join(root, 'bdir', '.bh.md'), '# BH\n\nbdir hidden child.\n');
  mkdirSync(join(root, 'emptydir'));
  // 仅含隐藏孩子的普通目录 (Q17 显示->隐藏->显示往返)
  mkdirSync(join(root, 'onlyhidden'));
  writeFileSync(join(root, 'onlyhidden', '.inside.md'), '# Inside\n\nonly hidden child.\n');
  // 混合目录与隐藏项。
  mkdirSync(join(root, 'mixdir', '.hiddendir'), { recursive: true });
  writeFileSync(join(root, 'mixdir', '.dot.md'), '# Dot\n\nhidden file.\n');
  writeFileSync(join(root, 'mixdir', 'visible.md'), '# Visible\n\nvisible file.\n');
  writeFileSync(join(root, 'mixdir', '.hiddendir', '.deep.md'), '# Deep\n\nhidden deep file.\n');
  // 循环符号链接: grand/loop -> .. (即 adir, 已访问目录) — 服务端标记
  // expandable=false, 客户端必须保持不可展开且零请求.
  symlinkSync('..', join(root, 'adir', 'grand', 'loop'));
  return root;
}

function probePort(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => {
      srv.close(() => resolve(true));
    });
    srv.listen(port, '127.0.0.1');
  });
}

async function pickPort() {
  for (const port of [7897, 7898, 7899]) {
    if (await probePort(port)) return port;
  }
  throw new Error('no free fixed test port (7897-7899)');
}

let server = null;
let chrome = null;
let chromeProfile = null;
let fixture = null;

// 先等 Chrome 退出, 再删除 profile, 避免收尾写入重建临时目录.
function stopChild(child) {
  if (!child) return null;
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    try {
      child.kill(signal);
    } catch {
      /* 已退出 */
    }
    let gone = false;
    for (let i = 0; i < 50; i++) {
      if (child.exitCode !== null) {
        gone = true;
        break;
      }
      try {
        process.kill(child.pid, 0);
      } catch {
        gone = true;
        break;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
    if (gone) break;
  }
  return null;
}

function cleanup() {
  server = stopChild(server);
  chrome = stopChild(chrome);
  if (chromeProfile) {
    // SIGTERM 后 Chrome 可能仍在收尾 (写 profile): 重试删除, 残留临时目录不
    // 阻断退出 (系统临时目录由 OS 清理).
    let lastErr = null;
    for (let i = 0; i < 10; i++) {
      try {
        rmSync(chromeProfile, { recursive: true, force: true });
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      }
    }
    if (lastErr) {
      console.error('WARN: chrome profile cleanup failed (left for OS): ' + lastErr.message);
    }
    chromeProfile = null;
  }
  if (fixture) {
    rmSync(fixture, { recursive: true, force: true });
    fixture = null;
  }
}

process.on('exit', cleanup);
process.on('SIGINT', () => {
  cleanup();
  process.exit(130);
});
process.on('SIGTERM', () => {
  cleanup();
  process.exit(143);
});

/* ---------- 启动: fixture + server + chrome + CDP ---------- */

const BIN = process.env.CB_BIN || join(import.meta.dirname, '..', 'target', 'release', 'chapbook');
if (!existsSync(BIN)) {
  throw new Error('missing ' + BIN + ' — run `cargo build --release` first');
}
const chromePath = findChrome();
if (!chromePath) {
  throw new Error('no Chrome found — set CHROME_BIN or install ms-playwright chromium');
}
fixture = makeFixture();
const port = await pickPort();
server = spawn(BIN, ['--port', String(port), fixture], { stdio: ['ignore', 'pipe', 'pipe'] });
let serverErr = '';
server.stderr.on('data', (d) => {
  serverErr += d.toString();
});
{
  let ready = false;
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    if (server.exitCode !== null) {
      throw new Error('chapbook exited early (' + server.exitCode + '): ' + serverErr.slice(-2000));
    }
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/');
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      /* 未就绪 */
    }
    await sleep(100);
  }
  if (!ready) {
    throw new Error('chapbook did not become ready on port ' + port + ': ' + serverErr.slice(-2000));
  }
}
const BASE = 'http://127.0.0.1:' + port;

chromeProfile = mkdtempSync(join(tmpdir(), 'cb-tree-accept-chrome-'));
const headlessFlag = chromePath.includes('headless_shell') ? [] : ['--headless=new'];
chrome = spawn(
  chromePath,
  [
    ...headlessFlag,
    '--remote-debugging-port=0',
    '--user-data-dir=' + chromeProfile,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-sync',
    '--metrics-recording-only',
    // 禁用 bfcache: 除 L 场景外, 场景间同 URL 导航必须产生全新文档与全新 init —
    // 上一场景的持久化状态若被 bfcache 恢复的旧文档内存态继承, 进入链持久化
    // walk 会预加载目录并污染场景请求计数. L 场景在此前提下断言非 persisted
    // pageshow 的恢复, 并把 BFCache 限制写进 facts.
    '--disable-features=BackForwardCache',
    ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
    'about:blank',
  ],
  { stdio: ['ignore', 'ignore', 'pipe'] }
);
let chromeErr = '';
chrome.stderr.on('data', (d) => {
  chromeErr += d.toString();
});
const portFile = join(chromeProfile, 'DevToolsActivePort');
let cdpPort = null;
let wsPath = null;
{
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    if (chrome.exitCode !== null) {
      throw new Error('chrome exited early (' + chrome.exitCode + '): ' + chromeErr.slice(-2000));
    }
    try {
      const txt = readFileSync(portFile, 'utf8').split('\n');
      if (txt[0]) {
        cdpPort = parseInt(txt[0], 10);
        wsPath = txt[1] || '';
        break;
      }
    } catch {
      /* 端口文件未就绪 */
    }
    await sleep(100);
  }
  if (cdpPort === null) {
    throw new Error('chrome DevToolsActivePort not ready: ' + chromeErr.slice(-2000));
  }
}
const browserCdp = new Cdp('ws://127.0.0.1:' + cdpPort + wsPath);
await browserCdp.open();

/* ---------- 通用场景工具 ---------- */

const pausedCounts = {}; // tree path -> Fetch 暂停计数
const netCounts = {}; // tree path -> Network 请求计数 (含 query, 按 path 归并)
const fragCounts = {}; // fragment path -> Network 请求计数
// 当前场景活动页: fresh 创建后登记, runScenario 的 finally 统一关闭 — 任何
// 断言/步骤抛出时也执行 FETCH 释放 + 监听移除 + 页面关闭 (绝不遗留 paused
// 请求/监听/页面), 场景体不再各自 close.
let activePage = null;

// tree 请求: /__/tree[/{encoded}]?sort=Column:Order&hidden=0|1 (query 必须剥离
// 后再匹配 path; sort/hidden 逐请求捕获供按版本释放/过滤).
// fragment 请求: /{enc}?fragment=1[...] 与 /__/search?q=..&fragment=1[...].
function parseRequestUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return {};
  }
  const tree = u.pathname.match(/^\/__\/tree(?:\/(.*))?$/);
  if (tree) {
    return {
      tree: true,
      treePath: tree[1] ? '/' + tree[1] : '/',
      sort: u.searchParams.get('sort'),
      hidden: u.searchParams.get('hidden'),
    };
  }
  if (u.searchParams.get('fragment') === '1') {
    const p = u.pathname.replace(/\/+$/, '');
    return { fragment: true, fragPath: p === '' ? '/' : p };
  }
  return {};
}

async function waitClientReady(page) {
  await waitFor(() => page.evaluate(`!!document.querySelector('[data-cb-view="list"]:not([aria-disabled]),.desk-row')`), 'client ready');
}

async function fresh(mode, opts) {
  const { targetId } = await browserCdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browserCdp.send('Target.attachToTarget', {
    targetId,
    flatten: true,
  });
  const page = new Page(browserCdp, targetId, sessionId);
  activePage = page; // 先于任何可能抛出的步骤登记: fresh 失败同样走 finally 关闭
  const pageErrors = [];
  const onException = (params, sid) => {
    if (sid !== sessionId) return;
    const d = params.exceptionDetails;
    pageErrors.push('pageerror: ' + (d.exception ? d.exception.description : d.text));
  };
  const onRequest = (params, sid) => {
    if (sid !== sessionId) return;
    const info = parseRequestUrl(params.request.url);
    if (info.tree) {
      netCounts[info.treePath] = (netCounts[info.treePath] || 0) + 1;
    } else if (info.fragment) {
      fragCounts[info.fragPath] = (fragCounts[info.fragPath] || 0) + 1;
    }
  };
  page.on('Runtime.exceptionThrown', onException);
  page.on('Network.requestWillBeSent', onRequest);
  await page.send('Runtime.enable');
  await page.send('Page.enable');
  await page.send('Network.enable');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 800,
    deviceScaleFactor: 0,
    mobile: false,
  });

  // 进入页面前先清空 origin 的 localStorage: 场景间同 origin 共享存储, 上一
  // 场景写入的偏好/展开记录若被进入链读取, 会污染场景请求计数 — 首个 goto 即
  // 全新文档全新 init, 绝不依赖 clear+reload 的时序.
  await page.send('Storage.clearDataForOrigin', {
    origin: BASE,
    storageTypes: 'local_storage',
  });
  // 先等待默认书桌就绪。
  await page.goto(BASE + '/');
  await waitFor(() => page.evaluate("!!document.querySelector('#desk-more')"), 'desk entry');
  if (mode === 'list') {
    await page.click('#desk-more');
    await page.click('[data-view="list"]');
    await waitFor(() => page.evaluate(`history.state?.cb.view === 'list'`), 'list handoff');
  }
  await waitClientReady(page);
  if (opts && opts.patchAbort) {
    // 传输层中止伪装 no-op: 版本化判定的验收场景需要旧版本在途请求真实
    // resolve — abort 被伪装后旧响应才能释放, 守卫 (版本/身份) 才被真正检验.
    await page.evaluate(
      "(() => { window.__abortMock = 0; const OrigAC = AbortController; window.AbortController = function () { const ac = new OrigAC(); ac.abort = function () { window.__abortMock++; }; return ac; }; })()"
    );
  }
  // 每场景独立计数 (模块级表不得跨场景泄漏)
  Object.keys(pausedCounts).forEach((k) => delete pausedCounts[k]);
  Object.keys(netCounts).forEach((k) => delete netCounts[k]);
  Object.keys(fragCounts).forEach((k) => delete fragCounts[k]);
  return { page, pageErrors };
}

// holdTreePath: 暂停 holdSet 内 tree 路径的全部请求 (held: path -> 逐请求记录
// {requestId, sort, hidden}); failOnce: Map<path, count> 先以 500 兑现请求
// (用于单分支当前版本失败注入); 其余请求放行. 全部 held 请求由任何失败路径上
// 的 Page.close -> Fetch.disable 兜底释放, 绝不遗留.
function holdTreePath(page, holdSet, held, opts) {
  const failOnce = (opts && opts.failOnce) || new Map();
  const handler = (params, sid) => {
    if (sid !== page.sessionId) return;
    const info = parseRequestUrl(params.request.url);
    const path = info.tree ? info.treePath
      : opts && opts.fragments && info.fragment ? 'fragment:' + info.fragPath : null;
    if (path === null) {
      page.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {});
      return;
    }
    pausedCounts[path] = (pausedCounts[path] || 0) + 1;
    const remaining = failOnce.get(path) || 0;
    if (remaining > 0) {
      failOnce.set(path, remaining - 1);
      page.send('Fetch.fulfillRequest', {
        requestId: params.requestId,
        responseCode: 500,
        responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
        body: Buffer.from('{"error":"injected"}').toString('base64'),
      }).catch(() => {});
      return;
    }
    if (holdSet.has(path)) {
      const list = held.get(path) || [];
      list.push({ requestId: params.requestId, sort: info.sort, hidden: info.hidden });
      held.set(path, list);
    } else {
      page.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {});
    }
  };
  page.on('Fetch.requestPaused', handler);
  return page.send('Fetch.enable', {
    patterns: opts && opts.fragments
      ? [{ urlPattern: '*__/tree*' }, { urlPattern: '*fragment=1*' }]
      : [{ urlPattern: '*__/tree*' }],
    requestStage: 'Request',
  });
}

// 释放一个 held 请求: opts 可按 {sort, hidden} 过滤, fail 注入 500;
// tolerateError 用于旧文档销毁后浏览器已丢弃请求的场景, 错误记录在返回 facts.
async function releaseOne(page, held, path, opts) {
  const list = held.get(path) || [];
  const idx = list.findIndex(
    (v) =>
      !opts ||
      ((opts.sort === undefined || v.sort === opts.sort) &&
        (opts.hidden === undefined || v.hidden === opts.hidden))
  );
  if (idx < 0) return null;
  const entry = list.splice(idx, 1)[0];
  if (list.length === 0) held.delete(path);
  try {
    if (opts && opts.fail) {
      await page.send('Fetch.fulfillRequest', {
        requestId: entry.requestId,
        responseCode: 500,
        responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
        body: Buffer.from('{"error":"injected-stale"}').toString('base64'),
      });
    } else {
      await page.send('Fetch.continueRequest', { requestId: entry.requestId });
    }
    return entry;
  } catch (err) {
    if (opts && opts.tolerateError) {
      entry.error = err.message;
      return entry;
    }
    throw new Error('release failed: ' + err.message);
  }
}

async function waitHeld(page, held, path, n, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < 8000) {
    const list = held.get(path) || [];
    if (list.length >= n) return true;
    await sleep(50);
  }
  throw new Error('waitHeld timeout: ' + label + ' (want ' + n + ', got ' + ((held.get(path) || []).length) + ')');
}

async function waitFor(fn, label = '?', timeoutMs = 8000, step = 50) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      /* 元素未就绪 */
    }
    await sleep(step);
  }
  throw new Error('waitFor timeout: ' + label);
}

/* ---------- 状态读取器 (断言只观察可访问/公共 DOM 契约) ---------- */

const listState = (page) =>
  page.evaluate(
    '(() => { const host = document.getElementById("cb-view-list"); const grid = document.getElementById("cb-view-grid"); const rows = host ? Array.from(host.querySelectorAll("[data-browser-entry]")) : []; const selected = host ? Array.from(host.querySelectorAll("[data-browser-entry].cb-selected")) : []; const pressed = {}; document.querySelectorAll("[data-cb-view]").forEach((b) => { pressed[b.getAttribute("data-cb-view")] = b.getAttribute("aria-pressed"); }); const toggle = document.querySelector("[data-cb-hidden-toggle]"); return { treeMode: !!document.querySelector("#cb-tree-nav,[data-cb-view=tree],.cb-tree,.cb-tree-resizer"), listHidden: host ? host.hidden : null, gridHidden: grid ? grid.hidden : null, rows: rows.map((r) => r.dataset.nativePathEncoded), selected: selected.map((r) => r.dataset.nativePathEncoded), pressed, hiddenPressed: toggle ? toggle.getAttribute("aria-pressed") : null, pathname: location.pathname, search: location.search, hash: location.hash, query: document.body.dataset.cbQuery || null }; })()'
  );

const historyLen = (page) => page.evaluate('history.length');
async function runScenario(name, fn) {
  if (scenarioFilter && name !== scenarioFilter) return;
  try {
    await fn();
  } catch (e) {
    const state = activePage
      ? await activePage.evaluate(`(() => ({
          snapshot: history.state && history.state.cb,
          status: document.querySelector('#desk-status')?.textContent
        }))()`).catch(() => null)
      : null;
    rec(name, false, 'THREW: ' + String(e && e.message ? e.message : e) +
      ' state=' + JSON.stringify(state) + ' requests=' + JSON.stringify(netCounts));
  } finally {
    // 异常安全收尾: 任何失败路径都释放 FETCH/监听并关闭页面 (幂等 — 场景体
    // 不再各自 close), 随后继续下一场景/汇总.
    if (activePage) {
      const page = activePage;
      activePage = null;
      try {
        await page.close();
      } catch (e) {
        rec(name, false, 'TEARDOWN THREW: ' + String(e && e.message ? e.message : e));
      }
    }
  }
}

const row = path => `.desk-list [data-native-path-encoded="${path}"]`;
const ready = (page, path) => waitFor(() => page.evaluate(`!!document.querySelector('${row(path)}')`), path);
const text = (page, needle) => waitFor(() => page.evaluate(`document.querySelector('.desk-content')?.textContent.includes(${JSON.stringify(needle)})`), needle);
async function hidden(page) {
  await page.click('#desk-more');
  await page.click('#desk-hidden');
  await page.click("#desk-more");
}

for (const fail of [false, true]) {
  await runScenario(`Stale directory after rules change, fail=${fail}`, async () => {
    const { page, pageErrors } = await fresh('desk', { patchAbort: true });
    const held = new Map();
    await holdTreePath(page, new Set(['/bdir']), held);
    await page.click(row('a.md'));
    await text(page, 'page a.');
    await page.evaluate(`window.originalDoc = document.querySelector('.desk-content .cb-doc'); true`);
    await page.click(row('bdir'));
    await waitHeld(page, held, '/bdir', 1, 'old rules');
    await hidden(page);
    await waitHeld(page, held, '/bdir', 2, 'new rules');
    await releaseOne(page, held, '/bdir', { hidden:'1' });
    await ready(page, 'bdir/.bh.md');
    await releaseOne(page, held, '/bdir', { hidden:'0', fail });
    await waitFor(() => page.evaluate(`performance.getEntriesByType('resource').filter(e=>e.name.includes('/__/tree/bdir?')).length >= 2`), 'both delivered');
    const ok = await page.evaluate(`window.__abortMock > 0 && originalDoc.isConnected &&
      !!document.querySelector('${row('bdir/.bh.md')}') && !document.querySelector('#desk-status').textContent.includes('失败')`);
    rec(`Stale directory, fail=${fail}`, ok && fragCounts['/a.md'] === 1 && pausedCounts['/bdir'] === 2 && !pageErrors.length,
      JSON.stringify({ pageErrors, pausedCounts, fragCounts }));
  });
}

await runScenario('Empty directory refresh after hiding and re-showing only child', async () => {
  const { page, pageErrors } = await fresh('desk');
  await page.click(row('onlyhidden'));
  const empty = () => waitFor(() => page.evaluate(`location.pathname === '/onlyhidden' &&
    !document.querySelector('.desk-list .desk-row') && !document.querySelector('#desk-status').textContent.includes('读取')`), 'empty');
  await empty();
  await hidden(page);
  await ready(page, 'onlyhidden/.inside.md');
  await page.click(row('onlyhidden/.inside.md'));
  await text(page, 'only hidden child.');
  const len = await historyLen(page);
  await hidden(page);
  await empty();
  await hidden(page);
  await ready(page, 'onlyhidden/.inside.md');
  rec('Empty directory round trip', len === await historyLen(page) && netCounts['/onlyhidden'] >= 4 &&
    fragCounts['/onlyhidden/.inside.md'] === 1 && await page.evaluate(`!!document.querySelector('.desk-target[aria-current="true"]')`) &&
    !pageErrors.length, JSON.stringify({ netCounts, fragCounts, pageErrors }));
});

await runScenario('Superseded fragment and repeated activation of pending file', async () => {
  const { page, pageErrors } = await fresh('desk', { patchAbort:true });
  const held = new Map();
  await holdTreePath(page, new Set(['fragment:/a.md']), held, { fragments:true });
  await page.click(row('a.md'));
  await waitHeld(page, held, 'fragment:/a.md', 1, 'a pending');
  const len = await historyLen(page);
  await page.click(row('a.md'));
  await page.click(row('adir'));
  await ready(page, 'adir/child.md');
  await page.click(row('adir/child.md'));
  await text(page, 'child page.');
  await releaseOne(page, held, 'fragment:/a.md');
  await waitFor(() => page.evaluate(`performance.getEntriesByType('resource').some(e=>e.name.includes('/a.md?fragment'))`), 'stale released');
  const ok = await page.evaluate(`window.__abortMock > 0 && history.state.cb.opened === 'adir/child.md' &&
    document.querySelector('.desk-content').textContent.includes('child page.')`);
  rec('Latest fragment wins', ok && len + 2 === await historyLen(page) && fragCounts['/a.md'] === 1 && !pageErrors.length,
    JSON.stringify({ fragCounts, pageErrors }));
});

await runScenario('History restore failure and same-file retry', async () => {
  const { page, pageErrors } = await fresh('desk');
  await page.click(row('a.md'));
  await text(page, 'page a.');
  await page.click(row('adir'));
  await ready(page, 'adir/child.md');
  await page.click(row('adir/child.md'));
  await text(page, 'child page.');
  await holdTreePath(page, new Set(), new Map(), { fragments:true, failOnce:new Map([['fragment:/a.md', 1]]) });
  await page.evaluate('history.back()');
  await text(page, '无法预览');
  const cross = await page.evaluate(`location.pathname === '/adir' && history.state.cb.opened === 'a.md'`);
  await page.evaluate('history.back()');
  await ready(page, 'a.md');
  const len = await historyLen(page);
  await page.click(row('a.md'));
  await text(page, 'page a.');
  rec('Restore failure and retry', cross && len === await historyLen(page) && fragCounts['/a.md'] === 3 && !pageErrors.length,
    JSON.stringify({ fragCounts, pageErrors }));
});

await runScenario('Navigation abandons pending directory, current error is retryable', async () => {
  const { page, pageErrors } = await fresh('desk', { patchAbort:true });
  const held = new Map();
  await holdTreePath(page, new Set(['/adir']), held, { failOnce:new Map([['/bdir',1]]) });
  await page.click(row('adir'));
  await waitHeld(page, held, '/adir', 1, 'adir');
  await page.click('#desk-up');
  await ready(page, 'bdir');
  await page.click(row('bdir'));
  await waitFor(() => page.evaluate(`document.querySelector('#desk-status').textContent.includes('失败')`), 'current error');
  await releaseOne(page, held, '/adir');
  await waitFor(() => page.evaluate(`performance.getEntriesByType('resource').some(e=>e.name.includes('/__/tree/adir?'))`), 'late adir');
  const error = await page.evaluate(`document.querySelector('#desk-status').textContent.includes('失败') && !document.querySelector('${row('adir/child.md')}')`);
  await page.click('#desk-refresh');
  await ready(page, 'bdir/x.md');
  rec('Directory retry', error && pausedCounts['/bdir'] === 2 && !pageErrors.length, JSON.stringify({ pausedCounts, pageErrors }));
});

await runScenario('Q17 list: toggle replaces hidden query in place; selection falls back to nearest visible row; hidden row not opened', async () => {
  const { page, pageErrors } = await fresh('list');
  const len = await historyLen(page);
  // 显示隐藏: URL gains hidden=1, 位置与历史不变
  await page.click('[data-cb-hidden-toggle]');
  await waitFor(
    () => page.evaluate("location.search.includes('hidden=1') && !!document.querySelector('#cb-view-list [data-native-path-encoded=\".hidden.md\"]')"),
    'hidden-row-visible'
  );
  await waitClientReady(page);
  await sleep(300);
  const shown = await listState(page);
  const shownLen = await historyLen(page);
  // 选中隐藏行
  await page.click('#cb-view-list [data-native-path-encoded=".hidden.md"]');
  await sleep(250);
  const selected = await listState(page);
  // 期望回退: 从隐藏行起先向后后向前找最近可见行 (与服务端排序后的行序一致)
  const expected = await page.evaluate(
    '(() => { const rows = Array.from(document.querySelectorAll("#cb-view-list [data-browser-entry]")); const idx = rows.findIndex((r) => r.dataset.nativePathEncoded === ".hidden.md"); if (idx < 0) return null; for (let d = 0; d < rows.length; d++) { for (const i of [idx + d, idx - d]) { if (i >= 0 && i < rows.length && i !== idx) { const p = rows[i].dataset.nativePathEncoded; const hidden = p.split("/").some((s) => s.indexOf(".") === 0); if (!hidden) return p; } } } return null; })()'
  );
  // 隐藏: URL hidden=0, 隐藏行消失, 选中回退
  await page.click('[data-cb-hidden-toggle]');
  await waitFor(
    () => page.evaluate("location.search.includes('hidden=0') && !document.querySelector('#cb-view-list [data-native-path-encoded=\".hidden.md\"]')"),
    'hidden-row-gone'
  );
  await waitClientReady(page);
  await sleep(450);
  const hidden = await listState(page);
  const hiddenLen = await historyLen(page);
  rec('Q17 list: toggle replaces hidden query in place; selection falls back to nearest visible row; hidden row not opened',
    shown.rows.includes('.hidden.md') && shown.hiddenPressed === 'true' &&
      shown.pathname === '/' && shown.search.includes('hidden=1') && !shown.search.includes('q=') && shown.hash === '' && shown.query === null &&
      shownLen === len &&
      JSON.stringify(selected.selected) === JSON.stringify(['.hidden.md']) &&
      expected !== null && expected !== '.hidden.md' &&
      !hidden.rows.includes('.hidden.md') &&
      JSON.stringify(hidden.selected) === JSON.stringify([expected]) &&
      hidden.pathname === '/' && hidden.search.includes('hidden=0') && !hidden.search.includes('q=') && hidden.hash === '' &&
      hidden.hiddenPressed === 'false' && hidden.treeMode === false && hidden.listHidden === false &&
      hiddenLen === len &&
      pageErrors.length === 0,
    'len=' + len + '/' + shownLen + '/' + hiddenLen + ' shown=' + JSON.stringify(shown) + ' selected=' + JSON.stringify(selected) +
      ' expected=' + JSON.stringify(expected) + ' hidden=' + JSON.stringify(hidden) + ' errors=' + JSON.stringify(pageErrors));
});

/* =====================================================================
 * M. 真实懒加载资源与图表输出: 缺失资源会使 HTTP/传输断言失败, 错误 MIME
 *    会使 Content-Type 断言失败, 空壳/损坏 JS 或渲染失败会使 SVG 语义断言失败.
 *    不注入库、不手动 fetch: 请求必须由实际阅读器发现文档内图表后发出.
 * ===================================================================== */
await runScenario('M Mermaid lazy HTTP asset renders labeled SVG edges', async () => {
  // 此场景在书桌场景之后创建专用文档, 不改变先前场景的 fixture 行集合.
  const graph = 'flowchart LR\n  Start[Alpha] -->|connects| Finish[Omega]\n';
  writeFileSync(join(fixture, 'diagram.md'), '# Diagram\n\n```mermaid\n' + graph + '```\n');
  writeFileSync(join(fixture, 'diagram.org'), '* Diagram\n\n#+begin_src mermaid\n' + graph + '#+end_src\n');
  const { page, pageErrors } = await fresh('desk');
  const assetPath = '/__/static/js/mermaid.min.js';
  const eagerRequests = await page.evaluate(
    `performance.getEntriesByType('resource').filter((entry) => new URL(entry.name).pathname === ${JSON.stringify(assetPath)}).length`
  );
  const requests = new Map();
  const responses = [];
  const failed = [];
  const jsErrors = [];
  page.on('Network.requestWillBeSent', (params, sid) => {
    if (sid !== page.sessionId || params.request.url !== BASE + assetPath) return;
    requests.set(params.requestId, { id: params.requestId, finished: false });
  });
  page.on('Network.responseReceived', (params, sid) => {
    if (sid !== page.sessionId || !requests.has(params.requestId)) return;
    const response = params.response;
    const header = Object.entries(response.headers).find(([name]) => name.toLowerCase() === 'content-type');
    const record = requests.get(params.requestId);
    Object.assign(record, {
      status: response.status,
      contentType: header ? String(header[1]).split(';')[0].trim().toLowerCase() : null,
      type: params.type,
      fromCache: !!response.fromDiskCache || !!response.fromServiceWorker,
    });
    responses.push(record);
  });
  page.on('Network.loadingFinished', (params, sid) => {
    if (sid === page.sessionId && requests.has(params.requestId)) {
      requests.get(params.requestId).finished = true;
    }
  });
  page.on('Network.loadingFailed', (params, sid) => {
    if (sid === page.sessionId && requests.has(params.requestId)) failed.push(params.errorText);
  });
  page.on('Runtime.consoleAPICalled', (params, sid) => {
    if (sid === page.sessionId && params.type === 'error') {
      jsErrors.push(params.args.map((arg) => arg.description || arg.value || arg.type).join(' '));
    }
  });
  page.on('Log.entryAdded', (params, sid) => {
    if (sid === page.sessionId && params.entry.source === 'javascript' && params.entry.level === 'error') {
      jsErrors.push(params.entry.text);
    }
  });
  await page.send('Log.enable');
  await page.send('Network.setCacheDisabled', { cacheDisabled: true });

  const diagramState = (scope) => page.evaluate(`(() => {
    const svg = document.querySelector(${JSON.stringify(scope + ' pre.mermaid svg')});
    if (!svg) return null;
    const nodes = [...svg.querySelectorAll('g.node')].map((node) => node.textContent.trim());
    const edgeLabels = [...svg.querySelectorAll('.edgeLabel')].map((label) => label.textContent.trim()).filter(Boolean);
    const edges = [...svg.querySelectorAll('.edgePaths path')].map((edge) => {
      const marker = (edge.getAttribute('marker-end') || '').match(/#([^)'"]+)/);
      const arrow = marker && svg.querySelector('[id="' + marker[1] + '"] path');
      return { length: edge.getTotalLength(), arrow: !!arrow };
    });
    const bounds = svg.getBoundingClientRect();
    return { nodes, edgeLabels, edges, visible: bounds.width > 0 && bounds.height > 0 };
  })()`);
  const validDiagram = (state) => state && state.visible &&
    state.nodes.length === 2 && state.nodes.includes('Alpha') && state.nodes.includes('Omega') &&
    state.edgeLabels.includes('connects') && state.edges.length === 1 &&
    state.edges[0].length > 0 && state.edges[0].arrow;

  await page.click('.desk-row[title="diagram.md"]');
  const fragment = await waitFor(async () => {
    const state = await diagramState('.desk-content');
    return validDiagram(state) && state;
  }, 'Markdown fragment labeled Mermaid SVG', 15000);
  await waitFor(() => responses.some((response) => response.finished), 'Mermaid HTTP transfer');
  const fragmentRequests = requests.size;
  const fragmentFetches = fragCounts['/diagram.md'] || 0;

  await page.goto(BASE + '/diagram.org');
  await waitFor(
    () => page.evaluate("location.pathname === '/diagram.org' && document.body.classList.contains('cb-doc-page')"),
    'Org document committed'
  );
  const fullPage = await waitFor(async () => {
    const state = await diagramState('.cb-doc');
    return validDiagram(state) && state;
  }, 'Org full-page labeled Mermaid SVG', 15000);
  await waitFor(() => responses.length >= 2 && responses.every((response) => response.finished), 'Org Mermaid HTTP transfer');
  rec('M Mermaid lazy HTTP asset renders labeled SVG edges',
    eagerRequests === 0 && fragmentRequests === 1 && fragmentFetches === 1 &&
      requests.size === 2 && responses.length === 2 &&
      responses.every((response) => response.status === 200 && response.contentType === 'application/javascript' &&
        response.type === 'Script' && response.finished && !response.fromCache) &&
      failed.length === 0 && validDiagram(fragment) && validDiagram(fullPage) &&
      pageErrors.length === 0 && jsErrors.length === 0,
    'eager=' + eagerRequests + ' fragmentFetches=' + fragmentFetches +
      ' responses=' + JSON.stringify(responses) + ' failed=' + JSON.stringify(failed) +
      ' fragment=' + JSON.stringify(fragment) + ' fullPage=' + JSON.stringify(fullPage) +
      ' errors=' + JSON.stringify(pageErrors.concat(jsErrors)));
});

/* ---------- 收尾: 汇总 + 清理 ---------- */

try {
  const pass = results.filter((r) => r.pass).length;
  console.log('SUMMARY: ' + pass + '/' + results.length);
  if (scenarioFilter && results.length === 0) throw new Error('No matching scenario: ' + scenarioFilter);
  if (pass !== results.length) {
    results.filter((r) => !r.pass).forEach((r) => console.log('  FAILED: ' + r.name));
    process.exitCode = 1;
  }
} finally {
  try {
    browserCdp.close();
  } catch {
    /* 已关闭 */
  }
  try {
    cleanup();
  } catch (err) {
    console.error('WARN: cleanup failed: ' + (err && err.message ? err.message : String(err)));
  }
}
