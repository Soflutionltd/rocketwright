// Where fl_capture_secret puts a captured value, tested without a browser: the store step alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fakeOp = new URL('./fake-op.mjs', import.meta.url).pathname;
process.env.ROCKETWRIGHT_PASSWORDS = `1password:${fakeOp}`;
process.env.ROCKETWRIGHT_HOME = mkdtempSync(join(tmpdir(), 'rocketwright-'));
const { store, parseDestination } = await import('../dist/capture.js');

test('a token goes into 1Password as an API credential, through a real pipe (1Password CLI ignores a socket)', async () => {
  const created = join(mkdtempSync(join(tmpdir(), 'rocketwright-op-')), 'created.json');
  process.env.FAKE_OP_CREATED = created;
  try {
    await store('cfut_abcdefghijklmnopqrstuvwxyz0123', parseDestination('1password:Soflution/Cloudflare BrandCheck'));
  } finally {
    delete process.env.FAKE_OP_CREATED;
  }
  const { vault, item } = JSON.parse(readFileSync(created, 'utf8'));
  assert.equal(vault, 'Soflution');
  assert.equal(item.title, 'Cloudflare BrandCheck');
  assert.equal(item.category, 'API_CREDENTIAL');
  assert.deepEqual(item.fields.map((f) => [f.id, f.type]), [['credential', 'CONCEALED']]);
});
