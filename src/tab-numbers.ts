// Tab numbers: each tab gets its place in its window, as the user sees it, from left to right: the first tab of every
// window is 1, the last of a window of 34 tabs is 34, whatever the other windows and browsers hold. The badge of a tab
// shows it; a tab opened, closed or moved renumbers the tabs after it in its window. A number alone can name several
// tabs (tab 3 of each window): an agent then says which window, and is refused rather than given a guess. The relay
// gives them, and keeps the order of the browsers in ~/.rocketwright/tab-numbers.json, the order it lists them in.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** The numbers of the tabs of one browser, by tab id. */
export type Numbers = Record<number, number>;

/** An open tab of a browser and the window it is in (the browser's window id). */
export interface OpenTab { tabId: number; window?: number }

export class TabNumbers {
  /** The browser profiles (the extensions' instance ids), in the order they first connected. */
  private order: string[] = [];
  /** The open tabs of each connected browser, in their order in the browser (window by window), with their window. */
  private open = new Map<string, OpenTab[]>();
  private given = new Map<string, Numbers>();

  constructor(private readonly file: string | null, private readonly onSaveError: (e: Error) => void = () => {}) {
    if (!file || !existsSync(file)) return;
    try {
      const read = JSON.parse(readFileSync(file, 'utf8')) as { order?: unknown; entries?: { instance?: unknown; n?: unknown }[] };
      if (Array.isArray(read.order)) this.order = read.order.filter((x): x is string => typeof x === 'string');
      else if (Array.isArray(read.entries)) {
        // Before 2.12.0 each tab kept a number of its own: the browser that held the smallest numbers comes first.
        const first = new Map<string, number>();
        for (const e of read.entries) {
          if (typeof e?.instance !== 'string' || !Number.isInteger(e.n)) continue;
          first.set(e.instance, Math.min(first.get(e.instance) ?? Infinity, Number(e.n)));
        }
        this.order = [...first.entries()].sort((a, b) => a[1] - b[1]).map(([id]) => id);
      }
    } catch { this.order = []; }
  }

  /**
   * The open tabs of one browser, in their order (window by window, left to right): every browser is numbered again,
   * and the browsers whose numbers changed are answered with all their numbers.
   */
  sync(instance: string, tabs: OpenTab[]): Map<string, Numbers> {
    if (!this.order.includes(instance)) {
      this.order.push(instance);
      this.save();
    }
    const seen = new Set<number>();
    this.open.set(instance, tabs.filter((t) => Number.isInteger(t.tabId) && !seen.has(t.tabId) && seen.add(t.tabId)));
    return this.renumber();
  }

  /** A browser no longer connected: its tabs give their numbers up, the browsers after it are numbered again. */
  drop(instance: string): Map<string, Numbers> {
    if (!this.open.delete(instance)) return new Map();
    this.given.delete(instance);
    return this.renumber();
  }

  /** Every open tab that holds a number now (one per window at most), browser by browser: profile and tab id. */
  findAll(n: number): { instance: string; tabId: number }[] {
    const found: { instance: string; tabId: number }[] = [];
    for (const instance of this.order) {
      for (const [tabId, held] of Object.entries(this.given.get(instance) ?? {})) if (held === n) found.push({ instance, tabId: Number(tabId) });
    }
    return found;
  }

  /** The number of a tab of a browser profile, if it has one. */
  numberOf(instance: string, tabId: number): number | undefined {
    return this.given.get(instance)?.[tabId];
  }

  private renumber(): Map<string, Numbers> {
    const changed = new Map<string, Numbers>();
    for (const instance of this.order) {
      const tabs = this.open.get(instance);
      if (!tabs) continue;
      const numbers: Numbers = {};
      // From 1 again in each window.
      const inWindow = new Map<unknown, number>();
      for (const t of tabs) {
        const n = (inWindow.get(t.window) ?? 0) + 1;
        inWindow.set(t.window, n);
        numbers[t.tabId] = n;
      }
      const before = this.given.get(instance);
      const same = before && Object.keys(before).length === tabs.length && tabs.every((t) => before[t.tabId] === numbers[t.tabId]);
      if (same) continue;
      this.given.set(instance, numbers);
      changed.set(instance, numbers);
    }
    return changed;
  }

  private save() {
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify({ order: this.order }) + '\n');
    } catch (e) {
      this.onSaveError(e as Error);
    }
  }
}
