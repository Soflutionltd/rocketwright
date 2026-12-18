// Rocketwright extension service worker.
// Connects to the local Rocketwright relay (ws://127.0.0.1:<port>/extension) and executes CDP commands
// on tabs with chrome.debugger. Only tabs opened by the agent, or taken over by it, are attached.
const VERSION = chrome.runtime.getManifest().version;
// Tabs driven through chrome.debugger. The browser keeps them attached when it restarts this service
// worker, so the set lives in session storage too and is read back at startup.
const attached = new Set();
const saveAttached = () => chrome.storage.session.set({ attachedTabs: [...attached] });
const restored = (async () => {
  const { attachedTabs = [] } = await chrome.storage.session.get('attachedTabs');
  const live = new Set((await chrome.debugger.getTargets()).filter((t) => t.attached && typeof t.tabId === 'number').map((t) => t.tabId));
  for (const tabId of attachedTabs) if (live.has(tabId)) attached.add(tabId);
  await saveAttached();
})();
// After this long without the relay, the tabs are released: the debugging bar goes away.
const RELAY_GRACE_MS = 60 * 1000;
let ws = null;
let pingTimer = null;
let reqSeq = 1;
const demoWaiters = new Map();

const store = {
  get: (k) => chrome.storage.local.get(k),
  set: (o) => chrome.storage.local.set(o),
};
// Settings, token and history are for this extension's own pages only, never for its scripts inside web pages.
// When the browser cannot restrict it, password filling stays refused (see fillPolicy).
const storageProtected = chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).then(() => true, () => false);

// The recording tab's content script asks again whether it records (it cannot read the storage).
const notifyRecording = (tabId) => chrome.tabs.sendMessage(tabId, { type: 'recordingChanged' }).catch(() => {});

async function setStatus(status, detail = '') {
  await store.set({ status, statusDetail: detail });
  refreshBadge();
}

// Hiding the number leaves the full address in the tooltip. Recording always shows REC.
let badgeRevision = 0;
async function refreshBadge() {
  const revision = ++badgeRevision;
  const { status, recording, showTabNumber = true } = await store.get(['status', 'recording', 'showTabNumber']);
  const connected = status === 'connected' && !recording;
  const tabs = await chrome.tabs.query({});
  const wins = connected ? new Map((await windowNames()).map((w) => [w.id, w])) : new Map();
  const { tabNumbers: numbers = {} } = connected ? await chrome.storage.session.get('tabNumbers') : {};
  const browser = connected ? await browserName() : '';
  // The setting or recording state may have changed while we looked up the windows.
  if (revision !== badgeRevision) return;
  for (const t of tabs) {
    const w = wins.get(t.windowId);
    const n = connected && numbers[t.id] ? String(numbers[t.id]) : null;
    const win = w && WINDOW_KEY.test(w.key) ? `window ${w.key.slice(1)}` : '';
    // null: this tab shows the badge of the whole browser again.
    chrome.action.setBadgeText({ tabId: t.id, text: showTabNumber ? n : null }).catch(() => {});
    // setTitle takes no null (Chrome throws before the promise): the manifest's title stands for the default.
    const title = n ? `Rocketwright: ${[browser, win, `tab ${n}`].filter(Boolean).join(' › ')}` : chrome.runtime.getManifest().action.default_title;
    chrome.action.setTitle({ tabId: t.id, title }).catch(() => {});
  }
  if (recording) {
    chrome.action.setBadgeBackgroundColor({ color: '#E5262B' });
    chrome.action.setBadgeText({ text: 'REC' });
  } else if (connected && showTabNumber) {
    chrome.action.setBadgeBackgroundColor({ color: '#FF6A1A' });
    chrome.action.setBadgeText({ text: 'ON' });
  } else {
    chrome.action.setBadgeText({ text: '' });
  }
}

// Chrome forgets a tab's badge on navigation. Group bursts of changes into one refresh.
let badgeSoon = null;
function refreshBadgeSoon() {
  if (badgeSoon) return;
  badgeSoon = setTimeout(() => { badgeSoon = null; refreshBadge(); }, 200);
}
chrome.tabs.onCreated.addListener(refreshBadgeSoon);
chrome.tabs.onAttached.addListener(refreshBadgeSoon);
chrome.tabs.onUpdated.addListener((_tabId, change) => { if (change.status) refreshBadgeSoon(); });

// ---- Tab numbers ------------------------------------------------------------------------------------
// Each tab's number is its position from the left in its window. The relay needs the order
// even when the user has hidden the numbers on the icon.
let numbersSoon = null;
function sendTabsSoon() {
  if (numbersSoon) return;
  numbersSoon = setTimeout(async () => {
    numbersSoon = null;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    // In the order the user sees them: window by window (W1, W2..., other windows last), each from left to right.
    const place = new Map((await windowNames()).map((w) => [w.id, WINDOW_KEY.test(w.key) ? Number(w.key.slice(1)) : Infinity]));
    const rank = (t) => place.get(t.windowId) ?? Infinity;
    const tabs = (await chrome.tabs.query({}))
      .sort((a, b) => rank(a) - rank(b) || a.windowId - b.windowId || a.index - b.index)
      .map((t) => ({ tabId: t.id, window: t.windowId }));
    send({ type: 'tabs', tabs });
  }, 300);
}
chrome.tabs.onCreated.addListener(sendTabsSoon);
chrome.tabs.onRemoved.addListener(sendTabsSoon);
chrome.tabs.onReplaced.addListener(sendTabsSoon);
chrome.tabs.onMoved.addListener(sendTabsSoon);
chrome.tabs.onAttached.addListener(sendTabsSoon);
chrome.tabs.onDetached.addListener(sendTabsSoon);

/** The browser as people call it: the name the user gave it, else its profile's, else Rocketwright's ("Brave 2"). */
async function browserName() {
  const { label = '', profileName = '', name = '' } = await store.get(['label', 'profileName', 'name']);
  const spoken = String(name).split('-').filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  return String(label || profileName || spoken).replace(/\s+/g, ' ').trim();
}

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.showTabNumber) refreshBadge();
  if (changes.guardrailModes) send({ type: 'guardrails' });
});

const HOST_NAME = 'com.soflution.flintrail';

// Ask the local Rocketwright for its token through native messaging. The browser only starts the host
// for this extension's ID, so no other extension or web page can read the token this way.
async function pair() {
  // The Chrome Web Store build declares native messaging as optional, granted when the user clicks
  // Connect: without it, pairing is skipped and the pasted token is the way in.
  if (!await chrome.permissions.contains({ permissions: ['nativeMessaging'] })) return false;
  try {
    const r = await chrome.runtime.sendNativeMessage(HOST_NAME, { type: 'pair' });
    if (r?.type !== 'paired' || !r.token) return false;
    await store.set({ token: r.token, port: Number(r.port) || 8932, paired: true });
    return true;
  } catch {
    return false; // Rocketwright never ran on this computer, or pairing is turned off: manual token still works.
  }
}

// The name of the browser profile this extension runs in ("Soflution"), asked of the pairing host: started by
// the browser, it may read the browser's profile files when the relay may not. Empty when it cannot tell.
async function profileName(instance) {
  if (!await chrome.permissions.contains({ permissions: ['nativeMessaging'] })) return '';
  try {
    const r = await chrome.runtime.sendNativeMessage(HOST_NAME, { type: 'profile', instance });
    return r?.type === 'profile' ? String(r.name || '').slice(0, 60) : '';
  } catch {
    return '';
  }
}

// Whether the relay listens, asked of the pairing host: a WebSocket to a closed port is logged by the browser as an
// error on the extension's page, which no code can stop, every 30 s while no agent runs. null when the host cannot
// tell (no native messaging, or a host from before 2.3.1): the WebSocket is tried as before.
async function relayListening(port) {
  if (!await chrome.permissions.contains({ permissions: ['nativeMessaging'] })) return null;
  try {
    const r = await chrome.runtime.sendNativeMessage(HOST_NAME, { type: 'relay', port });
    return r?.type === 'relay' ? r.up === true : null;
  } catch {
    return null;
  }
}

// Stable per-browser id, so a reconnecting browser keeps its name on the Rocketwright side.
async function instanceId() {
  const { instance } = await store.get('instance');
  if (instance) return instance;
  const fresh = crypto.randomUUID();
  await store.set({ instance: fresh });
  return fresh;
}

// One connection attempt at a time: install, startup and the alarm can all fire together, and two
// parallel attempts would open two sockets that answer each other's requests.
let connecting = null;
function connect() {
  if (!connecting) connecting = openConnection().finally(() => { connecting = null; });
  return connecting;
}

async function hmac(key, message) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function openConnection() {
  await restored;
  let { token } = await store.get('token');
  if (!token && await pair()) ({ token } = await store.get('token'));
  if (!token) {
    const canPair = await chrome.permissions.contains({ permissions: ['nativeMessaging'] });
    await setStatus('idle', canPair
      ? 'Start Rocketwright once on this computer, or paste the token from ~/.rocketwright/token'
      : 'Click Connect to pair with Rocketwright, or paste the token from ~/.rocketwright/token');
    return;
  }
  const { port = 8932, label = '' } = await store.get(['port', 'label']);
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  if (await relayListening(port) === false) {
    await setStatus('disconnected', 'Rocketwright is not running (it starts with your agent).');
    retrySoon();
    return;
  }
  const instance = await instanceId();
  const profile = await profileName(instance);
  const cnonce = crypto.randomUUID();
  let welcomed = false;
  await setStatus('connecting');
  const sock = new WebSocket(`ws://127.0.0.1:${port}/extension`);
  ws = sock;
  // The relay sends a challenge: answer with an HMAC of it, so the token itself never travels, then check
  // that the relay knows the token too before obeying it.
  sock.onmessage = async (ev) => {
    const m = JSON.parse(ev.data);
    if (!welcomed && m.type === 'challenge') {
      sock.send(JSON.stringify({
        type: 'hello', mac: await hmac(token, 'extension:' + m.nonce), cnonce, version: VERSION, userAgent: navigator.userAgent, instance, label, profile,
        browser: (navigator.userAgentData?.brands || []).map((b) => b.brand).filter((b) => !/Not.A.Brand|Chromium/i.test(b))[0] || 'Chromium',
      }));
      return;
    }
    if (!welcomed && m.type === 'welcome') {
      if (m.mac !== await hmac(token, 'relay:' + cnonce)) { sock.close(); await setStatus('error', 'The program on the relay port is not Rocketwright.'); return; }
      welcomed = true;
      quickRetries = 0;
      if (await reloadForNewerVersion(String(m.version || ''))) return;
      // A relay that writes the files the driven tabs download (see takeFile): the browser then never asks where.
      canTakeFiles = Array.isArray(m.features) && m.features.includes('files');
      // The conversation a tab given from the popup would wake, shown there (a relay without offers wakes none).
      await chrome.storage.session.set({ offerTarget: String(m.offerTarget || '') });
      for (const tabId of attached) takeFiles(tabId);
      // named: false while neither the user nor the browser profile gave this browser a name (the popup then asks).
      await store.set({ name: m.name || '', named: m.named !== false, profileName: m.profile || '' });
      // Windows named by their id until the profile was known take its name now.
      windowNames().catch(() => {});
      await chrome.storage.session.remove('relayLostAt');
      // Tabs restored after a service worker restart have no use time: count it from now.
      for (const tabId of attached) if (!lastUsed.has(tabId)) lastUsed.set(tabId, Date.now());
      // Back after a service worker restart or a dropped connection: the tabs still attached are kept.
      sock.send(JSON.stringify({ type: 'attached', tabIds: [...attached] }));
      sendTabsSoon();
    }
    if (welcomed) onMessage(m);
  };
  sock.onclose = async (ev) => {
    if (ws !== sock) return;
    ws = null;
    await chrome.storage.session.remove('offerTarget');
    clearInterval(pingTimer);
    const bad = ev.code === 4401;
    const { autoConnect: on = true } = await store.get('autoConnect');
    if (bad || !on) for (const tabId of [...attached]) await detach(tabId, bad ? 'refused' : 'disconnected');
    else if (attached.size && !(await chrome.storage.session.get('relayLostAt')).relayLostAt) await chrome.storage.session.set({ relayLostAt: Date.now() });
    // The token changed on the Rocketwright side (new install, new computer): pair again, then retry.
    if (bad && await pair() && (await store.get('token')).token !== token) { connect(); return; }
    if (!welcomed && (await store.get('status')).status === 'error') return;
    await setStatus(bad ? 'error' : 'disconnected', bad ? 'Wrong token' : 'Rocketwright is not running (it starts with your agent).');
    if (!bad) retrySoon();
  };
  sock.onerror = () => {};
}

/** -1, 0 or 1, comparing "2.16.9"-style versions. */
function compareVersions(a, b) {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

/**
 * Loaded unpacked from the folder of the Rocketwright that runs (installType "development"), the extension reloads
 * itself when that Rocketwright is newer: its files on disk are then the new ones, and nobody has to press reload.
 * Once per version, so a folder that was not rebuilt cannot make it reload over and over. A store install never does.
 */
async function reloadForNewerVersion(relayVersion) {
  if (!/^\d+\.\d+\.\d+$/.test(relayVersion) || compareVersions(relayVersion, VERSION) <= 0) return false;
  const self = await chrome.management.getSelf().catch(() => null);
  if (self?.installType !== 'development') return false;
  const { reloadedFor = '' } = await store.get('reloadedFor');
  if (reloadedFor === relayVersion) return false;
  await store.set({ reloadedFor: relayVersion });
  chrome.runtime.reload();
  return true;
}

async function disconnect() {
  await store.set({ autoConnect: false });
  ws?.close();
}

async function onMessage(m) {
  if (m.type === 'welcome') {
    await setStatus('connected', m.recording ? `Recording ${m.recording}` : '');
    clearInterval(pingTimer);
    pingTimer = setInterval(() => send({ type: 'ping' }), 20000);
    return;
  }
  if (m.type === 'pong') return;
  if (m.type === 'offerTarget') {
    await chrome.storage.session.set({ offerTarget: String(m.label || '') });
    return;
  }
  if (m.type === 'tabNumbers') {
    const numbers = m.numbers && typeof m.numbers === 'object' ? m.numbers : {};
    await chrome.storage.session.set({ tabNumbers: numbers });
    refreshBadgeSoon();
    return;
  }
  if (m.type === 'demoResult') {
    demoWaiters.get(m.reqId)?.(m.text);
    demoWaiters.delete(m.reqId);
    return;
  }
  if (typeof m.id !== 'number') return;
  try {
    const result = await handle(m.method, m.params || {});
    send({ id: m.id, result });
  } catch (e) {
    send({ id: m.id, error: String(e?.message || e) });
  }
}

async function targetInfoFor(tabId) {
  try {
    const r = await chrome.debugger.sendCommand({ tabId }, 'Target.getTargetInfo');
    if (r?.targetInfo) return { ...r.targetInfo, browserContextId: r.targetInfo.browserContextId || 'rocketwright-default' };
  } catch { /* fall back below */ }
  const tab = await chrome.tabs.get(tabId);
  const t = (await chrome.debugger.getTargets()).find((x) => x.tabId === tabId);
  return {
    targetId: t?.id || `tab-${tabId}`, type: 'page', title: tab.title || '', url: tab.url || 'about:blank',
    attached: true, canAccessOpener: false, browserContextId: 'rocketwright-default',
  };
}

// Browser pages and extension pages (this one's settings and confirmation windows included) are never
// driven: an agent must not be able to open the settings and turn the confirmation off by itself.
// Only web pages are allowed (http, https, about:blank), not a list of what is forbidden: view-source:,
// blob:, filesystem: or a leading space would slip through such a list.
function webUrl(url) {
  try {
    const u = new URL(String(url).trim());
    return u.protocol === 'http:' || u.protocol === 'https:' || u.href === 'about:blank';
  } catch {
    return false;
  }
}
const isProtected = (url) => url !== undefined && url !== '' && !webUrl(url);

async function assertWebTab(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (isProtected(tab.url) || isProtected(tab.pendingUrl)) throw new Error('Rocketwright never drives browser or extension pages.');
}

// Tabs whose page holds another extension's frame (a password manager), as the page's own script reported.
const foreignTabs = new Map();

/** Asks every frame of the tab to take out the frames other extensions put in it, and waits for the page to drop them. */
async function purgeForeign(tabId) {
  const r = await chrome.tabs.sendMessage(tabId, { type: 'purgeForeign' }).catch(() => null);
  await new Promise((done) => setTimeout(done, 150));
  return Number(r?.purged) || 0;
}

async function attach(tabId) {
  await assertWebTab(tabId);
  if (!attached.has(tabId)) {
    try {
      await chrome.debugger.attach({ tabId }, '1.3');
    } catch (e) {
      // Another extension's frame (a password manager's menu) is in the page: taken out, then attached again.
      if (!/different extension/i.test(String(e?.message || e))) throw e;
      await purgeForeign(tabId);
      await chrome.debugger.attach({ tabId }, '1.3');
    }
    attached.add(tabId);
    chrome.tabs.sendMessage(tabId, { type: 'drivenChanged', driven: true }).catch(() => {});
    await saveAttached();
    await takeFiles(tabId);
    refreshBadge();
    if (foreignTabs.has(tabId)) send(foreignTabs.get(tabId));
  }
  lastUsed.set(tabId, Date.now());
  return targetInfoFor(tabId);
}

async function detach(tabId, reason = 'released') {
  lastUsed.delete(tabId);
  if (!attached.delete(tabId)) return;
  await saveAttached();
  chrome.tabs.sendMessage(tabId, { type: 'drivenChanged', driven: false }).catch(() => {});
  try { await chrome.debugger.detach({ tabId }); } catch { /* already gone */ }
  send({ type: 'detached', tabId, reason });
  refreshBadge();
}

// ---------- where agent tabs open ----------
// In the window the user worked in last, next to their own tabs: no extra window. Only when the user picked
// a window for the agent in the popup do its tabs go there. Window ids change when the browser restarts, so
// that choice lives in session storage and is forgotten on restart rather than pointing at the wrong window.
// (1.5.3 and older opened a window of their own: that window is no longer used unless the user picks it.)
chrome.storage.session.remove('agentWindow').catch(() => {});

// ---- Window names ---------------------------------------------------------------------------------
// Each window gets an id of its own the first time Rocketwright sees it ("W7"): never given to another window,
// kept for as long as the window lives, so an agent and the user always mean the same window. It also gets a
// name, its browser profile's and its number ("Antoine 7"), that the user may change in the popup; before the
// profile is known, it is called by its id. A window's sites change, so its name does not follow them. Window
// ids of the browser change when it restarts: ids and the names the user gave are kept with the sites of their
// window, and given back to the window that shows those sites again.
const TWO_PART_SUFFIXES = new Set(['co.uk', 'org.uk', 'com.au', 'co.nz', 'co.jp', 'com.br', 'com.mx', 'co.za', 'com.tr', 'co.in', 'gouv.fr']);
const WINDOW_NAME_MAX = 40;
const WINDOW_KEY = /^w\d+$/i;

function siteLabel(host) {
  const bare = host.replace(/^www\./, '');
  if (bare === 'localhost' || /^[\d.]+$/.test(bare) || bare.includes(':')) return bare;
  const parts = bare.split('.');
  if (parts.length < 2) return bare;
  return parts[parts.length - (TWO_PART_SUFFIXES.has(parts.slice(-2).join('.')) ? 3 : 2)] || bare;
}

const BROWSER_PAGE = /^(chrome|brave|edge|opera|vivaldi|arc):$/;
const BLANK_PAGES = new Set(['newtab', 'new-tab-page', 'startpageshared']);

/** What a tab shows, in a word: its site ("Github"), a browser page ("Extensions", "Settings"), else ''. */
function pageLabel(url) {
  let u;
  try { u = new URL(url || ''); } catch { return ''; }
  const word = u.protocol === 'http:' || u.protocol === 'https:' ? siteLabel(u.hostname)
    : BROWSER_PAGE.test(u.protocol) && !BLANK_PAGES.has(u.hostname) ? u.hostname.replace(/-/g, ' ') : '';
  return word ? word.charAt(0).toUpperCase() + word.slice(1) : '';
}

function hostsOf(tabs) {
  const hosts = [];
  for (const t of tabs) {
    try {
      const u = new URL(t.url || '');
      if (u.protocol === 'http:' || u.protocol === 'https:') hosts.push(u.hostname);
    } catch { /* a browser page */ }
  }
  return hosts;
}

function freeName(base, taken) {
  let name = base;
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} ${n}`;
  return name;
}

/** The name a window gets by itself: its browser profile's and its number ("Antoine 7"), else its id ("W7"). */
function autoWindowName(key, profile) {
  return profile ? `${profile} ${key.slice(1)}` : key;
}

// One naming pass at a time: two at once (a tab opening while the tabs are listed) would give two ids to one window.
let naming = Promise.resolve();
function windowNames() {
  const run = naming.then(nameWindows, nameWindows);
  naming = run.catch(() => {});
  return run;
}

/** Every normal window with its id and name, giving them to the windows that have none yet. */
async function nameWindows() {
  const wins = await chrome.windows.getAll({ windowTypes: ['normal'] });
  const tabs = await chrome.tabs.query({});
  const { windowNames: stored = {} } = await chrome.storage.session.get('windowNames');
  const { namedWindows: saved = [] } = await chrome.storage.local.get('namedWindows');
  // Windows are named after the browser as the user calls it ("Antoine 1"), never after Rocketwright's key ("brave-antoine 1").
  const profile = (await browserName()).slice(0, WINDOW_NAME_MAX - 4);
  const hosts = new Map(wins.map((w) => [w.id, hostsOf(tabs.filter((t) => t.windowId === w.id))]));
  const live = {};
  for (const w of wins) if (stored[w.id]?.key) live[w.id] = stored[w.id];
  const takenKeys = new Set(Object.values(live).map((x) => x.key.toLowerCase()));
  const taken = new Set(Object.values(live).map((x) => x.name.toLowerCase()));
  // After a restart first: each window gets back the id and name of the window that showed these sites, when at
  // least half of them are back, before any new window takes a number.
  for (const w of wins) {
    if (live[w.id]) continue;
    const here = new Set(hosts.get(w.id));
    const back = saved.find((x) => WINDOW_KEY.test(x.key || '') && !takenKeys.has(x.key.toLowerCase())
      && !(x.manual && taken.has(String(x.name || '').toLowerCase()))
      && x.hosts?.length && x.hosts.filter((h) => here.has(h)).length * 2 >= x.hosts.length);
    if (!back) continue;
    const name = back.manual && back.name ? back.name : freeName(autoWindowName(back.key, profile), taken);
    live[w.id] = { key: back.key, name, manual: !!(back.manual && back.name) };
    takenKeys.add(live[w.id].key.toLowerCase());
    taken.add(live[w.id].name.toLowerCase());
  }
  // A new window gets the smallest number no open window has (W1, W2...), and keeps it while it is open.
  for (const w of wins) {
    if (live[w.id]) continue;
    let n = 1;
    while (takenKeys.has(`w${n}`)) n++;
    const key = `W${n}`;
    live[w.id] = { key, name: freeName(autoWindowName(key, profile), taken), manual: false };
    takenKeys.add(key.toLowerCase());
    taken.add(live[w.id].name.toLowerCase());
  }
  // A name the window got by itself follows the profile once it is known, and replaces the site names of
  // 2.8.0 and older ("Github"), which stayed whatever the window showed later.
  for (const w of wins) {
    const x = live[w.id];
    delete x.page;
    if (x.manual) continue;
    const wanted = autoWindowName(x.key, profile);
    if (x.name.toLowerCase() === wanted.toLowerCase()) continue;
    taken.delete(x.name.toLowerCase());
    x.name = freeName(wanted, taken);
    taken.add(x.name.toLowerCase());
  }
  await chrome.storage.session.set({ windowNames: live });
  await chrome.storage.local.set({
    namedWindows: wins.map((w) => ({ ...live[w.id], hosts: [...new Set(hosts.get(w.id))].slice(0, 30) })),
  });
  return wins.map((w) => ({
    id: w.id, key: live[w.id].key, name: live[w.id].name, manual: live[w.id].manual, focused: !!w.focused,
    tabs: tabs.filter((t) => t.windowId === w.id).length,
  }));
}

/**
 * The tabs agents drive, for the popup: where each one is (window number and name, place from the left), its site
 * and title, and the conversation that drives it when Rocketwright said so. A tab opened by a click in a driven
 * tab belongs to the same conversation. Labels of tabs no longer driven are dropped.
 */
async function drivenTabs() {
  const { tabLabels = {} } = await chrome.storage.session.get('tabLabels');
  const kept = Object.fromEntries(Object.entries(tabLabels).filter(([id]) => attached.has(Number(id))));
  if (Object.keys(kept).length !== Object.keys(tabLabels).length) await chrome.storage.session.set({ tabLabels: kept });
  // Read as they are, without naming windows again: the popup redraws on every storage change.
  const { windowNames: wins = {}, tabNames: names = {}, tabNumbers: numbers = {} } = await chrome.storage.session.get(['windowNames', 'tabNames', 'tabNumbers']);
  const tabs = (await chrome.tabs.query({})).filter((t) => attached.has(t.id));
  return tabs.map((t) => {
    const w = wins[t.windowId];
    let site = '';
    try { site = new URL(t.url).host; } catch { /* a blank tab */ }
    return {
      tabId: t.id, windowId: t.windowId, windowKey: w?.key || '', windowName: w?.name || '', index: t.index + 1,
      number: numbers[t.id] || 0, tabName: names[t.id]?.name || '', site, title: t.title || '', label: kept[t.id] ?? kept[t.openerTabId] ?? '',
    };
  }).sort((a, b) => a.windowKey.localeCompare(b.windowKey, undefined, { numeric: true }) || a.index - b.index);
}

// ---- Tab names --------------------------------------------------------------------------------------
// Each tab has a name, one of its own in this browser: after what it shows ("Github", then "Github 2" for a second
// Github tab), or the one the user gave it in the popup. An automatic name follows the tab to a new site; a name
// the user gave stays. Agents can take a tab by its name (fl_adopt name:"Github 2"). Browser tab ids change when
// the browser restarts: names last as long as the browser runs.
const TAB_NAME_MAX = 40;

let tabNaming = Promise.resolve();
function tabNames() {
  const run = tabNaming.then(nameTabs, nameTabs);
  tabNaming = run.catch(() => {});
  return run;
}

/** Every tab's name by tab id, giving one to the tabs that have none or whose automatic name no longer fits. */
async function nameTabs() {
  const tabs = (await chrome.tabs.query({})).sort((a, b) => a.windowId - b.windowId || a.index - b.index);
  const { tabNames: stored = {} } = await chrome.storage.session.get('tabNames');
  const live = {};
  const taken = new Set();
  const keep = (t, x) => { live[t.id] = x; taken.add(x.name.toLowerCase()); };
  for (const t of tabs) if (stored[t.id]?.manual) keep(t, stored[t.id]);
  // An automatic name stays while the tab shows the same thing: "Github 2" does not become "Github" when the
  // first Github tab closes, so an agent that read it still finds it.
  const base = (t) => pageLabel(t.url) || 'New tab';
  for (const t of tabs) {
    const x = stored[t.id];
    if (!live[t.id] && x && !x.manual && x.base === base(t) && !taken.has(x.name.toLowerCase())) keep(t, x);
  }
  for (const t of tabs) if (!live[t.id]) keep(t, { name: freeName(base(t), taken), base: base(t), manual: false });
  if (JSON.stringify(live) !== JSON.stringify(stored)) await chrome.storage.session.set({ tabNames: live });
  return live;
}

async function renameTab(tabId, wanted) {
  const name = String(wanted || '').replace(/\s+/g, ' ').trim().slice(0, TAB_NAME_MAX);
  const all = await tabNames();
  if (!all[tabId]) throw new Error('That tab is closed.');
  const { tabNames: stored = {} } = await chrome.storage.session.get('tabNames');
  // An empty name gives the tab back its automatic name.
  if (!name) {
    delete stored[tabId];
    await chrome.storage.session.set({ tabNames: stored });
    return (await tabNames())[tabId].name;
  }
  if (Object.entries(all).some(([id, x]) => Number(id) !== tabId && x.name.toLowerCase() === name.toLowerCase())) throw new Error(`Another tab is already named "${name}".`);
  if (WINDOW_KEY.test(name)) throw new Error(`"${name}" looks like a window id: choose another name.`);
  // A number is a tab's number: "47" as the name of another tab would send agents to the wrong one.
  if (/^\d+$/.test(name)) throw new Error(`"${name}" is a tab number: choose a name with letters.`);
  stored[tabId] = { name, base: all[tabId].base, manual: true };
  await chrome.storage.session.set({ tabNames: stored });
  await tabNames();
  return name;
}

/** How a window is told to agents and to the user: its id, and its name when it has one of its own. */
const windowLabel = (w) => (w.name && w.name !== w.key ? `${w.key} "${w.name}"` : w.key);
const windowInfo = (w) => (w ? { id: w.id, key: w.key, name: w.name } : undefined);
/** Each tab's number by tab id, as Rocketwright gave them (empty before the first answer). */
const tabNumbersNow = async () => (await chrome.storage.session.get('tabNumbers')).tabNumbers || {};

/** The window an agent named: its id ("W7"), else its exact name whatever the case, else the only one starting with it. */
async function windowByName(wanted) {
  const all = await windowNames();
  const asked = String(wanted).trim().toLowerCase();
  const byKey = all.filter((w) => w.key.toLowerCase() === asked);
  const exact = byKey.length ? byKey : all.filter((w) => w.name.toLowerCase() === asked);
  const found = exact.length ? exact : all.filter((w) => asked && w.name.toLowerCase().startsWith(asked));
  if (found.length === 1) return found[0];
  const names = all.map(windowLabel).join(', ');
  throw new Error(found.length
    ? `Several windows start with "${wanted}": give the window's id. Windows: ${names}.`
    : `No window "${wanted}" (closed?). Windows: ${names}.`);
}

async function renameWindow(windowId, wanted) {
  const name = String(wanted || '').replace(/\s+/g, ' ').trim().slice(0, WINDOW_NAME_MAX);
  if (!name) throw new Error('A window name cannot be empty.');
  const all = await windowNames();
  const win = all.find((w) => w.id === windowId);
  if (!win) throw new Error('That window is closed.');
  if (all.some((w) => w.id !== windowId && w.name.toLowerCase() === name.toLowerCase())) throw new Error(`Another window is already named "${name}".`);
  // An id is never a name: "W3" typed as the name of W7 would send agents to the wrong window.
  if (WINDOW_KEY.test(name) && name.toLowerCase() !== win.key.toLowerCase()) throw new Error(`"${name}" looks like a window id: choose another name.`);
  if (/^\d+$/.test(name) && `w${name}` !== win.key.toLowerCase()) throw new Error(`"${name}" is a window number: choose a name with letters.`);
  const { windowNames: stored = {} } = await chrome.storage.session.get('windowNames');
  stored[windowId] = { key: win.key, name, manual: true };
  await chrome.storage.session.set({ windowNames: stored });
  await windowNames();
  return name;
}

// ---- Downloads ---------------------------------------------------------------------------------------
// What the browser downloaded, from any frame of any tab (a button in an embedded frame of another site included):
// the browser does not tell chrome.debugger about downloads, so Rocketwright reads them here. The path is the
// file's on this computer, where the browser saved it (its own download folder).
function downloadInfo(d) {
  return {
    id: d.id, path: d.filename || '', url: d.finalUrl || d.url || '', referrer: d.referrer || '', mime: d.mime || '',
    state: d.state, error: d.error || '', danger: d.danger || 'safe', paused: !!d.paused, exists: d.exists !== false,
    bytes: d.bytesReceived || 0, total: d.totalBytes > 0 ? d.totalBytes : 0, size: d.fileSize > 0 ? d.fileSize : 0,
    startTime: d.startTime || '', endTime: d.endTime || '',
  };
}

/** The latest downloads, newest first; since (ms since 1970): only those started after it. */
async function listDownloads(p) {
  if (!chrome.downloads) throw new Error('chrome.downloads is unavailable: the "downloads" permission is not granted to this extension.');
  // One download by its id, whatever came after it.
  if (Number.isInteger(p.id)) return (await chrome.downloads.search({ id: p.id })).map(downloadInfo);
  const limit = Math.max(1, Math.min(Number(p.limit) || 20, 200));
  const query = { orderBy: ['-startTime'], limit };
  if (Number(p.since) > 0) query.startedAfter = new Date(Number(p.since)).toISOString();
  return (await chrome.downloads.search(query)).map(downloadInfo);
}

/** A download refused (a file from a site the agent may not work on): stopped, its file deleted, gone from the list. */
async function removeDownload(id) {
  if (!chrome.downloads) throw new Error('chrome.downloads is unavailable: the "downloads" permission is not granted to this extension.');
  const [d] = await chrome.downloads.search({ id: Number(id) });
  if (!d) return { removed: false };
  if (d.state === 'in_progress') await chrome.downloads.cancel(d.id).catch(() => {});
  else if (d.state === 'complete' && d.exists !== false) await chrome.downloads.removeFile(d.id).catch(() => {});
  await chrome.downloads.erase({ id: d.id }).catch(() => {});
  return { removed: true };
}

/**
 * Puts a tab in front of the user: the tab becomes the active one of its window first (so the window comes back on
 * it), then the window comes out of the Dock and takes the focus. Answers what is true afterwards, read again,
 * not what was asked: the caller says so when the browser did not follow.
 */
async function showTabNow(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new Error('That tab is closed.');
  await chrome.tabs.update(tabId, { active: true });
  const before = await chrome.windows.get(tab.windowId);
  await chrome.windows.update(tab.windowId, before.state === 'minimized' ? { state: 'normal', focused: true } : { focused: true });
  const [win, now] = await Promise.all([chrome.windows.get(tab.windowId), chrome.tabs.get(tabId)]);
  const named = (await windowNames()).find((w) => w.id === tab.windowId);
  return {
    windowKey: named?.key || '', windowName: named?.name || '', index: now.index + 1, number: (await tabNumbersNow())[tabId] || 0,
    minimized: win.state === 'minimized', focused: !!win.focused, active: !!now.active, wasMinimized: before.state === 'minimized',
  };
}

async function agentWindow() {
  const { pickedAgentWindow: id } = await chrome.storage.session.get('pickedAgentWindow');
  if (typeof id === 'number') {
    try { await chrome.windows.get(id); return { windowId: id }; } catch { await chrome.storage.session.remove('pickedAgentWindow'); }
  }
  const last = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  if (last?.id !== undefined) return { windowId: last.id };
  // No window open at all: open one, without taking the keyboard from the app the user is in.
  const win = await chrome.windows.create({ focused: false, url: 'about:blank' });
  return { windowId: win.id, blankTabId: win.tabs?.[0]?.id };
}

// Where a new agent tab goes: a window the agent named (from listTabs), a new window, the window the user
// picked for the agent, or the window the user worked in last.
async function placeTab(p) {
  if (p.newWindow) {
    const win = await chrome.windows.create({ focused: false, url: 'about:blank' });
    return { windowId: win.id, blankTabId: win.tabs?.[0]?.id };
  }
  if (typeof p.windowName === 'string') {
    // Named just now by the agent: that window, or an error naming the windows there are.
    if (!p.windowKept) return { windowId: (await windowByName(p.windowName)).id };
    // Only the window the conversation was in: the one the user keeps the agent to comes first, and a window
    // closed or renamed since is no reason to fail.
    const { pickedAgentWindow: picked } = await chrome.storage.session.get('pickedAgentWindow');
    const stays = typeof picked === 'number' ? null : await windowByName(p.windowName).catch(() => null);
    if (stays) return { windowId: stays.id };
  }
  if (typeof p.windowId === 'number') {
    await chrome.windows.get(p.windowId).catch(() => { throw new Error(`Window ${p.windowId} is closed (list windows with fl_extension tabs:true).`); });
    return { windowId: p.windowId };
  }
  // Unless the user kept the agent to one window: next to the user's tabs of the same site, if any.
  const { pickedAgentWindow } = await chrome.storage.session.get('pickedAgentWindow');
  if (typeof pickedAgentWindow !== 'number' && p.near) {
    let host = '';
    try { host = new URL(p.near).hostname; } catch { /* no site to go next to */ }
    const sameSite = host ? (await chrome.tabs.query({})).filter((t) => { try { return new URL(t.url).hostname === host; } catch { return false; } }) : [];
    const tab = sameSite.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
    if (tab) return { windowId: tab.windowId };
  }
  return agentWindow();
}

// The debugging bar shows in every window while any tab is driven: release tabs left idle.
const IDLE_RELEASE_MS = 15 * 60 * 1000;
const lastUsed = new Map();
async function releaseIdleTabs() {
  const now = Date.now();
  const { relayLostAt } = await chrome.storage.session.get('relayLostAt');
  const relayGone = !(ws && ws.readyState === WebSocket.OPEN) && relayLostAt && now - relayLostAt > RELAY_GRACE_MS;
  for (const tabId of [...attached]) {
    if (relayGone) { await detach(tabId, 'relay gone'); continue; }
    if (now - (lastUsed.get(tabId) ?? now) < IDLE_RELEASE_MS) continue;
    await detach(tabId, 'idle');
  }
}

async function handle(method, p) {
  switch (method) {
    case 'createTab': {
      if (isProtected(p.url)) throw new Error('Rocketwright never opens browser or extension pages.');
      const { windowId, blankTabId } = await placeTab(p);
      // The new tab opens behind the one the user is on, and stays there: the agent works in it without
      // taking the screen, and the user goes to it when they want to follow or to step in.
      const tab = blankTabId !== undefined
        ? await chrome.tabs.get(blankTabId)
        : await chrome.tabs.create({ windowId, url: 'about:blank', active: false });
      const targetInfo = await attach(tab.id);
      if (p.url && p.url !== 'about:blank') chrome.tabs.update(tab.id, { url: p.url });
      const placed = (await windowNames()).find((w) => w.id === tab.windowId);
      return { tabId: tab.id, targetInfo, window: windowInfo(placed) };
    }
    case 'send':
      if (isProtected(p.params?.url)) throw new Error('Rocketwright never opens browser or extension pages.');
      // Checked on every command: the tab may have reached such a page since the last one.
      await assertWebTab(p.tabId);
      lastUsed.set(p.tabId, Date.now());
      // The agent's own interception (mocks, routes) takes the Fetch domain of the page: files are left to it.
      if (!p.sessionId && p.method === 'Fetch.enable') pageFetch.add(p.tabId);
      if (!p.sessionId && p.method === 'Fetch.disable') { pageFetch.delete(p.tabId); takeFiles(p.tabId); }
      return chrome.debugger.sendCommand(p.sessionId ? { tabId: p.tabId, sessionId: p.sessionId } : { tabId: p.tabId }, p.method, p.params);
    case 'finishTab': {
      // Automatic cleanup must never follow a URL to a different tab or take a page back from the user.
      if (!attached.has(p.tabId)) return { kept: 'no longer attached' };
      // Chrome does not expose a source tab for every download. Leave the tab alone when uncertain.
      if ((await chrome.downloads.search({ state: 'in_progress', limit: 1 })).length) {
        return { kept: 'download in progress' };
      }
      const target = await targetInfoFor(p.tabId);
      const tab = await chrome.tabs.get(p.tabId);
      if (!attached.has(tab.id) || target.targetId !== p.targetId || tab.pendingUrl || tab.url !== p.url) {
        return { kept: 'target changed' };
      }
      if (tab.active || tab.pinned || tab.audible) return { kept: 'active, pinned or playing audio', preserve: true };
      await chrome.tabs.remove(tab.id);
      return { closed: true };
    }
    case 'closeTab':
      await chrome.tabs.remove(p.tabId).catch(() => {});
      if (attached.delete(p.tabId)) await saveAttached();
      refreshBadge();
      return {};
    case 'release':
      // One conversation is done: release its tabs only, the other conversations keep theirs.
      for (const tabId of p.tabIds || []) await detach(tabId, 'conversation closed');
      return {};
    case 'releaseAll':
      for (const tabId of [...attached]) await detach(tabId, 'conversation closed');
      return {};
    case 'adoptTab':
      return adoptOpenTab(p);
    case 'closeOpenTab':
      return closeOpenTab(p);
    case 'tabAt': {
      // Which of these tabs shows this address now (fl_release).
      const ids = new Set((p.tabIds || []).map(Number));
      const tabs = await chrome.tabs.query({});
      return { tabIds: tabs.filter((t) => ids.has(t.id) && t.url === p.url).map((t) => t.id) };
    }
    case 'labelTab': {
      // Who drives this tab, as its conversation says: text shown to the user, never interpreted.
      if (!attached.has(p.tabId)) return { ok: false };
      const { tabLabels = {} } = await chrome.storage.session.get('tabLabels');
      tabLabels[p.tabId] = String(p.label || '').slice(0, 160);
      await chrome.storage.session.set({ tabLabels });
      return { ok: true };
    }
    case 'captureSecret':
      return captureSecret(p);
    case 'fillPolicy':
      return fillPolicy(p);
    case 'fillRules': {
      // Vault names only (the user's lists), never anything from the vaults themselves.
      if (!(await storageProtected)) return { vaultsAllow: [], vaultsDeny: [] };
      const settings = await fillSettings();
      return { vaultsAllow: settings.vaultsAllow, vaultsDeny: settings.vaultsDeny };
    }
    case 'guardrailModes': {
      // The agent guardrails as the user set them in the settings page; nothing while the storage is open to pages.
      if (!(await storageProtected)) return {};
      const { guardrailModes } = await chrome.storage.local.get('guardrailModes');
      return guardrailModes || {};
    }
    case 'pastePolicy':
      return pastePolicy(p);
    case 'fillAudit':
      return fillAudit(p);
    case 'listTabs': {
      if (p?.offersOnly) {
        const offer = await currentOffer();
        return offer ? [{ id: offer.tabId, offered: true, offeredAt: offer.at }] : [];
      }
      // An owned tab's position needs neither the rest of the profile nor any page URLs.
      if (Number.isSafeInteger(p?.positionOf)) {
        const id = p.positionOf;
        if (!attached.has(id)) return [];
        const [stored, tab] = await Promise.all([
          chrome.storage.session.get(['windowNames', 'tabNames', 'tabNumbers']),
          chrome.tabs.get(id).catch(() => null),
        ]);
        if (!tab || !attached.has(id)) return [];
        let win = stored.windowNames?.[tab.windowId];
        let named = stored.tabNames?.[id];
        // Use the serialized naming queues only for a new window or a changed site.
        if (!win?.key) win = (await windowNames()).find((w) => w.id === tab.windowId);
        if (!named || (!named.manual && named.base !== (pageLabel(tab.url) || 'New tab'))) {
          named = (await tabNames())[id];
        }
        if (!win || !named || !attached.has(id)) return [];
        return [{ id, index: tab.index + 1, windowKey: win.key, windowName: win.name,
          name: named.name, number: stored.tabNumbers?.[id] || 0 }];
      }
      // Site and title only (no path, no query string): enough to find the window where an account is open.
      const all = await chrome.tabs.query({});
      const named = new Map((await windowNames()).map((w) => [w.id, w]));
      const tabNamed = await tabNames();
      const numbers = await tabNumbersNow();
      const offer = await currentOffer();
      return all.map((t) => {
        let origin = '';
        try { origin = t.url ? new URL(t.url).origin : ''; } catch { /* chrome:// and the like */ }
        const w = named.get(t.windowId);
        return { id: t.id, window: t.windowId, index: t.index + 1, windowKey: w?.key || '', windowName: w?.name || '', name: tabNamed[t.id]?.name || '', number: numbers[t.id] || 0, origin: origin === 'null' ? '' : origin, title: t.title || '', attached: attached.has(t.id), ...(offer?.tabId === t.id ? { offered: true, offeredAt: offer.at } : {}) };
      });
    }
    case 'windows':
      return windowNames();
    case 'showTab':
      return showTabNow(p.tabId);
    case 'downloads':
      return listDownloads(p);
    case 'removeDownload':
      return removeDownload(p.id);
    default:
      throw new Error(`Unknown method ${method}`);
  }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (!attached.has(source.tabId)) return;
  if (method === 'Fetch.requestPaused' && !source.sessionId && !pageFetch.has(source.tabId)) { takeFile(source.tabId, params); return; }
  send({ type: 'event', tabId: source.tabId, sessionId: source.sessionId, method, params });
});

// ---------- files the driven tabs download ----------
// A page of a driven tab that answers with a file (Content-Disposition: attachment) is read here and handed to the
// relay, which writes it on this computer; the browser's navigation ends there, and it starts no download. So the
// browser never asks where to save it, even with "Ask where to save each file" on, and the user's own downloads are
// left alone. Only documents (pages and frames of the tab's own process): a file a script makes (blob:) or one from
// an embedded frame of another site still goes through the browser's downloads.
let canTakeFiles = false;
/** Tabs whose Fetch domain the agent took for its own interception. */
const pageFetch = new Set();

async function takeFiles(tabId) {
  if (!canTakeFiles || pageFetch.has(tabId) || !attached.has(tabId)) return;
  await chrome.debugger.sendCommand({ tabId }, 'Fetch.enable', { patterns: [{ resourceType: 'Document', requestStage: 'Response' }] }).catch(() => {});
}

/** The file's name as the site gives it: filename*=UTF-8''..., then filename="...", then the end of its address. */
function filenameOf(disposition, url) {
  const star = /filename\*\s*=\s*[^']*'[^']*'([^;]+)/i.exec(disposition);
  if (star) { try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, '')); } catch { /* the plain name then */ } }
  const plain = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(disposition);
  if (plain) return (plain[1] ?? plain[2]).trim();
  try { return decodeURIComponent(new URL(url).pathname.split('/').pop() || ''); } catch { return ''; }
}

async function takeFile(tabId, p) {
  const target = { tabId };
  const header = (name) => (p.responseHeaders || []).find((h) => h.name.toLowerCase() === name)?.value || '';
  const disposition = header('content-disposition');
  const status = p.responseStatusCode || 0;
  if (!/^\s*attachment/i.test(disposition) || status < 200 || status >= 300 || !(ws && ws.readyState === WebSocket.OPEN)) {
    await chrome.debugger.sendCommand(target, 'Fetch.continueRequest', { requestId: p.requestId }).catch(() => {});
    return;
  }
  const id = crypto.randomUUID();
  try {
    const { stream } = await chrome.debugger.sendCommand(target, 'Fetch.takeResponseBodyAsStream', { requestId: p.requestId });
    send({ type: 'fileStart', tabId, id, url: p.request.url, filename: filenameOf(disposition, p.request.url), mime: header('content-type').split(';')[0].trim(), total: Number(header('content-length')) || 0 });
    for (;;) {
      const read = await chrome.debugger.sendCommand(target, 'IO.read', { handle: stream, size: 1 << 20 });
      if (read.data) send({ type: 'fileData', id, data: read.data, base64: !!read.base64Encoded });
      if (read.eof) break;
    }
    await chrome.debugger.sendCommand(target, 'IO.close', { handle: stream }).catch(() => {});
    send({ type: 'fileEnd', id });
    // Ended as the browser ends a navigation that became a download: the page stays as it was, nothing waits on it.
    await chrome.debugger.sendCommand(target, 'Fetch.failRequest', { requestId: p.requestId, errorReason: 'Aborted' }).catch(() => {});
  } catch (e) {
    send({ type: 'fileEnd', id, error: String(e?.message || e) });
    await chrome.debugger.sendCommand(target, 'Fetch.failRequest', { requestId: p.requestId, errorReason: 'Aborted' }).catch(() => {});
  }
}

// reason: "target_closed", or "canceled_by_user" when the user closed the debugging bar.
// The browser also says "target_closed" when the tab is still open but debugging it is no longer allowed: most
// often another extension (a password manager) put its own frame in the page. Say so instead of "closed".
// Tabs the browser swapped for another tab (a page it had loaded in advance, a tab woken from memory saving): the
// debugger of the old one ends as if it were closed, while the user sees the same tab go on.
const replacedTabs = new Set();
chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  if (!attached.has(removedTabId)) return;
  replacedTabs.add(removedTabId);
  setTimeout(() => replacedTabs.delete(removedTabId), 60_000);
});

async function detachReason(tabId, reason) {
  if (reason !== 'target_closed') return reason === 'canceled_by_user' ? 'debugging cancelled from the browser bar' : reason;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab && replacedTabs.has(tabId)) return 'the browser swapped this tab for another one showing the page (a page it had loaded in advance, or a tab woken from memory saving): it is open under a new tab number, fl_tabs all:true lists it';
  if (!tab) return 'tab closed';
  // The other extension's frame may still be loading when the browser cuts in: taken out, then tried again.
  let last = '';
  let foreign = foreignTabs.has(tabId);
  for (const wait of [100, 500, 1500]) {
    await new Promise((r) => setTimeout(r, wait));
    if (await purgeForeign(tabId)) foreign = true;
    try {
      await chrome.debugger.attach({ tabId }, '1.3');
      await chrome.debugger.detach({ tabId }).catch(() => {});
      if (foreign) return FOREIGN_TAKEN_OUT;
      return `the browser stopped debugging this tab (it is still open)${last ? `: ${last}` : ''}`;
    } catch (e) {
      last = String(e?.message || e);
      if (/different extension/i.test(last)) foreign = true;
      if (!(await chrome.tabs.get(tabId).catch(() => null))) return 'tab closed';
    }
  }
  if (foreign) {
    return 'another extension (a password manager?) keeps putting its own frame in this page, and the browser then stops any extension from driving it. In that extension\'s details (brave://extensions or chrome://extensions), set "Site access" to "On click", then open the page again';
  }
  return `the browser stopped debugging this tab (it is still open)${last ? `: ${last}` : ''}`;
}

/** The reason given when the frame that cut the tab off was taken out: the server takes the tab back by itself. */
const FOREIGN_TAKEN_OUT = 'another extension (a password manager?) put its own frame in this page; Rocketwright took it out, and the tab can be driven again';

chrome.debugger.onDetach.addListener(async (source, reason) => {
  await restored;
  if (!attached.delete(source.tabId)) return;
  await saveAttached();
  refreshBadge();
  const why = await detachReason(source.tabId, reason);
  // Its address now, so the conversation that drove it can tell which of its tabs this was.
  const url = (await chrome.tabs.get(source.tabId).catch(() => null))?.url || '';
  send({ type: 'detached', tabId: source.tabId, reason: why, url, ...(why === FOREIGN_TAKEN_OUT ? { retake: true } : {}) });
});

chrome.tabs.onUpdated.addListener(async (tabId, change) => {
  // A new page: what the previous one held is gone (its script reports again if needed).
  if (change.status === 'loading') foreignTabs.delete(tabId);
  if (change.url && isProtected(change.url) && attached.has(tabId)) await detach(tabId, 'browser or extension page');
});

// A tab opened from a tab an agent drives (a link with target=_blank, window.open) is the agent's doing: it is driven
// too, by the same conversation, so the agent does not have to look for it. Never a browser page, never a site the
// user listed as never taken over.
// The tabs API's openerTabId can name the active tab rather than the background tab the click happened in: the
// navigation event names the real source.
chrome.webNavigation.onCreatedNavigationTarget.addListener(async (d) => {
  await restored;
  if (!attached.has(d.sourceTabId) || attached.has(d.tabId) || !ws || ws.readyState !== WebSocket.OPEN) return;
  if (isProtected(d.url)) return;
  let host = '';
  try { host = new URL(d.url).hostname.toLowerCase(); } catch { /* still blank: its site is checked when the agent reads it */ }
  if (host && hostAllowed(host, (await adoptSettings()).neverAdopt)) return;
  try {
    const targetInfo = await attach(d.tabId);
    // The engine names the opener from this: the new tab is then reported as a popup of the page that opened it.
    if (!targetInfo.openerId) targetInfo.openerId = (await chrome.debugger.getTargets()).find((t) => t.tabId === d.sourceTabId)?.id;
    send({ type: 'opened', tabId: d.tabId, openerTabId: d.sourceTabId, targetInfo });
  } catch { /* closed at once, or a page that cannot be driven */ }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  foreignTabs.delete(tabId);
  await restored;
  if (attached.delete(tabId)) { await saveAttached(); send({ type: 'tabClosed', tabId }); }
  const { offeredTab } = await chrome.storage.session.get('offeredTab');
  if (offeredTab?.tabId === tabId) await withdrawOffer();
  const { recording } = await store.get('recording');
  if (recording?.tabId === tabId) stopDemo();
});

// ---------- the user's open tabs ----------
// An agent may take over a tab the user already has open (fl_adopt), without sharing it first, unless the user
// turned that off or listed the site. Password manager vaults are listed from the start; banks are for the user to add.
const ADOPT_DEFAULTS = {
  adoptOpenTabs: true,
  neverAdopt: ['1password.com', '1password.eu', '1password.ca', 'bitwarden.com', 'bitwarden.eu', 'lastpass.com', 'dashlane.com', 'keepersecurity.com', 'pass.proton.me'],
};

async function adoptSettings() {
  const { adoptSettings: saved } = await store.get('adoptSettings');
  return { ...ADOPT_DEFAULTS, ...(saved || {}) };
}

// fl_close by id: a tab of the user's browser closed without being driven. An agent can bring a tab to a page no
// extension may script (the extensions gallery), or open one from outside Rocketwright: it could then neither drive
// it nor close it. The same rules as taking a tab over, since what an agent may take it may close.
async function closeOpenTab(p) {
  if (!(await storageProtected)) return { refused: 'this browser cannot protect the extension settings from web pages, so closing open tabs stays off' };
  const settings = await adoptSettings();
  if (!settings.adoptOpenTabs) return { refused: 'taking over open tabs is turned off in the Rocketwright extension settings, and closing them goes with it' };
  const tab = await chrome.tabs.get(p.tabId).catch(() => null);
  if (!tab || !tab.url || !webUrl(tab.url) || tab.url === 'about:blank') return { closed: false };
  if (attached.has(tab.id)) return { refused: 'a conversation drives this tab: it closes it itself' };
  let host = '';
  try { host = new URL(tab.url).hostname.toLowerCase(); } catch { /* no host: not in any list */ }
  if (hostAllowed(host, settings.neverAdopt)) return { refused: `${host} is in the Rocketwright extension's list of sites agents never take over` };
  await chrome.tabs.remove(tab.id);
  return { closed: true };
}

// ---------- a tab the user offers from the popup ----------
// "Give this tab to my agent": the popup marks the tab it shows as offered, one tab per browser, for OFFER_MS or until
// it closes or an agent takes it. fl_tabs lists it first and fl_adopt {offered:true} takes it without its number.
// Only the popup's click makes an offer (session storage, out of reach of web pages): a line pasted into a chat only
// points at the tab. A site of the never-taken-over list is offered only when the user confirmed it in the popup, and
// that confirmation holds for that site in that tab, once.
const OFFER_MS = 10 * 60 * 1000;
const fromPopup = (sender) => sender.id === chrome.runtime.id && !sender.tab && String(sender.url || '').startsWith(chrome.runtime.getURL('popup.html'));

/** The offer still standing, or null (expired or its tab closed: then forgotten). */
async function currentOffer() {
  const { offeredTab: offer } = await chrome.storage.session.get('offeredTab');
  if (!offer) return null;
  const tab = Date.now() - offer.at < OFFER_MS ? await chrome.tabs.get(offer.tabId).catch(() => null) : null;
  if (tab) return offer;
  await chrome.storage.session.remove('offeredTab');
  return null;
}

async function offerTab(tabId, confirmed) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !tab.url || !webUrl(tab.url) || tab.url === 'about:blank') return { text: 'Error: only a web page can be given to an agent.' };
  const host = new URL(tab.url).hostname.toLowerCase();
  const blocked = hostAllowed(host, (await adoptSettings()).neverAdopt);
  if (blocked && !confirmed) return { confirm: host };
  const at = Date.now();
  await chrome.storage.session.set({ offeredTab: { tabId, at, host, blockedOk: blocked } });
  send({ type: 'offered', tabId, host, at });
  const { offerTarget = '' } = await chrome.storage.session.get('offerTarget');
  return { offered: true, until: Date.now() + OFFER_MS, host, wokeUp: offerTarget };
}

async function withdrawOffer() {
  await chrome.storage.session.remove('offeredTab');
}

async function adoptOpenTab(p) {
  const settings = await adoptSettings();
  const hostOf = (t) => { try { return new URL(t.url).hostname.toLowerCase(); } catch { return ''; } };
  // The tab the user offered from the popup: their click is the permission, whatever the settings for other tabs.
  // A site of the never list only with the user's confirmation, and only while the tab is still on that site.
  if (typeof p.tabId === 'number') {
    const offer = await currentOffer();
    if (p.offerAt !== undefined && (!offer || offer.tabId !== p.tabId || offer.at !== p.offerAt)) {
      return { refused: 'this offer expired, was withdrawn or was replaced' };
    }
    if (offer && offer.tabId === p.tabId) {
      if (p.reserved) return { refused: 'another request is waiting for this offer' };
      const tab = await chrome.tabs.get(p.tabId).catch(() => null);
      if (!tab || !tab.url || !webUrl(tab.url) || tab.url === 'about:blank' || attached.has(tab.id)) return { tabId: null };
      const host = hostOf(tab);
      if (hostAllowed(host, settings.neverAdopt) && !(offer.blockedOk && host === offer.host)) {
        return { refused: `${host} is in the Rocketwright extension's list of sites agents never take over, and the user did not confirm giving it to an agent` };
      }
      if (p.offerAt !== undefined && host !== offer.host) return { refused: 'the offered tab changed site' };
      const targetInfo = await attach(tab.id);
      const active = await currentOffer();
      if (p.offerAt !== undefined && (active?.tabId !== tab.id || active.at !== offer.at || hostOf(targetInfo) !== offer.host)) {
        await detach(tab.id, 'offer withdrawn');
        return { refused: 'this offer was withdrawn or replaced, or the tab changed site' };
      }
      if (active?.tabId === tab.id && active.at === offer.at) await withdrawOffer();
      return { tabId: tab.id, targetInfo, offered: true, window: windowInfo((await windowNames()).find((w) => w.id === tab.windowId)) };
    }
  }
  if (!(await storageProtected)) return { refused: 'this browser cannot protect the extension settings from web pages, so taking over open tabs stays off' };
  if (!settings.adoptOpenTabs) return { refused: 'taking over open tabs is turned off in the Rocketwright extension settings: the user can give a tab from the extension popup instead (Give this tab to my agent)' };
  // One tab by its id, as listTabs gave it (fl_tabs all): the same checks as by address.
  if (typeof p.tabId === 'number') {
    const tab = await chrome.tabs.get(p.tabId).catch(() => null);
    if (!tab || !tab.url || !webUrl(tab.url) || tab.url === 'about:blank' || attached.has(tab.id)) return { tabId: null };
    if (hostAllowed(hostOf(tab), settings.neverAdopt)) return { refused: `${hostOf(tab)} is in the Rocketwright extension's list of sites agents never take over` };
    const targetInfo = await attach(tab.id);
    return { tabId: tab.id, targetInfo, window: windowInfo((await windowNames()).find((w) => w.id === tab.windowId)) };
  }
  const match = String(p.match || '').trim();
  // An empty or tiny address would match any tab, the last one the user looked at included.
  if (match.length < 3) return { refused: 'give at least 3 characters of the tab address' };
  // fl_adopt: any part of the address. fl_open: that page or one under it, or the same site exactly, never a
  // tab of another site whose address merely mentions it.
  const matches = (url) => {
    if (p.mode === 'prefix') return url.startsWith(match) && /^($|[/?#])/.test(url.slice(match.length));
    if (p.mode === 'origin') { try { return new URL(url).origin === match; } catch { return false; } }
    return url.includes(match);
  };
  const reservedId = p.reserved ? (await currentOffer())?.tabId : undefined;
  const candidates = (await chrome.tabs.query({}))
    .filter((t) => t.id !== reservedId && t.url && matches(t.url) && webUrl(t.url) && t.url !== 'about:blank' && !attached.has(t.id));
  const open = candidates.filter((t) => !hostAllowed(hostOf(t), settings.neverAdopt));
  if (!open.length) {
    return candidates.length ? { refused: `${hostOf(candidates[0])} is in the Rocketwright extension's list of sites agents never take over` } : { tabId: null };
  }
  // The one the user looked at last.
  const tab = open.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
  const targetInfo = await attach(tab.id);
  return { tabId: tab.id, targetInfo, window: windowInfo((await windowNames()).find((w) => w.id === tab.windowId)) };
}

// ---------- password filling ----------
// The user's settings for the passwords and codes Rocketwright fills from their password manager. Only the
// options page writes them; Rocketwright asks before every fill, and no Rocketwright tool can change them.
// sensitive: what happens on a bank, payment or crypto site ("block", "ask" or "allow"); sensitiveSites: the sites
// the user adds to Rocketwright's own list; sensitiveOpen: the ones the user opened, filled like any other site.
const FILL_DEFAULTS = { enabled: true, confirm: false, allDomains: true, domains: [], totp: true, capture: true, askSecrets: true, vaultsAllow: [], vaultsDeny: [], sensitive: 'block', sensitiveSites: [], sensitiveOpen: [] };
// The first version with the setting above. An extension updated from an older one keeps filling those sites as it
// did (see onInstalled): only a new installation starts with them blocked.
const SENSITIVE_SINCE = [2, 12, 6];
const CONFIRM_MS = 2 * 60 * 1000;
const HISTORY_MAX = 200;
const pendingFills = new Map();

async function fillSettings() {
  const { fillSettings: saved } = await store.get('fillSettings');
  return { ...FILL_DEFAULTS, ...(saved || {}) };
}

// The user's vault lists: never those, only these (when listed). Names compared without case or Unicode form.
function vaultOk(vault, settings) {
  const norm = (x) => String(x).normalize('NFC').trim().toLowerCase();
  const v = norm(vault || '');
  if (!v) return true;
  if (settings.vaultsDeny.some((d) => norm(d) === v)) return false;
  return !settings.vaultsAllow.length || settings.vaultsAllow.some((a) => norm(a) === v);
}

// "github.com" also allows "gist.github.com", never the other way round.
const hostAllowed = (host, list) => list.some((d) => host === d || host.endsWith('.' + d));

// Rocketwright says when the site is on its list (p.sensitive); the user's own lists add sites and open others.
function sensitiveRule(p, host, settings) {
  const sensitive = (p.sensitive === true || hostAllowed(host, settings.sensitiveSites)) && !hostAllowed(host, settings.sensitiveOpen);
  if (!sensitive) return { sensitive: false };
  if (settings.sensitive === 'allow') return { sensitive: true };
  if (settings.sensitive === 'ask') return { sensitive: true, ask: true };
  return { sensitive: true, refused: `${host} is a bank, payment or crypto site, and those are blocked. The user can open it in the Rocketwright extension settings (Banks, payment and crypto sites); no agent can` };
}

async function fillPolicy(p) {
  if (!(await storageProtected)) return { refused: 'this browser cannot protect the extension settings from web pages, so password filling stays off' };
  const settings = await fillSettings();
  const domain = String(p.domain || '').toLowerCase();
  const host = String(p.host || domain).toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
  if (!settings.enabled) return { refused: 'password filling is turned off' };
  if (!settings.allDomains && !hostAllowed(host, settings.domains)) return { refused: `${host} is not one of the allowed domains` };
  if (!vaultOk(p.vault, settings)) return { refused: `the vault "${p.vault}" is not one Rocketwright may use` };
  const rule = sensitiveRule(p, host, settings);
  if (rule.refused) return { refused: rule.refused };
  if (!settings.confirm && !rule.ask) return { totp: settings.totp, sensitive: rule.sensitive };
  const ok = await askUser({ domain, item: String(p.item || ''), source: String(p.source || ''), fields: (p.fields || []).map(String), totp: settings.totp });
  return ok ? { totp: settings.totp, confirmed: true, sensitive: rule.sensitive } : { refused: 'the user declined, or did not answer within 2 minutes' };
}

// A secret from the user's vault, typed into a page: the same settings as a password (on, domains), and the
// user's click every time, whatever the settings say.
async function pastePolicy(p) {
  if (!(await storageProtected)) return { refused: 'this browser cannot protect the extension settings from web pages, so pasting secrets stays off' };
  const settings = await fillSettings();
  const domain = String(p.domain || '').toLowerCase();
  const host = String(p.host || domain).toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
  if (!settings.enabled) return { refused: 'password filling is turned off' };
  if (!settings.allDomains && !hostAllowed(host, settings.domains)) return { refused: `${host} is not one of the allowed domains` };
  if (!vaultOk(p.vault, settings)) return { refused: `the vault "${p.vault}" is not one Rocketwright may use` };
  const rule = sensitiveRule(p, host, settings);
  if (rule.refused) return { refused: rule.refused };
  // The user chose, in these settings only, not to be asked: the paste goes ahead, and is still in the history.
  // On a bank, payment or crypto site set to "ask", the question comes all the same.
  if (settings.askSecrets === false && !rule.ask) return { confirmed: true, asked: false, sensitive: rule.sensitive };
  // The full origin is shown (scheme and port), the domain lists are matched on the host alone.
  const ok = await askUser({ title: 'Rocketwright wants to paste a secret from your vault', labels: ['Website', 'Secret', 'Where'], note: 'The agent never sees the secret. No answer within 2 minutes means no.', domain: p.origin ? `${host} (${String(p.origin)})` : host, item: String(p.item || 'secret'), source: 'vault', fields: (p.fields || []).map(String), totp: true });
  return ok ? { confirmed: true, asked: true, sensitive: rule.sensitive } : { refused: 'the user declined, or did not answer within 2 minutes' };
}

// A small window of this extension asks the user. Only a click there answers: no page and no agent can reach it.
// The question's page holds a port open while it shows: closed without an answer (a click outside the popup, the
// window closed), the question counts as refused at once instead of after two minutes.
chrome.runtime.onConnect.addListener((port) => {
  if (!port.name.startsWith('confirm:') || !fromConfirmWindow(port.sender)) return;
  const id = port.name.slice('confirm:'.length);
  port.onDisconnect.addListener(() => { pendingFills.get(id)?.done(false); });
});

/** How long the question may take to appear under the toolbar icon before it opens in its own window. */
const POPUP_SHOWN_MS = 1500;

/**
 * Opens the question as the extension's popup, under its toolbar icon in the browser window in front. False when
 * the browser cannot (no window in front, a browser too old to open it by itself): the caller opens a window.
 */
async function askInPopup(id) {
  try {
    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    if (!win?.focused || win.state === 'minimized') return false;
    await chrome.action.setPopup({ popup: `confirm.html?in=popup#${id}` });
    await chrome.action.openPopup({ windowId: win.id });
    return true;
  } catch {
    return false;
  } finally {
    // Only this question opens there: a click on the icon afterwards shows the usual popup.
    await chrome.action.setPopup({ popup: 'popup.html' }).catch(() => {});
  }
}

async function askUser(request) {
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    let win = null;
    const onClosed = (windowId) => { if (win && windowId === win.id) done(false); };
    const timer = setTimeout(() => done(false), CONFIRM_MS);
    function done(ok) {
      if (!pendingFills.delete(id)) return;
      clearTimeout(timer);
      chrome.windows.onRemoved.removeListener(onClosed);
      if (win) chrome.windows.remove(win.id).catch(() => {});
      resolve(ok);
    }
    const entry = { request, done, shown: false };
    pendingFills.set(id, entry);
    const inWindow = async () => {
      if (!pendingFills.has(id) || entry.shown) return;
      win = await chrome.windows.create({ type: 'popup', focused: true, width: 440, height: 340, url: chrome.runtime.getURL(`confirm.html#${id}`) });
      chrome.windows.onRemoved.addListener(onClosed);
    };
    // Under the toolbar icon first; in its own window when the popup could not open or never showed the question.
    askInPopup(id).then((opened) => {
      if (!opened) return inWindow();
      setTimeout(() => { void inWindow(); }, POPUP_SHOWN_MS);
    });
  });
}

// A secret a site shows once (a new API token) is read by this extension's script in the page and handed to
// Rocketwright, which stores it in a vault: the agent never sees it. It works where another extension's frame made
// the browser stop debugging the tab.
async function captureSecret(p) {
  if (!(await storageProtected)) return { refused: 'this browser cannot protect the extension settings from web pages, so capturing secrets stays off' };
  const settings = await fillSettings();
  if (!settings.capture) return { refused: 'capturing secrets shown on a page is turned off in the Rocketwright extension settings' };
  const match = String(p.match || '').trim();
  if (match.length < 3) return { refused: 'give at least 3 characters of the tab address' };
  const sites = (p.sites || []).map(String);
  const adopt = await adoptSettings();
  // Only the site and path of each tab are compared (never its query string, which can hold codes), only on
  // HTTPS, only on the sites that issue that kind of secret, never on a site the user excluded.
  const tabs = (await chrome.tabs.query({})).map((t) => {
    try { const u = new URL(t.url || ''); return { t, u }; } catch { return null; }
  }).filter((x) => x && (x.u.protocol === 'https:' || /^(localhost|127\.0\.0\.1)$/.test(x.u.hostname))
    && (x.u.hostname + x.u.pathname).includes(match.replace(/^https?:\/\//, ''))
    && (!sites.length || hostAllowed(x.u.hostname, sites)) && !hostAllowed(x.u.hostname, adopt.neverAdopt));
  const tab = tabs.sort((a, b) => (b.t.lastAccessed || 0) - (a.t.lastAccessed || 0))[0];
  if (!tab) return {};
  const host = tab.u.hostname;
  const found = await chrome.tabs.sendMessage(tab.t.id, { type: 'findSecret', source: String(p.source || '') }, { frameId: 0 }).catch(() => null);
  const values = [...new Set(found?.values || [])];
  if (values.length !== 1) return { host };
  // Not asked when the user turned questions about secrets off, in these settings only.
  const ask = (p.confirm || settings.confirm) && settings.askSecrets !== false;
  if (ask) {
    const ok = await askUser({ title: 'Rocketwright wants to capture a secret shown on a page', labels: ['Website', 'Secret', 'Stored'], note: 'The agent never sees the secret. No answer within 2 minutes means no.', domain: host, item: String(p.what || 'secret'), source: 'capture', fields: [`into ${String(p.to || 'a vault')}`], totp: true });
    // Read the same as a miss: a refusal must not tell the agent that such a secret was on the page.
    if (!ok) return {};
  }
  return { host, value: values[0], asked: ask };
}

async function fillAudit(p) {
  const entry = {
    at: String(p.at || new Date().toISOString()), domain: String(p.domain || ''), item: String(p.item || ''), source: String(p.source || ''),
    filled: (p.filled || []).map(String), approval: String(p.approval || ''), ...(p.sensitive === true ? { sensitive: true } : {}),
  };
  const { fillHistory = [] } = await store.get('fillHistory');
  await store.set({ fillHistory: [entry, ...fillHistory].slice(0, HISTORY_MAX) });
  return {};
}

const fromConfirmWindow = (sender) => sender.id === chrome.runtime.id && String(sender.url || '').startsWith(chrome.runtime.getURL('confirm.html'));

// ---------- recording by demonstration ----------

function demo(action, extra) {
  return new Promise((resolve) => {
    const reqId = reqSeq++;
    demoWaiters.set(reqId, resolve);
    send({ type: 'demo', action, reqId, ...extra });
    setTimeout(() => { if (demoWaiters.delete(reqId)) resolve('Error: Rocketwright did not answer.'); }, 5000);
  });
}

async function startDemo(name, tab) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return 'Error: connect to Rocketwright first.';
  const text = await demo('start', { name, url: tab.url });
  if (!text.startsWith('Error')) {
    await store.set({ recording: { name, tabId: tab.id, steps: 0 } });
    notifyRecording(tab.id);
  }
  refreshBadge();
  return text;
}

async function stopDemo() {
  await stepChain;
  const { recording } = await store.get('recording');
  if (!recording) return 'Nothing to stop.';
  await chrome.storage.local.remove('recording');
  notifyRecording(recording.tabId);
  refreshBadge();
  return demo('stop', {});
}

chrome.webNavigation.onCommitted.addListener(async (d) => {
  if (d.frameId !== 0) return;
  const { recording } = await store.get('recording');
  if (recording?.tabId !== d.tabId) return;
  if (['typed', 'auto_bookmark', 'generated'].includes(d.transitionType)) recordStep({ do: 'goto', url: d.url });
});

// Steps arrive in bursts (fill then press), so the counter is serialized through one promise chain.
let stepChain = Promise.resolve();
function recordStep(step) {
  stepChain = stepChain.then(async () => {
    const { recording } = await store.get('recording');
    if (!recording) return;
    send({ type: 'recorded', step });
    recording.steps++;
    await store.set({ recording });
  });
  return stepChain;
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  (async () => {
    // Scripts in web pages may only report recorded steps; everything else comes from the extension's own pages.
    if (sender.id !== chrome.runtime.id || (sender.tab && !fromConfirmWindow(sender) && !['step', 'isRecording', 'foreignExtension', 'isDriven'].includes(msg.type))) return reply({});
    switch (msg.type) {
      case 'isDriven':
        await restored;
        return reply({ driven: !!sender.tab && attached.has(sender.tab.id) });
      case 'foreignExtension': {
        // Kept for the page's lifetime: an agent taking the tab later is told at once, before the browser cuts in.
        if (!sender.tab) return reply({});
        const report = { type: 'foreignExtension', tabId: sender.tab.id, url: sender.tab.url || '', id: String(msg.id || '').slice(0, 40) };
        foreignTabs.set(sender.tab.id, report);
        if (attached.has(sender.tab.id)) send(report);
        return reply({});
      }
      case 'step': {
        const { recording } = await store.get('recording');
        if (recording && sender.tab?.id === recording.tabId) await recordStep(msg.step);
        return reply({});
      }
      case 'isRecording': {
        const { recording } = await store.get('recording');
        return reply({ recording: !!recording && sender.tab?.id === recording.tabId });
      }
      case 'connect':
        // An empty token field means "pair automatically".
        if (msg.token.trim()) await store.set({ token: msg.token.trim(), port: Number(msg.port) || 8932, autoConnect: true });
        else { await chrome.storage.local.remove('token'); await store.set({ autoConnect: true }); }
        ws?.close();
        ws = null;
        await connect();
        return reply({});
      case 'disconnect':
        await disconnect();
        return reply({});
      case 'windowName': {
        const found = (await windowNames()).find((w) => w.id === msg.windowId);
        return reply({ key: found?.key || '', name: found?.name || '', manual: !!found?.manual });
      }
      case 'tabName': {
        const x = (await tabNames())[msg.tabId];
        return reply({ name: x?.name || '', manual: !!x?.manual, number: (await tabNumbersNow())[msg.tabId] || 0 });
      }
      case 'offerTab':
        // Only the popup's own click: confirmed is the user's answer to "this site is on the never list".
        if (!fromPopup(sender) || typeof msg.tabId !== 'number') return reply({});
        return reply(await offerTab(msg.tabId, msg.confirmed === true));
      case 'withdrawOffer':
        if (!fromPopup(sender)) return reply({});
        await withdrawOffer();
        return reply({ text: 'Offer withdrawn.' });
      case 'offerOf': {
        const offer = await currentOffer();
        return reply(offer && offer.tabId === msg.tabId ? { offered: true, until: offer.at + OFFER_MS } : { offered: false });
      }
      case 'unshare':
        await detach(msg.tabId, 'unshared');
        return reply({ text: 'Tab released.' });
      case 'drivenTabs':
        return reply({ tabs: await drivenTabs() });
      case 'showTab':
        // The user clicked a driven tab in the popup: they go and look at it, even in a window left in the Dock.
        await showTabNow(msg.tabId);
        return reply({ ok: true });
      case 'isShared':
        return reply({ shared: attached.has(msg.tabId) });
      case 'setAgentWindow':
        if (typeof msg.windowId !== 'number') {
          await chrome.storage.session.remove('pickedAgentWindow');
          return reply({ text: 'The agent opens its tabs in the window you used last.' });
        }
        await chrome.storage.session.set({ pickedAgentWindow: msg.windowId });
        return reply({ text: 'The agent will open its tabs in this window only.' });
      case 'getAgentWindow': {
        const { pickedAgentWindow: id } = await chrome.storage.session.get('pickedAgentWindow');
        return reply({ windowId: typeof id === 'number' ? id : null });
      }
      case 'fillRequest': {
        if (!fromConfirmWindow(sender)) return reply({});
        const pending = pendingFills.get(msg.id);
        if (pending) pending.shown = true;
        return reply({ request: pending?.request || null });
      }
      case 'fillAnswer': {
        if (!fromConfirmWindow(sender)) return reply({});
        pendingFills.get(msg.id)?.done(msg.ok === true);
        return reply({});
      }
      case 'demoStart':
        return reply({ text: await startDemo(msg.name, msg.tab) });
      case 'demoStop':
        return reply({ text: await stopDemo() });
    }
  })();
  return true;
});

// The relay is a detached daemon that takes a moment to listen when Rocketwright starts, or when a newer
// Rocketwright replaces it: retry after 1, 2, 4, 8 and 16 s before leaving it to the 30 s alarm.
let quickRetries = 0;
function retrySoon() {
  if (quickRetries < 5) setTimeout(autoConnect, 1000 * 2 ** quickRetries++);
}

// Reconnect automatically: on browser start, on install, and every 30 s while Rocketwright is down.
async function autoConnect() {
  const { autoConnect: on = true } = await store.get('autoConnect');
  if (on) connect();
}
const ensureAlarm = () => chrome.alarms.create('rocketwright-reconnect', { periodInMinutes: 0.5 });
chrome.runtime.onStartup.addListener(() => { ensureAlarm(); autoConnect(); });
// Whether an update comes from a version older than the bank, payment and crypto setting.
function beforeSensitiveSetting(previousVersion) {
  const v = String(previousVersion || '').split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((v[i] || 0) !== SENSITIVE_SINCE[i]) return (v[i] || 0) < SENSITIVE_SINCE[i];
  }
  return false;
}

// What the user had keeps working: before this setting existed, every site was filled.
async function keepSensitiveSitesOpen(details) {
  if (details.reason !== 'update' || !beforeSensitiveSetting(details.previousVersion)) return;
  const { fillSettings: saved } = await store.get('fillSettings');
  if (!saved || saved.sensitive === undefined) await store.set({ fillSettings: { ...(saved || {}), sensitive: 'allow' } });
}

chrome.runtime.onInstalled.addListener(async (details) => {
  await keepSensitiveSitesOpen(details);
  await chrome.storage.local.remove('recording');
  ensureAlarm();
  autoConnect();
});
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== 'rocketwright-reconnect') return;
  autoConnect();
  releaseIdleTabs();
});
autoConnect();
