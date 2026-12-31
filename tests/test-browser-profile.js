/* creel — test-browser-profile.js: the driver removes the browser profile it
 * created, and nothing else. Zero dependencies, no Chromium, no network.
 * Run: node tests/test-browser-profile.js
 *
 * Every launch creates a profile of several megabytes. A scheduled caller of
 * the driver therefore fills a disk unless close() disposes of it, and a
 * disposal that is careless about WHICH directory it deletes is worse than the
 * leak. So half of these cases assert removal and half assert restraint.
 *
 * The browser is tests/fixtures/fake-chromium.js. Profiles are redirected into
 * a root made for this run by wrapping fs.mkdtempSync, so the driver needs no
 * test-only option and no real profile is ever listed, read or removed.
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const mkdtemp = fs.mkdtempSync;
const ROOT = mkdtemp(path.join(os.tmpdir(), 'creel-profile-test-'));
const PROFILES = path.join(ROOT, 'profiles');
const SITE = path.join(ROOT, 'site');
const FAKE = path.join(ROOT, 'chromium');
fs.mkdirSync(PROFILES);
fs.mkdirSync(SITE);
fs.writeFileSync(FAKE, `#!/bin/sh\nexec '${process.execPath}' '${path.join(__dirname, 'fixtures', 'fake-chromium.js')}' "$@"\n`,
  { mode: 0o755 });

const created = [];
fs.mkdtempSync = (prefix, ...rest) => {
  assert.equal(path.basename(prefix), 'creel-cdp-');
  const dir = mkdtemp(path.join(PROFILES, 'creel-cdp-'), ...rest);
  created.push(dir);
  return dir;
};

process.env.CHROME_PATH = FAKE; // read when the driver loads
const { Browser, limits = {} } = require('./browser.js');

let warnings = '';
const write = process.stderr.write.bind(process.stderr);
process.stderr.write = (text, ...rest) => { warnings += text; return write(text, ...rest); };

const uncaught = [];
process.on('uncaughtException', (err) => uncaught.push(err));

const open = [];
async function launch(mode = 'normal', options = {}) {
  process.env.FAKE_MODE = mode;
  const browser = await Browser.launch({ root: SITE, ...options });
  open.push(browser);
  return { browser, dir: created.at(-1) };
}

async function failedLaunch(mode, options) {
  const before = created.length;
  let error = null;
  try { await launch(mode, options); } catch (err) { error = err; }
  assert.ok(error, 'the launch fails');
  assert.equal(created.length, before + 1, 'the profile had been allocated');
  const dir = created.at(-1);
  for (const text of [error.message, JSON.stringify(error)]) {
    assert.ok(!text.includes(path.basename(dir)), 'the error does not name the profile');
  }
  assert.deepEqual(uncaught, [], 'the failure reaches the caller, not the process');
  return { error, dir };
}

const ended = ({ proc }) => proc.exitCode !== null || proc.signalCode !== null;
const seed = (dir) => {
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'keep'), 'foreign');
};
const intact = (dir) => assert.equal(fs.readFileSync(path.join(dir, 'keep'), 'utf8'), 'foreign');

const cases = {
  async 'close waits for the browser to end, then removes its profile'() {
    const { browser, dir } = await launch();
    assert.ok(fs.existsSync(path.join(dir, 'Default', 'Preferences')));
    await browser.close();
    assert.ok(ended(browser), 'the child had ended when close returned');
    assert.ok(!fs.existsSync(dir), 'the profile is gone');
  },
  async 'a browser that already died still has its profile removed'() {
    const { browser, dir } = await launch();
    const gone = new Promise((r) => browser.proc.once('close', r));
    browser.proc.kill('SIGKILL');
    await gone;
    await browser.close();
    assert.ok(!fs.existsSync(dir));
  },
  async 'a browser that ignores SIGTERM is killed, then its profile removed'() {
    const { browser, dir } = await launch('ignore-term');
    await browser.close();
    assert.equal(browser.proc.signalCode, 'SIGKILL');
    assert.ok(!fs.existsSync(dir));
  },
  async 'repeated and concurrent close act once'() {
    const { browser, dir } = await launch();
    warnings = '';
    await Promise.all([browser.close(), browser.close()]);
    assert.ok(!fs.existsSync(dir));
    seed(dir); // the freed name is somebody else's now
    await browser.close();
    intact(dir);
    assert.equal(warnings, '', 'no later call tried the profile again');
  },
  async 'closing one browser leaves a concurrent one alone'() {
    const a = await launch();
    const b = await launch();
    await a.browser.close();
    assert.ok(!fs.existsSync(a.dir));
    assert.ok(fs.existsSync(path.join(b.dir, 'Default', 'Preferences')));
    assert.ok(!ended(b.browser), 'the other browser still runs');
    await b.browser.close();
    assert.ok(!fs.existsSync(b.dir));
  },
  async 'other profiles, and the target of a link inside ours, are untouched'() {
    const sibling = path.join(PROFILES, 'creel-cdp-already-here');
    const outside = path.join(ROOT, 'outside');
    seed(sibling);
    seed(outside);
    const { browser, dir } = await launch();
    fs.symlinkSync(outside, path.join(dir, 'link'));
    await browser.close();
    assert.ok(!fs.existsSync(dir));
    intact(sibling);
    intact(outside);
  },
  async 'launch fails: browser exits early'() {
    const { error, dir } = await failedLaunch('exit-early');
    assert.match(error.message, /^chromium exited \(7\):\ncannot lock <profile>\/SingletonLock/);
    assert.ok(!error.message.includes('synthetic-'), 'no credential from a URL');
    assert.ok(!fs.existsSync(dir));
  },
  async 'launch fails: no devtools endpoint in time'() {
    const { error, dir } = await failedLaunch('no-endpoint');
    assert.match(error.message, /^chromium did not report a devtools endpoint/);
    assert.ok(!fs.existsSync(dir));
  },
  async 'launch fails: devtools socket refused'() {
    const { error, dir } = await failedLaunch('refuse-socket');
    assert.equal(error.message, 'could not connect to chromium');
    assert.ok(!fs.existsSync(dir));
  },
  async 'launch fails: browser cannot be executed'() {
    fs.chmodSync(FAKE, 0o644);
    try {
      const { error, dir } = await failedLaunch('normal');
      assert.equal(error.code, 'EACCES');
      assert.ok(!fs.existsSync(dir));
    } finally { fs.chmodSync(FAKE, 0o755); }
  },
  async 'launch fails: extension manifest unreadable'() {
    const { error, dir } = await failedLaunch('normal', { extension: path.join(ROOT, 'absent') });
    assert.equal(error.code, 'ENOENT');
    assert.ok(!fs.existsSync(dir));
  },
  async 'a directory that replaced the profile is kept'() {
    const { browser, dir } = await launch('ignore-term');
    fs.renameSync(dir, `${dir}-moved`);
    seed(dir);
    await browser.close();
    intact(dir);
    assert.ok(fs.existsSync(`${dir}-moved`), 'and the moved original is not hunted down');
  },
  async 'a new directory cannot pass as ours by reusing its inode'() {
    const { browser, dir } = await launch('ignore-term');
    fs.rmSync(dir, { recursive: true });
    seed(dir);
    await browser.close();
    intact(dir);
  },
  async 'a symlink that replaced the profile is kept, and so is its target'() {
    const target = path.join(ROOT, 'target');
    seed(target);
    const { browser, dir } = await launch('ignore-term');
    fs.renameSync(dir, `${dir}-moved`);
    fs.symlinkSync(target, dir);
    await browser.close();
    assert.ok(fs.lstatSync(dir).isSymbolicLink());
    intact(target);
  },
  async 'a symlink back to our own profile is still not our path'() {
    const { browser, dir } = await launch('ignore-term');
    fs.renameSync(dir, `${dir}-moved`);
    fs.symlinkSync(`${dir}-moved`, dir);
    await browser.close();
    assert.ok(fs.lstatSync(dir).isSymbolicLink());
    assert.ok(fs.existsSync(path.join(`${dir}-moved`, 'Default', 'Preferences')));
  },
  async 'the profile is kept, and that is reported, when exit is not confirmed'() {
    const { browser, dir } = await launch();
    const kill = browser.proc.kill;
    browser.proc.kill = () => true; // delivered, as far as anyone can tell
    warnings = '';
    try {
      await browser.close();
      assert.ok(!ended(browser));
      assert.ok(fs.existsSync(path.join(dir, 'Default', 'Preferences')));
      assert.match(warnings, /profile kept: browser exit not confirmed/);
      assert.ok(!warnings.includes(path.basename(dir)), 'the report does not name the path');
    } finally { browser.proc.kill = kill; }
  },
  async 'the profile is kept while a helper process may still use it'() {
    const { browser, dir } = await launch('helper-holds-stderr');
    await browser.close();
    assert.ok(fs.existsSync(path.join(dir, 'Default', 'Preferences')));
  },
};

(async () => {
  let failed = 0;
  for (const [name, run] of Object.entries(cases)) {
    // Long enough for the fake's orderly exit; short where a case waits it out.
    Object.assign(limits, { launchMs: name.includes('in time') ? 500 : 10000, exitMs: 1000 });
    uncaught.length = 0;
    try {
      await run();
      assert.deepEqual(uncaught, []);
      console.log(`PASS ${name}`);
    } catch (err) {
      failed += 1;
      console.log(`FAIL ${name}: ${String(err.message).split('\n')[0]}`);
    }
    for (const b of open.splice(0)) b.proc.kill('SIGKILL');
  }
  const total = Object.keys(cases).length;
  fs.rmSync(ROOT, { recursive: true, force: true });
  console.log(`${failed ? 'FAILED' : 'ok'} — test-browser-profile.js: ${total - failed} of ${total} cases passed`);
  process.exit(failed ? 1 : 0);
})();
