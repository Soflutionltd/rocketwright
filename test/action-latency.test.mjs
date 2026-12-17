import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { connect, testEnv } from './helpers.mjs';
import { startFixture } from './fixture.mjs';

let mcp, site;
before(async () => {
  site = await startFixture();
  mcp = await connect(testEnv({ NO_UPDATE_NOTIFIER: '1' }));
});
after(async () => {
  await mcp.client.close();
  site.server.close();
});

async function run(t, setup, actions) {
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_open', { url: site.url }))[1];
  t.after(() => mcp.call('fl_close', { tab }));
  const ready = await mcp.call('fl_act', { tab, snapshot: false, actions: [{ do: 'eval', js: `${setup}\nreturn true;` }] });
  assert.match(ready, /eval -> true/);
  const answer = await mcp.call('fl_act', { tab, snapshot: false, actions });
  assert.doesNotMatch(answer, /FAILED/);
  return answer;
}

test('a form field replaced after change and fetch is resolved afresh, with real input events', async (t) => {
  const answer = await run(t, `
    const old = document.querySelector('[name=plate]');
    window.inputs = [];
    document.addEventListener('input', e => {
      if (e.target.name === 'plate') inputs.push([e.target === old ? 'old' : 'new', e.target.value]);
    });
    document.querySelector('select').addEventListener('change', async () => {
      await fetch('/api/slow');
      old.replaceWith(old.cloneNode());
    });
  `, [
    { do: 'select', selector: 'select', value: '15' },
    { do: 'fill', selector: 'input[name=plate]', value: 'NEW' },
    { do: 'eval', js: 'inputs' },
  ]);
  assert.match(answer, /eval -> \[\["new","NEW"\]\]/);
});

test('a visible button on the old screen does not release the next click, including chained requests', async (t) => {
  const answer = await run(t, `
    document.body.innerHTML = '<button id="start">Start</button><button id="next">Continue</button>';
    window.clicks = [];
    document.querySelector('#next').onclick = () => clicks.push('stale');
    document.querySelector('#start').onclick = async () => {
      await fetch('/rows');
      setTimeout(async () => {
        await fetch('/api/slow');
        document.querySelector('#next').onclick = () => clicks.push('new');
      }, 20);
    };
  `, [
    { do: 'click', selector: '#start' },
    { do: 'click', selector: '#next' },
    { do: 'eval', js: 'clicks' },
  ]);
  assert.match(answer, /eval -> \["new"\]/);
});

test('a newly revealed target is still subject to the engine actionability checks', async (t) => {
  const answer = await run(t, `
    document.body.innerHTML = '<button id="start">Start</button><input hidden disabled>';
    document.querySelector('button').onclick = () => {
      const input = document.querySelector('input');
      input.hidden = false;
      setTimeout(() => { input.disabled = false; }, 80);
    };
  `, [
    { do: 'click', selector: '#start' },
    { do: 'fill', selector: 'input', value: 'ready' },
    { do: 'eval', js: 'document.querySelector("input").value' },
  ]);
  assert.match(answer, /eval -> "ready"/);
});

test('within resolves the correct row past the first 60 identical buttons', async (t) => {
  const answer = await run(t, `
    document.body.innerHTML = Array.from({ length: 90 }, (_, i) =>
      '<div>Row ' + i + '<button>Open</button></div>').join('');
    document.addEventListener('click', e => { window.chosen = e.target.parentElement.textContent; });
  `, [
    { do: 'click', role: 'button', name: 'Open', within: 'Row 81' },
    { do: 'eval', js: 'chosen' },
  ]);
  assert.match(answer, /eval -> "Row 81Open"/);
});

test('wheel waits for scrolling and also finishes at the end of the page', async (t) => {
  const answer = await run(t, 'document.body.style.height = "3000px";', [
    { do: 'scroll', y: 5000 },
    { do: 'eval', js: 'scrollY > 0' },
    { do: 'scroll', y: 100 },
    { do: 'eval', js: 'scrollY > 0' },
  ]);
  assert.equal(answer.match(/eval -> true/g)?.length, 2);
});

test('wait js with an unresolved promise respects the server deadline', async () => {
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_open', { url: site.url }))[1];
  try {
    const answer = await mcp.expectError('fl_act', { tab, snapshot: false, actions: [
      { do: 'wait', js: 'new Promise(() => {})', ms: 150 },
    ] });
    assert.match(answer, /FAILED wait: the condition was still false after 150 ms/);
  } finally {
    await mcp.call('fl_close', { tab });
  }
});

test('a newly created control can be used while a separate request is pending', async (t) => {
  const answer = await run(t, `
    document.body.innerHTML = '<button id="start">Start</button>';
    window.events = [];
    document.querySelector('#start').onclick = () => {
      fetch('/api/slow').then(() => events.push('background'));
      const field = document.createElement('input');
      field.id = 'created';
      field.oninput = () => events.push('input');
      document.body.append(field);
      const confirmation = document.createElement('span');
      confirmation.textContent = 'New form ready';
      document.body.append(confirmation);
    };
  `, [
    { do: 'click', selector: '#start', readyText: 'New form ready' },
    { do: 'fill', selector: '#created', value: 'ready' },
    { do: 'eval', js: 'events[0]' },
  ]);
  assert.match(answer, /eval -> "input"/);
});

test('a provisional field created after the click is not used before replacement', async (t) => {
  const answer = await run(t, `
    document.body.innerHTML = '<button id="prepare">Prepare</button>';
    window.events = [];
    document.querySelector('#prepare').onclick = async () => {
      const field = document.createElement('input');
      field.id = 'created';
      document.body.append(field);
      field.oninput = () => events.push('temporary');
      await fetch('/api/slow');
      const final = field.cloneNode();
      final.oninput = () => events.push('finished');
      field.replaceWith(final);
    };
  `, [
    { do: 'click', selector: '#prepare' },
    { do: 'fill', selector: '#created', value: 'ready' },
    { do: 'eval', js: 'events' },
  ]);
  assert.match(answer, /eval -> \["finished"\]/);
});

test('a prior confirmation stops a click before any submission', async (t) => {
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_open', { url: site.url }))[1];
  t.after(() => mcp.call('fl_close', { tab }));
  await mcp.call('fl_act', { tab, actions: [{ do: 'eval',
    js: `document.body.innerHTML='<button>Prepare</button><span>Already ready</span>';
      window.clicks = 0; document.querySelector('button').onclick = () => clicks++;` }] });
  const reply = await mcp.expectError('fl_act', { tab, actions: [
    { do: 'click', selector: 'button', readyText: 'Already ready' }] });
  assert.match(reply, /already present.*No click sent/);
  assert.match(await mcp.call('fl_act', { tab, actions: [{ do: 'eval', js: 'window.clicks' }] }), /eval -> 0/);
});

test('recorded clicks keep the new result condition on replay and export', async () => {
  const name = 'new-result';
  await mcp.call('fl_record_start', { name });
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_open', { url: site.url + '/slow-load' }))[1];
  try {
    const reply = await mcp.call('fl_act', { tab, diff: false, actions: [
      { do: 'click', selector: '#load', readyText: 'Result ready' }] });
    assert.match(reply, /Text: .*Result ready/);
  } finally {
    await mcp.call('fl_record_stop');
    await mcp.call('fl_close', { tab });
  }
  const spec = await mcp.call('fl_flow_export', { name });
  assert.match(spec, /getByText\("Result ready", \{ exact: true \}\).count\(\)/);
  assert.match(spec, /getByText\("Result ready", \{ exact: true \}\).waitFor/);
  const replay = await mcp.call('fl_run', { name });
  assert.doesNotMatch(replay, /FAILED/);
  assert.match(replay, /Result ready/);
});

test('a variable cannot become a recorded confirmation or leave a partial flow', async (t) => {
  const name = 'invalid-confirmation';
  await mcp.call('fl_record_start', { name });
  const tab = /Tab (t\d+)/.exec(await mcp.call('fl_open', { url: site.url + '/slow-load' }))[1];
  t.after(() => mcp.call('fl_close', { tab }));
  const failure = await mcp.expectError('fl_act', { tab, actions: [
    { do: 'click', selector: '#load', readyText: 'Ready {{code}}' }] });
  assert.match(failure, /No click sent/);
  assert.match(await mcp.expectError('fl_record_stop'), /Recording discarded/);
  assert.match(await mcp.call('fl_snapshot', { tab }), /Nothing yet/);
});
