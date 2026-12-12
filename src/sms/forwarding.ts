import { CpeControlValidationError } from "../control-error.ts";
import { type Fields, oneOf, requiredString } from "../input/fields.ts";
import { cleanPhoneFormatting, resolveRecipientPhone } from "./phone.ts";
import { MAX_SMS_RECIPIENTS } from "./submission.ts";
import { MAX_SMS_SEGMENTS, detectSmsTextMode } from "./text-mode.ts";

/** Only the console may change these settings. Every saved number already has its country code. */
export interface SmsForwarding {
  enabled: boolean;
  recipients: Array<{ phone: string; paused: boolean }>;
  /** Unix time in milliseconds. Expiry needs no timer or write, even across a restart. */
  pausedUntil: number | null;
  /** A change only applies to the list the owner saw and confirmed. */
  revision: number;
}

export type ForwardingChange = { revision: number } & (
  | { action: "add" | "remove" | "pause" | "resume"; phone: string }
  | { action: "pauseAll"; minutes: number }
  | { action: "enable" | "disable" }
);

export interface ForwardingStatus extends SmsForwarding {
  last: { at: number; outcome: "sent" | "unconfirmed" | "failed" } | null;
}

export interface ForwardingContext {
  now: number;
  countryCode: string;
  ownNumber: string;
}

export function defaultForwarding(): SmsForwarding {
  return { enabled: false, recipients: [], pausedUntil: null, revision: 0 };
}

const INTERNATIONAL = /^\+[1-9]\d{6,14}$/;
const validRevision = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n < Number.MAX_SAFE_INTEGER;

/** A missing or malformed setting is never permission to send. Do not repair a partial list by dropping rows. */
export function storedForwarding(value: unknown): SmsForwarding {
  if (!value || typeof value !== "object") return defaultForwarding();
  const { enabled, recipients, pausedUntil, revision } = value as Partial<SmsForwarding>;
  if (typeof enabled !== "boolean" || !validRevision(revision) ||
      !(pausedUntil === null || (enabled && typeof pausedUntil === "number" && Number.isSafeInteger(pausedUntil) && pausedUntil > 0)) ||
      !Array.isArray(recipients) || recipients.length > MAX_SMS_RECIPIENTS || (enabled && !recipients.length)) return defaultForwarding();
  const seen = new Set<string>();
  for (const row of recipients) {
    if (!row || typeof row.phone !== "string" || !INTERNATIONAL.test(row.phone) || seen.has(row.phone) || typeof row.paused !== "boolean") return defaultForwarding();
    seen.add(row.phone);
  }
  return { enabled, recipients: recipients.map(({ phone, paused }) => ({ phone, paused })), pausedUntil, revision };
}

export function readForwardingChange(fields: Fields): ForwardingChange {
  const revision = fields["revision"];
  if (!validRevision(revision)) throw new CpeControlValidationError("Provide the current forwarding revision");
  const action = oneOf(fields, "action", ["enable", "disable", "pauseAll", "add", "remove", "pause", "resume"] as const);
  if (action === "enable" || action === "disable") return { action, revision };
  if (action === "pauseAll") {
    const minutes = fields["minutes"];
    if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new CpeControlValidationError("Pause forwarding for 1 to 1440 minutes");
    return { action, minutes, revision };
  }
  return { action, phone: requiredString(fields, "phone", 64), revision };
}

/** A local number is resolved once, when added. A new SIM or a new default must never redirect a copy. */
export function forwardingNumber(raw: string, countryCode: string): string | null {
  if (raw.length > 64 || !/^[+0-9 ().-]+$/.test(raw)) return null;
  const resolved = resolveRecipientPhone(raw, countryCode);
  return resolved.ok && INTERNATIONAL.test(resolved.phone) ? resolved.phone : null;
}

function matches(phone: string, raw: string, countryCode: string): boolean {
  return !!raw && (cleanPhoneFormatting(raw) === phone.slice(1) || forwardingNumber(raw, countryCode) === phone);
}

export function newForwardingNumber(raw: string, countryCode: string, ownNumber: string): string | null {
  const phone = forwardingNumber(raw, countryCode);
  return phone && !matches(phone, ownNumber, countryCode) ? phone : null;
}

export function changeForwarding(current: SmsForwarding, change: ForwardingChange, ctx: ForwardingContext): SmsForwarding {
  if (change.revision !== current.revision) throw new CpeControlValidationError("Forwarding has changed. Reopen it and check the numbers");
  const next = { ...current, revision: current.revision + 1, recipients: current.recipients.map((row) => ({ ...row })) };
  switch (change.action) {
    case "enable":
      if (!next.recipients.length) throw new CpeControlValidationError("Add a recipient first");
      next.enabled = true;
      next.pausedUntil = null;
      break;
    case "disable":
      next.enabled = false;
      next.pausedUntil = null;
      break;
    case "pauseAll":
      if (!next.enabled) throw new CpeControlValidationError("Forwarding is off");
      next.pausedUntil = ctx.now + change.minutes * 60_000;
      break;
    case "add": {
      const phone = newForwardingNumber(change.phone, ctx.countryCode, ctx.ownNumber);
      if (!phone) throw new CpeControlValidationError("Use a full phone number other than this SIM's");
      if (next.recipients.some((row) => row.phone === phone)) throw new CpeControlValidationError("Recipient already added");
      if (next.recipients.length >= MAX_SMS_RECIPIENTS) throw new CpeControlValidationError(`Forward to at most ${MAX_SMS_RECIPIENTS} recipients`);
      next.recipients.push({ phone, paused: false });
      break;
    }
    default: {
      const row = next.recipients.find((entry) => entry.phone === change.phone);
      if (!row) throw new CpeControlValidationError("Unknown forwarding recipient");
      if (change.action === "remove") {
        next.recipients.splice(next.recipients.indexOf(row), 1);
        if (!next.recipients.length) return { ...defaultForwarding(), revision: next.revision };
      } else row.paused = change.action === "pause";
    }
  }
  return next;
}

/** Never send back to the original sender or to the SIM, including when its number became known later. */
export function forwardingTargets(state: SmsForwarding, sender: string, ctx: ForwardingContext): string[] {
  if (!state.enabled || (state.pausedUntil !== null && state.pausedUntil > ctx.now)) return [];
  return state.recipients
    .filter(({ phone, paused }) => !paused && !matches(phone, sender, ctx.countryCode) && !matches(phone, ctx.ownNumber, ctx.countryCode))
    .map(({ phone }) => phone);
}

const MARKER = "[FengSui] ";

/** Every part carries this prefix, so two routers forwarding to each other cannot form a loop. */
export function isForwardedText(content: string): boolean {
  return content.trimStart().startsWith(MARKER);
}

/**
 * Each submission can hold four segments. Keep the sender on every part, reserve room for its number
 * and count whole characters, including the two units of a GSM escape or a surrogate pair. Run the
 * split again only if the total needs another digit. There is no ellipsis or lost stretch of whitespace.
 */
export function forwardingParts(sender: string, content: string): string[] {
  if (!content.trim() || isForwardedText(content)) return [];
  const label = MARKER + (Array.from(sender.replace(/\s+/g, " ").trim()).slice(0, 64).join("") || "?");
  const single = `${label}\n${content}`;
  const mode = detectSmsTextMode(single);
  if (mode.segments <= MAX_SMS_SEGMENTS) return [single];
  const gsm = mode.encoding === "7BIT";
  const units = (s: string) => gsm ? detectSmsTextMode(s).charUnits : s.length;
  const capacity = MAX_SMS_SEGMENTS * (gsm ? 153 : 67);
  const header = (i: number, count: number) => `${label} (${i}/${count})\n`;
  let total = 2;
  for (;;) {
    const parts: string[] = [];
    let left = capacity - units(header(1, total));
    let start = 0;
    let offset = 0;
    for (const character of content) {
      const size = units(character);
      if (size > left) {
        parts.push(content.slice(start, offset));
        start = offset;
        left = capacity - units(header(parts.length + 1, total));
      }
      left -= size;
      offset += character.length;
    }
    parts.push(content.slice(start));
    if (String(parts.length).length === String(total).length) return parts.map((text, i) => header(i + 1, parts.length) + text);
    total = parts.length;
  }
}
