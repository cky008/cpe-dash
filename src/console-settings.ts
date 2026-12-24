import crypto from "node:crypto";
import { type AgentTestRecord, copyAgentTestRecord, isAgentTestRecord } from "./agent-test.ts";
import { type BehaviourKey, type BehaviourOverrides, type StoredBehaviour, sanitizeBehaviourOverrides } from "./behaviour-settings.ts";
import { type McpSwitchConfig, type McpSwitches, type McpSwitchesSeen, OLD_SWITCH_KEYS, keptFromMcp, ownersOldSwitches, readSwitchesSeen, sameSwitches, switchesFromConfig, switchesInForce } from "./mcp-switches.ts";
import { MAX_TOKENS, TOKEN_PERMISSIONS, type TokenNotice, type TokenPermission, type TokenRequest, type TokenScope, permissionsForScope, scopeForPermissions } from "./console-policy.ts";
import { type ExpiryAlert, type ExpiryStage, type ExpiryTold, IMPORTED_TOKEN_LIFETIME_DAYS, expiryStage, isNewStage } from "./token-expiry.ts";
import type { WidenedAlert } from "./token-alerts.ts";
import { WRITE_FEATURES, type WriteFeature } from "./features.ts";
import { AtomicFileWriter, type StorageCipher, assertKnownDataFormat } from "./encrypted-file.ts";
import { type RouterFamily, routerFamilyOf } from "./router-family.ts";
import { normalizeFingerprint } from "./router-trust.ts";
import { type SmsForwarding, defaultForwarding, storedForwarding } from "./sms/forwarding.ts";
import {
  type AccessProviderConfig,
  type GithubProviderConfig,
  MAX_IDENTITIES,
  type OidcProviderConfig,
  type SignInIdentity,
  type SignInProvider,
  type SignInState,
  cleanIdentityLabel,
  copySignInState,
  defaultSignInState,
  newIdentityId,
  sanitizeSignInState,
} from "./sign-in.ts";
import type { AppConfig } from "./types.ts";

/**
 * Settings the web console owns, kept encrypted in `settings.json` next to the other stores: the
 * router connection, the console login (an scrypt hash), Bearer tokens (SHA-256 of 256-bit random
 * values) and a few switches. `.env` keeps the bootstrap (DATA_ENCRYPTION_KEY, ports, paths); on the
 * first start of a version with this store, its CPE_* / API_TOKEN* values are imported once, after
 * which the console is authoritative and those `.env` values are ignored.
 */

const FORMAT = 1;
const TOKEN_PREFIX = "fsk_";
/** The first start's setup code: it is in the container log, which other admins of a NAS can read. */
export const SETUP_CODE_TTL_MS = 60 * 60_000;
/** The hint a token imported from `.env` shows in place of its last characters. */
export const IMPORTED_TOKEN_HINT = "••••";
export const RESET_CODE_TTL_MS = 15 * 60_000;
export const PAIRING_CODE_TTL_MS = 10 * 60_000;
/** A token's last use reaches the disk at most this often (it is exact in memory). */
const LAST_USED_PERSIST_MS = 5 * 60_000;
/** Unambiguous code alphabet (no 0/O, 1/I/L). */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export interface CpeConnection {
  url: string;
  username: string;
  password: string;
  family?: RouterFamily;
  /**
   * The SHA-256 fingerprint of the certificate its owner trusted for this router (64 hexadecimal
   * digits): an HTTPS router whose certificate nothing else vouches for. Absent: the usual verification.
   */
  certFingerprint?: string;
}

export interface TokenRecord {
  id: string;
  name: string;
  /** Kept for older versions and scope-only clients: `full` only with every permission. */
  scope: TokenScope;
  /** What it may do besides reading (REST and MCP alike). */
  permissions: TokenPermission[];
  /**
   * Whether device identifiers are masked in what it gets (REST, SSE and MCP alike). A file from before
   * this was per token has none: loading it gives each token what the one switch for all of them said.
   */
  redact?: boolean;
  /** SHA-256 (hex) of the token: tokens are 256-bit random, so a fast hash is enough. */
  hash: string;
  /** Its last four characters, to tell tokens apart in the list. */
  hint: string;
  createdAtIso: string;
  expiresAtIso: string | null;
  lastUsedAtIso: string | null;
  /** Imported from `.env` (API_TOKEN / API_TOKEN_READONLY) on the first start. */
  imported?: true;
  /**
   * When it was sent to a Telegram group with `/auth`: every member saw it, so it no longer links a
   * chat (it keeps working as a token, and the console points at it to be revoked).
   */
  telegramExposedAtIso?: string;
  /**
   * Those of its permissions that work through MCP only since the switches over MCP are gone
   * (src/mcp-switches.ts): the console says so on the token until its owner has read it or unticked them.
   */
  mcpWidened?: TokenPermission[];
  /** Those it could use through MCP before that, kept with `mcpWidened`: what is ticked later belongs to neither. */
  mcpBefore?: TokenPermission[];
  /**
   * The permissions already looked at for `mcpWidened`. An older version leaves it as it is, so one ticked
   * there shows as new; what a running test lent the token is not in it, or ticking that there would not.
   */
  mcpSettled?: TokenPermission[];
  /** Those of `mcpWidened` its owner was alerted about. */
  mcpAlerted?: TokenPermission[];
  /** Only on the API_TOKEN a new install imported: what its owner was told about when it expires. */
  expiryTold?: ExpiryTold;
}

/** A token as the console lists it: its masking is always stated. */
export type PublicTokenRecord = Omit<TokenRecord, "hash" | "redact" | "mcpSettled" | "mcpAlerted" | "expiryTold"> & {
  redact: boolean;
  /** What there is to tell about when it expires, until its owner has read it. */
  expiryNotice?: ExpiryStage;
};

/** What the console may see of a token. Without a setting of its own its identifiers are masked. */
function publicToken({ hash: _hash, mcpSettled: _settled, mcpAlerted: _alerted, mcpWidened, mcpBefore, expiryTold, ...rest }: TokenRecord, nowMs: number): PublicTokenRecord {
  const stage = expiryTold ? expiryStage(rest.expiresAtIso, nowMs) : null;
  return {
    ...rest,
    permissions: [...rest.permissions],
    redact: rest.redact !== false,
    ...(mcpWidened?.length ? { mcpWidened: [...mcpWidened], mcpBefore: rest.permissions.filter((permission) => mcpBefore?.includes(permission)) } : {}),
    ...(stage && isNewStage(stage, expiryTold?.read ?? null) ? { expiryNotice: stage } : {}),
  };
}

/**
 * What the API_TOKEN imported from `.env` on a first start may do, through REST and MCP alike:
 * everything (the owner's decision, 2026-12-24, together with `IMPORTED_TOKEN_LIFETIME_DAYS`). MCP
 * writes used to be off on a new install whatever this token had.
 */
export function importedTokenPermissions(): TokenPermission[] {
  return permissionsForScope("full");
}

/**
 * One write its owner turned off on one router model. On a model nobody verified, the writes FengSui
 * implements are on by default, so this list is what is off. Entries are kept per model: one made
 * for another model says nothing about the router in use, and counts again when that model is back.
 */
export interface DisabledWrite {
  model: string;
  feature: WriteFeature;
  disabledAtIso: string;
  /**
   * Who turned it off: an AI agent may turn back on only a write an agent turned off. Left out (the
   * owner in the console, and every entry kept before this was recorded): only the owner turns it on.
   */
  by?: "agent";
}

/** Who switches an experimental write: the owner in the console, or an AI agent testing the router. */
export type WriteSwitcher = "owner" | "agent";

/** How many switched-off writes are kept (the oldest go first): a dozen routers with every write off. */
export const MAX_DISABLED_WRITES = 120;

const WRITES: ReadonlySet<unknown> = new Set<unknown>(WRITE_FEATURES);

/** A stored entry this version can read; anything else is dropped, never half-honoured. */
function isDisabledWrite(value: unknown): value is DisabledWrite {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry["model"] === "string" &&
    entry["model"].length > 0 &&
    entry["model"].length <= 256 &&
    WRITES.has(entry["feature"]) &&
    typeof entry["disabledAtIso"] === "string" &&
    entry["disabledAtIso"].length <= 64 &&
    (entry["by"] === undefined || entry["by"] === "agent")
  );
}

export interface BearerIdentity {
  tokenId: string;
  name: string;
  scope: TokenScope;
  permissions: TokenPermission[];
  /** Mask device identifiers in what this token gets. */
  redact: boolean;
  /** When the token stops working (`null`: never), so a stream it opened ends then too. */
  expiresAtMs: number | null;
}

/** Where the saved router password is also a secret of the console (see `routerPasswordReuse`). */
export interface RouterPasswordReuse {
  /** A live token whose value is the router password (an `.env` import makes one). */
  tokenName: string | null;
  /** The console password is the router password. */
  login: boolean;
}

interface PersistedConsoleSettings {
  format: 1;
  cpe: CpeConnection | null;
  /** `scrypt$N$r$p$salt$key` (base64url). */
  loginHash: string | null;
  loginChangedAtIso: string | null;
  /** The login is still the API_TOKEN imported from `.env`: the console suggests changing it. */
  loginFromEnv: boolean;
  tokens: TokenRecord[];
  /** Linked private Telegram chats may ask for a password reset code with /reset (off until the owner turns it on). */
  telegramReset: boolean;
  /** The owner set `telegramReset` in the console. Earlier versions turned it on unasked, so a value saved without this is not kept. */
  telegramResetChosen?: true;
  /** `null` follows METRICS_ENABLED from `.env`. */
  metricsEnabled: boolean | null;
  /** Agent tests, self-healing, alerts and SMS behaviour set in the console; a missing key follows `.env`. */
  behaviour: StoredBehaviour;
  /** The old switches over MCP the tokens were last compared under; missing until this version first loads the file. */
  mcpSwitches?: McpSwitchesSeen;
  /** Automatic forwarding is off until the owner has added a number and explicitly switched it on. */
  smsForwarding: SmsForwarding;
  /** Imported from `.env` and not yet confirmed in the console's guided check. */
  reviewPending: boolean;
  /** Experimental writes the owner turned off, each for the model it was turned off on. */
  disabledWrites: DisabledWrite[];
  /** The AI agent test the owner started at one click, while it is on (what it turned on and the reminders). */
  agentTest: AgentTestRecord | null;
  /** Sign-in besides the password: linked identities of outside providers, and open access (src/sign-in.ts). */
  signIn: SignInState;
}

/** `pair` links a private Telegram chat; `pair-group` also links a group (the owner chose so in the console). */
export type OneTimeCodeKind = "setup" | "reset" | "pair" | "pair-group";

/** What `/auth <secret>` does: link the chat, refuse it (a private-chat secret sent to a group), or fail. */
/** `group-only`: a group pairing code sent in a private chat, refused and left for the group it was made for. */
export type TelegramLinkOutcome = "linked" | "private-only" | "group-only" | "invalid";

/** `/auth`'s outcome and the token that linked the chat (`null` for a pairing code): revoking that token unlinks it. */
export interface TelegramLinkDecision {
  outcome: TelegramLinkOutcome;
  tokenId: string | null;
}

export interface ScryptCost {
  N: number;
  r: number;
  p: number;
}

/** Default cost: 32 MiB and ~50–100 ms per check, off the event loop (libuv thread pool). */
export const DEFAULT_SCRYPT_COST: ScryptCost = { N: 2 ** 15, r: 8, p: 1 };

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function scryptParams(cost: ScryptCost): crypto.ScryptOptions {
  return { N: cost.N, r: cost.r, p: cost.p, maxmem: 128 * cost.N * cost.r * 2 };
}

function encodeHash(cost: ScryptCost, salt: Buffer, key: Buffer): string {
  return `scrypt$${cost.N}$${cost.r}$${cost.p}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export function hashLoginSync(secret: string, cost: ScryptCost = DEFAULT_SCRYPT_COST): string {
  const salt = crypto.randomBytes(16);
  return encodeHash(cost, salt, crypto.scryptSync(secret, salt, 32, scryptParams(cost)));
}

export async function hashLogin(secret: string, cost: ScryptCost = DEFAULT_SCRYPT_COST): Promise<string> {
  const salt = crypto.randomBytes(16);
  return encodeHash(cost, salt, await scryptAsync(secret, salt, cost));
}

function scryptAsync(secret: string, salt: Buffer, cost: ScryptCost): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(secret, salt, 32, scryptParams(cost), (err, key) => (err ? reject(err) : resolve(key)));
  });
}

/** Check a secret against an encoded hash in constant time; a malformed hash never matches. */
export async function verifyLogin(secret: string, encoded: string): Promise<boolean> {
  const parts = encoded.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [N, r, p] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  if (![N, r, p].every((n) => Number.isSafeInteger(n) && n > 0) || N > 2 ** 20) return false;
  const salt = Buffer.from(parts[4] ?? "", "base64url");
  const expected = Buffer.from(parts[5] ?? "", "base64url");
  if (salt.length < 16 || expected.length !== 32) return false;
  const actual = await scryptAsync(secret, salt, { N, r, p });
  return crypto.timingSafeEqual(actual, expected);
}

function randomCode(): string {
  // randomInt draws without the modulo bias of byte % 31
  const chars = Array.from({ length: 8 }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join("");
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

/** Codes are typed by people: case, spaces and dashes do not matter. */
function normalizeCode(raw: string): string {
  return raw.toUpperCase().replace(/[\s-]+/g, "");
}

/**
 * A stored token with its permissions: one from before permissions keeps what its scope allowed (read:
 * read SMS too; full: everything); unknown entries are dropped, and the scope follows the permissions.
 */
function withPermissions(token: TokenRecord): TokenRecord {
  const known: ReadonlyArray<unknown> = TOKEN_PERMISSIONS;
  const permissions = Array.isArray(token.permissions)
    ? TOKEN_PERMISSIONS.filter((permission) => (token.permissions as unknown[]).includes(permission) && known.includes(permission))
    : permissionsForScope(token.scope === "full" ? "full" : "read");
  // An imported token may be the router password (API_TOKEN falls back to CPE_PASSWORD): its last
  // characters are shown nowhere, also for a record an earlier version saved with them
  return { ...token, permissions, scope: scopeForPermissions(permissions), ...(token.imported ? { hint: IMPORTED_TOKEN_HINT } : {}) };
}

/** What the running test gave a token: its owner did not choose it, and it is taken back at the end. */
function lentBy(test: AgentTestRecord | null, id: string): ReadonlyArray<TokenPermission> {
  return test?.tokens.find((entry) => entry.id === id)?.added ?? [];
}

/** Every permission of `token` but the `lent` ones is looked at; `widened` are the ones to tell its owner about, `before` what it could use already. */
function settle(token: TokenRecord, lent: ReadonlyArray<TokenPermission>, widened: TokenPermission[], before = token.mcpBefore): void {
  token.mcpSettled = token.permissions.filter((permission) => !lent.includes(permission));
  delete token.mcpWidened;
  delete token.mcpBefore;
  if (widened.length > 0) Object.assign(token, { mcpWidened: widened, mcpBefore: before ?? [] });
  else delete token.mcpAlerted;
}

function defaultState(): PersistedConsoleSettings {
  return {
    format: FORMAT,
    cpe: null,
    loginHash: null,
    loginChangedAtIso: null,
    loginFromEnv: false,
    tokens: [],
    telegramReset: false,
    metricsEnabled: null,
    behaviour: {},
    smsForwarding: defaultForwarding(),
    reviewPending: false,
    disabledWrites: [],
    agentTest: null,
    signIn: defaultSignInState(),
  };
}

export interface ConsoleSettingsOptions {
  filePath: string;
  cipher: StorageCipher;
  now?: () => number;
  /** Lower only in tests. */
  scryptCost?: ScryptCost;
}

export class ConsoleSettings {
  readonly filePath: string;
  #cipher: StorageCipher;
  readonly #writer: AtomicFileWriter;
  readonly #now: () => number;
  readonly #cost: ScryptCost;
  #state: PersistedConsoleSettings = defaultState();
  #byHash = new Map<string, TokenRecord>();
  #codes = new Map<string, { kind: OneTimeCodeKind; expiresAtMs: number }>();
  #persistedUse = new Map<string, number>();

  constructor(opts: ConsoleSettingsOptions) {
    this.filePath = opts.filePath;
    this.#cipher = opts.cipher;
    this.#writer = new AtomicFileWriter(opts.filePath);
    this.#now = opts.now ?? Date.now;
    this.#cost = opts.scryptCost ?? DEFAULT_SCRYPT_COST;
  }

  /**
   * Load the store; `false` when there is none yet (a first start). A token without a masking setting of
   * its own gets the one that was in force for every token: the switch the console had, else
   * REDACT_SENSITIVE_IN_API. It is saved at once, so from then on only the console changes it. The
   * tokens that can do more through MCP than under the old switches are marked, and saved, the same way.
   */
  load(config: Partial<Pick<AppConfig, "redactSensitiveInApi"> & McpSwitchConfig> = {}): boolean {
    const parsed = this.#cipher.readJsonFileOrQuarantine<Partial<PersistedConsoleSettings>>(this.filePath);
    assertKnownDataFormat(this.filePath, parsed?.format, FORMAT);
    if (!parsed) return false;
    const behaviour = sanitizeBehaviourOverrides(parsed.behaviour);
    const redact = behaviour.redactApi ?? config.redactSensitiveInApi ?? true;
    const tokens = Array.isArray(parsed.tokens)
      ? parsed.tokens
          .filter((t) => t && typeof t.hash === "string" && typeof t.id === "string")
          .map((t) => ({ ...withPermissions(t), redact: typeof t.redact === "boolean" ? t.redact : redact }))
      : [];
    const disabledWrites = Array.isArray(parsed.disabledWrites) ? parsed.disabledWrites.filter(isDisabledWrite).map((d) => ({ ...d })).slice(-MAX_DISABLED_WRITES) : [];
    const agentTest = isAgentTestRecord(parsed.agentTest) ? copyAgentTestRecord(parsed.agentTest) : null;
    // Versions before 1.9.0 kept the writes an owner had consented to (`experimental`): those writes
    // are on by default now, so the list has nothing left to say and is not carried over
    const { experimental: _consents, ...known } = parsed as Partial<PersistedConsoleSettings> & { experimental?: unknown };
    // /reset was on by default before; only a choice the owner made in the console turns it on now
    const telegramReset = known.telegramResetChosen === true && known.telegramReset === true;
    this.#state = { ...defaultState(), ...known, telegramReset, format: FORMAT, tokens, disabledWrites, agentTest, behaviour, smsForwarding: storedForwarding(parsed.smsForwarding), signIn: sanitizeSignInState(parsed.signIn) };
    this.#reindex();
    const compared = this.#compareMcp(switchesFromConfig(config));
    if (compared || (tokens.length > 0 && parsed.tokens?.some((t) => t && typeof t.redact !== "boolean"))) this.#save();
    return true;
  }

  /**
   * Mark what each token can do through MCP that the old switches kept from it: every token the first
   * time, and again when an older version changed the switches since; otherwise only permissions an
   * older version added. What a running test gave a token is not the owner's and is left out.
   * `true` when something is to be saved.
   */
  #compareMcp(env: McpSwitches | null): boolean {
    const state = this.#state;
    const seen = readSwitchesSeen(state.mcpSwitches);
    const firstEnv = seen?.env ?? env;
    if (!firstEnv) return false;
    const used = switchesInForce(state.behaviour, state.agentTest, firstEnv);
    const all = seen === null || !sameSwitches(seen.used, used);
    let changed = all;
    for (const token of state.tokens) {
      const settled = all || !Array.isArray(token.mcpSettled) ? [] : token.mcpSettled;
      const kept = all || !Array.isArray(token.mcpWidened) ? [] : token.mcpWidened;
      const lent = lentBy(state.agentTest, token.id);
      const own = token.permissions.filter((permission) => !lent.includes(permission));
      const added = own.filter((permission) => !settled.includes(permission));
      if (added.length === 0 && kept.every((permission) => own.includes(permission)) && settled.length === own.length) continue;
      // An expired one too: renewed, it works again (the console says it only on a token that works)
      const widened = own.filter((permission) => kept.includes(permission) || (added.includes(permission) && keptFromMcp(permission, used)));
      // With a notice still unread, what was settled since is what its owner ticked here: no part of "before"
      const could = kept.length > 0 && Array.isArray(token.mcpBefore) ? [...token.mcpBefore, ...added] : own;
      settle(token, lent, widened, own.filter((permission) => could.includes(permission) && !widened.includes(permission)));
      changed = true;
    }
    state.mcpSwitches = { env: firstEnv, used };
    return changed;
  }

  /**
   * First start: carry the `.env` setup over, so nothing changes for an existing install. The router
   * connection comes from CPE_*; API_TOKEN (CPE_PASSWORD when unset) becomes the console password
   * and, like API_TOKEN_READONLY, a token existing clients keep using until it is revoked. Their
   * identifiers are masked as REDACT_SENSITIVE_IN_API says. On a new `install` (src/fresh-install.ts)
   * API_TOKEN expires after `IMPORTED_TOKEN_LIFETIME_DAYS` as a token and its owner is told. An earlier
   * one, from before there was a `settings.json` or with one that could not be read, keeps it for good,
   * and is told what its tokens can do more through MCP than `.env`'s old switches let them.
   */
  importFromEnv(config: Pick<AppConfig, "cpeUrl" | "cpeUsername" | "cpePassword" | "apiToken" | "apiTokenReadonly"> & Partial<Pick<AppConfig, "redactSensitiveInApi"> & McpSwitchConfig>, opts: { install?: "new" | "earlier" } = {}): void {
    const redact = config.redactSensitiveInApi ?? true;
    const nowIso = new Date(this.#now()).toISOString();
    const state = defaultState();
    if (config.cpePassword) state.cpe = { url: config.cpeUrl, username: config.cpeUsername, password: config.cpePassword };
    if (config.apiToken) {
      state.loginHash = hashLoginSync(config.apiToken, this.#cost);
      state.loginChangedAtIso = nowIso;
      state.loginFromEnv = true;
      const lifetimeDays = opts.install === "new" ? IMPORTED_TOKEN_LIFETIME_DAYS : null;
      const token = this.#record("API_TOKEN (.env)", importedTokenPermissions(), config.apiToken, nowIso, this.#expiry(lifetimeDays), redact, true);
      if (opts.install === "new") token.expiryTold = { alerted: null, read: null };
      state.tokens.push(token);
    }
    if (config.apiTokenReadonly) state.tokens.push(this.#record("API_TOKEN_READONLY (.env)", permissionsForScope("read"), config.apiTokenReadonly, nowIso, null, redact, true));
    state.reviewPending = state.cpe !== null || state.loginHash !== null;
    const env = switchesFromConfig(config) ?? { writes: false, access: false, sms: "read" };
    // Nothing was kept from the tokens of a new install, so there is nothing to tell: only a later return from an older version is compared
    if (opts.install !== "earlier") state.mcpSwitches = { env, used: env };
    this.#state = state;
    this.#reindex();
    if (opts.install === "earlier") this.#compareMcp(env);
  }

  rotateEncryptionKey(cipher: StorageCipher): void {
    this.#cipher = cipher;
  }

  async flush(): Promise<void> {
    await this.#writer.write(() => this.#cipher.serializeJson(this.#state));
  }

  #save(): void {
    void this.flush().catch(() => undefined);
  }

  // ------------------------------------------------------------ router connection and review

  get cpe(): CpeConnection | null {
    if (!this.#state.cpe) return null;
    // A fingerprint that is not one (a file edited by hand) trusts nothing
    const { certFingerprint, ...connection } = this.#state.cpe;
    const fingerprint = normalizeFingerprint(certFingerprint);
    return fingerprint === null ? connection : { ...connection, certFingerprint: fingerprint };
  }

  setCpe(connection: CpeConnection): void {
    const previous = this.#state.cpe;
    if (previous && (previous.url !== connection.url || routerFamilyOf(previous.family) !== routerFamilyOf(connection.family))) {
      // Another router's inbox must not go to the recipients of the one it replaced.
      const current = this.#state.smsForwarding;
      this.#state.smsForwarding = { ...current, enabled: false, pausedUntil: null, revision: current.revision + 1 };
    }
    this.#state.cpe = { ...connection };
    this.#save();
  }

  get reviewPending(): boolean {
    return this.#state.reviewPending;
  }

  markReviewed(): void {
    this.#state.reviewPending = false;
    this.#save();
  }

  // ------------------------------------------------------------ console login

  get loginConfigured(): boolean {
    return this.#state.loginHash !== null;
  }

  get loginFromEnv(): boolean {
    return this.#state.loginFromEnv;
  }

  get loginChangedAtIso(): string | null {
    return this.#state.loginChangedAtIso;
  }

  async verifyLogin(candidate: string): Promise<boolean> {
    const hash = this.#state.loginHash;
    return Boolean(candidate) && hash !== null && (await verifyLogin(candidate, hash));
  }

  async setLogin(password: string): Promise<void> {
    this.#state.loginHash = await hashLogin(password, this.#cost);
    this.#state.loginChangedAtIso = new Date(this.#now()).toISOString();
    this.#state.loginFromEnv = false;
    this.#save();
  }

  // ------------------------------------------------------------ sign-in besides the password

  /** A copy: changes go through the setters, which save. */
  get signIn(): SignInState {
    return copySignInState(this.#state.signIn);
  }

  /** `false`: the password signs nobody in. A reset code turns it back on (`cpe-dash reset-login`, Telegram /reset). */
  setPasswordSignIn(enabled: boolean): void {
    this.#state.signIn.passwordEnabled = enabled;
    this.#save();
  }

  setGithubProvider(config: GithubProviderConfig | null): void {
    this.#state.signIn.github = config ? { ...config } : null;
    this.#save();
  }

  setAccessProvider(config: AccessProviderConfig | null): void {
    this.#state.signIn.access = config ? { ...config } : null;
    this.#save();
  }

  setOidcProvider(config: OidcProviderConfig | null): void {
    this.#state.signIn.oidc = config ? { ...config } : null;
    this.#save();
  }

  setOpenAccess(enabled: boolean, networks: ReadonlyArray<string>): void {
    this.#state.signIn.open = { enabled, networks: [...networks] };
    this.#save();
  }

  /** Link an identity to the console (the same one again only refreshes its label); `null` when the list is full. */
  linkIdentity(provider: SignInProvider, subject: string, label: string): SignInIdentity | null {
    const known = this.#state.signIn.identities.find((identity) => identity.provider === provider && identity.subject === subject);
    if (known) {
      known.label = cleanIdentityLabel(label);
      this.#save();
      return { ...known };
    }
    if (this.#state.signIn.identities.length >= MAX_IDENTITIES) return null;
    const identity: SignInIdentity = { id: newIdentityId(), provider, subject, label: cleanIdentityLabel(label), addedAtIso: new Date(this.#now()).toISOString(), lastUsedAtIso: null };
    this.#state.signIn.identities.push(identity);
    this.#save();
    return { ...identity };
  }

  /** The linked identity a provider just proved, marked as used now; `null` when it is not linked. */
  useIdentity(provider: SignInProvider, subject: string, label: string): SignInIdentity | null {
    const known = this.#state.signIn.identities.find((identity) => identity.provider === provider && identity.subject === subject);
    if (!known) return null;
    known.lastUsedAtIso = new Date(this.#now()).toISOString();
    known.label = cleanIdentityLabel(label);
    this.#save();
    return { ...known };
  }

  unlinkIdentity(id: string): SignInIdentity | null {
    const index = this.#state.signIn.identities.findIndex((identity) => identity.id === id);
    const [removed] = index >= 0 ? this.#state.signIn.identities.splice(index, 1) : [];
    if (!removed) return null;
    this.#save();
    return removed;
  }

  // ------------------------------------------------------------ switches

  get telegramReset(): boolean {
    return this.#state.telegramReset;
  }

  setTelegramReset(enabled: boolean): void {
    this.#state.telegramReset = enabled;
    this.#state.telegramResetChosen = true;
    this.#save();
  }

  get metricsEnabled(): boolean | null {
    return this.#state.metricsEnabled;
  }

  setMetricsEnabled(enabled: boolean | null): void {
    this.#state.metricsEnabled = enabled;
    this.#save();
  }

  /** What the console set over `.env` (a missing key follows `.env`). */
  get behaviourOverrides(): BehaviourOverrides {
    const { redactApi: _masking, agentWrites: _writes, agentAccessControl: _access, agentSms: _sms, ...overrides } = this.#state.behaviour;
    return overrides;
  }

  get smsForwarding(): SmsForwarding {
    const state = this.#state.smsForwarding;
    return { ...state, recipients: state.recipients.map((row) => ({ ...row })) };
  }

  async setSmsForwarding(next: SmsForwarding): Promise<void> {
    const state = storedForwarding(next);
    this.#state.smsForwarding = state;
    try {
      await this.flush();
    } catch (error) {
      // A settings change we could not save must never start sending or re-enable a removed recipient.
      if (this.#state.smsForwarding === state) this.#state.smsForwarding = { ...state, enabled: false, pausedUntil: null };
      throw error;
    }
  }

  /** Apply a validated patch: a value sets it, `null` goes back to `.env`. */
  setBehaviour(patch: BehaviourOverrides): void {
    const next: Record<string, unknown> = { ...this.#state.behaviour };
    for (const [key, value] of Object.entries(patch) as Array<[BehaviourKey, unknown]>) {
      if (value === null || value === undefined) delete next[key];
      else next[key] = value;
    }
    this.#state.behaviour = next as StoredBehaviour;
    this.#save();
  }

  // ------------------------------------------------------------ experimental writes

  /** Every write turned off, for whichever model (the gate counts only the entries of the router in use). */
  get disabledWrites(): DisabledWrite[] {
    return this.#state.disabledWrites.map((d) => ({ ...d }));
  }

  /**
   * Turn a write off on `model`; `false` when it was off there already (its entry keeps its time; the
   * owner turning off a write an agent turned off makes it the owner's).
   */
  disableWrite(model: string, feature: WriteFeature, by: WriteSwitcher = "owner"): boolean {
    const known = this.#state.disabledWrites.find((d) => d.model === model && d.feature === feature);
    if (known) {
      if (by === "owner" && known.by === "agent") {
        this.#state.disabledWrites = this.#state.disabledWrites.map((d) => (d === known ? { model, feature, disabledAtIso: d.disabledAtIso } : d));
        this.#save();
      }
      return false;
    }
    const entry: DisabledWrite = { model, feature, disabledAtIso: new Date(this.#now()).toISOString(), ...(by === "agent" ? { by } : {}) };
    this.#state.disabledWrites = [...this.#state.disabledWrites, entry].slice(-MAX_DISABLED_WRITES);
    this.#save();
    return true;
  }

  /** Whether `by` may turn `feature` back on for `model`: an agent only what an agent turned off. */
  mayEnableWrite(model: string, feature: string, by: WriteSwitcher): boolean {
    if (by === "owner") return true;
    const known = this.#state.disabledWrites.find((d) => d.model === model && d.feature === feature);
    return known === undefined || known.by === "agent";
  }

  /** Turn a write back on for `model` (what it is by default); `false` when it was not off there. */
  enableWrite(model: string, feature: string): boolean {
    const before = this.#state.disabledWrites.length;
    this.#state.disabledWrites = this.#state.disabledWrites.filter((d) => !(d.model === model && d.feature === feature));
    if (this.#state.disabledWrites.length === before) return false;
    this.#save();
    return true;
  }

  // ------------------------------------------------------------ AI agent test

  /** The test started at one click, or `null`. */
  get agentTest(): AgentTestRecord | null {
    return this.#state.agentTest ? copyAgentTestRecord(this.#state.agentTest) : null;
  }

  /**
   * `null` ends the test. One an earlier version started had set the old switches over MCP for its own
   * time: they go back to what they were, as that version would have done, so a return to it finds them so.
   */
  setAgentTest(record: AgentTestRecord | null): void {
    const { agentTest, behaviour } = this.#state;
    if (record === null && agentTest) {
      const others: StoredBehaviour = { ...behaviour };
      for (const key of OLD_SWITCH_KEYS) delete others[key];
      this.#state.behaviour = { ...others, ...ownersOldSwitches(behaviour, agentTest) };
    }
    this.#state.agentTest = record ? copyAgentTestRecord(record) : null;
    // What it lends is not settled; what is left of it at its end is the token's own from then on
    const lending = [...(agentTest?.tokens ?? []), ...(record?.tokens ?? [])];
    for (const token of this.#state.tokens) if (lending.some((entry) => entry.id === token.id)) settle(token, lentBy(record, token.id), token.mcpWidened ?? []);
    this.#save();
  }

  // ------------------------------------------------------------ Bearer tokens

  #record(name: string, permissions: TokenPermission[], token: string, nowIso: string, expiresAtIso: string | null, redact: boolean, imported = false): TokenRecord {
    return {
      id: crypto.randomUUID(),
      name,
      scope: scopeForPermissions(permissions),
      permissions: [...permissions],
      mcpSettled: [...permissions],
      redact,
      hash: sha256Hex(token),
      hint: imported ? IMPORTED_TOKEN_HINT : token.slice(-4),
      createdAtIso: nowIso,
      expiresAtIso,
      lastUsedAtIso: null,
      ...(imported ? { imported: true as const } : {}),
    };
  }

  #public(token: TokenRecord): PublicTokenRecord {
    return publicToken(token, this.#now());
  }

  /** When a lifetime that starts now ends. */
  #expiry(lifetimeDays: number | null): string | null {
    return lifetimeDays === null ? null : new Date(this.#now() + lifetimeDays * 86_400_000).toISOString();
  }

  #reindex(): void {
    this.#byHash = new Map(this.#state.tokens.map((t) => [t.hash, t]));
  }

  listTokens(): PublicTokenRecord[] {
    return this.#state.tokens.map((token) => this.#public(token));
  }

  /** Mint a token with its permissions; the value is returned once and only its hash is kept. */
  createToken(input: TokenRequest): { token: string; record: PublicTokenRecord } {
    if (this.#state.tokens.length >= MAX_TOKENS) throw new Error(`At most ${MAX_TOKENS} tokens; revoke one first`);
    const token = `${TOKEN_PREFIX}${crypto.randomBytes(32).toString("base64url")}`;
    const record = this.#record(input.name, input.permissions, token, new Date(this.#now()).toISOString(), this.#expiry(input.lifetimeDays), input.redact ?? true);
    this.#state.tokens.push(record);
    this.#byHash.set(record.hash, record);
    this.#save();
    return { token, record: this.#public(record) };
  }

  /** Change what a token may do (it keeps its value, name and lifetime); `null` when there is no such token. */
  setTokenPermissions(id: string, permissions: TokenPermission[]): PublicTokenRecord | null {
    const record = this.#state.tokens.find((t) => t.id === id);
    if (!record) return null;
    record.permissions = [...permissions];
    record.scope = scopeForPermissions(permissions);
    // One its owner unticks is settled for good: ticked again later, it is a choice and not news
    settle(record, lentBy(this.#state.agentTest, id), permissions.filter((permission) => record.mcpWidened?.includes(permission)));
    this.#save();
    return this.#public(record);
  }

  /** The owner read a notice on a token: said no more, also after a restart. `null` when there is no such token. */
  acknowledgeTokenNotice(id: string, notice: TokenNotice): PublicTokenRecord | null {
    const record = this.#state.tokens.find((t) => t.id === id);
    if (!record) return null;
    switch (notice) {
      case "mcp":
        settle(record, lentBy(this.#state.agentTest, id), []);
        break;
      case "expiry":
        if (record.expiryTold) record.expiryTold.read = expiryStage(record.expiresAtIso, this.#now());
        break;
    }
    this.#save();
    return this.#public(record);
  }

  /**
   * Give a token a new lifetime from now (`null`: until it is revoked). Its value stays, so its clients
   * go on as they are, and an expired one works again. What was told about the old date is over.
   */
  setTokenLifetime(id: string, lifetimeDays: number | null): PublicTokenRecord | null {
    const record = this.#state.tokens.find((t) => t.id === id);
    if (!record) return null;
    record.expiresAtIso = this.#expiry(lifetimeDays);
    const stage = expiryStage(record.expiresAtIso, this.#now());
    if (record.expiryTold) record.expiryTold = { alerted: stage, read: stage };
    this.#save();
    return this.#public(record);
  }

  /**
   * The tokens that can do more through MCP than before, each handed out once (also over a restart). One
   * that has expired can do nothing: it waits until it is renewed.
   */
  takeWidenedAlerts(): WidenedAlert[] {
    const due: WidenedAlert[] = [];
    for (const token of this.#state.tokens) {
      const { name, mcpWidened, mcpAlerted, expiresAtIso } = token;
      if (!mcpWidened?.some((permission) => !mcpAlerted?.includes(permission)) || expiryStage(expiresAtIso, this.#now()) === "expired") continue;
      token.mcpAlerted = [...mcpWidened];
      due.push({ name, widened: [...mcpWidened] });
    }
    if (due.length > 0) this.#save();
    return due;
  }

  /** The stages its owner is to be alerted about now, each handed out once (also over a restart). */
  takeExpiryAlerts(): ExpiryAlert[] {
    const due: ExpiryAlert[] = [];
    for (const { name, expiresAtIso, expiryTold } of this.#state.tokens) {
      const stage = expiryStage(expiresAtIso, this.#now());
      if (!expiryTold || expiresAtIso === null || stage === null || !isNewStage(stage, expiryTold.alerted)) continue;
      expiryTold.alerted = stage;
      due.push({ name, expiresAtIso, stage });
    }
    if (due.length > 0) this.#save();
    return due;
  }

  /** Mask device identifiers in what a token gets, or stop masking them; `null` when there is no such token. */
  setTokenMasking(id: string, redact: boolean): PublicTokenRecord | null {
    const record = this.#state.tokens.find((t) => t.id === id);
    if (!record) return null;
    record.redact = redact;
    this.#save();
    return this.#public(record);
  }

  revokeToken(id: string): PublicTokenRecord | null {
    const index = this.#state.tokens.findIndex((t) => t.id === id);
    if (index < 0) return null;
    const [removed] = this.#state.tokens.splice(index, 1);
    if (!removed) return null;
    this.#byHash.delete(removed.hash);
    this.#save();
    return this.#public(removed);
  }

  /** The identity behind a Bearer token, or `null` (unknown, revoked or expired). */
  resolveBearer(token: string): BearerIdentity | null {
    if (!token) return null;
    const record = this.#byHash.get(sha256Hex(token));
    if (!record) return null;
    const nowMs = this.#now();
    if (record.expiresAtIso !== null && Date.parse(record.expiresAtIso) <= nowMs) return null;
    record.lastUsedAtIso = new Date(nowMs).toISOString();
    if (nowMs - (this.#persistedUse.get(record.id) ?? 0) >= LAST_USED_PERSIST_MS) {
      this.#persistedUse.set(record.id, nowMs);
      this.#save();
    }
    return { tokenId: record.id, name: record.name, scope: record.scope, permissions: [...record.permissions], redact: record.redact !== false, expiresAtMs: record.expiresAtIso === null ? null : Date.parse(record.expiresAtIso) };
  }

  /** Whether a Bearer value is a token's that has expired: its client is told so, not that the token is wrong. */
  bearerExpired(token: string): boolean {
    const record = token ? this.#byHash.get(sha256Hex(token)) : undefined;
    return record !== undefined && expiryStage(record.expiresAtIso, this.#now()) === "expired";
  }

  /**
   * Whether the saved router password also opens the console: as a live token (the first start
   * imports API_TOKEN, which falls back to CPE_PASSWORD) or as the console password. Either puts the
   * router's admin password into client configs or Telegram. Uses nothing: no token's last use moves.
   */
  async routerPasswordReuse(): Promise<RouterPasswordReuse> {
    const password = this.#state.cpe?.password ?? "";
    if (!password) return { tokenName: null, login: false };
    const record = this.#byHash.get(sha256Hex(password));
    const live = record !== undefined && (record.expiresAtIso === null || Date.parse(record.expiresAtIso) > this.#now());
    return { tokenName: live ? record.name : null, login: await this.verifyLogin(password) };
  }

  // ------------------------------------------------------------ one-time codes

  /** Issue a one-time code (setup: until used or an hour; reset: 15 min; pairing: 10 min). */
  issueCode(kind: OneTimeCodeKind): string {
    // One live setup code at a time; earlier reset / pairing codes stay valid until they expire
    if (kind === "setup") for (const [code, entry] of this.#codes) if (entry.kind === "setup") this.#codes.delete(code);
    const code = randomCode();
    const ttl = kind === "setup" ? SETUP_CODE_TTL_MS : kind === "reset" ? RESET_CODE_TTL_MS : PAIRING_CODE_TTL_MS;
    this.#codes.set(normalizeCode(code), { kind, expiresAtMs: this.#now() + ttl });
    return code;
  }

  /**
   * Decide a Telegram `/auth` secret. A group pairing code links a group only: in a private chat it is
   * refused and stays unspent for the group, since every member of that group saw it. A private pairing
   * code or a full-access token links a private chat only. A private code sent to a group is spent there all
   * the same: the members saw it and could otherwise link their own private chats with it. A full
   * token sent to a group never links a chat again for the same reason (revoking it, which would cut
   * off whatever else uses it, stays the owner's call).
   */
  linkTelegramChat(secret: string, where: "private" | "group"): TelegramLinkOutcome {
    return this.decideTelegramLink(secret, where).outcome;
  }

  /** `linkTelegramChat`, naming the token that linked the chat so revoking it can unlink the chat too. */
  decideTelegramLink(secret: string, where: "private" | "group"): TelegramLinkDecision {
    if (where === "private" && this.#matchCode("pair-group", secret, false)) return { outcome: "group-only", tokenId: null };
    if (this.consumeCode("pair-group", secret)) return { outcome: "linked", tokenId: null };
    if (this.consumeCode("pair", secret)) return { outcome: where === "private" ? "linked" : "private-only", tokenId: null };
    const live = this.resolveBearer(secret) !== null;
    const record = this.#byHash.get(sha256Hex(secret));
    // One that expired links nothing, yet a group that saw it is remembered: its owner may renew it
    if (record?.scope !== "full" || (!live && where === "private")) return { outcome: "invalid", tokenId: null };
    if (where === "group") {
      record.telegramExposedAtIso ??= new Date(this.#now()).toISOString();
      this.#save();
      return { outcome: "private-only", tokenId: null };
    }
    return record.telegramExposedAtIso === undefined ? { outcome: "linked", tokenId: record.id } : { outcome: "invalid", tokenId: null };
  }

  /** Spend a code of `kind`: `true` once, for an unexpired match. */
  consumeCode(kind: OneTimeCodeKind, candidate: string): boolean {
    return this.#matchCode(kind, candidate, true);
  }

  /** Whether an unexpired code of `kind` matches, spending it when `spend` is set. */
  #matchCode(kind: OneTimeCodeKind, candidate: string, spend: boolean): boolean {
    const nowMs = this.#now();
    for (const [code, entry] of this.#codes) if (entry.expiresAtMs <= nowMs) this.#codes.delete(code);
    const wanted = sha256Hex(normalizeCode(candidate));
    for (const [code, entry] of this.#codes) {
      if (entry.kind !== kind) continue;
      if (crypto.timingSafeEqual(Buffer.from(sha256Hex(code), "hex"), Buffer.from(wanted, "hex"))) {
        if (spend) this.#codes.delete(code);
        return true;
      }
    }
    return false;
  }
}

/** How long a `cpe-dash reset-login` proof stays valid. */
export const RESET_PROOF_WINDOW_MS = 60_000;

/**
 * Proof that the caller can read the daemon's `.env` (its data key): what `cpe-dash reset-login`
 * sends to the local daemon to be handed a reset code. `<unix ms>.<HMAC-SHA256 hex>`.
 */
export function resetLoginProof(dataKey: string, nowMs: number): string {
  return `${nowMs}.${crypto.createHmac("sha256", dataKey).update(`fengsui-reset-login|${nowMs}`).digest("hex")}`;
}

export function verifyResetLoginProof(dataKey: string, proof: string, nowMs: number): boolean {
  const [ts, mac] = proof.split(".");
  const issuedMs = Number(ts);
  if (!Number.isSafeInteger(issuedMs) || Math.abs(nowMs - issuedMs) > RESET_PROOF_WINDOW_MS || !mac || !/^[0-9a-f]{64}$/.test(mac)) return false;
  const expected = resetLoginProof(dataKey, issuedMs).split(".")[1] ?? "";
  return crypto.timingSafeEqual(Buffer.from(mac, "hex"), Buffer.from(expected, "hex"));
}


/**
 * Reset-login proofs already answered: each is taken once, so a proof copied off the host within its
 * minute gets no second reset code. Entries leave once the window has passed.
 */
export class ResetLoginProofs {
  #spent = new Map<string, number>();

  accept(dataKey: string, proof: string, nowMs: number): boolean {
    for (const [mac, issuedMs] of this.#spent) if (Math.abs(nowMs - issuedMs) > RESET_PROOF_WINDOW_MS) this.#spent.delete(mac);
    if (!verifyResetLoginProof(dataKey, proof, nowMs)) return false;
    const [ts, mac = ""] = proof.split(".");
    if (this.#spent.has(mac)) return false;
    this.#spent.set(mac, Number(ts));
    return true;
  }
}
