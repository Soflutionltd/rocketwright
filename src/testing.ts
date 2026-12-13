// rocketwright/testing: the test browser for a project's own test files, outside of any agent. A test file
// starts a browser with the extensions under test, serves its saved pages, opens them and reads what the page
// or an extension's content scripts make of them. Run the files with `rocketwright test <files>`.
import type { Page } from 'playwright-core';
import { asCall } from './as-call.js';
import { evaluateInExtension, launchTestBrowser, serveFolder, type ServedFolder } from './test-browser.js';

export { installBrowser, testBrowserPath } from './test-browser.js';

export interface TestPage {
  /** The address the page is on. */
  url(): string;
  /** Runs code in the page: an expression answers its value, any other code runs as a function body. */
  evaluate(code: string): Promise<unknown>;
  /** Runs code where this extension's content scripts run (its name or id), waiting up to timeout ms for them. */
  inExtension(extension: string, code: string, timeout?: number): Promise<unknown>;
  /** Puts the keyboard focus on the first element matching this CSS selector. */
  focus(selector: string): Promise<void>;
  close(): Promise<void>;
}

export interface TestSession {
  /** Opens a page: a full address, or a path inside the served folder ("checkout.html"). */
  open(address: string): Promise<TestPage>;
  /** http://127.0.0.1:<port> when a folder is served, else null. */
  origin: string | null;
  close(): Promise<void>;
}

function wrap(page: Page): TestPage {
  return {
    url: () => page.url(),
    evaluate: (code) => page.evaluate(asCall(code)),
    inExtension: (extension, code, timeout) => evaluateInExtension(page, extension, code, timeout),
    focus: (selector) => page.locator(selector).first().focus(),
    close: () => page.close(),
  };
}

/**
 * Starts a test browser (headless, empty profile deleted on close) with these extension folders loaded and,
 * if serve names a folder, that folder served on 127.0.0.1.
 */
export async function startTestSession(o: { extensions?: string[]; serve?: string; headless?: boolean } = {}): Promise<TestSession> {
  const served: ServedFolder | null = o.serve ? await serveFolder(o.serve) : null;
  let browser;
  try {
    browser = await launchTestBrowser({ extensions: o.extensions, headless: o.headless });
  } catch (e) {
    await served?.close();
    throw e;
  }
  return {
    origin: served?.origin ?? null,
    async open(address) {
      const url = /^[a-z][a-z0-9+.-]*:/i.test(address)
        ? address
        : served
          ? new URL(address.replace(/^\/+/, ''), `${served.origin}/`).href
          : (() => { throw new Error(`"${address}" is not a full address, and no folder is served (pass serve).`); })();
      const page = await browser.ctx.newPage();
      await page.goto(url, { waitUntil: 'load' });
      return wrap(page);
    },
    async close() {
      await browser.close();
      await served?.close();
    },
  };
}
