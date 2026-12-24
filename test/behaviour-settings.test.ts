import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BEHAVIOUR_ENV, type BehaviourValues, DEFAULT_BEHAVIOUR, behaviourFromConfig, describeBehaviour, readBehaviourPatch, resolveBehaviour, sanitizeBehaviourOverrides } from "../src/behaviour-settings.ts";
import { loadConfig } from "../src/config.ts";
import { CpeControlValidationError } from "../src/control-error.ts";

const ENV: BehaviourValues = {
  agentExperimental: false,
  agentSmsSendPolicy: "known",
  agentSmsSendLimitPerHour: 10,
  lockRollbackAfterMin: 0,
  lockWanCheck: true,
  wanReconnectAfterMin: 0,
  alertsEnabled: true,
  alertNotifyMinSeverity: "warning",
  alertRsrpThresholdDbm: -110,
  alertSinrThresholdDb: 0,
  smsAutoMarkRead: false,
  smsTrashDays: 30,
  defaultCountryCode: "",
};

describe("Behaviour settings the console sets over .env", () => {
  it("defaults the lock WAN check on independently of automatic writes and honours an explicit off", () => {
    const config = (raw?: string) => behaviourFromConfig(loadConfig({ envPath: "/nonexistent/.env", ignoreProcessEnv: true,
      ...(raw ? { overrides: { LOCK_WAN_CHECK: raw } } : {}) }));
    assert.equal(BEHAVIOUR_ENV.lockWanCheck, "LOCK_WAN_CHECK");
    const defaults = config();
    assert.equal(defaults.lockWanCheck, true);
    assert.deepEqual([defaults.lockRollbackAfterMin, defaults.wanReconnectAfterMin], [0, 0]);
    assert.equal(config("false").lockWanCheck, false);
    assert.equal(config("0").lockWanCheck, false);
    assert.equal(resolveBehaviour(config("true"), readBehaviourPatch({ lockWanCheck: false })).lockWanCheck, false);
    assert.equal(resolveBehaviour(config("false"), readBehaviourPatch({ lockWanCheck: true })).lockWanCheck, true);
    assert.equal(resolveBehaviour(defaults, readBehaviourPatch({ lockWanCheck: null })).lockWanCheck, true);
    assert.throws(() => readBehaviourPatch({ lockWanCheck: 0 }), CpeControlValidationError);
  });

  it("reads .env's values as AppConfig parsed them", () => {
    const config = loadConfig({
      envPath: "/nonexistent/.env",
      ignoreProcessEnv: true,
      overrides: { MCP_ALLOW_EXPERIMENTAL: "true", MCP_SMS_SEND_POLICY: "any", LOCK_ROLLBACK_AFTER_MIN: "10", WAN_AUTO_RECONNECT_AFTER_MIN: "3", DEFAULT_COUNTRY_CODE: "353", ALERT_RSRP_THRESHOLD_DBM: "-105", SMS_TRASH_RETENTION_DAYS: "7" },
    });
    const env = behaviourFromConfig(config);
    assert.equal(env.agentExperimental, true);
    assert.equal(env.agentSmsSendPolicy, "any");
    assert.equal(env.lockRollbackAfterMin, 10);
    assert.equal(env.wanReconnectAfterMin, 3);
    assert.equal(env.defaultCountryCode, "+353");
    assert.equal(env.alertRsrpThresholdDbm, -105);
    assert.equal(env.smsTrashDays, 7);
    // Out of range in .env: clamped as the loader does elsewhere
    const clamped = (raw: string): number => behaviourFromConfig(loadConfig({ envPath: "/nonexistent/.env", ignoreProcessEnv: true, overrides: { SMS_TRASH_RETENTION_DAYS: raw } })).smsTrashDays;
    assert.deepEqual([clamped("0"), clamped("999"), clamped("-3"), clamped("junk")], [0, 365, 0, 30]);
    assert.deepEqual(Object.keys(env).sort(), Object.keys(BEHAVIOUR_ENV).sort(), "every setting names its .env key");
  });

  it("follows .env where the console set nothing and the console where it did", () => {
    const resolved = resolveBehaviour(ENV, { agentExperimental: true, lockRollbackAfterMin: 10, alertsEnabled: null });
    assert.equal(resolved.agentExperimental, true);
    assert.equal(resolved.lockRollbackAfterMin, 10);
    assert.equal(resolved.alertsEnabled, true, "null follows .env");
    assert.equal(resolved.agentSmsSendPolicy, "known");
    const report = describeBehaviour(ENV, { agentExperimental: true });
    assert.deepEqual(report.agentExperimental, { value: true, source: "console", envValue: false });
    assert.deepEqual(report.agentSmsSendPolicy, { value: "known", source: "env", envValue: "known" });
  });

  it("accepts a valid value or null for each setting, and normalises the country code", () => {
    const patch = readBehaviourPatch({
      agentExperimental: null,
      agentSmsSendPolicy: "any",
      agentSmsSendLimitPerHour: 0,
      lockRollbackAfterMin: 3,
      wanReconnectAfterMin: 0,
      alertsEnabled: false,
      alertNotifyMinSeverity: "critical",
      alertRsrpThresholdDbm: -120,
      alertSinrThresholdDb: -5,
      smsAutoMarkRead: true,
      smsTrashDays: 0,
      defaultCountryCode: "44",
    });
    assert.equal(patch.agentExperimental, null);
    assert.equal(patch.defaultCountryCode, "+44");
    assert.equal(patch.lockRollbackAfterMin, 3);
    assert.equal(readBehaviourPatch({ defaultCountryCode: "" }).defaultCountryCode, "", "empty: from the SIM");
    assert.deepEqual(readBehaviourPatch({ lockRollbackAfterMin: 1440, wanReconnectAfterMin: 1 }), { lockRollbackAfterMin: 1440, wanReconnectAfterMin: 1 });
    assert.deepEqual(readBehaviourPatch({ smsTrashDays: 365 }), { smsTrashDays: 365 });
  });

  it("refuses what .env would refuse or clamp, an unknown setting and an empty patch", () => {
    const refused: ReadonlyArray<Record<string, unknown>> = [
      { agentExperimental: "yes" },
      { agentWrites: true },
      { agentAccessControl: null },
      { agentSms: "full" },
      { agentSmsSendPolicy: "all" },
      { agentSmsSendLimitPerHour: -1 },
      { agentSmsSendLimitPerHour: 1.5 },
      { agentSmsSendLimitPerHour: 1001 },
      { lockRollbackAfterMin: 2 },
      { lockRollbackAfterMin: 1441 },
      { wanReconnectAfterMin: -1 },
      { alertNotifyMinSeverity: "debug" },
      { alertRsrpThresholdDbm: -141 },
      { alertRsrpThresholdDbm: -43 },
      { alertSinrThresholdDb: 41 },
      { alertSinrThresholdDb: -21 },
      { smsTrashDays: -1 },
      { smsTrashDays: 366 },
      { smsTrashDays: 1.5 },
      { defaultCountryCode: "+12345" },
      { defaultCountryCode: "Ireland" },
      { pollIntervalMs: 1000 },
      { redactApi: false },
      {},
    ];
    for (const body of refused) assert.throws(() => readBehaviourPatch(body), CpeControlValidationError, JSON.stringify(body));
  });

  it("keeps only stored values this version can honour, and defaults to an empty .env's values", () => {
    assert.deepEqual(sanitizeBehaviourOverrides({ agentExperimental: "yes", agentWrites: "yes", agentSms: "write", lockRollbackAfterMin: 5, alertsEnabled: null, junk: 1 }), { lockRollbackAfterMin: 5 });
    assert.deepEqual(sanitizeBehaviourOverrides("corrupt"), {});
    // The masking switch every token once shared is kept as stored, for the tokens and versions that still go by it
    assert.deepEqual([sanitizeBehaviourOverrides({ redactApi: false }), sanitizeBehaviourOverrides({ redactApi: "no" })], [{ redactApi: false }, {}]);
    assert.throws(() => readBehaviourPatch({ redactApi: true }), /tokens\/masking/);
    // So are the old switches over MCP, which nothing sets any more
    const old = { agentWrites: true, agentAccessControl: false, agentSms: "none" };
    assert.deepEqual(sanitizeBehaviourOverrides(old), old);
    assert.throws(() => readBehaviourPatch({ agentWrites: true }), /tokens\/permissions/);
    const empty = behaviourFromConfig(loadConfig({ envPath: "/nonexistent/.env", ignoreProcessEnv: true, overrides: { CPE_URL: "http://192.168.8.1" } }));
    assert.deepEqual(empty, DEFAULT_BEHAVIOUR);
  });
});
