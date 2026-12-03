// The tabs of the conversations a hub names, kept on disk: when the hub restarts Rocketwright (its configuration
// reloaded, the hub updated), the process started in its place takes each tab back, under the same id ("t8"), the
// first time its conversation names it. Tabs of a process with no hub are not kept: another agent could start the
// next process, and their conversation has no name to tell them apart.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** A tab of a user browser, as a process left it. */
export interface BookedTab {
  id: string;
  /** The conversation that drove it (session:... or folder:..., named by the hub). */
  owner: string;
  browser: string;
  targetId: string;
  url: string;
  /** Rocketwright opened it (closing it takes nothing from the user), rather than took over a tab of the user. */
  opened?: boolean;
}

/** How long after its process went away a tab may still be taken back (the relay keeps it as long, see relay.ts). */
export const BOOK_KEEP_MS = 10 * 60 * 1000;

/** Only the conversations a hub names: a conversation with no name could be another agent's in the next process. */
export const bookable = (owner: string) => owner.startsWith('session:') || owner.startsWith('folder:');

function isBooked(x: unknown): x is BookedTab {
  const e = x as BookedTab;
  return !!e && typeof e === 'object' && /^t\d+$/.test(String(e.id)) && typeof e.owner === 'string' && bookable(e.owner)
    && typeof e.browser === 'string' && typeof e.targetId === 'string' && !!e.targetId && typeof e.url === 'string'
    && (e.opened === undefined || typeof e.opened === 'boolean');
}

/** The tabs the last process wrote down. */
export function readBook(file: string): BookedTab[] {
  try {
    const read = JSON.parse(readFileSync(file, 'utf8')) as { tabs?: unknown };
    return Array.isArray(read.tabs) ? read.tabs.filter(isBooked).slice(0, 200) : [];
  } catch {
    return [];
  }
}

/** Writes the tabs down whole, never half a file: a process stopped while writing leaves the last complete list. */
export function writeBook(file: string, booked: BookedTab[]): void {
  mkdirSync(dirname(file), { recursive: true });
  const part = `${file}.${process.pid}.part`;
  writeFileSync(part, JSON.stringify({ tabs: booked }) + '\n', { mode: 0o600 });
  renameSync(part, file);
}
