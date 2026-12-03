// Tab numbers: each tab of every connected browser gets a number ("tab 47") from its place, as the user sees it:
// the browsers one after another, each browser window by window (W1, W2...), each window from left to right. The
// numbers follow one another with no gap, and the badge of a tab always shows the number agents take it by. A tab
// opened, closed or moved renumbers the tabs after it. The relay gives them, the only one that sees every browser,
// and keeps the order of the browsers in ~/.rocketwright/tab-numbers.json so that it stays the same after a restart.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** The numbers of the tabs of one browser, by tab id. */
export type Numbers = Record<number, number>;

export class TabNumbers {
  /** The browser profiles (the extensions' instance ids), in the order they first connected. */
  private order: string[] = [];
  /** The open tabs of each connected browser, by tab id, in their order in the browser. */
  private open = new Map<string, number[]>();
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
  sync(instance: string, tabIds: number[]): Map<string, Numbers> {
    if (!this.order.includes(instance)) {
      this.order.push(instance);
      this.save();
    }
    this.open.set(instance, [...new Set(tabIds.filter((id) => Number.isInteger(id)))]);
    return this.renumber();
  }

  /** A browser no longer connected: its tabs give their numbers up, the browsers after it are numbered again. */
  drop(instance: string): Map<string, Numbers> {
    if (!this.open.delete(instance)) return new Map();
    this.given.delete(instance);
    return this.renumber();
  }

  /** Who holds a number now: the browser profile and the tab id, or undefined when no open tab has it. */
  find(n: number): { instance: string; tabId: number } | undefined {
    for (const [instance, numbers] of this.given) {
      for (const [tabId, held] of Object.entries(numbers)) if (held === n) return { instance, tabId: Number(tabId) };
    }
    return undefined;
  }

  /** The number of a tab of a browser profile, if it has one. */
  numberOf(instance: string, tabId: number): number | undefined {
    return this.given.get(instance)?.[tabId];
  }

  private renumber(): Map<string, Numbers> {
    const changed = new Map<string, Numbers>();
    let n = 0;
    for (const instance of this.order) {
      const tabs = this.open.get(instance);
      if (!tabs) continue;
      const numbers: Numbers = {};
      for (const tabId of tabs) numbers[tabId] = ++n;
      const before = this.given.get(instance);
      const same = before && Object.keys(before).length === tabs.length && tabs.every((id) => before[id] === numbers[id]);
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
