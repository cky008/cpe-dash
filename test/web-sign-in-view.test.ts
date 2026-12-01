import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PASSWORD_ONLY, autoEntry, loginLayout, signInProblemKeys, signInResultKey, takeSignInResult } from "../web/src/core/sign-in-view.ts";
import { SETTINGS_TEXT } from "../web/src/i18n/settings.ts";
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
    for (const result of ["linked", "unknown", "failed", "unreachable", "expired", "cancelled", "limited", "off", "full", "credentials"]) {
      const key = signInResultKey(result);
      assert.ok(key && zh[key].trim() && en[key].trim(), result);
    }
    assert.equal(signInResultKey("unknown"), "login.signin_unknown");
    assert.equal(signInResultKey("cancelled"), "login.signin_failed");
    assert.equal(signInResultKey("credentials"), "login.signin_credentials");
    assert.equal(signInResultKey("something-new"), "login.signin_failed");
    assert.equal(signInResultKey("constructor"), "login.signin_failed");
  });

  it("says why a setup was not saved in the owner's language, whichever problem the daemon named", () => {
    for (const problem of ["name", "issuer", "client-id", "client-secret", "unreachable", "no-discovery", "not-issuer", "endpoint"] as const) {
      const keys = signInProblemKeys({ problem });
      assert.equal(keys.length, 1, problem);
      for (const key of keys) assert.ok(SETTINGS_TEXT["zh-CN"][key].trim() && SETTINGS_TEXT.en[key].trim(), problem);
    }
    // An endpoint pasted as the issuer: which one, and the issuer to use where the daemon could read it
    assert.deepEqual(signInProblemKeys({ problem: "endpoint", endpoint: "token", issuer: "https://id.example.com/app" }), ["signin_problem_endpoint", "signin_problem_endpoint_issuer"]);
    assert.ok(SETTINGS_TEXT["zh-CN"].signin_problem_endpoint.includes("{endpoint}") && SETTINGS_TEXT.en.signin_problem_endpoint_issuer.includes("{issuer}"));
    assert.deepEqual(signInProblemKeys({ problem: "something-new" } as unknown as Parameters<typeof signInProblemKeys>[0]), []);
    // Never the bare "fetch failed" of the daemon's own sentence
    assert.ok(!SETTINGS_TEXT["zh-CN"].signin_problem_unreachable.includes("fetch"));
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
