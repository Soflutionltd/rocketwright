// End to end through the real browser extension: the agent drives tabs over chrome.debugger via the
// relay, and a human demonstration recorded by the extension is replayed by Rocketwright.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { startFixture } from './fixture.mjs';
import { connect, refOf, testEnv, zipEntries } from './helpers.mjs';

const extPath = new URL('../extension', import.meta.url).pathname;
const fakeOp = new URL('./fake-op.mjs', import.meta.url).pathname;
chmodSync(fakeOp, 0o755);
const fakeStore = new URL('./fake-store.mjs', import.meta.url).pathname;
chmodSync(fakeStore, 0o755);
// A fake vault value, built at run time (no credential-looking string in the repository).
const vaultValue = 'vault-' + 'Q7'.repeat(12);
const storeOut = join(mkdtempSync(join(tmpdir(), 'rocketwright-store-')), 'stored.jsonl');
const stored = () => { try { return readFileSync(storeOut, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const token = 'test-token-' + Math.random().toString(36).slice(2);
let site, mcp, ctx, sw;

const freePort = () => new Promise((resolve) => {
  const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

async function waitFor(fn, ms = 10000) {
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
  const relayPort = await freePort();
  // The "user's browser" profile. Rocketwright registers its pairing host in it at startup, so the
  // extension fetches the token by itself: nobody pastes anything.
  const userDataDir = mkdtempSync(join(tmpdir(), 'rocketwright-ext-'));
  mcp = await connect(testEnv({
    ROCKETWRIGHT_MODE: 'extension', ROCKETWRIGHT_RELAY_PORT: String(relayPort), ROCKETWRIGHT_TOKEN: token,
    ROCKETWRIGHT_RELAY: 'on', ROCKETWRIGHT_PAIRING: 'on', ROCKETWRIGHT_PAIRING_DIRS: userDataDir, ROCKETWRIGHT_EXTENSION_WAIT: '1500', ROCKETWRIGHT_ORPHAN_MS: '2500',
    ROCKETWRIGHT_PASSWORDS: `1password:${fakeOp}`,
    ROCKETWRIGHT_MCPHUB: fakeStore, FAKE_STORE_OUT: storeOut, FAKE_VAULT_NAMES: 'EXISTING_TOKEN,OTHER,OLD_FORMAT', FAKE_VAULT_OLD_FORMAT: 'OLD_FORMAT', FAKE_VAULT_VALUE: vaultValue,
  }));
  // A normal Chromium with the Rocketwright extension installed.
  ctx = await chromium.launchPersistentContext(userDataDir, {
    headless: true,
    // Extensions need the full Chromium (new headless), not the headless shell.
    ...(process.env.ROCKETWRIGHT_CHROME ? { executablePath: process.env.ROCKETWRIGHT_CHROME } : { channel: 'chromium' }),
    args: [`--disable-extensions-except=${extPath}`, `--load-extension=${extPath}`],
  });
  sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  await waitFor(async () => /Extension connected/.test(await mcp.call('fl_extension')), 20000);
  // A question opens under the toolbar icon when it can, which Playwright does not list as a page: the tests that
  // click in the question ask it in its own window, the extension's way when the popup cannot open. The popup has
  // its own test below.
  await questionsInPopup(false);
});

/** Lets the extension ask under its toolbar icon (true), or makes it ask in its own window as when it cannot. */
const questionsInPopup = (on) => sw.evaluate((popup) => {
  self.realOpenPopup ??= chrome.action.openPopup;
  chrome.action.openPopup = popup ? self.realOpenPopup : async () => { throw new Error('asked in a window by the test'); };
}, on);

/** The extension pages the browser shows, the toolbar popup included (Playwright does not list it as a page). */
const extensionTargets = async () => {
  const cdp = await ctx.newCDPSession(ctx.pages()[0]);
  try {
    const { targetInfos } = await cdp.send('Target.getTargets');
    return targetInfos.filter((t) => t.type === 'page' && t.url.includes('/confirm.html'));
  } finally {
    await cdp.detach();
  }
};

after(async () => {
  await ctx?.close();
  await mcp?.client.close();
  site?.server.close();
});

// A click on Allow or Refuse closes the confirmation window: the browser may report the window gone before
// the click call returns. The click happened; what it decided is checked by the caller on the tool's answer.
const answerAndClose = async (win, selector) => {
  const closed = win.isClosed() ? Promise.resolve() : win.waitForEvent('close');
  await win.click(selector).catch((e) => { if (!/has been closed/.test(e.message)) throw e; });
  await closed;
};

test('the extension pairs by itself and is listed by name', async () => {
  assert.match(sw.url(), /^chrome-extension:\/\/hgkglidmccenjlhdcplcpkgbadonplnb\//);
  const { paired } = await sw.evaluate(() => chrome.storage.local.get('paired'));
  assert.equal(paired, true);
  assert.match(await mcp.call('fl_extension'), /^chromium: Extension connected/m);
  await assert.rejects(mcp.call('fl_open', { url: site.url, browser: 'safari' }), /Browser "safari" is not connected to Rocketwright\. Connected: chromium/);
  const snap = await mcp.call('fl_open', { url: site.url, browser: 'chromium', text: 0 });
  assert.match(snap, /^Tab t\d+ \[chromium\]/);
  await mcp.call('fl_close', { tab: /Tab (t\d+)/.exec(snap)[1] });
});

test('the popup shows the browser, window and tab it is in, as read-only names, and a name given whole is kept as it is', async () => {
  const popup = await ctx.newPage();
  await popup.goto(`chrome-extension://${new URL(sw.url()).host}/popup.html`);
  // Neither a name given by the user nor a profile name: agents only see the brand, said in orange.
  await popup.waitForFunction(() => document.getElementById('browserName').classList.contains('missing'));
  assert.equal(await popup.textContent('#browserName'), 'Unnamed (chromium)');
  // Nothing to type: the names are Rocketwright's.
  assert.equal(await popup.locator('#here input, #here button').count(), 0);
  await popup.close();
  const rename = async (label, expected) => {
    await sw.evaluate(async (l) => { await chrome.storage.local.set({ label: l }); ws?.close(); ws = null; await connect(); }, label);
    await waitFor(async () => new RegExp(`^${expected}: Extension connected`, 'm').test(await mcp.call('fl_extension')));
  };
  await rename('chromium', 'chromium');
  await rename('chromium-perso', 'chromium-perso');
  await rename('Travail', 'chromium-travail');
  await rename('', 'chromium');
});

test('hiding the tab number clears the icon, keeps the tooltip and still shows REC', async () => {
  const page = await ctx.newPage();
  const options = await ctx.newPage();
  await page.goto(site.url + '/search?badge=1');
  await options.goto(`chrome-extension://${new URL(sw.url()).host}/options.html`);
  const toggle = options.getByRole('checkbox', { name: /Show the tab number/ });
  const tab = await sw.evaluate(async (url) => (await chrome.tabs.query({ url }))[0], page.url());
  const badge = () => sw.evaluate((tabId) => chrome.action.getBadgeText({ tabId }), tab.id);
  const number = await waitFor(async () => {
    const text = await badge();
    return /^\d+$/.test(text) && text;
  });
  assert.equal(await toggle.isChecked(), true);
  await toggle.uncheck();
  await waitFor(async () => (await badge()) === '');
  assert.equal(await sw.evaluate(() => chrome.action.getBadgeText({})), '', 'no ON fallback');
  assert.ok((await sw.evaluate((tabId) => chrome.action.getTitle({ tabId }), tab.id)).endsWith(`tab ${number}`));

  await options.reload();
  await waitFor(() => toggle.isEnabled());
  assert.equal(await toggle.isChecked(), false);
  await sw.evaluate((t) => startDemo('demo-badge', t), tab);
  await waitFor(async () => (await badge()) === 'REC');
  await sw.evaluate(() => stopDemo());
  await waitFor(async () => (await badge()) === '');
  await toggle.check();
  await waitFor(async () => (await badge()) === number);
  await options.close();
  await page.close();
  await sw.evaluate(() => chrome.storage.local.remove('showTabNumber'));
});

test('agent tabs open in the window the user picked for the agent, else in the window used last, never a new one', async () => {
  // The user works in one window and picks another one for the agent.
  const userWindow = await sw.evaluate(async () => (await chrome.windows.getAll())[0].id);
  const agentWindowId = await sw.evaluate(async () => (await chrome.windows.create({ focused: false, url: 'about:blank' })).id);
  await sw.evaluate((id) => chrome.storage.session.set({ pickedAgentWindow: id }), agentWindowId);
  const snap = await mcp.call('fl_open', { url: site.url, text: 0 });
  const tab = /Tab (t\d+)/.exec(snap)[1];
  const windowOf = () => sw.evaluate(async (u) => (await chrome.tabs.query({ url: u + '/*' })).map((t) => t.windowId), site.url);
  assert.deepEqual(await windowOf(), [agentWindowId]);
  assert.notEqual(agentWindowId, userWindow);
  await mcp.call('fl_close', { tab });

  // The agent window was closed: the tab goes to a window the user already has, no new window.
  await sw.evaluate((id) => chrome.windows.remove(id), agentWindowId);
  const windows = () => sw.evaluate(async () => (await chrome.windows.getAll({ windowTypes: ['normal'] })).length);
  const before = await windows();
  const again = /Tab (t\d+)/.exec(await mcp.call('fl_open', { url: site.url, text: 0 }))[1];
  const [w] = await windowOf();
  assert.notEqual(w, agentWindowId);
  assert.equal(await windows(), before);
  await mcp.call('fl_close', { tab: again });
});

test('each window has an id no other window gets and a name, and the agent works in the one it is told', async () => {
  // Tabs are named after their site, whatever the subdomain.
  const labels = await sw.evaluate(() => ['app.docix.io', 'www.github.com', 'shop.example.co.uk', 'localhost', '127.0.0.1'].map(siteLabel));
  assert.deepEqual(labels, ['docix', 'github', 'example', 'localhost', '127.0.0.1']);
  // Named after its browser profile and its number, not after a site: its sites change, its name would not.
  assert.equal(await sw.evaluate(() => autoWindowName('W3', 'Antoine')), 'Antoine 3');
  assert.equal(await sw.evaluate(() => autoWindowName('W3', '')), 'W3');
  // Windows take the browser's name as the user calls it: the name typed in the popup ("Antoine"), never the key
  // Rocketwright made of it ("brave-antoine 1").
  const named = await sw.evaluate(async () => {
    const was = await chrome.storage.local.get(['label', 'name', 'profileName']);
    await chrome.storage.local.set({ label: 'Antoine', name: 'brave-antoine', profileName: '' });
    const typed = await browserName();
    await chrome.storage.local.set({ label: '', name: 'brave-2', profileName: '' });
    const bare = await browserName();
    await chrome.storage.local.set({ label: was.label ?? '', name: was.name ?? '', profileName: was.profileName ?? '' });
    return [typed, bare];
  });
  assert.deepEqual(named, ['Antoine', 'Brave 2']);
  const profile = await sw.evaluate(() => browserName());

  const before = await sw.evaluate(() => windowNames());
  const other = await sw.evaluate(async () => (await chrome.windows.create({ focused: false, url: 'about:blank' })).id);
  // Asked for at the same moment, a new window still gets one id only.
  const [names, again] = await sw.evaluate(() => Promise.all([windowNames(), windowNames()]));
  assert.deepEqual(names.map((w) => w.key), again.map((w) => w.key));
  assert.equal(new Set(names.map((w) => w.key)).size, names.length, 'no two windows share an id');
  assert.equal(new Set(names.map((w) => w.name.toLowerCase())).size, names.length, 'no two windows share a name');
  const mine = names.find((w) => w.id === other);
  assert.match(mine.key, /^W\d+$/);
  // A new window gets the smallest number no open window has.
  const used = new Set(before.map((w) => Number(w.key.slice(1))));
  let smallest = 1;
  while (used.has(smallest)) smallest++;
  assert.equal(mine.key, `W${smallest}`, 'the smallest free number');
  // Its profile's name and its number (its id while the profile is unknown): never "Window 3", never a site.
  assert.equal(mine.name, profile ? `${profile} ${mine.key.slice(1)}` : mine.key);
  // The user renames it in the popup; a name another window has, or another window's id, is refused.
  assert.equal(await sw.evaluate((id) => renameWindow(id, '  Accounting  '), other), 'Accounting');
  const elsewhere = names.find((w) => w.id !== other);
  await assert.rejects(sw.evaluate(([id, n]) => renameWindow(id, n), [other, elsewhere.name]), /Another window is already named/);
  await assert.rejects(sw.evaluate(([id, n]) => renameWindow(id, n), [other, 'W999']), /looks like a window id/);
  assert.equal((await sw.evaluate(() => windowNames())).find((w) => w.id === other).key, mine.key, 'renaming keeps the id');

  // The agent works in the window it was told, by id, and stays there for its next tabs.
  const windowOf = (path) => sw.evaluate(async (u) => (await chrome.tabs.query({ url: u }))[0]?.windowId, site.url + path);
  const n = mine.key.slice(1);
  const first = await mcp.call('fl_open', { url: site.url + '/search', browser: 'chromium', window: mine.key.toLowerCase(), text: 0 });
  // Browser, window and the tab's place counted from the left: after the window's blank tab.
  assert.match(first, new RegExp(`^Tab t\\d+ \\[chromium\\]\\nWhere: chromium, window ${n} "Accounting" \\(id ${mine.key}\\), (?:tab \\d+ "[^"]+" \\(2 from the left\\)|tab 2 from the left "[^"]+")\\n`));
  assert.equal(await windowOf('/search'), other);
  // The extension's icon shows the tab's own number on each tab, the one agents take it by.
  const badgeOf = (path) => sw.evaluate(async (u) => {
    const t = (await chrome.tabs.query({ url: u }))[0];
    const { tabNumbers = {} } = await chrome.storage.session.get('tabNumbers');
    return { badge: await chrome.action.getBadgeText({ tabId: t.id }), number: tabNumbers[t.id] };
  }, site.url + path);
  await waitFor(async () => { const b = await badgeOf('/search'); return b.number && b.badge === String(b.number); });
  // An extension reloaded has lost its numbers, which did not change here: they come back when it sends its tabs.
  await sw.evaluate(async () => { await chrome.storage.session.remove('tabNumbers'); sendTabsSoon(); });
  assert.equal(await waitFor(async () => !!(await badgeOf('/search')).number), true, 'the numbers come back unchanged');
  // Renamed since: the conversation keeps to the window by its id.
  await sw.evaluate((id) => renameWindow(id, 'Books'), other);
  const next = await mcp.call('fl_open', { url: site.url + '/login', browser: 'chromium', evenIfSiteOpen: true, newTab: true, text: 0 });
  assert.match(next, new RegExp(`^Where: chromium, window ${n} "Books" \\(id ${mine.key}\\), (?:tab \\d+ "[^"]+" \\(3 from the left\\)|tab 3 from the left "[^"]+")$`, 'm'));
  assert.equal(await windowOf('/login'), other, 'the next tab follows without naming the window again');
  assert.match(await mcp.call('fl_tabs', { all: true }), new RegExp(`window ${mine.key} "Books": `));
  await assert.rejects(mcp.call('fl_open', { url: site.url, browser: 'chromium', window: 'Nowhere', evenIfSiteOpen: true, newTab: true }), new RegExp(`No window "Nowhere" \\(closed\\?\\)\\. Windows: .*${mine.key} "Books"`));

  for (const snap of [first, next]) await mcp.call('fl_close', { tab: /Tab (t\d+)/.exec(snap)[1] });
  await sw.evaluate((id) => chrome.windows.remove(id), other);
  // The window is gone: the conversation's next tab opens as it would have without it, with no error.
  const after = await mcp.call('fl_open', { url: site.url + '/search', browser: 'chromium', text: 0 });
  assert.doesNotMatch(after, new RegExp(`\\(id ${mine.key}\\)`));
  await mcp.call('fl_close', { tab: /Tab (t\d+)/.exec(after)[1] });
  // Its number is free again: the next new window takes it.
  const later = await sw.evaluate(async () => (await chrome.windows.create({ focused: false, url: 'about:blank' })).id);
  const fresh = (await sw.evaluate(() => windowNames())).find((w) => w.id === later);
  assert.equal(fresh.key, mine.key);
  await sw.evaluate((id) => chrome.windows.remove(id), later);
});

test('newWindow opens one window per conversation, and none for a site already open in a window', async () => {
  const windowOf = (path) => sw.evaluate(async (u) => (await chrome.tabs.query({ url: u }))[0]?.windowId, site.url + path);
  const windowCount = () => sw.evaluate(async () => (await chrome.windows.getAll({ windowTypes: ['normal'] })).length);
  const count = await windowCount();
  // The site is open in a window of the user: newWindow uses that window and its tab.
  const usersWindow = await sw.evaluate(async (u) => { const w = await chrome.windows.create({ focused: false, url: u }); return w.id; }, site.url + '/search?mine=1');
  await waitFor(async () => (await windowOf('/search?mine=1')) === usersWindow);
  const key = (await sw.evaluate(() => windowNames())).find((w) => w.id === usersWindow).key;
  const reused = await mcp.call('fl_open', { url: site.url + '/search', browser: 'chromium', newWindow: true, text: 0 });
  assert.match(reused, new RegExp(`No new window: ${site.url.replace(/[.]/g, '\\.')} is already open in window ${key}`));
  assert.match(reused, new RegExp(`^Where: chromium, window ${key.slice(1)} .*\\(id ${key}\\)`, 'm'));
  assert.equal(await windowCount(), count + 1, 'no window opened');
  const tab = /Tab (t\d+)/.exec(reused)[1];
  await mcp.call('fl_release', { tab });
  await sw.evaluate((id) => chrome.windows.remove(id), usersWindow);

  // Nothing open: a new window, which the conversation then keeps to; a second newWindow goes to it.
  const made = await mcp.call('fl_open', { url: site.url + '/login', browser: 'chromium', newWindow: true, text: 0 });
  assert.doesNotMatch(made, /No new window/);
  const ownKey = /^Where: .*\(id (W\d+)\)/m.exec(made)[1];
  const ownWindow = await windowOf('/login');
  assert.equal(await windowCount(), count + 1);
  const second = await mcp.call('fl_open', { url: site.url + '/search', browser: 'chromium', newWindow: true, evenIfSiteOpen: false, text: 0 });
  assert.match(second, new RegExp(`No new window: this conversation already works in window ${ownKey}`));
  assert.equal(await windowOf('/search'), ownWindow);
  assert.equal(await windowCount(), count + 1, 'still one window for the task');
  for (const snap of [made, second]) await mcp.call('fl_close', { tab: /Tab (t\d+)/.exec(snap)[1] }).catch(() => {});
  await sw.evaluate((id) => chrome.windows.remove(id).catch(() => {}), ownWindow);
});

test('the popup says which conversation drives which tab, by window and place', async () => {
  // What a hub adds to each call: the conversation it comes from and its project folder.
  const who = (id, folder) => ({ 'com.soflution.mcphub/session': { id, client: 'claude-code' }, 'com.soflution.mcphub/roots': [{ uri: `file:///p/${folder}`, name: folder }] });
  const first = await mcp.call('fl_open', { url: site.url + '/search', browser: 'chromium', task: 'Entra sign-in', text: 0 }, who('c1', 'Courly'));
  const second = await mcp.call('fl_open', { url: site.url + '/login', browser: 'chromium', evenIfSiteOpen: true, newTab: true, text: 0 }, who('c2', 'Shop'));
  const driven = () => sw.evaluate(() => drivenTabs());
  await waitFor(async () => (await driven()).filter((t) => t.label).length === 2);
  const rows = await driven();
  const search = rows.find((t) => t.label === 'Claude Code · Courly: Entra sign-in');
  const login = rows.find((t) => t.label === 'Claude Code · Shop');
  assert.ok(search && login, JSON.stringify(rows));
  assert.match(search.windowKey, /^W\d+$/);
  assert.ok(search.index >= 1 && search.site.startsWith('127.0.0.1'));
  // The task named later shows on the conversation's tabs.
  await mcp.call('fl_open', { url: site.url + '/login', browser: 'chromium', task: 'Invoices', text: 0 }, who('c2', 'Shop'));
  await waitFor(async () => (await driven()).some((t) => t.label === 'Claude Code · Shop: Invoices'));
  // The popup lists them; a label is shown as text, never as markup. Opened in a tab here, the popup page is
  // answered by the extension as a web page would be (nothing): the rows are handed to it as the extension builds them.
  const popup = await ctx.newPage();
  const shown = [...(await driven()), { tabId: 0, windowId: 0, windowKey: 'W9', windowName: 'W9', index: 4, site: 'example.com', title: '', label: '<b>bold</b>' }];
  await popup.addInitScript((tabs) => {
    const real = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (m) => (m.type === 'drivenTabs' ? Promise.resolve({ tabs }) : real(m));
  }, shown);
  await popup.goto(`chrome-extension://${new URL(sw.url()).host}/popup.html`);
  await popup.waitForSelector('#driven button.driven');
  const text = await popup.locator('#driven').innerText();
  // Each row: window, then the tab's number (its place from the left while it has none yet), name and site.
  assert.match(text, /Claude Code · Courly: Entra sign-in\s+Window \d+ › (?:Tab \d+|tab \d+ from the left) "[^"]+" · 127\.0\.0\.1/);
  assert.match(text, /Claude Code · Shop: Invoices/);
  assert.match(text, /<b>bold<\/b>\s+Window 9 › tab 4 from the left · example\.com/);
  assert.equal(await popup.locator('#driven b').count(), 0);
  await popup.close();
  await mcp.call('fl_close', { tab: /Tab (t\d+)/.exec(first)[1] }, who('c1', 'Courly'));
  await mcp.call('fl_close', { tab: /Tab (t\d+)/.exec(second)[1] }, who('c2', 'Shop'));
  // Nothing driven any more: the labels are dropped.
  await waitFor(async () => (await driven()).length === 0);
  assert.deepEqual(await sw.evaluate(async () => (await chrome.storage.session.get('tabLabels')).tabLabels), {});
});

test('two conversations on the same address each act on their own tab, and a tab of a conversation gone quiet can be taken over', async () => {
  const who = (id, folder) => ({ 'com.soflution.mcphub/session': { id, client: 'claude-code' }, 'com.soflution.mcphub/roots': [{ uri: `file:///p/${folder}`, name: folder }] });
  const a = who('q1', 'Garage');
  const b = who('q2', 'Atelier');
  const tabOf = (snap) => /Tab (t\d+)/.exec(snap)[1];
  const mine = tabOf(await mcp.call('fl_open', { url: site.url + '/search', browser: 'chromium', text: 0 }, a));
  const theirs = tabOf(await mcp.call('fl_open', { url: site.url + '/search', browser: 'chromium', evenIfSiteOpen: true, newTab: true, text: 0 }, b));
  assert.notEqual(mine, theirs);
  const ids = async () => (await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u })).map((t) => ({ id: t.id, driven: attached.has(t.id) })), site.url + '/search'));
  assert.equal((await ids()).filter((t) => t.driven).length, 2);
  // Released by its own conversation, though the other one's tab shows the very same address.
  assert.match(await mcp.call('fl_release', { tab: theirs }, b), /released|no longer/i);
  await waitFor(async () => (await ids()).filter((t) => t.driven).length === 1);
  const kept = (await ids()).find((t) => t.driven).id;
  // The tab the first conversation still drives: refused to the other one while it is at work...
  await mcp.call('fl_snapshot', { tab: mine, text: 0 }, a);
  await assert.rejects(mcp.call('fl_adopt', { browser: 'chromium', id: kept }, b), /Tab #\d+ is driven by another conversation \(Claude Code · Garage\), at work \d+ s ago: it keeps the tab/);
  // ...its own conversation asking for it again simply gets it back...
  assert.equal(tabOf(await mcp.call('fl_adopt', { browser: 'chromium', id: kept, text: 0 }, a)), mine);
  // ...and once it has been quiet for long enough (ended, or back under another identity), the tab changes hands.
  await new Promise((r) => setTimeout(r, 2700));
  assert.equal(tabOf(await mcp.call('fl_adopt', { browser: 'chromium', id: kept, text: 0 }, b)), mine);
  await assert.rejects(mcp.call('fl_snapshot', { tab: mine }, a), /belongs to another conversation \(Claude Code · Atelier\)/);
  await waitFor(async () => (await sw.evaluate(() => drivenTabs())).some((t) => t.label === 'Claude Code · Atelier'));
  await mcp.call('fl_close', { tab: mine }, b);
  const left = await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u })).map((t) => t.id), site.url + '/search');
  await sw.evaluate((list) => chrome.tabs.remove(list), left);
});

test('the opened tab stays behind the one the user is on, and survives the extension reconnecting', async () => {
  const snap = await mcp.call('fl_open', { url: site.url + '/search', browser: 'chromium', text: 0 });
  const tab = /Tab (t\d+)/.exec(snap)[1];
  const shown = () => sw.evaluate(async (u) => (await chrome.tabs.query({ url: u })).map((t) => t.active), site.url + '/search');
  assert.deepEqual(await shown(), [false], 'the agent works in a background tab');
  // The browser restarts the extension's service worker now and then: its connection to the relay drops,
  // and the tab must stay driven by the same conversation once it is back.
  await sw.evaluate(() => ws.close());
  assert.match(await mcp.call('fl_snapshot', { tab }), /search/i);
  assert.match(await mcp.call('fl_tabs'), new RegExp(`${tab} .*\\/search`));
  await mcp.call('fl_close', { tab });
});

test('a scripted working tab is replaced once for a named login in the same browser window', async () => {
  const url = site.url + '/login-step?as=ann@example.com';
  const form = await mcp.call('fl_open', { url, browser: 'chromium', text: 0 });
  const tab = /Tab (t\d+)/.exec(form)[1];
  const field = refOf(form, /password "Password"/);
  assert.ok(field);
  const matchingTabs = () => sw.evaluate(async target =>
    (await chrome.tabs.query({})).filter(t => t.url === target).map(t => t.windowId), url);
  const before = await matchingTabs();
  assert.equal(before.length, 1);
  await mcp.call('fl_extract', { tab, js: 'return document.title' });
  const out = await mcp.call('fl_login', { tab, field, account: 'ann@example.com', submit: false });
  const fresh = /opened again in tab (t\d+)/.exec(out)[1];
  try {
    assert.match(out, /filled password\./);
    assert.deepEqual(await matchingTabs(), before);
    assert.match(await mcp.expectError('fl_extract', { tab: fresh, js: 'return 1' }), /Blocked: this page holds/);
  } finally {
    await mcp.call('fl_close', { tab: fresh });
  }
});

test('password filling follows the extension settings, and only the user answers a confirmation', async () => {
  const settings = (v) => sw.evaluate((s) => chrome.storage.local.set({ fillSettings: s }), v);
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_open', { url: site.url + '/login', browser: 'chromium', text: 0 }))[1];
  // A fresh load of the form: after a fill, the page is closed to scripts until it changes.
  const empty = () => mcp.call('fl_act', { tab, actions: [{ do: 'goto', url: site.url + '/login' }] });
  const leaks = (text) => text.includes('S3cret') || text.includes('123456');

  // Default: filled without asking, and recorded in the extension's history without any value.
  assert.match(await mcp.call('fl_login', { tab, submit: false }), /filled username, password, one-time code\./);
  const history = async () => (await sw.evaluate(() => chrome.storage.local.get('fillHistory'))).fillHistory || [];
  const fillHistory = await waitFor(async () => { const h = await history(); return h.length ? h : null; });
  assert.deepEqual([fillHistory[0].domain, fillHistory[0].item, fillHistory[0].approval], ['127.0.0.1', 'Fixture shop', 'silent']);
  assert.ok(!leaks(JSON.stringify(fillHistory)));

  await empty();
  await settings({ enabled: false });
  await assert.rejects(mcp.call('fl_login', { tab }), /Refused by the Rocketwright extension settings in chromium: password filling is turned off/);
  // Vaults the user left out in the extension settings are never searched.
  await settings({ vaultsDeny: ['test'] });
  await assert.rejects(mcp.call('fl_login', { tab }), /never test; 1 matching login\(s\) left out by those settings/);
  await settings({ vaultsAllow: ['Clients'] });
  await assert.rejects(mcp.call('fl_login', { tab }), /only Clients/);
  // A subdomain in the list never allows its parent domain.
  await settings({ allDomains: false, domains: ['sub.127.0.0.1', 'github.com'] });
  await assert.rejects(mcp.call('fl_login', { tab }), /127\.0\.0\.1 is not one of the allowed domains/);
  await empty();
  await settings({ allDomains: false, domains: ['127.0.0.1'] });
  assert.match(await mcp.call('fl_login', { tab, submit: false }), /filled username, password, one-time code\./);

  await empty();
  await settings({ totp: false });
  const noCode = await mcp.call('fl_login', { tab, submit: false });
  assert.match(noCode, /filled username, password\. The page also asks for a code/);

  // Confirmation: a window of the extension asks; the agent cannot answer it, the user's click does.
  await settings({ confirm: true });
  for (const [button, expected] of [['#deny', /the user declined/], ['#allow', /confirmed by the user/]]) {
    await empty();
    const asked = ctx.waitForEvent('page', (p) => p.url().includes('/confirm.html'));
    const pending = mcp.call('fl_login', { tab, submit: false }).then((out) => out, (e) => e.message);
    const win = await asked;
    await win.waitForSelector('#domain:not(:empty)');
    assert.equal(await win.textContent('#domain'), '127.0.0.1');
    assert.match(await win.textContent('#item'), /Fixture shop/);
    // While the user decides, the agent can run no script in that tab (it would catch the value).
    assert.match(await mcp.expectError('fl_extract', { tab, js: 'return 1' }), /Blocked: fl_login is filling this tab/);
    assert.match(await mcp.expectError('fl_devtools', { tab, action: 'memory' }), /Blocked: fl_login is filling this tab/);
    // A bare click, as an app driving the accessibility tree would send, answers nothing.
    await win.waitForSelector('#allow:not([disabled])');
    await win.evaluate(() => document.getElementById('allow').click());
    await win.waitForTimeout(300);
    assert.ok(!win.isClosed(), 'a click without a real press must be ignored');
    await answerAndClose(win, button);
    const out = await pending;
    assert.match(out, expected);
    assert.ok(!leaks(out));
  }
  await waitFor(async () => (await history())[0]?.approval === 'confirmed by the user');
  await settings({});
  await mcp.call('fl_close', { tab });
});

test('a question opens under the toolbar icon, and closing it without an answer refuses at once', async () => {
  const settings = (v) => sw.evaluate((s) => chrome.storage.local.set({ fillSettings: s }), v);
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_open', { url: site.url + '/login', browser: 'chromium', text: 0 }))[1];
  await settings({ confirm: true });
  await questionsInPopup(true);
  try {
    const started = Date.now();
    const pending = mcp.call('fl_login', { tab, submit: false }).then((out) => out, (e) => e.message);
    const popup = await waitFor(async () => (await extensionTargets()).find((t) => t.url.includes('?in=popup')) || null);
    // Shown under the icon: no window of its own follows once the popup showed the question.
    await new Promise((r) => setTimeout(r, 2000));
    assert.deepEqual((await extensionTargets()).map((t) => t.url.includes('?in=popup')), [true]);
    // A click outside the popup closes it: the answer is no, at once rather than when the question expires.
    const cdp = await ctx.newCDPSession(ctx.pages()[0]);
    await cdp.send('Target.closeTarget', { targetId: popup.targetId });
    await cdp.detach();
    assert.match(await pending, /the user declined/);
    assert.ok(Date.now() - started < 20000, 'refused when the popup closed, not after the question expired');
  } finally {
    await questionsInPopup(false);
    await settings({});
    await mcp.call('fl_close', { tab });
  }
});

test('a bank, payment or crypto site is blocked until the user opens it, asked or filled as they chose, and marked in the history', async () => {
  const settings = (v) => sw.evaluate((s) => chrome.storage.local.set({ fillSettings: s }), v);
  const saved = async () => (await sw.evaluate(() => chrome.storage.local.get('fillSettings'))).fillSettings;
  const history = async () => (await sw.evaluate(() => chrome.storage.local.get('fillHistory'))).fillHistory || [];
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_open', { url: site.url + '/login', browser: 'chromium', text: 0 }))[1];
  const empty = () => mcp.call('fl_act', { tab, actions: [{ do: 'goto', url: site.url + '/login' }] });
  // The fixture site stands for a bank: the user's own list adds it to Rocketwright's.
  const bank = { sensitiveSites: ['127.0.0.1'] };

  // A new installation: blocked, and the refusal names the setting only the user changes.
  await settings(bank);
  await assert.rejects(mcp.call('fl_login', { tab }), /Refused by the Rocketwright extension settings in chromium: 127\.0\.0\.1 is a bank, payment or crypto site, and those are blocked\. The user can open it in the Rocketwright extension settings \(Banks, payment and crypto sites\); no agent can/);
  await settings({ ...bank, sensitive: 'block', confirm: false });
  await assert.rejects(mcp.call('fl_login', { tab }), /those are blocked/);

  // Opened by the user, that one site is filled like any other; a subdomain in the list never opens its parent.
  await settings({ ...bank, sensitiveOpen: ['sub.127.0.0.1'] });
  await assert.rejects(mcp.call('fl_login', { tab }), /those are blocked/);
  await settings({ ...bank, sensitiveOpen: ['127.0.0.1'] });
  assert.match(await mcp.call('fl_login', { tab, submit: false }), /filled username, password, one-time code\./);
  assert.equal((await waitFor(async () => { const h = await history(); return h[0]?.approval === 'silent' ? h : null; }))[0].sensitive, undefined);

  // "Ask": the user's click every time, though the question for the other sites is off.
  await settings({ ...bank, sensitive: 'ask', confirm: false });
  for (const [button, expected] of [['#deny', /the user declined/], ['#allow', /confirmed by the user/]]) {
    await empty();
    const asked = ctx.waitForEvent('page', (p) => p.url().includes('/confirm.html'));
    const pending = mcp.call('fl_login', { tab, submit: false }).then((out) => out, (e) => e.message);
    const win = await asked;
    await win.waitForSelector('#allow:not([disabled])');
    await answerAndClose(win, button);
    assert.match(await pending, expected);
  }
  const confirmed = await waitFor(async () => { const h = await history(); return h[0]?.approval === 'confirmed by the user' ? h : null; });
  assert.equal(confirmed[0].sensitive, true);

  // "Allow": no question, and the fill is still marked.
  await empty();
  await settings({ ...bank, sensitive: 'allow' });
  assert.match(await mcp.call('fl_login', { tab, submit: false }), /filled username, password, one-time code\./);
  const silent = await waitFor(async () => { const h = await history(); return h[0]?.approval === 'silent' ? h : null; });
  assert.equal(silent[0].sensitive, true);

  // An extension updated from before the setting keeps filling those sites; a later update or a new installation changes nothing.
  await settings({ confirm: true });
  await sw.evaluate(() => keepSensitiveSitesOpen({ reason: 'update', previousVersion: '2.12.5' }));
  assert.deepEqual(await saved(), { confirm: true, sensitive: 'allow' });
  await sw.evaluate(() => chrome.storage.local.remove('fillSettings'));
  await sw.evaluate(() => keepSensitiveSitesOpen({ reason: 'update', previousVersion: '1.4.0' }));
  assert.deepEqual(await saved(), { sensitive: 'allow' });
  await settings({ sensitive: 'block' });
  await sw.evaluate(() => keepSensitiveSitesOpen({ reason: 'update', previousVersion: '2.12.5' }));
  assert.deepEqual(await saved(), { sensitive: 'block' });
  await sw.evaluate(() => chrome.storage.local.remove('fillSettings'));
  for (const details of [{ reason: 'install' }, { reason: 'update', previousVersion: '2.12.6' }, { reason: 'update', previousVersion: '2.13.1' }, { reason: 'update', previousVersion: '3.0.0' }]) {
    await sw.evaluate((d) => keepSensitiveSitesOpen(d), details);
    assert.equal(await saved(), undefined, JSON.stringify(details));
  }
  await settings({});
  await mcp.call('fl_close', { tab });
});

test('an agent takes over a tab the user has open, unless the settings say no', async () => {
  const settings = (v) => sw.evaluate((s) => chrome.storage.local.set({ adoptSettings: s }), v);
  // The user's own tab, never shared from the extension.
  const own = await ctx.newPage();
  await own.goto(site.url + '/details');
  const adopted = await mcp.call('fl_adopt', { url: '/details', browser: 'chromium', text: 0 });
  assert.match(adopted, /^Tab t\d+ \[chromium\]/);
  const tab = /Tab (t\d+)/.exec(adopted)[1];
  assert.match(await mcp.call('fl_snapshot', { tab }), /details/i);
  await mcp.call('fl_close', { tab });

  const again = await ctx.newPage();
  await again.goto(site.url + '/details');
  // An empty address would match any tab: refused before reaching the browser.
  await assert.rejects(mcp.call('fl_adopt', { url: '', browser: 'chromium' }), /at least 3|too_small|>=3/i);
  await settings({ adoptOpenTabs: false });
  await assert.rejects(mcp.call('fl_adopt', { url: '/details', browser: 'chromium' }), /taking over open tabs is turned off/);
  await settings({ adoptOpenTabs: true, neverAdopt: ['127.0.0.1'] });
  await assert.rejects(mcp.call('fl_adopt', { url: '/details', browser: 'chromium' }), /127\.0\.0\.1 is in the Rocketwright extension's list of sites agents never take over/);
  await settings({});
  await again.close();
});

test('a tab no conversation drives is closed by its id, by the rules the user set for taking tabs over', async () => {
  const settings = (v) => sw.evaluate((s) => chrome.storage.local.set({ adoptSettings: s }), v);
  const browserId = (url) => sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, url);
  const own = await ctx.newPage();
  await own.goto(site.url + '/details');
  const id = await browserId(site.url + '/details');

  await assert.rejects(mcp.call('fl_close', {}), /Give tab .* or id/);
  await assert.rejects(mcp.call('fl_close', { tab: 't1', id, browser: 'chromium' }), /Give tab .* or id/);
  // What the agent may not take over, it may not close either.
  await settings({ adoptOpenTabs: false });
  await assert.rejects(mcp.call('fl_close', { id, browser: 'chromium' }), /taking over open tabs is turned off in the Rocketwright extension settings, and closing them goes with it/);
  await settings({ adoptOpenTabs: true, neverAdopt: ['127.0.0.1'] });
  await assert.rejects(mcp.call('fl_close', { id, browser: 'chromium' }), /127\.0\.0\.1 is in the Rocketwright extension's list of sites agents never take over/);
  await settings({});
  // A tab a conversation drives is closed by that conversation, under its own tab id.
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_adopt', { id, browser: 'chromium', text: 0 }))[1];
  await assert.rejects(mcp.call('fl_close', { id, browser: 'chromium' }), new RegExp(`Tab #${id} of chromium is driven by a conversation`));
  await mcp.call('fl_release', { tab });
  assert.ok(!own.isClosed(), 'refused every time so far: the tab is still open');

  assert.equal(await mcp.call('fl_close', { id, browser: 'chromium' }), `Tab #${id} of chromium closed.`);
  await waitFor(async () => own.isClosed());
  await assert.rejects(mcp.call('fl_close', { id, browser: 'chromium' }), new RegExp(`No tab #${id} in chromium that can be closed`));
  // Never a page of the browser itself, nor an empty tab (fl_adopt takes neither).
  for (const url of ['chrome://version', 'about:blank']) {
    const other = await sw.evaluate(async (u) => (await chrome.tabs.create({ url: u, active: false })).id, url);
    await assert.rejects(mcp.call('fl_close', { id: other, browser: 'chromium' }), /that can be closed/, url);
    await sw.evaluate((tabId) => chrome.tabs.remove(tabId), other);
  }
  // A tab the user shared from the popup and no conversation took yet: taken first, then closed.
  const shared = await ctx.newPage();
  await shared.goto(site.url + '/dialogs');
  const sharedId = await browserId(site.url + '/dialogs');
  await sw.evaluate(async (tabId) => { send({ type: 'shared', tabId, targetInfo: await attach(tabId) }); }, sharedId);
  await assert.rejects(mcp.call('fl_close', { id: sharedId, browser: 'chromium' }), /is shared with agents by its user and not taken yet: take it with fl_adopt/);
  await mcp.call('fl_close', { tab: /Tab (t\d+)/.exec(await mcp.call('fl_adopt', { id: sharedId, browser: 'chromium', text: 0 }))[1] });
});

test('a tab the extension let go after 15 minutes without use is taken back under its id, unless it went to another site', async () => {
  const browserId = (url) => sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, url);
  const idle = (id) => sw.evaluate((tabId) => detach(tabId, 'idle'), id);
  const lost = (tab) => waitFor(async () => !new RegExp(`${tab} `).test(await mcp.call('fl_tabs')));
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_open', { url: site.url + '/search', browser: 'chromium', evenIfSiteOpen: true, newTab: true, text: 0 }))[1];
  await idle(await browserId(site.url + '/search'));
  await lost(tab);
  const back = await mcp.call('fl_snapshot', { tab });
  assert.match(back, new RegExp(`^Tab ${tab} had been let go \\(15 minutes without use, or a password manager's frame that Rocketwright took out\\): taken back on the same page\\.`));
  assert.match(back, /URL: .*\/search/);
  assert.match(await mcp.call('fl_tabs'), new RegExp(`${tab} `));

  // Let go, then the user took it to another site: it is theirs, nothing is taken.
  await idle(await browserId(site.url + '/search'));
  await lost(tab);
  const page = ctx.pages().find((p) => p.url() === site.url + '/search');
  await page.goto(site.url.replace('127.0.0.1', 'localhost') + '/search');
  await assert.rejects(mcp.call('fl_snapshot', { tab }), new RegExp(`Tab ${tab} (not found|is no longer driven)`));
  await page.close();
});

test('a tab the agent drove and the browser cut off is still closed by its tab id, unless it went elsewhere or was let go on purpose', async () => {
  const browserId = (url) => sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, url);
  const count = () => sw.evaluate(async () => (await chrome.tabs.query({})).length);
  // What the extension reports when the browser itself stops the debugging of a tab that stays open (the page
  // became one no extension may script): the tab's address comes with it.
  const cutOff = (id, url) => sw.evaluate(async (t) => {
    attached.delete(t.id);
    await saveAttached();
    await chrome.debugger.detach({ tabId: t.id }).catch(() => {});
    send({ type: 'detached', tabId: t.id, reason: 'the browser stopped debugging this tab (it is still open): The extensions gallery cannot be scripted.', url: t.url });
  }, { id, url });
  const open = async (path) => {
    const tab = /Tab (t\d+)/.exec(await mcp.call('fl_open', { url: site.url + path, browser: 'chromium', evenIfSiteOpen: true, newTab: true, text: 0 }))[1];
    return { tab, id: await browserId(site.url + path) };
  };
  const lost = (tab) => waitFor(async () => !new RegExp(`${tab} `).test(await mcp.call('fl_tabs')));

  // Lost, still on the same site: closed, so nothing is left behind.
  const first = await open('/search');
  await cutOff(first.id, site.url + '/search');
  await lost(first.tab);
  await assert.rejects(mcp.call('fl_snapshot', { tab: first.tab }), /no longer driven: the browser stopped debugging this tab/);
  const before = await count();
  assert.equal(await mcp.call('fl_close', { tab: first.tab }), `Tab ${first.tab} closed.`);
  await waitFor(async () => (await count()) === before - 1);
  await assert.rejects(mcp.call('fl_close', { tab: first.tab }), new RegExp(`Tab ${first.tab} not found`));

  // Lost, then the user took it to another site: it is theirs.
  const second = await open('/login');
  await cutOff(second.id, site.url + '/login');
  await lost(second.tab);
  const page = ctx.pages().find((p) => p.url() === site.url + '/login');
  await page.goto(site.url.replace('127.0.0.1', 'localhost') + '/login');
  await assert.rejects(mcp.call('fl_close', { tab: second.tab }), /was not closed: it went on to another site since Rocketwright stopped driving it/);
  assert.ok(!page.isClosed());
  await page.close();

  // Let go on purpose: the user keeps it, and its old tab id closes nothing.
  const third = await open('/upload');
  await mcp.call('fl_release', { tab: third.tab });
  const kept = await count();
  await assert.rejects(mcp.call('fl_close', { tab: third.tab }), new RegExp(`Tab ${third.tab} not found`));
  assert.equal(await count(), kept);
  await ctx.pages().find((p) => p.url() === site.url + '/upload').close();
});

test('fl_open takes over the tab already showing the address, and fl_release lets it go without closing it', async () => {
  const own = await ctx.newPage();
  await own.goto(site.url + '/search?q=mine');
  const count = () => sw.evaluate(async () => (await chrome.tabs.query({})).length);
  const before = await count();
  const snap = await mcp.call('fl_open', { url: site.url + '/search', browser: 'chromium', text: 0 });
  const tab = /Tab (t\d+)/.exec(snap)[1];
  assert.match(snap, /search\?q=mine/, 'the user\'s own tab, not a new one');
  assert.equal(await count(), before);
  assert.match(await mcp.call('fl_release', { tab }), /released: still open/);
  assert.doesNotMatch(await mcp.call('fl_tabs'), new RegExp(`${tab} `));
  assert.ok(!own.isClosed());
  const driven = await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u + '*' })).some((t) => attached.has(t.id)), site.url + '/search');
  assert.equal(driven, false, 'no longer attached, so the debugging bar can go');
  // One more tab of a site the user already has open is refused...
  await assert.rejects(
    mcp.call('fl_open', { url: site.url + '/search', browser: 'chromium', newTab: true, text: 0 }),
    /is already open in chromium: use that tab instead of opening one more/
  );
  assert.equal(await count(), before, 'nothing was opened');
  // ... unless it is asked for on purpose.
  const fresh = /Tab (t\d+)/.exec(await mcp.call('fl_open', { url: site.url + '/search', browser: 'chromium', newTab: true, evenIfSiteOpen: true, text: 0 }))[1];
  assert.equal(await count(), before + 1);
  await mcp.call('fl_close', { tab: fresh });
  await own.close();
});

test('fl_open brings the tab this conversation already drives to another page of its site, and refuses a second one', async () => {
  const count = () => sw.evaluate(async () => (await chrome.tabs.query({})).length);
  const first = await mcp.call('fl_open', { url: site.url + '/details', browser: 'chromium', text: 0 });
  const tab = /Tab (t\d+)/.exec(first)[1];
  const before = await count();
  const second = await mcp.call('fl_open', { url: site.url + '/search?q=next', browser: 'chromium', text: 0 });
  assert.equal(/Tab (t\d+)/.exec(second)[1], tab, 'the same tab');
  assert.match(second, new RegExp(`Tab ${tab} was already yours, on .*/details: it went to this address`), 'the agent is told the page it held is gone');
  assert.match(second, /URL: .*\/search\?q=next/);
  assert.equal(await count(), before, 'no second tab of the site');
  await assert.rejects(
    mcp.call('fl_open', { url: site.url + '/upload', browser: 'chromium', newTab: true, text: 0 }),
    new RegExp(`is already open in chromium \\(tab ${tab} of this conversation\\)`)
  );
  assert.equal(await count(), before);
  await mcp.call('fl_close', { tab });
});

test('fl_open on another page of a site the user has open brings that tab there, in its own window', async () => {
  const own = await ctx.newPage();
  await own.goto(site.url + '/details');
  const count = () => sw.evaluate(async () => (await chrome.tabs.query({})).length);
  const before = await count();
  const snap = await mcp.call('fl_open', { url: site.url + '/search?q=asked', browser: 'chromium', text: 0 });
  assert.match(snap, /URL: .*\/search\?q=asked/);
  assert.equal(await count(), before, 'no new tab, no new window');
  assert.match(own.url(), /\/search\?q=asked/, 'the user\'s own tab went to the page asked for');
  await mcp.call('fl_release', { tab: /Tab (t\d+)/.exec(snap)[1] });
  await own.close();
});

test('fl_open never takes a tab of another site whose address merely mentions the one asked for', async () => {
  // localhost is another site than 127.0.0.1, even on the same server.
  const decoy = await ctx.newPage();
  await decoy.goto(site.url.replace('127.0.0.1', 'localhost') + '/details?next=' + encodeURIComponent(site.url) + '&raw=' + site.url + '/search');
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_open', { url: site.url + '/search', browser: 'chromium', text: 0 }))[1];
  assert.match(decoy.url(), /^http:\/\/localhost/, 'the other site\'s tab was left alone');
  await mcp.call('fl_close', { tab });
  await decoy.close();
});

test('a new tab goes to the window that already holds the site, never to a new window', async () => {
  // The user has the site open in a second window, in a tab another agent already drives (so it is not taken).
  const other = await sw.evaluate(async (u) => (await chrome.windows.create({ focused: false, url: u + '/details' })).id, site.url);
  await waitFor(async () => (await sw.evaluate(async (w) => (await chrome.tabs.query({ windowId: w }))[0]?.url, other))?.includes('/details'));
  const busy = await sw.evaluate(async (w) => { const [t] = await chrome.tabs.query({ windowId: w }); await attach(t.id); return t.id; }, other);
  const windows = () => sw.evaluate(async () => (await chrome.windows.getAll({ windowTypes: ['normal'] })).length);
  const before = await windows();
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_open', { url: site.url + '/search', browser: 'chromium', text: 0 }))[1];
  assert.equal(await windows(), before);
  const where = await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u + '/search' })).map((t) => t.windowId), site.url);
  assert.deepEqual(where, [other]);
  await mcp.call('fl_close', { tab });
  await sw.evaluate(async ({ w, t }) => { await detach(t); await chrome.windows.remove(w); }, { w: other, t: busy });
});

test('fl_capture_secret puts a token a page shows once straight into the vault, never in a reply', async () => {
  // Fake values, built at run time (no credential-looking string in the repository).
  const token = 'github_pat_' + '11AAAA0000' + 'b'.repeat(72);
  const other = 'github_pat_' + '22CCCC1111' + 'd'.repeat(72);
  const page = await ctx.newPage();
  await page.goto(`${site.url}/token-created?t=${token}`);
  // A tab the agent already drives on that site: sealed once the secret is captured.
  const own = /Tab (t\d+)/.exec(await mcp.call('fl_adopt', { url: '/token-created', browser: 'chromium', text: 0 }))[1];
  // The test site is not github.com: a known kind is only taken on the site that issues it, and every miss reads the same.
  await assert.rejects(mcp.call('fl_capture_secret', { browser: 'chromium', url: '/token-created', kind: 'github', to: 'mcphub:X' }), /Nothing captured \(or not confirmed by the user\): no single github secret on an open github\.com page matching that address/);
  // Any other kind: a literal prefix, and the user's click.
  const confirm = async (call, answer = '#allow') => {
    const asked = ctx.waitForEvent('page', (p) => p.url().includes('/confirm.html'));
    const pending = mcp.call('fl_capture_secret', call);
    pending.catch(() => { /* checked by the caller */ });
    const win = await asked;
    await win.waitForSelector(`${answer}:not([disabled])`);
    const title = await win.textContent('h1');
    const details = await win.textContent('dl');
    // The window's title says what it asks.
    const windowTitle = await win.title();
    await answerAndClose(win, answer);
    return { pending, title, details, windowTitle };
  };
  const first = await confirm({ browser: 'chromium', url: '/token-created', kind: 'prefix', prefix: 'github_pat_', to: 'mcphub:ideekdo/GITHUB_TOKEN' });
  assert.match(first.title, /capture a secret/);
  assert.match(first.windowTitle, /capture a secret/);
  assert.match(first.details, /^Website.*Secret.*Stored/s);
  assert.ok(!first.details.includes('replacing'));
  const out = await first.pending;
  assert.match(out, /Captured a secret from 127\.0\.0\.1 \(93 characters, starts with github_pat_\) into McpHub vault of ideekdo as GITHUB_TOKEN/);
  assert.ok(!out.includes(token));
  const [entry] = stored();
  assert.deepEqual(entry.args, ['vault', 'set', '--tenant', 'ideekdo', 'GITHUB_TOKEN']);
  assert.equal(entry.input, token, 'the value went on standard input only');
  // The tab already driven on that site refuses scripts until it changes page.
  const sealed = await mcp.expectError('fl_extract', { tab: own, js: 'return document.querySelector("code").textContent' });
  assert.match(sealed, /Blocked: this page holds a password, code or secret Rocketwright filled or captured/);
  assert.match(await mcp.expectError('fl_devtools', { tab: own, action: 'styles', selector: 'body' }), /Blocked: this page holds/);
  assert.ok(!sealed.includes(token));
  await mcp.call('fl_release', { tab: own });
  // A tab of that site the agent takes over afterwards is sealed too, and so is its next page for a few minutes; the value is masked anyway.
  const again = /Tab (t\d+)/.exec(await mcp.call('fl_adopt', { url: '/token-created', browser: 'chromium', text: 0 }))[1];
  assert.match(await mcp.expectError('fl_extract', { tab: again, js: 'return 1' }), /Blocked: this page holds a password, code or secret/);
  await mcp.call('fl_act', { tab: again, actions: [{ do: 'goto', url: `${site.url}/token-created?t=${token}` }] });
  assert.ok(!(await mcp.expectError('fl_extract', { tab: again, js: 'return document.querySelector("code").textContent' })).includes(token));
  assert.ok(!(await mcp.call('fl_snapshot', { tab: again })).includes(token));
  await mcp.call('fl_release', { tab: again });

  // Two different tokens on the page: nothing is captured rather than the wrong one, with the same message as any miss.
  await page.goto(`${site.url}/token-created?t=${token}&t=${other}`);
  await assert.rejects(mcp.call('fl_capture_secret', { browser: 'chromium', url: '/token-created', kind: 'prefix', prefix: 'github_pat_', to: 'mcphub:X' }), /Nothing captured \(or not confirmed by the user\): no single such secret on an open page matching that address/);
  // A value the page does not show (hidden field, password field, hidden element) is never taken.
  await page.goto(`${site.url}/token-created?h=${other}`);
  await assert.rejects(mcp.call('fl_capture_secret', { browser: 'chromium', url: '/token-created', kind: 'prefix', prefix: 'github_pat_', to: 'mcphub:X' }), /Nothing captured/);
  await page.goto(`${site.url}/token-created?t=${token}&t=${other}`);
  // The query string of a tab is never matched (it can hold codes).
  await assert.rejects(mcp.call('fl_capture_secret', { browser: 'chromium', url: 'token-created?t=', kind: 'prefix', prefix: 'github_pat_', to: 'mcphub:X' }), /Nothing captured/);
  // A free pattern is not accepted, only known kinds or a literal prefix.
  await assert.rejects(mcp.call('fl_capture_secret', { browser: 'chromium', url: '/token-created', kind: 'prefix', prefix: '.*', to: 'mcphub:X' }), /prefix: the literal start of the secret/);
  await assert.rejects(mcp.call('fl_capture_secret', { browser: 'chromium', url: '/token-created', kind: 'prefix', prefix: 'github_pat', to: 'mcphub:X' }), /ending in "_" or "-"/);
  // No clipboard: an agent could paste it where it reads it.
  await assert.rejects(mcp.call('fl_capture_secret', { browser: 'chromium', url: '/token-created', kind: 'prefix', prefix: 'github_pat_', to: 'clipboard' }), /No clipboard/);
  // Turned off by the user.
  await page.goto(`${site.url}/token-created?t=${token}`);
  await sw.evaluate(() => chrome.storage.local.set({ fillSettings: { capture: false } }));
  await assert.rejects(mcp.call('fl_capture_secret', { browser: 'chromium', url: '/token-created', kind: 'prefix', prefix: 'github_pat_', to: 'mcphub:X' }), /capturing secrets shown on a page is turned off/);
  await sw.evaluate(() => chrome.storage.local.set({ fillSettings: {} }));
  // Replacing a name the vault already holds is said to the user, and a refusal stores nothing.
  const count = stored().length;
  const replace = await confirm({ browser: 'chromium', url: '/token-created', kind: 'prefix', prefix: 'github_pat_', to: 'mcphub:EXISTING_TOKEN' }, '#deny');
  assert.match(replace.details, /replacing McpHub vault as EXISTING_TOKEN/);
  // A refusal reads the same as a miss: it does not tell the agent such a secret was there.
  await assert.rejects(replace.pending, /Nothing captured \(or not confirmed by the user\): no single such secret/);
  assert.equal(stored().length, count);
  // Questions turned off by the user, in the extension: even a replacement goes ahead without a window.
  const windows = [];
  const onPage = (p) => { if (p.url().includes('/confirm.html')) windows.push(p); };
  ctx.on('page', onPage);
  await sw.evaluate(() => chrome.storage.local.set({ fillSettings: { askSecrets: false } }));
  const silent = await mcp.call('fl_capture_secret', { browser: 'chromium', url: '/token-created', kind: 'prefix', prefix: 'github_pat_', to: 'mcphub:EXISTING_TOKEN' });
  assert.match(silent, /Captured a secret from 127\.0\.0\.1/);
  assert.equal(stored().length, count + 1);
  assert.deepEqual(windows, [], 'no question asked');
  // McpHub said it saved, but its vault does not list the name (a sandbox kept the write out): an error, never "Captured".
  await assert.rejects(mcp.call('fl_capture_secret', { browser: 'chromium', url: '/token-created', kind: 'prefix', prefix: 'github_pat_', to: 'mcphub:DROP_TOKEN' }),
    /McpHub answered that it saved DROP_TOKEN, but its vault does not list it: nothing was stored/);
  ctx.off('page', onPage);
  await sw.evaluate(() => chrome.storage.local.set({ fillSettings: {} }));
  await page.close();
});

test('fl_paste_secret types a vault secret into a field after the user\'s click, never into the agent\'s view', async () => {
  const page = await ctx.newPage();
  await page.goto(`${site.url}/paste-form`);
  const snap = await mcp.call('fl_adopt', { url: '/paste-form', browser: 'chromium', text: 0 });
  const tab = /Tab (t\d+)/.exec(snap)[1];
  const key = refOf(snap, /password "API key"$/);
  const ask = async (args, answer) => {
    const asked = ctx.waitForEvent('page', (p) => p.url().includes('/confirm.html'));
    const pending = mcp.call('fl_paste_secret', { tab, ...args });
    pending.catch(() => { /* checked below */ });
    const win = await asked;
    await win.waitForSelector(`${answer}:not([disabled])`);
    const shown = { title: await win.textContent('h1'), details: await win.textContent('dl') };
    await answerAndClose(win, answer);
    return { pending, ...shown };
  };
  // Refused by the user: nothing is read from the vault, nothing typed.
  const no = await ask({ ref: key, from: 'mcphub:EXISTING_TOKEN' }, '#deny');
  assert.match(no.title, /paste a secret from your vault/);
  assert.match(no.details, /127\.0\.0\.1.*McpHub vault as EXISTING_TOKEN.*into the password field the page calls "API key"/s);
  await assert.rejects(no.pending, /Refused by the Rocketwright extension in chromium: the user declined/);
  assert.equal(await page.evaluate(() => document.querySelector('[name=key]').value), '');
  // Allowed: typed and submitted, and the agent only learns the length.
  const yes = await ask({ ref: key, from: 'mcphub:EXISTING_TOKEN', submit: true }, '#allow');
  const out = await yes.pending;
  assert.match(out, /Pasted the secret from McpHub vault as EXISTING_TOKEN into "API key" on 127\.0\.0\.1 \(\d+ characters\), confirmed by the user/);
  assert.ok(!out.includes(vaultValue));
  assert.equal(await page.evaluate(() => window.savedKey), vaultValue);
  // The page is closed to scripts and screenshots, and the value is masked anyway.
  assert.match(await mcp.expectError('fl_extract', { tab, js: 'return window.savedKey' }), /Blocked: this page holds a password, code or secret/);
  // Not a field the user can see and edit, a missing name, a tab where the agent ran a script: refused before asking.
  await page.goto(`${site.url}/paste-form`);
  await assert.rejects(mcp.call('fl_paste_secret', { tab, selector: 'button', from: 'mcphub:EXISTING_TOKEN' }), /only goes into a text, password or text area field/);
  await assert.rejects(mcp.call('fl_paste_secret', { tab, label: 'Email', from: 'mcphub:EXISTING_TOKEN' }), /only goes into a text, password or text area field/);
  // A form sent to another site, or by GET with Enter pressed: the value would leave the page or land in the address.
  await assert.rejects(mcp.call('fl_paste_secret', { tab, label: 'Other site', from: 'mcphub:EXISTING_TOKEN' }), /form is sent to another site/);
  await assert.rejects(mcp.call('fl_paste_secret', { tab, label: 'Search', from: 'mcphub:EXISTING_TOKEN', submit: true }), /form is sent to another site, or by GET with submit/);
  await assert.rejects(mcp.call('fl_paste_secret', { tab, label: 'API key', from: 'clipboard' }), /from: "mcphub:NAME"/);
  // A 1Password vault the user excluded is not read, even with a click.
  await sw.evaluate(() => chrome.storage.local.set({ fillSettings: { vaultsDeny: ['Clients'] } }));
  await assert.rejects(mcp.call('fl_paste_secret', { tab, label: 'API key', from: '1password:clients/Deploy key' }), /the vault "clients" is not one Rocketwright may use/);
  await sw.evaluate(() => chrome.storage.local.set({ fillSettings: {} }));
  // The site stays sealed a few minutes after the paste: the next page may show the secret again.
  assert.match(await mcp.expectError('fl_extract', { tab, js: 'return 1' }), /Blocked: this page holds a password, code or secret/);
  // Questions turned off by the user, in the extension: the paste goes ahead without a window, and says so.
  const quiet = await ctx.newPage();
  await quiet.goto(`${site.url}/paste-form?quiet=1`);
  const quietTab = /Tab (t\d+)/.exec(await mcp.call('fl_adopt', { url: '/paste-form?quiet=1', browser: 'chromium', text: 0 }))[1];
  const asked = [];
  const onAsk = (p) => { if (p.url().includes('/confirm.html')) asked.push(p); };
  ctx.on('page', onAsk);
  await sw.evaluate(() => chrome.storage.local.set({ fillSettings: { askSecrets: false } }));
  const pasted = await mcp.call('fl_paste_secret', { tab: quietTab, label: 'API key', from: 'mcphub:EXISTING_TOKEN' });
  assert.match(pasted, /Pasted the secret .* not asked \(the user turned questions off\)/);
  assert.ok(!pasted.includes(vaultValue));
  assert.equal(await quiet.evaluate(() => document.querySelector('[name=key]').value), vaultValue);
  assert.deepEqual(asked, [], 'no question asked');
  ctx.off('page', onAsk);
  await sw.evaluate(() => chrome.storage.local.set({ fillSettings: {} }));
  await mcp.call('fl_release', { tab: quietTab });
  await quiet.close();
  // An older McpHub printed "NAME = value": that line is never typed into the field.
  const old = await ctx.newPage();
  await old.goto(`${site.url.replace('127.0.0.1', 'localhost')}/paste-form`);
  const oldTab = /Tab (t\d+)/.exec(await mcp.call('fl_adopt', { url: 'localhost', browser: 'chromium', text: 0 }))[1];
  const asked2 = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('confirm.html') });
  const pending2 = mcp.call('fl_paste_secret', { tab: oldTab, label: 'API key', from: 'mcphub:OLD_FORMAT' });
  pending2.catch(() => {});
  const win2 = await asked2;
  await win2.waitForSelector('#allow:not([disabled])');
  await answerAndClose(win2, '#allow');
  await assert.rejects(pending2, /McpHub printed the name with the value \(an older McpHub\): update it, then try again\. Nothing was pasted/);
  assert.equal(await old.evaluate(() => document.querySelector('[name=key]').value), '');
  await mcp.call('fl_release', { tab: oldTab });
  await old.close();
  // Elsewhere, once the agent ran a script in the tab, no paste.
  await mcp.call('fl_act', { tab, actions: [{ do: 'goto', url: site.url.replace('127.0.0.1', 'localhost') + '/paste-form' }], snapshot: false });
  assert.match(await mcp.call('fl_extract', { tab, js: 'return 1' }), /-> 1/);
  await assert.rejects(mcp.call('fl_paste_secret', { tab, label: 'API key', from: 'mcphub:EXISTING_TOKEN' }), /Refused: you ran JavaScript in this tab/);
  await mcp.call('fl_release', { tab });
  await page.close();
});

test('diagnostics via the extension: only page counters and CSS, no CPU profile or extension access', async t => {
  const page = await ctx.newPage();
  t.after(() => page.close());
  await page.goto(`${site.url.replace('127.0.0.1', 'localhost')}/env`);
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_adopt', { url: '/env', browser: 'chromium', text: 0 }))[1];
  const inspect = async (action, options = {}) => JSON.parse(await mcp.call('fl_devtools', { tab, action, ...options }));
  assert.equal((await inspect('memory')).baseline, true);
  await page.evaluate(() => document.body.append(document.createElement('span')));
  assert.equal((await inspect('memory')).delta.elements, 1);
  assert.equal((await inspect('styles', { selector: 'body' })).computed.display, 'block');
  assert.equal((await inspect('performance', { durationMs: 120 })).source, 'page');
  await assert.rejects(inspect('performance', { profile: true }), /dedicated browser/);
  await assert.rejects(inspect('extensions'), /owner of a test browser/);
  await mcp.call('fl_release', { tab });
});

test('emulation in the user\'s browser goes through the extension, and the tab gets its own look back when released', async () => {
  const page = await ctx.newPage();
  // Another host than the one the capture and paste tests sealed for a few minutes.
  await page.goto(`${site.url.replace('127.0.0.1', 'localhost')}/env`);
  const env = () => page.evaluate(() => JSON.parse(window.env()));
  const before = await env();
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_adopt', { url: '/env', browser: 'chromium', text: 0 }))[1];
  assert.match(await mcp.call('fl_emulate', { tab, device: 'Pixel 7', colorScheme: 'dark' }), /Emulating Pixel 7/);
  // Chrome keeps the time zone from extensions: said plainly, with where it works.
  await assert.rejects(mcp.call('fl_emulate', { tab, timezone: 'America/New_York' }), /Chrome does not let an extension change this in your own browser.*dedicated browser/);
  const now = await env();
  assert.equal(now.dark, true);
  assert.match(now.ua, /Android/);
  const pdf = await mcp.call('fl_pdf', { tab, name: 'env-user-browser' });
  assert.match(pdf, /PDF saved: .*env-user-browser\.pdf/);
  await mcp.call('fl_release', { tab });
  const after = await env();
  assert.deepEqual([after.tz, after.dark, after.ua], [before.tz, before.dark, before.ua]);
  // The phone screen is gone (the test browser's own window size, not the size its test harness forced, comes back).
  assert.equal(now.width, 412);
  assert.notEqual(after.width, 412);
  assert.equal(after.touch, before.touch);
  await page.close();
});

test('network rules, a trace and a video work in the user\'s browser, and the trace leaves out page copies and network there', async () => {
  const page = await ctx.newPage();
  await page.goto(`${site.url.replace('127.0.0.1', 'localhost')}/stock`);
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_adopt', { url: '/stock', browser: 'chromium', text: 0 }))[1];
  const load = async () => {
    await mcp.call('fl_act', { tab, actions: [{ do: 'click', selector: '#load' }, { do: 'wait', network: true, ms: 8000 }], snapshot: false });
    return page.locator('#out').textContent();
  };
  assert.match(await mcp.call('fl_trace', { tab, action: 'start', name: 'user-browser' }), /every action with a picture before and after \(no page copy or network log/);
  assert.match(await mcp.call('fl_video', { tab, action: 'start', actions: false }), /Filming tab: \d+x\d+\. fl_video stop/);
  await mcp.call('fl_mock', { tab, action: 'respond', url: '/api/stock', body: '{"left":0}' });
  assert.match(await load(), /^200 \{"left":0\}/);
  const zip = /Trace saved: (.*\.zip) \(/.exec(await mcp.call('fl_trace', { tab, action: 'stop' }))[1];
  assert.equal(readFileSync(zip).subarray(0, 2).toString(), 'PK');
  // No page copy, no network log: they would hold the user's cookies.
  const files = zipEntries(zip);
  assert.equal(files.get('trace.network').length, 0, 'no network entry in a trace of the user\'s browser');
  assert.ok(!files.get('trace.trace').includes('frame-snapshot'), 'no page copy in a trace of the user\'s browser');
  assert.ok(files.get('trace.trace').includes('"type":"before"'), 'the actions are in it');
  const filmed = await mcp.call('fl_release', { tab });
  assert.match(filmed, /released: still open in the browser, no longer driven\. Video saved: .*\.webm/);
  // Released: the rule went with it, the real API answers the user.
  await page.click('#load');
  await page.waitForFunction(() => /left":12/.test(document.getElementById('out').textContent));
  await page.close();
});

test('a trace is saved when the user closes the last tab it recorded', async () => {
  const page = await ctx.newPage();
  await page.goto(`${site.url.replace('127.0.0.1', 'localhost')}/stock`);
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_adopt', { url: '/stock', browser: 'chromium', text: 0 }))[1];
  await mcp.call('fl_trace', { tab, action: 'start', name: 'closed-by-user' });
  await page.close();
  await new Promise((r) => setTimeout(r, 1500));
  const page2 = await ctx.newPage();
  await page2.goto(`${site.url.replace('127.0.0.1', 'localhost')}/rows`);
  const other = /Tab (t\d+)/.exec(await mcp.call('fl_adopt', { url: '/rows', browser: 'chromium', text: 0 }))[1];
  assert.match(await mcp.call('fl_trace', { tab: other, action: 'stop' }), /The trace stopped when its last tab closed\. Trace saved: .*closed-by-user/);
  await assert.rejects(mcp.call('fl_trace', { tab: other, action: 'stop' }), /No trace is running/);
  await mcp.call('fl_release', { tab: other });
  await page2.close();
});

test('the settings page sets the bank, payment and crypto rule, and keeps it when another setting changes', async () => {
  const saved = async () => (await sw.evaluate(() => chrome.storage.local.get('fillSettings'))).fillSettings || {};
  await sw.evaluate(() => chrome.storage.local.remove('fillSettings'));
  const page = await ctx.newPage();
  await page.goto(`chrome-extension://${new URL(sw.url()).host}/options.html`);
  // A new installation: blocked, so the question has nothing to ask about.
  assert.equal(await page.isChecked('#sensitiveFill'), false);
  assert.equal(await page.isDisabled('#sensitiveAsk'), true);
  // A value the extension does not know is blocked there, and shown as blocked here.
  await sw.evaluate(() => chrome.storage.local.set({ fillSettings: { sensitive: 'weird' } }));
  await page.reload();
  assert.equal(await page.isChecked('#sensitiveFill'), false);
  await sw.evaluate(() => chrome.storage.local.remove('fillSettings'));
  await page.reload();
  await page.click('#sensitiveFill');
  await waitFor(async () => (await saved()).sensitive === 'allow');
  await page.click('#sensitiveAsk');
  await waitFor(async () => (await saved()).sensitive === 'ask');
  await page.fill('#sensitiveOpen', 'https://www.Stripe.com/login\nnot a site');
  await page.fill('#sensitiveSites', 'mybank.example');
  await page.click('h1');
  await waitFor(async () => (await saved()).sensitiveSites?.[0] === 'mybank.example');
  assert.deepEqual((await saved()).sensitiveOpen, ['stripe.com']);
  // Another switch saves the whole page: the rule stays as the user set it.
  await page.click('#totp');
  await waitFor(async () => (await saved()).totp === false);
  assert.equal((await saved()).sensitive, 'ask');
  await page.click('#sensitiveFill');
  await waitFor(async () => (await saved()).sensitive === 'block');
  // A change without a real press (an app driving the accessibility tree) is undone.
  await page.waitForTimeout(2300);
  await page.evaluate(() => { const box = document.getElementById('sensitiveFill'); box.checked = true; box.dispatchEvent(new Event('change', { bubbles: true })); });
  await waitFor(async () => !(await page.isChecked('#sensitiveFill')));
  assert.equal((await saved()).sensitive, 'block');
  await page.close();
  await sw.evaluate(() => chrome.storage.local.remove('fillSettings'));
});

test('browser and extension pages, the settings included, are never driven', async () => {
  const settingsPage = `chrome-extension://${new URL(sw.url()).host}/options.html`;
  await assert.rejects(mcp.call('fl_open', { url: settingsPage, browser: 'chromium' }), /never opens browser or extension pages/);
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_open', { url: site.url, browser: 'chromium', text: 0 }))[1];
  assert.match(await mcp.expectError('fl_act', { tab, actions: [{ do: 'goto', url: 'chrome://settings' }] }), /never opens browser or extension pages/);
  assert.doesNotMatch(await mcp.call('fl_tabs'), /chrome:\/\/settings/);
  await mcp.call('fl_close', { tab });
});

test('agent drives the browser through the extension', async () => {
  const snap = await mcp.call('fl_open', { url: site.url });
  const tab = /Tab (t\d+)/.exec(snap)[1];
  assert.match(snap, /Parking permit/);
  const out = await mcp.call('fl_act', {
    tab,
    actions: [
      { do: 'fill', ref: refOf(snap, /Plate/), value: 'EXT-1' },
      { do: 'check', ref: refOf(snap, /checkbox/) },
      { do: 'click', role: 'button', name: 'Continue' },
      { do: 'click', selector: '[data-testid=confirm]' },
      { do: 'wait', text: 'active' },
    ],
  });
  assert.match(out, /Ticket T\d+ active/);
  assert.equal(site.orders.at(-1).plate, 'EXT-1');
  // The tab really lives in the user's browser.
  assert.ok(ctx.pages().some((p) => p.url().includes('/details')));
  await mcp.call('fl_close', { tab });
});

test('teach by demonstration, then replay with a variable', async () => {
  const page = await ctx.newPage();
  await page.goto(site.url);
  const started = await sw.evaluate(async (url) => {
    const tab = (await chrome.tabs.query({ url: url + '/*' })).sort((a, b) => b.id - a.id)[0];
    return startDemo('demo-permit', tab);
  }, site.url);
  assert.match(started, /Recording "demo-permit" started/);
  await page.waitForTimeout(200);

  // The human does the task by hand.
  await page.click('input[name=plate]');
  await page.keyboard.type('HUMAN-1');
  await page.click('input[type=checkbox]');
  await page.click('button[type=submit]');
  await page.click('[data-testid=confirm]');
  await page.waitForSelector('#done');
  assert.equal(site.orders.at(-1).plate, 'HUMAN-1');

  const saved = await sw.evaluate(() => stopDemo());
  assert.match(saved, /Flow "demo-permit" saved: 4 steps/);
  const flow = JSON.parse(await mcp.call('fl_flow', { name: 'demo-permit' }));
  assert.deepEqual(flow.steps.map((s) => s.do), ['fill', 'check', 'click', 'click']);
  assert.equal(flow.steps[0].value, 'HUMAN-1');

  assert.match(await mcp.call('fl_flow_set_var', { name: 'demo-permit', step: 0, var: 'plate' }), /\{\{plate\}\}/);
  const run = await mcp.call('fl_run', { name: 'demo-permit', vars: { plate: 'REPLAY-9' } });
  assert.match(run, /^OK "demo-permit"/);
  assert.equal(site.orders.at(-1).plate, 'REPLAY-9');
  await page.close();
});

test('passwords are never recorded', async () => {
  const page = await ctx.newPage();
  await page.goto('data:text/html,<input type=password id=p><button>Go</button>');
  await page.goto(site.url);
  await sw.evaluate(async (url) => {
    const tab = (await chrome.tabs.query({ url: url + '/*' })).sort((a, b) => b.id - a.id)[0];
    return startDemo('demo-secret', tab);
  }, site.url);
  await page.waitForTimeout(200);
  await page.evaluate(() => {
    const i = document.createElement('input'); i.type = 'password'; i.id = 'pw'; document.body.prepend(i);
  });
  await page.click('#pw');
  await page.keyboard.type('hunter2');
  await page.click('input[type=checkbox]');
  await sw.evaluate(() => stopDemo());
  const flow = await mcp.call('fl_flow', { name: 'demo-secret' });
  assert.doesNotMatch(flow, /hunter2/);
  await page.close();
});

test('upload, dialogs and coordinate clicks work through the extension too', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fl-ext-up-'));
  const file = join(dir, 'releve.csv');
  writeFileSync(file, 'abc');
  const up = await mcp.call('fl_open', { url: site.url + '/upload', text: 0 });
  const upTab = /Tab (t\d+)/.exec(up)[1];
  assert.match(await mcp.call('fl_act', { tab: upTab, actions: [{ do: 'upload', selector: '#file', files: [file] }] }), /Got releve\.csv:3/);
  assert.match(await mcp.call('fl_act', { tab: upTab, diff: false, actions: [{ do: 'upload', ref: refOf(up, /Choose files/), files: [file] }] }), /Got releve\.csv:3/);
  await mcp.call('fl_close', { tab: upTab });

  const dlg = await mcp.call('fl_open', { url: site.url + '/dialogs', text: 0 });
  const dlgTab = /Tab (t\d+)/.exec(dlg)[1];
  const accepted = await mcp.call('fl_act', { tab: dlgTab, actions: [{ do: 'dialog', accept: true }, { do: 'click', role: 'button', name: 'Delete' }] });
  assert.match(accepted, /Deleted/);
  await mcp.call('fl_close', { tab: dlgTab });

  const cv = await mcp.call('fl_open', { url: site.url + '/canvas', text: 0 });
  const cvTab = /Tab (t\d+)/.exec(cv)[1];
  assert.match(await mcp.call('fl_act', { tab: cvTab, actions: [{ do: 'mouse', x: 150, y: 230 }] }), /Hit 150,230/);
  await mcp.call('fl_close', { tab: cvTab });
});
