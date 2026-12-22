import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { z } from 'zod';
import { fillContactFields, prefillSchema } from '../dist/prefill.js';

const origin = 'https://example.test';
let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });
async function form(t, extra = '') {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route(origin + '/**', route => route.fulfill({ contentType: 'text/html', body: `
    <form onsubmit="event.preventDefault(); window.submitted=true">
    <label>Legal Entity Name<input data-fl="e1"></label>
    <label>Region<select data-fl="e2"><option value="">Select</option><option value="FR">France</option></select></label>
    <input data-fl="e3" name="captcha" aria-label="Your email">
    <button data-fl="e4">Submit</button>${extra}</form>` }));
  await page.goto(origin);
  return page;
}
const contact = { ref: 'e1', value: 'Example' };
const fill = (page, fields, site = origin) => page.evaluate(fillContactFields, { origin: site, fields });

test('sets ordinary text, select and phone values without a click or submission', async t => {
  const page = await form(t, '<input type="tel" name="workPhoneNumber" data-fl="e5">');
  await fill(page, [contact,{ ref: 'e2', value: 'France' },{ ref: 'e5', value: '01234' }]);
  assert.equal(await page.locator('[data-fl=e1]').inputValue(), 'Example');
  assert.equal(await page.locator('select').inputValue(), 'FR');
  assert.equal(await page.locator('input[type=tel]').inputValue(), '01234');
  assert.equal(await page.locator('[name=captcha]').inputValue(), '');
  assert.equal(await page.evaluate(() => window.submitted), undefined);
});
test('rejects challenges, credentials, duplicate refs, occupied fields and mixed batches before writing', async t => {
  const page = await form(t, `
    <input data-fl="e5" autocomplete="one-time-code" name="phone">
    <input data-fl="e6" type="password" name="email">
    <input data-fl="e7" name="email" value="keep">
    <input data-fl="e8" name="email" hidden>
    <input data-fl="e9" name="email"><input data-fl="e9" name="email">
    <label>Security code<input data-fl="e10" name="address"></label>`);
  for (const ref of ['e3','e4','e5','e6','e7','e8','e9','e10','e11']) {
    await assert.rejects(fill(page, [contact,{ ref, value: 'test' }]), /not an available/);
  }
  await assert.rejects(fill(page, [contact], 'https://other.test'), /origin/);
  assert.equal(await page.locator('[data-fl=e1]').inputValue(), '');
});
test('rechecks the field when a page replaces a target on input', async t => {
  const page = await form(t, '<input data-fl="e5" name="email">');
  await page.evaluate(() => document.querySelector('input').oninput = () => {
    document.querySelector('[data-fl=e5]').name = 'captcha';
  });
  await assert.rejects(fill(page, [contact,{ ref: 'e5', value: 'Example' }]), /not an available/);
  assert.equal(await page.locator('[data-fl=e5]').inputValue(), '');
});
test('does not accept selectors, action keys, keystrokes or frames', () => {
  const schema = z.strictObject(prefillSchema);
  for (const changes of [{ ref: 'f1:e2' },{ ref: 'e1"]' },{ do: 'press' },{ selector: 'input' },{ value: 'a\nb' }]) {
    assert.equal(schema.safeParse({ origin, tab: 't1', fields: [{ ...contact, ...changes }] }).success, false);
  }
});
test('blocks a submit requested synchronously by a change handler', async t => {
  const page = await form(t);
  await page.evaluate(() => document.querySelector('input').onchange = event => event.target.form.requestSubmit());
  await assert.rejects(fill(page, [contact]), /Blocked a form submission/);
  assert.equal(await page.evaluate(() => window.submitted), undefined);
  await page.evaluate(() => document.querySelector('form').requestSubmit());
  assert.equal(await page.evaluate(() => window.submitted), true);
});
test('supports country codes and rejects disguised challenge identifiers', async t => {
  const page = await form(t, `
    <select name="headquartersAddressPhoneCountryCode" data-fl="e5">
      <option value="">Select</option><option value="country:FR">33</option>
    </select>
    <input data-fl="e6" name="phoneCapTcha">`);
  await fill(page, [{ ref: 'e5', value: '33' }]);
  assert.equal(await page.locator('[data-fl=e5]').inputValue(), 'country:FR');
  await assert.rejects(fill(page, [{ ref: 'e6', value: 'test' }]), /not an available/);
});
test('a shared international dialing label is valid only for a telephone field', async t => {
  const page = await form(t, `
    <label>Work Phone Number Intl. Code Phone Number<input type="tel" name="workContactPhone" data-fl="e5"></label>
    <label>Intl. Code Phone Number<input name="phone" data-fl="e6"></label>
    <label>Intl. Code Phone Number<input type="tel" name="verificationCode" data-fl="e7"></label>
    <label>Phone Code<input type="tel" name="phone" data-fl="e8"></label>`);
  await fill(page, [{ ref: 'e5', value: '12345' }]);
  assert.equal(await page.locator('[data-fl=e5]').inputValue(), '12345');
  for (const ref of ['e6', 'e7', 'e8']) {
    await assert.rejects(fill(page, [{ ref, value: 'test' }]), /not an available/);
  }
});
test('normalizes multiline dialing labels and keeps security markers private', async t => {
  const page = await form(t, `
    <label for="phone">Phone Number <select><option>33</option></select>
      Intl. Code
      Phone Number <input type="tel" name="phone" id="phone" data-fl="e5">
    </label>
    <label>Phone Number <input type="tel" name="phone" aria-label="Cap Tcha private" data-fl="e6"></label>`);
  await fill(page, [{ ref: 'e5', value: '12345' }]);
  assert.equal(await page.locator('[data-fl=e5]').inputValue(), '12345');
  await assert.rejects(fill(page, [{ ref: 'e6', value: 'test' }]), error =>
    /protected field/.test(error.message) && !error.message.includes('private'));
});
test('a prefix option abutting its dialing label still identifies a phone field', async t => {
  const page = await form(t, `
    <label for="mobile">Phone Number<select><option>1-876</option></select>Intl. CodePhone Number</label>
    <input id="mobile" type="tel" name="phone" data-fl="e5">`);
  await fill(page, [{ ref: 'e5', value: '12345' }]);
  assert.equal(await page.locator('[data-fl=e5]').inputValue(), '12345');
});
test('repairs only exact accented-letter loss in addresses, leaving other filled inputs alone', async t => {
  const page = await form(t, `
    <label>Town / City<input data-fl="e5"></label>
    <label>Street Address<input data-fl="e6" value="Other"></label>
    <label>Given Name<input data-fl="e7" value="Romy"></label>`);
  await page.locator('[data-fl=e5]').evaluate(field => {
    field.oninput = () => { field.value = field.value.replace(/é/g, ''); };
  });
  const town = [{ ref: 'e5', value: 'Montréal' }];
  await assert.rejects(fill(page, town), /site changed/);
  assert.equal(await page.locator('[data-fl=e5]').inputValue(), 'Montral');
  await fill(page, town);
  assert.equal(await page.locator('[data-fl=e5]').inputValue(), 'Montreal');
  await assert.rejects(fill(page, [{ ref: 'e6', value: 'Allée' }]), /already filled/);
  await assert.rejects(fill(page, [{ ref: 'e7', value: 'Roméy' }]), /already filled/);
});
