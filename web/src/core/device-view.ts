import type {
  DeviceIdentity,
  DeviceProfileResponse,
  DeviceProfile,
  DeviceReport,
  EndpointProbe,
  EndpointState,
  FeatureCapability,
  ProbeOrigin,
  ReadSection,
  ReadState,
  ReadbackOutcome,
  ReadbackReason,
  WriteAccess,
  WriteFeatureState,
  WriteResultRecord,
} from "../../../src/api-contract.ts";
import type { DeviceSupportRow, SupportMark } from "../../../src/device-catalog.ts";
import { RESTORE_FORM } from "../../../src/device-access.ts";
import type { WriteFormResult, WriteReason } from "../../../src/device-states.ts";
import type { BuildInfo } from "../../../src/version.ts";
import { deviceIssueUrl } from "../../../src/feedback.ts";
import type { DeviceFeature } from "../../../src/features.ts";
import { unnamedModel } from "../../../src/router-family.ts";
import { EXPERIMENT_GUARD_MIN } from "../../../src/self-heal-status.ts";
import type { SettingsTextKey } from "../i18n/settings.ts";
import { type NoticeTone, schemeText } from "./console-view.ts";
import { formatAgo, formatClock } from "./format.ts";
import { DOCS_SITE } from "./help.ts";
import type { Locale } from "./i18n.ts";

/**
 * What the settings dialog's Device tab decides without the DOM: the verification notice, how the
 * login, the time of identification and each state read, and the device report's file.
 */

type Text = (key: SettingsTextKey, params?: Record<string, string | number>) => string;

/**
 * The console's name of a feature: the settings dictionary's `feature_<name>` line, in each language.
 * There is no table to keep: a feature registered without its two lines fails the typecheck here.
 */
export function featureKey(feature: DeviceFeature): SettingsTextKey {
  return `feature_${feature}`;
}

export const STATE_KEYS: Readonly<Record<EndpointState, SettingsTextKey>> = {
  supported: "state_supported",
  unsupported: "state_unsupported",
  restricted: "state_restricted",
  unknown: "state_unknown",
};

/**
 * What the verified model's feature list says of a feature: tested on it, not there, or a reading nobody
 * checked. A write goes by its own state first (`write`): experimental ones are on unless turned off.
 */
export function deviceFeatureKey(capability: FeatureCapability, write?: { state: WriteFeatureState; reason: WriteReason }): SettingsTextKey {
  if (write?.state === "enabled") return "capability_experimental";
  if (write?.state === "disabled") return "exp_state_disabled";
  if (capability.source === "verified" || write?.state === "verified") return "source_verified";
  if (write?.state === "unknown") return "capability_unidentified";
  if (write?.reason === "insufficient") return "state_unknown";
  if (write?.reason === "unsupported") return "state_unsupported";
  if (write?.reason === "not_implemented") return "capability_not_implemented";
  return capability.state === "unknown" ? "capability_not_verified" : STATE_KEYS[capability.state];
}

/** The read sections, in the order the Device tab lists them. */
export const SECTION_KEYS: Readonly<Record<ReadSection, SettingsTextKey>> = {
  telemetry: "section_telemetry",
  neighbors: "section_neighbors",
  topology: "section_topology",
  settings: "section_settings",
  accessControl: "section_access",
  sms: "section_sms",
  routerLog: "feature_routerLog",
  upnpMappings: "feature_upnpMappings",
};

export const READ_STATE_KEYS: Readonly<Record<ReadState, SettingsTextKey>> = {
  verified: "read_verified",
  available: "read_available",
  unavailable: "read_unavailable",
  unknown: "read_unknown",
};

/** Whether FengSui writes to this router, by how many writes are open there (`partial`: only some of them verified). */
export function writesText(writes: WriteAccess, open: number, t: Text, byReports = false, partial = false): string {
  if (writes === "allowed" && !partial) return t("access_writes_allowed");
  if (writes === "unknown") return t("access_writes_unknown");
  if (open === 0) return t("access_writes_none");
  return t(byReports ? "access_writes_report_verified" : partial ? "access_writes_partial" : "access_writes_experimental", { count: open });
}

/** What each write is on the router, as the experimental writes list names it. */
export const WRITE_STATE_KEYS: Readonly<Record<WriteFeatureState, SettingsTextKey>> = {
  verified: "exp_state_verified",
  enabled: "exp_state_enabled",
  disabled: "exp_state_disabled",
  unsupported: "exp_state_unsupported",
  not_implemented: "exp_state_not_implemented",
  unknown: "exp_state_unknown",
};

/** The same with the daemon's reason: the gate's `unsupported` and `not_implemented` each stand for two different things. */
export function writeStateKey(state: WriteFeatureState, reason: WriteReason): SettingsTextKey {
  if (state === "unsupported" && reason === "insufficient") return "exp_state_insufficient";
  if (state === "not_implemented" && reason === "unsupported") return "exp_state_unsupported";
  return WRITE_STATE_KEYS[state];
}

export const READBACK_KEYS: Readonly<Record<ReadbackOutcome, SettingsTextKey>> = {
  match: "exp_readback_match",
  mismatch: "exp_readback_mismatch",
  unknown: "exp_readback_unknown",
  pending: "exp_readback_pending",
  accepted: "exp_readback_accepted",
  none: "exp_readback_none",
};

export const REASON_KEYS: Readonly<Record<ReadbackReason, SettingsTextKey>> = {
  differs: "exp_reason_differs",
  unreadable: "exp_reason_unreadable",
  send_failed: "exp_reason_send_failed",
  send_unconfirmed: "exp_reason_send_unconfirmed",
  no_change: "exp_reason_no_change",
  unclear_change: "exp_reason_unclear_change",
  no_restart: "exp_reason_no_restart",
  no_evidence: "exp_reason_no_evidence",
};

/**
 * What a write's switch covers beyond its own name, as the gate files the actions under it: every
 * SMS write (send, mark read, delete), and the unlock or redial FengSui does on its own (R3-11).
 * Shown under the switch, so turning one off is an informed choice too. `null`: nothing more to say.
 */
const SWITCH_SCOPE_KEYS: Readonly<Partial<Record<DeviceFeature, SettingsTextKey>>> = {
  bandLock: "exp_scope_bandLock",
  cellLock: "exp_scope_cellLock",
  reboot: "exp_scope_reboot",
  reconnect: "exp_scope_reconnect",
  neighborScan: "exp_scope_neighborScan",
  securitySwitches: "exp_scope_securitySwitches",
  wifi: "exp_scope_wifi",
  antenna: "exp_scope_antenna",
  deviceNickname: "exp_scope_deviceNickname",
  dhcpReservation: "exp_scope_dhcpReservation",
  ipFilter: "exp_scope_ipFilter",
  domainFilter: "exp_scope_domainFilter",
  portForward: "exp_scope_portForward",
  sipAlg: "exp_scope_sipAlg",
  firewallMacFilter: "exp_scope_firewallMacFilter",
  accessControl: "exp_scope_accessControl",
  smsWrite: "exp_scope_smsWrite",
  networkMode: "exp_scope_networkMode",
  operatorSelect: "exp_scope_operatorSelect",
  simSlot: "exp_scope_simSlot",
  simPin: "exp_scope_simPin",
  airplaneSwitch: "exp_scope_airplaneSwitch",
  roaming: "exp_scope_roaming",
  apn: "exp_scope_apn",
  dataLimit: "exp_scope_dataLimit",
  trafficReset: "exp_scope_trafficReset",
  ussd: "exp_scope_ussd",
};

export function switchScope(feature: DeviceFeature, t: Text, afterMin?: number | null): string | null {
  const key = SWITCH_SCOPE_KEYS[feature];
  if (!key) return null;
  if (feature === "bandLock" || feature === "cellLock") {
    return t(key, { min: Math.max(EXPERIMENT_GUARD_MIN, afterMin ?? 0) });
  }
  return t(key);
}

export const FORM_RESULT_KEYS: Readonly<Record<WriteFormResult, SettingsTextKey>> = {
  applied: "exp_form_applied",
  refused: "exp_form_refused",
  no_effect: "exp_form_no_effect",
  differs: "exp_form_differs",
  unknown: "exp_form_unknown",
};

/**
 * The written forms a write went through, in the order sent, each with how it ended and the router's code
 * (`mask refused (-1) / decimal took effect`). Empty for a write that has one form: nothing to tell apart.
 */
export function writeFormsText(result: Pick<WriteResultRecord, "forms">, t: Text): string {
  if (!result.forms || result.forms.length === 0) return "";
  const forms = result.forms
    .map((attempt) => {
      const name = attempt.form === RESTORE_FORM ? t("exp_form_restore") : attempt.form;
      return `${name} ${t(FORM_RESULT_KEYS[attempt.result])}${attempt.code ? ` (${attempt.code})` : ""}`;
    })
    .join(" / ");
  return t("exp_forms", { forms });
}

/** One write result's detail line: when, the endpoints it posted to, the router's code, why the read-back was not a match, and the written forms tried. */
export function writeResultDetail(result: WriteResultRecord, nowMs: number, locale: Locale, t: Text): string {
  return [
    formatAgo(Date.parse(result.atIso), nowMs, locale),
    result.endpoints.map((endpoint) => `POST ${endpoint}`).join(", "),
    result.code ? t("exp_code", { code: result.code }) : "",
    result.reason ? t(REASON_KEYS[result.reason]) : "",
    writeFormsText(result, t),
  ]
    .filter(Boolean)
    .join(" · ");
}

export function readText(read: { state: ReadState; code: string | null }, t: Text): string {
  const state = t(READ_STATE_KEYS[read.state]);
  return read.code ? `${state} · ${read.code}` : state;
}

const ORIGIN_KEYS: Readonly<Record<ProbeOrigin, SettingsTextKey>> = {
  startup: "origin_startup",
  "connection-test": "origin_connection_test",
};

/** The notice the tab opens with, from the profile's verification (`null`: not identified yet). */
export function verificationNotice(
  profile: DeviceProfile | null,
  verified: ReadonlyArray<{ model: string; softwareVersion: string }>,
  reports: DeviceProfileResponse["verifiedFeatureReports"] = [],
  family?: DeviceSupportRow["family"]
): { key: SettingsTextKey; params: Record<string, string>; tone: NoticeTone } {
  if (!profile) return { key: "device_none", params: {}, tone: "info" };
  const model = profile.identity.model ?? "?";
  const firmware = profile.identity.softwareVersion ?? "?";
  const verifiedLabel = verified.map((entry) => `${entry.model} ${entry.softwareVersion}`).join(", ");
  switch (profile.verification) {
    case "verified":
      return { key: "verification_verified", params: { model, firmware }, tone: "success" };
    case "new-firmware":
      return { key: "verification_new_firmware", params: { model, firmware, verified: verifiedLabel }, tone: "pending" };
    case "report-verified":
      return { key: "verification_report_verified", params: { model }, tone: "success" };
    case "unverified-model": {
      const known = reports.filter(row => row.family === family && row.model === model);
      const report = known.find(row => row.softwareVersion === firmware) ?? known.at(-1);
      if (report) return {
        key: "verification_partial",
        params: { model, build: report.softwareVersion, count: String(report.features.length), issue: String(report.issue) },
        tone: "pending",
      };
      return { key: "verification_unverified_model", params: { model, verified: verifiedLabel }, tone: "pending" };
    }
    default:
      return { key: "verification_unknown", params: {}, tone: "info" };
  }
}

/** The login scheme, with the `password_type` the router reported. */
export function loginText(identity: DeviceIdentity, t: Text): string {
  const scheme = schemeText(identity.loginScheme, t);
  return identity.passwordType === null ? scheme : t("login_with_type", { scheme, type: identity.passwordType });
}

/** When the router was identified, and whether at the daemon's start or in a connection test. */
export function detectedText(profile: DeviceProfile, nowMs: number, locale: Locale, t: Text): string {
  return t("detected_at", { when: formatAgo(Date.parse(profile.identity.detectedAtIso), nowMs, locale), origin: t(ORIGIN_KEYS[profile.origin]) });
}

/**
 * The three kinds of time in a report, apart: when it was made, when the router was identified, and
 * when each section was last read. What was not read says so instead of borrowing another time.
 */
export function reportTimes(report: DeviceReport, locale: Locale, t: Text): Array<{ label: string; value: string }> {
  const at = (iso: string): string => formatClock(Date.parse(iso), true);
  const reads = report.access?.readAtIso;
  const sections = (Object.keys(SECTION_KEYS) as ReadSection[]).filter((section) => report.access?.reads[section].state !== "unavailable");
  return [
    { label: t("report_generated_at"), value: at(report.generatedAtIso) },
    { label: t("report_identified_at"), value: report.capabilities ? at(report.capabilities.probedAtIso) : t("report_time_none") },
    ...(reads ? [{
      label: t("report_read_at"),
      value: sections.map((section) => `${t(SECTION_KEYS[section])} ${reads[section] ? at(reads[section]) : t("report_time_none")}`).join(locale === "en" ? ", " : "、"),
    }] : []),
  ];
}

/** Which build the daemon runs: `1a2b3c4d5 · 12-22 20:00`; the part it does not know says so. */
export function buildText(build: BuildInfo, t: Text): string {
  if (!build.commit && !build.builtAtIso) return t("build_unknown");
  return `${build.commit?.slice(0, 9) ?? t("build_unknown")} · ${build.builtAtIso ? formatClock(Date.parse(build.builtAtIso), true) : t("build_unknown")}`;
}

/** An endpoint's state, with the router's error code when it gave one. */
export function endpointText(endpoint: EndpointProbe, t: Text): string {
  const state = t(STATE_KEYS[endpoint.state]);
  return endpoint.code ? `${state} · ${endpoint.code}` : state;
}

/** `B1 B3 B20`, or `null` when the router listed none. */
export function bandText(bands: ReadonlyArray<number> | null): string | null {
  return bands && bands.length > 0 ? bands.map((band) => `B${band}`).join(" ") : null;
}

/** `fengsui-device-report-<model>-<UTC time>.json`; the model keeps only file-safe characters. */
export function reportFileName(report: DeviceReport): string {
  const model = (report.identity?.model ?? "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
  const stamp = report.generatedAtIso.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `fengsui-device-report-${model}-${stamp}.json`;
}

/** The report as the file holds it (and the clipboard gets it): indented JSON. */
/**
 * The report's per-feature lines in three groups, each feature named as the console names it: what the
 * issue form's "What works" and "What does not work" fields can take over.
 */
export function checksSummary(report: Pick<DeviceReport, "checks">, t: Text): Array<{ result: "works" | "failed" | "untested"; text: string; count: number }> {
  const checks = report.checks ?? [];
  const groups = (["works", "failed", "untested"] as const).map((result) => {
    const names = checks.filter((check) => check.result === result).map((check) => t(featureKey(check.feature)));
    return { result, count: names.length, text: names.length > 0 ? `${t(SUMMARY_KEYS[result], { count: names.length })}: ${names.join(", ")}` : t(SUMMARY_KEYS[result], { count: 0 }) };
  });
  return groups;
}

const SUMMARY_KEYS: Readonly<Record<"works" | "failed" | "untested", SettingsTextKey>> = {
  works: "report_summary_works",
  failed: "report_summary_failed",
  untested: "report_summary_untested",
};

export function reportJson(report: DeviceReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

/** The new issue to file the report on, or `null` in the static demo: its report is the demo router's. */
export function reportIssueLink(report: DeviceReport, demo: boolean): string | null {
  return demo ? null : deviceIssueUrl(report.identity);
}

// ── The router's row of the Supported devices table ───────────────────────────

/** The brand's section of Supported devices on the documentation site. */
export function supportDocsUrl(row: Pick<DeviceSupportRow, "section">, locale: Locale): string {
  return `${DOCS_SITE}${locale === "en" ? "en/" : ""}docs/supported-devices/#brand-${row.section}`;
}

/**
 * The sentence over the row: a brand whose routers name no model, which FengSui calls by the brand's
 * name (the table's row of that name), the model's own row, or a model the table does not have yet (a
 * report gets it one).
 */
export function supportIntro(row: Pick<DeviceSupportRow, "family" | "model">): { key: SettingsTextKey; params: Record<string, string> } {
  const name = unnamedModel(row.family);
  if (name !== null && (row.model === null || row.model === name)) return { key: "support_unnamed", params: { name } };
  return row.model !== null ? { key: "support_row", params: { model: row.model } } : { key: "support_unlisted", params: {} };
}

/** The row's modules in the console's language, each with its mark (`""`: FengSui does not do it there yet). */
export function supportCells(row: DeviceSupportRow, locale: Locale): Array<{ label: string; mark: SupportMark }> {
  return row.modules.map((module) => ({ label: locale === "en" ? module.en : module.zh, mark: module.mark }));
}

/** The conditions and notes under the row, in the console's language. */
export function supportNotes(row: DeviceSupportRow, locale: Locale): string[] {
  return row.notes.map((note) => (locale === "en" ? note.en : note.zh));
}

/** What a mark says, for its tooltip and screen readers. */
export const SUPPORT_MARK_KEYS: Readonly<Record<"✓" | "?" | "△" | "—" | "", SettingsTextKey>> = {
  "✓": "support_verified",
  "?": "support_waiting",
  "△": "support_partial",
  "—": "support_none",
  "": "support_not_yet",
};

/** A module's mark in words: one mark, or each feature's in order (`✓/?`). */
export function supportMarkText(mark: SupportMark, t: Text): string {
  return mark
    .split("/")
    .map((part) => t(SUPPORT_MARK_KEYS[part as keyof typeof SUPPORT_MARK_KEYS] ?? "support_not_yet"))
    .join(" / ");
}
