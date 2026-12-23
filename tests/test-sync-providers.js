'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

async function test() {
  const ctx = vm.createContext({ TextEncoder, TextDecoder });
  ctx.window = ctx;
  for (const file of ['sync-providers.js', 'harness/13-sync-core.js', 'harness/14-sync-push-pull.js']) {
    vm.runInContext(fs.readFileSync(__dirname + '/../app/' + file, 'utf8'), ctx, { filename: file });
  }

  assert.equal(ctx._syncConfigured(), false);
  assert.equal(ctx._syncConfigured({ backend: 'github' }), false);
  const legacy = { endpoint: 'localhost', bucket: 'b', accessKey: 'a', secretKey: 's' };
  ctx._loadS3Cfg = () => legacy;
  assert.equal(ctx._syncCfg().backend, 's3');
  ctx._s3Get = (cfg, key) => [cfg, key];
  ctx._s3Put = (...args) => args;
  ctx._s3Head = (cfg, key) => [cfg, key];
  for (const cfg of [legacy, ctx._beginSync()]) {
    assert.ok(ctx._syncConfigured(cfg));
    const t = ctx._syncBackend(cfg);
    assert.deepEqual(t.get('k'), [cfg, 'k']);
    assert.deepEqual(t.put('k', 'body', 'type'), [cfg, 'k', 'body', 'type']);
    assert.deepEqual(t.head('k'), [cfg, 'k']);
    assert.equal(await t.commit(), null);
  }

  for (const backend of ['forgejo', 'gitlab', 'unknown', 'constructor']) {
    ctx._loadS3Cfg = () => ({ ...legacy, backend });
    assert.throws(() => ctx._syncBackend(ctx._syncCfg()), /Unsupported sync backend/);
    await assert.rejects(ctx.pushSnapshotToS3(), /Unsupported sync backend/);
    await assert.rejects(ctx.pullSnapshotFromS3(), /Unsupported sync backend/);
  }

  const state = { backend: 'github', prefix: 'shared/' };
  let resets = 0;
  let live = {};
  ctx.CreelState = {
    isActive: () => true,
    syncConfig: () => state,
    isConfigured: () => false,
    reset() { resets++; live = {}; },
    transport(cfg) { assert.equal(cfg, state); return live; },
  };
  assert.equal(ctx._syncCfg(), state);
  await assert.rejects(ctx.pushSnapshotToS3(), /not configured/);
  assert.equal(resets, 0);
  ctx.CreelState.isConfigured = () => true;
  // Stop at the first operation step, before any browser storage or network I/O.
  ctx._setProgress = () => { throw new Error('started'); };
  ctx._clearProgress = () => {};
  for (const run of [ctx.pushSnapshotToS3, ctx.pullSnapshotFromS3]) {
    const previous = ctx._syncBackend(state);
    await assert.rejects(run(), /started/);
    assert.notEqual(ctx._syncBackend(state), previous);
    assert.equal(ctx._syncBackend(state), live);
  }
  vm.runInContext('_s3OpActive = true', ctx);
  await assert.rejects(ctx.pushSnapshotToS3(), /already in progress/);
  assert.equal(resets, 2);
  console.log('sync providers ok');
}
test().catch(e => { console.error(e); process.exitCode = 1; });
