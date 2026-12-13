// The test browser: a throwaway Chromium with a profile of its own, deleted when it closes, that loads the
// extensions it is given from their folders. It is for checking an extension under development on saved pages,
// never for browsing: it has no sign-ins and is not one of the user's browsers. Shared by the "test" browser of
// fl_open and by the rocketwright/testing module that test files import outside of any agent.
import { chromium, type BrowserContext, type CDPSession, type Page } from 'playwright-core';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { config } from './config.js';
import { asCall } from './as-call.js';
import { chromeForTestingPath } from './browser.js';

export interface TestBrowser {
  ctx: BrowserContext;
  /** The extension folders loaded, resolved to absolute paths, in the order given. */
  extensions: string[];
  close(): Promise<void>;
}

/** The Chromium the test browser runs: ROCKETWRIGHT_CHROME, the one installed by rocketwright install-browser, or Chrome for Testing. */
export function testBrowserPath(): string {
  if (config.chromePath) return config.chromePath;
  const bundled = chromium.executablePath();
  if (bundled && existsSync(bundled)) return bundled;
  const cft = chromeForTestingPath();
  if (cft) return cft;
  throw new Error('No Chromium for the test browser: run "rocketwright install-browser" once, or set ROCKETWRIGHT_CHROME to a Chromium or Chrome for Testing.');
}

/** Runs a command of the browser engine's own command line (download a browser, open a trace), answering its exit code. */
async function engineCommand(args: string[]): Promise<number | null> {
  const require = createRequire(import.meta.url);
  const cli = join(dirname(require.resolve('playwright-core/package.json')), 'cli.js');
  const child = spawn(process.execPath, [cli, ...args], { stdio: 'inherit' });
  return new Promise<number | null>((done, failed) => { child.once('exit', done); child.once('error', failed); });
}

/**
 * Downloads the Chromium build this Rocketwright drives (about 150 MB, once per version), for the test browser and CI.
 * withDeps: also installs the system libraries it needs (Linux CI images, with sudo).
 */
export async function installBrowser(o: { withDeps?: boolean } = {}): Promise<void> {
  const code = await engineCommand(['install', ...(o.withDeps ? ['--with-deps'] : []), 'chromium']);
  if (code !== 0) throw new Error(`The Chromium download failed (exit code ${code}).`);
}

/** Opens a trace saved by fl_trace in its viewer (a local window; the trace never leaves this computer). */
export async function showTrace(file: string): Promise<void> {
  if (!existsSync(file)) throw new Error(`No trace at ${resolve(file)}.`);
  const code = await engineCommand(['show-trace', resolve(file)]);
  if (code !== 0) throw new Error(`The trace viewer stopped with exit code ${code}.`);
}

function extensionFolder(path: string): string {
  const dir = resolve(path);
  if (!existsSync(join(dir, 'manifest.json'))) throw new Error(`No extension in ${dir}: the folder has no manifest.json.`);
  return dir;
}

/**
 * Starts a test browser: headless unless headless is false, with a new empty profile and these extension folders
 * loaded unpacked. Closing it deletes the profile.
 */
export async function launchTestBrowser(o: { extensions?: string[]; headless?: boolean } = {}): Promise<TestBrowser> {
  const extensions = (o.extensions ?? []).map(extensionFolder);
  const profile = mkdtempSync(join(tmpdir(), 'rocketwright-test-'));
  const list = extensions.join(',');
  const load = extensions.length
    ? [`--disable-extensions-except=${list}`, `--load-extension=${list}`, '--disable-features=DisableLoadExtensionCommandLineSwitch']
    : [];
  let ctx: BrowserContext;
  try {
    ctx = await chromium.launchPersistentContext(profile, {
      executablePath: testBrowserPath(),
      headless: o.headless !== false,
      viewport: { width: 1280, height: 860 },
      // Extensions only run when the browser is not started with every extension turned off.
      ignoreDefaultArgs: extensions.length ? ['--disable-extensions'] : [],
      args: ['--no-first-run', '--no-default-browser-check', ...load],
    });
  } catch (e) {
    rmSync(profile, { recursive: true, force: true });
    throw e;
  }
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await ctx.close().catch(() => {});
    rmSync(profile, { recursive: true, force: true });
  };
  ctx.on('close', () => { if (!closed) { closed = true; rmSync(profile, { recursive: true, force: true }); } });
  return { ctx, extensions, close };
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2',
};

export interface ServedFolder {
  /** http://127.0.0.1:<port> */
  origin: string;
  folder: string;
  close(): Promise<void>;
}

/** Serves a folder on 127.0.0.1 (a free port) for local test pages: files only, nothing outside the folder. */
export async function serveFolder(path: string): Promise<ServedFolder> {
  const folder = resolve(path);
  if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Error(`Not a folder: ${folder}.`);
  const server: Server = createServer((req, res) => {
    let file: string;
    try {
      const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://local').pathname);
      file = resolve(folder, `.${pathname}`);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const inside = relative(folder, file);
    if (inside.startsWith('..') || isAbsolute(inside) || inside.split(sep).includes('..')) {
      res.writeHead(403).end();
      return;
    }
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
    if (!existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found');
      return;
    }
    res.writeHead(200, { 'content-type': TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(readFileSync(file));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The local page server has no port.');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    folder,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

interface ExecutionContext {
  id: number;
  origin: string;
  name: string;
  auxData?: { frameId?: string; type?: string };
}

/**
 * Runs code in the space of an extension's content scripts on this page (its isolated world), where the extension
 * keeps what the page itself cannot read. world: the extension's name as its manifest gives it, or its id. The
 * content scripts must have run: waits up to timeout ms for them. Code that reads as one expression answers its
 * value, any other code runs as a function body (end it with return <value>).
 */
export async function evaluateInExtension(page: Page, world: string, code: string, timeout = 5000): Promise<unknown> {
  const wanted = world.trim().toLowerCase();
  if (!wanted) throw new Error('Name the extension whose space to run in (its name or id).');
  const cdp: CDPSession = await page.context().newCDPSession(page);
  try {
    const contexts: ExecutionContext[] = [];
    cdp.on('Runtime.executionContextCreated', (e: { context: ExecutionContext }) => { contexts.push(e.context); });
    cdp.on('Runtime.executionContextDestroyed', (e: { executionContextId: number }) => {
      const at = contexts.findIndex((c) => c.id === e.executionContextId);
      if (at >= 0) contexts.splice(at, 1);
    });
    await cdp.send('Runtime.enable');
    const deadline = Date.now() + timeout;
    let found: ExecutionContext | undefined;
    for (;;) {
      const { frameTree } = (await cdp.send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } };
      found = contexts.find((c) => c.auxData?.frameId === frameTree.frame.id && c.auxData?.type === 'isolated' &&
        c.origin.startsWith('chrome-extension://') &&
        (c.name.trim().toLowerCase() === wanted || c.origin.toLowerCase() === `chrome-extension://${wanted}`));
      if (found || Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!found) {
      const names = [...new Set(contexts.filter((c) => c.origin.startsWith('chrome-extension://')).map((c) => `${c.name} (${c.origin.slice(19)})`))];
      throw new Error(`No content script of "${world}" on this page${names.length ? `; extensions running here: ${names.join(', ')}` : ': no extension runs on it (is it loaded, and does it match this address?)'}.`);
    }
    const result = (await cdp.send('Runtime.evaluate', {
      expression: asCall(code), contextId: found.id, returnByValue: true, awaitPromise: true,
    })) as { result: { value?: unknown }; exceptionDetails?: { text: string; exception?: { description?: string } } };
    if (result.exceptionDetails) {
      throw new Error(`In ${world}: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
    }
    return result.result.value;
  } finally {
    await cdp.detach().catch(() => {});
  }
}
