/**
 * What keeps a change in the settings dialog from being lost or made by accident: saves sent one at a
 * time without dropping what was changed meanwhile, and the changes asked about before they apply.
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

/**
 * A behaviour change that clears data or widens what agents and tokens get, asked about before it is
 * saved. Going the safe way (a longer trash, agents' writes off, masking on) is saved as it is.
 */
export type RiskyChange =
  | { kind: "trash-shorter"; days: number }
  | { kind: "trash-off" }
  | { kind: "agent-writes" | "agent-access" | "agent-sms-full" | "send-any" | "unmask" };

/** Whether changing `key` from `current` to `next` (both the values in effect) needs a confirmation. */
export function riskyChange(key: string, next: unknown, current: unknown): RiskyChange | null {
  if (next === current) return null;
  switch (key) {
    case "smsTrashDays":
      if (typeof next !== "number" || typeof current !== "number" || current === 0 || next >= current) return null;
      return next === 0 ? { kind: "trash-off" } : { kind: "trash-shorter", days: next };
    case "agentWrites":
      return next === true ? { kind: "agent-writes" } : null;
    case "agentAccessControl":
      return next === true ? { kind: "agent-access" } : null;
    case "agentSms":
      return next === "full" ? { kind: "agent-sms-full" } : null;
    case "agentSmsSendPolicy":
      return next === "any" ? { kind: "send-any" } : null;
    case "redactApi":
      return next === false ? { kind: "unmask" } : null;
    default:
      return null;
  }
}
