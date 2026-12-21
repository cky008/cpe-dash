import { CpeControlValidationError } from "../control-error.ts";

/**
 * The field checks every input reader is built from: the REST routes' body and query readers, the
 * MCP tools' own forms and the static demo's. One set, so a field is checked and refused in the same
 * words whichever way it came in (`Field "key" …`). Each throws `CpeControlValidationError`
 * (`400 VALIDATION_ERROR`). No Node built-ins: the browser demo runs them too.
 */

export type Fields = Readonly<Record<string, unknown>>;

/** The longest item a list of strings takes unless its reader says otherwise (a uid, a MAC address). */
export const MAX_LIST_ITEM_CHARS = 128;

function invalid(message: string): CpeControlValidationError {
  return new CpeControlValidationError(message);
}

/** A string at `key`, `undefined` when left out (or `null`); longer than `maxLength` is refused. */
export function optionalString(fields: Fields, key: string, maxLength: number): string | undefined {
  const value = fields[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw invalid(`Field "${key}" must be a string`);
  if (value.length > maxLength) throw invalid(`Field "${key}" exceeds ${maxLength} characters`);
  return value;
}

/** A string at `key` with more than blanks in it. */
export function requiredString(fields: Fields, key: string, maxLength: number): string {
  const value = optionalString(fields, key, maxLength);
  if (value === undefined || !value.trim()) throw invalid(`Field "${key}" is required`);
  return value;
}

/** A list of strings at `key`, `undefined` when left out (or `null`). */
export function stringArray(fields: Fields, key: string, opts: { maxItems: number; maxLength?: number }): string[] | undefined {
  const value = fields[key];
  if (value === undefined || value === null) return undefined;
  const maxLength = opts.maxLength ?? MAX_LIST_ITEM_CHARS;
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v.length > maxLength)) {
    throw invalid(`Field "${key}" must be an array of strings`);
  }
  if (value.length > opts.maxItems) throw invalid(`Field "${key}" accepts at most ${opts.maxItems} items`);
  return value as string[];
}

/** One of `values` at `key`; `fallback` when left out (required when there is none). */
export function oneOf<T extends string>(fields: Fields, key: string, values: ReadonlyArray<T>, fallback?: T): T {
  const value = fields[key];
  if (value === undefined || value === null) {
    if (fallback === undefined) throw invalid(`Field "${key}" is required`);
    return fallback;
  }
  const found = values.find((v) => v === value);
  if (found === undefined) throw invalid(`Field "${key}" must be one of ${values.join(", ")}`);
  return found;
}

/** A query string's value (`undefined` when absent). */
export function queryValue(query: Fields, key: string): string | undefined {
  const value = query[key];
  return typeof value === "string" ? value : undefined;
}

/** A query string's `limit`: digits only, brought into 1 to `max`; `fallback` when left out. */
export function queryLimit(raw: string | undefined, opts: { fallback: number; max: number }): number {
  if (raw === undefined || raw === "") return opts.fallback;
  if (!/^\d{1,4}$/.test(raw)) throw invalid(`Invalid limit "${raw}"`);
  return Math.min(opts.max, Math.max(1, Number(raw)));
}

/** A JSON body's (or tool's) number at `key`, made whole and brought into 1 to `max`; `fallback` when left out. */
export function numberLimit(fields: Fields, key: string, opts: { fallback: number; max: number }): number {
  const value = fields[key];
  if (value === undefined || value === null) return opts.fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) throw invalid(`Field "${key}" must be a number`);
  return Math.min(opts.max, Math.max(1, Math.trunc(value)));
}

/** Dotted-quad IPv4 without leading zeros (what `net.isIP(...) === 4` accepts). */
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

export function isIpv4(value: string): boolean {
  return IPV4.test(value);
}

export function isHostIp(value: string): boolean {
  const first = Number(value.split(".")[0]);
  return isIpv4(value) && first > 0 && first !== 127 && first < 224;
}

export function ipNumber(value: string): number {
  return value.split(".").reduce((n, octet) => n * 256 + Number(octet), 0);
}

/** Independent lists on one router can change at different times. */
export function expectedRevision(fields: Fields): { expectedRevision?: string } {
  if (fields["expectedRevision"] === undefined) return {};
  const revision = requiredString(fields, "expectedRevision", 64);
  if (!/^[a-f0-9]{64}$/.test(revision)) throw invalid("Refresh access control before confirming this edit");
  return { expectedRevision: revision };
}

/** A console confirmation may cover several requests to the same router. */
export function expectedRouter(fields: Fields): { expectedRouter?: string } {
  if (fields["expectedRouter"] === undefined) return {};
  const revision = requiredString(fields, "expectedRouter", 64);
  if (!/^[a-f0-9]{64}$/.test(revision)) throw invalid("Refresh access control before confirming this edit");
  return { expectedRouter: revision };
}
