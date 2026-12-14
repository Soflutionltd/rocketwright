// The guardrails Rocketwright offers a hub: in its initialize answer, each one readable as McpHub reads it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { attachHub } from '../dist/hub.js';
import { readFileSync } from 'node:fs';
import { GUARDRAILS, HUB_GUARDRAILS, cleanModes, guardrailRoutes, setGuardrailModes } from '../dist/guardrails.js';

const settingsList = JSON.parse(readFileSync(new URL('../extension/guardrails.json', import.meta.url), 'utf8'));

const offered = (tool, input) => GUARDRAILS.filter((rule) => {
  const watched = new RegExp(`^${rule.tool.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  return watched.test(tool) && (!rule.match || new RegExp(rule.match).test(input));
});

test('every guardrail is one a hub accepts', () => {
  assert.ok(GUARDRAILS.length > 0 && GUARDRAILS.length <= 50);
  const seen = new Set();
  for (const rule of GUARDRAILS) {
    assert.deepEqual(Object.keys(rule).filter((key) => !['id', 'tool', 'match', 'use', 'why'].includes(key)), [], rule.tool);
    assert.match(rule.id, /^[a-z0-9-]+$/);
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

test('the extension settings name every rule, and only those', () => {
  assert.deepEqual(settingsList.map((rule) => rule.id), GUARDRAILS.map((rule) => rule.id));
  for (const rule of settingsList) assert.ok(rule.title && rule.detail, rule.id);
});

test('the user\'s modes go to the hub, and nothing else from the extension', () => {
  assert.deepEqual(cleanModes({ 'open-url': 'off', 'cdp-script': 'ask', 'open-browser-app': 'sometimes', nope: 'off' }), { 'open-url': 'off', 'cdp-script': 'ask' });
  assert.deepEqual(cleanModes('off'), {});
  assert.ok(setGuardrailModes({ 'open-url': 'off' }));
  assert.ok(!setGuardrailModes({ 'open-url': 'off' }), 'nothing changed');
  const routes = guardrailRoutes();
  assert.equal(routes.length, GUARDRAILS.length);
  assert.ok(routes.every((route) => !('id' in route)));
  const openUrl = GUARDRAILS.findIndex((rule) => rule.id === 'open-url');
  assert.equal(routes[openUrl].mode, 'off');
  assert.equal(routes.filter((route) => 'mode' in route).length, 1);
  assert.ok(setGuardrailModes({}));
  assert.ok(guardrailRoutes().every((route) => !('mode' in route)));
});

test('the initialize answer gives the guardrails, without the extension\'s ids', async () => {
  const s = new McpServer({ name: 'rocketwright', version: 'test' });
  attachHub(s, () => {});
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await s.connect(serverSide);
  const client = new Client({ name: 'SomeHub', version: '1' });
  await client.connect(clientSide);
  const offer = client.getServerCapabilities()?.experimental?.[HUB_GUARDRAILS];
  assert.deepEqual(offer, { routes: GUARDRAILS.map(({ id: _id, ...rule }) => rule) });
  await client.close();
});
