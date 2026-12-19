import type { PersistedLockState } from "../cpe-domain.ts";

/**
 * The lock state after a generic band lock, or after every lock was taken off: the LTE bands, and the
 * NR bands where the model locks those too (none: every NR band). Every brand's generic writes share
 * it, so none imports another brand's driver for it.
 */
export function genericLockState(lteBands: number[] | "all", nrBands: number[] = []): PersistedLockState {
  return { mode: lteBands === "all" && nrBands.length === 0 ? "unlocked" : "band_lock", updatedAtIso: new Date().toISOString(), lteBands, nrBands, cellLock: null };
}
