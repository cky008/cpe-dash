/**
 * How current the dashboard's numbers are, and the words for the router session and the live
 * connection that explain it. Kept free of the DOM so the rules are unit-tested; the console puts
 * the result on the page (`data-freshness`) and greys out cards that only show the last reading.
 */
import type { AvoidanceBroadcastPayload, SchedulerStatusSnapshot } from "../../../src/api-contract.ts";
import type { SseStatus } from "./sse.ts";

export type Freshness = "live" | "aging" | "stale";

/** The daemon's default reading interval (POLL_INTERVAL_MS), until two frames show the real one. */
export const DEFAULT_FRAME_MS = 5_000;
/** Frames that may be missed before the numbers count as aging, then as stale. */
const AGING_FRAMES = 3;
const STALE_FRAMES = 6;
/** Bounds on a measured interval: a burst of frames, or one long gap, does not set it. */
const MIN_FRAME_MS = 1_000;
const MAX_FRAME_MS = 60_000;

/**
 * The interval between readings, from the last two `capturedAtMs` seen (the daemon's setting is not
 * sent to the page). A gap outside the bounds is clamped.
 */
export function frameInterval(previousMs: number | null, latestMs: number | null): number {
  if (previousMs === null || latestMs === null || latestMs <= previousMs) return DEFAULT_FRAME_MS;
  return Math.min(MAX_FRAME_MS, Math.max(MIN_FRAME_MS, latestMs - previousMs));
}

/**
 * Whether FengSui is reading the router now. Yielding to a human admin, a tripped breaker, a pause,
 * and standby all leave the page with the last reading only. One lost poll does not: a router that could
 * not be reached for a moment is a question of how old the reading gets (`freshness`).
 */
export function readingRouter(scheduler: Pick<SchedulerStatusSnapshot, "mode"> | null, avoidance: Pick<AvoidanceBroadcastPayload, "active"> | null): boolean {
  if (!scheduler || avoidance?.active) return false;
  return scheduler.mode === "idle" || scheduler.mode === "polling" || scheduler.mode === "cpe_unreachable";
}

/**
 * How current the readings are: `stale` when the page lost its live connection, FengSui is not
 * reading the router, or no reading came for six intervals; `aging` after three; else `live`.
 */
export function freshness(input: { capturedAtMs: number | null | undefined; sseLive: boolean; reading: boolean; frameMs: number; now: number }): Freshness {
  if (!input.capturedAtMs || !input.sseLive || !input.reading) return "stale";
  const age = input.now - input.capturedAtMs;
  if (age > input.frameMs * STALE_FRAMES) return "stale";
  if (age > input.frameMs * AGING_FRAMES) return "aging";
  return "live";
}

export type SessionTone = "ok" | "busy" | "warn" | "danger" | "none";
export type SessionKey = "session.idle" | "session.polling" | "session.yielding" | "session.breaker" | "session.unreachable" | "session.standby" | "session.paused" | "session.unknown";

/** The router session in words, for the header pill and for a refresh that read nothing. */
export function sessionView(scheduler: Pick<SchedulerStatusSnapshot, "mode"> | null, avoidance: Pick<AvoidanceBroadcastPayload, "active"> | null): { tone: SessionTone; key: SessionKey; pulsing: boolean } {
  if (!scheduler) return { tone: "none", key: "session.unknown", pulsing: false };
  const mode = scheduler.mode;
  if (mode === "circuit_tripped") return { tone: "danger", key: "session.breaker", pulsing: false };
  if (mode === "standby_peer") return { tone: "warn", key: "session.standby", pulsing: false };
  if (mode === "paused") return { tone: "warn", key: "session.paused", pulsing: false };
  if (mode === "yielding_browser" || avoidance?.active) return { tone: "warn", key: "session.yielding", pulsing: true };
  if (mode === "cpe_unreachable") return { tone: "danger", key: "session.unreachable", pulsing: false };
  if (mode === "polling") return { tone: "busy", key: "session.polling", pulsing: true };
  return { tone: "ok", key: "session.idle", pulsing: false };
}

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

/** After this long hidden, a tab that comes back loads fresh snapshots instead of waiting for events. */
export const REFRESH_AFTER_HIDDEN_MS = 60_000;
