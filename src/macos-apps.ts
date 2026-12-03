// The small macOS program Rocketwright ships (bin/rocketwright-macos-apps, source native/macos-apps.swift):
// it brings an app to the front by process id, finds the process of a browser data folder from the arguments of
// the running instances, and quits Chrome for Testing; nothing else. A sandbox
// that forbids osascript (McpHub "shield") lets it run, since it takes no script.
import { execFile, execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MACOS_APPS = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'rocketwright-macos-apps');

/** Runs one command; resolves with what the program printed, or rejects with the first line of its error. */
export function macosApps(command: 'activate' | 'quit' | 'instance', args: string | string[], timeoutMs = 5000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(MACOS_APPS, [command, ...[args].flat()], { timeout: timeoutMs }, (err, out, errOut) => {
      if (err) return reject(new Error(String(errOut).trim().split('\n')[0] || err.message.split('\n')[0]));
      resolve(String(out).trim());
    });
  });
}

/** Same, waiting for the answer (start-up path, which is synchronous). */
export function macosAppsSync(command: 'activate' | 'quit', arg: string, timeoutMs = 15000): string {
  return execFileSync(MACOS_APPS, [command, arg], { timeout: timeoutMs, encoding: 'utf8' }).trim();
}
