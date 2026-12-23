import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SignInSettingsResponse } from "../src/api-contract.ts";
import { DemoSignIn } from "../web/src/demo/sign-in.ts";

/** FengSui settings → Sign-in in the live demo: sample accounts, and switches that work in the page. */
describe("live demo: the sign-in settings stand-in", () => {
  const base = "/api/console/sign-in";
  const state = (demo: DemoSignIn): SignInSettingsResponse => demo.handle("GET", base, {})?.body as SignInSettingsResponse;

  it("opens with a linked account to look at and Cloudflare Access ready to turn on", () => {
    const demo = new DemoSignIn("https://cpe.example.com", () => Date.parse("2026-11-30T10:00:00.000Z"));
    const s = state(demo);
    assert.equal(s.github.callbackUrl, "https://cpe.example.com/api/auth/oauth/github/callback");
    assert.deepEqual(s.identities.map((i) => [i.provider, i.label, i.current]), [["github", "@octo-owner", true]]);
    assert.equal(s.access.detected?.email, "owner@example.com");
    assert.equal(s.open.enabled, false);
    assert.equal(demo.handle("GET", "/api/console", {}), null, "other routes are the daemon's");
    assert.equal(demo.handle("GET", `${base}/github`, {}), null);
    assert.equal(demo.handle("POST", `${base}/nothing-here`, {}), null);
    assert.equal(demo.handle("PUT", "/api/console/sign-in-elsewhere", {}), null);
  });

  it("links sample accounts without going anywhere, and removes them", () => {
    const demo = new DemoSignIn("https://cpe.example.com");
    assert.deepEqual(demo.handle("POST", `${base}/github/link`, {})?.body, { ok: true, url: "" });
    assert.deepEqual(demo.handle("POST", `${base}/github/create`, {})?.body, { ok: true, url: "" }, "the same account again is the same link");
    demo.handle("POST", `${base}/access`, { teamDomain: "example-team", audience: "0".repeat(64), link: true });
    demo.handle("POST", `${base}/access/link`, {});
    assert.deepEqual(state(demo).identities.map((i) => i.label), ["@octo-owner", "@demo-visitor", "owner@example.com"]);
    assert.equal(state(demo).access.teamDomain, "example-team.cloudflareaccess.com");
    const id = state(demo).identities[1]?.id ?? "";
    assert.equal(demo.handle("POST", `${base}/identities/remove`, { id })?.status, 200);
    assert.equal(state(demo).identities.length, 2);

    // A provider's setup removed: its accounts stay, unusable; set up again, they work again
    demo.handle("POST", `${base}/access`, { remove: true });
    assert.deepEqual(state(demo).identities.map((i) => i.usable), [true, false]);
    demo.handle("POST", `${base}/github`, { remove: true });
    assert.equal(state(demo).github.clientId, null);
    demo.handle("POST", `${base}/github`, { clientId: "Ov23liTESTCLIENT0001" });
    assert.equal(state(demo).github.clientId, "Ov23liTESTCLIENT0001");
    demo.handle("POST", `${base}/github`, { remove: true });
    demo.handle("POST", `${base}/github`, {});
    assert.equal(state(demo).identities[0]?.usable, true);
  });

  it("sets another sign-in service up and links an account of it", () => {
    const demo = new DemoSignIn("https://cpe.example.com");
    assert.equal(demo.handle("POST", `${base}/oidc/link`, {}), null, "nothing to link before it is set up");
    demo.handle("POST", `${base}/oidc`, { name: "Authentik", issuer: "https://id.example.com", clientId: "fengsui-console" });
    assert.deepEqual(state(demo).oidc, { name: "Authentik", issuer: "https://id.example.com", clientId: "fengsui-console", callbackUrl: "https://cpe.example.com/api/auth/oauth/oidc/callback" });
    assert.deepEqual(demo.handle("POST", `${base}/oidc/link`, {})?.body, { ok: true, url: "" });
    assert.equal(state(demo).identities.at(-1)?.label, "visitor@example.com");
    demo.handle("POST", `${base}/oidc`, { remove: true });
    assert.equal(state(demo).oidc.name, null);
    assert.equal(state(demo).identities.at(-1)?.usable, false);
    demo.handle("POST", `${base}/oidc`, {});
    assert.equal(state(demo).oidc.name, "OpenID Connect");
  });

  it("keeps the daemon's rule: no change leaves the owner without a sign-in", () => {
    const demo = new DemoSignIn("https://cpe.example.com");
    assert.equal(demo.handle("POST", `${base}/password`, { enabled: false })?.status, 200);
    const id = state(demo).identities[0]?.id ?? "";
    const refused = demo.handle("POST", `${base}/identities/remove`, { id });
    assert.equal(refused?.status, 409);
    assert.equal((refused?.body as { errorCode?: string }).errorCode, "WOULD_LOCK_OUT");
    assert.equal(state(demo).identities.length, 1, "nothing was changed");
    assert.equal(demo.handle("POST", `${base}/github`, { remove: true })?.status, 409);
    assert.equal(state(demo).github.clientId !== null, true);
    assert.equal(demo.handle("POST", `${base}/password`, { enabled: true })?.status, 200);
    assert.equal(demo.handle("POST", `${base}/identities/remove`, { id })?.status, 200);
  });

  it("turns open access on for the chosen networks, checked as the daemon checks them", () => {
    const demo = new DemoSignIn("https://cpe.example.com");
    assert.equal(demo.handle("POST", `${base}/open`, { enabled: true })?.status, 200);
    assert.deepEqual([state(demo).open.enabled, state(demo).open.clientCovered], [true, true]);
    assert.equal(demo.handle("POST", `${base}/open`, { enabled: true, networks: ["192.168.8.0/24"] })?.status, 200);
    assert.deepEqual([state(demo).open.networks, state(demo).open.clientCovered], [["192.168.8.0/24"], false]);
    const bad = demo.handle("POST", `${base}/open`, { enabled: true, networks: ["0.0.0.0/0"] });
    assert.equal(bad?.status, 400);
    assert.equal(demo.handle("POST", `${base}/open`, { enabled: false })?.status, 200);
    assert.equal(state(demo).open.enabled, false);
  });
});
