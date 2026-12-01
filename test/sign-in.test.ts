import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import type { AuthStatusResponse, SignInSettingsResponse } from "../src/api-contract.ts";
import { forwardedByUnlistedProxy, loadConfig } from "../src/config.ts";
import { ConsoleSettings } from "../src/console-settings.ts";
import { createFengSuiCore, stopFengSuiCore } from "../src/core.ts";
import { StorageCipher } from "../src/encrypted-file.ts";
import { FengSuiMcpServer } from "../src/mcp-server.ts";
import {
  NETWORK_PRESETS,
  addressInNetworks,
  defaultSignInState,
  lockoutReason,
  normalizeIssuer,
  normalizeNetwork,
  normalizeTeamDomain,
  readAccessConfig,
  readGithubConfig,
  readOidcConfig,
  readOpenNetworks,
  sanitizeSignInState,
  SignInSetupError,
  tidyPasted,
  usableIdentities,
} from "../src/sign-in.ts";
import { AccessVerifier, OidcClient, SignInProviderError, githubAppFromManifest, githubAppManifest, githubAuthorizeUrl, githubIdentity, githubRegisterUrl, peekAccessAssertion, pkcePair } from "../src/sign-in-providers.ts";
import { SseEventBus } from "../src/sse-bus.ts";
import { EncryptedStateStore } from "../src/state-store.ts";
import { TimeSeriesRingBuffer } from "../src/timeseries.ts";
import { mockConnection } from "./helpers/connection.ts";
import { testHttpServer } from "./helpers/http-server.ts";
import { createStrictCpe } from "./helpers/strict-cpe.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";

/**
 * Signing in to the console without the password: the rules (what a valid setting is, what would lock the
 * owner out), the two providers against stand-ins for GitHub and Cloudflare Access, and the routes on the
 * daemon's own HTTP server.
 */

const TEAM = "example-team.cloudflareaccess.com";
const AUD = "a".repeat(64);
const GITHUB = { clientId: "Ov23liTESTCLIENT0001", clientSecret: "test_client_secret_000000000000" };

// ------------------------------------------------------------ stand-ins for the providers

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** GitHub: each authorization code belongs to an account; anything else is refused the way GitHub refuses. */
function fakeGithub(accounts: Record<string, { id: number; login: string }>) {
  const seen: Array<{ url: string; body: Record<string, unknown> | null }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    seen.push({ url, body });
    assert.equal(init?.redirect, "error", "no redirect is followed");
    if (url === "https://github.com/login/oauth/access_token") {
      const code = String(body?.["code"] ?? "");
      if (body?.["client_secret"] !== GITHUB.clientSecret) return json(200, { error: "incorrect_client_credentials" });
      return accounts[code] ? json(200, { access_token: `gho_test_${code}`, token_type: "bearer" }) : json(200, { error: "bad_verification_code" });
    }
    if (url.startsWith("https://api.github.com/app-manifests/")) {
      return url === "https://api.github.com/app-manifests/code_of_new_app/conversions"
        ? json(201, { id: 1, slug: "fengsui-console", client_id: GITHUB.clientId, client_secret: GITHUB.clientSecret, pem: "(the private key, which FengSui never keeps)", webhook_secret: "hook" })
        : json(404, { message: "Not Found" });
    }
    if (url === "https://api.github.com/user") {
      const token = new Headers(init?.headers).get("authorization")?.replace("Bearer gho_test_", "") ?? "";
      return accounts[token] ? json(200, accounts[token]) : json(401, { message: "Bad credentials" });
    }
    return json(404, {});
  }) as typeof fetch;
  return { fetchImpl, seen };
}

/** Cloudflare Access for one team: its signing key, the keys it publishes and assertions it signs. */
function fakeAccess(teamDomain = TEAM) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" });
  const state = { certRequests: 0, kid: "kid-1", down: false };
  const sign = (claims: Record<string, unknown>, opts: { kid?: string; alg?: string; key?: crypto.KeyObject } = {}): string => {
    const nowSec = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: opts.alg ?? "RS256", kid: opts.kid ?? state.kid, typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({ iss: `https://${teamDomain}`, aud: [AUD], sub: "user-0001", email: "owner@example.com", iat: nowSec, nbf: nowSec, exp: nowSec + 600, ...claims })
    ).toString("base64url");
    const signature = crypto.sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), opts.key ?? privateKey).toString("base64url");
    return `${header}.${payload}.${signature}`;
  };
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === `https://${teamDomain}/cdn-cgi/access/certs`) {
      state.certRequests += 1;
      if (state.down) throw new Error("connect ECONNREFUSED");
      return json(200, { keys: [{ ...jwk, kid: state.kid, alg: "RS256", use: "sig" }, { kty: "EC", kid: "other" }] });
    }
    return json(404, {});
  }) as typeof fetch;
  return { fetchImpl, sign, state };
}

/** As Authentik writes its issuers: with a slash at the end, which is part of the issuer. */
const ISSUER = "https://id.example.com/application/o/fengsui/";
/** A second application of the same service, and one of a service that writes its issuer without the slash (Keycloak). */
const OTHER_ISSUER = "https://id.example.com/application/o/other/";
const REALM_ISSUER = "https://id.example.com/realms/demo";
/** An issuer whose endpoints sit right under it, as a Cloudflare Access SaaS application's do: the addresses people paste by mistake. */
const SAAS_ISSUER = "https://id.example.com/cdn-cgi/access/sso/oidc/abc123";
const OIDC = { name: "Authentik", issuer: ISSUER, clientId: "fengsui-console", clientSecret: "test_oidc_secret_0000" };

/** A sign-in service that speaks OpenID Connect: its discovery document, keys, and a token endpoint where each code is a person. */
function fakeOidc(people: Record<string, Record<string, unknown>> = { code_of_owner: { sub: "u-1001", email: "owner@example.com" }, code_of_stranger: { sub: "u-6666", preferred_username: "stranger" } }) {
  const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const ec = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const state = {
    alg: "RS256" as "RS256" | "ES256" | "HS256",
    kid: "rsa-1" as string | undefined,
    claims: {} as Record<string, unknown>,
    discovery: {} as Record<string, unknown>,
    discoveryStatus: 200,
    nonce: "",
    tokenRequests: [] as Array<{ body: URLSearchParams; authorization: string | null }>,
    signWith: null as crypto.KeyObject | null,
    keys: null as unknown[] | null,
  };
  const idToken = (person: Record<string, unknown>): string => {
    const nowSec = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: state.alg, ...(state.kid === undefined ? {} : { kid: state.kid }) })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({ iss: ISSUER, aud: OIDC.clientId, exp: nowSec + 300, nonce: state.nonce, ...person, ...state.claims })).toString("base64url");
    const data = Buffer.from(`${header}.${payload}`);
    const signature = state.alg === "ES256" ? crypto.sign("sha256", data, { key: state.signWith ?? ec.privateKey, dsaEncoding: "ieee-p1363" }) : crypto.sign("RSA-SHA256", data, state.signWith ?? rsa.privateKey);
    return `${header}.${payload}.${signature.toString("base64url")}`;
  };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    // One discovery document per issuer, at the issuer without its terminating slash, as the specification has it
    const named = [ISSUER, OTHER_ISSUER, REALM_ISSUER, SAAS_ISSUER].find((issuer) => url === `${issuer.endsWith("/") ? issuer.slice(0, -1) : issuer}/.well-known/openid-configuration`);
    if (named === SAAS_ISSUER) {
      return json(200, { issuer: named, authorization_endpoint: `${named}/authorization`, token_endpoint: `${named}/token`, jwks_uri: `${named}/jwks`, userinfo_endpoint: `${named}/userinfo` });
    }
    if (named) {
      return json(state.discoveryStatus, { issuer: named, authorization_endpoint: "https://id.example.com/authorize", token_endpoint: "https://id.example.com/token", jwks_uri: "https://id.example.com/jwks", ...state.discovery });
    }
    // An endpoint's own address has no discovery document under it: a sign-in page answers there instead
    if (url === `${SAAS_ISSUER}/authorization/.well-known/openid-configuration`) return new Response("<!doctype html><title>Sign in</title>", { status: 200 });
    if (url === "https://id.example.com/jwks") {
      return json(200, { keys: state.keys ?? [{ ...rsa.publicKey.export({ format: "jwk" }), kid: "rsa-1", use: "sig" }, { ...ec.publicKey.export({ format: "jwk" }), kid: "ec-1" }, { kty: "RSA", kid: "enc", use: "enc", n: "AQAB", e: "AQAB" }, { kty: "oct", kid: "x" }] });
    }
    if (url === "https://id.example.com/token") {
      const body = new URLSearchParams(String(init?.body));
      const authorization = new Headers(init?.headers).get("authorization");
      state.tokenRequests.push({ body, authorization });
      // The secret, in the header or in the body, must be the one this service gave out
      const secret = authorization ? decodeURIComponent(Buffer.from(authorization.replace("Basic ", ""), "base64").toString("utf8").split(":")[1] ?? "") : body.get("client_secret");
      if (secret !== OIDC.clientSecret) return json(401, { error: "invalid_client" });
      const person = people[body.get("code") ?? ""];
      return person ? json(200, { access_token: "at", id_token: idToken(person) }) : json(400, { error: "invalid_grant" });
    }
    return json(404, {});
  }) as typeof fetch;
  return { fetchImpl, state, rsa, ec };
}

// ------------------------------------------------------------ the rules

describe("sign-in settings: what is valid (src/sign-in.ts)", () => {
  it("reads a team domain however it is written, and nothing that is not one", () => {
    assert.equal(normalizeTeamDomain("example-team"), TEAM);
    assert.equal(normalizeTeamDomain(` https://${TEAM}/cdn-cgi/access/certs `), TEAM);
    assert.equal(normalizeTeamDomain("Example-Team.CloudflareAccess.com"), TEAM);
    assert.equal(normalizeTeamDomain("evil.example.com"), null);
    assert.equal(normalizeTeamDomain("a.b.cloudflareaccess.com"), null);
    assert.equal(normalizeTeamDomain(""), null);
  });

  it("keeps the saved GitHub client secret when the same client ID is saved without one", () => {
    assert.deepEqual(readGithubConfig({ clientId: ` ${GITHUB.clientId} `, clientSecret: GITHUB.clientSecret }, null), GITHUB);
    assert.deepEqual(readGithubConfig({ clientId: GITHUB.clientId, clientSecret: "" }, GITHUB), GITHUB);
    assert.throws(() => readGithubConfig({ clientId: "Ov23liOTHERCLIENT002", clientSecret: "" }, GITHUB), /client secret/);
    assert.throws(() => readGithubConfig({ clientId: "no", clientSecret: GITHUB.clientSecret }, null), /Client ID/);
    assert.throws(() => readGithubConfig({}, null), /Client ID/);
  });

  it("reads a Cloudflare Access setup: team domain and AUD tag", () => {
    assert.deepEqual(readAccessConfig({ teamDomain: "example-team", audience: AUD.toUpperCase() }), { teamDomain: TEAM, audience: AUD });
    assert.throws(() => readAccessConfig({ teamDomain: "example.com", audience: AUD }), /team domain/);
    assert.throws(() => readAccessConfig({ teamDomain: TEAM, audience: "short" }), /AUD/);
    assert.throws(() => readAccessConfig({}), /team domain/);
  });

  it("reads an OpenID Connect setup: an HTTPS issuer, and the saved secret kept for the same client", () => {
    // The slash at the end is the service's to decide, and is kept as written
    assert.equal(normalizeIssuer(" https://id.example.com/application/o/fengsui/ "), ISSUER);
    assert.equal(normalizeIssuer("https://id.example.com/application/o/fengsui"), "https://id.example.com/application/o/fengsui");
    assert.equal(normalizeIssuer("https://accounts.example.com"), "https://accounts.example.com");
    assert.equal(normalizeIssuer("https://tenant.example.com/"), "https://tenant.example.com/");
    assert.equal(normalizeIssuer("HTTPS://ID.Example.com/realms/demo"), REALM_ISSUER);
    // What people paste is met halfway: the document's own address, no scheme, characters nobody sees
    assert.equal(normalizeIssuer(`${REALM_ISSUER}/.well-known/openid-configuration`), REALM_ISSUER);
    assert.equal(normalizeIssuer("https://id.example.com/application/o/fengsui/.well-known/openid-configuration"), "https://id.example.com/application/o/fengsui");
    assert.equal(normalizeIssuer("id.example.com/realms/demo"), REALM_ISSUER);
    assert.equal(normalizeIssuer("accounts.example.com"), "https://accounts.example.com");
    assert.equal(normalizeIssuer("\u200b https://id.example.com/realms/\u200ddemo\ufeff \u2060"), REALM_ISSUER);
    assert.equal(normalizeIssuer(""), null);
    assert.equal(tidyPasted(" \u200bfengsui\u200c-console\ufeff\n"), "fengsui-console");
    for (const bad of ["http://id.example.com", "https://user:pw@id.example.com", "https://id.example.com/?x=1", "https://id.example.com/#f", "not a url", `https://id.example.com/${"a".repeat(300)}`]) {
      assert.equal(normalizeIssuer(bad), null, bad);
    }
    assert.deepEqual(readOidcConfig({ ...OIDC, issuer: ` ${ISSUER} ` }, null), OIDC);
    assert.equal(sanitizeSignInState({ oidc: { ...OIDC, issuer: "https://tenant.example.com/" } }).oidc?.issuer, "https://tenant.example.com/");
    assert.deepEqual(readOidcConfig({ ...OIDC, clientSecret: "" }, OIDC), OIDC);
    assert.deepEqual(readOidcConfig({ ...OIDC, clientId: ` ${OIDC.clientId}\u200b`, clientSecret: `\ufeff${OIDC.clientSecret} ` }, null), OIDC, "what was pasted along unseen is dropped");
    // Which field is wrong goes with the refusal, for the console to say in the owner's language
    const problem = (run: () => unknown): string => {
      try {
        run();
      } catch (err) {
        return err instanceof SignInSetupError ? err.problem : "another error";
      }
      return "accepted";
    };
    assert.equal(problem(() => readOidcConfig({ ...OIDC, name: "" }, null)), "name");
    assert.equal(problem(() => readOidcConfig({ ...OIDC, issuer: "http://id.example.com" }, null)), "issuer");
    assert.equal(problem(() => readOidcConfig({ ...OIDC, clientId: "has space" }, null)), "client-id");
    assert.equal(problem(() => readOidcConfig({ ...OIDC, clientSecret: "" }, null)), "client-secret");
    assert.equal(problem(() => readGithubConfig({ clientId: "no", clientSecret: GITHUB.clientSecret }, null)), "client-id");
    assert.equal(problem(() => readGithubConfig({ clientId: GITHUB.clientId, clientSecret: "short" }, null)), "client-secret");
    assert.deepEqual(readGithubConfig({ clientId: `\u200b${GITHUB.clientId}`, clientSecret: ` ${GITHUB.clientSecret}\u200b` }, null), GITHUB);
    assert.throws(() => readOidcConfig({ ...OIDC, clientSecret: "", clientId: "another-client" }, OIDC), /client secret/);
    assert.throws(() => readOidcConfig({ ...OIDC, name: " " }, null), /"name"/);
    assert.throws(() => readOidcConfig({ ...OIDC, name: 5 }, null), /"name"/);
    assert.throws(() => readOidcConfig({ ...OIDC, issuer: "http://id.example.com" }, null), /issuer/);
    assert.throws(() => readOidcConfig({ ...OIDC, issuer: 5 }, null), /issuer/);
    assert.throws(() => readOidcConfig({ ...OIDC, clientId: "has space" }, null), /client ID/);
    assert.deepEqual(sanitizeSignInState({ oidc: OIDC }).oidc, OIDC);
    assert.equal(sanitizeSignInState({ oidc: { ...OIDC, issuer: "http://id.example.com" } }).oidc, null);
    assert.equal(sanitizeSignInState({ oidc: { ...OIDC, clientSecret: "" } }).oidc, null);
    const identity = { id: "idn_o", provider: "oidc" as const, subject: `${ISSUER} u-1001`, label: "owner@example.com", addedAtIso: "", lastUsedAtIso: null };
    const base = { ...defaultSignInState(), identities: [identity] };
    assert.deepEqual(usableIdentities(base), []);
    assert.deepEqual(usableIdentities({ ...base, oidc: OIDC }), [identity]);
    assert.deepEqual(usableIdentities({ ...base, oidc: { ...OIDC, issuer: "https://other.example.com" } }), [], "another issuer's accounts do not carry over");
  });

  it("takes named networks and CIDR blocks for open access, and refuses a block that is everyone", () => {
    assert.deepEqual(readOpenNetworks(["tailscale"]), [...NETWORK_PRESETS.tailscale]);
    assert.deepEqual(readOpenNetworks(["tailscale", "100.64.0.0/10", "192.168.8.0/24", "192.168.8.20"]), [...NETWORK_PRESETS.tailscale, "192.168.8.0/24", "192.168.8.20/32"]);
    assert.ok(readOpenNetworks(["lan"]).includes("10.0.0.0/8"));
    for (const bad of [[], ["0.0.0.0/0"], ["::/0"], ["10.0.0.0/7"], ["not-a-network"], [42], ["10.0.0.0/8/8"], ["10.0.0.0/x"], "tailscale", Array.from({ length: 17 }, () => "tailscale")]) {
      assert.throws(() => readOpenNetworks(bad), /network/, JSON.stringify(bad));
    }
    assert.equal(normalizeNetwork("FD7A:115C:A1E0::/48"), "fd7a:115c:a1e0::/48");
  });

  it("matches a client address against the networks: tailnet addresses in, everything else out", () => {
    const tailnet = NETWORK_PRESETS.tailscale;
    assert.equal(addressInNetworks("100.101.102.103", tailnet), true);
    assert.equal(addressInNetworks("::ffff:100.101.102.103", tailnet), true);
    assert.equal(addressInNetworks("fd7a:115c:a1e0::1234", tailnet), true);
    assert.equal(addressInNetworks("192.168.8.20", tailnet), false);
    assert.equal(addressInNetworks("127.0.0.1", tailnet), false, "loopback is a reverse proxy's address as often as the owner's");
    assert.equal(addressInNetworks("2001:db8::42", tailnet), false);
    assert.equal(addressInNetworks("not an address", tailnet), false);
    assert.equal(addressInNetworks("192.168.8.20", ["junk", "192.168.8.0/24"]), true);
  });

  it("drops whatever a stored file holds that is not a valid setting", () => {
    assert.deepEqual(sanitizeSignInState(undefined), defaultSignInState());
    assert.deepEqual(sanitizeSignInState("nonsense"), defaultSignInState());
    const identity = { id: "idn_1", provider: "github", subject: "1001", label: "@octo-owner", addedAtIso: "2026-11-30T10:00:00.000Z", lastUsedAtIso: null };
    const state = sanitizeSignInState({
      passwordEnabled: false,
      github: GITHUB,
      access: { teamDomain: "evil.example.com", audience: AUD },
      identities: [identity, { ...identity, id: "idn_2" }, { ...identity, id: "idn_3", provider: "gitlab" }, { id: "idn_4" }, "junk"],
      open: { enabled: true, networks: ["100.64.0.0/10", "0.0.0.0/0", 7] },
    });
    assert.equal(state.passwordEnabled, false);
    assert.deepEqual(state.github, GITHUB);
    assert.equal(state.access, null, "a team domain that is not Cloudflare's is not kept");
    assert.deepEqual(state.identities, [identity], "the same account twice, an unknown provider and junk are dropped");
    assert.deepEqual(state.open, { enabled: true, networks: ["100.64.0.0/10"] });
    assert.equal(sanitizeSignInState({ open: { enabled: true, networks: [] } }).open.enabled, false, "open access with no network is off");
  });

  it("knows which linked accounts can sign in, and when a change would leave no way in", () => {
    const github = { id: "idn_g", provider: "github" as const, subject: "1001", label: "@octo-owner", addedAtIso: "", lastUsedAtIso: null };
    const access = { id: "idn_a", provider: "cloudflare-access" as const, subject: `${TEAM}/user-0001`, label: "owner@example.com", addedAtIso: "", lastUsedAtIso: null };
    const base = { ...defaultSignInState(), identities: [github, access] };
    assert.deepEqual(usableIdentities(base), [], "no provider is set up");
    assert.deepEqual(usableIdentities({ ...base, github: GITHUB }), [github]);
    assert.deepEqual(usableIdentities({ ...base, access: { teamDomain: TEAM, audience: AUD } }), [access]);
    assert.deepEqual(usableIdentities({ ...base, access: { teamDomain: "other-team.cloudflareaccess.com", audience: AUD } }), [], "an identity of another team");

    assert.equal(lockoutReason(base, true), null, "the password");
    assert.match(lockoutReason(base, false) ?? "", /No console password is set/);
    assert.match(lockoutReason({ ...base, passwordEnabled: false }, true) ?? "", /turn password sign-in back on/);
    assert.equal(lockoutReason({ ...base, passwordEnabled: false, github: GITHUB }, true), null, "a linked account");
    assert.match(lockoutReason({ ...base, passwordEnabled: false, open: { enabled: true, networks: ["100.64.0.0/10"] } }, true) ?? "", /turn password/, "open access is not a sign-in of the owner's own");
  });
});

// ------------------------------------------------------------ the providers

describe("a reverse proxy nobody listed (src/config.ts)", () => {
  it("is known by a forwarding header from a peer that is not a trusted proxy", () => {
    const forwarded = { "x-forwarded-for": "203.0.113.10" };
    assert.equal(forwardedByUnlistedProxy("172.18.0.2", forwarded, []), true);
    assert.equal(forwardedByUnlistedProxy("::ffff:172.18.0.2", { via: "1.1 proxy" }, ["10.0.0.0/8"]), true);
    assert.equal(forwardedByUnlistedProxy("172.18.0.2", forwarded, ["172.18.0.0/16"]), false, "a listed proxy: its header is believed instead");
    assert.equal(forwardedByUnlistedProxy("192.168.8.20", {}, []), false, "a visitor, straight");
    assert.equal(forwardedByUnlistedProxy("192.168.8.20", { "x-forwarded-for": undefined }, []), false);
    assert.equal(forwardedByUnlistedProxy(undefined, forwarded, ["172.18.0.0/16"]), true, "no peer address is nobody's proxy");
  });
});

describe("GitHub sign-in (src/sign-in-providers.ts)", () => {
  it("sends the browser to GitHub with PKCE and no scope, and prefills the app registration", () => {
    const { verifier, challenge } = pkcePair();
    assert.equal(crypto.createHash("sha256").update(verifier).digest("base64url"), challenge);
    const url = new URL(githubAuthorizeUrl(GITHUB, { redirectUri: "https://cpe.example.com/api/auth/oauth/github/callback", state: "s".repeat(64), codeChallenge: challenge }));
    assert.equal(url.origin + url.pathname, "https://github.com/login/oauth/authorize");
    assert.equal(url.searchParams.get("client_id"), GITHUB.clientId);
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(url.searchParams.get("scope"), null);
    assert.ok(!url.toString().includes(GITHUB.clientSecret));
    const register = new URL(githubRegisterUrl("https://cpe.example.com", "https://cpe.example.com/api/auth/oauth/github/callback"));
    assert.equal(register.searchParams.get("oauth_application[callback_url]"), "https://cpe.example.com/api/auth/oauth/github/callback");
    assert.equal(register.searchParams.get("oauth_application[url]"), "https://cpe.example.com");
  });

  it("trades a code for the account's ID and name, and tells a refusal from no answer", async () => {
    const github = fakeGithub({ code_of_owner: { id: 1001, login: "octo-owner" } });
    const grant = { redirectUri: "https://cpe.example.com/api/auth/oauth/github/callback", codeVerifier: "v".repeat(43) };
    assert.deepEqual(await githubIdentity(GITHUB, { ...grant, code: "code_of_owner" }, github.fetchImpl), { provider: "github", subject: "1001", label: "@octo-owner" });
    assert.equal(github.seen[0]?.body?.["code_verifier"], grant.codeVerifier);

    const refused = async (run: Promise<unknown>, reason: string, pattern: RegExp): Promise<void> => {
      await assert.rejects(run, (err: unknown) => err instanceof SignInProviderError && err.reason === reason && pattern.test(err.message));
    };
    await refused(githubIdentity(GITHUB, { ...grant, code: "made_up_code" }, github.fetchImpl), "refused", /bad_verification_code/);
    await refused(githubIdentity({ ...GITHUB, clientSecret: "another_secret_0000000000" }, { ...grant, code: "code_of_owner" }, github.fetchImpl), "refused", /incorrect_client_credentials/);
    await refused(githubIdentity(GITHUB, { ...grant, code: "x" }, (async () => json(503, {})) as typeof fetch), "refused", /HTTP 503/);
    await refused(githubIdentity(GITHUB, { ...grant, code: "x" }, (async () => { throw new Error("offline"); }) as typeof fetch), "unreachable", /No answer from github.com: offline/);
    await refused(githubIdentity(GITHUB, { ...grant, code: "x" }, (async () => new Response("<html>")) as typeof fetch), "unreachable", /not JSON/);
    await refused(githubIdentity(GITHUB, { ...grant, code: "x" }, (async () => json(200, [1])) as typeof fetch), "unreachable", /not an object/);
    // A token GitHub hands out but no account behind it
    const noUser = (async (input: string | URL | Request) => (String(input).includes("access_token") ? json(200, { access_token: "gho_x" }) : json(200, { id: "1001" }))) as typeof fetch;
    await refused(githubIdentity(GITHUB, { ...grant, code: "x" }, noUser), "refused", /whose account/);
  });
});

describe("a GitHub App at one click (src/sign-in-providers.ts)", () => {
  it("describes an app that only signs in: no permissions, no events, no webhook, open to a second account", () => {
    const manifest = githubAppManifest({ origin: "https://cpe.example.com", callbackUrl: "https://cpe.example.com/api/auth/oauth/github/callback", redirectUrl: "https://cpe.example.com/api/auth/oauth/github/created", suffix: "a1b2c3" });
    assert.equal(manifest["name"], "FengSui console a1b2c3");
    assert.ok(String(manifest["name"]).length <= 34, "GitHub's limit for an app name");
    assert.deepEqual(manifest["callback_urls"], ["https://cpe.example.com/api/auth/oauth/github/callback"]);
    assert.equal(manifest["redirect_url"], "https://cpe.example.com/api/auth/oauth/github/created");
    assert.equal(manifest["public"], true, "a private app lets only its owner's account sign in");
    assert.deepEqual(manifest["default_permissions"], {});
    assert.deepEqual(manifest["default_events"], []);
    // GitHub refuses a webhook address on localhost or a private network, and signing in needs no webhook
    assert.equal("hook_attributes" in manifest, false);
    assert.ok(!JSON.stringify(githubAppManifest({ origin: "http://localhost:18384", callbackUrl: "http://localhost:18384/api/auth/oauth/github/callback", redirectUrl: "http://localhost:18384/api/auth/oauth/github/created", suffix: "a1b2c3" })).includes("hook"));
  });

  it("takes the new app's client ID and secret from GitHub and nothing else", async () => {
    const github = fakeGithub({});
    assert.deepEqual(await githubAppFromManifest("code_of_new_app", github.fetchImpl), { clientId: GITHUB.clientId, clientSecret: GITHUB.clientSecret });
    await assert.rejects(githubAppFromManifest("spent_code", github.fetchImpl), (err: unknown) => err instanceof SignInProviderError && err.reason === "refused" && /HTTP 404/.test(err.message));
    await assert.rejects(githubAppFromManifest("x", (async () => json(201, { client_id: GITHUB.clientId })) as typeof fetch), (err: unknown) => err instanceof SignInProviderError && err.reason === "refused");
  });
});

describe("any OpenID Connect service (src/sign-in-providers.ts)", () => {
  const grant = { redirectUri: "https://cpe.example.com/api/auth/oauth/oidc/callback", codeVerifier: "v".repeat(43), nonce: "n-1" };
  const refused = (pattern: RegExp) => (err: unknown) => err instanceof SignInProviderError && err.reason === "refused" && pattern.test(err.message);
  const unreachable = (pattern: RegExp) => (err: unknown) => err instanceof SignInProviderError && err.reason === "unreachable" && pattern.test(err.message);

  it("sends the browser where the issuer's own discovery document says, with PKCE and a nonce", async () => {
    const idp = fakeOidc();
    const url = new URL(await new OidcClient({ fetchImpl: idp.fetchImpl }).authorizeUrl(OIDC, { redirectUri: grant.redirectUri, state: "s".repeat(64), codeChallenge: "c".repeat(43), nonce: "n-1" }));
    assert.equal(url.origin + url.pathname, "https://id.example.com/authorize");
    assert.deepEqual(
      ["response_type", "client_id", "scope", "nonce", "code_challenge_method"].map((key) => url.searchParams.get(key)),
      ["code", OIDC.clientId, "openid email profile", "n-1", "S256"]
    );
    assert.ok(!url.toString().includes(OIDC.clientSecret));
  });

  it("reads who signed in from a verified ID token: RS256 or ES256, with or without a key ID", async () => {
    const idp = fakeOidc();
    idp.state.nonce = "n-1";
    const client = new OidcClient({ fetchImpl: idp.fetchImpl });
    assert.deepEqual(await client.identity(OIDC, { ...grant, code: "code_of_owner" }), { provider: "oidc", subject: `${ISSUER} u-1001`, label: "owner@example.com" });
    assert.equal((await client.identity(OIDC, { ...grant, code: "code_of_stranger" })).label, "stranger");
    const sent = idp.state.tokenRequests[0];
    assert.equal(sent?.body.get("code_verifier"), grant.codeVerifier);
    assert.equal(sent?.body.get("client_secret"), null, "the secret goes in the Authorization header by default");
    assert.equal(sent?.authorization, `Basic ${Buffer.from(`${OIDC.clientId}:${OIDC.clientSecret}`).toString("base64")}`);

    idp.state.alg = "ES256";
    idp.state.kid = "ec-1";
    idp.state.claims = { aud: [OIDC.clientId, "another"], email: "", name: "The Owner" };
    assert.equal((await client.identity(OIDC, { ...grant, code: "code_of_owner" })).label, "The Owner");
    idp.state.claims = { email: 5 };
    assert.equal((await client.identity(OIDC, { ...grant, code: "code_of_owner" })).label, "u-1001");

    // A service that takes the secret in the body only, and publishes one key without naming it in the token
    const single = fakeOidc();
    single.state.nonce = "n-1";
    single.state.kid = undefined;
    single.state.discovery = { token_endpoint_auth_methods_supported: ["client_secret_post"] };
    single.state.keys = [{ ...single.rsa.publicKey.export({ format: "jwk" }) }];
    assert.equal((await new OidcClient({ fetchImpl: single.fetchImpl }).identity(OIDC, { ...grant, code: "code_of_owner" })).label, "owner@example.com");
    assert.equal(single.state.tokenRequests[0]?.body.get("client_secret"), OIDC.clientSecret);
    assert.equal(single.state.tokenRequests[0]?.authorization, null);
  });

  it("refuses a token that is not this sign-in's: another issuer, application or nonce, stale, forged, or signed some other way", async () => {
    const idp = fakeOidc();
    idp.state.nonce = "n-1";
    const client = new OidcClient({ fetchImpl: idp.fetchImpl });
    const attempt = (claims: Record<string, unknown>): Promise<unknown> => {
      idp.state.claims = claims;
      return client.identity(OIDC, { ...grant, code: "code_of_owner" });
    };
    await assert.rejects(attempt({ iss: "https://evil.example.com" }), refused(/issued by someone else/));
    await assert.rejects(attempt({ aud: "another-client" }), refused(/another application/));
    await assert.rejects(attempt({ nonce: "n-2" }), refused(/another sign-in/));
    await assert.rejects(attempt({ exp: Math.floor(Date.now() / 1000) - 3600 }), refused(/expired/));
    await assert.rejects(attempt({ exp: "soon" }), refused(/expired/));
    await assert.rejects(attempt({ sub: "" }), refused(/names nobody/));
    idp.state.claims = {};
    await assert.rejects(client.identity(OIDC, { ...grant, code: "made_up" }), refused(/invalid_grant/));
    // A secret the service does not know is a setup to correct, and is told apart from a sign-in that failed
    await assert.rejects(client.identity({ ...OIDC, clientSecret: "another_oidc_secret_00" }, { ...grant, code: "code_of_owner" }), (err: unknown) => err instanceof SignInProviderError && err.credentials && /invalid_client/.test(err.message));
    await assert.rejects(client.identity(OIDC, { ...grant, code: "made_up" }), (err: unknown) => err instanceof SignInProviderError && !err.credentials);
    idp.state.signWith = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    await assert.rejects(client.identity(OIDC, { ...grant, code: "code_of_owner" }), refused(/signature does not match/));
    idp.state.signWith = null;
    idp.state.kid = "ec-1";
    await assert.rejects(client.identity(OIDC, { ...grant, code: "code_of_owner" }), refused(/key the service does not publish/), "an RSA signature named after the EC key");
    idp.state.kid = "enc";
    await assert.rejects(client.identity(OIDC, { ...grant, code: "code_of_owner" }), refused(/key the service does not publish/), "a key published for encryption signs nothing");
    idp.state.kid = "rsa-1";
    idp.state.alg = "HS256";
    await assert.rejects(client.identity(OIDC, { ...grant, code: "code_of_owner" }), refused(/does not check/));
    const garbled = (async (input: string | URL | Request, init?: RequestInit) => (String(input).endsWith("/token") ? json(200, { id_token: "only.two" }) : idp.fetchImpl(input, init))) as typeof fetch;
    await assert.rejects(new OidcClient({ fetchImpl: garbled }).identity(OIDC, { ...grant, code: "x" }), refused(/not a signed token/));
    const noToken = (async (input: string | URL | Request, init?: RequestInit) => (String(input).endsWith("/token") ? json(200, {}) : idp.fetchImpl(input, init))) as typeof fetch;
    await assert.rejects(new OidcClient({ fetchImpl: noToken }).identity(OIDC, { ...grant, code: "x" }), refused(/HTTP 200/));
  });

  it("saves an issuer as the service writes it, with its slash at the end or without, and compares it exactly from then on", async () => {
    const idp = fakeOidc();
    idp.state.nonce = "n-1";
    const client = new OidcClient({ fetchImpl: idp.fetchImpl });
    // Typed with a slash too few or too many: the same document at the same address, saved in the service's spelling
    assert.equal(await client.resolveIssuer("https://id.example.com/application/o/fengsui"), ISSUER);
    assert.equal(await client.resolveIssuer(ISSUER), ISSUER);
    assert.equal(await client.resolveIssuer(`${REALM_ISSUER}/`), REALM_ISSUER);
    assert.equal(await client.resolveIssuer(REALM_ISSUER), REALM_ISSUER);
    await assert.rejects(client.resolveIssuer(`${ISSUER}/`), unreachable(/check the issuer URL/), "two slashes are another address");
    // A service whose issuer ends in a slash signs in: the document and the token both carry it
    assert.equal((await client.identity(OIDC, { ...grant, code: "code_of_owner" })).subject, `${ISSUER} u-1001`);
    // Once saved, nothing is forgiven: a setup that lost the slash is not this issuer's
    const fresh = new OidcClient({ fetchImpl: idp.fetchImpl });
    await assert.rejects(fresh.identity({ ...OIDC, issuer: "https://id.example.com/application/o/fengsui" }, { ...grant, code: "code_of_owner" }), refused(/not this issuer's \(it names https:\/\/id\.example\.com\/application\/o\/fengsui\/;/));
    await assert.rejects(fresh.resolveIssuer(OTHER_ISSUER.replace("other", "fengsui/x")), unreachable(/check the issuer URL/));
    const nameless = (async () => json(200, { authorization_endpoint: "https://id.example.com/authorize", token_endpoint: "https://id.example.com/token", jwks_uri: "https://id.example.com/jwks" })) as typeof fetch;
    await assert.rejects(new OidcClient({ fetchImpl: nameless }).resolveIssuer(ISSUER), refused(/it names no issuer/));
  });

  it("says which address was pasted when it is one of the service's endpoints, and what the issuer is", async () => {
    const idp = fakeOidc();
    const client = new OidcClient({ fetchImpl: idp.fetchImpl });
    const pasted = (endpoint: string, issuer: string | null) => (err: unknown) =>
      err instanceof SignInProviderError && err.reason === "refused" && err.problem === "endpoint" && err.endpoint === endpoint && err.issuer === issuer;
    // The endpoints sit next to the issuer on the service's page: its own document lists the address typed
    for (const endpoint of ["authorization", "token", "jwks", "userinfo"]) {
      await assert.rejects(client.resolveIssuer(`${SAAS_ISSUER}/${endpoint}`), pasted(endpoint, SAAS_ISSUER), endpoint);
    }
    await assert.rejects(client.resolveIssuer(`${SAAS_ISSUER}/token/`), pasted("token", SAAS_ISSUER));
    assert.equal(await client.resolveIssuer(SAAS_ISSUER), SAAS_ISSUER, "the issuer itself is saved");
    // Endpoints that live elsewhere than under the issuer: the name of the address still says what it is
    await assert.rejects(client.resolveIssuer("https://id.example.com/token"), pasted("token", null));
    await assert.rejects(client.resolveIssuer("https://id.example.com/oauth2/v2/auth"), pasted("authorization", null));
    await assert.rejects(client.resolveIssuer("https://id.example.com/oauth2/v3/certs"), pasted("jwks", null));
    // Anything else without a document is a wrong issuer, no more; so is a page where the document should be
    const wrong = (problem: string) => (err: unknown) => err instanceof SignInProviderError && err.problem === problem && err.endpoint === null;
    await assert.rejects(client.resolveIssuer("https://id.example.com/application/o/nobody/"), wrong("no-discovery"));
    await assert.rejects(client.resolveIssuer("https://id.example.com"), wrong("no-discovery"));
    await assert.rejects(new OidcClient({ fetchImpl: (async () => new Response("<html>")) as typeof fetch }).resolveIssuer(ISSUER), wrong("no-discovery"));
    await assert.rejects(new OidcClient({ fetchImpl: (async () => { throw new Error("fetch failed"); }) as typeof fetch }).resolveIssuer(ISSUER), wrong("unreachable"));
    idp.state.discovery = { issuer: "https://evil.example.com" };
    await assert.rejects(client.resolveIssuer(ISSUER), wrong("not-issuer"));
  });

  it("follows only a discovery document that is the issuer's own, over HTTPS", async () => {
    const check = async (change: (idp: ReturnType<typeof fakeOidc>) => void): Promise<void> => {
      const idp = fakeOidc();
      change(idp);
      await new OidcClient({ fetchImpl: idp.fetchImpl }).resolveIssuer(OIDC.issuer);
    };
    await check(() => undefined);
    await assert.rejects(check((idp) => (idp.state.discovery = { issuer: "https://evil.example.com" })), refused(/not this issuer's/));
    await assert.rejects(check((idp) => (idp.state.discovery = { token_endpoint: "http://id.example.com/token" })), refused(/every endpoint must be HTTPS/));
    await assert.rejects(check((idp) => (idp.state.discovery = { jwks_uri: "not a url" })), refused(/not this issuer's/));
    await assert.rejects(check((idp) => (idp.state.discovery = { authorization_endpoint: 5 })), refused(/not this issuer's/));
    await assert.rejects(check((idp) => (idp.state.discoveryStatus = 404)), unreachable(/check the issuer URL/));
    // The document is read once an hour, the keys again only for a key ID the cache lacks (and then not every time)
    const idp = fakeOidc();
    idp.state.nonce = "n-1";
    let nowMs = Date.now();
    let requests = 0;
    const counting = ((input: string | URL | Request, init?: RequestInit) => {
      requests += String(input).endsWith("/token") ? 0 : 1;
      return idp.fetchImpl(input, init);
    }) as typeof fetch;
    const client = new OidcClient({ fetchImpl: counting, now: () => nowMs });
    await client.identity(OIDC, { ...grant, code: "code_of_owner" });
    await client.identity(OIDC, { ...grant, code: "code_of_owner" });
    assert.equal(requests, 2, "discovery and keys, once each");
    idp.state.kid = "rsa-2";
    await assert.rejects(client.identity(OIDC, { ...grant, code: "code_of_owner" }), refused(/does not publish/));
    assert.equal(requests, 2);
    nowMs += 61_000;
    await assert.rejects(client.identity(OIDC, { ...grant, code: "code_of_owner" }), refused(/does not publish/));
    assert.equal(requests, 3, "the keys are asked for again after a minute");
    const noKeys = (async (input: string | URL | Request, init?: RequestInit) => (String(input).endsWith("/jwks") ? json(500, {}) : idp.fetchImpl(input, init))) as typeof fetch;
    idp.state.kid = "rsa-1";
    await assert.rejects(new OidcClient({ fetchImpl: noKeys }).identity(OIDC, { ...grant, code: "code_of_owner" }), unreachable(/published no keys/));
  });
});

describe("Cloudflare Access sign-in (src/sign-in-providers.ts)", () => {
  const config = { teamDomain: TEAM, audience: AUD };
  const refusedWith = (pattern: RegExp) => (err: unknown) => err instanceof SignInProviderError && err.reason === "refused" && pattern.test(err.message);

  it("accepts an assertion the team signed for this application, and names the person", async () => {
    const access = fakeAccess();
    const verifier = new AccessVerifier({ fetchImpl: access.fetchImpl });
    assert.deepEqual(await verifier.verify(config, access.sign({})), { provider: "cloudflare-access", subject: `${TEAM}/user-0001`, label: "owner@example.com" });
    assert.deepEqual(await verifier.verify(config, access.sign({ email: "", sub: "user-0002" })), { provider: "cloudflare-access", subject: `${TEAM}/user-0002`, label: "user-0002" });
    assert.equal(access.state.certRequests, 1, "the team's keys are fetched once and cached");
  });

  it("refuses everything else: another application, another team, a forged or stale token, a service token", async () => {
    const access = fakeAccess();
    const verifier = new AccessVerifier({ fetchImpl: access.fetchImpl });
    const stranger = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    const nowSec = Math.floor(Date.now() / 1000);
    await assert.rejects(verifier.verify(config, access.sign({ aud: ["b".repeat(64)] })), refusedWith(/another Access application/));
    await assert.rejects(verifier.verify(config, access.sign({ aud: 7 })), refusedWith(/another Access application/));
    await assert.rejects(verifier.verify(config, access.sign({ iss: "https://other-team.cloudflareaccess.com" })), refusedWith(/another team/));
    await assert.rejects(verifier.verify(config, access.sign({}, { key: stranger })), refusedWith(/signature does not match/));
    await assert.rejects(verifier.verify(config, access.sign({ exp: nowSec - 3600 })), refusedWith(/expired/));
    await assert.rejects(verifier.verify(config, access.sign({ nbf: nowSec + 3600 })), refusedWith(/not valid yet/));
    await assert.rejects(verifier.verify(config, access.sign({ sub: "" })), refusedWith(/service token/));
    await assert.rejects(verifier.verify(config, access.sign({}, { alg: "none" })), refusedWith(/not signed the way Access signs/));
    await assert.rejects(verifier.verify(config, "only.two"), refusedWith(/not a signed token/));
    await assert.rejects(verifier.verify(config, "a.b.c.d"), refusedWith(/not a signed token/));
    await assert.rejects(verifier.verify(config, ""), refusedWith(/missing or too long/));
    await assert.rejects(verifier.verify(config, "x".repeat(9000)), refusedWith(/missing or too long/));
    // A changed payload under the old signature
    const [header = "", , signature = ""] = access.sign({}).split(".");
    const forged = `${header}.${Buffer.from(JSON.stringify({ iss: `https://${TEAM}`, aud: [AUD], sub: "intruder", exp: nowSec + 600 })).toString("base64url")}.${signature}`;
    await assert.rejects(verifier.verify(config, forged), refusedWith(/signature does not match/));
  });

  it("asks for the keys again when the team rotated them, but not for every unknown key ID", async () => {
    const access = fakeAccess();
    let nowMs = Date.now();
    const verifier = new AccessVerifier({ fetchImpl: access.fetchImpl, now: () => nowMs });
    await verifier.verify(config, access.sign({}));
    await assert.rejects(verifier.verify(config, access.sign({}, { kid: "kid-unknown" })), refusedWith(/key the team does not publish/));
    assert.equal(access.state.certRequests, 1, "within a minute of the last fetch the cache answers");
    access.state.kid = "kid-2";
    nowMs += 61_000;
    assert.equal((await verifier.verify(config, access.sign({}))).label, "owner@example.com");
    assert.equal(access.state.certRequests, 2);
  });

  it("says so when the team's keys cannot be had", async () => {
    const access = fakeAccess();
    access.state.down = true;
    const unreachable = (pattern: RegExp) => (err: unknown) => err instanceof SignInProviderError && err.reason === "unreachable" && pattern.test(err.message);
    await assert.rejects(new AccessVerifier({ fetchImpl: access.fetchImpl }).verify(config, access.sign({})), unreachable(/No answer from example-team/));
    await assert.rejects(new AccessVerifier({ fetchImpl: (async () => json(404, {})) as typeof fetch }).verify(config, access.sign({})), unreachable(/check the team domain/));
    await assert.rejects(new AccessVerifier({ fetchImpl: (async () => json(200, { keys: [{ kty: "RSA", kid: "k", n: "!", e: "!" }, 5] })) as typeof fetch }).verify(config, access.sign({})), unreachable(/no usable keys/));
    await assert.rejects(new AccessVerifier({ fetchImpl: (async () => json(200, {})) as typeof fetch }).verify(config, access.sign({})), unreachable(/no usable keys/));
  });

  it("reads what an assertion claims for the guided setup, without trusting it", () => {
    const access = fakeAccess();
    assert.deepEqual(peekAccessAssertion(access.sign({})), { teamDomain: TEAM, audiences: [AUD], email: "owner@example.com" });
    assert.deepEqual(peekAccessAssertion(access.sign({ email: 5, aud: AUD })), { teamDomain: TEAM, audiences: [AUD], email: null });
    assert.equal(peekAccessAssertion(access.sign({ iss: "https://evil.example.com" })), null);
    assert.equal(peekAccessAssertion(access.sign({ iss: 5 })), null);
    assert.equal(peekAccessAssertion("a.b"), null);
    assert.equal(peekAccessAssertion("a.!!!.c"), null);
    assert.equal(peekAccessAssertion(`a.${Buffer.from("[1]").toString("base64url")}.c`), null);
    assert.equal(peekAccessAssertion(""), null);
  });
});

// ------------------------------------------------------------ the store

describe("linked accounts in the console settings (src/console-settings.ts)", () => {
  it("keeps providers, linked accounts and the switches across a restart, encrypted", async () => {
    const dir = tempDir("fengsui-sign-in-store-");
    try {
      const open = (): ConsoleSettings => new ConsoleSettings({ filePath: path.join(dir, "settings.json"), cipher: new StorageCipher("sign_in_store_key"), scryptCost: { N: 2 ** 10, r: 8, p: 1 }, now: () => Date.parse("2026-11-30T10:00:00.000Z") });
      const settings = open();
      assert.deepEqual(settings.signIn, defaultSignInState());
      settings.setGithubProvider(GITHUB);
      settings.setAccessProvider({ teamDomain: TEAM, audience: AUD });
      const first = settings.linkIdentity("github", "1001", "@octo-owner");
      assert.ok(first);
      assert.ok(first.id.startsWith("idn_"));
      assert.equal(settings.linkIdentity("github", "1001", "@octo-renamed")?.id, first.id, "the same account again is the same link");
      const second = settings.linkIdentity("cloudflare-access", `${TEAM}/user-0001`, "owner@example.com\u0000");
      assert.equal(second?.label, "owner@example.com");
      assert.equal(settings.useIdentity("github", "9999", "@stranger"), null);
      assert.equal(settings.useIdentity("github", "1001", "@octo-owner")?.lastUsedAtIso, "2026-11-30T10:00:00.000Z");
      settings.setPasswordSignIn(false);
      settings.setOpenAccess(true, ["100.64.0.0/10"]);
      // A copy: changing it changes nothing
      settings.signIn.identities.length = 0;
      assert.equal(settings.signIn.identities.length, 2);
      await settings.flush();

      assert.ok(!fs.readFileSync(path.join(dir, "settings.json"), "utf8").includes(GITHUB.clientSecret), "the client secret is not on disk in the clear");
      const again = open();
      assert.equal(again.load(), true);
      assert.deepEqual(again.signIn, settings.signIn);
      assert.equal(again.unlinkIdentity(first.id)?.label, "@octo-owner");
      assert.equal(again.unlinkIdentity(first.id), null);
      again.setGithubProvider(null);
      again.setAccessProvider(null);
      assert.equal(again.signIn.github, null);
      assert.equal(again.signIn.access, null);

      for (let i = 0; i < 40; i += 1) again.linkIdentity("github", String(2000 + i), `@account-${i}`);
      assert.equal(again.signIn.identities.length, 32, "the list is bounded");
      assert.equal(again.linkIdentity("github", "5000", "@one-more"), null);
    } finally {
      removeTempDir(dir);
    }
  });
});

// ------------------------------------------------------------ the routes, on the daemon's HTTP server

const PASSWORD = "sign_in_console_password";

async function consoleFixture(opts: { github?: Record<string, { id: number; login: string }>; maxFailures?: number; trustedProxies?: string } = {}) {
  const cpe = createStrictCpe();
  const dir = tempDir("fengsui-sign-in-");
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(
    envPath,
    [
      "CPE_URL=http://192.168.8.1",
      `CPE_PASSWORD=${cpe.password}`,
      `API_TOKEN=${PASSWORD}`,
      "WEB_HOST=127.0.0.1",
      "WEB_PORT=0",
      "ALLOWED_HOSTS=127.0.0.1",
      `RATE_LIMIT_MAX_AUTH_FAILURES=${opts.maxFailures ?? 50}`,
      // Unset, the daemon trusts a proxy on its own host (127.0.0.1, ::1), as it does out of the box
      ...(opts.trustedProxies === undefined ? [] : [`TRUSTED_PROXIES=${opts.trustedProxies}`]),
      `STATE_FILE=${path.join(dir, "state.json")}`,
      `STATIC_DIR=${path.join(dir, "no-static")}`,
    ].join("\n")
  );
  const config = loadConfig({ envPath, ignoreProcessEnv: true });
  const core = createFengSuiCore({
    connection: mockConnection(cpe),
    stateStore: new EncryptedStateStore({ filePath: config.stateFile, encryptionKey: config.dataEncryptionKey }),
    timeseries: new TimeSeriesRingBuffer({ retentionHours: 1 }),
  });
  const github = fakeGithub(opts.github ?? { code_of_owner: { id: 1001, login: "octo-owner" }, code_of_stranger: { id: 6666, login: "stranger" } });
  const access = fakeAccess();
  const oidc = fakeOidc();
  // Each stand-in answers for its own host, read from the parsed address
  const signInFetch = ((input: string | URL | Request, init?: RequestInit) => {
    const host = new URL(String(input)).hostname;
    return host === TEAM ? access.fetchImpl(input, init) : host === "id.example.com" ? oidc.fetchImpl(input, init) : github.fetchImpl(input, init);
  }) as typeof fetch;
  const sseBus = new SseEventBus({ heartbeatMs: 2000 });
  const server = testHttpServer({ config, core, sseBus, mcpServer: new FengSuiMcpServer({ allowMutations: true, core }), signInFetch });
  const bound = await server.listen();
  const baseUrl = `http://${bound.host}:${bound.port}`;

  type Reply = { status: number; body: Record<string, unknown>; cookies: string[]; location: string | null };
  const send = async (method: "GET" | "POST", p: string, opts2: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Reply> => {
    const res = await fetch(`${baseUrl}${p}`, {
      method,
      redirect: "manual",
      headers: {
        ...(method === "POST" ? { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", Origin: baseUrl } : {}),
        ...(opts2.cookie ? { Cookie: opts2.cookie } : {}),
        ...opts2.headers,
      },
      ...(method === "POST" ? { body: JSON.stringify(opts2.body ?? {}) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {}, cookies: res.headers.getSetCookie(), location: res.headers.get("location") };
  };
  const cookieOf = (reply: Reply, name: string): string => {
    const found = reply.cookies.map((c) => c.split(";")[0] ?? "").find((c) => c.startsWith(`${name}=`));
    assert.ok(found, `the answer sets ${name}`);
    return found;
  };
  const passwordSession = async (): Promise<string> => {
    const reply = await send("POST", "/api/auth/login", { body: { password: PASSWORD } });
    assert.equal(reply.status, 200);
    return cookieOf(reply, "fengsui_sid");
  };
  const status = async (opts2: { cookie?: string; headers?: Record<string, string> } = {}): Promise<AuthStatusResponse> => (await send("GET", "/api/auth/status", opts2)).body as unknown as AuthStatusResponse;
  const summary = async (cookie: string, headers: Record<string, string> = {}): Promise<SignInSettingsResponse> => {
    const reply = await send("GET", "/api/console/sign-in", { cookie, headers });
    assert.equal(reply.status, 200);
    return reply.body as unknown as SignInSettingsResponse;
  };
  /** One round trip to GitHub from the sign-in page: start, GitHub's consent (the stand-in), the callback. */
  const githubRoundTrip = async (code: string, begin?: Reply): Promise<Reply> => {
    const start = begin ?? (await send("GET", "/api/auth/oauth/github/start"));
    const authorize = new URL(begin ? String(begin.body["url"]) : (start.location ?? ""));
    assert.equal(authorize.hostname, "github.com");
    assert.equal(authorize.searchParams.get("redirect_uri"), `${baseUrl}/api/auth/oauth/github/callback`);
    return await send("GET", `/api/auth/oauth/github/callback?code=${code}&state=${authorize.searchParams.get("state")}`, { cookie: cookieOf(start, "fengsui_oauth") });
  };
  /** Set GitHub up and link the owner's account, from a password session; returns that session. */
  const withGithubLinked = async (): Promise<string> => {
    const cookie = await passwordSession();
    assert.equal((await send("POST", "/api/console/sign-in/github", { cookie, body: GITHUB })).status, 200);
    const begin = await send("POST", "/api/console/sign-in/github/link", { cookie });
    assert.equal(begin.status, 200);
    assert.equal((await githubRoundTrip("code_of_owner", begin)).location, "/?signin=linked");
    return cookie;
  };
  const githubSession = async (): Promise<string> => {
    const back = await githubRoundTrip("code_of_owner");
    assert.equal(back.location, "/?signin=ok");
    return cookieOf(back, "fengsui_sid");
  };
  return {
    server,
    baseUrl,
    send,
    cookieOf,
    passwordSession,
    status,
    summary,
    githubRoundTrip,
    withGithubLinked,
    githubSession,
    github,
    access,
    oidc,
    settings: server.settings,
    cleanup: async () => {
      sseBus.stop();
      await server.close();
      await stopFengSuiCore(core);
      removeTempDir(dir);
    },
  };
}

describe("signing in with a linked GitHub account", () => {
  it("offers only the password until an account is linked, then links one and signs in with it", async () => {
    const f = await consoleFixture();
    try {
      assert.deepEqual((await f.status()).methods, { password: true, github: false, access: false, open: false, oidc: null });
      assert.equal((await f.send("GET", "/api/auth/oauth/github/start")).location, "/?signin=off", "nothing is set up");

      const cookie = await f.passwordSession();
      const before = await f.summary(cookie);
      assert.equal(before.github.clientId, null);
      assert.equal(before.github.callbackUrl, `${f.baseUrl}/api/auth/oauth/github/callback`);
      assert.ok(before.github.registerUrl.startsWith("https://github.com/settings/applications/new?"));
      assert.equal(before.sessionVia, "password");
      assert.deepEqual(before.recovery, { command: true, telegram: false });
      assert.equal((await f.send("POST", "/api/console/sign-in/github/link", { cookie })).body["errorCode"], "SIGN_IN_METHOD_OFF");

      const saved = await f.send("POST", "/api/console/sign-in/github", { cookie, body: GITHUB });
      assert.equal(saved.status, 200);
      assert.ok(!JSON.stringify(saved.body).includes(GITHUB.clientSecret), "the secret is never sent back");
      assert.equal((await f.status()).methods.github, false, "set up, but no account is linked yet");

      const begin = await f.send("POST", "/api/console/sign-in/github/link", { cookie });
      assert.match(f.cookieOf(begin, "fengsui_oauth"), /^fengsui_oauth=[0-9a-f]{64}$/);
      assert.ok(begin.cookies[0]?.includes("SameSite=Lax") && begin.cookies[0].includes("HttpOnly"));
      const linked = await f.githubRoundTrip("code_of_owner", begin);
      assert.equal(linked.status, 302);
      assert.equal(linked.location, "/?signin=linked");
      assert.ok(linked.cookies.every((c) => !c.startsWith("fengsui_sid=")), "linking signs nobody in");
      const sent = f.github.seen.find((call) => call.url.includes("access_token"))?.body;
      assert.equal(typeof sent?.["code_verifier"], "string", "PKCE: the verifier goes with the code");
      assert.equal(sent?.["redirect_uri"], `${f.baseUrl}/api/auth/oauth/github/callback`);

      const after = await f.summary(cookie);
      assert.equal(after.identities.length, 1);
      assert.deepEqual({ ...after.identities[0], id: "", addedAtIso: "" }, { id: "", provider: "github", label: "@octo-owner", addedAtIso: "", lastUsedAtIso: null, usable: true, current: false });
      assert.equal((await f.status()).methods.github, true);

      const session = await f.githubSession();
      assert.equal((await f.status({ cookie: session })).authenticated, true);
      const mine = await f.summary(session);
      assert.equal(mine.sessionVia, "github");
      assert.equal(mine.identities[0]?.current, true);
      assert.ok(mine.identities[0]?.lastUsedAtIso);
    } finally {
      await f.cleanup();
    }
  });

  it("lets nobody in with an account that is not linked, a replayed or foreign answer, or a made-up code", async () => {
    const f = await consoleFixture();
    try {
      await f.withGithubLinked();
      const stranger = await f.githubRoundTrip("code_of_stranger");
      assert.equal(stranger.location, "/?signin=unknown");
      assert.ok(stranger.cookies.every((c) => !c.startsWith("fengsui_sid=")));
      assert.equal(f.settings.signIn.identities.length, 1, "signing in never links");

      assert.equal((await f.githubRoundTrip("made_up_code")).location, "/?signin=failed");
      assert.equal((await f.githubRoundTrip("!")).location, "/?signin=failed");

      const start = await f.send("GET", "/api/auth/oauth/github/start");
      const state = new URL(start.location ?? "").searchParams.get("state") ?? "";
      const callback = `/api/auth/oauth/github/callback?code=code_of_owner&state=${state}`;
      assert.equal((await f.send("GET", callback)).location, "/?signin=expired", "without this browser's cookie");
      assert.equal((await f.send("GET", callback, { cookie: f.cookieOf(start, "fengsui_oauth") })).location, "/?signin=expired", "an answer is taken once, the refused one included");
      assert.equal((await f.send("GET", "/api/auth/oauth/github/callback?code=code_of_owner&state=nonsense")).location, "/?signin=expired");

      const denied = await f.send("GET", "/api/auth/oauth/github/start");
      const deniedState = new URL(denied.location ?? "").searchParams.get("state") ?? "";
      assert.equal((await f.send("GET", `/api/auth/oauth/github/callback?error=access_denied&state=${deniedState}`, { cookie: f.cookieOf(denied, "fengsui_oauth") })).location, "/?signin=cancelled");
    } finally {
      await f.cleanup();
    }
  });

  it("stops answering GitHub round trips from an address that keeps failing", async () => {
    const f = await consoleFixture({ maxFailures: 3 });
    try {
      await f.withGithubLinked();
      assert.equal((await f.githubRoundTrip("made_up_code")).location, "/?signin=failed");
      assert.equal((await f.githubRoundTrip("made_up_again")).location, "/?signin=failed");
      const pending = await f.send("GET", "/api/auth/oauth/github/start");
      assert.equal((await f.githubRoundTrip("another_made_up")).location, "/?signin=failed");
      assert.equal((await f.send("GET", "/api/auth/oauth/github/start")).location, "/?signin=limited");
      const state = new URL(pending.location ?? "").searchParams.get("state") ?? "";
      assert.equal((await f.send("GET", `/api/auth/oauth/github/callback?code=code_of_owner&state=${state}`, { cookie: f.cookieOf(pending, "fengsui_oauth") })).location, "/?signin=limited");
    } finally {
      await f.cleanup();
    }
  });

  it("sets GitHub up at one click: the app is created at GitHub, its secret comes back by itself, and the owner's account is linked", async () => {
    const f = await consoleFixture();
    try {
      const cookie = await f.passwordSession();
      const begin = await f.send("POST", "/api/console/sign-in/github/create", { cookie });
      assert.equal(begin.status, 200);
      const oauth = f.cookieOf(begin, "fengsui_oauth");
      const pageUrl = String(begin.body["url"]);
      assert.match(pageUrl, /^\/api\/auth\/oauth\/github\/manifest\?state=[0-9a-f]{64}$/);
      const state = pageUrl.split("state=")[1] ?? "";

      // The page in between posts the manifest to GitHub, and may do nothing else
      const page = await fetch(`${f.baseUrl}${pageUrl}`, { headers: { Cookie: oauth } });
      assert.equal(page.status, 200);
      const html = await page.text();
      const csp = page.headers.get("content-security-policy") ?? "";
      assert.match(csp, /form-action https:\/\/github\.com;/);
      assert.match(csp, /default-src 'none'/);
      assert.ok(!csp.includes("sandbox"));
      assert.ok(html.includes(`action="https://github.com/settings/apps/new?state=${state}"`));
      const unescape = (text: string): string => text.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
      const manifest = JSON.parse(unescape(/name="manifest" value="([^"]*)"/.exec(html)?.[1] ?? "{}")) as Record<string, unknown>;
      // The page is written from the daemon's own copy of the state: what the address carries besides it goes nowhere
      const tampered = await (await fetch(`${f.baseUrl}${pageUrl}&state=%22%3E%3Cscript%3Ealert(1)%3C/script%3E`, { headers: { Cookie: oauth }, redirect: "manual" })).text();
      assert.ok(!tampered.includes("<script>alert"), "nothing of the address is reflected");
      assert.equal(manifest["redirect_url"], `${f.baseUrl}/api/auth/oauth/github/created`);
      assert.deepEqual(manifest["callback_urls"], [`${f.baseUrl}/api/auth/oauth/github/callback`]);
      assert.equal((await f.send("GET", pageUrl)).location, "/?signin=expired", "another browser gets no page");

      // GitHub sends the owner back with a code: the app's client ID and secret are saved, and the link begins at once
      const created = await f.send("GET", `/api/auth/oauth/github/created?code=code_of_new_app&state=${state}`, { cookie: oauth });
      assert.equal(created.status, 302);
      const authorize = new URL(created.location ?? "");
      assert.equal(authorize.origin + authorize.pathname, "https://github.com/login/oauth/authorize");
      assert.equal(authorize.searchParams.get("client_id"), GITHUB.clientId);
      assert.deepEqual(f.settings.signIn.github, GITHUB);
      const linked = await f.send("GET", `/api/auth/oauth/github/callback?code=code_of_owner&state=${authorize.searchParams.get("state")}`, { cookie: f.cookieOf(created, "fengsui_oauth") });
      assert.equal(linked.location, "/?signin=linked");
      assert.deepEqual(f.settings.signIn.identities.map((i) => i.label), ["@octo-owner"]);
      assert.equal((await f.githubSession()).startsWith("fengsui_sid="), true);

      // Once set up, there is nothing to create; and each answer is taken once
      assert.equal((await f.send("POST", "/api/console/sign-in/github/create", { cookie })).body["errorCode"], "SIGN_IN_METHOD_OFF");
      assert.equal((await f.send("GET", `/api/auth/oauth/github/created?code=code_of_new_app&state=${state}`, { cookie: oauth })).location, "/?signin=expired");
    } finally {
      await f.cleanup();
    }
  });

  it("saves nothing when GitHub hands no app over, the session that asked is gone, or the answer is not for this round trip", async () => {
    const f = await consoleFixture();
    try {
      const cookie = await f.passwordSession();
      const begin = async (): Promise<{ state: string; oauth: string }> => {
        const reply = await f.send("POST", "/api/console/sign-in/github/create", { cookie });
        return { state: String(reply.body["url"]).split("state=")[1] ?? "", oauth: f.cookieOf(reply, "fengsui_oauth") };
      };
      const spent = await begin();
      assert.equal((await f.send("GET", `/api/auth/oauth/github/created?code=spent_code_0001&state=${spent.state}`, { cookie: spent.oauth })).location, "/?signin=failed");
      const malformed = await begin();
      assert.equal((await f.send("GET", `/api/auth/oauth/github/created?code=!&state=${malformed.state}`, { cookie: malformed.oauth })).location, "/?signin=failed");
      // A sign-in round trip's state is no licence to create an app, nor the other way round
      const create = await begin();
      assert.equal((await f.send("GET", `/api/auth/oauth/github/callback?code=code_of_owner&state=${create.state}`, { cookie: create.oauth })).location, "/?signin=expired");
      const gone = await begin();
      assert.equal((await f.send("POST", "/api/auth/logout", { cookie })).status, 200);
      assert.equal((await f.send("GET", `/api/auth/oauth/github/created?code=code_of_new_app&state=${gone.state}`, { cookie: gone.oauth })).location, "/?signin=expired");
      assert.equal(f.settings.signIn.github, null);
    } finally {
      await f.cleanup();
    }
  });

  it("remembers a bounded number of unanswered round trips: the oldest give way", async () => {
    const f = await consoleFixture();
    try {
      await f.withGithubLinked();
      const first = await f.send("GET", "/api/auth/oauth/github/start");
      for (let i = 0; i < 64; i += 1) await f.send("GET", "/api/auth/oauth/github/start");
      assert.equal((await f.githubRoundTrip("code_of_owner", { ...first, body: { url: first.location } })).location, "/?signin=expired");
      assert.equal((await f.githubRoundTrip("code_of_owner")).location, "/?signin=ok");
    } finally {
      await f.cleanup();
    }
  });

  it("ends a link that outlived the session that asked for it, and a round trip once GitHub is removed", async () => {
    const f = await consoleFixture();
    try {
      const cookie = await f.withGithubLinked();
      const begin = await f.send("POST", "/api/console/sign-in/github/link", { cookie });
      assert.equal((await f.send("POST", "/api/auth/logout", { cookie })).status, 200);
      assert.equal((await f.githubRoundTrip("code_of_stranger", begin)).location, "/?signin=expired");
      assert.equal(f.settings.signIn.identities.length, 1);

      const pending = await f.send("GET", "/api/auth/oauth/github/start");
      f.settings.setGithubProvider(null);
      const state = new URL(pending.location ?? "").searchParams.get("state") ?? "";
      assert.equal((await f.send("GET", `/api/auth/oauth/github/callback?code=code_of_owner&state=${state}`, { cookie: f.cookieOf(pending, "fengsui_oauth") })).location, "/?signin=off");
    } finally {
      await f.cleanup();
    }
  });
});

describe("signing in with any OpenID Connect service", () => {
  it("is saved once the issuer answers, links an account through the service, and signs that account in", async () => {
    const f = await consoleFixture();
    try {
      const cookie = await f.passwordSession();
      assert.equal((await f.summary(cookie)).oidc.callbackUrl, `${f.baseUrl}/api/auth/oauth/oidc/callback`);
      assert.equal((await f.send("GET", "/api/auth/oauth/oidc/start")).location, "/?signin=off");
      assert.equal((await f.send("POST", "/api/console/sign-in/oidc/link", { cookie })).body["errorCode"], "SIGN_IN_METHOD_OFF");
      // What is wrong is named besides the sentence, so the console can say it in the owner's language
      const refusal = async (body: unknown, route = "oidc"): Promise<[number, unknown]> => {
        const reply = await f.send("POST", `/api/console/sign-in/${route}`, { cookie, body });
        return [reply.status, reply.body["signIn"]];
      };
      assert.deepEqual(await refusal({ ...OIDC, issuer: "http://id.example.com" }), [400, { problem: "issuer" }]);
      assert.deepEqual(await refusal({ ...OIDC, name: "" }), [400, { problem: "name" }]);
      assert.deepEqual(await refusal({ ...OIDC, clientId: "has space" }), [400, { problem: "client-id" }]);
      assert.deepEqual(await refusal({ ...OIDC, clientSecret: "" }), [400, { problem: "client-secret" }]);
      assert.deepEqual(await refusal({ clientId: "x", clientSecret: GITHUB.clientSecret }, "github"), [400, { problem: "client-id" }]);
      assert.deepEqual(await refusal({ ...OIDC, issuer: `${SAAS_ISSUER}/token` }), [502, { problem: "endpoint", endpoint: "token", issuer: SAAS_ISSUER }]);
      assert.deepEqual(await refusal({ ...OIDC, issuer: "https://id.example.com/userinfo" }), [502, { problem: "endpoint", endpoint: "userinfo" }]);
      assert.deepEqual(await refusal({ ...OIDC, issuer: "https://id.example.com/application/o/nobody/" }), [502, { problem: "no-discovery" }]);
      assert.equal(f.settings.signIn.oidc, null, "nothing was saved");
      assert.equal((await f.send("POST", "/api/console/sign-in/oidc", { cookie, body: { ...OIDC, issuer: "http://id.example.com" } })).status, 400);
      const unknown = await f.send("POST", "/api/console/sign-in/oidc", { cookie, body: { ...OIDC, issuer: "https://id.example.com/nobody" } });
      assert.equal(unknown.status, 502);
      assert.equal(unknown.body["errorCode"], "SIGN_IN_PROVIDER_FAILED");
      assert.equal(f.settings.signIn.oidc, null);

      // Pasted the way people paste: the document's own address, no https://, an invisible character, blanks around the
      // client ID. Saved as the service writes its issuer (with the slash), or its tokens would never match
      const saved = await f.send("POST", "/api/console/sign-in/oidc", {
        cookie,
        body: { ...OIDC, issuer: " id.example.com/application/o/fengsui/.well-known/openid-configuration\u200b", clientId: ` ${OIDC.clientId} `, clientSecret: `${OIDC.clientSecret}\ufeff` },
      });
      assert.equal(saved.status, 200);
      assert.deepEqual(saved.body["oidc"], { name: "Authentik", issuer: ISSUER, clientId: OIDC.clientId, callbackUrl: `${f.baseUrl}/api/auth/oauth/oidc/callback` });
      assert.ok(!JSON.stringify(saved.body).includes(OIDC.clientSecret));
      assert.equal((await f.status()).methods.oidc, null, "no account of it is linked yet");

      /** The round trip: the browser goes to the service with a nonce, which the stand-in puts in its ID token. */
      const roundTrip = async (code: string, begin: Awaited<ReturnType<typeof f.send>>, authorizeUrl: string) => {
        const authorize = new URL(authorizeUrl);
        assert.equal(authorize.origin + authorize.pathname, "https://id.example.com/authorize");
        f.oidc.state.nonce = authorize.searchParams.get("nonce") ?? "";
        return await f.send("GET", `/api/auth/oauth/oidc/callback?code=${code}&state=${authorize.searchParams.get("state")}`, { cookie: f.cookieOf(begin, "fengsui_oauth") });
      };
      const link = await f.send("POST", "/api/console/sign-in/oidc/link", { cookie });
      assert.equal((await roundTrip("code_of_owner", link, String(link.body["url"]))).location, "/?signin=linked");
      assert.deepEqual((await f.summary(cookie)).identities.map((i) => [i.provider, i.label, i.usable]), [["oidc", "owner@example.com", true]]);
      assert.equal((await f.status()).methods.oidc, "Authentik");

      const start = await f.send("GET", "/api/auth/oauth/oidc/start");
      const back = await roundTrip("code_of_owner", start, start.location ?? "");
      assert.equal(back.location, "/?signin=ok");
      const session = f.cookieOf(back, "fengsui_sid");
      assert.equal((await f.summary(session)).sessionVia, "oidc");

      // Someone the service knows and the console does not; a made-up code; an answer meant for GitHub's route
      const stranger = await f.send("GET", "/api/auth/oauth/oidc/start");
      assert.equal((await roundTrip("code_of_stranger", stranger, stranger.location ?? "")).location, "/?signin=unknown");
      const madeUp = await f.send("GET", "/api/auth/oauth/oidc/start");
      assert.equal((await roundTrip("made_up_code", madeUp, madeUp.location ?? "")).location, "/?signin=failed");
      const crossed = await f.send("GET", "/api/auth/oauth/oidc/start");
      const crossedState = new URL(crossed.location ?? "").searchParams.get("state");
      assert.equal((await f.send("GET", `/api/auth/oauth/github/callback?code=code_of_owner&state=${crossedState}`, { cookie: f.cookieOf(crossed, "fengsui_oauth") })).location, "/?signin=expired");

      // A session of the linked account may turn the password off; then the setup cannot go, nor change issuer
      assert.equal((await f.send("POST", "/api/console/sign-in/password", { cookie: session, body: { enabled: false } })).status, 200);
      assert.equal((await f.send("POST", "/api/console/sign-in/oidc", { cookie: session, body: { remove: true } })).body["errorCode"], "WOULD_LOCK_OUT");
      assert.equal((await f.send("POST", "/api/console/sign-in/oidc", { cookie: session, body: { ...OIDC, issuer: OTHER_ISSUER } })).body["errorCode"], "WOULD_LOCK_OUT");
      assert.equal((await f.send("POST", "/api/console/sign-in/password", { cookie: session, body: { enabled: true } })).status, 200);
      const again = await f.passwordSession();
      const removed = await f.send("POST", "/api/console/sign-in/oidc", { cookie: again, body: { remove: true } });
      assert.equal(removed.status, 200);
      assert.equal((await f.status({ cookie: session })).authenticated, false, "its sessions end with the setup");
      assert.equal((removed.body as unknown as SignInSettingsResponse).identities[0]?.usable, false);
    } finally {
      await f.cleanup();
    }
  });

  it("says so when the provider turns the saved client ID or secret down: a setup to correct, not a sign-in to retry", async () => {
    const f = await consoleFixture();
    try {
      const cookie = await f.passwordSession();
      // Saved with a secret the services do not know: nothing checks a secret before the first round trip
      f.settings.setOidcProvider({ ...OIDC, clientSecret: "another_oidc_secret_00" });
      f.settings.setGithubProvider({ ...GITHUB, clientSecret: "another_github_secret_0000000000" });
      const oidcLink = await f.send("POST", "/api/console/sign-in/oidc/link", { cookie });
      const oidcState = new URL(String(oidcLink.body["url"])).searchParams.get("state");
      assert.equal((await f.send("GET", `/api/auth/oauth/oidc/callback?code=code_of_owner&state=${oidcState}`, { cookie: f.cookieOf(oidcLink, "fengsui_oauth") })).location, "/?signin=credentials");
      const githubLink = await f.send("POST", "/api/console/sign-in/github/link", { cookie });
      assert.equal((await f.githubRoundTrip("code_of_owner", githubLink)).location, "/?signin=credentials");
      assert.deepEqual(f.settings.signIn.identities, []);
    } finally {
      await f.cleanup();
    }
  });

  it("sends nobody to a service whose discovery document cannot be read any more", async () => {
    const f = await consoleFixture();
    try {
      const cookie = await f.passwordSession();
      assert.equal((await f.send("POST", "/api/console/sign-in/oidc", { cookie, body: OIDC })).status, 200);
      // A fresh daemon (nothing cached) while the service is down
      f.settings.setOidcProvider({ ...OIDC, issuer: "https://id.example.com/gone" });
      assert.equal((await f.send("GET", "/api/auth/oauth/oidc/start")).location, "/?signin=failed");
      const link = await f.send("POST", "/api/console/sign-in/oidc/link", { cookie });
      assert.equal(link.status, 502);
    } finally {
      await f.cleanup();
    }
  });
});

describe("password sign-in on or off, and the way back in", () => {
  it("turns the password off only from a session a linked account signed in, and never leaves no way in", async () => {
    const f = await consoleFixture();
    try {
      const byPassword = await f.passwordSession();
      const refuse = async (p: string, cookie: string, body: unknown, pattern: RegExp): Promise<void> => {
        const reply = await f.send("POST", p, { cookie, body });
        assert.equal(reply.status, 409, p);
        assert.equal(reply.body["errorCode"], "WOULD_LOCK_OUT");
        assert.match(String(reply.body["message"]), pattern);
      };
      await refuse("/api/console/sign-in/password", byPassword, { enabled: false }, /no linked account could sign in/);
      assert.equal((await f.send("POST", "/api/console/sign-in/password", { cookie: byPassword, body: {} })).status, 400);
      await f.withGithubLinked();
      await refuse("/api/console/sign-in/password", byPassword, { enabled: false }, /Sign in with a linked account first/);

      const byGithub = await f.githubSession();
      const off = await f.send("POST", "/api/console/sign-in/password", { cookie: byGithub, body: { enabled: false } });
      assert.equal(off.status, 200);
      assert.deepEqual(off.body["password"], { set: true, enabled: false });
      assert.equal((await f.status({ cookie: byPassword })).authenticated, false, "the password's sessions end with it");
      assert.deepEqual((await f.status()).methods, { password: false, github: true, access: false, open: false, oidc: null });
      const login = await f.send("POST", "/api/auth/login", { body: { password: PASSWORD } });
      assert.equal(login.status, 403);
      assert.equal(login.body["errorCode"], "PASSWORD_SIGN_IN_OFF");

      // The last way in stays
      const id = f.settings.signIn.identities[0]?.id ?? "";
      await refuse("/api/console/sign-in/identities/remove", byGithub, { id }, /turn password sign-in back on/);
      await refuse("/api/console/sign-in/github", byGithub, { remove: true }, /turn password sign-in back on/);
      assert.equal((await f.send("POST", "/api/console/sign-in/password", { cookie: byGithub, body: { enabled: true } })).status, 200);
      assert.equal((await f.send("POST", "/api/auth/login", { body: { password: PASSWORD } })).status, 200);
    } finally {
      await f.cleanup();
    }
  });

  it("a reset code always gets the owner back in: with a new password, or just signed in", async () => {
    const f = await consoleFixture();
    try {
      await f.withGithubLinked();
      const byGithub = await f.githubSession();
      assert.equal((await f.send("POST", "/api/console/sign-in/password", { cookie: byGithub, body: { enabled: false } })).status, 200);

      // GitHub is down, or the account is gone: `cpe-dash reset-login` (or Telegram /reset) hands out a code
      const signedIn = await f.send("POST", "/api/auth/reset", { body: { code: f.settings.issueCode("reset") } });
      assert.equal(signedIn.status, 200);
      const byCode = f.cookieOf(signedIn, "fengsui_sid");
      assert.equal((await f.summary(byCode)).sessionVia, "code");
      assert.equal(f.settings.signIn.passwordEnabled, false, "a code without a password changes no setting");
      assert.equal((await f.status({ cookie: byGithub })).authenticated, false, "every other session ends");
      assert.equal((await f.send("POST", "/api/auth/reset", { body: { code: "AAAA-AAAA" } })).status, 401);
      assert.equal((await f.send("POST", "/api/setup/login", { body: { code: "AAAA-AAAA" } })).status, 409, "the first-time setup still wants a password");

      const reset = await f.send("POST", "/api/auth/reset", { body: { code: f.settings.issueCode("reset"), password: "a brand new password" } });
      assert.equal(reset.status, 200);
      assert.equal(f.settings.signIn.passwordEnabled, true, "a new password works at once");
      assert.equal((await f.send("POST", "/api/auth/login", { body: { password: "a brand new password" } })).status, 200);
      assert.equal(f.settings.signIn.identities.length, 1, "linked accounts stay, for the owner to keep or remove");
    } finally {
      await f.cleanup();
    }
  });

  it("removes a linked account, signing out whoever came in with it", async () => {
    const f = await consoleFixture();
    try {
      const byPassword = await f.withGithubLinked();
      const byGithub = await f.githubSession();
      const id = f.settings.signIn.identities[0]?.id ?? "";
      assert.equal((await f.send("POST", "/api/console/sign-in/identities/remove", { cookie: byPassword, body: { id: "idn_unknown" } })).status, 404);
      const removed = await f.send("POST", "/api/console/sign-in/identities/remove", { cookie: byPassword, body: { id } });
      assert.equal(removed.status, 200);
      assert.deepEqual(removed.body["identities"], []);
      assert.equal((await f.status({ cookie: byGithub })).authenticated, false);
      assert.equal((await f.githubRoundTrip("code_of_owner")).location, "/?signin=unknown");

      // Removing the provider keeps the links (they work again once it is set up again) and ends its sessions
      await f.send("POST", "/api/console/sign-in/github/link", { cookie: byPassword }).then((begin) => f.githubRoundTrip("code_of_owner", begin));
      const again = await f.githubSession();
      const gone = await f.send("POST", "/api/console/sign-in/github", { cookie: byPassword, body: { remove: true } });
      assert.equal(gone.status, 200);
      assert.equal((gone.body as unknown as SignInSettingsResponse).identities[0]?.usable, false);
      assert.equal((await f.status({ cookie: again })).authenticated, false);
    } finally {
      await f.cleanup();
    }
  });

  it("keeps these settings to a signed-in console: no token, no outsider, no cross-site request", async () => {
    const f = await consoleFixture();
    try {
      assert.equal((await f.send("GET", "/api/console/sign-in")).status, 401);
      const token = await f.send("GET", "/api/console/sign-in", { headers: { Authorization: `Bearer ${PASSWORD}` } });
      assert.equal(token.body["errorCode"], "CONSOLE_ONLY");
      const cookie = await f.passwordSession();
      const crossSite = await fetch(`${f.baseUrl}/api/console/sign-in/password`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie, Origin: "https://evil.example.com" }, body: "{}" });
      assert.equal(crossSite.status, 403);
      for (const p of ["/api/auth/access", "/api/auth/open"]) {
        const res = await fetch(`${f.baseUrl}${p}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
        assert.equal(res.status, 403, p);
      }
      assert.equal((await f.send("POST", "/api/console/sign-in/nothing-here", { cookie })).status, 404);
      const notJson = await fetch(`${f.baseUrl}/api/console/sign-in/github`, { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", Origin: f.baseUrl, Cookie: cookie }, body: "{" });
      assert.equal(notJson.status, 400);
      assert.equal((await f.send("POST", "/api/console/sign-in/github", { cookie, body: { clientId: "x" } })).body["errorCode"], "VALIDATION_ERROR");
    } finally {
      await f.cleanup();
    }
  });
});

describe("signing in through Cloudflare Access", () => {
  it("fills the setup in from the request itself, saves only what that request proves, and signs the linked person in", async () => {
    const f = await consoleFixture();
    try {
      const assertion = { "Cf-Access-Jwt-Assertion": f.access.sign({}) };
      const cookie = await f.passwordSession();
      assert.equal((await f.summary(cookie)).access.detected, null, "not opened through Access");
      assert.deepEqual((await f.summary(cookie, assertion)).access.detected, { teamDomain: TEAM, audience: AUD, email: "owner@example.com" });
      assert.equal((await f.send("POST", "/api/auth/access", { headers: assertion })).body["errorCode"], "SIGN_IN_METHOD_OFF");
      assert.equal((await f.send("POST", "/api/console/sign-in/access/link", { cookie, headers: assertion })).body["errorCode"], "SIGN_IN_METHOD_OFF");

      // A wrong AUD tag, or a setup tried from outside Access, saves nothing
      const wrongAud = await f.send("POST", "/api/console/sign-in/access", { cookie, headers: assertion, body: { teamDomain: TEAM, audience: "b".repeat(64) } });
      assert.equal(wrongAud.status, 401);
      assert.match(String(wrongAud.body["message"]), /AUD tag differs/);
      assert.equal((await f.send("POST", "/api/console/sign-in/access", { cookie, body: { teamDomain: TEAM, audience: AUD } })).status, 404);
      assert.equal(f.settings.signIn.access, null);

      const saved = await f.send("POST", "/api/console/sign-in/access", { cookie, headers: assertion, body: { teamDomain: "example-team", audience: AUD, link: true } });
      assert.equal(saved.status, 200);
      const state = saved.body as unknown as SignInSettingsResponse;
      assert.deepEqual({ teamDomain: state.access.teamDomain, audience: state.access.audience }, { teamDomain: TEAM, audience: AUD });
      assert.deepEqual(state.identities.map((i) => [i.provider, i.label, i.usable]), [["cloudflare-access", "owner@example.com", true]]);

      assert.deepEqual((await f.status({ headers: assertion })).methods, { password: true, github: false, access: true, open: false, oidc: null });
      assert.equal((await f.status()).methods.access, false, "a request that did not come through Access is not offered it");
      const signedIn = await f.send("POST", "/api/auth/access", { headers: assertion });
      assert.equal(signedIn.status, 200);
      const session = f.cookieOf(signedIn, "fengsui_sid");
      assert.equal((await f.summary(session)).sessionVia, "cloudflare-access");
      // The assertion in Access's own cookie counts as well
      assert.equal((await f.send("POST", "/api/auth/access", { cookie: `CF_Authorization=${f.access.sign({})}` })).status, 200);

      // Only a session of a linked account may turn the password off
      assert.equal((await f.send("POST", "/api/console/sign-in/password", { cookie: session, body: { enabled: false } })).status, 200);
      assert.equal((await f.send("POST", "/api/console/sign-in/access", { cookie: session, body: { remove: true } })).body["errorCode"], "WOULD_LOCK_OUT");
      assert.equal((await f.send("POST", "/api/console/sign-in/password", { cookie: session, body: { enabled: true } })).status, 200);
    } finally {
      await f.cleanup();
    }
  });

  it("tells a person who is not linked so, counts a forged assertion as a failed sign-in, and links a second person on request", async () => {
    const f = await consoleFixture({ maxFailures: 3 });
    try {
      const owner = { "Cf-Access-Jwt-Assertion": f.access.sign({}) };
      const partner = { "Cf-Access-Jwt-Assertion": f.access.sign({ sub: "user-0002", email: "partner@example.com" }) };
      const cookie = await f.passwordSession();
      assert.equal((await f.send("POST", "/api/console/sign-in/access", { cookie, headers: owner, body: { teamDomain: TEAM, audience: AUD } })).status, 200);
      assert.deepEqual(f.settings.signIn.identities, [], "saving the setup links nobody unless asked");
      assert.equal((await f.status({ headers: owner })).methods.access, false);

      assert.equal((await f.send("POST", "/api/console/sign-in/access/link", { cookie, headers: owner })).status, 200);
      const unlinked = await f.send("POST", "/api/auth/access", { headers: partner });
      assert.equal(unlinked.status, 403);
      assert.equal(unlinked.body["errorCode"], "IDENTITY_NOT_LINKED");
      assert.match(String(unlinked.body["message"]), /partner@example.com/);
      const both = await f.send("POST", "/api/console/sign-in/access/link", { cookie, headers: partner });
      assert.deepEqual((both.body as unknown as SignInSettingsResponse).identities.map((i) => i.label), ["owner@example.com", "partner@example.com"]);
      assert.equal((await f.send("POST", "/api/auth/access", { headers: partner })).status, 200);

      assert.equal((await f.send("POST", "/api/auth/access")).status, 404, "no assertion");
      f.access.state.down = true;
      f.access.state.kid = "kid-rotated";
      // Keys that cannot be fetched are no verdict on the person: no failure is counted
      const removed = await f.send("POST", "/api/console/sign-in/access", { cookie, body: { remove: true } });
      assert.equal(removed.status, 200);
      assert.equal((await f.status({ cookie: f.cookieOf(await f.send("POST", "/api/auth/login", { body: { password: PASSWORD } }), "fengsui_sid") })).authenticated, true);

      f.access.state.down = false;
      f.access.state.kid = "kid-1";
      assert.equal((await f.send("POST", "/api/console/sign-in/access", { cookie, headers: owner, body: { teamDomain: TEAM, audience: AUD } })).status, 200);
      const forged = { "Cf-Access-Jwt-Assertion": f.access.sign({}, { key: crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey }) };
      for (let i = 0; i < 3; i += 1) assert.equal((await f.send("POST", "/api/auth/access", { headers: forged })).status, 401);
      const locked = await f.send("POST", "/api/auth/access", { headers: owner });
      assert.equal(locked.status, 429, "the address is locked out like after wrong passwords");
      assert.equal(locked.body["errorCode"], "RATE_LIMITED");
    } finally {
      await f.cleanup();
    }
  });

  it("answers 502 when Cloudflare's keys cannot be fetched", async () => {
    const f = await consoleFixture();
    try {
      const cookie = await f.passwordSession();
      f.access.state.down = true;
      const reply = await f.send("POST", "/api/console/sign-in/access", { cookie, headers: { "Cf-Access-Jwt-Assertion": f.access.sign({}) }, body: { teamDomain: TEAM, audience: AUD } });
      assert.equal(reply.status, 502);
      assert.equal(reply.body["errorCode"], "SIGN_IN_PROVIDER_FAILED");
      assert.equal(f.settings.signIn.access, null);
    } finally {
      await f.cleanup();
    }
  });
});

describe("open access: no sign-in from chosen networks", () => {
  it("is off until the owner turns it on, covers only its networks, and its sessions cannot change how the console is signed in to", async () => {
    const f = await consoleFixture();
    try {
      assert.equal((await f.send("POST", "/api/auth/open")).body["errorCode"], "SIGN_IN_METHOD_OFF");
      const cookie = await f.passwordSession();
      const before = await f.summary(cookie);
      assert.deepEqual(before.open, { enabled: false, networks: [...NETWORK_PRESETS.tailscale], clientAddress: "127.0.0.1", clientCovered: false });

      // On for the tailnet only: this client (loopback) is not in it
      assert.equal((await f.send("POST", "/api/console/sign-in/open", { cookie, body: { enabled: true } })).status, 200);
      assert.equal((await f.status()).methods.open, false);
      assert.equal((await f.send("POST", "/api/auth/open")).status, 404);
      assert.equal((await f.send("POST", "/api/console/sign-in/open", { cookie, body: { enabled: true, networks: ["0.0.0.0/0"] } })).status, 400);
      assert.equal((await f.send("POST", "/api/console/sign-in/open", { cookie, body: { enabled: "yes" } })).status, 400);

      const on = await f.send("POST", "/api/console/sign-in/open", { cookie, body: { enabled: true, networks: ["tailscale", "127.0.0.0/8"] } });
      assert.equal((on.body as unknown as SignInSettingsResponse).open.clientCovered, true);
      assert.deepEqual((await f.status()).methods, { password: true, github: false, access: false, open: true, oidc: null });
      const entered = await f.send("POST", "/api/auth/open");
      assert.equal(entered.status, 200);
      const open = f.cookieOf(entered, "fengsui_sid");
      assert.equal((await f.summary(open)).sessionVia, "open");

      // An open session reads the settings; changing them takes the console password
      const noPassword = await f.send("POST", "/api/console/sign-in/github", { cookie: open, body: GITHUB });
      assert.equal(noPassword.status, 403);
      assert.equal(noPassword.body["errorCode"], "WRONG_PASSWORD");
      assert.equal(f.settings.signIn.github, null);
      assert.equal((await f.send("POST", "/api/console/sign-in/github", { cookie: open, body: { ...GITHUB, password: PASSWORD } })).status, 200);

      // Turned off: the open sessions end, the one that made the change stays
      const second = f.cookieOf(await f.send("POST", "/api/auth/open"), "fengsui_sid");
      assert.equal((await f.send("POST", "/api/console/sign-in/open", { cookie: open, body: { enabled: false, password: PASSWORD } })).status, 200);
      assert.equal((await f.status({ cookie: second })).authenticated, false);
      assert.equal((await f.status({ cookie: open })).authenticated, true);
      assert.equal((await f.send("POST", "/api/auth/open")).status, 404);
    } finally {
      await f.cleanup();
    }
  });

  it("lets nobody in on a reverse proxy's own address when the proxy is not in TRUSTED_PROXIES", async () => {
    // The test's requests come from loopback: here it stands for a proxy the owner did not list (another address is)
    const f = await consoleFixture({ trustedProxies: "192.168.8.2" });
    try {
      // The owner chose networks that cover the proxy (here loopback; a Docker bridge address under "lan" is the same case)
      f.settings.setOpenAccess(true, ["127.0.0.0/8"]);
      assert.equal((await f.status()).methods.open, true, "a visitor straight from that network");
      for (const header of ["X-Forwarded-For", "Forwarded", "X-Real-IP", "CF-Connecting-IP", "True-Client-IP", "X-Forwarded-Host", "X-Forwarded-Proto", "Via"]) {
        // Whoever the proxy forwards for (anyone on the internet) arrives from the proxy's address
        const forwarded = { [header]: header === "Forwarded" ? "for=203.0.113.10" : "203.0.113.10" };
        assert.equal((await f.status({ headers: forwarded })).methods.open, false, header);
        const refused = await f.send("POST", "/api/auth/open", { headers: forwarded });
        assert.equal(refused.status, 404, header);
        assert.equal(refused.body["errorCode"], "SIGN_IN_METHOD_OFF");
        assert.match(String(refused.body["message"]), /not in TRUSTED_PROXIES/, header);
        assert.deepEqual(refused.cookies, [], "no session");
      }
      // The settings say so too, to a signed-in owner looking through that proxy
      const cookie = await f.passwordSession();
      assert.equal((await f.summary(cookie, { "X-Forwarded-For": "203.0.113.10" })).open.clientCovered, false);
      assert.equal((await f.summary(cookie)).open.clientCovered, true);
    } finally {
      await f.cleanup();
    }
  });

  it("goes by the visitor's own address once the proxy is in TRUSTED_PROXIES (a proxy on the daemon's own host is, out of the box)", async () => {
    const f = await consoleFixture();
    try {
      f.settings.setOpenAccess(true, [...NETWORK_PRESETS.tailscale]);
      const fromTailnet = { "X-Forwarded-For": "100.101.102.103" };
      assert.equal((await f.status({ headers: fromTailnet })).methods.open, true);
      assert.equal((await f.send("POST", "/api/auth/open", { headers: fromTailnet })).status, 200);
      const fromInternet = { "X-Forwarded-For": "203.0.113.10" };
      assert.equal((await f.status({ headers: fromInternet })).methods.open, false);
      assert.equal((await f.send("POST", "/api/auth/open", { headers: fromInternet })).status, 404);
      // The proxy itself, forwarding for nobody, is not in the tailnet either
      assert.equal((await f.status()).methods.open, false);
    } finally {
      await f.cleanup();
    }
  });

  it("leaves tokens and MCP as they were: password off or open access on, a token still works and is still needed", async () => {
    const f = await consoleFixture();
    try {
      const bearer = { Authorization: `Bearer ${PASSWORD}` };
      const mcp = async (headers: Record<string, string>): Promise<number> =>
        (await fetch(`${f.baseUrl}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).status;
      assert.equal((await f.send("GET", "/api/session/status", { headers: bearer })).status, 200);
      assert.equal(await mcp(bearer), 200);

      await f.withGithubLinked();
      const byGithub = await f.githubSession();
      assert.equal((await f.send("POST", "/api/console/sign-in/password", { cookie: byGithub, body: { enabled: false } })).status, 200);
      f.settings.setOpenAccess(true, ["127.0.0.0/8"]);

      // Password sign-in off: the tokens are their own credentials
      assert.equal((await f.send("GET", "/api/session/status", { headers: bearer })).status, 200);
      assert.equal(await mcp(bearer), 200);
      // Open access lets a browser in, not a request without a token
      assert.equal((await f.send("GET", "/api/session/status")).status, 401);
      assert.equal(await mcp({}), 401);
      assert.equal((await f.send("GET", "/api/session/status", { headers: { Authorization: "Bearer not_a_token" } })).status, 401);
    } finally {
      await f.cleanup();
    }
  });

  it("locks an open session's guesses at the password out like any other", async () => {
    const f = await consoleFixture({ maxFailures: 3 });
    try {
      f.settings.setOpenAccess(true, ["127.0.0.0/8"]);
      const open = f.cookieOf(await f.send("POST", "/api/auth/open"), "fengsui_sid");
      for (const expected of [403, 403, 403, 429]) {
        assert.equal((await f.send("POST", "/api/console/sign-in/open", { cookie: open, body: { enabled: false, password: "a wrong guess" } })).status, expected);
      }
      assert.equal(f.settings.signIn.open.enabled, true);
    } finally {
      await f.cleanup();
    }
  });
});
