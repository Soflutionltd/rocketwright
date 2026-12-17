import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright-core';
import { snapshotScript } from '../dist/page-scripts.js';
import { createSnapshotIndex } from '../dist/snapshot-index.js';

let browser;
before(async () => {
  browser = await chromium.launch({ headless: true, executablePath: process.env.ROCKETWRIGHT_CHROME });
});
after(async () => browser?.close());

async function fixture(t, html) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(`<!doctype html>${html}`);
  const index = await page.evaluateHandle(createSnapshotIndex);
  const read = (options = {}) => page.evaluate(snapshotScript, { max: 100, text: 0, prefix: '', index, ...options });
  const compare = async (options) => {
    const warm = await read(options);
    assert.deepEqual(warm, await read({ ...options, index: undefined }));
    return warm;
  };
  return { page, read, compare, index };
}

test('a repeated snapshot skips ordinary descriptions and text:0 never reads the body or scope text', async (t) => {
  const { page, read } = await fixture(t, `<section><h2>Actions</h2><button>First</button>
    <a href="#">Second</a><button>Third</button></section>`);
  await page.evaluate(() => {
    window.reads = 0;
    const getAttribute = Element.prototype.getAttribute;
    Element.prototype.getAttribute = function (name) {
      if (name === 'aria-label') window.reads++;
      return getAttribute.call(this, name);
    };
    for (const root of [document.body, document.querySelector('section')]) {
      Object.defineProperty(root, 'innerText', { get() { throw new Error('unrequested text'); } });
    }
  });
  const first = await read();
  assert.equal(await page.evaluate(() => window.reads), 3);
  assert.deepEqual(await read(), first);
  assert.deepEqual((await read({ within: 'Actions' })).lines, first.lines);
  assert.equal(await page.evaluate(() => window.reads), 3);
  await page.evaluate(() => document.querySelector('a').setAttribute('aria-label', 'Updated'));
  const changed = await read();
  assert.deepEqual(changed.lines, ['[e1] button "First"', '[e2] link "Updated"', '[e3] button "Third"']);
  assert.equal(await page.evaluate(() => window.reads), 4);
  await page.evaluate(() => document.querySelector('button').setAttributeNS('urn:test', 'title', 'Namespaced'));
  assert.equal((await read()).lines[0], '[e1] button "Namespaced"');
});

test('CSS, labels, form properties and selected options remain live without DOM mutations', async (t) => {
  const { page, read, compare } = await fixture(t, `<style></style>
    <h1>Title</h1><button id="go">Next<span> step</span></button><a href="#">Back</a>
    <label for="field">First<span> name</span></label><input id="field" value="A">
    <input type="checkbox" aria-label="Keep"><textarea aria-label="Notes"></textarea>
    <select aria-label="Size"><option>Small</option><option>Large</option></select>`);
  const first = await read();
  assert.equal(first.lines[0], '[e1] button "Next step"');
  assert.equal(first.lines[2], '[e3] text "First name" = "A"');
  await page.evaluate(() => {
    const sheet = document.styleSheets[0];
    sheet.insertRule('span { display:none }');
    sheet.insertRule('a { opacity:0 }');
    sheet.insertRule('h1 { text-transform:uppercase }');
    document.querySelector('#field').value = 'B';
    document.querySelector('[type=checkbox]').checked = true;
    document.querySelector('textarea').value = 'Changed';
    document.querySelector('select').selectedIndex = 1;
  });
  const changed = await compare();
  assert.deepEqual(changed.heads, ['# TITLE']);
  assert.deepEqual(changed.lines, [
    '[e1] button "Next"', '[e3] text "First" = "B"', '[e4] checkbox "Keep" (checked)',
    '[e5] textarea "Notes" = "Changed"', '[e6] select "Size" = "Large"',
  ]);
  await page.evaluate(() => {
    document.styleSheets[0].deleteRule(1);
    document.querySelector('#go').disabled = true;
    document.querySelector('#go').insertAdjacentHTML('afterend', '<label for="go">Continue</label>');
  });
  assert.deepEqual((await compare()).lines.slice(0, 2), ['[e1] button "Continue" (disabled)', '[e2] link "Back"']);
});

test('reorders, replacements, external names, dynamic shadow roots and options match a full snapshot', async (t) => {
  const { page, read, compare } = await fixture(t, `<section><p id="tip">Hint</p><button>One</button>
    <button>Two</button></section><div id="host"></div><div role="dialog" hidden><button>Close</button></div>`);
  await read();
  await page.evaluate(() => {
    const [one, two] = document.querySelectorAll('button');
    one.before(two);
    two.textContent = '';
    two.setAttribute('aria-labelledby', 'tip');
    document.querySelector('#host').attachShadow({ mode: 'open' }).innerHTML = '<a href="#">Inside</a>';
  });
  assert.deepEqual((await compare()).lines, ['[e2] button "Hint"', '[e1] button "One"', '[e3] link "Inside"']);
  await page.evaluate(() => {
    document.querySelector('#tip').firstChild.nodeValue = 'Updated';
    document.querySelectorAll('button')[1].outerHTML = '<button title="Replacement">Other</button>';
    document.querySelector('#host').shadowRoot.querySelector('a').textContent = 'Changed';
  });
  const updated = await compare({ prefix: 'f2:', text: 7, within: 'page' });
  assert.deepEqual(updated.lines, ['[f2:e2] button "Updated"', '[f2:e4] button "Replacement"', '[f2:e3] link "Changed"']);
  assert.equal(updated.body, 'Updated');
  assert.equal((await compare({ max: 1 })).more, true);
  await page.evaluate(() => {
    document.querySelector('[role=dialog]').hidden = false;
    document.querySelector('[role=dialog]').setAttribute('aria-modal', 'true');
  });
  assert.deepEqual((await compare()).lines, ['[e5] button "Close"']);
  assert.deepEqual((await compare({ within: 'Updated' })).lines, ['[e2] button "Updated"', '[e4] button "Replacement"']);
  assert.equal((await compare({ within: 'page' })).lines.length, 4);
});

test('cache contains no text or values; forged hints cannot suppress names, change roles or bypass masking', async (t) => {
  const { page, read, index } = await fixture(t, `<button>Private name</button><button role="tab">Tab</button>
    <input aria-label="Field" value="ordinary"><input aria-label="Key" type="password" value="private">
    <input aria-label="Code" data-fl-secret value="protected"><select aria-label="Choice"><option>Selected</option></select>`);
  const first = await read();
  assert.match(first.lines[2], /ordinary/);
  assert.doesNotMatch(first.lines.join('\n'), /private|protected/);
  assert.match(await index.evaluate((cache) => cache.recipes), /^[ab-]+$/);
  await index.evaluate((cache) => Object.defineProperty(cache, 'recipes', { value: 'bbbbbb', configurable: true }));
  await page.evaluate(() => {
    document.querySelector('button').setAttribute('aria-label', 'Real name');
    const field = document.querySelector('[type=password]');
    field.type = 'text';
    field.setAttribute('data-fl-secret', '');
    for (const input of document.querySelectorAll('[data-fl-secret]')) {
      Object.defineProperty(input, 'value', { get() { throw new Error('marked field read'); } });
    }
  });
  const forged = await read();
  assert.deepEqual(forged.lines.slice(0, 2), ['[e1] button "Real name"', '[e2] tab "Tab"']);
  assert.doesNotMatch(forged.lines.join('\n'), /private|protected/);
  const hidden = await read({ hideValues: true });
  assert.doesNotMatch(hidden.lines.join('\n'), / = "/);
  assert.deepEqual((await read()).lines, forged.lines);
});

test('a large list uses bounded storage and never consults page-provided caches', async (t) => {
  const { page, read, index } = await fixture(t, '<button>Item</button>'.repeat(550));
  const options = { max: 600 };
  const first = await read(options);
  assert.equal(first.lines.length, 550);
  assert.equal(await index.evaluate((cache) => cache.recipes.length), 512);
  assert.deepEqual(await read(options), first);
  await page.evaluate(() => {
    Object.defineProperty(Object.prototype, 'index', { value: { read: () => ({ candidates: [], hosts: [] }) }, writable: true });
  });
  assert.deepEqual(await read({ ...options, index: undefined }), first);
  assert.deepEqual(await page.evaluate(snapshotScript, { ...options, text: 0, prefix: '' }), first);
  assert.deepEqual(await read(options), first);
});

test('one scoped control is complete even if the rest of the catalog is long', async (t) => {
  const { read } = await fixture(t, Array.from({ length: 200 }, (_, i) =>
    '<section><h2>Row ' + i + '</h2><button>Pick ' + i + '</button></section>').join(''));
  const scoped = await read({ within: 'Row 199', max: 1 });
  assert.equal(scoped.more, false);
  assert.equal(scoped.lines.length, 1);
  assert.match(scoped.lines[0], /Pick 199/);
  assert.equal((await read({ max: 1 })).more, true);
});
