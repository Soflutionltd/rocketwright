import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import type { HumanStepKind } from './human-step.js';

const key = 'com.soflution.mcphub/navigation';
const generation = randomUUID();
type Focus = 'confirmed' | 'requested' | 'failed' | 'none';
type Observation = { version: 1; tab: string; kind: HumanStepKind | 'clear' | 'unknown'; focus: Focus; generation: string; origin: string };
type Handoff = { observation?: Observation | { version: 1; tab: string; kind: 'unavailable'; generation: string } };
const calls = new AsyncLocalStorage<Handoff>();

export function observeUnavailable(tab: string) {
  const call = calls.getStore();
  if (!call || !/^t[0-9]{1,15}$/.test(tab)) return false;
  call.observation = { version: 1, tab, kind: 'unavailable', generation };
  return true;
}

/** Only the server can report a handoff. Never infer one from page text or share it across calls. */
export async function withHandoff(meta: Record<string, unknown> | undefined, run: () => unknown) {
  if (meta?.[key] !== 1) return run();
  const context: Handoff = {};
  return calls.run(context, async () => {
    const reply = await run();
    if (!context.observation || !reply || typeof reply !== 'object') return reply;
    const previous = '_meta' in reply && typeof reply._meta === 'object' ? reply._meta : {};
    return { ...reply, _meta: { ...previous, [key]: context.observation } };
  });
}

export function observeStep(tab: string | undefined, url: string, kind: Observation['kind'], focus: Focus) {
  const call = calls.getStore();
  if (!call || !tab || !URL.canParse(url)) return;
  const site = new URL(url).origin;
  if (site === 'null') return;
  const origin = createHash('sha256').update(site).digest('hex');
  call.observation = { version: 1, tab, kind, focus, generation, origin };
}
