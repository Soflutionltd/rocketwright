#!/usr/bin/env node
// Stands in for LocalVault's MCP server (vault-mcp) in tests: JSON-RPC lines on stdin and stdout.
import { createInterface } from 'node:readline';

const item = { id: 'L1', kind: 'login', title: 'Fixture shop', username: 'ann@example.com', urls: ['http://127.0.0.1/login'], account_name: 'Perso', has_totp: true, autofill_only: false, deleted: false, archived: false };
const answers = {
  search_items: () => ({ items: [item] }),
  get_item: () => ({ ...item, password: 'S3cret pass&"42' }),
  get_totp: () => ({ code: '123456', seconds_remaining: 20 }),
};
const out = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') out({ id: message.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake-vault-mcp', version: '1' } } });
  else if (message.method === 'tools/call') {
    const answer = answers[message.params.name];
    out({ id: message.id, result: answer ? { content: [{ type: 'text', text: JSON.stringify(answer(message.params.arguments)) }], isError: false } : { content: [{ type: 'text', text: 'unknown tool' }], isError: true } });
  }
});
