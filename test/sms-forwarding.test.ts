import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { ConsoleSettings } from "../src/console-settings.ts";
import { CpeControlValidationError } from "../src/control-error.ts";
import { StorageCipher } from "../src/encrypted-file.ts";
import { SmsForwarder } from "../src/sms/forwarder.ts";
import type { SmsMessageRecord, SmsSendResult } from "../src/sms/types.ts";
import {
  changeForwarding,
  defaultForwarding,
  forwardingParts,
  forwardingTargets,
  readForwardingChange,
  storedForwarding,
} from "../src/sms/forwarding.ts";
import { MAX_SMS_RECIPIENTS, prepareSmsSubmission } from "../src/sms/submission.ts";
import { MAX_SMS_SEGMENTS, detectSmsTextMode } from "../src/sms/text-mode.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";

const A = "+353830000001";
const B = "+447700900001";
const NOW = Date.UTC(2026, 11, 12, 8);
const empty = { enabled: false, recipients: [], pausedUntil: null, revision: 0 };
const ctx = { now: NOW, countryCode: "+353", ownNumber: "+353830000000" };
const message: SmsMessageRecord = {
  uid: "example", index: 1, smstat: "0", isUnread: true, direction: "in", phone: "DemoBank",
  content: "Account notice", date: "2026-10-30 09:00:00", verificationCode: null,
};
const ready = { enabled: true, revision: 3, pausedUntil: null, recipients: [{ phone: A, paused: false }, { phone: B, paused: false }] };
const accepted: SmsSendResult = { ok: true, submitted: true, timedOutWaitingStatus: false, sentPhones: [A, B], failedPhones: [], failCode: null, encoding: "7BIT", segments: 1 };

describe("automatic SMS forwarding", () => {
  it("rechecks the actual recipients after waiting in the router queue, even when the SIM changed and the count stayed the same", async () => {
    let ownNumber = A;
    let sent = 0;
    const forwarder = new SmsForwarder({
      stores: { settings: { smsForwarding: ready, setSmsForwarding: async () => undefined } },
      context: () => ({ ...ctx, ownNumber }), canSend: () => true, saveCursor: async () => undefined,
      send: async (phones, _part, beforeSubmit) => {
        assert.deepEqual(phones, [B]);
        ownNumber = B;
        beforeSubmit();
        sent++;
        return accepted;
      },
    });
    forwarder.offer([message], ready.revision);
    await forwarder.drain();
    assert.equal(sent, 0);
    assert.equal(forwarder.status().last?.outcome, "failed");
  });

  it("continues a split message only for recipients who got its first part, and never retries a failed part", async () => {
    const sent: string[][] = [];
    const forwarder = new SmsForwarder({
      stores: { settings: { smsForwarding: ready, setSmsForwarding: async () => undefined } },
      context: () => ctx, canSend: () => true, saveCursor: async () => undefined,
      send: async (phones) => {
        sent.push(phones);
        return sent.length === 1 ? { ...accepted, ok: false, sentPhones: [A], failedPhones: [B] } : { ...accepted, sentPhones: [A] };
      },
    });
    forwarder.offer([{ ...message, content: "x".repeat(900) }], ready.revision);
    await forwarder.drain();
    assert.deepEqual(sent, [[A, B], [A]]);
    assert.equal(forwarder.status().last?.outcome, "failed");
  });

  it("starts off, saves international numbers once and never guesses a country or accepts service codes or the SIM itself", () => {
    assert.deepEqual(defaultForwarding(), empty);
    const first = changeForwarding(empty, { revision: 0, action: "add", phone: "083 000 0001" }, ctx);
    assert.deepEqual(first, { ...empty, revision: 1, recipients: [{ phone: A, paused: false }] });
    for (const phone of [A, "00353830000001", "Three", "123", "123456", "0830000000", "+00000000", "+999" + "0".repeat(13), "0830000001\n2", "0".repeat(65)]) {
      assert.throws(() => changeForwarding(first, { revision: 1, action: "add", phone }, ctx), CpeControlValidationError);
    }
    assert.throws(() => changeForwarding(empty, { revision: 0, action: "add", phone: "0830000001" }, { ...ctx, countryCode: "" }), CpeControlValidationError);
    assert.throws(() => changeForwarding(first, { revision: 0, action: "enable" }, ctx), /changed/i, "a stale tab cannot turn forwarding on");
    assert.throws(() => changeForwarding(empty, { revision: 0, action: "enable" }, ctx), /recipient/i);
    assert.throws(() => changeForwarding(first, { revision: 1, action: "remove", phone: B }, ctx), /recipient/i);
    assert.throws(() => changeForwarding(first, { revision: 1, action: "pauseAll", minutes: 60 }, ctx), CpeControlValidationError);
    const added = changeForwarding(first, { revision: 1, action: "add", phone: "00447700900001" }, ctx);
    assert.deepEqual(added.recipients.map((x) => x.phone), [A, B]);
    assert.equal(first.recipients.length, 1, "an older copy stays as it was");
  });

  it("enforces the same recipient limit as a manual send and checks every change before saving", () => {
    let state = defaultForwarding();
    for (let i = 1; i <= MAX_SMS_RECIPIENTS; i++) state = changeForwarding(state, { revision: state.revision, action: "add", phone: `083000000${i}` }, ctx);
    assert.throws(() => changeForwarding(state, { revision: state.revision, action: "add", phone: B }, ctx), CpeControlValidationError);
    for (const input of [{}, { action: "add" }, { action: "add", revision: 0, phone: 123 }, { action: "add", revision: 0, phone: "1".repeat(65) },
      { action: "overwrite" }, { action: "disable", revision: -1 }, { action: "disable", revision: 0.1 }, { action: "pauseAll", revision: 0, minutes: 0 },
      { action: "pauseAll", revision: 0, minutes: 1441 }, { action: "pauseAll", revision: 0, minutes: "60" }]) {
      assert.throws(() => readForwardingChange(input), CpeControlValidationError);
    }
    for (const input of [{ action: "enable", revision: 0 }, { action: "disable", revision: 1 }, { action: "add", revision: 0, phone: A }, { action: "pauseAll", revision: 2, minutes: 60 }]) {
      assert.deepEqual(readForwardingChange({ ...input, confirm: true }), input);
    }
  });

  it("pauses a number independently, skips the sender and the current SIM, and resumes the others on time", () => {
    let state = changeForwarding(empty, { revision: 0, action: "add", phone: A }, ctx);
    state = changeForwarding(state, { revision: 1, action: "add", phone: B }, ctx);
    const targets = (phone = "DemoBank", now = NOW, ownNumber = "") => forwardingTargets(state, phone, { ...ctx, now, ownNumber });
    assert.deepEqual(targets(), []);
    state = changeForwarding(state, { revision: 2, action: "enable" }, ctx);
    assert.deepEqual(targets(), [A, B]);
    for (const sender of ["0830000001", A, A.slice(1), "00353830000001"]) assert.deepEqual(targets(sender), [B]);
    assert.deepEqual(targets("Three", NOW, B.slice(1)), [A]);
    state = changeForwarding(state, { revision: 3, action: "pause", phone: A }, ctx);
    assert.deepEqual(targets(), [B]);
    state = changeForwarding(state, { revision: 4, action: "pauseAll", minutes: 60 }, ctx);
    assert.equal(state.pausedUntil, NOW + 3_600_000);
    assert.deepEqual(targets("Three", NOW + 3_599_999), []);
    assert.deepEqual(targets("Three", NOW + 3_600_000), [B]);
    state = changeForwarding(state, { revision: 5, action: "enable" }, ctx);
    assert.deepEqual(targets(), [B], "resume early");
    state = changeForwarding(state, { revision: 6, action: "resume", phone: A }, ctx);
    assert.deepEqual(targets(), [A, B]);
    state = changeForwarding(state, { revision: 7, action: "disable" }, ctx);
    assert.deepEqual(targets(), []);
    assert.equal(state.recipients.length, 2);
    state = changeForwarding(state, { revision: 8, action: "enable" }, ctx);
    state = changeForwarding(state, { revision: 9, action: "remove", phone: A }, ctx);
    assert.deepEqual(targets(), [B]);
    state = changeForwarding(state, { revision: 10, action: "remove", phone: B }, ctx);
    assert.deepEqual(state, { ...empty, revision: 11 });
  });

  it("keeps the original sender and all the text, even codes, line breaks and whitespace, and never forwards a forwarded message again", () => {
    const content = "  Your verification code is 482913\nDo not share.  ";
    const [copy] = forwardingParts("DemoBank", content);
    assert.equal(copy, `[FengSui] DemoBank\n${content}`);
    assert.deepEqual(forwardingParts(A, copy), []);
    assert.deepEqual(forwardingParts(A, " \n"), []);
    assert.equal(forwardingParts("Three\nFake", "Hi")[0]?.split("\n").length, 2, "one header line");
  });

  it("numbers long messages and preserves every code point within the router's GSM-7 and UCS-2 limits", () => {
    for (const text of ["{€}[]".repeat(400), "明天见 🌸\n".repeat(500), "abc".repeat(270) + "你好", "x".repeat(4500) + " \n "]) {
      const parts = forwardingParts(A, text);
      assert.ok(parts.length > 1);
      const body = parts.map((part, i) => {
        const header = `[FengSui] ${A} (${i + 1}/${parts.length})\n`;
        assert.ok(part.startsWith(header));
        assert.ok(detectSmsTextMode(part).segments <= MAX_SMS_SEGMENTS);
        assert.doesNotMatch(part, /[\ud800-\udfff]/u, "no torn surrogate pairs");
        assert.deepEqual(forwardingParts("Three", part), []);
        assert.equal(prepareSmsSubmission([B], part, { preserveWhitespace: true }).content, part);
        return part.slice(header.length);
      });
      assert.equal(body.join(""), text);
    }
  });

  it("loads an old or malformed setting as off and keeps numbers and timed pauses only in the encrypted settings", async () => {
    for (const bad of [null, {}, "yes", { ...empty, enabled: true }, { ...empty, revision: -1 }, { ...empty, pausedUntil: "tomorrow" },
      { ...empty, recipients: [{ phone: A, paused: "false" }] }, { ...empty, recipients: [{ phone: "0830000001", paused: false }] },
      { ...empty, recipients: [{ phone: A, paused: false }, { phone: A, paused: true }] }]) assert.deepEqual(storedForwarding(bad), empty);
    const dir = tempDir("fengsui-sms-forwarding-");
    const filePath = path.join(dir, "settings.json");
    const options = { filePath, cipher: StorageCipher.fromSecret("forwarding-fixture-key") };
    try {
      const settings = new ConsoleSettings(options);
      const state = { enabled: true, revision: 4, pausedUntil: NOW + 60_000, recipients: [{ phone: A, paused: false }, { phone: B, paused: true }] };
      settings.setCpe({ url: "http://192.168.8.1", username: "admin", password: "example" });
      await settings.setSmsForwarding(state);
      const disk = fs.readFileSync(filePath, "utf8");
      assert.ok(!disk.includes(A) && !disk.includes(B));
      const reloaded = new ConsoleSettings(options);
      assert.ok(reloaded.load());
      assert.deepEqual(reloaded.smsForwarding, state);
      reloaded.smsForwarding.recipients.pop();
      assert.deepEqual(reloaded.smsForwarding, state);
      reloaded.setCpe({ url: "http://192.168.8.1", username: "admin", password: "new" });
      assert.deepEqual(reloaded.smsForwarding, state);
      reloaded.setCpe({ url: "http://192.168.8.1", username: "admin", password: "new", family: "tplink" });
      assert.equal(reloaded.smsForwarding.enabled, false, "another router needs the owner's consent");
      await reloaded.flush();
    } finally {
      removeTempDir(dir);
    }
  });
});
