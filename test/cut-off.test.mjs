// A tab closed in the browser while an action runs in it: the answer says so, in place of the engine's "Target page,
// context or browser has been closed", and relay.log keeps a line of it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { startFixture } from './fixture.mjs';
import { connect, testEnv } from './helpers.mjs';

const extPath = new URL('../extension', import.meta.url).pathname;
let site, env, ctx, mcp;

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
  const userDataDir = mkdtempSync(join(tmpdir(), 'rocketwright-cutoff-'));
  env = testEnv({
    ROCKETWRIGHT_MODE: 'extension', ROCKETWRIGHT_RELAY_PORT: String(await freePort()), ROCKETWRIGHT_TOKEN: 'cutoff-' + Math.random().toString(36).slice(2),
    ROCKETWRIGHT_RELAY: 'on', ROCKETWRIGHT_PAIRING: 'on', ROCKETWRIGHT_PAIRING_DIRS: userDataDir,
  });
  mcp = await connect(env);
  ctx = await chromium.launchPersistentContext(userDataDir, {
    headless: true,
    ...(process.env.ROCKETWRIGHT_CHROME ? { executablePath: process.env.ROCKETWRIGHT_CHROME } : { channel: 'chromium' }),
    args: [`--disable-extensions-except=${extPath}`, `--load-extension=${extPath}`],
  });
});

after(async () => {
  await mcp?.client.close().catch(() => {});
  await ctx?.close();
  site?.server.close();
});

test('a tab closed in the browser during an action: the answer and relay.log say why', async () => {
  await waitFor(async () => /chromium: Extension connected/.test(await mcp.call('fl_extension')));
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_open', { url: site.url + '/search?cutoff=1', browser: 'chromium', text: 0 }))[1];
  const acting = mcp.expectError('fl_act', { tab, actions: [{ do: 'wait', text: 'never on this page', ms: 15000 }], snapshot: false });
  const page = await waitFor(async () => ctx.pages().find((p) => p.url().includes('cutoff=1')));
  await new Promise((r) => setTimeout(r, 500));
  await page.close();
  assert.match(await acting, new RegExp(`#0 FAILED wait: Tab ${tab} stopped being driven while the action ran: the tab was closed in the browser\\. The action may or may not have taken effect`));
  const log = readFileSync(join(env.ROCKETWRIGHT_HOME, 'relay.log'), 'utf8');
  assert.match(log, /tab \d+ closed in the browser/);
  assert.match(log, new RegExp(`tab ${tab} lost during an action of .*\\(the tab was closed in the browser\\)`));
});
