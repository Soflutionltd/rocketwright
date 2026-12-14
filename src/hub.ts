import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { GUARDRAILS_NOTIFICATION, guardrailRoutes, guardrailsCapability } from './guardrails.js';

/**
 * What a hub can do for Rocketwright, when Rocketwright runs behind one (one process for all the user's agents,
 * often inside the hub's sandbox). The hub says what it offers in the `experimental` capabilities of its
 * `initialize`; a client that says nothing gets nothing new, and Rocketwright works as it does without a hub.
 *
 * - state: Rocketwright tells the hub while it drives tabs, so the hub does not stop it for inactivity and lose them.
 * - launch: the hub opens a browser for Rocketwright, from the list its user wrote, when a sandbox forbids
 *   Rocketwright from running `open` itself.
 * - session: the hub tells Rocketwright when a conversation has ended, so its tabs are let go at once.
 * - vault: the hub stores a secret Rocketwright captured, under a name its user allowed, when a sandbox keeps
 *   Rocketwright from the hub's own vault.
 * - guardrails: Rocketwright gives the hub its guardrails with the modes its user set in the extension, and gives
 *   them again when the user changes them (see guardrails.ts).
 *
 * The keys are McpHub's; any hub may speak them.
 */
export const HUB_STATE = 'com.soflution.mcphub/state';
export const HUB_LAUNCH = 'com.soflution.mcphub/launch';
export const HUB_SESSION = 'com.soflution.mcphub/session';
export const HUB_VAULT = 'com.soflution.mcphub/vault';
/** Asks a hub to read back a secret of its vault, among the names its user allows Rocketwright to read. */
export const HUB_VAULT_READ = 'com.soflution.mcphub/vault/read';
const STATE_NOTIFICATION = `notifications/${HUB_STATE}`;
const SESSION_CLOSED_NOTIFICATION = `notifications/${HUB_SESSION}/closed`;

const servers = new Set<McpServer>();
/** What each connected client was last told. */
const told = new WeakMap<McpServer, boolean>();
let holding = false;
const hubListeners: (() => void)[] = [];

/** Called each time a hub finishes connecting (one that listens to Rocketwright's state). */
export function onHubInitialized(fn: () => void) {
  hubListeners.push(fn);
}

/** Gives every connected hub the guardrails again, with the modes the user just set in the extension. */
export function announceGuardrails() {
  for (const s of servers) {
    if (!offered(s, HUB_STATE)) continue;
    s.server.notification({ method: GUARDRAILS_NOTIFICATION, params: { routes: guardrailRoutes() } }).catch(() => { /* the client is gone */ });
  }
}

function offered(s: McpServer, key: string): unknown {
  const experimental = s.server.getClientCapabilities()?.experimental as Record<string, unknown> | undefined;
  return experimental?.[key];
}

function tell(s: McpServer) {
  if (!offered(s, HUB_STATE)) return;
  // Nothing to say to a hub that was never told Rocketwright holds something.
  if ((told.get(s) ?? false) === holding) return;
  told.set(s, holding);
  s.server.notification({ method: STATE_NOTIFICATION, params: { holdsState: holding } }).catch(() => { /* the client is gone */ });
}

/** Rocketwright drives tabs, or no longer does: a hub that listens keeps the process alive meanwhile. */
export function holdsState(holds: boolean) {
  if (holds === holding) return;
  holding = holds;
  for (const s of servers) tell(s);
}

/**
 * Connects a server to what its client may offer as a hub. onSessionClosed gets the id of a conversation the hub
 * says has ended (the `id` of `com.soflution.mcphub/session` in the calls' `_meta`).
 */
export function attachHub(s: McpServer, onSessionClosed: (sessionId: string) => void) {
  // Asked for in the answer to initialize: a hub only sends the end of a conversation to servers that want it.
  // The guardrails Rocketwright brings to a hub (see guardrails.ts), with the modes its user set in the extension.
  s.server.registerCapabilities({ experimental: { [HUB_SESSION]: {}, ...guardrailsCapability() } });
  s.server.setNotificationHandler(
    z.object({ method: z.literal(SESSION_CLOSED_NOTIFICATION), params: z.looseObject({ id: z.string().min(1).max(100) }) }),
    (n) => { onSessionClosed(n.params.id); },
  );
  servers.add(s);
  const initialized = s.server.oninitialized;
  s.server.oninitialized = () => {
    initialized?.();
    tell(s);
    if (offered(s, HUB_STATE)) for (const fn of hubListeners) fn();
  };
  const closed = s.server.onclose;
  s.server.onclose = () => { servers.delete(s); closed?.(); };
}

/** "/Applications/Brave Browser.app" and "Brave Browser" are the same application. */
function appKey(app: string): string {
  return (app.split('/').filter(Boolean).pop() ?? '').replace(/\.app$/i, '').trim().toLowerCase();
}

function launchEntry(app: string): { server: McpServer; id: string } | null {
  for (const server of servers) {
    const apps = (offered(server, HUB_LAUNCH) as { apps?: unknown } | undefined)?.apps;
    if (!Array.isArray(apps)) continue;
    const entry = (apps as { id?: unknown; app?: unknown }[]).find((a) => typeof a?.id === 'string' && typeof a?.app === 'string' && appKey(a.app) === appKey(app));
    if (entry) return { server, id: entry.id as string };
  }
  return null;
}

/**
 * Asks the hub to open an application with these arguments. false when no connected hub offers this application:
 * the caller then opens it itself. A hub that offers it and refuses (an argument outside its user's list) throws,
 * with the hub's own words.
 */
export async function launchViaHub(app: string, args: string[]): Promise<boolean> {
  const entry = launchEntry(app);
  if (!entry) return false;
  try {
    await entry.server.server.request({ method: HUB_LAUNCH, params: { app: entry.id, args } }, z.looseObject({}), { timeout: 30000 });
  } catch (e) {
    throw new Error(`the hub was asked to open ${app} (its "launch" entry "${entry.id}") and refused: ${(e as Error).message}`);
  }
  return true;
}

/** The connected hub that offers its vault, with the names its user allows (e.g. "CLOUDFLARE_*", "acme/STRIPE_*"). */
function vaultHub(): { server: McpServer; names: string[] } | null {
  for (const server of servers) {
    const names = (offered(server, HUB_VAULT) as { names?: unknown } | undefined)?.names;
    if (Array.isArray(names)) return { server, names: names.filter((n): n is string => typeof n === 'string') };
  }
  return null;
}

/**
 * Asks the hub to store a secret in its vault. false when no connected hub offers its vault: the caller stores it
 * another way. A hub that offers it and refuses (a name outside its user's list, a name already there) throws, with
 * the hub's own words. The value goes to the hub only, never into a message to the agent.
 */
export async function storeViaHub(name: string, tenant: string | undefined, value: string): Promise<boolean> {
  const hub = vaultHub();
  if (!hub) return false;
  try {
    await hub.server.server.request({ method: HUB_VAULT, params: { name, value, ...(tenant ? { tenant } : {}) } }, z.looseObject({}), { timeout: 30000 });
  } catch (e) {
    const allowed = hub.names.length ? hub.names.join(', ') : 'none';
    throw new Error(`the hub refused to store ${tenant ? `${tenant}/` : ''}${name} (names it allows for Rocketwright: ${allowed}): ${(e as Error).message}`);
  }
  return true;
}

/**
 * Asks the hub for a secret of its vault, to type it into a page. null when no connected hub offers reading: the
 * caller reads it another way. A hub that offers it and refuses (a name outside its user's list, a missing name)
 * throws, with the hub's own words. The value is for the page only, never for a message to the agent.
 */
export async function readViaHub(name: string, tenant: string | undefined): Promise<string | null> {
  for (const server of servers) {
    const read = (offered(server, HUB_VAULT) as { read?: unknown } | undefined)?.read;
    if (!Array.isArray(read)) continue;
    let answer: { value?: unknown };
    try {
      answer = await server.server.request({ method: HUB_VAULT_READ, params: { name, ...(tenant ? { tenant } : {}) } }, z.looseObject({ value: z.string().optional() }), { timeout: 30000 });
    } catch (e) {
      const allowed = read.filter((n): n is string => typeof n === 'string').join(', ') || 'none';
      throw new Error(`the hub refused to read ${tenant ? `${tenant}/` : ''}${name} (names it lets Rocketwright read: ${allowed}): ${(e as Error).message}`);
    }
    if (typeof answer.value !== 'string' || !answer.value) throw new Error('the hub answered without the secret: nothing was pasted.');
    return answer.value;
  }
  return null;
}

/** Whether a connected hub stores secrets for Rocketwright (its vault, under the names its user allows). */
export function hubStoresSecrets(): boolean {
  return vaultHub() !== null;
}
