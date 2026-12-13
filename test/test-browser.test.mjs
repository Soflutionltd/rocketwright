import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startTestSession } from '../dist/testing.js';
import { connect, testEnv } from './helpers.mjs';

/** An extension whose content script keeps a value in its own space, and a folder with a page for it. */
function probe() {
  const root = mkdtempSync(join(tmpdir(), 'rocketwright-probe-'));
  const extension = join(root, 'extension');
  const pages = join(root, 'pages');
  mkdirSync(extension);
  mkdirSync(pages);
  writeFileSync(join(extension, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name: 'Probe', version: '1.0',
    content_scripts: [{ matches: ['<all_urls>'], js: ['content.js'], run_at: 'document_idle' }],
  }));
  writeFileSync(join(extension, 'content.js'), 'globalThis.__probeFields = [...document.querySelectorAll("input")].map((i) => i.name);');
  writeFileSync(join(pages, 'form.html'), '<!doctype html><title>Form</title><input name="email"><input name="code">');
  return { extension, pages };
}

test('testing: a test session loads the extension, serves the pages and reads the extension\'s own space', async (t) => {
  const { extension, pages } = probe();
  const session = await startTestSession({ extensions: [extension], serve: pages });
  t.after(() => session.close());
  assert.match(session.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  const page = await session.open('form.html');
  assert.equal(await page.evaluate('document.title'), 'Form');
  assert.deepEqual(await page.inExtension('Probe', 'globalThis.__probeFields'), ['email', 'code']);
  // The page itself never sees what the extension keeps.
  assert.equal(await page.evaluate('typeof globalThis.__probeFields'), 'undefined');
  await assert.rejects(page.inExtension('Missing', '1', 300), /No content script of "Missing"[^]*Probe/);
});

test('testing: the served folder answers nothing outside of it', async (t) => {
  const { pages } = probe();
  const session = await startTestSession({ serve: pages });
  t.after(() => session.close());
  const outside = await fetch(`${session.origin}/..%2fextension/manifest.json`);
  assert.notEqual(outside.status, 200);
  assert.equal((await fetch(`${session.origin}/missing.html`)).status, 404);
});

test('fl_open browser "test" loads an extension and fl_extract world reads its space, never elsewhere', async (t) => {
  const { extension, pages } = probe();
  const mcp = await connect(testEnv());
  t.after(() => mcp.client.close());
  const opened = await mcp.call('fl_open', { url: 'form.html', browser: 'test', extensions: [extension], serve: pages });
  const tab = /^Tab (\S+)/.exec(opened)[1];
  assert.match(opened, /\[test\]/);
  assert.equal(await mcp.call('fl_extract', { tab, js: 'globalThis.__probeFields', world: 'Probe' }), '["email","code"]');
  await assert.rejects(mcp.call('fl_open', { url: 'form.html', serve: pages }), /test browser only/);
  const agent = /^Tab (\S+)/.exec(await mcp.call('fl_open', { url: 'about:blank' }))[1];
  await assert.rejects(mcp.call('fl_extract', { tab: agent, js: '1', world: 'Probe' }), /only the test browser/);
});
