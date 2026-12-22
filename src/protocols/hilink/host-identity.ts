import { normalizeMac } from "../../access-state.ts";

/** Internal only. The router ID is meaningful only in this device list. */
export interface NicknameTarget {
  macAddress: string;
  id: string;
  original: string;
  actual: string;
}

export const usableId = (id: unknown): id is string => typeof id === "string" && /^[a-zA-Z0-9._:-]{1,128}$/.test(id);

/** Count both keys before rejecting partial rows. An ambiguous reference must never be writable. */
export function nicknameTargets(body: string): Map<string, NicknameTarget> {
  const unique = new Map<string, NicknameTarget>();
  if (!body || body.length > 512 * 1024) return unique;
  let rows: unknown;
  try { rows = JSON.parse(body); } catch { return unique; }
  if (!Array.isArray(rows)) return unique;
  const ids = new Map<string, number>();
  const addresses = new Set<string>();
  for (const raw of rows) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const { ID: id, MACAddress: mac, HostName: original = "", ActualName: actual } = raw as Record<string, unknown>;
    if (usableId(id)) ids.set(id, (ids.get(id) ?? 0) + 1);
    const macAddress = typeof mac === "string" ? normalizeMac(mac) : null;
    if (!macAddress) continue;
    if (addresses.has(macAddress)) {
      unique.delete(macAddress);
      continue;
    }
    addresses.add(macAddress);
    if (!usableId(id) || typeof original !== "string" || typeof actual !== "string") continue;
    unique.set(macAddress, { macAddress, id, original, actual });
  }
  for (const [mac, target] of unique) if (ids.get(target.id) !== 1) unique.delete(mac);
  return unique;
}

/**
 * What a device list says of renaming: a record can be named (`some`), records without any ID (`none`),
 * or no record at all (`empty`: as when the router has just started), which says nothing of the router.
 * `null`: no list, or records whose IDs are ambiguous or incomplete.
 */
export type NicknameRows = "some" | "none" | "empty";

export function nicknameRows(body: string): NicknameRows | null {
  if (nicknameTargets(body).size > 0) return "some";
  let rows: unknown;
  try { rows = JSON.parse(body); } catch { return null; }
  if (!Array.isArray(rows)) return null;
  if (rows.length === 0) return "empty";
  const hosts = rows.filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null && !Array.isArray(row));
  return hosts.length === rows.length && !hosts.some((row) => usableId(row["ID"])) ? "none" : null;
}
