// A browser profile written in ~/.rocketwright/profiles.json, for browsers whose files macOS keeps from Rocketwright:
// fl_open asks the hub to open it, and the extension that shows up then (a new connection, or a new window of a
// connected browser) gets that profile's name, kept for its next connections.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { chromium } from 'playwright-core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { cli, testEnv } from './helpers.mjs';
import { startFixture } from './fixture.mjs';

const LAUNCH = 'com.soflution.mcphub/launch';
const extPath = new URL('../extension', import.meta.url).pathname;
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

test('profiles.json: what each entry needs, and an entry wins over what the browser lists', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rocketwright-'));
  process.env.ROCKETWRIGHT_HOME = home;
  process.env.ROCKETWRIGHT_PAIRING_DIRS = mkdtempSync(join(tmpdir(), 'rocketwright-none-'));
  const { configuredProfiles, profileSettingProblems, matchProfiles, profilesFile } = await import('../dist/profiles.js');
  assert.equal(profilesFile(), join(home, 'profiles.json'));
  assert.deepEqual(configuredProfiles(), [], 'no file, nothing configured');
  writeFileSync(join(home, 'profiles.json'), JSON.stringify({
    'chrome-soflution': { app: 'Google Chrome', dir: 'Profile 5', name: 'Soflution' },
    'chrome-work': { app: 'Google Chrome', dir: '' },
    'brave-x': { app: 'Google Chrome', dir: 'Default' },
    'chrome-up': { app: 'Google Chrome', dir: '../Default' },
  }));
  const [only] = configuredProfiles();
  assert.deepEqual({ ...only, dataDir: undefined }, { brand: 'chrome', dataDir: undefined, app: 'Google Chrome', dir: 'Profile 5', name: 'Soflution', configured: true });
  assert.match(only.dataDir, /Library\/Application Support\/Google\/Chrome$/);
  const problems = Object.fromEntries(profileSettingProblems().map((p) => [p.key, p.problem]));
  assert.match(problems['chrome-work'], /has no profile folder: fill in "dir" in .*profiles\.json with the last part of "Profile Path" shown at chrome:\/\/version/);
  assert.match(problems['brave-x'], /the key its brand, a dash and a name/);
  assert.match(problems['chrome-up'], /has no profile folder/);
  assert.deepEqual(matchProfiles('chrome-soflution').map((p) => p.dir), ['Profile 5']);
  assert.deepEqual(matchProfiles('Soflution').map((p) => p.dir), ['Profile 5']);
  writeFileSync(join(home, 'profiles.json'), '{ not json');
  assert.deepEqual(configuredProfiles(), []);
  assert.match(profileSettingProblems()[0].problem, /is not valid JSON/);
});

test('fl_open opens a profile of profiles.json through the hub and names the browser that connects, or the one that gets a new window', async () => {
  const site = await startFixture();
  const dirs = [mkdtempSync(join(tmpdir(), 'rocketwright-conf-a-')), mkdtempSync(join(tmpdir(), 'rocketwright-conf-b-'))];
  const env = testEnv({
    ROCKETWRIGHT_MODE: 'extension', ROCKETWRIGHT_RELAY_PORT: String(await freePort()), ROCKETWRIGHT_TOKEN: 'conf-' + Math.random().toString(36).slice(2),
    ROCKETWRIGHT_RELAY: 'on', ROCKETWRIGHT_PAIRING: 'on', ROCKETWRIGHT_PAIRING_DIRS: dirs.join(','),
  });
  // Folders Rocketwright cannot look into, like a real browser's under macOS: the relay never finds the profile by itself.
  const hidden = mkdtempSync(join(tmpdir(), 'rocketwright-hidden-'));
  writeFileSync(join(env.ROCKETWRIGHT_HOME, 'profiles.json'), JSON.stringify({
    'chromium-work': { app: 'Chromium', dir: 'Default', name: 'Work', dataDir: join(hidden, 'a') },
    'chromium-home': { app: 'Chromium', dir: 'Default', name: 'Home', dataDir: join(hidden, 'b') },
    'chromium-later': { app: 'Chromium', dir: '' },
  }));
  const open = (dir) => chromium.launchPersistentContext(dir, {
    headless: true,
    ...(process.env.ROCKETWRIGHT_CHROME ? { executablePath: process.env.ROCKETWRIGHT_CHROME } : { channel: 'chromium' }),
    args: [`--disable-extensions-except=${extPath}`, `--load-extension=${extPath}`],
  });
  const contexts = [];
  // The hub opens the browser it is asked for: here, the test's own Chromium on the folder of that profile.
  const launched = [];
  const client = new Client({ name: 'SomeHub', version: '1' }, { capabilities: { experimental: { [LAUNCH]: { apps: [{ id: 'chromium', app: 'Chromium' }] } } } });
  client.setRequestHandler(z.object({ method: z.literal(LAUNCH), params: z.looseObject({ app: z.string(), args: z.array(z.string()) }) }), async (request) => {
    launched.push(request.params.args);
    if (launched.length === 1) contexts.push(await open(dirs[0]));
    else {
      // Already open: a launch only opens a new window there.
      const sw = contexts[1].serviceWorkers()[0];
      await sw.evaluate(() => chrome.windows.create({ url: 'about:blank' }));
    }
    return { launched: true };
  });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli], env, stderr: 'inherit' }));
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content.map((c) => c.text ?? '[image]').join('\n');
    if (r.isError) throw new Error(`${name}: ${text}`);
    return text;
  };
  const names = () => JSON.parse(readFileSync(join(env.ROCKETWRIGHT_HOME, 'browsers.json'), 'utf8'));
  try {
    // Not filled in: said at once, with what to write and where.
    await assert.rejects(call('fl_open', { browser: 'chromium-later', url: site.url + '/search' }), /cannot be opened yet: "chromium-later" has no profile folder: fill in "dir"/);

    // Closed: the hub opens it, the extension connects unnamed, and gets the profile's name.
    const first = await call('fl_open', { browser: 'chromium-work', url: site.url + '/search' });
    assert.match(first, /chromium-work/);
    assert.equal(launched.length, 1);
    assert.ok(launched[0].includes('--profile-directory=Default') && launched[0].some((a) => a.startsWith('--load-extension=')), launched[0].join(' '));
    assert.ok(Object.values(names()).some((n) => n.key === 'chromium-work' && n.profile === 'Work'), JSON.stringify(names()));

    // Already open but unnamed (connected as "chromium-…"): the launch shows as a new window there, and names it.
    contexts.push(await open(dirs[1]));
    await waitFor(async () => (await call('fl_extension', {})).match(/^chromium(-\d+)?: Extension connected/m));
    const second = await call('fl_open', { browser: 'chromium-home', url: site.url + '/search' });
    assert.match(second, /chromium-home/);
    assert.equal(launched.length, 2);
    assert.ok(Object.values(names()).some((n) => n.key === 'chromium-home' && n.profile === 'Home'), JSON.stringify(names()));
    // Named once: found by that name, nothing opened again.
    await call('fl_open', { browser: 'chromium-home', url: site.url + '/search' });
    assert.equal(launched.length, 2);
  } finally {
    await client.close();
    for (const c of contexts) await c.close();
    site.server.close();
  }
});
