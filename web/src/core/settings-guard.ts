import type { ConsoleSettingsResponse } from "../../../src/api-contract.ts";
import { type RouterDraft, draftOf } from "./router-brand.ts";

/**
 * What keeps a change in the settings dialog from being lost or made by accident: saves sent one at a
 * time without dropping what was changed meanwhile, the changes asked about before they apply, and
 * what closing the dialog would throw away.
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
    // A token's own masking of device identifiers
    case "redact":
      return next === false ? { kind: "unmask" } : null;
    default:
      return null;
  }
}

/** What the settings dialog holds that closing it would lose, the worst first. */
export type Unsaved = "token" | "router" | "password" | "permissions" | "history";

export interface DialogState {
  /** A new token on screen whose copy was not confirmed (it is never shown again). */
  minted: boolean;
  /** The router form as typed, and the connection stored. */
  draft: RouterDraft;
  stored: ConsoleSettingsResponse["cpe"];
  /** Anything typed into the console password form. */
  password: boolean;
  history?: boolean;
  /** A token's permissions being edited: as stored and as ticked. */
  editing: { stored: ReadonlyArray<string>; ticked: ReadonlyArray<string> } | null;
}

/** Whether the router form differs from what is stored (or, with nothing stored, from an empty form). */
export function routerEdited(draft: RouterDraft, stored: ConsoleSettingsResponse["cpe"]): boolean {
  const base = draftOf(stored);
  return draft.password !== "" || draft.brand !== base.brand || draft.url.trim() !== base.url.trim() || draft.username.trim() !== base.username.trim() || draft.certFingerprint !== null;
}

/** The first thing closing the dialog would lose, or `null` when it may close as it is. */
export function unsaved(state: DialogState): Unsaved | null {
  if (state.minted) return "token";
  if (routerEdited(state.draft, state.stored)) return "router";
  if (state.password) return "password";
  if (state.history) return "history";
  const edit = state.editing;
  if (edit && (edit.stored.length !== edit.ticked.length || edit.stored.some((p) => !edit.ticked.includes(p)))) return "permissions";
  return null;
}

/**
 * Whether the router has few login attempts left (two or fewer), from the breaker's last count or the
 * last test's: a test or a save logs in once, so the console says so on the button that does it.
 */
export function fewAttemptsLeft(...counts: ReadonlyArray<number | null | undefined>): boolean {
  return counts.some((n) => typeof n === "number" && n <= 2);
}
