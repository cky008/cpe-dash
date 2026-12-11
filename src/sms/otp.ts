/**
 * One-time codes in SMS text: the one code to copy, and the parts of the text to hide. Shared by the daemon's SMS
 * mirror and caller views, the Telegram bot and the console's privacy mode. Zero runtime dependencies (no Node
 * built-in), so the web bundle can import it.
 *
 * The analysis is a pure function of the text. It finds every token that could be a code, drops the ones that are
 * something else (a link, an e-mail address, a date or a time, a phone number, an amount, a quantity, an order or a
 * room number, a promo or a postal code), ties each one left to the sign-in wording next to it, and decides: one
 * value → copy it; two values it cannot tell apart → copy none. Hiding is decided apart from copying: a token tied to
 * sign-in wording is hidden even when FengSui would not copy it (nine digits, an old code, one of two codes).
 */

/** Only this many UTF-16 code units are read; a longer text cannot be shown to be free of codes (ReDoS guard too). */
const SCAN_LIMIT = 2048;
/** More tokens tied to sign-in wording than this and the text is not analysed further. */
const CANDIDATE_LIMIT = 64;

export type VerificationCodeStatus = "selected" | "ambiguous" | "none" | "incomplete";

export interface VerificationCodeAnalysis {
  readonly status: VerificationCodeStatus;
  /** The one code to copy, as it is typed: digits without what stands between their groups, letters as written. */
  readonly code: string | null;
  /** The ranges to hide: sorted, merged UTF-16 `[start, end)`. The whole text when the analysis is incomplete. */
  readonly spans: ReadonlyArray<readonly [number, number]>;
}

type Span = readonly [number, number];
const NONE: VerificationCodeAnalysis = { status: "none", code: null, spans: [] };

const isDigit = (c: number): boolean => (c >= 48 && c <= 57) || (c >= 0xff10 && c <= 0xff19);
const isLatin = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isHyphen = (c: number): boolean => c === 45 || (c >= 0x2010 && c <= 0x2015) || c === 0x2212 || c === 0xff0d;
const isSpace = (c: number): boolean => c === 32 || c === 0xa0 || c === 0x2009 || c === 0x202f || c === 0x3000;
/** Full-width digits read as the ASCII ones. */
const ascii = (text: string): string => text.replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0));

const LABEL = "[a-z0-9-]{1,63}";
const DOMAIN = `${LABEL}(?:\\.${LABEL}){1,8}`;
const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]{0,6}\\.?";

/** Text whose digits are never a code: links, e-mail addresses, dates, clock times, decimals and amounts. */
const EXCLUDED: ReadonlyArray<RegExp> = [
  /(?:https?:\/\/|www\.)[^\s<>"'，。]{1,2048}/gi,
  new RegExp(`(?<![a-z0-9-])${DOMAIN}/[^\\s<>"'，。]{0,2048}`, "gi"),
  new RegExp(`[a-z0-9._%+-]{1,64}@${DOMAIN}`, "gi"),
  /(?<![0-9])[0-9]{4}\s?[-/.年]\s?[01]?[0-9]\s?[-/.月]\s?[0-3]?[0-9](?![0-9])日?/g,
  /(?<![0-9])[0-3]?[0-9][-/.][0-3]?[0-9][-/.][0-9]{4}(?![0-9])/g,
  new RegExp(`(?<![0-9])[0-3]?[0-9](?:st|nd|rd|th)?\\s${MONTH},?\\s[0-9]{4}(?![0-9])`, "gi"),
  new RegExp(`\\b${MONTH}\\s[0-3]?[0-9](?:st|nd|rd|th)?,?\\s[0-9]{4}(?![0-9])`, "gi"),
  /[0-9]{4}\s?年|[0-9]{1,2}\s?月\s?[0-9]{1,2}\s?[日号]/g,
  /(?<![0-9])[0-2]?[0-9][:：][0-5][0-9](?:[:：][0-5][0-9])?(?![0-9])/g,
  /(?<![0-9])[0-9]{1,15}(?:\.[0-9]{1,15}|(?:,[0-9]{3}(?![0-9])){1,5}(?:\.[0-9]{1,15})?)(?![0-9])/g,
  /[$€£¥￥]\s?[0-9]{1,15}/g,
];

/** A number followed by one of these is a quantity, a duration or an amount. */
const UNIT_AFTER =
  /^\s?(?:%|‰|元|块|秒|分钟|小时|天|周|个|次|条|岁|年|月|日|号|(?:[kmgt]i?b|[kmg]bps|eur|usd|gbp|cny|rmb|hkd|euros?|dollars?|pounds?|yuan|minutes?|mins?|seconds?|secs?|hours?|hrs?|days?|weeks?|months?|years?|times|points?|pts|kg|km)(?![a-z]))/i;
const CURRENCY_BEFORE = /(?:[$€£¥￥]|\b(?:eur|usd|gbp|cny|rmb|hkd))\s?$/i;

const CODE_WORD =
  "verification|security|auth(?:entication)?|log[-\\s]?in|sign[-\\s]?in|one[-\\s]?time(?:\\s(?:log[-\\s]?in|sign[-\\s]?in|verification|security))?|otp|2fa|two[-\\s]factor";
const OTHER_CODE_WORD =
  "promo(?:tion(?:al)?)?|discount|coupon|voucher|referral|gift(?:\\s?card)?|invit(?:e|ation)|postal|post|zip|eir|error|product|tracking|booking|area|country|order|reference|ref|qr|bar|offer|reward|redeem|redemption|pick[-\\s]?up|parcel|door|gate|wi[-\\s]?fi";
/**
 * Wording a token can be tied to: `s` signs someone in, `w` names a code without saying what for, `n` makes the
 * number something else (an offer, an order, a phone number, a card's last digits).
 */
const KEYWORD_RE = new RegExp(
  [
    `\\b(?<s>(?:${CODE_WORD})[\\s-]?(?:pass)?code|verification|verify|passcode|otp|2fa|one[-\\s]?time\\s(?:password|pin|passcode))\\b`,
    `\\b(?<n>(?:${OTHER_CODE_WORD})[\\s-]?code|order(?:\\s(?:number|no|#))?|invoice|ref|reference|room|flight|ticket|account|acct|ending(?:\\sin)?|tel|phone|call|dial|mobile|fax|ext)\\b`,
    "\\b(?<w>code|pin)\\b",
    "(?<zs>验证码|校验码|动态码|动态密码|随机码|认证码|登录码|安全码|一次性密码|短信码|确认码)",
    "(?<zn>优惠码|折扣码|兑换码|邀请码|推荐码|邮政编码|邮编|取件码|提货码|取货码|券码|错误码|订单编?号|运单号|快递单?号|单号|尾号|房间号?|房号|座位号?|卡号|账号|工号|车牌号?|拨打|致电|电话|热线|客服|手机号?)",
    "(?<zw>提取码)",
  ].join("|"),
  "gi"
);
const OLD_BEFORE = /(?:旧的?|原|上一个|之前的?|上次的?|\b(?:old|previous|prior|earlier))\s?$/i;
const NEW_BEFORE = /(?:新的?|最新的?|当前的?|\b(?:new|latest|current))\s?$/i;
const EXPIRED_RE = /已失效|已过期|已作废|已经失效|作废|\bexpired\b|no longer valid|\binvalidated\b/gi;

/** What may stand between the wording and its code: punctuation, "is", "为", "是" (bounded: the text is a stranger's). */
const LINK_GAP = /^[\s:：=＝#【[(（「『"“'‘<《→>,，、-]*(?:(?:is|are|was|为|是)[\s:：=＝#【[(（「『"“'‘<《→>,，、-]*){0,2}$/i;
const LINK_WORD = /\b(?:is|are|was)\b|[为是:：]/i;
const BEFORE_GAP = /^[\s)）\]】」』"”'’]*(?:(?:is|was)\s+(?:your|the|this|a)\b|[为是](?:您的|你的|本次|此次)?)/i;
const BRACKET_GAP = /^\s?[(（【[]\s?$/;
/** `@example.com #123456` (and `%` the page that asks): the last line that ties a code to a site. */
const BOUND_LINE_RE = new RegExp(`^@${DOMAIN} #([a-z0-9-]{4,12})(?: %${DOMAIN})?$`, "i");

interface Keyword {
  readonly start: number;
  readonly end: number;
  readonly kind: "s" | "w" | "n";
  readonly old: boolean;
  readonly fresh: boolean;
}

interface Candidate {
  readonly start: number;
  readonly end: number;
  /** What would be copied, or null when the token is hidden but not copied. */
  readonly value: string | null;
  readonly direct: boolean;
  readonly old: boolean;
  readonly fresh: boolean;
}

interface Token {
  readonly start: number;
  readonly end: number;
  /** Start and end of each run of letters and digits, in pairs. */
  readonly runs: number[];
  readonly hyphens: number;
}

/** Runs of letters and digits joined by one dash (or, between short digit groups, one space): one token as written. */
function tokens(text: string, blocked: Uint8Array): Token[] {
  const out: Token[] = [];
  const alnum = (at: number): boolean => isDigit(text.charCodeAt(at)) || isLatin(text.charCodeAt(at));
  let i = 0;
  while (i < text.length) {
    if (!alnum(i) || blocked[i]) {
      i++;
      continue;
    }
    const start = i;
    const runs: number[] = [];
    let hyphens = 0;
    for (;;) {
      const runStart = i;
      while (i < text.length && alnum(i)) i++;
      runs.push(runStart, i);
      const sep = text.charCodeAt(i);
      if (blocked[i + 1] || !alnum(i + 1)) break;
      if (isHyphen(sep)) {
        hyphens++;
        i++;
        continue;
      }
      let k = i + 1;
      while (k < text.length && isDigit(text.charCodeAt(k))) k++;
      const shortDigits = /^[0-9０-９]{1,4}$/.test(text.slice(runStart, i));
      if (isSpace(sep) && shortDigits && k - i - 1 >= 1 && k - i - 1 <= 4 && !isLatin(text.charCodeAt(k))) {
        i++;
        continue;
      }
      break;
    }
    let free = true;
    for (let k = start; k < i && free; k++) free = blocked[k] === 0;
    if (free) out.push({ start, end: i, runs, hyphens });
  }
  return out;
}

interface Reading {
  readonly kind: "digits" | "letters";
  /** Where the code starts: after a letter prefix ("G-123456"). */
  readonly start: number;
  /** What would be copied, or null when the token has no form FengSui copies. */
  readonly value: string | null;
  readonly lower: boolean;
}

const DIGIT_RUN = /^[0-9０-９]+$/;

/** The written token as a code: digits, a letter prefix and digits ("G-123456"), or letters and digits. */
function readToken(text: string, token: Token): Reading | null {
  const runs = token.runs;
  const groups: string[] = [];
  for (let n = 0; n < runs.length; n += 2) groups.push(text.slice(runs[n] ?? 0, runs[n + 1] ?? 0));
  const prefixed = groups.length > 1 && /^[A-Z]{1,3}$/.test(groups[0] ?? "") && isHyphen(text.charCodeAt(runs[1] ?? 0)) && groups.slice(1).every((g) => DIGIT_RUN.test(g));
  const parts = prefixed ? groups.slice(1) : groups;
  if (parts.every((g) => DIGIT_RUN.test(g))) {
    const digits = ascii(parts.join(""));
    if (digits.length < 4) return null;
    const sizes = parts.map((g) => g.length).join("+");
    const copy = (parts.length === 1 && digits.length <= 8) || sizes === "3+3" || (sizes === "4+4" && token.hyphens > (prefixed ? 1 : 0));
    return { kind: "digits", start: prefixed ? (runs[2] ?? token.start) : token.start, value: copy ? digits : null, lower: false };
  }
  const bare = groups.join("");
  if (bare.length < 4 || (!/[0-9]/.test(bare) && (/[a-z]/.test(bare) || /[AEIOU]/.test(bare) || bare.length < 5))) return null;
  const shape = (groups.length === 1 && bare.length >= 5 && bare.length <= 10) || (groups.length === 2 && groups.every((g) => g.length >= 3 && g.length <= 4));
  return { kind: "letters", start: token.start, value: shape ? text.slice(token.start, token.end) : null, lower: /[a-z]/.test(bare) };
}

/** A phone number, an amount or a quantity written in digits. */
function notACode(text: string, token: Token, read: Reading): boolean {
  const written = ascii(text.slice(read.start, token.end));
  const digits = written.replace(/[^0-9]/g, "");
  const head = text.slice(Math.max(0, token.start - 6), token.start);
  return (
    /\+\s?$/.test(head) ||
    (digits.startsWith("00") && digits.length >= 9) ||
    /^1[3-9][0-9]{9}$/.test(digits) ||
    /^[0-9]{3}[^0-9][0-9]{3}[^0-9][0-9]{4}$/.test(written) ||
    CURRENCY_BEFORE.test(head) ||
    UNIT_AFTER.test(text.slice(token.end, token.end + 12))
  );
}

function keywords(text: string): Keyword[] {
  const out: Keyword[] = [];
  for (const m of text.matchAll(KEYWORD_RE)) {
    const g = m.groups ?? {};
    const kind = g["s"] || g["zs"] ? "s" : g["n"] || g["zn"] ? "n" : "w";
    const before = text.slice(Math.max(0, m.index - 12), m.index);
    out.push({ start: m.index, end: m.index + m[0].length, kind, old: OLD_BEFORE.test(before), fresh: NEW_BEFORE.test(before) });
  }
  return out;
}

/** Clause numbers: a new clause after a line break, a full stop, a comma or a semicolon. */
function clauses(text: string): Uint16Array {
  const out = new Uint16Array(text.length);
  let id = 0;
  for (let i = 0; i < text.length; i++) {
    out[i] = id;
    const c = text[i] ?? "";
    if ("\n\r。！？；;!?，,".includes(c) || (c === "." && (i + 1 === text.length || /\s/.test(text[i + 1] ?? "")))) id++;
  }
  return out;
}

function mergeSpans(spans: Span[]): Span[] {
  const sorted = [...spans].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: Array<[number, number]> = [];
  for (const [start, end] of sorted) {
    const last = out[out.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else out.push([start, end]);
  }
  return out;
}

/** Every place `value` is written: digits in either width, with or without what stands between their groups. */
function occurrences(text: string, value: string): Span[] {
  const bare = ascii(value).replace(/[-‐-―−－\s]/g, "");
  if (bare.length < 3) return [];
  const digits = /^[0-9]+$/.test(bare);
  const chars = [...bare].map((c) => (digits ? `[${c}${String.fromCharCode(c.charCodeAt(0) + 0xfee0)}]` : c.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&")));
  const edge = digits ? "0-9０-９" : "0-9０-９A-Za-z";
  const re = new RegExp(`(?<![${edge}])${chars.join("[-\\u2010-\\u2015\\u2212\\uff0d \\u00a0\\u2009\\u202f\\u3000]?")}(?![${edge}])`, digits ? "g" : "gi");
  return [...text.matchAll(re)].map((m): Span => [m.index, m.index + m[0].length]);
}

/** The bound last line's code, when the text ends with one. */
function boundLine(text: string): Candidate | null {
  const trimmed = text.trimEnd();
  const lineStart = trimmed.lastIndexOf("\n") + 1;
  const line = trimmed.slice(lineStart);
  const lead = line.length - line.trimStart().length;
  const match = BOUND_LINE_RE.exec(line.trim());
  if (!match?.[1]) return null;
  const start = lineStart + lead + match[0].indexOf(" #") + 2;
  const written = match[1];
  const value = /^[0-9-]+$/.test(written) ? written.replace(/-/g, "") : written;
  return { start, end: start + written.length, value, direct: true, old: false, fresh: false };
}

function analyse(text: string): VerificationCodeAnalysis {
  if (!text) return NONE;
  if (text.length > SCAN_LIMIT) return { status: "incomplete", code: null, spans: [[0, text.length]] };

  const blocked = new Uint8Array(text.length);
  for (const re of EXCLUDED) for (const m of text.matchAll(re)) blocked.fill(1, m.index, m.index + m[0].length);
  const bound = boundLine(text);
  if (bound) blocked.fill(1, bound.start, bound.end);

  const words = keywords(text);
  const clause = clauses(text);
  const expiredClause = new Set([...text.matchAll(EXPIRED_RE)].map((m) => clause[m.index]));

  const found: Candidate[] = bound ? [bound] : [];
  for (const token of tokens(text, blocked)) {
    const read = readToken(text, token);
    if (!read || (read.kind === "digits" && notACode(text, token, read))) continue;
    let previous: Keyword | undefined;
    let next: Keyword | undefined;
    for (const k of words) {
      if (k.end <= token.start) previous = k;
      else if (k.start >= token.end) {
        next = k;
        break;
      }
    }
    // Wording right before the token ("code: 123456"), or right after it ("123456 is your … code")
    const gapAfter = previous ? text.slice(previous.end, token.start) : "";
    const after = previous && gapAfter.length <= 24 && LINK_GAP.test(gapAfter) ? previous : undefined;
    const gapBefore = next ? text.slice(token.end, next.start) : "";
    const link = BEFORE_GAP.exec(gapBefore);
    const words4 = link ? gapBefore.slice(link[0].length).trim().split(/\s+/).filter(Boolean) : [];
    const before =
      next && gapBefore.length <= 48 && ((link && words4.length <= 4 && words4.every((w) => !/[0-9.,;:!?。，；：！？]/.test(w))) || BRACKET_GAP.test(gapBefore)) ? next : undefined;
    const tie = after ?? before;
    if (tie?.kind === "n") continue;
    // Nothing right next to it: the nearest wording in its clause that is not about something else
    const id = clause[token.start];
    let anchor = tie;
    for (const k of tie ? [] : words) {
      if (k.kind !== "n" && clause[k.start] === id && (!anchor || Math.abs(k.start - token.start) < Math.abs(anchor.start - token.start))) anchor = k;
    }
    if (!anchor) continue;
    const direct = tie !== undefined;
    const old = anchor.old || expiredClause.has(id);
    if (read.kind === "letters") {
      // A word after "code" is a code only when the text says "is" or ":"; lower case needs sign-in wording
      if (!direct || (anchor.kind !== "s" && tie === after && !LINK_WORD.test(gapAfter))) continue;
      if (read.lower && anchor.kind !== "s") {
        found.push({ start: read.start, end: token.end, value: null, direct, old, fresh: false });
        continue;
      }
    }
    found.push({ start: read.start, end: token.end, value: read.value, direct, old, fresh: anchor.fresh });
  }

  if (found.length > CANDIDATE_LIMIT) return { status: "incomplete", code: null, spans: [[0, text.length]] };

  let pool = found.filter((c) => c.value !== null && !c.old);
  if (pool.some((c) => c.fresh)) pool = pool.filter((c) => c.fresh);
  if (pool.some((c) => c.direct)) pool = pool.filter((c) => c.direct);
  const values = [...new Set(pool.map((c) => c.value as string))];
  const spans: Span[] = found.map((c): Span => [c.start, c.end]);
  for (const value of new Set(found.map((c) => c.value))) if (value) spans.push(...occurrences(text, value));
  const merged = mergeSpans(spans);
  if (values.length === 1) return { status: "selected", code: values[0] ?? null, spans: merged };
  return { status: values.length > 1 ? "ambiguous" : "none", code: null, spans: merged };
}

/** Results by text: a mirror's messages are analysed on every listing, and the analysis is pure. */
const cache = new Map<string, VerificationCodeAnalysis>();

/**
 * Where a text has one-time codes, and which one to copy. Reads at most the first 2048 UTF-16 code units: a longer
 * text, or one with more than 64 tokens tied to sign-in wording, comes back `incomplete`, with nothing to copy and
 * the whole text to hide.
 */
export function analyzeVerificationCodes(content: string): VerificationCodeAnalysis {
  const hit = cache.get(content);
  if (hit) return hit;
  const result = analyse(content);
  if (cache.size >= 512) cache.delete(cache.keys().next().value ?? "");
  cache.set(content, result);
  return result;
}

/** The one code to copy from a text, or null when it has none or two FengSui cannot tell apart. */
export function extractVerificationCode(content: string): string | null {
  return analyzeVerificationCodes(content).code;
}

/** Whether a text has anything to hide: a code, a token tied to sign-in wording, or text too long to check. */
export function containsVerificationCode(content: string): boolean {
  return analyzeVerificationCodes(content).spans.length > 0;
}

/**
 * The text with every code in it replaced: what the analysis marks, and wherever `code` (a code read before) is
 * written. A text the analysis cannot finish is replaced whole, in one call.
 */
export function replaceVerificationCodes(text: string, code: string | null, replacement: (written: string) => string): string {
  const analysis = analyzeVerificationCodes(text);
  if (analysis.status === "incomplete") return replacement(text);
  const spans = code ? mergeSpans([...analysis.spans, ...occurrences(text, code)]) : analysis.spans;
  let out = "";
  let at = 0;
  for (const [start, end] of spans) {
    out += text.slice(at, start) + replacement(text.slice(start, end));
    at = end;
  }
  return out + text.slice(at);
}

/** How long a one-time code stays readable by a token or an agent after FengSui first saw its message. */
export const AGENT_CODE_WINDOW_MS = 10 * 60_000;

/** What a token or an agent reads in place of a code it may no longer see. */
export const HIDDEN_CODE = "[code hidden]";

/**
 * A copy of the message with its codes taken out of the text and the `verificationCode` field, marked
 * `codeHidden`. A message with nothing to hide comes back as it is.
 */
export function hideVerificationCode<T extends { content: string; verificationCode: string | null }>(message: T): T & { codeHidden?: true } {
  const content = replaceVerificationCodes(message.content, message.verificationCode, () => HIDDEN_CODE);
  if (content === message.content && !message.verificationCode) return message;
  return { ...message, content, verificationCode: null, codeHidden: true };
}
