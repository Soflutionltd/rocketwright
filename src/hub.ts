import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

/**
 * What a hub can do for Rocketwright, when Rocketwright runs behind one (one process for all the user's agents,
 * often inside the hub's sandbox). The hub says what it offers in the `experimental` capabilities of its
 * `initialize`; a client that says nothing gets nothing new, and Rocketwright works as it does without a hub.
 *
 * - state: Rocketwright tells the hub while it drives tabs, so the hub does not stop it for inactivity and lose them.
 * - launch: the hub opens a browser for Rocketwright, from the list its user wrote, when a sandbox forbids
 *   Rocketwright from running `open` itself.
 * - session: the hub tells Rocketwright when a conversation has ended, so its tabs are let go at once.
 *
 * The keys are McpHub's; any hub may speak them.
 */
export const HUB_STATE = 'com.soflution.mcphub/state';
export const HUB_LAUNCH = 'com.soflution.mcphub/launch';
export const HUB_SESSION = 'com.soflution.mcphub/session';
const STATE_NOTIFICATION = `notifications/${HUB_STATE}`;
const SESSION_CLOSED_NOTIFICATION = `notifications/${HUB_SESSION}/closed`;

const servers = new Set<McpServer>();
/** What each connected client was last told. */
const told = new WeakMap<McpServer, boolean>();
let holding = false;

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
  s.server.registerCapabilities({ experimental: { [HUB_SESSION]: {} } });
  s.server.setNotificationHandler(
    z.object({ method: z.literal(SESSION_CLOSED_NOTIFICATION), params: z.looseObject({ id: z.string().min(1).max(100) }) }),
    (n) => { onSessionClosed(n.params.id); },
  );
  servers.add(s);
  const initialized = s.server.oninitialized;
  s.server.oninitialized = () => { initialized?.(); tell(s); };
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
