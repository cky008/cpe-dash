import crypto from "node:crypto";
import net from "node:net";
import { CpeControlValidationError } from "./control-error.ts";

/**
 * How the owner signs in to the console, besides the password: identities of outside providers
 * (a GitHub account, a Cloudflare Access identity) linked to the console, and open access for
 * chosen networks (a tailnet). The console has one owner and no accounts: every linked identity
 * is the owner, whichever provider it comes from, and the owner removes the ones no longer wanted.
 *
 * This file is the rules and the stored shape (no I/O): what a valid setting is, which identities
 * can be used right now, and which change would leave no way in.
 */

export const SIGN_IN_PROVIDERS = ["github", "cloudflare-access", "oidc"] as const;
export type SignInProvider = (typeof SIGN_IN_PROVIDERS)[number];
/** What a console session was signed in with (`code`: a one-time setup or reset code; `open`: open access). */
export type SignInVia = "password" | "code" | "open" | SignInProvider;

export interface GithubProviderConfig {
  clientId: string;
  /** The OAuth app's client secret: stored encrypted with the other settings, never sent back. */
  clientSecret: string;
}

export interface AccessProviderConfig {
  /** `<team>.cloudflareaccess.com`. */
  teamDomain: string;
  /** The Access application's AUD tag. */
  audience: string;
}

/** Any other sign-in service that speaks OpenID Connect (Google, Microsoft, Authentik, Keycloak, GitLab and so on). */
export interface OidcProviderConfig {
  /** What the owner calls it: the sign-in page's button says "Sign in with <name>". */
  name: string;
  /** The issuer, as the service's own `/.well-known/openid-configuration` states it (HTTPS only). */
  issuer: string;
  clientId: string;
  clientSecret: string;
}

/**
 * Why a sign-in setup was not saved. `name`, `issuer`, `client-id`, `client-secret`: that field is not one.
 * `unreachable`: no answer from the service (network, DNS, TLS, a timeout). `no-discovery`: the address
 * answers but has no OpenID Connect discovery document. `not-issuer`: the document there names another
 * issuer. `endpoint`: the address is one of the service's endpoints, pasted where its issuer belongs.
 */
export type SignInProblem = "name" | "issuer" | "client-id" | "client-secret" | "unreachable" | "no-discovery" | "not-issuer" | "endpoint";
export type OidcEndpointKind = "authorization" | "token" | "jwks" | "userinfo";

export interface SignInIdentity {
  id: string;
  provider: SignInProvider;
  /** The provider's own stable ID: GitHub's numeric user ID; `<team domain>/<sub>` for Cloudflare Access; `<issuer> <sub>` for OpenID Connect. */
  subject: string;
  /** What the owner recognizes it by (`@login`, an email address); a rename at the provider updates it at the next sign-in. */
  label: string;
  addedAtIso: string;
  lastUsedAtIso: string | null;
}

export interface OpenAccess {
  enabled: boolean;
  /** CIDR blocks whose clients need no sign-in. */
  networks: string[];
}

export interface SignInState {
  /** `false`: the password signs nobody in (a reset code turns it back on). */
  passwordEnabled: boolean;
  github: GithubProviderConfig | null;
  access: AccessProviderConfig | null;
  oidc: OidcProviderConfig | null;
  identities: SignInIdentity[];
  open: OpenAccess;
}

export const MAX_IDENTITIES = 32;
const MAX_NETWORKS = 16;
const MAX_LABEL_LENGTH = 128;

/** Networks the console offers by name. Tailscale: its CGNAT range and its ULA prefix. */
export const NETWORK_PRESETS = {
  tailscale: ["100.64.0.0/10", "fd7a:115c:a1e0::/48"],
  lan: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7", "fe80::/10"],
} as const;

export function defaultSignInState(): SignInState {
  return { passwordEnabled: true, github: null, access: null, oidc: null, identities: [], open: { enabled: false, networks: [...NETWORK_PRESETS.tailscale] } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isProvider(value: unknown): value is SignInProvider {
  return (SIGN_IN_PROVIDERS as ReadonlyArray<unknown>).includes(value);
}

const CLIENT_ID = /^[A-Za-z0-9._-]{8,64}$/;
const CLIENT_SECRET = /^[A-Za-z0-9_-]{16,128}$/;
const TEAM_DOMAIN = /^[a-z0-9][a-z0-9-]{0,62}\.cloudflareaccess\.com$/;
const AUDIENCE = /^[0-9a-f]{32,128}$/;

/** `team`, `team.cloudflareaccess.com` or its URL, as the one spelling stored. */
export function normalizeTeamDomain(raw: string): string | null {
  const host = raw.trim().toLowerCase().replace(/^https:\/\//, "").replace(/\/.*$/, "");
  const full = host.includes(".") ? host : `${host}.cloudflareaccess.com`;
  return TEAM_DOMAIN.test(full) ? full : null;
}

const OIDC_TEXT = /^[\x21-\x7e]{1,512}$/;
const WELL_KNOWN = "/.well-known/openid-configuration";
/** Characters a copy from a web page or a chat brings along unseen: zero-width spaces and joiners, the word joiner, a byte-order mark. */
const INVISIBLE: ReadonlySet<string> = new Set(["\u200b", "\u200c", "\u200d", "\u2060", "\ufeff"]);

/** A setup field that is not one, with which (`problem`), so the console can say so in the owner's language. */
export class SignInSetupError extends CpeControlValidationError {
  readonly problem: SignInProblem;

  constructor(problem: SignInProblem, message: string) {
    super(message);
    this.name = "SignInSetupError";
    this.problem = problem;
  }
}

/** A value as pasted, without what nobody meant to paste: invisible characters anywhere, blanks at either end. */
export function tidyPasted(raw: string): string {
  return [...raw].filter((ch) => !INVISIBLE.has(ch)).join("").trim();
}

/**
 * An issuer as stored: `https://host[/path]`, nothing else (no credentials, query or fragment). A trailing
 * slash is kept as written: it is part of the issuer for some services (Authentik, Auth0) and not for others
 * (Google), and the discovery document and every ID token are compared with it character for character.
 *
 * What people paste is met halfway: invisible characters and blanks go, a missing `https://` is added, and
 * the address of the discovery document itself (`…/.well-known/openid-configuration`) is read as its issuer.
 * Nothing else is guessed: `http://` stays refused, and the document's own check stays as strict as it was.
 */
export function normalizeIssuer(raw: string): string | null {
  let text = tidyPasted(raw);
  if (!text.includes("://")) text = `https://${text}`;
  if (text.endsWith(WELL_KNOWN)) text = text.slice(0, -WELL_KNOWN.length);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || text.length > 255) return null;
  // The URL parser gives a bare host the path "/": only a slash that was written counts
  return url.pathname === "/" && !text.endsWith("/") ? url.origin : `${url.origin}${url.pathname}`;
}

function oidcName(raw: unknown): string | null {
  const name = typeof raw === "string" ? cleanIdentityLabel(raw).slice(0, 32) : "";
  return name && name !== "?" ? name : null;
}

/** `{ name, issuer, clientId, clientSecret }`; an empty secret keeps the one saved for the same issuer and client ID. */
export function readOidcConfig(body: Readonly<Record<string, unknown>>, current: OidcProviderConfig | null): OidcProviderConfig {
  const name = oidcName(body["name"]);
  if (!name) throw new SignInSetupError("name", '"name" must be what you call this sign-in service (1 to 32 characters)');
  const issuer = typeof body["issuer"] === "string" ? normalizeIssuer(body["issuer"]) : null;
  if (!issuer) throw new SignInSetupError("issuer", '"issuer" must be the service\'s issuer URL (https://…, as its OpenID Connect settings show it)');
  const clientId = typeof body["clientId"] === "string" ? tidyPasted(body["clientId"]) : "";
  if (!OIDC_TEXT.test(clientId)) throw new SignInSetupError("client-id", '"clientId" must be the client ID the service gave this console');
  const given = typeof body["clientSecret"] === "string" ? tidyPasted(body["clientSecret"]) : "";
  const clientSecret = given || (current?.issuer === issuer && current.clientId === clientId ? current.clientSecret : "");
  if (!OIDC_TEXT.test(clientSecret)) throw new SignInSetupError("client-secret", '"clientSecret" must be the client secret the service gave this console');
  return { name, issuer, clientId, clientSecret };
}

/** `{ clientId, clientSecret }`; an empty secret keeps the one already saved for the same client ID. */
export function readGithubConfig(body: Readonly<Record<string, unknown>>, current: GithubProviderConfig | null): GithubProviderConfig {
  const clientId = typeof body["clientId"] === "string" ? tidyPasted(body["clientId"]) : "";
  if (!CLIENT_ID.test(clientId)) throw new SignInSetupError("client-id", '"clientId" must be the Client ID of your GitHub OAuth app');
  const given = typeof body["clientSecret"] === "string" ? tidyPasted(body["clientSecret"]) : "";
  const clientSecret = given || (current?.clientId === clientId ? current.clientSecret : "");
  if (!CLIENT_SECRET.test(clientSecret)) throw new SignInSetupError("client-secret", '"clientSecret" must be a client secret generated on the OAuth app\'s page');
  return { clientId, clientSecret };
}

export function readAccessConfig(body: Readonly<Record<string, unknown>>): AccessProviderConfig {
  const teamDomain = typeof body["teamDomain"] === "string" ? normalizeTeamDomain(body["teamDomain"]) : null;
  if (!teamDomain) throw new CpeControlValidationError('"teamDomain" must be your Zero Trust team domain (<team>.cloudflareaccess.com)');
  const audience = typeof body["audience"] === "string" ? body["audience"].trim().toLowerCase() : "";
  if (!AUDIENCE.test(audience)) throw new CpeControlValidationError('"audience" must be the Application Audience (AUD) tag of the Access application');
  return { teamDomain, audience };
}

/** A CIDR block in its canonical spelling, or `null`. Blocks wide enough to be "everyone" are refused. */
export function normalizeNetwork(raw: string): string | null {
  const [address = "", prefixText = "", ...rest] = raw.trim().toLowerCase().split("/");
  const family = net.isIP(address);
  if (rest.length > 0 || family === 0) return null;
  const max = family === 4 ? 32 : 128;
  const prefix = prefixText === "" ? max : /^\d{1,3}$/.test(prefixText) ? Number(prefixText) : -1;
  if (prefix < (family === 4 ? 8 : 16) || prefix > max) return null;
  return `${address}/${prefix}`;
}

/** The networks of open access: named presets or CIDR blocks, each once. */
export function readOpenNetworks(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_NETWORKS) {
    throw new CpeControlValidationError(`"networks" must list 1 to ${MAX_NETWORKS} networks ("tailscale", "lan" or CIDR blocks such as 100.64.0.0/10)`);
  }
  const out: string[] = [];
  for (const entry of raw as unknown[]) {
    const blocks = entry === "tailscale" || entry === "lan" ? NETWORK_PRESETS[entry] : typeof entry === "string" ? [normalizeNetwork(entry)] : [null];
    for (const block of blocks) {
      if (block === null) throw new CpeControlValidationError(`"${String(entry).slice(0, 64)}" is not a network: use "tailscale", "lan" or a CIDR block no wider than /8 (IPv4) or /16 (IPv6)`);
      if (!out.includes(block)) out.push(block);
    }
  }
  return out;
}

/** Whether a client address lies in one of the networks (an IPv4-mapped IPv6 address as the IPv4 it carries). */
export function addressInNetworks(address: string, networks: ReadonlyArray<string>): boolean {
  const plain = address.trim().toLowerCase().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");
  const family = net.isIP(plain);
  if (family === 0) return false;
  const list = new net.BlockList();
  for (const network of networks) {
    const normal = normalizeNetwork(network);
    if (!normal) continue;
    const [base = "", prefix = ""] = normal.split("/");
    list.addSubnet(base, Number(prefix), net.isIP(base) === 4 ? "ipv4" : "ipv6");
  }
  return list.check(plain, family === 4 ? "ipv4" : "ipv6");
}

/** What a stored file may hold: anything malformed (a file edited by hand) is dropped, never trusted. */
export function sanitizeSignInState(raw: unknown): SignInState {
  const state = defaultSignInState();
  if (!isRecord(raw)) return state;
  state.passwordEnabled = raw["passwordEnabled"] !== false;
  const github = raw["github"];
  if (isRecord(github) && typeof github["clientId"] === "string" && typeof github["clientSecret"] === "string" && CLIENT_ID.test(github["clientId"]) && CLIENT_SECRET.test(github["clientSecret"])) {
    state.github = { clientId: github["clientId"], clientSecret: github["clientSecret"] };
  }
  const access = raw["access"];
  if (isRecord(access) && typeof access["teamDomain"] === "string" && typeof access["audience"] === "string" && TEAM_DOMAIN.test(access["teamDomain"]) && AUDIENCE.test(access["audience"])) {
    state.access = { teamDomain: access["teamDomain"], audience: access["audience"] };
  }
  const oidc = raw["oidc"];
  if (isRecord(oidc)) {
    const [name, issuer] = [oidcName(oidc["name"]), typeof oidc["issuer"] === "string" ? normalizeIssuer(oidc["issuer"]) : null];
    const { clientId, clientSecret } = oidc;
    if (name && issuer && issuer === oidc["issuer"] && typeof clientId === "string" && typeof clientSecret === "string" && OIDC_TEXT.test(clientId) && OIDC_TEXT.test(clientSecret)) {
      state.oidc = { name, issuer, clientId, clientSecret };
    }
  }
  const identities = Array.isArray(raw["identities"]) ? (raw["identities"] as unknown[]) : [];
  for (const entry of identities) {
    if (!isRecord(entry) || !isProvider(entry["provider"])) continue;
    const { id, subject, label, addedAtIso, lastUsedAtIso } = entry;
    if (typeof id !== "string" || typeof subject !== "string" || !subject || typeof label !== "string" || typeof addedAtIso !== "string") continue;
    if (state.identities.some((known) => known.id === id || (known.provider === entry["provider"] && known.subject === subject))) continue;
    state.identities.push({ id, provider: entry["provider"], subject, label: label.slice(0, MAX_LABEL_LENGTH), addedAtIso, lastUsedAtIso: typeof lastUsedAtIso === "string" ? lastUsedAtIso : null });
    if (state.identities.length >= MAX_IDENTITIES) break;
  }
  const open = raw["open"];
  if (isRecord(open)) {
    const networks = Array.isArray(open["networks"]) ? (open["networks"] as unknown[]).map((n) => (typeof n === "string" ? normalizeNetwork(n) : null)).filter((n): n is string => n !== null) : [];
    state.open = { enabled: open["enabled"] === true && networks.length > 0, networks: networks.length > 0 ? networks.slice(0, MAX_NETWORKS) : state.open.networks };
  }
  return state;
}

export function copySignInState(state: SignInState): SignInState {
  return {
    passwordEnabled: state.passwordEnabled,
    github: state.github ? { ...state.github } : null,
    access: state.access ? { ...state.access } : null,
    oidc: state.oidc ? { ...state.oidc } : null,
    identities: state.identities.map((identity) => ({ ...identity })),
    open: { enabled: state.open.enabled, networks: [...state.open.networks] },
  };
}

/** Whether the provider of an identity is set up, so the identity can sign in right now. */
export function providerConfigured(state: SignInState, provider: SignInProvider): boolean {
  return provider === "github" ? state.github !== null : provider === "oidc" ? state.oidc !== null : state.access !== null;
}

/**
 * The linked identities that can sign in right now. A Cloudflare Access identity belongs to the team it was
 * linked under, an OpenID Connect one to its issuer: another team or issuer set up later does not inherit them.
 */
export function usableIdentities(state: SignInState): SignInIdentity[] {
  return state.identities.filter((identity) => {
    if (identity.provider === "github") return state.github !== null;
    if (identity.provider === "oidc") return state.oidc !== null && identity.subject.startsWith(`${state.oidc.issuer} `);
    return state.access !== null && identity.subject.startsWith(`${state.access.teamDomain}/`);
  });
}

/**
 * Why a state would leave the owner without a sign-in of their own, or `null` when one remains: the
 * password (set and on) or a linked identity whose provider is set up. Open access does not count:
 * it covers only some networks, and the owner may be outside them when it matters.
 */
export function lockoutReason(state: SignInState, passwordSet: boolean): string | null {
  if (state.passwordEnabled && passwordSet) return null;
  if (usableIdentities(state).length > 0) return null;
  return state.passwordEnabled
    ? "No console password is set and no linked account could sign in: keep a linked account, or set a password first"
    : "Password sign-in is off and no linked account could sign in: turn password sign-in back on first";
}

export function newIdentityId(): string {
  return `idn_${crypto.randomBytes(9).toString("base64url")}`;
}

export function cleanIdentityLabel(raw: string): string {
  // A label comes from the provider: printable text only, bounded
  return raw.replace(/[^\x20-\x7e -￿]/g, "").trim().slice(0, MAX_LABEL_LENGTH) || "?";
}
