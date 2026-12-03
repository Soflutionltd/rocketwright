// One Rocketwright process serving several conversations (behind a hub): each sees and drives its own tabs only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startFixture } from './fixture.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { cli, connect, testEnv } from './helpers.mjs';

const SESSION = 'com.soflution.mcphub/session';
const ROOTS = 'com.soflution.mcphub/roots';
const from = (id, client, folder) => ({
  ...(id ? { [SESSION]: { id, client } } : {}),
  ...(folder ? { [ROOTS]: [{ uri: `file://${folder}`, name: folder.split('/').pop() }] } : {}),
});
const tabOf = (snap) => /Tab (t\d+)/.exec(snap)[1];

let site, mcp;
before(async () => {
  site = await startFixture();
  mcp = await connect();
});
after(async () => {
  await mcp.client.close();
  site.server.close();
});

test('a hub that names the conversation is asked nothing: no roots/list request reaches it', async () => {
  // A hub offers roots too; asked for them, it could take the server for one that depends on the project.
  let asked = 0;
  const hub = new Client({ name: 'SomeHub', version: '1' }, { capabilities: { roots: {} } });
  hub.setRequestHandler(ListRootsRequestSchema, async () => { asked++; return { roots: [] }; });
  await hub.connect(new StdioClientTransport({ command: process.execPath, args: [cli], env: testEnv(), stderr: 'inherit' }));
  const r = await hub.callTool({ name: 'fl_tabs', arguments: {}, _meta: from('h1', 'claude-code', '/Users/me/Projects/Courly') });
  assert.equal(r.content[0].text, 'No tabs.');
  assert.equal(asked, 0);
  await hub.close();
});

test('a conversation sees and drives its own tabs only, and is told whose tab it may not touch', async () => {
  const courly = from('a1', 'claude-code', '/Users/me/Projects/Courly');
  const other = from('b2', 'cursor', '/Users/me/Projects/Shop');
  const mineTab = tabOf(await mcp.call('fl_open', { url: site.url + '/search', task: 'Entra sign-in', text: 0 }, courly));
  const theirTab = tabOf(await mcp.call('fl_open', { url: site.url + '/login', text: 0 }, other));
  assert.notEqual(mineTab, theirTab);

  const mine = await mcp.call('fl_tabs', {}, courly);
  assert.ok(mine.includes(`${mineTab}  [agent]`) && !mine.includes(`${theirTab}  [agent]`), mine);
  const theirs = await mcp.call('fl_tabs', {}, other);
  assert.ok(theirs.includes(`${theirTab}  [agent]`) && !theirs.includes(`${mineTab}  [agent]`), theirs);

  // Reading, acting, closing, releasing or reopening the other conversation's tab: refused, and it says whose it is.
  const refused = /Tab t\d+ belongs to another conversation \(Claude Code · Courly: Entra sign-in\): each conversation drives its own tabs only/;
  await assert.rejects(mcp.call('fl_snapshot', { tab: mineTab }, other), refused);
  await assert.rejects(mcp.call('fl_act', { tab: mineTab, actions: [{ do: 'goto', url: site.url }] }, other), refused);
  await assert.rejects(mcp.call('fl_close', { tab: mineTab }, other), refused);
  await assert.rejects(mcp.call('fl_reopen', { tab: mineTab }, other), refused);
  // Its own conversation still drives it.
  assert.match(await mcp.call('fl_snapshot', { tab: mineTab }, courly), /Search/);

  // The same site in each conversation: each one keeps its own tab of it, none takes the other's.
  const again = tabOf(await mcp.call('fl_open', { url: site.url + '/search', text: 0 }, other));
  assert.notEqual(again, mineTab);

  // A call that says nothing about its conversation (no hub) sees none of their tabs.
  assert.equal(await mcp.call('fl_tabs'), 'No tabs.');
  await assert.rejects(mcp.call('fl_snapshot', { tab: mineTab }), /belongs to another conversation/);

  // A second conversation of the same app in the same project is told apart.
  const twin = from('a9', 'claude-code', '/Users/me/Projects/Courly');
  const twinTab = tabOf(await mcp.call('fl_open', { url: site.url + '/board', text: 0 }, twin));
  await assert.rejects(mcp.call('fl_snapshot', { tab: twinTab }, courly), /another conversation \(Claude Code · Courly \(2\)\)/);

  // A closed tab of one conversation is not reopened by another.
  await mcp.call('fl_close', { tab: mineTab }, courly);
  await assert.rejects(mcp.call('fl_reopen', { tab: mineTab }, other), /was never driven by this conversation/);
  for (const [tab, who] of [[theirTab, other], [again, other], [twinTab, twin]]) await mcp.call('fl_close', { tab }, who);
});

test('an older hub that names the project folder only: conversations are told apart by project', async () => {
  const shop = from('', '', '/Users/me/Projects/Shop site');
  const blog = from('', '', '/Users/me/Projects/Blog');
  const tab = tabOf(await mcp.call('fl_open', { url: site.url + '/search', text: 0 }, shop));
  assert.ok((await mcp.call('fl_tabs', {}, shop)).includes(tab));
  await assert.rejects(mcp.call('fl_snapshot', { tab }, blog), /another conversation \(Shop site\)/);
  await mcp.call('fl_close', { tab }, shop);
});

test('a recording belongs to the conversation that started it: the others add nothing to it and cannot stop it', async () => {
  const a = from('r1', 'claude-code', '/Users/me/Projects/Courly');
  const b = from('r2', 'cursor', '/Users/me/Projects/Shop');
  await mcp.call('fl_record_start', { name: 'only-mine' }, a);
  const mineTab = tabOf(await mcp.call('fl_open', { url: site.url + '/search', text: 0 }, a));
  // The other conversation works meanwhile: none of it goes to the flow.
  const theirTab = tabOf(await mcp.call('fl_open', { url: site.url + '/login', text: 0 }, b));
  await mcp.call('fl_act', { tab: theirTab, actions: [{ do: 'goto', url: site.url + '/board' }] }, b);
  await assert.rejects(mcp.call('fl_record_stop', {}, b), /No recording in progress/);
  await assert.rejects(mcp.call('fl_record_start', { name: 'theirs' }, b), /Another conversation is recording a flow \("only-mine"\): one recording at a time/);
  assert.match(await mcp.call('fl_extension', {}, b), /Recording: none\./);
  assert.match(await mcp.call('fl_extension', {}, a), /Recording: only-mine: 0 steps\./);
  await mcp.call('fl_act', { tab: mineTab, actions: [{ do: 'goto', url: site.url + '/board' }] }, a);
  assert.match(await mcp.call('fl_record_stop', {}, a), /Flow "only-mine" saved: 1 steps/);
  // Once it has stopped, another conversation may record.
  await mcp.call('fl_record_start', { name: 'theirs' }, b);
  assert.match(await mcp.call('fl_record_stop', { save: false }, b), /Recording discarded/);
  await mcp.call('fl_close', { tab: mineTab }, a);
  await mcp.call('fl_close', { tab: theirTab }, b);
});

test('without any hub, the agent app and its project folder name the conversation, by the MCP protocol alone', async () => {
  // An agent app connected directly: it says its name at initialize and answers roots/list.
  const client = new Client({ name: 'cursor', version: '1' }, { capabilities: { roots: {} } });
  client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: 'file:///Users/me/Projects/Garage', name: 'Garage' }] }));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli], env: testEnv(), stderr: 'inherit' }));
  const call = async (name, args, meta) => {
    const r = await client.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) });
    return r.content.map((c) => c.text).join('\n');
  };
  const tab = tabOf(await call('fl_open', { url: site.url + '/search', task: 'Invoices', text: 0 }));
  assert.match(await call('fl_tabs', {}), new RegExp(`${tab}  \\[agent\\]`));
  // Told by name to whoever may not touch its tab.
  const refused = await call('fl_snapshot', { tab }, from('z1', 'claude-code', '/Users/me/Projects/Other'));
  assert.match(refused, /belongs to another conversation \(Cursor · Garage: Invoices\)/);
  await call('fl_close', { tab });
  await client.close();
});

test('fl_tabs says who shares the tabs: a conversation its hub names, a project, or every agent of the process', async () => {
  const { whoShares, conversationFrom } = await import('../dist/conversation.js');
  assert.match(whoShares(conversationFrom({ [SESSION]: { id: 'who-1', client: 'claude-code' } })), /^You: the conversation "Claude Code", named by its hub\. Other conversations do not see your tabs\.$/);
  assert.match(whoShares(conversationFrom({ [ROOTS]: [{ uri: 'file:///tmp/who-project' }] })), /^You: every conversation of the project "who-project".*share these tabs\.$/);
  assert.match(whoShares(conversationFrom(undefined)), /^You: every agent connected to this Rocketwright process.*share these tabs\.$/);
});
