import { createHmac, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { assertAllowed } from './domains.js';
import { assertNoSecret, getTab, withDeadline } from './engine.js';
import { redact } from './secrets.js';

export const observation = z.object({
  tab: z.string(),
  selector: z.string().trim().min(1).max(512).describe('Unique CSS selector for the conversation or results panel, excluding sidebars.'),
  cursor: z.string().regex(/^[a-f0-9]{64}$/).optional().describe('From the previous read of this panel on this tab.'),
  waitMs: z.number().int().min(0).max(20000).optional().describe('Wait for a change after cursor, in milliseconds. Default 0.'),
});

function readPanel(selector: string) {
  const matches = document.querySelectorAll(selector);
  const panel = matches[0];
  if (matches.length !== 1 || !(panel instanceof HTMLElement) || !panel.checkVisibility({ visibilityProperty: true })) {
    throw new Error('Expected one visible panel. Check fl_snapshot before continuing.');
  }
  const excluded = 'input,textarea,select,[contenteditable]:not([contenteditable=false]),[role=textbox],[aria-hidden=true],script,style';
  if (panel.closest(excluded)) throw new Error('Cannot observe an editor or hidden panel.');
  const visible = (el: Element) => !el.closest(excluded) && el.checkVisibility({ visibilityProperty: true });
  const clean = (s: string) => s.replace(/https?:\/\/[^\s]+/gi, '[link]').replace(/\s+/g, ' ').trim();
  const walker = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT);
  const lines: string[] = [];
  let length = 0;
  walker.currentNode = panel;
  while (walker.currentNode.lastChild) walker.currentNode = walker.currentNode.lastChild;
  for (let node: Node | null = walker.currentNode; node && node !== panel && length < 1200; node = walker.previousNode()) {
    if (node.nodeType !== Node.TEXT_NODE || !node.parentElement || !visible(node.parentElement)) continue;
    const line = clean(node.textContent ?? '');
    if (line) {
      lines.push(line);
      length += line.length + 1;
    }
  }
  const links: string[] = [];
  const cards = [];
  const controls = panel.querySelectorAll('a[href],button,[role=button],[role=link],img,video,audio');
  for (let index = controls.length - 1; index >= 0 && cards.length < 12; index--) {
    const el = controls[index]!;
    if (!visible(el)) continue;
    const kind = el.getAttribute('role')?.slice(0, 32) || el.localName;
    const label = clean(el.getAttribute('aria-label') || el.getAttribute('alt') || el.getAttribute('title') ||
      (el instanceof HTMLElement && !el.querySelector(excluded) ? el.innerText : '')).slice(0, 100);
    let host, destination;
    if (el instanceof HTMLAnchorElement && /^https?:$/.test(el.protocol)) {
      const url = new URL(el.href);
      host = url.hostname;
      if (host === 'l.instagram.com' || host === 'l.facebook.com') {
        const raw = url.searchParams.get('u') || '';
        const target = URL.canParse(raw) ? new URL(raw) : null;
        if (target && /^https?:$/.test(target.protocol)) destination = target.hostname;
      }
    }
    const media = el instanceof HTMLMediaElement ? {
      duration: Number.isFinite(el.duration) ? el.duration : null,
      tracks: Array.from(el.textTracks, track => track.language.slice(0, 24)).slice(0, 6),
    } : undefined;
    links.push(host && el instanceof HTMLAnchorElement ? el.href : "");
    cards.push({ kind, label, host, destination, media });
  }
  return { links: links.reverse(), text: lines.reverse().join(' ').slice(-1200), cards: cards.reverse() };
}

const key = randomBytes(32);
const digest = (s: string) => createHmac('sha256', key).update(s).digest('hex').slice(0, 32);

export async function observe({ tab, selector, cursor, waitMs = 0 }: z.infer<typeof observation>, signal?: AbortSignal, cardKeys?: string[]) {
  if (waitMs && !cursor) throw new Error('Read once without waitMs to obtain a cursor.');
  const page = getTab(tab);
  const url = page.url();
  const scope = digest(JSON.stringify([tab, url, selector]));
  const check = () => {
    signal?.throwIfAborted();
    assertAllowed(page.url());
    assertNoSecret(page, 'Observing a panel');
    if (getTab(tab) !== page || page.url() !== url || (cursor && !cursor.startsWith(scope))) {
      throw new Error('Observation scope changed. Verify the destination with fl_snapshot. Do not replay actions.');
    }
  };
  const end = Date.now() + waitMs;
  // Bound browser traffic even on pages with continuous animations. No listener survives cancellation.
  for (let delay = 250; ; delay = Math.min(delay * 2, 1000)) {
    check();
    const { links, ...panel } = await withDeadline(page.evaluate(readPanel, selector), 3000);
    check();
    if (cardKeys) {
      cardKeys.splice(0, cardKeys.length, ...panel.cards.map((card, index) => digest(JSON.stringify([card, links[index]]))));
    }
    const next = scope + digest(JSON.stringify([links, redact(JSON.stringify(panel))]));
    if (cursor !== next) return JSON.stringify({ status: cursor ? 'changed' : 'initial', cursor: next, ...panel });
    const left = end - Date.now();
    if (left <= 0) return JSON.stringify({ status: 'unchanged', cursor });
    await sleep(Math.min(delay, left), undefined, { signal });
  }
}
