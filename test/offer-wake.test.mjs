// A click on "Give this tab to my agent" wakes the conversation the user wrote to last: each conversation waits with
// `rocketwright wait-offer` (a Claude Code hook on Stop, asyncRewake), the relay wakes only the one whose user message
// is the most recent (exit 2 with what to do), and a newer wait of the same conversation ends the older one quietly.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { startFixture } from './fixture.mjs';
import { cli, connect, testEnv } from './helpers.mjs';

const extPath = new URL('../extension', import.meta.url).pathname;
let site, mcp, ctx, sw, env;
const waiters = [];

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

/** A conversation waiting for a tab, as the hook starts it: hook JSON on stdin, or --key and --label. */
function wait(args, stdin = '') {
  const child = spawn(process.execPath, [cli, 'wait-offer', ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const w = { child, stderr: '', exit: null };
  child.stderr.on('data', (d) => { w.stderr += d; });
  w.done = new Promise((resolve) => child.on('exit', (code) => { w.exit = code; resolve(code); }));
  child.stdin.end(stdin);
  waiters.push(w);
  return w;
}

const target = () => sw.evaluate(async () => (await chrome.storage.session.get('offerTarget')).offerTarget || '');

before(async () => {
  site = await startFixture();
  const userDataDir = mkdtempSync(join(tmpdir(), 'rocketwright-offer-'));
  env = testEnv({
    ROCKETWRIGHT_MODE: 'extension', ROCKETWRIGHT_RELAY_PORT: String(await freePort()), ROCKETWRIGHT_TOKEN: 'offer-' + Math.random().toString(36).slice(2),
    ROCKETWRIGHT_RELAY: 'on', ROCKETWRIGHT_PAIRING: 'on', ROCKETWRIGHT_PAIRING_DIRS: userDataDir,
  });
  mcp = await connect(env);
  ctx = await chromium.launchPersistentContext(userDataDir, {
    headless: true,
    ...(process.env.ROCKETWRIGHT_CHROME ? { executablePath: process.env.ROCKETWRIGHT_CHROME } : { channel: 'chromium' }),
    args: [`--disable-extensions-except=${extPath}`, `--load-extension=${extPath}`],
  });
  await waitFor(async () => /chromium: Extension connected/.test(await mcp.call('fl_extension')));
  sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
});

after(async () => {
  for (const w of waiters) if (w.exit === null) w.child.kill();
  await ctx?.close();
  await mcp?.client.close();
  site?.server.close();
});

test('a tab given from the popup wakes only the conversation the user wrote to last, which takes it with fl_adopt offered', async () => {
  // The hook's own input: the conversation's id, its folder and its transcript, whose last user message names it.
  const transcript = join(mkdtempSync(join(tmpdir(), 'rocketwright-transcript-')), 's.jsonl');
  writeFileSync(transcript, [
    { type: 'user', timestamp: new Date(Date.now() - 60_000).toISOString(), origin: { kind: 'human' }, message: { role: 'user', content: 'Fix the invoice export please' } },
    // Not the person: another session's message, the summary of a compacted conversation, a tool result.
    { type: 'user', timestamp: new Date().toISOString(), isCompactSummary: true, message: { role: 'user', content: 'This session is being continued from a previous conversation' } },
    { type: 'user', timestamp: new Date().toISOString(), origin: { kind: 'session' }, message: { role: 'user', content: 'Report from a side session' } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } },
  ].map((l) => JSON.stringify(l)).join('\n'));
  const a = wait([], JSON.stringify({ session_id: 'conv-a', cwd: '/projects/billing', transcript_path: transcript }));
  assert.equal(await waitFor(async () => (await target()) === 'billing: “Fix the invoice export please”'), true);
  const b = wait(['--key', 'conv-b', '--label', 'Conversation B', '--since', String(Date.now())]);
  assert.equal(await waitFor(async () => (await target()) === 'Conversation B'), true);
  // A conversation whose agent finished a turn last, but that the user wrote to earlier, does not take it over.
  const z = wait(['--key', 'conv-z', '--label', 'Working on its own', '--since', String(Date.now() - 10 * 60_000)]);
  // Nor does one where no message of the user could be found: it comes last.
  const u = wait(['--key', 'conv-u', '--label', 'No message found']);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(await target(), 'Conversation B');

  const page = await ctx.newPage();
  await page.goto(site.url + '/search?given=1');
  const id = await sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, site.url + '/search?given=1');
  const given = await sw.evaluate((i) => offerTab(i, false), id);
  assert.equal(given.wokeUp, 'Conversation B');
  assert.equal(await b.done, 2);
  assert.match(b.stderr, new RegExp(`gave you a browser tab .*: chromium #${id} \\(${new URL(site.url).hostname}\\)\\. Take it now with the Rocketwright tool fl_adopt \\{offered:true\\}`));
  // The others still wait; the user wrote to A after Z, so A is now where a tab would go.
  assert.equal(a.exit, null);
  assert.equal(z.exit, null);
  assert.equal(u.exit, null);
  assert.equal(await waitFor(async () => (await target()).startsWith('billing')), true);
  const snap = await mcp.call('fl_adopt', { offered: true, text: 0 });
  assert.match(snap, /URL: .*\/search\?given=1/);
  await mcp.call('fl_release', { tab: /Tab (t\d+)/.exec(snap)[1] });

  // The same conversation waiting again (its next turn ended): the older wait ends without waking it.
  const a2 = wait(['--key', 'conv-a', '--label', 'Conversation A again', '--since', String(Date.now())]);
  assert.equal(await a.done, 0);
  assert.equal(a.stderr, '');
  assert.equal(await waitFor(async () => (await target()) === 'Conversation A again'), true);
  // Gone (the hook timed out, or the session closed): no conversation is shown any more.
  a2.child.kill();
  assert.equal(await waitFor(async () => (await target()) === 'Working on its own'), true);
  z.child.kill();
  assert.equal(await waitFor(async () => (await target()) === 'No message found'), true);
  u.child.kill();
  assert.equal(await waitFor(async () => (await target()) === ''), true);
  // With nobody waiting, a tab given is only offered: an agent takes it when the user asks.
  assert.equal((await sw.evaluate((i) => offerTab(i, false), id)).wokeUp, '');
  await sw.evaluate(() => withdrawOffer());
  await page.close();
});

test('without the conversation\'s id, wait-offer refuses to start', async () => {
  const none = spawn(process.execPath, [cli, 'wait-offer'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '';
  none.stderr.on('data', (d) => { err += d; });
  none.stdin.end('{}');
  assert.equal(await new Promise((r) => none.on('exit', r)), 1);
  assert.match(err, /Usage: rocketwright wait-offer/);
});
