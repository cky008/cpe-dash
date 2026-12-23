import type { AccessControlSnapshot, AvoidanceBroadcastPayload, GlobalTelemetrySnapshot, RedialStatus, RouterSettingsSnapshot, SchedulerStatusSnapshot, SettingWrite } from "../../../src/api-contract.ts";
import { REDIAL_SHOWN_MS, settleRedial } from "../../../src/write-effect.ts";
import type { MessageKey } from "../i18n/zh-CN.ts";
import { writeState } from "./device-access-view.ts";

/**
 * Why the controls drawer cannot change the router right now, if it cannot: the daemon would refuse
 * every write (or could not send it), so the drawer says so above its controls and turns them off
 * instead of letting a confirmation be gone through for nothing. The first reason that holds wins,
 * in the order the daemon checks them.
 */
export type ControlsBlock = "breaker" | "peer_standby" | "paused" | "yielded" | "unreachable";

export function controlsBlock(scheduler: SchedulerStatusSnapshot | null, avoidance: AvoidanceBroadcastPayload | null): ControlsBlock | null {
  if (scheduler?.circuitBreaker.tripped) return "breaker";
  if (scheduler?.peerStandby.active) return "peer_standby";
  if (scheduler?.pause.active) return "paused";
  if (avoidance?.active) return "yielded";
  if (scheduler?.mode === "cpe_unreachable") return "unreachable";
  return null;
}

/** What the drawer says above its controls when the daemon would refuse every write. */
export const BLOCK_TEXT: Record<ControlsBlock, MessageKey> = {
  breaker: "err.breaker",
  peer_standby: "err.peer_standby",
  paused: "ctl.blocked_paused",
  yielded: "err.yielded",
  unreachable: "ctl.blocked_unreachable",
};

/**
 * What to say when a change was not made because the router could not be read first: the daemon answered
 * with the reading it had. The reason it stands back for, where its status names one.
 */
export function notReadText(scheduler: SchedulerStatusSnapshot | null, avoidance: AvoidanceBroadcastPayload | null): MessageKey {
  const block = controlsBlock(scheduler, avoidance);
  return block ? BLOCK_TEXT[block] : "ctl.not_read";
}

/** One line under a control: what is known of its last write. `atMs`: the text names the time of a reading. */
export interface EffectNote {
  key: MessageKey;
  atMs?: number;
  tone: "pending" | "ok" | "warn";
}

const WRITE_TEXT = {
  confirmed: "ctl.write_confirmed",
  unchanged: "ctl.write_unchanged",
  differs: "ctl.write_differs",
  changed_later: "ctl.write_changed_later",
} as const satisfies Record<Exclude<SettingWrite["state"], "unread">, MessageKey>;

/**
 * What the drawer says of a setting's last write, by the readings since. `check`: a reading now could
 * still say more, so one is offered (none is taken right behind the write; the open drawer's own read
 * every quarter of a minute settles it as well). `otherSession`: someone else was logged in before the
 * reading the note goes by.
 */
export function settingWriteNote(write: SettingWrite): EffectNote & { check: boolean; otherSession: boolean } {
  if (write.state === "unread") {
    const key = write.missedRead === "failed" ? "ctl.write_missed" : write.missedRead === "skipped" ? "ctl.write_skipped" : "ctl.write_unread";
    return { key, tone: "pending", check: true, otherSession: false };
  }
  return {
    key: WRITE_TEXT[write.state],
    // A read-back that only said "not this value" was taken in the write's own session
    atMs: write.observedAtMs ?? write.acceptedAtMs,
    tone: write.state === "confirmed" ? "ok" : "warn",
    check: write.state === "unchanged" || write.state === "differs",
    otherSession: write.otherSession === true,
  };
}

/**
 * What turning on the firewall or its MAC filter does to a MAC list the router already holds, which
 * takes effect once both are on. With the list read and its write open, the change carries the list's
 * revision (`reviewed`), and the daemon first checks that nobody it protects would be cut off. It
 * checks the IP and domain lists the change puts in force as well, so with one of those writes closed
 * nothing is carried: the check would refuse the switch itself. `note`: said before the change, from
 * what the console read alone. Whether the daemon checks is not said: on some models it does so unasked.
 */
export function firewallActivation(
  key: "mainSwitch" | "macFilterSwitch",
  firewall: RouterSettingsSnapshot["firewall"],
  access: AccessControlSnapshot | null,
  scheduler: SchedulerStatusSnapshot | null
): { reviewed: { expectedRouter: string; expectedRevision: string } | null; note: { key: MessageKey; count: number } | null } {
  const open = (feature: "firewallMacFilter" | "ipFilter" | "domainFilter"): boolean => ["enabled", "verified"].includes(writeState(scheduler, feature));
  const checkable = (feature: "ipFilter" | "domainFilter"): boolean => open(feature) && scheduler?.device.lanSections?.includes(feature) === true;
  const others = key === "macFilterSwitch" || ((!firewall.ipFilterSwitch || checkable("ipFilter")) && (!firewall.urlFilterSwitch || checkable("domainFilter")));
  const list = access?.firewallMacFilter;
  const reviewed = open("firewallMacFilter") && others && list?.revision && access?.routerRevision ? { expectedRouter: access.routerRevision, expectedRevision: list.revision } : null;
  if (key === "mainSwitch" ? !firewall.macFilterSwitch : !firewall.mainSwitch) return { reviewed, note: null };
  if (!list) return { reviewed, note: { key: "ctl.fw_list_unread", count: 0 } };
  const count = list.entries.filter((entry) => entry.active).length;
  // An allow list without entries leaves nobody online; a deny list without any does nothing
  return { reviewed, note: list.policy === "allow" ? { key: "ctl.fw_list_allow", count } : count > 0 ? { key: "ctl.fw_list_deny", count } : null };
}

/** Turning this switch on can put an IP or URL filter list in force that the router did not show before: worth saying first. */
export function activatesUnseen(key: keyof RouterSettingsSnapshot["firewall"], firewall: RouterSettingsSnapshot["firewall"]): boolean {
  return key === "ipFilterSwitch" || key === "urlFilterSwitch" || (key === "mainSwitch" && (firewall.ipFilterSwitch || firewall.urlFilterSwitch));
}

/**
 * Whether mobile data stands on or off is not known: never read, or changed and not read back. One switch
 * would then only offer the opposite of an old reading, so the drawer offers both ways instead.
 */
export function mobileDataUnsure(settings: RouterSettingsSnapshot | null): boolean {
  return settings === null || (settings.writes ?? []).some((w) => w.setting === "mobileDataEnabled" && w.state === "unread");
}

/**
 * The redial to speak of: the polls' record, or the reply to the redial just asked for until a poll
 * from after it arrives. From then on only the polls count, and they drop it once it is old.
 */
export function shownRedial(telemetry: GlobalTelemetrySnapshot | null, answer: RedialStatus | null): RedialStatus | null {
  const polled = telemetry?.redial ?? null;
  if (!answer || (polled && polled.requestedAtMs >= answer.requestedAtMs)) return polled;
  return telemetry && telemetry.capturedAtMs > answer.requestedAtMs ? polled : answer;
}

const UNCONFIRMED_TEXT = {
  still_connected: "ctl.redial_still",
  no_sample: "ctl.redial_no_sample",
  no_evidence: "ctl.redial_no_evidence",
  other_change: "ctl.redial_other",
} as const satisfies Record<NonNullable<RedialStatus["reason"]>, MessageKey>;

/** When this page first saw a redial, by its own clock: the daemon's may stand elsewhere. */
export interface RedialSeen {
  requestedAtMs: number;
  atMs: number;
}

export function redialSeen(redial: RedialStatus, seen: RedialSeen | null, nowMs: number): RedialSeen {
  return seen?.requestedAtMs === redial.requestedAtMs ? seen : { requestedAtMs: redial.requestedAtMs, atMs: nowMs };
}

/**
 * The redial as time leaves it on a page no poll reaches: the watch ends after its window, and the result
 * goes once it is old, both counted from when the page first saw it.
 */
export function agedRedial(redial: RedialStatus, seen: RedialSeen, nowMs: number): RedialStatus | null {
  const elapsedMs = Math.max(0, nowMs - seen.atMs);
  return elapsedMs > REDIAL_SHOWN_MS ? null : settleRedial(redial, redial.requestedAtMs + elapsedMs);
}

/** What is said of a redial's effect; `link`: whether the newest poll found the connection up, where the effect does not say. */
export interface RedialNote extends EffectNote {
  link?: EffectNote;
  selfHeal: boolean;
}

/** What the drawer says of a redial: accepted is one thing, a drop and a return seen by the polls another. */
export function redialNote(redial: RedialStatus): RedialNote {
  const selfHeal = redial.source === "self_heal";
  if (redial.effect === "observed") {
    return redial.recoveredAtMs === null ? { key: "ctl.redial_down", tone: "warn", selfHeal } : { key: "ctl.redial_back", atMs: redial.recoveredAtMs, tone: "ok", selfHeal };
  }
  const base = redial.effect === "watching" ? { key: "ctl.redial_watching", tone: "pending" } as const : { key: UNCONFIRMED_TEXT[redial.reason ?? "no_evidence"], tone: "warn" } as const;
  const { lastSampleAtMs: last, wan } = redial;
  let link: EffectNote | null = null;
  if (last !== null && wan === "down") link = { key: "ctl.redial_now_down", atMs: last, tone: base.tone };
  // "The connection stayed up" says it already
  else if (last !== null && wan === "up" && redial.reason !== "still_connected" && (redial.recoveredAtMs !== null || redial.effect === "unconfirmed")) {
    link = { key: "ctl.redial_now_up", atMs: redial.recoveredAtMs ?? last, tone: base.tone };
  }
  return { ...base, selfHeal, ...(link ? { link } : {}) };
}
