// The guardrails Rocketwright offers a hub: in its initialize answer, each one readable as McpHub reads it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { attachHub } from '../dist/hub.js';
import { GUARDRAILS, HUB_GUARDRAILS } from '../dist/guardrails.js';

const offered = (tool, input) => GUARDRAILS.filter((rule) => {
  const watched = new RegExp(`^${rule.tool.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  return watched.test(tool) && (!rule.match || new RegExp(rule.match).test(input));
});

test('every guardrail is one a hub accepts', () => {
  assert.ok(GUARDRAILS.length > 0 && GUARDRAILS.length <= 50);
  const seen = new Set();
  for (const rule of GUARDRAILS) {
    assert.deepEqual(Object.keys(rule).filter((key) => !['tool', 'match', 'use', 'why'].includes(key)), [], rule.tool);
    assert.ok(rule.tool && !/^\*+$/.test(rule.tool), 'a rule on every tool is refused');
    if (rule.match) new RegExp(rule.match);
    assert.match(rule.use, /^fl_[a-z_]+$/);
    assert.ok(rule.why.length <= 200 && !rule.why.includes('\n'));
    const id = `${rule.tool}\u0000${rule.match ?? ''}`;
    assert.ok(!seen.has(id), `twice: ${rule.tool} ${rule.match}`);
    seen.add(id);
  }
});

test('the guardrails send browser work to Rocketwright and leave the rest alone', () => {
  for (const [tool, input] of [
    ['Bash', 'open -a "Google Chrome" https://example.com'],
    ['Bash', 'open https://example.com'],
    ['Bash', 'osascript -e \'tell application "Brave Browser" to activate\''],
    ['Bash', 'playwright open https://example.com'],
    ['Bash', 'node -e "chromium.connectOverCDP(\'http://localhost:9222\')"'],
    ['mcp__claude-in-chrome__navigate', '{"url":"https://example.com"}'],
    ['mcp__computer-use__left_click', '{"app":"Google Chrome"}'],
    ['mcp__Claude_Browser__navigate', 'https://dash.cloudflare.com/'],
  ]) assert.equal(offered(tool, input).length, 1, `${tool}: ${input}`);
  for (const [tool, input] of [
    ['Bash', 'open .'],
    ['Bash', 'open -a Finder ~/Downloads'],
    ['Bash', 'node scripts/build.mjs'],
    ['mcp__Claude_Browser__navigate', 'http://localhost:5173/'],
    ['mcp__computer-use__left_click', '{"app":"Finder"}'],
  ]) assert.equal(offered(tool, input).length, 0, `${tool}: ${input}`);
});

test('the initialize answer offers the guardrails, with no mode', async () => {
  const s = new McpServer({ name: 'rocketwright', version: 'test' });
  attachHub(s, () => {});
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await s.connect(serverSide);
  const client = new Client({ name: 'SomeHub', version: '1' });
  await client.connect(clientSide);
  const offer = client.getServerCapabilities()?.experimental?.[HUB_GUARDRAILS];
  assert.deepEqual(offer, { routes: GUARDRAILS.map((rule) => ({ ...rule })) });
  assert.ok(offer.routes.every((rule) => !('mode' in rule)));
  await client.close();
});
