import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkCourlyLogin } from '../dist/courly-login.js';

const url = 'https://openrouter.ai/sign-in';
const request = { tab: 't1', courlyAccount: 'person@example.test', from: 'notifications@openrouter.ai' };
const envelope = (over = {}) => ({ 'com.soflution.mcphub/courly-login': {
  tab: 't1', account: request.courlyAccount, value: '012345', expires: Date.now() + 20_000, ...over,
} });

test('Courly handoff requires the approved tab, site, account, time and fixed sender', () => {
  assert.equal(checkCourlyLogin(url, request, envelope()).code, '012345');
  for (const address of ['http://openrouter.ai', 'https://openrouter.ai.example.test', 'https://sub.openrouter.ai', 'https://openrouter.ai:8443']) {
    assert.throws(() => checkCourlyLogin(address, request, envelope()), /Nothing was typed/);
  }
  assert.throws(() => checkCourlyLogin(url, request), /Nothing was typed/);
  for (const change of [{ tab: 't2' }, { account: 'other@example.test' }, { expires: 0 }, { expires: NaN }, { value: 'wrong' }]) {
    assert.throws(() => checkCourlyLogin(url, request, envelope(change)), /Nothing was typed/);
  }
  for (const change of [{ from: 'other@example.test' }, { site: 'openrouter.ai' }, { pattern: '.*' }]) {
    assert.throws(() => checkCourlyLogin(url, { ...request, ...change }, envelope()), /Nothing was typed/);
  }
});
