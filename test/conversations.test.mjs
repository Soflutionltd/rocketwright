// One Rocketwright process serving several conversations (behind a hub): each sees and drives its own tabs only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startFixture } from './fixture.mjs';
import { connect } from './helpers.mjs';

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
