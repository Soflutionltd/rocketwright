const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage(msg);
let tab = null;
let labelLoaded = false;
let windowNameLoaded = false;
let tabNameLoaded = false;
let tabName = { name: '', manual: false };
// What the top line shows: browser › window › tab.
const path = { browser: '', window: '', tab: '' };

/** "brave-soflution" as people say it: "Brave Soflution". */
const spoken = (key) => key.split('-').filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

/** Connected without a name: said in orange. Not connected: the last name known, else nothing to say yet. */
function renderPath(named, connected) {
  const unnamed = connected && !named;
  const parts = [
    unnamed ? Object.assign(document.createElement('span'), { className: 'missing', textContent: 'Unnamed browser' })
      : path.browser && Object.assign(document.createElement('b'), { textContent: path.browser }),
    path.window && document.createTextNode(`${path.browser || unnamed ? ' › ' : ''}${path.window}`),
    path.tab && (path.browser || unnamed || path.window) && document.createTextNode(' › '),
    path.tab && Object.assign(document.createElement('b'), { textContent: path.tab }),
  ].filter(Boolean);
  $('path').replaceChildren(...parts);
}

async function render() {
  const s = await chrome.storage.local.get(['status', 'statusDetail', 'token', 'port', 'recording', 'label', 'name', 'named', 'profileName']);
  const connected = s.status === 'connected';
  $('dot').className = s.status || '';
  $('status').textContent = connected ? 'Connected to Rocketwright.' : (s.statusDetail || 'Not connected.');
  if (!$('token').value && s.token) $('token').value = s.token;
  if (!$('port').value) $('port').value = s.port || 8932;
  // The name agents use for this browser, shown ready to change: the one the user gave, else the one Rocketwright
  // found (the browser profile's). A browser with neither has only its brand ("brave"), which says nothing when
  // there are several: the field stays empty and asks for a name.
  const named = !!s.label || s.named !== false;
  if (!labelLoaded && (s.label || (named && s.name))) { $('label').value = s.label || s.name; labelLoaded = true; }
  $('labelCard').classList.toggle('ask', connected && !named);
  $('nameInfo').textContent = !connected
    ? 'Each browser profile gets a name of its own, the same in all its windows.'
    : named
      ? `Agents know this browser as "${s.name}", whatever the window. Change its name above if you like.`
      : `This browser has no name yet: agents only see "${s.name}". Give it one (e.g. Work) to tell it from your other browsers.`;
  // As people call it: the name the user gave, else the profile's ("Soflution"), else Rocketwright's ("Brave 2").
  path.browser = named ? (s.label || s.profileName || (s.name ? spoken(s.name) : '')) : '';
  // This window's id (never given to another window) and name (its profile's and its number), the name ready to change.
  if (tab && !windowNameLoaded) {
    const { key, name, manual } = await send({ type: 'windowName', windowId: tab.windowId });
    // "W2" is window 2 of this browser: counted in this browser only, kept while the window is open.
    const n = /^w\d+$/i.test(key || '') ? key.slice(1) : '';
    $('windowKey').textContent = n ? `· ${n}` : '';
    $('windowName').value = name || '';
    path.window = n ? `Window ${n}` : '';
    $('windowNameInfo').textContent = n
      ? `Window ${n} of this browser, until it closes: tell your agent "work in window ${n}" and its tabs open here. ${manual ? 'You chose this name.' : 'Name it above if you like.'}`
      : '';
    windowNameLoaded = true;
  }
  // This tab's name (after its site, unique in this browser), ready to change; agents can take the tab by it.
  if (tab && !tabNameLoaded) {
    const { name, manual } = await send({ type: 'tabName', tabId: tab.id });
    $('tabName').value = name || '';
    tabName = { name: name || '', manual: !!manual };
    tabNameLoaded = true;
  }
  // The tab's number comes from Rocketwright a moment after the tab opened: read again on each change.
  if (tab) {
    const { number } = await send({ type: 'tabName', tabId: tab.id });
    $('tabNumber').textContent = number ? `· ${number}` : '';
    path.tab = number ? `Tab ${number}` : tabName.name;
    const how = tabName.manual ? 'You chose this name; clear it to get the automatic one back.' : 'Named after its site; name it above if you like.';
    $('tabNameInfo').textContent = number
      ? `Tab ${number} in all your browsers, as long as it stays open: tell your agent "work in tab ${number}"${tabName.name ? ` or "work in tab ${tabName.name}"` : ''}. ${how}`
      : tabName.name ? `Agents can take this tab by its name: "work in tab ${tabName.name}". ${how}` : '';
  }
  renderPath(named, connected);
  $('connect').classList.toggle('hidden', connected);
  $('disconnect').classList.toggle('hidden', !connected);
  $('share').disabled = !connected || !tab;
  if (tab) {
    const { shared } = await send({ type: 'isShared', tabId: tab.id });
    $('share').textContent = shared ? 'Release this tab' : 'Share with agent';
    $('share').dataset.shared = shared ? '1' : '';
  }
  if (tab) {
    const { windowId } = await send({ type: 'getAgentWindow' });
    const isAgent = windowId === tab.windowId;
    $('agentWindow').dataset.picked = isAgent ? '1' : '';
    $('agentWindow').textContent = isAgent ? 'Stop keeping the agent to this window' : 'Keep the agent to this window';
    $('windowInfo').textContent = isAgent
      ? 'The agent opens its tabs here only.'
      : windowId === null
        ? 'The agent works with the tabs you already have open, and opens new ones in the window you used last.'
        : 'The agent opens its new tabs in another window of this profile.';
  }
  await renderDriven(connected);
  const rec = s.recording;
  $('recStart').classList.toggle('hidden', !!rec);
  $('recStop').classList.toggle('hidden', !rec);
  $('recStart').disabled = !connected;
  $('flow').disabled = !!rec;
  if (rec) $('flow').value = rec.name;
  $('recinfo').textContent = rec ? `● Recording "${rec.name}": ${rec.steps} step${rec.steps === 1 ? '' : 's'}` : '';
}

// The tabs agents drive in this browser, each with its window, its place from the left and the conversation that
// drives it: several agents at once stay tellable apart. A click goes to the tab.
async function renderDriven(connected) {
  const { tabs = [] } = connected ? await send({ type: 'drivenTabs' }) : {};
  $('drivenBox').classList.toggle('hidden', !tabs.length);
  const rows = tabs.map((t) => {
    const row = document.createElement('button');
    row.className = 'driven';
    const where = document.createElement('span');
    where.className = 'where';
    const n = /^w\d+$/i.test(t.windowKey) ? t.windowKey.slice(1) : t.windowKey;
    where.textContent = `Window ${n} › ${t.number ? `Tab ${t.number}` : `tab ${t.index} from the left`}${t.tabName ? ` "${t.tabName}"` : ''}${t.site ? ` · ${t.site}` : ''}`;
    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = t.label || 'An agent';
    row.append(who, where);
    row.title = t.title;
    row.onclick = () => send({ type: 'showTab', tabId: t.tabId });
    return row;
  });
  $('driven').replaceChildren(...rows);
}

$('connect').onclick = async () => {
  // Pairing needs native messaging, optional in the Chrome Web Store build: ask for it inside the click,
  // before any other await, so the browser counts it as a user gesture. Refused, the token still works.
  const optional = (chrome.runtime.getManifest().optional_permissions || []).includes('nativeMessaging');
  if (optional && !$('token').value.trim()) await chrome.permissions.request({ permissions: ['nativeMessaging'] }).catch(() => false);
  await send({ type: 'connect', token: $('token').value, port: $('port').value });
  setTimeout(render, 400);
};
$('saveWindowName').onclick = async () => {
  if (!tab) return;
  const { text } = await send({ type: 'setWindowName', windowId: tab.windowId, name: $('windowName').value });
  windowNameLoaded = false;
  await render();
  if (text?.startsWith('Error')) $('windowNameInfo').textContent = text;
};
$('saveTabName').onclick = async () => {
  if (!tab) return;
  const { text } = await send({ type: 'setTabName', tabId: tab.id, name: $('tabName').value });
  tabNameLoaded = false;
  await render();
  if (text?.startsWith('Error')) $('tabNameInfo').textContent = text;
};
$('saveLabel').onclick = async () => {
  await send({ type: 'setLabel', label: $('label').value });
  setTimeout(render, 600);
};
$('disconnect').onclick = async () => { await send({ type: 'disconnect' }); render(); };
$('agentWindow').onclick = async () => {
  // A second click lets the agent go back to the window used last.
  const r = await send({ type: 'setAgentWindow', windowId: $('agentWindow').dataset.picked ? null : tab.windowId });
  $('msg').textContent = r.text;
  render();
};
$('share').onclick = async () => {
  const r = await send({ type: $('share').dataset.shared ? 'unshare' : 'share', tabId: tab.id });
  $('msg').textContent = r.text;
  render();
};
$('recStart').onclick = async () => {
  const name = $('flow').value.trim().replace(/[^\w.-]+/g, '-');
  if (!name) { $('msg').textContent = 'Give the flow a name first.'; return; }
  const r = await send({ type: 'demoStart', name, tab: { id: tab.id, url: tab.url } });
  $('msg').textContent = r.text.startsWith('Error') ? r.text : 'Do the task in this tab. Click Stop when done.';
  render();
};
$('recStop').onclick = async () => {
  const r = await send({ type: 'demoStop' });
  $('msg').textContent = r.text;
  render();
};

$('settings').onclick = (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); };
chrome.storage.onChanged.addListener(render);
chrome.tabs.query({ active: true, currentWindow: true }).then(([t]) => { tab = t || null; render(); });
