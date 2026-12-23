import type { ApiErrorEnvelope, SignInLinkStartResponse, SignInProviderName, SignInSettingsResponse } from "../../../src/api-contract.ts";
import { CpeControlValidationError } from "../../../src/control-error.ts";
import { NETWORK_PRESETS, readOpenNetworks } from "../../../src/sign-in.ts";

/**
 * The demo's stand-in for `/api/console/sign-in*` (the daemon answers these in its HTTP server, which the
 * demo does not run): FengSui settings → Sign-in with a linked account to look at, where linking, removing and the
 * switches work in the page. No GitHub and no Cloudflare is contacted: "linking" adds a sample account.
 * The daemon's rule that no change may lock the owner out is kept, so the demo shows it too.
 */

const DEMO_CLIENT_ID = "Iv23liDEMOCONSOLE001";
const DEMO_TEAM = { teamDomain: "example-team.cloudflareaccess.com", audience: "0".repeat(64), email: "owner@example.com" };

export class DemoSignIn {
  readonly #state: SignInSettingsResponse;
  readonly #now: () => number;
  #issued = 1;

  constructor(origin: string, now: () => number = Date.now) {
    this.#now = now;
    const callbackUrl = `${origin}/api/auth/oauth/github/callback`;
    this.#state = {
      ok: true,
      password: { set: true, enabled: true },
      github: { clientId: DEMO_CLIENT_ID, callbackUrl, registerUrl: "https://github.com/settings/applications/new" },
      access: { teamDomain: null, audience: null, detected: { ...DEMO_TEAM } },
      oidc: { name: null, issuer: null, clientId: null, callbackUrl: `${origin}/api/auth/oauth/oidc/callback` },
      identities: [{ id: "idn_demo1", provider: "github", label: "@octo-owner", addedAtIso: new Date(now() - 30 * 86_400_000).toISOString(), lastUsedAtIso: new Date(now()).toISOString(), usable: true, current: true }],
      open: { enabled: false, networks: [...NETWORK_PRESETS.tailscale], clientAddress: "100.101.102.103", clientCovered: true },
      // As if the visitor had signed in with the linked account: every switch can be tried
      sessionVia: "github",
      recovery: { command: true, telegram: false },
    };
  }

  #link(provider: SignInProviderName, label: string): void {
    if (this.#state.identities.some((identity) => identity.provider === provider && identity.label === label)) return;
    this.#issued += 1;
    this.#state.identities.push({ id: `idn_demo${this.#issued}`, provider, label, addedAtIso: new Date(this.#now()).toISOString(), lastUsedAtIso: null, usable: true, current: false });
  }

  #setUsable(provider: SignInProviderName, usable: boolean): void {
    for (const identity of this.#state.identities) if (identity.provider === provider) identity.usable = usable;
  }

  /** The answer to a sign-in settings route, or `null` when the path is not one. */
  handle(method: string, pathname: string, body: Readonly<Record<string, unknown>>): { status: number; body: SignInSettingsResponse | SignInLinkStartResponse | ApiErrorEnvelope } | null {
    const base = "/api/console/sign-in";
    if (pathname !== base && !pathname.startsWith(`${base}/`)) return null;
    const s = this.#state;
    if (method === "GET") return pathname === base ? { status: 200, body: s } : null;
    const before = JSON.stringify(s);
    switch (pathname.slice(base.length)) {
      case "/github":
        s.github.clientId = body["remove"] === true ? null : String(body["clientId"] ?? DEMO_CLIENT_ID);
        this.#setUsable("github", s.github.clientId !== null);
        break;
      case "/github/create":
      case "/github/link":
        s.github.clientId ??= DEMO_CLIENT_ID;
        this.#setUsable("github", true);
        this.#link("github", "@demo-visitor");
        // An empty address: there is no GitHub to go to, the account is simply there
        return { status: 200, body: { ok: true, url: "" } };
      case "/oidc":
        Object.assign(s.oidc, body["remove"] === true ? { name: null, issuer: null, clientId: null } : { name: String(body["name"] || "OpenID Connect"), issuer: String(body["issuer"] || "https://id.example.com"), clientId: String(body["clientId"] || "fengsui-console") });
        this.#setUsable("oidc", s.oidc.name !== null);
        break;
      case "/oidc/link":
        if (s.oidc.name === null) return null;
        this.#link("oidc", "visitor@example.com");
        return { status: 200, body: { ok: true, url: "" } };
      case "/access":
        Object.assign(s.access, body["remove"] === true ? { teamDomain: null, audience: null } : { teamDomain: DEMO_TEAM.teamDomain, audience: DEMO_TEAM.audience });
        this.#setUsable("cloudflare-access", s.access.teamDomain !== null);
        if (body["link"] === true) this.#link("cloudflare-access", DEMO_TEAM.email);
        break;
      case "/access/link":
        this.#link("cloudflare-access", DEMO_TEAM.email);
        break;
      case "/identities/remove":
        s.identities = s.identities.filter((identity) => identity.id !== body["id"]);
        break;
      case "/password":
        s.password.enabled = body["enabled"] === true;
        break;
      case "/open":
        try {
          if (body["networks"] !== undefined) s.open.networks = readOpenNetworks(body["networks"]);
        } catch (err) {
          if (!(err instanceof CpeControlValidationError)) throw err;
          return { status: 400, body: { ok: false, errorCode: "VALIDATION_ERROR", message: err.message } };
        }
        s.open.enabled = body["enabled"] === true;
        s.open.clientCovered = s.open.networks.includes(NETWORK_PRESETS.tailscale[0]);
        break;
      default:
        return null;
    }
    // The daemon's rule: the password, or a linked account that can sign in, must remain
    if (!s.password.enabled && !s.identities.some((identity) => identity.usable)) {
      Object.assign(s, JSON.parse(before) as SignInSettingsResponse);
      return { status: 409, body: { ok: false, errorCode: "WOULD_LOCK_OUT", message: "Password sign-in is off and no linked account could sign in: turn password sign-in back on first" } };
    }
    return { status: 200, body: s };
  }
}
