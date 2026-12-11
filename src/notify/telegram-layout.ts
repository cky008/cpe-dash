/**
 * How a new SMS reads in Telegram. A text with one code to copy starts with that code and who sent it; any other
 * text starts with what it says. Who sent it and when come last. Pure functions of the message: the bot adds the
 * buttons, and the text as stored is never changed (only escaped, and cut where it is too long for Telegram).
 */
import type { SupportedLocale } from "../types.ts";

/** Telegram takes 4096 characters; the bot keeps its cards under this. */
export const MAX_TELEGRAM_HTML = 3900;
/** A sender's name or number is cut to this many characters (graphemes) so it never crowds the text out. */
const MAX_SOURCE_GRAPHEMES = 36;
const MAX_TIME_GRAPHEMES = 24;

const TRUNCATED: Readonly<Record<SupportedLocale, string>> = { "zh-CN": "…（正文太长，已截断）", en: "… [message cut short]" };
const EMPTY: Readonly<Record<SupportedLocale, string>> = { "zh-CN": "（空白短信）", en: "[Empty message]" };

export function escapeTelegramHtml(text: string | number): string {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;

/** The characters a reader sees: an emoji with its modifiers, or a letter with its accents, is one. */
function graphemes(text: string): string[] {
  return segmenter ? Array.from(segmenter.segment(text), (s) => s.segment) : Array.from(text);
}

/**
 * The text escaped for Telegram HTML, at most `max` UTF-16 units: cut between two characters a reader sees (never
 * inside an emoji or an entity), with `marker` where it was cut.
 */
export function fitEscaped(text: string, max: number, marker = "…"): string {
  const whole = escapeTelegramHtml(text);
  if (whole.length <= max) return whole;
  const room = Math.max(0, max - marker.length);
  let out = "";
  for (const g of graphemes(text)) {
    const piece = escapeTelegramHtml(g);
    if (out.length + piece.length > room) break;
    out += piece;
  }
  return out + marker;
}

/** At most `count` characters a reader sees, escaped. */
function shortEscaped(text: string, count: number): string {
  const all = graphemes(text);
  return escapeTelegramHtml(all.length > count ? `${all.slice(0, count - 1).join("")}…` : text);
}

export interface SmsSource {
  /** The name the owner gave the number, if any. */
  readonly contactName: string | null;
  /** The number in full (+353…), or the name a sender writes in its place ("DemoBank"). */
  readonly number: string;
  readonly alphanumeric: boolean;
  /** A brand the text names ("Bank:"): only what the text says, never who sent it. */
  readonly brandClaim: string | null;
}

/**
 * Who sent it, short, as HTML: the contact's name, else the sender's name or number. A brand the text names stays
 * the number's claim and never takes the sender's place: anyone can write "Bank:" in a message.
 */
export function smsSourceLabel(source: SmsSource, locale: SupportedLocale): string {
  if (source.contactName) return shortEscaped(source.contactName, MAX_SOURCE_GRAPHEMES);
  const number = shortEscaped(source.number, MAX_SOURCE_GRAPHEMES);
  if (!source.brandClaim || source.alphanumeric) return number;
  const brand = shortEscaped(source.brandClaim, MAX_SOURCE_GRAPHEMES);
  return locale === "en" ? `${number} · says “${brand}”` : `${number} · 自称「${brand}」`;
}

/** When it came: the time alone today, the month and day before that, as the router wrote it otherwise. */
export function smsTimeLabel(date: string, now: Date): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(date);
  if (!m) return shortEscaped(date, MAX_TIME_GRAPHEMES);
  const pad = (n: number): string => String(n).padStart(2, "0");
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  return `${m[1]}-${m[2]}-${m[3]}` === today ? `${m[4]}:${m[5]}` : `${m[2]}-${m[3]} ${m[4]}:${m[5]}`;
}

/**
 * A new SMS as Telegram HTML. With one code to copy: the code and who sent it on the first line, then the text, then
 * the time. Without one: the text first, then who sent it and when. The whole stays under `MAX_TELEGRAM_HTML`.
 */
export function smsNotificationHtml(input: { content: string; code: string | null; source: string; time: string; locale: SupportedLocale }): string {
  const code = input.code && !/[\r\n]/.test(input.code) && input.code.length <= 64 ? input.code : null;
  const head = code ? `<code>${escapeTelegramHtml(code)}</code> · ${input.source}\n` : "";
  const tail = code ? `<i>${escapeTelegramHtml(input.time)}</i>` : `<i>${input.source} · ${escapeTelegramHtml(input.time)}</i>`;
  const room = MAX_TELEGRAM_HTML - head.length - tail.length - 1;
  const body = input.content.trim() === "" ? EMPTY[input.locale] : fitEscaped(input.content, room, TRUNCATED[input.locale]);
  return `${head}${body}\n${tail}`;
}
