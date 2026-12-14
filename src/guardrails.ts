/**
 * The guardrails Rocketwright offers a hub: rules that send an agent's browser work to Rocketwright instead of a
 * shell command or another browser tool. A hub that understands `com.soflution.mcphub/guardrails` lists them in
 * Rocketwright's own settings, off until its user turns them on; the mode of each one stays the user's. Any other
 * client ignores them, and Rocketwright works the same without a hub.
 *
 * Each rule: `tool`, the agent's tool watched (a `*` pattern); `match`, a regular expression on what that tool is
 * given (for Bash, each command from its start); `use`, the Rocketwright tool to call instead; `why`, the reason
 * shown to the agent.
 */
export const HUB_GUARDRAILS = 'com.soflution.mcphub/guardrails';

export interface Guardrail {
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
    tool: 'Bash',
    match: `^open\\s+(-[a-zA-Z]+\\s+)*-a\\s+.*(${BROWSERS})`,
    use: 'fl_open',
    why: 'Open pages with Rocketwright, in a background tab.',
  },
  {
    tool: 'Bash',
    match: '^open\\s+[\'"]?https?://',
    use: 'fl_open',
    why: 'Never open a page in the foreground: Rocketwright opens it in a background tab.',
  },
  {
    tool: 'Bash',
    match: '^osascript\\b.*(Google Chrome|Brave|Safari|Arc|Chromium)',
    use: 'fl_act',
    why: 'The browser is driven through Rocketwright, not AppleScript.',
  },
  {
    tool: 'Bash',
    match: '^(playwright|puppeteer)\\s+(open|codegen|screenshot|pdf|cr|chromium|install)\\b',
    use: 'fl_open',
    why: 'Browser work goes through Rocketwright.',
  },
  {
    tool: 'Bash',
    match: '^(node|python3?|deno|bun)\\b.*(connectOverCDP|connect_over_cdp|remote-debugging-port|:9222)',
    use: 'fl_act',
    why: 'No hand-written CDP script: Rocketwright drives the browser.',
  },
  {
    tool: 'mcp__claude-in-chrome__*',
    use: 'fl_open',
    why: "The user's browser work goes through Rocketwright.",
  },
  {
    tool: 'mcp__computer-use__*',
    match: '(Brave|Google Chrome|Safari|Arc|Chromium|com\\.brave|com\\.google\\.Chrome)',
    use: 'fl_show',
    why: 'A browser is driven through Rocketwright, not by clicking on screen.',
  },
  {
    tool: 'mcp__Claude_Browser__*',
    match:
      '^https?://[^/]*(console\\.|dash\\.|admin\\.|accounts\\.|login\\.|appstoreconnect|developer\\.apple|entra\\.|portal\\.azure|dashboard\\.stripe|github\\.com/(settings|organizations))|^https?://[^/]+/[^?#]*(admin|login|signin|sign-in|dashboard|settings|account)',
    use: 'fl_open',
    why: "Signed-in pages go through Rocketwright, where the user's sessions are.",
  },
];

/** What Rocketwright adds to the experimental capabilities of its initialize answer. */
export function guardrailsCapability(): Record<string, unknown> {
  return { [HUB_GUARDRAILS]: { routes: GUARDRAILS.map((rule) => ({ ...rule })) } };
}
