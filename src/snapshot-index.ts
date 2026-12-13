import type { Frame, JSHandle } from 'playwright-core';
import { snapshotScript, type SnapshotOptions, type SnapshotResult } from './page-scripts.js';

/** Runs in the frame. The handle stays private to the engine, not on window or document. Only
 * membership is cached. Attributes affecting names, styles, values and geometry are read live.
 * Shadow roots can be attached without any mutation, so always check the hosts again. */
export function createSnapshotIndex() {
  let cached: { candidates: NodeListOf<HTMLElement>; hosts: NodeListOf<Element> } | undefined;
  const invalidate = () => {
    observer.disconnect();
    cached = undefined;
  };
  const observer = new MutationObserver(invalidate);
  return {
    invalidate,
    read(selector: string) {
      if (observer.takeRecords().length) invalidate();
      if (cached) return cached;
      const candidates = document.querySelectorAll<HTMLElement>(selector);
      const hosts = document.querySelectorAll('*');
      // A large constantly-changing tree should never be pinned by the last snapshot.
      if (hosts.length <= 25000) {
        observer.observe(document, {
          subtree: true, childList: true, attributes: true,
          // Keep this in step with the interactive selector in snapshotScript.
          attributeFilter: ['href', 'type', 'role', 'contenteditable', 'onclick'],
        });
        cached = { candidates, hosts };
      }
      return { candidates, hosts };
    },
  };
}

type Index = JSHandle<ReturnType<typeof createSnapshotIndex>>;
const indexes = new WeakMap<Frame, Promise<Index>>();

export function dropSnapshotIndex(frame: Frame) {
  const pending = indexes.get(frame);
  indexes.delete(frame);
  void pending?.then(async (index) => {
    try { await index.evaluate((cache) => cache.invalidate()); }
    finally { await index.dispose(); }
  }).catch(() => {});
}

export async function readFrame(frame: Frame, options: Omit<SnapshotOptions, 'index'>, repeated: boolean): Promise<SnapshotResult> {
  if (!repeated || options.hideValues) {
    dropSnapshotIndex(frame);
    return frame.evaluate(snapshotScript, options);
  }
  const url = frame.url();
  let pending = indexes.get(frame);
  if (!pending) {
    pending = frame.evaluateHandle(createSnapshotIndex);
    indexes.set(frame, pending);
  }
  try {
    const index = await pending;
    return await frame.evaluate(snapshotScript, { ...options, index });
  } catch (error) {
    // A new document has its own execution context. Never reuse an old handle across it.
    if (pending === indexes.get(frame)) dropSnapshotIndex(frame);
    if (!frame.isDetached() && frame.url() === url) return frame.evaluate(snapshotScript, options);
    throw error;
  }
}
