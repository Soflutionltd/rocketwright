// Downloads in the user's browsers: the browser never tells chrome.debugger about them, so the extension reads them
// (chrome.downloads) and Rocketwright waits on what it says. Files are then moved where the agent asked, on this
// computer, without a second copy.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { constants as fsc } from 'node:fs';
import { copyFile, link, mkdir, readdir, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { config } from './config.js';
import { getRelayClient } from './relay-client.js';
import { domainProblem } from './domains.js';
import { profileOf } from './human-step.js';
import { maskUrl } from './secrets.js';

/** A download as the extension describes it. */
export interface BrowserDownload {
  id: number;
  path: string;
  url: string;
  referrer: string;
  mime: string;
  state: 'in_progress' | 'interrupted' | 'complete';
  error: string;
  danger: string;
  paused: boolean;
  exists: boolean;
  bytes: number;
  total: number;
  size: number;
  startTime: string;
  endTime: string;
}

/** A file Rocketwright saved for the agent: where it is now, its size in bytes, its type. */
export interface SavedFile { path: string; size: number; mime: string }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The browser's latest downloads, newest first; since: started after this time (ms). */
export async function browserDownloads(key: string, since?: number, limit = 20, id?: number): Promise<BrowserDownload[]> {
  const relay = getRelayClient();
  if (!relay) throw new Error('The extension relay is turned off (ROCKETWRIGHT_RELAY=off): no user browser to read downloads from.');
  const listed = await relay.request('downloads', { key, ...(since ? { since } : {}), ...(id !== undefined ? { id } : {}), limit }, 6000) as BrowserDownload[] | null;
  if (!Array.isArray(listed)) throw new Error(`${key} did not list its downloads: try again.`);
  return listed;
}

/** Stops a download and deletes its file (a file from a site the agent may not work on). */
export async function removeBrowserDownload(key: string, id: number): Promise<void> {
  await getRelayClient()?.request('removeDownload', { key, id }, 6000).catch(() => {});
}

/** What a wait stopped because the file came another way throws: never told to the agent. */
export const CANCELLED = 'cancelled: the file came another way';

/** How long a click may take to start its download, and how long a download may sit without receiving a byte. */
const START_MS = 30_000;
const STALL_MS = 120_000;
const MAX_MS = 30 * 60_000;

/**
 * Waits for the download a click started (the first one started after `since`, not in `skip`) to be finished, and
 * answers it complete. Throws when none starts, when it fails, or when the browser holds it for the user (a file it
 * finds dangerous). onFound runs as soon as it is known, so a refused file is stopped before it is whole.
 */
export async function waitForBrowserDownload(key: string, since: number, skip: Set<number>, mine: (d: BrowserDownload) => boolean,
  onFound?: (d: BrowserDownload) => Promise<void>, cancelled: () => boolean = () => false): Promise<BrowserDownload> {
  const t0 = Date.now();
  let found: BrowserDownload | undefined;
  while (!found) {
    // The file came another way (taken from the page): nothing to wait for here.
    if (cancelled()) throw new Error(CANCELLED);
    found = (await browserDownloads(key, since, 20)).filter((d) => !skip.has(d.id) && mine(d)).at(-1);
    if (found) break;
    if (Date.now() - t0 > START_MS) throw new Error(`the click started no download in ${START_MS / 1000} s (nothing new in the browser's downloads).`);
    await sleep(250);
  }
  if (onFound) await onFound(found);
  let lastBytes = -1;
  let movedAt = Date.now();
  for (;;) {
    const [now] = await browserDownloads(key, undefined, 1, found.id);
    if (!now) throw new Error('the download disappeared from the browser\'s list (removed by the user?).');
    if (now.state === 'complete') {
      if (!now.exists) throw new Error(`the download finished but its file is gone: ${now.path}`);
      return now;
    }
    if (now.state === 'interrupted') throw new Error(`the download failed in the browser (${now.error || 'interrupted'}).`);
    if (now.danger !== 'safe' && now.danger !== 'accepted') {
      throw new Error(`the browser holds the file "${basename(now.path) || now.url}" until the user keeps or discards it (it finds it ${now.danger}). Tell the user, and do not download it again.`);
    }
    if (now.bytes !== lastBytes) { lastBytes = now.bytes; movedAt = Date.now(); }
    if (Date.now() - movedAt > STALL_MS) throw new Error(`the download made no progress for ${STALL_MS / 1000} s (${now.bytes} bytes of ${now.total || '?'}). It is still in the browser's downloads.`);
    if (Date.now() - t0 > MAX_MS) throw new Error(`the download was still running after ${MAX_MS / 60000} minutes. It is still in the browser's downloads.`);
    await sleep(now.paused ? 1000 : 300);
  }
}

/** "~/x" and relative folders, as a person writes them, to an absolute path. */
export function expandDir(dir: string): string {
  const d = dir.trim();
  if (d === '~') return homedir();
  if (d.startsWith('~/')) return join(homedir(), d.slice(2));
  return isAbsolute(d) ? d : resolve(d);
}

/**
 * Folders a file from a website must never land in: hidden folders of the home (.ssh, .zshrc's, app settings) and
 * ~/Library (launch agents, preferences), except the cloud drives kept there (CloudStorage, iCloud's Mobile Documents).
 */
function sensitiveFolder(folder: string): string | null {
  const home = homedir();
  const rel = resolve(folder).startsWith(home + sep) ? resolve(folder).slice(home.length + 1) : '';
  if (!rel) return null;
  const parts = rel.split(sep);
  if (parts.some((p) => p.startsWith('.'))) return 'a hidden folder';
  if (parts[0] === 'Library' && !['CloudStorage', 'Mobile Documents'].includes(parts[1] || '')) return 'a folder of ~/Library (settings, launch agents)';
  return null;
}

/** A name for a downloaded file: a name only, no folder, not hidden. Checked before the click, so nothing is downloaded for nothing. */
export function checkFilename(filename: string | undefined): void {
  if (filename === undefined) return;
  const name = filename.trim();
  if (!name || name !== basename(name) || name.includes('/') || name.includes('\\') || name === '..' || name.startsWith('.')) {
    throw new Error(`filename is a file name only, without a folder and not starting with a dot ("${filename}"): give the folder in dir.`);
  }
}

/** Rocketwright's own folders (saved sessions, token, dedicated browser profile): never a download's destination. */
function inOwnFolder(path: string): boolean {
  const own = [config.home, config.profileDir].map((d) => { try { return realpathSync(d); } catch { return resolve(d); } });
  let real = path;
  for (let p = path; ; p = dirname(p)) {
    if (existsSync(p)) { real = join(realpathSync(p), path.slice(p.length)); break; }
    if (dirname(p) === p) break;
  }
  return own.some((d) => real === d || real.startsWith(d + sep));
}

/**
 * Moves a downloaded file to the folder and name asked (default: config.downloadsDir, its own name), never over
 * another file: "image (2).webp" when "image.webp" is taken. Across disks (a cloud folder to the Desktop) it copies
 * then deletes, so there is one file in the end either way.
 */
export async function placeFile(src: string, opts: { dir?: string; filename?: string; mime?: string } = {}): Promise<SavedFile> {
  const folder = opts.dir ? expandDir(opts.dir) : config.downloadsDir;
  checkFilename(opts.filename);
  const name = (opts.filename ?? '').trim() || basename(src);
  const wanted = join(folder, name);
  // Rocketwright's own downloads folder may sit in its home (ROCKETWRIGHT_DOWNLOADS): it is the one allowed there.
  if (resolve(folder) !== resolve(config.downloadsDir) && inOwnFolder(wanted)) throw new Error(`Refused: ${folder} is one of Rocketwright's own folders (sessions, token, browser profile).`);
  await mkdir(folder, { recursive: true });
  let dest = wanted;
  if (resolve(src) !== resolve(dest)) {
    // Never over a file, even one made a moment ago: link and copy both fail when the name is taken, then the next
    // free name is tried. Across disks (a cloud folder to the Desktop) a copy, then the original is deleted.
    for (let tries = 0; ; tries++) {
      dest = freePath(folder, name);
      try {
        await link(src, dest);
        break;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'EEXIST' && tries < 20) continue;
        if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'ENOTSUP') throw e;
      }
      try {
        await copyFile(src, dest, fsc.COPYFILE_EXCL);
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || tries >= 20) throw e;
      }
    }
    await unlink(src);
  }
  return { path: dest, size: (await stat(dest)).size, mime: opts.mime || mimeOf(dest) };
}

/** folder/name, or "name (2).ext" when that file exists: never over another file. */
export function freePath(folder: string, name: string): string {
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let dest = join(folder, name);
  for (let n = 2; existsSync(dest); n++) dest = join(folder, `${stem} (${n})${ext}`);
  return dest;
}

/** Where a folder asked for a download goes: refused inside Rocketwright's own folders. */
export async function downloadFolder(dir?: string): Promise<string> {
  const folder = dir ? expandDir(dir) : config.downloadsDir;
  if (resolve(folder) !== resolve(config.downloadsDir) && inOwnFolder(join(folder, 'x'))) throw new Error(`Refused: ${folder} is one of Rocketwright's own folders (sessions, token, browser profile).`);
  const sensitive = resolve(folder) !== resolve(config.downloadsDir) ? sensitiveFolder(folder) : null;
  if (sensitive) throw new Error(`Refused: ${folder} is ${sensitive}, never a place for a file from a website. Pick a folder such as ~/Desktop or ~/Documents.`);
  await mkdir(folder, { recursive: true });
  return folder;
}

/** "/Users/me/Desktop/image.webp (412.3 KB, image/webp)" */
export function savedWords(f: SavedFile): string {
  return `${f.path} (${sizeWords(f.size)}, ${f.mime})`;
}

const MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml',
  '.avif': 'image/avif', '.heic': 'image/heic', '.pdf': 'application/pdf', '.zip': 'application/zip', '.json': 'application/json',
  '.csv': 'text/csv', '.txt': 'text/plain', '.html': 'text/html', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xls': 'application/vnd.ms-excel', '.doc': 'application/msword', '.ics': 'text/calendar', '.dmg': 'application/x-apple-diskimage',
};

/** A file's type by its extension, when the browser did not say. */
export function mimeOf(path: string): string {
  return MIME[extname(path).toLowerCase()] || 'application/octet-stream';
}

/** "1.4 MB" */
export function sizeWords(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * The folder a Chromium profile saves downloads to, from its Preferences (download.default_directory), else the
 * system's Downloads folder. dataDir: the browser's user data folder.
 */
export function defaultDownloadDir(dataDir: string | undefined, profileDir = 'Default'): string {
  const fallback = join(homedir(), 'Downloads');
  if (!dataDir) return fallback;
  try {
    const prefs = JSON.parse(readFileSync(join(dataDir, profileDir, 'Preferences'), 'utf8')) as { download?: { default_directory?: string }; savefile?: { default_directory?: string } };
    return prefs.download?.default_directory || fallback;
  } catch {
    return fallback;
  }
}

/**
 * fl_downloads: the latest downloads of the user's browsers (all connected, or the one named), newest first, with
 * where each file is, its size and type, when, where from and how it went, and each profile's default download
 * folder. In the dedicated browser: the files Rocketwright saved in its downloads folder.
 */
export async function downloadsReport(browserName: string | undefined, limit: number): Promise<string> {
  const relay = getRelayClient();
  const out: string[] = [];
  if (relay) {
    await relay.ensure();
    const wanted = browserName ? relay.find(browserName) : undefined;
    if (browserName && !wanted && !/^agent$/i.test(browserName)) throw new Error(`Browser "${browserName}" is not connected (see fl_extension).`);
    const list = browserName ? (wanted ? [wanted] : []) : relay.browsers;
    for (const b of list) {
      const profile = profileOf(b.key, b.profile || '');
      let items: BrowserDownload[];
      try {
        items = await browserDownloads(b.key, undefined, limit);
      } catch (e) {
        out.push(`${b.key}: default download folder ${defaultDownloadDir(profile?.dataDir, profile?.dir)}`, `  downloads unavailable: ${(e as Error).message}`);
        continue;
      }
      // The browser may ask where to save, or keep the last folder used: where the latest file really went says more.
      const latest = items.find((d) => d.path);
      out.push(`${b.key}: default download folder ${defaultDownloadDir(profile?.dataDir, profile?.dir)}${latest ? `; its latest download went to ${dirname(latest.path)}` : ''}`);
      if (!items.length) out.push('  no downloads.');
      for (const d of items) {
        const when = (d.endTime || d.startTime || '').replace('T', ' ').slice(0, 19);
        const away = domainProblem(d.url.replace(/^blob:/, ''));
        const from = away ? 'a site outside the allowed list' : maskUrl(d.url).slice(0, 200);
        const state = d.state === 'complete' ? (d.exists ? 'complete' : 'complete, file moved or deleted since')
          : d.state === 'interrupted' ? `failed (${d.error || 'interrupted'})` : `running (${sizeWords(d.bytes)} of ${d.total ? sizeWords(d.total) : '?'})`;
        out.push(`  ${when}  ${state}  ${d.path || '(no file yet)'}${d.state === 'complete' ? ` (${sizeWords(d.size || d.bytes)}, ${d.mime || mimeOf(d.path)})` : ''}  from ${from}`);
      }
    }
  }
  if (!browserName || /^agent$/i.test(browserName)) {
    const saved = existsSync(config.downloadsDir)
      ? (await readdir(config.downloadsDir, { withFileTypes: true })).filter((f) => f.isFile() && !f.name.startsWith('.'))
      : [];
    const files = await Promise.all(saved.map(async (f) => { const p = join(config.downloadsDir, f.name); return { p, s: await stat(p) }; }));
    files.sort((x, y) => y.s.mtimeMs - x.s.mtimeMs);
    out.push(`Rocketwright's downloads folder (dedicated browser, and download steps without dir): ${config.downloadsDir}`);
    if (!files.length) out.push('  empty.');
    for (const f of files.slice(0, limit)) out.push(`  ${new Date(f.s.mtimeMs).toISOString().replace('T', ' ').slice(0, 19)}  ${savedWords({ path: f.p, size: f.s.size, mime: mimeOf(f.p) })}`);
  }
  return out.join('\n');
}
