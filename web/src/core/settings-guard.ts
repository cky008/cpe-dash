/**
 * What keeps a change in the settings dialog from being lost: saves sent one at a time without
 * dropping what was changed meanwhile.
 */

export interface SaveQueue<T extends object> {
  /** Send `body` now, or with the next request when one is on its way (merged with what waits). */
  save(body: T): void;
  /** Whether a request is on its way or waiting. */
  readonly busy: boolean;
}

/**
 * One save at a time. A change made while a save is on its way goes with the next request, merged
 * with any other waiting change (the later value of a setting wins), so none is dropped. `send`
 * reports its own failure; `settled` runs once nothing is left to send.
 */
export function saveQueue<T extends object>(send: (body: T) => Promise<unknown>, settled: () => void): SaveQueue<T> {
  let waiting: T | null = null;
  let busy = false;
  const next = (): void => {
    const body = waiting;
    waiting = null;
    if (body === null) {
      busy = false;
      settled();
      return;
    }
    busy = true;
    void send(body)
      .catch(() => undefined)
      .finally(next);
  };
  return {
    save(body: T): void {
      waiting = { ...(waiting ?? {}), ...body };
      if (!busy) next();
    },
    get busy(): boolean {
      return busy;
    },
  };
}
