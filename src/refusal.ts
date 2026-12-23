import type { ApiErrorEnvelope } from "./api-contract.ts";
import { CpeControlValidationError, HttpPayloadError, StorageReloadError } from "./control-error.ts";
import {
  BrowserSessionYieldedError,
  CircuitBreakerOpenError,
  ConnectionChangedError,
  ConnectionPausedError,
  CpeNotConfiguredError,
  DeviceNotIdentifiedError,
  DeviceReadOnlyError,
  PartialControlError,
  PeerDaemonStandbyError,
  SchedulerQueueFullError,
  SchedulerStoppedError,
  type AvoidanceBroadcastPayload,
} from "./scheduler.ts";
import { HistoryReadError, TimeSeriesValidationError } from "./timeseries.ts";

/**
 * What FengSui answers for a request it refused or could not finish, whichever way it came in: the
 * one table REST (`http-api.ts`), MCP (`mcp-server.ts`) and Telegram read, so a refusal the
 * scheduler adds is answered the same way everywhere. `messageEn` is always English and `messageZh`
 * Chinese when the error has it; each entrance only wraps it in its own envelope.
 */
export interface Refusal {
  status: number;
  errorCode: RefusalCode;
  messageEn: string;
  messageZh: string | null;
  /** The fields the envelope carries besides the message (the same names on REST and MCP). */
  details: RefusalDetails;
}

export type RefusalCode =
  | "INTERNAL_ERROR"
  | "BAD_PAYLOAD"
  | "VALIDATION_ERROR"
  | "BROWSER_SESSION_YIELDED"
  | "CPE_NOT_CONFIGURED"
  | "DEVICE_UNVERIFIED_READ_ONLY"
  | "DEVICE_WRITE_DISABLED"
  | "DEVICE_NOT_IDENTIFIED"
  | "PEER_DAEMON_ACTIVE"
  | "ROUTER_PAUSED"
  | "CONNECTION_CHANGED"
  | "CIRCUIT_BREAKER_OPEN"
  | "WRITE_OUTCOME_UNKNOWN"
  | "QUEUE_FULL";

export type RefusalDetails = Pick<ApiErrorEnvelope, "avoidance" | "model" | "feature" | "peerAddress" | "pause" | "circuitBreaker" | "retrySafe">;

export interface RefusalContext {
  /** The avoidance state a `BROWSER_SESSION_YIELDED` answer carries (left out where nobody reads it, as in a Telegram chat). */
  avoidance(): AvoidanceBroadcastPayload;
}

/** The refusal an error maps to; `null` for anything else (the router failed, or a bug), which each entrance handles itself. */
export function refusalOf(err: unknown, ctx: RefusalContext | null = null): Refusal | null {
  const refusal = (status: number, errorCode: RefusalCode, messageEn: string, messageZh: string | null = null, details: RefusalDetails = {}): Refusal => ({
    status,
    errorCode,
    messageEn,
    messageZh,
    details,
  });
  if (err instanceof StorageReloadError) return refusal(500, "INTERNAL_ERROR", err.message, "部分加密数据未能保存。请检查存储空间和权限，在重启前重新加载配置。");
  if (err instanceof HistoryReadError) return refusal(500, "INTERNAL_ERROR", err.message, err.messageZh);
  // Native filesystem messages include absolute paths, sometimes both sides of an atomic rename.
  if (err instanceof Error && "path" in err && "syscall" in err) {
    return refusal(500, "INTERNAL_ERROR", "Could not access local data. Check storage space and permissions.", "无法读写本地数据。请检查存储空间和权限。");
  }
  if (err instanceof HttpPayloadError) return refusal(err.statusCode, "BAD_PAYLOAD", err.message);
  if (err instanceof CpeControlValidationError || err instanceof TimeSeriesValidationError) return refusal(400, "VALIDATION_ERROR", err.message);
  if (err instanceof BrowserSessionYieldedError) return refusal(err.statusCode, "BROWSER_SESSION_YIELDED", err.messageEn, err.messageZh, ctx ? { avoidance: ctx.avoidance() } : {});
  if (err instanceof CpeNotConfiguredError) return refusal(err.statusCode, "CPE_NOT_CONFIGURED", err.message);
  // The write gate: no implementation for this unverified model, or turned off by its owner; and a write never goes to a router whose model is unknown
  if (err instanceof PartialControlError) {
    const cause = refusalOf(err.reason);
    if (cause) return refusal(cause.status, cause.errorCode, err.message, "写入权限已变化。部分请求已经发出，请先刷新路由器设置，核对结果后再操作。", { ...cause.details, retrySafe: false });
  }
  if (err instanceof DeviceReadOnlyError) {
    return refusal(err.statusCode, err.errorCode, err.messageEn, err.messageZh, { model: err.model, ...(err.feature ? { feature: err.feature } : {}) });
  }
  if (err instanceof DeviceNotIdentifiedError) return refusal(err.statusCode, "DEVICE_NOT_IDENTIFIED", err.messageEn, err.messageZh);
  if (err instanceof PeerDaemonStandbyError) return refusal(err.statusCode, "PEER_DAEMON_ACTIVE", err.message, null, { peerAddress: err.peerAddress });
  if (err instanceof ConnectionPausedError) return refusal(err.statusCode, "ROUTER_PAUSED", err.messageEn, err.messageZh, { pause: err.pause });
  // Another router's connection took over while the write waited: it went to neither router
  if (err instanceof ConnectionChangedError) return refusal(err.statusCode, "CONNECTION_CHANGED", err.messageEn, err.messageZh);
  if (err instanceof CircuitBreakerOpenError) return refusal(err.statusCode, "CIRCUIT_BREAKER_OPEN", err.message, null, { circuitBreaker: err.circuitBreaker });
  // A write the stop cut short in its session may have reached the router: sending it again could repeat it
  if (err instanceof SchedulerStoppedError && err.interrupted) return refusal(err.statusCode, "WRITE_OUTCOME_UNKNOWN", err.message, null, { retrySafe: false });
  if (err instanceof SchedulerQueueFullError || err instanceof SchedulerStoppedError) return refusal(err.statusCode, "QUEUE_FULL", err.message, null, { retrySafe: true });
  return null;
}

/**
 * The REST envelope of a refusal: `message` in English with `messageZh` beside it. The one exception
 * is `BROWSER_SESSION_YIELDED`, whose `message` has been Chinese with `messageEn` beside it since
 * v1.0; it stays so for the clients that read it, and MCP and Telegram use the usual order.
 */
export function restEnvelopeOf(r: Refusal): ApiErrorEnvelope {
  if (r.errorCode === "BROWSER_SESSION_YIELDED") return { ok: false, errorCode: r.errorCode, message: r.messageZh ?? r.messageEn, messageEn: r.messageEn, ...r.details };
  return { ok: false, errorCode: r.errorCode, message: r.messageEn, ...(r.messageZh !== null ? { messageZh: r.messageZh } : {}), ...r.details };
}
