import type { ContactRecord, CountryDialInfo, SenderInfo } from "../../../../src/api-contract.ts";
import { isForwardedText } from "../../../../src/sms/forwarding.ts";
import { maskCodeInText, maskValue } from "../../core/privacy.ts";
import { type TextSegment, initialsOf, linkifySegments } from "../../core/sms.ts";
import { copyText } from "../clipboard.ts";
import type { AppContext } from "../context.ts";
import { h, icon } from "../dom.ts";

/** Privacy scope shared by every SMS view (the header switch and the list's eye button). */
export const SMS_SCOPE = "sms";

/** A send outcome the user must see next to the conversation (amber "unconfirmed" is never "failed"). */
export interface SendNotice {
  threadKey: string;
  tone: "pending" | "danger";
  title: string;
  body: string;
}

export interface SendReport {
  /** The router has the message (sent, partial, or accepted-but-unconfirmed): clear the composer. */
  submitted: boolean;
  /** Thread of the first resolved recipient, when the daemon resolved one. */
  threadKey: string | null;
  notice: SendNotice | null;
}

/** State the SMS views share (one instance per page). */
export interface SmsShared {
  contacts: ContactRecord[];
  countries: ReadonlyArray<CountryDialInfo>;
  defaultCountryCode: string;
  /** Reload threads and the open conversation (after a send, delete, read, contact edit). */
  reload(): Promise<void>;
  openThread(key: string): Promise<void>;
  /** Show a send notice in its conversation. */
  setNotice(notice: SendNotice | null): void;
  openCompose(prefill?: { phone?: string; content?: string }): void;
  openContacts(prefill?: { phone: string; name: string; note: string }): void;
}

export function isBrandSender(sender: Pick<SenderInfo, "type">): boolean {
  return sender.type === "alphanumeric" || sender.type === "shortcode" || sender.type === "gateway";
}

export function avatar(name: string, opts: { brand: boolean; known: boolean; size: string; accent?: boolean }): HTMLElement {
  return h(
    "div",
    // Decoration: the name it abbreviates is always beside it, so the initials ("ZS") are not read too
    { class: `avatar-ph ${opts.brand ? "is-brand" : ""} ${opts.accent ? "is-accent" : ""} ${opts.size}`, attrs: { "aria-hidden": "true" } },
    opts.known || opts.brand ? initialsOf(name) : icon("user", "text-[1.1em]")
  );
}

/** A phone number as shown under the current privacy state (names and brands are never masked). */
export function shownNumber(ctx: AppContext, number: string): string {
  return ctx.privacy.isMasked(SMS_SCOPE) ? maskValue("phone", number) : number;
}

/** Thread / sender title: contact name, else brand name, else the (maskable) number. */
export function senderTitle(ctx: AppContext, sender: SenderInfo, contact: { name: string } | null, phone: string): string {
  if (contact) return contact.name;
  if (sender.type === "alphanumeric") return sender.displayNumber || phone;
  const number = shownNumber(ctx, sender.e164 ?? sender.displayNumber ?? phone);
  return sender.brandHint ? `${number} (${sender.brandHint})` : number;
}

/** Message text with links as anchors and, in privacy mode, the verification code hidden. */
export function messageBody(ctx: AppContext, content: string, code: string | null): Node[] {
  // A copy includes the original number and can carry a code apart from its sign-in wording.
  if (ctx.privacy.isMasked(SMS_SCOPE) && isForwardedText(content)) return [document.createTextNode(ctx.t("forward.masked"))];
  const text = ctx.privacy.isMasked(SMS_SCOPE) ? maskCodeInText(content, code) : content;
  return linkifySegments(text).map((segment: TextSegment) =>
    segment.href
      ? h("a", { attrs: { href: segment.href, target: "_blank", rel: "noopener noreferrer nofollow" }, class: "break-all" }, segment.text)
      : document.createTextNode(segment.text)
  );
}

export function otpChip(ctx: AppContext, code: string, withHint: boolean): HTMLButtonElement {
  const masked = ctx.privacy.isMasked(SMS_SCOPE);
  const hint = withHint ? h("span", { class: "faint", data: { copyHint: "1" } }, ctx.t("chat.copy_code")) : null;
  const chip = h(
    "button",
    // Hidden on screen, the code still goes to the clipboard whole: the title says so before the click
    { class: "otp-chip", title: ctx.t(masked ? "chat.copy_otp_masked" : "chat.copy_otp"), attrs: { type: "button" }, data: { copyOtp: code } },
    icon("key", "text-[0.95em]"),
    h("span", { class: "code" }, masked ? maskValue("otp", code) : code),
    hint
  );
  return chip;
}

/** Each chip's pending "Copied" reset: a second click restarts it instead of stacking a second one. */
const copiedResets = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

export async function copyOtp(ctx: AppContext, chip: HTMLElement): Promise<void> {
  const code = chip.dataset["copyOtp"] ?? "";
  try {
    // The async clipboard is missing over plain HTTP on the LAN; copyText falls back, inside the open dialog if any
    if (!(await copyText(chip.closest<HTMLElement>("dialog") ?? document.body, code))) throw new Error("copy failed");
    ctx.toast(ctx.t("toast.otp_copied"), "success");
    chip.classList.add("is-copied");
    const hint = chip.querySelector<HTMLElement>("[data-copy-hint]");
    if (hint) hint.textContent = ctx.t("chat.copied");
    clearTimeout(copiedResets.get(chip));
    copiedResets.set(
      chip,
      setTimeout(() => {
        copiedResets.delete(chip);
        chip.classList.remove("is-copied");
        // Back to the chip's own label (otpChip's), never to a "Copied" read during a second click
        if (hint) hint.textContent = ctx.t("chat.copy_code");
      }, 1600)
    );
  } catch {
    ctx.toast(ctx.t("toast.copy_failed"), "warning");
  }
}

/** Localized country name from a sender / recipient (`countryZh`) or a dial-code entry (`nameZh`). */
export function countryName(ctx: AppContext, info: { countryZh: string; countryEn: string } | { nameZh: string; nameEn: string }): string {
  const [zh, en] = "countryZh" in info ? [info.countryZh, info.countryEn] : [info.nameZh, info.nameEn];
  return ctx.tr.locale === "en" ? en || zh : zh || en;
}
