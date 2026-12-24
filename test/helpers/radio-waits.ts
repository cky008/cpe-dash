import { mock } from "node:test";
import { EphemeralCpeSession } from "../../src/protocols/hilink/client.ts";

/**
 * Let the time a write gives a setting to show pass at once (`EphemeralCpeSession.waitForRadio`), for
 * the whole of a test file: nothing really waits. Gives the waits asked for, and the way to put the
 * real wait back.
 */
export function passRadioWaits(): { waits: number[]; restore: () => void } {
  const waits: number[] = [];
  const stand = mock.method(EphemeralCpeSession.prototype, "waitForRadio", async (ms: number) => {
    waits.push(ms);
  });
  return { waits, restore: () => stand.mock.restore() };
}
