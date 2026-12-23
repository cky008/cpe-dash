import type { TerminalHostEntry } from "../../../src/api-contract.ts";
import type { LanSection } from "../../../src/lan-settings.ts";
import type { Endpoints } from "../core/endpoints.ts";
import type { ToastTone } from "../core/feedback.ts";
import type { MessageParams, Translator } from "../core/i18n.ts";
import type { KeyValueStorage, Preferences } from "../core/prefs.ts";
import type { PrivacyState } from "../core/privacy.ts";
import type { RouterGroup } from "../core/router-groups.ts";
import type { SeasonChoice, SeasonView } from "../core/seasonal.ts";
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

/** A button in a toast, for something that is also on a page. */
export interface ToastAction {
  label: string;
  run: () => void;
}

export type { RouterGroup };

/** Where to open the router's settings: a group, and in it a LAN panel to read at once, for one device where it is about one. */
export interface RouterTarget {
  group: RouterGroup;
  lan?: LanSection;
  host?: TerminalHostEntry;
  /** The connection the device was listed under: a router changed since has no such device. */
  routerEpoch?: number;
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
  toast(message: string, tone?: ToastTone, action?: ToastAction): void;
  /** The seasonal themes (core/seasonal.ts): what is on today, and switching them off or on again for this season. */
  season: { view(): SeasonView; choose(choice: SeasonChoice): void };
  confirm(options: ConfirmOptions): Promise<boolean>;
  /** Open the router's settings, at a group when one is named. A card's own button goes straight to its group. */
  routerSettings(target?: RouterTarget): void;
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
export function sameRouter(ctx: AppContext, source?: "topology" | "accessControl" | "accessReply" | "settings" | "settingsReply") {
  const start = ctx.store.state;
  const before = start.accessControl?.routerRevision ?? start.topology?.routerRevision ?? start.settings?.routerRevision;
  return (reply?: { routerRevision?: string; capturedAtMs?: number } | null, message?: string): boolean => {
    const state = ctx.store.state;
    const current = state.accessControl?.routerRevision ?? state.topology?.routerRevision ?? state.settings?.routerRevision;
    const expected = before ?? current;
    const refresh = source === "topology" || source === "accessControl" || source === "settings";
    const matches = (!before || !current || current === before) && (!reply || !expected || reply.routerRevision === expected);
    // Only a new read may advance the observation after a pause. A cached
    // reply or a write must still refer to the originally selected router.
    const unchanged = state.topology === start.topology && state.accessControl === start.accessControl && state.settings === start.settings;
    const valid = refresh ? unchanged || (!!reply && current === reply.routerRevision) : matches;
    if (state.routerEpoch !== start.routerEpoch || !valid) {
      ctx.toast(message ?? ctx.t("topo.switched"), "warning");
      return false;
    }
    if (source) {
      const field = source === "topology" ? "topology" : source === "settings" || source === "settingsReply" ? "settings" : "accessControl";
      if (field === "settings" && reply && state.settingsEpoch !== start.settingsEpoch && state.settings !== reply) {
        ctx.toast(ctx.t("topo.newer"), "warning");
        return false;
      }
      const latest = state[field];
      if (latest && latest !== start[field]) {
        // A nickname patch retains the original topology capture time.
        // On ties accept the matching echo, never roll back a later push.
        const time = reply?.capturedAtMs ?? 0;
        if (time < latest.capturedAtMs || (time === latest.capturedAtMs && JSON.stringify(reply) !== JSON.stringify(latest))) {
          ctx.toast(ctx.t("topo.newer"), "warning");
          return false;
        }
      }
    }
    return true;
  };
}
