import { CpeControlValidationError } from "./control-error.ts";
import type { Fields } from "./input/fields.ts";
import { readRevision } from "./network-rules.ts";

export type NicknameChange = { revision: string; nickname: string } | { revision: string; restore: true };
export interface NicknameResult {
  changed: boolean;
  verified: boolean;
}
export interface NicknameOption {
  revision: string;
  canRestore: boolean;
}

/** A conservative FengSui input limit, measured in UTF-8 rather than UTF-16. */
export function validDeviceName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 32 && value.trim() === value &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}<>\ufffe\uffff]/u.test(value) && new TextEncoder().encode(value).length <= 32;
}

export function readNickname(args: Fields): NicknameChange {
  const revision = readRevision(args);
  if (args["restore"] === true && !Object.hasOwn(args, "nickname")) return { revision, restore: true };
  const nickname = args["nickname"];
  if (!Object.hasOwn(args, "restore") && validDeviceName(nickname)) return { revision, nickname };
  throw new CpeControlValidationError("Provide a device name of 1–32 UTF-8 bytes or choose to restore the reported name.");
}

/** The display name is for the encrypted topology cache, never a write reply or an audit detail. */
export interface NicknameUpdate extends NicknameResult {
  patch?: { displayName: string; nickname: NicknameOption };
}
