import type { SystemStatus } from "../router-status.ts";
import { isPlainObject, nonNegativeOf } from "./values.ts";

/**
 * `ubus call system info` (OpenWrt's procd, documented in OpenWrt's ubus `system` reference): `uptime`
 * in seconds and `memory` in bytes (`total`, `free`, `buffered`; newer releases also `available`).
 */
export function parseSystemInfo(answer: unknown): SystemStatus | null {
  if (!isPlainObject(answer)) return null;
  const uptime = nonNegativeOf(answer["uptime"]);
  const memory = isPlainObject(answer["memory"]) ? answer["memory"] : null;
  const total = memory ? nonNegativeOf(memory["total"]) : null;
  const available = memory ? (nonNegativeOf(memory["available"]) ?? sumOf(nonNegativeOf(memory["free"]), nonNegativeOf(memory["buffered"]), nonNegativeOf(memory["cached"]))) : null;
  const memoryPercent = total !== null && total > 0 && available !== null && available <= total ? Math.round(((total - available) * 100) / total) : null;
  return uptime === null && memoryPercent === null ? null : { uptimeSec: uptime, cpuPercent: null, memoryPercent };
}

function sumOf(...values: Array<number | null>): number | null {
  return values[0] === null ? null : values.reduce<number>((sum, v) => sum + (v ?? 0), 0);
}
