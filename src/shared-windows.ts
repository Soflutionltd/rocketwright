import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDomain } from 'tldts';
import { z } from 'zod';
import { config } from './config.js';

// A routing key only, never an authorization boundary. Hosted tenants and local ports stay separate.
export function workSite(address: string): string {
  let url: URL;
  try { url = new URL(address); } catch { return ''; }
  if (!['http:', 'https:'].includes(url.protocol)) return '';
  const host = url.hostname.replace(/\.$/, '');
  const domain = getDomain(host, { allowPrivateDomains: true }) || host;
  return url.port ? domain + ':' + url.port : domain;
}

const settings = z.record(z.string(), z.number().int().positive());
export function sharedAnchor(browser: string): number | undefined {
  try {
    const saved = readFileSync(join(config.home, 'shared-windows.json'), 'utf8');
    return settings.parse(JSON.parse(saved))[browser];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error('Cannot read shared-windows.json. No tab opened.');
  }
}

type TabLocation = { id?: number; window?: number; windowKey?: string };
type Opened = { id: string; key?: string };
type ListTabs = () => Promise<TabLocation[]>;
type OpenTab = (windowId: number | undefined) => Promise<Opened>;

// McpHub multiplexes all conversations in the same process. Only the location is
// shared. The existing per-conversation checks still own and navigate each tab.
export class SharedWindows {
  private work = new Map<string, Promise<void>>();
  private windows = new Map<string, number>();

  async open(browser: string, anchor: number, list: ListTabs, create: OpenTab) {
    const previous = this.work.get(browser) ?? Promise.resolve();
    let done!: () => void;
    const pending = new Promise<void>(resolve => { done = resolve; });
    this.work.set(browser, pending);
    await previous;
    try {
      const tabs = await list();
      if (!Array.isArray(tabs)) throw new Error('Browser window list unavailable.');
      const current = this.windows.get(browser);
      const existing = current === undefined ? tabs.find(tab => tab.id === anchor) : tabs.find(tab => tab.window === current);
      const opened = await create(existing?.window);
      const nativeId = existing?.window ?? (await list()).find(tab => opened.key && tab.windowKey === opened.key)?.window;
      if (typeof nativeId !== 'number') throw new Error('Shared window could not be verified. Check fl_tabs before continuing.');
      this.windows.set(browser, nativeId);
      return opened.id;
    } finally {
      if (this.work.get(browser) === pending) this.work.delete(browser);
      done();
    }
  }
}

export const sharedWindows = new SharedWindows();
