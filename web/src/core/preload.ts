import type { KeyValueStorage } from "./prefs.ts";

/**
 * Module preloads for a signed-in console. The entry script imports a dozen or more chunks, which the browser
 * only finds once the entry has arrived and been parsed: one round trip after another. The build lists them in
 * a meta tag (scripts/build-web.ts), and the pre-paint boot script asks for them alongside the entry, but only
 * when the last visit ended signed in: on the sign-in page they would compete with the stylesheet the first
 * paint waits for, and a phone on a slow link would see the sign-in form later.
 */

/** The meta tag the build fills with the entry's static imports, space-separated. */
export const PRELOAD_META = "fengsui-modulepreload";
/** Set while the console is signed in; read by the boot script on the next visit. Not a credential. */
export const SIGNED_IN_KEY = "fengsui.signedIn";

/** A build chunk's address: under assets/, a script, nothing that leaves the page's own origin. */
const CHUNK_URL = /^\/?assets\/[A-Za-z0-9._-]+\.js$/;

/** The few parts of `document` the boot script touches, so the logic runs under node:test. */
export interface PreloadDocument<Link extends { rel: string; href: string } = { rel: string; href: string }> {
  querySelector(selector: string): { content: string } | null;
  createElement(tag: "link"): Link;
  head: { appendChild(link: Link): unknown };
}

export function preloadUrls(content: string): string[] {
  return content
    .split(/\s+/)
    .filter((url) => CHUNK_URL.test(url) && !url.includes(".."));
}

/** Append a `<link rel="modulepreload">` for each listed chunk when the last visit ended signed in. Returns how many. */
export function preloadSignedInChunks<Link extends { rel: string; href: string }>(doc: PreloadDocument<Link>, storage: KeyValueStorage): number {
  let signedIn = false;
  try {
    signedIn = storage.getItem(SIGNED_IN_KEY) === "1";
  } catch {
    return 0;
  }
  const meta = doc.querySelector(`meta[name="${PRELOAD_META}"]`);
  if (!signedIn || !meta) return 0;
  const urls = preloadUrls(meta.content);
  for (const url of urls) {
    const link = doc.createElement("link");
    link.rel = "modulepreload";
    link.href = url;
    doc.head.appendChild(link);
  }
  return urls.length;
}

export function rememberSignedIn(storage: KeyValueStorage, signedIn: boolean): void {
  try {
    if (signedIn) storage.setItem(SIGNED_IN_KEY, "1");
    else storage.removeItem(SIGNED_IN_KEY);
  } catch {
    // Storage blocked (private mode): the next visit just goes without the preloads
  }
}
