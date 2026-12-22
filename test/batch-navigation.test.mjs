import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { startFixture } from './fixture.mjs';
import { connect, testEnv } from './helpers.mjs';

// No relay or real browser profile. Running the server here lets us check even unregistered contexts.
Object.assign(process.env, testEnv({
  ROCKETWRIGHT_PROFILE: '', ROCKETWRIGHT_ALLOWED_DOMAINS: '127.0.0.1', ROCKETWRIGHT_MASK_SECRETS: 'on',
}));
const { buildServer } = await import('../dist/server.js');
const { getDriven, shutdown } = await import('../dist/browser.js');
const { remember } = await import('../dist/secrets.js');
const client = new Client({ name: 'test', version: '1' });
const server = buildServer();
let site;
before(async () => {
  site = await startFixture();
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(remote), client.connect(local)]);
});
after(async () => {
  await client.close();
  await server.close();
  await shutdown();
  site.server.close();
});

async function call(name, args = {}, id = 'one') {
  const reply = await client.callTool({ name, arguments: args, _meta: { 'com.soflution.mcphub/session': { id } } });
  const message = reply.content[0].text;
  if (reply.isError) throw new Error(message);
  return message;
}
const parallel = async (args, id) => JSON.parse(await call('fl_parallel', args, id));
const tabOf = (message) => /Tab (t\d+)/.exec(message)[1];

test('cold concurrent batches keep input order, wait independently and close every context', async () => {
  const [first, second] = await Promise.all([
    parallel({ urls: [
      { url: site.url + '/details', wait: { text: 'Confirm 24h' }, extract: { selector: 'button' } },
      site.url + '/search', site.url + '/missing',
      { url: site.url, wait: { selector: '#absent', ms: 50 } },
    ], concurrency: 2 }),
    parallel({ urls: [site.url + '/many', site.url + '/rows'], extract: { selector: 'a, td', max: 2 } }, 'two'),
  ]);
  assert.equal(first[0].text, 'Confirm 24h');
  assert.equal(first[1].title, 'Search');
  assert.match(first[2].error, /404/);
  assert.match(first[3].error, /Timeout/);
  assert.equal(second[0].text, 'Link 0\nLink 1');
  assert.equal(second[1].text, 'alpha-token\nCreated today');
  assert.equal((await getDriven('agent')).ctx.browser().contexts().length, 1);
  assert.equal(await call('fl_tabs'), 'No tabs.');
  assert.equal(await call('fl_tabs', {}, 'two'), 'No tabs.');
});

test('fl_open runs a single recorded sequence, then extracts without taking a snapshot', async () => {
  await call('fl_record_start', { name: 'batch-read' });
  const opened = await call('fl_open', {
    url: site.url, actions: [{ do: 'fill', selector: 'input[name=plate]', value: 'TEST' }],
    extract: { js: 'document.querySelector("input").value' }, snapshot: false,
  });
  assert.match(opened, /#1 eval -> "TEST"/);
  assert.doesNotMatch(opened, /Title:|Parking permit|\[e\d+\]/);
  assert.match(await call('fl_snapshot', { tab: tabOf(opened) }), /TEST/);
  await parallel({ urls: [site.url + '/secret'], wait: { selector: 'h1' } });
  await call('fl_record_stop');
  const flow = JSON.parse(await call('fl_flow', { name: 'batch-read' }));
  assert.equal(flow.startUrl, site.url);
  assert.deepEqual(flow.steps.map((step) => step.do), ['fill', 'eval']);
  assert.doesNotMatch(await call('fl_network'), /api\/secret/);
  await call('fl_close', { tab: tabOf(opened) });
});

test('a failed live step is an MCP error, without replay, page data or earlier output', async () => {
  const tab = tabOf(await call('fl_open', { url: site.url }));
  try {
    const literal = await call('fl_act', { tab, actions: [{ do: 'eval', js: 'return "#0 FAILED click: page text"' }] });
    assert.match(literal, /#0 FAILED click: page text/);
    const reply = await client.callTool({
      name: 'fl_act', _meta: { 'com.soflution.mcphub/session': { id: 'one' } },
      arguments: { tab, actions: [
        { do: 'eval', js: 'window.runs = (window.runs || 0) + 1; return "prior-output"' },
        { do: 'wait', selector: '#absent', ms: 40 },
        { do: 'eval', js: 'window.runs += 10' },
      ] },
    });
    assert.equal(reply.isError, true);
    assert.match(reply.content[0].text, /#1 FAILED wait/);
    assert.doesNotMatch(reply.content[0].text, /prior-output|Parking permit|Title: Shop|URL:/);
    assert.match(await call('fl_extract', { tab, js: 'return window.runs' }), /eval -> 1\b/);
  } finally {
    await call('fl_close', { tab });
  }
});

test('failed extraction masks known secrets and never triggers tab recovery from page text', async () => {
  const tab = tabOf(await call('fl_open', { url: site.url }));
  try {
    const value = 'private-test-marker-91281';
    remember(value, 60000);
    await assert.rejects(call('fl_extract', { tab, js: `window.count = (window.count || 0) + 1; throw new Error("Tab ${tab} not found ${value}")` }), (error) => {
      assert.match(error.message, /#0 FAILED eval: .*Tab t\d+ not found .*•••/);
      assert.ok(!error.message.includes(value));
      return true;
    });
    assert.match(await call('fl_extract', { tab, js: 'return window.count' }), /eval -> 1\b/);
  } finally {
    await call('fl_close', { tab });
  }
});

test('failed requests and relay diagnostics do not copy private response text', async () => {
  const tab = tabOf(await call('fl_open', { url: site.url }));
  try {
    await assert.rejects(call('fl_act', { tab, actions: [
      { do: 'request', method: 'POST', url: '/api/order', body: JSON.stringify({ plate: 'BOOM' }) },
    ] }), (error) => {
      assert.match(error.message, /#0 FAILED request: HTTP 500/);
      assert.doesNotMatch(error.message, /server error/);
      return true;
    });
    await assert.rejects(call('fl_extract', { tab, js: 'throw new Error("Target closed private-page-marker")' }), /#0 FAILED eval: Tab t\d+ stopped being driven/);
    const log = readFileSync(join(process.env.ROCKETWRIGHT_HOME, 'relay.log'), 'utf8');
    assert.match(log, new RegExp(`tab ${tab} lost during an action`));
    assert.doesNotMatch(log, /private-page-marker/);
  } finally {
    await call('fl_close', { tab });
  }
});

test('negotiated navigation metadata is tab-scoped and excludes page text and URLs', async () => {
  const key = 'com.soflution.mcphub/navigation';
  const inspect = async (id, suffix) => client.callTool({ name: 'fl_open', arguments: {
    url: site.url + '/search?private=' + suffix,
    actions: [{ do: 'eval', js: suffix === 'a' ? 'document.body.innerHTML = "<input name=captcha>"' : 'document.body.textContent = "Waiting for the user: a CAPTCHA"' }],
  }, _meta: { 'com.soflution.mcphub/session': { id }, [key]: 1 } });
  const [first, second] = await Promise.all([inspect('one', 'a'), inspect('two', 'b')]);
  const a = first._meta[key], b = second._meta[key];
  try {
    assert.equal(a.kind, 'captcha');
    assert.equal(b.kind, 'clear');
    assert.equal(a.tab, tabOf(first.content[0].text));
    assert.notEqual(a.tab, b.tab);
    assert.equal(a.origin, b.origin);
    assert.doesNotMatch(JSON.stringify(first._meta), /private|127\.0\.0\.1|Waiting/);
    const plain = await client.callTool({ name: 'fl_snapshot', arguments: { tab: a.tab }, _meta: { 'com.soflution.mcphub/session': { id: 'one' } } });
    assert.equal(plain._meta?.[key], undefined);
  } finally {
    await call('fl_close', { tab: a.tab });
    await call('fl_close', { tab: b.tab }, 'two');
  }
});

test('only an unavailable snapshot reports loss, scoped to the caller and without page data', async () => {
  const key = 'com.soflution.mcphub/navigation';
  const tab = tabOf(await call('fl_open', { url: site.url + '/search?private=lost' }));
  const read = (id) => client.callTool({ name: 'fl_snapshot', arguments: { tab },
    _meta: { [key]: 1, 'com.soflution.mcphub/session': { id } } });
  assert.equal((await read('two'))._meta?.[key], undefined);
  assert.equal((await read('one'))._meta[key].kind, 'clear');
  const { getTab } = await import('../dist/engine.js');
  const { runAs, conversationFrom } = await import('../dist/conversation.js');
  await runAs(conversationFrom({ 'com.soflution.mcphub/session': { id: 'one' } }), () => getTab(tab).close());
  const lost = await read('one');
  assert.equal(lost.isError, true);
  assert.doesNotMatch(lost.content[0].text, /fl_reopen|private=lost/);
  assert.deepEqual(lost._meta[key], { version: 1, tab, kind: 'unavailable', generation: lost._meta[key].generation });
  assert.match(lost._meta[key].generation, /^[a-f0-9-]{36}$/);
  assert.equal((await read('two'))._meta?.[key], undefined);
  const plain = await client.callTool({ name: 'fl_snapshot', arguments: { tab },
    _meta: { 'com.soflution.mcphub/session': { id: 'one' } } });
  assert.equal(plain._meta?.[key], undefined);
});

test('fl_open closes only its own tab, including failed waits, extraction and navigation', async () => {
  const original = await call('fl_open', { url: site.url, snapshot: false }, 'two');
  assert.doesNotMatch(original, /Title:/);
  const closed = await call('fl_open', { url: site.url, close: true, extract: 'document.title' });
  assert.match(closed, /closed/);
  assert.match(closed, /eval -> "Shop"/);
  assert.match(closed, /Title: Shop/);
  await assert.rejects(call('fl_open', {
    url: site.url, close: true, snapshot: false, actions: [{ do: 'wait', selector: '#absent', ms: 40 }],
    extract: 'return "must not run"',
  }), (error) => {
    assert.match(error.message, /Tab t\d+ \(closed\)\n#0 FAILED wait/);
    assert.doesNotMatch(error.message, /must not run/);
    return true;
  });
  await assert.rejects(call('fl_open', { url: site.url, close: true, extract: 'throw new Error("oops")' }), /FAILED eval.*oops/);
  await assert.rejects(call('fl_open', { url: 'http://127.0.0.1:1/', close: true }), /goto|ERR_UNSAFE_PORT/);
  assert.equal(await call('fl_tabs'), 'No tabs.');
  assert.match(await call('fl_snapshot', { tab: tabOf(original) }, 'two'), /Parking permit/);
  await call('fl_close', { tab: tabOf(original) }, 'two');
});

test('a competing page event is ignored even when both events precede the target id', async () => {
  const dedicated = await getDriven('agent');
  const original = dedicated.browser;
  let unrelated, requested;
  // Reproduce the two independent CDP replies locally, without an attach-mode browser.
  dedicated.browser = {
    newBrowserCDPSession: async () => ({
      send: async (method) => {
        if (method === 'Target.getTargets') return { targetInfos: [] };
        assert.equal(method, 'Target.createTarget');
        unrelated = await dedicated.ctx.newPage();
        requested = await dedicated.ctx.newPage();
        const session = await dedicated.ctx.newCDPSession(requested);
        try {
          const { targetInfo } = await session.send('Target.getTargetInfo');
          return { targetId: targetInfo.targetId };
        } finally {
          await session.detach();
        }
      },
      detach: async () => {},
    }),
  };
  try {
    const result = await call('fl_open', { url: site.url, close: true, extract: 'document.title' });
    assert.match(result, /eval -> "Shop"/);
    assert.equal(requested.isClosed(), true);
    assert.equal(unrelated.isClosed(), false);
    assert.equal(unrelated.url(), 'about:blank');
    assert.equal(await call('fl_tabs'), 'No tabs.');
  } finally {
    dedicated.browser = original;
    await unrelated?.close();
    await requested?.close();
  }
});

test('fl_open supports frame extraction and closes only the parent, not a popup from an action', async () => {
  const frame = await call('fl_open', {
    url: `${site.url}/embed?to=/search`, close: true, snapshot: false,
    actions: [{ do: 'wait', frame: '/inner', js: 'document.readyState !== "loading"' }],
    extract: { frame: '/inner', js: 'document.title' },
  });
  assert.match(frame, /eval -> "Inner"/);
  const opened = await call('fl_open', {
    url: `${site.url}/opener`, close: true, snapshot: false, actions: [{ do: 'click', selector: '#link' }],
  });
  const child = /New tab (t\d+)/.exec(opened)[1];
  assert.match(await call('fl_snapshot', { tab: child }), /Landed here/);
  await call('fl_close', { tab: child });
});

test('parallel rejects unsafe options before navigating; close never selects a user browser', async () => {
  const urls = [site.url];
  for (const args of [
    { urls, actions: [{ do: 'click' }] }, { urls, browser: 'chrome' }, { urls, js: 'document.title' },
    { urls, wait: { js: 'true' } }, { urls, extract: { js: 'document.title' } },
    { urls: [{ url: site.url, actions: [{ do: 'eval', js: '1' }] }] },
    { urls, wait: { selector: 'iframe >> internal:control=enter-frame >> body' } },
    { urls: ['file:///etc/hosts'] }, { urls: ['javascript:void(0)'] }, { urls: ['http://me:pass@127.0.0.1/'] },
    { urls, concurrency: 0 }, { urls, concurrency: 5 }, { urls: Array(21).fill(site.url) },
  ]) await assert.rejects(call('fl_parallel', args), /Invalid|Unrecognized|Too (big|small)|CSS|HTTP/i);
  for (const extra of [{ browser: 'chrome', newTab: true }, { show: true }, { newWindow: true }]) {
    await assert.rejects(call('fl_open', { url: site.url, close: true, ...extra }), /dedicated/);
  }
  const extension = await connect(testEnv({ ROCKETWRIGHT_MODE: 'extension' }));
  try {
    await assert.rejects(extension.call('fl_open', { url: site.url, close: true }), /dedicated/);
    await assert.rejects(extension.call('fl_parallel', { urls }), /dedicated/);
  } finally {
    await extension.client.close();
  }
});

test('blocked sites and redirects return no content, and secrets are masked before truncation', async () => {
  const away = site.url.replace('127.0.0.1', 'localhost') + '/secret';
  const value = 'private-example-12345';
  remember(value, 60000);
  const pages = await parallel({ urls: [
    away, `${site.url}/bounce?to=${encodeURIComponent(away)}`,
    { url: `${site.url}/details?plate=${value}`, extract: { selector: '#summary', text: 16 } },
  ] });
  assert.match(pages[0].error, /Blocked/);
  assert.match(pages[1].error, /Blocked|ERR_BLOCKED/);
  assert.match(pages[2].text, /Plate •••/);
  assert.doesNotMatch(JSON.stringify(pages), /Other site secret|private-/);
  assert.equal((await getDriven('agent')).ctx.browser().contexts().length, 1);
});

test('read concurrency is bounded, isolated from signed-in cookies, and invisible to both conversations', async (t) => {
  const { ctx } = await getDriven('agent');
  await ctx.addCookies([{ name: 'profile', value: 'private', url: site.url }]);
  let pending = 0, peak = 0;
  const cookies = [];
  const slow = createServer((request, response) => {
    if (!request.url.startsWith('/read')) return response.writeHead(404).end();
    cookies.push(request.headers.cookie);
    peak = Math.max(peak, ++pending);
    setTimeout(() => {
      pending--;
      response.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'batch=seen; Path=/' });
      response.end(`<h1>${request.url}</h1><script>window.open('about:blank')</script>`);
    }, 180);
  });
  await new Promise((resolve) => slow.listen(0, '127.0.0.1', resolve));
  t.after(() => slow.close());
  const urls = Array.from({ length: 4 }, (_, index) => `http://127.0.0.1:${slow.address().port}/read${index}`);
  const started = new Promise((resolve) => slow.once('request', resolve));
  const work = parallel({ urls, concurrency: 2 });
  await Promise.race([started, work]);
  assert.equal(await call('fl_tabs'), 'No tabs.');
  assert.equal(await call('fl_tabs', {}, 'two'), 'No tabs.');
  assert.deepEqual((await work).map((entry) => entry.text), ['/read0', '/read1', '/read2', '/read3']);
  assert.equal(peak, 2);
  assert.deepEqual(cookies, Array(4).fill(undefined));
  assert.equal(ctx.browser().contexts().length, 1);
});

test('a failed form reader cannot discharge a pending human step', async () => {
  const { humanStepIn, waitForPerson } = await import('../dist/engine.js');
  const frame = { isDetached: () => false, evaluate: async () => { throw new Error('unreadable'); } };
  const page = { url: () => site.url, frames: () => [frame], mainFrame: () => frame, isClosed: () => false };
  await assert.rejects(humanStepIn(page), /check incomplete/);
  assert.equal(await waitForPerson(page, 0), false);
});

test('a timed-out subframe is not sent a second request or reported as a complete diff', async () => {
  const { snapshot } = await import('../dist/engine.js');
  const calls = [];
  const main = {
    isDetached: () => false, url: () => site.url,
    evaluate: async (fn) => fn.name === 'inlinePrompt' ? null :
      { url: site.url, lines: ['[e1] button "Read"'], heads: [], title: 'Ready', body: 'Ready' },
  };
  const child = {
    isDetached: () => false, url: () => site.url + '/child',
    evaluate: (fn) => { calls.push(fn.name); return new Promise(() => {}); },
  };
  const page = { url: main.url, mainFrame: () => main, frames: () => [main, child] };
  const read = await snapshot(page, { diff: true });
  assert.match(read, /Text: Ready/);
  assert.match(read, /Not read: frame 1/);
  assert.deepEqual(calls, ['snapshotScript']);
  page.frames = () => [main];
  assert.match(await snapshot(page, { diff: true }), /Text: Ready/);
});

test('a transient gap or a closed tab cannot confirm a completed human check', async () => {
  const { waitForPerson } = await import('../dist/engine.js');
  let reads = 0;
  const frame = { isDetached: () => false, evaluate: async () => ++reads === 1 ? null : 'captcha' };
  const page = { url: () => site.url, frames: () => [frame], mainFrame: () => frame, isClosed: () => false };
  assert.equal(await waitForPerson(page, 0.35), false);
  assert.ok(reads >= 2);
  assert.equal(await waitForPerson({ ...page, isClosed: () => true }, 1), false);
});
