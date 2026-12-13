// RUNS=20 ROCKETWRIGHT_CLI=/path/to/dist/cli.js node bench/perf.mjs
// One warm-up per case. Time the whole form task, but only fl_act (including its snapshot) for clicks.
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startFixture } from '../test/fixture.mjs';
import { cli, testEnv } from '../test/helpers.mjs';
import { FORM, startTaskSite } from './task-site.mjs';

const runs = Number(process.env.RUNS ?? 20);
if (!Number.isSafeInteger(runs) || runs < 1) throw new Error('RUNS must be a positive integer');
const entry = resolve(process.env.ROCKETWRIGHT_CLI ?? cli);
const env = testEnv({ NO_UPDATE_NOTIFIER: '1', ROCKETWRIGHT_PASSWORDS: 'off' });
// testEnv inherits the shell, including any explicit profile override.
env.ROCKETWRIGHT_PROFILE = join(env.ROCKETWRIGHT_HOME, 'profile');
const client = new Client({ name: 'rocketwright-perf', version: '1' });

async function call(name, args) {
  const reply = await client.callTool({ name, arguments: args });
  const text = reply.content.map((part) => part.text ?? '').join('\n');
  const failure = text.split('\n').find((line) => line.includes('FAILED'));
  if (reply.isError || failure || !text.trim()) throw new Error(`${name}: ${failure || text || 'empty reply'}`);
  return text;
}

// Same order, selectors and final server-validated wait as the Rocketwright task in tasks.mjs.
const selects = new Set(['country', 'language', 'timezone', 'industry', 'budget', 'referral', 'hours']);
const checks = ['size', 'contact', 'newsletter', 'terms'];
const formActions = [
  ...Object.entries(FORM).filter(([name]) => !checks.includes(name)).map(([name, value]) =>
    selects.has(name) ? { do: 'select', selector: `select[name=${name}]`, value }
      : { do: 'fill', selector: `[name=${name}]`, value }),
  { do: 'check', selector: `input[name=size][value="${FORM.size}"]` },
  { do: 'check', selector: `input[name=contact][value=${FORM.contact}]` },
  { do: 'check', selector: 'input[name=newsletter]' },
  { do: 'check', selector: 'input[name=terms]' },
  { do: 'click', selector: 'button' },
  { do: 'wait', text: 'request received' },
];

async function measure(url, actions, expectedText) {
  const start = performance.now();
  const opened = await call('fl_open', { url, text: 0 });
  const tab = /Tab (t\d+)/.exec(opened)?.[1];
  if (!tab) throw new Error(`fl_open: no tab in ${opened}`);
  try {
    if (expectedText) {
      const before = performance.now();
      const snapshot = await call('fl_act', { tab, actions, diff: false });
      const elapsed = performance.now() - before;
      // Check the page text, never a wait description that could echo the expected string.
      if (!snapshot.split('\n').some((line) => line.startsWith('Text:') && line.includes(expectedText))) {
        throw new Error(`Snapshot missing "${expectedText}"`);
      }
      return elapsed;
    }
    await call('fl_act', { tab, actions, snapshot: false });
  } finally {
    await call('fl_close', { tab });
  }
  return performance.now() - start;
}

async function bench(label, url, actions, expectedText) {
  const times = [];
  let firstError;
  for (let sample = 0; sample <= runs; sample++) {
    try {
      const elapsed = await measure(url, actions, expectedText);
      if (sample > 0) times.push(elapsed);
    } catch (error) {
      process.exitCode = 1;
      const message = error.message.split('\n')[0].slice(0, 140);
      if (sample === 0) process.stderr.write(`${label} warm-up: ${message}\n`);
      else firstError ??= message;
    }
  }
  times.sort((left, right) => left - right);
  const count = times.length;
  const median = count ? (times[Math.floor((count - 1) / 2)] + times[Math.floor(count / 2)]) / 2 : null;
  const p95 = times[Math.ceil(0.95 * count) - 1];
  const ms = (value) => (value?.toFixed(1) ?? '-').padStart(7);
  process.stdout.write(`${label.padEnd(18)} median ${ms(median)} ms  p95 ${ms(p95)} ms  ` +
    `ok ${count}/${runs}  errors ${runs - count}${firstError ? `  ${firstError}` : ''}\n`);
}

let fixture, tasks;
try {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry], env, stderr: 'inherit' }));
  fixture = await startFixture();
  tasks = await startTaskSite();
  const slow = `${fixture.url}/slow-load`;
  const rows = `${fixture.url}/rows`;
  const load = { do: 'click', selector: '#load' };
  process.stdout.write(`${entry} | ${runs} runs + 1 warm-up per case | timings for successes only\n`);
  await bench('form-30 (total)', `${tasks.url}/form`, formActions);
  await bench('slow-auto', slow, [load], 'Result ready');
  await bench('slow-wait', slow, [load, { do: 'wait', text: 'Result ready' }], 'Result ready');
  await bench('click-css', rows, [{ do: 'click', selector: 'tr:nth-child(2) button' }], 'deleted beta-token');
  await bench('click-within', rows, [{ do: 'click', role: 'button', name: 'Delete', within: 'beta-token' }], 'deleted beta-token');
} finally {
  fixture?.server.close();
  tasks?.server.close();
  await client.close();
  await rm(env.ROCKETWRIGHT_HOME, { recursive: true, force: true, maxRetries: 3 });
}
