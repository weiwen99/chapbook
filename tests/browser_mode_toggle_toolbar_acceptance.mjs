// 统一顶部图标工具区与三视图/显示规则验收 — 确定性 CDP 浏览器验收.
//
// 手动调用 (非 cargo test), 自包含: 仅 Node 内置模块 + 系统 Chrome 的 CDP
// WebSocket; 自建临时 fixture, 自行启动 target/release/chapbook 并监听固定
// 测试端口, finally 清理 server/chrome/fixture; 任一断言失败以非零退出.
//
// 运行:
//   cargo build --release && node tests/browser_mode_toggle_toolbar_acceptance.mjs
//   CB_SCENARIO='A12 Windows defaults to sans, respects stored font choices and code stays mono' node tests/browser_mode_toggle_toolbar_acceptance.mjs
//
// Chrome 定位: $CHROME_BIN 优先, 其次 ms-playwright / Chrome-for-Testing 已知
// 路径 (macOS 与 Linux) 与系统常见位置.
// 目录、显示规则、历史升级、独立阅读、搜索、无脚本与宽屏排版。
//
// 本脚本显式禁用 BackForwardCache (--disable-features) 以隔离确定性场景;
// 允许 BFCache 的 persisted pageshow 生命周期在 native-open 验收脚本中验证.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { deflateSync } from 'node:zlib';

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
  if (scenarioFilter && name !== scenarioFilter) return;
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

async function fresh(width = 1280, height = 800, desk = false, mobile = false) {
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
    mobile,
  });
  if (mobile) await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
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

/* ---------- 阅读锚点、日期样本与图片预览辅助 ---------- */

const pad2 = (n) => String(n).padStart(2, '0');

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    c ^= buffer[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crc]);
}

// 真实可解码 RGB PNG, 四边各一条不同颜色标记 (顶红、底蓝、左黄、右绿), 四角附近另加黑点.
function makeTestPng(width, height) {
  const edge = Math.max(4, Math.round(Math.min(width, height) * 0.04));
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  const colors = {
    top: [220, 40, 40], bottom: [40, 120, 220], left: [240, 190, 40],
    right: [40, 170, 100], body: [245, 245, 245], mark: [20, 20, 20],
  };
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      let c = colors.body;
      if (y < edge) c = colors.top;
      else if (y >= height - edge) c = colors.bottom;
      if (x < edge) c = colors.left;
      else if (x >= width - edge) c = colors.right;
      if ((x === edge + 2 || x === width - edge - 3) && (y === edge + 2 || y === height - edge - 3)) c = colors.mark;
      const p = row + 1 + x * 3;
      raw[p] = c[0]; raw[p + 1] = c[1]; raw[p + 2] = c[2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function settleFrames(page) {
  await page.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
  await sleep(80);
}

async function scrollPaperTo(page, scrollerSelector, prefix, offset) {
  const result = await page.evaluate(`(() => {
    const scroller = document.querySelector(${JSON.stringify(scrollerSelector)});
    const doc = scroller && scroller.querySelector('.cb-paper');
    if (!scroller || !doc) throw new Error('paper missing for scroll');
    const bar = scroller.closest('#cb-preview')
      ? document.querySelector('#cb-preview .paper-bar')
      : document.querySelector('.desk-bar .paper-bar');
    const target = [...doc.querySelectorAll('p,pre,li,tr,h1,h2,h3,h4,h5,h6')]
      .find(el => el.textContent.trim().startsWith(${JSON.stringify(prefix)}));
    if (!target || !bar) throw new Error('target paragraph missing: ' + ${JSON.stringify(prefix)});
    const line = bar.getBoundingClientRect().bottom + scroller.clientHeight / 3;
    const sr = scroller.getBoundingClientRect();
    const targetTop = target.getBoundingClientRect().top - sr.top + scroller.scrollTop;
    const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const top = Math.max(0, Math.min(max, targetTop + ${offset} - (line - sr.top)));
    scroller.scrollTop = top;
    return { top, max };
  })()`);
  await sleep(220);
  return result;
}

async function paperLineMetrics(page, scrollerSelector) {
  return page.evaluate(`(() => {
    const scroller = document.querySelector(${JSON.stringify(scrollerSelector)});
    const doc = scroller && scroller.querySelector('.cb-paper');
    if (!scroller || !doc) return { missing: true };
    const bar = scroller.closest('#cb-preview')
      ? document.querySelector('#cb-preview .paper-bar')
      : document.querySelector('.desk-bar .paper-bar');
    const root = doc.querySelector('.cb-doc-content') || doc;
    const rr = root.getBoundingClientRect();
    const line = bar.getBoundingClientRect().bottom + scroller.clientHeight / 3;
    const hit = document.elementFromPoint(rr.left + rr.width / 2, line)
      ?.closest('p,pre,li,tr,h1,h2,h3,h4,h5,h6');
    const rect = hit?.getBoundingClientRect();
    const firstP = doc.querySelector('p');
    return {
      text: hit ? hit.textContent.trim().slice(0, 4) : null,
      offset: rect ? line - rect.top : null,
      line,
      scroll: scroller.scrollTop,
      width: firstP ? firstP.getBoundingClientRect().width : null,
      fontSize: getComputedStyle(doc).fontSize,
      lineHeight: parseFloat(getComputedStyle(doc).lineHeight),
    };
  })()`);
}

async function waitPreviewImage(page, scrollerSelector) {
  await waitFor(() => page.evaluate(`(() => {
    const scope = document.querySelector(${JSON.stringify(scrollerSelector)});
    const img = scope && scope.querySelector('.cb-fragment > img');
    return !!img && img.complete && img.naturalWidth > 0 && img.getClientRects().length > 0;
  })()`), 'preview image decoded');
  await settleFrames(page);
}

async function imageMetrics(page, scrollerSelector) {
  return page.evaluate(`(() => {
    const scope = document.querySelector(${JSON.stringify(scrollerSelector)});
    const img = scope && scope.querySelector('.cb-fragment > img');
    if (!img) return { missing: true };
    const cr = scope.getBoundingClientRect();
    const r = img.getBoundingClientRect();
    const style = getComputedStyle(img);
    const naturalRatio = img.naturalWidth / img.naturalHeight;
    return {
      natural: [img.naturalWidth, img.naturalHeight],
      complete: img.complete,
      rect: [r.left, r.top, r.width, r.height],
      content: [cr.left, cr.top, cr.width, cr.height],
      inside: r.left >= cr.left - 0.5 && r.top >= cr.top - 0.5 &&
        r.right <= cr.right + 0.5 && r.bottom <= cr.bottom + 0.5,
      ratioDiff: Math.abs((r.width / r.height) - naturalRatio),
      fits: scope.scrollWidth <= scope.clientWidth + 1 &&
        scope.scrollHeight <= scope.clientHeight + 1 &&
        scope.scrollLeft === 0 && scope.scrollTop === 0,
      scroll: [scope.scrollWidth, scope.clientWidth, scope.scrollHeight, scope.clientHeight,
        scope.scrollLeft, scope.scrollTop],
      noUpscale: r.width <= img.naturalWidth + 0.5 && r.height <= img.naturalHeight + 0.5,
      objectFit: style.objectFit,
      directFragmentChild: img.parentElement.classList.contains('cb-fragment'),
    };
  })()`);
}

function imageFits(m, width, height) {
  return !!m && !m.missing && m.complete &&
    m.natural[0] === width && m.natural[1] === height &&
    m.directFragmentChild && m.objectFit === 'contain' &&
    m.inside && m.ratioDiff <= 0.01 && m.fits && m.noUpscale;
}

// 桌面按需分栏文件区宽度：body.cb-panel-open .cb-main 的 clamp(320px, 32%, 520px)。
// 旧规则 min(48%, 870px) 按 2026-12 用户反馈调整（ADR 0005），各宽度目标见 README。
const splitMainWidth = (viewportWidth) => Math.min(520, Math.max(320, viewportWidth * 0.32));
const near = (value, expected, tolerance = 1.5) => Math.abs(value - expected) <= tolerance;
const SANS_NAMES = ['PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC'];
// A10 / A11 使用本机 Chrome；A12 / A13 在同一服务上切换浏览器平台。
const nativeFont = process.platform === 'win32' ? 'sans' : 'song';
const nativeNames = nativeFont === 'sans' ? SANS_NAMES : ['Songti SC', 'Noto Serif CJK SC', 'SimSun'];
const TOC_LINES_JS = `const lines = (el) => {
  const rects = [...el.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
  return new Set(rects.map((r) => Math.round(r.top))).size;
};`;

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

await runScenario('Brand: shared mark follows color scheme and compact layout', async () => {
  const { page, pageErrors } = await fresh(1280, 800, true);
  for (const width of [1280, 390, 370]) {
    await page.send('Emulation.setDeviceMetricsOverride', {
      width, height: 800, deviceScaleFactor: 1, mobile: width < 760,
    });
    for (const scheme of ['light', 'dark']) {
      await page.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: scheme }],
      });
      await settleFrames(page);
      const file = scheme === 'dark' ? 'mark-dark.svg' : 'mark.svg';
      const ok = await page.evaluate(`(async () => {
        const home = document.querySelector('.cb-topbar .cb-brand');
        const mark = home.querySelector('.cb-brand-mark');
        if (home.pathname !== '/' || home.innerText.trim() !== 'Chapbook' ||
            document.documentElement.scrollWidth > innerWidth) return false;
        if (${width} <= 370) return mark.offsetWidth === 0;
        const image = new Image();
        image.src = '/__/static/brand/${file}';
        await image.decode();
        return mark.offsetWidth > 0 && mark.offsetWidth === mark.offsetHeight &&
          getComputedStyle(mark).backgroundImage.includes(image.src);
      })()`);
      if (!ok) throw new Error(`brand: ${width} ${scheme}`);
    }
  }
  rec('Brand: shared mark follows color scheme and compact layout', !pageErrors.length, pageErrors);
});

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
  // 搜索框聚焦 (顶部搜索入口在 popover 内, 先展开): 真实按键 v 原样输入,
  // 不切换视图 (可编辑目标守卫).
  await page.click('details.cb-finder > summary');
  await waitFor(() => page.evaluate("document.querySelector('#cb-search-q').checkVisibility()"), 'finder visible');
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
  // 从可见的目录筛选框出发, 只用键盘 Tab 走到排序摘要再展开菜单.
  await page.evaluate("document.querySelector('#cb-filter-input').focus()");
  for (let i = 0; i < 12; i++) {
    if (await page.evaluate("document.activeElement.matches('summary[data-cb-sort-summary]')")) break;
    await pressKey(page, 'Tab', 'Tab', 9);
  }
  await waitFor(() => page.evaluate("document.activeElement.matches('summary[data-cb-sort-summary]')"), 'sort summary keyboard focus');
  await pressKey(page, 'Enter', 'Enter', 13, '\r');
  await waitFor(() => page.evaluate("document.querySelector('details.cb-sort').open"), 'sort menu keyboard open');
  for (let i = 0; i < 12; i++) {
    if (await page.evaluate("document.activeElement.dataset.cbSort === 'Size:Desc'")) break;
    await pressKey(page, 'Tab', 'Tab', 9);
  }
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
  await noJsGoto(page, BASE + '/a.md');
  const noJsDocHtml = await noJsHtml(page);
  const docOpenTag = noJsDocHtml.match(/<div class="cb-doc"[^>]*>/);
  const noJsPaper = {
    doc: !!docOpenTag,
    paper: !noJsDocHtml.includes('cb-doc cb-paper'),
    bar: !noJsDocHtml.includes('class="paper-bar"'),
    font: !!docOpenTag && !/data-font=/.test(docOpenTag[0]),
  };
  const noJsPaperOk = noJsPaper.doc && noJsPaper.paper && noJsPaper.bar && noJsPaper.font;
  await noJsGoto(page, BASE + '/?sort=Name:Asc&hidden=0');
  const fieldsOk =
    html.includes('data-cb-surface="directory"') &&
    html.includes('name="sort"') &&
    html.includes('name="hidden"') &&
    html.includes('id="cb-search-q"') &&
    html.includes('data-cb-hidden-toggle') &&
    html.includes('data-cb-sort="Size:Desc"');
  // 隐藏开关: 无 JS 下 native details 展开顶栏"更多"菜单, 再点 link -> 真实导航.
  await noJsWaitLoadAfter(page, async () => {
    await noJsClick(page, 'details.cb-more > summary');
    await sleep(150);
    await noJsClick(page, '[data-cb-hidden-toggle]');
  });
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
  // 顶部搜索入口是原生 details popover; 无 JS 先点 summary 展开再聚焦输入.
  await noJsClick(page, 'details.cb-finder > summary');
  await sleep(150);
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
    noJsPaperOk &&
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
    JSON.stringify({ fieldsOk, noJsPaperOk, noJsPaper, hiddenNavOk, sortOk, searchFieldsOk, researchOk, entryOk, parentOk, locationOk, errors: pageErrors })
  );
});


/* =====================================================================
 * A 方案验收: 统一通栏壳、列表/网格、按需预览、书桌与移动端.
 * ===================================================================== */
await runScenario('A1 unified topbar, list/grid surfaces, menus, density and extra columns', async () => {
  const { page, pageErrors } = await fresh(1440, 900);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 });
  await waitFor(() => page.evaluate("!!document.querySelector('#cb-view-list tr.cb-row[data-native-path-encoded=\"a.md\"]')"), 'list ready');
  const list = await page.evaluate(`(() => {
    const top = document.querySelector('header.cb-topbar');
    const row = document.querySelector('#cb-view-list tr.cb-row[data-native-path-encoded="a.md"]');
    const cells = [...row.querySelectorAll('td')];
    const menu = row.querySelector('details.cb-item-menu');
    const sort = [...document.querySelectorAll('details.cb-sort [data-cb-sort]')].map(el => el.dataset.cbSort);
    return {
      top: !!top,
      brand: top.querySelector('.cb-brand-name')?.textContent,
      pathText: top.querySelector('.cb-path')?.textContent.replace(/\s+/g, ' ').trim(),
      views: [...top.querySelectorAll('.cb-view-group [data-cb-view]')].map(el => [el.dataset.cbView, el.getAttribute('aria-pressed')]),
      finder: !!top.querySelector('details.cb-finder form.cb-search'),
      refresh: !!top.querySelector('.cb-refresh'),
      more: !!top.querySelector('details.cb-more'),
      links: [...document.querySelectorAll('link[rel=stylesheet]')].map(l => l.getAttribute('href')),
      materialize: !!document.querySelector('link[href*=materialize],script[src*=materialize]'),
      rowH: row.offsetHeight,
      stem: row.querySelector('.cb-name-stem')?.textContent,
      suffix: row.querySelector('.cb-name-suffix')?.textContent,
      type: cells[1]?.textContent.trim(),
      size: cells[2]?.textContent.trim(),
      modified: cells[3]?.textContent.trim(),
      extraDisplay: [...row.querySelectorAll('td.cb-extra')].map(el => getComputedStyle(el).display),
      eyeOpacity: getComputedStyle(row.querySelector('.cb-row-eye')).opacity,
      menuOpen: menu.open,
      menuActions: [...menu.querySelectorAll('[data-cb-action], a[href]')].map(el => el.dataset.cbAction || el.getAttribute('href')),
      menuText: menu.textContent.replace(/\s+/g, ' '),
      sortCount: sort.length,
      sortValues: sort,
      headers: [...document.querySelectorAll('#cb-view-list thead th')].map(th => th.textContent.replace(/\s+/g, ' ').trim()),
    };
  })()`);
  const linksOk = list.links.length === 3 &&
    list.links[0].endsWith('/chapbook-doc.css') &&
    list.links[1].endsWith('/katex.min.css') &&
    list.links[2].endsWith('/chapbook-theme.css') && !list.materialize;
  const menuOk = list.menuActions.includes('preview') && list.menuActions.includes('desk') &&
    list.menuActions.includes('locate') && list.menuActions.includes('native') &&
    list.menuActions.some(h => typeof h === 'string' && h.startsWith('/a.md?')) &&
    list.menuActions.some(h => typeof h === 'string' && h.includes('download=1')) &&
    list.menuText.includes('在书桌中打开') && list.menuText.includes('新标签打开') &&
    list.menuText.includes('下载原文件') && list.menuText.includes('本机打开');
  // 打开额外时间列: 1440 容器宽度 > 1170 显示访问/创建时间.
  await page.click('details.cb-more > summary');
  await page.click('[data-cb-extra-cols-toggle]');
  await waitFor(() => page.evaluate("document.querySelector('main.cb-main').classList.contains('cb-more-cols')"), 'extra cols on');
  const extra = await page.evaluate(`(() => {
    const row = document.querySelector('#cb-view-list tr.cb-row[data-native-path-encoded="a.md"]');
    return {
      cells: [...row.querySelectorAll('td.cb-extra')].map(el => [getComputedStyle(el).display, el.textContent.trim()]),
      headers: [...document.querySelectorAll('#cb-view-list thead th.cb-extra')].map(el => getComputedStyle(el).display),
      pressed: document.querySelector('[data-cb-extra-cols-toggle]').getAttribute('aria-pressed'),
      pref: localStorage.getItem('cb-extra-cols'),
    };
  })()`);
  // 容器宽 <= 1170 (1000px 视口): 额外列自动收起.
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1000, height: 900, deviceScaleFactor: 0, mobile: false });
  await waitFor(() => page.evaluate("getComputedStyle(document.querySelector('#cb-view-list tr.cb-row td.cb-extra')).display === 'none'"), 'extra cols collapse');
  const narrow = await page.evaluate(`(() => ({
    extra: getComputedStyle(document.querySelector('#cb-view-list tr.cb-row td.cb-extra')).display,
    overflow: document.documentElement.scrollWidth <= innerWidth + 1,
  }))()`);
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 0, mobile: false });
  await waitFor(() => page.evaluate("getComputedStyle(document.querySelector('#cb-view-list tr.cb-row td.cb-extra')).display !== 'none'"), 'extra cols restored');
  // 紧凑排列: 桌面行高 ~35px, 偏好只记主动切换.
  await page.click('[data-cb-compact-toggle]');
  await waitFor(() => page.evaluate("document.querySelector('main.cb-main').classList.contains('cb-compact')"), 'compact on');
  const compact = await page.evaluate(`(() => {
    const row = document.querySelector('#cb-view-list tr.cb-row[data-native-path-encoded="a.md"]');
    return { h: row.offsetHeight, pref: localStorage.getItem('cb-density'), pressed: document.querySelector('[data-cb-compact-toggle]').getAttribute('aria-pressed') };
  })()`);
  // 网格: 1440 文件 6 列, 文件夹入口与文件卡片分开; 排序目录名称自然序.
  await page.click('[data-cb-view="grid"]');
  await waitFor(() => page.evaluate("!document.querySelector('#cb-view-grid').hidden"), 'grid visible');
  const grid = await page.evaluate(`(() => {
    const files = document.querySelector('.cb-shelf-files');
    const folders = document.querySelector('.cb-shelf-folders');
    const card = document.querySelector('#cb-view-grid .cb-grid-item[data-native-path-encoded="a.md"]');
    return {
      cols: getComputedStyle(files).gridTemplateColumns.split(' ').filter(Boolean).length,
      folderCols: folders ? getComputedStyle(folders).gridTemplateColumns.split(' ').filter(Boolean).length : 0,
      folderTile: !!document.querySelector('.cb-grid-folder .cb-folder-tile'),
      paper: !!card.querySelector('.cb-papericon'),
      photo: false,
      tone: card.className.includes('cb-tone-md'),
      stem: card.querySelector('.cb-name-stem')?.textContent,
      suffix: card.querySelector('.cb-name-suffix')?.textContent,
      gridMenu: !!card.querySelector('details.cb-item-menu'),
    };
  })()`);
  // 自然序: 测站2 在 测站10 前 (目录页和排序一致).
  const nat = join(fixture, 'natural');
  mkdirSync(nat, { recursive: true });
  writeFileSync(join(nat, '测站2.csv'), 'a\n');
  writeFileSync(join(nat, '测站10.csv'), 'a\n');
  await page.goto(BASE + '/natural?sort=Name:Asc&hidden=0');
  await waitFor(() => page.evaluate("document.querySelectorAll('#cb-view-list tr.cb-row').length === 2"), 'natural ready');
  const naturalList = await page.evaluate("[...document.querySelectorAll('#cb-view-list tr.cb-row')].map(r => r.title)");
  // 书桌 JSON 走数字感知自然序 (测站2 在 测站10 前); 列表 Name:Asc 保留字面序.
  const naturalDeskLoad = waitForLoad(page);
  await page.click('[data-cb-view="desk"]');
  await naturalDeskLoad;
  await waitFor(() => page.evaluate("document.querySelectorAll('.desk-list .desk-row[data-native-path-encoded]').length === 2"), 'natural desk ready');
  const naturalDesk = await page.evaluate("[...document.querySelectorAll('.desk-list .desk-row[data-native-path-encoded]')].map(r => r.title)");
  rmSync(nat, { recursive: true, force: true });
  // 搜索页: 统一顶栏 + 结果位置列 + 保留回书桌可达动作, 搜索不新增书桌布局.
  await page.goto(BASE + '/__/search?q=leaf&sort=Size:Desc&hidden=1');
  await waitFor(() => page.evaluate("!!document.querySelector('#cb-view-list tr.cb-row[data-browser-entry]')"), 'search ready');
  const search = await page.evaluate(`(() => {
    const top = document.querySelector('header.cb-topbar');
    return {
      top: !!top,
      brand: !!top.querySelector('.cb-brand'),
      finderInput: top.querySelector('#cb-search-q')?.value,
      viewButtons: [...top.querySelectorAll('[data-cb-view]')].map(el => el.dataset.cbView),
      deskLinks: document.querySelectorAll('.cb-desk-link').length,
      deskLayout: !!document.querySelector('.cb-desk-shell,.desk-files'),
      headers: [...document.querySelectorAll('#cb-view-list thead th')].map(th => th.textContent.replace(/\s+/g, ' ').trim()),
      rows: [...document.querySelectorAll('#cb-view-list tr.cb-row[data-browser-entry]')].map(r => ({
        title: r.title, location: r.querySelectorAll('td')[1]?.textContent.trim(),
      })),
    };
  })()`);
  const ok = list.top && list.brand === 'Chapbook' && /fixture|cb-mode/.test(list.pathText || '') &&
    list.views.length === 3 && list.views.some(v => v[0] === 'list' && v[1] === 'true') &&
    list.finder && list.refresh && list.more && linksOk &&
    list.rowH === 45 && list.stem === 'a' && list.suffix === '.md' &&
    list.type === 'Markdown' && /\d+/.test(list.size || '') &&
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(list.modified || '') &&
    list.extraDisplay.every(d => d === 'none') && list.eyeOpacity === '0' && !list.menuOpen && menuOk &&
    list.sortCount === 12 && list.sortValues.includes('LastAccess:Desc') && list.sortValues.includes('Creation:Asc') &&
    ['名称', '类型', '大小', '修改时间'].every(h => list.headers.some(x => x.startsWith(h))) &&
    extra.cells.length === 2 && extra.cells.every(([d, t]) => d !== 'none' && t.length > 0) &&
    extra.headers.every(d => d !== 'none') && extra.pressed === 'true' &&
    narrow.extra === 'none' && narrow.overflow &&
    compact.h === 35 && compact.pref === 'compact' && compact.pressed === 'true' &&
    grid.cols === 6 && grid.folderCols >= 3 && grid.folderTile && grid.paper && grid.tone &&
    grid.stem === 'a' && grid.suffix === '.md' && grid.gridMenu &&
    naturalList.length === 2 && naturalList[0] === '测站10.csv' && naturalList[1] === '测站2.csv' &&
    naturalDesk.length === 2 && naturalDesk[0] === '测站2.csv' && naturalDesk[1] === '测站10.csv' &&
    search.top && search.brand && search.finderInput === 'leaf' &&
    search.viewButtons.includes('list') && search.viewButtons.includes('grid') &&
    search.deskLinks === 1 && !search.deskLayout &&
    search.headers.some(h => h.startsWith('位置')) &&
    search.rows.length >= 1 && search.rows.every(r => typeof r.location === 'string' && r.location.length > 0) &&
    pageErrors.length === 0;
  rec('A1 unified topbar, list/grid surfaces, menus, density and extra columns', ok,
    JSON.stringify({ list, linksOk, menuOk, extra, narrow, compact, grid, naturalList, naturalDesk, search, errors: pageErrors }));
});

await runScenario('A2 preview panel: split, opened/selected independent, view/desk handoff, source and toggle', async () => {
  const { page, pageErrors } = await fresh(1440, 900);
  await waitFor(() => page.evaluate("!!document.querySelector('#cb-view-list tr.cb-row[data-native-path-encoded=\"a.md\"]')"), 'list ready');
  const len0 = await page.evaluate('history.length');
  const url0 = await page.evaluate('location.href');
  await page.click('tr.cb-row[data-native-path-encoded="a.md"] [data-cb-action="preview"]');
  await waitFor(() => page.evaluate(`(() => {
    const p = document.getElementById('cb-preview');
    return p && !p.hidden && document.body.classList.contains('cb-panel-open') &&
      p.querySelector('.cb-doc.cb-paper')?.textContent.includes('page a.');
  })()`), 'preview open');
  const open = await page.evaluate(`(() => {
    const p = document.getElementById('cb-preview');
    const doc = p.querySelector('.cb-doc.cb-paper');
    const row = document.querySelector('#cb-view-list tr.cb-row[data-native-path-encoded="a.md"]');
    return {
      docInToolbar: !!p.querySelector('.cb-preview-toolbar .paper-bar'),
      docOwnBar: !!doc.querySelector(':scope > .paper-bar'),
      title: p.querySelector('#cb-preview-title')?.textContent.trim(),
      rowSelected: row.classList.contains('cb-selected'),
      rowOpened: row.classList.contains('cb-opened'),
      current: row.getAttribute('aria-current'),
      pin: row.querySelector('.cb-pin')?.textContent.trim(),
      sourceHidden: p.querySelector('[data-cb-action="source"]').hidden,
      native: !!p.querySelector('[data-cb-action="native"]'),
      downloadDisabled: p.querySelector('[data-cb-action="download"]').disabled,
      fullDisabled: p.querySelector('[data-cb-action="full"]').disabled,
      selected: history.state.cb.selected, opened: history.state.cb.opened, openedKind: history.state.cb.openedKind,
      cols: getComputedStyle(document.querySelector('.cb-shelf-files') || document.querySelector('#cb-view-list')).display,
      mainWidth: document.querySelector('main.cb-main').getBoundingClientRect().width,
      previewWidth: p.getBoundingClientRect().width,
    };
  })()`);
  await page.evaluate("window.__previewDoc = document.querySelector('#cb-preview .cb-doc'); window.__a2 = true;");
  await pressKey(page, 'j', 'KeyJ', 74);
  const moved = await page.evaluate(`(() => {
    const sel = document.querySelector('#cb-view-list .cb-selected');
    const opened = document.querySelector('#cb-view-list .cb-opened');
    const p = document.getElementById('cb-preview');
    return {
      selected: sel?.title, opened: opened?.title,
      sameDoc: p.querySelector('.cb-doc') === window.__previewDoc,
      panelTitle: p.querySelector('#cb-preview-title')?.textContent.trim(),
      stateSelected: history.state.cb.selected, stateOpened: history.state.cb.opened,
    };
  })()`);
  await pressKey(page, 'v', 'KeyV', 86);
  await waitFor(() => page.evaluate("!document.querySelector('#cb-view-grid').hidden"), 'grid after V');
  const grid = await page.evaluate(`(() => {
    const sel = document.querySelector('#cb-view-grid .cb-selected');
    const opened = document.querySelector('#cb-view-grid .cb-opened');
    const p = document.getElementById('cb-preview');
    return {
      selected: sel?.title, opened: opened?.title, sameDoc: p.querySelector('.cb-doc') === window.__previewDoc,
      cols: getComputedStyle(document.querySelector('.cb-shelf-files')).gridTemplateColumns.split(' ').filter(Boolean).length,
      marker: window.__a2, len: history.length, href: location.href, panelOpen: !p.hidden,
    };
  })()`);
  // 网格 -> 书桌: 完整页交接保留 01 阅读、02 仅选中, URL/历史项不增.
  const loadedDesk = waitForLoad(page);
  await page.click('[data-cb-view="desk"]');
  await loadedDesk;
  await waitFor(() => page.evaluate(`!!document.querySelector('.cb-desk-shell') && !!document.querySelector('.desk-target[title="big.bin"]')`), 'desk handoff');
  const desk = await page.evaluate(`(() => {
    const sel = document.querySelector('.desk-list .desk-target');
    const openRow = document.querySelector('.desk-list .desk-row[title="a.md"]');
    const content = document.querySelector('.desk-content');
    return {
      selected: sel?.title, openedPin: openRow?.querySelector('.cb-pin')?.textContent.trim(),
      opened: history.state.cb.opened, openedKind: history.state.cb.openedKind,
      selectedState: history.state.cb.selected, view: history.state.cb.view,
      content: content?.textContent.includes('page a.'), len: history.length, href: location.href,
      topbar: !!document.querySelector('.cb-desk-shell header.cb-topbar'),
    };
  })()`);
  // 书桌 -> 列表: 01 预览恢复, 02 仍选中; 历史/URL 不变.
  const loadedList = waitForLoad(page);
  await page.click('.cb-desk-shell [data-cb-view="list"]');
  await loadedList;
  await waitFor(() => page.evaluate(`(() => {
    const p = document.getElementById('cb-preview');
    return p && !p.hidden && p.textContent.includes('page a.') &&
      document.querySelector('#cb-view-list .cb-selected')?.title === 'big.bin' &&
      document.querySelector('#cb-view-list .cb-opened')?.title === 'a.md';
  })()`), 'list restored');
  const list = await page.evaluate(`(() => ({
    view: history.state.cb.view, selected: history.state.cb.selected, opened: history.state.cb.opened,
    len: history.length, href: location.href, panelOpen: !document.getElementById('cb-preview').hidden,
  }))()`);
  // 预览工具条开关: 面板打开时按钮收起面板, 不换成当前选中项.
  await page.click('[data-cb-preview-toggle]');
  await waitFor(() => page.evaluate("document.getElementById('cb-preview').hidden && !document.body.classList.contains('cb-panel-open')"), 'preview closed by toggle');
  const closed = await page.evaluate(`(() => ({
    opened: history.state.cb.opened, selected: history.state.cb.selected,
    openedRows: document.querySelectorAll('#cb-view-list .cb-opened').length,
    selected: document.querySelector('#cb-view-list .cb-selected')?.title,
  }))()`);
  // P 预览选中 leaf.md / 再按 P 收起.
  await page.click('#cb-view-list tr.cb-row[data-native-path-encoded="leaf.md"] td:nth-child(2)');
  await pressKey(page, 'p', 'KeyP', 80);
  await waitFor(() => page.evaluate("document.getElementById('cb-preview')?.textContent.includes('leaf page.') && !document.getElementById('cb-preview').hidden"), 'P preview leaf');
  const pLeaf = await page.evaluate("({ title: document.getElementById('cb-preview-title').textContent.trim(), opened: history.state.cb.opened })");
  await pressKey(page, 'p', 'KeyP', 80);
  await waitFor(() => page.evaluate("document.getElementById('cb-preview').hidden"), 'P closes');
  const pClosed = await page.evaluate("history.state.cb.opened === null && document.querySelectorAll('#cb-view-list .cb-opened').length === 0");
  // HTML 预览: 沙箱 iframe + 源码切换; 图片卡片预览真实 img.
  writeFileSync(join(fixture, 'notes.htm'), '<!doctype html><title>n</title><h1>notes</h1><p>safe</p>');
  writeFileSync(join(fixture, 'pic.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nS8AAAAASUVORK5CYII=', 'base64'));
  await page.goto(BASE + '/?sort=Name:Asc&hidden=0');
  await waitFor(() => page.evaluate("!!document.querySelector('#cb-view-list tr.cb-row[data-native-path-encoded=\"notes.htm\"]')"), 'html row');
  await page.click('tr.cb-row[data-native-path-encoded="notes.htm"] [data-cb-action="preview"]');
  await waitFor(() => page.evaluate("!!document.querySelector('#cb-preview .cb-html-frame') && !document.getElementById('cb-preview').hidden"), 'html preview');
  const html = await page.evaluate(`(() => {
    const p = document.getElementById('cb-preview');
    const frame = p.querySelector('.cb-html-frame');
    return {
      sandbox: frame?.getAttribute('sandbox') || frame?.sandbox?.value,
      sourceHidden: p.querySelector('[data-cb-action="source"]').hidden,
      sourceLabel: p.querySelector('[data-cb-action="source"]').textContent.trim(),
    };
  })()`);
  await page.click('#cb-preview [data-cb-action="source"]');
  await waitFor(() => page.evaluate("document.querySelector('#cb-preview-content pre')?.textContent.includes('<h1>notes</h1>')"), 'html source');
  const source = await page.evaluate(`(() => ({
    label: document.querySelector('#cb-preview [data-cb-action="source"]').textContent.trim(),
    frame: !!document.querySelector('#cb-preview .cb-html-frame'),
  }))()`);
  await page.click('#cb-preview [data-cb-action="source"]');
  await waitFor(() => page.evaluate("!!document.querySelector('#cb-preview .cb-html-frame')"), 'html rendered again');
  await page.click('[data-cb-preview-toggle]');
  await waitFor(() => page.evaluate("document.getElementById('cb-preview').hidden"), 'html preview closed');
  await page.click('[data-cb-view="grid"]');
  await waitFor(() => page.evaluate("!!document.querySelector('#cb-view-grid .cb-grid-item[data-native-path-encoded=\"pic.png\"]')"), 'image card');
  const photo = await page.evaluate(`(() => {
    const card = document.querySelector('#cb-view-grid .cb-grid-item[data-native-path-encoded="pic.png"]');
    const img = card.querySelector('img.cb-photo');
    return { hasPhoto: !!img, src: img?.getAttribute('src'), previewBtn: !!card.querySelector('.cb-picture[data-cb-action="preview"]') };
  })()`);
  await page.click('#cb-view-grid .cb-grid-item[data-native-path-encoded="pic.png"] .cb-picture');
  await waitFor(() => page.evaluate("!!document.querySelector('#cb-preview .cb-frag-photo img, #cb-preview-content img') && !document.getElementById('cb-preview').hidden"), 'image preview');
  const image = await page.evaluate(`(() => {
    const img = document.querySelector('#cb-preview-content img');
    return { inPanel: !!img, natural: img ? img.complete : false };
  })()`);
  rmSync(join(fixture, 'notes.htm'));
  rmSync(join(fixture, 'pic.png'));
  // 分栏宽度按 2026-12 反馈 clamp(320px, 32%, 520px)；网格容器 <= 640 时双列。
  const ok = open.docInToolbar && !open.docOwnBar && open.title === 'a.md' &&
    open.rowSelected && open.rowOpened && open.current === 'true' &&
    open.pin === '预览中' && open.sourceHidden && open.native &&
    !open.downloadDisabled && !open.fullDisabled &&
    open.selected === 'a.md' && open.opened === 'a.md' && open.openedKind === 'reading' &&
    near(open.mainWidth, splitMainWidth(1440)) && open.previewWidth > open.mainWidth - 2 &&
    moved.selected === 'big.bin' && moved.opened === 'a.md' && moved.sameDoc &&
    moved.panelTitle === 'a.md' && moved.stateSelected === 'big.bin' && moved.stateOpened === 'a.md' &&
    grid.selected === 'big.bin' && grid.opened === 'a.md' && grid.sameDoc && grid.cols === 2 &&
    grid.marker === true && grid.len === len0 && grid.href === url0 && grid.panelOpen &&
    desk.selected === 'big.bin' && desk.openedPin === '阅读中' &&
    desk.opened === 'a.md' && desk.openedKind === 'reading' && desk.selectedState === 'big.bin' &&
    desk.view === 'desk' && desk.content && desk.len === len0 && desk.href === url0 && desk.topbar &&
    list.view === 'list' && list.selected === 'big.bin' && list.opened === 'a.md' &&
    list.len === len0 && list.href === url0 && list.panelOpen &&
    closed.opened === null && closed.selected === 'big.bin' && closed.openedRows === 0 &&
    pLeaf.opened === 'leaf.md' && pClosed &&
    html.sandbox === 'allow-scripts' && !html.sourceHidden && html.sourceLabel === '源码' &&
    source.label === '页面' && !source.frame &&
    photo.hasPhoto && photo.src && photo.previewBtn &&
    image.inPanel && pageErrors.length === 0;
  rec('A2 preview panel: split, opened/selected independent, view/desk handoff, source and toggle', ok,
    JSON.stringify({ open, moved, grid, desk, list, closed, pLeaf, pClosed, html, source, photo, image, errors: pageErrors }));
});

await runScenario('A3 mobile: two-line list, two-column grid, bottom sheets, full-screen preview and return', async () => {
  const mob = join(fixture, 'mobile');
  mkdirSync(mob, { recursive: true });
  // 固定跨年样本时间: 本地中午, 避开时区/夏令时边界; 断言产品显示的实际格式化时间而非年份正则.
  const fixedMtime = new Date(2020, 4, 17, 12, 30, 0);
  const fixedStamp = `${fixedMtime.getFullYear()}-${pad2(fixedMtime.getMonth() + 1)}-` +
    `${pad2(fixedMtime.getDate())} ${pad2(fixedMtime.getHours())}:${pad2(fixedMtime.getMinutes())}`;
  for (let i = 0; i < 18; i++) {
    const itemPath = join(mob, `item-${String(i).padStart(2, '0')}.md`);
    writeFileSync(itemPath, `# M${i}\n\nmobile text ${i}.\n`);
    utimesSync(itemPath, fixedMtime, fixedMtime);
  }
  const item0Bytes = Buffer.byteLength('# M0\n\nmobile text 0.\n', 'utf8');
  const { page, pageErrors } = await fresh(390, 844, false, true);
  await page.goto(BASE + '/mobile?sort=Name:Asc&hidden=0');
  await waitFor(() => page.evaluate("!!document.querySelector('#cb-view-list tr.cb-row[data-native-path-encoded=\"mobile/item-00.md\"]')"), 'mobile list ready');
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 });
  const list = await page.evaluate(`(() => {
    const top = document.querySelector('header.cb-topbar');
    const row = document.querySelector('#cb-view-list tr.cb-row[data-native-path-encoded="mobile/item-00.md"]');
    const eye = row.querySelector('.cb-row-eye');
    const more = row.querySelector('.cb-row-more');
    return {
      topH: top.offsetHeight,
      pathRow: !!top.querySelector('.cb-path'),
      rowH: row.offsetHeight,
      fine: row.querySelector('.cb-fine')?.textContent.trim(),
      fineDisplay: getComputedStyle(row.querySelector('.cb-fine')).display,
      eyeOpacity: getComputedStyle(eye).opacity, eyeH: eye.offsetHeight,
      moreH: more.offsetHeight,
      footerHints: getComputedStyle(document.querySelector('.cb-foot-hints')).display,
      counts: getComputedStyle(document.querySelector('.cb-counts')).display,
      cols: null,
    };
  })()`);
  // 条目菜单: 手机底部菜单, 关闭后焦点回到 summary.
  await page.click('tr.cb-row[data-native-path-encoded="mobile/item-00.md"] details.cb-item-menu > summary');
  await waitFor(() => page.evaluate("document.querySelector('tr.cb-row[data-native-path-encoded=\"mobile/item-00.md\"] details.cb-item-menu').open"), 'mobile item menu');
  const sheet = await page.evaluate(`(() => {
    const d = document.querySelector('tr.cb-row[data-native-path-encoded="mobile/item-00.md"] details.cb-item-menu');
    const p = d.querySelector('.cb-item-menu-panel');
    const r = p.getBoundingClientRect();
    const items = [...p.querySelectorAll('.cb-menu-item')].filter(el => el.getClientRects().length);
    return {
      pos: getComputedStyle(p).position, left: r.left, right: innerWidth - r.right, bottom: innerHeight - r.bottom,
      width: r.width, minItemH: Math.min(...items.map(el => el.offsetHeight)),
      items: items.map(el => el.textContent.replace(/\s+/g, ' ').trim()),
    };
  })()`);
  await pressKey(page, 'Escape', 'Escape', 27);
  await waitFor(() => page.evaluate(`(() => {
    const d = document.querySelector('tr.cb-row[data-native-path-encoded="mobile/item-00.md"] details.cb-item-menu');
    return !d.open && document.activeElement === d.querySelector('summary');
  })()`), 'mobile menu escape');
  // 滚动后打开全屏预览, 关闭回原处 (滚动与选中都恢复).
  await page.evaluate("document.querySelector('[data-cb-scroll]').scrollTop = 420");
  await sleep(120);
  const scrollBefore = await page.evaluate("document.querySelector('[data-cb-scroll]').scrollTop");
  await page.click('tr.cb-row[data-native-path-encoded="mobile/item-12.md"] [data-cb-action="preview"]');
  await waitFor(() => page.evaluate("document.getElementById('cb-preview')?.textContent.includes('mobile text 12.') && !document.getElementById('cb-preview').hidden"), 'mobile preview open');
  const preview = await page.evaluate(`(() => {
    const p = document.getElementById('cb-preview');
    const r = p.getBoundingClientRect();
    return {
      rect: [r.left, r.top, r.width, r.height], viewport: [innerWidth, innerHeight],
      bodyOpen: document.body.classList.contains('cb-panel-open'),
      topbar: getComputedStyle(document.querySelector('.cb-topbar')).display,
      main: getComputedStyle(document.querySelector('.cb-workspace > .cb-main')).display,
      back: getComputedStyle(document.querySelector('[data-cb-preview-back]')).display,
      actions: getComputedStyle(document.querySelector('.cb-preview-actions')).display,
      more: getComputedStyle(document.querySelector('[data-cb-preview-more]')).display,
      paperBarInToolbar: !!p.querySelector('.cb-preview-toolbar .paper-bar'),
      titleH: document.querySelector('#cb-preview-title').getBoundingClientRect().height,
    };
  })()`);
  await page.click('[data-cb-preview-more]');
  await waitFor(() => page.evaluate("getComputedStyle(document.querySelector('.cb-preview-actions')).display !== 'none'"), 'mobile preview actions');
  const actions = await page.evaluate(`(() => {
    const a = document.querySelector('.cb-preview-actions');
    const r = a.getBoundingClientRect();
    const items = [...a.querySelectorAll('.cb-text-btn')].filter(el => el.getClientRects().length);
    return { pos: getComputedStyle(a).position, bottom: innerHeight - r.bottom, left: r.left, right: innerWidth - r.right,
      minH: Math.min(...items.map(el => el.offsetHeight)), labels: items.map(el => el.textContent.trim()) };
  })()`);
  await pressKey(page, 'Escape', 'Escape', 27);
  await waitFor(() => page.evaluate("getComputedStyle(document.querySelector('.cb-preview-actions')).display === 'none'"), 'actions escape');
  await page.click('[data-cb-preview-back]');
  await waitFor(() => page.evaluate("document.getElementById('cb-preview').hidden && !document.body.classList.contains('cb-panel-open')"), 'mobile back closes');
  const backState = await page.evaluate(`(() => ({
    scroll: document.querySelector('[data-cb-scroll]').scrollTop,
    selected: document.querySelector('#cb-view-list .cb-selected')?.title,
    main: getComputedStyle(document.querySelector('.cb-workspace > .cb-main')).display,
  }))()`);
  // 双列网格 + 缩略图按钮打开全屏预览.
  await page.click('[data-cb-view="grid"]');
  await waitFor(() => page.evaluate("!document.querySelector('#cb-view-grid').hidden"), 'mobile grid');
  const grid = await page.evaluate(`(() => {
    const shelf = document.querySelector('.cb-shelf-files');
    const card = document.querySelector('#cb-view-grid .cb-grid-item[data-native-path-encoded="mobile/item-00.md"]');
    return {
      cols: getComputedStyle(shelf).gridTemplateColumns.split(' ').filter(Boolean).length,
      cardW: card.offsetWidth,
      overflow: document.documentElement.scrollWidth <= innerWidth + 1,
      eyeOpacity: getComputedStyle(card.querySelector('.cb-row-eye')).opacity,
      moreH: card.querySelector('.cb-row-more').offsetHeight,
      tileDate: card.querySelector('.cb-tiledate')?.textContent.trim(),
    };
  })()`);
  await page.click('#cb-view-grid .cb-grid-item[data-native-path-encoded="mobile/item-00.md"] .cb-picture');
  await waitFor(() => page.evaluate("document.getElementById('cb-preview')?.textContent.includes('mobile text 0') && !document.getElementById('cb-preview').hidden"), 'mobile grid preview');
  await page.click('[data-cb-preview-back]');
  await waitFor(() => page.evaluate("document.getElementById('cb-preview').hidden"), 'mobile grid preview closed');
  rmSync(mob, { recursive: true, force: true });
  const ok = list.topH < 120 && list.pathRow && list.rowH >= 60 && list.rowH <= 72 &&
    list.fine === `${item0Bytes} B · ${fixedStamp}` && list.fineDisplay === 'block' &&
    list.eyeOpacity === '1' && list.eyeH >= 40 && list.moreH >= 40 &&
    list.footerHints === 'none' && list.counts === 'none' &&
    sheet.pos === 'fixed' && sheet.left <= 9 && sheet.right <= 9 && sheet.bottom <= 9 &&
    sheet.width > 360 && sheet.minItemH >= 44 &&
    sheet.items.some(t => t.includes('在书桌中打开')) && sheet.items.some(t => t.includes('新标签打开')) &&
    scrollBefore > 100 && backState.scroll === scrollBefore && backState.selected === 'item-12.md' &&
    backState.main !== 'none' &&
    preview.rect[0] === 0 && preview.rect[1] === 0 && preview.rect[2] === 390 && preview.rect[3] === 844 &&
    preview.bodyOpen && preview.topbar === 'none' && preview.main === 'none' &&
    preview.back === 'flex' && preview.actions === 'none' && preview.more === 'flex' &&
    preview.paperBarInToolbar && preview.titleH > 0 && preview.titleH <= 24 &&
    actions.pos === 'fixed' && actions.bottom <= 9 && actions.left <= 9 && actions.right <= 9 &&
    actions.minH >= 44 && actions.labels.some(t => t.includes('新标签')) &&
    grid.cols === 2 && grid.cardW > 150 && grid.overflow && grid.eyeOpacity === '1' && grid.moreH >= 38 &&
    grid.tileDate === `· ${fixedStamp}` && pageErrors.length === 0;
  rec('A3 mobile: two-line list, two-column grid, bottom sheets, full-screen preview and return', ok,
    JSON.stringify({ list, sheet, scrollBefore, preview, actions, backState, grid, errors: pageErrors }));
});

await runScenario('A4 filter, search empty state, narrow 800 split and dark tokens', async () => {
  const { page, pageErrors } = await fresh(1440, 900);
  await waitFor(() => page.evaluate("!!document.querySelector('#cb-view-list tr.cb-row[data-native-path-encoded=\"a.md\"]')"), 'list ready');
  // 当前目录筛选: 只影响当前列表; 无匹配显示清除按钮; Esc 清空.
  await page.evaluate("document.querySelector('#cb-filter-input').focus()");
  await page.send('Input.insertText', { text: 'a.md' });
  await waitFor(() => page.evaluate("!document.querySelector('#cb-view-list tr.cb-row[data-native-path-encoded=\"a.md\"]').hidden && document.querySelectorAll('#cb-view-list tr.cb-row:not([hidden])').length === 1"), 'filter narrow');
  await pressKey(page, 'Escape', 'Escape', 27);
  await waitFor(() => page.evaluate("document.querySelector('#cb-filter-input').value === '' && document.querySelectorAll('#cb-view-list tr.cb-row:not([hidden])').length > 1"), 'filter escape');
  await page.evaluate("document.querySelector('#cb-filter-input').focus()");
  await page.send('Input.insertText', { text: 'zzz-no-hit' });
  await waitFor(() => page.evaluate("!!document.querySelector('.cb-filter-empty [data-cb-clear-filter]') && document.querySelector('.cb-filter-empty').getClientRects().length > 0"), 'filter empty');
  const filterEmpty = await page.evaluate(`(() => ({
    text: document.querySelector('.cb-filter-empty').textContent.trim(),
    count: document.querySelector('[data-cb-foot-count]').textContent.trim(),
    openedDirty: document.body.dataset.cbHidden,
  }))()`);
  await page.click('[data-cb-clear-filter]');
  await waitFor(() => page.evaluate("!document.querySelector('.cb-filter-empty') && document.querySelectorAll('#cb-view-list tr.cb-row:not([hidden])').length > 1"), 'filter cleared');
  // 搜索无结果: 列表/网格 + 位置列仍可用, 顶栏统一, 回书桌可达.
  await page.goto(BASE + '/__/search?q=zzz-no-hit&sort=Name:Asc&hidden=0');
  await waitFor(() => page.evaluate("!!document.querySelector('header.cb-topbar')"), 'search empty ready');
  const searchEmpty = await page.evaluate(`(() => ({
    text: document.querySelector('main.cb-main').textContent.replace(/\s+/g, ' ').trim(),
    count: document.querySelector('[data-cb-foot-count]').textContent.trim(),
    viewButtons: [...document.querySelectorAll('.cb-view-group [data-cb-view]')].map(el => el.dataset.cbView),
    deskLinks: document.querySelectorAll('.cb-desk-link').length,
    deskLayout: !!document.querySelector('.cb-desk-shell,.desk-files'),
    emptyRows: document.querySelectorAll('tr.cb-row').length,
  }))()`);
  // 800 窄分栏: 预览打开时无横向溢出; 动作收进 "⋯" 弹出层; 主区/预览都可读.
  await page.send('Emulation.setDeviceMetricsOverride', { width: 800, height: 900, deviceScaleFactor: 0, mobile: false });
  await page.goto(BASE + '/?sort=Name:Asc&hidden=0');
  await waitFor(() => page.evaluate("!!document.querySelector('#cb-view-list tr.cb-row[data-native-path-encoded=\"a.md\"]')"), 'narrow list');
  await page.click('tr.cb-row[data-native-path-encoded="a.md"] [data-cb-action="preview"]');
  await waitFor(() => page.evaluate("!document.getElementById('cb-preview').hidden && !!document.querySelector('#cb-preview .cb-paper')"), 'narrow preview');
  const narrow = await page.evaluate(`(() => {
    const p = document.getElementById('cb-preview');
    const bar = p.querySelector('.cb-preview-toolbar');
    return {
      overflow: document.documentElement.scrollWidth <= innerWidth + 1,
      mainW: document.querySelector('main.cb-main').getBoundingClientRect().width,
      panelW: p.getBoundingClientRect().width,
      toolbarOverflow: bar.scrollWidth <= bar.clientWidth + 2,
      more: getComputedStyle(p.querySelector('[data-cb-preview-more]')).display,
      actions: getComputedStyle(p.querySelector('.cb-preview-actions')).display,
      paperW: p.querySelector('.cb-paper p')?.getBoundingClientRect().width || 0,
    };
  })()`);
  await page.click('[data-cb-preview-more]');
  await waitFor(() => page.evaluate("getComputedStyle(document.querySelector('#cb-preview .cb-preview-actions')).display !== 'none'"), 'narrow actions open');
  const narrowMenu = await page.evaluate(`(() => {
    const a = document.querySelector('#cb-preview .cb-preview-actions');
    const r = a.getBoundingClientRect();
    return { right: innerWidth - r.right, top: r.top, inside: r.left >= 0 && r.right <= innerWidth + 1 };
  })()`);
  // 深色系统主题: 界面 token 改变, 纸面仍为白纸.
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  const light = await page.evaluate(`(() => ({
    surface: getComputedStyle(document.body).getPropertyValue('--cb-ui-surface').trim(),
    paper: getComputedStyle(document.querySelector('#cb-preview .cb-paper')).backgroundColor,
  }))()`);
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await sleep(150);
  const dark = await page.evaluate(`(() => ({
    surface: getComputedStyle(document.body).getPropertyValue('--cb-ui-surface').trim(),
    paper: getComputedStyle(document.querySelector('#cb-preview .cb-paper')).backgroundColor,
    scheme: getComputedStyle(document.documentElement).colorScheme,
  }))()`);
  const ok = filterEmpty.text.includes('没有匹配') && filterEmpty.count === '0 项' &&
    searchEmpty.text.includes('没有找到') && searchEmpty.count === '0 项' &&
    searchEmpty.viewButtons.includes('list') && searchEmpty.viewButtons.includes('grid') &&
    searchEmpty.deskLinks === 1 && !searchEmpty.deskLayout && searchEmpty.emptyRows === 0 &&
    narrow.overflow && near(narrow.mainW, splitMainWidth(800)) &&
    near(narrow.panelW, 800 - splitMainWidth(800)) &&
    narrow.toolbarOverflow && narrow.more !== 'none' && narrow.actions === 'none' &&
    narrow.paperW > 250 && narrowMenu.inside && narrowMenu.right <= 20 &&
    light.surface !== dark.surface && light.paper === 'rgb(255, 255, 255)' && dark.paper === light.paper &&
    /dark/.test(dark.scheme) && pageErrors.length === 0;
  rec('A4 filter, search empty state, narrow 800 split and dark tokens', ok,
    JSON.stringify({ filterEmpty, searchEmpty, narrow, narrowMenu, light, dark, errors: pageErrors }));
});

await runScenario('A5 4K DPR 1.5 grid 9->2 columns and 17px paper 1360', async () => {
  const { page, pageErrors } = await fresh(1440, 900);
  await page.send('Emulation.setDeviceMetricsOverride', { width: 2560, height: 1440, deviceScaleFactor: 1.5, mobile: false });
  await page.goto(BASE + '/?sort=Name:Asc&hidden=0');
  await waitFor(() => page.evaluate("devicePixelRatio === 1.5 && !!document.querySelector('#cb-view-list')"), '4k list');
  await page.click('[data-cb-view="grid"]');
  await waitFor(() => page.evaluate("!document.querySelector('#cb-view-grid').hidden"), '4k grid');
  const full = await page.evaluate("getComputedStyle(document.querySelector('.cb-shelf-files')).gridTemplateColumns.split(' ').filter(Boolean).length");
  // 打开预览: 主区收窄, 文件列 9 -> 4.
  await page.click('#cb-view-grid .cb-grid-item[data-native-path-encoded="a.md"] .cb-picture');
  await waitFor(() => page.evaluate("!document.getElementById('cb-preview').hidden"), '4k preview');
  const split = await page.evaluate(`(() => ({
    cols: getComputedStyle(document.querySelector('.cb-shelf-files')).gridTemplateColumns.split(' ').filter(Boolean).length,
    mainW: document.querySelector('main.cb-main').getBoundingClientRect().width,
    panelW: document.getElementById('cb-preview').getBoundingClientRect().width,
    overflow: document.documentElement.scrollWidth <= innerWidth + 1,
  }))()`);
  // 列表/网格预览正文: 4K/150% 下 17px 正文仍为 1360px (不只量书桌).
  const paperDir = join(fixture, 'paper4k');
  mkdirSync(paperDir, { recursive: true });
  const text = Array.from({ length: 80 }, (_, i) => `${i} ${'一段足够换行的文字。'.repeat(20)}`).join('\n\n');
  writeFileSync(join(paperDir, 'chapter.md'), '# Chapter\n\n' + text);
  await page.click('[data-cb-preview-toggle]');
  await waitFor(() => page.evaluate("document.getElementById('cb-preview').hidden"), '4k preview closed');
  await page.goto(BASE + '/paper4k?sort=Name:Asc&hidden=0');
  await waitFor(() => page.evaluate("!!document.querySelector('#cb-view-grid .cb-grid-item[data-native-path-encoded=\"paper4k/chapter.md\"]')"), '4k grid chapter');
  await page.click('#cb-view-grid .cb-grid-item[data-native-path-encoded="paper4k/chapter.md"] .cb-picture');
  await waitFor(() => page.evaluate("!!document.querySelector('#cb-preview-content .cb-paper p') && !document.getElementById('cb-preview').hidden"), '4k grid preview paper');
  await settleFrames(page);
  const gridPreviewPaper = await page.evaluate(`(() => ({
    width: document.querySelector('#cb-preview-content .cb-paper p').getBoundingClientRect().width,
    fontSize: getComputedStyle(document.querySelector('#cb-preview-content .cb-paper')).fontSize,
    toc: document.querySelector('#cb-preview-content #TOC')?.offsetWidth || 0,
    overflow: document.documentElement.scrollWidth <= innerWidth + 1,
    panelOpen: !document.getElementById('cb-preview').hidden,
  }))()`);
  await page.click('[data-cb-view="list"]');
  await waitFor(() => page.evaluate("!document.querySelector('#cb-view-list').hidden && !!document.querySelector('#cb-preview-content .cb-paper p')"), '4k list preview paper');
  await settleFrames(page);
  const listPreviewPaper = await page.evaluate(`(() => ({
    width: document.querySelector('#cb-preview-content .cb-paper p').getBoundingClientRect().width,
    fontSize: getComputedStyle(document.querySelector('#cb-preview-content .cb-paper')).fontSize,
    toc: document.querySelector('#cb-preview-content #TOC')?.offsetWidth || 0,
    overflow: document.documentElement.scrollWidth <= innerWidth + 1,
    panelOpen: !document.getElementById('cb-preview').hidden,
  }))()`);
  await page.click('[data-cb-preview-toggle]');
  await waitFor(() => page.evaluate("document.getElementById('cb-preview').hidden"), '4k list preview closed');
  // 独立阅读/书桌纸面: 17px 正文可达 1360px (默认 80em)，余宽足够时右侧目录拓宽到 330px.
  await page.evaluate("localStorage.setItem('cb-browse-view','desk')");
  await page.goto(BASE + '/?sort=Name:Asc&hidden=0');
  await page.goto(BASE + '/paper4k?sort=Name:Asc&hidden=0');
  await waitFor(() => page.evaluate("!!document.querySelector('.desk-row[title=\"chapter.md\"]')"), '4k paper row');
  await page.click('.desk-row[title="chapter.md"]');
  await waitFor(() => page.evaluate("!!document.querySelector('.desk-content .cb-paper p') && !!document.querySelector('.desk-bar .paper-bar')"), '4k paper open');
  const paper = await page.evaluate(`(() => {
    const p = document.querySelector('.desk-content .cb-paper p');
    const toc = document.querySelector('.desk-content #TOC');
    return {
      width: p.getBoundingClientRect().width,
      fontSize: getComputedStyle(document.querySelector('.desk-content .cb-paper')).fontSize,
      toc: toc?.offsetWidth || 0,
      barInToolbar: !!document.querySelector('.desk-bar .paper-bar'),
      overflow: document.documentElement.scrollWidth <= innerWidth + 1,
    };
  })()`);
  rmSync(paperDir, { recursive: true, force: true });
  const previewOk = (m) => m.panelOpen && m.width === 1360 && m.fontSize === '17px' &&
    m.toc === 330 && m.overflow;
  // 预览主区改为 clamp(320px, 32%, 520px)：2560 下 520px，容器 <= 640 时网格双列（原 48%/870px 时为 4 列）。
  const ok = full === 9 && split.cols === 2 && near(split.mainW, splitMainWidth(2560)) &&
    split.panelW > split.mainW && split.overflow &&
    previewOk(gridPreviewPaper) && previewOk(listPreviewPaper) &&
    paper.width === 1360 && paper.fontSize === '17px' && paper.toc === 330 &&
    paper.barInToolbar && paper.overflow && pageErrors.length === 0;
  rec('A5 4K DPR 1.5 grid 9->2 columns and 17px paper 1360', ok,
    JSON.stringify({ full, split, gridPreviewPaper, listPreviewPaper, paper, errors: pageErrors }));
});

/* =====================================================================
 * A8 跨视图续读: 打开文件 + 段落锚点/块内相对位置; Markdown 与 Org 双向.
 * ===================================================================== */
function makeResumeFixture(format) {
  const dirName = `resume-${format}`;
  const dir = join(fixture, dirName);
  mkdirSync(dir, { recursive: true });
  const sentence = '在山与海之间有一条不长的小路。沿着石阶向前走，能看到潮水慢慢退去，浅滩上的水鸟也渐渐多了起来。';
  for (const name of ['01', '02', '03']) {
    const paras = [];
    for (let i = 1; i <= 80; i++) paras.push(`P${String(i).padStart(3, '0')} ${sentence.repeat(4)}`);
    writeFileSync(join(dir, `${name}.${format}`), paras.join('\n\n') + '\n');
  }
  return dirName;
}

for (const format of ['md', 'org']) {
  await runScenario(`A8 reading anchor across list/grid/desk (${format}): opened 01, selected 02, P020→P045`, async () => {
    const dirName = makeResumeFixture(format);
    const enc01 = `${dirName}/01.${format}`;
    const enc02 = `${dirName}/02.${format}`;
    const name01 = `01.${format}`;
    const name02 = `02.${format}`;
    const { page, pageErrors } = await fresh(1440, 900);
    await page.goto(BASE + `/${dirName}?sort=Name:Asc&hidden=0`);
    await waitFor(() => page.evaluate(`!!document.querySelector('#cb-view-list tr.cb-row[data-native-path-encoded="${enc01}"]')`), 'resume list ready');
    const len0 = await page.evaluate('history.length');
    // 列表点 01 空白选中, 再按 P 预览 01.
    await page.click(`#cb-view-list tr.cb-row[data-native-path-encoded="${enc01}"] td:nth-child(2)`);
    await waitFor(() => page.evaluate(`history.state.cb.selected === ${JSON.stringify(enc01)}`), '01 selected');
    await pressKey(page, 'p', 'KeyP', 80);
    await waitFor(() => page.evaluate(`(() => {
      const p = document.getElementById('cb-preview');
      return p && !p.hidden && p.querySelector('.cb-paper')?.textContent.includes('P080') &&
        document.getElementById('cb-preview-title')?.textContent.trim() === ${JSON.stringify(enc01)};
    })()`), '01 preview open');
    await settleFrames(page);
    const scrollList = await scrollPaperTo(page, '#cb-preview-content', 'P020', 15);
    const listPos = await paperLineMetrics(page, '#cb-preview-content');
    await page.evaluate("window.__resumeDoc = document.querySelector('#cb-preview-content .cb-paper')");
    // 选中 02: 只移选, 不换预览正文.
    await pressKey(page, 'j', 'KeyJ', 74);
    await waitFor(() => page.evaluate(`history.state.cb.selected === ${JSON.stringify(enc02)} && history.state.cb.opened === ${JSON.stringify(enc01)}`), '02 selected, 01 still opened');
    const afterJ = await paperLineMetrics(page, '#cb-preview-content');
    const jState = await page.evaluate(`(() => ({
      selected: document.querySelector('#cb-view-list .cb-selected')?.title,
      opened: document.querySelector('#cb-view-list .cb-opened')?.title,
      title: document.getElementById('cb-preview-title')?.textContent.trim(),
      sameDoc: document.querySelector('#cb-preview-content .cb-paper') === window.__resumeDoc,
      len: history.length,
    }))()`);
    // V 切到网格: 原位切换, 不换文档/不增历史/阅读线仍是 P020.
    await pressKey(page, 'v', 'KeyV', 86);
    await waitFor(() => page.evaluate("!document.querySelector('#cb-view-grid').hidden"), 'grid after V');
    await settleFrames(page);
    const gridPos = await paperLineMetrics(page, '#cb-preview-content');
    const gridState = await page.evaluate(`(() => ({
      selected: document.querySelector('#cb-view-grid .cb-selected')?.title,
      opened: document.querySelector('#cb-view-grid .cb-opened')?.title,
      title: document.getElementById('cb-preview-title')?.textContent.trim(),
      sameDoc: document.querySelector('#cb-preview-content .cb-paper') === window.__resumeDoc,
      len: history.length,
      href: location.href,
    }))()`);
    // 去书桌: 可信完整页交接, 仍是 01 打开、02 选中, 阅读线回到 P020 同一相对位置.
    const loadedDesk = waitForLoad(page);
    await page.click('[data-cb-view="desk"]');
    await loadedDesk;
    await waitFor(() => page.evaluate(`(() => {
      const body = document.querySelector('.desk-content .cb-paper');
      const sel = document.querySelector('.desk-list .desk-row.cb-selected');
      const open = document.querySelector('.desk-list .desk-row.cb-opened');
      return !!body && body.textContent.includes('P080') &&
        sel?.title === ${JSON.stringify(name02)} && open?.title === ${JSON.stringify(name01)} &&
        open.querySelector('.cb-pin')?.textContent.trim() === '阅读中';
    })()`), 'desk handoff ready');
    await settleFrames(page);
    const deskPos = await paperLineMetrics(page, '.desk-content');
    const deskState = await page.evaluate(`(() => ({
      opened: history.state.cb.opened, selected: history.state.cb.selected, view: history.state.cb.view,
      selectedRow: document.querySelector('.desk-list .desk-row.cb-selected')?.title,
      openedRow: document.querySelector('.desk-list .desk-row.cb-opened')?.title,
      pin: document.querySelector('.desk-list .desk-row.cb-opened .cb-pin')?.textContent.trim(),
      len: history.length, href: location.href,
      title: document.getElementById('desk-title')?.textContent.trim(),
    }))()`);
    // 反向: 书桌滚到 P045 (不同段落), 切回列表/网格不能沿用去程旧值.
    await scrollPaperTo(page, '.desk-content', 'P045', 8);
    const deskMoved = await paperLineMetrics(page, '.desk-content');
    const loadedList = waitForLoad(page);
    await page.click('.cb-desk-shell [data-cb-view="list"]');
    await loadedList;
    await waitFor(() => page.evaluate(`(() => {
      const p = document.getElementById('cb-preview');
      return p && !p.hidden && p.querySelector('.cb-paper')?.textContent.includes('P080') &&
        document.querySelector('#cb-view-list .cb-selected')?.title === ${JSON.stringify(name02)} &&
        document.querySelector('#cb-view-list .cb-opened')?.title === ${JSON.stringify(name01)};
    })()`), 'back to list preview');
    await settleFrames(page);
    const listBack = await paperLineMetrics(page, '#cb-preview-content');
    const listBackState = await page.evaluate(`(() => ({
      opened: history.state.cb.opened, selected: history.state.cb.selected, view: history.state.cb.view,
      title: document.getElementById('cb-preview-title')?.textContent.trim(),
      len: history.length, href: location.href,
    }))()`);
    await pressKey(page, 'v', 'KeyV', 86);
    await waitFor(() => page.evaluate("!document.querySelector('#cb-view-grid').hidden"), 'grid back');
    await settleFrames(page);
    const gridBack = await paperLineMetrics(page, '#cb-preview-content');
    // 滚动后刷新: 历史快照的位置更新到最新段落, 不沿用交接时的旧值.
    await scrollPaperTo(page, '#cb-preview-content', 'P060', 12);
    const beforeReload = await paperLineMetrics(page, '#cb-preview-content');
    const loadedReload = waitForLoad(page);
    await page.send('Page.reload');
    await loadedReload;
    await waitFor(() => page.evaluate(`(() => {
      const p = document.getElementById('cb-preview');
      return p && !p.hidden && p.querySelector('.cb-paper')?.textContent.includes('P080') &&
        document.querySelector('#cb-view-grid .cb-selected')?.title === ${JSON.stringify(name02)} &&
        document.querySelector('#cb-view-grid .cb-opened')?.title === ${JSON.stringify(name01)};
    })()`), 'reloaded grid preview');
    await settleFrames(page);
    const reloadPos = await paperLineMetrics(page, '#cb-preview-content');
    const reloadState = await page.evaluate(`(() => ({
      view: history.state.cb.view, opened: history.state.cb.opened, selected: history.state.cb.selected,
      title: document.getElementById('cb-preview-title')?.textContent.trim(),
    }))()`);
    // 历史/存储/URL 不保存正文段落文字或权限 token.
    const privacy = await page.evaluate(`(() => {
      const stateText = JSON.stringify(history.state || null);
      const offsets = Object.keys(localStorage)
        .filter(k => k.startsWith('cb-offset:'))
        .map(k => localStorage.getItem(k)).join('|');
      const token = document.querySelector('meta[name="cb-native-open-token"]')?.getAttribute('content') || '';
      const checks = [stateText, offsets, location.href];
      return {
        hasBody: checks.some(s => s.includes('在山与海之间') || s.includes('P020') || s.includes('P045') || s.includes('P060')),
        hasToken: !!token && checks.some(s => s.includes(token)),
        offsetSample: offsets.slice(0, 160),
        hasNativeTokenMeta: !!token,
      };
    })()`);
    rmSync(join(fixture, dirName), { recursive: true, force: true });
    const near = (pos, text, expected) => !pos.missing && pos.text === text &&
      Math.abs(pos.offset - expected) <= pos.lineHeight;
    const ok = near(listPos, 'P020', 15) && near(afterJ, 'P020', 15) && near(gridPos, 'P020', 15) &&
      near(deskPos, 'P020', 15) && near(deskMoved, 'P045', 8) &&
      near(listBack, 'P045', 8) && near(gridBack, 'P045', 8) &&
      near(beforeReload, 'P060', 12) && near(reloadPos, 'P060', 12) &&
      reloadState.view === 'grid' && reloadState.opened === enc01 &&
      reloadState.selected === enc02 && reloadState.title === enc01 &&
      jState.selected === name02 && jState.opened === name01 &&
      jState.title === enc01 && jState.sameDoc && jState.len === len0 &&
      gridState.selected === name02 && gridState.opened === name01 &&
      gridState.title === enc01 && gridState.sameDoc && gridState.len === len0 &&
      gridState.href === listBackState.href &&
      deskState.opened === enc01 && deskState.selected === enc02 &&
      deskState.view === 'desk' && deskState.selectedRow === name02 &&
      deskState.openedRow === name01 && deskState.pin === '阅读中' &&
      deskState.len === len0 && deskState.href === gridState.href &&
      listBackState.opened === enc01 && listBackState.selected === enc02 &&
      listBackState.view === 'list' && listBackState.title === enc01 &&
      listBackState.len === len0 && !privacy.hasBody && !privacy.hasToken &&
      pageErrors.length === 0;
    rec(`A8 reading anchor across list/grid/desk (${format})`, ok,
      JSON.stringify({ scrollList, listPos, afterJ, jState, gridPos, gridState, deskPos, deskState, deskMoved,
        listBack, listBackState, gridBack, beforeReload, reloadPos, reloadState, privacy, errors: pageErrors }));
  });
}

await runScenario('A8b legacy offset, invalid anchor and changed content fall back safely', async () => {
  const dirName = makeResumeFixture('md');
  const { page, pageErrors } = await fresh(1440, 900);
  await page.goto(BASE + `/${dirName}?sort=Name:Asc&hidden=0`);
  await waitFor(() => page.evaluate(`!!document.querySelector('#cb-view-list tr.cb-row[data-native-path-encoded="${dirName}/01.md"]')`), 'fallback list ready');
  const openPreview = async (label) => {
    await page.click(`tr.cb-row[data-native-path-encoded="${dirName}/01.md"] [data-cb-action="preview"]`);
    await waitFor(() => page.evaluate(`(() => {
      const p = document.getElementById('cb-preview');
      return p && !p.hidden && p.querySelector('.cb-paper')?.textContent.includes('P080');
    })()`), label);
    await settleFrames(page);
  };
  const closePreview = async () => {
    await pressKey(page, 'Escape', 'Escape', 27);
    await waitFor(() => page.evaluate("document.getElementById('cb-preview').hidden"), 'preview closed');
  };
  // 1. 旧版纯像素偏好 (数字字符串) 按像素恢复.
  await page.evaluate(`localStorage.setItem('cb-offset:${dirName}/01.md', '600')`);
  await openPreview('legacy pixel preview');
  const legacy = await page.evaluate(`(() => {
    const s = document.getElementById('cb-preview-content');
    const doc = s.querySelector('.cb-paper');
    return { scroll: s.scrollTop, hasPaper: !!doc, width: doc?.querySelector('p')?.getBoundingClientRect().width };
  })()`);
  await closePreview();
  // 2. 锚点无效但仍有像素回退: 使用 y, 不报错.
  await page.evaluate(`localStorage.setItem('cb-offset:${dirName}/01.md', JSON.stringify({ v: 1, y: 320, a: { p: [99999], d: 4 } }))`);
  await openPreview('invalid anchor preview');
  const invalidAnchor = await page.evaluate(`(() => {
    const s = document.getElementById('cb-preview-content');
    return { scroll: s.scrollTop, hasPaper: !!s.querySelector('.cb-paper'), error: !!s.querySelector('[data-cb-preview-error]') };
  })()`);
  await closePreview();
  // 3. 存储内容损坏: 忽略并回到顶部.
  await page.evaluate(`localStorage.setItem('cb-offset:${dirName}/01.md', '{not-json')`);
  await openPreview('malformed preference preview');
  const malformed = await page.evaluate(`(() => {
    const s = document.getElementById('cb-preview-content');
    return { scroll: s.scrollTop, hasPaper: !!s.querySelector('.cb-paper') };
  })()`);
  await closePreview();
  // 4. 文件内容变化 (80 段缩成 3 段): 锚点失效, 安全回退且不报错.
  await page.evaluate("localStorage.setItem('cb-browse-view', 'desk')");
  await page.goto(BASE + '/?sort=Name:Asc&hidden=0');
  await page.goto(BASE + `/${dirName}?sort=Name:Asc&hidden=0`);
  await waitFor(() => page.evaluate(`!!document.querySelector('.desk-row[title="02.md"]')`), 'desk fallback ready');
  await page.click('.desk-row[title="02.md"]');
  await waitFor(() => page.evaluate("!!document.querySelector('.desk-content .cb-paper p')"), 'desk long doc open');
  await scrollPaperTo(page, '.desk-content', 'P060', 10);
  const beforeChange = await paperLineMetrics(page, '.desk-content');
  writeFileSync(join(fixture, dirName, '02.md'), '# Short\n\nP001 new.\n\nP002 new.\n\nP003 new.\n');
  await sleep(80);
  await page.click('#desk-refresh');
  await waitFor(() => page.evaluate("!!document.querySelector('#desk-update:not([hidden]) button')"), 'desk update banner');
  await page.click('#desk-update button');
  await waitFor(() => page.evaluate(`(() => {
    const doc = document.querySelector('.desk-content .cb-paper');
    return doc && doc.textContent.includes('P003 new.') && !doc.textContent.includes('P080');
  })()`), 'desk short doc loaded');
  await settleFrames(page);
  const contentChange = await page.evaluate(`(() => {
    const s = document.querySelector('.desk-content');
    const doc = s.querySelector('.cb-paper');
    return {
      scroll: s.scrollTop, paragraphs: doc.querySelectorAll('p').length,
      error: s.textContent.includes('无法预览'), text: doc.textContent.includes('P001 new.'),
    };
  })()`);
  // 5. 无效快照锚点: 历史快照被安全忽略, 不重定向/不报错.
  await page.evaluate("localStorage.setItem('cb-browse-view', 'list')");
  await page.goto(BASE + '/?sort=Name:Asc&hidden=0');
  await page.goto(BASE + `/${dirName}?sort=Name:Asc&hidden=0`);
  await waitFor(() => page.evaluate(`!!document.querySelector('#cb-view-list tr.cb-row[data-native-path-encoded="${dirName}/01.md"]')`), 'list reset ready');
  await page.evaluate(`(() => {
    history.replaceState({ cb: { ...history.state.cb, anchor: { p: 'bad', d: 1 } } }, '');
  })()`);
  const loadedBad = waitForLoad(page);
  await page.send('Page.reload');
  await loadedBad;
  await waitFor(() => page.evaluate("!!document.querySelector('#cb-view-list') && document.querySelectorAll('#cb-view-list tr.cb-row').length > 0"), 'list after invalid snapshot');
  const badSnapshot = await page.evaluate(`(() => ({
    path: location.pathname, view: history.state.cb.view, opened: history.state.cb.opened,
    previewOpen: !!document.querySelector('#cb-preview:not([hidden])'),
    rows: document.querySelectorAll('#cb-view-list tr.cb-row').length,
  }))()`);
  rmSync(join(fixture, dirName), { recursive: true, force: true });
  const ok = Math.abs(legacy.scroll - 600) <= 1 && legacy.hasPaper && legacy.width > 400 &&
    Math.abs(invalidAnchor.scroll - 320) <= 1 && invalidAnchor.hasPaper && !invalidAnchor.error &&
    malformed.scroll === 0 && malformed.hasPaper &&
    beforeChange.text === 'P060' &&
    contentChange.scroll <= 1 && contentChange.paragraphs === 3 &&
    !contentChange.error && contentChange.text &&
    badSnapshot.path === `/${dirName}` && badSnapshot.view === 'list' && badSnapshot.opened === null &&
    !badSnapshot.previewOpen && badSnapshot.rows >= 3 && pageErrors.length === 0;
  rec('A8b legacy offset, invalid anchor and changed content fall back safely', ok,
    JSON.stringify({ legacy, invalidAnchor, malformed, beforeChange, contentChange, badSnapshot, errors: pageErrors }));
});

/* =====================================================================
 * A9 图片预览: 横/竖/小图在列表、网格、书桌与手机全屏等比完整可见.
 * ===================================================================== */
function makeImageFixture() {
  const dirName = 'images';
  const dir = join(fixture, dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'wide.png'), makeTestPng(1600, 700));
  writeFileSync(join(dir, 'tall.png'), makeTestPng(700, 1600));
  writeFileSync(join(dir, 'small.png'), makeTestPng(120, 60));
  writeFileSync(join(dir, 'with-image.md'), '# 文中图\n\n![wide](/images/wide.png)\n\n段落。\n');
  return dirName;
}

await runScenario('A9 image preview: wide/tall/small fit proportionally in list/grid/desk and mobile', async () => {
  const dirName = makeImageFixture();
  const { page, pageErrors } = await fresh(1440, 900);
  await page.goto(BASE + `/${dirName}?sort=Name:Asc&hidden=0`);
  await waitFor(() => page.evaluate(`!!document.querySelector('#cb-view-list tr.cb-row[data-native-path-encoded="${dirName}/wide.png"]')`), 'images list ready');
  const closeDesktop = async () => {
    await page.click('[data-cb-preview-toggle]');
    await waitFor(() => page.evaluate("document.getElementById('cb-preview').hidden"), 'desktop preview closed');
  };
  // 列表预览: 横图 / 竖图 / 小图.
  await page.click(`tr.cb-row[data-native-path-encoded="${dirName}/wide.png"] [data-cb-action="preview"]`);
  await waitPreviewImage(page, '#cb-preview-content');
  const listWide = await imageMetrics(page, '#cb-preview-content');
  await closeDesktop();
  await page.click(`tr.cb-row[data-native-path-encoded="${dirName}/tall.png"] [data-cb-action="preview"]`);
  await waitPreviewImage(page, '#cb-preview-content');
  const listTall = await imageMetrics(page, '#cb-preview-content');
  await closeDesktop();
  await page.click(`tr.cb-row[data-native-path-encoded="${dirName}/small.png"] [data-cb-action="preview"]`);
  await waitPreviewImage(page, '#cb-preview-content');
  const listSmall = await imageMetrics(page, '#cb-preview-content');
  await closeDesktop();
  // 网格缩略图维持原裁切 (fill 卡片 + object-fit: cover), 不是完整画幅.
  await page.click('[data-cb-view="grid"]');
  await waitFor(() => page.evaluate(`(() => {
    const img = document.querySelector('#cb-view-grid .cb-grid-item[data-native-path-encoded="${dirName}/wide.png"] img.cb-photo');
    return !!img && img.complete && img.naturalWidth === 1600;
  })()`), 'grid images');
  await settleFrames(page);
  const thumb = await page.evaluate(`(() => {
    const card = document.querySelector('#cb-view-grid .cb-grid-item[data-native-path-encoded="${dirName}/wide.png"]');
    const pic = card.querySelector('.cb-picture');
    const img = pic.querySelector('img.cb-photo');
    const pr = pic.getBoundingClientRect();
    const r = img.getBoundingClientRect();
    return {
      objectFit: getComputedStyle(img).objectFit,
      fills: Math.abs(r.width - pr.width) <= 1 && Math.abs(r.height - pr.height) <= 1,
      renderedRatio: r.width / r.height,
      naturalRatio: img.naturalWidth / img.naturalHeight,
      natural: [img.naturalWidth, img.naturalHeight],
    };
  })()`);
  // 网格预览: 横图 / 竖图.
  await page.click(`#cb-view-grid .cb-grid-item[data-native-path-encoded="${dirName}/wide.png"] .cb-picture`);
  await waitPreviewImage(page, '#cb-preview-content');
  const gridWide = await imageMetrics(page, '#cb-preview-content');
  await closeDesktop();
  await page.click(`#cb-view-grid .cb-grid-item[data-native-path-encoded="${dirName}/tall.png"] .cb-picture`);
  await waitPreviewImage(page, '#cb-preview-content');
  const gridTall = await imageMetrics(page, '#cb-preview-content');
  await closeDesktop();
  await page.click(`#cb-view-grid .cb-grid-item[data-native-path-encoded="${dirName}/small.png"] .cb-picture`);
  await waitPreviewImage(page, '#cb-preview-content');
  const gridSmall = await imageMetrics(page, '#cb-preview-content');
  await closeDesktop();
  // 调整可用区域 (1024x600): 仍完整等比显示, 不滚动.
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 600, deviceScaleFactor: 0, mobile: false });
  await settleFrames(page);
  await page.click(`#cb-view-grid .cb-grid-item[data-native-path-encoded="${dirName}/wide.png"] .cb-picture`);
  await waitPreviewImage(page, '#cb-preview-content');
  const resizedWide = await imageMetrics(page, '#cb-preview-content');
  await closeDesktop();
  await page.click(`#cb-view-grid .cb-grid-item[data-native-path-encoded="${dirName}/tall.png"] .cb-picture`);
  await waitPreviewImage(page, '#cb-preview-content');
  const resizedTall = await imageMetrics(page, '#cb-preview-content');
  await closeDesktop();
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 0, mobile: false });
  await settleFrames(page);
  // 文中图保持原行为: .cb-doc img 自适应宽度, 不套用媒体 fragment 的 contain 规则.
  await page.click('[data-cb-view="list"]');
  await waitFor(() => page.evaluate(`!!document.querySelector('#cb-view-list tr.cb-row[data-native-path-encoded="${dirName}/with-image.md"]')`), 'doc image row');
  await page.click(`tr.cb-row[data-native-path-encoded="${dirName}/with-image.md"] [data-cb-action="preview"]`);
  await waitFor(() => page.evaluate(`(() => {
    const img = document.querySelector('#cb-preview-content .cb-doc img');
    return !!img && img.complete && img.naturalWidth === 1600 && img.naturalHeight === 700;
  })()`), 'doc image decoded');
  await settleFrames(page);
  const docImage = await page.evaluate(`(() => {
    const img = document.querySelector('#cb-preview-content .cb-doc img');
    const doc = document.querySelector('#cb-preview-content .cb-doc');
    const r = img.getBoundingClientRect();
    const dr = doc.getBoundingClientRect();
    const style = getComputedStyle(img);
    return {
      inDoc: !!img.closest('.cb-doc'), directFragmentChild: img.parentElement.classList.contains('cb-fragment'),
      objectFit: style.objectFit, maxWidth: style.maxWidth,
      width: r.width, height: r.height, docWidth: dr.width,
      ratioDiff: Math.abs((r.width / r.height) - (1600 / 700)),
    };
  })()`);
  await closeDesktop();
  // 手机全屏预览: 横图 / 竖图, 以及旋转可用区域后.
  const { page: mp, pageErrors: mErrors } = await fresh(390, 844, false, true);
  await mp.goto(BASE + `/${dirName}?sort=Name:Asc&hidden=0`);
  await waitFor(() => mp.evaluate(`!!document.querySelector('#cb-view-list tr.cb-row[data-native-path-encoded="${dirName}/wide.png"]')`), 'mobile images ready');
  await mp.click(`tr.cb-row[data-native-path-encoded="${dirName}/wide.png"] [data-cb-action="preview"]`);
  await waitPreviewImage(mp, '#cb-preview-content');
  const mobileWide = await imageMetrics(mp, '#cb-preview-content');
  const mobileBox = await mp.evaluate(`(() => {
    const p = document.getElementById('cb-preview');
    const r = p.getBoundingClientRect();
    return { rect: [r.left, r.top, r.width, r.height], viewport: [innerWidth, innerHeight], panelOpen: document.body.classList.contains('cb-panel-open') };
  })()`);
  await mp.click('[data-cb-preview-back]');
  await waitFor(() => mp.evaluate("document.getElementById('cb-preview').hidden"), 'mobile wide closed');
  await mp.click(`tr.cb-row[data-native-path-encoded="${dirName}/small.png"] [data-cb-action="preview"]`);
  await waitPreviewImage(mp, '#cb-preview-content');
  const mobileSmall = await imageMetrics(mp, '#cb-preview-content');
  await mp.click('[data-cb-preview-back]');
  await waitFor(() => mp.evaluate("document.getElementById('cb-preview').hidden"), 'mobile small closed');
  await mp.click(`tr.cb-row[data-native-path-encoded="${dirName}/tall.png"] [data-cb-action="preview"]`);
  await waitPreviewImage(mp, '#cb-preview-content');
  const mobileTall = await imageMetrics(mp, '#cb-preview-content');
  await mp.send('Emulation.setDeviceMetricsOverride', { width: 844, height: 390, deviceScaleFactor: 0, mobile: true });
  await settleFrames(mp);
  const mobileTallLandscape = await imageMetrics(mp, '#cb-preview-content');
  await pressKey(mp, 'Escape', 'Escape', 27);
  await waitFor(() => mp.evaluate("document.getElementById('cb-preview').hidden"), 'mobile tall closed');
  // 书桌阅读区: 横图 / 竖图 / 小图.
  const { page: dp, pageErrors: dErrors } = await fresh(1440, 900, true);
  await dp.goto(BASE + `/${dirName}?sort=Name:Asc&hidden=0`);
  await waitFor(() => dp.evaluate(`!!document.querySelector('.desk-row[title="wide.png"]')`), 'desk images ready');
  await dp.click('.desk-row[title="wide.png"]');
  await waitPreviewImage(dp, '.desk-content');
  const deskWide = await imageMetrics(dp, '.desk-content');
  await dp.click('.desk-row[title="tall.png"]');
  await waitPreviewImage(dp, '.desk-content');
  const deskTall = await imageMetrics(dp, '.desk-content');
  await dp.click('.desk-row[title="small.png"]');
  await waitPreviewImage(dp, '.desk-content');
  const deskSmall = await imageMetrics(dp, '.desk-content');
  rmSync(join(fixture, dirName), { recursive: true, force: true });
  const ok = imageFits(listWide, 1600, 700) && imageFits(listTall, 700, 1600) && imageFits(listSmall, 120, 60) &&
    thumb.objectFit === 'cover' && thumb.fills && thumb.natural[0] === 1600 && thumb.natural[1] === 700 &&
    Math.abs(thumb.renderedRatio - thumb.naturalRatio) > 0.05 &&
    imageFits(gridWide, 1600, 700) && imageFits(gridTall, 700, 1600) && imageFits(gridSmall, 120, 60) &&
    imageFits(resizedWide, 1600, 700) && imageFits(resizedTall, 700, 1600) &&
    docImage.inDoc && !docImage.directFragmentChild && docImage.objectFit === 'fill' &&
    docImage.width > 0 && docImage.width <= docImage.docWidth + 1 && docImage.ratioDiff < 0.02 &&
    imageFits(mobileWide, 1600, 700) && imageFits(mobileSmall, 120, 60) &&
    imageFits(mobileTall, 700, 1600) && imageFits(mobileTallLandscape, 700, 1600) &&
    mobileBox.rect[0] === 0 && mobileBox.rect[1] === 0 && mobileBox.rect[2] === 390 && mobileBox.rect[3] === 844 &&
    mobileBox.viewport[0] === 390 && mobileBox.viewport[1] === 844 && mobileBox.panelOpen &&
    imageFits(deskWide, 1600, 700) && imageFits(deskTall, 700, 1600) && imageFits(deskSmall, 120, 60) &&
    pageErrors.length === 0 && mErrors.length === 0 && dErrors.length === 0;
  rec('A9 image preview: wide/tall/small fit proportionally in list/grid/desk and mobile', ok,
    JSON.stringify({ listWide, listTall, listSmall, thumb, gridWide, gridTall, gridSmall, resizedWide, resizedTall,
      docImage, mobileWide, mobileBox, mobileSmall, mobileTall, mobileTallLandscape, deskWide, deskTall, deskSmall,
      errors: [...pageErrors, ...mErrors, ...dErrors] }));
});

await runScenario('A6 desk unified shell: focus, locate current and topbar search', async () => {
  const { page, pageErrors } = await fresh(1440, 900, true);
  await waitFor(() => page.evaluate("!!document.querySelector('.desk-row[title=\"a.md\"]')"), 'desk ready');
  const shell = await page.evaluate(`(() => {
    const top = document.querySelector('.cb-desk-shell header.cb-topbar');
    const row = document.querySelector('.desk-row[title="a.md"]');
    return {
      top: !!top,
      brand: top.querySelector('.cb-brand-name')?.textContent,
      views: [...top.querySelectorAll('[data-cb-view]')].map(el => [el.dataset.cbView, el.getAttribute('aria-pressed')]),
      finder: !!top.querySelector('details.cb-finder form.cb-search #cb-desk-search-q'),
      refresh: !!top.querySelector('#desk-refresh'),
      more: !!top.querySelector('details.cb-more #desk-more'),
      rail: !!document.querySelector('.desk-files .desk-list'),
      filter: !!document.querySelector('#desk-filter'),
      sort: !!document.querySelector('#desk-sort'),
      counts: [...document.querySelectorAll('.desk-tools .cb-count-btn')].map(el => el.textContent.trim()),
      stem: row.querySelector('.cb-name-stem')?.textContent,
      suffix: row.querySelector('.cb-name-suffix')?.textContent,
      symbol: !!row.querySelector('.cb-symbol'),
      native: !!document.querySelector('meta[name="cb-native-open-token"],[data-cb-action="native"]'),
    };
  })()`);
  await page.click('.desk-row[title="a.md"]');
  await waitFor(() => page.evaluate("!!document.querySelector('.desk-content .cb-paper p') && !!document.querySelector('.desk-bar .paper-bar')"), 'desk open a.md');
  const reader = await page.evaluate(`(() => {
    const bar = document.querySelector('.desk-bar');
    return {
      title: document.querySelector('#desk-title').textContent.trim(),
      barInToolbar: !!bar.querySelector('.paper-bar'),
      docOwnBar: !!document.querySelector('.desk-content .cb-paper > .paper-bar'),
      locateDisabled: document.querySelector('#desk-locate').disabled,
      openHref: document.querySelector('#desk-open').getAttribute('href'),
      downloadHref: document.querySelector('#desk-download').getAttribute('href'),
      sourceHidden: document.querySelector('#desk-source').hidden,
    };
  })()`);
  await page.click('#desk-focus');
  await waitFor(() => page.evaluate("document.querySelector('.cb-desk-body').classList.contains('desk-focused') && getComputedStyle(document.querySelector('.desk-files')).display === 'none'"), 'desk focused');
  await page.click('#desk-focus');
  await waitFor(() => page.evaluate("!document.querySelector('.cb-desk-body').classList.contains('desk-focused') && getComputedStyle(document.querySelector('.desk-files')).display !== 'none'"), 'desk unfocused');
  // 进入子目录再读 reading.md, 回根后定位当前回到 adir 并选中 reading.md.
  await page.click('.desk-row[title="adir"]');
  await waitFor(() => page.evaluate("!!document.querySelector('.desk-row[title=\"reading.md\"]')"), 'desk adir');
  await page.click('.desk-row[title="reading.md"]');
  await waitFor(() => page.evaluate("document.querySelector('.desk-content .cb-paper')?.textContent.includes('Reading navigation')"), 'desk reading open');
  await page.click('#desk-up');
  await waitFor(() => page.evaluate("!!document.querySelector('.desk-row[title=\"adir\"]') && history.state?.cb.path === ''"), 'desk root');
  const kept = await page.evaluate(`(() => ({
    opened: history.state.cb.opened,
    locateDisabled: document.querySelector('#desk-locate').disabled,
    content: document.querySelector('.desk-content .cb-paper')?.textContent.includes('Reading navigation'),
  }))()`);
  await page.click('#desk-locate');
  await waitFor(() => page.evaluate("history.state?.cb.path === 'adir' && document.querySelector('.desk-target')?.title === 'reading.md'"), 'desk locate current');
  const located = await page.evaluate(`(() => ({
    path: history.state.cb.path, selected: history.state.cb.selected,
    opened: history.state.cb.opened,
    target: document.querySelector('.desk-list .desk-target')?.title,
    content: document.querySelector('.desk-content .cb-paper')?.textContent.includes('Reading navigation'),
  }))()`);
  // 顶栏搜索从书桌进入跨目录搜索页, 保留规则, 搜索页有回书桌动作.
  await page.click('.cb-desk-shell details.cb-finder > summary');
  await waitFor(() => page.evaluate("document.querySelector('#cb-desk-search-q').checkVisibility()"), 'desk finder visible');
  await page.evaluate("document.querySelector('#cb-desk-search-q').focus()");
  await page.send('Input.insertText', { text: 'reading' });
  const searchLoad = waitForLoad(page);
  await page.click('.cb-desk-shell .cb-finder-pop .cb-search-submit');
  await searchLoad;
  await waitFor(() => page.evaluate("location.pathname === '/__/search' && !!document.querySelector('#cb-view-list tr.cb-row[data-browser-entry]')"), 'desk search results');
  const search = await page.evaluate(`(() => {
    const u = new URL(location.href);
    const row = [...document.querySelectorAll('#cb-view-list tr.cb-row[data-browser-entry]')].find(r => r.title === 'reading.md');
    return {
      q: u.searchParams.get('q'), sort: u.searchParams.get('sort'), hidden: u.searchParams.get('hidden'),
      topbar: !!document.querySelector('header.cb-topbar'),
      views: [...document.querySelectorAll('.cb-view-group [data-cb-view]')].map(el => el.dataset.cbView),
      deskLinks: document.querySelectorAll('.cb-desk-link').length,
      rowLocation: row?.querySelectorAll('td')[1]?.textContent.trim(),
      deskLayout: !!document.querySelector('.cb-desk-shell,.desk-files'),
    };
  })()`);
  const ok = shell.top && shell.brand === 'Chapbook' &&
    shell.views.some(v => v[0] === 'desk' && v[1] === 'true') &&
    shell.views.some(v => v[0] === 'list') && shell.views.some(v => v[0] === 'grid') &&
    shell.finder && shell.refresh && shell.more && shell.rail && shell.filter && shell.sort &&
    shell.counts.length === 2 && shell.stem === 'a' && shell.suffix === '.md' && shell.symbol && !shell.native &&
    reader.title === 'a.md' && reader.barInToolbar && !reader.docOwnBar &&
    !reader.locateDisabled && reader.openHref.includes('?sort=Name:Asc') &&
    reader.downloadHref.includes('download=1') && reader.sourceHidden &&
    kept.opened === 'adir/reading.md' && !kept.locateDisabled && kept.content &&
    located.path === 'adir' && located.selected === 'adir/reading.md' &&
    located.opened === 'adir/reading.md' && located.target === 'reading.md' && located.content &&
    search.q === 'reading' && search.sort === 'Name:Asc' && search.hidden === '0' &&
    search.topbar && search.views.includes('list') && search.views.includes('grid') &&
    search.deskLinks === 1 && search.rowLocation === 'adir' && !search.deskLayout &&
    pageErrors.length === 0;
  rec('A6 desk unified shell: focus, locate current and topbar search', ok,
    JSON.stringify({ shell, reader, kept, located, search, errors: pageErrors }));
});

await runScenario('A7 listing and preview fetch failures expose retry and recover', async () => {
  const { page, pageErrors } = await fresh(1440, 900);
  await waitFor(() => page.evaluate("!!document.querySelector('#cb-view-list tr.cb-row[data-native-path-encoded=\"a.md\"]')"), 'list ready');
  await page.evaluate(`(() => {
    const orig = window.fetch.bind(window);
    window.__fetchMode = '';
    window.fetch = function (input, init) {
      const u = typeof input === 'string' ? input : (input && input.url ? input.url : String(input));
      if (window.__fetchMode === 'listing' && init && init.headers && init.headers.Accept === 'text/html' && !u.includes('fragment=1')) {
        return Promise.resolve(new Response('boom', { status: 500, headers: { 'Content-Type': 'text/plain' } }));
      }
      if (window.__fetchMode === 'preview' && u.includes('fragment=1')) {
        return Promise.resolve(new Response('boom', { status: 500, headers: { 'Content-Type': 'text/plain' } }));
      }
      return orig(input, init);
    };
  })()`);
  await page.evaluate("window.__fetchMode = 'listing'");
  await page.click('details.cb-sort > summary');
  await page.click('details.cb-sort [data-cb-sort="Size:Desc"]');
  await waitFor(() => page.evaluate("!!document.querySelector('[data-cb-listing-error] [data-cb-listing-retry]') && !document.querySelector('main.cb-main').hasAttribute('aria-busy')"), 'listing retry visible');
  const listingError = await page.evaluate(`(() => ({
    message: document.querySelector('[data-cb-listing-error]').textContent.trim(),
    busy: document.querySelector('main.cb-main').hasAttribute('aria-busy'),
    stateSort: history.state.cb.sort,
  }))()`);
  await page.evaluate("window.__fetchMode = ''");
  await page.click('[data-cb-listing-retry]');
  await waitFor(() => page.evaluate("!document.querySelector('[data-cb-listing-error]') && document.body.dataset.cbSort === 'Size:Desc' && !document.querySelector('main.cb-main').hasAttribute('aria-busy')"), 'listing retry recovered');
  const listingRecovered = await page.evaluate(`(() => ({
    sort: document.body.dataset.cbSort, rows: document.querySelectorAll('#cb-view-list tr.cb-row').length,
    stateSort: history.state.cb.sort, error: !!document.querySelector('[data-cb-listing-error]'),
  }))()`);
  await page.evaluate("window.__fetchMode = 'preview'");
  await page.click('tr.cb-row[data-native-path-encoded="a.md"] [data-cb-action="preview"]');
  await waitFor(() => page.evaluate("!!document.querySelector('#cb-preview [data-cb-preview-error] [data-cb-preview-retry]') && !document.getElementById('cb-preview').hidden"), 'preview retry visible');
  const previewError = await page.evaluate(`(() => ({
    message: document.querySelector('#cb-preview [data-cb-preview-error]').textContent.trim(),
    opened: history.state.cb.opened, panelOpen: !document.getElementById('cb-preview').hidden,
  }))()`);
  await page.evaluate("window.__fetchMode = ''");
  await page.click('#cb-preview [data-cb-preview-retry]');
  await waitFor(() => page.evaluate("document.querySelector('#cb-preview .cb-paper')?.textContent.includes('page a.') && !document.querySelector('#cb-preview [data-cb-preview-error]')"), 'preview retry recovered');
  const previewRecovered = await page.evaluate(`(() => ({
    opened: history.state.cb.opened, hasDoc: !!document.querySelector('#cb-preview .cb-paper'),
    error: !!document.querySelector('#cb-preview [data-cb-preview-error]'),
  }))()`);
  const ok = listingError.message.includes('读取失败 (500)') && !listingError.busy && listingError.stateSort === 'Size:Desc' &&
    listingRecovered.sort === 'Size:Desc' && listingRecovered.rows > 1 && listingRecovered.stateSort === 'Size:Desc' && !listingRecovered.error &&
    previewError.message.includes('HTTP 500') && previewError.opened === null && previewError.panelOpen &&
    previewRecovered.opened === 'a.md' && previewRecovered.hasDoc && !previewRecovered.error &&
    pageErrors.length === 0;
  rec('A7 listing and preview fetch failures expose retry and recover', ok,
    JSON.stringify({ listingError, listingRecovered, previewError, previewRecovered, errors: pageErrors }));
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
  // 目录按阅读区余宽从 210px 伸展到 330px；正文仍保持 80em (17px=1360, 20px=1600)。
  await measure(1360, 330);
  await choose('size', '20px');
  await measure(1600, 330);
  await choose('size', '17px');
  await open('chapter.org');
  await measure(1360, 330);
  // 铺满时正文占满其余宽度、目录保持 210px（原行为 1864 不变）。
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
  // 临界值沿用原右侧目录出现点 (1360 + 210 + 30 = 1600 可用宽)：2055 折叠、2056 刚好保留 210px、
  // 2057 铺满正文 1361px 随余宽增长、目录保持 210px，跨临界正文不反向收缩。
  await resize(2056);
  await measure(1360, 210);
  await resize(2057);
  await measure(1361, 210);
  await resize(2560);
  await measure(1864, 210);
  await page.evaluate(`window.mark = document.querySelectorAll('.cb-paper p')[60]; mark.scrollIntoView({block:'center'})`);
  await choose('width', '680px');
  await measure(680, 330);
  await until(`mark.getBoundingClientRect().top > 100 && mark.getBoundingClientRect().top < innerHeight`, 'same paragraph');
  await open('chapter.org');
  await measure(680, 330);
  await choose('width', 'auto');
  await measure(1360, 330);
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
    await measure(1360, 330);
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
    await measure(1360, 330);
    await until(`document.documentElement.scrollWidth === document.documentElement.clientWidth`, 'no page overflow ' + ext);
  }
  await page.evaluate(`localStorage.setItem('cb-paper-width', '680px')`);
  await page.goto(BASE + '/paper/chapter.md');
  await measure(680, 330);
  await until(`document.querySelector('.paper-options [name=width]').selectedOptions[0].text === '680px'`, 'legacy choice');
  await resize(1000);
  await choose('width', '540px');
  await page.evaluate('window.scrollTo(0, 220)');
  // 1000px 独立页可用余宽 350px，目录取上限 330px，正文 540px 不变。
  await measure(540, 330);
  await until(`getComputedStyle(document.querySelector('#TOC a')).fontWeight === '600'`, 'side contents highlight');
  rec('T9 file list and reader: fade, widen and drag independently', !pageErrors.length, JSON.stringify(pageErrors));
});

/* =====================================================================
 * A10–A13 阅读区 UI 三项修复 (2026-12 用户反馈):
 *   - 预览分栏改为 clamp(320px, 32%, 520px)，替代旧 min(48%, 870px)
 *   - Markdown/Org 右侧目录按阅读区余宽 210→330px 伸展，正文优先且临界不收缩
 *   - 只有 Windows 浏览器默认全黑体，其他平台默认全宋体，手动选择优先
 * ===================================================================== */
const readTitles = [
  ['h1', '山间的旧车站'],
  ['h2', '从山脚到月台的第一班车'],
  ['h3', '雨后沿着河谷回到小镇的那条路'],
  ['h2', '沿途哪些站点可以换乘公交车'],
  ['h1', '车票背面的铅笔字'],
  ['h2', '在档案中查找旧站名和里程标记'],
  ['h3', '如何读懂时刻表里的缩写和符号'],
  ['h1', '黄昏'],
];
function readSampleBody(ext) {
  const lines = [];
  for (const [tag, text] of readTitles) {
    const prefix = ext === 'md' ? '#'.repeat(Number(tag[1])) : '*'.repeat(Number(tag[1]));
    lines.push(`${prefix} ${text}`, '', `这是「${text}」一节的正文，用来测量阅读页行宽与目录换行。`, '');
  }
  return lines.join('\n');
}

await runScenario('A10 preview split clamp(320px, 32%, 520px), controls and mobile', async () => {
  const dir = join(fixture, 'split-ui');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'split.md'), '# 分栏\n\n' +
    Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 段：慢车穿过山谷，纸面随分栏宽度重新换行。`).join('\n\n') + '\n');
  const { page, pageErrors } = await fresh(1440, 900);
  const until = (expr, label) => waitFor(() => page.evaluate(expr), label);
  await until("!!document.querySelector('#cb-view-list tr.cb-row[data-native-path-encoded=\"a.md\"]')", 'list ready');
  // 未预览时通栏不变。
  const full = await page.evaluate(`(() => {
    const main = document.querySelector('main.cb-main');
    return {
      mainW: main.getBoundingClientRect().width,
      panelHidden: document.getElementById('cb-preview').hidden,
      listW: document.querySelector('#cb-view-list').getBoundingClientRect().width,
    };
  })()`);
  await page.click('tr.cb-row[data-native-path-encoded="a.md"] [data-cb-action="preview"]');
  await until("!document.getElementById('cb-preview').hidden && !!document.querySelector('#cb-preview .cb-paper p')", 'preview ready');
  await settleFrames(page);
  const m1440 = await page.evaluate(`(() => {
    const main = document.querySelector('main.cb-main');
    const preview = document.getElementById('cb-preview');
    const doc = preview.querySelector('.cb-paper');
    const row = document.querySelector('#cb-view-list tr.cb-row[data-native-path-encoded="a.md"]');
    const fine = row.querySelector('.cb-fine');
    const font = getComputedStyle(doc).fontFamily;
    return {
      mainW: main.getBoundingClientRect().width,
      panelW: preview.getBoundingClientRect().width,
      textW: doc.querySelector('p').getBoundingClientRect().width,
      fontSize: getComputedStyle(doc).fontSize,
      fontMatches: ${JSON.stringify(nativeNames)}.every((n) => font.includes(n)),
      defaultFont: doc.dataset.font,
      fine: fine ? fine.textContent.trim() : '',
      fineVisible: !!fine && fine.getClientRects().length > 0,
      eyeVisible: row.querySelector('.cb-row-eye').getClientRects().length > 0,
      menuSummary: !!row.querySelector('details.cb-item-menu > summary'),
      overflow: document.documentElement.scrollWidth <= innerWidth + 1,
    };
  })()`);
  // 排序、筛选与条目菜单在分栏下仍可用。
  await page.click('details.cb-sort > summary');
  await until("document.querySelectorAll('details.cb-sort [data-cb-sort]').length === 12 && [...document.querySelectorAll('details.cb-sort [data-cb-sort]')].filter(a => a.getClientRects().length > 0).length === 12", 'sort menu visible');
  const sortMenu = await page.evaluate("document.querySelector('details.cb-sort').open");
  await page.click('details.cb-sort > summary');
  await page.evaluate("document.querySelector('#cb-filter-input').focus()");
  await page.send('Input.insertText', { text: 'a.md' });
  await until("document.querySelectorAll('#cb-view-list tr.cb-row:not([hidden])').length === 1", 'filter narrows in split');
  await pressKey(page, 'Escape', 'Escape', 27);
  await until("document.querySelector('#cb-filter-input').value === '' && document.querySelectorAll('#cb-view-list tr.cb-row:not([hidden])').length > 1", 'filter reset');
  await page.click('tr.cb-row[data-native-path-encoded="a.md"] details.cb-item-menu > summary');
  await until("document.querySelector('tr.cb-row[data-native-path-encoded=\"a.md\"] details.cb-item-menu').open", 'item menu open');
  const itemMenuVisible = await page.evaluate("[...document.querySelectorAll('tr.cb-row[data-native-path-encoded=\"a.md\"] details.cb-item-menu .cb-menu-item')].filter(el => el.getClientRects().length > 0).length");
  await pressKey(page, 'Escape', 'Escape', 27);
  await until("!document.querySelector('tr.cb-row[data-native-path-encoded=\"a.md\"] details.cb-item-menu').open", 'item menu close');
  // 网格原位切换：预览主区 461px 时双列且保留预览。
  await page.click('[data-cb-view="grid"]');
  await until("!document.querySelector('#cb-view-grid').hidden", 'grid in split');
  const gridSplit = await page.evaluate(`(() => {
    const shelf = document.querySelector('.cb-shelf-files');
    const card = document.querySelector('#cb-view-grid .cb-grid-item[data-native-path-encoded="a.md"]');
    return {
      cols: getComputedStyle(shelf).gridTemplateColumns.split(' ').filter(Boolean).length,
      cardW: card.offsetWidth,
      panelOpen: !document.getElementById('cb-preview').hidden,
      samePaper: !!document.querySelector('#cb-preview .cb-paper p'),
    };
  })()`);
  // 各宽度下主区/预览宽度与无横向溢出。
  const splitChecks = [];
  for (const [w, h] of [[1024, 800], [1920, 1080], [2560, 1440]]) {
    await page.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 0, mobile: false });
    await until(`Math.abs(document.querySelector('main.cb-main').getBoundingClientRect().width - ${splitMainWidth(w)}) <= 1.5`, 'split main ' + w);
    await settleFrames(page);
    splitChecks.push(await page.evaluate(`(() => ({
      width: innerWidth,
      mainW: document.querySelector('main.cb-main').getBoundingClientRect().width,
      panelW: document.getElementById('cb-preview').getBoundingClientRect().width,
      overflow: document.documentElement.scrollWidth <= innerWidth + 1,
      cols: getComputedStyle(document.querySelector('.cb-shelf-files')).gridTemplateColumns.split(' ').filter(Boolean).length,
    }))()`));
  }
  // 761 / 800 窄分栏：工具条与容器不横溢，动作收进预览 "⋯"。
  const narrowChecks = [];
  for (const w of [761, 800]) {
    await page.send('Emulation.setDeviceMetricsOverride', { width: w, height: 900, deviceScaleFactor: 0, mobile: false });
    await until(`Math.abs(document.querySelector('main.cb-main').getBoundingClientRect().width - 320) <= 1.5`, 'narrow main ' + w);
    await settleFrames(page);
    narrowChecks.push(await page.evaluate(`(() => {
      const main = document.querySelector('main.cb-main');
      const tools = main.querySelector('.cb-tools-inner');
      const bar = document.querySelector('#cb-preview .cb-preview-toolbar');
      const grid = document.querySelector('.cb-shelf-files');
      return {
        width: innerWidth,
        mainW: main.getBoundingClientRect().width,
        panelW: document.getElementById('cb-preview').getBoundingClientRect().width,
        pageOverflow: document.documentElement.scrollWidth <= innerWidth + 1,
        toolsOverflow: !tools || tools.scrollWidth <= tools.clientWidth + 1,
        toolbarOverflow: bar.scrollWidth <= bar.clientWidth + 2,
        moreVisible: getComputedStyle(document.querySelector('[data-cb-preview-more]')).display !== 'none',
        actionsCollapsed: getComputedStyle(document.querySelector('#cb-preview .cb-preview-actions')).display === 'none',
        cols: getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length,
        cardW: document.querySelector('#cb-view-grid .cb-grid-item[data-native-path-encoded="a.md"]').offsetWidth,
      };
    })()`));
  }
  // 搜索结果页同样使用新的分栏宽度与预览纸面。
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 0, mobile: false });
  await page.goto(BASE + '/__/search?q=split&sort=Name:Asc&hidden=0');
  await until("!!document.querySelector('#cb-view-list tr.cb-row[data-native-path-encoded=\"split-ui/split.md\"]')", 'search ready');
  if (await page.evaluate("document.querySelector('#cb-view-list').hidden")) {
    await page.click('[data-cb-view="list"]');
    await until("!document.querySelector('#cb-view-list').hidden", 'search list');
  }
  await page.click('tr.cb-row[data-native-path-encoded="split-ui/split.md"] [data-cb-action="preview"]');
  await until("!document.getElementById('cb-preview').hidden && !!document.querySelector('#cb-preview .cb-paper p')", 'search preview');
  await settleFrames(page);
  const searchSplit = await page.evaluate(`(() => {
    const main = document.querySelector('main.cb-main');
    const doc = document.querySelector('#cb-preview .cb-paper');
    return {
      mainW: main.getBoundingClientRect().width,
      panelW: document.getElementById('cb-preview').getBoundingClientRect().width,
      textW: doc.querySelector('p').getBoundingClientRect().width,
      overflow: document.documentElement.scrollWidth <= innerWidth + 1,
    };
  })()`);
  // 搜索结果网格在预览分栏下仍双列，761/800 时搜索工具条与网格不横溢。
  await page.click('[data-cb-view="grid"]');
  await until("!document.querySelector('#cb-view-grid').hidden && !!document.querySelector('#cb-view-grid .cb-grid-item[data-native-path-encoded=\"split-ui/split.md\"]')", 'search grid');
  const searchGrid = await page.evaluate(`(() => {
    const shelf = document.querySelector('.cb-shelf-files');
    const card = document.querySelector('#cb-view-grid .cb-grid-item[data-native-path-encoded="split-ui/split.md"]');
    return {
      cols: getComputedStyle(shelf).gridTemplateColumns.split(' ').filter(Boolean).length,
      cardW: card.offsetWidth,
      panelOpen: !document.getElementById('cb-preview').hidden,
      overflow: document.documentElement.scrollWidth <= innerWidth + 1,
    };
  })()`);
  const searchNarrow = [];
  for (const w of [761, 800]) {
    await page.send('Emulation.setDeviceMetricsOverride', { width: w, height: 900, deviceScaleFactor: 0, mobile: false });
    await until(`Math.abs(document.querySelector('main.cb-main').getBoundingClientRect().width - 320) <= 1.5`, 'search narrow ' + w);
    await settleFrames(page);
    searchNarrow.push(await page.evaluate(`(() => {
      const main = document.querySelector('main.cb-main');
      const tools = main.querySelector('.cb-tools-inner');
      const bar = document.querySelector('#cb-preview .cb-preview-toolbar');
      const grid = document.querySelector('.cb-shelf-files');
      return {
        width: innerWidth,
        mainW: main.getBoundingClientRect().width,
        panelW: document.getElementById('cb-preview').getBoundingClientRect().width,
        pageOverflow: document.documentElement.scrollWidth <= innerWidth + 1,
        toolsOverflow: !tools || tools.scrollWidth <= tools.clientWidth + 1,
        toolbarOverflow: bar.scrollWidth <= bar.clientWidth + 2,
        cols: getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length,
        cardW: document.querySelector('#cb-view-grid .cb-grid-item[data-native-path-encoded="split-ui/split.md"]').offsetWidth,
      };
    })()`));
  }
  await page.close();
  // 手机 390px：全屏预览不变，无分栏。
  const mob = await fresh(390, 844, false, true);
  const mpage = mob.page;
  const muntil = (expr, label) => waitFor(() => mpage.evaluate(expr), label);
  await mpage.goto(BASE + '/?sort=Name:Asc&hidden=0');
  await muntil("!!document.querySelector('#cb-view-list tr.cb-row[data-native-path-encoded=\"a.md\"]')", 'mobile list');
  await mpage.click('tr.cb-row[data-native-path-encoded="a.md"] [data-cb-action="preview"]');
  await muntil("!document.getElementById('cb-preview').hidden && !!document.querySelector('#cb-preview .cb-paper p')", 'mobile preview');
  await settleFrames(mpage);
  const mobile = await mpage.evaluate(`(() => {
    const p = document.getElementById('cb-preview');
    const r = p.getBoundingClientRect();
    const doc = p.querySelector('.cb-paper');
    return {
      rect: [r.left, r.top, r.width, r.height],
      topbar: getComputedStyle(document.querySelector('.cb-topbar')).display,
      main: getComputedStyle(document.querySelector('.cb-workspace > .cb-main')).display,
      side: doc.classList.contains('paper-side'),
      textW: doc.querySelector('p').getBoundingClientRect().width,
      fontSize: getComputedStyle(doc).fontSize,
      defaultFont: doc.dataset.font,
      overflow: document.documentElement.scrollWidth <= innerWidth + 1,
    };
  })()`);
  const ok = near(full.mainW, 1440) && full.listW > 1300 && full.panelHidden &&
    near(m1440.mainW, splitMainWidth(1440)) && near(m1440.panelW, 1440 - splitMainWidth(1440)) &&
    near(m1440.textW, 882, 3) && m1440.fontSize === '17px' && m1440.fontMatches && m1440.defaultFont === nativeFont &&
    m1440.fine.includes(' · ') && m1440.fineVisible && m1440.eyeVisible && m1440.menuSummary && m1440.overflow &&
    sortMenu && itemMenuVisible >= 5 &&
    gridSplit.cols === 2 && gridSplit.cardW > 100 && gridSplit.panelOpen && gridSplit.samePaper &&
    splitChecks.every((m) => near(m.mainW, splitMainWidth(m.width)) &&
      near(m.panelW, m.width - splitMainWidth(m.width)) && m.overflow && m.cols === 2) &&
    narrowChecks.every((m) => near(m.mainW, 320) && near(m.panelW, m.width - 320) &&
      m.pageOverflow && m.toolsOverflow && m.toolbarOverflow && m.moreVisible &&
      m.actionsCollapsed && m.cols === 2 && m.cardW > 100) &&
    near(searchSplit.mainW, splitMainWidth(1440)) &&
    near(searchSplit.panelW, 1440 - splitMainWidth(1440)) &&
    near(searchSplit.textW, 882, 3) && searchSplit.overflow &&
    searchGrid.cols === 2 && searchGrid.cardW > 100 && searchGrid.panelOpen && searchGrid.overflow &&
    searchNarrow.every((m) => near(m.mainW, 320) && near(m.panelW, m.width - 320) &&
      m.pageOverflow && m.toolsOverflow && m.toolbarOverflow && m.cols === 2 && m.cardW > 100) &&
    mobile.rect[0] === 0 && mobile.rect[1] === 0 && mobile.rect[2] === 390 && mobile.rect[3] === 844 &&
    mobile.topbar === 'none' && mobile.main === 'none' && !mobile.side &&
    near(mobile.textW, 359, 3) && mobile.fontSize === '17px' && mobile.defaultFont === nativeFont && mobile.overflow &&
    pageErrors.length === 0 && mob.pageErrors.length === 0;
  rec('A10 preview split clamp(320px, 32%, 520px), controls and mobile', ok,
    JSON.stringify({ full, m1440, sortMenu, itemMenuVisible, gridSplit, splitChecks, narrowChecks, searchSplit, searchGrid, searchNarrow, mobile, errors: pageErrors.concat(mob.pageErrors) }));
});

await runScenario('A11 paper contents widen to 330px from spare width, wrap fully and stay consistent', async () => {
  const dir = join(fixture, 'reading-ui');
  mkdirSync(dir, { recursive: true });
  for (const ext of ['md', 'org']) writeFileSync(join(dir, `toc-sample.${ext}`), readSampleBody(ext));
  const longZh = '沿着河谷一直向北走到旧车站再翻过山脊就能看见那片白色房子和远处缓缓驶来的慢车';
  const longEn = 'VeryLongUnbrokenIdentifierWithoutAnySpacesThatMustWrapInsideTheContentsRail'.repeat(2);
  const h = (level, text) => (level === 1 ? '# ' : level === 2 ? '## ' : '### ') + text;
  const ho = (level, text) => (level === 1 ? '* ' : level === 2 ? '** ' : '*** ') + text;
  for (const [ext, fn] of [['md', h], ['org', ho]]) {
    const lines = [fn(1, '长标题与滚动检查'), '', '开头段落。', ''];
    lines.push(fn(2, `中文长标题：${longZh}${longZh}`), '', '长标题正文。', '');
    lines.push(fn(3, longEn), '', '连续英文正文。', '');
    lines.push(fn(3, `深层三级标题里的中文与连续英文 ${longEn}`), '', '深层正文。', '');
    for (let i = 1; i <= 26; i++) {
      lines.push(fn(2, `第 ${String(i).padStart(2, '0')} 节 目录滚动与点击高亮`), '', `第 ${i} 节正文。`, '');
    }
    writeFileSync(join(dir, `long-sample.${ext}`), lines.join('\n'));
  }
  const { page, pageErrors } = await fresh(1920, 1100);
  const until = (expr, label) => waitFor(() => page.evaluate(expr), label);
  const metricsFor = async () => page.evaluate(`(() => {
    const doc = document.querySelector('.cb-paper');
    const aside = doc.querySelector('.cb-doc-toc');
    const nav = doc.querySelector('#TOC');
    const p = doc.querySelector('.cb-doc-content p');
    const links = [...nav.querySelectorAll('li > a')];
    ${TOC_LINES_JS}
    const nr = nav.getBoundingClientRect();
    const items = links.map((a) => {
      const r = a.getBoundingClientRect();
      const cs = getComputedStyle(a);
      return {
        text: a.textContent,
        lines: lines(a),
        visible: a.getClientRects().length > 0 && cs.display !== 'none' && cs.visibility !== 'hidden',
        clipped: a.scrollWidth > a.clientWidth + 1 || a.scrollHeight > a.clientHeight + 1,
        ellipsis: cs.textOverflow === 'ellipsis' || cs.whiteSpace === 'nowrap',
        inside: r.left >= nr.left - 1 && r.right <= nr.right + 1,
      };
    });
    const depth3 = [...nav.querySelectorAll('ul ul ul a')];
    const main = doc.querySelector('.cb-doc-content');
    return {
      side: doc.classList.contains('paper-side'),
      asideW: aside.offsetWidth,
      navW: nav.offsetWidth,
      gap: parseFloat(getComputedStyle(doc.querySelector('.cb-doc-layout')).columnGap) || 0,
      pW: p ? p.getBoundingClientRect().width : 0,
      contentW: main ? main.getBoundingClientRect().width : 0,
      fontSize: getComputedStyle(doc).fontSize,
      lineHeight: getComputedStyle(doc).lineHeight,
      depth3W: depth3.length ? Math.min(...depth3.map((a) => a.parentElement.getBoundingClientRect().width)) : 0,
      items,
      overflow: document.documentElement.scrollWidth <= innerWidth + 1,
      navOverflow: nav.scrollWidth <= nav.clientWidth + 1,
      navScrollable: nav.scrollHeight > nav.clientHeight + 1,
      navOverflowY: getComputedStyle(nav).overflowY,
      fontFamily: getComputedStyle(doc).fontFamily,
      weight: p ? getComputedStyle(p).fontWeight : '',
      headingFont: getComputedStyle(doc.querySelector('.cb-doc-content h2')).fontFamily,
      tocFont: links[0] ? getComputedStyle(links[0]).fontFamily : '',
    };
  })()`);
  const expectTexts = readTitles.map(([, t]) => t);
  const samples = {};
  for (const ext of ['md', 'org']) {
    await page.goto(BASE + '/reading-ui/toc-sample.' + ext);
    await until("!!document.querySelector('.cb-paper.paper-side') && (document.querySelector('#TOC')?.offsetWidth || 0) === 330", 'toc side ' + ext);
    await settleFrames(page);
    const m = await metricsFor();
    m.ok = m.side && m.asideW === 330 && m.navW === 330 && near(m.gap, 30) &&
      near(m.pW, 1360) && m.fontSize === '17px' && parseFloat(m.lineHeight) >= 32.2 &&
      near(m.depth3W, 247.3, 3) && m.items.length === 8 &&
      m.items.every((x, i) => x.text === expectTexts[i] && x.lines === 1 && x.visible && !x.clipped && !x.ellipsis && x.inside) &&
      m.overflow && m.navOverflow && m.weight === '400' &&
      nativeNames.every((f) => m.fontFamily.includes(f)) &&
      m.headingFont === m.fontFamily && m.tocFont === m.fontFamily;
    samples[ext] = m;
  }
  // 窄高窗口: 目录独立滚动、长标题与连续英文完整换行、点击高亮.
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 600, deviceScaleFactor: 0, mobile: false });
  const longChecks = {};
  for (const ext of ['md', 'org']) {
    await page.goto(BASE + '/reading-ui/long-sample.' + ext);
    await until("!!document.querySelector('.cb-paper.paper-side') && (document.querySelector('#TOC')?.offsetWidth || 0) === 330", 'long side ' + ext);
    await settleFrames(page);
    const base = await page.evaluate(`(() => {
      const nav = document.querySelector('#TOC');
      const beforeY = window.scrollY;
      nav.scrollTop = 140;
      const links = [...nav.querySelectorAll('li > a')];
      ${TOC_LINES_JS}
      const nr = nav.getBoundingClientRect();
      const described = links.map((a) => {
        const r = a.getBoundingClientRect();
        const cs = getComputedStyle(a);
        return {
          text: a.textContent,
          lines: lines(a),
          visible: a.getClientRects().length > 0 && cs.display !== 'none',
          clipped: a.scrollWidth > a.clientWidth + 1 || a.scrollHeight > a.clientHeight + 1,
          ellipsis: cs.textOverflow === 'ellipsis' || cs.whiteSpace === 'nowrap',
          inside: r.left >= nr.left - 1 && r.right <= nr.right + 1,
        };
      });
      const h2Links = links.filter((a) => a.textContent.includes('目录滚动与点击高亮'));
      const h3Links = links.filter((a) => a.textContent.includes('深层三级标题'));
      return {
        scrollTop: nav.scrollTop,
        pageY: window.scrollY,
        beforeY,
        overflowY: getComputedStyle(nav).overflowY,
        scrollable: nav.scrollHeight > nav.clientHeight + 1,
        navOverflow: nav.scrollWidth <= nav.clientWidth + 1,
        pageOverflow: document.documentElement.scrollWidth <= innerWidth + 1,
        longZh: described.find((x) => x.text.includes('沿着河谷一直向北')),
        longEn: described.find((x) => x.text.includes('VeryLongUnbrokenIdentifier')),
        deep: described.find((x) => x.text.includes('深层三级标题')),
        h2Left: Math.min(...h2Links.map((a) => a.getBoundingClientRect().left)),
        h3Left: Math.min(...h3Links.map((a) => a.getBoundingClientRect().left)),
      };
    })()`);
    await page.evaluate(`(() => {
      const links = [...document.querySelectorAll('#TOC a')];
      const target = links.find((a) => a.textContent.includes('第 20 节'));
      target.click();
    })()`);
    await until("document.querySelector('#TOC a.cb-toc-current') && getComputedStyle(document.querySelector('#TOC a.cb-toc-current')).fontWeight === '600'", 'toc click highlight ' + ext);
    const afterClick = await page.evaluate(`(() => {
      const current = document.querySelector('#TOC a.cb-toc-current');
      const id = current.getAttribute('href').slice(1);
      const heading = document.getElementById(id);
      return {
        current: current.textContent,
        hash: location.hash,
        scrolled: window.scrollY > 0,
        headingExists: !!heading,
        headingTop: heading ? heading.getBoundingClientRect().top : null,
        vh: innerHeight,
      };
    })()`);
    longChecks[ext] = { ...base, afterClick };
  }
  // 桌与列表预览在 2560 下与独立页一致 (目录 330px / 正文 1360px / 8 标题 0 换行).
  await page.send('Emulation.setDeviceMetricsOverride', { width: 2560, height: 1440, deviceScaleFactor: 1.5, mobile: false });
  await page.evaluate("localStorage.setItem('cb-browse-view', 'list')");
  await page.goto(BASE + '/reading-ui?sort=Name:Asc&hidden=0');
  await until("!!document.querySelector('#cb-view-list tr.cb-row[data-native-path-encoded=\"reading-ui/toc-sample.md\"]')", 'reading-ui list');
  await page.click('tr.cb-row[data-native-path-encoded="reading-ui/toc-sample.md"] [data-cb-action="preview"]');
  await until("!!document.querySelector('#cb-preview .cb-paper.paper-side') && (document.querySelector('#cb-preview #TOC')?.offsetWidth || 0) === 330", 'preview 330');
  await settleFrames(page);
  const paperTocSummary = (selector) => page.evaluate(`(() => {
    ${TOC_LINES_JS}
    const doc = document.querySelector(${JSON.stringify(selector)});
    const links = [...doc.querySelectorAll('#TOC li > a')];
    return {
      asideW: doc.querySelector('.cb-doc-toc').offsetWidth,
      navW: doc.querySelector('#TOC').offsetWidth,
      pW: doc.querySelector('.cb-doc-content p').getBoundingClientRect().width,
      wrapped: links.filter((a) => lines(a) > 1).length,
      count: links.length,
      visible: links.every((a) => a.getClientRects().length > 0 &&
        !(a.scrollWidth > a.clientWidth + 1) && !(a.scrollHeight > a.clientHeight + 1)),
      overflow: document.documentElement.scrollWidth <= innerWidth + 1,
    };
  })()`);
  const previewM = await paperTocSummary('#cb-preview .cb-paper');
  const deskLoad = waitForLoad(page);
  await page.click('[data-cb-view="desk"]');
  await deskLoad;
  await until("!!document.querySelector('.desk-row[title=\"toc-sample.md\"]')", 'desk row');
  await page.click('.desk-row[title="toc-sample.md"]');
  await until("!!document.querySelector('.desk-content .cb-paper.paper-side') && (document.querySelector('.desk-content #TOC')?.offsetWidth || 0) === 330", 'desk 330');
  await settleFrames(page);
  const deskM = await paperTocSummary('.desk-content .cb-paper');
  const ok = Object.values(samples).every((m) => m.ok) &&
    Object.values(longChecks).every((m) => m.scrollable && m.scrollTop > 0 && m.pageY === m.beforeY &&
      m.overflowY === 'auto' && m.navOverflow && m.pageOverflow &&
      m.longZh && m.longZh.lines > 1 && m.longZh.visible && !m.longZh.clipped && !m.longZh.ellipsis && m.longZh.inside &&
      m.deep && m.deep.lines > 1 && m.deep.visible && !m.deep.clipped && !m.deep.ellipsis && m.deep.inside &&
      m.longEn && m.longEn.lines > 1 && m.longEn.visible && !m.longEn.clipped && !m.longEn.ellipsis && m.longEn.inside &&
      m.h3Left > m.h2Left + 10 &&
      m.afterClick.scrolled && m.afterClick.headingExists && m.afterClick.current.includes('第 20 节') &&
      m.afterClick.hash.length > 1 && m.afterClick.headingTop < m.afterClick.vh / 2) &&
    previewM.asideW === 330 && previewM.navW === 330 && near(previewM.pW, 1360) &&
    previewM.wrapped === 0 && previewM.count === 8 && previewM.visible && previewM.overflow &&
    deskM.asideW === 330 && deskM.navW === 330 && near(deskM.pW, 1360) &&
    deskM.wrapped === 0 && deskM.count === 8 && deskM.visible && deskM.overflow &&
    pageErrors.length === 0;
  rec('A11 paper contents widen to 330px from spare width, wrap fully and stay consistent', ok,
    JSON.stringify({ samples, longChecks, previewM, deskM, errors: pageErrors }));
});

await runScenario('A12 Windows defaults to sans, respects stored font choices and code stays mono', async () => {
  const dir = join(fixture, 'font-ui');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'sample.md'),
    '# 山间慢车\n\n## 第一节\n\n清晨，山谷里还有一层薄雾。站长拿着一串钥匙，沿着石板路走来。\n\n```text\nTrain 017   07:35  ->  07:52\n```\n');
  writeFileSync(join(dir, 'sample.org'),
    '* 山间慢车\n\n** 第一节\n\n清晨，山谷里还有一层薄雾。站长拿着一串钥匙，沿着石板路走来。\n\n#+begin_src text\nTrain 017   07:35  ->  07:52\n#+end_src\n');
  const { page, pageErrors } = await fresh(1920, 1100);
  const until = (expr, label) => waitFor(() => page.evaluate(expr), label);
  await page.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `Object.defineProperty(navigator, 'userAgentData', { value: { platform: 'Windows' } })`,
  });
  const fontMetrics = async () => page.evaluate(`(() => {
    const doc = document.querySelector('.cb-paper');
    const select = document.querySelector('.paper-options [name=font]');
    const cs = getComputedStyle(doc);
    const p = doc.querySelector('.cb-doc-content p');
    const h1 = doc.querySelector('.cb-doc-content h1');
    const h2 = doc.querySelector('.cb-doc-content h2');
    const toc = doc.querySelector('#TOC a');
    const code = doc.querySelector('pre code');
    return {
      dataset: doc.dataset.font,
      selected: select ? select.value : '',
      selectedText: select && select.selectedOptions[0] ? select.selectedOptions[0].textContent : '',
      options: select ? [...select.options].map((o) => [o.value, o.textContent]) : [],
      stored: localStorage.getItem('cb-paper-font'),
      docFont: cs.fontFamily,
      pFont: getComputedStyle(p).fontFamily,
      h1Font: getComputedStyle(h1).fontFamily,
      h2Font: getComputedStyle(h2).fontFamily,
      tocFont: getComputedStyle(toc).fontFamily,
      codeFont: getComputedStyle(code).fontFamily,
      pWeight: getComputedStyle(p).fontWeight,
      h1Weight: getComputedStyle(h1).fontWeight,
      h2Weight: getComputedStyle(h2).fontWeight,
      fontSize: cs.fontSize,
      lineHeight: cs.lineHeight,
    };
  })()`);
  const isSans = (f) => SANS_NAMES.every((n) => f.includes(n));
  const isSong = (f) => /Songti SC/.test(f);
  async function platformFonts(selector) {
    await page.send('DOM.enable');
    await page.send('CSS.enable');
    const { root } = await page.send('DOM.getDocument', { depth: 1 });
    const { nodeId } = await page.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    const { fonts } = await page.send('CSS.getPlatformFontsForNode', { nodeId });
    return fonts.map((f) => ({ family: f.familyName, glyphs: f.glyphCount }));
  }
  const sansFamilies = (fonts) => fonts.length > 0 &&
    fonts.every((f) => /PingFang|YaHei|Noto Sans CJK|Hiragino Sans|Source Han Sans|system-ui|sans-serif/i.test(f.family) &&
      !/Song|Serif|SimSun|STSong/i.test(f.family));
  await page.goto(BASE + '/font-ui/sample.md');
  await until("!!document.querySelector('.cb-paper p') && !!document.querySelector('#TOC a')", 'paper md');
  await settleFrames(page);
  const defaultsMd = await fontMetrics();
  const pfBody = await platformFonts('.cb-doc-content p');
  const pfHeading = await platformFonts('.cb-doc-content h1 a[id]');
  const pfToc = await platformFonts('#TOC li:first-child > a');
  const pfCode = await platformFonts('pre code');
  await page.goto(BASE + '/font-ui/sample.org');
  await until("!!document.querySelector('.cb-paper p') && !!document.querySelector('#TOC a')", 'paper org');
  await settleFrames(page);
  const defaultsOrg = await fontMetrics();
  // 无效偏好 -> 全黑体且初始化不改写存储.
  await page.evaluate("localStorage.setItem('cb-paper-font', 'bogus')");
  await page.goto(BASE + '/font-ui/sample.md');
  await until("!!document.querySelector('.cb-paper p') && !!document.querySelector('#TOC a')", 'invalid font');
  const invalid = await fontMetrics();
  // 有效旧偏好 song 被尊重, 跨格式与刷新保留.
  await page.evaluate("localStorage.setItem('cb-paper-font', 'song')");
  await page.goto(BASE + '/font-ui/sample.md');
  await until("!!document.querySelector('.cb-paper p') && !!document.querySelector('#TOC a')", 'song pref');
  const songMd = await fontMetrics();
  await page.goto(BASE + '/font-ui/sample.org');
  await until("!!document.querySelector('.cb-paper p') && !!document.querySelector('#TOC a')", 'song org');
  const songOrg = await fontMetrics();
  await page.goto(BASE + '/font-ui/sample.org');
  await until("!!document.querySelector('.cb-paper p') && !!document.querySelector('#TOC a')", 'song reload');
  const songReload = await fontMetrics();
  // Aa 主动切换 mixed / sans: 写偏好; 黑标题·宋正文只让标题走黑体.
  async function chooseFont(value) {
    await page.click('.paper-bar summary');
    await page.evaluate(`(() => {
      const sel = document.querySelector('.paper-options [name=font]');
      if (!sel.offsetWidth || !sel.offsetHeight) throw new Error('font select hidden');
      sel.value = ${JSON.stringify(value)};
      sel.dispatchEvent(new Event('change'));
    })()`);
    await page.click('.paper-bar summary');
  }
  await chooseFont('mixed');
  await until("document.querySelector('.cb-paper').dataset.font === 'mixed'", 'mixed applied');
  const mixed = await fontMetrics();
  await page.goto(BASE + '/font-ui/sample.md');
  await until("!!document.querySelector('.cb-paper p') && document.querySelector('.cb-paper').dataset.font === 'mixed'", 'mixed cross format');
  const mixedCross = await fontMetrics();
  await chooseFont('sans');
  await until("document.querySelector('.cb-paper').dataset.font === 'sans'", 'sans applied');
  const sansChosen = await fontMetrics();
  await page.goto(BASE + '/font-ui/sample.md');
  await until("!!document.querySelector('.cb-paper p') && document.querySelector('.cb-paper').dataset.font === 'sans'", 'sans reload');
  const sansReload = await fontMetrics();
  // 预览默认同样全黑体, 且不写偏好.
  await page.evaluate("localStorage.removeItem('cb-paper-font'); localStorage.setItem('cb-browse-view', 'list')");
  await page.goto(BASE + '/?sort=Name:Asc&hidden=0');
  await until("!!document.querySelector('#cb-view-list tr.cb-row[data-native-path-encoded=\"a.md\"]')", 'list for font');
  await page.click('tr.cb-row[data-native-path-encoded="a.md"] [data-cb-action="preview"]');
  await until("!!document.querySelector('#cb-preview .cb-paper p')", 'preview font');
  const previewFont = await page.evaluate(`(() => {
    const doc = document.querySelector('#cb-preview .cb-paper');
    return {
      dataset: doc.dataset.font,
      stored: localStorage.getItem('cb-paper-font'),
      font: getComputedStyle(doc).fontFamily,
      pWeight: getComputedStyle(doc.querySelector('p')).fontWeight,
    };
  })()`);
  const ok = defaultsMd.dataset === 'sans' && defaultsMd.selected === 'sans' && defaultsMd.selectedText === '全黑体' &&
    JSON.stringify(defaultsMd.options) === JSON.stringify([['sans', '全黑体'], ['song', '全宋体'], ['mixed', '黑标题 · 宋正文']]) &&
    defaultsMd.stored === null && isSans(defaultsMd.docFont) && defaultsMd.pFont === defaultsMd.docFont &&
    defaultsMd.h1Font === defaultsMd.docFont && defaultsMd.h2Font === defaultsMd.docFont && defaultsMd.tocFont === defaultsMd.docFont &&
    defaultsMd.pWeight === '400' && defaultsMd.h1Weight === '600' && defaultsMd.h2Weight === '600' &&
    defaultsMd.fontSize === '17px' && parseFloat(defaultsMd.lineHeight) >= 32.2 &&
    !defaultsMd.codeFont.includes('PingFang') && /monospace/.test(defaultsMd.codeFont) &&
    sansFamilies(pfBody) && sansFamilies(pfHeading) && sansFamilies(pfToc) &&
    pfCode.length > 0 && pfCode.every((f) => /mono|Menlo|Monaco|Consolas|Courier|Liberation|DejaVu/i.test(f.family)) &&
    defaultsOrg.dataset === 'sans' && isSans(defaultsOrg.docFont) && defaultsOrg.h2Font === defaultsOrg.docFont &&
    defaultsOrg.tocFont === defaultsOrg.docFont && defaultsOrg.pWeight === '400' && defaultsOrg.stored === null &&
    invalid.dataset === 'sans' && invalid.selected === 'sans' && invalid.stored === 'bogus' &&
    isSans(invalid.docFont) && invalid.h1Font === invalid.docFont &&
    songMd.dataset === 'song' && songMd.selected === 'song' && songMd.stored === 'song' &&
    isSong(songMd.docFont) && isSong(songMd.pFont) && isSong(songMd.h1Font) && isSong(songMd.tocFont) &&
    songOrg.dataset === 'song' && isSong(songOrg.pFont) && songOrg.h1Font === songOrg.docFont &&
    songReload.dataset === 'song' && isSong(songReload.pFont) &&
    mixed.dataset === 'mixed' && mixed.stored === 'mixed' && isSong(mixed.pFont) && isSans(mixed.h1Font) && isSans(mixed.h2Font) &&
    mixedCross.dataset === 'mixed' && isSong(mixedCross.pFont) && isSans(mixedCross.h1Font) &&
    sansChosen.dataset === 'sans' && sansChosen.stored === 'sans' && isSans(sansChosen.pFont) && isSans(sansChosen.h1Font) &&
    sansReload.dataset === 'sans' && sansReload.stored === 'sans' && isSans(sansReload.pFont) &&
    previewFont.dataset === 'sans' && previewFont.stored === null && isSans(previewFont.font) && previewFont.pWeight === '400' &&
    pageErrors.length === 0;
  rec('A12 Windows defaults to sans, respects stored font choices and code stays mono', ok,
    JSON.stringify({ defaultsMd, defaultsOrg, pfBody, pfHeading, pfToc, pfCode, invalid, songMd, songOrg, songReload,
      mixed, mixedCross, sansChosen, sansReload, previewFont, errors: pageErrors }));
});

await runScenario('A13 reader defaults follow the browser platform, not the server', async () => {
  const { page, pageErrors } = await fresh(1920, 1100);
  for (const ext of ['md', 'org']) writeFileSync(join(fixture, 'platform-font.' + ext), readSampleBody(ext));
  const checks = [];
  // 同一个服务端，覆盖平台提示、非安全上下文的旧接口及未知平台。
  for (const [hint, platform, expected] of [
    ['Windows', 'MacIntel', 'sans'], [null, 'Win32', 'sans'], [null, 'Win64', 'sans'],
    ['macOS', 'Win32', 'song'], [null, 'MacIntel', 'song'], ['Linux', 'Linux x86_64', 'song'],
    ['Android', 'Linux armv8l', 'song'], [null, 'iPhone', 'song'], [null, '', 'song'],
  ]) {
    const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `Object.defineProperties(navigator, {
        userAgentData: { value: ${JSON.stringify(hint && { platform: hint })} },
        platform: { value: ${JSON.stringify(platform)} },
      })`,
    });
    for (const [ext, stored] of [['md', null], ['org', 'bogus'], ['md', expected === 'sans' ? 'song' : 'sans']]) {
      await page.evaluate(stored === null ? "localStorage.removeItem('cb-paper-font')" :
        `localStorage.setItem('cb-paper-font', ${JSON.stringify(stored)})`);
      await page.goto(BASE + '/platform-font.' + ext);
      await waitFor(() => page.evaluate("!!document.querySelector('.cb-paper #TOC a')"), 'platform ' + ext);
      const m = await page.evaluate(`(() => {
        const doc = document.querySelector('.cb-paper');
        const fonts = ['p', 'h1', '#TOC a'].map(s => getComputedStyle(doc.querySelector(s)).fontFamily);
        return { value: doc.dataset.font, selected: document.querySelector('select[name=font]').value,
          saved: localStorage.getItem('cb-paper-font'), fonts };
      })()`);
      const want = stored === 'song' || stored === 'sans' ? stored : expected;
      const family = want === 'sans' ? 'Microsoft YaHei' : 'Songti SC';
      checks.push({ hint, platform, ext, stored, want, actual: m.value,
        ok: m.value === want && m.selected === want && m.saved === stored && m.fonts.every(f => f.includes(family)) });
    }
    await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  }
  rec('A13 reader defaults follow the browser platform, not the server',
    checks.every(c => c.ok) && pageErrors.length === 0, JSON.stringify({ checks, errors: pageErrors }));
});

/* ---------- 收尾: 确定性清理 + 汇总 ---------- */

await shutdown();
if (scenarioFilter && results.length === 0) throw new Error('No matching scenario: ' + scenarioFilter);
const pass = results.filter((r) => r.pass).length;
console.log('SUMMARY: ' + pass + '/' + results.length);
if (pass !== results.length) {
  results.filter((r) => !r.pass).forEach((r) => console.log('  FAILED: ' + r.name));
  process.exitCode = 1;
}
