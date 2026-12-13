import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { readFrame, dropSnapshotIndex } from '../dist/snapshot-index.js';

test('the frame index skips unchanged selector scans, not live values, new shadow roots or structural changes', async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.ROCKETWRIGHT_CHROME });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<input aria-label="Field" value="first"><span id="host"></span><span id="other">New</span>');
  const frame = page.mainFrame();
  const read = (hideValues = false) => readFrame(frame, { prefix: '', max: 100, text: 0, hideValues }, true);
  await page.evaluate(() => {
    const query = document.querySelectorAll.bind(document);
    window.scans = 0;
    document.querySelectorAll = (css) => {
      if (css === '*') window.scans++;
      return query(css);
    };
  });
  assert.match((await read()).lines[0], /first/);
  await page.evaluate(() => {
    document.querySelector('input').value = 'second';
    document.querySelector('#host').attachShadow({ mode: 'open' }).innerHTML = '<button>Shadow</button>';
  });
  assert.deepEqual((await read()).lines, ['[e1] text "Field" = "second"', '[e2] button "Shadow"']);
  assert.equal(await page.evaluate(() => window.scans), 1);
  await page.evaluate(() => document.querySelector('#other').setAttribute('role', 'button'));
  assert.match((await read()).lines[1], /New/);
  assert.equal(await page.evaluate(() => window.scans), 2);
  await page.evaluate(() => document.querySelector('#other').remove());
  assert.equal((await read()).lines.length, 2);
  assert.equal(await page.evaluate(() => window.scans), 3);
  assert.doesNotMatch((await read(true)).lines.join(' '), /second/);
  await page.setContent('<a href="/">Replaced</a>');
  assert.match((await read()).lines[0], /Replaced/);
  dropSnapshotIndex(frame);
});
