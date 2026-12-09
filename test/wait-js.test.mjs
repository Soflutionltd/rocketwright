// {do:"wait", js} goes on the moment its condition holds: a page that draws a button after 600 ms costs about
// 600 ms, not a fixed pause, and a check that reads an element not drawn yet counts as "not yet", not as a failure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { performPage } from '../dist/engine.js';

const page_ = `<!doctype html><body><script>
  setTimeout(() => { const b = document.createElement('button'); b.id = 'buy'; b.textContent = 'Acheter'; document.body.append(b); }, 600);
</script></body>`;

test('wait js ends within a few tens of milliseconds of the condition, and answers its value', async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(page_);
  const start = Date.now();
  // Reads a property of an element that is not there yet: an error until it is drawn, then its text.
  const v = await performPage(page, { do: 'wait', js: "document.querySelector('#buy').textContent", ms: 5000 });
  const took = Date.now() - start;
  assert.equal(v, 'Acheter');
  assert.ok(took >= 550 && took < 900, `took ${took} ms`);
});

test('an element answered by the condition counts as true', async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(page_);
  assert.equal(await performPage(page, { do: 'wait', js: "return document.getElementById('buy')", ms: 5000 }), true);
});

test('a condition still false at the timeout says so', async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<body></body>');
  await assert.rejects(performPage(page, { do: 'wait', js: "document.querySelector('#never').id", ms: 300 }), /still false after 300 ms/);
});
