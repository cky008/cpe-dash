import { SectionUnavailableError } from "../cpe-domain.ts";
import { type WriteCheck, settleCheck } from "../device-access.ts";
import type { SmsSegment } from "../protocols/at/sms.ts";
import { type LanHttp, type LanResponse, jsonAnswer } from "../protocols/transport.ts";
import { fieldOf, intOf, isPlainObject, nonNegativeOf, textOf } from "../protocols/values.ts";
import { CpeAnswerFormatError, CpeApiError, CpeTransportError } from "../session-errors.ts";
import type { SmsCounters, SmsWireMessage } from "../sms/types.ts";
import { noteSent } from "./readback.ts";
import { type AssembledSms, assembleSegments, countListed, dateOfParts, settleSmsListing, storedIndices } from "./sms.ts";
import type { DriverSms, DriverSmsSendOptions, DriverSmsSendOutcome } from "./types.ts";

/**
 * SMS on NRadio's NROS 2 web interface (`nradio/cellular/sms/*`), as its own SMS page uses it: every
 * request names the cellular module it is about (`channel`), and answers under `result`. The routes
 * are there only where the firmware supports SMS.
 */

const SMS = "/cgi-bin/luci/nradio/cellular/sms";
const PAGE = SMS;

/** `result.code`: the firmware has no SMS. */
const NOT_SUPPORTED = -3;
const MAX_MESSAGES = 2000;
/** How often the list is asked whether a message went out. */
const SEND_POLL_MS = 2_000;
/** The request never left for the router. */
const NEVER_REACHED: ReadonlySet<string> = new Set(["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND"]);

/** What the SMS part needs of the session it works in. */
export interface NradioPort {
  http(): LanHttp;
  /** Refuses work once the session is over. */
  guard(): void;
  /** The cellular module in use by the name its requests take (`null`: the router names none). */
  iface(): Promise<string | null>;
}

/** The router keeps the time as Unix seconds; an older answer on record writes it out (`2023/11/16 14:14:30`). */
function dateOf(value: unknown): string {
  const text = textOf(value) ?? "";
  if (!/^\d{9,11}$/.test(text)) return dateOfParts(text.split(/\D+/));
  const at = new Date(Number.parseInt(text, 10) * 1000);
  return dateOfParts([at.getFullYear(), at.getMonth() + 1, at.getDate(), at.getHours(), at.getMinutes(), at.getSeconds()].map(String));
}

/**
 * The stored messages of a listing, part by part. `smslist` holds conversations (`contact`, `list`),
 * and in the list of new messages the messages themselves. A handle is the router's index plus one:
 * the router counts from 0, FengSui's handles start above it.
 */
export function parseNradioSms(result: unknown): SmsSegment[] {
  const smslist = fieldOf(result, "smslist");
  // An empty Lua table may come as `{}`
  const entries: unknown[] = Array.isArray(smslist) ? smslist : isPlainObject(smslist) ? [] : missingList();
  const out: SmsSegment[] = [];
  const seen = new Map<string, number>();
  for (const entry of entries) {
    if (!isPlainObject(entry)) continue;
    const list: unknown = entry["list"];
    for (const item of Array.isArray(list) ? list : [entry]) {
      const index = intOf(fieldOf(item, "index"));
      if (index === null || index < 0 || out.length >= MAX_MESSAGES) continue;
      const phone = textOf(fieldOf(item, "contact")) ?? textOf(entry["contact"]) ?? "";
      const outgoing = textOf(fieldOf(item, "role")) === "1";
      const content = fieldOf(item, "content");
      const id = intOf(fieldOf(item, "multi_sms_id")) ?? 0;
      let concat: SmsSegment["concat"] = null;
      if (id > 0) {
        const group = `${outgoing ? "o" : "i"}\u0000${phone}\u0000${id}`;
        const nth = (key: string): number => {
          const count = (seen.get(key) ?? 0) + 1;
          seen.set(key, count);
          return count;
        };
        const position = nth(group);
        const sequence = intOf(fieldOf(item, "multi_sms_index")) ?? position;
        // Senders use a small number over again: a part seen before belongs to the next message with it
        const reuse = nth(`${group}\u0000${sequence}`) - 1;
        concat = { reference: id + reuse * 0x1_0000, total: 0, sequence };
      }
      out.push({ index: index + 1, phone, date: dateOf(fieldOf(item, "timestamp")), unread: textOf(fieldOf(item, "stat")) !== "1", outgoing, text: typeof content === "string" ? content : "", concat });
    }
  }
  return out;
}

function missingList(): never {
  throw new CpeAnswerFormatError("sms/list: no message list");
}

/** `unread` answers one entry per module: how many messages are new, and how many fit. */
export function parseNradioUnread(result: unknown, iface: string): SmsCounters | null {
  const own = Array.isArray(result) ? result.filter(isPlainObject).find((entry) => textOf(entry["iface"]) === iface) : undefined;
  const count = nonNegativeOf(own?.["count"]);
  if (!own || count === null) return null;
  const used = nonNegativeOf(own["used"]) ?? 0;
  // The firmware on record leaves `used` at 0 whatever is stored: then nothing is said of the storage
  return { localUnread: count, localInbox: used, localOutbox: 0, localDraft: 0, localMax: used > 0 ? (nonNegativeOf(own["max"]) ?? 0) : 0 };
}

/** What the router made of a send (`result.code`, and a `code` and an `index` for each part it sent). */
export interface NradioSendAnswer {
  state: "accepted" | "failed" | "unknown";
  code: string | null;
  /** The parts the router stored, by handle. */
  parts: number[];
}

/**
 * A part's code is the router's word: 0 it went out, -4 the storage is full, any other that it did
 * not. Without an index, -1 says its SMS service gave no answer, so the part may have gone out. The
 * overall code is only that of the last part, and counts where no part has one.
 */
export function parseNradioSend(result: unknown): NradioSendAnswer {
  const item = fieldOf(result, "item");
  const items: unknown[] = Array.isArray(item) ? item : [];
  const parts = items.flatMap((part) => {
    const index = intOf(fieldOf(part, "index"));
    return index === null || index < 0 ? [] : [index + 1];
  });
  const codes = items.flatMap((part) => intOf(fieldOf(part, "code")) ?? []);
  const answered = items.filter((part) => intOf(fieldOf(part, "code")) !== -1 || intOf(fieldOf(part, "index")) !== null).length;
  const overall = intOf(fieldOf(result, "code"));
  const failed = (code: number): NradioSendAnswer => ({ state: "failed", code: `sms-${Math.abs(code)}`, parts });
  if (codes.length === 0) {
    if (overall === 0) return { state: "accepted", code: null, parts };
    return overall === null || (overall === -1 && items.length > 0) ? { state: "unknown", code: null, parts } : failed(overall);
  }
  if (codes.length === items.length && codes.every((code) => code === 0)) return { state: "accepted", code: null, parts };
  // One part out, or one nobody can tell of: sending the message again could send it twice
  if (codes.includes(0) || answered < items.length || codes.length < items.length) return { state: "unknown", code: null, parts };
  return failed(codes[0] ?? -1);
}

/** Fields as the page's script encodes them: a blank is `%20`. */
function formOf(fields: ReadonlyArray<readonly [string, string]>): { body: string; contentType: string } {
  return { body: new URLSearchParams(fields.map(([k, v]) => [k, v])).toString().replaceAll("+", "%20"), contentType: "application/x-www-form-urlencoded; charset=UTF-8" };
}

export class NradioSms implements DriverSms {
  readonly keepsSent = true;
  readonly #port: NradioPort;

  constructor(port: NradioPort) {
    this.#port = port;
  }

  async #channel(): Promise<string> {
    this.#port.guard();
    const iface = await this.#port.iface();
    if (iface === null) throw new SectionUnavailableError("SMS", null);
    return iface;
  }

  /** One request of the page's, `result` of its answer. A router without the route has no SMS. */
  async #ask(route: "list" | "unread" | "del", fields: ReadonlyArray<readonly [string, string]> | null): Promise<unknown> {
    const path = `${SMS}/${route}`;
    const res = await this.#port.http().request({ method: "GET", ...(fields && { method: "POST" as const, ...formOf(fields) }), path, referer: PAGE });
    if (res.status === 404) throw new SectionUnavailableError("SMS", null);
    if (res.status >= 400) throw new CpeApiError(`http${res.status}`, `sms/${route} refused`);
    const result = fieldOf(jsonAnswer(res, `sms/${route}`), "result");
    if (intOf(fieldOf(result, "code")) === NOT_SUPPORTED) throw new SectionUnavailableError("SMS", null);
    return result;
  }

  /** A listing: everything stored, or the messages the router counts as new. */
  async #listing(only?: "new"): Promise<SmsSegment[]> {
    const result = await this.#ask("list", [["channel", await this.#channel()], ...(only ? [["type", only] as const] : [])]);
    // The page goes by `ready` alone (`on` is the SIM card's IMS choice, 0 unless it was set). Not ready comes
    // with an empty list, which must not read as every message deleted
    if (intOf(fieldOf(result, "ready")) === 0) throw new CpeApiError("not-ready", "The router's SMS service is not ready");
    return parseNradioSms(result);
  }

  async #assembled(): Promise<AssembledSms[]> {
    const stored = await this.#listing();
    // The router's own unread count goes by its list of new messages
    const fresh = stored.length === 0 ? null : await this.#fresh();
    return assembleSegments(fresh === null ? stored : stored.map((segment) => ({ ...segment, unread: fresh.has(segment.index) })));
  }

  /** The handles of the messages the router counts as new (`null`: it did not say). */
  async #fresh(): Promise<Set<number> | null> {
    try {
      return await this.#new();
    } catch (err) {
      if (this.#port.http().cut.aborted) throw err;
      return null;
    }
  }

  async list(): Promise<SmsWireMessage[]> {
    return (await this.#assembled()).map((entry) => entry.message);
  }

  async counters(listed?: ReadonlyArray<SmsWireMessage>): Promise<SmsCounters> {
    const iface = await this.#channel();
    return parseNradioUnread(await this.#ask("unread", null), iface) ?? countListed(listed ?? (await this.list()), 0, { unread: true });
  }

  /**
   * `sms/send` with the text as it is: the router encodes it itself, 7-bit or UCS-2, and splits a long
   * one. It goes out while the router works on the answer, so once the request has left, an answer that
   * is lost or cannot be read leaves the message unconfirmed. The list says whether each part went out.
   */
  async send(phone: string, content: string, check: WriteCheck, options: DriverSmsSendOptions): Promise<DriverSmsSendOutcome> {
    const channel = await this.#channel();
    // A service that is not ready is told before anything goes out
    await this.#listing("new");
    const unconfirmed: DriverSmsSendOutcome = { state: "unconfirmed", code: null };
    const began = Date.now();
    noteSent(check, "nradio", `${SMS}/send`);
    let res: LanResponse;
    try {
      res = await this.#port.http().request({ method: "POST", path: `${SMS}/send`, ...formOf([["msg", content], ["phone_num", phone], ["channel", channel]]), referer: PAGE, timeoutMs: options.statusTimeoutMs });
    } catch (err) {
      if (err instanceof CpeTransportError && err.causeCode !== null && NEVER_REACHED.has(err.causeCode)) throw err;
      options.onAccepted();
      if (this.#port.http().cut.aborted) throw err;
      return unconfirmed;
    }
    if (res.status >= 400 && res.status < 500) throw new CpeApiError(`http${res.status}`, "sms/send refused");
    let answer: NradioSendAnswer = { state: "unknown", code: null, parts: [] };
    try {
      answer = parseNradioSend(fieldOf(jsonAnswer(res, "sms/send"), "result"));
    } catch {
      // A page or a cut-off answer: the message may be on its way
    }
    if (answer.state === "failed") return { state: "failed", code: answer.code };
    options.onAccepted();
    if (answer.state === "unknown" || answer.parts.length === 0) return unconfirmed;
    for (let waited = Date.now() - began; ; waited += SEND_POLL_MS) {
      const sent = await this.#sentParts();
      if (sent && answer.parts.every((part) => sent.has(part))) return { state: "sent", code: null };
      if (waited + SEND_POLL_MS > options.statusTimeoutMs) return unconfirmed;
      await options.sleep(SEND_POLL_MS);
    }
  }

  /** The handles of the messages the router says it sent (`null`: the list could not be read). */
  async #sentParts(): Promise<Set<number> | null> {
    try {
      return new Set((await this.#listing()).filter((segment) => segment.outgoing && !segment.unread).map((segment) => segment.index));
    } catch (err) {
      if (this.#port.http().cut.aborted) throw err;
      return null;
    }
  }

  /** `sms/del` with every stored part of the messages by name. It is never sent without them: `ids` left out could stand for all. */
  async delete(indices: ReadonlyArray<number>, check: WriteCheck): Promise<void> {
    const wanted = storedIndices(indices);
    const before = (await this.#assembled()).filter((entry) => wanted.includes(entry.message.index));
    // Already gone from the router: nothing to send
    if (before.length === 0) return settleCheck(check, true);
    await this.#remove(check, before.flatMap((entry) => entry.parts), []);
    const after = await this.list().catch(() => null);
    // A handle set free may already belong to another message
    const left = after?.filter((m) => before.some(({ message }) => message.index === m.index && message.date === m.date && message.phone === m.phone)) ?? null;
    settleSmsListing(check, left, before.map((entry) => entry.message.index), "gone");
  }

  /**
   * `sms/del` with `type=new`, as the router's page does when a conversation is opened: the messages
   * leave the list of new ones and stay stored. Only messages on that list are named.
   */
  async markRead(indices: ReadonlyArray<number>, check: WriteCheck): Promise<void> {
    const wanted = storedIndices(indices);
    const fresh = await this.#new();
    const messages = (await this.#assembled()).filter((entry) => wanted.includes(entry.message.index));
    const handles = messages.flatMap((entry) => entry.parts).filter((part) => fresh.has(part));
    if (handles.length === 0) return settleCheck(check, true);
    await this.#remove(check, handles, [["type", "new"]]);
    const stored = await this.#listing().catch(() => null);
    const unread = stored && (await this.#new().catch(() => null));
    if (!stored || !unread) return settleCheck(check, null);
    // Off the list is read; a message no longer stored was deleted, which is not what was asked
    const wrong = handles.filter((part) => unread.has(part) || !stored.some((segment) => segment.index === part));
    settleCheck(check, wrong.length === 0 ? true : wrong.length === handles.length ? false : null, "no_change", "unclear_change");
  }

  /** The handles on the router's list of new messages. */
  async #new(): Promise<Set<number>> {
    return new Set((await this.#listing("new")).map((segment) => segment.index));
  }

  async #remove(check: WriteCheck, handles: ReadonlyArray<number>, type: ReadonlyArray<readonly [string, string]>): Promise<void> {
    const channel = await this.#channel();
    noteSent(check, "nradio", `${SMS}/del`);
    const code = intOf(fieldOf(await this.#ask("del", [["channel", channel], ["ids", handles.map((handle) => handle - 1).join(",")], ...type]), "code"));
    // The page takes 2 for done as well
    if (code !== null && code !== 0 && code !== 2) throw new CpeApiError(String(code), "sms/del refused");
  }
}
