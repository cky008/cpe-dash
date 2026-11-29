/**
 * How current the dashboard's numbers are, and the words for the router session and the live
 * connection that explain it. Kept free of the DOM so the rules are unit-tested; the console puts
 * the result on the page (`data-freshness`) and greys out cards that only show the last reading.
 */
import type { SseStatus } from "./sse.ts";

/** Failed attempts, or time without a live connection, after which "reconnecting" reads as offline. */
export const OFFLINE_AFTER_ATTEMPTS = 5;
export const OFFLINE_AFTER_MS = 60_000;

/**
 * The lost-connection banner: a warning while it reconnects, escalated to danger once it has been
 * down a while. `seconds` is the wait before the next try, or null while it checks the daemon (it
 * has no next try yet, and "0 s" would read as a hang).
 */
export function reconnectView(sse: SseStatus, now: number): { tone: "warn" | "danger"; offline: boolean; seconds: number | null } {
  const downFor = sse.downSinceMs === null ? 0 : now - sse.downSinceMs;
  const offline = sse.attempt >= OFFLINE_AFTER_ATTEMPTS || downFor >= OFFLINE_AFTER_MS;
  const seconds = sse.nextRetryAtMs === null ? null : Math.max(0, Math.ceil((sse.nextRetryAtMs - now) / 1000));
  return { tone: offline ? "danger" : "warn", offline, seconds };
}
