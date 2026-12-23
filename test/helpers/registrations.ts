import type { DeviceFeature } from "../../src/features.ts";
import { VERIFIED_FEATURES, type VerifiedFeature } from "../../src/firmware.ts";

/**
 * Take a model's entries for these features off `VERIFIED_FEATURES` in this test process, as if nobody
 * had filed them yet: the rules for a write nobody verified keep their tests after the write is filed.
 * Returns what puts the list back.
 */
export function withoutRegistrations(model: string, features: ReadonlyArray<DeviceFeature>): () => void {
  const list = VERIFIED_FEATURES as VerifiedFeature[];
  const filed = [...list];
  list.splice(0, list.length, ...filed.filter((entry) => entry.model !== model || !features.includes(entry.feature)));
  return () => void list.splice(0, list.length, ...filed);
}
