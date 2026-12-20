import test from 'node:test';
import assert from 'node:assert/strict';
import { SharedWindows, workSite } from '../dist/shared-windows.js';

test('40 simultaneous conversations share one window and own distinct tabs', async () => {
  const broker = new SharedWindows(), tabs = [];
  let created = 0;
  async function create(windowId) {
    await new Promise(resolve => setImmediate(resolve));
    const key = 'W' + (windowId ?? ++created);
    tabs.push({ id: tabs.length + 1, windowKey: key, window: windowId ?? created });
    return { key, id: 'tab-' + tabs.length };
  }
  const ids = await Promise.all(Array.from({ length: 40 }, () => broker.open('profile', 99, async () => tabs, create)));
  assert.equal(new Set(ids).size, 40);
  assert.equal(created, 1);
  assert.equal(tabs.length, 40);
});

test('chooses the existing work window, ignores a recycled number and isolates profiles', async () => {
  const broker = new SharedWindows();
  const tabs = [{ id: 37, windowKey: 'W7', window: 12 }];
  const open = async (browser, anchor) => broker.open(browser,anchor,async()=>tabs,async native => {
    if (native === undefined) tabs.push({id: 44, windowKey: 'W8', window: 33});
    return {id: String(native), key: native === undefined ? 'W8' : 'W7'};
  });
  assert.equal(await open('work',37),'12');
  assert.equal(await open('personal',888),'undefined');
  tabs[0] = {id:39,windowKey:'W7',window:21};
  assert.equal(await open('work',37),'undefined');
  assert.equal(await open('work',37),'33');
});
test('a failed inventory does not create a window or block future calls',async()=>{
  const broker = new SharedWindows();
  await assert.rejects(broker.open('p',3,async()=>{throw new Error('offline')},async()=>assert.fail()),/offline/);
  assert.equal(await broker.open('p',3,async()=>[{id:3,window:4}],async n=>({id:String(n)})),'4');
});

test('work sites group subdomains without merging hosted tenants or different local apps', () => {
  assert.equal(workSite('https://fr.example.co.uk/account'), workSite('https://developers.example.co.uk/apps/'));
  assert.notEqual(workSite('https://one.github.io'), workSite('https://two.github.io'));
  assert.notEqual(workSite('http://127.0.0.1:8080'), workSite('http://127.0.0.1:8090'));
  assert.notEqual(workSite('https://example.org'), workSite('https://example.org.invalid'));
  assert.equal(workSite('about:blank'), '');
});
