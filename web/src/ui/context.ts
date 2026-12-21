import type { Endpoints } from "../core/endpoints.ts";
import type { ToastTone } from "../core/feedback.ts";
import type { MessageParams, Translator } from "../core/i18n.ts";
import type { KeyValueStorage, Preferences } from "../core/prefs.ts";
import type { PrivacyState } from "../core/privacy.ts";
import type { Store } from "../core/store.ts";
import type { PanelWords } from "../i18n/panels-zh-CN.ts";
import type { MessageKey } from "../i18n/zh-CN.ts";

export type { ToastTone };

export interface ConfirmOptions {
  title: string;
  body: ReadonlyArray<string>;
  confirmLabel: string;
  tone?: "primary" | "warning" | "error";
  /** Second safeguard for destructive actions: the user must type this word. */
  typeToConfirm?: string;
  /** An option to keep or leave out, shown as a checkbox; `onChange` hears each change before the answer. */
  check?: { label: string; checked: boolean; onChange: (checked: boolean) => void };
}

/** Services every view receives; views never reach for globals. */
export interface AppContext {
  /** Load a panel and its language together before mounting. */
  panel<T>(module: Promise<T>): Promise<T>;
  readonly words: PanelWords;
  tr: Translator<MessageKey>;
  /** A function, not a method: views hand it on unbound (`rows(state, ctx.t)`). */
  t: (key: MessageKey, params?: MessageParams) => string;
  store: Store;
  api: Endpoints;
  privacy: PrivacyState;
  prefs: Preferences;
  storage: KeyValueStorage;
  toast(message: string, tone?: ToastTone): void;
  confirm(options: ConfirmOptions): Promise<boolean>;
  /** Localized description of any thrown value (ApiError kinds first). */
  describeError(error: unknown): string;
  now(): number;
  /** The static GitHub Pages demo (the daemon's services run in the page, in front of a demo router). */
  demo: boolean;
  /** One shared 1 s ticker (relative times, countdowns); skipped while the tab is hidden. */
  onTick(listener: () => void): () => void;
}

/** Capture before a request or a confirmation. A late reply must not replace the new
 * router's device list or guard, even when both routers list the same clients. */
export function sameRouter(ctx: AppContext) {
  const snapshot = () => ctx.store.state.accessControl?.routerRevision ?? ctx.store.state.topology?.routerRevision;
  const epoch = ctx.store.state.routerEpoch;
  const before = snapshot();
  return (reply?: { routerRevision?: string } | null, message?: string): boolean => {
    const current = snapshot();
    const expected = before ?? current;
    if (ctx.store.state.routerEpoch === epoch && (!before || !current || current === before)
      && (!reply || !expected || reply.routerRevision === expected)) return true;
    ctx.toast(message ?? ctx.t("topo.switched"), "warning");
    return false;
  };
}
