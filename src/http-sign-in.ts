import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ApiErrorEnvelope, AuthLoginResponse, SignInLinkStartResponse, SignInMethods, SignInSettingsResponse } from "./api-contract.ts";
import type { AuditActor, AuditLog } from "./audit-log.ts";
import type { ConsoleSettings } from "./console-settings.ts";
import { HttpPayloadError } from "./control-error.ts";
import { CpeControlValidationError } from "./cpe-domain.ts";
import { type HttpAuthGuard, type WebSessionRecord, parseCookiesNullProto } from "./http-auth.ts";
import {
  type SignInIdentity,
  SignInSetupError,
  type SignInState,
  addressInNetworks,
  lockoutReason,
  providerConfigured,
  readAccessConfig,
  readGithubConfig,
  readOidcConfig,
  readOpenNetworks,
  usableIdentities,
} from "./sign-in.ts";
import {
  AccessVerifier,
  type ExternalIdentity,
  OidcClient,
  GITHUB_APP_REGISTER_URL,
  SignInProviderError,
  githubAppFromManifest,
  githubAppManifest,
  githubAuthorizeUrl,
  githubIdentity,
  githubRegisterUrl,
  peekAccessAssertion,
  pkcePair,
} from "./sign-in-providers.ts";

/**
 * Signing in without the password, and the settings behind it.
 *
 * Before a session exists: GitHub's OAuth round trip (`/api/auth/oauth/github/*`), a Cloudflare Access
 * assertion (`POST /api/auth/access`) and open access for the chosen networks (`POST /api/auth/open`).
 * Each ends in the same cookie session the password gives, so everything behind the sign-in is unchanged.
 *
 * From a console session (`/api/console/sign-in*`): set the providers up, link and unlink identities,
 * turn password sign-in and open access on or off. No change may leave the owner without a sign-in of
 * their own; `cpe-dash reset-login` and Telegram /reset stay the way back in whatever is set here.
 */

export const GITHUB_CALLBACK_PATH = "/api/auth/oauth/github/callback";
/** The page that posts the app manifest to GitHub, and where GitHub sends the owner back once the app exists. */
const GITHUB_MANIFEST_PATH = "/api/auth/oauth/github/manifest";
const GITHUB_CREATED_PATH = "/api/auth/oauth/github/created";
export const OIDC_CALLBACK_PATH = "/api/auth/oauth/oidc/callback";
/** The providers the browser makes a round trip to (Cloudflare Access needs none: its proof rides on every request). */
type RoundTripProvider = "github" | "oidc";
const STATE_COOKIE = "fengsui_oauth";
const SECURE_STATE_COOKIE = "__Host-fengsui_oauth";
const STATE_TTL_MS = 10 * 60_000;
const MAX_PENDING = 64;
const WEB: AuditActor = { channel: "web" };

/** One request, as the HTTP server resolved it (host checked, client address after TRUSTED_PROXIES). */
export interface SignInRequest {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  pathname: string;
  searchParams: URLSearchParams;
  rawHost: string;
  isHttps: boolean;
  clientIp: string;
  bucketKey: string;
  /** The request came through a reverse proxy that is not in TRUSTED_PROXIES: `clientIp` is the proxy's address, not the visitor's. */
  viaUnlistedProxy: boolean;
}

export interface SignInRoutesOptions {
  settings: ConsoleSettings;
  auth: HttpAuthGuard;
  audit?: AuditLog | null;
  sessionTtlSec: () => number;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, statusCode: number, body: unknown, headers?: Record<string, string>) => void;
  /** End the event stream of a session that was just revoked. */
  disconnectSession: (sessionId: string) => void;
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
}

interface PendingRoundTrip {
  /** The round trip's own name, as the daemon drew it: what a page is filled from, never the copy a request carries. */
  state: string;
  provider: RoundTripProvider;
  /** OpenID Connect: the nonce the ID token must carry. */
  oidcNonce: string;
  nonceHash: Buffer;
  verifier: string;
  redirectUri: string;
  bucketKey: string;
  /** `link`: add the account to the console, for the session that asked. `create`: register the GitHub App first, then link. */
  intent: "sign-in" | "link" | "create";
  sessionId: string | null;
  expiresAtMs: number;
}

/** Text for an HTML attribute or element: the five characters that could end either one. */
function htmlText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function sha256(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

export class SignInRoutes {
  readonly #opts: SignInRoutesOptions;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #access: AccessVerifier;
  readonly #oidc: OidcClient;
  #pending = new Map<string, PendingRoundTrip>();

  constructor(opts: SignInRoutesOptions) {
    this.#opts = opts;
    this.#fetch = opts.fetchImpl ?? fetch;
    this.#now = opts.now ?? Date.now;
    this.#access = new AccessVerifier({ fetchImpl: this.#fetch, now: this.#now });
    this.#oidc = new OidcClient({ fetchImpl: this.#fetch, now: this.#now });
  }

  /** The assertion Cloudflare Access adds to a request it let through (the header, else its cookie). */
  #assertionOf(req: IncomingMessage): string {
    const header = req.headers["cf-access-jwt-assertion"];
    if (typeof header === "string" && header) return header;
    return parseCookiesNullProto(req.headers.cookie)["CF_Authorization"] ?? "";
  }

  /** What the sign-in page offers this client. */
  methods(request: Pick<SignInRequest, "req" | "clientIp" | "viaUnlistedProxy">): SignInMethods {
    const state = this.#opts.settings.signIn;
    const usable = usableIdentities(state);
    return {
      password: state.passwordEnabled && this.#opts.settings.loginConfigured,
      github: usable.some((identity) => identity.provider === "github"),
      access: usable.some((identity) => identity.provider === "cloudflare-access") && this.#assertionOf(request.req) !== "",
      oidc: state.oidc && usable.some((identity) => identity.provider === "oidc") ? state.oidc.name : null,
      // Never on the strength of a proxy's own address: everyone it forwards for would be let in
      open: state.open.enabled && !request.viaUnlistedProxy && addressInNetworks(request.clientIp, state.open.networks),
    };
  }

  // ------------------------------------------------------------ before a session exists

  /** `true` when the request was one of the sign-in routes (and has been answered). */
  async handlePublic(request: SignInRequest): Promise<boolean> {
    const { method, pathname } = request;
    if (pathname === "/api/auth/oauth/github/start" && method === "GET") {
      this.#githubStart(request);
      return true;
    }
    if (pathname === GITHUB_CALLBACK_PATH && method === "GET") {
      await this.#callback(request, "github");
      return true;
    }
    if (pathname === "/api/auth/oauth/oidc/start" && method === "GET") {
      await this.#oidcStart(request);
      return true;
    }
    if (pathname === OIDC_CALLBACK_PATH && method === "GET") {
      await this.#callback(request, "oidc");
      return true;
    }
    if (pathname === GITHUB_MANIFEST_PATH && method === "GET") {
      this.#githubManifestPage(request);
      return true;
    }
    if (pathname === GITHUB_CREATED_PATH && method === "GET") {
      await this.#githubCreated(request);
      return true;
    }
    if (pathname === "/api/auth/access" && method === "POST") {
      await this.#accessSignIn(request);
      return true;
    }
    if (pathname === "/api/auth/open" && method === "POST") {
      this.#openSignIn(request);
      return true;
    }
    return false;
  }

  #origin(request: Pick<SignInRequest, "rawHost" | "isHttps">): string {
    return `${request.isHttps ? "https" : "http"}://${request.rawHost}`;
  }

  #stateCookie(value: string, maxAgeSec: number, isHttps: boolean): string {
    // Lax, not Strict: the browser must send it when GitHub sends the owner back to the callback
    const parts = [`${isHttps ? SECURE_STATE_COOKIE : STATE_COOKIE}=${value}`, "HttpOnly", "SameSite=Lax", "Path=/", `Max-Age=${maxAgeSec}`];
    if (isHttps) parts.push("Secure");
    return parts.join("; ");
  }

  #redirect(res: ServerResponse, location: string, cookies: string[]): void {
    res.writeHead(302, { Location: location, "Cache-Control": "no-store", "Content-Length": "0", ...(cookies.length > 0 ? { "Set-Cookie": cookies } : {}) });
    res.end();
  }

  #reject(res: ServerResponse, statusCode: number, errorCode: ApiErrorEnvelope["errorCode"], message: string, signIn?: ApiErrorEnvelope["signIn"]): void {
    this.#opts.sendJson(res, statusCode, { ok: false, errorCode, message, ...(signIn ? { signIn } : {}) } satisfies ApiErrorEnvelope);
  }

  #rateLimited(res: ServerResponse, retrySec: number): void {
    this.#opts.sendJson(
      res,
      429,
      { ok: false, errorCode: "RATE_LIMITED", retryAfterSec: retrySec, message: `Too many failed sign-ins: try again in ${retrySec} s` } satisfies ApiErrorEnvelope,
      { "Retry-After": String(retrySec) }
    );
  }

  /** The round trip a callback answers: taken once, and only by the browser (and address) that began it. */
  #takePending(request: SignInRequest, keep = false): PendingRoundTrip | null {
    const stateParam = request.searchParams.get("state") ?? "";
    const entry = /^[0-9a-f]{64}$/.test(stateParam) ? this.#pending.get(stateParam) : undefined;
    if (entry && !keep) this.#pending.delete(stateParam);
    const nonce = parseCookiesNullProto(request.req.headers.cookie)[request.isHttps ? SECURE_STATE_COOKIE : STATE_COOKIE] ?? "";
    if (!entry || entry.expiresAtMs <= this.#now() || entry.bucketKey !== request.bucketKey || !nonce || !crypto.timingSafeEqual(sha256(nonce), entry.nonceHash)) return null;
    return entry;
  }

  /** Remember a round trip to a provider: its state, PKCE pair, and the cookie that ties the answer to this browser. */
  #remember(request: SignInRequest, provider: RoundTripProvider, intent: PendingRoundTrip["intent"], sessionId: string | null): { state: string; cookie: string; challenge: string; redirectUri: string; oidcNonce: string } {
    const nowMs = this.#now();
    for (const [state, entry] of this.#pending) if (entry.expiresAtMs <= nowMs) this.#pending.delete(state);
    while (this.#pending.size >= MAX_PENDING) {
      const oldest = this.#pending.keys().next().value;
      if (oldest === undefined) break;
      this.#pending.delete(oldest);
    }
    const state = crypto.randomBytes(32).toString("hex");
    const nonce = crypto.randomBytes(32).toString("hex");
    const oidcNonce = crypto.randomBytes(16).toString("hex");
    const { verifier, challenge } = pkcePair();
    const redirectUri = `${this.#origin(request)}${provider === "github" ? GITHUB_CALLBACK_PATH : OIDC_CALLBACK_PATH}`;
    this.#pending.set(state, { state, provider, oidcNonce, nonceHash: sha256(nonce), verifier, redirectUri, bucketKey: request.bucketKey, intent, sessionId, expiresAtMs: nowMs + STATE_TTL_MS });
    return { state, cookie: this.#stateCookie(nonce, STATE_TTL_MS / 1000, request.isHttps), challenge, redirectUri, oidcNonce };
  }

  /** Begin a round trip to GitHub; returns where to send the browser and its cookie (`null`: GitHub is not set up). */
  #beginGithub(request: SignInRequest, intent: PendingRoundTrip["intent"], sessionId: string | null): { url: string; cookie: string } | null {
    const github = this.#opts.settings.signIn.github;
    if (!github && intent !== "create") return null;
    const { state, cookie, challenge, redirectUri } = this.#remember(request, "github", intent, sessionId);
    // No app yet: the browser first goes to this console's own page, which posts the manifest to GitHub
    return { url: github ? githubAuthorizeUrl(github, { redirectUri, state, codeChallenge: challenge }) : `${GITHUB_MANIFEST_PATH}?state=${state}`, cookie };
  }

  /** Begin a round trip to the OpenID Connect service (its discovery document says where); `null`: none is set up. */
  async #beginOidc(request: SignInRequest, intent: "sign-in" | "link", sessionId: string | null): Promise<{ url: string; cookie: string } | null> {
    const oidc = this.#opts.settings.signIn.oidc;
    if (!oidc) return null;
    const { state, cookie, challenge, redirectUri, oidcNonce } = this.#remember(request, "oidc", intent, sessionId);
    return { url: await this.#oidc.authorizeUrl(oidc, { redirectUri, state, codeChallenge: challenge, nonce: oidcNonce }), cookie };
  }

  async #oidcStart(request: SignInRequest): Promise<void> {
    const { res, bucketKey } = request;
    if (this.#opts.auth.checkBucket(bucketKey) !== null) return this.#redirect(res, "/?signin=limited", []);
    try {
      const begun = await this.#beginOidc(request, "sign-in", null);
      this.#redirect(res, begun ? begun.url : "/?signin=off", begun ? [begun.cookie] : []);
    } catch (err) {
      if (!(err instanceof SignInProviderError)) throw err;
      this.#opts.log?.(`[sign-in] OpenID Connect: ${err.message}`);
      this.#redirect(res, "/?signin=failed", []);
    }
  }

  /**
   * The page between the console and GitHub: a form that posts the app manifest to GitHub (the console's own
   * pages may only post to this origin). Its policy allows that one form target and the one script that submits it.
   */
  #githubManifestPage(request: SignInRequest): void {
    const entry = this.#takePending(request, true);
    if (!entry || entry.intent !== "create") return this.#redirect(request.res, "/?signin=expired", []);
    const origin = this.#origin(request);
    const manifest = githubAppManifest({ origin, callbackUrl: entry.redirectUri, redirectUrl: `${origin}${GITHUB_CREATED_PATH}`, suffix: crypto.randomBytes(3).toString("hex") });
    // Nothing of the request is written into the page as it came: the state is the daemon's own copy, and every value is escaped
    const action = htmlText(`${GITHUB_APP_REGISTER_URL}?state=${entry.state}`);
    const escaped = htmlText(JSON.stringify(manifest));
    const nonce = crypto.randomBytes(16).toString("base64");
    const html =
      `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>FengSui</title>` +
      `<body style="font:16px system-ui,sans-serif;margin:3rem auto;max-width:30rem;padding:0 1rem">` +
      `<form method="post" action="${action}"><input type="hidden" name="manifest" value="${escaped}">` +
      `<p>Continuing to GitHub to create the sign-in app for this console… / 正在前往 GitHub 创建登录应用…</p><button type="submit">Continue / 继续</button></form>` +
      `<script nonce="${nonce}">document.forms[0].submit()</script></html>`;
    request.res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": String(Buffer.byteLength(html, "utf8")),
      "Cache-Control": "no-store",
      "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; form-action https://github.com; base-uri 'none'; frame-ancestors 'none'`,
    });
    request.res.end(html);
  }

  /** GitHub registered the app: fetch its client ID and secret, save them, and go straight on to linking the owner's account. */
  async #githubCreated(request: SignInRequest): Promise<void> {
    const { res, searchParams, bucketKey, isHttps } = request;
    const { settings, auth, audit } = this.#opts;
    const done = (result: string): void => this.#redirect(res, `/?signin=${result}`, [this.#stateCookie("done", 0, isHttps)]);
    const entry = this.#takePending(request);
    // Only for the console session that asked, while it still stands
    if (!entry || entry.intent !== "create" || !entry.sessionId || !auth.sessionLive(entry.sessionId)) return done("expired");
    if (auth.checkBucket(bucketKey) !== null) return done("limited");
    const code = searchParams.get("code") ?? "";
    if (!/^[A-Za-z0-9_-]{8,256}$/.test(code)) return done("failed");
    try {
      const app = await githubAppFromManifest(code, this.#fetch);
      settings.setGithubProvider(readGithubConfig(app, null));
      audit?.record({ action: "sign-in.github", outcome: "applied", detail: `GitHub App created …${app.clientId.slice(-4)}`, actor: WEB });
    } catch (err) {
      if (!(err instanceof SignInProviderError) && !(err instanceof CpeControlValidationError)) throw err;
      if (err instanceof SignInProviderError && err.reason === "refused") auth.guard(bucketKey, false);
      this.#opts.log?.(`[sign-in] GitHub App: ${err.message}`);
      audit?.record({ action: "sign-in.github", outcome: "failed", detail: err.message, actor: WEB });
      return done("failed");
    }
    // The app exists: the same session now links the account that created it
    const begun = this.#beginGithub(request, "link", entry.sessionId);
    if (!begun) return done("failed");
    this.#redirect(res, begun.url, [begun.cookie]);
  }

  #githubStart(request: SignInRequest): void {
    const { res, bucketKey } = request;
    if (this.#opts.auth.checkBucket(bucketKey) !== null) return this.#redirect(res, "/?signin=limited", []);
    const begun = this.#beginGithub(request, "sign-in", null);
    if (!begun) return this.#redirect(res, "/?signin=off", []);
    this.#redirect(res, begun.url, [begun.cookie]);
  }

  /** The answer to a round trip (GitHub's, or the OpenID Connect service's): who signed in there, linked or signed in here. */
  async #callback(request: SignInRequest, provider: RoundTripProvider): Promise<void> {
    const { req, res, searchParams, bucketKey, isHttps, clientIp } = request;
    const { settings, auth, audit } = this.#opts;
    const done = (result: string, cookies: string[] = []): void => this.#redirect(res, `/?signin=${result}`, [this.#stateCookie("done", 0, isHttps), ...cookies]);

    // One answer per round trip, whatever it is
    const entry = this.#takePending(request);
    if (!entry || entry.intent === "create" || entry.provider !== provider) return done("expired");
    if (searchParams.get("error")) return done("cancelled");
    const { github, oidc } = settings.signIn;
    const code = searchParams.get("code") ?? "";
    const grant = { code, redirectUri: entry.redirectUri, codeVerifier: entry.verifier };
    let name: string;
    let whoSignedIn: () => Promise<ExternalIdentity>;
    if (provider === "github") {
      if (!github) return done("off");
      name = "GitHub";
      whoSignedIn = () => githubIdentity(github, grant, this.#fetch);
    } else {
      if (!oidc) return done("off");
      name = oidc.name;
      whoSignedIn = () => this.#oidc.identity(oidc, { ...grant, nonce: entry.oidcNonce });
    }
    if (auth.checkBucket(bucketKey) !== null) return done("limited");
    // GitHub's codes are short and plain; other services use longer ones with more of ASCII
    if (!(provider === "github" ? /^[A-Za-z0-9_-]{8,256}$/ : /^[\x21-\x7e]{1,4096}$/).test(code)) {
      auth.guard(bucketKey, false);
      return done("failed");
    }

    let identity: ExternalIdentity;
    try {
      identity = await whoSignedIn();
    } catch (err) {
      if (!(err instanceof SignInProviderError)) throw err;
      // A made-up code costs a request to the provider: it counts like a wrong password
      if (err.reason === "refused") auth.guard(bucketKey, false);
      this.#opts.log?.(`[sign-in] ${name}: ${err.message}`);
      audit?.record({ action: `login.${provider}`, outcome: "failed", detail: err.message, actor: WEB });
      // A client ID or secret the provider turned down is a setup to correct, and the page says so
      return done(err.credentials ? "credentials" : err.reason === "refused" ? "failed" : "unreachable");
    }

    if (entry.intent === "link") {
      if (!entry.sessionId || !auth.sessionLive(entry.sessionId)) return done("expired");
      const linked = settings.linkIdentity(provider, identity.subject, identity.label);
      if (!linked) return done("full");
      audit?.record({ action: "sign-in.link", outcome: "applied", detail: `${name} ${linked.label}`, actor: WEB });
      return done("linked");
    }
    const known = settings.useIdentity(provider, identity.subject, identity.label);
    if (!known) {
      audit?.record({ action: `login.${provider}`, outcome: "refused", detail: `${name} ${identity.label} is not linked to this console (from ${clientIp})`, actor: WEB });
      return done("unknown");
    }
    const session = auth.createSession(req, bucketKey, { via: provider, identityId: known.id });
    audit?.record({ action: `login.${provider}`, outcome: "applied", detail: `${known.label} from ${clientIp}`, actor: WEB });
    done("ok", [auth.sessionCookie(session.id, this.#opts.sessionTtlSec(), isHttps)]);
  }

  #sendSession(request: SignInRequest, session: WebSessionRecord): void {
    this.#opts.sendJson(
      request.res,
      200,
      { ok: true, authenticated: true, expiresAtIso: new Date(session.expiresAtMs).toISOString() } satisfies AuthLoginResponse,
      { "Set-Cookie": this.#opts.auth.sessionCookie(session.id, this.#opts.sessionTtlSec(), request.isHttps) }
    );
  }

  #csrfOk(request: SignInRequest): boolean {
    if (this.#opts.auth.validateCsrf(request.req, request.rawHost, request.isHttps)) return true;
    this.#reject(request.res, 403, "CSRF_REJECTED", "Rejected by the cross-site request check");
    return false;
  }

  /** Verify this request's Access assertion; answers the request itself (and returns `null`) when there is none to accept. */
  async #accessIdentity(request: SignInRequest, config: { teamDomain: string; audience: string }): Promise<ExternalIdentity | null> {
    const { req, res, bucketKey } = request;
    const assertion = this.#assertionOf(req);
    if (!assertion) {
      this.#reject(res, 404, "SIGN_IN_METHOD_OFF", "This request did not come through Cloudflare Access (it carries no Cf-Access-Jwt-Assertion)");
      return null;
    }
    try {
      return await this.#access.verify(config, assertion);
    } catch (err) {
      if (!(err instanceof SignInProviderError)) throw err;
      this.#opts.log?.(`[sign-in] Cloudflare Access: ${err.message}`);
      if (err.reason === "refused") {
        // A forged assertion is a guess at a credential
        const verdict = this.#opts.auth.guard(bucketKey, false);
        if (!verdict.ok && verdict.statusCode === 429) this.#rateLimited(res, verdict.retrySec ?? 60);
        else this.#reject(res, 401, "UNAUTHORIZED", err.message);
      } else {
        this.#reject(res, 502, "SIGN_IN_PROVIDER_FAILED", err.message);
      }
      return null;
    }
  }

  async #accessSignIn(request: SignInRequest): Promise<void> {
    const { req, res, bucketKey, clientIp } = request;
    const { settings, auth, audit } = this.#opts;
    if (!this.#csrfOk(request)) return;
    const access = settings.signIn.access;
    if (!access) return this.#reject(res, 404, "SIGN_IN_METHOD_OFF", "Cloudflare Access sign-in is not set up");
    const retrySec = auth.checkBucket(bucketKey);
    if (retrySec !== null) return this.#rateLimited(res, retrySec);
    const identity = await this.#accessIdentity(request, access);
    if (!identity) return;
    const known = settings.useIdentity("cloudflare-access", identity.subject, identity.label);
    if (!known) {
      audit?.record({ action: "login.access", outcome: "refused", detail: `Cloudflare Access ${identity.label} is not linked to this console (from ${clientIp})`, actor: WEB });
      return this.#reject(res, 403, "IDENTITY_NOT_LINKED", `${identity.label} came through Cloudflare Access but is not linked to this console: sign in another way and link it under Settings`);
    }
    const session = auth.createSession(req, bucketKey, { via: "cloudflare-access", identityId: known.id });
    audit?.record({ action: "login.access", outcome: "applied", detail: `${known.label} from ${clientIp}`, actor: WEB });
    this.#sendSession(request, session);
  }

  #openSignIn(request: SignInRequest): void {
    if (!this.#csrfOk(request)) return;
    if (!this.methods(request).open) {
      return this.#reject(
        request.res,
        404,
        "SIGN_IN_METHOD_OFF",
        request.viaUnlistedProxy
          ? "This request came through a reverse proxy that is not in TRUSTED_PROXIES, so the address FengSui sees is the proxy's: open access does not apply until the proxy is listed there"
          : "Open access is off, or does not cover this address"
      );
    }
    const session = this.#opts.auth.createSession(request.req, request.bucketKey, { via: "open" });
    this.#opts.audit?.record({ action: "login.open", outcome: "applied", detail: `open access from ${request.clientIp}`, actor: WEB });
    this.#sendSession(request, session);
  }

  // ------------------------------------------------------------ from a console session

  summary(request: SignInRequest, session: WebSessionRecord): SignInSettingsResponse {
    const { settings } = this.#opts;
    const state = settings.signIn;
    const usable = new Set(usableIdentities(state).map((identity) => identity.id));
    const origin = this.#origin(request);
    const callbackUrl = `${origin}${GITHUB_CALLBACK_PATH}`;
    const peek = peekAccessAssertion(this.#assertionOf(request.req));
    const audience = peek?.audiences[0];
    return {
      ok: true,
      password: { set: settings.loginConfigured, enabled: state.passwordEnabled },
      github: { clientId: state.github?.clientId ?? null, callbackUrl, registerUrl: githubRegisterUrl(origin, callbackUrl) },
      access: { teamDomain: state.access?.teamDomain ?? null, audience: state.access?.audience ?? null, detected: peek && audience ? { teamDomain: peek.teamDomain, audience, email: peek.email } : null },
      oidc: { name: state.oidc?.name ?? null, issuer: state.oidc?.issuer ?? null, clientId: state.oidc?.clientId ?? null, callbackUrl: `${origin}${OIDC_CALLBACK_PATH}` },
      identities: state.identities.map((identity) => ({
        id: identity.id,
        provider: identity.provider,
        label: identity.label,
        addedAtIso: identity.addedAtIso,
        lastUsedAtIso: identity.lastUsedAtIso,
        usable: usable.has(identity.id),
        current: session.identityId === identity.id,
      })),
      open: { enabled: state.open.enabled, networks: state.open.networks, clientAddress: request.clientIp, clientCovered: !request.viaUnlistedProxy && addressInNetworks(request.clientIp, state.open.networks) },
      sessionVia: session.via,
      recovery: { command: true, telegram: settings.telegramReset },
    };
  }

  /** `/api/console/sign-in*`, for a console session whose CSRF check passed; `true` when handled. */
  async handleConsole(request: SignInRequest, session: WebSessionRecord): Promise<boolean> {
    const { method, pathname, res } = request;
    if (pathname !== "/api/console/sign-in" && !pathname.startsWith("/api/console/sign-in/")) return false;
    if (method === "GET" && pathname === "/api/console/sign-in") {
      this.#opts.sendJson(res, 200, this.summary(request, session));
      return true;
    }
    if (method !== "POST") return false;
    try {
      const body = await this.#opts.readJsonBody(request.req);
      // Open access asked for no credential: changing how the console is signed in to still takes the password
      if (session.via === "open" && this.#opts.settings.loginConfigured) {
        const verdict = await this.#opts.auth.guardLogin(request.bucketKey, typeof body["password"] === "string" ? body["password"] : "");
        if (!verdict.ok) {
          if (verdict.statusCode === 429) this.#rateLimited(res, verdict.retrySec ?? 60);
          else this.#reject(res, 403, "WRONG_PASSWORD", "This session came in through open access: give the console password to change how the console is signed in to");
          return true;
        }
      }
      return await this.#change(request, session, body);
    } catch (err) {
      if (err instanceof HttpPayloadError) {
        this.#reject(res, err.statusCode, "BAD_PAYLOAD", err.message);
        return true;
      }
      // Which field, or what about the service: named besides the English sentence, for the console to say in the owner's language
      if (err instanceof CpeControlValidationError) {
        this.#reject(res, 400, "VALIDATION_ERROR", err.message, err instanceof SignInSetupError ? { problem: err.problem } : undefined);
        return true;
      }
      // The OpenID Connect service could not be reached, or its discovery document is not its own: nothing was saved
      if (err instanceof SignInProviderError) {
        this.#opts.log?.(`[sign-in] ${err.message}`);
        const { problem, endpoint, issuer } = err;
        this.#reject(res, 502, "SIGN_IN_PROVIDER_FAILED", err.message, problem ? { problem, ...(endpoint ? { endpoint } : {}), ...(issuer ? { issuer } : {}) } : undefined);
        return true;
      }
      throw err;
    }
  }

  /** Refuse (and return `false`) a state that would leave the owner without a sign-in of their own. */
  #staysReachable(res: ServerResponse, next: SignInState): boolean {
    const reason = lockoutReason(next, this.#opts.settings.loginConfigured);
    if (reason === null) return true;
    this.#reject(res, 409, "WOULD_LOCK_OUT", reason);
    return false;
  }

  #endSessions(test: (session: WebSessionRecord) => boolean): void {
    for (const id of this.#opts.auth.revokeSessionsWhere(test)) this.#opts.disconnectSession(id);
  }

  async #change(request: SignInRequest, session: WebSessionRecord, body: Record<string, unknown>): Promise<boolean> {
    const { pathname, res } = request;
    const { settings, audit } = this.#opts;
    const state = settings.signIn;
    const ok = (): true => {
      this.#opts.sendJson(res, 200, this.summary(request, session));
      return true;
    };
    switch (pathname) {
      case "/api/console/sign-in/github": {
        if (body["remove"] === true) {
          if (!this.#staysReachable(res, { ...state, github: null })) return true;
          settings.setGithubProvider(null);
          this.#endSessions((s) => s.via === "github" && s.id !== session.id);
          audit?.record({ action: "sign-in.github", outcome: "applied", detail: "removed", actor: WEB });
          return ok();
        }
        const config = readGithubConfig(body, state.github);
        settings.setGithubProvider(config);
        audit?.record({ action: "sign-in.github", outcome: "applied", detail: `OAuth app …${config.clientId.slice(-4)}`, actor: WEB });
        return ok();
      }
      case "/api/console/sign-in/github/create": {
        // One click: GitHub registers an app for this console and hands its client ID and secret back
        const begun = state.github ? null : this.#beginGithub(request, "create", session.id);
        if (!begun) {
          this.#reject(res, 409, "SIGN_IN_METHOD_OFF", "GitHub sign-in is already set up: remove the setup first to create another app");
          return true;
        }
        this.#opts.sendJson(res, 200, { ok: true, url: begun.url } satisfies SignInLinkStartResponse, { "Set-Cookie": begun.cookie });
        return true;
      }
      case "/api/console/sign-in/github/link": {
        const begun = this.#beginGithub(request, "link", session.id);
        if (!begun) {
          this.#reject(res, 409, "SIGN_IN_METHOD_OFF", "Set up the GitHub OAuth app first");
          return true;
        }
        this.#opts.sendJson(res, 200, { ok: true, url: begun.url } satisfies SignInLinkStartResponse, { "Set-Cookie": begun.cookie });
        return true;
      }
      case "/api/console/sign-in/oidc": {
        if (body["remove"] === true) {
          if (!this.#staysReachable(res, { ...state, oidc: null })) return true;
          settings.setOidcProvider(null);
          this.#endSessions((s) => s.via === "oidc" && s.id !== session.id);
          audit?.record({ action: "sign-in.oidc", outcome: "applied", detail: "removed", actor: WEB });
          return ok();
        }
        const typed = readOidcConfig(body, state.oidc);
        // Saved only once the issuer answers with a discovery document of its own, and under the issuer as that
        // document writes it (a trailing slash more or less than what was typed)
        const config = { ...typed, issuer: await this.#oidc.resolveIssuer(typed.issuer) };
        // Another issuer's accounts do not carry over: the change must still leave a way in
        if (!this.#staysReachable(res, { ...state, oidc: config })) return true;
        settings.setOidcProvider(config);
        audit?.record({ action: "sign-in.oidc", outcome: "applied", detail: `${config.name} (${new URL(config.issuer).host})`, actor: WEB });
        return ok();
      }
      case "/api/console/sign-in/oidc/link": {
        const begun = await this.#beginOidc(request, "link", session.id);
        if (!begun) {
          this.#reject(res, 409, "SIGN_IN_METHOD_OFF", "Set up the sign-in service first");
          return true;
        }
        this.#opts.sendJson(res, 200, { ok: true, url: begun.url } satisfies SignInLinkStartResponse, { "Set-Cookie": begun.cookie });
        return true;
      }
      case "/api/console/sign-in/access": {
        if (body["remove"] === true) {
          if (!this.#staysReachable(res, { ...state, access: null })) return true;
          settings.setAccessProvider(null);
          this.#endSessions((s) => s.via === "cloudflare-access" && s.id !== session.id);
          audit?.record({ action: "sign-in.access", outcome: "applied", detail: "removed", actor: WEB });
          return ok();
        }
        const config = readAccessConfig(body);
        // Nothing is saved until this very request proves the team domain and AUD tag: the console is open through them
        const identity = await this.#accessIdentity(request, config);
        if (!identity) return true;
        settings.setAccessProvider(config);
        audit?.record({ action: "sign-in.access", outcome: "applied", detail: config.teamDomain, actor: WEB });
        if (body["link"] === true) {
          const linked = settings.linkIdentity("cloudflare-access", identity.subject, identity.label);
          if (linked) audit?.record({ action: "sign-in.link", outcome: "applied", detail: `Cloudflare Access ${linked.label}`, actor: WEB });
        }
        return ok();
      }
      case "/api/console/sign-in/access/link": {
        if (!state.access) {
          this.#reject(res, 409, "SIGN_IN_METHOD_OFF", "Set up Cloudflare Access first");
          return true;
        }
        const identity = await this.#accessIdentity(request, state.access);
        if (!identity) return true;
        const linked = settings.linkIdentity("cloudflare-access", identity.subject, identity.label);
        if (!linked) throw new CpeControlValidationError("No room for another linked account: remove one first");
        audit?.record({ action: "sign-in.link", outcome: "applied", detail: `Cloudflare Access ${linked.label}`, actor: WEB });
        return ok();
      }
      case "/api/console/sign-in/identities/remove": {
        const id = typeof body["id"] === "string" ? body["id"] : "";
        const target: SignInIdentity | undefined = state.identities.find((identity) => identity.id === id);
        if (!target) {
          this.#reject(res, 404, "NOT_FOUND", "No linked account has this ID");
          return true;
        }
        if (!this.#staysReachable(res, { ...state, identities: state.identities.filter((identity) => identity.id !== id) })) return true;
        settings.unlinkIdentity(id);
        // Whoever is signed in with it is signed out, this session too when it is its own
        this.#endSessions((s) => s.identityId === id);
        audit?.record({ action: "sign-in.unlink", outcome: "applied", detail: `${target.provider === "github" ? "GitHub" : target.provider === "oidc" ? "OpenID Connect" : "Cloudflare Access"} ${target.label}`, actor: WEB });
        return ok();
      }
      case "/api/console/sign-in/password": {
        if (typeof body["enabled"] !== "boolean") throw new CpeControlValidationError('"enabled" must be true or false');
        if (!body["enabled"]) {
          if (!this.#staysReachable(res, { ...state, passwordEnabled: false })) return true;
          // Proof that a linked account works end to end here: this very session signed in with one
          const own = usableIdentities(state).find((identity) => identity.id === session.identityId);
          if (!own || !providerConfigured(state, own.provider)) {
            this.#reject(res, 409, "WOULD_LOCK_OUT", "Sign in with a linked account first, then turn password sign-in off from that session: it shows the account really gets you in");
            return true;
          }
        }
        settings.setPasswordSignIn(body["enabled"]);
        if (!body["enabled"]) this.#endSessions((s) => s.via === "password" && s.id !== session.id);
        audit?.record({ action: "sign-in.password", outcome: "applied", detail: body["enabled"] ? "on" : "off", actor: WEB });
        return ok();
      }
      case "/api/console/sign-in/open": {
        if (typeof body["enabled"] !== "boolean") throw new CpeControlValidationError('"enabled" must be true or false');
        const networks = body["networks"] === undefined ? state.open.networks : readOpenNetworks(body["networks"]);
        settings.setOpenAccess(body["enabled"], networks);
        // The other open-access sessions end: a client the networks still cover is let straight back in
        this.#endSessions((s) => s.via === "open" && s.id !== session.id);
        audit?.record({ action: "sign-in.open", outcome: "applied", detail: body["enabled"] ? `on for ${networks.join(", ")}` : "off", actor: WEB });
        return ok();
      }
      default:
        return false;
    }
  }
}
