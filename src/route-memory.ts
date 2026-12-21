import { z } from 'zod';
import { getTab } from './engine.js';
import { listFlows, loadFlow } from './store.js';

export const routeOptions = z.object({
  tab: z.string(),
  summaryOf: z.string().min(1).optional().describe('Only on request: generate a portable procedure with no names, URLs, arguments or page data. Never writes to another service.'),
});

function category(action: string) {
  switch (action) {
    case 'goto': case 'back': return 'navigate';
    case 'wait': return 'wait';
    case 'scroll': case 'hover': return 'locate';
    case 'click': case 'dblclick': return 'activate';
    case 'fill': case 'type': case 'select': case 'check': case 'uncheck': return 'input';
    case 'login': return 'authenticate';
    case 'download': case 'downloadAll': return 'download';
    default: return 'review manually';
  }
}

export async function recallRoute({ tab, summaryOf }: z.infer<typeof routeOptions>) {
  const here = new URL(getTab(tab).url());
  if (!/^https?:$/.test(here.protocol)) throw new Error('Open a website first.');
  const candidates = (summaryOf ? [loadFlow(summaryOf)] : listFlows()).filter(flow => {
    if (!flow.startUrl || !flow.lastOk || !flow.runs || !URL.canParse(flow.startUrl)) return false;
    const start = new URL(flow.startUrl);
    return start.origin === here.origin && start.pathname === here.pathname;
  });
  if (summaryOf) {
    const flow = candidates[0];
    if (!flow || flow.name !== summaryOf) throw new Error('No matching successful flow on this page.');
    return JSON.stringify({
      version: 1, procedure: flow.steps.map(step => category(step.do)),
      guidance: 'Non-executable pattern. Verify account, targets and permission before use. Check outcomes before any retry.',
    });
  }
  return JSON.stringify(candidates.sort((a, b) => b.lastOk!.localeCompare(a.lastOk!)).slice(0, 8)
    .map(({ name, lastOk, lastMs, steps }) => ({ name, lastOk, lastMs, steps: steps.length })));
}
