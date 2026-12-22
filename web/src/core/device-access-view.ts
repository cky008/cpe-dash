import { hasFeatureReports } from "../../../src/firmware.ts";
import type { WriteReason } from "../../../src/device-states.ts";
import type { ReadSection, SchedulerStatusSnapshot, WriteFeature, WriteFeatureState, WriteResultRecord } from "../../../src/api-contract.ts";

/**
 * What the console offers for the router it watches, decided without the DOM from
 * `schedulerStatus.device`: on a model FengSui was not verified on, the writes FengSui implements
 * for it are open (as experimental writes) unless their owner turned them off, and a section the
 * model turned out not to provide shows as such instead of waiting for data. The daemon enforces
 * both on its side; this only keeps the console from offering what it would refuse.
 */

/** The model of a router nobody verified, as the daemon shows it (`?` when it is not plain text); `null` on a verified or unknown one. */
export function unverifiedModel(scheduler: SchedulerStatusSnapshot | null): string | null {
  return scheduler?.device.writes === "experimental" ? (scheduler.device.model ?? "?") : null;
}

/**
 * Every lock on this router is watched and undone if the internet stays down, whatever the rollback
 * setting says: a model nobody verified, or another brand (each of whose locks is experimental).
 */
export function locksGuarded(scheduler: SchedulerStatusSnapshot | null): boolean {
  if (!scheduler) return false;
  return scheduler.device.writes === "experimental" || (scheduler.device.family ?? "huawei") !== "huawei";
}

/** Generic HiLink restores only the LTE band mask, even on a model with a verified band lock. */
export function unlockTextKeys(scheduler: SchedulerStatusSnapshot | null) {
  // Another HiLink model unlocks the LTE bands, and everything on its lock-freq where it has one
  return scheduler?.device.writes === "experimental" && (scheduler.device.family ?? "huawei") === "huawei" && (scheduler.device.lockRats?.length ?? 0) === 0
    ? { label: "ctl.unlock_lte", title: "ctl.unlock_lte_title", body: "ctl.unlock_lte_body" } as const
    : { label: "ctl.unlock_all", title: "ctl.unlock_title", body: "ctl.unlock_body" } as const;
}

/** A partial hardware report changes the wording, never the controls or the model's write permissions. */
export function hasReportedFeatures(scheduler: SchedulerStatusSnapshot | null): boolean {
  const device = scheduler?.device;
  return device?.verification === "unverified-model" && hasFeatureReports(device.family, device.model);
}

/** Reports settled every feature FengSui does on this model: the console calls it verified, and it is still written as its brand is. */
export function reportVerified(scheduler: SchedulerStatusSnapshot | null): boolean {
  return scheduler?.device.verification === "report-verified";
}

/** A read section this model turned out not to provide, with the router's code when it gave one. */
export function unavailableSection(scheduler: SchedulerStatusSnapshot | null, section: ReadSection): { code: string | null } | null {
  const read = scheduler?.device.reads[section];
  return read?.state === "unavailable" ? { code: read.code } : null;
}

/** `v1.6.0 · H168-383`: the version with the model the daemon goes by, when it knows one. */
export function versionLabel(version: string, scheduler: SchedulerStatusSnapshot | null): string {
  const model = scheduler?.device.model;
  return model ? `v${version} · ${model}` : `v${version}`;
}

/** What a write is on the router; `unknown` before the daemon names a model. */
export function writeState(scheduler: SchedulerStatusSnapshot | null, feature: WriteFeature): WriteFeatureState {
  return scheduler?.device.features?.[feature] ?? "unknown";
}

/** What a state alone says, for a status without reasons. */
const STATE_REASONS: Readonly<Record<WriteFeatureState, WriteReason>> = {
  verified: "open",
  enabled: "open",
  disabled: "disabled",
  unsupported: "unsupported",
  not_implemented: "not_implemented",
  unknown: "unknown",
};

/** Why a write is in its state, as the daemon explains it. The controls go by `writeState`, never by this. */
export function writeReason(scheduler: SchedulerStatusSnapshot | null, feature: WriteFeature): WriteReason {
  return scheduler?.device.writeReasons?.[feature] ?? STATE_REASONS[writeState(scheduler, feature)];
}

/** The writes FengSui has for this router's brand but keeps closed on this verified model, in the daemon's order. */
export function notOpenWrites(scheduler: SchedulerStatusSnapshot | null): WriteFeature[] {
  const reasons = scheduler?.device.writeReasons;
  return reasons ? (Object.keys(reasons) as WriteFeature[]).filter((feature) => reasons[feature] === "not_open") : [];
}

/** The server offers a local editor only for an unambiguous row. A
 * disabled native write must never silently become a local one. */
export function canEditNickname(scheduler: SchedulerStatusSnapshot | null, local: boolean): boolean {
  const state = writeState(scheduler, "deviceNickname");
  return local ? state !== "disabled" : canWrite(scheduler, "deviceNickname");
}

/** A readable list can still be active after its owner disables edits. */
export function firewallEditor(scheduler: SchedulerStatusSnapshot | null): "local" | "disabled" | "router" {
  const state = writeState(scheduler, "firewallMacFilter");
  return state === "enabled" || state === "verified" ? "local" : state === "disabled" ? "disabled" : "router";
}

/** The console may offer this write: verified, open as an experimental write, or no model yet (the daemon checks it then). */
export function canWrite(scheduler: SchedulerStatusSnapshot | null, feature: WriteFeature): boolean {
  const state = writeState(scheduler, feature);
  return state === "verified" || state === "enabled" || state === "unknown";
}

/**
 * The writes open on a router of a model nobody verified, in the daemon's order: the experimental ones,
 * and those someone verified on this model (`VERIFIED_FEATURES`), which stay open the same way.
 */
export function experimentalWrites(scheduler: SchedulerStatusSnapshot | null): WriteFeature[] {
  const features = scheduler?.device.writes === "experimental" ? scheduler.device.features : undefined;
  return features ? (Object.keys(features) as WriteFeature[]).filter((feature) => features[feature] === "enabled" || features[feature] === "verified") : [];
}

/**
 * The writes open on a verified model (the H168-383), in the daemon's order: all are verified ones,
 * the cellular settings only where they were checked on it in person (`VERIFIED_FEATURES`).
 */
export function verifiedWrites(scheduler: SchedulerStatusSnapshot | null): WriteFeature[] {
  const features = scheduler?.device.writes === "allowed" ? scheduler.device.features : undefined;
  return features ? (Object.keys(features) as WriteFeature[]).filter((feature) => features[feature] === "verified") : [];
}

/** A write's confirmation says it was never checked on a real router: an open write nobody verified on this model. */
export function unconfirmedWrite(scheduler: SchedulerStatusSnapshot | null, features: ReadonlyArray<WriteFeature>): boolean {
  return features.some((feature) => writeState(scheduler, feature) === "enabled");
}

/** Every write feature with its state, for the Device tab of a model nobody verified (empty otherwise). */
export function experimentalOffer(scheduler: SchedulerStatusSnapshot | null): Array<{ feature: WriteFeature; state: WriteFeatureState }> {
  const features = scheduler?.device.writes === "experimental" ? scheduler.device.features : undefined;
  return features ? (Object.keys(features) as WriteFeature[]).map((feature) => ({ feature, state: features[feature] })) : [];
}

/** A write its owner can turn off or back on: one FengSui implements for this router, on a model nobody verified. */
export function hasSwitch(scheduler: SchedulerStatusSnapshot | null, feature: WriteFeature): boolean {
  if (scheduler?.device.writes !== "experimental") return false;
  const state = writeState(scheduler, feature);
  return state === "enabled" || state === "disabled" || state === "verified";
}

/** How a write result's read-back reads in the console: its tone and the outcome to name. */
export function readbackTone(result: Pick<WriteResultRecord, "outcome" | "readback">): "success" | "warning" | "error" | "info" {
  if (result.outcome === "failed") return "error";
  if (result.readback === "match" || result.readback === "accepted") return "success";
  if (result.readback === "mismatch") return "warning";
  return "info";
}
