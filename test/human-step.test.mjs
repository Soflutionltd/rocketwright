// Steps only a person can take (a CAPTCHA, a bank's 3-D Secure check), told apart from the widgets that ask nothing,
// and the browser profile whose app is brought to the front when a page is shown to the user.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { stepOfFrameUrl, profileOf, activateProcess, browserProcess } = await import('../dist/human-step.js');

test('CAPTCHA and bank check frames are recognised, invisible widgets and ordinary frames are not', () => {
  const kind = (u) => stepOfFrameUrl(u)?.kind ?? null;
  assert.equal(kind('https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=checkbox&id=1'), 'captcha');
  assert.equal(kind('https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=checkbox&size=invisible'), null);
  assert.equal(kind('https://www.google.com/recaptcha/api2/anchor?ar=1&k=key&size=normal'), 'captcha');
  assert.equal(kind('https://www.google.com/recaptcha/api2/bframe?hl=fr&k=key'), 'captcha');
  assert.equal(kind('https://www.google.com/recaptcha/api2/anchor?ar=1&k=key&size=invisible'), null);
  assert.equal(kind('https://www.recaptcha.net/recaptcha/enterprise/anchor?k=key'), 'captcha');
  assert.equal(kind('https://www.google.com/maps/embed?pb=1'), null);
  assert.equal(kind('https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv0/0/abc'), 'captcha');
  assert.equal(kind('https://client-api.arkoselabs.com/fc/gt2/public_key/ABC'), 'captcha');
  assert.equal(kind('https://hooks.stripe.com/3d_secure_2/hosted?merchant=acct_1'), '3ds');
  assert.equal(kind('https://acs.bank.example/threeDSecure/challenge'), '3ds');
  assert.equal(kind('https://js.stripe.com/v3/three-ds-2-challenge-abc.html'), '3ds');
  assert.equal(kind('https://js.stripe.com/v3/elements-inner-card-abc.html'), null);
  assert.equal(kind('https://www.youtube.com/embed/3dsmax-tutorial'), null);
  assert.equal(kind('https://www.3ds.com/products'), null);
  assert.equal(kind('https://www.nintendo.com/3ds/games'), null);
  assert.equal(kind('https://shop.example.com/3d-secure/ok'), null);
  assert.equal(kind('https://acs1.bank.example/pareq'), '3ds');
  assert.equal(kind('https://pay.bank.example/3ds/challenge'), '3ds');
  assert.equal(kind('https://pay.bank.example/3ds2/creq'), '3ds');
  assert.equal(kind('about:blank'), null);
  assert.equal(kind('chrome-extension://abc/menu.html'), null);
});

test('the browser profile of a connected browser is found by its profile name within its brand, else by its key', () => {
  const profiles = [
    { brand: 'brave', dataDir: '/a', app: 'Brave Browser', dir: 'Default', name: 'Antoine' },
    { brand: 'brave', dataDir: '/b', app: 'Brave Browser', dir: 'Default', name: 'Soflution', separate: true },
    { brand: 'chrome', dataDir: '/c', app: 'Google Chrome', dir: 'Profile 1', name: 'Soflution' },
  ];
  assert.equal(profileOf('brave-soflution', 'Soflution', profiles)?.dataDir, '/b');
  assert.equal(profileOf('chrome-work', 'Soflution', profiles)?.dataDir, '/c');
  assert.equal(profileOf('brave-antoine', '', profiles)?.dataDir, '/a');
  assert.equal(profileOf('brave-2', '', profiles), null);
  assert.equal(profileOf('edge', 'Soflution', profiles), null);
});

test('no process, no activation', async () => {
  assert.match(await activateProcess(0), /no process|macOS only/);
});

const onMac = process.platform === 'darwin' ? {} : { skip: 'macOS only' };

test('the macOS helper does its three commands and nothing else', onMac, async () => {
  const { macosApps } = await import('../dist/macos-apps.js');
  // A process that cannot exist: answered, nothing brought forward.
  assert.equal(await macosApps('activate', '2147483646'), 'gone');
  assert.match(await activateProcess(2147483646), /process 2147483646 is gone/);
  await assert.rejects(macosApps('activate', 'abc'), /process id/);
  // Only Chrome for Testing may be quit.
  await assert.rejects(macosApps('quit', 'com.apple.finder'), /limited to: com\.google\.chrome\.for\.testing/);
  await assert.rejects(macosApps(/** @type {any} */ ('osascript'), 'x'), /unknown command/);
  // An instance is found by the data folder it was started with: Finder runs with the default one.
  const { execFileSync } = await import('node:child_process');
  const finder = execFileSync('pgrep', ['-x', 'Finder'], { encoding: 'utf8' }).trim().split('\n')[0];
  assert.equal(await macosApps('instance', ['Finder', '-']), finder);
  assert.equal(await macosApps('instance', ['Finder', '/no/such/folder']), 'none');
  assert.equal(await macosApps('instance', ['No Such App', '-']), 'none');
  await assert.rejects(macosApps('instance', ['', '-']), /app name/);
});

test('a browser key that names no browser here says so', async () => {
  const found = await browserProcess('nobrand-nobody', '');
  assert.ok('why' in found);
  assert.match(found.why, /not found among this computer's browser profiles/);
});

test('a completed visible checkbox no longer blocks the rest of the form, but an active check still does', async () => {
  const { humanStepIn } = await import('../dist/engine.js');
  const main = { url: () => 'https://form.example/', isDetached: () => false, evaluate: async () => null };
  const makeFrame = (url, checked) => ({
    ...main, url: () => url, frameElement: async () => ({
      isVisible: async () => true, boundingBox: async () => ({ x: 10, y: 10, width: 300, height: 75 }),
      dispose: async () => {},
    }),
    locator: selector => {
      assert.match(selector, /#recaptcha-anchor.*aria-checked="true"/);
      return { isVisible: checked };
    },
  });
  const page = (...children) => ({ url: main.url, mainFrame: () => main, frames: () => [main, ...children] });
  const anchor = 'https://www.recaptcha.net/recaptcha/api2/anchor?hl=fr';
  const checked = makeFrame(anchor, async () => true);
  const pending = makeFrame(anchor, async () => false);
  assert.equal(await humanStepIn(page(checked)), null);
  assert.equal((await humanStepIn(page(pending))).kind, 'captcha');
  assert.equal((await humanStepIn(page(checked, pending))).kind, 'captcha');
  assert.equal((await humanStepIn(page(checked), new Set([checked]))).kind, 'captcha');
  assert.equal((await humanStepIn(page(makeFrame(anchor, async () => { throw new Error('unreadable'); })))).kind, 'captcha');
  let reads = 0;
  assert.equal((await humanStepIn(page(makeFrame(anchor, async () => ++reads === 1)))).kind, 'captcha');
  const challenge = makeFrame('https://www.recaptcha.net/recaptcha/api2/bframe', async () => false);
  const originalElement = challenge.frameElement;
  let checks = 0;
  challenge.frameElement = async () => ({ ...await originalElement(), isVisible: async () => ++checks > 1 });
  assert.equal((await humanStepIn(page(checked, challenge))).kind, 'captcha');
  const replaced = page(checked);
  let observations = 0;
  replaced.frames = () => ++observations <= 2 ? [main, checked] : [main];
  await assert.rejects(humanStepIn(replaced), /verification changed/);
  for (const [url, expected] of [
    ['https://www.google.com/recaptcha/api2/bframe', 'captcha'],
    ['https://other.google.com/recaptcha/api2/anchor', 'captcha'],
    ['https://www.hcaptcha.com/captcha', 'captcha'],
    ['https://acs.bank.example/threeDSecure/challenge', '3ds'],
  ]) {
    const active = makeFrame(url, async () => { throw new Error('not a checkbox'); });
    assert.equal((await humanStepIn(page(checked, active))).kind, expected);
  }
});
