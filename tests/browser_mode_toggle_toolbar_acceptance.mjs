// 统一顶部图标工具区与三视图/显示规则验收 — 确定性 CDP 浏览器验收.
//
// 手动调用 (非 cargo test), 自包含: 仅 Node 内置模块 + 系统 Chrome 的 CDP
// WebSocket; 自建临时 fixture, 自行启动 target/release/chapbook 并监听固定
// 测试端口, finally 清理 server/chrome/fixture; 任一断言失败以非零退出.
//
// 运行:
//   cargo build --release && node tests/browser_mode_toggle_toolbar_acceptance.mjs
//
// Chrome 定位: $CHROME_BIN 优先, 其次 ms-playwright / Chrome-for-Testing 已知
// 路径 (macOS 与 Linux) 与系统常见位置.
// 目录、显示规则、历史升级、独立阅读、搜索、无脚本与宽屏排版。
//
// 本脚本显式禁用 BackForwardCache (--disable-features) 以隔离确定性场景;
// 允许 BFCache 的 persisted pageshow 生命周期在 native-open 验收脚本中验证.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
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
        /* 导航中 */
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

  async close() {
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
  const root = mkdtempSync(join(tmpdir(), 'cb-mode-accept-fixture-'));
  writeFileSync(join(root, 'a.md'), '# A\n\npage a.\n\n## A-2\n\nmore.\n');
  writeFileSync(join(root, 'big.bin'), 'B'.repeat(4096));
  writeFileSync(join(root, 'leaf.md'), '# Leaf\n\nleaf page.\n');
  writeFileSync(join(root, '.hidden.txt'), 'hidden secret\n');
  mkdirSync(join(root, '.hiddendir'), { recursive: true });
  writeFileSync(join(root, '.hiddendir', 'secret.md'), '# Secret\n\nhidden dir page.\n');
  mkdirSync(join(root, 'adir', 'grand'), { recursive: true });
  writeFileSync(join(root, 'adir', 'child.md'), '# Child\n\nchild page.\n');
  writeFileSync(
    join(root, 'adir', 'reading.md'),
    '---\ntitle: An alternate document title\n---\n\n' +
      Array.from({ length: 60 }, (_, i) =>
        `## Section ${i + 1}\n\n${'Reading navigation preserves this paragraph. '.repeat(16)}\n\n`
      ).join('')
  );
  writeFileSync(join(root, 'adir', 'grand', 'leaf.md'), '# Leaf\n\nleaf page.\n');
  mkdirSync(join(root, 'emptydir'));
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
  for (const port of [7887, 7888, 7889]) {
    if (await probePort(port)) return port;
  }
  throw new Error('no free fixed test port (7887-7889)');
}

let server = null;
let chrome = null;
let chromeProfile = null;
let fixture = null;
let browserCdp = null;
let BASE = null;
let shutdownPromise = null;

// 等子进程真正退出 (收到 signal 后仍可能处于写入 profile 的关闭阶段).
function waitExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      resolve(child.exitCode !== null || child.signalCode !== null);
    }, timeoutMs);
    child.once('exit', onExit);
  });
}

// 确定性收尾: 关 CDP -> 终止并等待子进程 -> 删 profile/fixture. 幂等;
// 收尾自身失败只告警, 不掩盖真实断言错误.
function shutdown() {
  if (!shutdownPromise) {
    shutdownPromise = doShutdown().catch((err) => {
      console.error('WARN: shutdown failed: ' + (err && err.message ? err.message : String(err)));
    });
  }
  return shutdownPromise;
}

async function doShutdown() {
  if (browserCdp) {
    try {
      browserCdp.close();
    } catch {
      /* 已关闭 */
    }
    browserCdp = null;
  }
  if (server) {
    try {
      server.kill('SIGTERM');
    } catch {
      /* 已退出 */
    }
    if (!(await waitExit(server, 2000))) {
      try {
        server.kill('SIGKILL');
      } catch {
        /* 已退出 */
      }
      await waitExit(server, 2000);
    }
    server = null;
  }
  if (chrome) {
    try {
      chrome.kill('SIGTERM');
    } catch {
      /* 已退出 */
    }
    // Chrome 关闭阶段仍会写 profile: 等它真正退出后再删, 否则残留临时目录.
    if (!(await waitExit(chrome, 4000))) {
      try {
        chrome.kill('SIGKILL');
      } catch {
        /* 已退出 */
      }
      await waitExit(chrome, 2000);
    }
    chrome = null;
  }
  if (chromeProfile) {
    let lastErr = null;
    for (let i = 0; i < 20; i++) {
      try {
        rmSync(chromeProfile, { recursive: true, force: true });
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        await sleep(100);
      }
    }
    if (lastErr) {
      console.error('WARN: chrome profile cleanup failed (left for OS): ' + lastErr.message);
    }
    chromeProfile = null;
  }
  if (fixture) {
    try {
      rmSync(fixture, { recursive: true, force: true });
    } catch (err) {
      console.error('WARN: fixture cleanup failed (left for OS): ' + err.message);
    }
    fixture = null;
  }
}

// 进程退出兜底 (正常/失败路径已由 shutdown 收尾): 仅同步信号 + 尽力删除.
function cleanup() {
  if (server) {
    try {
      server.kill('SIGKILL');
    } catch {
      /* 已退出 */
    }
    server = null;
  }
  if (chrome) {
    try {
      chrome.kill('SIGKILL');
    } catch {
      /* 已退出 */
    }
    chrome = null;
  }
  if (chromeProfile) {
    try {
      rmSync(chromeProfile, { recursive: true, force: true });
    } catch {
      /* 退出兜底不重试 */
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
  shutdown().finally(() => process.exit(130));
});
process.on('SIGTERM', () => {
  shutdown().finally(() => process.exit(143));
});

/* ---------- 启动: fixture + server + chrome + CDP ---------- */

// 先解析外部前提 (二进制/Chrome), 再分配 fixture/server/chrome — 初始化失败
// 不留下需要回收的临时资源 (fixture 在 makeFixture 之前无占用).
const BIN = process.env.CB_BIN || join(import.meta.dirname, '..', 'target', 'release', 'chapbook');
if (!existsSync(BIN)) {
  throw new Error('missing ' + BIN + ' — run `cargo build --release` first');
}
const chromePath = findChrome();
if (!chromePath) {
  throw new Error('no Chrome found — set CHROME_BIN or install ms-playwright chromium');
}

// 启动步骤整体可失败: 任一步失败先确定性收尾 (server/chrome/profile/fixture)
// 再上报, 不用等进程退出兜底.
async function boot() {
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
  BASE = 'http://127.0.0.1:' + port;

  chromeProfile = mkdtempSync(join(tmpdir(), 'cb-mode-accept-chrome-'));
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
  browserCdp = new Cdp('ws://127.0.0.1:' + cdpPort + wsPath);
  await browserCdp.open();
}

try {
  await boot();
} catch (err) {
  await shutdown();
  throw err;
}

/* ---------- 通用场景工具 ---------- */

let activePage = null;

async function runScenario(name, fn) {
  let failure = null;
  try {
    await fn();
  } catch (err) {
    failure = err;
  } finally {
    if (activePage) {
      await activePage.close();
      activePage = null;
    }
  }
  if (failure) {
    // 断言失败: 先确定性收尾 (server/chrome/profile/fixture) 再上报.
    await shutdown();
    throw failure;
  }
}

async function fresh(width = 1280, height = 800, desk = false) {
  const { targetId } = await browserCdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browserCdp.send('Target.attachToTarget', {
    targetId,
    flatten: true,
  });
  const page = new Page(browserCdp, targetId, sessionId);
  activePage = page;
  const pageErrors = [];
  const onException = (params, sid) => {
    if (sid !== sessionId) return;
    const d = params.exceptionDetails;
    pageErrors.push('pageerror: ' + (d.exception ? d.exception.description : d.text));
  };
  page.on('Runtime.exceptionThrown', onException);
  await page.send('Runtime.enable');
  await page.send('Page.enable');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 0,
    mobile: false,
  });
  await page.send('Storage.clearDataForOrigin', {
    origin: BASE,
    storageTypes: 'local_storage',
  });
  // 旧视图的回归显式从列表进入，通过书桌菜单切换。
  await page.goto(BASE + '/');
  await waitFor(() => page.evaluate("!!document.querySelector('#desk-more')"), 'desk entry');
  if (desk) return { page, pageErrors };
  await page.click('#desk-more');
  await page.click('[data-view="list"]');
  await waitFor(() => page.evaluate("!!document.querySelector('#cb-view-list') && history.state?.cb.view === 'list'"), 'list handoff');
  return { page, pageErrors };
}

/* ---------- 界面/状态查询与交互工具 ---------- */

async function waitFor(fn, label = '?', timeoutMs = 10000, step = 50) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      /* 元素/状态未就绪 */
    }
    await sleep(step);
  }
  throw new Error('waitFor timeout: ' + label);
}

// 下一次整页 load (点击/按键触发导航前注册; 未导航则超时失败).
function waitForLoad(page, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      page.cdp.remove('Page.loadEventFired', h);
      reject(new Error('load event timeout'));
    }, timeoutMs);
    const h = (params, sid) => {
      if (sid !== page.sessionId) return;
      clearTimeout(timer);
      page.cdp.remove('Page.loadEventFired', h);
      resolve();
    };
    page.on('Page.loadEventFired', h);
  });
}

async function pressKey(page, key, code, vk, text) {
  const keyDown = {
    type: 'keyDown',
    key,
    code,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
  };
  // 字符键必须带 text 才走真实输入默认行为; 视图切换自身不依赖 text.
  if (text !== undefined) {
    keyDown.text = text;
    keyDown.unmodifiedText = text;
  }
  await page.send('Input.dispatchKeyEvent', keyDown);
  await page.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key,
    code,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
  });
}

// 完整 UI/状态快照: 视图按下态、隐藏开关、排序入口、页面语义、URL/历史、偏好.
const uiState = (page) =>
  page.evaluate(
    '(() => { const views = {}; document.querySelectorAll("[data-cb-view]").forEach((el) => { views[el.getAttribute("data-cb-view")] = { pressed: el.getAttribute("aria-pressed"), disabled: el.getAttribute("aria-disabled"), label: el.getAttribute("aria-label"), tag: el.tagName }; }); const toggle = document.querySelector("[data-cb-hidden-toggle]"); const sort = document.querySelector("details.cb-sort"); const cur = sort ? sort.querySelector("[data-cb-sort][aria-current=true]") : null; return { path: location.pathname, search: location.search, len: history.length, treeMode: !!document.querySelector("#cb-tree-nav,[data-cb-view=tree],.cb-tree,.cb-tree-resizer"), views, hidden: toggle ? { tag: toggle.tagName, pressed: toggle.getAttribute("aria-pressed"), disabled: toggle.getAttribute("aria-disabled"), href: toggle.getAttribute("href") } : null, sortDisabled: sort ? sort.getAttribute("aria-disabled") : null, sortCount: sort ? sort.querySelectorAll("[data-cb-sort]").length : -1, sortCurrent: cur ? cur.getAttribute("data-cb-sort") : null, surface: document.body.dataset.cbSurface, sort: document.body.dataset.cbSort, hiddenRule: document.body.dataset.cbHidden, query: document.body.dataset.cbQuery === undefined ? null : document.body.dataset.cbQuery, marker: window.__docMarker === undefined ? null : window.__docMarker, hiddenPref: localStorage.getItem("cb-hidden"), sortPref: localStorage.getItem("cb-sort"), viewPref: localStorage.getItem("cb-browse-view"), legacyMode: localStorage.getItem("cb-mode"), legacyView: localStorage.getItem("cb-view") }; })()'
  );

// 行条目顺序 (目录表) — data-native-path-encoded 序列.
const rowOrder = (page) =>
  page.evaluate(
    '[...document.querySelectorAll("tr.cb-row[data-browser-entry]")].map((el) => el.getAttribute("data-native-path-encoded"))'
  );

/* ---------- 无 JS 工具 (脚本执行禁用后仅 DOM/Input/Page 域可用) ---------- */

async function noJsHtml(page) {
  await page.send('DOM.enable');
  const { root } = await page.send('DOM.getDocument', { depth: 1 });
  const { outerHTML } = await page.send('DOM.getOuterHTML', { nodeId: root.nodeId });
  return outerHTML;
}

async function noJsBox(page, selector) {
  const { root } = await page.send('DOM.getDocument', { depth: 1 });
  const { nodeId } = await page.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error('noJs: no element for ' + selector);
  const { model } = await page.send('DOM.getBoxModel', { nodeId });
  const c = model.content;
  return {
    nodeId,
    x: (c[0] + c[2] + c[4] + c[6]) / 4,
    y: (c[1] + c[3] + c[5] + c[7]) / 4,
  };
}

async function noJsClick(page, selector) {
  const { x, y } = await noJsBox(page, selector);
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}

async function noJsUrl(page) {
  const { currentIndex, entries } = await page.send('Page.getNavigationHistory');
  return entries[currentIndex].url;
}

async function noJsGoto(page, url) {
  const loaded = waitForLoad(page);
  await page.send('Page.navigate', { url });
  await loaded;
  await sleep(200);
}

async function noJsWaitLoadAfter(page, action) {
  const loaded = waitForLoad(page);
  await action();
  await loaded;
  await sleep(200);
}

/* =====================================================================
 * T1 从书桌切到列表，沿用默认显示规则，不写排序与隐藏偏好。
 * ===================================================================== */
await runScenario('Desk: real refresh, modes, reader and stale content', async () => {
  const { page, pageErrors } = await fresh(1320, 820, true);
  const check = async (expression, name) => {
    if (!await page.evaluate(expression)) throw new Error('Desk: ' + name);
  };
  const until = (expression, name) => waitFor(() => page.evaluate(expression), name);
  const row = path => `.desk-list [data-native-path-encoded="${path}"]`;
  await until(`!!document.querySelector('${row('a.md')}')`, 'desk ready');
  await check(`document.querySelector('.desk-files').offsetWidth === 360 &&
    document.querySelector('.desk-row').offsetHeight === 30 &&
    !document.querySelector('.desk-content .cb-doc') && !localStorage.length &&
    history.state.cb.view === 'desk' && !document.querySelector('meta[name="cb-native-open-token"]')`, 'defaults');
  await page.click(row('a.md'));
  await until(`document.querySelectorAll('.paper-fold').length === 2`, 'folds');
  await page.click('h2 .paper-fold');
  await page.click('h1 .paper-fold');
  await page.click('h1 .paper-fold');
  await check(`document.querySelector('h2 .paper-fold').ariaExpanded === 'false' &&
    getComputedStyle(document.querySelector('.cb-paper')).fontSize === '17px'`, 'nested fold');
  await page.click('.paper-bar summary');
  await page.evaluate(`(() => {
    const size = document.querySelector('.paper-options [name=size]');
    size.value = '20px'; size.dispatchEvent(new Event('change'));
    window.firstDoc = document.querySelector('.cb-paper');
  })()`);
  await page.click('.paper-bar summary');
  await page.click(row('adir'));
  await until(`!!document.querySelector('${row('adir/child.md')}')`, 'child directory');
  await page.click('#desk-up');
  await until(`!!document.querySelector('${row('a.md')}')`, 'parent');
  await page.click('#desk-filter');
  await page.send('Input.insertText', { text: 'a.md' });
  writeFileSync(join(fixture, 'v12.txt'), 'sample');
  writeFileSync(join(fixture, 'v2.txt'), 'sample');
  writeFileSync(join(fixture, 'a.md'), '# B\n\npage b.\n\n## B-2\n\nmore.\n');
  await page.click('#desk-refresh');
  await until(`document.querySelector('#desk-new').innerText === '新增 2' &&
    !document.querySelector('#desk-update').hidden`, 'two new and overwrite');
  await check(`firstDoc.isConnected && firstDoc.textContent.includes('page a.') &&
    getComputedStyle(firstDoc).fontSize === '20px' &&
    document.querySelector('h2 .paper-fold').ariaExpanded === 'false'`, 'reading retained');
  await page.click('#desk-new');
  await check(`document.querySelector('.desk-target').title === 'v2.txt'`, 'natural order');
  await page.click('#desk-next');
  for (const mode of ['only', 'float']) {
    await page.click('#desk-more');
    await page.click('#desk-modes');
    await page.click(`[data-mode="${mode}"]`);
    await check(`document.querySelector('.desk-target').title === 'v12.txt' &&
      localStorage.getItem('cb-new-mode') === '${mode}'`, 'retain target');
  }
  await check(`document.querySelectorAll('.desk-recent .desk-row').length === 2`, 'float');
  await page.click('#desk-close-float');
  await check(`document.querySelectorAll('.desk-list .desk-row').length === 1 &&
    document.querySelector('#desk-filter').value === 'a.md' && firstDoc.isConnected`, 'exit');
  await page.click('#desk-update button');
  await until(`document.querySelector('.cb-paper')?.textContent.includes('page b.')`, 'reload');
  await page.goto(BASE + '/');
  await until(`!!document.querySelector('${row('a.md')}')`, 'reopen');
  await page.click('#desk-more');
  await check(`document.querySelector('#desk-modes span').textContent === '浮层速览' &&
    document.querySelector('#desk-new').hidden`, 'mode without additions');
  rec('Desk: real refresh, modes, reader and stale content', pageErrors.length === 0, JSON.stringify(pageErrors));
  rmSync(join(fixture, 'v12.txt'));
  rmSync(join(fixture, 'v2.txt'));
  writeFileSync(join(fixture, 'a.md'), '# A\n\npage a.\n\n## A-2\n\nmore.\n');
});

await runScenario('Desk: reading parent, sandboxed HTML and PDF entry', async () => {
  writeFileSync(join(fixture, 'adir', 'notes.htm'), '<h1>notes</h1>');
  writeFileSync(join(fixture, 'adir', 'notes.pdf'), '%PDF-1.4\n%%EOF');
  const { page, pageErrors } = await fresh(1280, 800, true);
  await page.goto(BASE + '/adir/reading.md');
  await page.click('[data-cb-reading-parent]');
  await waitFor(() => page.evaluate(`location.pathname === '/adir' &&
    history.state?.cb.view === 'desk' && history.state.cb.opened === null &&
    !localStorage.getItem('cb-browse-view') && !!document.querySelector('.desk-empty') &&
    document.querySelector('.desk-target')?.title === 'reading.md'`), 'default desk locate');
  await page.click('.desk-row[title="notes.htm"]');
  await waitFor(() => page.evaluate(`document.querySelector('.cb-html-frame')?.sandbox.value === 'allow-scripts' &&
    document.querySelector('#desk-open').href.endsWith('/adir/notes.htm?raw=1')`), 'sandbox and original');
  await page.click('#desk-source');
  await waitFor(() => page.evaluate(`document.querySelector('.desk-content pre')?.textContent.includes('<h1>notes</h1>')`), 'HTML source');
  await page.click('.desk-row[title="notes.pdf"]');
  const pdf = await page.evaluate(`(() => {
    const open = document.querySelector('#desk-open');
    return open.target === '_blank' && open.href.endsWith('/adir/notes.pdf?raw=1') &&
      (navigator.pdfViewerEnabled ? document.querySelector('.desk-pdf')?.src === open.href :
        document.querySelector('.desk-content').textContent.includes('不支持内嵌 PDF'));
  })()`);
  rec('Desk: reading parent, sandboxed HTML and PDF entry', pdf && pageErrors.length === 0, JSON.stringify(pageErrors));
  rmSync(join(fixture, 'adir', 'notes.htm'));
  rmSync(join(fixture, 'adir', 'notes.pdf'));
});

await runScenario('Legacy directory history survives reload and hard reload without changing another tab’s choice', async () => {
  const { page, pageErrors } = await fresh(1280, 800, true);
  await page.goto(BASE + '/adir/grand?sort=Size:Desc&hidden=1');
  const before = await page.evaluate(`(() => {
    localStorage.setItem('cb-browse-view','grid');
    history.replaceState({cb:{...history.state.cb,view:'tree',selected:'adir/grand/leaf.md'}},'');
    return {length:history.length,url:location.href};
  })()`);
  for (const ignoreCache of [false, true]) {
    const load = waitForLoad(page);
    await page.send('Page.reload', { ignoreCache });
    await load;
    await waitFor(() => page.evaluate(`!!document.querySelector('.desk-target[title="leaf.md"],#cb-tree-nav')`), 'restored');
    const ok = await page.evaluate(`history.state.cb.view === 'desk' && !('token' in history.state.cb) && history.state.cb.opened === null &&
      document.querySelector('.desk-target')?.title === 'leaf.md' && !!document.querySelector('.desk-empty') &&
      document.querySelector('#desk-sort').value === 'Size:Desc' &&
      document.querySelector('#desk-hidden').getAttribute('aria-pressed') === 'true' &&
      !document.querySelector('#cb-tree-nav,meta[name="cb-native-open-token"],[data-cb-action="native"]') &&
      localStorage.getItem('cb-browse-view') === 'grid' && history.length === ${before.length} &&
      location.href === ${JSON.stringify(before.url)}`);
    if (!ignoreCache) await page.evaluate(`history.replaceState({cb:{...history.state.cb,token:'extra'}},'')`);
    if (!ok || pageErrors.length) throw Error('legacy directory did not become a single-layer desk: ' + pageErrors);
  }
  rec('Legacy directory: selected only, rules and preferences independent', true, before.url);
});

await runScenario('Legacy reading item reopens the encoded file, not a directory request', async () => {
  const { page, pageErrors } = await fresh();
  const name = 'en + #%.md';
  const path = 'adir/en%20%2B%20%23%25.md';
  writeFileSync(join(fixture, 'adir', name), '# Original\n\nEncoded identity.\n');
  await page.goto(BASE + '/' + path + '?sort=Size:Desc&hidden=1#original');
  const before = await page.evaluate(`(() => {
    history.replaceState({cb:{...history.state.cb, view:'tree', scroll:null, selected:'a.md'}},'');
    return history.length;
  })()`);
  await page.send('Page.reload');
  await waitFor(() => page.evaluate(`location.pathname === '/adir' && history.state.cb.view === 'desk' &&
    document.querySelector('.desk-content')?.textContent.includes('Encoded identity.')`), 'upgraded file');
  const ok = await page.evaluate(`history.length === ${before} && history.state.cb.opened === '${path}' &&
    history.state.cb.selected === '${path}' && location.hash === '#original' &&
    history.state.cb.sort === 'Size:Desc' && history.state.cb.hidden === 1 &&
    localStorage.getItem('cb-browse-view') === 'list' && !document.querySelector('meta[name="cb-native-open-token"]') &&
    performance.getEntriesByType('resource').every(e=>!e.name.includes('/__/tree/${path}'))`);
  rec('Legacy reading restores the original file', ok && !pageErrors.length, pageErrors);
});

await runScenario('Desk popstate and persisted pageshow normalize only the current entry', async () => {
  const { page, pageErrors } = await fresh(1280, 800, true);
  const len = await page.evaluate(`(() => {
    history.replaceState({cb:{...history.state.cb,view:'tree',selected:'adir',opened:'adir',openedKind:'directory'}},'');
    return history.length;
  })()`);
  await page.click('.desk-row[title="a.md"]');
  await waitFor(() => page.evaluate(`!!document.querySelector('.desk-content .cb-paper')`), 'a.md');
  await page.evaluate('history.back()');
  await waitFor(() => page.evaluate(`history.state.cb.view === 'desk' && history.state.cb.opened === null &&
    !!document.querySelector('.desk-empty .desk-target[title="adir"]')`), 'directory is not an opened file');
  await page.evaluate('history.forward()');
  await waitFor(() => page.evaluate(`!!document.querySelector('.desk-content .cb-paper')`), 'forward file');
  const ok = await page.evaluate(`(() => {
    const paper = document.querySelector('.desk-content .cb-paper');
    history.replaceState({cb:{...history.state.cb,view:'tree',selected:'adir',token:'untrusted'}},'');
    dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));
    return history.length === ${len + 1} && history.state.cb.view === 'desk' && !('token' in history.state.cb) &&
      history.state.cb.opened === 'a.md' && history.state.cb.selected === 'adir' && paper.isConnected &&
      !document.querySelector('[data-cb-action="native"],#cb-tree-nav');
  })()`);
  rec('Desk history with independent selection and open file', ok && !pageErrors.length, pageErrors);
});

await runScenario('Mismatched or malformed snapshots cannot redirect a trusted page', async () => {
  const { page, pageErrors } = await fresh();
  for (const extra of [{ path:'adir' }, { opened:'//invalid',openedKind:'reading' },
    { opened:'bad%2Fname',openedKind:'reading' }, { surface:'reading' }, { v:2 }]) {
    await page.evaluate(`history.replaceState({cb:{...history.state.cb,view:'tree',...${JSON.stringify(extra)}}},'')`);
    const loaded = waitForLoad(page);
    await page.send('Page.reload');
    await loaded;
    if (!await page.evaluate(`history.state.cb.view === 'list' && location.pathname === '/' &&
      history.state.cb.opened === null && localStorage.getItem('cb-browse-view') === 'list'`)) throw Error('bad history restored');
  }
  rec('Invalid legacy snapshots ignored', !pageErrors.length, pageErrors);
});

await runScenario('Legacy view preferences are read-only, new keys win', async () => {
  const { page, pageErrors } = await fresh(1280, 800, true);
  for (const [view, mode, legacy, expected] of [
    ['tree', null, 'grid', 'desk'], [null, 'tree', 'grid', 'desk'],
    ['grid', 'tree', 'list', 'grid'], ['list', 'tree', null, 'list'],
    [null, 'dir', 'grid', 'grid'], ['bad', null, 'list', 'list'],
  ]) {
    const prefs = await page.evaluate(`(() => {
      const keys = ['cb-browse-view','cb-mode','cb-view'];
      ${JSON.stringify([view,mode,legacy])}.forEach((v,i) => v === null ? localStorage.removeItem(keys[i]) : localStorage.setItem(keys[i],v));
      return JSON.stringify(localStorage);
    })()`);
    await page.goto(BASE + '/adir?case=' + encodeURIComponent(prefs));
    await waitFor(() => page.evaluate(`history.state?.cb.view === '${expected}' &&
      !!document.querySelector('${expected === 'desk' ? '.desk-row' : '#cb-view-' + expected + ':not([hidden])'}')`), 'cold ' + expected);
    if (await page.evaluate('JSON.stringify(localStorage)') !== prefs) throw Error('cold load rewrote preferences');
  }
  rec('legacy preference precedence', !pageErrors.length, pageErrors);
});

await runScenario('Desk: storage denied and TOC breakpoint', async () => {
  const { page, pageErrors } = await fresh(1280, 800, true);
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `Object.defineProperty(window, 'localStorage', {
    get() { throw new DOMException('denied', 'SecurityError'); }
  })` });
  await page.goto(BASE + '/?hidden=0');
  await waitFor(() => page.evaluate(`!!document.querySelector('.desk-row[title="a.md"]')`), 'desk without storage');
  await page.click('.desk-row[title="a.md"]');
  await waitFor(() => page.evaluate(`!!document.querySelector('.desk-content .cb-paper') &&
    history.state.cb.selected === 'a.md'`), 'desk selection without storage');
  for (const width of [1100, 1280]) {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height: 800, mobile: false, deviceScaleFactor: 1 });
    await sleep(100);
  }
  await page.click("#desk-more");
  await page.click('#desk-hidden');
  await waitFor(() => page.evaluate(`!!document.querySelector('.desk-row[title=".hidden.txt"]') &&
    history.state.cb.hidden === 1 && !!document.querySelector('.desk-content .cb-paper')`), 'rules without storage');
  rec('Desk: storage denied and TOC breakpoint', pageErrors.length === 0, JSON.stringify(pageErrors));
});

await runScenario('T1 list chosen from desk: default sort and visibility without writing rules', async () => {
  const { page, pageErrors } = await fresh();
  const s = await uiState(page);
  const ok =
    s.surface === 'directory' &&
    s.sort === 'Name:Asc' &&
    s.hiddenRule === '0' &&
    s.views.list.pressed === 'true' &&
    !s.views.tree &&
    s.views.grid.pressed === 'false' &&
    s.views.grid.disabled !== 'true' &&
    s.hidden &&
    s.hidden.pressed === 'false' &&
    typeof s.hidden.href === 'string' &&
    s.hidden.href.includes('hidden=1') &&
    s.sortCount === 12 &&
    s.sortCurrent === 'Name:Asc' &&
    s.viewPref === 'list' &&
    s.sortPref === null &&
    s.hiddenPref === null &&
    pageErrors.length === 0;
  rec(
    'T1 list chosen from desk: default sort and visibility without writing rules',
    ok,
    JSON.stringify({ s, errors: pageErrors })
  );
});


await runScenario('T2 list to desk to grid: replace in place, trusted reload on exit', async () => {
  const { page, pageErrors } = await fresh();
  const before = await uiState(page);
  await page.click('.cb-desk-link');
  await waitFor(() => page.evaluate(`!!document.querySelector('.desk-row')`), 'desk switch');
  const desk = await uiState(page);
  const absent = await page.evaluate(`!document.querySelector('[data-view="tree"],#cb-tree-nav,meta[name="cb-native-open-token"]')`);
  await page.click('#desk-more');
  const loaded = waitForLoad(page);
  await page.click('[data-view="grid"]');
  await loaded;
  const grid = await uiState(page);
  await page.evaluate("window.__docMarker = 'T2'");
  await page.click('[data-cb-view="list"]');
  const list = await uiState(page);
  rec('T2 list to desk to grid to list', absent && desk.viewPref === 'desk' && grid.views.grid.pressed === 'true' &&
    list.marker === 'T2' && list.views.list.pressed === 'true' && [desk, grid, list].every(s =>
      s.len === before.len && s.path === before.path && s.search === before.search && !s.treeMode) && !pageErrors.length,
    JSON.stringify({ before, desk, grid, list, pageErrors }));
});

await runScenario('T3 v cycles list->grid->list; editable focus keeps literal v', async () => {
  const { page, pageErrors } = await fresh();
  await page.goto(BASE + '/?sort=Name:Asc&hidden=0');
  await page.evaluate("window.__docMarker = 'T3'");
  await pressKey(page, 'v', 'KeyV', 86);
  await sleep(250);
  const grid = await uiState(page);
  await pressKey(page, 'v', 'KeyV', 86);
  const list = await uiState(page);
  // 整页 handoff 后先等 JS 初始化完成 (hidden 开关 href 被规范化成根相对
  // 路径是初始化已执行的标志), 否则按键守卫可能尚未安装而空过.
  await waitFor(
    () =>
      page.evaluate(
        "(() => { const t = document.querySelector('[data-cb-hidden-toggle]'); return !!t && (t.getAttribute('href') || '').startsWith('/'); })()"
      ),
    'list page app ready'
  );
  // 搜索框聚焦: 真实按键 v 原样输入, 不切换视图 (可编辑目标守卫).
  await page.evaluate("document.querySelector('#cb-search-q').focus()");
  await pressKey(page, 'v', 'KeyV', 86, 'v');
  await sleep(200);
  const editable = await page.evaluate(
    '({ value: document.querySelector("#cb-search-q").value, active: document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : null, treeMode: !!document.querySelector("#cb-tree-nav,[data-cb-view=tree],.cb-tree,.cb-tree-resizer"), grid: document.getElementById("cb-view-grid") ? !document.getElementById("cb-view-grid").hidden : null })'
  );
  // 修饰键组合 (Ctrl+v) 不触发视图切换 (非可编辑焦点下验证).
  await page.evaluate("document.activeElement.blur(); document.body.focus();");
  await page.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'v',
    code: 'KeyV',
    windowsVirtualKeyCode: 86,
    nativeVirtualKeyCode: 86,
    modifiers: 2,
  });
  await page.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'v',
    code: 'KeyV',
    windowsVirtualKeyCode: 86,
    nativeVirtualKeyCode: 86,
    modifiers: 2,
  });
  await sleep(200);
  const modifier = await uiState(page);
  const ok =
    grid.views.grid.pressed === 'true' &&
    grid.marker === 'T3' &&
    grid.treeMode === false &&
    list.marker === 'T3' &&
    list.treeMode === false &&
    list.views.list.pressed === 'true' &&
    editable.value === 'v' &&
    editable.active === 'cb-search-q' &&
    editable.treeMode === false &&
    editable.grid === false &&
    modifier.treeMode === false &&
    modifier.views.list.pressed === 'true' &&
    modifier.views.grid.pressed === 'false' &&
    pageErrors.length === 0;
  rec(
    'T3 v cycles list->grid->list; editable focus keeps literal v',
    ok,
    JSON.stringify({ grid, list, editable, modifier, errors: pageErrors })
  );
});

/* =====================================================================
 * T4 隐藏开关: 同历史项内更新规则/URL/偏好 (fetch 后选择性安装, 不整页导航);
 *    已打开的文件预览保持同一活动文档 (不重转换, 不重新 fetch fragment).
 * ===================================================================== */
await runScenario('T4 hidden toggle: same-entry rules/history/pref update, live opened document preserved without navigation or fragment refetch', async () => {
  const { page, pageErrors } = await fresh();
  const before = await uiState(page);
  const requests = [];
  page.on('Network.requestWillBeSent', (params, sid) => {
    if (sid !== page.sessionId) return;
    requests.push({ url: params.request.url, type: params.type });
  });
  await page.send('Network.enable');

  // 显示隐藏项: 点文件行 (标记活动文档) 后隐藏再显示, 文档必须保持同一 DOM.
  await page.click('[data-cb-hidden-toggle]');
  await waitFor(
    () => page.evaluate("!!document.querySelector('tr.cb-row[data-native-path-encoded=\".hidden.txt\"]')"),
    'hidden row shown'
  );
  await sleep(200);
  const shown = await uiState(page);
  const shownUrls = requests.map((r) => r.url);
  await page.click('tr.cb-row[data-native-path-encoded=".hidden.txt"] [data-cb-action="preview"]');
  await waitFor(
    () =>
      page.evaluate(
        "(() => { const c = document.getElementById('cb-preview-content'); return !!c && c.textContent.includes('hidden secret'); })()"
      ),
    'hidden preview open'
  );
  const marked = await page.evaluate(
    "(() => { const doc = document.querySelector('#cb-preview-content .cb-doc'); if (!doc) return false; doc.setAttribute('data-test-live-doc', 'T4'); window.__liveDoc = doc; return true; })()"
  );
  const fragFetches = () => requests.filter((r) => r.url.includes('/.hidden.txt?') && r.url.includes('fragment=1')).length;
  const docNavigations = () => requests.filter((r) => r.type === 'Document').length;
  const fragBefore = fragFetches();
  const navigationsBefore = docNavigations();

  await page.click('[data-cb-hidden-toggle]');
  await waitFor(
    () => page.evaluate("!document.querySelector('tr.cb-row[data-native-path-encoded=\".hidden.txt\"]')"),
    'hidden row gone'
  );
  await sleep(250);
  const hiddenAgain = await uiState(page);
  const live = await page.evaluate(
    "(() => { const doc = document.querySelector('#cb-preview-content .cb-doc'); return { sameNode: !!doc && doc === window.__liveDoc, marker: doc ? doc.getAttribute('data-test-live-doc') : null, text: doc ? doc.textContent.includes('hidden secret') : false, hidden: (document.getElementById('cb-preview') || {}).hidden }; })()"
  );
  const ok =
    marked &&
    before.len === shown.len &&
    shown.len === hiddenAgain.len &&
    shown.hidden.pressed === 'true' &&
    shown.search.includes('hidden=1') &&
    shown.hiddenPref === '1' &&
    hiddenAgain.hidden.pressed === 'false' &&
    !hiddenAgain.search.includes('hidden=1') &&
    hiddenAgain.hiddenPref === '0' &&
    live.sameNode &&
    live.marker === 'T4' &&
    live.text === true &&
    live.hidden === false &&
    fragFetches() === fragBefore &&
    docNavigations() === navigationsBefore &&
    pageErrors.length === 0;
  rec(
    'T4 hidden toggle: same-entry rules/history/pref update, live opened document preserved without navigation or fragment refetch',
    ok,
    JSON.stringify({ before, shown, hiddenAgain, live, fragBefore, fragAfter: fragFetches(), navigationsBefore, navigationsAfter: docNavigations(), shownUrls, errors: pageErrors })
  );
});

/* =====================================================================
 * T5 排序入口: 12 项 + 当前项 aria-current; Size:Desc 同历史项内生效
 *    (URL/history/偏好/条目顺序/当前项一致).
 * ===================================================================== */
await runScenario('T5 keyboard sort: Size:Desc updates URL/history/pref/order in the same entry', async () => {
  const { page, pageErrors } = await fresh();
  await page.goto(BASE + '/?sort=Name:Asc&hidden=0');
  const before = await uiState(page);
  await page.click('#cb-search-q');
  for (let i = 0; i < 5; i++) await pressKey(page, 'Tab', 'Tab', 9);
  await waitFor(() => page.evaluate("document.activeElement.matches('summary[data-cb-sort-summary]')"), 'sort summary keyboard focus');
  await pressKey(page, 'Enter', 'Enter', 13, '\r');
  await waitFor(() => page.evaluate("document.querySelector('details.cb-sort').open"), 'sort menu keyboard open');
  for (let i = 0; i < 6; i++) await pressKey(page, 'Tab', 'Tab', 9);
  await waitFor(() => page.evaluate("document.activeElement.dataset.cbSort === 'Size:Desc'"), 'sort direction keyboard focus');
  await pressKey(page, 'Enter', 'Enter', 13, '\r');
  await waitFor(() => page.evaluate("location.search.includes('sort=Size')"), 'sort applied to URL');
  await sleep(250);
  const after = await uiState(page);
  const order = await rowOrder(page);
  const big = order.indexOf('big.bin');
  const md = order.indexOf('a.md');
  const ok =
    before.sortCount === 12 &&
    before.sortCurrent === 'Name:Asc' &&
    before.len === after.len &&
    after.sortCurrent === 'Size:Desc' &&
    after.search.includes('sort=Size') &&
    after.search.includes('hidden=0') &&
    after.sortPref === 'Size:Desc' &&
    big !== -1 &&
    md !== -1 &&
    big < md &&
    pageErrors.length === 0;
  rec(
    'T5 keyboard sort: Size:Desc updates URL/history/pref/order in the same entry',
    ok,
    JSON.stringify({ before, after, order, errors: pageErrors })
  );
});

/* =====================================================================
 * T5b 已打开文档 × 列表/网格 × 排序/隐藏: 同历史项内列表内容更新, 活动文档
 *     保持同一 DOM/内容/identity, 文档 fragment 请求数不增加, 零整页导航.
 * ===================================================================== */
await runScenario('T5b opened document: sort and hidden changes update listing in place for list and grid without refetching the live document', async () => {
  const { page, pageErrors } = await fresh();
  await page.goto(BASE + '/?sort=Name:Asc&hidden=0');
  const requests = [];
  page.on('Network.requestWillBeSent', (params, sid) => {
    if (sid !== page.sessionId) return;
    requests.push({ url: params.request.url, type: params.type });
  });
  await page.send('Network.enable');
  const docFragFetches = () =>
    requests.filter((r) => r.url.includes('/a.md?') && r.url.includes('fragment=1')).length;
  const docNavigations = () => requests.filter((r) => r.type === 'Document').length;
  const liveDoc = () =>
    page.evaluate(
      "(() => { const doc = document.querySelector('#cb-preview-content .cb-doc'); return { sameNode: !!doc && doc === window.__liveDoc, marker: doc ? doc.getAttribute('data-test-live-doc') : null, text: doc ? doc.textContent.includes('page a') : false, hidden: (document.getElementById('cb-preview') || {}).hidden }; })()"
    );

  // list: 打开 a.md 预览 (活动文档)
  await page.click('tr.cb-row[data-native-path-encoded="a.md"] [data-cb-action="preview"]');
  await waitFor(
    () => page.evaluate("(() => { const c = document.getElementById('cb-preview-content'); return !!c && c.textContent.includes('page a'); })()"),
    'list preview open'
  );
  const marked = await page.evaluate(
    "(() => { const doc = document.querySelector('#cb-preview-content .cb-doc'); if (!doc) return false; doc.setAttribute('data-test-live-doc', 'T5b'); window.__liveDoc = doc; return true; })()"
  );
  const listFragBefore = docFragFetches();
  const listNavBefore = docNavigations();
  await page.evaluate("window.__docMarker = 'list'");
  // 排序 (list): 列表顺序更新, 文档保持 live
  await page.click('summary[data-cb-sort-summary]');
  await sleep(150);
  await page.evaluate("document.querySelector('details.cb-sort').open = true");
  await page.click('[data-cb-sort="Size:Desc"]');
  await waitFor(
    () => page.evaluate("(() => { const rows = [...document.querySelectorAll('tr.cb-row[data-browser-entry]')].map((el) => el.getAttribute('data-native-path-encoded')); const b = rows.indexOf('big.bin'); const m = rows.indexOf('a.md'); return b !== -1 && m !== -1 && b < m; })()"),
    'list reordered by Size:Desc'
  );
  // 隐藏 (list): 点文件出现/隐藏, 文档保持 live
  await page.click('[data-cb-hidden-toggle]');
  await waitFor(
    () => page.evaluate("!!document.querySelector('tr.cb-row[data-native-path-encoded=\".hidden.txt\"]')"),
    'list hidden row shown'
  );
  const listState = await uiState(page);
  const listLive = await liveDoc();
  // 切到网格 (同位置 replace, 不重载): 文档保持 live, 网格条目按新规则排列
  await page.click('[data-cb-view="grid"]');
  await waitFor(
    () => page.evaluate("(() => { const g = document.getElementById('cb-view-grid'); return !!g && !g.hidden && !!g.querySelector('div.cb-grid-item[data-native-path-encoded=\"big.bin\"]'); })()"),
    'grid visible with reordered items'
  );
  const gridLive = await liveDoc();
  await page.evaluate("window.__docMarker = 'grid'");
  // 排序 (grid): Size:Asc 重排网格, 文档保持 live
  await page.click('summary[data-cb-sort-summary]');
  await sleep(150);
  await page.evaluate("document.querySelector('details.cb-sort').open = true");
  await page.click('[data-cb-sort="Size:Asc"]');
  await waitFor(
    () => page.evaluate("(() => { const items = [...document.querySelectorAll('#cb-view-grid div.cb-grid-item')].map((el) => el.getAttribute('data-native-path-encoded')); const b = items.indexOf('big.bin'); const m = items.indexOf('a.md'); return b !== -1 && m !== -1 && m < b; })()"),
    'grid reordered by Size:Asc'
  );
  // 隐藏 (grid): 再次隐藏, 文档保持 live
  await page.click('[data-cb-hidden-toggle]');
  await waitFor(
    () => page.evaluate("!document.querySelector('tr.cb-row[data-native-path-encoded=\".hidden.txt\"]') && !document.querySelector('#cb-view-grid div.cb-grid-item[data-native-path-encoded=\".hidden.txt\"]')"),
    'grid hidden row gone'
  );
  const gridState = await uiState(page);
  const gridLiveAfter = await liveDoc();
  const ok =
    marked &&
    listState.search.includes('sort=Size') &&
    listState.search.includes('hidden=1') &&
    listState.marker === 'list' &&
    listLive.sameNode &&
    listLive.marker === 'T5b' &&
    listLive.text === true &&
    listLive.hidden === false &&
    gridLive.sameNode &&
    gridLive.marker === 'T5b' &&
    gridLive.text === true &&
    gridLive.hidden === false &&
    gridState.sortCurrent === 'Size:Asc' &&
    gridState.search.includes('sort=Size') &&
    !gridState.search.includes('hidden=1') &&
    gridState.marker === 'grid' &&
    gridLiveAfter.sameNode &&
    gridLiveAfter.marker === 'T5b' &&
    gridLiveAfter.text === true &&
    gridLiveAfter.hidden === false &&
    docFragFetches() === listFragBefore &&
    docNavigations() === listNavBefore &&
    pageErrors.length === 0;
  rec(
    'T5b opened document: sort and hidden changes update listing in place for list and grid without refetching the live document',
    ok,
    JSON.stringify({ listState, listLive, gridState, gridLive, gridLiveAfter, listFragBefore, docFragAfter: docFragFetches(), listNavBefore, docNavAfter: docNavigations(), errors: pageErrors })
  );
});

/* =====================================================================
 * T6 阅读导航: 返回所在目录只定位, 沿用保存视图与当前规则;
 *    隐藏目标不强行显示; 阅读 -> 书桌新增历史并恢复原阅读位置.
 * ===================================================================== */
for (const view of ['list', 'grid', 'desk']) {
  await runScenario(`T6 reading parent: ${view} preference, locate without opening or changing preferences`, async () => {
    const { page, pageErrors } = await fresh();
    await page.evaluate(`(() => {
      localStorage.setItem('cb-browse-view', ${JSON.stringify(view)});
      localStorage.setItem('cb-sort', 'Name:Asc');
      localStorage.setItem('cb-hidden', '1');
    })()`);
    await page.goto(BASE + '/adir/reading.md?sort=Size:Desc&hidden=0');
    await waitFor(() => page.evaluate(
      "!!document.querySelector('[data-cb-reading-desk]:not([hidden])')"
    ), 'reading navigation ready');
    const reading = await page.evaluate(`(() => {
      const nav = document.querySelector('.cb-reading-nav');
      return {
        filename: nav.textContent.includes('reading.md'),
        titleInNavigation: nav.textContent.includes('An alternate document title'),
        nativeToken: !!document.querySelector('meta[name="cb-native-open-token"]')
      };
    })()`);
    const loaded = waitForLoad(page);
    await page.click('[data-cb-reading-parent]');
    await loaded;
    await waitFor(() => page.evaluate(`(() => {
      const selected = document.querySelector('[data-native-path-encoded="adir/reading.md"]:is(.cb-selected,.desk-target)');
      return location.pathname === '/adir' && !!selected && selected.getClientRects().length > 0;
    })()`), 'file located in parent');
    const destination = await page.evaluate(`(() => {
      const preview = document.getElementById('cb-preview');
      return {
        view: history.state.cb.view,
        sort: new URL(location.href).searchParams.get('sort'),
        hidden: new URL(location.href).searchParams.get('hidden'),
        previewOpen: !!preview && !preview.hidden,
        directoryPane: !document.querySelector('.desk-content .cb-doc'),
        opened: history.state.cb.opened,
        viewPref: localStorage.getItem('cb-browse-view'),
        sortPref: localStorage.getItem('cb-sort'),
        hiddenPref: localStorage.getItem('cb-hidden')
      };
    })()`);
    rec(`T6 reading parent: ${view} preference, locate without opening or changing preferences`,
      reading.filename && !reading.titleInNavigation && !reading.nativeToken &&
      destination.view === view && destination.sort === 'Size:Desc' && destination.hidden === '0' &&
      !destination.previewOpen && destination.directoryPane && destination.opened === null &&
      destination.viewPref === view && destination.sortPref === 'Name:Asc' && destination.hiddenPref === '1' &&
      pageErrors.length === 0,
      JSON.stringify({ reading, destination, errors: pageErrors }));
  });
}

for (const entry of [
  { path: '.hidden.txt', parent: '/', view: 'list' },
  { path: '.hidden.txt', parent: '/', view: 'desk' },
]) {
  await runScenario(`T6 hidden reading target in ${entry.view}: ${entry.path} does not reveal filtered entries`, async () => {
    const { page, pageErrors } = await fresh();
    await page.evaluate(`localStorage.setItem('cb-browse-view', ${JSON.stringify(entry.view)})`);
    await page.goto(BASE + '/' + entry.path + '?sort=Name:Asc&hidden=0');
    await waitFor(() => page.evaluate(
      "!!document.querySelector('[data-cb-reading-desk]:not([hidden])')"
    ), 'hidden file reading ready');
    const loaded = waitForLoad(page);
    await page.click('[data-cb-reading-parent]');
    await loaded;
    await waitFor(() => page.evaluate(
      `location.pathname === ${JSON.stringify(entry.parent)} && !!document.querySelector('[data-cb-view][aria-pressed="true"],.desk-row[title="a.md"]')`
    ), 'hidden file parent ready');
    const result = await page.evaluate(`(() => ({
      hidden: new URL(location.href).searchParams.get('hidden'),
      hiddenPref: localStorage.getItem('cb-hidden'),
      opened: history.state.cb.opened,
      previewOpen: !!document.querySelector('#cb-preview:not([hidden])'),
      exposed: !!document.querySelector(
        '#cb-view-list [data-native-path-encoded=".hidden.txt"], .desk-list [data-native-path-encoded=".hidden.txt"]'
      )
    }))()`);
    rec(`T6 hidden reading target in ${entry.view}: ${entry.path} does not reveal filtered entries`,
      result.hidden === '0' && result.hiddenPref === null && result.opened === null &&
      !result.previewOpen && !result.exposed && pageErrors.length === 0,
      JSON.stringify({ result, errors: pageErrors }));
  });
}

await runScenario('T6 reading to desk: one new history entry, back restores actual reading position, forward restores desk', async () => {
  const { page, pageErrors } = await fresh();
  await page.goto(BASE + '/adir/reading.md?sort=Name:Asc&hidden=0#section-20');
  await waitFor(() => page.evaluate(
    "!!document.querySelector('[data-cb-reading-desk]:not([hidden])')"
  ), 'long reading page ready');
  await page.waitLoad();
  // 浏览器可能在首帧调整滚动锚定；记录布局落定后的实际位置，而非指令坐标。
  const before = await page.evaluate(`new Promise((resolve) => {
    window.scrollTo({ top: 2400, behavior: 'instant' });
    requestAnimationFrame(() => requestAnimationFrame(() => {
      resolve({ length: history.length, y: scrollY, hash: location.hash });
    }));
  })`);
  await page.click('.cb-reading-desktop [data-cb-reading-desk]');
  await waitFor(() => page.evaluate(
    "location.pathname === '/adir' && history.state.cb.opened === 'adir/reading.md' && !!document.querySelector('.desk-content #section-20')"
  ), 'current document in desk');
  const desk = await page.evaluate(`(() => ({
    length: history.length,
    hash: location.hash,
    viewPref: localStorage.getItem('cb-browse-view'),
    readingNavVisible: !!document.querySelector('.cb-reading-nav')
  }))()`);
  await page.evaluate('history.back()');
  await waitFor(() => page.evaluate(`(() => {
    const nav = document.querySelector('.cb-reading-nav');
    return !document.body.classList.contains('cb-tree-mode') && !!nav && nav.getClientRects().length > 0 &&
      Math.abs(scrollY - ${before.y}) < 3;
  })()`), 'back to saved reading position');
  // pageshow 后 Chromium 可能才开始默认平滑滚动，连续检查落点而非只采第一帧。
  const stable = await page.evaluate(`new Promise(resolve => {
    let frames = 0;
    function check() {
      if (Math.abs(scrollY - ${before.y}) >= 3) return resolve(false);
      if (++frames === 12) return resolve(true);
      requestAnimationFrame(check);
    }
    requestAnimationFrame(check);
  })`);
  const back = await page.evaluate(`({
    length: history.length, y: scrollY, hash: location.hash,
    viewPref: localStorage.getItem('cb-browse-view'),
    sortPref: localStorage.getItem('cb-sort'), hiddenPref: localStorage.getItem('cb-hidden')
  })`);
  await page.evaluate('history.forward()');
  await waitFor(() => page.evaluate(
    "location.pathname === '/adir' && history.state.cb.opened === 'adir/reading.md' && !!document.querySelector('.desk-content #section-20')"
  ), 'forward to desk');
  const forward = await page.evaluate('({ length: history.length, hash: location.hash })');
  rec('T6 reading to desk: one new history entry, back restores actual reading position, forward restores desk',
    desk.length === before.length + 1 && !desk.readingNavVisible && desk.viewPref === 'desk' &&
    stable && Math.abs(back.y - before.y) < 3 && back.length === desk.length && back.viewPref === 'desk' && back.sortPref === null && back.hiddenPref === null &&
    forward.length === desk.length && desk.hash === before.hash && back.hash === before.hash && forward.hash === before.hash &&
    pageErrors.length === 0,
    JSON.stringify({ before, desk, back, forward, errors: pageErrors }));
});

await runScenario('T6 mobile search: slash opens its containing menu, Escape returns focus, submit preserves rules', async () => {
  const { page, pageErrors } = await fresh(390, 844);
  await page.goto(BASE + '/a.md?sort=Size:Desc&hidden=1');
  await waitFor(() => page.evaluate(
    "!!document.querySelector('[data-cb-reading-desk]:not([hidden])')"
  ), 'mobile reader ready');
  await pressKey(page, '/', 'Slash', 191, '/');
  await waitFor(() => page.evaluate(`(() => {
    const active = document.activeElement;
    return active.matches('input[type="search"]') && active.checkVisibility();
  })()`), 'visible mobile search focused');
  await pressKey(page, 'Escape', 'Escape', 27);
  await waitFor(() => page.evaluate(`(() => {
    const active = document.activeElement;
    return active.matches('.cb-reading-search > summary') &&
      !active.parentElement.open && active.checkVisibility();
  })()`), 'search focus returned to visible summary');
  await pressKey(page, '/', 'Slash', 191, '/');
  await page.send('Input.insertText', { text: 'leaf' });
  const loaded = waitForLoad(page);
  await pressKey(page, 'Enter', 'Enter', 13, '\r');
  await loaded;
  const result = await page.evaluate(`(() => {
    const url = new URL(location.href);
    return {
      path: url.pathname, q: url.searchParams.get('q'),
      sort: url.searchParams.get('sort'), hidden: url.searchParams.get('hidden'),
      leaf: !!document.querySelector('[data-browser-entry][data-native-path-encoded="leaf.md"]')
    };
  })()`);
  rec('T6 mobile search: slash opens its containing menu, Escape returns focus, submit preserves rules',
    result.path === '/__/search' && result.q === 'leaf' && result.sort === 'Size:Desc' &&
    result.hidden === '1' && result.leaf && pageErrors.length === 0,
    JSON.stringify({ result, errors: pageErrors }));
});


for (const view of ['list', 'grid']) {
  await runScenario(`File preview restores in ${view} after reload and back`, async () => {
    const { page, pageErrors } = await fresh();
    await page.goto(BASE + '/?sort=Size:Desc&hidden=1');
    await page.click('tr.cb-row[data-native-path-encoded="a.md"] [data-cb-action="preview"]');
    const opened = `document.querySelector('#cb-preview:not([hidden]) .cb-doc')?.textContent.includes('page a.')`;
    await waitFor(() => page.evaluate(opened), 'opened a.md');
    if (view === 'grid') await page.click('[data-cb-view="grid"]');
    const len = await page.evaluate(`(() => {
      localStorage.setItem('cb-browse-view','desk');
      localStorage.setItem('cb-hidden','0');
      localStorage.setItem('cb-sort','Name:Asc');
      return history.length;
    })()`);
    const check = `${opened} && history.state.cb.opened === 'a.md' && history.state.cb.view === '${view}' &&
      history.state.cb.hidden === 1 && history.state.cb.sort === 'Size:Desc' &&
      localStorage.getItem('cb-browse-view') === 'desk' && localStorage.getItem('cb-hidden') === '0' &&
      localStorage.getItem('cb-sort') === 'Name:Asc'`;
    const loaded = waitForLoad(page);
    await page.send('Page.reload');
    await loaded;
    await waitFor(() => page.evaluate(check), 'preview restored');
    await page.goto(BASE + '/adir/child.md');
    await page.evaluate('history.back()');
    await waitFor(() => page.evaluate(check), 'preview restored after back');
    rec(`Reload and back in ${view}`, await page.evaluate('history.length') === len + 1 && !pageErrors.length, pageErrors);
  });
}

await runScenario('Legacy search respects grid; desk navigation is explicit', async () => {
  const { page, pageErrors } = await fresh();
  await page.goto(BASE + '/__/search?q=leaf&sort=Size:Desc&hidden=1');
  await page.evaluate(`localStorage.setItem('cb-browse-view','grid');
    history.replaceState({cb:{...history.state.cb,view:'tree',selected:'leaf.md'}},'')`);
  const loaded = waitForLoad(page);
  await page.send('Page.reload');
  await loaded;
  const results = `history.state?.cb.view === 'grid' && history.state.cb.q === 'leaf' &&
    history.state.cb.sort === 'Size:Desc' && history.state.cb.hidden === 1 &&
    !!document.querySelector('#cb-view-grid:not([hidden]) .cb-selected[data-native-path-encoded="leaf.md"]')`;
  await waitFor(() => page.evaluate(results), 'legacy grid');
  await page.click('.cb-desk-link');
  await waitFor(() => page.evaluate(`location.pathname === '/' && !!document.querySelector('.desk-row')`), 'root desk');
  await page.evaluate('history.back()');
  await waitFor(() => page.evaluate(results), 'grid after back');
  rec('Legacy search grid', !pageErrors.length, pageErrors);
});

await runScenario('T7 old search keeps query, rules, selection and result navigation', async () => {
  const { page, pageErrors } = await fresh();
  await page.goto(BASE + '/__/search?q=leaf&sort=Size:Desc&hidden=1');
  const before = await uiState(page);
  await page.evaluate(`history.replaceState({cb:{...history.state.cb, view:'tree', selected:'leaf.md'}},'')`);
  const load = waitForLoad(page);
  await page.send('Page.reload', {ignoreCache:true});
  await load;
  const check = `history.state?.cb.view === 'list' && document.querySelector('#cb-search-q')?.value === 'leaf' &&
    document.querySelectorAll('tr.cb-row[data-browser-entry]').length === 2 &&
    !!document.querySelector('tr.cb-selected[data-native-path-encoded="leaf.md"]') &&
    !document.querySelector('[data-cb-view="tree"],#cb-tree-nav') && document.querySelectorAll('.cb-desk-link').length === 1`;
  await waitFor(() => page.evaluate(check), 'restored search');
  const after = await uiState(page);
  await page.click('tr.cb-selected a');
  await waitFor(() => page.evaluate(`location.pathname === '/leaf.md' && !!document.querySelector('.cb-reading-nav')`), 'result');
  await page.evaluate('history.back()');
  await waitFor(() => page.evaluate(check), 'back to search');
  rec('T7 search result and back', before.len === after.len && after.search === before.search &&
    after.sort === 'Size:Desc' && after.hiddenRule === '1' && !pageErrors.length, JSON.stringify({ after, pageErrors }));
});

/* =====================================================================
 * T8 无 JS: 服务端字段/链接真实可用 — 隐藏开关、排序链接、搜索重搜、
 *    条目与 ../ 导航都必须携带必要字段 (实际提交/导航, 非 form 源码断言).
 * ===================================================================== */
await runScenario('T8 no-JS: hidden/sort links and real form submission preserve fields across navigation', async () => {
  const { page, pageErrors } = await fresh();
  await page.send('Emulation.setScriptExecutionDisabled', { value: true });
  await noJsGoto(page, BASE + '/?sort=Name:Asc&hidden=0');
  const html = await noJsHtml(page);
  const fieldsOk =
    html.includes('data-cb-surface="directory"') &&
    html.includes('name="sort"') &&
    html.includes('name="hidden"') &&
    html.includes('id="cb-search-q"') &&
    html.includes('data-cb-hidden-toggle') &&
    html.includes('data-cb-sort="Size:Desc"');
  // 隐藏开关: 点击 link -> 真实导航, hidden=1 且条目出现
  await noJsWaitLoadAfter(page, () => noJsClick(page, '[data-cb-hidden-toggle]'));
  const urlHidden = await noJsUrl(page);
  const htmlHidden = await noJsHtml(page);
  const hiddenNavOk = urlHidden.includes('hidden=1') && htmlHidden.includes('/.hidden.txt');
  // 排序: 展开 details (无 JS 原生 summary), 点 Size:Desc -> sort 生效且 hidden 保留
  await noJsClick(page, 'summary[data-cb-sort-summary]');
  await sleep(150);
  await noJsWaitLoadAfter(page, () => noJsClick(page, '[data-cb-sort="Size:Desc"]'));
  const urlSort = await noJsUrl(page);
  const htmlSort = await noJsHtml(page);
  const sortOk =
    urlSort.includes('sort=Size') &&
    urlSort.includes('hidden=1') &&
    htmlSort.indexOf('big.bin') !== -1 &&
    htmlSort.indexOf('big.bin') < htmlSort.indexOf('a.md');
  // 搜索: 真实字段; 重搜 (Enter 隐式提交) 保留 sort/hidden
  await noJsGoto(page, BASE + '/__/search?q=leaf&sort=Name:Asc&hidden=0');
  const searchHtml = await noJsHtml(page);
  const searchFieldsOk =
    searchHtml.includes('action="/__/search"') &&
    searchHtml.includes('name="sort"') &&
    searchHtml.includes('name="hidden"') &&
    searchHtml.includes('data-cb-query="leaf"');
  const { nodeId: qNode } = await noJsBox(page, '#cb-search-q');
  await page.send('DOM.focus', { nodeId: qNode });
  // 清空原 q 值 (无 JS 下经编辑命令全选, 再插入新查询)
  await page.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: 'a',
    code: 'KeyA',
    windowsVirtualKeyCode: 65,
    nativeVirtualKeyCode: 65,
    modifiers: 2,
    commands: ['selectAll'],
  });
  await page.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'a',
    code: 'KeyA',
    windowsVirtualKeyCode: 65,
    nativeVirtualKeyCode: 65,
    modifiers: 2,
  });
  await page.send('Input.insertText', { text: 'a' });
  await noJsWaitLoadAfter(page, async () => {
    // 隐式提交依赖 Enter 的 text (\r) 才会走浏览器默认行为; 无 submit 按钮.
    await page.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
      text: '\r',
      unmodifiedText: '\r',
    });
    await page.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
  });
  const urlSearch = await noJsUrl(page);
  const htmlSearch = await noJsHtml(page);
  const researchOk =
    urlSearch.includes('q=a') &&
    urlSearch.includes('sort=Name') &&
    urlSearch.includes('hidden=0') &&
    htmlSearch.includes('a.md');
  // 条目导航离开搜索: 保留 sort/hidden, 移除 q
  await noJsWaitLoadAfter(page, () => noJsClick(page, 'a[href^="/a.md?"]'));
  const urlEntry = await noJsUrl(page);
  const entryOk =
    urlEntry.includes('/a.md') && urlEntry.includes('sort=Name') && urlEntry.includes('hidden=0') && !urlEntry.includes('q=');
  // ../ 返回父目录: 保留 sort/hidden (在 /adir 上)
  await noJsGoto(page, BASE + '/adir?sort=Name:Asc&hidden=0');
  await noJsWaitLoadAfter(page, () => noJsClick(page, 'a[data-cb-parent]'));
  const urlParent = await noJsUrl(page);
  const parentOk = urlParent.includes('sort=Name') && urlParent.includes('hidden=0');
  // 搜索位置导航离开搜索: 保留 sort/hidden, 移除 q
  await noJsGoto(page, BASE + '/__/search?q=child&sort=Name:Asc&hidden=0');
  await noJsWaitLoadAfter(page, () => noJsClick(page, 'a[href^="/adir?"]'));
  const urlLocation = await noJsUrl(page);
  const locationOk = urlLocation.includes('/adir') && urlLocation.includes('sort=Name') && !urlLocation.includes('q=');
  const ok =
    fieldsOk &&
    hiddenNavOk &&
    sortOk &&
    searchFieldsOk &&
    researchOk &&
    entryOk &&
    parentOk &&
    locationOk &&
    pageErrors.length === 0;
  rec(
    'T8 no-JS: hidden/sort links and real form submission preserve fields across navigation',
    ok,
    JSON.stringify({ fieldsOk, hiddenNavOk, sortOk, searchFieldsOk, researchOk, entryOk, parentOk, locationOk, errors: pageErrors })
  );
});

// 4K / 150%：量渲染后的段落（Org 另有内层 main），而不是纸面容器或 CSS 变量。
await runScenario('T9 paper width and independent scrolling', async () => {
  const dir = join(fixture, 'paper');
  mkdirSync(dir);
  for (const ext of ['md', 'org']) {
    const heading = ext === 'md' ? '# Chapter' : '* Chapter';
    const text = Array.from({ length: 120 }, (_, i) => i + ' ' + '一段足够换行的文字。'.repeat(25)).join('\n\n');
    writeFileSync(join(dir, `chapter.${ext}`), `${heading}\n\n${text}`);
    writeFileSync(join(dir, `plain.${ext}`), text);
  }
  for (let i = 1; i <= 100; i++) writeFileSync(join(dir, `z${i}.txt`), '');
  const { page, pageErrors } = await fresh(2560, 1440, true);
  const resize = width => page.send('Emulation.setDeviceMetricsOverride', {
    width, height: 1440, deviceScaleFactor: 1.5, mobile: false,
  });
  const until = (expr, label) => waitFor(() => page.evaluate(expr), label);
  const measure = async (px, toc) => {
    await until(`document.querySelector('.cb-paper p')?.getBoundingClientRect().width === ${px} &&
      (document.querySelector('#TOC')?.offsetWidth || 0) === ${toc}`, `${px}px paragraph, ${toc}px contents`);
  };
  async function open(name) {
    const row = `.desk-row[title="${name}"]`;
    await until(`!!document.querySelector('${row}')`, name);
    await page.evaluate(`window.previous = document.querySelector('.cb-paper'); true`);
    await page.click(row);
    await until(`!window.previous?.isConnected && !!document.querySelector('.cb-paper p')`, 'new paper');
  }
  async function choose(field, value) {
    await page.click('.paper-bar summary');
    await page.evaluate(`(() => {
      const sel = document.querySelector('.paper-options [name=${field}]');
      if (!sel.offsetHeight || !sel.offsetWidth) throw new Error('Aa field not visible');
      sel.value = '${value}';
      sel.dispatchEvent(new Event('change'));
    })()`);
    await page.click('.paper-bar summary');
  }
  await resize(2560);
  await page.goto(BASE + '/paper/');
  await open('chapter.md');
  await until(`devicePixelRatio === 1.5 && document.querySelector('.desk-files').offsetWidth === 360 &&
    !localStorage.getItem('cb-paper-width') &&
    document.querySelector('.paper-options [name=width]').selectedOptions[0].text === '自适应'`, 'defaults');
  await measure(1360, 210);
  await choose('size', '20px');
  await measure(1600, 210);
  await choose('size', '17px');
  await open('chapter.org');
  await measure(1360, 210);
  await choose('width', 'fill');
  await measure(1864, 210);
  for (const ext of ['md', 'org']) {
    await open('plain.' + ext);
    await measure(2104, 0);
    await choose('width', 'auto');
    await measure(1360, 0);
    await choose('width', 'fill');
  }
  await open('chapter.md');
  await measure(1864, 210);
  await resize(2055);
  await measure(1360, 0);
  await page.click('.paper-toc-toggle');
  await until(`document.querySelector('#TOC a').offsetWidth > 0`, 'open document contents');
  await page.click('.paper-toc-toggle');
  await measure(1360, 0);
  await resize(2056);
  await measure(1360, 210);
  await resize(2057);
  await measure(1361, 210);
  await resize(2560);
  await measure(1864, 210);
  await page.evaluate(`window.mark = document.querySelectorAll('.cb-paper p')[60]; mark.scrollIntoView({block:'center'})`);
  await choose('width', '680px');
  await measure(680, 210);
  await until(`mark.getBoundingClientRect().top > 100 && mark.getBoundingClientRect().top < innerHeight`, 'same paragraph');
  await open('chapter.org');
  await measure(680, 210);
  await choose('width', 'auto');
  await measure(1360, 210);
  rec('T9 4K paper: Markdown/Org, Aa, contents and reading position', !pageErrors.length, JSON.stringify(pageErrors));

  const mouse = (type, x, y, buttons = 0) => page.send('Input.dispatchMouseEvent', {
    type, x, y, buttons, button: 'left', clickCount: 1,
  });
  for (const [pane, other, x] of [['desk-list', 'desk-content', 346], ['desk-content', 'desk-list', 2550]]) {
    const area = `document.querySelector('.${pane}')`;
    const thumb = `document.querySelector('.${pane} + .desk-thumb')`;
    const idle = `getComputedStyle(${thumb}).opacity === '0'`;
    const before = await page.evaluate(`document.querySelector('.${other}').scrollTop`);
    await until(idle, 'idle ' + pane);
    await page.evaluate(`${area}.scrollTop = 200`);
    await until(`getComputedStyle(${thumb}).opacity === '1' && ${thumb}.offsetWidth === 5`, 'moving ' + pane);
    await until(idle, 'faded ' + pane);
    const y = await page.evaluate(`${thumb}.getBoundingClientRect().top + 12`);
    await mouse('mouseMoved', x, y);
    await until(`getComputedStyle(${thumb}).opacity === '1' && ${thumb}.offsetWidth === 8`, 'edge ' + pane);
    await mouse('mousePressed', x, y, 1);
    await mouse('mouseMoved', x, y + 300, 1);
    await mouse('mouseReleased', x, y + 300);
    await mouse('mouseMoved', 600, 600);
    await until(`${area}.scrollTop > 500 && document.querySelector('.${other}').scrollTop === ${before}`, 'drag ' + pane);
    await measure(1360, 210);
  }
  await page.evaluate(`document.querySelector('.desk-content').focus()`);
  for (const type of ['keyDown', 'keyUp']) {
    await page.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  }
  await until(`document.querySelector('.desk-content :focus-visible') &&
    getComputedStyle(document.querySelector('.desk-content + .desk-thumb')).opacity === '1'`, 'keyboard hint');
  const media = (name, value) => page.send('Emulation.setEmulatedMedia', { features: [{ name, value }] });
  await media('prefers-reduced-motion', 'reduce');
  await until(`getComputedStyle(document.querySelector('.desk-thumb')).transitionDuration === '0s'`, 'reduced motion');
  await media('forced-colors', 'active');
  await until(`['.desk-list', '.desk-content'].every(s => getComputedStyle(document.querySelector(s)).scrollbarWidth !== 'none'
    && !document.querySelector(s + ' + .desk-thumb').offsetWidth)`, 'system scrollbars');
  await page.send('Emulation.setEmulatedMedia', { features: [] });
  for (const ext of ['md', 'org']) {
    await page.goto(BASE + '/paper/chapter.' + ext);
    await until(`!!document.querySelector('.cb-doc-page > .cb-paper')`, 'standalone ' + ext);
    await measure(1360, 210);
    await until(`document.documentElement.scrollWidth === document.documentElement.clientWidth`, 'no page overflow ' + ext);
  }
  await page.evaluate(`localStorage.setItem('cb-paper-width', '680px')`);
  await page.goto(BASE + '/paper/chapter.md');
  await measure(680, 210);
  await until(`document.querySelector('.paper-options [name=width]').selectedOptions[0].text === '680px'`, 'legacy choice');
  await resize(1000);
  await choose('width', '540px');
  await page.evaluate('window.scrollTo(0, 220)');
  await measure(540, 210);
  await until(`getComputedStyle(document.querySelector('#TOC a')).fontWeight === '600'`, 'side contents highlight');
  rec('T9 file list and reader: fade, widen and drag independently', !pageErrors.length, JSON.stringify(pageErrors));
});

/* ---------- 收尾: 确定性清理 + 汇总 ---------- */

await shutdown();
const pass = results.filter((r) => r.pass).length;
console.log('SUMMARY: ' + pass + '/' + results.length);
if (pass !== results.length) {
  results.filter((r) => !r.pass).forEach((r) => console.log('  FAILED: ' + r.name));
  process.exitCode = 1;
}
