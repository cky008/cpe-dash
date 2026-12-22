/**
 * Walks a HAR of any size once, in order, without holding it in memory. Only five values per entry are
 * ever turned into text: method, address, status, response text and its encoding. Headers, cookies, query
 * objects, request bodies, timings and everything else are stepped over byte by byte and never decoded.
 * Problems come back as fixed words. No message contains input.
 */

export type StreamEnd =
  | "complete"
  | "truncated" // the file stops inside the document
  | "malformed" // not JSON from some point on: everything after it is unknown
  | "not-a-har" // valid JSON without log.entries
  | "too-many-records"
  | "too-large";

export type BodyState = "ok" | "absent" | "oversized" | "undecodable" | "skipped";

export interface HarRecord {
  /** Position in log.entries, from 0. */
  seq: number;
  method: string;
  /** Origin and path. The query and fragment are dropped before anything else sees the address. */
  origin: string;
  path: string;
  /** 0 when the exporter recorded no response. */
  status: number;
  body: BodyState;
  text: string;
  /** A method, address or status that cannot be read: this record could have been anything. */
  damaged: boolean;
}

export interface StreamLimits {
  /** Bytes of one response text as it stands in the file. */
  body: number;
  records: number;
  bytes: number;
}
export const STREAM_LIMITS: StreamLimits = { body: 2 * 1024 * 1024, records: 200_000, bytes: 1024 * 1024 * 1024 };

const MAX_ADDRESS = 8192;
const MAX_KEY = 256;
const MAX_DEPTH = 1024;

type Role = "top" | "root" | "log" | "entries" | "entry" | "request" | "response" | "content" | "other";
type Slot = "method" | "url" | "status" | "text" | "encoding";
/** `next`: what the grammar allows here. `first` also allows an immediate close. */
interface Frame { array: boolean; role: Role; key: string; next: "first" | "key" | "colon" | "value" | "comma" }

const CHILD: Partial<Record<Role, Record<string, Role>>> = {
  root: { log: "log" },
  log: { entries: "entries" },
  entry: { request: "request", response: "response" },
  response: { content: "content" },
};
const SLOTS: Partial<Record<Role, Record<string, Slot>>> = {
  request: { method: "method", url: "url" },
  response: { status: "status" },
  content: { text: "text", encoding: "encoding" },
};
const lookup = <T>(table: Record<string, T> | undefined, key: string): T | undefined =>
  table && Object.hasOwn(table, key) ? table[key] : undefined;

class Stop extends Error {
  readonly end: StreamEnd;
  constructor(end: StreamEnd) {
    super(end);
    this.end = end;
  }
}

interface Captured { bytes: Buffer; cut: boolean }

function unquote(raw: Buffer): string | null {
  try {
    const text: unknown = JSON.parse('"' + new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw) + '"');
    return typeof text === "string" ? text : null;
  } catch { return null; }
}

function decodeBase64(text: string): string | null {
  const clean = text.replace(/[\r\n]/g, "");
  if (clean.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) return null;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(clean, "base64")); } catch { return null; }
}

/** An address cut at the limit still has its path if the query began before the cut. */
function readAddress(value: Captured | undefined): { origin: string; path: string } | null {
  if (!value) return null;
  const query = value.bytes.indexOf(0x3f);
  if (value.cut && query < 0) return { origin: "", path: "" };
  const text = unquote(query < 0 ? value.bytes : value.bytes.subarray(0, query));
  if (text === null) return null;
  if (!URL.canParse(text)) return { origin: "", path: "" };
  const url = new URL(text);
  return /^https?:$/.test(url.protocol) ? { origin: url.origin, path: url.pathname } : { origin: "", path: "" };
}

export class HarStream {
  readonly #onRecord: (record: HarRecord) => void;
  readonly #wants: (path: string) => boolean;
  readonly #limits: StreamLimits;
  #stack: Frame[] = [{ array: false, role: "top", key: "", next: "value" }];
  #end: StreamEnd | null = null;
  #sawEntries = false;
  #records = 0;
  #size = 0;
  #slots = new Map<Slot, Captured>();
  #twice = false;
  // A string or bare word can continue in the next chunk
  #mode: "between" | "string" | "word" = "between";
  #isKey = false;
  #escaped = false;
  #keep = 0;
  #slot: Slot | null = null;
  #parts: Buffer[] = [];
  #kept = 0;
  #cut = false;

  /** `wants` decides from the path alone whether a response text is worth decoding. */
  constructor(onRecord: (record: HarRecord) => void, wants: (path: string) => boolean, limits: Partial<StreamLimits> = {}) {
    this.#onRecord = onRecord;
    this.#wants = wants;
    this.#limits = { ...STREAM_LIMITS, ...limits };
  }

  /** False once nothing after this point can be used. */
  push(chunk: Uint8Array): boolean {
    if (this.#end) return false;
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    try {
      if (this.#size + bytes.length > this.#limits.bytes) throw new Stop("too-large");
      this.#scan(bytes);
      this.#size += bytes.length;
      return true;
    } catch (error) {
      if (!(error instanceof Stop)) throw error;
      this.#end = error.end;
      this.#parts = [];
      this.#slots.clear();
      return false;
    }
  }

  finish(): StreamEnd {
    const top = this.#stack[0];
    this.#end ??= this.#stack.length > 1 || top?.next !== "comma" || this.#mode !== "between" ? "truncated"
      : this.#sawEntries ? "complete" : "not-a-har";
    return this.#end;
  }

  #scan(bytes: Buffer): void {
    let i = 0;
    while (i < bytes.length) {
      if (this.#mode === "string") { i = this.#string(bytes, i); continue; }
      if (this.#mode === "word") { i = this.#word(bytes, i); continue; }
      const byte = bytes[i] as number;
      if (byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09) { i++; continue; }
      // A byte order mark, one byte at a time: the first chunk can be shorter than the mark
      if (this.#size + i < 3 && byte === [0xef, 0xbb, 0xbf][this.#size + i]) { i++; continue; }
      const frame = this.#stack.at(-1) as Frame;
      switch (byte) {
        case 0x7b: this.#open(frame, false); break; // {
        case 0x5b: this.#open(frame, true); break; // [
        case 0x7d: this.#close(frame, false); break; // }
        case 0x5d: this.#close(frame, true); break; // ]
        case 0x2c: // ,
          if (frame.next !== "comma" || frame.role === "top") throw new Stop("malformed");
          frame.next = frame.array ? "value" : "key";
          break;
        case 0x3a: // :
          if (frame.next !== "colon") throw new Stop("malformed");
          frame.next = "value";
          break;
        case 0x22: this.#startString(frame); break; // "
        default:
          this.#value(frame);
          this.#mode = "word";
          this.#capture(lookup(SLOTS[frame.role], frame.key) === "status" ? "status" : null, 64);
          continue; // the word starts at this byte
      }
      i++;
    }
  }

  #value(frame: Frame): void {
    if (frame.next !== "value" && !(frame.array && frame.next === "first")) throw new Stop("malformed");
    frame.next = "comma";
  }

  #open(frame: Frame, array: boolean): void {
    this.#value(frame);
    if (this.#stack.length >= MAX_DEPTH) throw new Stop("malformed");
    let role: Role = "other";
    if (frame.role === "top") role = array ? "other" : "root";
    else if (frame.role === "entries") {
      if (array) throw new Stop("malformed");
      role = "entry";
      if (this.#records >= this.#limits.records) throw new Stop("too-many-records");
      this.#slots.clear();
      this.#twice = false;
    } else {
      const named = frame.array ? undefined : lookup(CHILD[frame.role], frame.key);
      if (named && (named === "entries") === array) role = named;
      if (role === "entries") {
        if (this.#sawEntries) throw new Stop("malformed");
        this.#sawEntries = true;
      }
    }
    this.#stack.push({ array, role, key: "", next: "first" });
  }

  #close(frame: Frame, array: boolean): void {
    if (frame.role === "top" || frame.array !== array || (frame.next !== "comma" && frame.next !== "first")) throw new Stop("malformed");
    this.#stack.pop();
    if (frame.role === "entry") this.#emit();
  }

  #startString(frame: Frame): void {
    if (frame.role === "entries") throw new Stop("malformed");
    this.#mode = "string";
    this.#escaped = false;
    this.#isKey = !frame.array && frame.role !== "top" && (frame.next === "first" || frame.next === "key");
    if (this.#isKey) {
      // Names matter only on the way to the five values
      this.#capture(null, frame.role in CHILD || frame.role in SLOTS ? MAX_KEY : 0);
      return;
    }
    this.#value(frame);
    const slot = lookup(SLOTS[frame.role], frame.key) ?? null;
    const limit = slot === "url" ? MAX_ADDRESS : slot === "text" ? (this.#wantsText() ? this.#limits.body : 0) : slot ? 64 : 0;
    this.#capture(slot, limit);
  }

  /** Before the address is known the text has to be kept, up to the limit. It is dropped with the record. */
  #wantsText(): boolean {
    if (!this.#slots.has("url")) return true;
    const address = readAddress(this.#slots.get("url"));
    return address !== null && this.#wants(address.path);
  }

  #capture(slot: Slot | null, limit: number): void {
    this.#slot = slot;
    this.#keep = limit;
    this.#parts = [];
    this.#kept = 0;
    this.#cut = false;
  }

  #hold(part: Buffer): void {
    if (!part.length) return;
    const room = this.#keep - this.#kept;
    if (part.length > room) this.#cut = true;
    if (room <= 0) return;
    // Copied: a slice would keep the whole chunk alive
    const piece = Buffer.from(part.subarray(0, room));
    this.#parts.push(piece);
    this.#kept += piece.length;
  }

  #taken(): Captured {
    const bytes = Buffer.concat(this.#parts);
    this.#parts = [];
    return { bytes, cut: this.#cut };
  }

  #store(value: Captured): void {
    if (!this.#slot) return;
    if (this.#slots.has(this.#slot)) this.#twice = true;
    this.#slots.set(this.#slot, value);
  }

  #string(bytes: Buffer, from: number): number {
    let i = from;
    let escaped = this.#escaped;
    const size = bytes.length;
    for (; i < size; i++) {
      const byte = bytes[i];
      if (escaped) escaped = false;
      else if (byte === 0x5c) escaped = true;
      else if (byte === 0x22) break;
    }
    this.#escaped = escaped;
    this.#hold(bytes.subarray(from, i));
    if (i === size) return i;
    this.#mode = "between";
    const value = this.#taken();
    if (!this.#isKey) {
      this.#store(value);
      return i + 1;
    }
    const frame = this.#stack.at(-1) as Frame;
    frame.key = value.cut ? "" : unquote(value.bytes) ?? "";
    frame.next = "colon";
    return i + 1;
  }

  #word(bytes: Buffer, from: number): number {
    let i = from;
    for (; i < bytes.length; i++) {
      const byte = bytes[i] as number;
      if (byte === 0x2c || byte === 0x7d || byte === 0x5d || byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09) break;
    }
    this.#hold(bytes.subarray(from, i));
    if (i === bytes.length) return i;
    this.#mode = "between";
    const value = this.#taken();
    if (value.cut || this.#stack.at(-1)?.role === "entries" ||
        !/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(value.bytes.toString("latin1"))) throw new Stop("malformed");
    this.#store(value);
    return i;
  }

  #emit(): void {
    const text = (slot: Slot): string | null => {
      const value = this.#slots.get(slot);
      return value && !value.cut ? unquote(value.bytes) : null;
    };
    const address = readAddress(this.#slots.get("url"));
    const method = text("method") ?? "";
    const status = Number(this.#slots.get("status")?.bytes.toString("latin1") ?? "0");
    const known = /^[A-Za-z]{1,16}$/.test(method);
    const record: HarRecord = {
      seq: this.#records++, method: known ? method.toUpperCase() : "", origin: address?.origin ?? "", path: address?.path ?? "",
      status: Number.isInteger(status) && status >= 100 && status < 600 ? status : 0,
      body: "skipped", text: "", damaged: !known || !address || this.#twice,
    };
    const raw = this.#slots.get("text");
    if (this.#wants(record.path)) {
      if (!raw) record.body = "absent";
      else if (raw.cut) record.body = "oversized";
      else {
        const plain = unquote(raw.bytes);
        const encoding = this.#slots.has("encoding") ? text("encoding") : "";
        const decoded = plain === null ? null : encoding === "base64" ? decodeBase64(plain) : encoding === "" ? plain : null;
        record.body = decoded === null ? "undecodable" : decoded === "" ? "absent" : "ok";
        record.text = decoded ?? "";
      }
    }
    this.#slots.clear();
    this.#onRecord(record);
  }
}
