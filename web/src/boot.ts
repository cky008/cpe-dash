import { detectLocale } from "./core/i18n.ts";
import { type KeyValueStorage, applyAppearance, preferencesFrom } from "./core/prefs.ts";
import { preloadSignedInChunks } from "./core/preload.ts";
import { SEASON_KEYS, eggPreview, seasonDay, seasonView, seasonalAppearance, settlePreferences } from "./core/seasonal.ts";

/*
 * Pre-paint bootstrap, loaded as a classic blocking script in <head> (CSP forbids inline scripts):
 * applies the saved theme (day / night or fixed) or the seasonal one over it, accent, custom colours and
 * language before the first frame so there is no flash. When the last visit ended signed in, it also asks for
 * the console's chunks alongside the entry script (core/preload.ts).
 */
const NO_STORAGE: KeyValueStorage = { temporary: true, getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
const root = document.documentElement;
let storage = NO_STORAGE;
try {
  storage = window.localStorage;
} catch {
  // Blocked (private mode): the defaults, and nothing to preload
}
// Only the online demo's page carries data-demo (scripts/build-web.ts)
const preview = eggPreview(window.location.search, root.dataset["demo"] !== undefined);
if (preview === "reset") for (const key of Object.values(SEASON_KEYS)) storage.removeItem(key);
const view = seasonView(storage, seasonDay(Date.now(), preview));
const prefs = settlePreferences(
  preferencesFrom(() => storage),
  view
);
applyAppearance(root, seasonalAppearance(prefs, window.matchMedia("(prefers-color-scheme: dark)").matches, view));
root.lang = detectLocale(prefs.locale, navigator.languages ?? [navigator.language]);
root.dataset["help"] = prefs.showHelp ? "on" : "off";
root.dataset["dimStale"] = prefs.dimStale ? "on" : "off";
try {
  preloadSignedInChunks<HTMLLinkElement>(
    { querySelector: (selector) => document.querySelector<HTMLMetaElement>(selector), createElement: () => document.createElement("link"), head: document.head },
    storage,
  );
} catch {
  // Storage blocked: no record of a signed-in visit, so nothing to preload
}
