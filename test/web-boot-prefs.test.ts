import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_PREFERENCES, PREF_KEYS, preferencesFrom, resolveAppearance } from "../web/src/core/prefs.ts";

describe("preferencesFrom", () => {
  it("falls back to the defaults when reaching storage itself throws, so the first frame still follows a dark system", () => {
    const prefs = preferencesFrom(() => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    });
    assert.deepEqual(prefs, DEFAULT_PREFERENCES);
    assert.equal(resolveAppearance(prefs, true).theme, DEFAULT_PREFERENCES.nightTheme);
  });

  it("reads the saved preferences when storage is there", () => {
    const saved = new Map<string, string>([[PREF_KEYS.followSystem, "0"]]);
    const prefs = preferencesFrom(() => ({ getItem: (key: string) => saved.get(key) ?? null, setItem: () => {}, removeItem: () => {} }));
    assert.equal(prefs.followSystem, false);
  });
});
