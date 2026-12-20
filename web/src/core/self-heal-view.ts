import type { GlobalTelemetrySnapshot } from "../../../src/cpe-domain.ts";
import { EXPERIMENT_GUARD_MIN, type SelfHealStatus } from "../../../src/self-heal-status.ts";
import type { MessageKey } from "../i18n/zh-CN.ts";

type Text = (key: MessageKey, params?: Record<string, string | number>) => string;

export type SelfHealTone = "ok" | "pending" | "muted";

export interface SelfHealRow {
  label: string;
  value: string;
  tone: SelfHealTone;
}

/**
 * What WAN self-healing will do next, as rows for the controls drawer: the lock rollback (its window,
 * or the lock it is watching) and the automatic redial (the day's budget, the next allowed redial).
 * `clock` formats a time of day; nothing is shown before the daemon has said.
 */
export function selfHealRows(status: SelfHealStatus | null, t: Text, clock: (ms: number) => string): SelfHealRow[] {
  if (!status) return [];
  const { lockRollback: lock, reconnect } = status;
  const at = (iso: string): string => clock(Date.parse(iso));

  // A watch shows with the rollback off too: on a router nobody verified, every lock is watched
  let lockRow: SelfHealRow;
  if (lock.watch === null && lock.afterMin === null) lockRow = { label: t("heal.lock"), value: t("heal.off"), tone: "muted" };
  else if (lock.watch === null) lockRow = { label: t("heal.lock"), value: t("heal.lock_armed", { min: lock.afterMin ?? 0 }), tone: "ok" };
  else if (lock.watch.wanUpSinceIso === null) {
    const key = lock.watch.undo === "restore" ? "heal.lock_watching_restore" : "heal.lock_watching";
    lockRow = { label: t("heal.lock"), value: t(key, { deadline: at(lock.watch.deadlineIso) }), tone: "pending" };
  }
  else lockRow = { label: t("heal.lock"), value: t("heal.lock_confirming", { since: at(lock.watch.wanUpSinceIso) }), tone: "pending" };

  let redialRow: SelfHealRow;
  if (reconnect.afterMin === null) redialRow = { label: t("heal.redial"), value: t("heal.off"), tone: "muted" };
  else {
    const parts = [t("heal.redial_armed", { min: reconnect.afterMin, count: reconnect.redialsLast24h, max: reconnect.maxPer24h })];
    if (reconnect.wanDownSinceIso) parts.push(t("heal.redial_down", { since: at(reconnect.wanDownSinceIso) }));
    if (reconnect.nextAllowedAtIso) parts.push(t("heal.redial_next", { at: at(reconnect.nextAllowedAtIso) }));
    redialRow = { label: t("heal.redial"), value: parts.join(" · "), tone: reconnect.redialsLast24h >= reconnect.maxPer24h ? "pending" : "ok" };
  }
  return [lockRow, redialRow];
}

/**
 * Whether the router says if it is connected: a reading without a connection state (a Pinsu router, or
 * a firmware that does not answer the call it is read with) means no rollback can see an outage. Before
 * the first reading, taken as yes.
 */
export function reportsConnection(telemetry: Pick<GlobalTelemetrySnapshot, "device"> | null): boolean {
  return telemetry === null || telemetry.device.connectionStatus !== "";
}

/**
 * The line a lock confirmation adds: what happens if the lock cuts the WAN (`null` before the daemon
 * said); on a router that does not say whether it is connected, that nothing undoes it. `guarded`: a
 * router whose every lock is watched whatever the rollback setting (`locksGuarded`).
 */
export function lockRollbackNote(status: SelfHealStatus | null, t: Text, telemetry: Pick<GlobalTelemetrySnapshot, "device"> | null = null, guarded = false): string | null {
  if (!reportsConnection(telemetry)) return t("heal.note_blind");
  if (guarded) return t("heal.note_guard", { min: Math.max(EXPERIMENT_GUARD_MIN, status?.lockRollback.afterMin ?? 0) });
  if (!status) return null;
  return status.lockRollback.afterMin === null ? t("heal.note_off") : t("heal.note_on", { min: status.lockRollback.afterMin });
}
