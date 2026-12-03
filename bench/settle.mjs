// Benchmark of the wait after a click, the way an agent works on a real site: a click loads its result from the
// server a moment later (300 to 1200 ms here, like a form step or a search), then the agent reads it, then follows a
// link to the next page. Ten steps, three ways of calling Rocketwright:
//   fixed: a 3 s pause after every click (what agents add when they cannot tell when the page is done);
//   none:  no pause (fast, but the agent may read the page before the result came);
// We measure the wall time of the ten steps and how many reads found the right result.
//   node bench/settle.mjs            (RUNS=3 by default; MODES=fixed,none to choose)
import http from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { testEnv, cli } from '../test/helpers.mjs';

const RUNS = Number(process.env.RUNS || 3);
const STEPS = 10;
const MODES = (process.env.MODES || 'fixed,none').split(',');
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
// The same server delays on every run: 300 to 1200 ms.
const delayOf = (n) => 300 + ((n * 373) % 900);

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const n = Number(url.searchParams.get('n') || 1);
  if (url.pathname === '/api') {
    setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ text: `Result ${n}` })); }, delayOf(n));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<!doctype html><title>Step ${n}</title><h1>Step ${n}</h1>
    <button id="load" type="button">Load result</button><p id="out">Nothing yet</p><a id="next" href="/step?n=${n + 1}">Next step</a>
    <script>
      load.onclick = async () => { out.textContent = 'Loading...'; const r = await fetch('/api?n=${n}').then((x) => x.json()); out.textContent = r.text; };
    </script>`);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const c = new Client({ name: 'bench-settle', version: '1' });
await c.connect(new StdioClientTransport({ command: process.execPath, args: [cli], env: testEnv(), stderr: 'ignore' }));
const call = async (name, a) => {
  const r = await c.callTool({ name, arguments: a });
  const t = r.content.map((x) => x.text ?? '').join('\n');
  if (r.isError) throw new Error(`${name}: ${t.slice(0, 300)}`);
  return t;
};

async function run(mode) {
  const tab = /Tab (t\d+)/.exec(await call('fl_open', { url: `${base}/step?n=1`, text: 0 }))[1];
  const pause = mode === 'fixed' ? [{ do: 'wait', ms: 3000 }] : [];
  let right = 0;
  const started = Date.now();
  for (let n = 1; n <= STEPS; n++) {
    await call('fl_act', { tab, snapshot: false, actions: [{ do: 'click', selector: '#load' }, ...pause] });
    const read = await call('fl_extract', { tab, js: 'return document.getElementById("out").textContent' });
    if (read.includes(`Result ${n}`)) right++;
    if (n < STEPS) await call('fl_act', { tab, snapshot: false, actions: [{ do: 'click', selector: '#next' }, ...pause] });
  }
  const ms = Date.now() - started;
  await call('fl_close', { tab });
  return { ms, right };
}

const results = {};
for (const mode of MODES) {
  const runs = [];
  for (let i = 0; i < RUNS; i++) runs.push(await run(mode));
  results[mode] = { medianMs: median(runs.map((r) => r.ms)), rightReads: `${median(runs.map((r) => r.right))}/${STEPS}` };
  console.log(`${mode.padEnd(6)} ${String(results[mode].medianMs).padStart(6)} ms for ${STEPS} steps, right reads ${results[mode].rightReads}`);
}
await c.close();
server.close();
