/**
 * The guardrails Rocketwright brings to a hub: rules that send an agent's browser work to Rocketwright instead of a
 * shell command or another browser tool. Their user sets each one's mode in the extension's own settings page
 * (extension/guardrails.json names them there); Rocketwright gives the rules with those modes in its initialize
 * answer, and again in a `notifications/com.soflution.mcphub/guardrails` notification when the user changes them.
 * A hub that understands `com.soflution.mcphub/guardrails` applies them; any other client ignores them, and
 * Rocketwright works the same without a hub.
 *
 * Each rule: `id`, its name in the extension's settings (never sent to the hub); `tool`, the agent's tool watched
 * (a `*` pattern); `match`, a regular expression on what that tool is given (for Bash, each command from its
 * start); `use`, the Rocketwright tool to call instead; `why`, the reason shown to the agent.
 */
export const HUB_GUARDRAILS = 'com.soflution.mcphub/guardrails';
export const GUARDRAILS_NOTIFICATION = `notifications/${HUB_GUARDRAILS}`;

/** auto: refuse the call and send the agent to Rocketwright; ask: put it to the user; off: let it through. */
export type GuardMode = 'auto' | 'ask' | 'off';
export const GUARD_MODES: readonly GuardMode[] = ['auto', 'ask', 'off'];

export interface Guardrail {
  id: string;
  tool: string;
  match?: string;
  use: string;
  why: string;
}

// The expressions are written out as they were in hubs' configurations, so a hub that already has a rule takes
// it over instead of offering it a second time.
const BROWSERS = 'Google Chrome|Brave|Safari|Chromium|Arc';

export const GUARDRAILS: readonly Guardrail[] = [
  {
    id: 'open-browser-app',
    tool: 'Bash',
    match: `^open\\s+(-[a-zA-Z]+\\s+)*-a\\s+.*(${BROWSERS})`,
    use: 'fl_open',
    why: 'Open pages with Rocketwright, in a background tab.',
  },
  {
    id: 'open-url',
    tool: 'Bash',
    match: '^open\\s+[\'"]?https?://',
    use: 'fl_open',
    why: 'Never open a page in the foreground: Rocketwright opens it in a background tab.',
  },
  {
    id: 'applescript-browser',
    tool: 'Bash',
    match: '^osascript\\b.*(Google Chrome|Brave|Safari|Arc|Chromium)',
    use: 'fl_act',
    why: 'The browser is driven through Rocketwright, not AppleScript.',
  },
  {
    id: 'playwright-cli',
    tool: 'Bash',
    match: '^(playwright|puppeteer)\\s+(open|codegen|screenshot|pdf|cr|chromium|install)\\b',
    use: 'fl_open',
    why: 'Browser work goes through Rocketwright.',
  },
  {
    id: 'cdp-script',
    tool: 'Bash',
    match: '^(node|python3?|deno|bun)\\b.*(connectOverCDP|connect_over_cdp|remote-debugging-port|:9222)',
    use: 'fl_act',
    why: 'No hand-written CDP script: Rocketwright drives the browser.',
  },
  {
    id: 'claude-in-chrome',
    tool: 'mcp__claude-in-chrome__*',
    use: 'fl_open',
    why: "The user's browser work goes through Rocketwright.",
  },
  {
    id: 'computer-use-browser',
    tool: 'mcp__computer-use__*',
    match: '(Brave|Google Chrome|Safari|Arc|Chromium|com\\.brave|com\\.google\\.Chrome)',
    use: 'fl_show',
    why: 'A browser is driven through Rocketwright, not by clicking on screen.',
  },
  {
    id: 'built-in-browser-signed-in',
    tool: 'mcp__Claude_Browser__*',
    match:
      '^https?://[^/]*(console\\.|dash\\.|admin\\.|accounts\\.|login\\.|appstoreconnect|developer\\.apple|entra\\.|portal\\.azure|dashboard\\.stripe|github\\.com/(settings|organizations))|^https?://[^/]+/[^?#]*(admin|login|signin|sign-in|dashboard|settings|account)',
    use: 'fl_open',
    why: "Signed-in pages go through Rocketwright, where the user's sessions are.",
  },
];

/** The mode the user chose for each rule, by id, in the extension's settings. A rule not in it has none. */
let modes: Record<string, GuardMode> = {};

/** Keeps only known rules and known modes: anything else from an extension is ignored. */
export function cleanModes(raw: unknown): Record<string, GuardMode> {
  const clean: Record<string, GuardMode> = {};
  if (!raw || typeof raw !== 'object') return clean;
  for (const rule of GUARDRAILS) {
    const mode = (raw as Record<string, unknown>)[rule.id];
    if (typeof mode === 'string' && (GUARD_MODES as readonly string[]).includes(mode)) clean[rule.id] = mode as GuardMode;
  }
  return clean;
}

/** Sets the user's modes; true when they changed. */
export function setGuardrailModes(next: Record<string, GuardMode>): boolean {
  const clean = cleanModes(next);
  if (GUARDRAILS.every((rule) => clean[rule.id] === modes[rule.id])) return false;
  modes = clean;
  return true;
}

/** The rules as a hub reads them: each with the user's mode, or none to follow the hub's default mode. */
export function guardrailRoutes(): Record<string, unknown>[] {
  return GUARDRAILS.map(({ id, ...rule }) => (modes[id] ? { ...rule, mode: modes[id] } : { ...rule }));
}

/** What Rocketwright adds to the experimental capabilities of its initialize answer. */
export function guardrailsCapability(): Record<string, unknown> {
  return { [HUB_GUARDRAILS]: { routes: guardrailRoutes() } };
}
