import { MAX_SMS_SEGMENTS, detectSmsTextMode } from "../../../../src/sms/text-mode.ts";
import { isImeConfirm } from "../../core/keys.ts";
import { isLikelyContactNameQuery } from "../../core/sms.ts";
import type { AppContext } from "../context.ts";
import { byId, debounce, h, icon, mount } from "../dom.ts";
import { smsRoomLeft } from "../../core/sms.ts";
import { sendAndReport } from "./send.ts";
import { type SmsShared, avatar, countryName, shownNumber } from "./shared.ts";

/**
 * "New message" sheet (cpe-sms layout): country code, number or contact search with suggestions,
 * server-side recipient preview, and exact GSM-7 / UCS-2 segment counting from the shared codec.
 */
export function openCompose(ctx: AppContext, shared: SmsShared, prefill?: { phone?: string; content?: string }): void {
  const dialog = byId<HTMLDialogElement>("newSmsDialog");
  const country = h("select", { class: "select select-sm rounded-lg w-auto max-w-[9.5rem]", attrs: { "aria-label": ctx.t("new.country") } });
  // No default country yet (none in .env, the SIM not read): ask rather than preselect one
  if (!shared.defaultCountryCode) country.appendChild(h("option", { attrs: { value: "", disabled: "", selected: "" } }, ctx.t("new.country_pick")));
  for (const c of shared.countries) {
    const option = h("option", { attrs: { value: c.code } }, `${c.flag} ${countryName(ctx, c)} ${c.code}`);
    if (c.code === shared.defaultCountryCode) option.selected = true;
    country.appendChild(option);
  }
  if (shared.countries.length === 0) country.appendChild(h("option", { attrs: { value: shared.defaultCountryCode } }, shared.defaultCountryCode));
  const phone = h("input", { class: "flex-1 min-w-0 bg-transparent outline-none text-[0.9375rem] py-1.5", attrs: { type: "text", autocomplete: "off", placeholder: ctx.t("new.phone_placeholder") } });
  phone.value = prefill?.phone ?? "";
  const suggestions = h("div", { class: "hidden mt-2 space-y-0.5" });
  const preview = h("div", { class: "mt-2 min-h-5 text-xs muted flex items-center gap-1.5" });
  const content = h("textarea", { class: "block w-full resize-none bg-transparent px-5 py-4 text-[0.9375rem] leading-relaxed outline-none", attrs: { rows: "5", placeholder: ctx.t("new.content_placeholder") } });
  content.value = prefill?.content ?? "";
  const mode = h("span", { class: "text-xs muted num" });
  // A name of its own: the placeholder goes once typing starts, and the "To" text beside it isn't tied to it
  phone.setAttribute("aria-label", ctx.t("new.recipient"));
  content.setAttribute("aria-label", ctx.t("new.content_placeholder"));
  // The number field is a combobox over the contact suggestions; the recipient check is read out as it changes (A18)
  phone.setAttribute("role", "combobox");
  phone.setAttribute("aria-autocomplete", "list");
  phone.setAttribute("aria-expanded", "false");
  phone.setAttribute("aria-controls", "smsSuggest");
  suggestions.id = "smsSuggest";
  suggestions.setAttribute("role", "listbox");
  suggestions.setAttribute("aria-label", ctx.t("new.suggestions"));
  preview.setAttribute("aria-live", "polite");
  /** Says once, politely, that the text went over the segment limit; the counter itself changes on every key. */
  const tooLongNote = h("span", { class: "sr-only", attrs: { "aria-live": "polite" } });
  const noticeSlot = h("div", { class: "px-5" });
  const send = h("button", { class: "btn btn-primary btn-sm rounded-lg gap-1.5", attrs: { type: "submit" } }, icon("send"), ctx.t("new.send"));

  /** A message on its way: another press, a key repeat or typing must not post it again. */
  let sending = false;
  const updateMode = (): void => {
    const info = detectSmsTextMode(content.value);
    const enc = info.encoding === "7BIT" ? "GSM-7" : "UCS-2";
    const tooLong = info.segments > MAX_SMS_SEGMENTS;
    mode.textContent = content.value
      ? `${billingLine(ctx, info)}${tooLong ? ` · ${ctx.t("new.too_long", { max: MAX_SMS_SEGMENTS })}` : ""}`
      : ctx.t("new.mode_empty", { encoding: enc });
    mode.classList.toggle("text-error", tooLong);
    const note = tooLong ? ctx.t("new.too_long", { max: MAX_SMS_SEGMENTS }) : "";
    if (tooLongNote.textContent !== note) tooLongNote.textContent = note;
    send.disabled = sending || !content.value.trim() || !phone.value.trim() || tooLong;
  };

  const pick = (number: string): void => {
    phone.value = number;
    suggestions.classList.add("hidden");
    updatePreview();
    content.focus();
  };

  const remotePreview = debounce((raw: string, code: string) => {
    ctx.api
      .smsPreview({ phone: raw, content: content.value, countryCode: code })
      .then((res) => {
        if (phone.value.trim() !== raw) return;
        const r = res.preview.recipient;
        if (r?.ok) {
          const target = h("span", null, ctx.t("new.preview_target", { country: `${r.flag} ${countryName(ctx, r)}`, phone: shownNumber(ctx, r.phone) }));
          // Abroad from the SIM's own country: the carrier bills it as an international SMS
          const abroad = r.countryCode !== null && Boolean(shared.defaultCountryCode) && r.countryCode !== shared.defaultCountryCode;
          if (abroad) mount(preview, icon("alert", "text-warning"), target, h("span", { class: "text-warning", data: { smsAbroad: "1" } }, ctx.t("new.international_cost")));
          else mount(preview, icon("check", "text-success"), target);
        } else {
          mount(preview, icon("alert", "text-warning"), h("span", { class: "text-warning" }, r?.error ?? ctx.t("new.invalid_phone")));
        }
      })
      .catch(() => undefined);
  }, 180);

  const updatePreview = (): void => {
    const raw = phone.value.trim();
    updateMode();
    if (!raw) {
      suggestions.classList.add("hidden");
      mount(preview, icon("info"), h("span", null, ctx.t("new.preview_default", { code: country.value })));
      return;
    }
    const q = raw.toLowerCase();
    const hits = shared.contacts.filter((c) => c.name.toLowerCase().includes(q) || c.phones.some((p) => p.toLowerCase().includes(q))).slice(0, 5);
    const exact = hits.some((c) => c.phones.includes(raw));
    if (hits.length > 0 && !exact) {
      mount(
        suggestions,
        ...hits.flatMap((c, ci) =>
          c.phones.slice(0, 2).map((number, pi) =>
            h(
              "button",
              {
                class: "w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-xl text-left hover:bg-base-200 aria-selected:bg-primary/10 aria-selected:hover:bg-primary/15",
                attrs: { type: "button", role: "option", id: `smsSuggest-${ci}-${pi}`, tabindex: "-1" },
                on: { click: () => pick(number) },
              },
              avatar(c.name, { brand: false, known: true, size: "size-7 text-[0.6875rem]", accent: ci === 0 && pi === 0 }),
              h("span", { class: "text-sm font-medium truncate" }, c.name),
              h("span", { class: "ml-auto text-xs num muted" }, shownNumber(ctx, number))
            )
          )
        )
      );
      suggestions.classList.remove("hidden");
    } else {
      suggestions.classList.add("hidden");
    }
    if (isLikelyContactNameQuery(raw)) {
      const first = hits[0];
      mount(preview, icon(first ? "check" : "info", first ? "text-primary" : ""), h("span", null, first ? ctx.t("new.hit_hint", { name: first.name }) : ctx.t("new.no_contact")));
      return;
    }
    remotePreview(raw, country.value);
  };

  phone.addEventListener("input", updatePreview);
  country.addEventListener("change", updatePreview);
  content.addEventListener("input", updateMode);
  // The active suggestion (the first, until the arrows move it) is what Enter picks; the field says which it is
  const options = (): HTMLElement[] => [...suggestions.querySelectorAll<HTMLElement>("[role=option]")];
  const setActive = (index: number): void => {
    const all = options();
    all.forEach((option, i) => option.setAttribute("aria-selected", String(i === index)));
    const active = all[index];
    if (active) phone.setAttribute("aria-activedescendant", active.id);
    else phone.removeAttribute("aria-activedescendant");
    active?.scrollIntoView({ block: "nearest" });
  };
  const suggesting = (): boolean => !suggestions.classList.contains("hidden") && options().length > 0;
  new MutationObserver(() => {
    phone.setAttribute("aria-expanded", String(suggesting()));
    if (!suggesting()) phone.removeAttribute("aria-activedescendant");
    else if (!options().some((o) => o.getAttribute("aria-selected") === "true")) setActive(0);
  }).observe(suggestions, { attributes: true, attributeFilter: ["class"], childList: true });
  phone.addEventListener("keydown", (event) => {
    // Typing a name with an input method: that key belongs to the input method
    if (event.isComposing || event.keyCode === 229) return;
    // Tab leaves the field as it does anywhere else; it no longer swaps the number for a suggestion
    if (event.key === "Tab") {
      event.stopImmediatePropagation();
      return;
    }
    if (!suggesting()) return;
    const all = options();
    const at = all.findIndex((o) => o.getAttribute("aria-selected") === "true");
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setActive(event.key === "ArrowDown" ? (at + 1) % all.length : (at <= 0 ? all.length : at) - 1);
    } else if (event.key === "Enter" && all[at]) {
      event.preventDefault();
      event.stopImmediatePropagation();
      all[at]?.click();
    } else if (event.key === "Escape") {
      // Closes the list first; a second Esc closes the dialog
      event.preventDefault();
      suggestions.classList.add("hidden");
    }
  });
  phone.addEventListener("keydown", (event) => {
    // Typing a contact's name in pinyin: that Enter or Tab puts the characters in, it does not pick a suggestion
    if (isImeConfirm(event)) return;
    if (event.key !== "Enter" && event.key !== "Tab") return;
    const first = suggestions.querySelector<HTMLButtonElement>("button");
    if (first && !suggestions.classList.contains("hidden") && isLikelyContactNameQuery(phone.value)) {
      event.preventDefault();
      first.click();
    }
  });
  content.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      if (!event.repeat) form.requestSubmit();
    }
  });

  const form = h(
    "form",
    null,
    h(
      "div",
      { class: "flex items-center justify-between px-5 pt-5 pb-3" },
      h("h3", { class: "text-lg font-bold serif" }, ctx.t("new.title")),
      h("button", { class: "btn btn-ghost btn-sm btn-circle", attrs: { type: "button", "aria-label": ctx.t("common.close") }, on: { click: () => void guardedClose() } }, icon("x", "text-base"))
    ),
    h(
      "div",
      { class: "px-5 pb-3 border-b border-base-content/[0.08]" },
      h("div", { class: "flex items-center gap-2.5" }, h("span", { class: "text-sm muted shrink-0" }, ctx.t("new.recipient")), country, phone),
      suggestions,
      preview
    ),
    content,
    noticeSlot,
    h(
      "div",
      { class: "flex items-center justify-between gap-2 px-5 py-3 bg-base-200/50 border-t border-base-content/[0.06]" },
      mode,
      h("div", { class: "flex gap-2" }, h("button", { class: "btn btn-ghost btn-sm rounded-lg", attrs: { type: "button" }, on: { click: () => void guardedClose() } }, ctx.t("common.cancel")), send)
    )
  );

  mode.after(tooLongNote);

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const number = phone.value.trim();
    const text = content.value.trim();
    // requestSubmit() does not look at the disabled button, so the flag is what keeps it to one send
    if (sending || !number || !text) return;
    sending = true;
    send.disabled = true;
    send.replaceChildren(h("span", { class: "loading loading-spinner loading-xs" }), ctx.t("new.sending"));
    mount(noticeSlot);
    void sendAndReport(ctx, { phone: number, content: text, countryCode: country.value })
      .then(async (report) => {
        if (report.submitted) {
          dialog.close();
          if (report.threadKey) {
            await shared.reload();
            await shared.openThread(report.threadKey);
            if (report.notice) shared.setNotice({ ...report.notice, threadKey: report.threadKey });
          }
          return;
        }
        if (report.notice) {
          mount(
            noticeSlot,
            h(
              "div",
              { class: "fs-notice my-3", data: { tone: report.notice.tone }, attrs: { role: "alert" } },
              icon(report.notice.tone === "pending" ? "history" : "alert", report.notice.tone === "pending" ? "text-warning mt-0.5" : "text-error mt-0.5"),
              h("div", null, h("div", { class: "font-semibold" }, report.notice.title), report.notice.body ? h("div", { class: "text-xs muted mt-0.5" }, report.notice.body) : null)
            )
          );
        }
      })
      .finally(() => {
        sending = false;
        send.replaceChildren(icon("send"), ctx.t("new.send"));
        updateMode();
      });
  });

  /** Closing loses what was typed, so it asks first, and it waits while the message is on its way. */
  let asking = false;
  const guardedClose = async (): Promise<void> => {
    if (sending || asking) return;
    if (content.value.trim() && content.value !== (prefill?.content ?? "")) {
      asking = true;
      try {
        if (!(await ctx.confirm({ title: ctx.t("new.discard_title"), body: [ctx.t("new.discard_body")], confirmLabel: ctx.t("new.discard"), tone: "warning" }))) return;
      } finally {
        asking = false;
      }
    }
    if (dialog.open) dialog.close();
  };
  closeCompose = guardedClose;
  guardDialog(dialog);

  const backdrop = h(
    "form",
    {
      class: "modal-backdrop",
      attrs: { method: "dialog" },
      on: {
        submit: (event) => {
          event.preventDefault();
          void guardedClose();
        },
      },
    },
    h("button", { attrs: { tabindex: "-1" } }, ctx.t("common.close"))
  );
  mount(dialog, h("div", { class: "modal-box p-0 sm:max-w-lg overflow-hidden" }, form), backdrop);
  updatePreview();
  dialog.showModal();
  setTimeout(() => (phone.value ? content : phone).focus(), 50);
}

/** What a message being written is billed as, and how much more fits before it costs one more SMS. */
export function billingLine(ctx: AppContext, info: ReturnType<typeof detectSmsTextMode>): string {
  return ctx.t("new.mode", { encoding: info.encoding === "7BIT" ? "GSM-7" : "UCS-2", segments: info.segments, left: smsRoomLeft(info) });
}

/** The open sheet's close, which asks before it loses a typed message. */
let closeCompose: (() => Promise<void>) | null = null;
const guarded = new WeakSet<HTMLDialogElement>();

/**
 * Escape asks the same way as the close buttons. The sheet is reused for every new message, so this is
 * wired once. Escape is taken on the window as well as `cancel`: a dialog whose `cancel` was refused may
 * be closed by the next Escape without one.
 */
function guardDialog(dialog: HTMLDialogElement): void {
  if (guarded.has(dialog)) return;
  guarded.add(dialog);
  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented || !dialog.open || !(event.target instanceof Node) || !dialog.contains(event.target)) return;
    event.preventDefault();
    void closeCompose?.();
  });
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    void closeCompose?.();
  });
}
