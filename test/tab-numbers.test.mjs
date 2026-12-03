// Tab numbers: unique across browsers, kept while a tab is open, given back after a browser restart, never handed
// to a new tab right after the old one closed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TabNumbers, NUMBER_COOLDOWN_MS, NUMBER_FORGET_MS } from '../dist/tab-numbers.js';

const T0 = 1_000_000_000_000;

test('numbers are unique across browsers and stay while tabs open and close around them', () => {
  const reg = new TabNumbers(null);
  assert.deepEqual(reg.sync('A', 's1', [{ tabId: 10, url: 'https://a.test/' }, { tabId: 11, url: 'https://b.test/' }], T0), { 10: 1, 11: 2 });
  // Another browser continues the numbering: "tab 3" is in browser B only.
  assert.deepEqual(reg.sync('B', 'x1', [{ tabId: 10, url: 'https://c.test/' }], T0), { 10: 3 });
  // Tab 10 of A closes, a tab opens: 2 stays 2, the new tab does not take 1 (just freed) but 4.
  assert.deepEqual(reg.sync('A', 's1', [{ tabId: 11, url: 'https://b.test/x' }, { tabId: 12, url: 'https://d.test/' }], T0 + 1000), { 11: 2, 12: 4 });
  assert.deepEqual(reg.find(3), { instance: 'B', session: 'x1', tabId: 10 });
  assert.equal(reg.find(1), undefined);
  assert.equal(reg.numberOf('A', 12), 4);
  // Once the wait is over, 1 is given again.
  assert.deepEqual(reg.sync('A', 's1', [{ tabId: 11, url: 'https://b.test/x' }, { tabId: 12, url: 'https://d.test/' }, { tabId: 13, url: '' }], T0 + 1000 + NUMBER_COOLDOWN_MS), { 11: 2, 12: 4, 13: 1 });
});

test('after a browser restart, restored tabs take their numbers back by their address', () => {
  const reg = new TabNumbers(null);
  reg.sync('A', 's1', [{ tabId: 5, url: 'https://a.test/' }, { tabId: 6, url: 'https://b.test/' }, { tabId: 7, url: 'https://c.test/' }], T0);
  // New session, new tab ids: a.test and c.test come back, b.test does not, a new site opens.
  const back = reg.sync('A', 's2', [{ tabId: 1, url: 'https://c.test/' }, { tabId: 2, url: 'https://a.test/' }, { tabId: 3, url: 'https://new.test/' }], T0 + 5000);
  assert.equal(back[2], 1);
  assert.equal(back[1], 3);
  // 2 (b.test) was freed a moment ago: the new tab gets 4.
  assert.equal(back[3], 4);
  // The extension reloaded (new session, same tab ids and addresses): every tab keeps its number.
  assert.deepEqual(reg.sync('A', 's3', [{ tabId: 1, url: 'https://c.test/' }, { tabId: 2, url: 'https://a.test/' }, { tabId: 3, url: 'https://new.test/' }], T0 + 6000), { 1: 3, 2: 1, 3: 4 });
});

test('a browser not connected keeps its numbers, forgotten after two weeks; the numbers survive a relay restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rocketwright-numbers-'));
  const file = join(dir, 'tab-numbers.json');
  const reg = new TabNumbers(file);
  reg.sync('A', 's1', [{ tabId: 5, url: 'https://a.test/' }], T0);
  assert.match(readFileSync(file, 'utf8'), /"instance":"A"/);
  const again = new TabNumbers(file);
  assert.deepEqual(again.sync('B', 'x1', [{ tabId: 9, url: 'https://b.test/' }], T0 + 1000), { 9: 2 });
  assert.deepEqual(again.find(1), { instance: 'A', session: 's1', tabId: 5 });
  assert.deepEqual(again.sync('B', 'x1', [{ tabId: 9, url: 'https://b.test/' }], T0 + NUMBER_FORGET_MS + 1), { 9: 2 });
  assert.equal(again.find(1), undefined);
});
