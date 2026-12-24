import { type AnswerRecord, type FieldShape, MAX_DEPTH, MAX_LEAVES, MAX_PATH_LENGTH, type StructureLeaf, observeFields, readStructure, valueShape } from "./device-profile.ts";

/**
 * The structure of the router's latest answer to each read a driver names, for the device report: the
 * paths and the shape of every value, never a value. One recorder per daemon, fed by the transports of
 * the connection in use; it only looks at answers that were read anyway, keeps them in memory alone,
 * and is cleared when the connection points at another router (`src/core.ts`).
 */

/** Reads kept at a time: the drivers name far fewer. */
export const MAX_ANSWERS = 64;
/** Items of a comma list, and lines of a text answer, that are described. */
const MAX_ITEMS = 32;
const MAX_LINES = 64;

const FIELD_NAME = /^(?:[45][gG]_)?[A-Za-z][A-Za-z0-9_.-]{0,47}$/;
/** Twelve hex digits (a MAC, with or without separators) or eight digits in a row: a key that is somebody's identifier. */
const IDENTIFIER = /[0-9A-Fa-f]{12}|\d{8}/;

/** A key as the report may show it: a plain field name, or `*` where the key could itself be data. */
export function safeKey(key: string): string {
  return FIELD_NAME.test(key) && !IDENTIFIER.test(key.replace(/[_.-]/g, "")) ? key : "*";
}

/** Fields of a mixed answer whose very length is nobody's business: passwords, network names, sessions, the SIM card's PIN. */
const PRIVATE_FIELD = /passw|passphrase|pwd|psk|ssid|secret|token|cookie|nonce|session_?id|user_?name|pin_?(?:status|number)|puk/i;
/** Stands in for the value of such a field before its shape is taken. */
const PRIVATE = "\0";

const NUMBER = /^(-?)(\d{1,20})(?:\.(\d{1,12}))?$/;
const NUMBER_LIST = /^\d{1,3}(?::\d{1,3})+$/;
const DIGITS_MAC = /^\d\d(?::\d\d){5}$/;
const WITH_UNIT = /^(-?\d{1,6}(?:\.\d{1,6})?) ?(?:dBm?|[kMG]?Hz|%|°?C)$/;

/**
 * `valueShape` with what tells two formats of one reading apart: a number's sign and digits
 * (`int(-2)`: -95, `decimal(-2.1)`: -95.5), a unit written after it, a `0x`.
 */
function oneShape(raw: string): string {
  if (raw === PRIVATE) return "private";
  const value = raw.trim();
  if (value === "null") return "null";
  if (value === "true" || value === "false") return "bool";
  const number = NUMBER.exec(value);
  if (number) return number[3] === undefined ? `int(${number[1]}${number[2]?.length})` : `decimal(${number[1]}${number[2]?.length}.${number[3].length})`;
  const measured = WITH_UNIT.exec(value)?.[1];
  if (measured !== undefined) return `${oneShape(measured)}+unit`;
  // Band lists of AT modules (`1:3:78`), which would read as an IPv6 address
  if (NUMBER_LIST.test(value) && !DIGITS_MAC.test(value)) return `list(${value.split(":").length})`;
  if (/^0x[0-9a-f]+$/i.test(value)) return `0x(${value.length - 2})`;
  // Letters alone are a word (`FDD`), whatever else they could be
  return /^[A-Za-z]+$/.test(value) ? `text(${value.length})` : valueShape(value);
}

/** The shape of a value; a comma or semicolon list is the shapes of its items, with its separators (`int(3),empty;text(2)`). */
export function answerShape(raw: string): string {
  if (!/[,;]/.test(raw)) return oneShape(raw.replace(/^\s*"([^"]*)"\s*$/, "$1"));
  let out = "";
  let item = "";
  let quoted = false;
  let items = 0;
  for (const ch of raw) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && (ch === "," || ch === ";")) {
      out += oneShape(item) + ch;
      item = "";
      if (++items >= MAX_ITEMS) return `${out}…`;
    } else item += ch;
  }
  return out + oneShape(item);
}

/** A list or an object written as text inside an answer (`"{\"rsrp\":…}"`), which the report shows under `name{}`. */
function jsonInside(text: string): object | null {
  if (!/^\s*[{[]/.test(text)) return null;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

/** The leaves of a parsed JSON answer, list items under one path (`cells[].pci`), bounded like the XML reader's. */
function jsonLeaves(answer: unknown): { leaves: StructureLeaf[]; truncated: boolean } {
  const leaves: StructureLeaf[] = [];
  let truncated = false;
  const walk = (value: unknown, path: string, depth: number): void => {
    if (leaves.length >= MAX_LEAVES || depth > MAX_DEPTH || path.length > MAX_PATH_LENGTH) {
      truncated = true;
      return;
    }
    const inside = typeof value === "string" ? jsonInside(value) : null;
    if (inside !== null) return walk(inside, `${path}{}`, depth + 1);
    if (typeof value !== "object" || value === null) {
      leaves.push({ path, raw: String(value) });
      return;
    }
    const inner: Array<[string, unknown]> = Array.isArray(value)
      ? value.map((item: unknown) => [`${path}[]`, item])
      : Object.entries(value).map(([key, item]) => [path === "" ? safeKey(key) : `${path}.${safeKey(key)}`, item]);
    if (inner.length === 0 && (path !== "" || Array.isArray(value))) leaves.push({ path: Array.isArray(value) ? `${path}[]` : path, raw: "" });
    for (const [at, item] of inner) {
      if (truncated && leaves.length >= MAX_LEAVES) break;
      walk(item, at, depth + 1);
    }
  };
  walk(answer, "", 0);
  return { leaves, truncated };
}

const AT_LINE = /^([+^$%#!][A-Za-z][A-Za-z0-9_]{1,23}(?: ERROR)?):(.*)$/;

/**
 * Text lines as AT commands answer: a line's prefix (`+QENG`) and the shape of each comma position.
 * Lines of one prefix that are laid out differently stay apart, since the layout is what is asked.
 */
function lineFields(text: string): { fields: FieldShape[]; truncated: boolean } {
  const lines = text
    .split(/\r?\n/, MAX_LINES * 2)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const rows = new Map<string, FieldShape>();
  for (const line of lines.slice(0, MAX_LINES)) {
    const at = AT_LINE.exec(line);
    const tag = at?.[1] ?? (line === "OK" || line === "ERROR" ? line : "(line)");
    const shape = answerShape(at?.[2] ?? (tag === line ? "" : line));
    const seen = rows.get(`${tag}:${shape}`);
    if (seen) seen.count += 1;
    else rows.set(`${tag}:${shape}`, { tag, shape, count: 1 });
  }
  return { fields: [...rows.values()], truncated: lines.length > MAX_LINES };
}

const REFUSAL = /^\s*(?:<\?xml[^>]*>\s*)?<error[\s>]/;
const AT_REFUSAL = /^\s*(?:\+CM[ES] )?ERROR\b/;
/** A web page, not an answer: its markup is no reading's structure. */
const PAGE = /^\s*<(?:!doctype\s|html[\s>])/i;

export class AnswerShapes {
  readonly #records = new Map<string, AnswerRecord>();

  /**
   * Keep the structure of the answer to `request`, a fixed name the driver gives the read (never
   * anything typed or asked for), in place of the one before. `answer`: its text, or its parsed JSON.
   */
  note(request: string, answer: unknown): void {
    // A refusal takes no answer's place: the report counts the router's codes on their own
    if (typeof answer === "string" && REFUSAL.test(answer)) return;
    // A module's `ERROR` says that it has no such command, but nothing once it has answered it
    if (typeof answer === "string" && AT_REFUSAL.test(answer) && this.#records.has(request)) return;
    if (this.#records.size >= MAX_ANSWERS && !this.#records.has(request)) return;
    this.#records.set(request, { request, ...structureOf(answer) });
  }

  clear(): void {
    this.#records.clear();
  }

  snapshot(): AnswerRecord[] {
    return [...this.#records.values()].map((record) => ({ ...record, fields: record.fields.map((field) => ({ ...field })) }));
  }
}

/** Each path once with the shapes of its values, those of a private field left out. */
function fieldShapes(leaves: ReadonlyArray<StructureLeaf>): FieldShape[] {
  return observeFields(leaves.map(({ path, raw }) => ({ path, raw: PRIVATE_FIELD.test(path) ? PRIVATE : raw })), undefined, answerShape);
}

function structureOf(answer: unknown): Omit<AnswerRecord, "request"> {
  let value = answer;
  if (typeof answer === "string") {
    if (PAGE.test(answer)) return { format: "text", truncated: false, fields: [] };
    const { kind, leaves, truncated } = readStructure(answer);
    if (kind === "xml") {
      return { format: kind, truncated, fields: fieldShapes(leaves.map(({ path, raw }) => ({ path: path.split(".").map(safeKey).join("."), raw }))) };
    }
    try {
      value = kind === "json" ? JSON.parse(answer) : null;
    } catch {
      value = null;
    }
    if (typeof value !== "object" || value === null) return { format: "text", ...lineFields(answer) };
  }
  const { leaves, truncated } = jsonLeaves(value);
  return { format: "json", truncated, fields: fieldShapes(leaves) };
}
