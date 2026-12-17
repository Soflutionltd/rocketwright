import type { Browser, Page } from 'playwright-core';
import { z } from 'zod';
import { AGENT, getDriven } from './browser.js';
import { assertAllowed, domainProblem } from './domains.js';
import { assertNoSecret, performPage, withDeadline } from './engine.js';
import { maskUrl, redact } from './secrets.js';

// A CSS selector, never a chain of the engine engines or a step into another frame.
const selector = z.string().trim().min(1).max(500).refine((css) => !css.includes('>>'), 'Give one CSS selector.');
const waitOptions = {
  state: z.enum(['visible', 'hidden', 'attached', 'detached']).optional(),
  ms: z.number().int().min(1).max(15000).optional().describe('Timeout, not a fixed pause.'),
};
const readOptions = {
  wait: z.union([
    z.strictObject({ selector, ...waitOptions }),
    z.strictObject({ text: z.string().trim().min(1).max(500), ...waitOptions }),
  ]).optional(),
  extract: z.strictObject({
    selector: selector.optional().describe('Visible text of matching elements in the main document (default: body).'),
    max: z.number().int().min(1).max(100).optional().describe('Maximum matches (default 20).'),
    text: z.number().int().min(0).max(10000).optional().describe('Maximum characters per page (default 2000, 0 for title only).'),
  }).optional(),
};

function webAddress(address: string): boolean {
  if (!/^https?:\/\//i.test(address) || !URL.canParse(address)) return false;
  const url = new URL(address);
  return !url.username && !url.password;
}

const url = z.string().max(8192).refine(webAddress, 'Use an absolute HTTP(S) URL without credentials.');
const item = z.strictObject({ url, ...readOptions });
export const parallelSchema = z.strictObject({
  urls: z.array(z.union([url, item])).min(1).max(20).describe('Addresses in result order. Each can override wait and extract.'),
  concurrency: z.number().int().min(1).max(4).optional().describe('Simultaneous reads (default 4).'),
  browser: z.literal(AGENT).optional(),
  ...readOptions,
});

function checkPage(page: Page) {
  if (!webAddress(page.url())) throw new Error('Blocked: the page left HTTP(S) or its address contains credentials.');
  assertAllowed(page.url());
  assertNoSecret(page, 'Reading this page');
}

async function readOne(browser: Browser, { url, wait, extract }: z.infer<typeof item>) {
  assertAllowed(url);
  // Each job owns its entire context, including popups. No login state, registered tabs,
  // recorder hooks or recovery by another conversation, even while navigation is pending.
  const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' });
  try {
    await context.route('**/*', (route) => {
      const request = route.request();
      return ['GET', 'HEAD'].includes(request.method()) && webAddress(request.url()) && !domainProblem(request.url())
        ? route.continue() : route.abort('blockedbyclient');
    });
    const page = await context.newPage();
    // Chromium rejects goto for an empty HTTP error page after reporting its status.
    let navigationStatus: number | undefined;
    page.on('response', (reply) => {
      if (reply.request().isNavigationRequest() && reply.frame() === page.mainFrame()) {
        navigationStatus = reply.status();
      }
    });
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch((failure: unknown) => {
      if (navigationStatus && navigationStatus >= 400 && failure instanceof Error && failure.message.includes('ERR_HTTP_RESPONSE_CODE_FAILURE')) {
        throw new Error(`HTTP ${navigationStatus}`);
      }
      throw failure;
    });
    checkPage(page);
    if (response && response.status() >= 400) throw new Error(`HTTP ${response.status()}`);
    if (wait) {
      const target = 'selector' in wait ? { selector: `css=${wait.selector}` } : { text: wait.text };
      await withDeadline(performPage(page, { do: 'wait', ...target, state: wait.state, ms: wait.ms }), (wait.ms ?? 15000) + 1000);
      checkPage(page);
    }
    const address = page.url();
    const limit = extract?.text ?? 2000;
    const matches = page.locator(`css=${extract?.selector ?? 'body'}`).filter({ visible: true });
    const [title, body] = await withDeadline(Promise.all([
      page.title(),
      limit ? matches.evaluateAll((nodes, max) => nodes.slice(0, max)
        .map((node) => (node as HTMLElement).innerText || '').join('\n'), extract?.max ?? 20) : '',
    ]), 15000);
    checkPage(page);
    if (page.url() !== address) throw new Error('Page changed during extraction.');
    return { url: redact(maskUrl(address)), title: redact(title).slice(0, 300), text: redact(body).slice(0, limit) };
  } finally {
    await context.close();
  }
}

export async function readParallel({ urls, concurrency = 4, wait, extract }: z.infer<typeof parallelSchema>): Promise<string> {
  const dedicated = await getDriven(AGENT);
  if (dedicated.viaExtension || dedicated.name !== AGENT) throw new Error('fl_parallel requires the dedicated browser.');
  const browser = dedicated.browser ?? dedicated.ctx.browser();
  if (!browser) throw new Error('The dedicated browser does not support isolated reads.');
  const ordered: (Awaited<ReturnType<typeof readOne>> | { url: string; error: string })[] = [];
  let next = 0;
  async function worker(browser: Browser) {
    while (next < urls.length) {
      const index = next++;
      const entry = urls[index]!;
      const job = typeof entry === 'string' ? { url: entry } : entry;
      try {
        ordered[index] = await readOne(browser, { wait, extract, ...job });
      } catch (error) {
        const message = (error as Error).message.split('\n')[0]!.replace(/https?:\/\/\S+/gi, maskUrl);
        ordered[index] = { url: redact(maskUrl(job.url)), error: redact(message) };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, urls.length) }, () => worker(browser)));
  return JSON.stringify(ordered);
}
