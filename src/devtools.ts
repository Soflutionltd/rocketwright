import type { CDPSession, Page, Worker } from 'playwright-core';
import { setTimeout as sleep } from 'node:timers/promises';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { ownsTestExtensions, singleTestExtension, TEST } from './browser.js';
import { config } from './config.js';
import { assertNoSecret, assertNoSecretIn, drivenIn, getTab, pageBrowser, withDeadline } from './engine.js';

interface Request {
  tab: string;
  action: 'performance' | 'memory' | 'styles' | 'extensions' | 'worker' | 'checkVersion';
  durationMs?: number;
  profile?: boolean;
  selector?: string;
  extensionId?: string;
  reset?: boolean;
}

const busy = new WeakSet<Page>();
const memory = new WeakMap<Page, { document: string; tab: string; sample: Record<string, number> }>();
const round = (value: number) => Math.round(value * 100) / 100;

// Never send a heap dump or a CPU profile to the agent. Both can contain private strings.
async function measureMemory(session: CDPSession) {
  const [heap, dom] = await Promise.all([
    session.send('Runtime.getHeapUsage'),
    session.send('Memory.getDOMCounters'),
  ]);
  return { usedBytes: heap.usedSize, allocatedBytes: heap.totalSize, documents: dom.documents,
    nodes: dom.nodes, listeners: dom.jsEventListeners };
}

function compareMemory(page: Page, tab: string, document: string, reset: boolean, sample: Record<string, number>) {
  const previous = memory.get(page);
  if (reset || !previous || previous.tab !== tab || previous.document !== document) {
    memory.set(page, { document, tab, sample });
    return { baseline: true, sample };
  }
  const delta = Object.fromEntries(Object.entries(sample).map(([name, value]) => [name, value - previous.sample[name]!]));
  return { baseline: false, sample, delta };
}

async function counters(session: CDPSession) {
  const { metrics } = await session.send('Performance.getMetrics');
  return new Map(metrics.map(({ name, value }) => [name, value]));
}

async function measurePerformance(session: CDPSession, duration: number, profile: boolean, signal?: AbortSignal) {
  await session.send('Performance.enable');
  if (profile) {
    await session.send('Profiler.enable');
    await session.send('Profiler.setSamplingInterval', { interval: 2000 });
    await session.send('Profiler.start');
  }
  const start = await counters(session);
  await sleep(duration, undefined, { signal });
  const end = await counters(session);
  const delta = (key: string, factor = 1) => {
    const first = start.get(key);
    const last = end.get(key);
    return first === undefined || last === undefined ? null : round((last - first) * factor);
  };
  const windowMs = delta('Timestamp', 1000);
  if (!windowMs || windowMs < 0) throw new Error('No performance counters for this tab.');
  const report = {
    windowMs, tasksMs: delta('TaskDuration', 1000), scriptMs: delta('ScriptDuration', 1000),
    layoutMs: delta('LayoutDuration', 1000), styleMs: delta('RecalcStyleDuration', 1000),
    layouts: delta('LayoutCount'), styleRecalculations: delta('RecalcStyleCount'),
    heapChangeBytes: delta('JSHeapUsedSize'), nodeChange: delta('Nodes'),
  };
  if (!profile) return report;
  const { profile: cpu } = await session.send('Profiler.stop');
  const hotSpots = cpu.nodes.filter(n => n.hitCount && n.callFrame.lineNumber >= 0)
    .sort((a, b) => b.hitCount! - a.hitCount!).slice(0, 8)
    .map(({ callFrame: frame, hitCount }) => ({
      scriptId: frame.scriptId, line: frame.lineNumber + 1, column: frame.columnNumber + 1, samples: hitCount,
    }));
  return { ...report, samples: cpu.samples?.length ?? 0, hotSpots };
}

// No arbitrary properties (content, urls and custom variables can carry application data).
const styleProperties = [
  'display', 'visibility', 'opacity', 'pointer-events', 'position', 'z-index', 'box-sizing',
  'width', 'height', 'overflow-x', 'overflow-y', 'color', 'background-color',
  'font-size', 'font-weight', 'line-height', 'white-space', 'text-overflow',
];

async function styles(page: Page, selector: string) {
  const values = await page.evaluate(({ selector, properties }) => {
    const element = document.querySelector(selector);
    if (!element) return null;
    const style = getComputedStyle(element);
    return properties.map(property => style.getPropertyValue(property));
  }, { selector, properties: styleProperties });
  if (!values) throw new Error('No element matches this selector in the main document.');
  if (!Array.isArray(values) || values.length !== styleProperties.length ||
      !values.every(value => typeof value === 'string' && value.length <= 128))
    throw new Error('Invalid computed styles.');
  const computed = Object.fromEntries(styleProperties.map((property, index) => [property, values[index]]));
  const flags = [];
  if (computed.display === 'none') flags.push('display:none');
  if (computed.visibility !== 'visible') flags.push('visibility:' + computed.visibility);
  if (Number(computed.opacity) === 0) flags.push('opacity:0');
  if (computed['pointer-events'] === 'none') flags.push('pointer-events:none');
  if (computed.width === '0px' || computed.height === '0px') flags.push('zero-size');
  return { computed, flags };
}

// chrome.debugger cannot attach a second CDP session. Use only the page's public,
// coarser counters on relayed tabs. No relay permissions, injected observers or timers.
async function pageCounters(page: Page) {
  const values = await page.evaluate(() => {
    const heap = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    return [
      performance.timeOrigin, performance.now(), document.getElementsByTagName('*').length,
      heap?.usedJSHeapSize ?? -1, performance.getEntriesByType('resource').length,
      performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? -1,
      nav ? nav.responseStart - nav.requestStart : -1,
    ] as const;
  });
  if (!Array.isArray(values) || values.length !== 7 || !values.every(Number.isFinite))
    throw new Error('Invalid page counters.');
  const [origin, now, elements, used, resources, paint, response] = values;
  return { origin, now, elements, used, resources, paint, response };
}

async function relayReport(page: Page, request: Request, check: () => void, signal?: AbortSignal) {
  const first = await pageCounters(page);
  check();
  if (request.action === 'memory') {
    const sample: Record<string, number> = { elements: first.elements };
    if (first.used >= 0) sample.approximateUsedBytes = first.used;
    return { source: 'page', ...compareMemory(page, request.tab, String(first.origin), !!request.reset, sample) };
  }
  await sleep(request.durationMs ?? 1000, undefined, { signal });
  check();
  const last = await pageCounters(page);
  check();
  if (last.origin !== first.origin) throw new Error('Page navigated during diagnostics. Measurement discarded.');
  return {
    source: 'page', windowMs: round(last.now - first.now), elementChange: last.elements - first.elements,
    bufferedResourceChange: last.resources - first.resources,
    approximateHeapChangeBytes: first.used < 0 || last.used < 0 ? null : last.used - first.used,
    firstContentfulPaintMs: last.paint < 0 ? null : round(last.paint),
    responseWaitMs: last.response < 0 ? null : round(last.response),
  };
}

function workerId(worker: Worker) {
  return /^chrome-extension:\/\/([a-p]{32})\//.exec(worker.url())?.[1];
}

function checkExtensions(page: Page) {
  const ctx = page.context();
  if (pageBrowser(page).browser !== TEST || !ownsTestExtensions(ctx))
    throw new Error('Only the owner of a test browser launched with unpacked extensions can inspect its workers.');
  if (config.allowedDomains.length) throw new Error('Extension diagnostics are unavailable with a domain allowlist.');
  assertNoSecretIn(ctx, 'Extension diagnostics');
  if (drivenIn(ctx) !== 1) throw new Error('Keep a single driven tab in this test browser for extension diagnostics.');
}

async function workerInfo(worker: Worker) {
  const id = workerId(worker);
  const info = await worker.evaluate(() => {
    const runtime = (globalThis as typeof globalThis & {
      chrome: { runtime: { getManifest(): { name: string; version: string } } };
    }).chrome.runtime;
    const manifest = runtime.getManifest();
    const resources = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
    return { name: manifest.name.slice(0, 100), version: manifest.version, uptimeMs: Math.round(performance.now()),
      resources: resources.length, transferBytes: resources.reduce((sum, item) => sum + item.transferSize, 0) };
  });
  return { id, ...info };
}

async function extensionReport(page: Page, request: Request, check: () => void) {
  checkExtensions(page);
  const ctx = page.context();
  const active = ctx.serviceWorkers().filter(worker => workerId(worker));
  if (request.action === 'extensions') {
    return { activeWorkers: await Promise.all(active.map(workerInfo)) };
  }
  if (!request.extensionId) throw new Error('Specify extensionId from the extensions report.');
  const worker = active.find(w => workerId(w) === request.extensionId);
  if (!worker) throw new Error('No active worker for that extension in this test browser.');
  const info = await workerInfo(worker);
  if (request.action === 'worker') return info;
  check();
  checkExtensions(page);
  // Do not guess which folder owns a worker, accept a path from the caller or restart Chrome.
  const folder = singleTestExtension(ctx);
  if (!folder || active.length !== 1) throw new Error('Version comparison needs exactly one test extension and one active worker.');
  const file = await open(join(folder, 'manifest.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Expected a regular extension manifest up to 1 MiB.');
    const manifest: unknown = JSON.parse(await file.readFile('utf8'));
    if (!manifest || typeof manifest !== 'object' || !('version' in manifest) || typeof manifest.version !== 'string' ||
        !/^\d{1,5}(?:\.\d{1,5}){0,3}$/.test(manifest.version))
      throw new Error('Invalid extension version on disk.');
    return { runningVersion: info.version, diskVersion: manifest.version, matches: manifest.version === info.version };
  } catch {
    throw new Error('Cannot read the test extension version from its manifest.');
  } finally {
    await file.close();
  }
}

export async function diagnose(page: Page, request: Request, caller?: AbortSignal) {
  caller?.throwIfAborted();
  const controller = new AbortController();
  const { signal } = controller;
  const check = () => {
    signal.throwIfAborted();
    if (getTab(request.tab) !== page) throw new Error('Tab changed during diagnostics.');
    assertNoSecret(page, 'Diagnostics');
  };
  check();
  if (busy.has(page)) throw new Error('A diagnostic is already running on this tab.');
  busy.add(page);
  let session: CDPSession | undefined;
  const measure = async () => {
    const { action } = request;
    if (action === 'extensions' || action === 'worker' || action === 'checkVersion') {
      const report = await extensionReport(page, request, check);
      check();
      checkExtensions(page);
      return report;
    }
    const relayed = pageBrowser(page).viaExtension;
    if (request.profile && (relayed || config.allowedDomains.length))
      throw new Error('CPU profiling needs a dedicated browser without a domain allowlist.');
    if (action === 'styles') {
      if (!request.selector) throw new Error('Specify a CSS selector for styles.');
      const report = await styles(page, request.selector);
      check();
      return report;
    }
    if (relayed) return await relayReport(page, request, check, signal);
    const attached = await page.context().newCDPSession(page);
    // The attachment itself may finish after the caller cancelled or the time budget expired.
    if (signal.aborted) {
      await attached.detach();
      signal.throwIfAborted();
    }
    session = attached;
    const document = (await session.send('Page.getFrameTree')).frameTree.frame.loaderId;
    check();
    const sample = action === 'memory' ? await measureMemory(session) : undefined;
    const report = sample ? undefined : await measurePerformance(session, request.durationMs ?? 1000, !!request.profile, signal);
    const current = (await session.send('Page.getFrameTree')).frameTree.frame.loaderId;
    check();
    if (current !== document) throw new Error('Page navigated during diagnostics. Measurement discarded.');
    return sample ? compareMemory(page, request.tab, document, !!request.reset, sample) : report;
  };
  const cancel = () => controller.abort(caller?.reason);
  const cancelled = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  caller?.addEventListener('abort', cancel, { once: true });
  try {
    // Bound the protocol round trips too, including a renderer that stops answering.
    const windowMs = request.action === 'performance' ? request.durationMs ?? 1000 : 0;
    return await withDeadline(Promise.race([measure(), cancelled]), windowMs + 3000);
  } finally {
    caller?.removeEventListener('abort', cancel);
    controller.abort();
    try {
      if (session) await withDeadline(session.detach(), 1000);
    } finally {
      busy.delete(page);
    }
  }
}
