// rocketwright wait-offer: waits, for one conversation of an AI agent, until the user gives it a tab with
// "Give this tab to my agent" in the extension popup. Meant to run as a Claude Code hook on Stop with asyncRewake: it
// starts each time the agent's turn ends, and its exit code 2 wakes that conversation with the message it prints. The
// relay wakes only the conversation the user wrote to last (from its transcript); a newer wait of the same
// conversation ends the older one quietly (exit 0), and so does the end of the hook's own timeout.
import { randomBytes } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { basename } from 'node:path';
import { WebSocket, type RawData } from 'ws';
import { config } from './config.js';
import { macFor, macMatches, RELAY_PROTOCOL } from './relay-protocol.js';

/** What the hook gets on stdin from Claude Code (only these fields are read). */
interface HookInput { session_id?: string; cwd?: string; transcript_path?: string }

export interface Offer { browser: string; tabId: number; host: string }

const RETRY_MS = 15_000;

/** The message the woken conversation reads. */
export function offerMessage(o: Offer): string {
  return `The user just gave you a browser tab with "Give this tab to my agent" in the Rocketwright popup: ${o.browser} #${o.tabId} (${o.host}). `
    + 'Take it now with the Rocketwright tool fl_adopt {offered:true}, look at the page, and carry on with what you were doing together: '
    + 'the user means this page for the task at hand. If nothing was in progress, tell them in a few lines what the page shows and ask what to do with it.';
}

/**
 * The user's last message in this conversation, cut short (how they tell their conversations apart in the popup), and
 * when they sent it (ms): the conversation the user wrote to last is the one a tab given from the popup goes to, not
 * the one whose agent finished last (an agent working on its own finishes turns nobody asked for).
 */
export function lastPrompt(transcriptPath: string | undefined): { text: string; at: number } {
  const none = { text: '', at: 0 };
  if (!transcriptPath) return none;
  let fd: number | undefined;
  try {
    fd = openSync(transcriptPath, 'r');
    const size = fstatSync(fd).size;
    // A conversation that ran long on its own (background tasks, other sessions) holds megabytes after the user's last word.
    const length = Math.min(size, 32 * 1024 * 1024);
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, size - length);
    const lines = buf.toString('utf8').split('\n').reverse();
    for (const line of lines) {
      let entry: { type?: string; timestamp?: string; origin?: { kind?: string }; isCompactSummary?: boolean; isMeta?: boolean; message?: { role?: string; content?: unknown } };
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry.type !== 'user' || entry.message?.role !== 'user') continue;
      // Messages from other sessions, background tasks and hooks say where they come from: only the person's count. The
      // summary written when the conversation is compacted, and the app's own notes, are not the person either.
      if ((entry.origin?.kind && entry.origin.kind !== 'human') || entry.isCompactSummary || entry.isMeta) continue;
      const content = entry.message.content;
      const text = typeof content === 'string' ? content
        : Array.isArray(content) ? content.filter((c) => c?.type === 'text').map((c) => String(c.text || '')).join(' ') : '';
      // Tool results and messages from the system are not the user's words.
      const clean = text.replace(/<[^>]+>[^]*?<\/[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (!clean || clean.startsWith('<')) continue;
      const at = Date.parse(entry.timestamp || '');
      return { text: clean.length > 40 ? `${clean.slice(0, 39)}…` : clean, at: Number.isFinite(at) ? at : 0 };
    }
  } catch { /* no transcript: the folder name alone */ } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return none;
}

/** "localvault: “Vas-y, essayons.”" (or the folder alone), and when the user last wrote there (0: unknown). */
export function waiterLabel(input: HookInput): { label: string; since: number } {
  const folder = input.cwd ? basename(input.cwd) : 'conversation';
  const said = lastPrompt(input.transcript_path);
  return { label: said.text ? `${folder}: “${said.text}”` : folder, since: said.at };
}

/**
 * One connection to the relay as a waiting conversation. Resolves with the offer, with 'superseded' when a newer wait
 * of the same conversation took over, or with 'lost' when the relay went away (or is older and cannot wait).
 */
function waitOnce(token: string, key: string, label: string, since: number): Promise<Offer | 'superseded' | 'lost'> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${config.relayPort}/client`);
    const cnonce = randomBytes(16).toString('hex');
    let done = false;
    const end = (r: Offer | 'superseded' | 'lost') => { if (!done) { done = true; ws.close(); resolve(r); } };
    ws.on('error', () => end('lost'));
    ws.on('close', () => end('lost'));
    ws.on('message', (raw: RawData) => {
      let m: { type?: string; nonce?: string; mac?: string; id?: number; error?: string; browser?: string; tabId?: number; host?: string };
      try { m = JSON.parse(String(raw)); } catch { return; }
      if (m.type === 'challenge') {
        ws.send(JSON.stringify({ type: 'hello', role: 'waiter', mac: macFor(token, 'client:' + m.nonce), cnonce, protocol: RELAY_PROTOCOL, pid: process.pid }));
        return;
      }
      if (m.type === 'welcome') {
        // A process squatting the port is not trusted with the conversation's name.
        if (!macMatches(token, 'relay:' + cnonce, String(m.mac || ''))) { end('lost'); return; }
        ws.send(JSON.stringify({ id: 1, method: 'waitOffer', params: { key, label, since } }));
        return;
      }
      // An older relay does not know waitOffer: wait for a newer one.
      if (m.id === 1 && m.error) { end('lost'); return; }
      if (m.type === 'superseded') { end('superseded'); return; }
      if (m.type === 'offer' && typeof m.tabId === 'number') end({ browser: String(m.browser || ''), tabId: m.tabId, host: String(m.host || '') });
    });
  });
}

/** Waits until the user gives this conversation a tab; 'superseded' when a newer wait of it took over. */
export async function waitForOffer(token: string, key: string, label: string, since: number): Promise<Offer | 'superseded'> {
  for (;;) {
    const r = await waitOnce(token, key, label, since);
    if (r !== 'lost') return r;
    // No relay (no Rocketwright running), or one being replaced: try again later, quietly.
    await new Promise((res) => setTimeout(res, RETRY_MS));
  }
}

/** Reads the hook's JSON from stdin (empty when run by hand). */
export async function readHookInput(): Promise<HookInput> {
  if (process.stdin.isTTY) return {};
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as HookInput; } catch { return {}; }
}
