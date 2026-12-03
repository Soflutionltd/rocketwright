// A browser that loads the extension from a folder keeps the worker script it registered first: an updated folder
// would run old code for ever, even after the browser restarts. The worker file is named after the version, so the
// browser has no old copy of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const source = new URL('../extension', import.meta.url).pathname;
const read = (file) => readFileSync(join(source, file), 'utf8');
const workerOf = (version) => `service-worker-${version}.js`;

test('the worker file is named after the version, and is the only one', () => {
  const manifest = JSON.parse(read('manifest.json'));
  assert.equal(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version, manifest.version);
  // The server reports its own number (fl_extension, the relay handshake): it must be the same one.
  assert.match(readFileSync(new URL('../src/version.ts', import.meta.url), 'utf8'), new RegExp(`^export const VERSION = '${manifest.version.replaceAll('.', '\\.')}';$`, 'm'));
  // A version bump renames the file: forgetting it would leave browsers on the code of the previous version.
  assert.equal(manifest.background.service_worker, workerOf(manifest.version));
  assert.deepEqual(readdirSync(source).filter((f) => /^service-worker.*\.js$/.test(f)), [workerOf(manifest.version)]);
  assert.match(read(workerOf(manifest.version)), /^importScripts\('background\.js'\);$/m);
});

test('a browser restarted on an updated folder runs the new code at once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rocketwright-reload-'));
  const ext = join(dir, 'extension');
  const profile = join(dir, 'profile');
  cpSync(source, ext, { recursive: true });
  let worker = JSON.parse(read('manifest.json')).background.service_worker;
  // The folder as a release leaves it: its code marked, so the test can tell which copy runs.
  const release = (version, mark) => {
    renameSync(join(ext, worker), join(ext, workerOf(version)));
    worker = workerOf(version);
    const manifest = JSON.parse(read('manifest.json'));
    writeFileSync(join(ext, 'manifest.json'), JSON.stringify({ ...manifest, version, background: { ...manifest.background, service_worker: worker } }, null, 2));
    writeFileSync(join(ext, 'background.js'), `self.__MARK = '${mark}';\n` + read('background.js'));
  };
  // What the extension runs once this browser has started: the mark of its code, and the version of its manifest.
  const started = async () => {
    const ctx = await chromium.launchPersistentContext(profile, {
      headless: true,
      ...(process.env.ROCKETWRIGHT_CHROME ? { executablePath: process.env.ROCKETWRIGHT_CHROME } : { channel: 'chromium' }),
      args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
    });
    try {
      const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 15000 });
      return await sw.evaluate(() => ({ mark: self.__MARK, version: chrome.runtime.getManifest().version }));
    } finally {
      await ctx.close();
    }
  };

  release('9.0.0', 'first');
  assert.deepEqual(await started(), { mark: 'first', version: '9.0.0' });
  // Rocketwright is updated while the browser is closed: the browser starts on the code of the new version.
  release('9.1.0', 'second');
  assert.deepEqual(await started(), { mark: 'second', version: '9.1.0' });
  // With a worker file of the same name, Brave 158 and the Chromium of these tests read the new manifest and keep the old code.
});
