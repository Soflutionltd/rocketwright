// Tab numbers: each tab's place in its window, from left to right, as the user counts it. Every window starts at 1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TabNumbers } from '../dist/tab-numbers.js';

const plain = (changed) => Object.fromEntries([...changed].map(([k, v]) => [k, v]));
const tabs = (window, ...ids) => ids.map((tabId) => ({ tabId, window }));

test('each window counts its tabs from 1, left to right, whatever the other windows and browsers hold', () => {
  const reg = new TabNumbers(null);
  // A browser with two windows: the second starts at 1 again (its 5th tab is 5, not 5 + the first window's tabs).
  assert.deepEqual(plain(reg.sync('A', [...tabs(1, 10, 11, 12), ...tabs(2, 20, 21, 22, 23, 24)])), { A: { 10: 1, 11: 2, 12: 3, 20: 1, 21: 2, 22: 3, 23: 4, 24: 5 } });
  // Another browser does not move them, and starts at 1 too.
  assert.deepEqual(plain(reg.sync('B', tabs(7, 70, 71))), { B: { 70: 1, 71: 2 } });
  // A number is held once per window: all of them are found, browser by browser.
  assert.deepEqual(reg.findAll(2), [{ instance: 'A', tabId: 11 }, { instance: 'A', tabId: 21 }, { instance: 'B', tabId: 71 }]);
  assert.deepEqual(reg.findAll(5), [{ instance: 'A', tabId: 24 }]);
  assert.deepEqual(reg.findAll(6), []);
  // Tab 11 closes: only the tabs after it in its window move up.
  assert.deepEqual(plain(reg.sync('A', [...tabs(1, 10, 12), ...tabs(2, 20, 21, 22, 23, 24)])), { A: { 10: 1, 12: 2, 20: 1, 21: 2, 22: 3, 23: 4, 24: 5 } });
  assert.equal(reg.numberOf('A', 12), 2);
  // Nothing that did not change is sent again.
  assert.deepEqual(plain(reg.sync('A', [...tabs(1, 10, 12), ...tabs(2, 20, 21, 22, 23, 24)])), {});
  // A tab dragged to the front of its window takes number 1.
  assert.deepEqual(plain(reg.sync('B', tabs(7, 71, 70))), { B: { 71: 1, 70: 2 } });
});

test('a browser that left frees its numbers, the others keep theirs', () => {
  const reg = new TabNumbers(null);
  reg.sync('A', tabs(1, 1, 2));
  reg.sync('B', tabs(9, 5));
  assert.deepEqual(plain(reg.drop('A')), {});
  assert.deepEqual(reg.findAll(1), [{ instance: 'B', tabId: 5 }]);
  assert.deepEqual(plain(reg.drop('A')), {});
  assert.deepEqual(plain(reg.sync('A', tabs(1, 3))), { A: { 3: 1 } });
  // Listed in the order the browsers first came.
  assert.deepEqual(reg.findAll(1), [{ instance: 'A', tabId: 3 }, { instance: 'B', tabId: 5 }]);
});

test('the order of the browsers survives a relay restart, read from the numbers of 2.11.0 too', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rocketwright-numbers-'));
  const file = join(dir, 'tab-numbers.json');
  const reg = new TabNumbers(file);
  reg.sync('B', tabs(1, 9));
  reg.sync('A', tabs(1, 5));
  assert.match(readFileSync(file, 'utf8'), /"order":\["B","A"\]/);
  const again = new TabNumbers(file);
  again.sync('A', tabs(1, 5));
  again.sync('B', tabs(1, 9));
  assert.deepEqual(again.findAll(1), [{ instance: 'B', tabId: 9 }, { instance: 'A', tabId: 5 }]);
  // 2.11.0 kept a number per tab: the browser with the smallest numbers comes first.
  writeFileSync(file, JSON.stringify({ entries: [{ n: 30, instance: 'X' }, { n: 2, instance: 'Y' }, { n: 40, instance: 'X' }] }));
  const old = new TabNumbers(file);
  old.sync('X', tabs(1, 1));
  old.sync('Y', tabs(1, 2));
  assert.deepEqual(old.findAll(1), [{ instance: 'Y', tabId: 2 }, { instance: 'X', tabId: 1 }]);
});

test('a tab sent without its window (an extension before 2.12.3): the browser counts as one window', () => {
  const reg = new TabNumbers(null);
  assert.deepEqual(plain(reg.sync('A', [{ tabId: 1 }, { tabId: 2 }])), { A: { 1: 1, 2: 2 } });
});
