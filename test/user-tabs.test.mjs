// The tabs the user already has open, and the tabs a click opens: listed with an id the agent adopts directly, and a
// tab opened by the agent's click (target=_blank, window.open) driven at once.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { startFixture } from './fixture.mjs';
import { connect, testEnv } from './helpers.mjs';

const extPath = new URL('../extension', import.meta.url).pathname;
let site, mcp, ctx, sharedConfig;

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
  const userDataDir = mkdtempSync(join(tmpdir(), 'rocketwright-tabs-'));
  const env = testEnv({
    ROCKETWRIGHT_MODE: 'extension', ROCKETWRIGHT_RELAY_PORT: String(await freePort()), ROCKETWRIGHT_TOKEN: 'tabs-' + Math.random().toString(36).slice(2),
    ROCKETWRIGHT_RELAY: 'on', ROCKETWRIGHT_PAIRING: 'on', ROCKETWRIGHT_PAIRING_DIRS: userDataDir,
  });
  sharedConfig = join(env.ROCKETWRIGHT_HOME, 'shared-windows.json');
  mcp = await connect(env);
  ctx = await chromium.launchPersistentContext(userDataDir, {
    headless: true,
    ...(process.env.ROCKETWRIGHT_CHROME ? { executablePath: process.env.ROCKETWRIGHT_CHROME } : { channel: 'chromium' }),
    args: [`--disable-extensions-except=${extPath}`, `--load-extension=${extPath}`],
  });
  await waitFor(async () => /chromium: Extension connected/.test(await mcp.call('fl_extension')));
});

after(async () => {
  await ctx?.close();
  await mcp?.client.close();
  site?.server.close();
});

test('fl_tabs all lists the user\'s open tabs with an id, and fl_adopt takes one by that id', async () => {
  const mine = await ctx.newPage();
  await mine.goto(site.url + '/search?user=1');
  assert.equal(await mcp.call('fl_tabs'), 'No tabs.');
  const listed = await mcp.call('fl_tabs', { all: true });
  assert.match(listed, /^Driven by you: none\.$/m);
  const line = listed.split('\n').find((l) => / Search$/.test(l));
  assert.ok(line, listed);
  assert.match(line, new RegExp(`^  (?:tab \\d+ )?#(\\d+) "[^"]+" window W\\d+(?: "[^"]+")?: ${site.url.replace(/[.]/g, '\\.')}  Search$`));
  assert.match(listed, /fl_adopt \{number:<tab number>\}, \{browser:"<name>", id:<#id>\}/);
  const id = Number(/#(\d+)/.exec(line)[1]);
  await assert.rejects(mcp.call('fl_adopt', { browser: 'chromium', id, url: '/search' }), /Give number, url, id or name/);
  const snap = await mcp.call('fl_adopt', { browser: 'chromium', id, text: 0 });
  assert.match(snap, /^Tab (t\d+) \[chromium\]\nWhere: chromium, window \d+(?: "[^"]+")? \(id W\d+\), (?:tab \d+ "[^"]+" \(\d+ from the left\)|tab \d+ from the left "[^"]+")\nURL: .*\/search\?user=1/);
  const tab = /Tab (t\d+)/.exec(snap)[1];
  const after = await mcp.call('fl_tabs', { browser: 'chromium' });
  assert.match(after, new RegExp(`Driven by you:\\n  ${tab}  \\[chromium\\]  .*\\/search\\?user=1`));
  assert.match(after, /#\d+ "[^"]+" window W\d+(?: "[^"]+")?: .*  Search  \[driven\]/);
  // Asked for again by the conversation that drives it: the same tab, not a second one.
  assert.match(await mcp.call('fl_adopt', { browser: 'chromium', id, text: 0 }), new RegExp(`^Tab ${tab} \\[chromium\\]`));
  await mcp.call('fl_release', { tab });
  await mine.close();
});

test('a tab the user gives from the popup is listed first, taken with fl_adopt offered, and a blocked site needs their confirmation', async () => {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const tabIdOf = (url) => sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, url);
  const offer = (id, confirmed) => sw.evaluate(([i, c]) => offerTab(i, c), [id, confirmed]);
  const settings = (v) => sw.evaluate((s) => chrome.storage.local.set({ adoptSettings: s }), v);
  await assert.rejects(mcp.call('fl_adopt', { offered: true }), /No tab is offered\. Ask the user to click "Give this tab to my agent"/);

  // Only the popup's own page may offer: a content script (it has a tab) or another extension page may not.
  const popupUrl = await sw.evaluate(() => chrome.runtime.getURL('popup.html'));
  assert.deepEqual(await sw.evaluate((u) => [
    fromPopup({ id: chrome.runtime.id, url: u }),
    fromPopup({ id: chrome.runtime.id, url: u, tab: { id: 1 } }),
    fromPopup({ id: chrome.runtime.id, url: chrome.runtime.getURL('options.html') }),
    fromPopup({ id: 'another-extension', url: u }),
  ], popupUrl), [true, false, false, false]);

  const other = await ctx.newPage();
  await other.goto(site.url + '/search?other=1');
  const mine = await ctx.newPage();
  await mine.goto(site.url + '/search?offered=1');
  const id = await tabIdOf(site.url + '/search?offered=1');
  const given = await offer(id, false);
  assert.equal(given.offered, true);
  assert.equal(given.host, new URL(site.url).hostname);
  const listed = await mcp.call('fl_tabs', { all: true });
  const first = listed.split('\n').find((l) => /^  .*#\d+/.test(l));
  assert.match(first, new RegExp(`#${id} .*  \\[offered by the user\\]$`));
  assert.match(listed, /take it with fl_adopt \{offered:true\}/);
  const snap = await mcp.call('fl_adopt', { offered: true, text: 0 });
  assert.match(snap, /^Tab (t\d+) \[chromium\]\n[^]*URL: .*\/search\?offered=1/);
  // Taken: the offer is used up.
  assert.doesNotMatch(await mcp.call('fl_tabs', { all: true }), /offered by the user/);
  await mcp.call('fl_release', { tab: /Tab (t\d+)/.exec(snap)[1] });

  // An offer ends after 10 minutes, and when its tab closes.
  await offer(id, false);
  await sw.evaluate(async () => { const { offeredTab } = await chrome.storage.session.get('offeredTab'); await chrome.storage.session.set({ offeredTab: { ...offeredTab, at: Date.now() - 11 * 60 * 1000 } }); });
  await assert.rejects(mcp.call('fl_adopt', { offered: true }), /No tab is offered/);
  const otherId = await tabIdOf(site.url + '/search?other=1');
  await offer(otherId, false);
  await other.close();
  await waitFor(async () => !(await sw.evaluate(() => chrome.storage.session.get('offeredTab'))).offeredTab);

  // A site of the never-taken-over list: the popup asks first, and only the confirmed offer opens it, once.
  await settings({ adoptOpenTabs: true, neverAdopt: [new URL(site.url).hostname] });
  try {
    assert.deepEqual(await offer(id, false), { confirm: new URL(site.url).hostname });
    await assert.rejects(mcp.call('fl_adopt', { offered: true }), /No tab is offered/);
    await assert.rejects(mcp.call('fl_adopt', { browser: 'chromium', id }), /never take over/);
    assert.equal((await offer(id, true)).offered, true);
    // A pasted line names the tab by browser and #id: that same offer is what lets it through.
    const taken = await mcp.call('fl_adopt', { browser: 'chromium', id, text: 0 });
    assert.match(taken, /URL: .*\/search\?offered=1/);
    const tab = /Tab (t\d+)/.exec(taken)[1];
    await mcp.call('fl_release', { tab });
    await assert.rejects(mcp.call('fl_adopt', { browser: 'chromium', id }), /never take over/);
    // Confirmed for one site only: the tab gone to another site of the list is refused.
    await settings({ adoptOpenTabs: true, neverAdopt: [new URL(site.url).hostname, 'localhost'] });
    await offer(id, true);
    await mine.goto(site.url.replace('127.0.0.1', 'localhost') + '/search?moved=1');
    await assert.rejects(mcp.call('fl_adopt', { offered: true }), /did not confirm giving it to an agent/);
  } finally {
    await settings({ adoptOpenTabs: true, neverAdopt: [] });
    await sw.evaluate(() => withdrawOffer());
    await mine.close();
  }
});

test('one click reaches a waiting profile, once, without a second agent request', async (t) => {
  const sw = ctx.serviceWorkers()[0];
  const mine = await ctx.newPage();
  const url = site.url + '/search?live=1';
  await mine.goto(url);
  const id = await sw.evaluate(async u => (await chrome.tabs.query({})).find(tab => tab.url === u).id, url);
  const waiting = () => sw.evaluate(async () => (await chrome.storage.session.get('offerTarget')).offerTarget);
  const args = { browser: 'chromium', offered: true, waitMs: 8000, text: 0 };
  try {
    await assert.rejects(mcp.call('fl_adopt', { offered: true, waitMs: 20 }), /named browser/);
    await assert.rejects(mcp.call('fl_adopt', { ...args, waitMs: 40 }), /wait ended/);
    await waitFor(async () => !(await waiting()));
    const controller = new AbortController();
    const cancelled = mcp.client.callTool({ name: 'fl_adopt', arguments: args }, undefined, { signal: controller.signal });
    await waitFor(waiting);
    controller.abort();
    await assert.rejects(cancelled, /abort|cancel/i);
    await waitFor(async () => !(await waiting()));
    const inFlight = new AbortController();
    const attaching = mcp.client.callTool({ name: 'fl_adopt', arguments: args }, undefined, { signal: inFlight.signal });
    await waitFor(waiting);
    await sw.evaluate(() => {
      const original = targetInfoFor;
      targetInfoFor = async tabId => {
        targetInfoFor = original;
        await new Promise(resolve => { globalThis.finishOffer = resolve; });
        return original(tabId);
      };
    });
    try {
      await sw.evaluate(i => offerTab(i, false), id);
      await waitFor(() => sw.evaluate(() => !!globalThis.finishOffer));
      inFlight.abort();
      await assert.rejects(attaching, /abort|cancel/i);
    } finally {
      await sw.evaluate(() => { globalThis.finishOffer?.(); delete globalThis.finishOffer; });
    }
    await waitFor(async () => !(await waiting()));
    await waitFor(() => sw.evaluate(i => !attached.has(i), id));
    const pending = mcp.call('fl_adopt', args);
    await waitFor(waiting);
    await assert.rejects(mcp.call('fl_adopt', args, { 'com.soflution.mcphub/session': 'other-agent' }), /already waiting/);
    const start = performance.now();
    await sw.evaluate(i => offerTab(i, false), id);
    const snapshot = await pending;
    t.diagnostic('Popup offer to MCP snapshot (ms): ' + Math.round(performance.now() - start));
    assert.ok(snapshot.includes(url));
    await mcp.call('fl_release', { tab: /Tab (t[0-9]+)/.exec(snapshot)[1] });
    await assert.rejects(mcp.call('fl_adopt', { ...args, waitMs: 60 }), /wait ended/);
    await sw.evaluate(i => offerTab(i, false), id);
    assert.deepEqual(await sw.evaluate(() => handle('listTabs', { offersOnly: true }).then(rows => rows.map(row => Object.keys(row).sort()))), [['id', 'offered', 'offeredAt']]);
    const already = await mcp.call('fl_adopt', args);
    assert.ok(already.includes(url));
    await mcp.call('fl_release', { tab: /Tab (t[0-9]+)/.exec(already)[1] });
    const refused = await sw.evaluate(async i => {
      await offerTab(i, false);
      const offer = await currentOffer();
      await withdrawOffer();
      return adoptOpenTab({ tabId: i, offerAt: offer.at });
    }, id);
    assert.match(refused.refused, /withdrawn/);
    await sw.evaluate(i => offerTab(i, false), id);
    await mine.goto(url.replace('127.0.0.1', 'localhost'));
    await assert.rejects(mcp.call('fl_adopt', args), /changed site/);
    assert.equal(await sw.evaluate(i => attached.has(i), id), false);
  } finally {
    await sw.evaluate(() => withdrawOffer());
    await mine.close();
  }
});

test('each tab has a name of its own in its browser, the user can change it, and fl_adopt takes a tab by its name', async () => {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  // A browser with neither a name typed by the user nor a profile name is told so: the popup asks for one.
  assert.equal(await waitFor(async () => (await sw.evaluate(() => chrome.storage.local.get('named'))).named === false), true);
  // Browser pages name a window that shows no site; a new tab page names nothing.
  assert.deepEqual(await sw.evaluate(() => [pageLabel('chrome://extensions/'), pageLabel('brave://settings/search'), pageLabel('chrome://newtab/'), pageLabel('https://www.github.com/x')]),
    ['Extensions', 'Settings', '', 'Github']);
  const a = await ctx.newPage();
  await a.goto(site.url + '/search?first=1');
  const b = await ctx.newPage();
  await b.goto(site.url + '/search?second=1');
  const named = async () => Object.values(await sw.evaluate(async () => {
    const all = await tabNames();
    const tabs = await chrome.tabs.query({});
    return Object.fromEntries(tabs.filter((t) => /first=1|second=1/.test(t.url)).map((t) => [t.url.includes('first') ? 'a' : 'b', all[t.id].name]));
  }));
  const [na, nb] = await named();
  assert.notEqual(na, nb);
  assert.equal(nb, `${na} 2`);
  // The name the user gives wins and must be its own.
  const idB = await sw.evaluate(async () => (await chrome.tabs.query({})).find((t) => t.url.includes('second=1')).id);
  assert.equal(await sw.evaluate((id) => renameTab(id, 'Invoices'), idB), 'Invoices');
  await assert.rejects(sw.evaluate(async () => renameTab((await chrome.tabs.query({})).find((t) => t.url.includes('first=1')).id, 'invoices')), /already named/);
  const listed = await mcp.call('fl_tabs', { all: true });
  assert.match(listed, /#\d+ "Invoices" window W\d+/);
  // A tab name is never a number: "47" would be another tab's number.
  await assert.rejects(sw.evaluate((id) => renameTab(id, '47'), idB), /is a tab number/);
  await assert.rejects(mcp.call('fl_adopt', { browser: 'chromium', name: 'Nope' }), /No tab "Nope" in chromium .*"Invoices"/);
  const snap = await mcp.call('fl_adopt', { browser: 'chromium', name: 'invoices', text: 0 });
  assert.match(snap, /^Tab (t\d+) \[chromium\]\nWhere: chromium, window \d+(?: "[^"]+")? \(id W\d+\), (?:tab \d+ "Invoices" \(\d+ from the left\)|tab \d+ from the left "Invoices")\nURL: .*second=1/);
  await mcp.call('fl_release', { tab: /Tab (t\d+)/.exec(snap)[1] });
  // Cleared, it gets its automatic name back.
  assert.equal(await sw.evaluate((id) => renameTab(id, ''), idB), nb);
  await a.close();
  await b.close();
});

test('each tab has its place in its window as number, shown on its badge, and fl_adopt takes a tab by its number', async () => {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const a = await ctx.newPage();
  await a.goto(site.url + '/search?num=1');
  const b = await ctx.newPage();
  await b.goto(site.url + '/search?num=2');
  const numbers = await waitFor(async () => {
    const got = await sw.evaluate(async () => {
      const { tabNumbers = {} } = await chrome.storage.session.get('tabNumbers');
      const tabs = await chrome.tabs.query({});
      const byUrl = (part) => tabs.find((t) => t.url.includes(part));
      // Its place in its window, from the left: what the user counts.
      const placed = tabs.every((t) => tabNumbers[t.id] === t.index + 1);
      return { a: tabNumbers[byUrl('num=1').id], b: tabNumbers[byUrl('num=2').id], placed, idA: byUrl('num=1').id };
    });
    return got.a && got.b && got.placed ? got : null;
  });
  // The badge shows the tab's number, the tooltip the whole address.
  await waitFor(async () => (await sw.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), numbers.idA)) === String(numbers.a));
  assert.match(await sw.evaluate((id) => chrome.action.getTitle({ tabId: id }), numbers.idA), new RegExp(`^Rocketwright: .* › window \\d+ › tab ${numbers.a}$`));
  const listed = await mcp.call('fl_tabs', { all: true });
  assert.match(listed, new RegExp(`^  tab ${numbers.a} #\\d+ .*num=|^  tab ${numbers.a} #\\d+ "[^"]+" window W\\d+`, 'm'));
  assert.match(listed, /fl_adopt \{number:<tab number>\}/);
  // A browser or a window given with the number must be where the tab is: else nothing is taken.
  await assert.rejects(mcp.call('fl_adopt', { number: numbers.a, window: '99' }), new RegExp(`No tab ${numbers.a} in window 99: nothing was taken`));
  // Every window counts from 1: a number held in two windows is refused without its window, the windows listed.
  const other = await sw.evaluate(async (url) => (await chrome.windows.create({ url, focused: false })).id, site.url + '/search?num=3');
  await waitFor(async () => /Tab 1 is in \d+ windows/.test(await mcp.call('fl_adopt', { number: 1 }).catch((e) => e.message)));
  await assert.rejects(mcp.call('fl_adopt', { number: 1 }), /Tab 1 is in \d+ windows \(each window counts its tabs from 1\): chromium, window \d+.*Nothing was taken: give window/);
  await sw.evaluate((id) => chrome.windows.remove(id), other);
  await assert.rejects(mcp.call('fl_adopt', { number: 9999 }), /No open tab has number 9999/);
  await assert.rejects(mcp.call('fl_adopt', { url: '/search', window: '1' }), /window goes with number only/);
  const win = await sw.evaluate(async (id) => { const t = await chrome.tabs.get(id); return (await windowNames()).find((w) => w.id === t.windowId).key.slice(1); }, numbers.idA);
  const snap = await mcp.call('fl_adopt', { number: numbers.a, browser: 'chromium', window: win, text: 0 });
  assert.match(snap, new RegExp(`^Tab (t\\d+) \\[chromium\\]\\nWhere: chromium, window ${win}(?: "[^"]+")? \\(id W${win}\\), tab ${numbers.a} "[^"]+" \\(\\d+ from the left\\)\\nURL: .*num=1`));
  await mcp.call('fl_release', { tab: /Tab (t\d+)/.exec(snap)[1] });
  // Tab b dragged before tab a: they swap numbers.
  await sw.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    const [ta, tb] = ['num=1', 'num=2'].map((part) => tabs.find((t) => t.url.includes(part)));
    await chrome.tabs.move(tb.id, { windowId: ta.windowId, index: ta.index });
  });
  await waitFor(async () => {
    const now = await sw.evaluate(async () => {
      const { tabNumbers = {} } = await chrome.storage.session.get('tabNumbers');
      const tabs = await chrome.tabs.query({});
      return ['num=1', 'num=2'].map((part) => tabNumbers[tabs.find((t) => t.url.includes(part)).id]);
    });
    return now[0] === numbers.b && now[1] === numbers.a;
  });
  await a.close();
  await b.close();
});

test('a download from a frame of another site is waited for and moved where asked, a download nobody asked for is told, eval reads that frame', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rocketwright-dl-'));
  const inner = site.url.replace('127.0.0.1', 'localhost');
  const page = await ctx.newPage();
  await page.goto(`${site.url}/dl-frame?inner=${encodeURIComponent(inner)}`);
  await page.frameLocator('iframe').locator('#get').waitFor();
  const snap = await mcp.call('fl_adopt', { browser: 'chromium', url: '/dl-frame', text: 0 });
  const tab = /Tab (t\d+)/.exec(snap)[1];
  const full = await mcp.call('fl_snapshot', { tab });
  const refOf = (label) => new RegExp(`\\[(f\\d+:e\\d+)\\][^\\n]*${label}`).exec(full)?.[1];
  assert.ok(refOf('Télécharger') && refOf('Auto'), full);
  // A button with its file field hidden next to it, in the frame of another site: the file goes into that field.
  const upped = await mcp.call('fl_act', { tab, snapshot: false, actions: [{ do: 'upload', ref: refOf('Upload file'), files: [new URL(import.meta.url).pathname] }] });
  assert.doesNotMatch(upped, /FAILED/);
  assert.match(await mcp.call('fl_extract', { tab, frame: 'localhost', js: 'return document.getElementById("got").textContent' }), /#0 eval -> "user-tabs\.test\.mjs"/);
  // One click, one file: where it was asked, under the name asked, whole.
  const out = await mcp.call('fl_act', { tab, snapshot: false, actions: [{ do: 'download', ref: refOf('Télécharger'), dir, filename: 'rapport.bin' }] });
  assert.match(out, new RegExp(`#0 downloaded -> ${join(dir, 'rapport.bin').replace(/[.]/g, '\\.')} \\(12 B, application/octet-stream\\)`));
  assert.deepEqual(readdirSync(dir), ['rapport.bin']);
  assert.equal(readFileSync(join(dir, 'rapport.bin'), 'utf8'), 'FILE-CONTENT');
  // The same name again: the first file is kept, the second gets its own name.
  const again = await mcp.call('fl_act', { tab, snapshot: false, actions: [{ do: 'download', ref: refOf('Télécharger'), dir, filename: 'rapport.bin' }] });
  assert.match(again, /rapport \(2\)\.bin \(12 B/);
  assert.deepEqual(readdirSync(dir).sort(), ['rapport (2).bin', 'rapport.bin']);
  // Refused before the click: nothing is downloaded for nothing.
  const countBefore = (await mcp.call('fl_downloads', { browser: 'chromium', limit: 100 })).split('\n').filter((l) => /complete|running|failed/.test(l)).length;
  await assert.rejects(mcp.call('fl_act', { tab, snapshot: false, actions: [{ do: 'download', ref: refOf('Télécharger'), dir, filename: '../x.bin' }] }), /filename is a file name only/);
  await assert.rejects(mcp.call('fl_act', { tab, snapshot: false, actions: [{ do: 'download', ref: refOf('Télécharger'), dir: '~/.ssh' }] }), /is a hidden folder, never a place for a file from a website/);
  const countAfter = (await mcp.call('fl_downloads', { browser: 'chromium', limit: 100 })).split('\n').filter((l) => /complete|running|failed/.test(l)).length;
  assert.equal(countAfter, countBefore);
  // A plain click that downloads is told, with where the browser saved the file.
  const clicked = await mcp.call('fl_act', { tab, snapshot: false, actions: [{ do: 'click', ref: refOf('Auto') }] });
  assert.match(clicked, /downloaded by the page \(no download step\), saved by the browser: \/.+ \(12 B, /);
  // eval in the frame of the other site, and an expression without return still answers.
  assert.match(await mcp.call('fl_extract', { tab, frame: 'localhost', js: 'document.getElementById("marker").textContent' }), /#0 eval -> "INNER-MARKER"/);
  assert.match(await mcp.call('fl_extract', { tab, frame: 'f1', js: 'return document.title' }), /#0 eval -> "Generator"/);
  await assert.rejects(mcp.call('fl_extract', { tab, frame: 'nowhere', js: 'return 1' }), /No frame "nowhere"/);
  assert.match(await mcp.call('fl_act', { tab, snapshot: false, actions: [{ do: 'eval', js: 'const x = 1;' }] }), /#0 eval -> undefined \(the code returned nothing/);
  assert.match(await mcp.call('fl_extract', { tab, js: 'document.title;' }), /#0 eval -> "Frame downloads"/);
  // Code that fails while running is run once, never a second time as another form.
  assert.match(await mcp.expectError('fl_extract', { tab, js: 'window.__runs = (window.__runs || 0) + 1, JSON.parse("not json")' }), /FAILED eval/);
  assert.match(await mcp.call('fl_extract', { tab, js: 'return window.__runs' }), /#0 eval -> 1$/m);
  const listed = await mcp.call('fl_downloads', { browser: 'chromium' });
  assert.match(listed, /^chromium: default download folder \//m);
  assert.match(listed, /complete/);
  await mcp.call('fl_release', { tab });
  await page.close();
});

test('a tab opened by a click (target=_blank, window.open) is driven at once and named in the answer', async () => {
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_open', { url: site.url + '/opener', browser: 'chromium', text: 0 }))[1];
  const out = await mcp.call('fl_act', { tab, actions: [{ do: 'click', text: 'Open landing' }] });
  const m = /New tab (t\d+) \[[\w-]+\] opened by this page, now driven: (\S+)\. Read it with fl_snapshot/.exec(out);
  assert.ok(m, out);
  assert.equal(m[2], site.url + '/landing?k=•••');
  assert.ok(!out.includes('abcdefgh12345678'), 'its one-time part is masked');
  assert.match(await mcp.call('fl_snapshot', { tab: m[1], text: 100 }), /Landed here/);
  // Opened by the page's own script: named in the answer, or in the next one.
  const said = await mcp.call('fl_act', { tab, actions: [{ do: 'click', text: 'Pop search' }, { do: 'wait', ms: 300 }] });
  const next = /New tab (t\d+)/.test(said) ? said : await waitFor(async () => { const s = await mcp.call('fl_snapshot', { tab, text: 0 }); return /New tab t\d+/.test(s) ? s : null; });
  const popped = /New tab (t\d+) \[[\w-]+\] opened by this page, now driven: \S+\/search\./.exec(next);
  assert.ok(popped, next);
  assert.match(await mcp.call('fl_snapshot', { tab: popped[1], text: 0 }), /Title: Search/);
  for (const t of [m[1], popped[1], tab]) await mcp.call('fl_close', { tab: t });
});

test('fl_show puts a tab in front: active in its window, the window out of the Dock and focused', async () => {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_open', { url: site.url + '/search?shown=1', browser: 'chromium', text: 0 }))[1];
  // Another tab of that window in front, and the window left in the Dock.
  const { windowId, tabId } = await sw.evaluate(async () => {
    const t = (await chrome.tabs.query({})).find((x) => x.url.includes('shown=1'));
    const other = await chrome.tabs.create({ windowId: t.windowId, url: 'about:blank', active: true });
    await chrome.windows.update(t.windowId, { state: 'minimized' }).catch(() => {});
    return { windowId: t.windowId, tabId: t.id, other: other.id };
  });
  const out = await mcp.call('fl_show', { tab });
  assert.match(out, /^Shown to the user(, in part)?: chromium, window \d+(?: "[^"]+")? \(id W\d+\), tab \d+/);
  assert.doesNotMatch(out, /did not make it the active tab|still in the Dock/);
  const now = await sw.evaluate(async ({ windowId, tabId }) => {
    const [w, t] = await Promise.all([chrome.windows.get(windowId), chrome.tabs.get(tabId)]);
    return { state: w.state, active: t.active };
  }, { windowId, tabId });
  assert.equal(now.active, true);
  assert.notEqual(now.state, 'minimized');
  // Nothing waits for the user here: wait returns at once and says so.
  assert.match(await mcp.call('fl_show', { tab, wait: 5 }), /Nothing on this page waits for the user/);
  // Handed back in front of the user.
  assert.match(await mcp.call('fl_release', { tab, show: true }), /released: still open[\s\S]*Shown to the user/);
  await sw.evaluate(async () => { for (const t of await chrome.tabs.query({})) if (t.url === 'about:blank' || t.url.includes('shown=1')) await chrome.tabs.remove(t.id); });
});

test('a bank check on screen is put in front of the user by itself, once, and fl_show waits for it to be done', async () => {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const opened = await mcp.call('fl_open', { url: site.url + '/checkout?done=2500', browser: 'chromium', text: 0 });
  const tab = /Tab (t\d+)/.exec(opened)[1];
  assert.match(opened, /Waiting for the user: a 3-D Secure payment check from the bank, only a person can complete it\. Shown to the user/);
  assert.equal(await sw.evaluate(async () => (await chrome.tabs.query({})).find((t) => t.url.includes('/checkout')).active), true);
  // Read again: not shown a second time.
  assert.match(await mcp.call('fl_snapshot', { tab, text: 0 }), /already put in front of them/);
  const waited = await mcp.call('fl_show', { tab, wait: 15, text: 0 });
  assert.match(waited, /Done: a 3-D Secure payment check from the bank is no longer on the page\./);
  assert.doesNotMatch(waited, /Waiting for the user/);
  await mcp.call('fl_close', { tab });
});

test('a field for a one-time code only reminds the agent, without taking the screen', async () => {
  const out = await mcp.call('fl_open', { url: site.url + '/code', browser: 'chromium', text: 0 });
  assert.match(out, /Waiting for a code: this page asks for a field for a one-time code\. Fill it with fl_mail_code or fl_login/);
  assert.doesNotMatch(out, /Shown to the user/);
  await mcp.call('fl_close', { tab: /Tab (t\d+)/.exec(out)[1] });
});

test('a visible inline CAPTCHA brings the right tab forward once, even alongside a code field', async () => {
  const url = site.url + '/search?inline=1';
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_open', { url, browser: 'chromium', text: 0 }))[1];
  const page = ctx.pages().find((p) => p.url() === url);
  const other = await ctx.newPage();
  const read = () => mcp.call('fl_snapshot', { tab, text: 0 });
  try {
    await page.setContent('<p>Protected by CAPTCHA</p><textarea name="g-recaptcha-response"></textarea>' +
      '<input type="hidden" name="captcha"><input type="password" id="captchaPassword">' +
      '<input name="captcha" disabled><input name="captcha" readonly><input name="captcha" style="visibility:hidden">' +
      '<div style="opacity:0"><input placeholder="captcha"></div><input name="captcha" style="position:absolute;left:-9000px">');
    assert.doesNotMatch(await read(), /Waiting for the user/);
    await page.setContent('<input autocomplete="one-time-code"><label for="answer">Reproduire la suite de caractères : Saisir le captcha</label><input id="answer">');
    await other.bringToFront();
    assert.match(await read(), /Waiting for the user: a CAPTCHA.*Shown to the user/);
    assert.equal(await page.evaluate(() => document.visibilityState), 'visible');
    await other.bringToFront();
    assert.match(await read(), /already put in front/);
    assert.equal(await other.evaluate(() => document.visibilityState), 'visible');
    await page.setContent('<input autocomplete="one-time-code">');
    assert.match(await read(), /Waiting for a code/);
    await page.setContent('<span id="prompt">Enter CAPTCHA</span><input aria-labelledby="prompt">');
    assert.match(await read(), /Waiting for the user: a CAPTCHA.*Shown to the user/);
  } finally {
    await other.close();
    await mcp.call('fl_close', { tab });
  }
});

test('a failed live action still brings a visible CAPTCHA forward only once', async () => {
  const url = site.url + '/search?blocked=1';
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_open', { url, browser: 'chromium', text: 0 }))[1];
  const page = ctx.pages().find((p) => p.url() === url);
  const other = await ctx.newPage();
  try {
    await page.setContent('<input name="captcha"><p>Private page text</p>');
    await other.bringToFront();
    const failure = await mcp.expectError('fl_act', { tab, actions: [{ do: 'wait', selector: '#absent', ms: 50 }] });
    assert.match(failure, /#0 FAILED wait/);
    assert.match(failure, /Waiting for the user: a CAPTCHA.*Shown to the user/);
    assert.doesNotMatch(failure, /Private page text/);
    assert.equal(await page.evaluate(() => document.visibilityState), 'visible');
    await other.bringToFront();
    assert.match(await mcp.call('fl_snapshot', { tab }), /already put in front/);
    assert.equal(await other.evaluate(() => document.visibilityState), 'visible');
  } finally {
    await other.close();
    await mcp.call('fl_close', { tab });
  }
});

test('an unfocused window is reported and the next snapshot can retry the same challenge', async () => {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const url = site.url + '/search?focus=1';
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_open', { url, browser: 'chromium', text: 0 }))[1];
  const page = ctx.pages().find((p) => p.url() === url);
  const read = () => mcp.call('fl_snapshot', { tab, text: 0 });
  try {
    await page.setContent('<input name="captcha">');
    await sw.evaluate(() => {
      globalThis.originalGetWindow = chrome.windows.get;
      chrome.windows.get = async (...args) => ({ ...await globalThis.originalGetWindow(...args), focused: false });
    });
    try {
      assert.match(await read(), /window did not take focus/);
    } finally {
      await sw.evaluate(() => {
        chrome.windows.get = globalThis.originalGetWindow;
        delete globalThis.originalGetWindow;
      });
    }
    assert.match(await read(), /Waiting for the user: a CAPTCHA.*Shown to the user/);
    assert.match(await read(), /already put in front/);
  } finally {
    await mcp.call('fl_close', { tab });
  }
});

test('a masked code is still an agent reminder; only a visible CAPTCHA frame takes focus', async () => {
  const url = site.url + '/search?inlineFrame=1';
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_open', { url, browser: 'chromium', text: 0 }))[1];
  const page = ctx.pages().find((p) => p.url() === url);
  const read = () => mcp.call('fl_snapshot', { tab, text: 0 });
  try {
    await page.setContent('<input type="password" autocomplete="one-time-code" name="captcha">' +
      '<iframe style="opacity:0" srcdoc="<input aria-label=CAPTCHA>"></iframe>');
    assert.match(await read(), /Waiting for a code/);
    await page.locator('iframe').evaluate((frame) => { frame.style.opacity = '1'; });
    assert.match(await read(), /Waiting for the user: a CAPTCHA.*Shown to the user/);
    await page.locator('iframe').evaluate((frame) => { frame.hidden = true; });
    await page.locator('input').fill('123456');
    assert.doesNotMatch(await read(), /Waiting for/);
  } finally {
    await mcp.call('fl_close', { tab });
  }
});

test('a known tab position avoids a full browser listing and returns no other tab metadata', async () => {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const url = site.url + '/search?position=1';
  const opened = await mcp.call('fl_open', { url, browser: 'chromium', text: 0 });
  const tab = /Tab (t\d+)/.exec(opened)[1];
  try {
    const { expected, actual, scans } = await sw.evaluate(async (url) => {
      const [current] = await chrome.tabs.query({ url });
      const expected = (await handle('listTabs', {})).find((entry) => entry.id === current.id);
      const original = chrome.tabs.query;
      let scans = 0;
      chrome.tabs.query = (...args) => { ++scans; return original(...args); };
      try {
        return { expected, actual: await handle('listTabs', { positionOf: current.id }), scans };
      } finally { chrome.tabs.query = original; }
    }, url);
    assert.equal(scans, 0);
    const { id, index, name, number, windowKey, windowName } = expected;
    assert.deepEqual(actual, [{ id, index, name, number, windowKey, windowName }]);
    await mcp.call('fl_release', { tab });
    assert.deepEqual(await sw.evaluate((id) => handle('listTabs', { positionOf: id }), id), []);
  } finally {
    await ctx.pages().find((page) => page.url() === url)?.close();
  }
});

test('a site that clears its own challenge does not steal focus or submit anything', async () => {
  const url = site.url + '/search?transient=1';
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_open', { url, browser: 'chromium' }))[1];
  const page = ctx.pages().find((candidate) => candidate.url() === url);
  const other = await ctx.newPage();
  try {
    await page.setContent('<form><input name="captcha"></form>');
    await page.evaluate(() => {
      window.submitted = false;
      document.querySelector('form').onsubmit = () => { window.submitted = true; return false; };
      const field = document.querySelector('input');
      const original = field.checkVisibility.bind(field);
      field.checkVisibility = (options) => {
        setTimeout(() => field.remove(), 30);
        return original(options);
      };
    });
    const read = await mcp.call('fl_snapshot', { tab });
    assert.match(read, /Verification changed/);
    assert.doesNotMatch(read, /Shown to the user/);
    assert.equal(await other.evaluate(() => document.visibilityState), 'visible');
    assert.equal(await page.evaluate(() => window.submitted), false);
    assert.doesNotMatch(await mcp.call('fl_snapshot', { tab }), /Waiting for the user/);
  } finally {
    await other.close();
    await mcp.call('fl_close', { tab });
  }
});

test('finish closes a background work tab, keeps pinned and shown tabs, and returns a borrowed one', async () => {
  const worker = ctx.serviceWorkers()[0];
  const meta = { 'com.soflution.mcphub/session': { id: 'tab-finish', client: 'codex' } };
  const call = (name, args) => mcp.call(name, args, meta);
  const open = async (suffix) => {
    const url = site.url + '/search?finish=' + suffix;
    const reply = await call('fl_open', { browser: 'chromium', url, newTab: true, evenIfSiteOpen: true, text: 0 });
    const id = await worker.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url).id, url);
    return { tab: /Tab (t\d+)/.exec(reply)[1], id, page: ctx.pages().find((p) => p.url() === url) };
  };
  const user = await ctx.newPage();
  await user.goto(site.url + '/search?finish=user');
  const adopted = /Tab (t\d+)/.exec(await call('fl_adopt', { url: 'finish=user', browser: 'chromium' }))[1];
  const background = await open('temporary');
  const pinned = await open('pinned');
  const shown = await open('result');
  await worker.evaluate((id) => chrome.tabs.update(id, { pinned: true }), pinned.id);
  await call('fl_show', { tab: shown.tab });
  await user.bringToFront();
  const done = await call('fl_finish', { tab: 'all' });
  assert.ok(done.includes('Tab ' + background.tab + ' closed.'), done);
  await waitFor(async () => background.page.isClosed());
  for (const tab of [adopted, shown.tab]) assert.ok(done.includes('Tab ' + tab + ' released'), done);
  assert.ok(done.includes('Tab ' + pinned.tab + ' kept:'), done);
  for (const page of [user, pinned.page, shown.page]) {
    assert.equal(page.isClosed(), false);
    await page.close();
  }
});

test('switching tasks on the same site never navigates a pending challenge or a returned result', async () => {
  const meta = { 'com.soflution.mcphub/session': { id: 'tab-switch', client: 'claude-code' } };
  const call = (name, args) => mcp.call(name, args, meta);
  const open = async (path, task, extra = {}) => {
    const reply = await call('fl_open', { browser: 'chromium', url: site.url + path, task, text: 0, ...extra });
    return /Tab (t\d+)/.exec(reply)[1];
  };
  const other = await ctx.newPage();
  const code = await open('/code', 'Verify', { newTab: true, evenIfSiteOpen: true });
  const result = await open('/search?to-keep', 'Verify', { newTab: true, evenIfSiteOpen: true });
  await call('fl_show', { tab: result });
  await other.bringToFront();
  const next = await open('/board', 'Read');
  assert.notEqual(next, code);
  assert.notEqual(next, result);
  assert.match(await call('fl_snapshot', { tab: code }), /Verification code/);
  const saved = ctx.pages().find((p) => p.url() === site.url + '/search?to-keep');
  assert.ok(saved, 'the result was not reused or navigated');
  await call('fl_close', { tab: next });
  await call('fl_close', { tab: code });
  await saved.close();
  await other.close();
});

test('a manual popup stays open while the agent is busy on another tab', async () => {
  const meta = { 'com.soflution.mcphub/session': { id: 'tab-manual-popup', client: 'codex' } };
  const call = (name, args) => mcp.call(name, args, meta);
  const source = await ctx.newPage();
  await source.goto(site.url + '/opener?manual');
  const borrowed = /Tab (t\d+)/.exec(await call('fl_adopt', { url: '/opener?manual', browser: 'chromium' }))[1];
  const url = site.url + '/search?working';
  const work = /Tab (t\d+)/.exec(await call('fl_open', { browser: 'chromium', url, newTab: true, evenIfSiteOpen: true }))[1];
  const background = ctx.pages().find((p) => p.url() === url);
  const waiting = call('fl_act', { tab: work, actions: [{ do: 'wait', js: 'document.title === "Finished"', ms: 12000 }] });
  const popup = source.waitForEvent('popup');
  await source.click('#link');
  const manual = await popup;
  await manual.waitForLoadState('domcontentloaded');
  await source.bringToFront();
  const child = await waitFor(async () => /New tab (t\d+)/.exec(await call('fl_snapshot', { tab: borrowed }))?.[1]);
  await background.evaluate(() => { document.title = 'Finished'; });
  await waiting;
  const done = await call('fl_finish', { tab: 'all' });
  assert.ok(done.includes('Tab ' + child + ' released'), done);
  assert.equal(manual.isClosed(), false);
  await manual.close();
  await source.close();
});

test('a manual popup on the same tab cannot be claimed after a cancelled agent click', async () => {
  const meta = { 'com.soflution.mcphub/session': { id: 'tab-cancelled-popup', client: 'codex' } };
  const call = (name, args) => mcp.call(name, args, meta);
  const source = await ctx.newPage();
  await source.goto(site.url + '/opener?cancelled');
  const borrowed = /Tab (t\d+)/.exec(await call('fl_adopt', { url: '/opener?cancelled', browser: 'chromium' }))[1];
  await source.evaluate(() => document.querySelector('#link').addEventListener('click', (event) => {
    event.preventDefault();
    document.title = 'Cancelled';
  }, { once: true }));
  const clicking = call('fl_act', { tab: borrowed, actions: [{ do: 'click', selector: '#link' }] });
  await source.waitForFunction(() => document.title === 'Cancelled');
  const popup = source.waitForEvent('popup');
  await source.click('#link');
  const manual = await popup;
  await manual.waitForLoadState('domcontentloaded');
  await source.bringToFront();
  const child = /New tab (t\d+)/.exec(await clicking)[1];
  const done = await call('fl_finish', { tab: 'all' });
  assert.ok(done.includes('Tab ' + child + ' released'), done);
  assert.equal(manual.isClosed(), false);
  await manual.close();
  await source.close();
});

test('two manual popups with the same opener and URL are never guessed by address', async () => {
  const meta = { 'com.soflution.mcphub/session': { id: 'tab-ambiguous-popup', client: 'codex' } };
  const call = (name, args) => mcp.call(name, args, meta);
  const source = await ctx.newPage();
  await source.goto(site.url + '/opener?ambiguous');
  const borrowed = /Tab (t\d+)/.exec(await call('fl_adopt', { url: '/opener?ambiguous', browser: 'chromium' }))[1];
  const children = [];
  for (let count = 0; count < 2; count++) {
    const popup = source.waitForEvent('popup');
    await source.click('#link');
    const page = await popup;
    await page.waitForLoadState('domcontentloaded');
    await source.bringToFront();
    const id = await waitFor(async () => /New tab (t\d+)/.exec(await call('fl_snapshot', { tab: borrowed }))?.[1]);
    children.push({ page, id });
  }
  const done = await call('fl_finish', { tab: 'all' });
  for (const { page, id } of children) {
    assert.ok(done.includes('Tab ' + id + ' kept: missing browser target'), done);
    assert.equal(page.isClosed(), false);
    await page.close();
  }
  await source.close();
});

test('shared profiles serialize repeated opens, protect forms and isolate conversations', async () => {
  const agent = (id) => ({ 'com.soflution.mcphub/session': { id, client: 'codex' } });
  const first = agent('shared-first');
  const other = agent('shared-other');
  const open = (path, opts = {}, meta = first) => mcp.call('fl_open', {
    browser: 'chromium', url: site.url + path, text: 0, ...opts,
  }, meta);
  const tabOf = (reply) => /Tab (t\d+)/.exec(reply)[1];
  const sentinel = await ctx.newPage();
  await sentinel.goto(site.url + '/board?anchor');
  const anchor = Number(/#(\d+)/.exec(await mcp.call('fl_tabs', { browser: 'chromium' }))[1]);
  writeFileSync(sharedConfig, JSON.stringify({ chromium: anchor }));
  const before = ctx.pages().length;
  try {
    const replies = await Promise.all([open('/board'), open('/board', { newTab: true, evenIfSiteOpen: true })]);
    const id = tabOf(replies[0]);
    assert.equal(tabOf(replies[1]), id);
    assert.equal(ctx.pages().length, before + 1);
    assert.equal(tabOf(await open('/search', { newWindow: true, task: 'Review' })), id);
    const page = ctx.pages().find(p => p.url() === site.url + '/search');
    await page.locator('input').first().fill('keep this edit');
    assert.equal(tabOf(await open('/search')), id);
    await assert.rejects(open('/board', { window: 'W1', evenIfSiteOpen: true }), /Task already has tab/);
    await assert.rejects(open('/board', { url: 'https://other.invalid/', task: 'Review' }), /Task already has tab/);
    await assert.rejects(open('/board', { task: 'Renamed' }), /Task already has tab/);
    assert.equal(await page.locator('input').first().inputValue(), 'keep this edit');
    assert.equal(ctx.pages().length, before + 1);
    const second = tabOf(await open('/code', { task: 'Review' }, other));
    assert.notEqual(second, id);
    await assert.rejects(open('/board', { newTab: true }, other), /Task already has tab/);
    assert.equal(ctx.pages().length, before + 2);
    await mcp.call('fl_close', { tab: id }, first);
    const current = tabOf(await open('/board'));
    assert.notEqual(current, id);
    const fresh = tabOf(await mcp.call('fl_reopen', { tab: current }, first));
    assert.notEqual(fresh, current);
    assert.match(await mcp.call('fl_snapshot', { tab: fresh }, first), /Title: Board/);
    assert.equal(ctx.pages().length, before + 2);
    const working = open('/board', { actions: [{ do: 'click', selector: '#rename' }, { do: 'click', selector: '#delayed' }] });
    const board = ctx.pages().find(p => p.url() === site.url + '/board');
    await board.getByText('Task renamed').waitFor({ timeout: 5000 });
    try {
      await assert.rejects(open('/details'), /Task already has tab/);
    } finally {
      await board.evaluate(() => { document.querySelector('#add').id = 'delayed'; });
      assert.equal(tabOf(await working), fresh);
    }
  } finally {
    unlinkSync(sharedConfig);
    await sentinel.close();
    for (const meta of [first, other]) {
      const owned = await mcp.call('fl_tabs', {}, meta);
      for (const [, tab] of owned.matchAll(/^(t\d+) /gm)) await mcp.call('fl_close', { tab }, meta);
    }
  }
});
