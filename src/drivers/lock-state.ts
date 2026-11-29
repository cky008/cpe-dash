import type { PersistedLockState } from "../cpe-domain.ts";

/**
 * The lock state after a generic band lock, or after every lock was taken off: LTE only (no NR band
 * or cell lock on such a model). Every brand's generic writes share it, so none imports another
 * brand's driver for it.
 */
export function genericLockState(lteBands: number[] | "all"): PersistedLockState {
  return { mode: lteBands === "all" ? "unlocked" : "band_lock", updatedAtIso: new Date().toISOString(), lteBands, nrBands: [], cellLock: null };
}
