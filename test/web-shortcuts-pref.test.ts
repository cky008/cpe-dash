import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_PREFERENCES, type KeyValueStorage, PREF_KEYS, loadPreferences, savePreference } from "../web/src/core/prefs.ts";

function memoryStorage(entries: Record<string, string> = {}): KeyValueStorage {
  const map = new Map(Object.entries(entries));
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k) };
}

describe("the one-key shortcuts preference", () => {
  it("is on unless this browser turned it off", () => {
    assert.equal(DEFAULT_PREFERENCES.singleKeyShortcuts, true);
    assert.equal(loadPreferences(memoryStorage()).singleKeyShortcuts, true);
    assert.equal(loadPreferences(memoryStorage({ [PREF_KEYS.singleKeyShortcuts]: "0" })).singleKeyShortcuts, false);
    assert.equal(loadPreferences(memoryStorage({ [PREF_KEYS.singleKeyShortcuts]: "junk" })).singleKeyShortcuts, true);
  });

  it("keeps a change across page loads", () => {
    const storage = memoryStorage();
    savePreference(storage, "singleKeyShortcuts", false);
    assert.equal(storage.getItem("fengsui.singleKeyShortcuts"), "0");
    assert.equal(loadPreferences(storage).singleKeyShortcuts, false);
    savePreference(storage, "singleKeyShortcuts", true);
    assert.equal(loadPreferences(storage).singleKeyShortcuts, true);
  });
});
