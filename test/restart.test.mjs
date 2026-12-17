// Behind a hub, Rocketwright is one process for every conversation, and the hub restarts it (its configuration
// reloaded, the hub updated). A conversation keeps its tabs across that: the next process takes them back under the
// same ids, the first time the conversation calls. Another conversation cannot take them.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { startFixture } from './fixture.mjs';
import { connect, testEnv } from './helpers.mjs';

const extPath = new URL('../extension', import.meta.url).pathname;
const SESSION = 'com.soflution.mcphub/session';
const from = (id) => ({ [SESSION]: { id, client: 'claude-ai' } });
let site, env, ctx, first, next;

const freePort = () => new Promise((resolve) => {
  const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

async function waitFor(fn, ms = 20000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 100));
  }
}

before(async () => {
  site = await startFixture();
  const userDataDir = mkdtempSync(join(tmpdir(), 'rocketwright-restart-'));
  env = testEnv({
    // This test restarts the server while the relay stays up. The general 1.5 s
    // test teardown timer can otherwise expire during process startup on a busy Mac.
    ROCKETWRIGHT_RELAY_IDLE_MS: '30000',
    ROCKETWRIGHT_MODE: 'extension', ROCKETWRIGHT_RELAY_PORT: String(await freePort()), ROCKETWRIGHT_TOKEN: 'restart-' + Math.random().toString(36).slice(2),
    ROCKETWRIGHT_RELAY: 'on', ROCKETWRIGHT_PAIRING: 'on', ROCKETWRIGHT_PAIRING_DIRS: userDataDir,
  });
  first = await connect(env);
  ctx = await chromium.launchPersistentContext(userDataDir, {
    headless: true,
    ...(process.env.ROCKETWRIGHT_CHROME ? { executablePath: process.env.ROCKETWRIGHT_CHROME } : { channel: 'chromium' }),
    args: [`--disable-extensions-except=${extPath}`, `--load-extension=${extPath}`],
  });
});

after(async () => {
  await first?.client.close().catch(() => {});
  await next?.client.close().catch(() => {});
  await ctx?.close();
  site?.server.close();
});

test('fl_open, then fl_act three times on the same tab, with Rocketwright restarted in between', async () => {
  await waitFor(async () => /chromium: Extension connected/.test(await first.call('fl_extension')));
  const opened = await first.call('fl_open', { url: site.url + '/search?restart=1', browser: 'chromium', text: 0 }, from('conv-a'));
  const tab = /Tab (t\d+)/.exec(opened)[1];
  assert.match(await first.call('fl_act', { tab, actions: [{ do: 'eval', js: 'location.search' }], snapshot: false }, from('conv-a')), /-> "\?restart=1"/);
  // The hub restarts Rocketwright.
  await first.client.close();
  next = await connect(env);
  // Another conversation names the tab: it is not taken for it.
  await assert.rejects(next.call('fl_act', { tab, actions: [{ do: 'eval', js: '1' }], snapshot: false }, from('conv-b')), new RegExp(`Tab ${tab} not found`));
  // Its conversation calls again: the tab is taken back under its id, then driven as before, call after call.
  const again = await next.call('fl_act', { tab, actions: [{ do: 'eval', js: 'location.search' }], snapshot: false }, from('conv-a'));
  assert.match(again, new RegExp(`^Rocketwright restarted since your last call: tab ${tab} was taken back as it was\\.`));
  assert.match(again, /-> "\?restart=1"/);
  assert.match(await next.call('fl_act', { tab, actions: [{ do: 'goto', url: site.url + '/search?restart=2' }], snapshot: false }, from('conv-a')), /restart=2/);
  assert.match(await next.call('fl_act', { tab, actions: [{ do: 'eval', js: 'location.search' }], snapshot: false }, from('conv-a')), /-> "\?restart=2"/);
  assert.match(await next.call('fl_tabs', {}, from('conv-a')), new RegExp(`^${tab} `, 'm'));
  // A tab opened now gets a new id: the ids of the previous process are never handed out again.
  const other = /Tab (t\d+)/.exec(await next.call('fl_open', { url: site.url + '/search?restart=3', browser: 'chromium', newTab: true, evenIfSiteOpen: true, text: 0 }, from('conv-a')))[1];
  assert.notEqual(other, tab);
  await next.call('fl_close', { tab: other }, from('conv-a'));
  await next.call('fl_close', { tab }, from('conv-a'));
  await next.client.close();
});
