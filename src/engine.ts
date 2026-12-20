import { sharedAnchor, sharedWindows, workSite } from './shared-windows.js';
import { observeStep } from './handoff.js';
// Live driving: tabs, compact snapshots, batched actions, smart waits, network capture.
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, realpathSync } from 'node:fs';
import { stat, unlink } from 'node:fs/promises';
import { platform } from 'node:os';
import { join, sep } from 'node:path';
import type { BrowserContext, CDPSession, Dialog, Frame, Locator, Page, Request } from 'playwright-core';
import { AGENT, getDriven, servedOrigin, TEST, type Driven } from './browser.js';
import { asCall } from './as-call.js';
import { getRelayClient, type TakenFile } from './relay-client.js';
import { config } from './config.js';
import { assertAllowed, domainProblem } from './domains.js';
import { maskUrl, redact, rememberUrlTokens } from './secrets.js';
import { urlMatches, type MatchMode } from './relay-protocol.js';
import { describeScript, dialogOverrideScript, domAgeScript, domWatchScript, fetchScript, type TargetDescriptor } from './page-scripts.js';
import { dropSnapshotIndex, readFrame } from './snapshot-index.js';
import { recorder } from './recorder.js';
import { conversationById, conversationLine, currentConversation, LOCAL } from './conversation.js';
import type { DesktopStep } from './desktop.js';
import { holdsState } from './hub.js';
import { BOOK_KEEP_MS, bookable, readBook, writeBook, type BookedTab } from './tab-book.js';
import { activateProcess, browserProcess, inlinePrompt, profileOf, stepOfFrameUrl, type HumanStep } from './human-step.js';
import { lockPid } from './profiles.js';
import { browserDownloads, CANCELLED, checkFilename, downloadFolder, freePath, mimeOf, placeFile, removeBrowserDownload, savedWords, waitForBrowserDownload, type BrowserDownload, type SavedFile } from './downloads.js';

export type ActionKind =
  | 'click' | 'dblclick' | 'hover' | 'drag' | 'fill' | 'type' | 'select' | 'check' | 'uncheck' | 'press' | 'download' | 'downloadAll' | 'upload'
  | 'goto' | 'back' | 'wait' | 'scroll' | 'eval' | 'request' | 'mouse' | 'dialog' | 'resize' | 'login' | 'desktop';

export interface Action {
  do: ActionKind;
  ref?: string;
  selector?: string;
  role?: string;
  name?: string;
  text?: string;
  label?: string;
  placeholder?: string;
  exact?: boolean;
  value?: string;
  var?: string;
  key?: string;
  url?: string;
  ms?: number;
  x?: number;
  y?: number;
  count?: number;
  width?: number;
  height?: number;
  accept?: boolean;
  files?: string[];
  js?: string;
  method?: string;
  body?: string;
  headers?: Record<string, string>;
  /** wait: what the element or text must become (default visible). */
  state?: 'visible' | 'hidden' | 'attached' | 'detached';
  /** wait: until the page made no request for half a second. */
  network?: boolean;
  /** download: the folder to save the file in (default ~/Downloads/Rocketwright), and its new name. */
  dir?: string;
  filename?: string;
  /** downloadAll: the rows of the list (a CSS selector), the text a row must match (a regex), and how many files at most. */
  rows?: string;
  match?: string;
  max?: number;
  /** eval: the embedded frame to run in, "f1" (as refs name it) or part of its address. */
  frame?: string;
  /** false: the next step goes on at once after this action, without waiting for what it loads. */
  settle?: boolean;
  /** A click can wait for an exact new business result instead of network idle. */
  readyText?: string;
  /** Element actions: the target closest to this text (a table row, a card), or "dialog" for the open dialog. */
  within?: string;
  /** drag: where to drop, by ref, selector or text. */
  toRef?: string;
  toSelector?: string;
  toText?: string;
  /** login steps: password source, login ID in that source, and whether to press Enter after filling. */
  source?: string;
  item?: string;
  /** login: the account the user asked for; a saved login for another account is refused. */
  account?: string;
  /** login: the identifier typed instead of the saved login's own (never a secret). */
  username?: string;
  submit?: boolean;
}

export interface Step extends Omit<Action, 'ref'> {
  target?: TargetDescriptor;
  /** drag: the element it was dropped on. */
  toTarget?: TargetDescriptor;
  /** do: 'desktop' steps act on a native app instead of the browser. */
  desktop?: DesktopStep;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tabs = new Map<string, Page>();
/** Last address and browser of tabs no longer driven, to tell the agent why when it calls them again, or open the page again. */
const goneTabs = new Map<string, { url: string; browser: string; owner: string; targetId?: string }>();
let nextTab = 1;
/**
 * Tabs the previous process drove for conversations a hub names (see tab-book.ts), not taken back yet, by id: their
 * ids stay theirs, and each conversation takes its own back at its next call.
 */
const bookFile = join(config.home, 'run', 'tabs.json');
const dormant = new Map<string, BookedTab>(readBook(bookFile).map((t) => [t.id, t]));
for (const id of dormant.keys()) nextTab = Math.max(nextTab, Number(id.slice(1)) + 1);
// The relay keeps them as long: past that, they are the user's again for good.
if (dormant.size) setTimeout(() => { dormant.clear(); bookTabs(); }, BOOK_KEEP_MS).unref();
let booking = true;
let lastBook = '';

interface ConsoleEntry { level: 'error' | 'warning' | 'info' | 'pageerror'; text: string; at: string }
interface PageState {
  console: ConsoleEntry[];
  unseenErrors: number;
  dialogs: string[];
  nextDialog?: { accept: boolean; value?: string };
  /** Browser the tab lives in ("agent", "brave"...) and whether it is driven through the extension. */
  browser: string;
  /** The window of the user's browser the tab is in, by the id its extension gives it ("W7"; its name with 2.2.0). */
  window?: string;
  /** That window's name, for people ("Cloudflare"). */
  windowName?: string;
  /** The conversation that drives the tab (see conversation.ts): no other one sees it or acts in it. */
  owner?: string;
  /** The tab's target id in a user browser (opened or taken over by this conversation), to ask the relay where it is. */
  targetId?: string;
  viaExtension: boolean;
  /**
   * The agent ran JavaScript in this tab. Kept for the tab's whole life: a window it opened from the page
   * outlives a reload and could read the next document of the same site.
   */
  agentJs?: boolean;
  /** Dedicated browser: a download step waits for the next download itself; the others are saved as they come. */
  downloadWanted?: boolean;
  unaskedDownloads?: Promise<string>[];
  pendingSaves?: number;
  /** User browser: downloads a download step took, not to be told again as started by the page. */
  takenDownloads?: Set<number>;
  /** fl_login is filling this tab, or filled a password or code in its current document. */
  loginRunning?: boolean;
  secretFilled?: boolean;
  /** Rocketwright opened this tab itself (not a tab of the user it took over): closing it takes nothing from the user. */
  openedByAgent?: boolean;
  /** Initial site survives redirects. A named task can also span several sites. */
  workSite?: string;
  workTask?: string;
  /** Automatic navigation must not overwrite an unfinished page left by the last task. */
  reserved?: boolean;
  /** The opener can be released before its popup is finished. */
  openerId?: string;
  /** Tabs this page opened (a link with target=_blank, window.open), driven since, not told to the agent yet. */
  popups?: string[];
  /** Requests of the page still waiting for an answer, and when the last one started or ended (wait network). */
  inflight?: number;
  netAt?: number;
  /** Requests that tell when an action's result has come (documents, scripts, fetch and XHR), by start time. */
  awaited?: Map<Request, number>;
  /** When the last of those started or ended. */
  awaitedAt?: number;
  /** Two requests may finish in the same millisecond. Never miss a new wave while checking the DOM. */
  activity?: number;
  /** The step only a person can take that this tab was last shown to the user for (its kind and address). */
  shownFor?: { key: string; focus: 'failed' | 'requested' | 'confirmed' };
}
const states = new WeakMap<Page, PageState>();
/** The agent's JavaScript could read a filled secret in a form no masking recognizes (base64, sent to another site). */
export function assertNoSecret(page: Page, what: string) {
  const s = stateOf(page);
  if (s.loginRunning) throw new Error(`Blocked: fl_login is filling this tab. ${what} is refused meanwhile.`);
  if (s.secretFilled) {
    throw new Error(`Blocked: this page holds a password, code or secret Rocketwright filled or captured. ${what} is refused until the tab loads another page (after signing in, or with a goto).`);
  }
}

/** fl_login refuses a tab the agent ran JavaScript in: a listener there would catch the value as it is filled. */
export function agentRanJs(page: Page): boolean {
  return !!stateOf(page).agentJs;
}

/** Marks the tab while fl_login works in it: scripts and screenshots wait for the end, they are refused. */
export function loginRunning(page: Page, on: boolean) {
  stateOf(page).loginRunning = on;
  if (on) void secretNear(page);
}

export function markSecretFilled(page: Page) {
  stateOf(page).secretFilled = true;
  void secretNear(page);
}

/** Told when a password, code or secret is about to be filled or shown in a tab (a trace or video of it is dropped). */
const secretListeners = new Set<(page: Page) => Promise<void>>();
export function onSecret(fn: (page: Page) => Promise<void>) { secretListeners.add(fn); }
function secretNear(page: Page): Promise<void> {
  return Promise.allSettled([...secretListeners].map((fn) => fn(page))).then(() => {});
}

/** Waits until nothing records the tab any more: called before a password, code or secret is filled in it. */
export function beforeSecret(page: Page): Promise<void> {
  return secretNear(page);
}

/** Whether Rocketwright is filling, or the tab shows, a password, code or secret (a network rule then stands aside). */
export function secretInTab(page: Page): boolean {
  const s = stateOf(page);
  return !!(s.loginRunning || s.secretFilled);
}

/** Refuses when any tab Rocketwright drives in this browser holds a secret: a trace records them all. */
export function assertNoSecretIn(ctx: BrowserContext, what: string) {
  for (const page of tabs.values()) if (!page.isClosed() && page.context() === ctx) assertNoSecret(page, what);
}

/** How many tabs Rocketwright still drives in this browser. */
export function drivenIn(ctx: BrowserContext): number {
  return [...tabs.values()].filter((p) => !p.isClosed() && p.context() === ctx).length;
}

/** A network rule (fl_mock) can change what the page runs, or stop its scripts: the same as running JavaScript there. */
export function markAgentJs(page: Page) {
  stateOf(page).agentJs = true;
}

// Sites a secret was just captured from: a page of theirs the agent drives, now or later, is closed to scripts and
// screenshots until it loads another page, since the secret may still be on screen.
const sealedHosts = new Map<string, number>();
const SEAL_MS = 5 * 60_000;
const hostOfPage = (page: Page) => { try { return new URL(page.url()).hostname; } catch { return ''; } };
function sealIfCaptured(page: Page) {
  const at = sealedHosts.get(hostOfPage(page));
  if (at && Date.now() - at < SEAL_MS) markSecretFilled(page);
}

/** A secret was captured from this site: its driven pages are closed to scripts and screenshots until they change page. */
export function sealSite(host: string) {
  sealedHosts.set(host, Date.now());
  for (const page of tabs.values()) if (!page.isClosed()) sealIfCaptured(page);
}

/** The browser a tab lives in, and whether it is driven through the extension. */
export function pageBrowser(page: Page): { browser: string; viaExtension: boolean; targetId?: string } {
  const s = stateOf(page);
  return { browser: s.browser, viaExtension: s.viaExtension, targetId: s.targetId };
}

function stateOf(page: Page): PageState {
  let s = states.get(page);
  if (!s) states.set(page, (s = { console: [], unseenErrors: 0, dialogs: [], browser: AGENT, viaExtension: false }));
  return s;
}

function logConsole(page: Page, level: ConsoleEntry['level'], text: string) {
  const s = stateOf(page);
  // Masked before it is cut: a cut password would no longer be recognized.
  s.console.push({ level, text: redact(text).slice(0, 2000), at: new Date().toISOString().slice(11, 23) });
  if (s.console.length > 300) s.console.shift();
  if (level === 'error' || level === 'pageerror') s.unseenErrors++;
}

async function onDialog(page: Page, d: Dialog) {
  const s = stateOf(page);
  const policy = s.nextDialog;
  s.nextDialog = undefined;
  const accept = policy ? policy.accept : d.type() === 'beforeunload';
  const label = `dialog ${d.type()} "${d.message().slice(0, 200)}" -> ${accept ? 'accepted' : 'dismissed'}`;
  try {
    await (accept ? d.accept(policy?.value ?? d.defaultValue()) : d.dismiss());
    s.dialogs.push(label);
  } catch (e) {
    s.dialogs.push(`${label} FAILED: ${(e as Error).message.split('\n')[0]}`);
  }
}

recorder.pageOwner = (page) => states.get(page)?.owner;

/** Whether a tab belongs to the conversation the current call comes from. */
const mine = (page: Page) => (stateOf(page).owner ?? LOCAL.id) === currentConversation().id;

/** Tells the user's browser who drives a tab, for its popup. Best effort: an older extension has no place for it. */
function announce(page: Page) {
  const s = stateOf(page);
  if (!s.viaExtension || !s.targetId || !s.owner) return;
  const who = conversationById(s.owner);
  void getRelayClient()?.request('label', { key: s.browser, targetId: s.targetId, label: who ? conversationLine(who) : '' }, 5000).catch(() => {});
}

/** The agent named its task: the tabs of this conversation say so in the user's browser. */
export function announceMine() {
  for (const page of tabs.values()) if (!page.isClosed() && mine(page)) announce(page);
}

function register(page: Page, where: Driven, owner = currentConversation().id, wantedId?: string): string {
  for (const [id, p] of tabs) if (p === page) return id;
  const id = wantedId ?? 't' + nextTab++;
  tabs.set(id, page);
  holdsState(true);
  Object.assign(stateOf(page), { browser: where.name, viaExtension: where.viaExtension, owner });
  announce(page);
  sealIfCaptured(page);
  page.on('framenavigated', dropSnapshotIndex);
  page.on('framedetached', dropSnapshotIndex);
  page.on('close', () => {
    // Its owner at that moment: a tab may have gone to another conversation since (see takeFromQuiet).
    goneTabs.set(id, { url: page.url(), browser: stateOf(page).browser, owner: stateOf(page).owner ?? owner, ...(stateOf(page).viaExtension && stateOf(page).targetId ? { targetId: stateOf(page).targetId } : {}) });
    forgetTab(id);
  });
  // A new document: the secrets filled in the previous one are gone (the agent's scripts may not be, see agentJs),
  // unless a secret was just captured from or pasted into this site: the next page may show it again.
  page.on('domcontentloaded', () => { stateOf(page).secretFilled = false; sealIfCaptured(page); });
  // Dedicated browser: a file a click downloads without a download step is saved too (the engine would delete it
  // with the browser), and fl_act says where. A user browser saves its downloads itself (see unaskedDownloads).
  if (!where.viaExtension) page.on('download', (dl) => {
    const s = stateOf(page);
    if (s.downloadWanted) return;
    s.pendingSaves = (s.pendingSaves ?? 0) + 1;
    (s.unaskedDownloads ??= []).push((async () => {
      const source = dl.url().replace(/^blob:/, '');
      const away = source.startsWith('data:') ? null : domainProblem(source);
      if (away) { await dl.cancel().catch(() => {}); return `a download from another site was refused and not saved. ${away}`; }
      const folder = await downloadFolder();
      const path = freePath(folder, dl.suggestedFilename());
      await dl.saveAs(path);
      const { size } = await stat(path);
      return `downloaded by the page (no download step): ${savedWords({ path, size, mime: mimeOf(path) })}`;
    })().catch((e) => `a download started by the page failed: ${(e as Error).message.split('\n')[0]}`)
      .finally(() => { if (s.pendingSaves) s.pendingSaves--; }));
  });
  page.on('request', (r) => recorder.onRequest(r));
  const net = (d: number) => { const s = stateOf(page); s.inflight = Math.max(0, (s.inflight || 0) + d); s.netAt = Date.now(); };
  page.on('request', () => net(1));
  page.on('requestfinished', () => net(-1));
  page.on('requestfailed', () => net(-1));
  // What the wait after an action looks at: not images, fonts, media or streams that never end.
  const awaited = (r: Request) => AWAITED_TYPES.has(r.resourceType());
  const changed = (s: PageState) => { s.awaitedAt = Date.now(); s.activity = (s.activity ?? 0) + 1; };
  page.on('request', (r) => { if (!awaited(r)) return; const s = stateOf(page); (s.awaited ??= new Map()).set(r, Date.now()); changed(s); });
  const over = (r: Request) => { const s = stateOf(page); if (s.awaited?.delete(r)) changed(s); };
  page.on('requestfinished', over);
  page.on('requestfailed', over);
  page.on('response', (r) => recorder.onResponse(r));
  page.on('console', (m) => {
    const t = m.type();
    const level = t === 'error' ? 'error' : t === 'warning' ? 'warning' : 'info';
    const where = m.location();
    logConsole(page, level, level === 'info' || !where.url ? m.text() : `${m.text()} (${where.url.slice(0, 160)}:${where.lineNumber})`);
  });
  page.on('pageerror', (e) => logConsole(page, 'pageerror', e.message));
  page.on('dialog', (d) => void onDialog(page, d));
  // A tab this page opens (a link with target=_blank, window.open) is driven at once, and told with the next answer.
  page.on('popup', (popup) => {
    if (popup.isClosed() || idOf(popup)) return;
    // Outside any call: the tab belongs to the conversation of the page that opened it.
    const child = register(popup, where, stateOf(page).owner ?? owner);
    // Even on this opener, a manual click can race an agent click that the site cancelled.
    // Only the dedicated browser guarantees that the user did not open the popup.
    stateOf(popup).openedByAgent = !where.viaExtension;
    if (where.viaExtension) stateOf(popup).openerId = stateOf(page).targetId;
    (stateOf(page).popups ??= []).push(child);
  });
  return id;
}

/** Console messages and uncaught exceptions of a tab, errors only unless level is "all". */
export function consoleLog(page: Page, level: 'errors' | 'all' = 'errors', clear = false): string {
  const s = stateOf(page);
  const list = s.console.filter((c) => level === 'all' || c.level === 'error' || c.level === 'pageerror');
  s.unseenErrors = 0;
  if (clear) s.console = [];
  if (!list.length) return level === 'all' ? 'Console is empty.' : 'No console errors.';
  return list.map((c) => `${c.at} ${c.level}: ${c.text}`).join('\n');
}

/** Notes about dialogs handled and new console errors since the last report. */
function pageNotes(page: Page): string[] {
  const s = stateOf(page);
  const notes = s.dialogs.splice(0);
  for (const child of s.popups?.splice(0) ?? []) {
    const opened = tabs.get(child);
    if (!opened || opened.isClosed()) continue;
    const url = opened.url();
    // Its address may carry a one-time token (a sign-in link): masked here and in everything after.
    rememberUrlTokens(url);
    notes.push(`New tab ${child} [${s.browser}] opened by this page, now driven: ${domainProblem(url) ? '(a site outside the allowed list: close it with fl_close)' : maskUrl(url)}. Read it with fl_snapshot {tab:"${child}"}.`);
  }
  if (s.unseenErrors) {
    notes.push(`${s.unseenErrors} new console error${s.unseenErrors > 1 ? 's' : ''}, see fl_console`);
    s.unseenErrors = 0;
  }
  const other = s.viaExtension ? getRelayClient()?.takeWarning(page.url()) : undefined;
  if (other) {
    notes.push(`Warning: another extension (${other === '1password' || other === 'aeblfdkhhhdcdjpifhhbdiojplfjncoa' ? '1Password' : 'not Rocketwright'}) put its own frame in this page. The browser may now stop Rocketwright from driving this tab: ask the user to set that extension's "Site access" to "On click" (brave://extensions or chrome://extensions, Details), then fl_reopen opens the page again in a fresh tab. A secret this page shows can still be stored with fl_capture_secret.`);
  }
  return notes;
}

/** In a user browser: open the tab in this window (id from fl_extension tabs), or in a new window. */
export interface Placement {
  /** A window's name (given by the extension, see fl_tabs all:true), or its number. */
  window?: number | string;
  /** The window is the one this conversation was in, not one just asked for: when the user keeps the agent to
   * another window, or that window is gone, the tab goes where it would have gone without it. */
  kept?: boolean;
  newWindow?: boolean;
  /** One more tab of a site already open in the user's browser, on purpose (see openTab). */
  evenIfSiteOpen?: boolean;
  /** Internal replacement only. Never reuse the source tab before it is retired. */
  replacing?: string;
  initialActions?: boolean;
  workSite?: string;
  workTask?: string;
  /** The address about to be opened: the new tab goes next to the user's tabs of that site. */
  near?: string;
  /** Test browser only: the extension folders it loads (see getDriven). */
  extensions?: string[];
  /** Test browser only: a folder served on 127.0.0.1, the url then read against its address. */
  serve?: string;
  /** A browser profile of this computer that is not open is opened for this tab, in the background (default true; false: never). */
  launch?: boolean;
}

/** Tabs being opened, per browser context. */
const opening = new WeakMap<BrowserContext, Promise<unknown>>();

/**
 * Opens a tab, one at a time per browser: each opening waits for "the next page" of the context, so two
 * at once could both get the same tab.
 */
function newPage(where: Driven, placement: Placement = {}): Promise<Page> {
  const run = (opening.get(where.ctx) ?? Promise.resolve()).catch(() => {}).then(() => openPage(where, placement));
  opening.set(where.ctx, run);
  return run;
}

async function openPage(where: Driven, placement: Placement = {}): Promise<Page> {
  const placed = placement.window !== undefined || !!placement.newWindow;
  const { ctx, browser } = where;
  if (browser) {
    let cdp: CDPSession | undefined;
    let created = false;
    // Open the tab in the background so the window never steals focus.
    try {
      cdp = await browser.newBrowserCDPSession();
      // Open it in the profile the user is actually using: with several Chrome profiles, the CDP default
      // context can be a profile that is signed out of everything.
      // Never choose a temporary context opened by fl_parallel, even when it has all the
      // browser's HTTP pages. Chrome lists these separately from the regular profiles.
      const [targets, temporary] = await Promise.all([
        cdp.send('Target.getTargets'),
        !where.viaExtension && (ctx.browser()?.contexts().length ?? 0) > 1
          ? cdp.send('Target.getBrowserContexts').then((r) => new Set(r.browserContextIds))
          : undefined,
      ]);
      const count = new Map<string, number>();
      for (const t of targets.targetInfos) {
        if (t.browserContextId && temporary?.has(t.browserContextId)) continue;
        if (t.type === 'page' && /^https?:/.test(t.url) && t.browserContextId) count.set(t.browserContextId, (count.get(t.browserContextId) || 0) + 1);
      }
      const browserContextId = [...count].sort((a, b) => b[1] - a[1])[0]?.[0];
      // In a user browser the window choice travels in the same command, read by the relay (Chrome ignores it),
      // so two tabs opened at once never swap windows.
      const params = {
        url: 'about:blank', background: true, ...(browserContextId ? { browserContextId } : {}),
        ...(typeof placement.window === 'number' ? { flintrailWindowId: placement.window } : {}),
        ...(typeof placement.window === 'string' ? { rocketwrightWindow: placement.window } : {}),
        ...(placement.kept ? { rocketwrightWindowKept: true } : {}),
        ...(placement.newWindow ? { flintrailNewWindow: true } : {}),
        ...(placement.near ? { flintrailNear: placement.near } : {}),
      };
      // A popup can win the race to the first page event. Verify the dedicated target before
      // registering it, navigating it or granting permission to close it. The extension relay
      // doesn't implement per-page Target.getTargetInfo.
      let creation: Promise<WindowFields>;
      const waitPage = ctx.waitForEvent('page', {
        timeout: 8000,
        predicate: async (page) => {
          if (where.viaExtension) return true;
          const { targetId } = await creation;
          if (!targetId || page.isClosed()) return false;
          const session = await ctx.newCDPSession(page).catch(() => null);
          if (!session) return false;
          try {
            const info = await session.send('Target.getTargetInfo').catch(() => null);
            return info?.targetInfo.targetId === targetId;
          } finally {
            await session.detach().catch(() => {});
          }
        },
      });
      waitPage.catch(() => {}); // The creation command can fail before this wait expires.
      creation = cdp.send('Target.createTarget', params);
      const made = await creation;
      created = true;
      const page = await waitPage;
      setWindow(page, made);
      return page;
    } catch (e) {
      if (created && !where.viaExtension) throw new Error(`Could not verify the new tab. No tab was closed. ${(e as Error).message}`);
      // A tab asked for a given window must not silently land elsewhere.
      if (placed) throw e;
    } finally {
      await cdp?.detach().catch(() => {});
    }
  }
  return ctx.newPage();
}

/** The site of a web address ("https://example.com"), or '' for anything else. */
function siteOf(address: string): string {
  try {
    const origin = new URL(address).origin;
    return /^https?:/.test(origin) ? origin : '';
  } catch {
    return '';
  }
}

/** Where a tab of this conversation was before fl_open brought it to another page of its site. */
const reusedFrom = new Map<string, string>();

/** The address a tab was on when the last fl_open reused it, told once to the agent: the page it held is gone. */
export function takeReusedFrom(id: string): string | undefined {
  const from = reusedFrom.get(id);
  reusedFrom.delete(id);
  return from;
}

/** The tab of this conversation showing this site in this browser, if any. */
function ownTabOn(where: Driven, site: string): { id: string; page: Page } | null {
  for (const [id, page] of tabs) {
    if (!page.isClosed() && mine(page) && !stateOf(page).reserved && stateOf(page).browser === where.name && siteOf(page.url()) === site) return { id, page };
  }
  return null;
}

/**
 * The window of each user browser this conversation works in, once the agent named one (the user said "work in
 * Docix"): its next tabs open there without naming it again. Until a window is named, tabs open as they always
 * did: the user's own tab of the site is taken over wherever it is, and a new one goes next to it.
 */
const boundWindows = new Map<string, { key: string; windowId?: number }>();
/** One entry per conversation and browser. */
const boundKey = (where: Driven) => `${currentConversation().id}\n${where.name}`;

/** A window of a user browser as the relay tells it: its id ("W7") and its name. */
interface WindowFields { rocketwrightWindow?: string; rocketwrightWindowName?: string; targetId?: string }

function setWindow(page: Page, w: WindowFields | null | undefined) {
  if (typeof w?.targetId === 'string' && w.targetId) {
    stateOf(page).targetId = w.targetId;
    announce(page);
  }
  if (typeof w?.rocketwrightWindow !== 'string' || !w.rocketwrightWindow) return;
  stateOf(page).window = w.rocketwrightWindow;
  stateOf(page).windowName = w.rocketwrightWindowName || w.rocketwrightWindow;
}

/** How a window is told: its id, and its name when it has one of its own (W7 "Cloudflare"). */
export function windowLabel(key: string, name?: string): string {
  return name && name.toLowerCase() !== key.toLowerCase() ? `${key} "${name}"` : key;
}

/** "window 1" for W1, the id itself for any other (a name given by an extension of 2.2.0). */
/** A tab for people: its number when it has one ("tab 47 \"Github\" (3 from the left)"), else its place from the left. */
function tabWords(index: number, number?: number, name?: string): string {
  const own = name ? ` "${name}"` : '';
  return number ? `tab ${number}${own} (${index} from the left)` : `tab ${index} from the left${own}`;
}

function windowWords(key: string, name?: string): string {
  const n = /^w(\d+)$/i.exec(key)?.[1];
  const own = name && name.toLowerCase() !== key.toLowerCase() ? ` "${name}"` : '';
  return n ? `window ${n}${own} (id ${key.toUpperCase()})` : `window ${windowLabel(key, name)}`;
}

/**
 * Where a tab is, for people: browser, window, and the tab's place in it counted from the left, as of now
 * ("brave-soflution, window 1 \"Github\" (id W1), tab 3 from the left"). '' in the dedicated browser. Without an
 * answer from the extension (older, or a tab opened by a click), the window known when the tab was opened.
 */
export async function tabWhere(id: string): Promise<string> {
  const page = getTab(id);
  const s = stateOf(page);
  if (!s.viaExtension) return '';
  const now = s.targetId
    ? await getRelayClient()?.request('where', { key: s.browser, targetId: s.targetId }, 5000).catch(() => null) as { windowKey?: string; windowName?: string; index?: number; name?: string; number?: number } | null | undefined
    : null;
  if (now?.windowKey) {
    s.window = now.windowKey;
    s.windowName = now.windowName || now.windowKey;
    return `${s.browser}, ${windowWords(now.windowKey, now.windowName)}, ${tabWords(now.index ?? 0, now.number, now.name)}`;
  }
  return s.window ? `${s.browser}, ${windowWords(s.window, s.windowName)}` : '';
}

/**
 * Puts a tab in front of the user: in a user browser, the tab becomes active, its window comes out of the Dock and
 * takes the focus, then the app of that browser profile comes to the front (macOS, by its process: two instances
 * of one browser share an app id). In the dedicated browser, the tab comes to the front of its window. Says where
 * the tab is and what did not work, read back from the browser, never what was only asked.
 */
export async function showPage(page: Page): Promise<string> {
  // An explicit handoff belongs to the user from now on, including after a server restart.
  stateOf(page).openedByAgent = false;
  const shown = await presentPage(page);
  const state = stateOf(page);
  if (state.shownFor) {
    if (shown.accepted) state.shownFor.focus = state.viaExtension ? 'confirmed' : 'requested';
    else if (shown.activeInBrowser) state.shownFor.focus = 'failed';
    else state.shownFor = undefined;
  }
  return shown.message;
}

interface Presentation { message: string; accepted: boolean; activeInBrowser?: boolean }

async function presentPage(page: Page): Promise<Presentation> {
  const s = stateOf(page);
  if (!s.viaExtension) return showDedicated(page);
  const relay = getRelayClient();
  if (!relay || !s.targetId) throw new Error('This tab cannot be shown: Rocketwright does not know it in the extension (take it again with fl_adopt).');
  const target = { key: s.browser, targetId: s.targetId };
  const focusTab = async () => {
    const tab = await relay.request('show', target, 8000) as
      { windowKey?: string; windowName?: string; index?: number; number?: number; minimized?: boolean; focused?: boolean; active?: boolean } | null;
    if (!tab) throw new Error('This tab is no longer yours in the extension (closed, or taken by another conversation).');
    return tab;
  };
  let done = await focusTab();
  const problems: string[] = [];
  if (platform() === 'darwin') {
    const found = await browserProcess(s.browser, relay.find(s.browser)?.profile || '');
    const app = 'pid' in found ? await activateProcess(found.pid) : found.why;
    if (app) problems.push(`the app was not brought to the front: ${app}`);
  }
  // Activating the app can raise a different window of the same browser. Re-select only this owned target.
  if (platform() === 'darwin' || !done.focused || !done.active || done.minimized) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    done = await focusTab();
  }
  if (!done.active) problems.push('the browser did not make it the active tab');
  if (done.minimized) problems.push('its window is still in the Dock');
  if (!done.focused) problems.push('its window did not take focus');
  if (done.windowKey) {
    s.window = done.windowKey;
    s.windowName = done.windowName || done.windowKey;
  }
  const where = `${s.browser}, ${done.windowKey ? windowWords(done.windowKey, done.windowName) : 'its window'}, ${tabWords(Number(done.index), Number(done.number) || undefined)}`;
  const message = problems.length
    ? `Shown to the user, in part: ${where}. Not done: ${problems.join('; ')}. Tell the user where the tab is.`
    : `Shown to the user: ${where} is in front of them.`;
  return { message, accepted: problems.length === 0,
    activeInBrowser: !!done.active && !!done.focused && !done.minimized };
}

/**
 * The process that owns the dedicated browser's debugging port (macOS, local port only), and whether it runs without
 * a window. null when it cannot be told.
 */
function dedicatedProcess(): { pid: number; headless: boolean } | null {
  if (platform() !== 'darwin' || !config.cdpUrl.includes('127.0.0.1')) return null;
  try {
    const pid = Number(execFileSync('/usr/sbin/lsof', ['-nP', `-iTCP:${config.port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8', timeout: 3000 }).trim().split('\n')[0]);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    const cmd = execFileSync('/bin/ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 3000 });
    return { pid, headless: /--headless\b/.test(cmd) };
  } catch {
    return null;
  }
}

/**
 * fl_show in the dedicated browser: the tab active, its window out of the Dock (read back through CDP), then the
 * browser's app in front by its process. Until 2.12.6 it only made the tab active in its window and answered "in
 * front" while the window stayed behind other apps, or did not exist at all (headless): the user saw nothing. Says
 * what is true afterwards, and what was not done.
 */
async function showDedicated(page: Page): Promise<Presentation> {
  const problems: string[] = [];
  await page.bringToFront().catch((e: Error) => problems.push(`the tab could not be made active (${e.message.split('\n')[0]})`));
  const proc = dedicatedProcess();
  if (proc?.headless) {
    return { accepted: false, message: 'Not shown: the dedicated browser runs without a window (headless), so the user cannot see this tab. Open the page in one of their browsers instead (fl_open with browser, show:true).' };
  }
  try {
    const cdp = await page.context().newCDPSession(page);
    try {
      const { windowId, bounds } = await cdp.send('Browser.getWindowForTarget') as { windowId: number; bounds: { windowState?: string } };
      if (bounds.windowState === 'minimized') await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
      const after = await cdp.send('Browser.getWindowBounds', { windowId }) as { bounds: { windowState?: string } };
      if (after.bounds.windowState === 'minimized') problems.push('its window is still in the Dock');
    } finally {
      await cdp.detach().catch(() => {});
    }
  } catch (e) {
    problems.push(`its window could not be read (${(e as Error).message.split('\n')[0]})`);
  }
  if (!proc) problems.push('the dedicated browser\'s process was not found, so its app was not brought to the front');
  else {
    const app = await activateProcess(proc.pid);
    if (app) problems.push(`the app was not brought to the front: ${app}`);
  }
  // Re-select the target after activation. Playwright can emulate document focus in this browser,
  // so a positive DOM check cannot confirm which OS window is in front.
  const focused = await withDeadline((async () => {
    await page.bringToFront();
    return page.evaluate(() => document.visibilityState === 'visible' && document.hasFocus());
  })(), 1500).catch(() => false);
  if (!focused) problems.push('the dedicated browser tab did not take focus');
  const message = problems.length
    ? `Could not confirm focus in the dedicated browser (Chrome for Testing). Not done: ${problems.join('; ')}. Tell the user which app to look at (the dedicated browser, Chrome for Testing), or open the page in one of their browsers with fl_open {browser, show:true}.`
    : 'Requested focus for this tab in the dedicated browser (Chrome for Testing). The frontmost window cannot be verified.';
  return { message, accepted: problems.length === 0 };
}

// A completed reCAPTCHA checkbox stays on the form. Read only its visible accessibility
// state on the provider's anchor, never the challenge, response field or a token.
async function completedCheckbox(frame: Frame): Promise<boolean> {
  const address = frame.url();
  if (!/^https:\/\/www\.(?:google\.com|recaptcha\.net)\/recaptcha\/(?:api2|enterprise)\/anchor(?:[?#]|$)/.test(address)
      || !readableFrame(frame)) return false;
  const checked = frame.locator('#recaptcha-anchor[role="checkbox"][aria-checked="true"]:not([aria-busy="true"])');
  const visible = await withDeadline(checked.isVisible(), 750).catch(() => false);
  return visible && !frame.isDetached() && frame.url() === address;
}

async function visibleFrameStep(page: Page, unread: ReadonlySet<Frame> | undefined, completed: Frame[]) {
  let incomplete = false;
  for (const frame of page.frames()) {
    if (frame === page.mainFrame() || frame.isDetached()) continue;
    const step = stepOfFrameUrl(frame.url());
    if (!step) continue;
    // Widgets parked off screen or hidden until needed ask nothing yet.
    const el = await withDeadline(frame.frameElement(), 1000).catch(() => { incomplete = true; return null; });
    if (!el) continue;
    try {
      const box = await withDeadline(el.isVisible(), 1000).catch(() => { incomplete = true; return false; })
        ? await withDeadline(el.boundingBox(), 1000).catch(() => { incomplete = true; return null; }) : null;
      if (box && box.width >= 40 && box.height >= 40 && box.y + box.height > 0 && box.x + box.width > 0) {
        if (step.kind !== 'captcha' || unread?.has(frame) || !await completedCheckbox(frame)) return step;
        completed.push(frame);
      }
    } finally {
      await el.dispose().catch(() => {});
    }
  }
  if (incomplete) throw new Error('Human step check incomplete');
  return null;
}

/** The step only a person can take that this page shows right now, or null: a CAPTCHA or bank check really on screen. */
export async function humanStepIn(page: Page, unread?: ReadonlySet<Frame>): Promise<HumanStep | null> {
  const top = stepOfFrameUrl(page.url());
  if (top?.kind === '3ds') return top;
  const completed: Frame[] = [];
  const active = await visibleFrameStep(page, unread, completed);
  if (active) return active;
  // Inspect no more frames than the snapshot itself. A hidden outer frame hides its whole subtree.
  const readable = page.frames().filter((frame) => !frame.isDetached() && (frame === page.mainFrame() || readableFrame(frame))).slice(0, 6);
  // Never send a second evaluation into a frame that already timed out.
  // An unread frame cannot be evidence that a human step has cleared.
  const prompts = await Promise.all(readable.map((frame) => unread?.has(frame)
    ? undefined : withDeadline(formPrompt(frame), 1000).catch(() => undefined)));
  if (prompts.includes('captcha')) return { kind: 'captcha', what: 'a CAPTCHA in the form' };
  // Expiry, replacement or a new challenge while reading the form must keep the handoff active.
  if (completed.length) {
    const confirmed: Frame[] = [];
    const next = await visibleFrameStep(page, unread, confirmed);
    if (next) return next;
    if (completed.length !== confirmed.length || completed.some(frame => !confirmed.includes(frame))) {
      throw new Error('Human verification changed while reading the page');
    }
  }
  if (!readable.length || prompts.includes(undefined)) throw new Error('Human step check incomplete');
  return prompts.includes('code') ? { kind: 'code', what: 'a field for a one-time code' } : null;
}

async function formPrompt(frame: Frame): Promise<'captcha' | 'code' | null> {
  const prompt = await frame.evaluate(inlinePrompt);
  if (!prompt) return null;
  for (let child = frame; child.parentFrame();) {
    const parent = child.parentFrame();
    if (!parent || !readableFrame(parent)) return null;
    const element = await child.frameElement();
    try {
      const visible = await element.evaluate((node) => {
        if (!(node instanceof Element)) return false;
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 &&
          node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      });
      if (!visible) return null;
    } finally {
      await element.dispose();
    }
    child = parent;
  }
  return prompt;
}

/**
 * What the answer says when the page waits for a person. A CAPTCHA or a bank check is put in front of the user at
 * once, a single time for each step (reading the page again does not take the screen again); a code field only
 * reminds the agent, which can often fill it itself (fl_mail_code, fl_login).
 */
async function waitingNotes(page: Page, complete = true, unread?: ReadonlySet<Frame>, onClear?: () => void): Promise<string[]> {
  const s = stateOf(page);
  const tab = idOf(page);
  let step = await humanStepIn(page, unread).catch(() => undefined);
  if (step?.kind === 'captcha' && !s.shownFor && complete) {
    // A site may complete its own check during page load. Never interact with
    // the challenge or use a pre-transition snapshot to confirm success.
    const url = page.url();
    await sleep(250);
    step = !page.isClosed() && page.url() === url && idOf(page) === tab
      ? await humanStepIn(page).catch(() => undefined) : undefined;
    if (step === null || step === undefined || page.url() !== url || idOf(page) !== tab) {
      observeStep(tab, page.url(), 'unknown', 'none');
      return ['Verification changed or could not be confirmed. Read this tab again with fl_snapshot before continuing. Never repeat the submission.'];
    }
  }
  if (step === undefined || (!complete && (!step || step.kind === 'code'))) {
    observeStep(tab, page.url(), 'unknown', 'none');
    return [];
  }
  if (!step || step.kind === 'code') observeStep(tab, page.url(), step?.kind ?? 'clear', 'none');
  if (step?.kind !== 'captcha' && step?.kind !== '3ds') s.shownFor = undefined;
  if (!step) {
    onClear?.();
    return [];
  }
  if (step.kind === 'code') return [`Waiting for a code: this page asks for ${step.what}. Fill it with fl_mail_code or fl_login if you can; if only the user can, call fl_show {tab} first, then tell them in one line.`];
  // The page, not its query or hash: a page that only changes those while the step waits is not shown again.
  let at = page.url();
  try { const u = new URL(at); at = u.origin + u.pathname; } catch { /* kept whole */ }
  const key = `${step.kind} ${at}`;
  if (s.shownFor?.key === key) {
    observeStep(tab, page.url(), step.kind, s.shownFor.focus);
    if (s.shownFor.focus === 'failed') {
      return [`Waiting for the user: ${step.what}. Inside the browser the tab was already put in front of them, but macOS foreground focus is unverified. Call fl_show {tab} before notifying the user.`];
    }
    const status = s.shownFor.focus === 'confirmed' ? 'already put in front of them' : 'focus already requested, window not verified';
    return [`Waiting for the user: ${step.what}, ${status}. Wait with fl_show {tab, wait:<seconds>} rather than asking them to look for it.`];
  }
  const shown: Presentation = await presentPage(page).catch((e) => ({
    message: `Could not show the tab: ${(e as Error).message}`, accepted: false,
  }));
  const focus = !shown.accepted ? 'failed' : s.viaExtension ? 'confirmed' : 'requested';
  observeStep(tab, page.url(), step.kind, focus);
  // Don't steal another tab on each read when only the OS activation failed.
  // An unfocused browser window, however, must still be retried.
  if (shown.accepted || shown.activeInBrowser) s.shownFor = { key, focus };
  if (!shown.accepted) {
    return [`Waiting for the user: ${step.what}, only a person can complete it. ${shown.message} Call fl_show {tab} before notifying the user. If it fails, explain that the tab could not be brought to the front.`];
  }
  return [`Waiting for the user: ${step.what}, only a person can complete it. ${shown.message} Tell the user in one line what to do there, then wait with fl_show {tab, wait:<seconds>}.`];
}

/** Waits, up to some seconds, for the step only a person can take to be gone from the page. true: gone. */
export async function waitForPerson(page: Page, seconds: number): Promise<boolean> {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    if (page.isClosed()) return false;
    const url = page.url();
    const clear = await humanStepIn(page).catch(() => undefined) === null;
    if (clear && page.url() === url && !domainProblem(url) && end - Date.now() >= 200) {
      // A replacement challenge can briefly leave the document empty.
      await sleep(200);
      if (!page.isClosed() && page.url() === url && await humanStepIn(page).catch(() => undefined) === null
        && page.url() === url && !page.isClosed()) return true;
    }
    const remaining = end - Date.now();
    if (remaining <= 0) return false;
    await sleep(Math.min(remaining, 500));
  }
}

/** A tab of a user browser as the extension lists it. */
interface ListedTab { id?: number; window?: number; windowKey?: string; windowName?: string; name?: string; number?: number; origin?: string; title?: string; attached?: boolean; offered?: boolean; offeredAt?: number }

const inWindow = (t: ListedTab, wanted: string) => {
  const w = wanted.toLowerCase();
  return (t.windowKey || '').toLowerCase() === w || (t.windowName || '').toLowerCase() === w;
};

/** The window this conversation was told to work in, while the browser still has it: forgotten once it is closed,
 * so the conversation opens its tabs as it did before any window was named. */
async function keptWindow(where: Driven): Promise<string | undefined> {
  const bound = boundWindows.get(boundKey(where));
  if (bound === undefined) return undefined;
  const listed = await getRelayClient()?.request('tabs', { key: where.name }, 5000).catch(() => null) as ListedTab[] | null | undefined;
  // No answer is no proof the window is gone: the extension decides when the tab opens.
  if (!Array.isArray(listed)) return bound.key;
  // The browser's own window id is never reused while it runs, a window number is (the smallest free one): once
  // the window is known, a new window that took its number is not this conversation's window.
  const here = listed.filter((t) => inWindow(t, bound.key) && (bound.windowId === undefined || t.window === bound.windowId));
  if (here.length) {
    if (bound.windowId === undefined && typeof here[0]!.window === 'number') bound.windowId = here[0]!.window;
    return bound.key;
  }
  boundWindows.delete(boundKey(where));
  return undefined;
}

/** A free tab of this site in the named window of the user's browser, by its number there: null when none. */
async function freeTabIn(where: Driven, windowName: string, site: string): Promise<number | null> {
  const listed = await getRelayClient()?.request('tabs', { key: where.name }, 5000).catch(() => null) as ListedTab[] | null | undefined;
  if (!Array.isArray(listed)) return null;
  const found = listed.find((t) => typeof t.id === 'number' && !t.attached && t.origin === site && inWindow(t, windowName));
  return found?.id ?? null;
}

/** The windows of the user's browser showing this site, by id (those with a free tab of it first): [] when none or unknown. */
async function windowsWithSite(where: Driven, site: string): Promise<string[]> {
  const listed = await getRelayClient()?.request('tabs', { key: where.name }, 5000).catch(() => null) as ListedTab[] | null | undefined;
  if (!Array.isArray(listed)) return [];
  const on = listed.filter((t) => t.origin === site && (t.windowKey || t.windowName));
  on.sort((a, b) => Number(!!a.attached) - Number(!!b.attached));
  return [...new Set(on.map((t) => (t.windowKey || t.windowName)!))];
}

/**
 * Is this site already open in the user's browser? Asked to the extension, which sees every tab of the
 * profile, driven or not. An extension too old to list its tabs, or a relay that does not answer, leaves only
 * the tabs this process drives: the user's other tabs are then not seen and the new tab is let through.
 */
async function siteOpenIn(where: Driven, site: string): Promise<boolean> {
  const listed = await getRelayClient()?.request('tabs', { key: where.name }, 5000).catch(() => null) as { origin?: string }[] | null | undefined;
  if (Array.isArray(listed)) return listed.some((tab) => tab.origin === site);
  return where.ctx.pages().some((page) => !page.isClosed() && siteOf(page.url()) === site);
}

async function hasWorkInProgress(page: Page) {
  const state = stateOf(page);
  if (!state.openedByAgent || state.reserved || state.loginRunning || state.secretFilled ||
      state.agentJs || state.shownFor || state.pendingSaves || state.downloadWanted) return true;
  if (await humanStepIn(page).catch(() => undefined) !== null) return true;
  return (await page.locator('input:not([type=hidden]), textarea, select, [contenteditable], iframe').count().catch(() => 1)) > 0;
}

/** Opens a tab in the named browser (see getDriven), optionally on a URL. */
export async function openTab(url?: string, browserName?: string, placement: Placement = {}, reuse = true): Promise<string> {
  const isTest = browserName?.trim().toLowerCase() === TEST;
  if ((placement.extensions || placement.serve) && !isTest) throw new Error('extensions and serve apply to the test browser only (browser:"test").');
  if (placement.serve) url = new URL(url || '/', `${await servedOrigin(placement.serve)}/`).href;
  const where = await getDriven(browserName, { launch: placement.launch !== false, ...(isTest ? { extensions: placement.extensions } : {}) });
  if ((placement.window !== undefined || placement.newWindow) && !where.viaExtension) {
    throw new Error('window and newWindow apply to the user\'s browsers only (set browser, see fl_extension).');
  }
  const wanted = url && where.viaExtension ? siteOf(url) : '';
  const anchor = where.viaExtension ? sharedAnchor(where.name) : undefined;
  if (anchor !== undefined) {
    if (url) assertAllowed(url);
    const task = currentConversation().task;
    const site = workSite(url ?? '');
    const list = async () => {
      const relay = getRelayClient();
      if (!relay) throw new Error('Cannot verify the shared browser window.');
      return await relay.request('tabs', { key: where.name }, 5000) as ListedTab[];
    };
    return sharedWindows.open(where.name, anchor, list, async windowId => {
      // Resolve ownership inside the window queue. A concurrent open may have just created our tab.
      for (const [id, page] of tabs) {
        if (page.isClosed() || !mine(page) || id === placement.replacing) continue;
        const state = stateOf(page);
        if (state.browser !== where.name || state.openerId) continue;
        const sameTask = task && task === state.workTask;
        const sameSite = site && (state.workSite === site || workSite(page.url()) === site);
        if (!sameTask && !sameSite && site && page.url() !== 'about:blank') continue;
        const useExisting = () => new Error(`Task already has tab ${id}. Inspect it with fl_snapshot and use fl_act goto on that tab when safe. No new tab opened.`);
        const concurrent = () => (currentConversation().activeCalls ?? 0) > 1;
        if (placement.replacing || (placement.initialActions && concurrent())) throw useExisting();
        if (!url || state.reserved || !state.openedByAgent || state.loginRunning || state.secretFilled ||
            state.agentJs || state.shownFor || state.pendingSaves || state.downloadWanted) throw useExisting();
        if (page.url() !== new URL(url).href) {
          // A repeated open must never replace a form, an embedded sign-in or a human check.
          const original = page.url();
          if (concurrent() || await hasWorkInProgress(page) || concurrent() || page.isClosed() ||
              page.url() !== original || !mine(page) || !state.openedByAgent || state.reserved) throw useExisting();
          await gotoFast(page, url);
          recorder.onOpen(url);
          openNotes.set(id, 'Reused the task tab. Previous page references are no longer valid.');
        }
        state.workTask = task;
        return { id, key: state.window };
      }
      const at = windowId === undefined ? { newWindow: true } : { window: windowId };
      const id = await openIn(where, url, { ...placement, newWindow: false, ...at, evenIfSiteOpen: true, workSite: site, workTask: task }, false, wanted, undefined);
      return { id, key: stateOf(getTab(id)).window };
    });
  }
  // A new window is asked for, but this conversation already works in one, or the site is open in one: that
  // window is used, so one task never ends up spread over several windows the user has to tell apart.
  let said = '';
  if (where.viaExtension && placement.newWindow && placement.window === undefined && !placement.evenIfSiteOpen) {
    const kept = await keptWindow(where);
    const own = wanted ? ownTabOn(where, wanted) : null;
    const open = kept || !wanted ? [] : await windowsWithSite(where, wanted);
    const there = kept ?? (own ? stateOf(own.page).window : undefined) ?? open[0];
    if (there !== undefined) {
      said = kept
        ? `No new window: this conversation already works in window ${there}, the tab is there.`
        : `No new window: ${wanted} is already open in window ${there}, its tab was used.`;
      placement = { ...placement, newWindow: false, window: there };
    }
  }
  // A window named by the agent is where this conversation works from now on; without one, it stays in the
  // window its tabs went to before.
  if (typeof placement.window === 'string') boundWindows.set(boundKey(where), { key: placement.window });
  const bound = where.viaExtension && placement.window === undefined && !placement.newWindow ? await keptWindow(where) : undefined;
  const windowName = typeof placement.window === 'string' ? placement.window : bound;
  const id = await openIn(where, url, placement, reuse, wanted, windowName);
  const s = stateOf(getTab(id));
  if (s.viaExtension && s.window) {
    // From now on, by its id: renaming the window does not lose it. A new window becomes this conversation's window.
    if (windowName !== undefined || placement.newWindow) {
      boundWindows.set(boundKey(where), { key: s.window });
      // Its browser id, from where the tab is now: a later window that takes the same number is another window.
      await keptWindow(where);
    }
  }
  if (said) openNotes.set(id, said);
  return id;
}

/** What fl_open did differently from what was asked, told once with its answer. */
const openNotes = new Map<string, string>();
export function takeOpenNote(id: string): string | undefined {
  const note = openNotes.get(id);
  openNotes.delete(id);
  return note;
}

async function openIn(where: Driven, url: string | undefined, placement: Placement, reuse: boolean, wanted: string, windowName: string | undefined): Promise<string> {
  // In a user browser, asking for one more tab or window of a site already open there is refused: the user
  // finds their site open several times and has to clean up. The tab already there is the one to use.
  if (wanted && (!reuse || placement.newWindow) && !placement.evenIfSiteOpen) {
    const own = ownTabOn(where, wanted);
    if (own || (await siteOpenIn(where, wanted))) {
      throw new Error(
        `${wanted} is already open in ${where.name}${own ? ` (tab ${own.id} of this conversation)` : ''}: use that tab instead of opening one more. ` +
          'fl_open without newTab or newWindow takes it over and brings it to the address, fl_adopt takes a tab by its address, ' +
          'and fl_act {do:"goto"} moves a tab you already drive. Pass evenIfSiteOpen:true only when two pages of this site ' +
          'have to stay open together, or when the user asked for another tab.'
      );
    }
  }
  // In a user browser, a tab already showing this address (or a page under it) is taken over rather than
  // opening one more tab: the user does not end up with the same site open ten times.
  if (url && reuse && where.viaExtension && windowName !== undefined) {
    assertAllowed(url);
    // In its window, the conversation takes the tab it already drives on that site, else a free tab of the
    // site there, and only then opens one more: a tab of the same site in another window is someone else's work.
    const own = wanted && !placement.evenIfSiteOpen ? ownTabOn(where, wanted) : null;
    const ownWin = own ? stateOf(own.page) : null;
    if (own && [ownWin?.window, ownWin?.windowName].some((w) => w?.toLowerCase() === windowName.toLowerCase())) {
      reusedFrom.set(own.id, own.page.url());
      await gotoFast(own.page, url);
      recorder.onOpen(url);
      return own.id;
    }
    const free = wanted && !placement.evenIfSiteOpen ? await freeTabIn(where, windowName, wanted) : null;
    if (free !== null) {
      const id = await adoptTabById(free, where.name);
      await gotoFast(getTab(id), url);
      recorder.onOpen(url);
      return id;
    }
  } else if (url && reuse && where.viaExtension && placement.window === undefined && !placement.newWindow) {
    assertAllowed(url);
    // The same page (or one under it) as it is; else a tab of the same site, brought to the page asked for.
    const same = await takeOver(where, url.replace(/[?#].*$/, '').replace(/\/+$/, ''), 'prefix').catch(() => null);
    if (same) return register(same, where);
    // A tab this conversation already drives on that site goes to the page asked for: no second tab of it.
    const own = wanted && !placement.evenIfSiteOpen ? ownTabOn(where, wanted) : null;
    if (own) {
      reusedFrom.set(own.id, own.page.url());
      await gotoFast(own.page, url);
      recorder.onOpen(url);
      return own.id;
    }
    let origin = '';
    try { origin = new URL(url).origin; } catch { /* not a web address: a new tab below */ }
    const site = /^https?:/.test(origin) ? await takeOver(where, origin, 'origin').catch(() => null) : null;
    if (site) {
      const id = register(site, where);
      await gotoFast(site, url);
      recorder.onOpen(url);
      return id;
    }
  }
  // In a named window the tab goes there, not next to the user's tabs of the site in another window.
  const placed: Placement = windowName !== undefined ? { ...placement, window: windowName, kept: typeof placement.window !== 'string' } : placement;
  const page = await newPage(where, url && where.viaExtension && windowName === undefined ? { ...placed, near: url } : placed);
  const id = register(page, where);
  Object.assign(stateOf(page), { openedByAgent: true, workSite: placement.workSite, workTask: placement.workTask });
  if (url) {
    try {
      await gotoFast(page, url);
    } catch (e) {
      // No tab id is returned on failure. Only a fresh dedicated tab is ours to discard.
      if (!where.viaExtension) await page.close().catch(() => {});
      throw e;
    }
    recorder.onOpen(url);
  }
  return id;
}

/** Take over a tab the user already has open, for example one where they just signed in by hand. */
export async function adoptTab(match: string, browserName?: string, mode: MatchMode = 'contains'): Promise<string> {
  const where = await getDriven(browserName);
  const page = await takeOver(where, match, mode);
  if (!page) throw new Error(`No open tab in ${where.name} whose URL contains "${match}"${where.viaExtension ? ' that this conversation may take: it is driven by another conversation, or the extension is older than 1.5 (give the tab from the Rocketwright popup then: Give this tab to my agent)' : ''}.`);
  return register(page, where);
}

/**
 * A tab this Rocketwright already drives, asked for by its browser id: this conversation's own (its id here), or
 * another conversation's. That one keeps it while it works; once it has been quiet for config.orphanMs (ended, or
 * back under another identity after its agent restarted), the tab goes to the conversation that asks. null: not a
 * tab driven here.
 */
async function takeFromQuiet(where: Driven, tabId: number): Promise<string | null> {
  const targetId = await getRelayClient()?.request('targetOf', { key: where.name, tabId }, 5000).catch(() => null) as string | null | undefined;
  if (!targetId) return null;
  const held = [...tabs].find(([, p]) => !p.isClosed() && stateOf(p).browser === where.name && stateOf(p).targetId === targetId);
  if (!held) return null;
  const [id, page] = held;
  if (mine(page)) return id;
  const s = stateOf(page);
  const who = conversationById(s.owner ?? LOCAL.id);
  const quietMs = Date.now() - (who?.lastCall ?? 0);
  if (quietMs < config.orphanMs || who?.finishing || who?.activeCalls) {
    throw new Error(`Tab #${tabId} is driven by another conversation${who?.label ? ` (${conversationLine(who)})` : ''}, at work ${Math.round(quietMs / 1000)} s ago: it keeps the tab. ` +
      `It can be taken over once that conversation releases it (fl_release) or has been quiet for ${config.orphanMs >= 60000 ? `${Math.round(config.orphanMs / 60000)} min` : `${Math.round(config.orphanMs / 1000)} s`}.`);
  }
  assertAllowed(page.url());
  s.owner = currentConversation().id;
  s.openedByAgent = false;
  announce(page);
  return id;
}

/** The relay acknowledgement and the engine's page event can arrive in either order. */
async function handedOver(ctx: BrowserContext, owned: Set<Page>, url?: string, matches?: (page: Page) => boolean) {
  const find = () => {
    const fresh = ctx.pages().filter((p) => !owned.has(p) && !p.isClosed() && !idOf(p));
    if (matches) return fresh.filter(matches).at(-1);
    return fresh.find((p) => p.url() === url) ?? (fresh.length === 1 ? fresh[0] : undefined);
  };
  const ready = find();
  if (ready) return ready;
  return new Promise<Page | undefined>((resolve) => {
    const finish = (page?: Page) => {
      clearTimeout(timer);
      ctx.off('page', check);
      ctx.off('close', stop);
      resolve(page);
    };
    const stop = () => finish();
    const check = () => { const p = find(); if (p) finish(p); };
    const timer = setTimeout(() => finish(find()), 5000);
    ctx.on('page', check);
    ctx.on('close', stop);
  });
}

/**
 * A tab of this conversation the extension released after 15 minutes without use, taken back under its own id while it
 * stays on the same site, so the agent goes on where it was. false when it cannot be: closed, gone to another site,
 * taken by someone else, or lost for another reason.
 */
export async function recoverTab(id: string): Promise<boolean> {
  const live = tabs.get(id);
  if (live && !live.isClosed()) return false;
  const gone = goneTabs.get(id);
  const relay = getRelayClient();
  // The relay alone knows whether the extension let it go for being idle: it answers null for any other loss.
  if (!gone?.targetId || gone.owner !== currentConversation().id || !relay) return false;
  const where = await getDriven(gone.browser).catch(() => null);
  if (!where?.viaExtension) return false;
  const owned = new Set(tabs.values());
  const claimed = await relay.request('reclaim', { key: where.name, targetId: gone.targetId, origin: siteOf(gone.url) }, 10000).catch(() => null) as ({ url?: string } & WindowFields) | null;
  if (!claimed) return false;
  const page = await handedOver(where.ctx, owned, claimed.url);
  if (!page) return false;
  setWindow(page, claimed);
  goneTabs.delete(id);
  register(page, where, currentConversation().id, id);
  return true;
}

/** The engine's words when the page it acted on went away under it. */
const CUT_OFF = /Target page, context or browser has been closed|Target closed|Browser has been (?:closed|disconnected)/i;

/**
 * An action cut off because its tab stopped being driven while it ran: why, in place of the engine's words ("Target
 * page closed"), noted in relay.log so that a loss nobody saw is still told afterwards. null for any other error.
 */
export async function explainCutOff(id: string | undefined, message: string): Promise<string | null> {
  if (!CUT_OFF.test(message)) return null;
  const page = id ? tabs.get(id) : undefined;
  const url = page ? page.url() : id ? goneTabs.get(id)?.url : undefined;
  const relay = getRelayClient();
  // The extension's reason comes on another socket than the page's end: it may arrive a moment later.
  let why = !booking ? 'Rocketwright is stopping (its hub restarts it)' : undefined;
  for (let i = 0; !why && relay && i < 10; i++) {
    why = relay.lostReason(url, 15_000) ?? relay.lostReason(undefined, 3_000);
    if (!why) await new Promise((r) => setTimeout(r, 100));
  }
  const tab = id ? `Tab ${id}` : 'The tab';
  // Cut off by a password manager's frame that the extension then took out: the tab is taken back at once.
  if (id && why && /Rocketwright took it out/.test(why) && await recoverTab(id).catch(() => false)) {
    return `${tab} was cut off while the action ran (${why}): it is driven again, on the same page. The action may or may not have taken effect: read the page (fl_snapshot) before doing it again.`;
  }
  try {
    // A page script can throw an arbitrary message containing "Target closed". Only log the relay's reason.
    const note = `${tab.toLowerCase()} lost during an action of ${conversationLine(currentConversation())} (${why ?? 'no reason from the browser'})`;
    appendFileSync(join(config.home, 'relay.log'), `${new Date().toISOString()} ${redact(note).replace(/[\r\n]/g, ' ')}\n`);
  } catch { /* the note is a help, the answer still says it */ }
  return `${tab} stopped being driven while the action ran: ${why ?? 'the browser let it go without saying why'}. The action may or may not have taken effect: look at the page (fl_tabs all:true, then fl_adopt) before doing it again.`;
}

/** The process is stopping: its tabs stay written down as they are, for the process started in its place. */
export function stopBooking() {
  booking = false;
}

/** Writes down the tabs of conversations a hub names, with those of the previous process not taken back yet. */
export function bookTabs() {
  if (!booking) return;
  const booked: BookedTab[] = [];
  for (const [id, page] of tabs) {
    const s = stateOf(page);
    if (page.isClosed() || !s.viaExtension || !s.targetId || !s.owner || !bookable(s.owner)) continue;
    booked.push({ id, owner: s.owner, browser: s.browser, targetId: s.targetId, url: page.url(), ...(s.openedByAgent ? { opened: true } : {}) });
  }
  booked.push(...dormant.values());
  const text = JSON.stringify(booked);
  if (text === lastBook) return;
  try {
    writeBook(bookFile, booked);
    lastBook = text;
  } catch (e) {
    console.error(`rocketwright: could not write the tabs down: ${(e as Error).message}`);
  }
}

/**
 * Rocketwright restarted (its hub reloaded it): the tabs the previous process drove for this conversation are taken
 * back, under their ids, while the relay keeps them for it and they are still on the same site. Answers those back.
 */
export async function resumeMine(): Promise<string[]> {
  const me = currentConversation().id;
  const mine = [...dormant.values()].filter((t) => t.owner === me);
  if (!mine.length) return [];
  const back: string[] = [];
  for (const t of mine) {
    dormant.delete(t.id);
    if (await resumeBooked(t).catch(() => false)) back.push(t.id);
  }
  bookTabs();
  return back;
}

async function resumeBooked(t: BookedTab): Promise<boolean> {
  const relay = getRelayClient();
  const where = relay ? await getDriven(t.browser).catch(() => null) : null;
  if (!relay || !where?.viaExtension) return false;
  const owned = new Set(tabs.values());
  const claimed = await relay.request('resume', { key: where.name, targetId: t.targetId, origin: siteOf(t.url) }, 10000).catch(() => null) as ({ url?: string } & WindowFields) | null;
  if (!claimed) return false;
  const page = await handedOver(where.ctx, owned, claimed.url);
  if (!page) return false;
  setWindow(page, claimed);
  register(page, where, t.owner, t.id);
  if (t.opened) stateOf(page).openedByAgent = true;
  return true;
}

/** Take over a tab of a user browser by the id fl_tabs all:true listed (the browser's own tab id). */
export async function adoptTabById(tabId: number, browserName?: string, offerAt?: number): Promise<string> {
  const where = await getDriven(browserName);
  if (!where.viaExtension) throw new Error('id names a tab of one of the user\'s browsers (from fl_tabs all:true). In the dedicated browser, use url.');
  const mineAlready = offerAt === undefined && await takeFromQuiet(where, tabId);
  if (mineAlready) return mineAlready;
  const owned = new Set(tabs.values());
  const claimed = await getRelayClient()?.request('claim', { key: where.name, tabId, offerAt }) as ({ url?: string } & WindowFields) | null | undefined;
  if (!claimed) throw new Error(`No tab #${tabId} in ${where.name} that this conversation may take: closed, driven by another conversation, or a browser page. List them again with fl_tabs all:true.`);
  if (offerAt !== undefined) return registerOffer(where, owned, claimed);
  const page = await handedOver(where.ctx, owned, claimed.url);
  if (!page) throw new Error(`Tab #${tabId} of ${where.name} was handed over but did not show up: try fl_adopt again.`);
  assertAllowed(page.url());
  setWindow(page, claimed);
  return register(page, where);
}

/**
 * A tab of the user's browsers taken by its number ("tab 34", on the extension's badge and in its popup): its place in
 * its window, from left to right. Every window has a tab 1, so the number names one tab only with the browser and
 * window it is in; when several tabs could be meant, nothing is taken and the answer lists them.
 */
export async function adoptTabByNumber(n: number, browserName?: string, windowWanted?: string): Promise<string> {
  const relay = getRelayClient();
  if (!relay) throw new Error('Tab numbers name tabs of the user\'s browsers, and the extension relay is turned off (ROCKETWRIGHT_RELAY=off).');
  await relay.ensure();
  const held = await relay.request('tabNumber', { n }, 5000).catch(() => null) as { key?: string; tabId?: number }[] | null;
  let found = (Array.isArray(held) ? held : []).filter((h): h is { key: string; tabId: number } => !!h.key && typeof h.tabId === 'number');
  if (!found.length) {
    throw new Error(`No open tab has number ${n}: no window has that many tabs, or its browser is not connected (or its Rocketwright extension is older than 2.11.0). The user sees each tab's number on the extension's badge and in its popup; fl_tabs all:true lists them.`);
  }
  if (browserName) {
    const asked = relay.find(browserName);
    found = found.filter((h) => h.key === asked?.key);
    if (!found.length) throw new Error(`No tab ${n} in ${browserName}: nothing was taken. Ask the user which tab they mean.`);
  }
  // Each tab with its window, to tell them apart and to name them.
  const listed = new Map<string, ListedTab[]>();
  for (const key of new Set(found.map((h) => h.key))) {
    const all = await relay.request('tabs', { key }, 5000).catch(() => null) as ListedTab[] | null;
    listed.set(key, Array.isArray(all) ? all : []);
  }
  const tabOf = (h: { key: string; tabId: number }) => listed.get(h.key)?.find((t) => t.id === h.tabId);
  if (windowWanted) {
    const w = windowWanted.trim();
    const wanted = /^\d+$/.test(w) ? `W${w}` : w;
    found = found.filter((h) => { const t = tabOf(h); return !!t && inWindow(t, wanted); });
    if (!found.length) throw new Error(`No tab ${n} in window ${w}${browserName ? ` of ${browserName}` : ''}: nothing was taken. Ask the user which tab they mean.`);
  }
  if (found.length > 1) {
    const which = found.map((h) => {
      const t = tabOf(h);
      return `${h.key}, ${t?.windowKey ? windowWords(t.windowKey, t.windowName) : 'a window'}${t?.title ? `: "${t.title.slice(0, 60)}"` : ''}`;
    });
    throw new Error(`Tab ${n} is in ${found.length} windows (each window counts its tabs from 1): ${which.join('; ')}. Nothing was taken: give window (and browser if needed), or ask the user which one they mean.`);
  }
  return adoptTabById(found[0]!.tabId, found[0]!.key);
}

async function registerOffer(where: Driven, owned: Set<Page>, claimed: { url?: string } & WindowFields, signal?: AbortSignal) {
  try {
    signal?.throwIfAborted();
    const matches = (p: Page) => !owned.has(p) && !p.isClosed() && !idOf(p) && p.url() === claimed.url;
    const page = await handedOver(where.ctx, owned, undefined, matches);
    signal?.throwIfAborted();
    if (!page || !matches(page) || where.ctx.pages().filter(matches).length !== 1) {
      throw new Error('Could not identify a unique offered tab at the expected address.');
    }
    assertAllowed(page.url());
    setWindow(page, claimed);
    return register(page, where);
  } catch (error) {
    // Never close the user’s tab or release a different page that happens to have the same URL.
    if (where.browser && claimed.targetId) {
      const session = await where.browser.newBrowserCDPSession();
      try {
        const send = session.send.bind(session) as (method: string, params: Record<string, unknown>) => Promise<unknown>;
        await send('Rocketwright.releaseTarget', { targetId: claimed.targetId, exactTarget: true });
      } finally {
        await session.detach().catch(() => {});
      }
    }
    throw error;
  }
}

/**
 * The tab the user offered from the extension popup ("Give this tab to my agent"), the most recent one across the
 * connected browsers (or in browserName only). The extension decides whether it may be taken: the offer itself is
 * the user's permission, a site of their never-taken-over list needs their confirmation in the popup.
 */
export async function adoptOfferedTab(browserName?: string, waitMs?: number, signal?: AbortSignal): Promise<string> {
  const relay = getRelayClient();
  if (!relay) throw new Error('An offered tab is a tab of the user\'s browsers, and the extension relay is turned off (ROCKETWRIGHT_RELAY=off).');
  await relay.ensure();
  const asked = browserName ? relay.find(browserName) : undefined;
  if (browserName && !asked) throw new Error(`Browser "${browserName}" is not connected (see fl_extension).`);
  if (waitMs && asked) {
    const where = await getDriven(asked.key);
    if (!where.viaExtension || asked.away) throw new Error('The requested browser must be connected.');
    const owned = new Set(tabs.values());
    const token = randomUUID();
    const cancel = () => { void relay.request('cancelOffer', { key: asked.key, token }).catch(() => {}); };
    signal?.throwIfAborted();
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const claimed = await relay.request('waitAndClaim', {
        key: asked.key, token, ms: waitMs, label: conversationLine(currentConversation()),
      }, waitMs + 12000) as ({ url?: string } & WindowFields) | null;
      if (!claimed) throw new Error('The offered tab is no longer available.');
      return await registerOffer(where, owned, claimed, signal);
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }
  const responses = await Promise.allSettled((asked ? [asked] : relay.browsers).map(async (b) => {
    if (b.away || b.legacy) return [];
    const all = await relay.request('tabs', { key: b.key, offersOnly: true }, 5000) as ListedTab[];
    return all.filter((t) => t.offered && typeof t.id === 'number').map((tab) => ({ key: b.key, tab }));
  }));
  const offers = responses.flatMap(r => r.status === 'fulfilled' ? r.value : []);
  const error = responses.find(r => r.status === 'rejected');
  if (!offers.length && error?.status === 'rejected') throw error.reason;
  const latest = offers.sort((a, b) => (b.tab.offeredAt || 0) - (a.tab.offeredAt || 0))[0];
  if (!latest) {
    throw new Error(`No tab is offered${browserName ? ` in ${browserName}` : ''}. Ask the user to click "Give this tab to my agent" in the Rocketwright extension popup, on the tab they mean (an offer lasts 10 minutes and needs extension 2.15.0 or later), or to give its number from the popup.`);
  }
  return adoptTabById(latest.tab.id!, latest.key, latest.tab.offeredAt);
}

/**
 * A tab of the user's browser taken by its name ("Github 2", from fl_tabs all:true or the extension popup): the
 * exact name whatever the case, else the only name starting with it.
 */
export async function adoptTabByName(name: string, browserName?: string): Promise<string> {
  const where = await getDriven(browserName);
  if (!where.viaExtension) throw new Error('name names a tab of one of the user\'s browsers (from fl_tabs all:true). In the dedicated browser, use url.');
  const asked = name.trim().toLowerCase();
  if (!asked) throw new Error('Give the tab\'s name (fl_tabs all:true lists them).');
  const all = await getRelayClient()?.request('tabs', { key: where.name }, 5000) as ListedTab[] | null | undefined;
  if (!Array.isArray(all)) throw new Error(`${where.name} did not list its tabs: try again.`);
  // Tabs on sites outside the user's list are neither found nor named in the error, as fl_tabs leaves them out.
  const listed = config.allowedDomains.length ? all.filter((t) => t.origin && !domainProblem(t.origin)) : all;
  const exact = listed.filter((t) => (t.name || '').toLowerCase() === asked);
  const found = exact.length ? exact : listed.filter((t) => asked && (t.name || '').toLowerCase().startsWith(asked));
  const names = listed.filter((t) => t.name).map((t) => `"${t.name}"`).join(', ');
  if (!all.some((t) => t.name)) throw new Error(`${where.name} does not name its tabs: its Rocketwright extension is older than 2.8.0, reload it to update. Use id instead.`);
  if (found.length !== 1 || typeof found[0]!.id !== 'number') {
    throw new Error(found.length > 1 ? `Several tabs of ${where.name} start with "${name}": give the whole name. Tabs: ${names}.` : `No tab "${name}" in ${where.name} (closed or renamed?).${names ? ` Tabs: ${names}.` : ''}`);
  }
  return adoptTabById(found[0]!.id!, browserName);
}

/** A tab open in this browser whose address contains match, now driven by this conversation; null when there is none. */
async function takeOver(where: Driven, match: string, mode: MatchMode = 'contains'): Promise<Page | null> {
  const owned = new Set(tabs.values());
  const free = () => where.ctx.pages().filter((p) => !owned.has(p) && !p.isClosed() && urlMatches(p.url(), match, mode)).at(-1);
  let page = free();
  // In a user browser, a tab the user shared from the extension belongs to no conversation until one
  // claims it: the relay then hands it to this process only.
  if (!page && where.viaExtension) {
    const claimed = await getRelayClient()?.request('claim', { key: where.name, match, mode }) as WindowFields | null | undefined;
    if (claimed) page = await handedOver(where.ctx, owned, undefined, (p) => urlMatches(p.url(), match, mode));
    if (page) setWindow(page, claimed);
  }
  if (page) assertAllowed(page.url());
  return page ?? null;
}

/**
 * Stops driving a tab of the user's browser without closing it: the user keeps it, another conversation may
 * take it over, and the browser's debugging bar goes away once no tab is driven.
 */
export async function releaseTab(id: string, exactTarget = false) {
  const page = getTab(id);
  const where = await getDriven(stateOf(page).browser);
  if (!where.viaExtension || !where.browser) throw new Error(`Tab ${id} is in the dedicated browser: close it with fl_close.`);
  const cdp = await where.browser.newBrowserCDPSession();
  try {
    // A command of the relay only, outside the CDP protocol types: it finds the tab by its address now.
    const send = cdp.send.bind(cdp) as (method: string, params: Record<string, unknown>) => Promise<unknown>;
    const targetId = stateOf(page).targetId;
    if (exactTarget && (!targetId || tabs.get(id) !== page || !mine(page))) throw new Error('Cannot verify tab ownership.');
    await send('Rocketwright.releaseTarget', { url: page.url(), targetId, exactTarget });
  } finally {
    await cdp.detach().catch(() => {});
  }
  if (!page.isClosed()) await page.waitForEvent('close', { timeout: 5000 }).catch(() => {});
  forgetTab(id);
}

/** The id this conversation drives a page under, if it does. */
export function idOf(page: Page): string | undefined {
  for (const [id, p] of tabs) if (p === page && !p.isClosed()) return id;
  return undefined;
}

/** The pages this conversation drives in one browser. */
export function drivenPages(browserName: string): { id: string; page: Page }[] {
  return [...tabs].filter(([, p]) => !p.isClosed() && mine(p) && stateOf(p).browser === browserName).map(([id, page]) => ({ id, page }));
}

/**
 * The addresses of the tabs open in a browser, driven or not, as far as Rocketwright may know them: every page of the
 * dedicated browser, and the site (origin) of each tab of a user browser (its extension never says more).
 */
export async function openOrigins(browserName: string): Promise<string[]> {
  const where = await getDriven(browserName);
  if (!where.viaExtension) return where.ctx.pages().filter((p) => !p.isClosed()).map((p) => siteOf(p.url())).filter(Boolean);
  const listed = await getRelayClient()?.request('tabs', { key: where.name }, 5000) as { origin?: string }[] | undefined;
  return (listed || []).map((t) => String(t.origin || '')).filter(Boolean);
}

/** Stops driving a tab without closing it: released in a user browser, simply forgotten in the dedicated one. */
export async function letGo(id: string, exactTarget = false) {
  const page = tabs.get(id);
  if (!page || page.isClosed() || !mine(page)) return;
  if (stateOf(page).viaExtension) await releaseTab(id, exactTarget);
  else forgetTab(id);
}

/** A tab is no longer driven. With none left, Rocketwright holds nothing a hub should keep it alive for. */
function forgetTab(id: string) {
  for (const frame of tabs.get(id)?.frames() ?? []) dropSnapshotIndex(frame);
  tabs.delete(id);
  holdsState(tabs.size > 0);
  bookTabs();
}

/** Only live handles. Finishing work must never reclaim a tab by URL or retry a lost command. */
export function workTabs(id?: string): [string, Page][] {
  if (id !== undefined) {
    const page = tabs.get(id);
    if (!page || page.isClosed()) throw new Error(`Cannot finish ${id}: no longer driven.`);
    assertMine(id, page);
    return [[id, page]];
  }
  return [...tabs].filter(([, page]) => !page.isClosed() && mine(page));
}

function busy(page: Page): boolean {
  const s = stateOf(page);
  return !!(s.loginRunning || s.downloadWanted || s.pendingSaves || s.awaited?.size ||
    (s.targetId && getRelayClient()?.takenFiles(s.targetId, 0).some((file) => !file.saved && !file.error)));
}

/** Match a popup only when both the engine and the relay see one unmatched child of this opener. */
async function identifyPopup(page: Page) {
  const { browser, openerId } = stateOf(page);
  if (!openerId) return;
  const where = await getDriven(browser);
  if (!where.viaExtension || !where.browser) return;
  const session = await where.browser.newBrowserCDPSession();
  try {
    const { targetInfos } = await session.send('Target.getTargets');
    const live = [...tabs.values()].filter((p) => !p.isClosed() && stateOf(p).browser === browser);
    const unknown = live.filter((p) => stateOf(p).openerId === openerId && !stateOf(p).targetId);
    if (unknown.length !== 1 || unknown[0] !== page) return;
    const known = new Set(live.map((p) => stateOf(p).targetId));
    const candidates = targetInfos.filter((t) => t.type === 'page' && t.openerId === openerId && !known.has(t.targetId));
    if (candidates.length === 1) setWindow(page, candidates[0]);
  } finally {
    await session.detach().catch(() => {});
  }
}

/** Recheck the page after async probes, including a navigation that started and ended during a check. */
export async function finishPage(id: string, page: Page, prepare: () => Promise<void>, switching = false): Promise<string> {
  const state = stateOf(page);
  if (switching && state.viaExtension && sharedAnchor(state.browser) !== undefined) {
    const original = page.url();
    if (await hasWorkInProgress(page) || original !== page.url()) return 'kept: task still in progress';
  }
  state.reserved = true;
  const url = page.url();
  const activity = state.activity;
  const changed = () => tabs.get(id) !== page || page.isClosed() || !mine(page) || page.url() !== url || state.activity !== activity;
  if (changed() || busy(page) || recorder.active) return 'kept: work in progress';
  if (state.viaExtension && !state.targetId) {
    await identifyPopup(page);
    if (!state.targetId) return 'kept: missing browser target';
  }
  if (state.openedByAgent) {
    const step = await humanStepIn(page).catch(() => undefined);
    if (step !== null) return step ? 'kept: waiting for the user' : 'kept: could not verify the page';
  }
  if (changed() || busy(page)) return 'kept: page changed';
  await prepare();
  if (changed() || busy(page)) return 'kept: page changed';
  if (!state.openedByAgent) {
    await letGo(id, true);
    return 'released: still open';
  }
  if (!state.viaExtension) {
    await page.close();
    return 'closed';
  }
  const reply = await getRelayClient()?.request('finishTab', { key: state.browser, targetId: state.targetId, url }, 6000);
  if (reply?.preserve === true) state.openedByAgent = false;
  if (reply?.closed !== true) return `kept: ${reply?.kept ?? 'browser did not confirm closure'}`;
  if (tabs.get(id) === page) forgetTab(id);
  return 'closed';
}

/**
 * Opens the page of a tab again in a fresh tab of the same browser: a tab another extension cut off, one released or
 * closed, or one where the agent ran JavaScript (fl_login and secrets refuse those). Returns the new tab id.
 */
export async function reopenTab(id: string): Promise<string> {
  const live = tabs.get(id);
  if (live && !live.isClosed()) assertMine(id, live);
  const gone = goneTabs.get(id);
  const was = live && !live.isClosed() ? { url: live.url(), browser: stateOf(live).browser } : gone && gone.owner === currentConversation().id ? gone : undefined;
  if (!was) throw new Error(`Tab ${id} was never driven by this conversation: use fl_open with the address.`);
  if (!/^https?:/.test(was.url)) throw new Error(`Tab ${id} was on ${was.url.slice(0, 80) || 'a blank page'}, which cannot be opened again: use fl_open with the address.`);
  assertAllowed(was.url);
  return openTab(was.url, was.browser, { evenIfSiteOpen: true, replacing: id }, false);
}

/** Done with a tab replaced by a fresh one: closed when Rocketwright opened it, else given back to the user (released). */
export async function retireTab(id: string): Promise<'closed' | 'released'> {
  const page = tabs.get(id);
  if (!page || page.isClosed() || !mine(page)) return 'closed';
  if (stateOf(page).openedByAgent) {
    await page.close();
    return 'closed';
  }
  await letGo(id);
  return 'released';
}

/** Browser a Rocketwright tab lives in. */
export function tabBrowser(id: string): string {
  return stateOf(getTab(id)).browser;
}

/** A tab another conversation drives is not this one's to read, act in, close or reopen. */
function assertMine(id: string, page: Page) {
  if (mine(page)) return;
  const who = conversationById(stateOf(page).owner ?? LOCAL.id);
  throw new Error(`Tab ${id} belongs to another conversation${who?.label ? ` (${conversationLine(who)})` : ''}: each conversation drives its own tabs only. List yours with fl_tabs, or open one with fl_open.`);
}

export function getTab(id: string): Page {
  const p = tabs.get(id);
  if (!p || p.isClosed()) {
    const gone = goneTabs.get(id);
    const url = p ? p.url() : gone && gone.owner === currentConversation().id ? gone.url : undefined;
    const why = url ? getRelayClient()?.lostReason(url) : undefined;
    if (why) throw new Error(`Tab ${id} is no longer driven: ${why}. fl_reopen {tab:"${id}"} opens its page again in a fresh tab.`);
    throw new Error(`Tab ${id} not found: closed, released by the extension after 15 minutes without use, or debugging cancelled from the browser's bar (the reason is in ~/.rocketwright/relay.log). Use fl_reopen to open its page again in a fresh tab, fl_open, or fl_adopt to take an open tab back.`);
  }
  assertMine(id, p);
  const why = domainProblem(p.url());
  if (why) throw new Error(`Blocked: tab ${id} went to a site the agent may not work on. ${why} Close it with fl_close.`);
  return p;
}

export function listTabs(): string[] {
  return [...tabs].filter(([, p]) => !p.isClosed() && mine(p))
    .map(([id, p]) => `${id}  [${stateOf(p).browser}]  ${domainProblem(p.url()) ? '(on a site outside the allowed list: close it with fl_close)' : p.url()}`);
}

export async function closeTab(id: string) {
  const page = tabs.get(id);
  if (!page || page.isClosed()) {
    if (await closeLostTab(id)) return;
    throw new Error(`Tab ${id} not found.`);
  }
  assertMine(id, page);
  await page.close();
}

/**
 * A tab of a user's browser this conversation drove and lost while it stayed open (its page became one no extension
 * may script, the extensions gallery for one): it can no longer be driven, and is still closed, so that no tab is
 * left behind. false when there is no such tab; a tab gone to another site since is the user's, and is refused.
 */
async function closeLostTab(id: string): Promise<boolean> {
  const gone = goneTabs.get(id);
  if (!gone?.targetId || gone.owner !== currentConversation().id) return false;
  const done = await getRelayClient()?.request('closeLost', { key: gone.browser, targetId: gone.targetId }, 8000) as { closed?: boolean; refused?: string } | undefined;
  if (done?.refused) throw new Error(`Tab ${id} was not closed: ${done.refused}.`);
  if (!done?.closed) return false;
  goneTabs.delete(id);
  return true;
}

/**
 * Closes a tab of a user's browser that no conversation drives, by the browser's own id (fl_tabs all:true): one an
 * agent cannot take over because its page cannot be scripted, or one opened from outside Rocketwright. The extension
 * applies the rules its user set for taking tabs over.
 */
export async function closeOpenTabById(tabId: number, browserName?: string): Promise<string> {
  const where = await getDriven(browserName);
  if (!where.viaExtension) throw new Error('id names a tab of one of the user\'s browsers (from fl_tabs all:true). In the dedicated browser, close a tab with its tab id.');
  const none = `No tab #${tabId} in ${where.name} that can be closed: already closed, or a browser page. List them again with fl_tabs all:true.`;
  // What the agent may not work on, it may not close: a tab outside the sites the user allowed is not even listed to it.
  if (config.allowedDomains.length) {
    const listed = await getRelayClient()?.request('tabs', { key: where.name }, 5000) as { id?: number; origin?: string }[] | undefined;
    const tab = (listed || []).find((t) => t.id === tabId);
    if (!tab) throw new Error(none);
    const why = !tab.origin ? 'Its site is not known.' : domainProblem(tab.origin);
    if (why) throw new Error(`Blocked: tab #${tabId} of ${where.name} is not the agent's to close. ${why}`);
  }
  const done = await getRelayClient()?.request('closeOpen', { key: where.name, tabId }, 8000) as { closed?: boolean } | undefined;
  if (!done?.closed) throw new Error(none);
  return where.name;
}

export async function gotoFast(page: Page, url: string) {
  assertAllowed(url);
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  // The allowed address may redirect elsewhere: nothing is read from that page.
  const why = domainProblem(page.url());
  if (why) {
    await page.goto('about:blank').catch(() => {});
    throw new Error(`Blocked: ${url} redirected to another site. ${why}`);
  }
}

/** Resources likely to change the result of an action. */
const AWAITED_TYPES = new Set(['document', 'script', 'xhr', 'fetch', 'other']);
/** At most this long after an action for its result to come: a page that never rests does not hold the answer back. */
const SETTLE_MAX_MS = 10_000;
/** A request waiting longer than this is taken for a stream or a long poll, not for the result. */
const SETTLE_STREAM_MS = 5_000;

/** Actions after which the page may load something: the next step waits for it (settle). */
function changesPage(a: Action): boolean {
  return a.settle !== false && ['click', 'dblclick', 'press', 'select', 'check', 'uncheck', 'mouse', 'drag', 'upload', 'goto', 'back'].includes(a.do);
}

/** Sleep only until the next browser signal or the deadline (also covers long polls). */
function nextNetworkEvent(page: Page, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      page.off('request', done);
      page.off('requestfinished', done);
      page.off('requestfailed', done);
      page.off('close', done);
      resolve();
    }
    page.on('request', done);
    page.on('requestfinished', done);
    page.on('requestfailed', done);
    page.on('close', done);
  });
}

/** A target already on screen before a click is not evidence that the new screen is ready. */
async function upcomingTarget(page: Page, next?: Action): Promise<Locator | undefined> {
  if (!next || next.within || next.ref || !['click', 'fill', 'select', 'check', 'uncheck', 'type'].includes(next.do)) return;
  try {
    const loc = liveLocator(page, next)?.loc;
    if (loc && !(await loc.filter({ visible: true }).count())) return loc.first();
  } catch { /* Invalid or restricted targets are diagnosed at their own step. */ }
}

/** Wait for real requests first. Overlap the network and DOM quiet windows instead of stacking three
 * pauses. A new request during the DOM read starts another round, even if it already finished. */
async function settle(page: Page, since: number, next?: Locator, form = false): Promise<string> {
  const end = since + SETTLE_MAX_MS;
  const s = stateOf(page);
  for (;;) {
    const now = Date.now();
    if (page.isClosed() || domainProblem(page.url())) return '';
    if (now >= end) return `the page was still loading ${SETTLE_MAX_MS / 1000} s after the action; the next step went on (wait for a text or an element if it needs the result)`;
    let pendingUntil = 0;
    for (const started of s.awaited?.values() ?? []) {
      if (started >= since - 20) pendingUntil = Math.max(pendingUntil, started + SETTLE_STREAM_MS);
    }
    if (pendingUntil > now) {
      await nextNetworkEvent(page, Math.min(end, pendingUntil) - now);
      continue;
    }
    const before = s.activity;
    if (next) {
      // A new control may be drawn a few frames after the response. Probe on the server rather
      // than letting the engine back off for hundreds of milliseconds inside a background tab.
      const until = Math.min(end, now + 500);
      do {
        if (page.isClosed() || domainProblem(page.url())) return '';
        if (await next.isVisible().catch(() => false) && before === s.activity) return '';
        if (before !== s.activity) break;
        await sleep(WAIT_EVERY_MS);
      } while (Date.now() < until);
      if (before !== s.activity) continue;
      // The real step still owns its error and timeout, including a custom checkbox fallback.
      next = undefined;
    }
    const network = (s.awaitedAt ?? 0) >= since - 20;
    const idle = network ? 65 : form ? 18 : 38;
    await domQuiet(page, idle, network ? 100 : 80, Math.min(1500, end - now));
    if (before === s.activity) return '';
  }
}

/**
 * Resolves as soon as the page is visually settled: when nothing changed within `idle` ms, otherwise once the DOM has
 * been quiet for `quiet` ms, and never later than `max` ms. Timed from here, with the page's own clock for its
 * changes: a timer inside a driven page can fire 100 ms late or more (Chrome throttles it), which slowed every action.
 */
export async function domQuiet(page: Page, idle = 25, quiet = 80, max = 1200) {
  const frame = page.mainFrame();
  const start = Date.now();
  try {
    await withDeadline(frame.evaluate(domWatchScript), 2000);
    let checkAt = idle;
    for (;;) {
      // No need to sample the observer before the earliest possible end of this window.
      const remaining = Math.min(checkAt, max) - (Date.now() - start);
      if (remaining > 0) await sleep(remaining);
      const elapsed = Date.now() - start;
      const last = elapsed >= max;
      const s = await withDeadline(frame.evaluate(domAgeScript, last), 2000);
      if (last || (!s.changed && elapsed >= idle) || (s.changed && s.age >= quiet)) {
        if (!last) frame.evaluate(domAgeScript, true).catch(() => {});
        return;
      }
      checkAt = s.changed ? elapsed + Math.max(1, Math.ceil(quiet - s.age)) : idle;
    }
  } catch {
    // The page went to another document or does not answer: nothing left to wait for here.
  }
}

/** Runs an interaction and waits for a navigation only if that interaction actually started one. */
export async function withNavigation<T>(page: Page, fn: () => Promise<T>): Promise<T> {
  let navigated = false;
  const onReq = (r: Request) => {
    if (r.isNavigationRequest() && r.frame() === page.mainFrame()) navigated = true;
  };
  page.on('request', onReq);
  try {
    const out = await fn();
    if (navigated) await page.waitForLoadState('domcontentloaded', { timeout: 20000 }).catch(() => {});
    return out;
  } finally {
    page.off('request', onReq);
  }
}

/** A child frame the agent may read: loaded (a frame still on about:blank may be about to load anything) and on an allowed site. */
function readableFrame(frame: Frame): boolean {
  const url = frame.url();
  if (!config.allowedDomains.length) return true;
  return /^https?:/.test(url) && !domainProblem(url);
}

/** Hides the embedded frames the agent may not read, for the time of a screenshot. */
export async function hideForeignFrames(page: Page): Promise<{ restore: () => Promise<void> }> {
  const undo: (() => Promise<void>)[] = [];
  for (const frame of page.frames().slice(1)) {
    if (frame.isDetached() || readableFrame(frame)) continue;
    try {
      const el = await frame.frameElement();
      const before = await el.evaluate((node) => {
        const e = node as HTMLElement;
        const was = e.style.visibility;
        e.style.setProperty('visibility', 'hidden', 'important');
        return was;
      });
      undo.push(async () => { await el.evaluate((node, was) => { (node as HTMLElement).style.visibility = was; }, before).catch(() => {}); });
    } catch { /* the frame went away */ }
  }
  return { restore: async () => { for (const u of undo) await u(); } };
}

/** Rejects with a TimeoutError-like error when work takes longer than ms (the work itself goes on, its result dropped). */
export function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new DeadlineError(ms)), ms); });
  work.catch(() => {});
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
export class DeadlineError extends Error {
  constructor(readonly ms: number) { super(`no answer within ${ms / 1000} s`); }
}

// A frame whose script context never reached Rocketwright (an embedded page of another site, most often) would
// leave a read waiting forever: past these delays it is told, never waited for.
const FRAME_READ_MS = 4000;
const PAGE_READ_MS = 15000;

// Defaults kept short: the agent raises max or text, or narrows with within, when it needs more.
const SNAP_MAX = 100;
/** After fl_act reached another page: a shorter list, the agent rarely needs more than the top of a new page. */
const SNAP_AFTER_NAV = 40;
const SNAP_TEXT = 400;

export async function snapshot(page: Page, opts: { max?: number; text?: number; diff?: boolean; within?: string; onVerifiedClear?: () => void } = {}): Promise<string> {
  const away = domainProblem(page.url());
  if (away) return `Blocked: nothing was read from this tab. ${away} Close it with fl_close.`;
  // An embedded frame of a site outside the user's list is not read either.
  // Each frame keeps its index in page.frames(): a ref "f2:e1" must lead back to that very frame.
  const frames = page.frames().map((frame, index) => ({ frame, index }))
    .filter(({ frame, index }) => !frame.isDetached() && (index === 0 || readableFrame(frame))).slice(0, 6);
  // Frames are read in parallel: one round trip instead of one per frame.
  const silent: string[] = [];
  const unread = new Set<Frame>();
  const last = lastSeen.get(page);
  // The first snapshot and small pages don't pay for an extra handle.
  const reuse = last?.url === page.url() && last.lines.length >= 40;
  const reads = await Promise.all(frames.map(({ frame, index }) => withDeadline(readFrame(frame, {
    max: index === 0 ? opts.max ?? SNAP_MAX : 40,
    text: index === 0 ? opts.text ?? SNAP_TEXT : 0,
    prefix: index === 0 ? '' : `f${index}:`,
    within: opts.within,
    // A secret Rocketwright put in this page: no field shows its value, even one the site re-rendered.
    hideValues: !!stateOf(page).secretFilled,
  }, reuse && index === 0), index === 0 ? PAGE_READ_MS : FRAME_READ_MS).catch((e) => {
    if (e instanceof DeadlineError) {
      unread.add(frame);
      silent.push(index === 0 ? 'page' : `frame ${index} (${maskUrl(frame.url()).slice(0, 80)})`);
    }
    return null;
  })));
  if (silent.includes('page')) {
    throw new Error(`The page in this tab did not answer within ${PAGE_READ_MS / 1000} s: Rocketwright never got to run its reader in it (the page may be frozen, or its scripts never reached Rocketwright). fl_reopen opens the page again in a fresh tab; if that hangs too, tell the user.`);
  }
  // The page may have moved while it was being read: what a tab or frame now outside the list returned is dropped.
  const moved = domainProblem(page.url());
  if (moved) {
    lastSeen.delete(page);
    return `Blocked: nothing was read from this tab. ${moved} Close it with fl_close.`;
  }
  const head = reads[0];
  const extra: string[] = [];
  reads.forEach((s, i) => {
    const { frame, index } = frames[i]!;
    if (i > 0 && s?.lines.length && readableFrame(frame)) extra.push(`-- frame ${index} (${frame.url().slice(0, 80)})`, ...s.lines);
  });
  const complete = !!head && head.url === page.url() && reads.every((read, i) => read && read.url === frames[i]!.frame.url());
  let clear = false;
  const notes = [...await waitingNotes(page, complete, unread, () => { clear = true; }), ...pageNotes(page)];
  for (const what of silent) notes.push(`Not read: ${what} did not answer within ${FRAME_READ_MS / 1000} s, skipped.`);
  const blocked = domainProblem(page.url());
  if (blocked || !head || head.url !== page.url()) {
    lastSeen.delete(page);
    if (blocked) return `Blocked: nothing was read from this tab. ${blocked} Close it with fl_close.`;
    return [...notes, `URL: ${page.url()} (page not readable yet)`].join('\n');
  }
  if (opts.onVerifiedClear && clear && complete && !page.isClosed()) {
    const current = page.frames().filter((frame) => !frame.isDetached() && (frame === page.mainFrame() || readableFrame(frame))).slice(0, 6);
    if (current.length === frames.length && current.every((frame, i) => frame === frames[i]!.frame && frame.url() === reads[i]?.url)) {
      opts.onVerifiedClear();
    }
  }
  const seen: Seen = {
    url: head.url, title: head.title, max: opts.max ?? SNAP_MAX, text: opts.text ?? SNAP_TEXT, more: head.more, scope: head.scope || '',
    heads: head.heads, lines: [...head.lines, ...extra], body: head.body,
  };
  const before = lastSeen.get(page);
  if (complete) lastSeen.set(page, seen);
  else lastSeen.delete(page);
  const delta = complete && opts.diff && before ? changesSince(before, seen) : null;
  if (delta) return [...notes, ...delta].join('\n');
  const out = [...notes, `URL: ${head.url}`, `Title: ${head.title}`, ...(head.scope ? [head.scope] : []), ...head.heads, '', ...seen.lines];
  if (head.more) out.push(`(list truncated at ${seen.max} elements: raise max, or narrow with within: "some text" or "dialog")`);
  if (head.body) out.push('', 'Text: ' + head.body);
  return out.join('\n');
}

/** What the agent last received about a tab: the next snapshot can be told as a difference from it. */
interface Seen { url: string; title: string; max: number; text: number; more: boolean; scope: string; heads: string[]; lines: string[]; body: string }
const lastSeen = new WeakMap<Page, Seen>();

const refOfLine = (line: string) => /^\[([^\]]+)\]/.exec(line)?.[1];

/**
 * The changes between two snapshots of the same page, or null when a full snapshot is the better answer:
 * another page, other options, a truncated list, or so many changes that a difference saves nothing.
 * Refs are stable on a page (an element keeps its ref for as long as it lives), so unchanged lines can be left out.
 */
function changesSince(before: Seen, now: Seen): string[] | null {
  if (before.url !== now.url || before.max !== now.max || before.text !== now.text || before.scope !== now.scope || before.more || now.more) return null;
  // Embedded frames added, removed or sent to another address: the frame headers carry that, so tell the whole page.
  const frames = (seen: Seen) => seen.lines.filter((l) => !refOfLine(l)).join('\n');
  if (frames(before) !== frames(now)) return null;
  const old = new Map<string, string>();
  for (const line of before.lines) {
    const ref = refOfLine(line);
    if (ref) old.set(ref, line);
  }
  const changes: string[] = [];
  const kept: string[] = [];
  let same = 0;
  for (const line of now.lines) {
    const ref = refOfLine(line);
    if (!ref) continue;
    const was = old.get(ref);
    if (was !== undefined) kept.push(ref);
    if (was === line) same++;
    else changes.push(`${was === undefined ? '+' : '~'} ${line}`);
  }
  // A difference cannot say where things are: when the elements that stayed changed order (a sorted list), tell the whole page.
  const still = new Set(kept);
  if (before.lines.map(refOfLine).filter((r): r is string => !!r && still.has(r)).join(' ') !== kept.join(' ')) return null;
  for (const [ref, line] of old) if (!still.has(ref)) changes.push(`- ${line}`);
  const goneHeads = before.heads.filter((h) => !now.heads.includes(h));
  const headsChanged = before.heads.join('\n') !== now.heads.join('\n');
  const bodyChanged = before.body !== now.body;
  const full = now.lines.length + now.heads.length + (now.body ? 1 : 0);
  const told = changes.length + (headsChanged ? Math.max(1, now.heads.length + goneHeads.length) : 0) + (bodyChanged ? 1 : 0);
  const out = [`URL: ${now.url}`];
  if (before.title !== now.title) out.push(`Title: ${now.title}`);
  if (!told) {
    // Only what a snapshot shows was compared: the listed elements, the headings and the first characters of text.
    out.push(`No change since the last snapshot of this tab in the elements, headings and text it shows (${same} element${same === 1 ? '' : 's'}, same refs).`);
    return out;
  }
  // Past half of the page, the whole page is as short and easier to read.
  if (told * 2 > full) return null;
  out.push(`Changes since the last snapshot of this tab (+ new, ~ changed, - gone). ${same} other element${same === 1 ? '' : 's'} unchanged, same refs.`);
  if (headsChanged) out.push(...now.heads, ...goneHeads.map((h) => `- ${h}`));
  out.push(...changes);
  if (bodyChanged) out.push('', textChange(before.body, now.body));
  return out;
}

/** The words of the page text that are new or gone, each run with a few words around it; the whole text when most of it changed. */
function textChange(before: string, now: string): string {
  if (!now) return 'Text: none left.';
  const a = before ? before.split(' ') : [];
  const b = now.split(' ');
  // Words the two texts share at both ends are set aside first: the comparison below then stays small.
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const am = a.slice(head, a.length - tail);
  const bm = b.slice(head, b.length - tail);
  const fresh: boolean[] = new Array<boolean>(b.length).fill(false);
  const gone: string[] = [];
  if (am.length * bm.length > 250_000) {
    // Too long to compare word by word without stalling every tab: the middle is told whole.
    for (let j = 0; j < bm.length; j++) fresh[head + j] = true;
  } else {
    // Longest common subsequence of words: what is left of `now` is new, what is left of `before` is gone.
    const lcs: number[][] = Array.from({ length: am.length + 1 }, () => new Array<number>(bm.length + 1).fill(0));
    for (let i = am.length - 1; i >= 0; i--) {
      for (let j = bm.length - 1; j >= 0; j--) {
        lcs[i]![j] = am[i] === bm[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < am.length && j < bm.length) {
      if (am[i] === bm[j]) { i++; j++; } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) gone.push(am[i++]!); else fresh[head + j++] = true;
    }
    while (i < am.length) gone.push(am[i++]!);
    while (j < bm.length) fresh[head + j++] = true;
  }
  const count = fresh.filter(Boolean).length;
  if (count * 2 > b.length) return 'Text: ' + now;
  const wentAway = gone.length ? `Text, words gone: ${gone.slice(0, 60).join(' ')}${gone.length > 60 ? '…' : ''}` : '';
  if (!count) return wentAway || 'Text: unchanged words, spacing aside.';
  const parts: string[] = [];
  for (let j = 0; j < b.length; j++) {
    if (!fresh[j]) continue;
    let end = j;
    while (end + 1 < b.length && fresh[end + 1]) end++;
    const from = Math.max(0, j - 3);
    const to = Math.min(b.length, end + 4);
    parts.push(`${from > 0 ? '…' : ''}${b.slice(from, j).join(' ')} [${b.slice(j, end + 1).join(' ')}] ${b.slice(end + 1, to).join(' ')}${to < b.length ? '…' : ''}`.replace(/ +/g, ' ').trim());
    j = end;
  }
  return 'Text, new words in [brackets]: ' + parts.join('  ') + (wentAway ? '\n' + wentAway : '');
}

/** Drops what a tab was last told as: its next snapshot is the whole page. For a snapshot whose text is not returned to the agent. */
export function forgetSnapshot(page: Page) {
  lastSeen.delete(page);
}

function fromRef(page: Page, ref: string): { frame: Frame; key: string } {
  const m = /^f(\d+):(e\d+)$/.exec(ref);
  if (m) {
    const frame = page.frames()[Number(m[1])];
    if (!frame) throw new Error(`Frame for ref ${ref} is gone, take a new snapshot.`);
    if (!readableFrame(frame)) throw new Error(`Blocked: ref ${ref} is in a frame of another site. ${domainProblem(frame.url()) ?? ''}`);
    return { frame, key: m[2]! };
  }
  return { frame: page.mainFrame(), key: ref };
}

export function elementByRef(page: Page, ref: string): Locator {
  const { frame, key } = fromRef(page, ref);
  return frame.locator(`[data-fl="${key}"]`).first();
}

/** With a list of allowed sites, a selector may not step into an embedded frame: use the frame's refs (f1:e3). */
export function mainFrameSelector(selector: string): string {
  if (config.allowedDomains.length && /enter-frame|content-frame/i.test(selector)) {
    throw new Error('Blocked: with ROCKETWRIGHT_ALLOWED_DOMAINS set, a selector cannot enter a frame. Use the refs of that frame from the snapshot.');
  }
  return selector;
}

function liveLocator(page: Page, a: Action): { loc: Locator; frame: Frame } | null {
  const main = page.mainFrame();
  if (a.ref) {
    const { frame, key } = fromRef(page, a.ref);
    return { loc: frame.locator(`[data-fl="${key}"]`), frame };
  }
  if (a.selector) return { loc: page.locator(mainFrameSelector(a.selector)), frame: main };
  if (a.role) return { loc: page.getByRole(a.role as Parameters<Page['getByRole']>[0], { name: a.name, exact: !!a.exact }), frame: main };
  if (a.text) return { loc: page.getByText(a.text, { exact: !!a.exact }), frame: main };
  if (a.label) return { loc: page.getByLabel(a.label), frame: main };
  if (a.placeholder) return { loc: page.getByPlaceholder(a.placeholder), frame: main };
  return null;
}

const quote = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const unstableId = (id: string) => /\d{3,}|[a-f0-9]{8,}|:/.test(id);

/** Finds a recorded element again, trying the most stable clues first. */
export async function resolveTarget(page: Page, d: TargetDescriptor, timeout = 7000): Promise<Locator | null> {
  const frame = (d.frameUrl && page.frames().find((f) => f.url().split('?')[0] === d.frameUrl)) || page.mainFrame();
  // A flow recorded without the list may target a frame of a site the list now excludes.
  if (frame !== page.mainFrame() && !readableFrame(frame)) throw new Error(`Blocked: this step targets a frame of another site. ${domainProblem(frame.url()) ?? ''}`);
  const c: Locator[] = [];
  if (d.testid) c.push(frame.locator(`[data-testid="${quote(d.testid)}"],[data-test="${quote(d.testid)}"],[data-qa="${quote(d.testid)}"]`));
  if (d.id && !unstableId(d.id)) c.push(frame.locator(`[id="${quote(d.id)}"]`));
  if (d.nameAttr) c.push(frame.locator(`${d.tag}[name="${quote(d.nameAttr)}"]`));
  if (d.role && d.name) c.push(frame.getByRole(d.role as Parameters<Page['getByRole']>[0], { name: d.name, exact: true }));
  if (d.placeholder) c.push(frame.getByPlaceholder(d.placeholder, { exact: true }));
  if (d.href && d.tag === 'a') c.push(frame.locator(`a[href="${quote(d.href)}"]`));
  if (d.text && d.text.length < 60) c.push(frame.locator(d.tag).filter({ hasText: d.text }));
  if (d.css) c.push(frame.locator(d.css));
  const end = Date.now() + timeout;
  for (;;) {
    let fallback: Locator | null = null;
    for (const cand of c) {
      const n = await cand.count().catch(() => 0);
      if (n === 1) return cand;
      if (n > 1) {
        const v = cand.filter({ visible: true });
        if ((await v.count().catch(() => 0)) === 1) return v;
        fallback ??= v.first();
      }
    }
    if (Date.now() > end) return fallback;
    await sleep(60);
  }
}

/** Substitutes {{var}} placeholders. Without a vars object (live mode) values pass through untouched. */
export function fillVars(v: string | undefined, vars?: Record<string, string>): string | undefined {
  if (typeof v !== 'string' || !vars) return v;
  return v.replace(/\{\{(\w+)\}\}/g, (_, k: string) => {
    if (!(k in vars)) throw new Error(`Missing variable: ${k}`);
    return vars[k]!;
  });
}

const TIMEOUT = 8000;

/** A file from a site the agent may not work on, by the address it came from. A file the page builds (blob:, data:) is its own. */
function downloadProblem(url: string): string | null {
  const source = url.replace(/^blob:/, '');
  return source.startsWith('data:') ? null : domainProblem(source);
}

/**
 * Clicks and saves the file the click downloads, once it is whole, in dir (default ~/Downloads/Rocketwright) under
 * filename (default its own name), never over another file. In a user browser the browser saves it first in its own
 * download folder, from whatever frame the button is in: Rocketwright waits for it there, then moves it, so there is
 * one file in the end.
 */
async function downloadBy(page: Page, loc: Locator, dir?: string, filename?: string): Promise<SavedFile> {
  const s = stateOf(page);
  // Everything that can be refused is, before the click: nothing is downloaded for nothing.
  checkFilename(filename);
  const folder = await downloadFolder(dir);
  if (s.viaExtension) {
    const before = new Set((await browserDownloads(s.browser, undefined, 50)).map((d) => d.id));
    const since = Date.now() - 2000;
    await loc.click({ timeout: TIMEOUT });
    // The file comes one of two ways: taken from the page by the extension (the browser never asks where to save
    // it), or, for a file a script makes or one from a frame of another site, through the browser's downloads.
    let settled = false;
    const fromBrowser = waitForBrowserDownload(s.browser, since, before, fromThisTab(page), async (found) => {
      (s.takenDownloads ??= new Set()).add(found.id);
      const away = downloadProblem(found.url);
      if (!away) return;
      await removeBrowserDownload(s.browser, found.id);
      throw new Error(`Blocked: the file comes from another site, it was not saved. ${away}`);
    }, () => settled).then((d) => placeFile(d.path, { dir: folder, filename, mime: d.mime || undefined }));
    const fromPage = waitForTakenFile(s.targetId, since, () => settled).then(async (f) => {
      settled = true;
      const away = downloadProblem(f.url);
      if (away) {
        await unlink(f.saved!.path).catch(() => {});
        throw new Error(`Blocked: the file comes from another site, it was not saved. ${away}`);
      }
      return placeFile(f.saved!.path, { dir: folder, filename, mime: f.saved!.mime || undefined });
    }, (e) => { if ((e as Error).message !== CANCELLED && (e as Error).message !== NO_FILE) settled = true; throw e; });
    try {
      return await Promise.any([fromBrowser, fromPage]);
    } catch (e) {
      // Both failed: what went wrong with the file, not that the other way had none.
      const told = ((e as AggregateError).errors as Error[]).filter((x) => x.message !== CANCELLED && x.message !== NO_FILE);
      throw told.find((x) => x.message.startsWith('Blocked')) ?? told[0] ?? (e as AggregateError).errors[0];
    } finally {
      settled = true;
    }
  }
  s.downloadWanted = true;
  try {
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), loc.click({ timeout: TIMEOUT })]);
    const away = downloadProblem(dl.url());
    if (away) {
      await dl.cancel().catch(() => {});
      throw new Error(`Blocked: the file comes from another site, it was not saved. ${away}`);
    }
    const failed = await dl.failure();
    if (failed) throw new Error(`the download failed in the browser (${failed}).`);
    const name = (filename ?? '').trim();
    const path = freePath(folder, name || dl.suggestedFilename());
    await dl.saveAs(path);
    const { size } = await stat(path);
    return { path, size, mime: mimeOf(path) };
  } finally {
    s.downloadWanted = false;
  }
}

/** Words that name a download link or button, in the languages of the sites agents fetch invoices from. */
const DOWNLOAD_WORDS = /t[ée]l[ée]charg|download|pdf|facture|invoice|re[çc]u|receipt|rechnung|factura|fattura/i;

/** The element of a row that downloads its file: the one named like a download, else the row's only link or button. */
async function downloadButtonIn(row: Locator): Promise<Locator | string> {
  const all = row.locator('a[href], button, [role="button"]');
  const names = await all.evaluateAll((els) => els.map((el) =>
    [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('href'), el.getAttribute('download')].join(' ')));
  if (!names.length) return 'no link or button in it';
  const named = names.findIndex((words) => DOWNLOAD_WORDS.test(words));
  if (named >= 0) return all.nth(named);
  if (names.length === 1) return all.first();
  return `${names.length} links or buttons and none named like a download: give selector, the one to click inside each row`;
}

/**
 * Every row of a list (a table of invoices) whose text matches: the download link of each clicked, one after another,
 * each file saved in dir under the name the site gives. A row that fails is told and the next one is tried.
 */
async function downloadAllRows(page: Page, a: Action): Promise<string[]> {
  if (!a.rows) throw new Error('downloadAll needs rows: a CSS selector of the list\'s rows, e.g. "table tbody tr".');
  let filter: RegExp | null = null;
  if (a.match) {
    try { filter = new RegExp(a.match, 'i'); } catch (e) { throw new Error(`match is not a valid regular expression: ${(e as Error).message}`); }
  }
  const max = Math.min(Math.max(Math.floor(a.max ?? 100), 1), 500);
  await downloadFolder(a.dir);
  const rows = page.locator(a.rows);
  const total = await rows.count();
  if (!total) throw new Error(`no row matches rows "${a.rows}".`);
  const short = (t: string) => (t.length > 80 ? `${t.slice(0, 77)}...` : t);
  const saved: string[] = [];
  const failed: string[] = [];
  let matched = 0;
  let stopped = false;
  for (let i = 0; i < total; i++) {
    const row = rows.nth(i);
    const text = (await row.innerText({ timeout: 3000 }).catch(() => '')).replace(/\s+/g, ' ').trim();
    if (filter && !filter.test(text)) continue;
    if (saved.length + failed.length >= max) { stopped = true; break; }
    matched++;
    const target = a.selector ? row.locator(a.selector).first() : await downloadButtonIn(row);
    if (typeof target === 'string') { failed.push(`row ${i + 1} (${short(text)}): ${target}`); continue; }
    try {
      saved.push(`${savedWords(await downloadBy(page, target, a.dir))}  <- row ${i + 1}: ${short(text)}`);
    } catch (e) {
      failed.push(`row ${i + 1} (${short(text)}): ${(e as Error).message.split('\n')[0]}`);
    }
  }
  const head = `downloadAll: ${saved.length} file(s) from ${matched} row(s) matching${filter ? ` /${a.match}/i` : ''}, of ${total} row(s)${stopped ? `; stopped at max ${max}` : ''}`;
  return [head, ...saved.map((l) => `  ${l}`), ...failed.map((l) => `  FAILED ${l}`)];
}

/** What waitForTakenFile throws when the page sent no file: the browser's downloads may have it. */
const NO_FILE = 'no file taken from the page';

/**
 * The file a click made a driven tab download, taken from the page by the extension (see the extension's takeFile),
 * once the relay has written it whole.
 */
async function waitForTakenFile(targetId: string | undefined, since: number, cancelled: () => boolean): Promise<TakenFile> {
  const relay = getRelayClient();
  if (!relay || !targetId) throw new Error(NO_FILE);
  const t0 = Date.now();
  for (;;) {
    if (cancelled()) throw new Error(CANCELLED);
    const file = relay.takenFiles(targetId, since).find((f) => !f.told);
    if (file && (file.saved || file.error)) {
      file.told = true;
      if (file.error) throw new Error(`the download failed while it was read from the page (${file.error}).`);
      return file;
    }
    if (!file && Date.now() - t0 > 30_000) throw new Error(NO_FILE);
    if (file && Date.now() - t0 > 30 * 60_000) throw new Error('the download was still running after 30 minutes.');
    await sleep(100);
  }
}

const originOf = (url: string) => { try { const o = new URL(url).origin; return o === 'null' ? '' : o; } catch { return ''; } };

/**
 * Whether a download of the user's browser comes from this tab: from the site of its page or of one of its frames
 * (the address that sent it, else the file's own). A download of another tab, or one the user started elsewhere, is
 * not this tab's, even when it starts at the same moment.
 */
function fromThisTab(page: Page): (d: BrowserDownload) => boolean {
  return (d) => {
    const from = originOf(d.referrer) || originOf(d.url.replace(/^blob:/, ''));
    return !from || page.frames().some((f) => originOf(f.url()) === from);
  };
}

/** The files a user browser downloaded since an fl_act began that no download step took: said, never moved. */
async function unaskedInBrowser(page: Page, known: Set<number> | null, since: number): Promise<string[]> {
  const s = stateOf(page);
  if (!known || !s.viaExtension) return [];
  // Files taken from the page with no download step: in Rocketwright's downloads folder, said where.
  const taken: string[] = [];
  const relay = getRelayClient();
  if (relay && s.targetId) {
    const untold = () => relay.takenFiles(s.targetId!, since).filter((f) => !f.told);
    for (let i = 0; i < 50 && untold().some((f) => !f.saved && !f.error); i++) await sleep(100);
    for (const f of untold()) {
      f.told = true;
      const away = downloadProblem(f.url);
      if (away && f.saved) { await unlink(f.saved.path).catch(() => {}); taken.push(`the page downloaded a file from another site: deleted, not read. ${away}`); continue; }
      if (f.saved) taken.push(`downloaded by the page (no download step): ${savedWords(f.saved)}`);
      else if (f.error) taken.push(`a download started by the page failed (${f.error}).`);
      else taken.push(`a download started by the page is still running: it is saved in ${config.downloadsDir} when done.`);
    }
  }
  const mine = fromThisTab(page);
  const fresh = (d: BrowserDownload) => !known.has(d.id) && !s.takenDownloads?.has(d.id) && mine(d);
  let found = (await browserDownloads(s.browser, since, 20).catch(() => [])).filter(fresh);
  // A file the last click started: a moment to finish, so the answer says where it is.
  for (let i = 0; i < 20 && found.some((d) => d.state === 'in_progress'); i++) {
    await sleep(250);
    found = (await browserDownloads(s.browser, since, 20).catch(() => [])).filter(fresh);
  }
  return [...taken, ...found.reverse().map((d) => {
    const away = downloadProblem(d.url);
    if (away) return `the page downloaded a file from another site: it is in the browser's downloads, not read. ${away}`;
    if (d.state === 'complete') return `downloaded by the page (no download step), saved by the browser: ${savedWords({ path: d.path, size: d.size || d.bytes, mime: d.mime || mimeOf(d.path) })}`;
    if (d.state === 'interrupted') return `a download started by the page failed in the browser (${d.error || 'interrupted'}).`;
    return `a download started by the page is still running in the browser: ${d.path || d.url} (fl_downloads tells when it is done).`;
  })];
}

/** Whether code parses (never runs it): new Function only compiles its body. */
/**
 * Why an element the engine waited on in vain cannot be clicked or typed into: hidden, cut off by a container
 * (a result area still 2 px high), covered by another element, or disabled. Empty when nothing is found.
 */
/** Short actionability deadline for local clicks and checkbox operations. */
const FIRST_TRY_MS = 2500;

/** A radio, checkbox or switch, native or by role, and whether it is on: what a click is expected to change. */
async function toggleState(loc: Locator): Promise<{ on: boolean; label: boolean } | null> {
  return loc.evaluate((el) => {
    const input = el instanceof HTMLInputElement && (el.type === 'radio' || el.type === 'checkbox') ? el : null;
    const role = el.getAttribute('role') || '';
    if (!input && !/^(radio|checkbox|switch|menuitemradio|menuitemcheckbox|option|tab)$/.test(role)) return null;
    const on = input ? input.checked : el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-selected') === 'true';
    // Its label, when one shows: clicking it is what a person does when the box itself is drawn over.
    document.querySelectorAll('[data-fl-label]').forEach((x) => x.removeAttribute('data-fl-label'));
    const shown = [...(input?.labels ?? [])].find((l) => { const r = l.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
    if (shown) shown.setAttribute('data-fl-label', '1');
    return { on, label: !!shown };
  }, undefined, { timeout: 1000 }).catch(() => null);
}

/**
 * The extension relays each browser round trip. Give a click its full deadline up front:
 * retrying after a timeout could dispatch a second click. A styled checkbox can use its
 * label when the control itself is covered.
 * Returns a note when a fallback did the click.
 */
async function clickOrToggle(loc: Locator, kind: 'click' | 'check' | 'uncheck'): Promise<string | undefined> {
  try {
    if (kind === 'click') await loc.click({ timeout: stateOf(loc.page()).viaExtension ? TIMEOUT : FIRST_TRY_MS });
    else if (kind === 'check') await loc.check({ timeout: FIRST_TRY_MS });
    else await loc.uncheck({ timeout: FIRST_TRY_MS });
    return undefined;
  } catch (e) {
    if (!/Timeout \d+ms exceeded/.test((e as Error).message)) throw e;
  }
  const why = await whyNotUsable(loc);
  if (!why) throw new Error(`The ${kind} timed out without a confirmed outcome. Inspect the page before taking another action.`);
  const unusable = (more = '') => new Error(`the element cannot be used: ${why}. The ${kind} could not be confirmed${more}; inspect the page before taking another action.`);
  if (/disabled|pointer-events/.test(why)) throw unusable();
  const before = await toggleState(loc);
  if (!before) throw unusable();
  const wanted = kind === 'check' ? true : kind === 'uncheck' ? false : null;
  if (wanted !== null && before.on === wanted) return undefined;
  const changed = async () => {
    const now = await toggleState(loc);
    return !!now && (wanted !== null ? now.on === wanted : now.on !== before.on);
  };
  if (before.label) {
    const label = loc.locator('xpath=ancestor::html[1]').locator('[data-fl-label]').first();
    if (await label.click({ timeout: 1000 }).then(() => true, () => false) && await changed()) return `${kind} done through its label, because ${why}.`;
  }
  await loc.evaluate((el) => (el as HTMLElement).click(), undefined, { timeout: 1000 }).catch(() => {});
  if (await changed()) return `${kind} done through the page's own click(), because ${why}.`;
  throw unusable(', even through its label and the page\'s own click()');
}

async function whyNotUsable(loc: Locator): Promise<string> {
  return loc.evaluate((el) => {
    // Diagnostics can be logged. The blocking element's text and classes are page data.
    const describe = (node: Element) => `<${node.tagName.toLowerCase()}>`;
    const style = getComputedStyle(el);
    const box = el.getBoundingClientRect();
    if (style.display === 'none' || style.visibility === 'hidden' || box.width === 0 || box.height === 0) return 'it is hidden, not shown on the page';
    // The part of the element its scrolling or clipping containers let through.
    let left = box.left, top = box.top, right = box.right, bottom = box.bottom;
    for (let n = el.parentElement; n; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.overflowX === 'visible' && s.overflowY === 'visible') continue;
      const b = n.getBoundingClientRect();
      left = Math.max(left, b.left); top = Math.max(top, b.top); right = Math.min(right, b.right); bottom = Math.min(bottom, b.bottom);
      if (right - left < box.width / 2 || bottom - top < box.height / 2) {
        return `it is cut off by its container ${describe(n)} (${Math.round(b.width)} x ${Math.round(b.height)} px), so it does not show: often the area is still loading`;
      }
    }
    if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') return 'it is disabled';
    if (style.pointerEvents === 'none') return 'it does not take clicks (pointer-events: none)';
    const x = (left + right) / 2, y = (top + bottom) / 2;
    if (x >= 0 && y >= 0 && x <= innerWidth && y <= innerHeight) {
      const over = document.elementFromPoint(x, y);
      if (over && over !== el && !el.contains(over)) return `another element covers it: ${describe(over)}`;
    }
    return '';
  }, undefined, { timeout: 2000 }).catch(() => '');
}

/** An embedded frame of a tab, by "f1" (as refs name it) or by part of its address: exactly one. */
export function frameOf(page: Page, wanted: string): Frame {
  const w = wanted.trim();
  const frames = page.frames();
  const byIndex = /^f(\d+)$/.exec(w);
  const found = byIndex ? [frames[Number(byIndex[1])]].filter((f): f is Frame => !!f) : frames.filter((f) => f !== page.mainFrame() && f.url().includes(w));
  const list = frames.map((f, i) => `f${i} ${(f.url() || 'about:blank').split('?')[0]}`).join(', ');
  if (found.length !== 1) throw new Error(found.length ? `Several frames match "${w}": give its number. Frames: ${list}.` : `No frame "${w}" (gone? take a new snapshot). Frames: ${list}.`);
  if (!readableFrame(found[0]!)) throw new Error(`Blocked: frame ${w} is a site the agent may not work on. ${domainProblem(found[0]!.url()) ?? ''}`);
  return found[0]!;
}

/** Performs an element action. Returns optional artefacts (download path). */
export async function performOn(page: Page, loc: Locator, a: Step, vars?: Record<string, string>, dest?: Locator | null): Promise<{ download?: SavedFile; note?: string }> {
  const value = fillVars(a.value, vars) ?? '';
  if (a.do === 'download') return { download: await downloadBy(page, loc, fillVars(a.dir, vars), fillVars(a.filename, vars)) };
  if (a.do === 'upload') {
    const files = (a.files || []).map((f) => fillVars(f, vars)!);
    if (!files.length) throw new Error('upload needs files: absolute paths on this machine.');
    const absent = files.find((f) => !existsSync(f));
    if (absent) throw new Error(`File not found: ${absent}`);
    // Never Rocketwright's own files (saved sessions, its token, the dedicated browser's profile): they would hand a
    // site the user's sign-ins.
    const own = [config.home, config.profileDir].map((d) => { try { return realpathSync(d); } catch { return d; } });
    const inside = files.find((f) => { const r = realpathSync(f); return own.some((d) => r === d || r.startsWith(d + sep)); });
    if (inside) throw new Error(`Refused: ${inside} is one of Rocketwright's own files (sessions, token, browser profile), never uploaded.`);
    const isFileInput = await loc.evaluate((el) => el instanceof HTMLInputElement && el.type === 'file', undefined, { timeout: TIMEOUT });
    // A button or drop zone with its file field hidden next to it (Gradio, most upload widgets): the files go
    // straight into that field, in the same frame, and no file chooser opens. The chooser is not even seen from an
    // embedded frame of another site in a user browser, so this is the only way there.
    const nearInput = isFileInput ? false : await loc.evaluate((el) => {
      document.querySelectorAll('[data-fl-upload]').forEach((x) => x.removeAttribute('data-fl-upload'));
      for (let n: Element | null = el; n && n !== document.documentElement; n = n.parentElement) {
        const inputs = n.querySelectorAll('input[type=file]');
        if (inputs.length === 1) { inputs[0]!.setAttribute('data-fl-upload', '1'); return true; }
        if (inputs.length > 1) return false;
      }
      return false;
    }, undefined, { timeout: TIMEOUT }).catch(() => false);
    if (isFileInput) {
      await loc.setInputFiles(files, { timeout: TIMEOUT });
    } else if (nearInput) {
      await loc.locator('xpath=ancestor::html[1]').locator('input[data-fl-upload]').setInputFiles(files, { timeout: TIMEOUT });
    } else {
      // A button or drop zone that opens the native file chooser: answer the chooser instead.
      const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: TIMEOUT }), loc.click({ timeout: TIMEOUT })]);
      await chooser.setFiles(files);
    }
    return {};
  }
  if (a.readyText && (redact(a.readyText) !== a.readyText || a.readyText.includes('{{'))) {
    throw new Error('readyText must be a public, fixed message without secrets or variables. No click sent.');
  }
  const ready = a.do === 'click' && a.readyText ? page.getByText(a.readyText, { exact: true }) : undefined;
  if (ready && await ready.count()) {
    throw new Error('readyText already present. No click sent. Choose a result unique to this action.');
  }
  let note: string | undefined;
  await withNavigation(page, async () => {
    switch (a.do) {
      case 'click': note = await clickOrToggle(loc, 'click'); return;
      case 'dblclick': return loc.dblclick({ timeout: TIMEOUT });
      case 'hover': return loc.hover({ timeout: TIMEOUT });
      case 'drag':
        if (!dest) throw new Error('drag needs where to drop: toRef, toSelector or toText.');
        return loc.dragTo(dest, { timeout: TIMEOUT });
      case 'fill': return loc.fill(value, { timeout: TIMEOUT });
      case 'type': return loc.pressSequentially(value, { delay: 25, timeout: TIMEOUT });
      case 'select': return loc.selectOption(value, { timeout: TIMEOUT });
      case 'check': note = await clickOrToggle(loc, 'check'); return;
      case 'uncheck': note = await clickOrToggle(loc, 'uncheck'); return;
      case 'press': return loc.press(a.key || 'Enter', { timeout: TIMEOUT });
      default: throw new Error(`Unknown element action: ${a.do}`);
    }
  });
  if (ready) {
    await waitForState(page, ready, 'visible', SETTLE_MAX_MS);
    assertAllowed(page.url());
  }
  return note ? { note } : {};
}

export const PAGE_ACTIONS = new Set<ActionKind>(['goto', 'back', 'wait', 'scroll', 'eval', 'request', 'mouse', 'dialog', 'resize']);

/** Wheel input returns before the compositor scrolls. Listen before sending it, including for nested scrollers.
 * At a scroll boundary there is no event: keep a bounded fallback, timed outside the background tab. */
async function scrollBy(page: Page, y: number) {
  const watch = await page.evaluateHandle(() => {
    const controller = new AbortController();
    const done = new Promise<void>((resolve) => {
      document.addEventListener('scrollend', () => resolve(), { capture: true, once: true, signal: controller.signal });
      controller.signal.addEventListener('abort', () => resolve(), { once: true });
    });
    return { controller, done };
  });
  try {
    await page.mouse.wheel(0, y);
    await withDeadline(watch.evaluate((w) => w.done), 120).catch(() => {});
  } finally {
    await watch.evaluate((w) => w.controller.abort()).catch(() => {});
    await watch.dispose().catch(() => {});
  }
}

/** Performs an action that needs no element. Returns a value for eval/request. */
export async function performPage(page: Page, a: Step, vars?: Record<string, string>): Promise<unknown> {
  switch (a.do) {
    case 'goto': await gotoFast(page, fillVars(a.url, vars)!); return undefined;
    case 'back': await page.goBack({ waitUntil: 'domcontentloaded' }); return undefined;
    case 'press': await withNavigation(page, () => page.keyboard.press(a.key || 'Enter')); return undefined;
    case 'scroll': await scrollBy(page, a.y ?? 800); return undefined;
    case 'mouse': {
      if (typeof a.x !== 'number' || typeof a.y !== 'number') throw new Error('mouse needs x and y (CSS pixels of the viewport, as in fl_screenshot).');
      await withNavigation(page, () => page.mouse.click(a.x!, a.y!, { clickCount: a.count ?? 1 }));
      return undefined;
    }
    case 'dialog': {
      const policy = { accept: a.accept !== false, value: fillVars(a.value, vars) };
      if (!stateOf(page).viaExtension) {
        stateOf(page).nextDialog = policy;
        return undefined;
      }
      // Chrome auto-dismisses dialogs of background tabs driven by chrome.debugger before CDP can answer,
      // so in extension mode the next dialog is answered inside the page instead.
      await page.mainFrame().evaluate(dialogOverrideScript, policy);
      stateOf(page).dialogs.push(`next dialog will be ${policy.accept ? 'accepted' : 'dismissed'} in the page (extension mode)`);
      return undefined;
    }
    case 'resize': {
      if (!a.width || !a.height) throw new Error('resize needs width and height.');
      await page.setViewportSize({ width: a.width, height: a.height });
      return undefined;
    }
    case 'wait': {
      const timeout = a.ms || 15000;
      const state = a.state || 'visible';
      // A condition in JavaScript (an element drawn, a total shown): goes on the moment it holds, and answers its value.
      if (a.js) {
        assertNoSecret(page, 'Running JavaScript');
        stateOf(page).agentJs = true;
        return waitForJs(page, fillVars(a.js, vars)!, timeout, a.frame);
      }
      // An element (ref, selector, role, label, placeholder) or a text, until it shows up or goes away.
      const ref = (a as Action).ref;
      const live = ref || a.selector || a.role || a.label || a.placeholder ? liveLocator(page, { ...a, ref, text: undefined } as Action) : null;
      if (live) await waitForState(page, live.loc.first(), state, timeout);
      else if (a.text) await waitForState(page, page.getByText(fillVars(a.text, vars)!).first(), state, timeout);
      else if (a.url) await page.waitForURL(new RegExp(fillVars(a.url, vars)!), { timeout });
      else if (a.network) {
        // Half a second with no request waiting, counted from now: a click just before has had time to start its own.
        const end = Date.now() + timeout;
        const start = Date.now();
        for (;;) {
          const s = stateOf(page);
          const now = Date.now();
          const quietAt = Math.max(start, s.netAt ?? 0) + 500;
          if (!s.inflight && now >= quietAt) break;
          if (page.isClosed() || now >= end) throw new Error(`the page still had ${s.inflight || 0} request(s) waiting after ${timeout} ms`);
          await nextNetworkEvent(page, (s.inflight ? end : Math.min(end, quietAt)) - now);
        }
      }
      else await sleep(a.ms || 1000);
      return undefined;
    }
    case 'eval': {
      assertNoSecret(page, 'Running JavaScript');
      stateOf(page).agentJs = true;
      const body = fillVars(a.js, vars) || 'return null';
      // In the frame asked for (an embedded site the main page cannot read), else the page.
      const frame = a.frame ? frameOf(page, a.frame) : page.mainFrame();
      // Code that reads as one expression ("document.title", with or without its ";") answers its value; any other
      // code runs as a function body. Decided by compiling here, never by running it twice.
      return frame.evaluate(asCall(body));
    }
    case 'request': {
      assertNoSecret(page, 'A request from the page');
      stateOf(page).agentJs = true;
      const target = fillVars(a.url, vars)!;
      let absolute = target;
      try { absolute = new URL(target, page.url()).href; } catch { /* refused below when a list is set */ }
      assertAllowed(absolute);
      const r = await page.evaluate(fetchScript, {
        method: (a.method || 'GET').toUpperCase(),
        // With a list, the checked address is the one sent: a <base> tag in the page cannot point a relative URL elsewhere.
        url: config.allowedDomains.length ? absolute : target,
        body: fillVars(a.body, vars),
        headers: a.headers,
        max: 20000,
        // With a list of allowed sites a redirect is not followed: it could carry the request to another site.
        manualRedirect: config.allowedDomains.length > 0,
      });
      if (r.redirectedTo !== undefined && config.allowedDomains.length) {
        throw new Error('Blocked: the site answered with a redirect, which is not followed while ROCKETWRIGHT_ALLOWED_DOMAINS is set. Request the final address directly.');
      }
      if (r.status >= 400) throw new Error(`HTTP ${r.status}`);
      return r.contentType.includes('json') ? safeJson(r.body) : r.body;
    }
    default: throw new Error(`Unknown page action: ${a.do}`);
  }
}

/**
 * Waits until an element is visible, hidden, attached or detached, looked at every 10 ms from here: the engine's own
 * waitFor takes about 300 ms to notice an element in a tab driven through the extension. Fails with the engine's words
 * ("Timeout N ms exceeded"), which fl_act explains.
 */
async function waitForState(page: Page, loc: Locator, state: 'visible' | 'hidden' | 'attached' | 'detached', timeout: number): Promise<void> {
  const end = Date.now() + timeout;
  for (;;) {
    assertAllowed(page.url());
    try {
      const check = state === 'visible' || state === 'hidden' ? loc.isVisible() : loc.count().then((n) => n > 0);
      const present = await withDeadline(check, Math.max(1, end - Date.now()));
      if (present === (state === 'visible' || state === 'attached')) return;
    } catch (e) {
      if (page.isClosed()) throw e;
      // Between two documents: look again.
    }
    if (Date.now() >= end) throw new Error(`Timeout ${timeout}ms exceeded while waiting for the element to be ${state}.`);
    await sleep(Math.min(WAIT_EVERY_MS, end - Date.now()));
  }
}


/** Between two checks of a wait. Checked from here and not by a timer in the page: Chrome slows the timers and
 * the animation frames of a tab the user is not looking at down to one per second, which would delay the next step. */
const WAIT_EVERY_MS = 10;

/**
 * Waits until a JavaScript condition holds in the page (or a frame), checked about every 10 ms: the next step starts
 * within a few milliseconds of the moment it holds. An error while checking (the element read is not drawn yet, the
 * page is between two documents) counts as not yet. Answers the condition's value (true for an element).
 */
async function waitForJs(page: Page, body: string, timeout: number, frameName?: string): Promise<unknown> {
  const code = `(async () => { const v = await ${asCall(body)}; return v && typeof v === 'object' && 'nodeType' in v ? true : v; })()`;
  const end = Date.now() + timeout;
  let last = '';
  for (;;) {
    assertAllowed(page.url());
    assertNoSecret(page, 'Running JavaScript');
    try {
      const frame = frameName ? frameOf(page, frameName) : page.mainFrame();
      const v = await withDeadline(frame.evaluate(code), Math.max(1, end - Date.now()));
      if (v) return v;
      last = '';
    } catch (e) {
      if (page.isClosed()) throw e;
      last = (e as Error).message.split('\n')[0]!;
    }
    if (Date.now() >= end) throw new Error(`the condition was still false after ${timeout} ms${last ? ` (last error: ${last})` : ''}`);
    await sleep(Math.min(WAIT_EVERY_MS, end - Date.now()));
  }
}

function safeJson(s: string): unknown {
  try { return JSON.parse(s); } catch { return s; }
}

const refFingerprints = new WeakMap<Page, Map<string, TargetDescriptor>>();
function seenRefs(page: Page): Map<string, TargetDescriptor> {
  let m = refFingerprints.get(page);
  if (!m) refFingerprints.set(page, (m = new Map()));
  return m;
}

/** The open modal dialog, the one on top. */
const DIALOGS = 'dialog[open], [role=dialog], [role=alertdialog], [aria-modal=true]';

/**
 * Among the elements a target matches, the one closest to a text: each climbs its ancestors until one shows the
 * text, the fewest steps wins ("Delete" in the row that says "my-token", not in the row below). "dialog": the
 * match inside the dialog opened last.
 */
async function closestTo(matches: Locator, within: string): Promise<Locator> {
  // Only what the user can see: a hidden dialog's button is never the closest one.
  const all = matches.filter({ visible: true });
  const wanted = within.trim().toLowerCase();
  // Read a single version of the list and only compute shared ancestors' text once.
  const distances = await all.evaluateAll((elements, { wanted, dialogs }) => {
    if (wanted === 'dialog') {
      const open = [...document.querySelectorAll(dialogs)].filter((d) => (d as HTMLElement).offsetParent !== null || getComputedStyle(d).position === 'fixed');
      const modal = (d: Element) => d.getAttribute('aria-modal') === 'true' || (() => { try { return d.matches(':modal'); } catch { return false; } })();
      const top = open.filter(modal).at(-1) || open.at(-1);
      return elements.map((el) => top && top.contains(el) ? 0 : -1);
    }
    const seen = new Map<Element, boolean>();
    return elements.map((el) => {
      let steps = 0;
      for (let node: Element | null = el; node; node = node.parentElement, steps++) {
        if (!seen.has(node)) seen.set(node, ((node as HTMLElement).innerText || '').toLowerCase().includes(wanted));
        if (seen.get(node)) return steps;
      }
      return -1;
    });
  }, { wanted, dialogs: DIALOGS });
  if (!distances.length) throw new Error('No element matches that target.');
  const found = distances.filter((d) => d >= 0);
  if (!found.length) throw new Error(wanted === 'dialog' ? 'No match inside an open dialog.' : `No match near the text "${within}".`);
  const best = found.reduce((a, b) => Math.min(a, b));
  const ties = distances.flatMap((d, i) => (d === best ? [i] : []));
  if (ties.length > 1 && wanted !== 'dialog') throw new Error(`${ties.length} matches are as close to "${within}": give a longer text, or a ref from the snapshot.`);
  return all.nth(ties[0]!);
}

/** A wait for nothing but time. */
const isFixedPause = (a: Action) => !a.js && !a.ref && !a.selector && !a.role && !a.label && !a.placeholder && !a.text && !a.url && !a.network;

const needsElement = (a: Action) =>
  !PAGE_ACTIONS.has(a.do) && !(a.do === 'press' && !a.ref && !a.selector && !a.role && !a.text && !a.label && !a.placeholder);

/** Plan a run of ordinary fields with one read, without sending values or caching element handles.
 * Only adjacent fields of the same live form qualify for a shorter idle window. the engine still
 * resolves each target and dispatches real events, including when a framework replaces the input. */
async function formRun(page: Page, actions: Action[], start: number): Promise<number> {
  const selectors: string[] = [];
  for (let i = start; i < actions.length && selectors.length < 100; i++) {
    const a = actions[i]!;
    if (!['fill', 'select', 'check', 'uncheck'].includes(a.do) || a.within || a.frame || a.ref || !a.selector ||
        a.selector.includes('>>') || a.settle === true) break;
    selectors.push(a.selector);
  }
  if (selectors.length < 2) return start;
  const length = await page.evaluate((selectors) => {
    let form: HTMLFormElement | null = null;
    for (let i = 0; i < selectors.length; i++) {
      const found = document.querySelectorAll(selectors[i]!);
      const el = found[0];
      if (found.length !== 1 || !(el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement)
          || !el.form || (form && form !== el.form) || el.disabled || !el.getClientRects().length
          || el.hasAttribute('onchange') || el.hasAttribute('oninput') || el.hasAttribute('onclick')) return i;
      form = el.form;
    }
    return selectors.length;
  }, selectors).catch(() => 0);
  return start + length - 1;
}

export type ActionFailure = { failure: string };

/** A failed step may already have taken effect. Report it separately from page content and never replay it. */
export async function act(page: Page, actions: Action[], opts: { snapshot?: boolean; max?: number; text?: number; diff?: boolean; within?: string } = {}): Promise<string | ActionFailure> {
  const notes: string[] = [];
  let failure: string | undefined;
  const startUrl = page.url();
  // Its id while it is driven: a tab cut off midway has none any more, and the answer still names it.
  const tabId = idOf(page);
  // The downloads the browser already has: any new one by the end was started by these actions (see unaskedInBrowser).
  const since = Date.now() - 1000;
  const touches = actions.some((x) => !['wait', 'resize', 'dialog', 'eval', 'request', 'scroll', 'hover', 'fill', 'type', 'upload'].includes(x.do));
  const knownDownloads = touches && stateOf(page).viaExtension
    ? await browserDownloads(stateOf(page).browser, undefined, 50).then((l) => new Set(l.map((d) => d.id)), () => null)
    : null;
  let formEnd = -1;
  let settled = false;
  for (let i = 0; i < actions.length; i++) {
    const a = actions[i]!;
    settled = false;
    recorder.beginAction(page, a.readyText !== undefined);
    let acted: Locator | undefined;
    try {
      // A click may have led to a site outside the user's list: stop there, read nothing.
      assertAllowed(page.url());
      if (a.frame && a.do !== 'eval' && !(a.do === 'wait' && a.js)) throw new Error('frame goes with eval and wait js only (an element in a frame is targeted by its ref, f1:e3).');
      if (a.filename && a.do !== 'download') throw new Error('filename goes with download only.');
      if (a.dir && a.do !== 'download' && a.do !== 'downloadAll') throw new Error('dir goes with download and downloadAll only.');
      if ((a.rows || a.match || a.max !== undefined) && a.do !== 'downloadAll') throw new Error('rows, match and max go with downloadAll only.');
      if (a.do === 'downloadAll') {
        for (const line of await downloadAllRows(page, a)) notes.push(`#${i} ${line}`);
        continue;
      }
      const since = Date.now();
      // An explicit wait right after does the waiting itself.
      if (a.readyText !== undefined && (a.do !== 'click' || a.settle !== undefined || !a.readyText.trim())) {
        throw new Error('readyText requires a click, a nonempty result and no settle option.');
      }
      const settleAfter = !a.readyText && changesPage(a) && actions[i + 1]?.do !== 'wait';
      if (!needsElement(a)) {
        const v = await performPage(page, a);
        if (settleAfter) {
          const busy = await settle(page, since);
          if (busy) notes.push(`#${i} note: ${busy}`);
          settled = !busy;
        }
        if (a.do === 'wait' && !isFixedPause(a)) settled = true;
        recorder.addStep(page, { ...a, ref: undefined } as Step);
        if (a.do === 'wait' && isFixedPause(a)) notes.push(`#${i} note: fixed pause of ${a.ms || 1000} ms. Next time wait for what is needed ({do:"wait", text | selector | js}): it goes on the moment it is there.`);
        if (recorder.active && a.do === 'wait' && a.ref) notes.push(`#${i} note: a wait on a ref is replayed as a plain pause; wait on a selector, role or text to keep it in the flow.`);
        if (v !== undefined) notes.push(`#${i} ${a.do} -> ${JSON.stringify(v).slice(0, 4000)}`);
        else if (a.do === 'eval') notes.push(`#${i} eval -> undefined (the code returned nothing: end it with return <value>)`);
        continue;
      }
      const live = liveLocator(page, a);
      if (!live) throw new Error('No target given (ref, selector, role, text, label or placeholder).');
      if (a.within && a.ref) throw new Error('within narrows a role, text, label, placeholder or selector target; a ref is already exact.');
      let loc = a.within ? await closestTo(live.loc, a.within) : live.loc.first();
      acted = loc;
      const seen = seenRefs(page);
      if (a.ref && (await live.loc.count()) === 0) {
        // The site re-rendered the element (common after typing): find it again from its fingerprint.
        const known = seen.get(a.ref);
        const again = known ? await resolveTarget(page, known, 3000) : null;
        if (!again) throw new Error(`Ref ${a.ref} is no longer on the page, take a new snapshot.`);
        loc = again;
        acted = loc;
      }
      const target = recorder.active || a.ref
        ? await loc.evaluate(describeScript, undefined, { timeout: 3000 }).catch(() => undefined)
        : undefined;
      if (target) {
        if (live.frame !== page.mainFrame()) target.frameUrl = live.frame.url().split('?')[0];
        if (a.ref) seen.set(a.ref, target);
      }
      // drag: the element to drop on, found like any target.
      let dest: Locator | null = null;
      let destTarget: TargetDescriptor | undefined;
      if (a.do === 'drag') {
        const to = liveLocator(page, { do: 'click', ref: a.toRef, selector: a.toSelector, text: a.toText } as Action);
        if (!to) throw new Error('drag needs where to drop: toRef, toSelector or toText.');
        dest = to.loc.first();
        if (recorder.active) destTarget = await dest.evaluate(describeScript, undefined, { timeout: 3000 }).catch(() => undefined);
        if (destTarget && to.frame !== page.mainFrame()) destTarget.frameUrl = to.frame.url().split('?')[0];
      }
      if (settleAfter && i > formEnd && ['select', 'check', 'uncheck'].includes(a.do)) formEnd = await formRun(page, actions, i);
      const inForm = i < formEnd;
      const next = settleAfter && !inForm && a.settle !== true ? await upcomingTarget(page, actions[i + 1]) : undefined;
      // A link that opens another tab: the new tab is waited for, so this answer already names it.
      const opensTab = (a.do === 'click' || a.do === 'dblclick') && await loc.evaluate((el) => {
        const link = el.closest('a[href]');
        const target = (link?.getAttribute('target') || '').toLowerCase();
        return !!link && !!target && !['_self', '_parent', '_top'].includes(target);
      }, undefined, { timeout: 2000 }).catch(() => false);
      assertAllowed(page.url());
      // Start listening before dispatch and cover the entire click deadline.
      const popupTimeout = stateOf(page).viaExtension ? TIMEOUT + FIRST_TRY_MS : 5000;
      const popup = opensTab ? page.waitForEvent('popup', { timeout: popupTimeout }).catch(() => null) : null;
      const activity = stateOf(page).activity;
      const r = await performOn(page, loc, a, undefined, dest);
      if (a.readyText) settled = true;
      const opened = popup ? await popup : null;
      if (opened) await opened.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
      // Plain fills need no idle window. A field that actually starts loading data is different:
      // its response may replace the next field, even when it is already visible.
      const loadingField = (a.do === 'fill' || a.do === 'type') && a.settle !== false &&
        actions[i + 1]?.do !== 'wait' && stateOf(page).activity !== activity;
      if (settleAfter || loadingField) {
        const busy = await settle(page, since, next, inForm);
        if (busy) notes.push(`#${i} note: ${busy}`);
        settled = !busy;
        if ((stateOf(page).awaitedAt ?? 0) >= since) formEnd = -1;
      }
      if (recorder.active && target) {
        const warn = recorder.addElementStep(page, a, target, destTarget);
        if (warn) notes.push(`#${i} ${warn}`);
      }
      if (r.note) notes.push(`#${i} note: ${r.note}`);
      if (r.download) notes.push(`#${i} downloaded -> ${savedWords(r.download)}`);
    } catch (e) {
      const first = (e as Error).message.split('\n')[0]!;
      // The engine only says it waited: say what kept the element from being used, as a person would see it.
      const why = acted && /Timeout \d+ms exceeded/.test(first) ? await whyNotUsable(acted) : '';
      if (a.do === 'eval' && /Cannot read properties of (undefined|null)|is not an object|is null|is undefined/.test(first)) {
        failure = `#${i} FAILED eval: ${first}. What it reads may not be drawn yet: put {do:"wait", js:"<the condition>"} before it, which goes on the moment it holds.`;
      } else {
        const cut = await explainCutOff(tabId, first);
        const reason = why ? `the element cannot be used: ${why}. Nothing was done to it; wait for the page to finish, or take a new snapshot. (${first})` : first;
        failure = `#${i} FAILED ${a.do}: ${cut ?? reason}`;
      }
      break;
    }
  }
  for (const line of await unaskedInBrowser(page, knownDownloads, since)) notes.push(line);
  // A big file the page downloads by itself does not hold the answer back: after 10 s it is said to be running.
  const unasked = stateOf(page).unaskedDownloads?.splice(0) ?? [];
  const running = `a download started by the page is still running; it is saved in ${config.downloadsDir} when done (fl_downloads).`;
  for (const line of await Promise.all(unasked.map((p) => Promise.race([p, sleep(10_000).then(() => running)])))) notes.push(line);
  const away = domainProblem(page.url());
  // Clients may log tool errors. Keep earlier output, downloads and the page snapshot out of the diagnostic.
  if (failure) {
    // A challenge may be what stopped the step. Keep the usual handoff even without a snapshot in the error.
    const prompts = !away && opts.snapshot !== false && tabId && idOf(page) === tabId ? await waitingNotes(page) : [];
    return { failure: [`${failure} Check the outcome before continuing. Do not replay the batch.`, ...prompts].join('\n') };
  }
  if (away) return { failure: `Blocked: the tab went to another site, nothing was read from it. ${away} Close it with fl_close.` };
  if (opts.snapshot === false) return [...notes, ...pageNotes(page), `URL: ${page.url()}`].join('\n');
  if (!settled) await domQuiet(page);
  // Another page: a short list. The same page: the length it was last listed at, so that a difference can be told.
  const prev = lastSeen.get(page);
  const max = opts.max ?? (page.url() !== startUrl ? SNAP_AFTER_NAV : prev?.url === page.url() ? prev.max : undefined);
  return (notes.length ? notes.join('\n') + '\n\n' : '') + (await snapshot(page, { max, text: opts.text, within: opts.within, diff: opts.diff !== false }));
}
