/**
 * One-time-code extraction, shared by the daemon's SMS mirror and the browser demo. Zero runtime
 * dependencies (no Node built-in), so the web bundle can import it.
 */

/** OTP extraction only scans the head of a message so hostile sender text cannot burn CPU (ReDoS guard). */
const OTP_SCAN_LIMIT = 2048;

const OTP_CONTEXT_RE =
  /(验证码|校验码|动态码|确认码|随机码|认证码|登录码|提取码|verification|verify|passcode|security\s*code|auth(?:entication)?\s*code|one[-\s]*time|\botp\b|\bpin\b|\bcode\b)/i;

/** What a sender puts between the halves of a code: a dash or a space, in the forms they are sent. */
const DASH = "[-\\u2010-\\u2015\\u2212]";
const SEPARATOR = "[-\\u2010-\\u2015\\u2212 \\u00a0\\u2009\\u202f]";

/** A numeric code as written: two halves ("123-456", "123 456", "1234-5678") or one run. */
const DIGITS = `[0-9]{3}${SEPARATOR}[0-9]{3}(?![0-9]|${DASH}[0-9]|[ \\u00a0][0-9]{3})|[0-9]{4}${DASH}[0-9]{4}(?![0-9]|${DASH}[0-9])|[0-9]{4,8}(?![0-9]|\\s?年)`;
/** A code with letters, as written ("7Q3DH", "AB12-CD34"); `isLetterCode` says whether it is one. */
const LETTERS = `[A-Z0-9]{5,10}(?![A-Z0-9/@-]|\\.[A-Z0-9])|[A-Z0-9]{3,4}${DASH}[A-Z0-9]{3,4}(?![A-Z0-9/@-]|\\.[A-Z0-9])`;

const ZH_WORD = "验证码|校验码|动态码|确认码|随机码|认证码|登录码";
/** "is", "is:", "：", "为" … between the word and the code (bounded: the text is a stranger's). */
const LINK = "(?:\\s{0,16}(?:为|是|is|[:：])){1,3}";
const GAP = "\\s{0,16}";

const OTP_DIRECT_PATTERNS: ReadonlyArray<RegExp> = [
  new RegExp(`(?:${ZH_WORD}|passcode|otp|code)(?:${LINK})?${GAP}(?:[A-Z]{1,3}-)?(${DIGITS})`, "i"),
  new RegExp(`(?<![0-9]${DASH}?)(${DIGITS})\\s*(?:is your|为您的|是您的|为本次)`, "i"),
];

const OTP_LETTER_PATTERNS: ReadonlyArray<RegExp> = [
  // "use code SAVE20" names no code to sign in with: an English word needs its "is" or ":"
  new RegExp(`(?:(?:${ZH_WORD})(?:${LINK})?|(?<![A-Z])(?:passcode|otp|code)${LINK})${GAP}(${LETTERS})`, "i"),
  new RegExp(`(?<![A-Z0-9-])(${LETTERS})\\s{1,16}is your`, "i"),
];

/** Texts whose lettered "code" is for a shop, a parcel or an address. */
const NOT_A_LOGIN_RE = /(?:promo|discount|coupon|voucher|referral|gift\s*card|%\s*off|(?:postal|zip|error|product|tracking|booking|area|country)\s*code|优惠|折扣|红包|兑换)/i;

/** `@example.com #123456`: the line that ties a code to a site, so nothing has to be guessed. */
const OTP_BOUND_RE = /(?:^|\s)@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){1,8} #([a-z0-9-]{4,12})(?=\s|$)/i;

const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]{0,6}\\.?";
const DATES: ReadonlyArray<RegExp> = [
  /\b20[2-3][0-9][-/.][01]?[0-9][-/.][0-3]?[0-9]\b/g,
  /\b[0-3]?[0-9][-/.][0-3]?[0-9][-/.]20[2-3][0-9]\b/g,
  new RegExp(`\\b[0-3]?[0-9](?:st|nd|rd|th)?\\s${MONTH},?\\s20[2-3][0-9]\\b`, "gi"),
  new RegExp(`\\b${MONTH}\\s[0-3]?[0-9](?:st|nd|rd|th)?,?\\s20[2-3][0-9]\\b`, "gi"),
  /\b20[2-3][0-9]\s?年/g,
];

/** The first number that can be a code where the text only says it has one: no amount, size, decimal or phone number. */
const OTP_LOOSE_RE = new RegExp(
  [
    `(?<![0-9A-Z+.]|${DASH}|[0-9] )(?:[0-9]{3}${DASH}[0-9]{3}|[0-9]{4}${DASH}[0-9]{4})(?![0-9A-Z]|${DASH})`,
    "(?<![0-9+-]|[0-9][.,])[0-9]{4,8}(?![0-9%元]|[.,][0-9]|[GMK](?![A-Z])|\\s?[GMKT]i?(?:B|bps)(?![A-Z]))",
  ].join("|"),
  "i"
);

/** Capitals and digits, both or (as Steam's) consonants alone, so a word after "code is" is not one. */
function isLetterCode(text: string): boolean {
  const code = withoutSeparators(text);
  return /^[A-Z0-9]+$/.test(code) && /[A-Z]/.test(code) && (/[0-9]/.test(code) || (code.length >= 5 && !/[AEIOU]/.test(code)));
}

function withoutSeparators(text: string): string {
  return text.replace(new RegExp(SEPARATOR, "g"), "");
}

/** Digits without what stands between the halves (it is typed and pasted without); a code with letters as written. */
function asTyped(code: string): string {
  const bare = withoutSeparators(code);
  return /^[0-9]+$/.test(bare) ? bare : code;
}

/**
 * Extract a likely one-time code for one-tap copying: 4–8 digits, in one run or as two halves, or 5–10
 * capitals and digits. Requires an OTP context word (or the line that ties a code to a site), skips URLs,
 * dates and clock times, and only scans the first 2 KiB of untrusted sender text.
 */
export function extractVerificationCode(content: string): string | null {
  if (!content) return null;
  const head = content.slice(0, OTP_SCAN_LIMIT);
  const bound = OTP_BOUND_RE.exec(head);
  if (bound?.[1]) return asTyped(bound[1]);
  if (!OTP_CONTEXT_RE.test(head)) return null;

  for (const re of OTP_DIRECT_PATTERNS) {
    const match = head.match(re);
    if (match?.[1]) return asTyped(match[1]);
  }

  let sanitized = head.replace(/https?:\/\/\S+/gi, " ");
  if (!NOT_A_LOGIN_RE.test(sanitized)) {
    for (const re of OTP_LETTER_PATTERNS) {
      const match = sanitized.match(re);
      if (match?.[1] && isLetterCode(match[1])) return match[1];
    }
  }

  for (const date of DATES) sanitized = sanitized.replace(date, " ");
  sanitized = sanitized.replace(/\b[0-2]?[0-9]:[0-5][0-9](?::[0-5][0-9])?\b/g, " ");
  const candidate = sanitized.match(OTP_LOOSE_RE);
  return candidate ? asTyped(candidate[0]) : null;
}

/** The text with the code replaced wherever it stands, in one run or with a dash or a space inside it. */
export function replaceVerificationCode(text: string, code: string, replacement: (written: string) => string): string {
  const characters = [...withoutSeparators(code)].map((c) => c.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&"));
  return characters.length === 0 ? text : text.replace(new RegExp(characters.join(`${SEPARATOR}?`), "gi"), replacement);
}

/** How long a one-time code stays readable by a token or an agent after FengSui first saw its message. */
export const AGENT_CODE_WINDOW_MS = 10 * 60_000;

/** What a token or an agent reads in place of a code it may no longer see. */
export const HIDDEN_CODE = "[code hidden]";

/**
 * A copy of the message with its one-time code taken out of the text and the `verificationCode`
 * field, marked `codeHidden`. A message without a code comes back as it is.
 */
export function hideVerificationCode<T extends { content: string; verificationCode: string | null }>(message: T): T & { codeHidden?: true } {
  const code = message.verificationCode;
  if (!code) return message;
  return { ...message, content: replaceVerificationCode(message.content, code, () => HIDDEN_CODE), verificationCode: null, codeHidden: true };
}
