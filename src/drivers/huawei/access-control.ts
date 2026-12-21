import { accessHosts, firewallDenies, isDeviceBlocked } from "../../access-state.ts";
import { versionedLan } from "./security-rules.ts";
import { checkScheduledConflicts, checkScheduledWrite, firewallPosition, wifiPosition } from "../../access-schedule.ts";
import { type AccessControlSnapshot, type AccessRequestContext, type FirewallView, type FirewallResult, type TimeRulesState, type TimeRuleResult, accessGuardFromHosts, onlineHost } from "../../access-control.ts";
import {
  type AccessGuard,
  completeAccessGuard,
  type FirewallChange,
  planFirewallChange,
  sameFirewallTable,
  AccessPlanError,
  type TimeRule,
  type TimeRuleChange,
  type TimeRuleWrite,
  type WifiAccessChange,
  type WifiFilterPlan,
  type WifiWriteResult,
  normalizeMac,
  planTimeRuleChange,
  planWifiAccessChange,
} from "../../access-plan.ts";
import { CpeControlValidationError } from "../../cpe-domain.ts";
import { type WriteCheck, settleCheck } from "../../device-access.ts";
import { FIREWALL_FILTER, UI_CONFIG, parseFirewallMacFilter, buildFirewallMacFilterRequest, TIME_RULES, WIFI_FEATURES, WIFI_FILTER_READ, WIFI_FILTER_WRITE, buildTimeRuleRequest, buildWifiMacFilterRequest, parseTimeRules, parseWifiMacFilter, completeWifiList } from "../../protocols/hilink/access-control.ts";
import type { EphemeralCpeSession } from "../../protocols/hilink/client.ts";
import { parseHostInfoJson } from "../../protocols/hilink/parsers.ts";
import { readTableXml, singleField } from "../../protocols/hilink/table-xml.ts";
import { CpeApiError } from "../../session-errors.ts";

/**
 * Device access control on the H168-383, built on the router's own features (firmware 4.4.0.1,
 * verified against a WebInspector capture and a read-only session; see docs/dev/protocol.md):
 *
 * - Wi-Fi MAC filter: `GET /api/wlan/multi-macfilter-settings-ex` / `POST .../multi-macfilter-settings`.
 *   Writes name SSID `Index` 0 like the router's "Device management" page does.
 * - Internet time rules (parental control): `GET` / `POST /api/timerule/timerule`.
 *
 * Every write is read-modify-write inside one session: read the hosts (to know which device runs
 * FengSui and which device sent the request), read the current state, plan the change with
 * src/access-plan.ts, write, and read back to verify the router applied it. Another HiLink model whose
 * identification found the same endpoints is written with the same requests, given a `WriteCheck`:
 * the read-back is recorded there (a mismatch raises the alert of an experimental write) instead of
 * failing a write the router took. The H168-383's requests are the same either way.
 */

async function optionalGet(session: EphemeralCpeSession, apiPath: string): Promise<string> {
  try {
    return await session.get(apiPath);
  } catch (err) {
    if (err instanceof CpeApiError) return "";
    throw err;
  }
}

/**
 * The guard for one write. A change that can cut a device off fails closed when the host list does
 * not mark the machine running FengSui (`IsLocalDevice`) with a MAC it can protect: a HostInfo that
 * did not parse, came back empty, lacks the mark or marks a host without a valid MAC would otherwise
 * leave nothing protected. Restoring access needs no guard.
 */
async function readGuard(session: EphemeralCpeSession, ctx: AccessRequestContext, canCutOff: boolean): Promise<AccessGuard & { nonWifi: (mac: string) => boolean }> {
  const hosts = parseHostInfoJson(await session.get("/api/system/HostInfo"), { sanitize: false });
  const guard = accessGuardFromHosts(hosts, ctx.requesterIp, ctx.schedule?.originalRequesterIp);
  if ((canCutOff || ctx.schedule) && !completeAccessGuard(guard)) {
    throw new CpeControlValidationError(
      "The router's host list cannot protect the machine running FengSui (IsLocalDevice) and the requester. Nothing was written."
    );
  }
  if (ctx.expectedHost) {
    const live = onlineHost(hosts, ctx.expectedHost.ipv4Address);
    if (!live || normalizeMac(live.macAddress) !== ctx.expectedHost.macAddress) {
      throw new CpeControlValidationError("The device at this address changed. Refresh the connected devices and confirm again.");
    }
  }
  if (ctx.schedule) {
    const { macAddress, layer } = ctx.schedule.target;
    if (guard.protectedDevices.some(d => d.macAddress === macAddress) ||
        (!ctx.schedule.restoring && layer === "wifi" &&
          hosts.some(h => h.active && normalizeMac(h.macAddress) === macAddress && !h.medium.startsWith("WIFI_")))) {
      throw new CpeControlValidationError("Check the scheduled device and its connection");
    }
    const schedule = ctx.schedule;
    const restoring = !!schedule.restoring;
    const other: Partial<Pick<AccessControlSnapshot, "firewallMacFilter" | "wifiMacFilter">> = {};
    if (!restoring && layer === "wifi" && schedule.checkFirewall) other.firewallMacFilter = await readFirewall(session);
    if (!restoring && layer === "firewall") {
      const [xml, features] = await Promise.all([optionalGet(session, WIFI_FILTER_READ), optionalGet(session, WIFI_FEATURES)]);
      const { state } = parseWifiMacFilter(xml, features);
      if (xml && completeWifiList(xml, state)) other.wifiMacFilter = state;
    }
    checkScheduledConflicts(schedule.target, await readTimeRules(session), hosts, restoring, !!schedule.preferNative, other);
  }
  const byMac = accessHosts(hosts);
  const nonWifi = (mac: string) => byMac.get(normalizeMac(mac) ?? "")?.medium.startsWith("WIFI_") === false;
  return { ...guard, nonWifi, restoreSlots: ctx.restoreSlots?.() };
}

/**
 * The read-back after a write: on the H168-383 (no `check`) a failed read fails the write as before;
 * on another model it is recorded as unknown, and `null` says so.
 */
async function readBackOrNull(session: EphemeralCpeSession, apiPath: string, check: WriteCheck | undefined): Promise<string | null> {
  if (!check) return await session.get(apiPath);
  try {
    return await session.get(apiPath);
  } catch {
    settleCheck(check, null);
    return null;
  }
}

/** Changes that only let devices back on: unblock, filter off. */
function restoresAccessOnly(change: WifiAccessChange): boolean {
  return change.kind === "unblock" || (change.kind === "mode" && change.mode === "off");
}

function asValidationError(err: unknown): unknown {
  return err instanceof AccessPlanError ? new CpeControlValidationError(err.message) : err;
}

function checkRevision(ctx: AccessRequestContext, current: { revision?: string }): void {
  if (ctx.expectedRevision !== undefined && ctx.expectedRevision !== current.revision) {
    throw new CpeControlValidationError("The access list or schedule changed. Refresh access control before editing.");
  }
}

function firewallVersion(session: EphemeralCpeSession, table: FirewallView) {
  // A dormant list and the same list in force have different effects.
  const { policy, entries, mainSwitch, macFilterSwitch } = table;
  const { revision } = versionedLan(session, "access/firewall", { policy, entries, mainSwitch, macFilterSwitch });
  return { ...table, revision };
}

async function readFirewall(session: EphemeralCpeSession): Promise<FirewallView | null> {
  const [xml, config, switches] = await Promise.all([
    optionalGet(session, FIREWALL_FILTER),
    optionalGet(session, UI_CONFIG),
    optionalGet(session, "/api/security/firewall-switch"),
  ]);
  const table = parseFirewallMacFilter(xml, config);
  const root = readTableXml(switches);
  const flag = (key: string) => {
    const value = singleField(root, key);
    return value === "1" ? true : value === "0" ? false : null;
  };
  return table && firewallVersion(session, { ...table, mainSwitch: flag("FirewallMainSwitch"), macFilterSwitch: flag("firewallmacfilterswitch") });
}

/** Turning on either switch can activate a previously dormant allow/deny list. No POST here. */
export async function checkFirewallActivation(
  session: EphemeralCpeSession, ctx: AccessRequestContext, switches: Pick<FirewallView, "mainSwitch" | "macFilterSwitch">, activating: boolean
): Promise<void> {
  const guard = activating ? await readGuard(session, ctx, true) : null;
  const table = parseFirewallMacFilter(await optionalGet(session, FIREWALL_FILTER));
  if (!table) throw new CpeControlValidationError("Could not check the firewall MAC list. Nothing was written.");
  checkRevision(ctx, firewallVersion(session, { ...table, mainSwitch: switches.mainSwitch, macFilterSwitch: switches.macFilterSwitch }));
  if (!guard) return;
  ctx.protectSchedules?.(mac => firewallDenies(table, mac));
  try {
    planFirewallChange(table, { kind: "entries" }, guard);
  } catch {
    throw new CpeControlValidationError("Turning on this firewall list could cut off a protected device. Check the list first.");
  }
}

async function postAccessList(
  session: EphemeralCpeSession, ctx: AccessRequestContext, check: WriteCheck | undefined, path: string, request: Record<string, unknown>,
): Promise<void> {
  const { schedule } = ctx;
  if (!schedule) {
    check?.endpoints.push(path);
    await session.postXml(path, request);
    return;
  }
  await schedule.prepare();
  await session.withFirstPostCheck(() => {
    schedule.checkBeforeSend();
    check?.endpoints.push(path);
  }, () => session.postXml(path, request));
}

/** A local note never goes on the wire. Unknown fields or a missing list prevent any POST. */
export async function applyFirewallChange(
  session: EphemeralCpeSession, change: FirewallChange, ctx: AccessRequestContext, check: WriteCheck
): Promise<FirewallResult> {
  const guard = await readGuard(session, ctx, change.kind !== "unblock");
  const before = await readFirewall(session);
  if (!before) throw new CpeControlValidationError("Could not read the complete firewall MAC list. Nothing was written.");
  checkRevision(ctx, before);
  if (ctx.schedule) checkScheduledWrite(ctx.schedule, "firewall", change, firewallPosition(before, ctx.schedule.target));
  let planned;
  try {
    planned = planFirewallChange(before, change, guard);
  } catch (error) {
    if (error instanceof AccessPlanError && error.code === "PROTECTED_DEVICE") {
      throw new CpeControlValidationError("This would cut off a protected device.");
    }
    throw asValidationError(error);
  }
  if (!planned) return { before, after: before, changed: false, verified: true };
  if (before.mainSwitch !== false && before.macFilterSwitch !== false) {
    ctx.protectSchedules?.(mac => !firewallDenies(before, mac) && firewallDenies(planned, mac));
  }
  await postAccessList(session, ctx, check, FIREWALL_FILTER, buildFirewallMacFilterRequest(planned));
  const xml = await readBackOrNull(session, FIREWALL_FILTER, check);
  const table = xml === null ? null : parseFirewallMacFilter(xml);
  const after = table && firewallVersion(session, { ...before, ...table, maxEntries: before.maxEntries });
  const verified = after !== null && sameFirewallTable(planned, after);
  settleCheck(check, after ? verified : null);
  return { before, after, changed: verified, verified };
}

function readTimeRules(session: EphemeralCpeSession): Promise<TimeRulesState> {
  return session.get(TIME_RULES).then(parseTimeRules, (err: unknown): TimeRulesState => {
    if (!(err instanceof CpeApiError)) throw err;
    return { supported: false, maxRules: 0, rules: [], ...(err.code === "100002" ? { knownAbsent: true } : {}) };
  });
}

/** Read the Wi-Fi MAC filter and the internet time rules in one session (3 GETs). */
export async function fetchAccessControl(session: EphemeralCpeSession, firewall = false): Promise<AccessControlSnapshot> {
  const [exXml, featureXml, timeRules] = await Promise.all([
    firewall ? optionalGet(session, WIFI_FILTER_READ) : session.get(WIFI_FILTER_READ),
    optionalGet(session, WIFI_FEATURES),
    readTimeRules(session),
  ]);
  const wifi = parseWifiMacFilter(exXml, featureXml).state;
  const extra = firewall ? { firewallMacFilter: await readFirewall(session) } : {};
  const nowMs = Date.now();
  return {
    capturedAtIso: new Date(nowMs).toISOString(),
    capturedAtMs: nowMs,
    ...extra,
    ...(exXml && completeWifiList(exXml, wifi) ? {} : { wifiUnavailable: true }),
    wifiMacFilter: versionedLan(session, "access/wifi", wifi),
    timeRules: versionedLan(session, "access/time", timeRules),
  };
}

/**
 * Apply one Wi-Fi access change: plan it against the live state and hosts, write SSID 0, and verify
 * the router now reports the planned switch, policy and list. `plan.write === null` means nothing
 * needed to change and nothing was written.
 */
export async function applyWifiAccessChange(
  session: EphemeralCpeSession,
  change: WifiAccessChange,
  ctx: AccessRequestContext,
  check?: WriteCheck
): Promise<WifiWriteResult> {
  const guard = await readGuard(session, ctx, !restoresAccessOnly(change));
  const [exXml, featureXml] = await Promise.all([session.get(WIFI_FILTER_READ), optionalGet(session, WIFI_FEATURES)]);
  const current = parseWifiMacFilter(exXml, featureXml);
  const reviewed = versionedLan(session, "access/wifi", current.state);
  checkRevision(ctx, reviewed);
  const selected = change.kind === "mode" && change.mode !== "off" ? change.mode
    : change.kind === "block" && !current.state.enabled ? "deny" : current.state.policy;
  if (!completeWifiList(exXml, current.state, selected)) {
    throw new CpeControlValidationError("Check the Wi-Fi list before replacing any entries");
  }
  if (ctx.schedule) {
    // completeWifiList checked every slot. Only the scheduled device's entry must
    // match its saved name. Unrelated labels are copied without reformatting.
    checkScheduledWrite(ctx.schedule, "wifi", change, wifiPosition(current.state, ctx.schedule.target));
  }
  let plan: WifiFilterPlan;
  try {
    plan = planWifiAccessChange(current.state, change, guard);
  } catch (err) {
    throw asValidationError(err);
  }
  if (!plan.write) return { wifiMacFilter: reviewed, plan, verified: true };

  // Check the medium from this session even when the list revision still matches.
  // Leave existing rows editable and let a verified timer restore the original state.
  if (!ctx.schedule && !restoresAccessOnly(change)) {
    const before = selected === "allow" ? current.state.allowList : current.state.denyList;
    if ((change.kind === "block" && guard.nonWifi(change.macAddress)) ||
        plan.write.entries.some(e => !before.some(row => row.macAddress === e.macAddress) && guard.nonWifi(e.macAddress))) {
      throw new CpeControlValidationError("No Wi-Fi connection is reported for this device. Use the firewall MAC list for internet access.");
    }
  }

  const next = { ...current.state, ...plan.expected, [selected === "allow" ? "allowList" : "denyList"]: plan.write.entries };
  ctx.protectSchedules?.(mac => !guard.nonWifi(mac) && !isDeviceBlocked(current.state, mac) && isDeviceBlocked(next, mac));
  await postAccessList(session, ctx, check, WIFI_FILTER_WRITE, buildWifiMacFilterRequest(plan.write, current.slots[selected]));

  const afterXml = await readBackOrNull(session, WIFI_FILTER_READ, check);
  // Another model's write the router took is not failed by a read-back that did not come
  if (afterXml === null) return { wifiMacFilter: reviewed, wifiUnavailable: true, plan, verified: false };
  const after = parseWifiMacFilter(afterXml, featureXml).state;
  const list = selected === "allow" ? after.allowList : after.denyList;
  const complete = completeWifiList(afterXml, after);
  const submitted = plan.write.entries;
  const applied =
    complete && (after.policy === selected || completeWifiList(afterXml, after, selected)) &&
    after.enabled === plan.expected.enabled &&
    (!after.enabled || after.policy === plan.expected.policy) &&
    list.length === submitted.length &&
    list.every((e, i) => e.macAddress === submitted[i]?.macAddress && e.name === submitted[i]?.name);
  if (check) settleCheck(check, applied);
  else if (!applied) {
    throw new Error("The router acknowledged the Wi-Fi MAC filter change but did not apply it (read-back differs)");
  }
  return { wifiMacFilter: versionedLan(session, "access/wifi", after), ...(!complete ? { wifiUnavailable: true } : {}), plan, verified: applied };
}

function sameRule(rule: TimeRule, write: Omit<TimeRule, "id">): boolean {
  const members = new Set(write.devices.map(d => d.macAddress));
  return (
    rule.enabled === write.enabled &&
    rule.weekMask === write.weekMask &&
    rule.startTime === write.startTime &&
    rule.endTime === write.endTime &&
    rule.devices.length === members.size && rule.devices.every(d => members.has(d.macAddress))
  );
}

/** Create, update or delete one internet time rule and verify the router's table afterwards. */
export async function applyTimeRuleChange(
  session: EphemeralCpeSession,
  change: TimeRuleChange,
  ctx: AccessRequestContext,
  check?: WriteCheck
): Promise<TimeRuleResult> {
  const guard = await readGuard(session, ctx, change.kind !== "delete");
  const current = versionedLan(session, "access/time", parseTimeRules(await session.get(TIME_RULES)));
  checkRevision(ctx, current);
  if (!current.supported) throw new CpeControlValidationError("This firmware does not offer internet time rules");
  let write: TimeRuleWrite;
  try {
    write = planTimeRuleChange(current.rules, current.maxRules, change, guard);
  } catch (err) {
    throw asValidationError(err);
  }
  check?.endpoints.push(TIME_RULES);
  await session.postXml(TIME_RULES, buildTimeRuleRequest(write));

  const afterXml = await readBackOrNull(session, TIME_RULES, check);
  if (afterXml === null) return { ...current, verified: false };
  const after = parseTimeRules(afterXml);
  // ID order and the order of devices within a rule are immaterial.
  // Removing the unchanged rows must leave exactly the requested edit.
  const remaining = new Map(after.rules.map(r => [r.id, r]));
  const intact = current.rules.every(old => {
    if (old.id === write.id) return true;
    const kept = remaining.get(old.id);
    remaining.delete(old.id);
    return kept && sameRule(kept, old);
  });
  const [changed] = remaining.values();
  const applied = after.supported && intact && (write.action === "delete" ? remaining.size === 0 :
    remaining.size === 1 && !!changed && (write.action === "create" || changed.id === write.id) && sameRule(changed, write));
  if (check) settleCheck(check, applied);
  else if (!applied) {
    throw new Error(`The router acknowledged the internet time rule ${write.action} but did not apply it (read-back differs)`);
  }
  return { ...versionedLan(session, "access/time", after), verified: applied };
}
