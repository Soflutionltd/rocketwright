// Browser connections. The dedicated browser ("agent") depends on the mode:
//  - attach (default): connect over CDP to a dedicated Chrome for Testing that keeps your logged-in sessions.
//    On macOS Rocketwright finds it, starts it with a local debugging port, and refuses any other browser.
//  - launch: start its own Chromium with a persistent profile (servers, CI, headless).
//  - extension: no dedicated browser, only the browsers below.
// In every mode, the user's own browsers where the Rocketwright extension is installed are reachable by
// name ("brave", "brave-ideekdo", "chrome"...) through the shared relay daemon, several at once, and from
// several Rocketwright processes (one per conversation) at the same time.
import type { BrowserInfo } from './relay-protocol.js';
import { chromium, type Browser, type BrowserContext } from 'playwright-core';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join, resolve } from 'node:path';
import { config } from './config.js';
import { loadToken } from './auth.js';
import { macosAppsSync } from './macos-apps.js';
import { dataDirInUse, EXTENSION_STORE_URL, extensionDir, extensionInstall, matchProfiles, openProfile, profileOpen, profileReadProblems, profileSettingProblems, type LocalProfile } from './profiles.js';
import { slug } from './relay-protocol.js';
import { getRelayClient, relayClient, type RelayClient } from './relay-client.js';
import { VERSION } from './version.js';
import { currentConversation } from './conversation.js';
import { startCdpFilter, type CdpFilter } from './cdp-filter.js';
import { launchTestBrowser, serveFolder, type ServedFolder, type TestBrowser } from './test-browser.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function chromeForTestingPath(): string | null {
  if (config.chromePath) return config.chromePath;
  if (platform() !== 'darwin') return null;
  const roots = [join(homedir(), 'Applications/ResearchBrowser/chrome'), join(homedir(), '.cache/puppeteer/chrome'), join(homedir(), 'chrome')];
  for (const base of roots) {
    if (!existsSync(base)) continue;
    const versions = readdirSync(base)
      .filter((d) => d.startsWith('mac'))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const v of versions) {
      for (const arch of ['chrome-mac-arm64', 'chrome-mac-x64']) {
        const p = join(base, v, arch, 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
        if (existsSync(p)) return p;
      }
    }
  }
  const app = '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
  return existsSync(app) ? app : null;
}

async function cdpVersion(): Promise<Record<string, string> | null> {
  try {
    const r = await fetch(`${config.cdpUrl}/json/version`, { signal: AbortSignal.timeout(800) });
    return r.ok ? ((await r.json()) as Record<string, string>) : null;
  } catch {
    return null;
  }
}

/** Safety: only ever drive the dedicated automation browser, never a personal one. */
function assertDedicatedBrowser(version: Record<string, string>) {
  if (config.allowAnyBrowser) return;
  const ua = `${version['Browser'] ?? ''} ${version['User-Agent'] ?? ''}`;
  if (/brave|edg\/|opr\//i.test(ua)) throw new Error('Refusing to attach: the debugging port belongs to a personal browser.');
  if (platform() === 'darwin' && config.cdpUrl.includes('127.0.0.1')) {
    try {
      const pid = execFileSync('lsof', ['-nP', `-iTCP:${config.port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' }).trim().split('\n')[0];
      const cmd = pid ? execFileSync('ps', ['-o', 'command=', '-p', pid], { encoding: 'utf8' }) : '';
      const ownsDedicatedProfile = !!config.dedicatedProfile && cmd.includes(`--user-data-dir=${config.dedicatedProfile}`);
      if (!cmd.includes('Google Chrome for Testing') && !ownsDedicatedProfile) {
        throw new Error(`Refusing to attach: port ${config.port} is not owned by Chrome for Testing or by ROCKETWRIGHT_DEDICATED_PROFILE (set ROCKETWRIGHT_ALLOW_ANY_BROWSER=1 to override).`);
      }
    } catch (e) {
      if (e instanceof Error && e.message.startsWith('Refusing')) throw e;
    }
  }
}

function cftRunning(): boolean {
  try {
    execFileSync('pgrep', ['-f', 'Contents/MacOS/Google Chrome for Testing$']);
    return true;
  } catch {
    return false;
  }
}

async function startChromeForTesting() {
  const bin = chromeForTestingPath();
  if (!bin) throw new Error('No browser reachable on the debugging port and Chrome for Testing not found (set ROCKETWRIGHT_CHROME or ROCKETWRIGHT_CDP_URL).');
  if (platform() === 'darwin' && cftRunning()) {
    // Already open without a debugging port: restart it gracefully, tabs are restored.
    try {
      macosAppsSync('quit', 'com.google.chrome.for.testing');
    } catch { /* ignore */ }
    for (let i = 0; i < 50 && cftRunning(); i++) await sleep(200);
  }
  const child = spawn(bin, [
    `--remote-debugging-port=${config.port}`,
    '--remote-debugging-address=127.0.0.1',
    '--restore-last-session',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=OmniboxEverywhere',
  ], { detached: true, stdio: 'ignore' });
  child.unref();
  for (let i = 0; i < 75; i++) {
    if (await cdpVersion()) return;
    await sleep(200);
  }
  throw new Error('Chrome for Testing did not open its debugging port in time.');
}

/** A browser Rocketwright drives: the dedicated one ("agent") or a user browser through the extension. */
export interface Driven {
  name: string;
  ctx: BrowserContext;
  /** CDP-attached browser handle, null in launch mode. */
  browser: Browser | null;
  viaExtension: boolean;
}

/** Name of the dedicated automation browser (attach or launch mode). */
export const AGENT = 'agent';

/** Name of the throwaway test browser: empty profile, extensions loaded from folders (see test-browser.ts). */
export const TEST = 'test';

const driven = new Map<string, Promise<Driven>>();
/** Extension connections being opened, by requested name. */
const connecting = new Map<string, Promise<Driven>>();
let filter: CdpFilter | null = null;

async function connectExtension(name: string | undefined, launch: boolean): Promise<Driven> {
  const relay = relayClient(loadToken(), VERSION);
  if (!relay) throw new Error('The extension relay is turned off (ROCKETWRIGHT_RELAY=off).');
  const found = await findOrOpen(relay, name, launch);
  const { key, cdpUrl } = await relay.open(found.key);
  const browser = await chromium.connectOverCDP(cdpUrl, { timeout: 15000 });
  // Only its own entry: a connection replaced after the browser was quit must not drop the new one.
  browser.on('disconnected', () => { void driven.get(key)?.then((d) => { if (d.browser === browser) driven.delete(key); }, () => {}); });
  const ctx = browser.contexts()[0];
  if (!ctx) throw new Error(`${key}: the extension exposes no context.`);
  return { name: key, ctx, browser, viaExtension: true };
}

/** Why the extension of this profile is not connected, as far as its browser's files tell, for a person to fix. */
export function whyNotConnected(profile: LocalProfile): string {
  const ext = extensionInstall(profile);
  const page = `${profile.brand}://extensions`;
  const dir = extensionDir();
  switch (ext.status) {
    case 'moved':
      return `its Rocketwright extension was loaded unpacked from ${ext.path}, a folder that no longer holds it (moved or renamed). ` +
        `In ${page}, remove that copy and use "Load unpacked" on ${dir}, or install it from the Chrome Web Store: ${EXTENSION_STORE_URL}`;
    case 'disabled':
      return `its Rocketwright extension is turned off in ${page}: the user turns it back on there.`;
    case 'missing':
      return `the Rocketwright extension is not installed in this profile: the user installs it from ${EXTENSION_STORE_URL} (or "Load unpacked" on ${dir} in ${page}).`;
    case 'unknown':
      return `Rocketwright cannot read this profile's extension settings. Likely causes: the Rocketwright extension is not installed or turned off (${page}), ` +
        `its site access is set to "On click" (Details, Site access: "On all sites"), or it was loaded unpacked from a folder that moved (it must be ${dir}).`;
    case 'ok':
      return `the extension looks installed and on. Likely causes: its site access is set to "On click" (${page}, Details, Site access: "On all sites"), ` +
        `or it is not paired: the user opens its popup, which must show "Connected to Rocketwright" with a green dot (Connect otherwise). ` +
        `If it was loaded unpacked, the folder must be ${dir}.`;
  }
}

/**
 * A connected browser by name. launch (fl_open, by default): a browser profile of this computer that is not open is
 * opened in the background, with the extension of this installation loaded. A profile that is open but whose
 * extension is not connected is never restarted (the user's work would be lost): the call fails and says why.
 */
/**
 * A browser the relay still lists while its extension is away, though the browser itself is no longer running: the
 * user quit it. (An extension away in a browser that runs is its service worker restarting: it comes back.)
 */
function wasQuit(b: BrowserInfo): boolean {
  if (!b.away) return false;
  const profiles = matchProfiles(b.key);
  return profiles.length === 1 && !profileOpen(profiles[0]!);
}

/**
 * Why a browser's profile list cannot be read, and what lifts it. A sandbox rule is not the only cause: macOS keeps
 * every other app out of a browser's data folder ("System Policy" in the system log), whatever the sandbox allows.
 */
export const UNREADABLE_PROFILES = 'macOS keeps other apps out of a browser\'s data folder: only the app that starts Rocketwright, given Full Disk Access '
  + '(System Settings, Privacy & Security), may read its "Local State" file, which a sandbox must also allow (McpHub: "allowRead"). '
  + 'Without it, the user names the open browser in the Rocketwright extension popup (e.g. "Soflution"): fl_open then finds it as "<brand>-<name>" while it is open.';

async function findOrOpen(relay: RelayClient, name: string | undefined, launch: boolean) {
  await relay.ensure();
  const connected = name ? relay.matching(name) : [];
  if (connected.length > 1) throw new Error(`Several browsers answer to "${name}": ${connected.map((b) => b.key).join(', ')}. Use one of these names.`);
  const now = relay.find(name);
  // Its browser was quit: the relay still keeps it for a minute, but nothing will answer until it is opened again.
  const quit = !!now && !!name && wasQuit(now);
  if ((now && !quit) || !name) return now ?? relay.waitFor(name, config.extensionWaitMs);
  const live = (ms: number) => (quit ? relay.waitForLive(name, ms) : relay.waitFor(name, ms));
  const matches = matchProfiles(quit ? now!.key : name);
  if (matches.length > 1) {
    throw new Error(`Several profiles are called "${name}": ${matches.map((p) => `${p.brand}-${p.name}`).join(', ')}. Name the browser too, e.g. "${matches[0]!.brand} ${matches[0]!.name}".`);
  }
  const profile = matches[0];
  if (!profile) {
    // An entry of profiles.json for this name that is not filled in: say what to write, rather than wait.
    const unfinished = profileSettingProblems().find((p) => p.key === '*' || slug(p.key) === slug(name) || slug(p.key).endsWith(`-${slug(name)}`));
    if (unfinished && !relay.find(name)) throw new Error(`Browser "${name}" cannot be opened yet: ${unfinished.problem}.${openFoldersHint(name)}`);
    return relay.waitFor(name, config.extensionWaitMs).catch((e: Error) => {
      // A browser whose profiles this process may not read cannot be opened by name: say so rather than nothing.
      const problems = profileReadProblems();
      if (!problems.length) throw e;
      throw new Error(`${e.message} No profile called "${name}" was found, and the profile list of these browsers cannot be read: ${problems.join(', ')}. ${UNREADABLE_PROFILES}`);
    });
  }
  const open = profileOpen(profile);
  // Open but still reconnecting (the extension retries every 30 s after Rocketwright restarts): give it that time.
  const soon = await live(open ? config.extensionWaitMs : Math.min(3000, config.extensionWaitMs)).catch(() => null);
  if (soon) return soon;
  const others = relay.connectedNames();
  const where = profile.separate ? ` (its own instance, ${profile.dataDir})` : '';
  const alternatives = others.length
    ? ` Browsers connected right now: ${others.join(', ')}. Use one of them only if the user agrees.`
    : ' No user browser is connected right now; the dedicated "agent" browser is available.';
  // A separate instance that runs is open whatever is asked: launching it again would only reach the same process.
  // An open profile is never launched again, whatever launch says: that would open a second window next to the user's.
  if (open || (profile.separate && dataDirInUse(profile.dataDir))) {
    throw new Error(`${profile.brand} profile "${profile.name}"${where} is open, but its Rocketwright extension is not connected. Nothing was opened or restarted: ${whyNotConnected(profile)}${alternatives}`);
  }
  if (!launch) {
    throw new Error(
      `${profile.brand} profile "${profile.name}"${where} is not open, and this call does not open browsers (launch:false). ` +
        `fl_open without launch:false opens it in the background, with the Rocketwright extension of this installation loaded (${extensionDir()}). ` +
        `If its extension still does not connect once open: ${whyNotConnected(profile)}${alternatives}`
    );
  }
  // A profile from profiles.json: its browser's files cannot be read, so the extension that shows up after the launch
  // (a new connection, or a new window of a connected browser) is that profile's, and gets its name.
  const before = profile.configured ? await windowsOf(relay, profile.brand) : null;
  try {
    await openProfile(profile);
  } catch (e) {
    throw new Error(`Could not open ${profile.brand} profile "${profile.name}"${where}: ${(e as Error).message}${launchHint(e as NodeJS.ErrnoException)}`);
  }
  const deadline = Date.now() + Math.max(config.extensionWaitMs, 45000);
  if (before) await nameOpened(relay, name, profile, before, deadline);
  try {
    return await live(Math.max(1000, deadline - Date.now()));
  } catch {
    throw new Error(`Opened ${profile.brand} profile "${profile.name}"${where} with the Rocketwright extension loaded, but it did not connect: ${whyNotConnected(profile)}${alternatives}`);
  }
}

/** The windows of each connected browser of this brand, by its name: what a launch is compared with. */
async function windowsOf(relay: RelayClient, brand: string): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  for (const b of relay.browsers) {
    if (b.away || (b.key !== brand && !b.key.startsWith(`${brand}-`))) continue;
    try {
      const tabs = await relay.request('tabs', { key: b.key }, 5000) as { window: number; windowKey?: string }[];
      out.set(b.key, new Set(tabs.map((t) => t.windowKey || String(t.window))));
    } catch {
      out.set(b.key, new Set());
    }
  }
  return out;
}

/**
 * After Rocketwright opened a profile of profiles.json: the one browser of that brand that connected since, unnamed,
 * or that shows a window it did not have, runs that profile. The relay gives it the profile's name, kept for its next
 * connections. Two such browsers at once: nothing is named, rather than the wrong one.
 */
async function nameOpened(relay: RelayClient, name: string, profile: LocalProfile, before: Map<string, Set<string>>, deadline: number): Promise<void> {
  while (Date.now() < deadline) {
    const now = relay.find(name);
    if (now && !now.away) return;
    const after = await windowsOf(relay, profile.brand);
    const found: string[] = [];
    for (const [key, windows] of after) {
      const info = relay.browsers.find((b) => b.key === key);
      if (!info || info.label || (info.profile && slug(info.profile) !== slug(profile.name))) continue;
      const was = before.get(key);
      if (was ? [...windows].some((w) => !was.has(w)) : !info.profile) found.push(key);
    }
    if (found.length > 1) {
      throw new Error(`Opened ${profile.brand} profile "${profile.name}", but ${found.join(' and ')} both changed at that moment: none was named "${profile.brand}-${slug(profile.name)}". Close the window opened by mistake, then fl_open again.`);
    }
    if (found.length === 1) {
      await relay.request('nameBrowser', { key: found[0], profile: profile.name }, 5000).catch((e: Error) => {
        throw new Error(`Opened ${profile.brand} profile "${profile.name}" (connected as ${found[0]}), but it could not be named: ${/Unknown method nameBrowser/.test(e.message) ? 'the Rocketwright relay is older than this Rocketwright; it is replaced once no other agent uses it' : e.message}`);
      });
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** The profile folders the running browser of that name has open (lsof reads no file, only what the process holds). */
function openFoldersHint(name: string): string {
  if (platform() !== 'darwin') return '';
  const brand = slug(name).split('-')[0];
  const app = brand === 'brave' ? 'Brave Browser' : brand === 'edge' ? 'Microsoft Edge' : brand === 'chrome' ? 'Google Chrome' : '';
  if (!app) return '';
  try {
    const out = execFileSync('/usr/sbin/lsof', ['-Fn', '-c', app], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    const dirs = [...new Set([...out.matchAll(/^n.*?\/Application Support\/[^\n]*?\/((?:Default|Profile \d+|Guest Profile))\//gm)].map((m) => m[1]!))];
    return dirs.length ? ` ${app} has these profile folders open right now: ${dirs.join(', ')}.` : '';
  } catch {
    return '';
  }
}

/** Why spawning open was refused: a sandbox around Rocketwright (McpHub "shield" forbids /usr/bin/open by default). */
function launchHint(e: NodeJS.ErrnoException): string {
  if (e.code !== 'EPERM' && e.code !== 'EACCES') return '';
  return '. Rocketwright runs in a sandbox that forbids launching applications (/usr/bin/open). In McpHub, give the rocketwright server a "launch" list naming this browser ' +
    '(McpHub then opens it for Rocketwright, and nothing else), or add "allowExec": ["open"] to its sandbox, then restart it. ' +
    'Until then the user opens the browser, and its extension connects by itself.';
}

async function connectAgent(): Promise<Driven> {
  if (config.mode === 'launch') {
    const ctx = await chromium.launchPersistentContext(config.profileDir, {
      headless: config.headless,
      executablePath: config.chromePath || undefined,
      viewport: { width: 1280, height: 860 },
      acceptDownloads: true,
    });
    ctx.on('close', () => { driven.delete(AGENT); });
    return { name: AGENT, ctx, browser: null, viaExtension: false };
  }
  let version = await cdpVersion();
  if (!version) {
    if (config.cdpUrlExplicit) throw new Error(`No browser reachable at ${config.cdpUrl}.`);
    await startChromeForTesting();
    version = await cdpVersion();
  }
  if (!version) throw new Error('Browser unreachable.');
  assertDedicatedBrowser(version);
  // Go through a local filter that hides Chrome's own UI targets, which make connectOverCDP hang.
  const wsUrl = version['webSocketDebuggerUrl'];
  filter?.close();
  filter = wsUrl ? await startCdpFilter(wsUrl) : null;
  const browser = await chromium.connectOverCDP(filter ? filter.url : config.cdpUrl, { timeout: 15000 });
  browser.on('disconnected', () => { driven.delete(AGENT); });
  const ctx = browser.contexts()[0];
  if (!ctx) throw new Error('Connected browser exposes no context.');
  return { name: AGENT, ctx, browser, viaExtension: false };
}

/**
 * The browser to drive. name: "agent" for the dedicated browser, or a connected extension browser
 * ("brave", "chrome", "edge"...). Without a name: the dedicated browser, or in extension mode the first
 * connected browser. launch: a profile of this computer that is not open may be opened (see findOrOpen).
 */
export async function getDriven(name?: string, o: { launch?: boolean; extensions?: string[] } = {}): Promise<Driven> {
  const wanted = name?.trim().toLowerCase() || (config.mode === 'extension' ? undefined : AGENT);
  if (wanted === TEST) return testDriven(o.extensions);
  if (o.extensions) throw new Error('extensions apply to the test browser only (browser:"test").');
  if (wanted === AGENT) {
    if (config.mode === 'extension') throw new Error('Mode is "extension": there is no dedicated browser. Name a connected browser (see fl_extension).');
    if (!driven.has(AGENT)) driven.set(AGENT, connectAgent().catch((e) => { driven.delete(AGENT); throw e; }));
    return driven.get(AGENT)!;
  }
  // "Soflution", "brave" or no name at all: look the connection up under the browser's real name.
  const known = getRelayClient()?.find(wanted);
  const key = known?.key ?? wanted;
  if (key && driven.has(key)) {
    if (!known || !wasQuit(known)) return driven.get(key)!;
    // The browser was quit since: its connection leads nowhere. Opened again below, when the call may open it.
    void driven.get(key)!.then((d) => d.browser?.close(), () => {});
    driven.delete(key);
  }
  const request = key ?? '';
  // Calls made at the same time for the same browser share one connection.
  if (!connecting.has(request)) {
    connecting.set(request, connectExtension(wanted, !!o.launch).then((d) => {
      if (!driven.has(d.name)) driven.set(d.name, Promise.resolve(d));
      return d;
    }).finally(() => connecting.delete(request)));
  }
  const settled = await connecting.get(request)!;
  return driven.get(settled.name)!;
}

let test: { extensions: string; browser: TestBrowser; owner: string } | null = null;

/** Workers are shared by every page of the profile. A tab alone does not grant access to them. */
export function ownsTestExtensions(ctx: BrowserContext): boolean {
  return test?.browser.ctx === ctx && test.owner === currentConversation().id && test.browser.extensions.length > 0;
}

export function singleTestExtension(ctx: BrowserContext): string | undefined {
  if (!ownsTestExtensions(ctx) || test?.browser.extensions.length !== 1) return undefined;
  return test.browser.extensions[0];
}

let testStarting: Promise<Driven> | null = null;
const served = new Map<string, Promise<ServedFolder>>();

/**
 * The test browser, started on first use. extensions: the folders it must load; a test browser already running
 * with other extensions is closed and a new one started (its tabs are lost). Without extensions: the one running,
 * or a new one without any extension.
 */
async function testDriven(extensions: string[] | undefined): Promise<Driven> {
  if (testStarting) await testStarting.catch(() => {});
  const key = extensions ? JSON.stringify(extensions.map((e) => resolve(e))) : null;
  if (test && (key === null || key === test.extensions) && driven.has(TEST)) return driven.get(TEST)!;
  if (test) {
    const old = test;
    test = null;
    driven.delete(TEST);
    await old.browser.close();
  }
  testStarting = launchTestBrowser({ extensions: extensions ?? [], headless: config.headless }).then((browser) => {
    test = { extensions: JSON.stringify(browser.extensions), browser, owner: currentConversation().id };
    browser.ctx.on('close', () => { if (test?.browser === browser) { test = null; driven.delete(TEST); } });
    return { name: TEST, ctx: browser.ctx, browser: null, viaExtension: false };
  });
  try {
    const d = await testStarting;
    driven.set(TEST, Promise.resolve(d));
    return d;
  } finally {
    testStarting = null;
  }
}

/** The address a folder is served at for the test browser (started on first use, kept until Rocketwright stops). */
export async function servedOrigin(folder: string): Promise<string> {
  const dir = resolve(folder);
  if (!served.has(dir)) served.set(dir, serveFolder(dir).catch((e) => { served.delete(dir); throw e; }));
  return (await served.get(dir)!).origin;
}

export async function shutdown() {
  if (test) await test.browser.close();
  test = null;
  for (const s of served.values()) await s.then((f) => f.close(), () => {});
  served.clear();
  const agent = driven.get(AGENT);
  if (config.mode === 'launch' && agent) {
    const d = await agent.catch(() => null);
    await d?.ctx.close().catch(() => {});
  }
  driven.clear();
}
