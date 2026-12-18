import { AsyncLocalStorage } from 'node:async_hooks';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Who is calling. One Rocketwright process can serve several conversations at once (behind a hub such as McpHub,
 * or over HTTP): each tool call then says which conversation it comes from, and a conversation sees and drives its
 * own tabs only. Launched once per conversation (stdio, no hub), every call is the same conversation: LOCAL.
 *
 * This keeps conversations out of each other's way; it is not a security boundary (the caller states who it is).
 */
export interface Conversation {
  id: string;
  /** For people: the agent's app and its project folder ("Claude Code · Courly"), '' when nothing is known. */
  label: string;
  /** What the conversation is doing, as its agent named it ("Entra sign-in"). */
  task?: string;
  /** When its last tool call started: a conversation quiet for long may have ended, or changed identity. */
  lastCall?: number;
  /** Cleanup is exclusive, but ordinary calls in the same conversation still run in parallel. */
  activeCalls?: number;
  finishing?: Promise<string>;
  drained?: () => void;
}

export const LOCAL: Conversation = { id: 'local', label: '' };

/** `_meta` keys McpHub sets on each tools/call: the calling session, and its project folder (a roots/list answer). */
export const SESSION_META = 'com.soflution.mcphub/session';
export const ROOTS_META = 'com.soflution.mcphub/roots';

const store = new AsyncLocalStorage<Conversation>();
const known = new Map<string, Conversation>();

export function currentConversation(): Conversation {
  return store.getStore() ?? LOCAL;
}

export function conversationById(id: string): Conversation | undefined {
  return id === LOCAL.id ? LOCAL : known.get(id);
}

/** A conversation that has ended: its name is free again, and its id starts afresh if it ever calls back. */
export function forgetConversation(id: string) {
  known.delete(id);
}

export function runAs<T>(conversation: Conversation, fn: () => T): T {
  conversation.lastCall = Date.now();
  return store.run(conversation, fn);
}

/** Printable text on one line, cut to max: what a caller says about itself ends up in the user's popup. */
function clean(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

const APPS: Record<string, string> = {
  'claude-code': 'Claude Code', 'claude-ai': 'Claude', 'claude-desktop': 'Claude Desktop', cursor: 'Cursor', 'cursor-vscode': 'Cursor',
  codex: 'Codex', 'codex-mcp-client': 'Codex', windsurf: 'Windsurf', 'visual studio code': 'VS Code', zed: 'Zed',
};

/** The name of the agent's app as people write it ("claude-code" -> "Claude Code"). */
function appName(client: string): string {
  return APPS[client.toLowerCase()] ?? client;
}

function folderOf(roots: unknown): { uri: string; name: string } | null {
  const first = Array.isArray(roots) ? roots[0] as { uri?: unknown; name?: unknown } | undefined : undefined;
  const uri = clean(first?.uri, 2000);
  if (!uri) return null;
  let name = clean(first?.name, 60);
  if (!name) {
    try { name = clean(basename(fileURLToPath(uri)), 60); } catch { /* not a file address: no name */ }
  }
  return { uri, name };
}

/**
 * What the MCP client connected to this server says of itself, by the protocol alone: its name (`clientInfo` of
 * `initialize`) and its project folders (`roots/list`, when it offers them). Any agent app gives the first, most
 * give the second: no hub is needed for a conversation to be told to the user by name.
 */
export interface ClientIdentity { client?: string; roots?: unknown }

/**
 * The conversation a tool call comes from: the session its hub names, else the project folder its hub names (an
 * older hub: conversations of one project then share their tabs), else the HTTP session, else LOCAL. Without a
 * hub, the connected client is the conversation's agent, and names it.
 */
export function conversationFrom(meta: Record<string, unknown> | undefined, httpSession?: string, self: ClientIdentity = {}): Conversation {
  const session = meta?.[SESSION_META] as { id?: unknown; client?: unknown } | undefined;
  const hubFolder = folderOf(meta?.[ROOTS_META]);
  const sessionId = clean(session?.id, 100);
  const byHub = /^[\w.:-]{1,100}$/.test(sessionId) ? `session:${sessionId}` : hubFolder ? `folder:${hubFolder.uri}` : '';
  // Behind a hub, the connected client is the hub: the agent's app and folder are the ones the hub names.
  const client = byHub ? clean(session?.client, 40) : clean(self.client, 40);
  const folder = byHub ? hubFolder : folderOf(self.roots);
  const named = [appName(client), folder?.name ?? ''].filter(Boolean).join(' · ');
  const id = byHub || (httpSession ? `http:${httpSession}` : '');
  if (!id) {
    if (!LOCAL.label && named) LOCAL.label = named;
    return LOCAL;
  }
  const found = known.get(id);
  if (found) return found;
  const base = named || 'Agent';
  // Two conversations of the same app in the same project: the second one says so.
  const same = [...known.values()].filter((c) => c.label === base || c.label.startsWith(`${base} (`)).length;
  const made: Conversation = { id, label: same ? `${base} (${same + 1})` : base };
  known.set(id, made);
  return made;
}

/** The agent names what this conversation is doing: shown to the user next to the tabs it drives. */
export function nameTask(task: string): boolean {
  const c = currentConversation();
  const named = clean(task, 60);
  if (!named || c.task === named) return false;
  c.task = named;
  return true;
}

/** Who "you" are for an agent: which callers share its tabs, so that tabs it did not open are not a surprise. */
export function whoShares(c: Conversation): string {
  const named = c.label ? ` "${conversationLine(c)}"` : '';
  if (c.id.startsWith('session:')) return `You: the conversation${named}, named by its hub. Other conversations do not see your tabs.`;
  if (c.id.startsWith('folder:')) return `You: every conversation of the project${named}, as its hub names the project only: they share these tabs.`;
  if (c.id.startsWith('http:')) return `You: the HTTP session${named}. Other sessions do not see your tabs.`;
  return 'You: every agent connected to this Rocketwright process, as none names its conversation: they share these tabs.';
}

/** How a conversation is told to the user: "Claude Code · Courly: Entra sign-in". '' when nothing is known of it. */
export function conversationLine(c: Conversation): string {
  return [c.label, c.task].filter(Boolean).join(': ');
}
