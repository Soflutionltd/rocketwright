// Fixed rules of password filling, whatever the settings: HTTPS or this computer only, one site per login, no bank items.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkLocalNames, fillProblem, keysOf, siteOf } from '../dist/login.js';
import { assertLoginItem, savedHostOf } from '../dist/passwords.js';
import { dedicatedSensitiveRefusal, sensitiveSite } from '../dist/fill-policy.js';
import { isMoneySite } from '../dist/money-sites.js';

test('secrets are sent over HTTPS only, or to this computer', () => {
  assert.equal(fillProblem('https://github.com/sessions/sudo'), null);
  assert.equal(fillProblem('http://127.0.0.1:8080/login'), null);
  assert.equal(fillProblem('http://localhost/login'), null);
  assert.match(fillProblem('http://github.com/login'), /plain HTTP/);
  assert.match(fillProblem('chrome-extension://abc/options.html'), /never filled/);
  assert.match(fillProblem('not a url'), /not a web page/);
});

test('development addresses of this computer are filled over plain HTTP, a *.test name only when it points here', async () => {
  assert.equal(fillProblem('http://admin.localhost:5173/login'), null);
  assert.equal(fillProblem('http://[::1]:3000/login'), null);
  assert.match(fillProblem('http://shop.test/login'), /does not point to this computer only/);
  await checkLocalNames(['http://shop.test/login'], async () => ['127.0.0.1']);
  assert.equal(fillProblem('http://shop.test/login'), null);
  // A name moved to another machine: plain HTTP would cross the network again.
  await checkLocalNames(['http://shop.test/login'], async () => ['127.0.0.1', '192.168.1.20']);
  assert.match(fillProblem('http://shop.test/login'), /does not point to this computer only/);
  await checkLocalNames(['http://gone.test/login'], async () => { throw new Error('ENOTFOUND'); });
  assert.match(fillProblem('http://gone.test/login'), /does not point to this computer only/);
  // Over HTTPS the name may point anywhere: the connection is encrypted.
  assert.equal(fillProblem('https://shop.test/login'), null);
});

test('a login saved with a local port fits that app only, one saved without a port fits every port', () => {
  assert.equal(savedHostOf('http://localhost:5191/admin'), 'localhost:5191');
  assert.equal(savedHostOf('http://localhost/admin'), 'localhost');
  assert.equal(savedHostOf('https://app.example.com:8443/'), 'app.example.com');
  const fits = (saved, page) => keysOf(page).has(siteOf(savedHostOf(saved)));
  assert.equal(fits('http://localhost:5191', 'http://localhost:5191/admin/login'), true);
  assert.equal(fits('http://localhost:5191', 'http://localhost:3000/login'), false);
  assert.equal(fits('http://localhost', 'http://localhost:3000/login'), true);
  assert.equal(fits('https://ideekdo.test:5173', 'https://ideekdo.test:5173/admin'), true);
  assert.equal(fits('https://ideekdo.test:5173', 'https://ideekdo.test/admin'), false);
  // A public website is still matched by its site, port or not.
  assert.equal(fits('https://github.com', 'https://github.com:443/login'), true);
  assert.equal(fits('https://soflution.com', 'http://localhost:5191/admin/login'), false);
});

test('a login is for its own site only, public suffixes included', () => {
  assert.equal(siteOf('accounts.google.com'), 'google.com');
  assert.equal(siteOf('www.amazon.co.uk'), 'amazon.co.uk');
  // Two GitHub Pages sites belong to two different people.
  assert.notEqual(siteOf('alice.github.io'), siteOf('bob.github.io'));
  assert.equal(siteOf('127.0.0.1'), '127.0.0.1');
});

test('payment cards and bank accounts are refused', () => {
  assert.doesNotThrow(() => assertLoginItem('1Password', 'GitHub', 'LOGIN'));
  assert.throws(() => assertLoginItem('1Password', 'Company card', 'CREDIT_CARD'), /credit card\. Rocketwright only fills logins/);
  assert.throws(() => assertLoginItem('1Password', 'Bank', 'BANK_ACCOUNT'), /bank account/);
});

test('the desktop tools can drive browsers, and still refuse password managers, terminals and system settings', async () => {
  const { assertDesktopAllowed } = await import('../dist/desktop.js');
  assert.doesNotThrow(() => assertDesktopAllowed('Calculator', 'com.apple.calculator'));
  for (const [name, bundle] of [['Brave Browser', 'com.brave.Browser'], ['Google Chrome', 'com.google.Chrome'], ['Safari', 'com.apple.Safari'], ['Firefox', 'org.mozilla.firefox']]) {
    assert.doesNotThrow(() => assertDesktopAllowed(name, bundle), name);
  }
  for (const [name, bundle] of [['1Password', 'com.1password.1password'],
    ['Terminal', 'com.apple.Terminal'], ['Réglages Système', 'com.apple.systempreferences'], ['Trousseau d’accès', 'com.apple.keychainaccess'], ['Cursor', undefined]]) {
    assert.throws(() => assertDesktopAllowed(name, bundle), /never drives password managers/, name);
  }
});

test('bank, payment and crypto sites are recognised by name or by list, never an app on this computer', () => {
  for (const site of ['paypal.com', 'stripe.com', 'boursobank.com', 'coinbase.com', 'my-bank.example', 'pay.example.org', 'cryptowallet-invest.io']) {
    assert.equal(isMoneySite(site), true, site);
  }
  // The same service under another country, a bank whose name holds the word, a payment subdomain.
  for (const site of ['paypal.fr', 'www.paypal.co.uk', 'binance.us', 'chase.com', 'wellsfargo.com', 'bankofamerica.com', 'deutschebank.de', 'my.bank.example.com', 'pay.example.com', 'stripe.com.', 'DASHBOARD.STRIPE.COM']) {
    assert.equal(isMoneySite(site), true, site);
  }
  // Not a look-alike host of another site, not a word that only starts or ends like one, not a short name under another country.
  for (const site of ['github.com', 'cloudflare.com', 'display.example', 'payload.example', 'discard.example', 'ing.example', 'cic.example', 'github.io', 'gemini.google.com', 'checkout.example.com']) assert.equal(isMoneySite(site), false, site);
  assert.equal(sensitiveSite({ domain: 'example.com', host: 'pay.example.com' }), true);
  assert.equal(sensitiveSite({ domain: 'example.com', host: 'www.example.com' }), false);
  assert.equal(sensitiveSite({ domain: 'stripe.com', host: 'dashboard.stripe.com' }), true);
  assert.equal(sensitiveSite({ domain: 'github.com', host: 'github.com' }), false);
  // A development app named like a payment service is the user's own.
  assert.equal(sensitiveSite({ domain: 'pay.localhost', host: 'pay.localhost' }), false);
  assert.equal(sensitiveSite({ domain: 'bank.test', host: 'bank.test' }), false);
});

test('the dedicated browser blocks bank, payment and crypto sites unless the user opened them', () => {
  assert.match(dedicatedSensitiveRefusal('dashboard.stripe.com', 'block'), /dashboard\.stripe\.com is a bank, payment or crypto site.*ROCKETWRIGHT_SENSITIVE_SITES.*Only the user changes it/);
  assert.equal(dedicatedSensitiveRefusal('dashboard.stripe.com', 'allow'), null);
  // A listed site opens itself and its subdomains, never its parent or another site.
  assert.equal(dedicatedSensitiveRefusal('dashboard.stripe.com', 'stripe.com, qonto.com'), null);
  assert.equal(dedicatedSensitiveRefusal('www.qonto.com', 'stripe.com, qonto.com'), null);
  assert.match(dedicatedSensitiveRefusal('paypal.com', 'stripe.com, qonto.com'), /paypal\.com is a bank/);
  assert.match(dedicatedSensitiveRefusal('stripe.com', 'dashboard.stripe.com'), /stripe\.com is a bank/);
  assert.match(dedicatedSensitiveRefusal('notstripe.com', 'stripe.com'), /notstripe\.com is a bank/);
  // A value that is neither is a list of sites: nothing opens by mistake.
  assert.match(dedicatedSensitiveRefusal('paypal.com', 'yes'), /paypal\.com is a bank/);
  // A trailing dot names the same site.
  assert.equal(dedicatedSensitiveRefusal('dashboard.stripe.com.', 'stripe.com'), null);
  assert.match(dedicatedSensitiveRefusal('paypal.com.', 'stripe.com.'), /paypal\.com is a bank/);
});
