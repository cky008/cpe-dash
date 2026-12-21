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

describe("the console's initial privacy setting", () => {
  it("removes a previous opt-out even when storage is full and checks what actually persisted", () => {
    const key = PREF_KEYS.maskOnOpen;
    const saved = memoryStorage({ [key]: "0" });
    const quota = () => { throw new Error("quota"); };
    const full = { ...saved, setItem: quota };
    assert.equal(savePreference({ ...full, removeItem: quota }, "maskOnOpen", true), false);
    assert.equal(savePreference({ ...full, removeItem: () => undefined }, "maskOnOpen", true), false);
    assert.equal(saved.getItem(key), "0");
    assert.equal(savePreference(full, "maskOnOpen", true), true);
    assert.equal(saved.getItem(key), null);
    assert.equal(savePreference(full, "maskOnOpen", false), false);
    assert.equal(savePreference({ ...saved, setItem: () => undefined }, "maskOnOpen", false), false);
    assert.equal(savePreference({ ...saved, getItem: quota }, "maskOnOpen", true), false);
    assert.equal(savePreference({ ...memoryStorage(), temporary: true }, "maskOnOpen", false), false);
    assert.equal(loadPreferences(saved).maskOnOpen, true);
  });

  it("only starts unmasked after an explicit choice on this browser", () => {
    assert.equal(DEFAULT_PREFERENCES.maskOnOpen, true);
    for (const raw of ["", "false", "junk", "1", " 0"]) {
      assert.equal(loadPreferences(memoryStorage({ [PREF_KEYS.maskOnOpen]: raw })).maskOnOpen, true);
    }
    const storage = memoryStorage();
    assert.equal(loadPreferences(storage).maskOnOpen, true);
    savePreference(storage, "maskOnOpen", false);
    assert.equal(storage.getItem("fengsui.maskOnOpen"), "0");
    assert.equal(loadPreferences(storage).maskOnOpen, false);
    assert.equal(loadPreferences(memoryStorage()).maskOnOpen, true);
    savePreference(storage, "maskOnOpen", true);
    assert.equal(loadPreferences(storage).maskOnOpen, true);
  });
});
