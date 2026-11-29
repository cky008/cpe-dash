import type { ServerResponse } from "node:http";

/**
 * Headers every answer of the daemon carries, set once as a request comes in: the JSON API, the event
 * stream, `/metrics`, `/mcp` and the console's files. A handler's own `writeHead` values win where
 * they name the same header (the console's files keep their own Content-Security-Policy).
 */
export const BASE_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  // The console page asks for no referrer too (web/index.html)
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
};

/** For answers that are data, not a page: nothing in them may load, run or be framed. */
export const DATA_CSP = "default-src 'none'; frame-ancestors 'none'; sandbox";

export function applyBaseSecurityHeaders(res: ServerResponse): void {
  for (const [name, value] of Object.entries(BASE_SECURITY_HEADERS)) res.setHeader(name, value);
  res.setHeader("Content-Security-Policy", DATA_CSP);
}
