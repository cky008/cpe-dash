import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { DeviceAccessSnapshot, SchedulerStatusSnapshot, WriteResultRecord } from "../src/api-contract.ts";
import { CONTROL_FEATURES, type ControlAction, READ_SECTIONS, WRITE_FEATURES } from "../src/features.ts";
import { FAMILY_WRITE_FEATURES } from "../src/router-family.ts";
import { DeviceAccess } from "../src/device-access.ts";
import { deviceSupportRow } from "../src/device-catalog.ts";
import { en } from "../web/src/i18n/en.ts";
import { zhCN } from "../web/src/i18n/zh-CN.ts";
import { cellularOpen } from "../web/src/core/cellular-view.ts";
import { canWrite, experimentalOffer, experimentalWrites, hasSwitch, notOpenWrites, readbackTone, unavailableSection, unconfirmedWrite, unlockTextKeys, unverifiedModel, verifiedWrites, versionLabel, writeReason, writeState } from "../web/src/core/device-access-view.ts";
import { deviceFeatureKey, featureKey, READBACK_KEYS, READ_STATE_KEYS, REASON_KEYS, SECTION_KEYS, WRITE_STATE_KEYS, readText, supportCells, switchScope, writeResultDetail, writeStateKey, writesText } from "../web/src/core/device-view.ts";
import { SETTINGS_TEXT } from "../web/src/i18n/settings.ts";

/** What the console offers for the router it watches (multi-model phase 2), decided without the DOM. */

function status(device: Partial<DeviceAccessSnapshot>): SchedulerStatusSnapshot {
  const reads = Object.fromEntries(READ_SECTIONS.map((section) => [section, { state: "verified", code: null }])) as DeviceAccessSnapshot["reads"];
  return { device: { model: "H168-383", verification: "verified", confirmed: true, writes: "allowed", reads, ...device } } as unknown as SchedulerStatusSnapshot;
}

describe("console: the router's write and read access", () => {
  it("names a model nobody verified, and no other", () => {
    assert.equal(unverifiedModel(null), null, "nothing known: the daemon decides");
    assert.equal(unverifiedModel(status({})), null);
    const other = status({ model: "B535-232", verification: "unverified-model", writes: "experimental" });
    assert.equal(unverifiedModel(other), "B535-232");
    const generic = status({ family: "huawei", model: "H165-383", verification: "unverified-model", writes: "experimental" });
    assert.deepEqual(unlockTextKeys(generic), { label: "ctl.unlock_lte", title: "ctl.unlock_lte_title", body: "ctl.unlock_lte_body" });
    assert.equal(unlockTextKeys(other).label, "ctl.unlock_lte");
    // A HiLink model whose lock-freq answered unlocks everything there too
    assert.equal(unlockTextKeys(status({ family: "huawei", model: "H165-383", writes: "experimental", lockRats: ["LTE", "NR"] })).label, "ctl.unlock_all");
    assert.equal(unlockTextKeys(status({ family: "zte-zwrt", model: "MC8512", writes: "experimental" })).label, "ctl.unlock_all");
    assert.equal(unlockTextKeys(status({ family: "huawei" })).label, "ctl.unlock_all");
    assert.equal(unverifiedModel(status({ model: null, writes: "experimental" })), "?");
    assert.equal(unverifiedModel(status({ model: null, writes: "unknown" })), null);
  });

  it("says which sections the model does not provide", () => {
    const reads = { ...status({}).device.reads, neighbors: { state: "unavailable", code: "100002" }, sms: { state: "unavailable", code: null }, topology: { state: "unknown", code: null } } as DeviceAccessSnapshot["reads"];
    const other = status({ model: "B535-232", writes: "experimental", reads });
    assert.deepEqual(unavailableSection(other, "neighbors"), { code: "100002" });
    assert.deepEqual(unavailableSection(other, "sms"), { code: null });
    assert.equal(unavailableSection(other, "topology"), null, "not read yet is not missing");
    assert.equal(unavailableSection(other, "telemetry"), null);
    assert.equal(unavailableSection(null, "neighbors"), null);
  });

  it("labels the version with the model the daemon goes by", () => {
    assert.equal(versionLabel("1.6.0", status({})), "v1.6.0 · H168-383");
    assert.equal(versionLabel("1.6.0", status({ model: "B535-232" })), "v1.6.0 · B535-232");
    assert.equal(versionLabel("1.6.0", status({ model: null })), "v1.6.0");
    assert.equal(versionLabel("1.6.0", null), "v1.6.0");
  });

  it("names every section, state and write verdict in both languages", () => {
    assert.deepEqual(Object.keys(SECTION_KEYS), [...READ_SECTIONS]);
    for (const locale of ["zh-CN", "en"] as const) {
      const text = SETTINGS_TEXT[locale];
      assert.doesNotMatch(text.access_note, /未验证型号|unverified model/i, "the same note appears on partially verified devices");
      for (const key of [...Object.values(SECTION_KEYS), ...Object.values(READ_STATE_KEYS), "access_writes_allowed", "access_writes_experimental", "access_writes_none", "access_writes_unknown", "access_title", "access_note"] as const) {
        assert.ok(text[key].trim(), `${locale}: ${key}`);
      }
    }
    const t = (key: keyof (typeof SETTINGS_TEXT)["en"], params?: Record<string, string | number>): string => SETTINGS_TEXT.en[key].replace(/\{(\w+)\}/g, (_, k: string) => String(params?.[k] ?? ""));
    // What FengSui writes to this router, in a line: never "read-only" for a model whose writes are open
    assert.equal(writesText("allowed", 0, t), "Writes: available (a verified model)");
    assert.equal(writesText("experimental", 3, t), "Writes: 3 available (never checked on a real router)");
    assert.equal(writesText("experimental", 0, t), "Writes: none available (not implemented for this model, or turned off)");
    assert.equal(writesText("unknown", 0, t), "Writes: only once the model is known");
    assert.equal(readText({ state: "unavailable", code: "100002" }, t), "not on this model · 100002");
    assert.equal(readText({ state: "available", code: null }, t), "readable");
  });
});

describe("console: why a write is not open", () => {
  /** The status a real gate hands the console for this model. */
  const seen = (model: string): SchedulerStatusSnapshot => {
    const device = new DeviceAccess();
    device.see(model, "4.4.0.1");
    return { device: device.snapshot() } as unknown as SchedulerStatusSnapshot;
  };
  const LATER = ["firewallMacFilter", "deviceNickname", "dhcpReservation", "ipFilter", "domainFilter", "portForward", "sipAlg"] as const;

  it("shows the H168-383 verified as a whole and its later writes not open, with the same words in every place", () => {
    const h168 = seen("H168-383");
    assert.equal(h168.device.writes, "allowed");
    assert.deepEqual([...notOpenWrites(h168)].sort(), [...LATER].sort());
    assert.ok(verifiedWrites(h168).includes("accessControl"), "Wi-Fi lists and the router's own time rules stay usable");
    assert.equal(canWrite(h168, "deviceNickname"), false, "the explanation opens nothing");
    for (const feature of LATER) {
      assert.equal(writeStateKey(writeState(h168, feature), writeReason(h168, feature)), "exp_state_not_open");
      assert.equal(deviceFeatureKey(feature, { state: "unknown", source: "none" }, writeReason(h168, feature)), "capability_not_open");
    }
    // The support row's empty LAN cell is no longer "FengSui does not do this yet"
    const cells = supportCells(deviceSupportRow("huawei", "H168-383"), "zh-CN", notOpenWrites(h168));
    assert.deepEqual(cells.filter((cell) => cell.notOpen).map((cell) => cell.label), ["局域网与安全"]);
    assert.match(SETTINGS_TEXT["zh-CN"].exp_state_not_open, /此型号尚未开放写入/);
    assert.match(SETTINGS_TEXT["zh-CN"].access_writes_not_open, /整机验证过[\s\S]*尚未开放/);
  });

  it("tells a write FengSui lacks from one it keeps closed, and one a report ruled out", () => {
    const h168 = seen("H168-383");
    assert.deepEqual([writeReason(h168, "apn"), writeReason(h168, "ussd")], ["not_implemented", "unsupported"]);
    assert.equal(writeStateKey("not_implemented", "not_implemented"), "exp_state_not_implemented");
    assert.equal(writeStateKey("not_implemented", "unsupported"), "exp_state_unsupported");
    assert.equal(deviceFeatureKey("apn", { state: "unknown", source: "none" }, "not_implemented"), "capability_not_implemented");
  });

  it("tells too little read from no support, and keeps the open and turned-off words", () => {
    assert.equal(writeStateKey("unsupported", "insufficient"), "exp_state_insufficient");
    assert.equal(writeStateKey("unsupported", "unsupported"), "exp_state_unsupported");
    assert.equal(writeStateKey("enabled", "open"), "exp_state_enabled");
    assert.equal(writeStateKey("verified", "open"), "exp_state_verified");
    assert.equal(writeStateKey("disabled", "disabled"), "exp_state_disabled");
    // A status from a daemon without reasons falls back to what its state says
    const old = status({ writes: "experimental", features: Object.fromEntries(WRITE_FEATURES.map((f) => [f, "unsupported"])) as DeviceAccessSnapshot["features"] });
    assert.deepEqual([writeReason(old, "deviceNickname"), notOpenWrites(old), writeReason(null, "deviceNickname")], ["unsupported", [], "unknown"]);
  });

  it("says in the rename dialog where the name goes, and never calls removing the local nickname a restore", () => {
    assert.equal(zhCN["topo.name_not_open"], "此型号暂不能从烽燧改写路由器名称。保存后只在烽燧中显示。");
    assert.equal(zhCN["topo.remove_local"], "移除烽燧昵称");
    for (const key of ["topo.name_not_open", "topo.name_not_built", "topo.name_unsupported", "topo.name_unread"] as const) {
      assert.match(zhCN[key], /只在烽燧中显示/, key);
      assert.match(en[key], /only in FengSui/, key);
    }
    assert.doesNotMatch(zhCN["topo.remove_local"] + en["topo.remove_local"], /恢复|原名|restore|original/i);
    assert.match(zhCN["topo.conflict_note"], /不会自动覆盖[\s\S]*取消/);
    assert.match(en["topo.conflict_note"], /never overwrites[\s\S]*cancel/);
    assert.match(zhCN["topo.rename_off"], /也不会改存在烽燧/);
  });
});

describe("console: experimental writes on a model nobody verified", () => {
  const features = (over: Partial<DeviceAccessSnapshot["features"]> = {}): DeviceAccessSnapshot["features"] =>
    ({ ...Object.fromEntries(WRITE_FEATURES.map((f) => [f, "not_implemented"])), bandLock: "enabled", reboot: "enabled", ...over }) as DeviceAccessSnapshot["features"];

  it("offers a verified model the writes verified on it, and nothing before its model is known", () => {
    // The H168-383: its own writes, and of the cellular settings only those checked on it in person
    const h168 = status({ features: features({ bandLock: "verified", reboot: "verified", roaming: "verified", networkMode: "verified", ussd: "not_implemented" }) });
    const open: ReadonlyArray<string> = ["bandLock", "reboot", "networkMode", "roaming"];
    assert.deepEqual(verifiedWrites(h168), WRITE_FEATURES.filter((feature) => open.includes(feature)));
    assert.deepEqual(cellularOpen(verifiedWrites(h168)), ["networkMode", "roaming"]);
    // Another model's open writes are the experimental list's; an unknown model offers none yet
    assert.deepEqual(verifiedWrites(status({ model: "B535-232", writes: "experimental", features: features({ reconnect: "verified" }) })), []);
    assert.deepEqual([verifiedWrites(status({ model: null, writes: "unknown" })), verifiedWrites(null)], [[], []]);
  });

  it("offers the writes that are open, a switch for those FengSui implements, and leaves the verified model as it was", () => {
    const verified = status({ features: Object.fromEntries(WRITE_FEATURES.map((f) => [f, "verified"])) as DeviceAccessSnapshot["features"] });
    assert.deepEqual([canWrite(verified, "bandLock"), experimentalWrites(verified), experimentalOffer(verified), hasSwitch(verified, "bandLock")], [true, [], [], false]);
    assert.deepEqual([writeState(null, "reboot"), canWrite(null, "reboot"), hasSwitch(null, "reboot")], ["unknown", true, false], "no model yet: the daemon checks in the write's session");
    const legacy = status({ model: "B535-232", writes: "experimental" });
    delete (legacy.device as Partial<DeviceAccessSnapshot>).features;
    assert.deepEqual([writeState(legacy, "reboot"), experimentalWrites(legacy), experimentalOffer(legacy)], ["unknown", [], []], "a status without the states offers nothing");

    // On by default; one its owner turned off; one the router lacks; one users verified on this model
    const other = status({ model: "B535-232", verification: "unverified-model", writes: "experimental", features: features({ smsWrite: "disabled", mobileData: "unsupported", reconnect: "verified" }) });
    // A write someone verified on this model stays offered with the others; its confirmation drops "never checked"
    assert.deepEqual(experimentalWrites(other), ["bandLock", "reboot", "reconnect"]);
    assert.deepEqual([unconfirmedWrite(other, ["reboot"]), unconfirmedWrite(other, ["reconnect"])], [true, false]);
    assert.equal(unconfirmedWrite(other, ["reconnect", "bandLock"]), true, "an unlock that either lock allows: one of them was never checked");
    assert.equal(unconfirmedWrite(verified, ["bandLock"]), false);
    assert.deepEqual([canWrite(other, "bandLock"), canWrite(other, "reconnect"), canWrite(other, "smsWrite"), canWrite(other, "mobileData"), canWrite(other, "cellLock")], [true, true, false, false, false]);
    assert.deepEqual(
      experimentalOffer(other).filter(({ state }) => state !== "not_implemented"),
      [
        { feature: "smsWrite", state: "disabled" },
        { feature: "bandLock", state: "enabled" },
        { feature: "reboot", state: "enabled" },
        { feature: "reconnect", state: "verified" },
        { feature: "mobileData", state: "unsupported" },
      ]
    );
    // A switch where FengSui implements the write for this router (to turn it off, or back on), nowhere else
    assert.deepEqual(
      WRITE_FEATURES.filter((feature) => hasSwitch(other, feature)),
      ["smsWrite", "bandLock", "reboot", "reconnect"]
    );
  });

  it("reads a write result's tone and detail without any value", () => {
    const result: WriteResultRecord = { id: "x", atIso: "2026-11-03T08:00:00.000Z", action: "reboot_cpe", feature: "reboot", model: "B535-232", endpoints: ["/api/device/control"], outcome: "applied", code: null, readback: "mismatch", reason: "no_restart" };
    assert.equal(readbackTone(result), "warning");
    assert.equal(readbackTone({ outcome: "failed", readback: "none" }), "error");
    assert.equal(readbackTone({ outcome: "applied", readback: "match" }), "success");
    assert.equal(readbackTone({ outcome: "applied", readback: "pending" }), "info");
    const t = (key: keyof (typeof SETTINGS_TEXT)["en"], params?: Record<string, string | number>): string => SETTINGS_TEXT.en[key].replace(/\{(\w+)\}/g, (_, k: string) => String(params?.[k] ?? ""));
    const detail = writeResultDetail({ ...result, code: "100002" }, Date.parse("2026-11-03T08:05:00.000Z"), "en", t);
    assert.match(detail, /^5m ago · POST \/api\/device\/control · error code 100002 · the next polls show no restart or new connection$/);
    for (const locale of ["zh-CN", "en"] as const) {
      for (const key of [...Object.values(WRITE_STATE_KEYS), ...Object.values(READBACK_KEYS), ...Object.values(REASON_KEYS)]) assert.ok(SETTINGS_TEXT[locale][key].trim(), `${locale}: ${key}`);
    }
  });

  it("shows the effective rollback window, cell scope and the need for evidence on both switches", () => {
    for (const locale of ["zh-CN", "en"] as const) {
      const t = (key: keyof (typeof SETTINGS_TEXT)["en"], params?: Record<string, string | number>): string =>
        SETTINGS_TEXT[locale][key].replace(/\{(\w+)\}/g, (_, k: string) => String(params?.[k] ?? ""));
      for (const feature of ["bandLock", "cellLock"] as const) {
        assert.match(switchScope(feature, t, 1) ?? "", /3 (分钟|minutes)/);
        const scope = switchScope(feature, t, 10) ?? "";
        assert.match(scope, /10 (分钟|minutes)/);
        assert.match(scope, locale === "en" ? /no WAN reading.*host check.*off/i : /没有 WAN 读数.*关闭.*联网检查/);
        if (feature === "cellLock") assert.match(scope, locale === "en" ? /only the watched cell/i : /只解除.*观察.*小区锁/);
      }
    }
  });

  it("says, at each switch, every action the gate files under it: SMS read state and deletion too, and what FengSui does on its own (R3-11)", () => {
    // How each action filed under a switchable feature is named by the switch's label and the line under it, per language
    const NAMED: Readonly<Partial<Record<ControlAction, Readonly<Record<"zh-CN" | "en", RegExp>>>>> = {
      lock_band: { "zh-CN": /锁频段/, en: /band lock/i },
      lock_cell: { "zh-CN": /锁小区/, en: /cell lock/i },
      unlock_rf_locks: { "zh-CN": /也管解除锁定/, en: /also covers unlocking/i },
      auto_unlock_rf_locks: { "zh-CN": /至少观察 3 分钟[\s\S]*恢复原频段[\s\S]*解锁/, en: /at least 3 minutes[\s\S]*restore the previous bands[\s\S]*unlock/i },
      reboot_cpe: { "zh-CN": /重启/, en: /reboot/i },
      reconnect_cellular: { "zh-CN": /重拨/, en: /redial/i },
      auto_reconnect_cellular: { "zh-CN": /WAN 自动重拨[\s\S]*自己重拨/, en: /WAN auto-redial[\s\S]*on its own/i },
      set_mobile_data: { "zh-CN": /移动数据/, en: /mobile data/i },
      set_antenna_mode: { "zh-CN": /天线/, en: /antenna/i },
      set_security_switches: { "zh-CN": /安全开关[\s\S]*UPnP、DMZ 和防火墙/, en: /security switches[\s\S]*UPnP, the DMZ and the firewall/i },
      set_wifi7_mlo: { "zh-CN": /Wi-Fi 7[\s\S]*MLO/, en: /Wi-Fi 7[\s\S]*MLO/ },
      set_device_nickname: { "zh-CN": /昵称/, en: /nickname/i },
      set_dhcp_reservation: { "zh-CN": /固定 IP/, en: /DHCP/i },
      set_ip_filter: { "zh-CN": /IP/, en: /IP/i },
      set_domain_filter: { "zh-CN": /域名/, en: /domain/i },
      set_port_forwarding: { "zh-CN": /端口转发/, en: /port forwarding/i },
      set_sip_alg: { "zh-CN": /SIP/, en: /SIP/i },
      set_firewall_mac_filter: { "zh-CN": /防火墙 MAC 过滤/, en: /firewall MAC filter/i },
      set_wifi_access: { "zh-CN": /Wi-Fi MAC 过滤/, en: /Wi-Fi MAC filter/i },
      manage_time_rule: { "zh-CN": /上网时段/, en: /internet time rules/i },
      sms_send: { "zh-CN": /发送/, en: /sending/i },
      sms_mark_read: { "zh-CN": /标为已读[\s\S]*自动标为已读/, en: /marking read[\s\S]*auto mark-as-read/i },
      sms_delete: { "zh-CN": /删除/, en: /deleting/i },
      set_network_mode: { "zh-CN": /网络制式/, en: /network mode/i },
      auto_restore_network_mode: { "zh-CN": /断网 3 分钟[\s\S]*改回原来的制式/, en: /WAN stays down 3 minutes[\s\S]*earlier mode back/i },
      scan_operators: { "zh-CN": /搜索附近的运营商网络/, en: /searching for networks/i },
      select_operator: { "zh-CN": /选定其中一个/, en: /choosing one/i },
      auto_restore_operator: { "zh-CN": /断网 3 分钟[\s\S]*改回原来的选择/, en: /WAN stays down 3 minutes[\s\S]*earlier selection back/i },
      set_sim_slot: { "zh-CN": /切换 SIM 卡槽/, en: /SIM slot switch/i },
      auto_restore_sim_slot: { "zh-CN": /断网 3 分钟[\s\S]*切回原来的卡槽/, en: /WAN stays down 3 minutes[\s\S]*switch back/i },
      enter_sim_pin: { "zh-CN": /输入 PIN[\s\S]*只发一次/, en: /entering the PIN[\s\S]*sent once/i },
      set_sim_pin_lock: { "zh-CN": /开关「开机要 PIN」/, en: /“Ask for the PIN at start”/ },
      set_airplane_mode: { "zh-CN": /飞行模式[\s\S]*不会自己关掉/, en: /airplane mode[\s\S]*never turns it off on its own/i },
      set_roaming: { "zh-CN": /数据漫游/, en: /data roaming/i },
      set_apn: { "zh-CN": /接入点（APN）/, en: /access point \(APN\)/i },
      auto_restore_apn: { "zh-CN": /断网 3 分钟[\s\S]*换回原来的接入点/, en: /WAN stays down 3 minutes[\s\S]*earlier access point/i },
      set_data_limit: { "zh-CN": /流量上限/, en: /data limit/i },
      reset_traffic: { "zh-CN": /清零流量统计/, en: /clear traffic counters/i },
      send_ussd: { "zh-CN": /USSD[\s\S]*发送指令/, en: /USSD[\s\S]*sending a code/i },
    };
    const switchable: ReadonlySet<string> = new Set(FAMILY_WRITE_FEATURES);
    for (const [action, feature] of Object.entries(CONTROL_FEATURES) as Array<[ControlAction, (typeof FAMILY_WRITE_FEATURES)[number]]>) {
      if (!switchable.has(feature)) continue;
      const named = NAMED[action];
      assert.ok(named, `${action} goes with the ${feature} switch: name it there`);
      for (const locale of ["zh-CN", "en"] as const) {
        const t = (key: keyof (typeof SETTINGS_TEXT)["en"], params?: Record<string, string | number>): string => SETTINGS_TEXT[locale][key].replace(/\{(\w+)\}/g, (_, k: string) => String(params?.[k] ?? ""));
        assert.match(`${t(featureKey(feature))} ${switchScope(feature, t) ?? ""}`, named[locale], `${locale}: ${action}`);
      }
    }
    const en = (key: keyof (typeof SETTINGS_TEXT)["en"]): string => SETTINGS_TEXT.en[key];
    assert.equal(switchScope("mobileData", en), null, "its name says all it covers");
    assert.match(switchScope("accessControl", en) ?? "", /never cuts off the machine it runs on/, "access control on a model nobody verified keeps the H168-383's protection");
    assert.match(SETTINGS_TEXT.en.exp_scope_reboot, /never a factory reset/, "a reboot never sends Control 2");
    // The switch and the results name the SMS feature as more than sending
    assert.deepEqual([SETTINGS_TEXT["zh-CN"].feature_smsWrite, SETTINGS_TEXT.en.feature_smsWrite], ["发送与管理短信", "Send and manage SMS"]);
    // The list says the writes were never checked on a real router, in place of the consent dialog that is gone
    assert.match(SETTINGS_TEXT["zh-CN"].exp_intro, /没有在真机上验证过[\s\S]*默认可用[\s\S]*逐项关闭/);
    assert.match(SETTINGS_TEXT.en.exp_intro, /never checked on a real one[\s\S]*available by default[\s\S]*Turn off/);
    assert.match(SETTINGS_TEXT["zh-CN"].exp_state_enabled, /没有在真机上验证过/);
    for (const locale of ["zh-CN", "en"] as const) {
      for (const gone of ["exp_type_model", "exp_confirm", "exp_on_title", "exp_risk_breaks"]) assert.equal(Object.hasOwn(SETTINGS_TEXT[locale], gone), false, `${locale}: ${gone}`);
    }
  });
});
