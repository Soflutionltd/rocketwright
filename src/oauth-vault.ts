// A provider-issued key only travels on the private stdio pipe to the LocalVault app.
// The destination is a writable vault ID and an unused title. No paste or overwrite.
import { config } from './config.js';
import { mcpTool } from './passwords.js';

export const providers = {
  'google-oauth': { host: 'console.cloud.google.com', form: 'GOCSPX-[a-zA-Z0-9_-]{20,64}' },
  'entra-oauth': { host: 'entra.microsoft.com', form: '[a-zA-Z0-9_-]{3,8}~[a-zA-Z0-9._~-]{30,56}' }
} as const;
type Provider = keyof typeof providers;
type Call = (tool: string, args: Record<string, unknown>) => Promise<any>;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export function localDestination(to: string) {
  const match = /^localvault:([^/]+)\/([a-zA-Z0-9][a-zA-Z0-9 ._()-]{1,95})$/.exec(to);
  if (!match || !uuid.test(match[1]!) || match[2] !== match[2]!.trim()) throw new Error('Expected localvault:vault-uuid/Item title.');
  return { vault: match[1]!, title: match[2]! };
}

export async function prepareVault(provider: Provider, to: string, mock?: Call) {
  const { vault, title } = localDestination(to);
  const host = providers[provider].host;
  const source = config.passwordSources.find(s => s === 'localvault' || s.startsWith('localvault:'));
  if (!mock && !source) throw new Error('LocalVault is not configured.');
  const bin = source?.slice('localvault:'.length) || '/Applications/LocalVault.app/Contents/MacOS/vault-mcp';
  const call: Call = mock ?? ((name, args) => mcpTool(bin, name, args));
  async function check() {
    const { vaults } = await call('list_vaults', {});
    const found = vaults.filter((v: any) => v.id === vault);
    if (found.length !== 1 || !found[0].account_id || found[0].autofill_only !== false ||
      !['admin', 'owner', 'editor'].includes(found[0].role)) throw new Error();
    const { items } = await call('search_items', { query: title });
    if (!Array.isArray(items) || items.some((v: any) => v.vault_id === vault && v.title === title)) throw new Error();
    return found[0];
  }
  try {
    const owner = await check();
    const item = { kind: 'api', title, vault_id: vault, urls: ['https://' + host + '/'] };
    const plan = await call('create_item', { ...item, confirm: false });
    if (plan.status !== 'plan' || plan.applied !== false) throw new Error();
    return {
      label: 'LocalVault ' + owner.name + ' / ' + title,
      async save(value: string, origin: string) {
        try {
          if (host !== origin || !new RegExp('^' + providers[provider].form + '$').test(value)) throw new Error();
          const current = await check();
          if (current.account_id !== owner.account_id || current.name !== owner.name) throw new Error();
          const result = await call('create_item', { ...item, password: value, confirm: true });
          if (!result.applied || result.vault_id !== vault || !uuid.test(result.item_id)) throw new Error();
          const saved = await call('get_item', { item_id: result.item_id });
          if ((saved.item_id ?? saved.id) !== result.item_id || saved.account_id !== owner.account_id ||
            saved.vault_id !== vault || saved.title !== title || saved.kind !== 'api' || saved.password !== value ||
            saved.archived || saved.deleted) throw new Error();
        } catch { throw new Error('LocalVault write or verification inconclusive. Check the vault before any further action.'); }
      }
    };
  } catch { throw new Error('LocalVault unavailable, destination not writable, or title already reserved. No capture.'); }
}
