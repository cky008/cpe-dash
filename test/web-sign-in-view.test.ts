import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PASSWORD_ONLY, autoEntry, loginLayout, signInResultKey, takeSignInResult } from "../web/src/core/sign-in-view.ts";
import { en } from "../web/src/i18n/en.ts";
import { zhCN as zh } from "../web/src/i18n/zh-CN.ts";

describe("web core: the sign-in page beyond the password", () => {
  it("shows a client the ways it may sign in, and only a code and a password for the setup and the reset", () => {
    assert.deepEqual(loginLayout("login", PASSWORD_ONLY), { password: true, submit: true, github: false, access: false, open: false, oidc: null, codeOnly: false });
    const linkedOnly = { password: false, github: true, access: true, open: false, oidc: "Authentik" };
    assert.deepEqual(loginLayout("login", linkedOnly), { password: false, submit: false, github: true, access: true, open: false, oidc: "Authentik", codeOnly: false });
    assert.deepEqual(loginLayout("reset", linkedOnly), { password: true, submit: true, github: false, access: false, open: false, oidc: null, codeOnly: true });
    assert.equal(loginLayout("reset", PASSWORD_ONLY).codeOnly, false);
    assert.equal(loginLayout("setup", linkedOnly).codeOnly, false);
  });

  it("has words for every result of GitHub's round trip, in both languages", () => {
    assert.equal(signInResultKey(null), null);
    assert.equal(signInResultKey("ok"), null);
    for (const result of ["linked", "unknown", "failed", "unreachable", "expired", "cancelled", "limited", "off", "full"]) {
      const key = signInResultKey(result);
      assert.ok(key && zh[key].trim() && en[key].trim(), result);
    }
    assert.equal(signInResultKey("unknown"), "login.signin_unknown");
    assert.equal(signInResultKey("cancelled"), "login.signin_failed");
    assert.equal(signInResultKey("something-new"), "login.signin_failed");
    assert.equal(signInResultKey("constructor"), "login.signin_failed");
  });

  it("takes the result out of the address and keeps the rest of the query", () => {
    assert.deepEqual(takeSignInResult("?signin=unknown"), { result: "unknown", rest: "" });
    assert.deepEqual(takeSignInResult("?router=zte&signin=ok"), { result: "ok", rest: "?router=zte" });
    assert.deepEqual(takeSignInResult(""), { result: null, rest: "" });
  });

  it("enters by itself through open access or Cloudflare Access, but not right after signing out", () => {
    assert.equal(autoEntry(PASSWORD_ONLY, false), null);
    assert.equal(autoEntry({ ...PASSWORD_ONLY, access: true }, false), "access");
    assert.equal(autoEntry({ ...PASSWORD_ONLY, access: true, open: true }, false), "open");
    assert.equal(autoEntry({ ...PASSWORD_ONLY, access: true, open: true }, true), null);
  });
});
