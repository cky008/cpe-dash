import { ApiError, type ApiErrorKind } from "../core/api.ts";
import { ChunkLoadError, TOAST_DURATION_MS, type ToastTone, serialQueue, toastDuration, toastToEvict } from "../core/feedback.ts";
import type { Translator } from "../core/i18n.ts";
import type { MessageKey } from "../i18n/zh-CN.ts";
import type { ConfirmOptions, ToastAction } from "./context.ts";
import { byId, h, icon } from "./dom.ts";

const TOAST_ICONS: Readonly<Record<ToastTone, [string, string]>> = {
  info: ["info", "text-info"],
  success: ["check", "text-success"],
  warning: ["alert", "text-warning"],
  error: ["x", "text-error"],
};

/** Words a screen reader hears before a toast's message, since its icon is hidden from it. */
const TOAST_KIND_KEYS: Readonly<Record<ToastTone, MessageKey | null>> = { info: null, success: "toast.kind_success", warning: "toast.kind_warning", error: "toast.kind_error" };

/** The open dialogs in the order they opened (the top layer's order: the last is on top). */
const openDialogs: HTMLDialogElement[] = [];
/** Each modal dialog's own toast region: inside the dialog, since the rest of the page is inert and below the top layer then. */
const dialogHosts = new WeakMap<HTMLDialogElement, HTMLElement>();
/** Ends a toast's timer when the toast goes before it runs out. */
const toastTimers = new WeakMap<HTMLElement, () => void>();

function dialogHost(dialog: HTMLDialogElement): HTMLElement {
  let host = dialogHosts.get(dialog);
  if (!host) {
    host = h("div", { class: "fs-toasts is-in-dialog", attrs: { role: "status", "aria-live": "polite" } });
    dialogHosts.set(dialog, host);
  }
  // A dialog that redraws its content (mount) takes the region out with it: put it back, toasts and all
  if (host.parentNode !== dialog) dialog.append(host);
  return host;
}

function topModal(): HTMLDialogElement | null {
  for (let i = openDialogs.length - 1; i >= 0; i--) {
    const dialog = openDialogs[i];
    if (dialog?.open && dialog.matches(":modal")) return dialog;
  }
  return null;
}

/** Where a toast shows: in the dialog on top when one is open, at the top of the page otherwise. */
function toastHost(): HTMLElement {
  const dialog = topModal();
  return dialog ? dialogHost(dialog) : byId("toasts");
}

/**
 * Follows the console dialogs so a toast raised while one is open
 * shows in it, and any visible toasts move back to the page on close. A panel added after
 * startup registers its single-use dialog before showing it.
 */
export function watchDialogsForToasts(added?: HTMLDialogElement): void {
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      const dialog = record.target;
      if (!(dialog instanceof HTMLDialogElement)) continue;
      if (record.type === "childList") {
        const host = dialogHosts.get(dialog);
        if (host && dialog.open && host.parentNode !== dialog) dialog.append(host);
        continue;
      }
      const at = openDialogs.indexOf(dialog);
      if (at !== -1) openDialogs.splice(at, 1);
      if (dialog.open) {
        openDialogs.push(dialog);
        // In place before the first toast, so a screen reader hears that toast
        if (dialog.matches(":modal")) dialogHost(dialog);
      } else {
        const host = dialogHosts.get(dialog);
        if (host && host.childElementCount > 0) toastHost().append(...host.children);
      }
    }
  });
  for (const dialog of added ? [added] : document.querySelectorAll("dialog")) {
    observer.observe(dialog, { attributes: true, attributeFilter: ["open"], childList: true });
  }
  added?.addEventListener("close", () => observer.disconnect(), { once: true });
}

const ACTION_TOAST_MS = 15_000;

function removeToast(item: HTMLElement): void {
  toastTimers.get(item)?.();
  toastTimers.delete(item);
  item.remove();
}

/** A success from a previous connection cannot confirm anything on its replacement. */
export function clearSuccessToasts(): void {
  // A dialog can be midway through a redraw with its toast region detached.
  for (const host of [byId("toasts"), ...openDialogs.map(dialog => dialogHosts.get(dialog))]) {
    if (host) for (const item of host.querySelectorAll<HTMLElement>('.toast-item[data-tone="success"]')) removeToast(item);
  }
}

/**
 * A short notice at the top of the screen (or of the dialog on top), at most four at once. It stays
 * longer for a warning or an error and for a long message, pauses while the pointer or the focus is on
 * it, and can be closed. The same notice again replaces the one on screen instead of stacking.
 */
export function showToast(tr: Translator<MessageKey>, message: string, tone: ToastTone = "info", action?: ToastAction): void {
  const host = toastHost();
  for (const other of host.querySelectorAll<HTMLElement>(":scope > .toast-item")) {
    if (other.dataset["message"] === message && other.dataset["tone"] === tone) removeToast(other);
  }
  const [name, color] = TOAST_ICONS[tone];
  const kindKey = TOAST_KIND_KEYS[tone];
  const close = h("button", { class: "toast-close", attrs: { type: "button", "aria-label": tr.t("common.close") } }, icon("x"));
  const item = h(
    "div",
    { class: "toast-item", data: { message, tone }, attrs: tone === "error" ? { role: "alert" } : {} },
    icon(name, `text-base ${color}`),
    kindKey ? h("span", { class: "sr-only" }, tr.t(kindKey)) : null,
    h("span", { class: "min-w-0" }, message),
    action
      ? h("button", { class: "btn btn-xs btn-primary shrink-0", attrs: { type: "button" }, on: { click: () => { removeToast(item); action.run(); } } }, action.label)
      : null,
    close
  );
  let timer: ReturnType<typeof setTimeout> | null = null;
  const leave = (): void => {
    toastTimers.delete(item);
    item.classList.add("is-leaving");
    setTimeout(() => item.remove(), 260);
  };
  const start = (ms: number): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(leave, ms);
  };
  const pause = (): void => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  // After a pause, enough time to finish reading
  const resume = (): void => {
    if (!item.matches(":hover, :focus-within")) start(Math.max(2000, TOAST_DURATION_MS[tone] / 2));
  };
  item.addEventListener("mouseenter", pause);
  item.addEventListener("mouseleave", resume);
  item.addEventListener("focusin", pause);
  item.addEventListener("focusout", resume);
  close.addEventListener("click", () => removeToast(item));
  toastTimers.set(item, pause);
  host.appendChild(item);
  // One with a button leaves time to reach it
  start(action ? ACTION_TOAST_MS : toastDuration(tone, message));
  for (;;) {
    const items = [...host.querySelectorAll<HTMLElement>(":scope > .toast-item:not(.is-leaving)")];
    const evict = toastToEvict(items.map((el) => (el.dataset["tone"] ?? "info") as ToastTone));
    if (evict === null) break;
    const gone = items[evict];
    if (!gone) break;
    removeToast(gone);
  }
}

/** One confirmation at a time: a second one waits for the first instead of sharing its buttons. */
const confirmQueue = serialQueue();

/**
 * Promise-based confirmation on the static `#confirmDialog`. With `typeToConfirm` the confirm
 * button stays disabled until the word is typed (二次防误触 for reboot-class actions); Enter in that
 * box confirms once it is.
 */
export function confirmDialog(tr: Translator<MessageKey>, options: ConfirmOptions): Promise<boolean> {
  return confirmQueue(() => askOnce(tr, options));
}

function askOnce(tr: Translator<MessageKey>, options: ConfirmOptions): Promise<boolean> {
  const dialog = byId<HTMLDialogElement>("confirmDialog");
  const ok = byId<HTMLButtonElement>("confirmOk");
  const cancel = byId<HTMLButtonElement>("confirmCancel");
  const typeRow = byId("confirmTypeRow");
  const typeInput = byId<HTMLInputElement>("confirmTypeInput");
  const checkRow = byId("confirmCheckRow");
  const checkInput = byId<HTMLInputElement>("confirmCheckInput");
  byId("confirmTitle").textContent = options.title;
  byId("confirmBody").replaceChildren(...options.body.map((line) => h("p", null, line)));
  ok.textContent = options.confirmLabel;
  ok.className = `btn btn-sm rounded-lg ${options.tone === "error" ? "btn-error" : options.tone === "warning" ? "btn-warning" : "btn-primary"}`;
  const check = options.check;
  checkRow.classList.toggle("hidden", !check);
  byId("confirmCheckLabel").textContent = check?.label ?? "";
  checkInput.checked = check?.checked ?? false;
  const word = options.typeToConfirm;
  typeRow.classList.toggle("hidden", !word);
  typeInput.value = "";
  ok.disabled = Boolean(word);
  // The box is named by what to type, not by the word alone (which would read as a button's name)
  if (word) byId("confirmTypeLabel").textContent = tr.t("common.type_to_confirm", { word });

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      ok.removeEventListener("click", onOk);
      cancel.removeEventListener("click", onCancel);
      typeInput.removeEventListener("input", onType);
      typeInput.removeEventListener("keydown", onTypeKey);
      checkInput.removeEventListener("change", onCheck);
      dialog.removeEventListener("close", onClose);
      if (dialog.open) dialog.close();
      resolve(value);
    };
    const onOk = (): void => finish(true);
    const onCancel = (): void => finish(false);
    // A dialog's `close` event arrives a task after it closed. One from the confirmation before this one must
    // not answer this one: with the dialog open again, it is not this dialog closing
    const onClose = (): void => {
      if (!dialog.open) finish(false);
    };
    const matches = (): boolean => typeInput.value.trim().toLowerCase() === (word ?? "").toLowerCase();
    const onType = (): void => {
      ok.disabled = !matches();
    };
    const onTypeKey = (event: KeyboardEvent): void => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      if (matches()) finish(true);
    };
    const onCheck = (): void => check?.onChange(checkInput.checked);
    ok.addEventListener("click", onOk);
    cancel.addEventListener("click", onCancel);
    typeInput.addEventListener("input", onType);
    typeInput.addEventListener("keydown", onTypeKey);
    checkInput.addEventListener("change", onCheck);
    dialog.addEventListener("close", onClose);
    dialog.showModal();
    (word ? typeInput : cancel).focus();
  });
}

const ERROR_KEYS: Readonly<Record<ApiErrorKind, MessageKey>> = {
  unauthorized: "err.unauthorized",
  rate_limited: "err.rate_limited",
  csrf: "err.csrf",
  validation: "err.validation",
  yielded: "err.yielded",
  peer_standby: "err.peer_standby",
  connection_changed: "err.connection_changed",
  router_paused: "err.router_paused",
  breaker: "err.breaker",
  unavailable: "err.unavailable",
  outcome_unknown: "err.outcome_unknown",
  upstream: "err.upstream",
  sms_send_failed: "err.upstream",
  sms_disabled: "err.sms_disabled",
  not_found: "err.not_found",
  network: "err.network",
  timeout: "err.timeout",
  unknown: "err.unknown",
};

export function describeError(tr: Translator<MessageKey>, error: unknown): string {
  if (error instanceof ApiError) {
    if (error.kind === "yielded" && error.envelope) {
      return tr.pick(error.envelope.message, error.envelope.messageEn ?? "");
    }
    return tr.t(ERROR_KEYS[error.kind], { message: error.message });
  }
  if (error instanceof ChunkLoadError) return tr.t("err.reload_after_update");
  return tr.t("err.unknown", { message: error instanceof Error ? error.message : String(error) });
}

/** Apply `data-i18n*` attributes under `root` (static labels in index.html and templates). */
export function applyI18n(tr: Translator<MessageKey>, root: ParentNode = document): void {
  const has = (key: string | undefined): key is MessageKey => key !== undefined && key.length > 0;
  for (const el of root.querySelectorAll<HTMLElement>("[data-i18n]")) {
    const key = el.dataset["i18n"];
    if (has(key)) el.textContent = tr.t(key);
  }
  for (const el of root.querySelectorAll<HTMLInputElement>("[data-i18n-placeholder]")) {
    const key = el.dataset["i18nPlaceholder"];
    if (has(key)) el.placeholder = tr.t(key);
  }
  for (const el of root.querySelectorAll<HTMLElement>("[data-i18n-title]")) {
    const key = el.dataset["i18nTitle"];
    if (has(key)) el.title = tr.t(key);
  }
  for (const el of root.querySelectorAll<HTMLElement>("[data-i18n-aria]")) {
    const key = el.dataset["i18nAria"];
    if (has(key)) el.setAttribute("aria-label", tr.t(key));
  }
  for (const el of root.querySelectorAll<HTMLElement>("[data-locale-label]")) {
    el.textContent = tr.locale === "zh-CN" ? "EN" : "中";
    // Its name ("Switch to English" / "切换到中文") is in the language it switches to, so it is read in that voice
    el.closest("button")?.setAttribute("lang", tr.locale === "zh-CN" ? "en" : "zh-CN");
  }
  // An icon in the page's own markup is decoration (its button or link has the name); one written
  // there without aria-hidden is hidden here, so it is never read as an unnamed image
  for (const el of root.querySelectorAll("svg.ico:not([aria-hidden])")) el.setAttribute("aria-hidden", "true");
  document.documentElement.lang = tr.locale;
  document.title = tr.t("app.title");
}
