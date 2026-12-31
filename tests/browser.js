/* A browser driver in 150 lines: CDP over Node's built-in WebSocket.
 *
 * creel's whole claim is that it needs no build step and no dependencies, so
 * its UI tests should not drag in a 300MB toolchain to prove it. Chromium is
 * already on this machine (Playwright's download), Node 22 ships a WebSocket
 * client, and the Chrome DevTools Protocol is a JSON-RPC socket. That is the
 * entire dependency list.
 *
 * This is not Playwright — no auto-waiting, no selector engine, no isolation
 * work. It does not need to be: creel ships its OWN locator engine
 * (app/creel-locator.js), which is precisely what these tests exist to
 * exercise. The driver's job is only to open real tabs at a real origin and
 * evaluate expressions in them. Everything Playwright-shaped happens inside
 * the page, where creel's agents live.
 */
'use strict';

const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/opt/pw-browsers/chromium-1194/chrome-linux/chrome',
  '/usr/bin/chromium',
];

function findChrome() {
  for (const p of CHROME_CANDIDATES) {
    if (p && fs.existsSync(p)) return p;
  }
  const puppeteer = path.join(process.env.HOME || '', '.cache', 'puppeteer', 'chrome');
  if (fs.existsSync(puppeteer)) {
    const versions = fs.readdirSync(puppeteer).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const version of versions) {
      const p = path.join(puppeteer, version, 'chrome-linux64', 'chrome');
      if (fs.existsSync(p)) return p;
    }
  }
  const dir = '/opt/pw-browsers';
  if (fs.existsSync(dir)) {
    for (const entry of fs.readdirSync(dir)) {
      const p = path.join(dir, entry, 'chrome-linux', 'chrome');
      if (fs.existsSync(p)) return p;
    }
  }
  if (fs.existsSync('/usr/bin/google-chrome')) return '/usr/bin/google-chrome';
  return null;
}

const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.wasm': 'application/wasm', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
};

/** Serve app/ over http, because creel's machinery (BroadcastChannel, Web
 *  Locks, sessionStorage, module-free scripts) needs a real origin — file://
 *  gives every tab a null origin and none of it works. */
function serve(root) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html';
      const file = path.join(root, rel);
      if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404); res.end('not found'); return;
      }
      res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

/* Bounds on the child's lifecycle. Exported so an offline test can shorten
 * them; nothing else should need to. `exitMs` is allowed twice, once after
 * SIGTERM and once after SIGKILL. */
const limits = { launchMs: 25000, exitMs: 5000 };

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/** Create this launch's own profile and hold it open. The open descriptor is
 *  the proof of identity: while it is held the inode cannot be freed, so a
 *  directory that later turns up at the same path cannot share its number. */
function createProfile() {
  const dir = fs.mkdtempSync('/tmp/creel-cdp-');
  const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = fs.constants;
  return { dir, fd: fs.openSync(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW) };
}

/** Does the path still name the directory this launch created? */
function ownsProfile({ dir, fd }) {
  const held = fs.fstatSync(fd, { bigint: true });
  const now = fs.lstatSync(dir, { bigint: true });
  return now.isDirectory() && now.dev === held.dev && now.ino === held.ino;
}

/** End our own child and report whether that is CONFIRMED. The proof is
 *  'close', not 'exit': it also needs every holder of the stderr pipe to be
 *  gone, so a helper process, or a browser behind a wrapper script, counts. */
async function stopChild({ proc, ended }) {
  if (proc.pid === undefined) return true; // never started
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    try { proc.kill(signal); } catch { /* the wait below decides */ }
    let timer;
    const expired = new Promise((r) => { timer = setTimeout(r, limits.exitMs, false); });
    const confirmed = await Promise.race([ended.then(() => true), expired]);
    clearTimeout(timer);
    if (confirmed) return true;
  }
  return false;
}

/** Remove one profile, by the one path this launch was given, and only while
 *  that path is still ours. Returns null, or the reason it was kept. */
async function removeProfile(profile) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      if (!ownsProfile(profile)) return 'its path now names something else';
      fs.rmSync(profile.dir, { recursive: true });
      return null;
    } catch (err) {
      const busy = err.code === 'ENOTEMPTY' || err.code === 'EBUSY';
      if (!busy || attempt >= 10) return err.code || 'unknown error';
    }
    await delay(100); // and prove ownership again before the next try
  }
}

/** Stop the child, then dispose of its profile. Never throws, so it cannot
 *  replace the error that led here. A profile is kept whenever there is doubt,
 *  and that is said on stderr without naming the path. */
async function endLaunch(child, profile) {
  const stopped = !child || await stopChild(child);
  if (!profile) return;
  const kept = stopped ? await removeProfile(profile) : 'browser exit not confirmed';
  try { fs.closeSync(profile.fd); } catch { /* nothing left to release */ }
  if (kept) process.stderr.write(`browser driver: temporary profile kept: ${kept}\n`);
}

/** Chromium's stderr goes into launch errors, and those reach logs. Drop the
 *  profile path, the devtools endpoint (its URL is the only key to the
 *  browser) and any user:password@ part of a URL. */
function redact(text, profile) {
  return text
    .replace(new RegExp(`\\S*${path.basename(profile.dir)}`, 'g'), '<profile>')
    .replace(/wss?:\/\/\S+/g, '<endpoint>')
    .replace(/:\/\/[^\s/@]+@/g, '://<redacted>@');
}

function closeServer(server) {
  return new Promise((r) => {
    server.close(r);
    server.closeAllConnections(); // a browser that would not die may hold one
  });
}

class Page {
  constructor(browser, sessionId, targetId) {
    this.browser = browser;
    this.sessionId = sessionId;
    this.targetId = targetId;
  }

  /** Evaluate a function in the page and return its (JSON-able) result.
   *  Async functions are awaited; a thrown error surfaces as a thrown error
   *  here, with the page's message. */
  async evaluate(fn, ...args) {
    const expression = `(${fn.toString()})(...${JSON.stringify(args)})`;
    const res = await this.browser.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, allowUnsafeEvalBlockedByCSP: true,
    }, this.sessionId);
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error(`page error: ${d.exception?.description || d.text || 'unknown'}`);
    }
    return res.result.value;
  }

  /** Poll a predicate in the page until it is truthy. */
  async waitForFunction(fn, { timeout = 10000, message = 'condition' } = {}) {
    const deadline = Date.now() + timeout;
    for (;;) {
      let ok = false;
      try { ok = await this.evaluate(fn); } catch { /* page still loading */ }
      if (ok) return true;
      if (Date.now() > deadline) throw new Error(`timed out after ${timeout}ms waiting for ${message}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  async close() {
    await this.browser.send('Target.closeTarget', { targetId: this.targetId });
  }
}

class Browser {
  constructor(child, profile, ws, fileServer, origin, extensionManifest = null) {
    this.child = child;
    this.proc = child.proc;
    this.profile = profile;
    this.ws = ws;
    this.fileServer = fileServer;
    this.extraServers = [];
    this.origin = origin;
    this.extensionManifest = extensionManifest;
    this.seq = 0;
    this.pending = new Map();
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(`${msg.error.message} (${p.method})`));
      else p.resolve(msg.result);
    };
  }

  send(method, params = {}, sessionId) {
    const id = ++this.seq;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify(payload));
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`CDP ${method} timed out`)); }
      }, 30000);
    });
  }

  /** Open a tab at a path under the served app root, and wait for it to be
   *  interactive. Returns a Page. */
  async newPage(pathAndHash = '/thread.html') {
    const url = `${this.origin}${pathAndHash}`;
    const { targetId } = await this.send('Target.createTarget', { url });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    const page = new Page(this, sessionId, targetId);
    await this.send('Runtime.enable', {}, sessionId);
    await page.waitForFunction(() => document.readyState === 'complete', { message: 'document ready' });
    return page;
  }

  /** Repeated and concurrent calls share one shutdown, so a profile path is
   *  never acted on again after this browser has let go of it. */
  close() {
    this.closing ??= (async () => {
      try { this.ws.close(); } catch { /* already gone */ }
      await endLaunch(this.child, this.profile);
      for (const s of this.extraServers) await closeServer(s);
      await closeServer(this.fileServer);
    })();
    return this.closing;
  }

  /** Serve a second directory on its own port — a genuinely different
   *  origin, which is what the cross-origin bridge tests need. */
  async serveExtra(root) {
    const { server, port } = await serve(root);
    this.extraServers.push(server);
    return `http://127.0.0.1:${port}`;
  }

  /** Wait for the extension's service worker and return a Page-like handle
   *  attached to it, so tests can inspect the privileged half directly. */
  async extensionWorker({ timeout = 15000 } = {}) {
    const deadline = Date.now() + timeout;
    for (;;) {
      const { targetInfos } = await this.send('Target.getTargets');
      const workers = targetInfos.filter((t) => {
        if (t.type !== 'service_worker' || !t.url.startsWith('chrome-extension://')) return false;
        const script = this.extensionManifest?.background?.service_worker;
        return !script || new URL(t.url).pathname === `/${script}`;
      });
      for (const sw of workers) {
        const { sessionId } = await this.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true });
        await this.send('Runtime.enable', {}, sessionId);
        const page = new Page(this, sessionId, sw.targetId);
        if (!this.extensionManifest) return page;
        const manifest = await page.evaluate(() => globalThis.chrome?.runtime?.getManifest?.() || null);
        if (manifest?.name === this.extensionManifest.name && manifest?.version === this.extensionManifest.version) {
          return page;
        }
        await this.send('Target.detachFromTarget', { sessionId });
      }
      if (Date.now() > deadline) throw new Error('the extension service worker never started');
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  static available() { return !!findChrome(); }

  /** `window` is a "W,H" string. The default headless window is 800x600, which
   *  puts creel in its mobile layout — fine for most tests, wrong for any test
   *  about the desktop panels, which behave differently below 1024px. */
  static async launch({ root, extension, window }) {
    const chrome = findChrome();
    if (!chrome) throw new Error('no Chromium found — set CHROME_PATH');
    const { server, port } = await serve(root);
    let profile = null;
    let child = null;
    try {
      profile = createProfile();
      const args = [
        '--headless=new', '--remote-debugging-port=0', '--no-sandbox', '--disable-gpu',
        '--disable-dev-shm-usage', `--user-data-dir=${profile.dir}`,
      ];
      if (window) args.push(`--window-size=${window}`);
      let extensionManifest = null;
      if (extension) {
        extensionManifest = JSON.parse(fs.readFileSync(path.join(extension, 'manifest.json'), 'utf8'));
        args.push(`--disable-extensions-except=${extension}`, `--load-extension=${extension}`);
      }
      args.push('about:blank');
      const proc = spawn(chrome, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      child = { proc, ended: new Promise((r) => proc.once('close', r)) };

      // Chromium prints the devtools endpoint on stderr when the port is 0.
      const wsUrl = await new Promise((resolve, reject) => {
        let buf = '';
        const fail = (what) => reject(new Error(`${what}:\n${redact(buf, profile)}`));
        const timer = setTimeout(() => fail('chromium did not report a devtools endpoint'), limits.launchMs);
        proc.stderr.on('data', (chunk) => {
          buf += chunk;
          const m = buf.match(/ws:\/\/[^\s]+/);
          if (m) { clearTimeout(timer); resolve(m[0]); }
        });
        proc.on('exit', (code) => { clearTimeout(timer); fail(`chromium exited (${code})`); });
        proc.on('error', (err) => {
          clearTimeout(timer);
          // Node hangs the whole command line, profile path included, on it.
          if (err.spawnargs) err.spawnargs = err.spawnargs.map((a) => redact(a, profile));
          reject(err);
        });
      });

      const ws = new WebSocket(wsUrl);
      await new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.onerror = () => reject(new Error('could not connect to chromium'));
      });
      return new Browser(child, profile, ws, server, `http://127.0.0.1:${port}`, extensionManifest);
    } catch (err) {
      await endLaunch(child, profile);
      await closeServer(server);
      throw err;
    }
  }
}

module.exports = { Browser, Page, findChrome, limits };
