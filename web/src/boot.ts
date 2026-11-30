import { detectLocale } from "./core/i18n.ts";
import { applyAppearance, preferencesFrom, resolveAppearance } from "./core/prefs.ts";
import { preloadSignedInChunks } from "./core/preload.ts";

/*
 * Pre-paint bootstrap, loaded as a classic blocking script in <head> (CSP forbids inline scripts):
 * applies the saved theme (day / night or fixed), accent, custom colours and language before the
 * first frame so there is no flash. When the last visit ended signed in, it also asks for the console's
 * chunks alongside the entry script (core/preload.ts).
 */
const prefs = preferencesFrom(() => window.localStorage);
const systemDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
const root = document.documentElement;
applyAppearance(root, resolveAppearance(prefs, systemDark));
root.lang = detectLocale(prefs.locale, navigator.languages ?? [navigator.language]);
root.dataset["help"] = prefs.showHelp ? "on" : "off";
root.dataset["dimStale"] = prefs.dimStale ? "on" : "off";
try {
  preloadSignedInChunks<HTMLLinkElement>(
    { querySelector: (selector) => document.querySelector<HTMLMetaElement>(selector), createElement: () => document.createElement("link"), head: document.head },
    window.localStorage,
  );
} catch {
  // Storage blocked (private mode): no record of a signed-in visit, so nothing to preload
}
