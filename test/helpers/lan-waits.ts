import { mock } from "node:test";
import { LanHttp } from "../../src/protocols/transport.ts";

/**
 * Let the waits inside a driver's session pass at once (`LanHttp.sleep`): nothing really waits.
 * `onWait` runs at each one (a router that applies a setting late does it there). Gives the waits
 * asked for, and the way to put the real wait back.
 */
export function passLanWaits(onWait?: (count: number) => void): { waits: number[]; restore: () => void } {
  const waits: number[] = [];
  const stand = mock.method(LanHttp.prototype, "sleep", async (ms: number) => {
    waits.push(ms);
    onWait?.(waits.length);
  });
  return { waits, restore: () => stand.mock.restore() };
}
