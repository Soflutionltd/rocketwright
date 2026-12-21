import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { assertAllowed } from './domains.js';
import { assertNoSecret, getTab, hideForeignFrames, humanStepIn, withDeadline } from './engine.js';
import { redact } from './secrets.js';

export const videoOptions = z.object({
  tab: z.string(),
  selector: z.string().trim().min(1).max(512).default('video'),
  frames: z.number().int().min(0).max(6).default(1).describe('Zero for text only. Multiple samples require playback already in progress.'),
  intervalMs: z.number().int().min(250).max(3000).default(1000),
});

type Block = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

export async function inspectVideo({ tab, selector, frames, intervalMs }: z.infer<typeof videoOptions>, signal?: AbortSignal) {
  const page = getTab(tab);
  const initialUrl = page.url();
  const check = () => {
    signal?.throwIfAborted();
    assertAllowed(page.url());
    assertNoSecret(page, 'Video inspection');
    if (getTab(tab) !== page || page.url() !== initialUrl) throw new Error('Page changed during video inspection.');
  };
  check();
  if (await humanStepIn(page)) throw new Error('Human verification pending.');
  check();
  // Pin the original element: a feed may replace its active player between two frames.
  const player = await page.evaluateHandle(css => {
    const matches = document.querySelectorAll(css);
    const video = matches[0];
    if (matches.length !== 1 || !(video instanceof HTMLVideoElement)) throw new Error('Select exactly one video.');
    return video;
  }, selector);
  try {
    const source = await player.evaluate(v => v.currentSrc);
    const content: Block[] = [];
    let last = -1;
    let bytes = 0;
    for (let index = 0; index < Math.max(frames, 1); index++) {
      if (index) await sleep(intervalMs, undefined, { signal });
      check();
      const info = await withDeadline(player.evaluate((v, expected) => {
        if (!v.isConnected || v.currentSrc !== expected) throw new Error('Video changed during inspection.');
        const box = v.getBoundingClientRect();
        const visible = v.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
          box.top >= 0 && box.left >= 0 && box.bottom <= innerHeight && box.right <= innerWidth &&
          box.width > 0 && box.height > 0 && box.width * box.height <= 4096000;
        const tracks = Array.from(v.textTracks).filter(t => ['captions', 'subtitles'].includes(t.kind)).slice(0, 5)
          .map(t => ({ language: t.language.slice(0, 24), cues: Array.from(t.activeCues ?? []).slice(0, 5)
            .map(c => c instanceof VTTCue ? c.text.slice(0, 300) : '') }));
        return { time: v.currentTime, duration: Number.isFinite(v.duration) ? v.duration : null,
          paused: v.paused, ready: v.readyState >= 2, visible, width: v.videoWidth, height: v.videoHeight, tracks };
      }, source), 3000);
      if (index && (info.paused || info.time <= last)) {
        content.push({ type: 'text', text: 'Playback stopped, stalled or looped. No further frames sampled.' });
        break;
      }
      last = info.time;
      content.push({ type: 'text', text: redact(JSON.stringify(info)) });
      if (!frames) break;
      if (!info.visible || !info.ready) throw new Error('Need a loaded, fully visible video for images. Use frames:0 for metadata.');
      check();
      const hidden = await hideForeignFrames(page);
      try {
        const image = await player.screenshot({ type: 'jpeg', quality: 60, scale: 'css', timeout: 3500 });
        check();
        if (!await player.evaluate((v, expected) => v.isConnected && v.currentSrc === expected, source)) {
          throw new Error('Video changed during capture.');
        }
        bytes += image.length;
        if (bytes > 3_000_000) throw new Error('Image budget exceeded. Request fewer frames.');
        content.push({ type: 'image', data: image.toString('base64'), mimeType: 'image/jpeg' });
      } finally {
        await hidden.restore();
      }
      if (info.paused) break;
    }
    check();
    return { content };
  } finally {
    await player.dispose().catch(() => {});
  }
}
