// Behind a hub that says what it offers (McpHub's experimental capabilities): Rocketwright tells it while it drives
// tabs, lets a conversation's tabs go when the hub says it ended, and asks the hub to open a browser.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { startFixture } from './fixture.mjs';
import { cli, testEnv } from './helpers.mjs';
import { attachHub, launchViaHub, readViaHub, storeViaHub } from '../dist/hub.js';
import { parseDestination, store } from '../dist/capture.js';

const SESSION = 'com.soflution.mcphub/session';
const STATE = 'com.soflution.mcphub/state';
const LAUNCH = 'com.soflution.mcphub/launch';
const VAULT = 'com.soflution.mcphub/vault';
const GUARDRAILS = 'com.soflution.mcphub/guardrails';
const stateSchema = z.object({ method: z.literal(`notifications/${STATE}`), params: z.object({ holdsState: z.boolean() }) });
const tabOf = (snap) => /Tab (t\d+)/.exec(snap)[1];
const until = async (ok, what) => {
  for (let i = 0; i < 100; i++) {
    if (await ok()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`never happened: ${what}`);
};

let site;
before(async () => { site = await startFixture(); });
after(() => site.server.close());

/** A client that connects as a hub would, with these experimental capabilities, and keeps what it is told. */
async function hubClient(experimental) {
  const client = new Client({ name: 'SomeHub', version: '1' }, { capabilities: experimental ? { experimental } : {} });
  const states = [];
  client.setNotificationHandler(stateSchema, (n) => { states.push(n.params.holdsState); });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli], env: testEnv(), stderr: 'inherit' }));
  const call = async (name, args, session) => {
    const r = await client.callTool({ name, arguments: args, _meta: { [SESSION]: { id: session, client: 'claude-code' } } });
    const text = r.content.map((c) => c.text ?? '[image]').join('\n');
    if (r.isError) throw new Error(`${name}: ${text}`);
    return text;
  };
  return { client, states, call };
}

test('it asks to hear of ended conversations, tells the hub while it drives tabs, and lets an ended conversation\'s tabs go', async () => {
  const hub = await hubClient({ [STATE]: {}, [SESSION]: { closed: true } });
  const experimental = hub.client.getServerCapabilities().experimental;
  assert.deepEqual(Object.keys(experimental).sort(), [GUARDRAILS, SESSION].sort());
  assert.deepEqual(experimental[SESSION], {});
  assert.ok(experimental[GUARDRAILS].routes.length > 0, 'it gives the hub its guardrails');

  const kept = tabOf(await hub.call('fl_open', { url: site.url + '/search', text: 0 }, 'stays'));
  const gone = tabOf(await hub.call('fl_open', { url: site.url + '/login', text: 0 }, 'ends'));
  await until(() => hub.states.length === 1, 'the hub is told once that tabs are driven');
  assert.deepEqual(hub.states, [true]);

  // The hub says one conversation has ended: its tab is closed at once, the other conversation keeps its own.
  await hub.client.notification({ method: `notifications/${SESSION}/closed`, params: { id: 'ends', client: 'claude-code' } });
  await until(async () => (await hub.call('fl_tabs', {}, 'ends')) === 'No tabs.', 'the ended conversation has no tab left');
  assert.ok((await hub.call('fl_tabs', {}, 'stays')).includes(`${kept}  [agent]`));
  await assert.rejects(hub.call('fl_snapshot', { tab: gone }, 'stays'));
  assert.deepEqual(hub.states, [true], 'tabs are still driven: nothing new to say');

  // The last tab closed: nothing is held any more. A conversation the server never saw ends without a word.
  await hub.client.notification({ method: `notifications/${SESSION}/closed`, params: { id: 'unknown' } });
  await hub.call('fl_close', { tab: kept }, 'stays');
  await until(() => hub.states.length === 2, 'the hub is told the state is released');
  assert.deepEqual(hub.states, [true, false]);
  await hub.client.close();
});

test('a client that offers nothing as a hub is told nothing', async () => {
  const plain = await hubClient();
  const tab = tabOf(await plain.call('fl_open', { url: site.url + '/search', text: 0 }, 'a'));
  await plain.call('fl_close', { tab }, 'a');
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(plain.states, []);
  await plain.client.close();
});

test('a browser is opened by the hub when it offers that application, and by Rocketwright itself otherwise', async () => {
  const asked = [];
  const pair = async (experimental) => {
    const server = new McpServer({ name: 'rocketwright', version: 'test' });
    attachHub(server, () => {});
    const client = new Client({ name: 'SomeHub', version: '1' }, { capabilities: { experimental } });
    client.setRequestHandler(z.object({ method: z.literal(LAUNCH), params: z.object({ app: z.string(), args: z.array(z.string()) }) }), async (request) => {
      asked.push(request.params);
      if (request.params.args.includes('--refused')) throw new Error('argument "--refused" is not allowed for "brave"');
      return { launched: true };
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    return { server, client };
  };

  // No hub offers anything yet: the caller opens the browser itself.
  const none = await pair({});
  assert.equal(await launchViaHub('Brave Browser', ['--profile-directory=Default']), false);
  await none.client.close();

  const hub = await pair({ [LAUNCH]: { apps: [{ id: 'brave', app: '/Applications/Brave Browser.app' }] } });
  // Named by the hub's user as a path, asked for by its name: the same application.
  assert.equal(await launchViaHub('Brave Browser', ['--profile-directory=Default']), true);
  assert.deepEqual(asked, [{ app: 'brave', args: ['--profile-directory=Default'] }]);
  // Another application is not the hub's to open.
  assert.equal(await launchViaHub('Google Chrome', []), false);
  // The hub's refusal is told in its own words.
  await assert.rejects(launchViaHub('Brave Browser', ['--refused']), /"launch" entry "brave"\) and refused: .*argument "--refused" is not allowed/);
  // Once the hub is gone, it is asked nothing.
  await hub.client.close();
  await until(async () => (await launchViaHub('Brave Browser', [])) === false, 'a closed hub is forgotten');
});

test('a captured secret is stored by the hub when it offers its vault (a sandbox keeps Rocketwright from it)', async () => {
  const kept = new Map();
  const pair = async (experimental) => {
    const server = new McpServer({ name: 'rocketwright', version: 'test' });
    attachHub(server, () => {});
    const client = new Client({ name: 'SomeHub', version: '1' }, { capabilities: { experimental } });
    client.setRequestHandler(z.object({ method: z.literal(VAULT), params: z.object({ name: z.string(), value: z.string(), tenant: z.string().optional() }) }), async (request) => {
      const { name, value, tenant } = request.params;
      const key = tenant ? `${tenant}/${name}` : name;
      if (!key.startsWith('CLOUDFLARE_') && !key.startsWith('acme/')) throw new Error(`${key} is not in this server's "vaultWrite" list`);
      if (kept.has(key)) throw new Error(`${key} already exists in the McpHub vault and is never replaced by a server`);
      kept.set(key, value);
      return { stored: true };
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    return { server, client };
  };

  const none = await pair({});
  assert.equal(await storeViaHub('CLOUDFLARE_X', undefined, 'v'), false, 'no hub offers its vault');
  await none.client.close();

  const hub = await pair({ [VAULT]: { names: ['CLOUDFLARE_*', 'acme/STRIPE_*'] } });
  await store('cfut_abcdefghijklmnopqrstuvwxyz0123', parseDestination('mcphub:CLOUDFLARE_BRANDCHECK'));
  await store('sk_test_abcdefghijklmnopqrstuvwxyz', parseDestination('mcphub:acme/STRIPE_KEY'));
  assert.deepEqual([...kept], [['CLOUDFLARE_BRANDCHECK', 'cfut_abcdefghijklmnopqrstuvwxyz0123'], ['acme/STRIPE_KEY', 'sk_test_abcdefghijklmnopqrstuvwxyz']]);
  // Refused by the hub (outside its list, or already there): said in the hub's words, without the value.
  const refusal = (e) => /^Nothing was stored: the hub refused to store GITHUB_TOKEN \(names it allows for Rocketwright: CLOUDFLARE_\*, acme\/STRIPE_\*\): .*vaultWrite/.test(e.message) && !e.message.includes('ghp_');
  await assert.rejects(store('ghp_abcdefghijklmnopqrstuvwxyz0123456789', parseDestination('mcphub:GITHUB_TOKEN')), refusal);
  await assert.rejects(store('cfut_other_value_000000000000', parseDestination('mcphub:CLOUDFLARE_BRANDCHECK')), /never replaced/);
  assert.equal(kept.get('CLOUDFLARE_BRANDCHECK'), 'cfut_abcdefghijklmnopqrstuvwxyz0123');
  await hub.client.close();
});

test('a secret is read back through the hub, only when it offers reading', async () => {
  const VAULT = 'com.soflution.mcphub/vault';
  const READ = 'com.soflution.mcphub/vault/read';
  const vault = new Map([['CF_UPDATE_TOKEN_SITE', 'cfat_abcdefghijklmnopqrstuvwxyz'], ['GITHUB_TOKEN', 'ghp_secret']]);
  const pair = async (experimental) => {
    const server = new McpServer({ name: 'rocketwright', version: 'test' });
    attachHub(server, () => {});
    const client = new Client({ name: 'SomeHub', version: '1' }, { capabilities: { experimental } });
    client.setRequestHandler(z.object({ method: z.literal(READ), params: z.object({ name: z.string(), tenant: z.string().optional() }) }), async (request) => {
      const { name } = request.params;
      if (!name.startsWith('CF_UPDATE_TOKEN_')) throw new Error(`${name} is not in this server's "vaultRead" list`);
      if (!vault.has(name)) throw new Error(`${name} is not in the McpHub vault`);
      return { value: vault.get(name) };
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    return { server, client };
  };

  const writeOnly = await pair({ [VAULT]: { names: ['CF_UPDATE_TOKEN_*'] } });
  assert.equal(await readViaHub('CF_UPDATE_TOKEN_SITE', undefined), null, 'a hub that only stores reads nothing');
  await writeOnly.client.close();

  const hub = await pair({ [VAULT]: { names: [], read: ['CF_UPDATE_TOKEN_*'] } });
  assert.equal(await readViaHub('CF_UPDATE_TOKEN_SITE', undefined), 'cfat_abcdefghijklmnopqrstuvwxyz');
  await assert.rejects(readViaHub('GITHUB_TOKEN', undefined), (e) => /names it lets Rocketwright read: CF_UPDATE_TOKEN_\*\): .*vaultRead/.test(e.message) && !e.message.includes('ghp_secret'));
  await assert.rejects(readViaHub('CF_UPDATE_TOKEN_NONE', undefined), /not in the McpHub vault/);
  await hub.client.close();
});
