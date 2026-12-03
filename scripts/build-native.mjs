// Builds bin/rocketwright-macos-apps from native/macos-apps.swift: one universal binary (Apple silicon and
// Intel), committed so that installing Rocketwright needs no Xcode. Run on a Mac after changing the source.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'darwin') throw new Error('build-native runs on macOS only');
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'native', 'macos-apps.swift');
const output = join(root, 'bin', 'rocketwright-macos-apps');
const work = mkdtempSync(join(tmpdir(), 'rocketwright-native-'));
try {
  const slices = ['arm64', 'x86_64'].map((arch) => {
    const slice = join(work, arch);
    execFileSync('swiftc', ['-O', '-warnings-as-errors', '-target', `${arch}-apple-macos12`, source, '-o', slice], { stdio: 'inherit' });
    return slice;
  });
  execFileSync('lipo', ['-create', ...slices, '-output', output], { stdio: 'inherit' });
  execFileSync('codesign', ['--force', '--sign', '-', output], { stdio: 'inherit' });
  console.log(`built ${output}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
