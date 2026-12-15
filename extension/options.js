// Settings page: the only place where the password filling settings change.
const $ = (id) => document.getElementById(id);
const DEFAULTS = { enabled: true, confirm: false, allDomains: true, domains: [], totp: true, capture: true, askSecrets: true, vaultsAllow: [], vaultsDeny: [], sensitive: 'block', sensitiveSites: [], sensitiveOpen: [] };

// Bare domains only: "https://www.GitHub.com/login" becomes "github.com".
function cleanDomain(line) {
  const host = line.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').split(/[/?#:]/)[0].replace(/^www\./, '').replace(/\.$/, '');
  return /^[a-z0-9.-]+\.[a-z0-9-]+$/.test(host) ? host : '';
}

const ADOPT_DEFAULTS = {
  adoptOpenTabs: true,
  neverAdopt: ['1password.com', '1password.eu', '1password.ca', 'bitwarden.com', 'bitwarden.eu', 'lastpass.com', 'dashlane.com', 'keepersecurity.com', 'pass.proton.me'],
};

async function loadTabs() {
  const { adoptSettings, showTabNumber = true } = await chrome.storage.local.get(['adoptSettings', 'showTabNumber']);
  $('showTabNumber').checked = showTabNumber;
  $('showTabNumber').disabled = false;
  const s = { ...ADOPT_DEFAULTS, ...(adoptSettings || {}) };
  $('adoptOpenTabs').checked = s.adoptOpenTabs;
  $('neverAdopt').value = s.neverAdopt.join('\n');
}

async function saveTabs() {
  const neverAdopt = [...new Set($('neverAdopt').value.split('\n').map(cleanDomain).filter(Boolean))];
  await chrome.storage.local.set({ adoptSettings: { adoptOpenTabs: $('adoptOpenTabs').checked, neverAdopt } });
  $('savedTabs').textContent = 'Saved.';
  setTimeout(() => { $('savedTabs').textContent = ''; }, 1500);
}

async function load() {
  const { fillSettings } = await chrome.storage.local.get('fillSettings');
  const s = { ...DEFAULTS, ...(fillSettings || {}) };
  for (const k of ['enabled', 'confirm', 'totp', 'capture', 'askSecrets', 'allDomains']) $(k).checked = s[k];
  $('domains').value = s.domains.join('\n');
  $('domains').disabled = s.allDomains;
  $('vaultsAllow').value = s.vaultsAllow.join('\n');
  $('vaultsDeny').value = s.vaultsDeny.join('\n');
  // Anything but the two open values is blocked, as the extension itself reads it.
  const open = s.sensitive === 'allow' || s.sensitive === 'ask';
  $('sensitiveFill').checked = open;
  $('sensitiveAsk').checked = s.sensitive === 'ask';
  $('sensitiveAsk').disabled = !open;
  $('sensitiveOpen').value = s.sensitiveOpen.join('\n');
  $('sensitiveSites').value = s.sensitiveSites.join('\n');
}

const domainList = (id) => [...new Set($(id).value.split('\n').map(cleanDomain).filter(Boolean))];

// Vault names as the password manager shows them, one per line.
const vaultList = (id) => [...new Set($(id).value.split('\n').map((v) => v.trim()).filter(Boolean))].slice(0, 100);

async function save() {
  const domains = domainList('domains');
  const sensitive = !$('sensitiveFill').checked ? 'block' : $('sensitiveAsk').checked ? 'ask' : 'allow';
  const fillSettings = { enabled: $('enabled').checked, confirm: $('confirm').checked, totp: $('totp').checked, capture: $('capture').checked, askSecrets: $('askSecrets').checked, allDomains: $('allDomains').checked, domains, vaultsAllow: vaultList('vaultsAllow'), vaultsDeny: vaultList('vaultsDeny'), sensitive, sensitiveSites: domainList('sensitiveSites'), sensitiveOpen: domainList('sensitiveOpen') };
  await chrome.storage.local.set({ fillSettings });
  $('domains').disabled = fillSettings.allDomains;
  $('sensitiveAsk').disabled = sensitive === 'block';
  for (const id of ['saved', 'savedSensitive']) $(id).textContent = 'Saved.';
  setTimeout(() => { for (const id of ['saved', 'savedSensitive']) $(id).textContent = ''; }, 1500);
}

// Agent guardrails: one mode per rule, sent to the hub by Rocketwright. No mode saved yet: Block everywhere.
const GUARD_CHOICES = [['auto', 'Block'], ['ask', 'Ask'], ['off', 'Allow']];
let guardrailList = [];

async function loadGuardrails() {
  if (!guardrailList.length) guardrailList = await (await fetch(chrome.runtime.getURL('guardrails.json'))).json();
  const { guardrailModes } = await chrome.storage.local.get('guardrailModes');
  const modes = guardrailModes?.modes || {};
  $('guardrails').replaceChildren(...guardrailList.map((rule) => {
    const row = document.createElement('div');
    row.className = 'row';
    const text = document.createElement('span');
    text.className = 'text';
    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = rule.title;
    const detail = document.createElement('small');
    detail.textContent = rule.detail;
    text.append(title, detail);
    // Three buttons, not a drop-down: a choice is saved on the click itself, within the gesture window below.
    const choice = document.createElement('div');
    choice.className = 'choice';
    choice.setAttribute('role', 'radiogroup');
    choice.setAttribute('aria-label', rule.title);
    for (const [value, label] of GUARD_CHOICES) {
      const option = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = rule.id;
      input.value = value;
      input.checked = (modes[rule.id] || 'auto') === value;
      option.append(input, document.createTextNode(label));
      choice.append(option);
    }
    row.append(text, choice);
    return row;
  }));
}

async function saveGuardrails() {
  const modes = {};
  for (const input of $('guardrails').querySelectorAll('input[type=radio]:checked')) modes[input.name] = input.value;
  await chrome.storage.local.set({ guardrailModes: { modes, savedAt: Date.now() } });
  $('savedGuardrails').textContent = 'Saved. Your agents follow it from their next call.';
  setTimeout(() => { $('savedGuardrails').textContent = ''; }, 2500);
}

function cell(text) {
  const td = document.createElement('td');
  td.textContent = text;
  return td;
}

async function renderHistory() {
  const { fillHistory = [] } = await chrome.storage.local.get('fillHistory');
  const body = $('history');
  body.replaceChildren(...fillHistory.map((h) => {
    const tr = document.createElement('tr');
    tr.append(cell(new Date(h.at).toLocaleString()), cell(h.domain), cell(`${h.item} (${h.source})`), cell(h.filled.join(', ')), cell(h.sensitive ? `${h.approval}, bank, payment or crypto site` : h.approval));
    return tr;
  }));
  $('empty').hidden = fillHistory.length > 0;
}

// A change counts only right after a real press or keystroke in this page: an app toggling a box through the
// accessibility tree (to turn the confirmation off, say) is undone.
let gestureAt = 0;
for (const type of ['pointerdown', 'keydown']) document.addEventListener(type, (e) => { if (e.isTrusted) gestureAt = Date.now(); }, true);
const guarded = (fn) => () => (Date.now() - gestureAt < 2000 ? fn() : Promise.all([load(), loadTabs(), loadGuardrails()]));
for (const id of ['enabled', 'confirm', 'totp', 'capture', 'askSecrets', 'allDomains', 'sensitiveFill', 'sensitiveAsk', 'sensitiveOpen', 'sensitiveSites']) $(id).addEventListener('change', guarded(save));
$('domains').addEventListener('change', guarded(save));
$('vaultsAllow').addEventListener('change', guarded(save));
$('vaultsDeny').addEventListener('change', guarded(save));
$('showTabNumber').addEventListener('change', guarded(() => chrome.storage.local.set({ showTabNumber: $('showTabNumber').checked })));
$('adoptOpenTabs').addEventListener('change', guarded(saveTabs));
$('guardrails').addEventListener('change', guarded(saveGuardrails));
$('neverAdopt').addEventListener('change', guarded(saveTabs));
$('clear').addEventListener('click', async () => { await chrome.storage.local.set({ fillHistory: [] }); renderHistory(); });
chrome.storage.onChanged.addListener((changes) => { if (changes.fillHistory) renderHistory(); });
load();
loadTabs();
loadGuardrails();
renderHistory();
