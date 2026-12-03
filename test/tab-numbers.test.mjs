// Tab numbers: from each tab's place, as the user sees it, the browsers one after another, with no gap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TabNumbers } from '../dist/tab-numbers.js';

const plain = (changed) => Object.fromEntries([...changed].map(([k, v]) => [k, v]));

test('numbers follow the tabs order, the browsers one after another, with no gap', () => {
  const reg = new TabNumbers(null);
  assert.deepEqual(plain(reg.sync('A', [10, 11, 12])), { A: { 10: 1, 11: 2, 12: 3 } });
  // Another browser continues the numbering: "tab 4" is in browser B only.
  assert.deepEqual(plain(reg.sync('B', [7, 8])), { B: { 7: 4, 8: 5 } });
  assert.deepEqual(reg.find(4), { instance: 'B', tabId: 7 });
  // Tab 11 of A closes: the tabs after it move up one, in A and in B.
  assert.deepEqual(plain(reg.sync('A', [10, 12])), { A: { 10: 1, 12: 2 }, B: { 7: 3, 8: 4 } });
  assert.equal(reg.find(5), undefined);
  assert.equal(reg.numberOf('A', 12), 2);
  // A tab dragged to the front takes number 1; nothing that did not change is sent again.
  assert.deepEqual(plain(reg.sync('A', [12, 10])), { A: { 12: 1, 10: 2 } });
  assert.deepEqual(plain(reg.sync('A', [12, 10])), {});
});

test('a browser that left frees its numbers, the browsers after it move up', () => {
  const reg = new TabNumbers(null);
  reg.sync('A', [1, 2]);
  reg.sync('B', [5]);
  assert.deepEqual(plain(reg.drop('A')), { B: { 5: 1 } });
  assert.deepEqual(plain(reg.drop('A')), {});
  // Back, it comes first again: the order of the browsers stays.
  assert.deepEqual(plain(reg.sync('A', [3])), { A: { 3: 1 }, B: { 5: 2 } });
});

test('the order of the browsers survives a relay restart, read from the numbers of 2.11.0 too', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rocketwright-numbers-'));
  const file = join(dir, 'tab-numbers.json');
  const reg = new TabNumbers(file);
  reg.sync('B', [9]);
  reg.sync('A', [5]);
  assert.match(readFileSync(file, 'utf8'), /"order":\["B","A"\]/);
  const again = new TabNumbers(file);
  assert.deepEqual(plain(again.sync('A', [5])), { A: { 5: 1 } });
  assert.deepEqual(plain(again.sync('B', [9])), { B: { 9: 1 }, A: { 5: 2 } });
  // 2.11.0 kept a number per tab: the browser with the smallest numbers comes first.
  writeFileSync(file, JSON.stringify({ entries: [{ n: 30, instance: 'X' }, { n: 2, instance: 'Y' }, { n: 40, instance: 'X' }] }));
  const old = new TabNumbers(file);
  old.sync('X', [1]);
  assert.deepEqual(plain(old.sync('Y', [2])), { Y: { 2: 1 }, X: { 1: 2 } });
});
