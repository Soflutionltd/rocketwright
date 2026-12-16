// Steps only a person can take on a page (a CAPTCHA, a bank's 3-D Secure check, a code sent to them), and how to
// put the page in front of them: the app of the browser profile, the window (out of the Dock) and the tab.
import { platform } from 'node:os';
import { macosApps } from './macos-apps.js';
import { knownBrowsers, localProfiles, lockPid, unreadableDataDirs, type LocalProfile } from './profiles.js';
import { slug } from './relay-protocol.js';

export type HumanStepKind = 'captcha' | '3ds' | 'code';
export interface HumanStep { kind: HumanStepKind; what: string }

/** Runs in the page. Return only the kind of prompt, never a challenge, answer or code. */
export function inlinePrompt(): 'captcha' | 'code' | null {
  let code = false;
  for (const field of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')) {
    const canAnswer = ['text', 'search', 'tel', 'number', 'textarea'].includes(field.type);
    const isCode = field.autocomplete === 'one-time-code';
    if ((!canAnswer && !isCode) || field.readOnly || field.matches(':disabled') ||
        field.closest('[hidden], [inert], [aria-hidden="true"]')) continue;
    if (/^(g-recaptcha|h-captcha|cf-turnstile)-response/i.test(field.name)) continue;
    const rect = field.getBoundingClientRect();
    if (!rect.width || !rect.height || rect.right <= 0 || rect.bottom <= 0 ||
        !field.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    if (isCode && !field.value) code = true;
    if (!canAnswer) continue;
    const labels = [...(field.labels ?? [])].map((label) => label.textContent);
    const labelledBy = (field.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean)
      .map((id) => document.getElementById(id)?.textContent);
    if ([field.name, field.id, field.placeholder, field.title, field.getAttribute('aria-label'), ...labels, ...labelledBy]
      .some((hint) => hint && /captcha/i.test(hint))) return 'captcha';
  }
  return code ? 'code' : null;
}

const hostOf = (u: URL) => u.hostname.toLowerCase();
const isHost = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

/**
 * The step a frame of this address asks of a person, or null. Invisible widgets (reCAPTCHA v3, hCaptcha "invisible")
 * say so in their address and ask nothing; whether a visible one is really on screen is checked by the caller.
 */
export function stepOfFrameUrl(address: string): HumanStep | null {
  let u: URL;
  try { u = new URL(address); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = hostOf(u);
  const whole = `${u.pathname}${u.search}${u.hash}`.toLowerCase();
  if (/size=invisible/.test(whole)) return null;
  if (isHost(host, 'hcaptcha.com')) return { kind: 'captcha', what: 'a CAPTCHA (hCaptcha)' };
  if ((isHost(host, 'google.com') || isHost(host, 'recaptcha.net')) && /\/recaptcha\/(api2|enterprise)\/(anchor|bframe)/.test(whole)) {
    return { kind: 'captcha', what: 'a CAPTCHA (reCAPTCHA)' };
  }
  if (host === 'challenges.cloudflare.com') return { kind: 'captcha', what: 'a CAPTCHA (Cloudflare Turnstile)' };
  if (isHost(host, 'arkoselabs.com') || isHost(host, 'funcaptcha.com')) return { kind: 'captcha', what: 'a CAPTCHA (Arkose)' };
  if (isThreeDS(host, u.pathname.toLowerCase())) return { kind: '3ds', what: 'a 3-D Secure payment check from the bank' };
  return null;
}

const THREE_DS = /(^|[^a-z0-9])(3[-_]?d[-_]?s(ecure)?|three[-_]?d[-_]?s(ecure)?)([-_]?\d)?([^a-z0-9]|$)/;
const CHALLENGE = /challenge|authenticat|creq|\/acs([^a-z0-9]|$)|hosted/;

/**
 * A bank's 3-D Secure page: Stripe's own frames, a bank's access control server (a host label starting with "acs"),
 * or an address that says both 3-D Secure and challenge. "3ds" alone is not enough (3ds.com, a games console page).
 */
function isThreeDS(host: string, path: string): boolean {
  if ((host === 'hooks.stripe.com' || host === 'js.stripe.com') && THREE_DS.test(path)) return true;
  if (host.split('.').slice(0, -2).some((label) => /^acs\d*$|^acs-/.test(label))) return true;
  return THREE_DS.test(path) && CHALLENGE.test(path);
}

/**
 * The browser profile a connected browser runs in: by the profile name its extension found, within its brand (the
 * first word of its key, "brave-soflution" -> brave), else by its key. null when none or several match.
 */
export function profileOf(key: string, profileName: string, profiles = localProfiles()): LocalProfile | null {
  const brand = key.split('-')[0]!.toLowerCase();
  const byName = profileName ? profiles.filter((p) => p.brand.toLowerCase() === brand && slug(p.name) === slug(profileName)) : [];
  if (byName.length === 1) return byName[0]!;
  const byKey = profiles.filter((p) => `${p.brand.toLowerCase()}-${slug(p.name)}` === key.toLowerCase());
  return byKey.length === 1 ? byKey[0]! : null;
}

/**
 * The process of the browser a Rocketwright browser key names, or why it was not found. The profile gives the data
 * folder and its lock gives the process; where a sandbox hides the folder (McpHub's shield hides the browsers' own
 * folders, so the user's main browser has no readable profile), the process is found by the folder it was started
 * with, which the running instances tell without any file read.
 */
export async function browserProcess(key: string, profileName: string): Promise<{ pid: number } | { why: string }> {
  const profiles = localProfiles();
  const profile = profileOf(key, profileName, profiles);
  let browser: { app: string | null; dataDir: string; separate?: boolean } | undefined = profile ?? undefined;
  if (!browser) {
    const brand = key.split('-')[0]!.toLowerCase();
    const hidden = new Set(unreadableDataDirs());
    const candidates = knownBrowsers().filter((b) => b.brand === brand && b.app && hidden.has(b.dataDir));
    if (candidates.length !== 1) return { why: `the app of ${key} was not found among this computer's browser profiles` };
    browser = candidates[0]!;
  }
  const pid = lockPid(browser.dataDir);
  if (pid) return { pid };
  if (platform() !== 'darwin' || !browser.app) return { why: `${key} does not seem to be running` };
  try {
    const said = await macosApps('instance', [browser.app, browser.separate ? browser.dataDir : '-']);
    const found = Number(said);
    return Number.isInteger(found) && found > 0 ? { pid: found } : { why: `${key} does not seem to be running` };
  } catch (err) {
    return { why: `its process was not found (${(err as Error).message})` };
  }
}

/**
 * Brings an app to the front by its process id (macOS), without the Accessibility permission: two instances of one
 * browser share an app id, so only the process tells them apart. '' when done, else why not.
 */
export function activateProcess(pid: number): Promise<string> {
  if (platform() !== 'darwin') return Promise.resolve('bringing the app to the front is done on macOS only');
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve('no process to bring to the front');
  return macosApps('activate', String(pid)).then(
    (said) => (said === 'ok' ? '' : said === 'gone' ? `process ${pid} is gone` : `macOS did not bring process ${pid} to the front`),
    (err: Error) => `bringing the app to the front failed (${err.message}); tell the user which browser, window and tab to look at`,
  );
}
