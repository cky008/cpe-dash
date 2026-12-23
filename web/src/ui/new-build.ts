import { writing } from "../core/endpoints.ts";
import { BUILD_META, NewBuildWatch, buildNamed, buildOf, typedLately } from "../core/new-build.ts";
import type { AppContext } from "./context.ts";
import { textField, typingIn, unsavedWorkHeld } from "./dom.ts";

/** The build this tab last reloaded for, and whether the page that came of it has said so yet. */
const RELOADED_FOR = "fengsui:reloaded-for";
const TO_TELL = "fengsui:reloaded-tell";
/** How much of the page being served is searched for its build: several times the console's whole head. */
const PAGE_HEAD_CHARS = 16_384;

/** How long the daemon has to say which console it serves: a connection that stalls must not hold up what waits for the answer. */
const SERVED_TIMEOUT_MS = 15_000;

/** The tab's own storage. A browser that refuses it leaves the page without its guard against a second reload for the same build. */
const tab = {
  get(key: string): string | null {
    try {
      return window.sessionStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key: string, value: string): boolean {
    try {
      window.sessionStorage.setItem(key, value);
      return true;
    } catch {
      return false;
    }
  },
  remove(key: string): void {
    try {
      window.sessionStorage.removeItem(key);
    } catch {
      // Nothing was stored
    }
  },
};

/** The build this page is: what its own document says, read when asked. */
function ownBuild(): string | null {
  return buildNamed(document.querySelector(`meta[name="${BUILD_META}"]`)?.getAttribute("content"));
}

/** Whether a dialog lies over the page. The docked router settings are beside it, not over it, and do not count. */
function dialogOpen(): boolean {
  return [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].some((dialog) => dialog.matches(":modal"));
}

/** Not said again within this long: one part that did not load can be told from two places. */
const SAY_AGAIN_MS = 5_000;

/**
 * Reload this page by itself once the daemon serves another console than it is (core/new-build.ts). The live
 * demo has no daemon to be upgraded under it: there the page never asks.
 *
 * Returns the question to ask ("which console is served now?"), which resolves to whether the page reloads for
 * the answer, now or once nothing is in the way. `asked`: the person just ran into a part that did not load, so
 * a reload that is waiting says so again.
 */
export function watchForNewBuild(ctx: AppContext): (asked?: boolean) => Promise<boolean> {
  let saidMs = -Infinity;
  const sayWaiting = (): void => {
    if (ctx.now() - saidMs < SAY_AGAIN_MS) return;
    saidMs = ctx.now();
    ctx.toast(ctx.t("update.waiting"), "info");
  };
  // Signed out (the session ended, as it does when the daemon restarts), the page holds nothing but what is typed to sign in
  const signIn = document.getElementById("loginView");
  const signInFields = (): HTMLInputElement[] | null => (signIn && !signIn.classList.contains("hidden") ? [...signIn.querySelectorAll("input")] : null);
  // Typing, ticking and choosing all arrive as `input`: only text counts as something being filled in.
  // A password typed to sign in is not: the page it led into has nothing half filled yet
  let lastTypedMs = -Infinity;
  document.addEventListener("input", (event) => {
    if (textField(event.target) && !signIn?.contains(event.target as Node)) lastTypedMs = ctx.now();
  }, true);
  const watch = new NewBuildWatch({
    own: () => (ctx.demo ? null : ownBuild()),
    served: async () => {
      const res = await fetch(window.location.pathname, { cache: "no-cache", credentials: "same-origin", headers: { Accept: "text/html" }, signal: AbortSignal.timeout(SERVED_TIMEOUT_MS) });
      // The console's page says which build it is in its head; whatever else answers is not read to its end
      return res.ok ? buildOf((await res.text()).slice(0, PAGE_HEAD_CHARS)) : null;
    },
    remembered: () => tab.get(RELOADED_FOR),
    remember: (build) => tab.set(RELOADED_FOR, build) && tab.set(TO_TELL, build),
    use: () => {
      const fields = signInFields();
      return fields
        ? { dialogOpen: false, typing: fields.some((field) => textField(field) && field.value !== ""), unsaved: false, writing: false }
        : { dialogOpen: dialogOpen(), typing: typingIn(document.body) || typedLately(ctx.now(), lastTypedMs), unsaved: unsavedWorkHeld(), writing: writing() };
    },
    reload: () => window.location.reload(),
    waits: sayWaiting,
    now: () => ctx.now(),
  });
  // A reload that waits for a dialog or a field happens within a second of it being free
  ctx.onTick(() => void watch.settle());
  // The page that came of such a reload says once why it started over
  const told = tab.get(TO_TELL);
  tab.remove(TO_TELL);
  if (told !== null && told === ownBuild()) ctx.toast(ctx.t("update.reloaded"), "info");
  // The reload did what it was for: the guard against a second one is for a page that stayed the old one
  if (tab.get(RELOADED_FOR) === ownBuild()) tab.remove(RELOADED_FOR);
  return async (asked = false) => {
    const reloading = await watch.check();
    if (asked && watch.pending) sayWaiting();
    return reloading;
  };
}
