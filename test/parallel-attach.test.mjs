import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { connect, testEnv } from './helpers.mjs';
import { startFixture } from './fixture.mjs';

test('attach: a one-call task keeps the dedicated session while public reads run in empty contexts', async (t) => {
  const site = await startFixture();
  t.after(() => site.server.close());
  const socket = createServer();
  await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  const env = testEnv({
    ROCKETWRIGHT_MODE: 'attach', ROCKETWRIGHT_PORT: String(port),
    ROCKETWRIGHT_CDP_URL: `http://127.0.0.1:${port}`, NO_UPDATE_NOTIFIER: '1',
  });
  const dir = join(env.ROCKETWRIGHT_HOME, 'dedicated');
  const ctx = await chromium.launchPersistentContext(dir, {
    headless: true, executablePath: env.ROCKETWRIGHT_CHROME, args: [`--remote-debugging-port=${port}`],
  });
  t.after(() => ctx.close());
  await ctx.addCookies([{ url: site.url, name: 'session', value: 'dedicated' }]);
  const mcp = await connect({ ...env, ROCKETWRIGHT_DEDICATED_PROFILE: dir });
  t.after(() => mcp.client.close());
  const started = new Promise((resolve) => site.server.once('request', resolve));
  const reads = mcp.call('fl_parallel', { urls: [site.url + '/details'], wait: { text: 'Confirm 24h' } });
  await Promise.race([reads, started]);
  const result = await mcp.call('fl_open', { url: site.url, close: true, snapshot: false, extract: 'document.cookie' });
  assert.match(result, /session=dedicated/);
  assert.match(JSON.parse(await reads)[0].text, /Confirm 24h/);
  assert.equal(await mcp.call('fl_tabs'), 'No tabs.');
});
