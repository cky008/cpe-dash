import type { ApiErrorEnvelope, SignInMethods } from "../../../src/api-contract.ts";
import type { SettingsTextKey } from "../i18n/settings.ts";
import type { MessageKey } from "../i18n/zh-CN.ts";

/**
 * The sign-in page beyond the password (no DOM): which controls a client is shown, what GitHub's round
 * trip came back with, and when the page lets a client straight in.
 */

export type LoginMode = "login" | "setup" | "reset";

export const PASSWORD_ONLY: SignInMethods = { password: true, github: false, access: false, open: false, oidc: null };

export interface LoginLayout {
  password: boolean;
  submit: boolean;
  github: boolean;
  access: boolean;
  open: boolean;
  /** The name on the OpenID Connect button, or `null` for no button. */
  oidc: string | null;
  /** A reset code alone signs in (password sign-in is off): the new password is optional. */
  codeOnly: boolean;
}

/** Signing in offers what the daemon says this client may use; the setup and the reset are a code and a password. */
export function loginLayout(mode: LoginMode, methods: SignInMethods): LoginLayout {
  if (mode !== "login") return { password: true, submit: true, github: false, access: false, open: false, oidc: null, codeOnly: mode === "reset" && !methods.password };
  return { password: methods.password, submit: methods.password, github: methods.github, access: methods.access, open: methods.open, oidc: methods.oidc, codeOnly: false };
}

const RESULT_KEYS: Readonly<Record<string, MessageKey>> = {
  linked: "login.signin_linked",
  unknown: "login.signin_unknown",
  expired: "login.signin_expired",
  limited: "login.signin_limited",
  credentials: "login.signin_credentials",
};

/** What to say about a round trip's result (`ok` needs no words; the rest, known or not, did not go through). */
export function signInResultKey(result: string | null): MessageKey | null {
  if (result === null || result === "ok") return null;
  return Object.hasOwn(RESULT_KEYS, result) ? (RESULT_KEYS[result] ?? null) : "login.signin_failed";
}

/** `?signin=<result>` taken out of the address: the result, and the query that stays. */
export function takeSignInResult(search: string): { result: string | null; rest: string } {
  const params = new URLSearchParams(search);
  const result = params.get("signin");
  params.delete("signin");
  const rest = params.toString();
  return { result, rest: rest ? `?${rest}` : "" };
}

/**
 * Which way the page enters by itself: open access first, else Cloudflare Access (the visitor already
 * signed in there). Not after signing out in this tab, or signing out would do nothing.
 */
export function autoEntry(methods: SignInMethods, signedOutHere: boolean): "open" | "access" | null {
  if (signedOutHere) return null;
  return methods.open ? "open" : methods.access ? "access" : null;
}

const PROBLEM_KEYS: Readonly<Record<NonNullable<ApiErrorEnvelope["signIn"]>["problem"], SettingsTextKey>> = {
  name: "signin_problem_name",
  issuer: "signin_problem_issuer",
  "client-id": "signin_problem_client_id",
  "client-secret": "signin_problem_client_secret",
  unreachable: "signin_problem_unreachable",
  "no-discovery": "signin_problem_no_discovery",
  "not-issuer": "signin_problem_not_issuer",
  endpoint: "signin_problem_endpoint",
};

/**
 * The sentences that say why a sign-in setup was not saved, in the owner's language: the problem, and for an
 * endpoint pasted as the issuer, the issuer the service's own document names (when the daemon could read it).
 */
export function signInProblemKeys(signIn: NonNullable<ApiErrorEnvelope["signIn"]>): SettingsTextKey[] {
  const key = Object.hasOwn(PROBLEM_KEYS, signIn.problem) ? PROBLEM_KEYS[signIn.problem] : null;
  if (!key) return [];
  return signIn.problem === "endpoint" && signIn.issuer ? [key, "signin_problem_endpoint_issuer"] : [key];
}
