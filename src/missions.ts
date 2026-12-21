import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { currentConversation, type Conversation } from './conversation.js';
import { assertNoSecret, getTab, humanStepIn, withDeadline } from './engine.js';
import { approval, arm } from './mission-click.js';
import { observation, observe } from './observe.js';

export const missionOptions = z.object({
  click: approval.optional(),
  action: z.enum(['start', 'status', 'cancel', 'list']),
  tab: observation.shape.tab.optional(),
  selector: observation.shape.selector.optional(),
  cursor: observation.shape.cursor.optional(),
  timeoutSeconds: z.number().int().min(1).max(900).default(120),
  until: z.enum(['change', 'link', 'button', 'media']).default('change'),
});

type Options = z.infer<typeof missionOptions>;
type Reading = { cursor: string; status: string; cards?: { kind: string; label: string; host?: string }[]; text?: string };
interface Mission {
  owner: Conversation;
  tab: string;
  click?: 'armed' | 'dispatched' | 'blocked' | 'uncertain';
  status: 'watching' | 'matched' | 'expired' | 'stopped';
  controller: AbortController;
  deadline: number;
  reading?: Reading;
}
const jobs = new Map<string, Mission>();

function discard(job: Mission) {
  job.controller.abort();
  delete job.reading;
  if (jobs.get(job.tab) === job) jobs.delete(job.tab);
}

export function stopMissions(tab: string) {
  for (const job of jobs.values()) {
    if (job.owner === currentConversation() && (tab === 'all' || job.tab === tab)) discard(job);
  }
}

function report(job: Mission) {
  return { tab: job.tab, status: job.status, deadline: job.deadline, click: job.click };
}

async function watch(job: Mission, selector: string, initial: Reading, keys: string[], until: Options['until'], pending?: Awaited<ReturnType<typeof arm>>, label?: string) {
  const { signal } = job.controller;
  let previous = initial;
  try {
    while (Date.now() < job.deadline) {
      await sleep(Math.min(1500, job.deadline - Date.now()), undefined, { signal });
      if (Date.now() >= job.deadline) break;
      const page = getTab(job.tab);
      assertNoSecret(page, 'Mission');
      if (await withDeadline(humanStepIn(page), 3000)) throw new Error('Verification required.');
      const nextKeys: string[] = [];
      const reading: Reading = JSON.parse(await observe({ tab: job.tab, selector, cursor: previous.cursor }, signal, nextKeys));
      if (Date.now() >= job.deadline) break;
      if (reading.status !== 'changed') continue;
      const matches = reading.cards?.some((card, index) => {
        const old = keys.indexOf(nextKeys[index]!);
        if (old >= 0) { keys.splice(old, 1); return false; }
        if (pending) return card.kind === 'button' && card.label === label;
        return until === 'link' ? !!card.host :
          until === 'media' ? ['img', 'video', 'audio'].includes(card.kind) : card.kind === 'button';
      });
      if (until === 'change' || matches) {
        if (pending) {
          job.click = 'uncertain';
          job.click = await pending.attempt(signal, job.deadline) ? 'dispatched' : 'blocked';
        }
        job.reading = reading;
        job.status = 'matched';
        return;
      }
      keys = nextKeys;
      previous = reading;
    }
    job.status = 'expired';
  } catch {
    // Never retain error strings or a diagnostic snapshot of the next conversation.
    job.status = 'stopped';
  } finally {
    await pending?.dispose();
    if (job.click === 'armed') job.click = 'blocked';
    if (!signal.aborted) setTimeout(() => discard(job), 300000).unref();
  }
}

export async function mission(options: Options, signal?: AbortSignal) {
  if (options.click && (options.action !== 'start' || options.until !== 'button' || !options.cursor)) {
    throw new Error('Click authorization requires start, until:button and a fresh fl_observe cursor.');
  }
  const owner = currentConversation();
  const owned = () => [...jobs.values()].filter(job => job.owner === owner);
  if (options.action === 'list') return JSON.stringify(owned().map(report));
  if (options.action !== 'start') {
    const job = owned().find(item => item.tab === options.tab);
    if (!job) throw new Error('No matching mission in this conversation.');
    if (options.action === 'cancel') {
      const outcome = job.click === 'armed' ? 'cancelled' : job.click;
      discard(job);
      return outcome ? 'Mission removed. Last click state: ' + outcome + '. Check before continuing.' : 'Mission removed.';
    }
    if (job.reading) assertNoSecret(getTab(job.tab), 'Reading a mission');
    return JSON.stringify({ ...report(job), reading: job.reading });
  }
  const { tab, selector, cursor } = options;
  if (!tab || !selector) throw new Error('Supply tab and a unique panel selector.');
  const page = getTab(tab);
  if (await withDeadline(humanStepIn(page), 3000)) throw new Error('Human verification pending.');
  const keys: string[] = [];
  const initial: Reading = JSON.parse(await observe({ tab, selector, cursor }, signal, keys));
  if (cursor && initial.status !== 'unchanged') throw new Error('Panel already changed. Read it again before starting.');
  if (jobs.has(tab)) throw new Error('A mission exists on this tab. Check or cancel it first.');
  if (owned().length >= 5 || jobs.size >= 32) throw new Error('Mission limit reached.');
  const job: Mission = { tab, owner, status: 'watching', controller: new AbortController(),
    deadline: Date.now() + options.timeoutSeconds * 1000 };
  jobs.set(job.tab, job);
  try {
    const pending = options.click ? await arm(tab, selector, options.click) : undefined;
    if (pending) job.click = 'armed';
    if (signal?.aborted || job.controller.signal.aborted) {
      await pending?.dispose();
      throw new Error('Mission cancelled.');
    }
    void watch(job, selector, initial, keys, options.until, pending, options.click?.label);
  } catch (error) {
    discard(job);
    throw error;
  }
  return JSON.stringify(report(job));
}
