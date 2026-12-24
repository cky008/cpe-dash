import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { maskDeviceName } from "../src/privacy-mask.ts";
import { PrivacyState, displayValue, maskCodeInText, maskValue } from "../web/src/core/privacy.ts";

describe("web core: privacy mode", () => {
  it("masks each identifier kind like the daemon does for a token", () => {
    assert.equal(maskValue("imei", "860000000000000"), "860000*********");
    assert.equal(maskValue("imsi", "272010000000000"), "27201**********");
    assert.equal(maskValue("phone", "+353830000001"), "+353*******01");
    assert.equal(maskValue("mac", "02:00:5E:10:00:01"), "02:00:5E:**:**:**");
    assert.equal(maskValue("ip", "198.51.100.42"), "198.51.*.*");
    assert.equal(maskValue("cell", "10001"), "*****");
    assert.equal(maskValue("cell", "1"), "****");
    assert.equal(maskValue("otp", "482913"), "••••••");
    assert.equal(maskValue("otp", " "), "");
    assert.equal(displayValue("ip", "198.51.100.42", false), "198.51.100.42");
    assert.equal(maskCodeInText("Code 482913, again 482913", "482913"), "Code ••••••, again ••••••");
    assert.equal(maskCodeInText("Code 123-456, or 123 456", "123456"), "Code •••••••, or •••••••", "written in halves");
    assert.equal(maskCodeInText("Code 12", "12"), "Code 12");
    assert.equal(maskCodeInText("plain", null), "plain");
  });

  it("masks addresses inside labels consistently across the console and saved reports", () => {
    const mac = "02:00:5E:10:00:01";
    assert.equal(maskDeviceName("BRW02005e100001", mac), "BRW…");
    assert.equal(maskDeviceName("Printer-0200.5E10.0001", mac), "Printer-…");
    assert.equal(maskDeviceName("书房 020_05e.1000-01 电视", mac), "书房 … 电视");
    assert.equal(maskDeviceName("Guest 02:00-5E:10-00:03 and 0200.5e10.0002", mac), "Guest … and …");
    assert.equal(maskDeviceName("Guest 02-00-5E-10-00-03"), "Guest …");
    assert.equal(maskDeviceName("Studio 2026 · A19F", mac), "Studio 2026 · A19F");
  });

  it("masks every code the analysis finds, though the message has no code to copy, and leaves the rest readable", () => {
    assert.equal(maskCodeInText("登录验证码 483716；安全验证码 692834。", null), "登录验证码 ••••••；安全验证码 ••••••。", "two codes");
    assert.equal(maskCodeInText("验证码为 ４８３７１６，请勿泄露。", "483716"), "验证码为 ••••••，请勿泄露。", "full-width digits");
    assert.equal(maskCodeInText("旧验证码 483716 已失效，请重新申请。", null), "旧验证码 •••••• 已失效，请重新申请。", "an old code");
    assert.equal(maskCodeInText("Your verification code is 483716829.", null), "Your verification code is •••••••••.", "nine digits");
    assert.equal(maskCodeInText("订单号 839172，登录验证码【483716】。", "483716"), "订单号 839172，登录验证码【••••••】。", "an order number stays");
    assert.equal(maskCodeInText(`${"x".repeat(2_100)} code 4821`, null), "••••••••••••", "a text too long to check is masked whole");
  });

  it("lets a card override the global mode until the global mode changes", () => {
    const p = new PrivacyState();
    let changes = 0;
    const off = p.onChange(() => (changes += 1));
    assert.equal(p.isMasked("identity"), true);
    p.toggleScope("identity");
    assert.equal(p.isMasked("identity"), false);
    assert.equal(p.isMasked("network"), true);
    p.setGlobal(false);
    assert.equal(p.globalMasked, false);
    assert.equal(p.isMasked("identity"), false);
    p.toggleScope("network");
    assert.equal(p.isMasked("network"), true);
    p.setGlobal(true);
    assert.equal(p.isMasked("network"), true);
    assert.equal(p.isMasked("identity"), true);
    off();
    p.setGlobal(false);
    assert.equal(changes, 4);
  });
});
