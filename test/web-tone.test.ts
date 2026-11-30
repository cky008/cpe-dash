import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { en } from "../web/src/i18n/en.ts";
import { SETTINGS_TEXT } from "../web/src/i18n/settings.ts";
import { zhCN } from "../web/src/i18n/zh-CN.ts";
import { HELP_TOPICS } from "../web/src/core/help.ts";

type Key = keyof typeof zhCN;
const keys = Object.keys(zhCN) as Key[];

/** Kept for now: these lines sit next to lines that open pull requests change, and follow once those land. */
const LATER: ReadonlySet<Key> = new Set(["ctl.reconnect_title", "ctl.reconnect_body", "banner.yield_l1"]);

describe("web i18n: one plain voice", () => {
  it("says what a router switch does in everyday words, with the router or FengSui as the subject", () => {
    const stiff = /驻留|附着|PDN|未被规则命中|将完全暴露|强制使用|终端|数据包|将不再生效|将根据|调制解调器/;
    const jargon = /\bcamps?\b|re-attach|\bPDN\b|unsolicited|baseline|\bclients?\b|no longer be enforced|\bForces\b|\bICMP\b|aggregat/i;
    for (const key of keys.filter((key) => !LATER.has(key))) {
      assert.doesNotMatch(zhCN[key], stiff, `${key}: ${zhCN[key]}`);
      if (key.startsWith("ctl.") || key.startsWith("cl.") || key.startsWith("health.")) assert.doesNotMatch(en[key as keyof typeof en], jargon, `${key}: ${en[key as keyof typeof en]}`);
    }
  });

  it("asks a confirmation as the act and its object, without a leading 确认", () => {
    for (const key of keys.filter((key) => key.endsWith("_title") && zhCN[key].endsWith("？") && !LATER.has(key))) {
      assert.doesNotMatch(zhCN[key], /^确认/, key);
      assert.doesNotMatch(en[key as keyof typeof en], /remotely\?$|^Apply this /, key);
    }
  });

  it("signs the user in and out of the console, and has FengSui log in to the router", () => {
    for (const key of ["login.expired", "err.unauthorized", "login.back", "login.error_set_up"] as const) assert.match(en[key], /\bsign in\b|\bsign-in\b/, key);
    assert.equal(en["nav.logout"], "Sign out");
    for (const [key, text] of Object.entries(en)) {
      assert.doesNotMatch(text, /\blog in again\b|^Log out$/, key);
      assert.doesNotMatch(text, /FengSui (does not |keeps )?sign(s|ing)? in to the router/, key);
    }
    assert.match(SETTINGS_TEXT.en.pause_note, /FengSui does not log in to the router/);
  });

  it("writes units, Wi-Fi and pauses one way in English", () => {
    // The support table's legend shows "—" as the mark it explains
    for (const [key, text] of Object.entries({ ...en, ...SETTINGS_TEXT.en }).filter(([key]) => key !== "support_legend")) {
      assert.doesNotMatch(text, /\{\w+\}s\b|\d(GHz|MHz)\b|\bWiFi\b| — /, key);
    }
    for (const text of Object.values(zhCN)) assert.doesNotMatch(text, /\bWiFi\b|\d(GHz|MHz)\b/);
    assert.equal(en["topo.wifi_5"], "5 GHz Wi-Fi");
  });

  it("keeps the header's English pills short enough to read whole", () => {
    // The pill gives way with an ellipsis when the header runs out of room; its banner tells the rest
    const pills = Object.entries(en).filter(([key]) => key.startsWith("session.") || /^dev\.\w+_badge$/.test(key));
    assert.ok(pills.length >= 9);
    for (const [key, text] of pills) assert.ok(text.length <= 32, `${key}: ${text} (${text.length})`);
  });

  it("uses full-width brackets next to Chinese, and a true minus sign in a reading", () => {
    for (const [key, text] of Object.entries(zhCN)) assert.doesNotMatch(text, /[\u4e00-\u9fff] ?\(|\)[\u4e00-\u9fff]/, key);
    assert.equal(zhCN["chat.send"], "发送（⌘/Ctrl + Enter）");
    for (const [id, topic] of Object.entries(HELP_TOPICS)) {
      for (const tip of Object.values(topic.tip)) assert.doesNotMatch(tip, /(^|[\s：:，,（(])-\d/, `${id}: ${tip}`);
    }
  });
});
