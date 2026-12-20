import type { PersistedLockState } from "./cpe-domain.ts";

/**
 * A lock rollback that took part of the locks off before a write was refused: what is left on the
 * router (`lockState`) goes in the state, and the rollback counts as failed, so it is tried again.
 */
export class PartialRollbackError extends Error {
  readonly lockState: PersistedLockState;

  constructor(cause: unknown, lockState: PersistedLockState) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "PartialRollbackError";
    this.lockState = lockState;
  }
}
