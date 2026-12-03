// Under the McpHub sandbox, Rocketwright may read a browser's Local State but not its profile folders: the
// profiles are still found, and "chrome-<name>" never picks the agent's Chrome for Testing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { join } from 'node:path';

const profilesModule = new URL('../dist/profiles.js', import.meta.url).pathname;

function fakeHome() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'rocketwright-sandbox-')));
  const support = join(home, 'Library/Application Support');
  const browser = (dir, profile, name) => {
    mkdirSync(join(support, dir, profile), { recursive: true });
    writeFileSync(join(support, dir, 'Local State'), JSON.stringify({ profile: { info_cache: { [profile]: { name } } } }));
  };
  browser('Google/Chrome', 'Profile 3', 'Soflution');
  browser('Google/Chrome for Testing', 'Profile 1', 'Soflution');
  mkdirSync(join(home, 'instances'));
  return { home, chrome: join(support, 'Google/Chrome') };
}

/** Profiles matching each name, as a process confined like the McpHub shield sees them. */
function matchesUnderSandbox(names) {
  const { home, chrome } = fakeHome();
  const rules = [
    '(version 1)',
    '(allow default)',
    `(deny file-read* (subpath "${chrome}"))`,
    `(allow file-read* (literal "${join(chrome, 'Local State')}"))`,
  ].join('\n');
  const script = `const { matchProfiles } = await import(${JSON.stringify(profilesModule)});
    console.log(JSON.stringify(${JSON.stringify(names)}.map((n) => matchProfiles(n).map((p) => ({ app: p.app, dir: p.dir })))));`;
  const out = execFileSync('/usr/bin/sandbox-exec', ['-p', rules, process.execPath, '--input-type=module', '-e', script], {
    env: { ...process.env, HOME: home, ROCKETWRIGHT_INSTANCES_DIR: join(home, 'instances'), ROCKETWRIGHT_PAIRING_DIRS: '' },
    encoding: 'utf8',
  });
  return JSON.parse(out);
}

test('a sandboxed Rocketwright finds the real Chrome profile, never Chrome for Testing', { skip: platform() !== 'darwin' }, () => {
  const [chrome, testing] = matchesUnderSandbox(['chrome-soflution', 'chrome-testing-soflution']);
  assert.deepEqual(chrome, [{ app: 'Google Chrome', dir: 'Profile 3' }]);
  assert.deepEqual(testing, [{ app: 'Google Chrome for Testing', dir: 'Profile 1' }]);
});
