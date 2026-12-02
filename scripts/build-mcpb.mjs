#!/usr/bin/env node
// Builds the .mcpb bundle (Claude Desktop extension, MCP Registry package) from .mcp/manifest.json.
// Usage: node scripts/build-mcpb.mjs [version]   (defaults to package.json's version)
// The project must already be built (dist/). Output: <name>-<version>.mcpb in the project root.
import { execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const version = (process.argv[2] || pkg.version).replace(/^v/, '');
const manifest = JSON.parse(readFileSync(join(root, '.mcp/manifest.json'), 'utf8'));
manifest.version = version;
const out = join(root, 'mcpb-bundle');
const run = (cmd, cwd = root) => execSync(cmd, { cwd, stdio: 'inherit' });

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const f of ['dist', 'bin', 'README.md', 'LICENSE', 'vendor']) {
  if (existsSync(join(root, f))) cpSync(join(root, f), join(out, f), { recursive: true });
}
if (existsSync(join(root, '.mcp/icon.png'))) {
  copyFileSync(join(root, '.mcp/icon.png'), join(out, 'icon.png'));
  manifest.icon = 'icon.png';
}
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
// Production dependencies only, installed as real files (file: dependencies included).
writeFileSync(join(out, 'package.json'), JSON.stringify({
  name: pkg.name, version, type: pkg.type || 'commonjs', private: true, dependencies: pkg.dependencies || {},
}, null, 2));
run('npm install --omit=dev --install-links --no-audit --no-fund --ignore-scripts=false', out);

const file = `${manifest.name}-${version}.mcpb`;
run(`npx -y @anthropic-ai/mcpb@2 validate "${join(out, 'manifest.json')}"`);
run(`npx -y @anthropic-ai/mcpb@2 pack "${out}" "${join(root, file)}"`);
console.log(file);
