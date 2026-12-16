import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { prepareVault, localDestination, providers } from '../dist/oauth-vault.js';

const vault = randomUUID(), id = randomUUID();
const title = 'Example OAuth Test';
const target = 'localvault:' + vault + '/' + title;
const fake = 'GOCSPX-' + 'A'.repeat(28);
const origin = providers['google-oauth'].host;
function fixture(override = {}) {
  const calls = [];
  const call = async (tool, args) => {
    calls.push(tool);
    const results = {
      list_vaults: { vaults: [{ id: vault, account_id: 'a', name: 'Test', role: 'admin', autofill_only: false }] },
      search_items: { items: [] },
      create_item: args.confirm ? { applied: true, vault_id: vault, item_id: id } : { status: 'plan', applied: false },
      get_item: { item_id: id, vault_id: vault, account_id: 'a', title, kind: 'api', password: fake }
    };
    return override[tool] ? override[tool](args) : results[tool];
  };
  return { calls, call };
}

test('preflight performs no write, save verifies the exact item', async () => {
  const { call, calls } = fixture();
  const destination = await prepareVault('google-oauth',target,call);
  assert.deepEqual(calls,['list_vaults','search_items','create_item']);
  await destination.save(fake,origin);
  assert.deepEqual(calls.slice(3),['list_vaults','search_items','create_item','get_item']);
});
test('refuses another issuer, an ambiguous vault and an existing destination',async () => {
  assert.throws(() => localDestination('localvault:personal/name'));
  const {call,calls} = fixture();
  const ready = await prepareVault('google-oauth',target,call);
  await assert.rejects(ready.save(fake,origin + '.example.org'));
  await assert.rejects(ready.save('junk',origin));
  assert.equal(calls.length,3);
  for (const bad of [{list_vaults:()=>({vaults:[]})},{search_items:()=>({items:[{title,vault_id:vault}]})}]) {
    await assert.rejects(prepareVault('google-oauth',target,fixture(bad).call));
  }
});
test('wrong read-back or errors containing secrets fail without echoing them', async () => {
  for (const get_item of [()=>({}),()=>{throw new Error(fake); }]) {
    const ready = await prepareVault('google-oauth',target,fixture({get_item}).call);
    await assert.rejects(ready.save(fake,origin),e=>!e.message.includes(fake));
  }
});
test('an Entra key requires the Entra origin and a single delimited value', () => {
  const re = new RegExp('^'+providers['entra-oauth'].form+'$');
  assert.equal(re.test('test~'+'a'.repeat(35)),true);
  assert.equal(re.test(fake),false);
  assert.equal(re.test(randomUUID()),false);
});
