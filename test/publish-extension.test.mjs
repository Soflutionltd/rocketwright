// The Chrome Web Store refuses to send a version to review: what the publishing script reads in the answer and says.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listingRefusal, refusalOf } from '../scripts/cws-refusal.mjs';

const DASHBOARD = 'https://chrome.google.com/webstore/devconsole/publisher/item/edit';
// The body the API v2 answers a :publish with when the item's listing is not acceptable (400).
const refused = {
  error: {
    code: 400,
    message: 'Your submission does not meet the requirements to be published in the store. Check the Developer Dashboard for steps to resolve.',
    status: 'INVALID_ARGUMENT',
    details: [
      { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'INVALID_ITEM_METADATA', domain: 'chromewebstore.googleapis.com', metadata: { itemId: 'item', publisherId: 'publisher' } },
      { '@type': 'type.googleapis.com/google.rpc.LocalizedMessage', locale: 'en-US', message: 'Your submission does not meet the requirements to be published in the store.' },
      { '@type': 'type.googleapis.com/google.rpc.Help', links: [{ description: 'Edit Item Link', url: 'https://chrome.google.com/webstore/devconsole/publisher/item/edit?from=api' }] },
    ],
  },
};

test('a listing the store refuses is told as such: the draft waits, nothing was submitted, and where to fix it', () => {
  const refusal = refusalOf(refused);
  assert.deepEqual(refusal, {
    message: refused.error.message,
    reason: 'INVALID_ITEM_METADATA',
    link: 'https://chrome.google.com/webstore/devconsole/publisher/item/edit?from=api',
  });
  const told = listingRefusal(refusal, '2.6.0', DASHBOARD);
  assert.match(told, /Version 2\.6\.0 is uploaded and waits as a draft/);
  assert.match(told, /INVALID_ITEM_METADATA/);
  assert.ok(told.includes(refused.error.message), 'Google\'s own words are kept');
  assert.ok(told.includes('edit?from=api'), 'the page Google points to');
  assert.match(told, /Nothing was submitted, and the version already published stays online\./);
  // Google gave no link: the item's page in the dashboard.
  const noLink = refusalOf({ error: { message: 'no', details: [{ reason: 'INVALID_ITEM_METADATA' }] } });
  assert.ok(listingRefusal(noLink, '2.6.0', DASHBOARD).includes(DASHBOARD));
});

test('any other refusal stays the plain error it was', () => {
  for (const body of [
    { error: { code: 403, message: 'The caller does not have permission', details: [{ reason: 'PERMISSION_DENIED' }] } },
    { error: { code: 400, message: 'bad request' } },
    { raw: '<html>502</html>' },
    {},
    undefined,
  ]) assert.equal(listingRefusal(refusalOf(body), '2.6.0', DASHBOARD), null);
  assert.deepEqual(refusalOf({ error: { message: 'bad request' } }), { message: 'bad request' });
});
