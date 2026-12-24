import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { connect, testEnv } from './helpers.mjs';

async function setup(t, withWorker = false, settings = {}) {
  const root = mkdtempSync(join(tmpdir(), 'rocketwright-devtools-'));
  const serve = join(root, 'site');
  const extension = join(root, 'extension');
  t.after(() => rmSync(root, { force: true, recursive: true }));
  mkdirSync(serve);
  writeFileSync(join(serve, 'index.html'), '<!doctype html><title>Fixture</title><style>.badge{opacity:0;pointer-events:none;width:80px;--private:never-export}</style><div class="badge">never-export</div>');
  const extensions = [];
  if (withWorker) {
    mkdirSync(extension);
    extensions.push(extension);
    writeFileSync(join(extension, 'manifest.json'), JSON.stringify({
      manifest_version: 3, name: 'Probe', version: '1.0', background: { service_worker: 'worker.js' },
    }));
    writeFileSync(join(extension, 'worker.js'), 'chrome.runtime.onInstalled.addListener(() => {});');
  }
  const mcp = await connect(testEnv({ NO_UPDATE_NOTIFIER: '1', ...settings }));
  t.after(() => mcp.client.close());
  const opened = await mcp.call('fl_open', { url: 'index.html', browser: 'test', serve, extensions });
  const tab = /^Tab (\S+)/.exec(opened)[1];
  const inspect = async (action, options = {}) => JSON.parse(await mcp.call('fl_devtools', { tab, action, ...options }));
  return { ...mcp, tab, inspect, extension };
}

test('diagnostics: memory compares to a fixed baseline, reset and navigation start over', async t => {
  const { inspect, call, tab } = await setup(t);
  const first = await inspect('memory');
  await assert.rejects(call('fl_devtools', { tab, action: 'memory' },
    { 'com.soflution.mcphub/session': { id: 'foreign-test-owner' } }), /another|not found|belongs|different|other conversation/i);
  assert.equal(first.baseline, true);
  assert.ok(first.sample.usedBytes > 0);
  await call('fl_extract', { tab, js: 'document.body.append(...Array.from({length:200}, () => document.createElement("span"))); return true' });
  const next = await inspect('memory');
  assert.equal(next.baseline, false);
  assert.ok(next.delta.nodes >= 200);
  assert.equal(next.delta.nodes, next.sample.nodes - first.sample.nodes);
  assert.equal((await inspect('memory', { reset: true })).baseline, true);
  await call('fl_act', { tab, actions: [{ do: 'goto', url: 'about:blank' }], snapshot: false });
  assert.equal((await inspect('memory')).baseline, true);
});

test('diagnostics: CSS is bounded, errors release the tab and profiling is opt-in', async t => {
  const { inspect, call, tab } = await setup(t);
  await assert.rejects(inspect('styles'), /selector/);
  await assert.rejects(inspect('extensions'), /owner of a test browser/);
  await assert.rejects(inspect('styles', { selector: '.missing' }), /No element/);
  const report = await inspect('styles', { selector: '.badge' });
  assert.equal(report.computed.width, '80px');
  assert.deepEqual(report.flags, ['opacity:0', 'pointer-events:none']);
  assert.doesNotMatch(JSON.stringify(report), /never-export/);
  await assert.rejects(inspect('performance', { durationMs: 5001 }), /5000/);
  const fast = await inspect('performance', { durationMs: 150 });
  assert.ok(fast.windowMs >= 100);
  assert.ok(fast.tasksMs >= 0);
  assert.equal(fast.hotSpots, undefined);
  const cpu = await inspect('performance', { durationMs: 150, profile: true });
  assert.ok(cpu.samples > 0 && cpu.hotSpots.length <= 8);
  assert.doesNotMatch(JSON.stringify(cpu), /never-export|http:|functionName|callFrame/);
  await call('fl_close', { tab });
  await assert.rejects(inspect('memory'), /not found|no longer driven/);
});

test('diagnostics: detect a stale worker without reloading it, only on an isolated test extension', async t => {
  const { inspect, call, tab, extension } = await setup(t, true);
  const { activeWorkers } = await inspect('extensions');
  const probe = activeWorkers.find(worker => worker.name === 'Probe');
  assert.ok(probe);
  const extensionId = probe.id;
  assert.match(extensionId, /^[a-p]{32}$/);
  assert.equal((await inspect('worker', { extensionId })).version, '1.0');
  await assert.rejects(inspect('checkVersion', { extensionId: 'a'.repeat(32) }), /No active worker/);
  assert.equal((await inspect('checkVersion', { extensionId })).matches, true);
  writeFileSync(join(extension, 'worker-2.js'), 'chrome.runtime.onInstalled.addListener(() => {});');
  writeFileSync(join(extension, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name: 'Probe', version: '1.1', background: { service_worker: 'worker-2.js' },
  }));
  assert.deepEqual(await inspect('checkVersion', { extensionId }),
    { runningVersion: '1.0', diskVersion: '1.1', matches: false });
  assert.equal((await inspect('worker', { extensionId })).version, '1.0');
  const other = /^Tab (\S+)/.exec(await call('fl_open', { browser: 'test', url: 'about:blank' }))[1];
  assert.notEqual(other, tab);
  await assert.rejects(inspect('extensions'), /single driven tab/);
  const agent = /^Tab (\S+)/.exec(await call('fl_open', { url: 'about:blank' }))[1];
  for (const action of ['extensions', 'worker', 'checkVersion']) {
    await assert.rejects(inspect(action, { tab: agent, extensionId }), /owner of a test browser/);
  }
});

test('diagnostics: cancelling a CPU sample frees its tab for a new measurement', async t => {
  const { client, inspect, tab } = await setup(t);
  await inspect('memory');
  const controller = new AbortController();
  const running = client.callTool({ name: 'fl_devtools', arguments: {
    tab, action: 'performance', profile: true, durationMs: 5000,
  } }, undefined, { signal: controller.signal });
  const cancelled = assert.rejects(running, /abort|cancel/i);
  await assert.rejects(inspect('memory'), /already running/);
  controller.abort();
  await cancelled;
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      const sample = await inspect('memory');
      assert.equal(sample.baseline, false);
      break;
    } catch (error) {
      if (!/already running/.test(error.message) || Date.now() > deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
  }
});

test('diagnostics: a domain allowlist excludes profiling', async t => {
  const mcp = await connect(testEnv({ ROCKETWRIGHT_ALLOWED_DOMAINS: '127.0.0.1' }));
  t.after(() => mcp.client.close());
  const tab = /^Tab (\S+)/.exec(await mcp.call('fl_open', { url: 'about:blank' }))[1];
  await assert.rejects(mcp.call('fl_devtools', { tab, action: 'performance', profile: true }), /allowlist/);
});
