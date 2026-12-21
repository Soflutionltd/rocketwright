import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { startFixture } from './fixture.mjs';
import { connect } from './helpers.mjs';

let site, mcp;
before(async () => { site = await startFixture(); mcp = await connect(); });
after(async () => { await mcp.client.close(); site.server.close(); });
const open = async () => /Tab (t\d+)/.exec(await mcp.call('fl_open', { url: site.url + '/rows' }))[1];
const run = (tab, js) => mcp.call('fl_extract', { tab, js });
const job = async (tab, action, options = {}) => JSON.parse(await mcp.call('fl_mission', { action, tab, ...options }));
async function resultOf(tab) {
  for (let count = 0; count < 40; count++) {
    const status = await job(tab, 'status');
    if (status.status !== 'watching') return status;
    await sleep(250);
  }
  assert.fail('Mission did not finish');
}

test('standalone route recall separates the local record from an optional anonymous summary', async () => {
  const tab = await open();
  await mcp.call('fl_record_start', { name: 'private-test', startUrl: site.url + '/rows' });
  await mcp.call('fl_act', { tab, actions: [{ do: 'click', role: 'button', name: 'Delete', within: 'beta-token' }] });
  await mcp.call('fl_record_stop');
  assert.equal(await mcp.call('fl_route_memory', { tab }), '[]');
  await mcp.call('fl_run', { tab, name: 'private-test' });
  assert.equal(JSON.parse(await mcp.call('fl_route_memory', { tab }))[0].name, 'private-test');
  const summary = await mcp.call('fl_route_memory', { tab, summaryOf: 'private-test' });
  assert.deepEqual(JSON.parse(summary).procedure, ['activate']);
  assert.doesNotMatch(summary, /private-test|beta|Delete|127\.0|rows/);
  await run(tab, 'history.pushState({}, "", "/other")');
  await assert.rejects(mcp.call('fl_route_memory', { tab, summaryOf: 'private-test' }), /No matching/);
});

test('mission matches a new link, not an unchanged card or another conversation', async () => {
  const tab = await open();
  await run(tab, `document.body.innerHTML='<main><a href="/old">Guide</a></main><aside>unrelated</aside>'`);
  const options = { selector: 'main', until: 'link' };
  const initial = JSON.parse(await mcp.call('fl_observe', { tab, selector: 'main' }));
  assert.equal((await job(tab, 'start', { ...options, cursor: initial.cursor })).status, 'watching');
  await assert.rejects(job(tab, 'start', options), /mission exists/);
  assert.equal(await mcp.call('fl_mission', { action: 'list' }, { 'com.soflution.mcphub/session': { id: 'other' } }), '[]');
  await run(tab, 'document.querySelector("main").append("message")');
  await sleep(1900);
  assert.equal((await job(tab, 'status')).status, 'watching');
  await run(tab, 'document.querySelector("a").href="/new?token=unshared"');
  const result = await resultOf(tab);
  assert.equal(result.status, 'matched');
  assert.doesNotMatch(JSON.stringify(result), /unshared|unrelated/);
  await mcp.call('fl_mission', { tab, action: 'cancel' });
  await assert.rejects(job(tab, 'start', { ...options, cursor: initial.cursor }), /already changed/);
});

test('mission expiry, cancellation, navigation and finish do not replay clicks', async () => {
  const tab = await open();
  await job(tab, 'start', { selector: 'body', timeoutSeconds: 1 });
  assert.equal((await resultOf(tab)).status, 'expired');
  await mcp.call('fl_mission', { tab, action: 'cancel' });
  await job(tab, 'start', { selector: 'body' });
  await run(tab, 'history.pushState({}, "", "/other")');
  assert.equal((await resultOf(tab)).status, 'stopped');
  await mcp.call('fl_mission', { tab, action: 'cancel' });
  await job(tab, 'start', { selector: 'body' });
  await mcp.call('fl_finish', { tab });
  assert.deepEqual(await job(undefined, 'list'), []);
});

test('video inspection samples a synthetic stream with active captions and leaves playback alone', async () => {
  const tab = await open();
  await run(tab, `document.body.innerHTML='<video muted width="240" height="120"></video>';
    const v=document.querySelector('video'), c=document.createElement('canvas'), ctx=c.getContext('2d');
    v.srcObject=c.captureStream(10);
    const track=v.addTextTrack('captions','English','en');
    track.mode='hidden';
    track.addCue(new VTTCue(0,60,'Visible subtitle'));
    setInterval(()=>{ctx.fillStyle=Date.now()%2?'blue':'green';ctx.fillRect(0,0,300,150)},80);
    await v.play(); return v.readyState`);
  const call = frames => mcp.client.callTool({ name: 'fl_video_inspect', arguments: { tab, frames, intervalMs: 500 } });
  const reply = await call(2);
  assert.equal(reply.content.filter(c => c.type === 'image').length, 2, reply.content[0].text);
  assert.match(reply.content[0].text, /Visible subtitle/);
  await run(tab, 'document.querySelector("video").pause()');
  assert.equal((await call(0)).content.length, 1);
  assert.equal((await call(3)).content.filter(c => c.type === 'image').length, 1);
  await run(tab, 'document.body.append(document.createElement("video"))');
  assert.equal((await call(1)).isError, true);
});

test('one approved new button is used once, never a lookalike or a form', async () => {
  const tab = await open();
  const panel = '<main data-thread="42"></main>';
  const reset = () => run(tab, `document.body.innerHTML='${panel}'; document.body.dataset.count='0'; document.body.onclick=()=>document.body.dataset.count++`);
  await reset();
  const selector = 'main[data-thread="42"]';
  const cursor = JSON.parse(await mcp.call('fl_observe', { tab, selector })).cursor;
  const click = { permission: 'approved-once', requestId: crypto.randomUUID(), origin: site.url, path: '/rows', label: 'Details', target: '#preview' };
  const options = { selector, cursor, until: 'button', click };
  await assert.rejects(job(tab, 'start', { ...options, click: { ...click, path: '/wrong' } }), /path/);
  await assert.rejects(job(tab, 'start', { ...options, click: { ...click, label: 'Pay' } }), /Sensitive/);
  await job(tab, 'start', options);
  const button = '<button type="button" id="preview">Details</button>';
  const show = html => run(tab, `document.querySelector("main").innerHTML='${html}'`);
  await show(button);
  assert.equal((await resultOf(tab)).click, 'dispatched');
  const count = () => run(tab, 'return document.body.dataset.count');
  assert.match(await count(), /"1"/);
  await mcp.call('fl_mission', { tab, action: 'cancel' });
  await reset();
  await assert.rejects(job(tab, 'start', options), /Duplicate/);
  await assert.rejects(job(tab, 'start', { ...options, click: { ...click, requestId: click.requestId.toUpperCase() } }), /Duplicate/);
  for (const html of [button + button, '<form>' + button + '</form>', '<button type="button" id="other">Details</button>']) {
    await reset();
    await job(tab, 'start', { ...options, click: { ...click, requestId: crypto.randomUUID() } });
    await show(html);
    assert.equal((await resultOf(tab)).click, 'blocked');
    assert.match(await count(), /"0"/);
    await mcp.call('fl_mission', { tab, action: 'cancel' });
  }
});
