// Tab numbers: each tab of every connected browser gets a number of its own ("tab 47"), unique across all the
// browsers, that never changes while the tab is open, whatever tabs open, close or move around it. The relay gives
// them, the only one that sees every browser, and keeps them in ~/.rocketwright/tab-numbers.json so that a browser
// restarted gives its restored tabs their numbers back.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** A freed number waits this long before another tab gets it: "tab 12" never names a new tab right after the old one closed. */
export const NUMBER_COOLDOWN_MS = 10 * 60 * 1000;
/**
 * After a browser restart its tabs come back a few at a time, some first without an address: the numbers of the last
 * session not found yet wait this long for them before they are freed.
 */
export const RESTORE_GRACE_MS = 2 * 60 * 1000;
/** Numbers of a browser not seen for this long are forgotten (a browser profile no longer used). */
export const NUMBER_FORGET_MS = 14 * 24 * 60 * 60 * 1000;

/** A tab as its extension lists it: the browser's own id (it changes when the browser restarts) and its address. */
export type OpenTab = { tabId: number; url: string };

type Entry = {
  n: number;
  /** The browser profile (the extension's instance id), and its browser session: a new session = the browser restarted. */
  instance: string;
  session: string;
  tabId: number;
  url: string;
  seenAt: number;
  /** When the tab closed; the number is free again NUMBER_COOLDOWN_MS later. */
  freedAt?: number;
  /** A tab of the last session not found again since the browser restarted, at that time: its number waits for it. */
  waitingSince?: number;
};

export class TabNumbers {
  private entries: Entry[] = [];

  constructor(private readonly file: string | null, private readonly onSaveError: (e: Error) => void = () => {}) {
    if (!file || !existsSync(file)) return;
    try {
      const read = JSON.parse(readFileSync(file, 'utf8')) as { entries?: unknown };
      if (Array.isArray(read.entries)) this.entries = read.entries.filter(isEntry);
    } catch { this.entries = []; }
  }

  /**
   * Numbers every open tab of one browser, as of now, and answers them by tab id. A tab keeps its number while it is
   * open. After the browser restarted (another session), a tab showing the same address as a tab of the last session
   * takes that tab's number back. Tabs closed since free their numbers.
   */
  sync(instance: string, session: string, open: OpenTab[], now = Date.now()): Record<number, number> {
    this.prune(now);
    const tabs = open.filter((t) => Number.isInteger(t.tabId)).map((t) => ({ tabId: t.tabId, url: String(t.url || '') }));
    const mine = this.entries.filter((e) => e.instance === instance && e.freedAt === undefined);
    const numbers: Record<number, number> = {};
    const placed = new Set<number>();
    const give = (e: Entry, t: OpenTab) => {
      Object.assign(e, { session, tabId: t.tabId, url: t.url, seenAt: now });
      delete e.waitingSince;
      numbers[t.tabId] = e.n;
      placed.add(t.tabId);
    };
    // Same session: the same tab, by its id. A tab the browser put to sleep to save memory (or replaced) comes back
    // under a new id with the same address: it keeps its number. Otherwise the tab closed.
    const gone: Entry[] = [];
    for (const e of mine.filter((x) => x.session === session)) {
      const t = tabs.find((x) => x.tabId === e.tabId && !placed.has(x.tabId));
      if (t) give(e, t); else gone.push(e);
    }
    for (const e of gone) {
      const t = e.url ? tabs.find((x) => !placed.has(x.tabId) && x.url === e.url) : undefined;
      if (t) give(e, t); else e.freedAt = now;
    }
    // Another session (the browser or the extension restarted): the same id and address first, then the same address.
    const before = mine.filter((x) => x.session !== session);
    const back = (e: Entry, t: OpenTab) => { give(e, t); before.splice(before.indexOf(e), 1); };
    for (const e of [...before]) {
      const t = tabs.find((x) => !placed.has(x.tabId) && x.tabId === e.tabId && x.url === e.url);
      if (t) back(e, t);
    }
    for (const e of [...before]) {
      const t = e.url ? tabs.find((x) => !placed.has(x.tabId) && x.url === e.url) : undefined;
      if (t) back(e, t);
    }
    // Not back yet: kept for the tabs still being restored, freed once the wait is over.
    for (const e of before) {
      e.waitingSince ??= now;
      if (now - e.waitingSince >= RESTORE_GRACE_MS) { e.freedAt = now; delete e.waitingSince; }
    }
    const waiting = before.some((e) => e.freedAt === undefined);
    // New tabs: the smallest number no tab holds, nor freed less than NUMBER_COOLDOWN_MS ago. A tab with no address
    // yet, while numbers wait for restored tabs, may be one of them: it is numbered once its address is known.
    for (const t of tabs) {
      if (placed.has(t.tabId) || (waiting && !t.url)) continue;
      const held = new Set(this.entries.map((e) => e.n));
      let n = 1;
      while (held.has(n)) n++;
      const e: Entry = { n, instance, session, tabId: t.tabId, url: t.url, seenAt: now };
      this.entries.push(e);
      give(e, t);
    }
    this.save();
    return numbers;
  }

  /** Who holds a number now: the browser profile and the tab id, or undefined when no open tab has it. */
  find(n: number): { instance: string; session: string; tabId: number } | undefined {
    const e = this.entries.find((x) => x.n === n && x.freedAt === undefined && x.waitingSince === undefined);
    return e && { instance: e.instance, session: e.session, tabId: e.tabId };
  }

  /** The number of a tab of a browser profile, if it has one. */
  numberOf(instance: string, tabId: number): number | undefined {
    return this.entries.find((x) => x.instance === instance && x.tabId === tabId && x.freedAt === undefined && x.waitingSince === undefined)?.n;
  }

  private prune(now: number) {
    this.entries = this.entries.filter((e) => (e.freedAt === undefined ? now - e.seenAt < NUMBER_FORGET_MS : now - e.freedAt < NUMBER_COOLDOWN_MS));
  }

  private save() {
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify({ entries: this.entries }) + '\n');
    } catch (e) {
      this.onSaveError(e as Error);
    }
  }
}

function isEntry(x: unknown): x is Entry {
  const e = x as Entry;
  return !!e && typeof e === 'object' && Number.isInteger(e.n) && e.n > 0 && typeof e.instance === 'string'
    && typeof e.session === 'string' && Number.isInteger(e.tabId) && typeof e.url === 'string' && typeof e.seenAt === 'number'
    && (e.freedAt === undefined || typeof e.freedAt === 'number') && (e.waitingSince === undefined || typeof e.waitingSince === 'number');
}
