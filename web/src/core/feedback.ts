/**
 * The rules behind the console's transient feedback (toasts, confirmations, lazily loaded panels), kept
 * free of the DOM so they are unit-tested: how long a toast stays, which one makes room for a new one,
 * one confirmation at a time, and a lazy load that can be tried again after it failed.
 */

export type ToastTone = "info" | "success" | "warning" | "error";

/** How long a toast of each tone stays at least: a failure has to be read to the end. */
export const TOAST_DURATION_MS: Readonly<Record<ToastTone, number>> = { info: 3600, success: 3000, warning: 6000, error: 9000 };

/** Toasts on screen at once. */
export const TOAST_LIMIT = 4;

/** Reading time for a longer message, about 15 characters a second, on top of the tone's own time. */
const MS_PER_CHAR = 65;
const BASE_CHARS = 40;

/** How long a toast stays: the tone's time, longer for a long message (capped at twice the tone's time). */
export function toastDuration(tone: ToastTone, message: string): number {
  const base = TOAST_DURATION_MS[tone];
  const extra = Math.max(0, [...message].length - BASE_CHARS) * MS_PER_CHAR;
  return Math.min(base * 2, base + extra);
}

/**
 * Which toast makes room when there are more than `limit` on screen: the oldest that is not an error,
 * so a stream of new-SMS notices does not push a failure off before it is read. With only errors, the
 * oldest error goes. `null` while there is room.
 */
export function toastToEvict(tones: ReadonlyArray<ToastTone>, limit = TOAST_LIMIT): number | null {
  if (tones.length <= limit) return null;
  const index = tones.findIndex((tone) => tone !== "error");
  return index === -1 ? 0 : index;
}

/**
 * Runs one task at a time, each after the one before has settled (whatever its outcome). A second
 * confirmation asked for while one is open waits for it instead of sharing its buttons.
 */
export function serialQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };
}

/**
 * A lazily loaded part of the console that did not arrive: most often a chunk an upgraded daemon no longer
 * serves to a tab left open, sometimes a dropped connection. Browsers word the failure each in their own
 * way and name the file, which tells the person nothing; the console says one sentence for this error.
 */
export class ChunkLoadError extends Error {
  constructor(cause: unknown) {
    super("a part of the console did not load", { cause });
    this.name = "ChunkLoadError";
  }
}

const failedLoads = new Set<() => void>();

/**
 * Hear of every part of the console that did not load. The page then asks whether FengSui was upgraded under
 * it, and reloads if so (core/new-build.ts).
 */
export function onFailedLoad(listener: () => void): () => void {
  failedLoads.add(listener);
  return () => void failedLoads.delete(listener);
}

/** A dynamic import (or words loaded with one) whose failure is a `ChunkLoadError`, told to whoever listens for failed loads. */
export function loaded<T>(module: Promise<T>): Promise<T> {
  return module.catch((error: unknown) => {
    if (error instanceof ChunkLoadError) throw error;
    for (const listener of failedLoads) listener();
    throw new ChunkLoadError(error);
  });
}

/**
 * A lazily loaded module, loaded once. A load that fails (a chunk the daemon no longer serves after an
 * upgrade, a dropped connection) is not kept: `onError` hears it and the next call loads again.
 */
export function lazyLoad<T>(load: () => Promise<T>, onError: (error: unknown) => void): () => Promise<T> {
  let loading: Promise<T> | null = null;
  return () => {
    loading ??= load().catch((error: unknown) => {
      loading = null;
      onError(error);
      throw error;
    });
    return loading;
  };
}
