// 客户端验证浏览器验收：真实 Chrome（CDP）+ 临时 fixture + 自启 chapbook。
//
// 手动调用（非 cargo test），自包含：仅 Node 内置模块与系统 Chrome。使用
// os.networkInterfaces() 选择一个非回环 IPv4 地址访问服务；找不到时输出
// skipped 并退出 0（记为未覆盖，不当作通过）。
//
// 运行：
//   cargo build --release
//   CHROME_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
//     CB_VERIFY_SHOTS=/path/to/shots node tests/browser_client_verify_acceptance.mjs
//
// 覆盖：非回环深层带 query → 验证页；禁用页面脚本输入并按 Enter 原生 POST；
// 错码 401 文案；正确码回到原地址并保留 query；新标签同上下文免验证；新浏览器
// 上下文需再验证；5 次错码后 429 且页面秒数与 Retry-After 一致；重启服务后旧
// cookie 失效且新码生效；127.0.0.1 免验证；1440×900 / 390×844 × 亮/暗 ×
// 初始/401/429 截图与尺寸核对。任一断言失败非零退出。

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function rec(name, pass, facts) {
  results.push({ name, pass });
  console.log((pass ? 'PASS' : 'FAIL') + ' | ' + name + ' | ' + facts);
}

function stripAnsi(text) {
  return text.replace(/\x1b\[[0-9;]*m/g, '');
}

/* ---------- 非回环 IPv4 与 Chrome 定位 ---------- */

function nonLoopbackIPv4() {
  for (const list of Object.values(networkInterfaces())) {
    for (const iface of list || []) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return null;
}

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

const lanIp = nonLoopbackIPv4();
if (!lanIp) {
  console.log('skipped | no non-loopback IPv4 address on this host; client verification browser acceptance not covered');
  process.exit(0);
}

/* ---------- CDP 客户端（浏览器级 WebSocket, flatten session） ---------- */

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
      if (hs) for (const h of [...hs]) h(msg.params, msg.sessionId);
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

class Page {
  constructor(cdp, targetId, sessionId) {
    this.cdp = cdp;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.loadWaiters = [];
    this.responses = [];
    cdp.on('Page.loadEventFired', (params, sid) => {
      if (sid !== this.sessionId) return;
      const waiters = this.loadWaiters.splice(0);
      for (const w of waiters) {
        clearTimeout(w.timer);
        w.resolve();
      }
    });
    cdp.on('Network.responseReceived', (params, sid) => {
      if (sid !== this.sessionId) return;
      if (params.type === 'Document') {
        this.responses.push({
          url: params.response.url,
          status: params.response.status,
          headers: params.response.headers,
        });
      }
    });
  }

  send(method, params) {
    return this.cdp.send(method, params, this.sessionId);
  }

  on(method, handler) {
    this.cdp.on(method, handler);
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

  waitLoad(timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        timer: setTimeout(() => {
          const i = this.loadWaiters.indexOf(waiter);
          if (i >= 0) this.loadWaiters.splice(i, 1);
          reject(new Error('load event timeout'));
        }, timeoutMs),
      };
      this.loadWaiters.push(waiter);
    });
  }

  async goto(url) {
    const loaded = this.waitLoad();
    await this.send('Page.navigate', { url });
    await loaded;
    await sleep(80);
  }

  async clickSelector(selector) {
    const point = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) throw new Error('missing element ${selector}');
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await this.mouseClick(point.x, point.y);
  }

  async mouseClick(x, y) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }

  async pressEnter() {
    const base = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, text: '\r', unmodifiedText: '\r' });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  // 聚焦输入框、键入文本、按 Enter 提交，等待新文档 load。
  async submitCode(text) {
    await this.clickSelector('#code');
    await this.send('Input.insertText', { text });
    const loaded = this.waitLoad();
    await this.pressEnter();
    await loaded;
    await sleep(80);
  }

  snapshot() {
    return this.evaluate(`(() => ({
      title: document.title,
      path: location.pathname,
      search: location.search,
      href: location.href,
      text: document.body ? document.body.innerText : '',
      code: (document.querySelector('#code') || {}).value || '',
      notice: (document.querySelector('#notice') || {}).textContent || '',
      invalid: (document.querySelector('#code') || {}).getAttribute
        ? document.querySelector('#code').getAttribute('aria-invalid') : null,
      next: (document.querySelector('input[name=next]') || {}).value || '',
      scripts: document.scripts ? document.scripts.length : -1,
      h1: (document.querySelector('h1') || {}).textContent || '',
      ready: document.readyState,
    }))()`);
  }

  lastDocumentResponse() {
    for (let i = this.responses.length - 1; i >= 0; i--) {
      const r = this.responses[i];
      if (r.status !== 200 || !r.url.includes('favicon')) return r;
    }
    return null;
  }

  async screenshotBase64() {
    const r = await this.send('Page.captureScreenshot', { format: 'png' });
    return r.data;
  }

  async close() {
    try {
      await this.cdp.send('Target.closeTarget', { targetId: this.targetId });
    } catch {
      /* 目标已销毁 */
    }
  }
}

/* ---------- fixture / server / chrome 生命周期 ---------- */

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'cb-verify-fixture-'));
  writeFileSync(join(root, '1.txt'), 'root text file\n');
  mkdirSync(join(root, 'deep'));
  writeFileSync(join(root, 'deep', 'a.txt'), 'deep text file\n');
  return root;
}

function probePort(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

async function pickPort() {
  for (const port of [7931, 7932, 7933]) {
    if (await probePort(port)) return port;
  }
  throw new Error('no free fixed test port (7931-7933)');
}

let server = null;
let serverLogs = '';
let serverCode = null;
let chrome = null;
let chromeProfile = null;
let fixture = null;
let browserCdp = null;
let port = null;
let BASE = null;
let LAN_BASE = null;
const contexts = [];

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
    try {
      rmSync(chromeProfile, { recursive: true, force: true });
    } catch {
      try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
        rmSync(chromeProfile, { recursive: true, force: true });
      } catch (err) {
        console.error('WARN: chrome profile cleanup failed (left for OS): ' + err.message);
      }
    }
    chromeProfile = null;
  }
  if (fixture) {
    try {
      rmSync(fixture, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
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

function fatal(message) {
  cleanup();
  throw new Error(message);
}

async function startServer() {
  serverLogs = '';
  serverCode = null;
  server = spawn(BIN, ['--host', '0.0.0.0', '--port', String(port), '--verify', fixture], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NO_COLOR: '1', RUST_LOG: 'info' },
  });
  server.stdout.on('data', (d) => {
    serverLogs += d.toString();
    if (serverCode === null) {
      const clean = stripAnsi(serverLogs);
      const m = clean.match(/验证码：\s*(\d{4})\s+(\d{4})/);
      if (m) serverCode = m[1] + m[2];
    }
  });
  server.stderr.on('data', (d) => {
    serverLogs += d.toString();
  });
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    if (server.exitCode !== null) {
      fatal('chapbook exited early (' + server.exitCode + '): ' + stripAnsi(serverLogs).slice(-2000));
    }
    if (serverCode !== null) {
      try {
        const res = await fetch(BASE + '/__/status');
        if (res.status === 200) return;
      } catch {
        /* 尚未就绪 */
      }
    }
    await sleep(80);
  }
  fatal('chapbook verify server did not become ready: ' + stripAnsi(serverLogs).slice(-2000));
}

async function stopServer() {
  server = stopChild(server);
  for (let i = 0; i < 100; i++) {
    if (await probePort(port)) return;
    await sleep(50);
  }
  throw new Error('port did not free after stopping server');
}

async function restartServer() {
  await stopServer();
  await startServer();
}

const BIN = process.env.CB_BIN || join(import.meta.dirname, '..', 'target', 'release', 'chapbook');
if (!existsSync(BIN)) {
  throw new Error('missing ' + BIN + ' — run `cargo build --release` first (or set CB_BIN)');
}
const chromePath = findChrome();
if (!chromePath) {
  throw new Error('no Chrome found — set CHROME_BIN or install ms-playwright chromium');
}
port = await pickPort();
BASE = 'http://127.0.0.1:' + port;
LAN_BASE = 'http://' + lanIp + ':' + port;

fixture = makeFixture();
await startServer();
rec(
  'cli startup log announces verification code once (non-loopback wording)',
  stripAnsi(serverLogs).includes('客户端验证已开启。验证码：') &&
    stripAnsi(serverLogs).includes('回环连接免验证。连接未加密，请只在可信网络中使用。') &&
    (stripAnsi(serverLogs).match(/验证码：/g) || []).length === 1,
  'log=' + JSON.stringify(stripAnsi(serverLogs).split('\n').filter((l) => l.includes('验证码')).join(' | '))
);

chromeProfile = mkdtempSync(join(tmpdir(), 'cb-verify-chrome-'));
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
      fatal('chrome exited early (' + chrome.exitCode + '): ' + chromeErr.slice(-2000));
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
  if (cdpPort === null) fatal('chrome DevToolsActivePort not ready: ' + chromeErr.slice(-2000));
}
browserCdp = new Cdp('ws://127.0.0.1:' + cdpPort + wsPath);
try {
  await browserCdp.open();
} catch (err) {
  fatal('browser CDP connect failed: ' + (err && err.message ? err.message : String(err)));
}

/* ---------- 页面/上下文工具 ---------- */

async function newContext() {
  const { browserContextId } = await browserCdp.send('Target.createBrowserContext', {});
  contexts.push(browserContextId);
  return browserContextId;
}

async function newPage(browserContextId) {
  const params = { url: 'about:blank' };
  if (browserContextId) params.browserContextId = browserContextId;
  const { targetId } = await browserCdp.send('Target.createTarget', params);
  const { sessionId } = await browserCdp.send('Target.attachToTarget', { targetId, flatten: true });
  const page = new Page(browserCdp, targetId, sessionId);
  await page.send('Runtime.enable');
  await page.send('Page.enable');
  await page.send('Network.enable');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  return page;
}

async function disposeContext(browserContextId) {
  try {
    await browserCdp.send('Target.disposeBrowserContext', { browserContextId });
  } catch {
    /* ignore */
  }
}

function wrongFor(code) {
  return code === '00000000' ? '00000001' : '00000000';
}

function grouped(code) {
  return code.slice(0, 4) + ' ' + code.slice(4);
}

const shotsDir = process.env.CB_VERIFY_SHOTS || join(tmpdir(), 'chapbook-verify-shots');
mkdirSync(shotsDir, { recursive: true });

async function runScenario(name, fn) {
  try {
    await fn();
  } catch (e) {
    rec(name, false, 'THREW: ' + String(e && e.message ? e.message : e));
  }
}

/* =====================================================================
 * 1. 非回环深层带 query → 验证页；禁用页面脚本输入并按 Enter 原生 POST 错码 401
 * ===================================================================== */
const ctxA = await newContext();
await runScenario('deep address with query from non-loopback shows verify page', async () => {
  const page = await newPage(ctxA);
  await page.goto(LAN_BASE + '/deep/a.txt?x=1&y=2');
  const s = await page.snapshot();
  const ok =
    s.path === '/__/verify' &&
    s.title === '客户端验证 · Chapbook' &&
    s.h1 === '客户端验证' &&
    s.next === '/deep/a.txt?x=1&y=2' &&
    s.scripts === 0 &&
    s.search.includes('next=/deep/a.txt%3Fx%3D1%26y%3D2');
  rec('deep address with query from non-loopback shows verify page', ok,
    'path=' + s.path + ' title=' + JSON.stringify(s.title) + ' next=' + JSON.stringify(s.next) + ' search=' + s.search + ' scripts=' + s.scripts);
  return { ok, facts: '' };
});

await runScenario('scripts disabled: typing code and pressing Enter posts native form → 401 state', async () => {
  const ctx = await newContext();
  const page = await newPage(ctx);
  await page.goto(LAN_BASE + '/deep/a.txt?x=1&y=2');
  const s0 = await page.snapshot();
  const wrong = wrongFor(serverCode);
  // 位置已知后再禁用页面脚本；输入与 Enter 仍由浏览器原生表单提交。
  await page.send('Emulation.setScriptExecutionDisabled', { value: true });
  try {
    await page.clickSelector('#code');
    await page.send('Input.insertText', { text: wrong });
    const loaded = page.waitLoad();
    await page.pressEnter();
    await loaded;
    await sleep(100);
  } finally {
    await page.send('Emulation.setScriptExecutionDisabled', { value: false });
  }
  const s = await page.snapshot();
  const ok =
    s0.title === '客户端验证 · Chapbook' &&
    s.title === '验证未通过 · Chapbook' &&
    s.path === '/__/verify' &&
    s.code === '' &&
    s.invalid === 'true' &&
    s.notice === '验证未通过，请核对验证码后重试。' &&
    s.next === '/deep/a.txt?x=1&y=2';
  rec('scripts disabled: typing code and pressing Enter posts native form → 401 state', ok,
    'title=' + JSON.stringify(s.title) + ' invalid=' + s.invalid + ' notice=' + JSON.stringify(s.notice) +
      ' codeValue=' + JSON.stringify(s.code) + ' next=' + s.next);
  await disposeContext(ctx);
});

await runScenario('correct code returns to original deep address preserving query', async () => {
  const page = await newPage(ctxA);
  await page.goto(LAN_BASE + '/__/verify?next=%2Fdeep%2Fa.txt%3Fx%3D1%26y%3D2');
  await page.submitCode(grouped(serverCode));
  const s = await page.snapshot();
  const ok =
    s.path === '/deep/a.txt' &&
    s.search === '?x=1&y=2' &&
    s.text.includes('deep text file') &&
    !s.text.includes('客户端验证');
  rec('correct code returns to original deep address preserving query', ok,
    'path=' + s.path + ' search=' + s.search + ' text=' + JSON.stringify(s.text.slice(0, 80)));
  return { ok, facts: '' };
});

await runScenario('new tab in same browser context is already verified', async () => {
  const page2 = await newPage(ctxA);
  await page2.goto(LAN_BASE + '/1.txt');
  const s = await page2.snapshot();
  const ok = s.path === '/1.txt' && s.text.includes('root text file') && s.title !== '客户端验证 · Chapbook';
  rec('new tab in same browser context is already verified', ok,
    'path=' + s.path + ' title=' + JSON.stringify(s.title) + ' text=' + JSON.stringify(s.text.slice(0, 60)));
  await page2.close();
});

await runScenario('new browser context must verify again', async () => {
  const ctx = await newContext();
  const page = await newPage(ctx);
  await page.goto(LAN_BASE + '/1.txt');
  const s = await page.snapshot();
  const ok = s.path === '/__/verify' && s.title === '客户端验证 · Chapbook' && s.next === '/1.txt';
  rec('new browser context must verify again', ok,
    'path=' + s.path + ' title=' + JSON.stringify(s.title) + ' next=' + s.next);
  await disposeContext(ctx);
});

await runScenario('127.0.0.1 access is exempt from verification', async () => {
  const ctx = await newContext();
  const page = await newPage(ctx);
  await page.goto(BASE + '/deep/a.txt?x=1&y=2');
  const s = await page.snapshot();
  const ok = s.path === '/deep/a.txt' && s.search === '?x=1&y=2' && s.text.includes('deep text file');
  rec('127.0.0.1 access is exempt from verification', ok,
    'path=' + s.path + ' search=' + s.search + ' text=' + JSON.stringify(s.text.slice(0, 60)));
  const res = await fetch(BASE + '/1.txt');
  const body = await res.text();
  rec('loopback fetch gets content without verify page', res.status === 200 && body.includes('root text file'),
    'status=' + res.status + ' body=' + JSON.stringify(body.slice(0, 40)));
  await disposeContext(ctx);
});

/* =====================================================================
 * 2. 连续 5 次错码 → 401；第 6 次（正确码）→ 429 + Retry-After 一致
 * ===================================================================== */
let rateLimitNotice = '';
await runScenario('five wrong codes then sixth submit → 429 with page seconds matching Retry-After', async () => {
  const ctx = await newContext();
  const page = await newPage(ctx);
  await page.goto(LAN_BASE + '/__/verify?next=%2Fdeep%2Fa.txt');
  const wrong = wrongFor(serverCode);
  let all401 = true;
  for (let i = 0; i < 5; i++) {
    await page.submitCode(wrong);
    const s = await page.snapshot();
    if (s.title !== '验证未通过 · Chapbook' || s.notice !== '验证未通过，请核对验证码后重试。') all401 = false;
  }
  await page.submitCode(grouped(serverCode));
  const s = await page.snapshot();
  rateLimitNotice = s.notice;
  const resp = page.lastDocumentResponse();
  const retry = resp ? (resp.headers['retry-after'] || resp.headers['Retry-After'] || '') : '';
  const m = s.notice.match(/^尝试次数过多，请等 (\d+) 秒再试。$/);
  const ok =
    all401 &&
    resp &&
    resp.status === 429 &&
    s.title === '请稍后重试 · Chapbook' &&
    !!m &&
    String(m[1]) === String(retry) &&
    s.invalid === null &&
    s.next === '/deep/a.txt';
  rec('five wrong codes then sixth submit → 429 with page seconds matching Retry-After', ok,
    'all401=' + all401 + ' status=' + (resp ? resp.status : 'none') + ' retry-after=' + retry +
      ' notice=' + JSON.stringify(s.notice) + ' next=' + s.next);
  await disposeContext(ctx);
});

/* =====================================================================
 * 3. 重启服务：旧 cookie 失效、新验证码生效（旧码不再可用）
 * ===================================================================== */
await runScenario('restart invalidates old cookie and rotates code', async () => {
  const oldCode = serverCode;
  await restartServer();
  const newCode = serverCode;
  const page = await newPage(ctxA);
  await page.goto(LAN_BASE + '/deep/a.txt?x=1&y=2');
  const s1 = await page.snapshot();
  const oldCookieRejected = s1.path === '/__/verify' && s1.title === '客户端验证 · Chapbook';
  await page.submitCode(grouped(newCode));
  const s2 = await page.snapshot();
  const ok =
    oldCookieRejected &&
    newCode !== oldCode &&
    s2.path === '/deep/a.txt' &&
    s2.search === '?x=1&y=2' &&
    s2.text.includes('deep text file');
  rec('restart invalidates old cookie and rotates code', ok,
    'oldCookieRejected=' + oldCookieRejected + ' oldCode=' + oldCode + ' newCode=' + newCode +
      ' path=' + s2.path + ' search=' + s2.search);
  return { ok, facts: '' };
});

/* =====================================================================
 * 4. 截图：1440×900 / 390×844 × 亮/暗 × 初始/401/429（重拍核对样张）
 * ===================================================================== */
const shotRecords = [];
for (const [width, height, label] of [[1440, 900, '1440'], [390, 844, '390']]) {
  for (const scheme of ['light', 'dark']) {
    await runScenario(`screenshots ${label} ${scheme} initial/error/limited`, async () => {
      await restartServer();
      const ctx = await newContext();
      const page = await newPage(ctx);
      await page.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await page.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: scheme }],
      });
      await page.goto(LAN_BASE + '/deep/a.txt?x=1&y=2');
      const expectedInput = width >= 520 ? 378 : 342;
      const metrics = () =>
        page.evaluate(`(() => {
          const input = document.querySelector('#code');
          const button = document.querySelector('button[type=submit]');
          const rect = input.getBoundingClientRect();
          const br = button.getBoundingClientRect();
          return {
            inputW: Math.round(rect.width * 10) / 10,
            inputH: Math.round(rect.height * 10) / 10,
            buttonH: Math.round(br.height * 10) / 10,
            bg: getComputedStyle(document.body).backgroundColor,
            color: getComputedStyle(document.body).color,
            docW: document.documentElement.scrollWidth,
            innerW: window.innerWidth,
            title: document.title,
          };
        })()`);
      const checkMetrics = async (state) => {
        const m = await metrics();
        const narrow = width <= 520;
        const expectedBg = narrow
          ? (scheme === 'dark' ? 'rgb(16, 32, 27)' : 'rgb(255, 255, 255)')
          : (scheme === 'dark' ? 'rgb(23, 39, 33)' : 'rgb(243, 246, 244)');
        const ok =
          Math.abs(m.inputW - expectedInput) <= 1 &&
          Math.abs(m.inputH - 52) <= 1 &&
          Math.abs(m.buttonH - 48) <= 1 &&
          m.bg === expectedBg &&
          m.docW <= m.innerW + 1;
        return { m, ok, state };
      };

      const snap = async (state) => {
        const info = await checkMetrics(state);
        const png = await page.screenshotBase64();
        const file = join(shotsDir, `${label}-${scheme}-${state}.png`);
        writeFileSync(file, Buffer.from(png, 'base64'));
        shotRecords.push({ file, state, scheme, size: [width, height], ...info.m });
        return info;
      };

      const initial = await snap('initial');
      const wrong = wrongFor(serverCode);
      // 1st wrong → 401（累计 1 次失败）
      await page.submitCode(wrong);
      const err = await snap('error');
      // 再 4 次错码累计 5 次失败（均 401），第 6 次提交 → 429
      for (let i = 0; i < 4; i++) await page.submitCode(wrong);
      const fifth = await page.snapshot();
      await page.submitCode(wrong);
      const limited = await snap('limited');
      const limSnap = await page.snapshot();
      const ok =
        initial.ok &&
        initial.m.title === '客户端验证 · Chapbook' &&
        err.ok &&
        err.m.title === '验证未通过 · Chapbook' &&
        fifth.title === '验证未通过 · Chapbook' &&
        limited.ok &&
        limited.m.title === '请稍后重试 · Chapbook' &&
        /^尝试次数过多，请等 \d+ 秒再试。$/.test(limSnap.notice) &&
        limSnap.invalid === null;
      rec(`screenshots ${label} ${scheme} initial/error/limited`, ok,
        'initial=' + JSON.stringify(initial.m) + ' error=' + JSON.stringify(err.m) +
          ' limited=' + JSON.stringify(limited.m) + ' notice=' + JSON.stringify(limSnap.notice));
      await disposeContext(ctx);
    });
  }
}

for (const r of shotRecords) {
  console.log('SHOT | ' + r.file + ' | ' + r.state + ' ' + r.scheme + ' ' + r.size.join('x') +
    ' | input=' + r.inputW + 'x' + r.inputH + ' buttonH=' + r.buttonH + ' bg=' + r.bg);
}

/* ---------- 汇总 ---------- */
for (const c of contexts) {
  const i = contexts.indexOf(c);
  if (i >= 0) contexts.splice(i, 1);
  try {
    await browserCdp.send('Target.disposeBrowserContext', { browserContextId: c });
  } catch {
    /* already disposed */
  }
}
browserCdp.close();
cleanup();

const failed = results.filter((r) => !r.pass);
console.log(`verify browser acceptance: ${results.length - failed.length}/${results.length} passed; shots=${shotRecords.length} dir=${shotsDir}`);
if (failed.length > 0) {
  console.error('FAILED: ' + failed.map((r) => r.name).join(' ; '));
  process.exit(1);
}
process.exit(0);
