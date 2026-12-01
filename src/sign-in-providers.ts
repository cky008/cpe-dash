import crypto from "node:crypto";
import {
  type AccessProviderConfig,
  type GithubProviderConfig,
  type OidcEndpointKind,
  type OidcProviderConfig,
  type SignInProblem,
  type SignInProvider,
  cleanIdentityLabel,
  normalizeTeamDomain,
} from "./sign-in.ts";

/**
 * The two outside sign-in providers, each reduced to one question: who is this? GitHub answers through
 * its OAuth web flow (authorization code + PKCE; the access token reads the account's ID once and is
 * dropped). Cloudflare Access answers with the signed assertion it adds to every request that passed
 * the Access application in front of the console. Only fixed hosts are contacted, without redirects.
 */

const GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_USER_URL = "https://api.github.com/user";
const PROVIDER_TIMEOUT_MS = 10_000;
const MAX_ASSERTION_LENGTH = 8192;
const KEYS_TTL_MS = 60 * 60_000;
const KEYS_REFRESH_MIN_MS = 60_000;
const CLOCK_SKEW_SEC = 60;
const MIN_RSA_BITS = 2048;

export interface ExternalIdentity {
  provider: SignInProvider;
  subject: string;
  label: string;
}

/** `refused`: the provider or the assertion said no; `unreachable`: no usable answer (network, a malformed reply). */
export class SignInProviderError extends Error {
  readonly reason: "refused" | "unreachable";
  /** What is wrong with the setup, where that is known: the console says it in the owner's language. */
  readonly problem: SignInProblem | null;
  /** `problem: "endpoint"`: which endpoint the address is, and the issuer the service's document names (where it could be read). */
  readonly endpoint: OidcEndpointKind | null;
  readonly issuer: string | null;
  /** The provider turned the client ID or secret down: a setup to correct, not a sign-in to retry. */
  readonly credentials: boolean;

  constructor(reason: "refused" | "unreachable", message: string, detail: { problem?: SignInProblem; endpoint?: OidcEndpointKind; issuer?: string; credentials?: boolean } = {}) {
    super(message);
    this.name = "SignInProviderError";
    this.reason = reason;
    this.problem = detail.problem ?? null;
    this.endpoint = detail.endpoint ?? null;
    this.issuer = detail.issuer ?? null;
    this.credentials = detail.credentials === true;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readJsonObject(res: Response): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse((await res.text()).slice(0, 256 * 1024));
  } catch {
    throw new SignInProviderError("unreachable", "The provider's answer was not JSON");
  }
  if (!isRecord(parsed)) throw new SignInProviderError("unreachable", "The provider's answer was not an object");
  return parsed;
}

async function providerFetch(fetchImpl: typeof fetch, url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) });
  } catch (err) {
    throw new SignInProviderError("unreachable", `No answer from ${new URL(url).host}: ${err instanceof Error ? err.message : String(err)}`, { problem: "unreachable" });
  }
}

// ------------------------------------------------------------ GitHub

/** A PKCE verifier and its S256 challenge. */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString("base64url");
  return { verifier, challenge: crypto.createHash("sha256").update(verifier).digest("base64url") };
}

/** Where the browser goes to sign in at GitHub. No scope is asked: the account's public ID and name are enough. */
export function githubAuthorizeUrl(config: GithubProviderConfig, request: { redirectUri: string; state: string; codeChallenge: string }): string {
  const url = new URL(GITHUB_AUTHORIZE_URL);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", request.redirectUri);
  url.searchParams.set("state", request.state);
  url.searchParams.set("code_challenge", request.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("allow_signup", "false");
  return url.toString();
}

/**
 * GitHub's page for registering an OAuth app with the console's name, address and callback filled in
 * (GitHub reads these query parameters), so the owner only presses "Register application".
 */
export function githubRegisterUrl(origin: string, callbackUrl: string): string {
  const url = new URL("https://github.com/settings/applications/new");
  url.searchParams.set("oauth_application[name]", "FengSui console");
  url.searchParams.set("oauth_application[url]", origin);
  url.searchParams.set("oauth_application[callback_url]", callbackUrl);
  return url.toString();
}

/**
 * The manifest of a GitHub App that only signs people in: no permissions, no events, and no webhook at all
 * (it needs none, and GitHub refuses a webhook address on localhost or a private network, which is where a
 * console usually lives).
 * It is public, so that a second GitHub account can be linked too (a private app is the owner's account
 * only); who gets in is decided here, by the linked accounts, not by who can reach the app's page. Posted to GitHub from a form, it registers the app at one click and GitHub hands
 * the app's client ID and secret back (`githubAppFromManifest`), so the owner copies nothing.
 */
export function githubAppManifest(app: { origin: string; callbackUrl: string; redirectUrl: string; suffix: string }): Record<string, unknown> {
  return {
    // App names are unique across GitHub (34 characters at most): the owner can still edit it on GitHub's page
    name: `FengSui console ${app.suffix}`,
    url: app.origin,
    description: "Sign-in for a self-hosted FengSui console. It asks for no permissions.",
    redirect_url: app.redirectUrl,
    callback_urls: [app.callbackUrl],
    public: true,
    default_permissions: {},
    default_events: [],
  };
}

export const GITHUB_APP_REGISTER_URL = "https://github.com/settings/apps/new";

/** Trade the code GitHub sends back after "Create GitHub App" for the new app's client ID and secret (nothing else is kept). */
export async function githubAppFromManifest(code: string, fetchImpl: typeof fetch = fetch): Promise<{ clientId: string; clientSecret: string }> {
  const res = await providerFetch(fetchImpl, `https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`, {
    method: "POST",
    headers: { Accept: "application/vnd.github+json", "User-Agent": "fengsui-console" },
  });
  const app = await readJsonObject(res);
  const clientId = app["client_id"];
  const clientSecret = app["client_secret"];
  if (!res.ok || typeof clientId !== "string" || typeof clientSecret !== "string" || !clientId || !clientSecret) {
    throw new SignInProviderError("refused", `GitHub did not hand over the new app (HTTP ${res.status})`);
  }
  return { clientId, clientSecret };
}

/** Trade the authorization code for the account it belongs to. The access token is used once and not kept. */
export async function githubIdentity(
  config: GithubProviderConfig,
  grant: { code: string; redirectUri: string; codeVerifier: string },
  fetchImpl: typeof fetch = fetch
): Promise<ExternalIdentity> {
  const tokenRes = await providerFetch(fetchImpl, GITHUB_TOKEN_URL, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": "fengsui-console" },
    body: JSON.stringify({ client_id: config.clientId, client_secret: config.clientSecret, code: grant.code, redirect_uri: grant.redirectUri, code_verifier: grant.codeVerifier }),
  });
  const token = await readJsonObject(tokenRes);
  const accessToken = token["access_token"];
  if (!tokenRes.ok || typeof accessToken !== "string" || !accessToken) {
    // GitHub answers 200 with `error` for a wrong secret or a spent code: its short name only, never the body
    const error = typeof token["error"] === "string" ? token["error"].slice(0, 64) : `HTTP ${tokenRes.status}`;
    throw new SignInProviderError("refused", `GitHub refused the sign-in (${error})`, { credentials: error === "incorrect_client_credentials" });
  }
  const userRes = await providerFetch(fetchImpl, GITHUB_USER_URL, {
    method: "GET",
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${accessToken}`, "User-Agent": "fengsui-console" },
  });
  const user = await readJsonObject(userRes);
  const id = user["id"];
  const login = user["login"];
  if (!userRes.ok || typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 || typeof login !== "string") {
    throw new SignInProviderError("refused", `GitHub did not say whose account this is (HTTP ${userRes.status})`);
  }
  return { provider: "github", subject: String(id), label: cleanIdentityLabel(`@${login}`) };
}

// ------------------------------------------------------------ Cloudflare Access

function decodeSegment(segment: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function audiencesOf(claims: Record<string, unknown>): string[] {
  const aud = claims["aud"];
  const list = Array.isArray(aud) ? (aud as unknown[]) : [aud];
  return list.filter((entry): entry is string => typeof entry === "string");
}

export interface AccessAssertionPeek {
  teamDomain: string;
  audiences: string[];
  email: string | null;
}

/**
 * What an assertion claims, unverified: the team domain and AUD tag the console's setup offers to fill in
 * (they are checked against Cloudflare's keys before anything is saved). `null` when it is no Access assertion.
 */
export function peekAccessAssertion(assertion: string): AccessAssertionPeek | null {
  if (!assertion || assertion.length > MAX_ASSERTION_LENGTH) return null;
  const parts = assertion.split(".");
  if (parts.length !== 3) return null;
  const claims = decodeSegment(parts[1] ?? "");
  const issuer = claims && typeof claims["iss"] === "string" ? claims["iss"] : "";
  const teamDomain = issuer.startsWith("https://") ? normalizeTeamDomain(issuer) : null;
  if (!claims || !teamDomain || issuer !== `https://${teamDomain}`) return null;
  return { teamDomain, audiences: audiencesOf(claims), email: typeof claims["email"] === "string" ? cleanIdentityLabel(claims["email"]) : null };
}

interface TeamKeys {
  fetchedAtMs: number;
  byKid: Map<string, crypto.KeyObject>;
}

/** Verifies Cloudflare Access assertions (RS256) against the team's published keys, which it caches. */
export class AccessVerifier {
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #keys = new Map<string, TeamKeys>();

  constructor(opts: { fetchImpl?: typeof fetch; now?: () => number } = {}) {
    this.#fetch = opts.fetchImpl ?? fetch;
    this.#now = opts.now ?? Date.now;
  }

  async #teamKeys(teamDomain: string, wantedKid: string): Promise<TeamKeys> {
    const nowMs = this.#now();
    const cached = this.#keys.get(teamDomain);
    // A key ID the cache lacks is a rotation: ask again, but no more than once a minute
    if (cached && nowMs - cached.fetchedAtMs < KEYS_TTL_MS && (cached.byKid.has(wantedKid) || nowMs - cached.fetchedAtMs < KEYS_REFRESH_MIN_MS)) return cached;
    const res = await providerFetch(this.#fetch, `https://${teamDomain}/cdn-cgi/access/certs`, { method: "GET", headers: { Accept: "application/json" } });
    if (!res.ok) throw new SignInProviderError("unreachable", `Cloudflare Access gave no keys for ${teamDomain} (HTTP ${res.status}): check the team domain`);
    const body = await readJsonObject(res);
    const byKid = new Map<string, crypto.KeyObject>();
    for (const jwk of Array.isArray(body["keys"]) ? (body["keys"] as unknown[]) : []) {
      if (!isRecord(jwk) || jwk["kty"] !== "RSA" || typeof jwk["kid"] !== "string" || typeof jwk["n"] !== "string" || typeof jwk["e"] !== "string") continue;
      const key = crypto.createPublicKey({ key: { kty: "RSA", n: jwk["n"], e: jwk["e"] }, format: "jwk" });
      // Node reads a malformed modulus as an empty key: only a real RSA key (2048 bits or more) verifies anything
      if ((key.asymmetricKeyDetails?.modulusLength ?? 0) >= MIN_RSA_BITS) byKid.set(jwk["kid"], key);
    }
    if (byKid.size === 0) throw new SignInProviderError("unreachable", `Cloudflare Access published no usable keys for ${teamDomain}`);
    const keys: TeamKeys = { fetchedAtMs: nowMs, byKid };
    this.#keys.set(teamDomain, keys);
    return keys;
  }

  /** The identity an assertion proves for this team and application; throws `SignInProviderError` otherwise. */
  async verify(config: AccessProviderConfig, assertion: string): Promise<ExternalIdentity> {
    const refuse = (why: string): never => {
      throw new SignInProviderError("refused", `The Cloudflare Access assertion was not accepted: ${why}`);
    };
    if (!assertion || assertion.length > MAX_ASSERTION_LENGTH) refuse("missing or too long");
    const [headerPart = "", claimsPart = "", signaturePart = "", ...rest] = assertion.split(".");
    const header = decodeSegment(headerPart);
    const claims = decodeSegment(claimsPart);
    if (rest.length > 0 || !header || !claims || !signaturePart) return refuse("not a signed token");
    const kid = header["kid"];
    if (header["alg"] !== "RS256" || typeof kid !== "string") return refuse("not signed the way Access signs");
    // The issuer first: the keys asked for are always the configured team's, never one the token names
    if (claims["iss"] !== `https://${config.teamDomain}`) return refuse("issued by another team");
    const key = (await this.#teamKeys(config.teamDomain, kid)).byKid.get(kid);
    if (!key) return refuse("signed with a key the team does not publish");
    if (!crypto.verify("RSA-SHA256", Buffer.from(`${headerPart}.${claimsPart}`, "utf8"), key, Buffer.from(signaturePart, "base64url"))) return refuse("the signature does not match");
    const nowSec = Math.floor(this.#now() / 1000);
    const exp = claims["exp"];
    const nbf = claims["nbf"];
    if (typeof exp !== "number" || exp + CLOCK_SKEW_SEC < nowSec) return refuse("expired");
    if (typeof nbf === "number" && nbf - CLOCK_SKEW_SEC > nowSec) return refuse("not valid yet");
    if (!audiencesOf(claims).includes(config.audience)) return refuse("made for another Access application (the AUD tag differs)");
    const sub = claims["sub"];
    // A service token has no `sub`: it is a machine credential, and machines use the console's own tokens
    if (typeof sub !== "string" || !sub) return refuse("it names no person (a service token)");
    const email = typeof claims["email"] === "string" && claims["email"] ? claims["email"] : sub;
    return { provider: "cloudflare-access", subject: `${config.teamDomain}/${sub}`, label: cleanIdentityLabel(email) };
  }
}

// ------------------------------------------------------------ OpenID Connect (any other service)

interface OidcMetadata {
  fetchedAtMs: number;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  /** The client secret goes in the body where the service says it takes it there, else in the Authorization header. */
  secretInBody: boolean;
}

function notThisIssuers(issuer: string, named: unknown): SignInProviderError {
  const says = typeof named === "string" ? `it names ${cleanIdentityLabel(named).slice(0, 120)}` : "it names no issuer";
  return new SignInProviderError("refused", `The discovery document at ${issuer} is not this issuer's (${says}; the issuer must match exactly, and every endpoint must be HTTPS)`, { problem: "not-issuer" });
}

/** The last part of an endpoint's address, as services commonly name it: for an address that is no issuer and whose issuer could not be found. */
const ENDPOINT_NAMES: Readonly<Record<string, OidcEndpointKind>> = {
  authorization: "authorization",
  authorize: "authorization",
  auth: "authorization",
  token: "token",
  jwks: "jwks",
  "jwks.json": "jwks",
  certs: "jwks",
  keys: "jwks",
  userinfo: "userinfo",
};

function sameAddress(a: string, b: string): boolean {
  const bare = (text: string): string => (text.endsWith("/") ? text.slice(0, -1) : text);
  return bare(a) === bare(b);
}

function httpsUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}

/**
 * Sign-in with any service that speaks OpenID Connect: the endpoints come from the issuer's own
 * discovery document, the browser round trip is the authorization code flow with PKCE and a nonce, and
 * who signed in is read from the ID token after its signature (RS256 or ES256, against the issuer's
 * published keys), issuer, audience, expiry and nonce are checked. Everything is HTTPS; nothing is kept.
 */
export class OidcClient {
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #metadata = new Map<string, OidcMetadata>();
  #keys = new Map<string, TeamKeys>();

  constructor(opts: { fetchImpl?: typeof fetch; now?: () => number } = {}) {
    this.#fetch = opts.fetchImpl ?? fetch;
    this.#now = opts.now ?? Date.now;
  }

  /** The issuer's discovery document: the issuer it names itself, and where it says its endpoints are. */
  async #readDiscovery(issuer: string): Promise<{ named: string; metadata: OidcMetadata; endpoints: Record<OidcEndpointKind, string | null> }> {
    // As the specification has it: one terminating slash is removed before the well-known path is added
    const base = issuer.endsWith("/") ? issuer.slice(0, -1) : issuer;
    const res = await providerFetch(this.#fetch, `${base}/.well-known/openid-configuration`, { method: "GET", headers: { Accept: "application/json" } });
    const none = (why: string): SignInProviderError => new SignInProviderError("unreachable", `${issuer} has no OpenID Connect discovery document (${why}): check the issuer URL`, { problem: "no-discovery" });
    if (!res.ok) throw none(`HTTP ${res.status}`);
    let body: Record<string, unknown>;
    try {
      body = await readJsonObject(res);
    } catch (err) {
      // A page where the document should be (a sign-in page, a 200 "not found"): the address is not an issuer
      if (err instanceof SignInProviderError) throw none("what answers there is not JSON");
      throw err;
    }
    const named = body["issuer"];
    const [authorizationEndpoint, tokenEndpoint, jwksUri] = [httpsUrl(body["authorization_endpoint"]), httpsUrl(body["token_endpoint"]), httpsUrl(body["jwks_uri"])];
    if (typeof named !== "string" || !authorizationEndpoint || !tokenEndpoint || !jwksUri) throw notThisIssuers(issuer, named);
    const methods = body["token_endpoint_auth_methods_supported"];
    const secretInBody = Array.isArray(methods) && methods.includes("client_secret_post") && !methods.includes("client_secret_basic");
    return {
      named,
      metadata: { fetchedAtMs: this.#now(), authorizationEndpoint, tokenEndpoint, jwksUri, secretInBody },
      endpoints: { authorization: authorizationEndpoint, token: tokenEndpoint, jwks: jwksUri, userinfo: httpsUrl(body["userinfo_endpoint"]) },
    };
  }

  /**
   * Whether an address that has no discovery document is one of a service's endpoints, pasted where the issuer
   * belongs (they sit side by side on the service's page). The issuer of most services is the endpoint's address
   * without its last part, and its document then lists the address typed; failing that, the last part's name says.
   */
  async #endpointPasted(typed: string): Promise<SignInProviderError | null> {
    const url = new URL(typed);
    const parts = url.pathname.split("/").filter(Boolean);
    const last = parts.pop();
    if (last === undefined) return null;
    try {
      const { named, endpoints } = await this.#readDiscovery(`${url.origin}${parts.map((part) => `/${part}`).join("")}`);
      const kind = (Object.keys(endpoints) as OidcEndpointKind[]).find((key) => endpoints[key] !== null && sameAddress(endpoints[key], typed));
      if (kind) return new SignInProviderError("refused", `${typed} is the service's ${kind} endpoint, not its issuer: the issuer is ${named}`, { problem: "endpoint", endpoint: kind, issuer: named });
    } catch (err) {
      if (!(err instanceof SignInProviderError)) throw err;
    }
    const guessed = Object.hasOwn(ENDPOINT_NAMES, last.toLowerCase()) ? ENDPOINT_NAMES[last.toLowerCase()] : undefined;
    return guessed ? new SignInProviderError("refused", `${typed} looks like the service's ${guessed} endpoint, not its issuer`, { problem: "endpoint", endpoint: guessed }) : null;
  }

  async #discover(issuer: string): Promise<OidcMetadata> {
    const cached = this.#metadata.get(issuer);
    if (cached && this.#now() - cached.fetchedAtMs < KEYS_TTL_MS) return cached;
    const { named, metadata } = await this.#readDiscovery(issuer);
    // The document must be the issuer's own, character for character: one that names another issuer is not followed
    if (named !== issuer) throw notThisIssuers(issuer, named);
    this.#metadata.set(issuer, metadata);
    return metadata;
  }

  /**
   * Reach the issuer and read its discovery document: what saving a setup checks. Returns the issuer as the
   * service itself writes it, which is what gets saved: typed with a trailing slash too many or too few, it
   * is the same document at the same address, and the service's spelling is the one its tokens carry.
   */
  async resolveIssuer(typed: string): Promise<string> {
    const { named, metadata } = await this.#readDiscovery(typed).catch(async (err: unknown) => {
      // Nothing is guessed in the owner's place: the setup is refused, saying which address it is and what belongs there
      const pasted = err instanceof SignInProviderError && err.problem === "no-discovery" ? await this.#endpointPasted(typed) : null;
      throw pasted ?? err;
    });
    if (named !== typed && named !== `${typed}/` && `${named}/` !== typed) throw notThisIssuers(typed, named);
    this.#metadata.set(named, metadata);
    return named;
  }

  async #signingKeys(jwksUri: string, wantedKid: string): Promise<TeamKeys> {
    const nowMs = this.#now();
    const cached = this.#keys.get(jwksUri);
    if (cached && nowMs - cached.fetchedAtMs < KEYS_TTL_MS && (cached.byKid.has(wantedKid) || nowMs - cached.fetchedAtMs < KEYS_REFRESH_MIN_MS)) return cached;
    const res = await providerFetch(this.#fetch, jwksUri, { method: "GET", headers: { Accept: "application/json" } });
    if (!res.ok) throw new SignInProviderError("unreachable", `The sign-in service published no keys (HTTP ${res.status})`);
    const body = await readJsonObject(res);
    const byKid = new Map<string, crypto.KeyObject>();
    for (const jwk of Array.isArray(body["keys"]) ? (body["keys"] as unknown[]) : []) {
      if (!isRecord(jwk) || (jwk["use"] !== undefined && jwk["use"] !== "sig")) continue;
      const kid = typeof jwk["kid"] === "string" ? jwk["kid"] : "";
      if (jwk["kty"] === "RSA" && typeof jwk["n"] === "string" && typeof jwk["e"] === "string") {
        const key = crypto.createPublicKey({ key: { kty: "RSA", n: jwk["n"], e: jwk["e"] }, format: "jwk" });
        if ((key.asymmetricKeyDetails?.modulusLength ?? 0) >= MIN_RSA_BITS) byKid.set(kid, key);
      } else if (jwk["kty"] === "EC" && jwk["crv"] === "P-256" && typeof jwk["x"] === "string" && typeof jwk["y"] === "string") {
        try {
          byKid.set(kid, crypto.createPublicKey({ key: { kty: "EC", crv: "P-256", x: jwk["x"], y: jwk["y"] }, format: "jwk" }));
        } catch {
          // a point that is not on the curve verifies nothing
        }
      }
    }
    const keys: TeamKeys = { fetchedAtMs: nowMs, byKid };
    this.#keys.set(jwksUri, keys);
    return keys;
  }

  /** Where the browser goes to sign in. Asks for who the person is (`openid email profile`) and nothing else. */
  async authorizeUrl(config: OidcProviderConfig, request: { redirectUri: string; state: string; codeChallenge: string; nonce: string }): Promise<string> {
    const url = new URL((await this.#discover(config.issuer)).authorizationEndpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", config.clientId);
    url.searchParams.set("redirect_uri", request.redirectUri);
    url.searchParams.set("scope", "openid email profile");
    url.searchParams.set("state", request.state);
    url.searchParams.set("nonce", request.nonce);
    url.searchParams.set("code_challenge", request.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    return url.toString();
  }

  /** Trade the authorization code for the ID token and read who it names; throws `SignInProviderError` otherwise. */
  async identity(config: OidcProviderConfig, grant: { code: string; redirectUri: string; codeVerifier: string; nonce: string }): Promise<ExternalIdentity> {
    const refuse = (why: string): never => {
      throw new SignInProviderError("refused", `${config.name} did not sign this in: ${why}`);
    };
    const metadata = await this.#discover(config.issuer);
    const form = new URLSearchParams({ grant_type: "authorization_code", code: grant.code, redirect_uri: grant.redirectUri, code_verifier: grant.codeVerifier, client_id: config.clientId });
    const headers: Record<string, string> = { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" };
    if (metadata.secretInBody) form.set("client_secret", config.clientSecret);
    else headers["Authorization"] = `Basic ${Buffer.from(`${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`).toString("base64")}`;
    const res = await providerFetch(this.#fetch, metadata.tokenEndpoint, { method: "POST", headers, body: form.toString() });
    const token = await readJsonObject(res);
    const idToken = token["id_token"];
    if (!res.ok || typeof idToken !== "string" || idToken.length > MAX_ASSERTION_LENGTH * 2) {
      const error = typeof token["error"] === "string" ? token["error"].slice(0, 64) : `HTTP ${res.status}`;
      throw new SignInProviderError("refused", `${config.name} did not sign this in: ${error}`, { credentials: error === "invalid_client" || error === "unauthorized_client" });
    }
    const [headerPart = "", claimsPart = "", signaturePart = "", ...rest] = idToken.split(".");
    const header = decodeSegment(headerPart);
    const claims = decodeSegment(claimsPart);
    if (rest.length > 0 || !header || !claims || !signaturePart) return refuse("its ID token is not a signed token");
    const alg = header["alg"];
    if (alg !== "RS256" && alg !== "ES256") return refuse("its ID token is signed in a way FengSui does not check (RS256 and ES256 are)");
    if (claims["iss"] !== config.issuer) return refuse("the ID token was issued by someone else");
    const kid = typeof header["kid"] === "string" ? header["kid"] : "";
    const keys = (await this.#signingKeys(metadata.jwksUri, kid)).byKid;
    // No key ID: only where the service publishes a single key
    const key = keys.get(kid) ?? (kid === "" && keys.size === 1 ? [...keys.values()][0] : undefined);
    if (!key || key.asymmetricKeyType !== (alg === "RS256" ? "rsa" : "ec")) return refuse("the ID token is signed with a key the service does not publish");
    const signed = Buffer.from(`${headerPart}.${claimsPart}`, "utf8");
    const signature = Buffer.from(signaturePart, "base64url");
    const valid = alg === "RS256" ? crypto.verify("RSA-SHA256", signed, key, signature) : crypto.verify("sha256", signed, { key, dsaEncoding: "ieee-p1363" }, signature);
    if (!valid) return refuse("the ID token's signature does not match");
    const nowSec = Math.floor(this.#now() / 1000);
    const exp = claims["exp"];
    if (typeof exp !== "number" || exp + CLOCK_SKEW_SEC < nowSec) return refuse("the ID token has expired");
    if (!audiencesOf(claims).includes(config.clientId)) return refuse("the ID token was made for another application");
    if (claims["nonce"] !== grant.nonce) return refuse("the ID token belongs to another sign-in");
    const sub = claims["sub"];
    if (typeof sub !== "string" || !sub) return refuse("the ID token names nobody");
    const named = [claims["email"], claims["preferred_username"], claims["name"]].find((value): value is string => typeof value === "string" && value !== "");
    return { provider: "oidc", subject: `${config.issuer} ${sub}`, label: cleanIdentityLabel(named ?? sub) };
  }
}
