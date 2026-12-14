// Brings the guardrail modes the user set in the Rocketwright extension to the hub: read from the connected
// browsers once a hub has connected, then again whenever a browser connects or its user changes them.
import { cleanModes, setGuardrailModes, type GuardMode } from './guardrails.js';
import { announceGuardrails, onHubInitialized } from './hub.js';
import { getRelayClient } from './relay-client.js';

/** What an extension answers: its user's modes and when they were saved (0: never). */
interface SavedModes {
  modes: Record<string, GuardMode>;
  savedAt: number;
}

/** When the modes in use were saved: a browser that connects with an older choice does not replace them. */
let appliedSavedAt = 0;
let listening = false;
let watching = false;
let reading: Promise<void> | null = null;
let readAgain = false;

/** The modes the user saved last, across the connected browsers; null when none has saved any. */
async function newestModes(): Promise<SavedModes | null> {
  const relay = getRelayClient();
  if (!relay) return null;
  await relay.ensure();
  let newest: SavedModes | null = null;
  for (const browser of relay.browsers) {
    if (browser.legacy || browser.away) continue;
    const answer = (await relay.request('guardrailModes', { key: browser.key }, 5000).catch(() => null)) as { modes?: unknown; savedAt?: unknown } | null;
    const savedAt = Number(answer?.savedAt) || 0;
    if (savedAt > 0 && (!newest || savedAt > newest.savedAt)) newest = { modes: cleanModes(answer?.modes), savedAt };
  }
  return newest;
}

/** Reads the modes again and tells the hub when they changed. One read at a time; a request meanwhile reads again. */
export function refreshGuardrails(): Promise<void> {
  if (reading) {
    readAgain = true;
    return reading;
  }
  reading = newestModes()
    .then((saved) => {
      // The latest change counts, even once the browser it was made in has closed.
      if (!saved || saved.savedAt <= appliedSavedAt) return;
      appliedSavedAt = saved.savedAt;
      if (setGuardrailModes(saved.modes)) announceGuardrails();
    })
    .catch(() => { /* no relay or no browser yet: the next connection reads again */ })
    .finally(() => {
      reading = null;
      if (readAgain) {
        readAgain = false;
        void refreshGuardrails();
      }
    });
  return reading;
}

/** Once a hub is connected: its guardrails follow the extension's settings. Called once per server built. */
export function watchGuardrails() {
  if (listening) return;
  listening = true;
  onHubInitialized(() => {
    const relay = getRelayClient();
    if (!relay) return;
    if (!watching) {
      watching = true;
      relay.onBrowsers(() => void refreshGuardrails());
      relay.onGuardrailsChanged(() => void refreshGuardrails());
    }
    void refreshGuardrails();
  });
}
