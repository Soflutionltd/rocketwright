// Shared extension relay (daemon). One small process, started by the first Rocketwright that needs it, owns
// the relay port for every conversation on this computer:
//
//   Rocketwright A ──/client──┐                          ┌──/extension── Brave "IdéeKdo"  (chrome.debugger)
//   Rocketwright B ──/client──┼──▶ relay daemon ◀───────┼──/extension── Brave "Perso"
//   Driver A ──────/cdp/<secret>─┘ (one view per       └──/extension── Chrome
//   Driver B ──────/cdp/<secret>─┘  client and browser)
//
// Each Rocketwright process is a client: it gets its own private CDP endpoint per browser, and only sees the
// tabs it opened, or a tab the user shared from the extension and it claimed (fl_adopt). The daemon does
// not belong to any conversation: closing one never cuts the others off. It exits by itself once no
// Rocketwright has been connected for a while (ROCKETWRIGHT_RELAY_IDLE_MS, 10 minutes by default).
//
// Security: it listens on 127.0.0.1 only and refuses requests coming from a web page (Origin header).
// Clients and extensions prove they know the token in ~/.rocketwright/token with an HMAC over a fresh nonce,
// and the daemon proves it back, so the token itself never travels and a process squatting the port
// learns nothing.
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import { config } from './config.js';
import { installNativeHost } from './pairing.js';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { placeFile } from './downloads.js';
import { chosenName, profileOfInstance, profileReadProblems } from './profiles.js';
import { macFor, macMatches, RELAY_PROTOCOL, slug, urlMatches, type BrowserInfo, type MatchMode } from './relay-protocol.js';
import { VERSION } from './version.js';
import { TabNumbers, type Numbers } from './tab-numbers.js';

interface Tab {
  tabId: number;
  sessionId: string;
  targetInfo: Record<string, unknown> & { targetId: string; url?: string };
  /** The view (client + browser) driving this tab. null: shared by the user, not claimed yet. */
  owner: CdpView | null;
  /** Page.getFrameTree calls still unanswered: the tab's events wait for them (see onDebuggerEvent). */
  frameTreesPending?: number;
  heldEvents?: Record<string, unknown>[];
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

interface Hello {
  token?: string;
  mac?: string;
  cnonce?: string;
  version?: string;
  userAgent?: string;
  browser?: string;
  instance?: string;
  label?: string;
  /** The browser profile's name: found by the relay (src/profiles.ts), else as the extension's pairing host read it. */
  profile?: string;
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

// Browser-level sessions (the engine opens one per Target.attachToBrowserTarget, several at once when tabs
// open in parallel): each gets its own id, or answers meant for one reach another and the engine aborts.
const BROWSER_SESSION = 'rocketwright-browser';
let browserSessions = 0;
const isBrowserSession = (sessionId: string | undefined) => !sessionId || sessionId === BROWSER_SESSION || sessionId.startsWith(BROWSER_SESSION + '-');

/** "Google Chrome" -> chrome, "Microsoft Edge" -> edge, "Brave" -> brave. */
/**
 * The name each browser got the first time it connected, kept in ~/.rocketwright/browsers.json: a browser keeps
 * its name whatever the order browsers connect in, and keeps its profile name when the profiles cannot be read.
 */
/**
 * A window as the extension describes it, for the Rocketwright side: its id ("W7", 2.3.0 on) is what a conversation
 * keeps to, its name is for people. An extension of 2.2.0 gives a name only, which then stands for the id.
 */
export function windowFields(w: unknown): { rocketwrightWindow?: string; rocketwrightWindowName?: string } {
  const win = (w && typeof w === 'object' ? w : {}) as { key?: unknown; name?: unknown };
  const name = typeof win.name === 'string' ? win.name : '';
  const key = typeof win.key === 'string' && win.key ? win.key : name;
  return key ? { rocketwrightWindow: key, rocketwrightWindowName: name || key } : {};
}

/** Whether an extension of this version names its windows (2.2.0 on). */
export function namesWindows(version: string | undefined): boolean {
  const [major = 0, minor = 0] = String(version || '').split('.').map(Number);
  return major > 2 || (major === 2 && minor >= 2);
}

class BrowserNames {
  private file = join(config.home, 'browsers.json');
  private names: Record<string, { key: string; profile?: string }> = {};

  constructor() {
    try { if (existsSync(this.file)) this.names = JSON.parse(readFileSync(this.file, 'utf8')); } catch { this.names = {}; }
  }

  get(instance: string) { return this.names[instance]; }

  /** Names other browsers already hold, connected or not. */
  takenBy(key: string, instance: string) {
    return Object.entries(this.names).some(([id, n]) => id !== instance && n.key === key);
  }

  set(instance: string, key: string, profile: string) {
    const was = this.names[instance];
    if (was && was.key === key && (was.profile || '') === profile) return;
    this.names[instance] = { key, ...(profile ? { profile } : {}) };
    try {
      mkdirSync(config.home, { recursive: true });
      writeFileSync(this.file, JSON.stringify(this.names, null, 2) + '\n');
    } catch (e) {
      log(`could not save browser names: ${(e as Error).message}`);
    }
  }
}

function browserKey(brand: string | undefined): string {
  const b = (brand || 'chromium').toLowerCase();
  if (b.includes('edge')) return 'edge';
  if (b.includes('chrome')) return 'chrome';
  if (b.includes('opera') || b.includes('opr')) return 'opera';
  return slug(b) || 'chromium';
}

/** A web page can open a WebSocket to 127.0.0.1: it always sends its http(s) origin, an extension or Node does not. */
function fromWebPage(req: IncomingMessage): boolean {
  return /^https?:/i.test(String(req.headers.origin || ''));
}

/** One Rocketwright process connected to the daemon. */
class ClientConn {
  readonly id = randomBytes(6).toString('hex');
  lastActive = Date.now();
  private demoWaiters = new Map<number, (text: string) => void>();
  private nextDemo = 1;

  constructor(readonly ws: WebSocket, readonly pid: number) {}

  send(message: Record<string, unknown>) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
  }

  /** Forwards a demonstration request from the extension, waits for the recorder's answer. */
  demo(action: string, extra: Record<string, unknown>): Promise<string> {
    const reqId = this.nextDemo++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.demoWaiters.delete(reqId); resolve('Error: Rocketwright did not answer.'); }, 4000);
      this.demoWaiters.set(reqId, (text) => { clearTimeout(timer); resolve(text); });
      this.send({ type: 'demo', reqId, action, ...extra });
    });
  }

  demoResult(reqId: number, text: string) {
    this.demoWaiters.get(reqId)?.(text);
    this.demoWaiters.delete(reqId);
  }
}

/** What one client sees of one browser: its own CDP endpoint and its own tabs. */
class CdpView {
  readonly path = '/cdp/' + randomBytes(16).toString('hex');
  ws: WebSocket | null = null;
  autoAttach = false;

  constructor(readonly bridge: ExtensionBridge, readonly client: ClientConn) {}
}

/** How long a browser whose extension dropped its connection keeps its tabs and the agents' connections. */
const EXTENSION_GRACE_MS = 60 * 1000;
/** How long a tab let go because its Rocketwright process went away may be taken back by the process started in its place. */
const LEFT_KEEP_MS = 10 * 60 * 1000;

/** handleCdp already sent the reply itself (in order with the events it held back). */
const HANDLED = Symbol('handled');

/** One line in relay.log: when tabs are lost, it says why. */
const log = (line: string) => console.error(`${new Date().toISOString()} ${line}`);

/** One connected browser extension, shared by every client. */
class ExtensionBridge {
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private nextTab = 1;
  private waiting?: { client: ClientConn; token: string; label: string; cancelled?: boolean; finish: (offer?: { id: number; at: number }) => void };

  private tabsBySession = new Map<string, Tab>();
  private tabsById = new Map<number, Tab>();
  private childSessions = new Map<string, number>();
  readonly views = new Set<CdpView>();
  /**
   * Tabs a client drove and lost while they stayed open (their page became one no extension may script), by
   * target id, with the site they were on then: the client that lost one may still close it (see closeLost).
   */
  private lost = new Map<string, { tabId: number; client: ClientConn; origin: string }>();
  /**
   * Tabs a client drove that the extension released after 15 minutes without use, by target id: the same client may take
   * one back (see reclaim) while it is still on the same site.
   */
  private idle = new Map<string, { tabId: number; client: ClientConn }>();
  /**
   * Tabs released because the Rocketwright process that drove them went away (it restarts: a hub reloads it), by
   * target id, for LEFT_KEEP_MS: the process started in its place may take one back (see resume) on the same site.
   * Knowing the target id is what it takes: Rocketwright tells it to no one but the process that drove the tab.
   */
  private left = new Map<string, { tabId: number; at: number }>();
  /** Files a driven tab is downloading, by the extension's id for each: written as their bytes arrive. */
  private files = new Map<string, { part: string; tab: Tab | undefined; url: string; filename: string; mime: string; bytes: number }>();
  /** The client that last drove this browser: it receives the recordings made by demonstration. */
  lastClient: ClientConn | null = null;
  private demoClient: ClientConn | null = null;
  /** Running while the extension is away: it expires the bridge unless the extension comes back. */
  private grace: NodeJS.Timeout | null = null;
  private backWaiters: (() => void)[] = [];

  constructor(readonly key: string, readonly instance: string, readonly info: Hello, private ext: WebSocket, readonly legacy: boolean,
    private readonly relay: ExtensionRelay) {}

  get waitingLabel() { return this.waiting?.label; }

  cancelOffer(client: ClientConn, token?: string) {
    if (this.waiting?.client === client && (!token || this.waiting.token === token)) {
      this.waiting.cancelled = true;
      this.waiting.finish();
    }
  }

  // Register before checking storage. A click during the check must not fall through to a background hook.
  async waitAndClaim(client: ClientConn, token: string, label: string, ms: number) {
    if (!token || !Number.isInteger(ms) || ms < 1 || ms > 30000) throw new Error('Invalid offer wait.');
    if (this.waiting) throw new Error('Another request is already waiting for this browser.');
    if (!this.connected || this.legacy) throw new Error('A connected extension supporting offers is required.');
    this.viewOf(client);
    let finish!: (offer?: { id: number; at: number }) => void;
    const event = new Promise<{ id: number; at: number } | undefined>((resolve) => { finish = resolve; });
    this.waiting = { client, token, label: label.slice(0, 80) || 'Rocketwright', finish };
    const timeout = setTimeout(() => finish(), ms);
    this.relay.broadcastOfferTarget();
    try {
      const current = this.request('listTabs', { offersOnly: true }, 5000).then((rows) => {
        const tab = rows.find((row: { offered?: boolean }) => row.offered);
        return tab ? { id: Number(tab.id), at: Number(tab.offeredAt) } : event;
      });
      const offer = await Promise.race([event, current]);
      if (!offer || this.waiting.cancelled) throw new Error('No tab was received before the wait ended.');
      return await this.claim(client, '', 'contains', offer.id, offer.at, token);
    } finally {
      clearTimeout(timeout);
      this.waiting = undefined;
      this.relay.broadcastOfferTarget();
    }
  }

  get connected() { return this.ext.readyState === WebSocket.OPEN; }

  /** Disconnected, but expected back within the grace period. */
  get reconnecting() { return !!this.grace; }

  /** The relay stops: no timer keeps it alive. */
  stop() { if (this.grace) { clearTimeout(this.grace); this.grace = null; } }

  describe(): BrowserInfo {
    return {
      key: this.key, label: this.info.label || '', profile: this.info.profile || '', browser: this.info.browser || 'browser',
      version: this.info.version || '?', legacy: this.legacy,
      ...(this.connected ? {} : { away: true }),
    };
  }

  /** The extension reconnected (service worker restart, dropped socket): keep the name, the tabs and the agents' connections. */
  replaceSocket(ws: WebSocket) {
    const old = this.ext;
    this.ext = ws;
    if (this.grace) { clearTimeout(this.grace); this.grace = null; }
    if (old !== ws && old.readyState === WebSocket.OPEN) old.close(4000, 'replaced');
    this.backWaiters.splice(0).forEach((back) => back());
  }

  /** The same browser came back under another name: drop this one. */
  retire() {
    const ws = this.ext;
    this.expire('renamed');
    ws.close(4000, 'renamed');
  }

  /** The extension's socket closed. True when the browser is gone for good (extension 1.3 has no reconnection). */
  closed(ws: WebSocket, code: number, reason: string): boolean {
    if (this.ext !== ws) return false;
    this.waiting?.finish();
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error('extension disconnected')); }
    this.pending.clear();
    if (this.legacy) { this.expire(`disconnected (${code})`); return true; }
    log(`${this.key}: extension disconnected (${code}${reason ? ` ${reason}` : ''}), its tabs are kept ${EXTENSION_GRACE_MS / 1000} s`);
    this.grace = setTimeout(() => {
      this.grace = null;
      this.expire('did not come back');
      this.relay.forget(this);
    }, EXTENSION_GRACE_MS);
    return false;
  }

  /** The extension is back: tabs it no longer drives (closed, or released meanwhile) are dropped. */
  keepOnly(tabIds: number[]) {
    const kept = new Set(tabIds);
    const lost = [...this.tabsById.keys()].filter((id) => !kept.has(id));
    for (const tabId of lost) this.dropTab(tabId);
    // Still attached in the browser, but nobody drives them here any more (conversation closed meanwhile,
    // relay restarted): release them, or the debugging bar would stay.
    const orphans = tabIds.filter((id) => !this.tabsById.has(id));
    if (orphans.length) this.request('release', { tabIds: orphans }, 5000).catch(() => {});
    log(`${this.key}: extension back, ${this.tabsById.size} tab(s) kept${lost.length ? `, ${lost.length} lost` : ''}${orphans.length ? `, ${orphans.length} released` : ''}`);
  }

  private expire(why: string) {
    if (this.grace) { clearTimeout(this.grace); this.grace = null; }
    if (this.tabsById.size || this.views.size) log(`${this.key}: ${why}, ${this.tabsById.size} tab(s) and ${this.views.size} agent connection(s) released`);
    this.tabsBySession.clear();
    this.tabsById.clear();
    this.childSessions.clear();
    for (const view of this.views) view.ws?.close();
    this.views.clear();
    this.backWaiters.splice(0).forEach((back) => back());
  }

  async request(method: string, params: Record<string, unknown>, timeout = 30000): Promise<any> {
    // Reconnecting: the extension usually comes back within seconds, wait for it rather than fail.
    if (!this.connected && this.grace) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 15000);
        this.backWaiters.push(() => { clearTimeout(timer); resolve(); });
      });
    }
    if (!this.connected) throw new Error(`${this.key}: extension not connected`);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${this.key}: extension timeout on ${method}`)); }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.ext.send(JSON.stringify({ id, method, params }));
    });
  }

  send(message: Record<string, unknown>) {
    if (this.connected) this.ext.send(JSON.stringify(message));
  }

  async onExtensionMessage(m: any) {
    if (typeof m.id === 'number' && this.pending.has(m.id)) {
      const p = this.pending.get(m.id)!;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new Error(String(m.error))); else p.resolve(m.result);
      return;
    }
    switch (m.type) {
      case 'event': return this.onDebuggerEvent(m.tabId, m.sessionId, m.method, m.params);
      case 'detached': {
        const tab = this.tabsById.get(m.tabId);
        if (tab) {
          const reason = String(m.reason || 'unknown');
          log(`${this.key}: tab ${m.tabId} detached (${reason})`);
          // The conversation that drove it learns why, for its next call on that tab.
          const url = String(m.url || tab.targetInfo.url || '');
          tab.owner?.client.send({ type: 'tabLost', url, reason });
          // Lost to the browser itself (it sends the tab's address then), not let go on purpose: a tab released,
          // left idle, or whose debugging the user cancelled stays the user's, and is not for the agent to close.
          const cutByBrowser = typeof m.url === 'string' && reason !== 'tab closed' && !reason.startsWith('debugging cancelled');
          if (tab.owner && cutByBrowser) this.rememberLost(tab, tab.owner.client, url);
          // Let go for being idle, or cut off by another extension's frame that the extension then took out: the
          // conversation takes it back by itself at its next call on it (reclaim).
          if (tab.owner && (reason === 'idle' || m.retake === true)) {
            this.idle.set(tab.targetInfo.targetId, { tabId: tab.tabId, client: tab.owner.client });
            while (this.idle.size > 100) this.idle.delete(this.idle.keys().next().value as string);
          }
        }
        return this.dropTab(m.tabId);
      }
      case 'tabClosed': {
        const tab = this.tabsById.get(m.tabId);
        if (tab?.owner) {
          log(`${this.key}: tab ${m.tabId} closed in the browser`);
          tab.owner.client.send({ type: 'tabLost', url: String(tab.targetInfo.url || ''), reason: 'the tab was closed in the browser' });
        }
        for (const [targetId, lost] of this.lost) if (lost.tabId === Number(m.tabId)) this.lost.delete(targetId);
        for (const [targetId, idle] of this.idle) if (idle.tabId === Number(m.tabId)) this.idle.delete(targetId);
        return this.dropTab(m.tabId);
      }
      case 'fileStart': return this.fileStart(m);
      case 'fileData': return this.fileData(m);
      case 'fileEnd': return this.fileEnd(m);
      case 'foreignExtension': {
        const tab = this.tabsById.get(m.tabId);
        // An extension id or "1password", nothing else: the page cannot slip its own words into the warning.
        const id = /^([a-p]{32}|1password)$/.test(String(m.id)) ? String(m.id) : 'unknown';
        const warning = { url: String(m.url || tab?.targetInfo.url || ''), id };
        this.foreign.set(Number(m.tabId), warning);
        if (this.foreign.size > 200) this.foreign.delete(this.foreign.keys().next().value!);
        if (tab) log(`${this.key}: tab ${m.tabId}: another extension (${id}) put its frame in the page`);
        tab?.owner?.client.send({ type: 'tabWarning', ...warning });
        return;
      }
      case 'attached': return this.keepOnly(Array.isArray(m.tabIds) ? m.tabIds.map(Number) : []);
      case 'tabs': {
        // Every open tab of this browser in its order, with its window (2.12.3 on): each is numbered from its place in its window.
        const open = Array.isArray(m.tabs) ? m.tabs.map((t: { tabId?: unknown; window?: unknown }) => ({ tabId: Number(t?.tabId), window: Number.isInteger(t?.window) ? Number(t.window) : undefined })) : [];
        const changed = this.relay.tabNumbers.sync(this.instance, open);
        // The browser that sent its tabs is always answered: an extension reloaded lost the numbers it had, even when
        // they did not change here (it reconnected before its old connection closed).
        if (!changed.has(this.instance)) {
          const mine: Numbers = {};
          for (const t of open) {
            const n = this.relay.tabNumbers.numberOf(this.instance, t.tabId);
            if (n !== undefined) mine[t.tabId] = n;
          }
          changed.set(this.instance, mine);
        }
        this.relay.sendTabNumbers(changed);
        return;
      }
      case 'shared': { this.addTab(m.tabId, m.targetInfo, null); return; }
      case 'offered': {
        if (this.waiting) {
          if (Number.isSafeInteger(m.at)) this.waiting.finish({ id: Number(m.tabId), at: m.at });
          else {
            const waiting = this.waiting;
            void this.request('listTabs', { offersOnly: true }, 5000).then((rows) => {
              const tab = rows.find((row: { offered?: boolean }) => row.offered);
              waiting.finish(tab && { id: tab.id, at: tab.offeredAt });
            }, () => waiting.finish());
          }
        } else this.relay.deliverOffer(this, Number(m.tabId), String(m.host || ''));
        return;
      }
      case 'opened': {
        // A tab opened from a driven tab: driven by the same conversation. Nobody drives the opener any more: let it go.
        const opener = this.tabsById.get(Number(m.openerTabId));
        if (!opener?.owner || !m.targetInfo) {
          if (!this.legacy && this.connected) this.request('release', { tabIds: [Number(m.tabId)] }, 5000).catch(() => {});
          return;
        }
        this.addTab(Number(m.tabId), m.targetInfo, opener.owner);
        log(`${this.key}: tab ${m.tabId} opened from tab ${m.openerTabId}, driven by the same conversation`);
        return;
      }
      case 'recorded': {
        this.demoClient?.send({ type: 'recorded', step: m.step });
        return;
      }
      case 'demo': {
        let text: string;
        if (m.action === 'start') {
          const client = this.relay.recordingTarget(this);
          this.demoClient = client;
          text = client
            ? await client.demo('start', { name: m.name, url: m.url })
            : 'Error: no Rocketwright conversation is running. Start your agent first.';
          if (text.startsWith('Error')) this.demoClient = null;
        } else {
          const client = this.demoClient;
          this.demoClient = null;
          text = client ? await client.demo('stop', {}) : 'Error: no recording in progress.';
        }
        this.send({ type: 'demoResult', reqId: m.reqId, text });
        return;
      }
      // The user changed the agent guardrails in this browser's extension settings: every client reads them again.
      case 'guardrails': this.relay.broadcastGuardrails(); return;
      case 'ping': this.send({ type: 'pong' }); return;
    }
  }

  private addTab(tabId: number, targetInfo: Tab['targetInfo'], owner: CdpView | null): Tab {
    const existing = this.tabsById.get(tabId);
    if (existing) return existing;
    const tab: Tab = { tabId, sessionId: `rocketwright-tab-${this.nextTab++}`, targetInfo, owner };
    this.tabsBySession.set(tab.sessionId, tab);
    this.tabsById.set(tabId, tab);
    if (owner?.autoAttach) this.announce(tab);
    return tab;
  }

  private announce(tab: Tab) {
    this.toView(tab.owner, {
      method: 'Target.attachedToTarget',
      params: { sessionId: tab.sessionId, targetInfo: { ...tab.targetInfo, attached: true }, waitingForDebugger: false },
    });
    // Another extension was already in that page before the agent took it: said from the start.
    // Only if the tab still shows that page: another page since then holds nothing of the kind.
    const foreign = this.foreign.get(tab.tabId);
    if (foreign && foreign.url === String(tab.targetInfo.url || '')) tab.owner?.client.send({ type: 'tabWarning', ...foreign });
  }

  /** Tabs where another extension put its frame (a password manager), even before an agent drives them. */
  private foreign = new Map<number, { url: string; id: string }>();

  /**
   * A file a driven tab downloads, read by the extension instead of the browser (it then never asks where to save it):
   * written in Rocketwright's downloads folder, and its conversation told where, so a download step can move it.
   */
  private fileStart(m: any) {
    const id = String(m.id || '');
    if (!/^[\w-]{8,64}$/.test(id) || this.files.has(id)) return;
    const tab = this.tabsById.get(Number(m.tabId));
    const part = join(config.home, 'run', 'files', `${id}.part`);
    mkdirSync(join(config.home, 'run', 'files'), { recursive: true });
    writeFileSync(part, '', { mode: 0o600 });
    // The name comes from the site: a name only, never a folder, never hidden.
    const filename = basename(String(m.filename || '').replaceAll('\\', '/')).replace(/^\.+/, '').replace(/[\x00-\x1f]/g, '').slice(0, 200) || 'download';
    this.files.set(id, { part, tab, url: String(m.url || ''), filename, mime: String(m.mime || ''), bytes: 0 });
    log(`${this.key}: tab ${m.tabId} downloads ${filename}, taken from the page`);
    tab?.owner?.client.send({ type: 'fileStarted', id, targetId: tab.targetInfo.targetId, url: String(m.url || ''), filename });
  }

  private fileData(m: any) {
    const file = this.files.get(String(m.id || ''));
    if (!file) return;
    const chunk = Buffer.from(String(m.data || ''), m.base64 ? 'base64' : 'utf8');
    try { appendFileSync(file.part, chunk); file.bytes += chunk.length; } catch (e) { log(`${this.key}: ${file.filename} could not be written: ${(e as Error).message}`); }
  }

  private async fileEnd(m: any) {
    const id = String(m.id || '');
    const file = this.files.get(id);
    if (!file) return;
    this.files.delete(id);
    const tell = (x: Record<string, unknown>) => file.tab?.owner?.client.send({ type: 'fileSaved', id, targetId: file.tab.targetInfo.targetId, url: file.url, ...x });
    if (m.error) {
      rmSync(file.part, { force: true });
      log(`${this.key}: ${file.filename} failed: ${String(m.error)}`);
      return tell({ error: String(m.error) });
    }
    try {
      const saved = await placeFile(file.part, { filename: file.filename, mime: file.mime || undefined });
      tell({ path: saved.path, size: saved.size, mime: saved.mime });
    } catch (e) {
      rmSync(file.part, { force: true });
      tell({ error: (e as Error).message });
    }
  }

  private dropTab(tabId: number) {
    const tab = this.tabsById.get(tabId);
    if (!tab) return;
    this.tabsById.delete(tabId);
    this.tabsBySession.delete(tab.sessionId);
    this.foreign.delete(tabId);
    for (const [sid, t] of this.childSessions) if (t === tabId) this.childSessions.delete(sid);
    this.toView(tab.owner, { method: 'Target.detachedFromTarget', params: { sessionId: tab.sessionId, targetId: tab.targetInfo.targetId } });
  }

  private onDebuggerEvent(tabId: number, childSession: string | undefined, method: string, params: any) {
    const tab = this.tabsById.get(tabId);
    if (!tab) return;
    if (method === 'Target.attachedToTarget' && params?.sessionId) this.childSessions.set(params.sessionId, tabId);
    if (method === 'Target.detachedFromTarget' && params?.sessionId) this.childSessions.delete(params.sessionId);
    if (method === 'Target.targetInfoChanged' && !childSession && params?.targetInfo?.targetId === tab.targetInfo.targetId) {
      // Some target updates omit the opener originally supplied by the extension.
      tab.targetInfo = { openerId: tab.targetInfo.openerId, ...params.targetInfo };
    }
    const event = { method, params, sessionId: childSession || tab.sessionId };
    // chrome.debugger answers commands asynchronously, so the execution contexts Runtime.enable reports can
    // arrive before the frame tree asked for just before it. the engine then ignores them as belonging to
    // unknown frames and waits forever for a context: hold the tab's events until the frame tree is answered.
    if (tab.frameTreesPending) (tab.heldEvents ??= []).push(event);
    else this.toView(tab.owner, event);
  }

  /**
   * Where a tab of this client is right now: its window (id and name) and its place in that window, counted from
   * the left (1 = leftmost). null: not this client's tab, or an extension too old to say.
   */
  async where(client: ClientConn, targetId: string): Promise<{ windowKey: string; windowName: string; index: number; name: string; number?: number } | null> {
    if (this.legacy) return null;
    const tab = [...this.tabsById.values()].find((t) => t.targetInfo.targetId === targetId && t.owner?.client === client);
    if (!tab) return null;
    // Older extensions ignore positionOf and return the full list.
    const owner = tab.owner;
    const listed = await this.request('listTabs', { positionOf: tab.tabId }, 5000) as { id?: number; index?: number; windowKey?: string; windowName?: string; name?: string; number?: number }[];
    if (this.tabsById.get(tab.tabId) !== tab || tab.owner !== owner || tab.owner?.client !== client
      || tab.targetInfo.targetId !== targetId) return null;
    const found = Array.isArray(listed) ? listed.find((t) => t.id === tab.tabId) : undefined;
    if (!found || typeof found.index !== 'number') return null;
    return { windowKey: found.windowKey || '', windowName: found.windowName || '', index: found.index, name: found.name || '', ...(found.number ? { number: found.number } : {}) };
  }

  /**
   * Puts a tab of this client in front of the user (active in its window, the window out of the Dock and focused),
   * and says where it is and what the browser did. null: not this client's tab.
   */
  async show(client: ClientConn, targetId: string): Promise<Record<string, unknown> | null> {
    if (this.legacy) throw new Error(`${this.key}: extension ${this.info.version} cannot show a tab, reload it to update it.`);
    const tab = [...this.tabsById.values()].find((t) => t.targetInfo.targetId === targetId && t.owner?.client === client);
    if (!tab) return null;
    try {
      return await this.request('showTab', { tabId: tab.tabId }, 5000);
    } catch (e) {
      if (/Unknown method showTab/.test((e as Error).message)) throw new Error(`${this.key}: its Rocketwright extension is too old to show a tab, reload it to update it.`);
      throw e;
    }
  }

  /** Unlike explicit close, automatic cleanup never accepts a disconnected or loosely matched target. */
  async finishTab(client: ClientConn, targetId: string, url: string) {
    const tab = [...this.tabsById.values()].find((t) => t.targetInfo.targetId === targetId && t.owner?.client === client);
    if (!tab || this.legacy) return { kept: 'ownership could not be verified' };
    return this.request('finishTab', { tabId: tab.tabId, targetId, url }, 5000);
  }

  /**
   * Who drives a tab of this client, as its conversation told it ("Claude Code · Courly: Entra sign-in"): passed to
   * the extension, which shows it to the user. An extension too old to show it is simply not told.
   */
  async label(client: ClientConn, targetId: string, label: string): Promise<boolean> {
    if (this.legacy) return false;
    const tab = [...this.tabsById.values()].find((t) => t.targetInfo.targetId === targetId && t.owner?.client === client);
    if (!tab) return false;
    try {
      await this.request('labelTab', { tabId: tab.tabId, label: label.slice(0, 160) }, 5000);
      return true;
    } catch (e) {
      if (/Unknown method labelTab/.test((e as Error).message)) return false;
      throw e;
    }
  }

  private rememberLost(tab: Tab, client: ClientConn, url: string) {
    let origin = '';
    try { origin = new URL(url).origin; } catch { /* no address: nothing to compare later, so nothing to close */ }
    if (!origin || origin === 'null') return;
    this.lost.set(tab.targetInfo.targetId, { tabId: tab.tabId, client, origin });
    // A browser left open for weeks: only the latest losses are worth closing.
    while (this.lost.size > 100) this.lost.delete(this.lost.keys().next().value as string);
  }

  /**
   * Closes a tab this client drove and lost while it stayed open: it can no longer drive it, and would leave it
   * behind. Only while the tab is still on the site it was lost on: gone elsewhere since, it is the user's again.
   */
  async closeLost(client: ClientConn, targetId: string): Promise<{ closed: boolean; refused?: string }> {
    const lost = this.lost.get(targetId);
    if (!lost || lost.client !== client || this.legacy) return { closed: false };
    this.lost.delete(targetId);
    const listed = await this.request('listTabs', {}, 5000) as { id?: number; origin?: string }[];
    const now = Array.isArray(listed) ? listed.find((t) => t.id === lost.tabId) : undefined;
    if (!now) return { closed: false };
    if ((now.origin || '') !== lost.origin) return { closed: false, refused: 'it went on to another site since Rocketwright stopped driving it: it is the user\'s tab now' };
    await this.request('closeTab', { tabId: lost.tabId }, 5000);
    return { closed: true };
  }

  /**
   * Takes back a tab this client drove and the extension released for being idle, while it is still on the site the
   * client last saw it on (origin): gone elsewhere since, it is the user's again. null when there is no such tab.
   */
  async reclaim(client: ClientConn, targetId: string, origin: string): Promise<Awaited<ReturnType<ExtensionBridge['claim']>>> {
    const idle = this.idle.get(targetId);
    if (!idle || idle.client !== client || this.legacy || !origin || origin === 'null') return null;
    this.idle.delete(targetId);
    const listed = await this.request('listTabs', {}, 5000) as { id?: number; origin?: string; attached?: boolean }[];
    const now = Array.isArray(listed) ? listed.find((t) => t.id === idle.tabId) : undefined;
    if (!now || now.attached || (now.origin || '') !== origin) return null;
    return this.claim(client, '', 'contains', idle.tabId);
  }

  /**
   * A tab the client's process drove before it restarted, by its target id: taken back while nobody took it since and
   * it is still on the same site.
   */
  async resume(client: ClientConn, targetId: string, origin: string): Promise<Awaited<ReturnType<ExtensionBridge['claim']>>> {
    const left = this.left.get(targetId);
    if (!left || Date.now() - left.at > LEFT_KEEP_MS || this.legacy || !origin || origin === 'null') return null;
    this.left.delete(targetId);
    const listed = await this.request('listTabs', {}, 5000) as { id?: number; origin?: string; attached?: boolean }[];
    const now = Array.isArray(listed) ? listed.find((t) => t.id === left.tabId) : undefined;
    if (!now || now.attached || (now.origin || '') !== origin) return null;
    return this.claim(client, '', 'contains', left.tabId);
  }

  /**
   * Closes a tab of the user's browser no conversation drives, by the browser's own tab id (fl_tabs all:true lists
   * them): the extension decides, by the rules its user set for taking tabs over.
   */
  async closeOpen(tabId: number): Promise<{ closed: boolean }> {
    const held = this.tabsById.get(tabId);
    if (held) {
      throw new Error(held.owner
        ? `Tab #${tabId} of ${this.key} is driven by a conversation: that conversation closes it with fl_close and its own tab id.`
        : `Tab #${tabId} of ${this.key} is shared with agents by its user and not taken yet: take it with fl_adopt, then close it.`);
    }
    let done: { closed?: boolean; refused?: string };
    try {
      done = await this.request('closeOpenTab', { tabId }, 5000);
    } catch (e) {
      if (/Unknown method closeOpenTab/.test((e as Error).message)) throw new Error(`${this.key}: its Rocketwright extension (${this.info.version || '?'}) is too old to close a tab it does not drive, reload it to update it.`);
      throw e;
    }
    if (done.refused) throw new Error(`Refused by the Rocketwright extension settings in ${this.key}: ${done.refused}.`);
    return { closed: !!done.closed };
  }

  /** The target id of a tab this client already drives, by the browser's own tab id: null when it drives no such tab. */
  targetOf(client: ClientConn, tabId: number): string | null {
    const tab = this.tabsById.get(tabId);
    return tab && tab.owner?.client === client ? tab.targetInfo.targetId : null;
  }

  /** Gives a tab the user shared (URL containing match) to this client. */
  async claim(client: ClientConn, match: string, mode: MatchMode = 'contains', tabId?: number, offerAt?: number, token?: string): Promise<{ url: string; targetId?: string; rocketwrightWindow?: string; rocketwrightWindowName?: string } | null> {
    const view = this.viewOf(client);
    const reserved = this.waiting && (this.waiting.client !== client || this.waiting.token !== token);
    if (reserved && offerAt !== undefined) throw new Error('Another request is already waiting for this browser.');
    if (offerAt !== undefined && (!Number.isSafeInteger(offerAt) || !Number.isSafeInteger(tabId))) throw new Error('Invalid offered tab.');
    const fits = (t: Tab) => (tabId !== undefined ? t.tabId === tabId : urlMatches(String(t.targetInfo.url || ''), match, mode));
    const shared = offerAt === undefined && [...this.tabsById.values()].filter((t) => !t.owner && fits(t)).at(-1);
    if (shared) {
      shared.owner = view;
      if (view.autoAttach) this.announce(shared);
      return { url: String(shared.targetInfo.url || ''), targetId: shared.targetInfo.targetId };
    }
    // Not shared: the extension may hand over a tab the user has open, as its settings allow (older extensions do not).
    if (this.legacy) return null;
    let found: { tabId?: number | null; targetInfo?: Tab['targetInfo']; refused?: string; window?: unknown };
    try {
      found = await this.request('adoptTab', tabId !== undefined ? { tabId, offerAt, reserved } : { match, mode, reserved }, 10000);
    } catch (e) {
      if (/Unknown method adoptTab/.test((e as Error).message)) return null;
      throw e;
    }
    if (found.refused) throw new Error(`Refused by the Rocketwright extension settings in ${this.key}: ${found.refused}.`);
    if (typeof found.tabId !== 'number' || !found.targetInfo) return null;
    if (!this.views.has(view) || (token && this.waiting?.cancelled)) {
      await this.request('release', { tabIds: [found.tabId] }, 5000);
      throw new Error('The receiving conversation left or cancelled the request.');
    }
    const tab = this.addTab(found.tabId, found.targetInfo, view);
    log(`${this.key}: tab ${found.tabId} taken over by a conversation`);
    return { url: String(tab.targetInfo.url || ''), targetId: tab.targetInfo.targetId, ...windowFields(found.window) };
  }

  /** The connected view of this client on this browser. */
  viewOf(client: ClientConn): CdpView {
    const view = [...this.views].find((v) => v.client === client && v.ws);
    if (!view) throw new Error(`${this.key}: connect to this browser first.`);
    return view;
  }

  // ---------- Driver side ----------

  openView(client: ClientConn): CdpView {
    const view = new CdpView(this, client);
    this.views.add(view);
    // The engine failed to connect to it: forget it rather than keep a dead endpoint.
    setTimeout(() => { if (!view.ws) this.views.delete(view); }, 30000).unref();
    return view;
  }

  onCdp(view: CdpView, ws: WebSocket) {
    if (view.ws) { ws.close(4409, 'view already in use'); return; }
    view.ws = ws;
    ws.on('message', async (raw: RawData) => {
      let m: CdpMessage;
      try { m = JSON.parse(String(raw)); } catch { return; }
      view.client.lastActive = Date.now();
      this.lastClient = view.client;
      try {
        const result = await this.handleCdp(view, m);
        if (result !== HANDLED) this.toView(view, { id: m.id, sessionId: m.sessionId, result: result ?? {} });
      } catch (e) {
        this.toView(view, { id: m.id, sessionId: m.sessionId, error: { code: -32000, message: (e as Error).message } });
      }
      if (m.method === 'Target.setAutoAttach' && isBrowserSession(m.sessionId)) {
        for (const tab of this.tabsBySession.values()) if (tab.owner === view) this.announce(tab);
      }
    });
    ws.on('close', () => this.closeView(view));
  }

  /** The client went away: release its tabs in the browser (the user keeps them open, no longer driven), and leave the other clients' tabs alone. */
  closeView(view: CdpView) {
    if (!this.views.delete(view)) return;
    view.ws?.close();
    const released: number[] = [];
    for (const tab of [...this.tabsById.values()]) {
      if (tab.owner !== view) continue;
      released.push(tab.tabId);
      // Its process may be restarting: the one started in its place may take it back (see resume).
      this.left.set(tab.targetInfo.targetId, { tabId: tab.tabId, at: Date.now() });
      while (this.left.size > 200) this.left.delete(this.left.keys().next().value as string);
      this.tabsById.delete(tab.tabId);
      this.tabsBySession.delete(tab.sessionId);
      for (const [sid, t] of this.childSessions) if (t === tab.tabId) this.childSessions.delete(sid);
    }
    // Extension 1.3 has no per-tab release: its own idle timer detaches the tabs after 5 minutes.
    if (released.length && !this.legacy && this.connected) this.request('release', { tabIds: released }, 5000).catch(() => {});
  }

  private toView(view: CdpView | null, m: Record<string, unknown>) {
    if (view?.ws?.readyState === WebSocket.OPEN) view.ws.send(JSON.stringify(m));
  }

  private ownedTab(view: CdpView, sessionId: string): Tab | undefined {
    const tab = this.tabsBySession.get(sessionId);
    return tab?.owner === view ? tab : undefined;
  }

  private async handleCdp(view: CdpView, m: CdpMessage): Promise<unknown> {
    const { method = '', params = {}, sessionId } = m;
    if (!sessionId || isBrowserSession(sessionId)) return this.browserCommand(view, method, params);
    const tab = this.ownedTab(view, sessionId);
    // An embedded frame of another site runs in a session of its own (a child of the tab's session).
    const childOwner = tab ? undefined : this.childSessions.get(sessionId);
    const parent = tab ?? (childOwner !== undefined && this.tabsById.get(childOwner)?.owner === view ? this.tabsById.get(childOwner) : undefined);
    if (!parent) throw new Error(`Unknown session ${sessionId}`);
    const forward = tab ? { tabId: tab.tabId, method, params } : { tabId: parent.tabId, sessionId, method, params };
    if (method === 'Page.getFrameTree') {
      // The same race in an embedded frame's session as in the tab's (see onDebuggerEvent): its contexts held
      // until its frame tree is answered, or the engine never sees them and reading that frame never returns.
      parent.frameTreesPending = (parent.frameTreesPending || 0) + 1;
      try {
        const tree = await this.request('send', forward);
        this.toView(view, { id: m.id, sessionId, result: tree ?? {} });
        return HANDLED;
      } finally {
        if (!--parent.frameTreesPending) for (const event of parent.heldEvents?.splice(0) ?? []) this.toView(parent.owner, event);
      }
    }
    return this.request('send', forward);
  }

  private async browserCommand(view: CdpView, method: string, params: Record<string, unknown>): Promise<unknown> {
    const own = () => [...this.tabsBySession.values()].filter((t) => t.owner === view);
    // The tab a command is for: the one Rocketwright names by its target id (several conversations of one
    // Rocketwright may be on the same address), else the tabs of this client at that address now.
    const tabsAt = async (): Promise<Tab[]> => {
      const mine = own();
      const named = typeof params.targetId === 'string' ? mine.filter((t) => t.targetInfo.targetId === params.targetId) : [];
      if (named.length === 1 || params.exactTarget === true) return named;
      const found = this.legacy ? null : await this.request('tabAt', { tabIds: mine.map((t) => t.tabId), url: String(params.url || '') }, 5000) as { tabIds?: number[] };
      return mine.filter((t) => found?.tabIds?.includes(t.tabId));
    };
    switch (method) {
      case 'Browser.getVersion':
        return { protocolVersion: '1.3', product: 'Chrome/Rocketwright-Extension', revision: '', userAgent: this.info.userAgent || '', jsVersion: '' };
      case 'Target.setAutoAttach':
        view.autoAttach = true;
        return {};
      case 'Target.attachToBrowserTarget':
        return { sessionId: `${BROWSER_SESSION}-${++browserSessions}` };
      case 'Target.getTargetInfo':
        return { targetInfo: { targetId: 'rocketwright-browser', type: 'browser', title: '', url: '', attached: true, canAccessOpener: false } };
      case 'Target.getTargets':
        return { targetInfos: own().map((t) => ({ ...t.targetInfo, attached: true })) };
      case 'Target.createTarget': {
        // Window choice sent by Rocketwright along with the command: an existing window, or a new one.
        const placement = {
          ...(typeof params.flintrailWindowId === 'number' ? { windowId: params.flintrailWindowId } : {}),
          ...(typeof params.rocketwrightWindow === 'string' ? { windowName: params.rocketwrightWindow } : {}),
          ...(params.rocketwrightWindowKept === true ? { windowKept: true } : {}),
          ...(params.flintrailNewWindow === true ? { newWindow: true } : {}),
        };
        if (Object.keys(placement).length && this.legacy) {
          throw new Error(`${this.key}: extension ${this.info.version} cannot pick a window, reload it in this browser to update it.`);
        }
        // An extension from before window names would ignore the name and open the tab anywhere.
        if ('windowName' in placement && !namesWindows(this.info.version)) {
          // A window only kept from before is not worth an error: the tab opens as it always did.
          if ('windowKept' in placement) return this.browserCommand(view, method, { ...params, rocketwrightWindow: undefined, rocketwrightWindowKept: undefined });
          throw new Error(`${this.key}: extension ${this.info.version || '?'} cannot find a window by its name (2.2.0 can): reload it in this browser to update it, or pass the window's number.`);
        }
        const near = typeof params.flintrailNear === 'string' ? { near: params.flintrailNear } : {};
        const r = await this.request('createTab', { url: params.url || 'about:blank', ...placement, ...near });
        if (!this.views.has(view)) {
          // The client left while the tab was opening: nobody will drive it.
          if (!this.legacy) this.request('release', { tabIds: [r.tabId] }, 5000).catch(() => {});
          throw new Error('client disconnected');
        }
        const tab = this.addTab(r.tabId, r.targetInfo, view);
        // The window the tab went to, by the id and name the extension gives it (none from an older extension).
        return { targetId: tab.targetInfo.targetId, ...windowFields(r.window) };
      }
      case 'Rocketwright.releaseTarget': {
        // fl_release: this conversation stops driving the tab, the user keeps it open. The tab may have moved
        // since it was taken: the extension says which of this conversation's tabs is at that address now.
        const at = await tabsAt();
        if (at.length !== 1) throw new Error(at.length ? 'two tabs of this conversation are on that address: close one with fl_close' : 'no such tab of this conversation');
        const tab = at[0]!;
        this.dropTab(tab.tabId);
        if (!this.legacy) await this.request('release', { tabIds: [tab.tabId] }, 5000);
        return {};
      }
      case 'Rocketwright.tabCommand': {
        // fl_emulate and fl_pdf on a tab of the user's browser: a few emulation commands and printing, on the tab of this conversation
        // at that address. Nothing else goes through here.
        const allowed = /^(Emulation\.(setDeviceMetricsOverride|clearDeviceMetricsOverride|setTouchEmulationEnabled|setEmitTouchEventsForMouse|setUserAgentOverride|setGeolocationOverride|clearGeolocationOverride|setLocaleOverride|setTimezoneOverride|setEmulatedMedia)|Network\.(enable|emulateNetworkConditions)|Page\.printToPDF)$/;
        const command = String(params.method || '');
        if (!allowed.test(command)) throw new Error(`${command} is not an emulation or print command`);
        const at = await tabsAt();
        if (at.length !== 1) throw new Error(at.length ? 'two tabs of this conversation are on that address' : 'no such tab of this conversation');
        return this.request('send', { tabId: at[0]!.tabId, method: command, params: (params.params as Record<string, unknown>) || {} });
      }
      case 'Target.closeTarget': {
        const tab = own().find((t) => t.targetInfo.targetId === params.targetId);
        if (tab) await this.request('closeTab', { tabId: tab.tabId });
        return { success: !!tab };
      }
      case 'Target.getBrowserContexts':
        return { browserContextIds: [] };
      default:
        // Browser-level domains (downloads, permissions, window bounds) are not exposed to extensions.
        return {};
    }
  }
}

export class ExtensionRelay {
  private server: Server | null = null;
  private bridges = new Map<string, ExtensionBridge>();
  private clients = new Set<ClientConn>();
  /**
   * Conversations waiting for the user to give them a tab from the popup (rocketwright wait-offer, started by a hook
   * when each of the agent's turns ends), by connection, with when the user last wrote to each (at): only the one the
   * user wrote to last is woken. They are not Rocketwright clients: they keep no tab and do not keep the daemon up.
   */
  private offerWaiters = new Map<ClientConn, { key: string; label: string; at: number }>();
  private idleTimer: NodeJS.Timeout | null = null;
  private names = new BrowserNames();
  readonly tabNumbers = new TabNumbers(join(config.home, 'tab-numbers.json'), (e) => log(`could not save tab numbers: ${e.message}`));

  constructor(private readonly token: string, readonly port: number, readonly version: string,
    private readonly idleMs: number, private readonly onIdle: () => void) {}

  /** Connected browsers, by name (brave, brave-ideekdo, chrome ...). */
  list(): ExtensionBridge[] {
    return [...this.bridges.values()].filter((b) => b.connected);
  }

  /** A browser by name, or by the label the user gave it in the extension. */
  get(key: string): ExtensionBridge | undefined {
    const k = key.trim().toLowerCase();
    const s = slug(k);
    // A browser reconnecting is still found: its requests wait for it to come back.
    const all = [...this.bridges.values()].filter((b) => b.connected || b.reconnecting);
    return all.find((b) => b.key === k)
      || all.find((b) => b.info.label && slug(b.info.label) === s)
      || all.find((b) => b.info.profile && slug(b.info.profile) === s);
  }

  start(): Promise<void> {
    const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
    this.server = createServer((_req, res) => { res.writeHead(404).end(); });
    this.server.on('upgrade', (req, socket, head) => {
      const path = (req.url || '').split('?')[0];
      if (fromWebPage(req)) { socket.destroy(); return; }
      if (path === '/extension') { wss.handleUpgrade(req, socket, head, (ws) => this.onExtension(ws)); return; }
      if (path === '/client') { wss.handleUpgrade(req, socket, head, (ws) => this.onClient(ws)); return; }
      for (const bridge of this.bridges.values()) {
        const view = [...bridge.views].find((v) => v.path === path);
        if (view) { wss.handleUpgrade(req, socket, head, (ws) => bridge.onCdp(view, ws)); return; }
      }
      socket.destroy();
    });
    return new Promise((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.port, '127.0.0.1', () => { this.armIdle(); resolve(); });
    });
  }

  close() {
    this.server?.close();
    for (const b of this.bridges.values()) b.stop();
    for (const c of this.clients) c.ws.close();
    for (const c of this.offerWaiters.keys()) c.ws.close();
  }

  /** A browser whose extension did not come back. */
  forget(bridge: ExtensionBridge) {
    if (this.bridges.get(bridge.key) === bridge) this.bridges.delete(bridge.key);
    if (![...this.bridges.values()].some((b) => b.instance === bridge.instance)) this.sendTabNumbers(this.tabNumbers.drop(bridge.instance));
    this.broadcastBrowsers();
  }

  /** New tab numbers to the browsers whose numbers changed, for the badges of their tabs. */
  sendTabNumbers(changed: Map<string, Numbers>) {
    for (const [instance, numbers] of changed) {
      for (const b of this.bridges.values()) if (b.instance === instance && b.connected) b.send({ type: 'tabNumbers', numbers });
    }
  }

  /** Who gets a recording made by demonstration in this browser: whoever drove it last, else the most recent client. */
  recordingTarget(bridge: ExtensionBridge): ClientConn | null {
    if (bridge.lastClient && this.clients.has(bridge.lastClient)) return bridge.lastClient;
    return [...this.clients].sort((a, b) => b.lastActive - a.lastActive)[0] || null;
  }

  /** The conversation a tab given from the popup goes to: the one the user wrote to last. */
  offerTarget(): { conn: ClientConn; key: string; label: string; at: number } | null {
    const [latest] = [...this.offerWaiters].sort((a, b) => b[1].at - a[1].at);
    return latest ? { conn: latest[0], ...latest[1] } : null;
  }

  /** Tells every extension where a tab given now would go, for the popup ("Goes to: ..."). */
  broadcastOfferTarget() {
    const label = this.offerTarget()?.label || '';
    for (const b of this.bridges.values()) if (b.connected) b.send({ type: 'offerTarget', label: b.waitingLabel || label });
  }

  broadcastGuardrails() {
    for (const c of this.clients) c.send({ type: 'guardrailsChanged' });
  }

  /** Background wake hooks are used only when no direct call is waiting on this profile. */
  deliverOffer(bridge: ExtensionBridge, tabId: number, host: string) {
    const target = this.offerTarget();
    if (!target) return;
    this.offerWaiters.delete(target.conn);
    target.conn.send({ type: 'offer', browser: bridge.key, tabId, host });
    log(`${bridge.key}: tab ${tabId} given from the popup, woke the conversation waiting as "${target.label}"`);
    this.broadcastOfferTarget();
  }

  private waitOffer(conn: ClientConn, key: string, label: string, since: number): { ok: true } {
    if (!key) throw new Error('key: the conversation\'s own id.');
    // The same conversation waiting again (its next turn ended): the older wait ends without waking it.
    for (const [other, w] of this.offerWaiters) {
      if (other !== conn && w.key === key) { this.offerWaiters.delete(other); other.send({ type: 'superseded' }); }
    }
    // When the user last wrote there, as the conversation's transcript says, never later than now. Unknown (no message
    // of the user found): last in line, so a conversation that cannot tell never takes a click meant for another.
    const at = Number.isFinite(since) && since > 0 ? Math.min(since, Date.now()) : 0;
    this.offerWaiters.set(conn, { key, label: label.slice(0, 80) || key.slice(0, 8), at });
    this.broadcastOfferTarget();
    return { ok: true };
  }

  private armIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = this.clients.size ? null : setTimeout(this.onIdle, this.idleMs);
  }

  private broadcastBrowsers() {
    const browsers = this.list().map((b) => b.describe());
    for (const c of this.clients) c.send({ type: 'browsers', browsers });
  }

  // ---------- Rocketwright clients ----------

  private onClient(ws: WebSocket) {
    const nonce = randomBytes(16).toString('hex');
    let client: ClientConn | null = null;
    let waiter = false;
    const kick = setTimeout(() => { if (!client) ws.close(4401, 'no hello'); }, 5000);
    ws.send(JSON.stringify({ type: 'challenge', nonce, version: this.version, protocol: RELAY_PROTOCOL }));
    ws.on('message', async (raw: RawData) => {
      let m: any;
      try { m = JSON.parse(String(raw)); } catch { return; }
      if (!client) {
        if (m.type !== 'hello' || !macMatches(this.token, 'client:' + nonce, String(m.mac || ''))) { ws.close(4401, 'bad token'); return; }
        clearTimeout(kick);
        client = new ClientConn(ws, Number(m.pid) || 0);
        waiter = m.role === 'waiter';
        if (!waiter) {
          this.clients.add(client);
          this.armIdle();
        }
        ws.send(JSON.stringify({
          type: 'welcome', mac: macFor(this.token, 'relay:' + String(m.cnonce || '')), version: this.version, protocol: RELAY_PROTOCOL,
          clients: this.clients.size, browsers: this.list().map((b) => b.describe()),
        }));
        return;
      }
      if (m.type === 'demoResult') { client.demoResult(Number(m.reqId), String(m.text ?? '')); return; }
      if (typeof m.id !== 'number') return;
      if (waiter) {
        // A waiting conversation may only wait.
        if (m.method !== 'waitOffer') { client.send({ id: m.id, error: 'a waiting conversation may only wait for a tab' }); return; }
        try {
          client.send({ id: m.id, result: this.waitOffer(client, String(m.params?.key || ''), String(m.params?.label || ''), Number(m.params?.since) || 0) });
        } catch (e) { client.send({ id: m.id, error: (e as Error).message }); }
        return;
      }
      try {
        client.send({ id: m.id, result: await this.clientRequest(client, String(m.method), m.params || {}) });
      } catch (e) {
        client.send({ id: m.id, error: (e as Error).message });
      }
    });
    ws.on('close', () => {
      clearTimeout(kick);
      if (!client) return;
      if (waiter) {
        if (this.offerWaiters.delete(client)) this.broadcastOfferTarget();
        return;
      }
      this.clients.delete(client);
      for (const bridge of this.bridges.values()) {
        bridge.cancelOffer(client);
        for (const view of [...bridge.views]) if (view.client === client) bridge.closeView(view);
      }
      this.armIdle();
    });
  }

  private bridgeFor(key: unknown): ExtensionBridge {
    const bridge = this.get(String(key || ''));
    if (!bridge) throw new Error(`Browser "${key}" is not connected to Rocketwright.`);
    return bridge;
  }

  private async clientRequest(client: ClientConn, method: string, p: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'open': {
        const bridge = this.bridgeFor(p.key);
        return { key: bridge.key, cdpUrl: `ws://127.0.0.1:${this.port}${bridge.openView(client).path}` };
      }
      case 'waitAndClaim':
        return this.bridgeFor(p.key).waitAndClaim(client, String(p.token || ''), String(p.label || ''), Number(p.ms));
      case 'cancelOffer':
        if (typeof p.token === 'string' && p.token) this.bridgeFor(p.key).cancelOffer(client, p.token);
        return {};
      case 'claim':
        return this.bridgeFor(p.key).claim(client, String(p.match || ''), p.mode === 'prefix' || p.mode === 'origin' ? p.mode : 'contains', typeof p.tabId === 'number' ? p.tabId : undefined, typeof p.offerAt === 'number' ? p.offerAt : undefined);
      case 'label':
        return this.bridgeFor(p.key).label(client, String(p.targetId || ''), String(p.label || ''));
      case 'targetOf':
        return this.bridgeFor(p.key).targetOf(client, Number(p.tabId));
      case 'where':
        return this.bridgeFor(p.key).where(client, String(p.targetId || ''));
      case 'show':
        return this.bridgeFor(p.key).show(client, String(p.targetId || ''));
      case 'finishTab':
        return this.bridgeFor(p.key).finishTab(client, String(p.targetId || ''), String(p.url || ''));
      case 'closeLost':
        return this.bridgeFor(p.key).closeLost(client, String(p.targetId || ''));
      case 'reclaim':
        return this.bridgeFor(p.key).reclaim(client, String(p.targetId || ''), String(p.origin || ''));
      case 'resume':
        return this.bridgeFor(p.key).resume(client, String(p.targetId || ''), String(p.origin || ''));
      case 'closeOpen':
        return this.bridgeFor(p.key).closeOpen(Number(p.tabId));
      case 'downloads':
      case 'removeDownload': {
        // What the browser downloaded (2.11.0 on): the extension reads it, the debugger is never told.
        const bridge = this.bridgeFor(p.key);
        if (bridge.legacy) throw new Error(`${bridge.key}: extension ${bridge.info.version} cannot see downloads, reload it to update it.`);
        const { key: _key, ...rest } = p;
        try {
          return await bridge.request(method, rest, 5000);
        } catch (e) {
          if (new RegExp(`Unknown method ${method}|chrome.downloads`).test((e as Error).message)) {
            throw new Error(`${bridge.key}: its Rocketwright extension cannot see downloads yet (older than 2.11.0, or the "downloads" permission not accepted): reload it to update it.`);
          }
          throw e;
        }
      }
      case 'tabNumber': {
        // Every tab that holds number n now (one per window), with its browser: the caller tells them apart by window.
        return this.tabNumbers.findAll(Number(p.n)).flatMap((held) => {
          const bridge = [...this.bridges.values()].find((b) => b.instance === held.instance && (b.connected || b.reconnecting));
          return bridge ? [{ key: bridge.key, tabId: held.tabId }] : [];
        });
      }
      case 'tabs': {
        const bridge = this.bridgeFor(p.key);
        if (bridge.legacy) throw new Error(`${bridge.key}: extension ${bridge.info.version} cannot list its tabs, reload it to update.`);
        return bridge.request('listTabs', { offersOnly: p.offersOnly === true }, 5000);
      }
      case 'captureSecret': {
        const bridge = this.bridgeFor(p.key);
        if (bridge.legacy) throw new Error(`${bridge.key}: extension ${bridge.info.version} cannot capture a secret, reload it to update it.`);
        const { key: _key, ...rest } = p;
        try {
          return await bridge.request('captureSecret', rest, 125_000);
        } catch (e) {
          if (/Unknown method captureSecret/.test((e as Error).message)) throw new Error(`${bridge.key}: its Rocketwright extension is too old to capture a secret, reload it to update it.`);
          throw e;
        }
      }
      case 'pastePolicy': {
        // Always the user's click: an extension that cannot ask (too old) refuses.
        const bridge = this.bridgeFor(p.key);
        if (bridge.legacy) return { refused: 'this extension is too old to ask you, reload it to update it' };
        const { key: _key, ...rest } = p;
        return bridge.request('pastePolicy', rest, 125_000);
      }
      case 'fillRules': {
        const bridge = this.bridgeFor(p.key);
        if (bridge.legacy) return {};
        return bridge.request('fillRules', {}, 5000);
      }
      case 'guardrailModes': {
        // The modes the user set in this browser's extension settings; an older extension has none.
        const bridge = this.bridgeFor(p.key);
        if (bridge.legacy) return {};
        try {
          return await bridge.request('guardrailModes', {}, 5000);
        } catch (e) {
          if (/Unknown method guardrailModes/.test((e as Error).message)) return {};
          throw e;
        }
      }
      case 'fillPolicy':
      case 'fillAudit': {
        // Asked of the extension only: it holds the user's settings, and only the user can answer a confirmation.
        // An extension without settings (1.4.0 and older) is said so explicitly: Rocketwright then applies the
        // defaults, while an error (an older relay, say) is a refusal, never a silent fill.
        const bridge = this.bridgeFor(p.key);
        if (bridge.legacy) return { noSettings: true };
        const { key: _key, ...rest } = p;
        try {
          return await bridge.request(method, rest, method === 'fillPolicy' ? 125_000 : 5000);
        } catch (e) {
          if (new RegExp(`Unknown method ${method}`).test((e as Error).message)) return { noSettings: true };
          throw e;
        }
      }
      case 'nameBrowser':
        return this.nameBrowser(this.bridgeFor(p.key), String(p.profile || ''));
      case 'retire':
        // A newer Rocketwright replaces this daemon, only when nobody else depends on it.
        if (this.clients.size > 1) throw new Error('other Rocketwright processes still use this relay');
        setImmediate(this.onIdle);
        return { ok: true };
      default:
        throw new Error(`Unknown method ${method}`);
    }
  }

  // ---------- browser extensions ----------

  private onExtension(ws: WebSocket) {
    const nonce = randomBytes(16).toString('hex');
    let bridge: ExtensionBridge | null = null;
    const kick = setTimeout(() => { if (!bridge) ws.close(4401, 'no hello'); }, 5000);
    // Extension 1.4+ answers this challenge. Extension 1.3 ignores it and sends its token in clear.
    ws.send(JSON.stringify({ type: 'challenge', nonce }));
    ws.on('message', async (raw: RawData) => {
      let m: any;
      try { m = JSON.parse(String(raw)); } catch { return; }
      if (!bridge) {
        const hello = m as Hello;
        const legacy = !hello.mac;
        const ok = m.type === 'hello' && (legacy
          ? macMatches(this.token, 'token', macFor(String(hello.token || ''), 'token'))
          : macMatches(this.token, 'extension:' + nonce, String(hello.mac)));
        if (!ok) { ws.close(4401, 'bad token'); return; }
        clearTimeout(kick);
        bridge = this.register(ws, hello, legacy);
        ws.send(JSON.stringify({
          // named: whether the user or the browser profile gave it a name; without one the popup asks for it.
          type: 'welcome', name: bridge.key, named: !!(bridge.info.label || bridge.info.profile), profile: bridge.info.profile || '', recording: null,
          // This relay writes the files driven tabs download (see fileStart): the extension may take them from the page.
          features: ['files', 'offers'],
          // An extension loaded from this Rocketwright's folder reloads itself when it is older (see background.js).
          version: this.version,
          // Where a tab given from the popup goes now (a conversation waiting for one), "" when none waits.
          offerTarget: bridge.waitingLabel || this.offerTarget()?.label || '',
          ...(legacy ? {} : { mac: macFor(this.token, 'relay:' + String(hello.cnonce || '')) }),
        }));
        this.broadcastBrowsers();
        return;
      }
      await bridge.onExtensionMessage(m);
    });
    ws.on('close', (code: number, reason: Buffer) => {
      clearTimeout(kick);
      if (!bridge) return;
      if (bridge.closed(ws, code, String(reason || ''))) this.forget(bridge);
      else this.broadcastBrowsers();
    });
  }

  /**
   * Gives a browser whose profile name cannot be read the name of the profile Rocketwright just opened in it (a
   * profile written in ~/.rocketwright/profiles.json): kept in browsers.json, so it comes back under that name. The
   * extension is asked to reconnect, and gets the new name in the relay's welcome. A name typed by the user in the
   * popup is never overridden, nor a browser an agent drives right now.
   */
  private nameBrowser(bridge: ExtensionBridge, profile: string): { key: string } {
    const name = profile.trim().slice(0, 60);
    const key = `${browserKey(bridge.info.browser)}-${slug(name)}`;
    if (!slug(name)) throw new Error('profile: the name of the browser profile.');
    if (bridge.info.label) throw new Error(`${bridge.key} is named "${bridge.info.label}" in its Rocketwright extension popup: the user's name is kept.`);
    if (bridge.info.profile && slug(bridge.info.profile) !== slug(name)) throw new Error(`${bridge.key} runs in profile "${bridge.info.profile}", not "${name}".`);
    if ([...this.bridges.values()].some((b) => b.key === key && b.instance !== bridge.instance) || this.names.takenBy(key, bridge.instance)) {
      throw new Error(`${key} is already the name of another browser (~/.rocketwright/browsers.json): nothing was renamed.`);
    }
    if (bridge.key === key) return { key };
    if (bridge.views.size) throw new Error(`${bridge.key} is driven by an agent right now: it is renamed once its tabs are let go.`);
    this.names.set(bridge.instance, key, name);
    log(`${bridge.key}: named ${key} (profile "${name}" opened by Rocketwright)`);
    this.bridges.delete(bridge.key);
    bridge.retire();
    this.broadcastBrowsers();
    return { key };
  }

  private register(ws: WebSocket, hello: Hello, legacy: boolean): ExtensionBridge {
    const instance = String(hello.instance || randomBytes(8).toString('hex'));
    const label = String(hello.label || '').trim().slice(0, 60);
    const same = [...this.bridges.values()].find((b) => b.instance === instance);
    const known = this.names.get(instance);
    const found = chosenName(profileOfInstance(instance)) || String(hello.profile || '').trim().slice(0, 60);
    if (!found && !label) {
      const problems = profileReadProblems();
      if (problems.length) log(`browser profiles not readable here: ${problems.join(', ')}. Names come from ~/.rocketwright/browsers.json or the extension popup.`);
    }
    // The profile found now, else the one found on an earlier connection.
    const profile = found || known?.profile || '';
    // Same browser, same name: it keeps its tabs. A new label or a profile found since is a new name.
    if (same && (same.info.label || '') === label && (same.info.profile || '') === profile) {
      log(`${same.key}: extension reconnected (${hello.version || '?'})`);
      // A reloaded extension may be a newer version: what agents are told about it follows.
      Object.assign(same.info, { version: hello.version, userAgent: hello.userAgent, browser: hello.browser });
      same.replaceSocket(ws);
      return same;
    }
    if (same) { this.bridges.delete(same.key); same.retire(); }
    // A name the user gave in the extension wins ("brave-ideekdo"), then the browser profile's own name
    // ("brave-soflution"), then the name this browser got before, then the brand, numbered: brave, brave-2...
    const base = browserKey(hello.browser);
    // A name typed whole ("brave-2", "brave-work") is kept as it is; "Work" becomes brave-work.
    const whole = (n: string) => { const s = slug(n); return s === base || s.startsWith(`${base}-`) ? s : `${base}-${s || 'browser'}`; };
    const taken = (k: string) => [...this.bridges.values()].some((b) => b.key === k && b.instance !== instance) || this.names.takenBy(k, instance);
    const free = (k: string) => {
      if (!taken(k)) return k;
      let n = 2;
      while (taken(`${k}-${n}`)) n++;
      return `${k}-${n}`;
    };
    const defaultKey = free(profile ? whole(profile) : known && known.key.startsWith(base) ? known.key : base);
    const key = label ? free(whole(label)) : defaultKey;
    // Only the name Rocketwright gave is kept: clearing the name typed in the popup brings that one back.
    this.names.set(instance, defaultKey, profile);
    const bridge = new ExtensionBridge(key, instance, { ...hello, label, profile, token: undefined }, ws, legacy, this);
    this.bridges.set(key, bridge);
    log(`${key}: extension connected (${hello.browser || 'browser'} ${hello.version || '?'}${profile ? `, profile "${profile}"` : ''})`);
    return bridge;
  }
}

/**
 * Runs this process as the relay daemon. Never resolves: the daemon exits by itself once no Rocketwright
 * has been connected for ROCKETWRIGHT_RELAY_IDLE_MS (10 minutes by default), or right away when another
 * daemon already owns the port.
 */
export async function runRelayDaemon(token: string): Promise<never> {
  const idleMs = Number(process.env.ROCKETWRIGHT_RELAY_IDLE_MS || 10 * 60 * 1000);
  const relay = new ExtensionRelay(token, config.relayPort, VERSION, idleMs, () => {
    console.error(`rocketwright relay ${VERSION}: no Rocketwright connected, exiting.`);
    relay.close();
    process.exit(0);
  });
  try {
    await relay.start();
  } catch (e) {
    // Another daemon won the race to the port: it serves everyone, this one is not needed.
    if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE') process.exit(0);
    throw e;
  }
  installNativeHost(config.dedicatedProfile ? [config.dedicatedProfile] : []);
  console.error(`rocketwright relay ${VERSION} (pid ${process.pid}) listening on 127.0.0.1:${config.relayPort}`);
  const stop = () => { relay.close(); process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  return new Promise<never>(() => {});
}
