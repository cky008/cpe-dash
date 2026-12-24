import type { GlobalTelemetrySnapshot } from "../../../src/cpe-domain.ts";
import { EXPERIMENT_GUARD_MIN, type SelfHealStatus, type SettingWatchOutcome } from "../../../src/self-heal-status.ts";
import type { MessageKey } from "../i18n/zh-CN.ts";

type Text = (key: MessageKey, params?: Record<string, string | number>) => string;

export type SelfHealTone = "ok" | "pending" | "muted";

export interface SelfHealRow {
  label: string;
  value: string;
  tone: SelfHealTone;
}

/** How long the drawer goes on saying how the watch of a changed setting ended. */
export const SETTING_END_SHOWN_MS = 24 * 60 * 60_000;

const END_TONE: Readonly<Record<SettingWatchOutcome, SelfHealTone>> = { kept: "ok", restored: "pending", failed: "pending", no_previous: "pending", no_status: "pending", stopped: "muted" };

/** The watches of changed settings: those open, then how the last one of each setting ended. They run with self-healing off too. */
function settingRows(status: SelfHealStatus, t: Text, at: (iso: string) => string, reports: boolean, nowMs: number): SelfHealRow[] {
  const label = t("heal.setting");
  const open = (status.settings?.watching ?? []).map((watch): SelfHealRow => {
    const setting = t(`heal.setting_name_${watch.kind}`);
    if (watch.wanUpSinceIso !== null) return { label, value: t("heal.setting_confirming", { setting, since: at(watch.wanUpSinceIso) }), tone: "pending" };
    // Nothing is put back on a router that does not say it is offline, nor without an earlier value
    if (!reports) return { label, value: t("heal.setting_no_status", { setting }), tone: "pending" };
    return { label, value: watch.restorable ? t("heal.setting_watching", { setting, deadline: at(watch.deadlineIso) }) : t("heal.setting_blind", { setting }), tone: "pending" };
  });
  const ended = (status.settings?.ended ?? [])
    .filter((end) => nowMs - Date.parse(end.endedAtIso) < SETTING_END_SHOWN_MS)
    .map((end): SelfHealRow => ({ label, value: t(end.unconfirmed ? "heal.setting_restore_unconfirmed" : `heal.setting_${end.outcome}`, { setting: t(`heal.setting_name_${end.kind}`) }), tone: END_TONE[end.outcome] }));
  return [...open, ...ended];
}

/**
 * What WAN self-healing will do next, as rows for the controls drawer: the lock rollback (its window,
 * or the lock it is watching), the watches of changed settings, and the automatic redial (the day's
 * budget, the next allowed redial). `clock` formats a time of day; nothing is shown before the daemon has said.
 */
export function selfHealRows(
  status: SelfHealStatus | null, t: Text, clock: (ms: number) => string,
  telemetry: Pick<GlobalTelemetrySnapshot, "device"> | null = null, guarded = false, nowMs = Date.now()
): SelfHealRow[] {
  if (!status) return [];
  const { lockRollback: lock, reconnect } = status;
  const at = (iso: string): string => clock(Date.parse(iso));

  // A watch shows with the rollback off too: on a router nobody verified, every lock is watched
  let lockRow: SelfHealRow;
  if (lock.watch === null && !guarded && lock.afterMin === null) lockRow = { label: t("heal.lock"), value: t("heal.off"), tone: "muted" };
  else if (!reportsConnection(telemetry) && !lock.probeEnabled) lockRow = { label: t("heal.lock"), value: t("heal.note_blind"), tone: "pending" };
  else if (lock.watch === null && guarded) lockRow = { label: t("heal.lock"), value: lockRollbackNote(status, t, telemetry, true)!, tone: "ok" };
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
  const settings = settingRows(status, t, at, reportsConnection(telemetry), nowMs);
  const probe = lock.watch?.probe;
  if (!probe) return [lockRow, ...settings, redialRow];
  const value = probe.pending ? t("heal.checking") : probe.failures > 0
    ? t("heal.check_failed", { n: probe.failures })
    : t("heal.check_ok", { time: at(probe.checkedAtIso) });
  return [lockRow, { label: t("heal.check"), value, tone: probe.pending || probe.failures ? "pending" : "ok" }, ...settings, redialRow];
}

/**
 * Whether the router says if it is connected: a reading without a connection state (a
 * firmware that does not report one, or does not answer the call it is read with) may need host checks during a lock
 * watch. Before the first reading, taken as yes.
 */
export function reportsConnection(telemetry: Pick<GlobalTelemetrySnapshot, "device"> | null): boolean {
  return telemetry === null || (!telemetry.device.connectionInferred && telemetry.device.connectionStatus !== "");
}

/**
 * The line a lock confirmation adds: what happens if the lock cuts the WAN (`null` before the daemon
 * said), including whether FengSui can check with its own network. `guarded`: a
 * router whose every lock is watched whatever the rollback setting (`locksGuarded`).
 */
export function lockRollbackNote(status: SelfHealStatus | null, t: Text, telemetry: Pick<GlobalTelemetrySnapshot, "device"> | null = null, guarded = false): string | null {
  const min = status?.lockRollback.afterMin;
  const check = (guarded || min) && status?.lockRollback.probeEnabled;
  if (!reportsConnection(telemetry) && !check) return t("heal.note_blind");
  const extra = check ? " " + t("heal.note_check") : "";
  if (guarded) return t("heal.note_guard", { min: Math.max(EXPERIMENT_GUARD_MIN, min ?? 0) }) + extra;
  if (!status) return null;
  return min ? t("heal.note_on", { min }) + extra : t("heal.note_off");
}
