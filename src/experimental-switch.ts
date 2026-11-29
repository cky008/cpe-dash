import type { ConsoleSettings, WriteSwitcher } from "./console-settings.ts";
import { type DeviceAccess, type WriteFeatureState } from "./device-access.ts";
import { WRITE_FEATURES, type WriteFeature } from "./features.ts";

export type ExperimentalSwitchResult =
  | { ok: true; detail: string }
  | { ok: false; errorCode: "VALIDATION_ERROR"; message: string; detail: null }
  | { ok: false; errorCode: "EXPERIMENTAL_UNAVAILABLE"; message: string; detail: string; state: WriteFeatureState }
  | { ok: false; errorCode: "EXPERIMENTAL_OWNER_SWITCH"; message: string; detail: string };

/**
 * Turn one experimental write off, or back on, for the console and for AI agents alike. On a model
 * nobody verified, the writes FengSui implements for the router are on by default; this is the
 * switch per write, kept for the model it was turned off on. Only a write that is open there or was
 * turned off has one: a write FengSui does not implement for this router, or one the router lacks
 * what it needs for, stays refused whatever is asked, and a verified model has no switches. The
 * write gate sees the change at once; the caller audits `detail`. An AI agent (`by: "agent"`) turns
 * back on only a write an agent turned off: one the owner turned off stays off until the owner turns
 * it on. No dependencies beyond the parts it uses: the online demo turns its writes off and on with it too.
 */
export function switchExperimentalWrite(
  settings: Pick<ConsoleSettings, "disabledWrites" | "disableWrite" | "enableWrite" | "mayEnableWrite">,
  device: Pick<DeviceAccess, "current" | "setDisabledWrites" | "snapshot" | "writeState" | "writes">,
  request: { feature: unknown; enabled: unknown },
  by: WriteSwitcher = "owner"
): ExperimentalSwitchResult {
  const { feature, enabled } = request;
  if (typeof feature !== "string" || !(WRITE_FEATURES as ReadonlyArray<string>).includes(feature)) {
    return { ok: false, errorCode: "VALIDATION_ERROR", message: `"feature" must be one of ${WRITE_FEATURES.join(", ")}`, detail: null };
  }
  if (typeof enabled !== "boolean") return { ok: false, errorCode: "VALIDATION_ERROR", message: '"enabled" must be true or false', detail: null };
  const state = device.writeState(feature as WriteFeature);
  const current = device.current?.model;
  const switchable = device.writes === "experimental" && (state === "enabled" || state === "disabled" || state === "verified");
  if (!current || !switchable) {
    return { ok: false, errorCode: "EXPERIMENTAL_UNAVAILABLE", message: `${feature} has no switch on this router (${state})`, detail: `${feature} ${enabled ? "on" : "off"}: ${state}`, state };
  }
  const model = device.snapshot().model ?? "?";
  if (enabled && !settings.mayEnableWrite(current, feature, by)) {
    return { ok: false, errorCode: "EXPERIMENTAL_OWNER_SWITCH", message: `The owner turned ${feature} off in the console: only they can turn it back on there`, detail: `${feature} on for ${model}: turned off by the owner` };
  }
  const changed = enabled ? settings.enableWrite(current, feature) : settings.disableWrite(current, feature as WriteFeature, by);
  device.setDisabledWrites(settings.disabledWrites);
  return { ok: true, detail: `${feature} ${enabled ? "on" : "off"} for ${model}${changed ? "" : enabled ? " (was on)" : " (was off)"}` };
}
