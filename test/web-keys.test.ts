import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isImeConfirm } from "../web/src/core/keys.ts";

describe("keys typed through an input method", () => {
  it("treats an Enter or Tab that confirms a composition as the input method's, not the page's", () => {
    // Chrome and Firefox: the confirming keydown still reports the composition
    assert.equal(isImeConfirm({ isComposing: true, keyCode: 13 }), true);
    // Safari: compositionend comes first, so isComposing is already false and only keyCode 229 tells
    assert.equal(isImeConfirm({ isComposing: false, keyCode: 229 }), true);
  });

  it("leaves an ordinary key press to the page", () => {
    assert.equal(isImeConfirm({ isComposing: false, keyCode: 13 }), false);
    assert.equal(isImeConfirm({ isComposing: false, keyCode: 9 }), false);
  });
});
