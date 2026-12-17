// Records live actions into a replayable flow, and keeps a short log of the site's own API calls.
import type { Page, Request, Response } from 'playwright-core';
import type { Action, Step } from './engine.js';
import { currentConversation, LOCAL } from './conversation.js';
import type { DesktopStep } from './desktop.js';
import type { TargetDescriptor } from './page-scripts.js';
import { BODY_LIMIT, describeShortcut, findShortcut, isWrite } from './api-shortcut.js';
import { loadFlow, saveFlow, type Flow } from './store.js';
import { domainProblem } from './domains.js';
import { redact } from './secrets.js';

export interface ApiCall {
  id: number;
  method: string;
  url: string;
  status?: number;
  requestType?: string;
  postData?: string;
  responseType?: string;
  sample?: string;
  ms?: number;
  afterStep: number;
}

interface Recording {
  name: string;
  description: string;
  startUrl: string | null;
  steps: Step[];
  repairFrom?: number;
  base?: Flow;
  /** Recorded value of each variable, to find it again in the site's API request. */
  literals: Map<string, string>;
  /** A password went through this recording: its requests are never kept. */
  sensitive: boolean;
  /** A failed confirmation must never leave a replayable partial recording. */
  unconfirmed?: number;
  /** Write requests (POST, PUT, PATCH, DELETE) the site made during this recording. */
  writes: ApiCall[];
  /** Forms submitted by plain page navigation (POST), which no fetch/XHR capture sees. */
  formPosts: number;
  /** Write requests sent before the first action, while the first page was loading. */
  loadWrites: ApiCall[];
  /** The start URL is the page this recording opened first, not one given to fl_record_start. */
  startFromOpen: boolean;
  /** Steps came from the extension while the user performed the task: they arrive after their requests. */
  demo: boolean;
  /** Tabs the recorded actions ran in. */
  tabs: Set<Page>;
}

class Recorder {
  /** The recording in progress, whoever started it. */
  private held: Recording | null = null;
  /** The conversation that records: the steps, pages and requests of the other ones are not part of its flow. */
  private owner = LOCAL.id;
  /** The recording, for the conversation that started it only. Outside a tool call (the user's own demonstration
   * from the extension), that is the conversation without a hub. */
  private get rec(): Recording | null {
    return this.held && this.owner === currentConversation().id ? this.held : null;
  }
  private calls: ApiCall[] = [];
  private pending = new Map<Request, { call: ApiCall; t0: number }>();
  private seq = 1;
  /** Index of the step being performed: the requests it triggers are tied to it. */
  private current = 0;
  /** False until the first action of the recording: what the start page sends by itself while it loads. */
  private acted = false;
  /** Tab the recorded actions run in: requests of other tabs are not part of the flow. */
  private page: Page | null = null;

  get active() { return this.rec !== null; }

  status(): string | null {
    return this.rec ? `${this.rec.name}: ${this.rec.steps.length} steps` : null;
  }

  start(name: string, description?: string, startUrl?: string, repairFrom?: number): string {
    if (this.held && !this.rec) throw new Error(`Another conversation is recording a flow ("${this.held.name}"): one recording at a time. Try again once it has stopped.`);
    let base: Flow | undefined;
    if (repairFrom !== undefined) base = loadFlow(name);
    this.owner = currentConversation().id;
    this.held = {
      name,
      description: description || base?.description || '',
      startUrl: startUrl || base?.startUrl || null,
      steps: [],
      repairFrom,
      base,
      literals: new Map(),
      sensitive: false,
      writes: [],
      formPosts: 0,
      loadWrites: [],
      startFromOpen: false,
      demo: false,
      tabs: new Set(),
    };
    this.current = 0;
    this.acted = false;
    this.page = null;
    return `Recording "${name}" started${repairFrom !== undefined ? ` (repairing from step ${repairFrom})` : ''}. Every fl_open / fl_act / fl_desktop_act from now on is captured.`;
  }

  stop(save: boolean): string {
    if (!this.rec) throw new Error('No recording in progress.');
    const r = this.rec;
    this.held = null;
    if (!save) return 'Recording discarded.';
    if (r.unconfirmed) throw new Error('Recording discarded: a required confirmation was not recorded. Verify the outcome before continuing.');
    const steps = r.base ? [...r.base.steps.slice(0, r.repairFrom), ...r.steps] : r.steps;
    const vars = [...new Set((JSON.stringify(steps).match(/\{\{(\w+)\}\}/g) || []).map((v) => v.slice(2, -2)))];
    const now = new Date().toISOString();
    // A repaired flow mixes two recordings: its request can no longer be tied to all of its steps.
    const found = r.base
      ? (r.base.api || r.writes.length ? { reason: 'a repaired flow mixes two recordings' } : {})
      : findShortcut({
      steps,
      vars,
      literals: r.literals,
      startUrl: r.startUrl,
      // A direct replay opens the start page too, so what that page sent while loading is sent again
      // anyway. True only when the page that loaded was the start page itself, with steps in order.
      calls: r.startFromOpen && !r.demo && steps[0]?.do !== 'goto' ? r.writes : [...r.loadWrites, ...r.writes],
      tabs: r.tabs.size,
      formPosts: r.formPosts,
      sensitive: r.sensitive,
    });
    saveFlow({
      name: r.name,
      description: r.description,
      startUrl: r.startUrl,
      vars,
      steps,
      ...(found.shortcut ? { api: found.shortcut } : {}),
      createdAt: r.base?.createdAt || now,
      updatedAt: now,
      runs: r.base?.runs || 0,
    });
    const direct = found.shortcut
      ? `\nDirect API call detected: ${describeShortcut(found.shortcut)}. fl_run(direct: true) sends it without the UI steps.`
      : found.reason ? `\nNo direct API call kept: ${found.reason}.` : '';
    return `Flow "${r.name}" saved: ${steps.length} steps, variables: ${vars.join(', ') || 'none'}.${direct}`;
  }

  onOpen(url: string) {
    if (this.rec && this.rec.steps.length === 0 && !this.rec.startUrl) { this.rec.startUrl = url; this.rec.startFromOpen = true; }
    else if (this.rec) this.rec.steps.push({ do: 'goto', url });
    if (this.rec) this.current = Math.max(0, this.rec.steps.length - 1);
  }

  /** Called before an action runs, so the requests it triggers are tied to its step. */
  beginAction(page: Page, needsConfirmation = false) {
    if (!this.rec) return;
    if (needsConfirmation) this.rec.unconfirmed = (this.rec.unconfirmed ?? 0) + 1;
    this.current = this.rec.steps.length;
    this.acted = true;
    this.page = page;
    this.rec.tabs.add(page);
  }

  addStep(_page: Page, step: Step) {
    if (this.rec) this.rec.steps.push(step);
  }

  /** A step on a native desktop app (fl_desktop_act), stored with its element fingerprint. */
  addDesktopStep(step: DesktopStep) {
    if (this.rec) this.rec.steps.push({ do: 'desktop', desktop: step });
  }

  /** Returns a warning when a value was deliberately not recorded. */
  addElementStep(_page: Page, a: Action, target: TargetDescriptor, toTarget?: TargetDescriptor): string | null {
    if (!this.rec) return null;
    if (target.type === 'password') {
      this.rec.sensitive = true;
      return 'password NOT recorded (keep the session logged in instead)';
    }
    const step: Step = { do: a.do, target, ...(toTarget ? { toTarget } : {}) };
    let warning: string | null = null;
    if (a.files) {
      if (a.var && a.files.length === 1) step.files = [`{{${a.var}}}`];
      else {
        step.files = a.files;
        if (a.var) warning = `var "${a.var}" ignored: a file variable needs exactly one file`;
      }
    } else if (a.value !== undefined) {
      step.value = a.var ? `{{${a.var}}}` : a.value;
      if (a.var) this.rec.literals.set(a.var, a.value);
    }
    if (a.key) step.key = a.key;
    if (a.readyText) {
      step.readyText = a.readyText;
      if (this.rec.unconfirmed) this.rec.unconfirmed--;
    }
    this.rec.steps.push(step);
    return warning;
  }

  /** A step captured by the extension while the user performs the task by hand. */
  addDemoStep(step: Step) {
    if (!this.rec || !step || !step.do) return;
    if (step.target?.type === 'password') {
      this.rec.sensitive = true;
      return;
    }
    this.rec.demo = true;
    const last = this.rec.steps.at(-1);
    // Typing produces several change events on the same field: keep only the final value.
    if (step.do === 'fill' && last?.do === 'fill' && JSON.stringify(last.target) === JSON.stringify(step.target)) {
      last.value = step.value;
      return;
    }
    this.rec.steps.push({ do: step.do, target: step.target, value: step.value, key: step.key });
    this.current = this.rec.steps.length - 1;
  }

  /** True when the request comes from the tab being recorded, or when its tab cannot be told (no action yet, service worker). */
  private fromRecordedTab(r: Request): boolean {
    if (!this.page) return true;
    try { return r.frame().page() === this.page; } catch { return true; }
  }

  /** The conversation whose tab sent each captured request. */
  private callOwner = new Map<number, string>();

  /** The conversation driving a page, told by the engine (which imports this module). */
  pageOwner: (page: Page) => string | undefined = () => undefined;

  /**
   * The recording a request belongs to: the one in progress, when the request's tab is driven by the conversation
   * that records. A page event runs outside any tool call, so the tab says whose it is, not the call.
   */
  private recOf(r: Request): Recording | null {
    if (!this.held) return null;
    let page: Page | null = null;
    try { page = r.frame().page(); } catch { /* a service worker: no tab */ }
    return page && (this.pageOwner(page) ?? LOCAL.id) !== this.owner ? null : this.held;
  }

  onRequest(r: Request) {
    const type = r.resourceType();
    const rec = this.recOf(r);
    if (rec && type === 'document' && r.method().toUpperCase() !== 'GET') rec.formPosts++;
    if (type !== 'fetch' && type !== 'xhr') return;
    const headers = r.headers();
    const call: ApiCall = {
      id: this.seq++,
      method: r.method(),
      url: r.url(),
      requestType: headers['content-type'],
      postData: r.postData()?.slice(0, BODY_LIMIT) || undefined,
      afterStep: rec ? this.current : -1,
    };
    if (rec && isWrite(call) && this.fromRecordedTab(r)) {
      (!this.acted && rec.steps.length === 0 ? rec.loadWrites : rec.writes).push(call);
    }
    this.pending.set(r, { call, t0: Date.now() });
    this.calls.push(call);
    let from: Page | null = null;
    try { from = r.frame().page(); } catch { /* a service worker: no tab */ }
    this.callOwner.set(call.id, (from && this.pageOwner(from)) || LOCAL.id);
    if (this.calls.length > 200) this.callOwner.delete(this.calls.shift()!.id);
  }

  async onResponse(res: Response) {
    const p = this.pending.get(res.request());
    if (!p) return;
    this.pending.delete(res.request());
    p.call.status = res.status();
    p.call.ms = Date.now() - p.t0;
    p.call.responseType = res.headers()['content-type'];
    if (p.call.responseType?.includes('json')) {
      p.call.sample = redact(await res.text().catch(() => '')).slice(0, 300);
    }
  }

  apiCalls(filter?: string, limit = 30): string {
    const me = currentConversation().id;
    const list = this.calls
      // The requests of this conversation's tabs only: the other conversations' are theirs.
      .filter((c) => (this.callOwner.get(c.id) ?? LOCAL.id) === me)
      // Requests to sites outside the user's list are not shown: their bodies and answers belong to those sites.
      .filter((c) => !domainProblem(c.url))
      .filter((c) => !filter || c.url.includes(filter))
      .filter((c) => !/\.(js|css|png|jpe?g|svg|woff2?)(\?|$)/.test(c.url))
      .slice(-limit);
    if (!list.length) return 'No API calls captured yet (fetch/XHR).';
    return list
      .map((c) => `#${c.id} ${c.method} ${c.status ?? '...'} ${c.ms ?? '?'}ms ${c.url.slice(0, 160)}` +
        // Masked before being cut: a cut password would no longer be recognized.
        (c.postData ? `\n   body: ${redact(c.postData).slice(0, 200)}` : '') +
        (c.sample ? `\n   json: ${redact(c.sample).slice(0, 200)}` : ''))
      .join('\n');
  }

  getCall(id: number): ApiCall | undefined {
    return this.calls.find((c) => c.id === id);
  }
}

export const recorder = new Recorder();
