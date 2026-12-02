// The local filter between Playwright and the browser (attach mode) hands out the browser's whole debugging
// protocol: only the connection Rocketwright itself opens may get through, never a web page or another address.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer, WebSocket } from 'ws';

const { startCdpFilter } = await import('../dist/cdp-filter.js');

let browser;
let filter;
let reached = 0;

before(async () => {
  // A stand-in for the browser's debugging port: it answers every command.
  browser = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => browser.once('listening', resolve));
  browser.on('connection', (socket) => {
    reached++;
    socket.on('message', (m) => socket.send(JSON.stringify({ id: JSON.parse(String(m)).id, result: { product: 'Fake/1.0' } })));
  });
  filter = await startCdpFilter(`ws://127.0.0.1:${browser.address().port}/devtools/browser/x`);
});

after(() => { filter.close(); browser.close(); });

// What a connection gets: the answer to Browser.getVersion, or the reason it was turned away.
const ask = (url, options) => new Promise((resolve) => {
  const socket = new WebSocket(url, options);
  socket.on('open', () => socket.send(JSON.stringify({ id: 1, method: 'Browser.getVersion' })));
  socket.on('message', (m) => { resolve(JSON.parse(String(m)).result.product); socket.close(); });
  socket.on('unexpected-response', (_req, res) => { resolve(`refused ${res.statusCode}`); res.destroy(); });
  socket.on('error', (e) => resolve(`refused ${e.message}`));
});

test('the address Rocketwright was given reaches the browser', async () => {
  assert.equal(await ask(filter.url), 'Fake/1.0');
});

test('another path on the same port is refused before the browser is reached', async () => {
  const { origin } = new URL(filter.url.replace(/^ws/, 'http'));
  const before = reached;
  for (const path of ['/', '/devtools/browser/x', '/' + 'a'.repeat(64)]) {
    assert.match(await ask(origin.replace(/^http/, 'ws') + path), /^refused/, path);
  }
  assert.equal(reached, before);
});

test('a web page is refused even with the right address', async () => {
  const before = reached;
  assert.match(await ask(filter.url, { origin: 'https://example.com' }), /^refused/);
  assert.equal(reached, before);
});
