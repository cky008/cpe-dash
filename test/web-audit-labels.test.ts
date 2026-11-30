import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { CONTROL_FEATURES } from "../src/features.ts";
import { auditActionKey, channelLabel } from "../web/src/core/console-view.ts";
import { SETTINGS_TEXT } from "../web/src/i18n/settings.ts";

/** Every action name the daemon writes into the audit log as a literal. */
function recordedActions(): string[] {
  const names = new Set<string>();
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (file.endsWith(".ts")) {
        const source = fs.readFileSync(file, "utf8");
        for (const match of source.matchAll(/action: "([a-z]+\.[a-z_.]+)"/g)) names.add(match[1]!);
        for (const match of source.matchAll(/action: kind === "setup" \? "(\w+)" : "([\w.]+)"/g)) names.add(match[1]!).add(match[2]!);
      }
    }
  };
  walk("src");
  return [...names].sort();
}

describe("web core: the audit log and the alerts dialog in words", () => {
  it("names every action the daemon records, in both languages", () => {
    const actions = recordedActions();
    assert.ok(actions.includes("settings.password") && actions.includes("setup") && actions.includes("login.reset"), actions.join(", "));
    for (const action of actions) {
      const key = auditActionKey(action);
      assert.ok(key, `${action} has no name`);
      assert.ok(SETTINGS_TEXT["zh-CN"][key].trim() && SETTINGS_TEXT.en[key].trim(), action);
    }
  });

  it("names a router write by the feature it belongs to", () => {
    assert.equal(auditActionKey("lock_band"), "feature_bandLock");
    assert.equal(auditActionKey("reboot_cpe"), "feature_reboot");
    for (const [action, feature] of Object.entries(CONTROL_FEATURES)) assert.equal(auditActionKey(action), `feature_${feature}`);
  });

  it("leaves an action it has no name for as the daemon wrote it", () => {
    assert.equal(auditActionKey("something.new"), null);
    assert.equal(auditActionKey("toString"), null);
    assert.equal(auditActionKey("__proto__"), null);
  });

  it("calls a notification channel by the product's name", () => {
    assert.equal(channelLabel("telegram"), "Telegram");
    assert.equal(channelLabel("webhook"), "Webhook");
    assert.equal(channelLabel("custom"), "custom");
    assert.equal(channelLabel("constructor"), "constructor");
  });
});
