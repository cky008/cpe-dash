import { normalizeMac } from "./access-state.ts";
import { CpeControlValidationError } from "./control-error.ts";
import type { WriteReason } from "./device-states.ts";
import type { Fields } from "./input/fields.ts";
import { readRevision } from "./network-rules.ts";

export type NicknameChange = { revision: string; nickname: string } | { revision: string; restore: true } | { revision: string; resolve: "router" | "local" };
export interface NicknameResult {
  changed: boolean;
  verified: boolean;
  storage?: "local";
  /** The router confirmed the new name, but the matching local copy still needs cleanup. */
  cleanupPending?: true;
}
/** Why a name can only be kept in FengSui: what the router's write is, or what this list told of the device. */
export type NicknameLocalReason = Extract<WriteReason, "not_open" | "not_implemented" | "unsupported" | "insufficient">;

export interface NicknameOption {
  revision: string;
  canRestore: boolean;
  mode?: "local" | "conflict";
  /** Only with `mode: "local"`: why saving does not reach the router. Absent where the router has the same name already. */
  reason?: NicknameLocalReason;
  /** Returned only to the private console when the two names differ. */
  routerName?: string;
  routerNameMasked?: true;
  /** A former fallback may belong to another router at the same address.
   * Asking to keep it binds it locally, without a write to the router. */
  needsBinding?: true;
  unboundName?: string;
}

/** Compare in the driver before display sanitization. Neither the raw
 * name nor the comparison function is part of an API or saved snapshot. */
export const nicknameMatches = new WeakMap<NicknameOption, (name: string) => boolean>();

/** A conservative FengSui input limit, measured in UTF-8 rather than UTF-16. */
export function validDeviceName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 32 && value.trim() === value &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}<>\ufffe\uffff]/u.test(value) && new TextEncoder().encode(value).length <= 32;
}

export function readNickname(args: Fields): NicknameChange {
  const revision = readRevision(args);
  if (Object.hasOwn(args, "resolve")) {
    const resolve = args["resolve"];
    if ((resolve === "router" || resolve === "local") && !Object.hasOwn(args, "restore") && !Object.hasOwn(args, "nickname")) {
      return { revision, resolve };
    }
    throw new CpeControlValidationError("Choose only the router name or the saved local nickname.");
  }
  if (args["restore"] === true && !Object.hasOwn(args, "nickname")) return { revision, restore: true };
  const nickname = args["nickname"];
  if (!Object.hasOwn(args, "restore") && validDeviceName(nickname)) return { revision, nickname };
  throw new CpeControlValidationError("Provide a device name of 1–32 UTF-8 bytes or choose to restore the reported name.");
}

/** The display name is for the encrypted topology cache, never a write reply or an audit detail. */
export interface NicknameUpdate extends NicknameResult {
  patch?: { displayName: string; routerDisplayName?: string; nickname: NicknameOption };
}

/** The router key is scoped to the connection, model and modem. Never key a name by IP. */
export interface LocalNickname {
  router: string;
  mac: string;
  name: string;
}

export const MAX_LOCAL_NICKNAMES = 512;

export function restoreLocalNicknames(saved: unknown): LocalNickname[] {
  const clean: LocalNickname[] = [];
  if (!Array.isArray(saved)) return clean;
  const seen = new Set<string>();
  for (const row of saved.slice(0, MAX_LOCAL_NICKNAMES) as Partial<LocalNickname>[]) {
    if (!row || typeof row.router !== "string" || !/^[0-9a-f]{64}$/.test(row.router) ||
        typeof row.mac !== "string" || !validDeviceName(row.name)) continue;
    const mac = normalizeMac(row.mac);
    if (!mac || seen.has(row.router + mac)) continue;
    clean.push({ router: row.router, mac, name: row.name });
    seen.add(row.router + mac);
  }
  return clean;
}
