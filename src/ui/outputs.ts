/**
 * Files the converted videos are written to, in the origin-private file system (OPFS), so that a long recording's
 * video never has to fit in memory. Each job claims a name with a Web Lock and keeps it until the video is removed
 * or the tab closes; files whose lock nobody holds are left over from closed tabs, and are deleted on the next visit.
 */
import { OUTPUT_FOLDER } from '../worker/protocol.ts';

const LOCK_PREFIX = 'visor-dvr-decoder/output/';
// After a worker is stopped its open file closes a moment later; deleting the file waits for that.
const REMOVE_RETRY_MS = 1000;
const REMOVE_ATTEMPTS = 3;

export interface Claim {
  /** Name the worker writes `${name}.mp4` under. */
  name: string;
  /** Deletes the file and gives up the name. */
  release(): void;
}

async function folder(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(OUTPUT_FOLDER, { create: true });
}

/** Whether this browser can keep videos in files here (secure pages only); where it can't, workers keep them in memory. */
function supported(): boolean {
  return (
    typeof navigator.locks?.request === 'function' &&
    typeof navigator.storage?.getDirectory === 'function' &&
    typeof self.crypto?.randomUUID === 'function'
  );
}

/** A fresh name for one job's video, or null where videos stay in memory. */
export async function claim(): Promise<Claim | null> {
  if (!supported()) return null;
  const name = crypto.randomUUID();
  return new Promise((resolve) => {
    navigator.locks
      .request(`${LOCK_PREFIX}${name}`, () => new Promise<void>((unlock) => resolve({ name, release: () => void remove(name).finally(unlock) })))
      .catch(() => resolve(null));
  });
}

async function remove(name: string): Promise<void> {
  for (let attempt = 1; attempt <= REMOVE_ATTEMPTS; attempt++) {
    try {
      await (await folder()).removeEntry(`${name}.mp4`);
      return;
    } catch (error) {
      if (error instanceof DOMException && error.name === 'NotFoundError') return;
      await new Promise((wait) => setTimeout(wait, REMOVE_RETRY_MS));
    }
  }
}

/** Deletes videos that no open tab holds, left over when a tab was closed. */
export async function sweep(): Promise<void> {
  if (!supported()) return;
  try {
    const { held = [] } = await navigator.locks.query();
    const kept = new Set(held.map((lock) => lock.name));
    const dir = await folder();
    for await (const entry of dir.keys()) {
      const name = entry.replace(/\.mp4$/, '');
      if (!kept.has(`${LOCK_PREFIX}${name}`)) await dir.removeEntry(entry).catch(() => {});
    }
  } catch {
    // Storage the browser refuses (private windows in some browsers) holds nothing to sweep.
  }
}
