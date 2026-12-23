import { execFileSync } from 'node:child_process';
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  readlinkSync, renameSync, rmSync, symlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline/promises';

const french = /^fr/i.test(process.env.LC_ALL || process.env.LANG || '');
const t = (en, fr) => french ? fr : en;
const home = homedir();
const source = join(import.meta.dirname, 'Rocketwright');
const base = join(home, 'Library/Application Support/Rocketwright/Runtime');
const current = join(base, 'current');
const launcher = join(current, 'rocketwright');
const clients = { claude: 'Claude Code', codex: 'Codex' };
const run = (command, args, env = process.env) => execFileSync(command, args, {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], cwd: home, env, timeout: 30000,
}).trim();

// Finder may not inherit the user's shell initialization. Never source a shell profile.
const versions = join(home, '.nvm/versions/node');
if (existsSync(versions)) {
  const bins = readdirSync(versions).filter(v => /^v\d+\.\d+\.\d+$/.test(v))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true })).map(v => join(versions, v, 'bin'));
  process.env.PATH = [process.env.PATH, ...bins].join(':');
}

function registrations(client) {
  if (client === 'codex') {
    return JSON.parse(run(client, ['mcp', 'list', '--json'])).map(entry => [entry.name, entry.transport]);
  }
  // Claude's list command starts every user server to probe its health.
  const path = join(process.env.CLAUDE_CONFIG_DIR || home, '.claude.json');
  if (!existsSync(path)) return [];
  return Object.entries(JSON.parse(readFileSync(path, 'utf8')).mcpServers ?? {});
}

function state(client) {
  const servers = registrations(client);
  for (const [name, server] of servers) {
    const commands = [server.command, ...(server.args ?? [])].filter(value => typeof value === 'string');
    if ([name, ...commands.map(value => basename(value))].some(value => /^(?:mcphub|rocketwright|flintrail)(?:@.*)?$/i.test(value))) {
      if (name !== 'rocketwright' || server.command !== launcher || server.args?.length) return 'preserve';
    }
  }
  return servers.some(([name]) => name === 'rocketwright') ? 'registered' : 'add';
}

function install() {
  const { version } = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error();
  const id = version + '-' + process.arch;
  const previous = lstatSync(current, { throwIfNoEntry: false });
  if (previous) {
    if (!previous.isSymbolicLink()) throw Error();
    const target = readlinkSync(current);
    if (!/^\d+\.\d+\.\d+-(arm64|x64)$/.test(target) ||
        target.split('-')[0].localeCompare(version, 'en', { numeric: true }) > 0) throw Error();
  }
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const dir = join(base, id);
  const stage = mkdtempSync(join(base, '.install-'));
  try {
    const installed = lstatSync(dir, { throwIfNoEntry: false });
    if (installed && !installed.isDirectory()) throw Error();
    const candidate = installed ? dir : join(stage, id);
    if (!installed) cpSync(source, candidate, { recursive: true, verbatimSymlinks: true });
    if (run(join(candidate, 'rocketwright'), ['--version'], { ...process.env, ROCKETWRIGHT_HOME: join(stage, 'probe') }) !== version) throw Error();
    if (!installed) renameSync(candidate, dir);
    symlinkSync(id, join(stage, 'current'));
    renameSync(join(stage, 'current'), current);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

async function main() {
  let choice = process.argv[2];
  if (!choice && process.stdin.isTTY) {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await prompt.question(t(
        'Install Rocketwright for your user account? 1 Claude Code, 2 Codex, 3 Both. Enter to cancel. ',
        'Installer Rocketwright pour votre compte ? 1 Claude Code, 2 Codex, 3 Les deux. Entrée pour annuler. ',
      ));
      if (!answer.trim()) return;
      choice = { 1: '--claude', 2: '--codex', 3: '--both' }[answer.trim()];
    } finally {
      prompt.close();
    }
  }
  const selected = Object.keys(clients).filter(client => choice === '--both' || choice === '--' + client);
  if (!selected.length || process.argv.length > 3) throw Error();
  let ready = false;
  for (const client of selected) {
    const report = message => process.stdout.write(clients[client] + ' · ' + message + '\n');
    let step = t('Client command unavailable. Install the CLI first.', 'Commande du client indisponible. Installez d’abord son outil en ligne de commande.');
    try {
      run(client, ['--version']);
      step = t('Could not read MCP settings.', 'Impossible de lire les paramètres MCP.');
      const status = state(client);
      if (status === 'preserve') {
        report(t('Existing McpHub or browser connection preserved.', 'Connexion McpHub ou navigateur existante conservée.'));
        continue;
      }
      step = t('Could not install this runtime. Check the kit and any newer installation.',
        'Installation du moteur impossible. Vérifiez le kit et la présence d’une version plus récente.');
      if (!ready) install();
      if (status === 'add') {
        step = t('Could not confirm MCP registration. Check client settings.',
          'Ajout du serveur MCP non confirmé. Vérifiez les paramètres du client.');
        const scope = client === 'claude' ? ['--scope', 'user', '--transport', 'stdio'] : [];
        run(client, ['mcp', 'add', ...scope, 'rocketwright', '--', launcher]);
        if (state(client) !== 'registered') throw Error();
      }
      ready = true;
      report(t('Rocketwright registered.', 'Rocketwright configuré.'));
    } catch {
      process.exitCode = 1;
      report(step);
    }
  }
  if (ready) process.stdout.write(t(
    'Restart the selected clients. Connect the extension only in profiles you trust.\n',
    'Relancez les clients sélectionnés. Connectez l’extension uniquement dans les profils de confiance.\n',
  ) + 'https://chromewebstore.google.com/detail/rocketwright/amgonogobcfmneginonbkfjlbbnecchp\n');
}

// Never print CLI diagnostics or configuration. Both can contain credentials.
main().catch(() => {
  process.stderr.write(t('Rocketwright setup failed.', 'Échec de l’installation de Rocketwright.') + '\n');
  process.exitCode = 1;
});
