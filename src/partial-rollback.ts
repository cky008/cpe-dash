import type { PersistedLockState } from "./cpe-domain.ts";

/**
 * A lock rollback that took part of the locks off before a write was refused: what is left on the
 * router, kept beside the router's own error (which is rethrown as it is, so its code and the fact the
 * router answered still count), for the state; the rollback counts as failed and is tried again.
 */
const partial = new WeakMap<object, PersistedLockState>();

/** Note what a rollback left on the router beside the error it ends with. */
export function notePartialRollback(err: unknown, left: PersistedLockState): void {
  if (typeof err === "object" && err !== null) partial.set(err, left);
}

/** What a failed rollback left on the router, where it says (`null`: nothing known). */
export function partialRollbackOf(err: unknown): PersistedLockState | null {
  return typeof err === "object" && err !== null ? (partial.get(err) ?? null) : null;
}
