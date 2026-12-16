// A file a driven tab downloads is taken from the page: the browser never asks where to save it, even with "Ask where
// to save each file" on, and the file arrives where the download step asked, whole, with its path in the answer.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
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
  const userDataDir = mkdtempSync(join(tmpdir(), 'rocketwright-taken-'));
  // "Ask where to save each file" on, as in the profile where the save dialog showed.
  mkdirSync(join(userDataDir, 'Default'), { recursive: true });
  writeFileSync(join(userDataDir, 'Default', 'Preferences'), JSON.stringify({ download: { prompt_for_download: true } }));
  env = testEnv({
    ROCKETWRIGHT_MODE: 'extension', ROCKETWRIGHT_RELAY_PORT: String(await freePort()), ROCKETWRIGHT_TOKEN: 'taken-' + Math.random().toString(36).slice(2),
    ROCKETWRIGHT_RELAY: 'on', ROCKETWRIGHT_PAIRING: 'on', ROCKETWRIGHT_PAIRING_DIRS: userDataDir,
  });
  mcp = await connect(env);
  ctx = await chromium.launchPersistentContext(userDataDir, {
    headless: true,
    // The browser's own downloads refused: a file that arrives came from the page, not from them.
    acceptDownloads: false,
    ...(process.env.ROCKETWRIGHT_CHROME ? { executablePath: process.env.ROCKETWRIGHT_CHROME } : { channel: 'chromium' }),
    args: [`--disable-extensions-except=${extPath}`, `--load-extension=${extPath}`],
  });
});

after(async () => {
  await mcp?.client.close().catch(() => {});
  await ctx?.close();
  site?.server.close();
});

test('a file downloaded with "ask where to save" on arrives where asked, without the save dialog', async () => {
  await waitFor(async () => /chromium: Extension connected/.test(await mcp.call('fl_extension')));
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_open', { url: `${site.url}/dl?to=/file`, browser: 'chromium', text: 0 }))[1];
  const dir = mkdtempSync(join(tmpdir(), 'rocketwright-taken-dir-'));
  const out = await mcp.call('fl_act', { tab, snapshot: false, actions: [{ do: 'download', selector: '#get', dir, filename: 'facture.bin' }] });
  assert.match(out, new RegExp(`#0 downloaded -> ${join(dir, 'facture.bin').replace(/[.]/g, '\\.')} \\(12 B, application/octet-stream\\)`));
  assert.deepEqual(readdirSync(dir), ['facture.bin']);
  assert.equal(readFileSync(join(dir, 'facture.bin'), 'utf8'), 'FILE-CONTENT');
  // The browser started no download of its own: nothing for it to ask about.
  assert.doesNotMatch(await mcp.call('fl_downloads', { browser: 'chromium', limit: 20 }), /report\.bin|facture\.bin/);
  // The page stays where it was: its navigation ended as a download's does.
  assert.match(await mcp.call('fl_extract', { tab, js: 'return location.pathname' }), /"\/dl"/);
  // A big binary file comes whole, in several pieces, under the name the site gives (filename*=UTF-8'').
  await mcp.call('fl_act', { tab, snapshot: false, actions: [{ do: 'goto', url: `${site.url}/dl?to=/bigfile` }] });
  const big = await mcp.call('fl_act', { tab, snapshot: false, actions: [{ do: 'download', selector: '#get', dir }] });
  assert.match(big, /#0 downloaded -> .+\/facture décembre\.pdf \(3(\.0)? MB, application\/pdf\)/);
  const bytes = readFileSync(join(dir, 'facture décembre.pdf'));
  assert.equal(bytes.length, 3 * 1024 * 1024);
  assert.ok(bytes.every((b, i) => b === (i * 7) % 256), 'the file arrived altered');
  await mcp.call('fl_act', { tab, snapshot: false, actions: [{ do: 'goto', url: `${site.url}/dl?to=/file` }] });
  // A plain click that downloads: the file is in Rocketwright's downloads folder, and the answer says where.
  const clicked = await mcp.call('fl_act', { tab, snapshot: false, actions: [{ do: 'click', selector: '#get' }] });
  assert.match(clicked, new RegExp(`downloaded by the page \\(no download step\\): ${join(env.ROCKETWRIGHT_DOWNLOADS, 'report.bin').replace(/[.]/g, '\\.')} \\(12 B`));
  assert.equal(readFileSync(join(env.ROCKETWRIGHT_DOWNLOADS, 'report.bin'), 'utf8'), 'FILE-CONTENT');
});

test('downloadAll: the rows of a list that match, each file where asked, listed in the answer', async () => {
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_open', { url: `${site.url}/invoices`, browser: 'chromium', newTab: true, evenIfSiteOpen: true, text: 0 }))[1];
  const dir = mkdtempSync(join(tmpdir(), 'rocketwright-all-'));
  const out = await mcp.call('fl_act', { tab, snapshot: false, actions: [{ do: 'downloadAll', rows: 'table tbody tr', match: '/2025', dir }] });
  assert.match(out, /#0 downloadAll: 2 file\(s\) from 2 row\(s\) matching \/\/2025\/i, of 4 row\(s\)/);
  assert.match(out, /FA-0201\.pdf \(\d+ B, application\/pdf\)  <- row 2: FA-0201/);
  assert.deepEqual(readdirSync(dir).sort(), ['FA-0201.pdf', 'FA-0202.pdf']);
  assert.equal(readFileSync(join(dir, 'FA-0202.pdf'), 'utf8'), '%PDF FA-0202');
  // At most max files.
  const capped = await mcp.call('fl_act', { tab, snapshot: false, actions: [{ do: 'downloadAll', rows: 'table tbody tr', max: 1, dir }] });
  assert.match(capped, /1 file\(s\) from 1 row\(s\) matching, of 4 row\(s\); stopped at max 1/);
  // A key of another action is refused, nothing is run.
  assert.match(await mcp.expectError('fl_act', { tab, snapshot: false, actions: [{ do: 'click', selector: 'a', match: '2025' }] }), /rows, match and max go with downloadAll only/);
});
