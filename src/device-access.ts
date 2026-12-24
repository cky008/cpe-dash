import type { LanSection } from "./lan-settings.ts";
import { type DeviceProbeResult, type EndpointState, experimentalEvidence, experimentalVerdicts, isRouterErrorCode, lanSectionFeature, lanSectionsOf, lockFreqRatsOf, unaskedWrites } from "./device-profile.ts";
import type { ReadCapability, ReadState, ReadbackOutcome, ReadbackReason, WriteAccess, WriteFeatureState, WriteFormAttempt, WriteFormResult, WriteReason, WriteResultRecord } from "./device-states.ts";
import { CONTROL_FEATURES, type ControlAction, READ_SECTIONS, type ReadSection, SECURITY_SWITCHES, type SecuritySwitch, WRITE_FEATURES, type WriteFeature, isCellularWriteFeature, sectionFeature } from "./features.ts";
import { type DeviceVerification, VERIFIED_FEATURES, type VerifiedFeature, deviceVerification, hasFeatureReports, isProtocolVerified, isUnsupportedFeature, isVerifiedFeature, isVerifiedModel, verificationCovers, verifiedSwitches } from "./firmware.ts";
import { ROUTER_FAMILY_FACTS, type RouterFamily, familyCapabilities, isDriverFamily, routerVariant } from "./router-family.ts";

export type { ReadCapability, ReadState, ReadbackOutcome, ReadbackReason, WriteAccess, WriteFeatureState, WriteFormAttempt, WriteFormResult, WriteReason, WriteResultRecord } from "./device-states.ts";

/**
 * What FengSui may do with the router it talks to: whether it may write, and which read sections
 * this model provides. Zero dependencies: the daemon, the web console and the static demo share it.
 *
 * One rule for every model, write by write. A write verified on this model (the whole-model check of
 * `VERIFIED_FIRMWARE`, for what it covered, or a row of `VERIFIED_FEATURES`) is open, also on a
 * firmware nobody checked (ADR-007 only warns), and needs no evidence. Any other write FengSui
 * implements for the router is open by default as an experimental write (sent once, read back), on
 * the H168-383 as on every model, and its owner can turn it off for that model; a write FengSui has
 * no implementation of there is refused. "Implements" means the family's own list
 * (`ROUTER_FAMILY_FACTS`): what a driver family's driver sends, and on a HiLink model the shared
 * writes, each only where the identification probe found what it reads back. A write added to that
 * list later is on by default the same way.
 *
 * The gate trusts only a model seen in this run: an identification, a poll (which reads
 * `device/information` anyway) or the write's own session. What an earlier run stored may be stale
 * (the router was swapped while the daemon was down), so a write it would refuse for the stored
 * model is refused at once, and otherwise the write reads the model inside its own session first.
 * Losing sight of the router (unreachable, another connection saved, or a spell of sending it
 * nothing: a reset breaker, the end of a peer standby, the quiet window after someone signed in to
 * the router's page from another device) asks for that again.
 */

/** The writes that take locks off (filed under the band lock; see `DeviceAccess.actionAccess`). */
const UNLOCK_ACTIONS: ReadonlySet<ControlAction> = new Set<ControlAction>(["unlock_rf_locks", "auto_unlock_rf_locks"]);

/**
 * What the gate does with a write of this feature: open (`allowed`, or `experimental` where nobody
 * verified it on this model), refused (`disabled`: its owner turned it off; `unavailable`: nothing
 * implemented for this router), or `unknown` (not identified yet: the model, or what this write needs).
 */
export type FeatureWriteAccess = "allowed" | "experimental" | "disabled" | "unavailable" | "unknown";

/** The gate refuses a write of this access. */
export function gateRefuses(access: FeatureWriteAccess): access is "disabled" | "unavailable" {
  return access === "disabled" || access === "unavailable";
}

/** One write its owner turned off on one model (kept by the console, `settings.json`). */
export interface DisabledWriteRef {
  model: string;
  feature: string;
}

/** What a write that reads itself back did: the endpoints it posted to and what reading them back showed (no value). */
export interface WriteCheck {
  endpoints: string[];
  readback: ReadbackOutcome;
  reason: ReadbackReason | null;
  /** The written forms it tried, in order, where the write has more than one on record (`noteFormAttempt`). */
  forms?: WriteFormAttempt[];
}

/** How many form attempts one write keeps: the forms on record for a write are few, and each is sent once. */
export const MAX_FORM_ATTEMPTS = 12;

/** The name a write's record gives the earlier setting written back after no form took. */
export const RESTORE_FORM = "restore";

/**
 * Record one written form a write tried: the endpoint, the form's name, what the read-back showed and
 * the router's code where it is one (its text in a code's place would reach the device report).
 */
export function noteFormAttempt(check: WriteCheck, endpoint: string, form: string, result: WriteFormResult, code: string | null): void {
  const attempts = (check.forms ??= []);
  if (attempts.length < MAX_FORM_ATTEMPTS) attempts.push({ endpoint, form, result, code: isRouterErrorCode(code) ? code : null });
}

/**
 * The forms a write tried, as a line for its owner: `decimal (-1), mask (applied)`. Empty when it had
 * one form only.
 */
export function formAttemptsText(attempts: ReadonlyArray<WriteFormAttempt> | undefined): string {
  return (attempts ?? []).map((attempt) => `${attempt.form} (${attempt.code ?? attempt.result.replace("_", " ")})`).join(", ");
}

/** The check a write starts with: nothing posted yet, nothing read back. */
export function newWriteCheck(): WriteCheck {
  return { endpoints: [], readback: "none", reason: null };
}

/**
 * A write the router took that leaves nothing to read back (a search for networks, a USSD session ended
 * or answered): it counts as done, as a match does, unlike one never checked (`none`).
 */
export function settleAccepted(check: WriteCheck): void {
  check.readback = "accepted";
  check.reason = null;
}

/**
 * A search for networks: the list it brought is what shows it works. With no network in it the router
 * may have found none, or FengSui may not read its answer, so nothing is told either way.
 */
export function settleSearch(check: WriteCheck, found: number): void {
  if (found > 0) return settleAccepted(check);
  check.readback = "unknown";
  check.reason = "no_evidence";
}

/** Record a read-back: `true` a match, `false` a mismatch (`reason`), `null` unknown (`unreadable`). */
export function settleCheck(check: WriteCheck, verdict: boolean | null, reason: ReadbackReason = "differs", unknownReason: ReadbackReason = "unreadable"): void {
  check.readback = verdict === null ? "unknown" : verdict ? "match" : "mismatch";
  check.reason = verdict === true ? null : verdict === false ? reason : unknownReason;
}

/**
 * One write made of several requests, each read back on its own (`parts`): the endpoints of all of
 * them, and the worst read-back: a mismatch if any differs, unknown if any could not be read, a match
 * only when every part matched.
 */
export function mergeWriteChecks(check: WriteCheck, parts: ReadonlyArray<WriteCheck>): void {
  for (const part of parts) {
    check.endpoints.push(...part.endpoints);
    for (const attempt of part.forms ?? []) noteFormAttempt(check, attempt.endpoint, attempt.form, attempt.result, attempt.code);
  }
  const differs = parts.find((part) => part.readback === "mismatch");
  if (differs) return settleCheck(check, false, differs.reason ?? "differs");
  const unclear = parts.find((part) => part.readback !== "match");
  if (unclear) return settleCheck(check, null, "differs", unclear.reason ?? "unreadable");
  if (parts.length > 0) settleCheck(check, true);
}

const READBACKS: ReadonlySet<unknown> = new Set<ReadbackOutcome>(["match", "mismatch", "unknown", "pending", "accepted", "none"]);
const REASONS: ReadonlySet<unknown> = new Set<ReadbackReason>(["differs", "unreadable", "send_failed", "send_unconfirmed", "no_change", "unclear_change", "no_restart", "no_evidence"]);
/**
 * The written form of a write that took on a model (`kind`: the driver's own name for the write, such as
 * `lock-freq`), kept so the next such write to that model starts with it. Names only, never a value.
 */
export interface KnownWriteForm {
  model: string;
  kind: string;
  form: string;
}

/** How many remembered forms the state keeps (a model has a handful of such writes at most). */
export const MAX_KNOWN_FORMS = 64;

const ENDPOINT_PATH = /^(\/api\/[a-z0-9_/-]{1,64}|[a-z0-9_-]+:[A-Za-z0-9_.-][A-Za-z0-9_.+=/-]{0,63})$/;
const FORM_RESULTS: ReadonlySet<unknown> = new Set<WriteFormResult>(["applied", "refused", "no_effect", "differs", "unknown"]);
const FORM_NAME = /^[a-z][a-z0-9-]{0,31}$/;

/** A stored form attempt this version can read. */
function isWriteFormAttempt(value: unknown): value is WriteFormAttempt {
  if (typeof value !== "object" || value === null) return false;
  const a = value as Record<string, unknown>;
  return (
    typeof a["endpoint"] === "string" && ENDPOINT_PATH.test(a["endpoint"]) &&
    typeof a["form"] === "string" && FORM_NAME.test(a["form"]) &&
    FORM_RESULTS.has(a["result"]) &&
    (a["code"] === null || isRouterErrorCode(a["code"]))
  );
}

/** A stored remembered form this version can read. */
export function isKnownWriteForm(value: unknown): value is KnownWriteForm {
  if (typeof value !== "object" || value === null) return false;
  const k = value as Record<string, unknown>;
  return typeof k["model"] === "string" && PLAIN_TEXT.test(k["model"]) && k["model"] !== "?" &&
    typeof k["kind"] === "string" && FORM_NAME.test(k["kind"]) && typeof k["form"] === "string" && FORM_NAME.test(k["form"]);
}

/** The remembered forms with this one noted for its model's write, the newest last (the oldest dropped past the limit). */
export function withKnownForm(known: ReadonlyArray<KnownWriteForm>, entry: KnownWriteForm): KnownWriteForm[] {
  if (!isKnownWriteForm(entry)) return [...known];
  return [...known.filter((k) => k.model !== entry.model || k.kind !== entry.kind), { model: entry.model, kind: entry.kind, form: entry.form }].slice(-MAX_KNOWN_FORMS);
}

/** A stored write result this version can read (anything else is dropped). */
export function isWriteResultRecord(value: unknown): value is WriteResultRecord {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r["id"] === "string" &&
    typeof r["atIso"] === "string" &&
    typeof r["action"] === "string" &&
    Object.hasOwn(CONTROL_FEATURES, r["action"]) &&
    r["feature"] === CONTROL_FEATURES[r["action"] as ControlAction] &&
    typeof r["model"] === "string" &&
    Array.isArray(r["endpoints"]) &&
    r["endpoints"].every((e: unknown) => typeof e === "string" && ENDPOINT_PATH.test(e)) &&
    (r["outcome"] === "applied" || r["outcome"] === "failed") &&
    (r["code"] === null || isRouterErrorCode(r["code"])) &&
    READBACKS.has(r["readback"]) &&
    (r["reason"] === null || REASONS.has(r["reason"])) &&
    (r["forms"] === undefined || (Array.isArray(r["forms"]) && r["forms"].length <= MAX_FORM_ATTEMPTS && r["forms"].every(isWriteFormAttempt)))
  );
}

/** What a model answered per read section, kept with the identification (`state.json`). */
export interface ReadRecord {
  model: string;
  reads: Partial<Record<ReadSection, ReadCapability>>;
}

/** `scheduler.device` as adapters read it (`SchedulerStatusSnapshot.device`). */
export interface DeviceAccessSnapshot {
  /** The brand the connection was saved with (FengSui settings → Router): which stack reads and writes this router. */
  family: RouterFamily;
  /** The model the gate goes by (seen in this run, else stored by an earlier one); `null` before any identification, `?` for one that is not plain text. */
  model: string | null;
  verification: DeviceVerification;
  /** This run has seen the model; until then a write first reads it in its own session. */
  confirmed: boolean;
  writes: WriteAccess;
  /** Per read section: a verified model reads what its verification covered; anything else goes by what the router answered. */
  reads: Record<ReadSection, ReadCapability>;
  /** Per write feature, what it is on this router (one nobody verified here is on by default, off where its owner turned it off). */
  features: Record<WriteFeature, WriteFeatureState>;
  /** The security switches verified on this model, where not all three are: `features.securitySwitches` speaks for the others. */
  verifiedSwitches?: SecuritySwitch[];
  /** Per read section, when this run last read it from this router (a section it has not read is left out). */
  readAtIso?: Partial<Record<ReadSection, string>>;
  /** Per write feature, why it is in that state: an explanation, never what the gate goes by. */
  writeReasons?: Record<WriteFeature, WriteReason>;
  /** LTE bands an experimental band lock may use (what `net/net-mode-list` advertised); `null` on a verified model or none. */
  lteBands: number[] | null;
  /**
   * The sides of `net/lock-freq` the router reported (a cell lock on those RATs, with NR a 5G band lock
   * too); `null` on a verified model or before the probe.
   */
  lockRats: Array<"LTE" | "NR"> | null;
  lanSections?: LanSection[];
}

/** What the identification probe showed of the writes and LAN sections that go by evidence. */
interface ProbeCapability {
  model: string;
  evidence: Partial<Record<WriteFeature, boolean>>;
  /** The same probe in words: which of the missing signs the router itself ruled out. */
  verdicts: Partial<Record<WriteFeature, EndpointState>>;
  lan: LanSection[];
  lteBands: number[] | null;
  lockRats: Array<"LTE" | "NR">;
  /** Writes a probe stored by an earlier version never asked about: not known yet, until this run identifies the router. */
  unasked: ReadonlySet<WriteFeature>;
}

interface Sighting {
  model: string;
  softwareVersion: string | null;
}

const PLAIN_TEXT = /^[A-Za-z0-9 ._()+-]{1,64}$/;

/** Router text as it may be shown: whitespace collapsed, kept only when all of it is plain (else `?`). */
export function modelLabel(raw: string): string {
  const text = raw.replace(/\s+/g, " ").trim();
  return PLAIN_TEXT.test(text) ? text : "?";
}

const READ_STATES: ReadonlySet<unknown> = new Set<ReadState>(["available", "unavailable"]);
const SECTIONS: ReadonlySet<unknown> = new Set<unknown>(READ_SECTIONS);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A stored record this version can read (anything else counts as nothing read yet). */
export function isReadRecord(value: unknown): value is ReadRecord {
  if (!isRecord(value) || typeof value["model"] !== "string" || !isRecord(value["reads"])) return false;
  return Object.entries(value["reads"]).every(
    ([section, capability]) =>
      SECTIONS.has(section) &&
      isRecord(capability) &&
      READ_STATES.has(capability["state"]) &&
      (capability["code"] === null || isRouterErrorCode(capability["code"]))
  );
}

function sighting(model: string | null | undefined, softwareVersion: string | null | undefined): Sighting | null {
  const name = (model ?? "").replace(/\s+/g, " ").trim().slice(0, 256);
  if (!name) return null;
  const version = (softwareVersion ?? "").trim().slice(0, 256);
  return { model: name, softwareVersion: version || null };
}

export class DeviceAccess {
  readonly #verifiedFeatures: ReadonlyArray<VerifiedFeature>;
  /** The latest identification probe's evidence (only counts while its model is the current one). */
  #capability: ProbeCapability | null = null;
  /** The writes the owner turned off, as the console keeps them (only the current model's count). */
  #disabled: ReadonlyArray<DisabledWriteRef> = [];
  /** Pending work must see even an off/on change between scheduler sweeps. */
  onWriteDisabled?: (feature: string) => void;
  /** The family of the router connection (FengSui settings → Router): what it reads and may write goes by it. */
  #family: RouterFamily = "huawei";
  /** The form of its brand's interface the router's driver reported, for the model it reported it with (`name: null`: the brand's own). */
  #variant: { model: string; name: string | null } | null = null;

  constructor(options: { verifiedFeatures?: ReadonlyArray<VerifiedFeature>; family?: RouterFamily } = {}) {
    this.#verifiedFeatures = options.verifiedFeatures ?? VERIFIED_FEATURES;
    this.#family = options.family ?? "huawei";
  }

  get family(): RouterFamily {
    return this.#family;
  }

  /** The connection was switched to a router of another family (the scheduler keeps this in step). */
  setFamily(family: RouterFamily): void {
    this.#family = family;
  }

  /** The router is of a driver family: its driver, not the HiLink stack, reads and writes it. */
  get driverFamily(): boolean {
    return isDriverFamily(this.#family);
  }

  /** The identification an earlier run stored, or the last one this run recorded. */
  #stored: Sighting | null = null;
  /** The model this run saw the router report; `null` until then, and again after losing sight of it. */
  #seen: Sighting | null = null;
  /** A successful identification after losing sight of the router must not make an older
   * telemetry sample current. Local to this run, never stored or sent to a client. */
  #observation = 0;
  get observation(): number { return this.#observation; }
  /** What the current model answered per read section (only for sections its verification does not cover). */
  #reads: ReadRecord | null = null;
  /** When each section was last read, on any model. Only in memory: a time from an earlier run says nothing about this one. */
  #readAt: { family: RouterFamily; model: string | null; at: Partial<Record<ReadSection, string>> } | null = null;
  /** Reads that worked before any model was known (the start-up sweep): adopted by the model identified next. */
  #pending: Partial<Record<ReadSection, ReadCapability>> = {};

  /** The model of the stored identification (state.json at start, or one this run just recorded). */
  remember(model: string | null | undefined, softwareVersion: string | null | undefined): void {
    this.#stored = sighting(model, softwareVersion) ?? this.#stored;
    this.#adoptPending();
  }

  /**
   * The router reported `model` in this run (an identification, a poll, a write's own read). Returns
   * `true` on the first observation of each change from the previous model. A replacement needs
   * a new identification. Without a model the call changes nothing.
   */
  see(model: string | null | undefined, softwareVersion: string | null | undefined): boolean {
    const next = sighting(model, softwareVersion);
    if (!next) return false;
    const previous = this.current;
    const changed = previous !== null && previous.model !== next.model;
    if (changed) this.#observation++;
    this.#seen = next;
    this.#adoptPending();
    return changed;
  }

  /** A model is known now: what worked before counts for it (a model nobody verified), or is dropped. */
  #adoptPending(): void {
    const current = this.current;
    if (!current || Object.keys(this.#pending).length === 0) return;
    if (this.unverifiedModel) {
      const known = this.#reads?.model === current.model ? this.#reads.reads : {};
      this.#reads = { model: current.model, reads: { ...this.#pending, ...known } };
    }
    this.#pending = {};
  }

  /** Lost sight of the router (unreachable, another connection, nothing sent for a while): its model is confirmed again before the next write. */
  forget(): void {
    this.#observation++;
    this.#stored = this.#seen ?? this.#stored;
    this.#seen = null;
  }

  /** The model the gate goes by. */
  get current(): Sighting | null {
    return this.#seen ?? this.#stored;
  }

  get confirmed(): boolean {
    return this.#seen !== null;
  }

  get writes(): WriteAccess {
    const current = this.current;
    if (!current) return "unknown";
    return isVerifiedModel(current.model) ? "allowed" : "experimental";
  }

  /** A known model nobody verified: FengSui reads it the tolerant way, and what it writes there is experimental. */
  get unverifiedModel(): boolean {
    return this.writes === "experimental";
  }

  /** Reports can cover a subset of a router's features without changing the protocol it uses. */
  get hasFeatureReports(): boolean {
    const model = this.current?.model;
    return hasFeatureReports(this.#family, model ?? null, this.#verifiedFeatures);
  }

  /**
   * Reports settled every feature FengSui implements for this model on its brand (`isReportVerifiedModel`):
   * the console and the alerts call it verified; it is still written the way its brand is (`generic`).
   */
  get reportVerified(): boolean {
    const current = this.current;
    return current !== null && deviceVerification(current.model, current.softwareVersion, this.#family, this.#verifiedFeatures, this.variant) === "report-verified";
  }

  /** A known model nobody verified: whatever it may write goes through the generic (HiLink) implementation. */
  get generic(): boolean {
    return this.unverifiedModel;
  }

  /**
   * This write goes through the brand's shared implementation, checked and read back: every write of a
   * model nobody verified, and on a verified model the writes its verification does not cover. Of those
   * registered since, only the cellular settings have requests of their own there. The others keep the
   * shared implementation they were checked with, its look at the router's identity included.
   */
  writesGeneric(action: ControlAction): boolean {
    if (this.current === null) return false;
    const feature = CONTROL_FEATURES[action];
    // By what is verified, not by whether it is open: only a write verified on the model may ever take its verified requests
    if (this.unverifiedModel || this.writeState(feature) !== "verified") return true;
    return !isProtocolVerified(feature) && !isCellularWriteFeature(feature);
  }

  /**
   * This router has writes with a switch. That is every model nobody verified, and a verified one once a write
   * nobody verified on it is open there or was turned off.
   */
  get hasExperimentalWrites(): boolean {
    return this.unverifiedModel || WRITE_FEATURES.some((feature) => this.switchable(feature));
  }

  /**
   * The owner can turn this write off and on. A write the model's own verification covers has no
   * switch; on another model one users verified keeps its switch, as before.
   */
  switchable(feature: WriteFeature): boolean {
    const state = this.writeState(feature);
    return state === "enabled" || state === "disabled" || (state === "verified" && this.unverifiedModel);
  }

  /**
   * What the identification probe found (start, catch-up, a console test of this router); a probe
   * naming no model changes nothing. `stored`: one an earlier run left, perhaps by a version that did
   * not ask for everything this one goes by.
   */
  noteProbe(probe: DeviceProbeResult | null | undefined, stored = false): void {
    if (!probe) return;
    this.noteEvidence(probe.identity.model, experimentalEvidence(probe, this.#family), probe.lteBands, lockFreqRatsOf(probe), lanSectionsOf(probe, this.#family), experimentalVerdicts(probe, this.#family), unaskedWrites(probe, this.#family, stored));
    this.noteVariant(probe.identity.model, probe.identity.variant ?? null);
  }

  /** An ordinary read showed what this write goes by, which the identification of the current model had left open. It only ever opens one. */
  noteShown(feature: WriteFeature): void {
    const capability = this.#capability;
    if (!capability || capability.model !== this.current?.model || !capability.unasked.has(feature)) return;
    this.#capability = {
      ...capability,
      evidence: { ...capability.evidence, [feature]: true },
      verdicts: { ...capability.verdicts, [feature]: "supported" },
      unasked: new Set([...capability.unasked].filter((other) => other !== feature)),
    };
  }

  /**
   * The form of its brand's interface the router's driver found it speaking (`null`: the brand's own),
   * for the model it reported with it: what it reads and may write goes by it. No model, no change.
   */
  noteVariant(model: string | null | undefined, variant: string | null): void {
    const name = sighting(model, null)?.model;
    if (name) this.#variant = { model: name, name: variant };
  }

  /**
   * The form of its brand's interface the router speaks (`null`: the brand's own): the one its driver
   * reported for the current model, else the one the model is on record with.
   */
  get variant(): string | null {
    const current = this.current;
    if (!current) return null;
    return routerVariant(this.#family, this.#variant?.model === current.model ? this.#variant.name : undefined, current.model);
  }

  /**
   * What a probe of `model` showed of the generic writes, and the LTE bands it advertised (the online
   * demo hands over the identification its seed carries this way); no model, no change.
   */
  noteEvidence(
    model: string | null | undefined,
    evidence: Readonly<Partial<Record<WriteFeature, boolean>>>,
    lteBands: ReadonlyArray<number> | null,
    lockRats: ReadonlyArray<"LTE" | "NR"> = [],
    lan: readonly LanSection[] = [],
    verdicts: Readonly<Partial<Record<WriteFeature, EndpointState>>> = {},
    unasked: ReadonlyArray<WriteFeature> = []
  ): void {
    const name = sighting(model, null)?.model;
    if (!name) return;
    this.#capability = { model: name, lan: [...lan], evidence: { ...evidence }, verdicts: { ...verdicts }, lteBands: lteBands ? [...lteBands] : null, lockRats: [...lockRats], unasked: new Set(unasked) };
  }

  /**
   * The writes the owner turned off (the console's store hands them over at start and after every
   * change). Each names its model: one made for another model says nothing about this router.
   */
  setDisabledWrites(disabled: ReadonlyArray<DisabledWriteRef>): void {
    const previous = this.#disabled;
    this.#disabled = disabled.map(({ model, feature }) => ({ model, feature }));
    for (const { model, feature } of this.#disabled) {
      if (model === this.current?.model && !previous.some(old => old.model === model && old.feature === feature)) this.onWriteDisabled?.(feature);
    }
  }

  disabledByOwner(feature: WriteFeature): boolean {
    const model = this.current?.model;
    return this.#disabled.some(d => d.model === model && d.feature === feature);
  }

  /** The security switches users verified on the current model where they verified only some (`null`: all, none, or a verified model). */
  get verifiedSwitches(): SecuritySwitch[] | null {
    const current = this.current;
    if (!current || isVerifiedModel(current.model)) return null;
    const some = verifiedSwitches(this.#family, current.model, this.#verifiedFeatures);
    return some.length > 0 && some.length < SECURITY_SWITCHES.length ? some : null;
  }

  /**
   * What a write feature is on this router. With `switches` (the ones a change of the security switches
   * is about), what that change is: verified only when each of them is. Without, the feature as a whole.
   */
  writeState(feature: WriteFeature, switches?: ReadonlyArray<SecuritySwitch>): WriteFeatureState {
    const current = this.current;
    if (!current) return "unknown";
    // First what is on record as verified on a verified model: it needs no evidence and no switch turns
    // it off. A write its verification does not cover goes on by the same rule as on any other model
    if (isVerifiedModel(current.model) && verificationCovers(this.#family, current.model, feature, this.#verifiedFeatures)) return "verified";
    // Only what FengSui implements for its family (in the form of the interface it speaks): a driver's
    // writes, or on a HiLink model the shared ones
    if (!familyCapabilities(this.#family, this.variant).writes.includes(feature)) return "not_implemented";
    // A write whose brand names a sign for it (HiLink's generic writes) opens once the identification
    // probe showed that sign; one users verified (on a router of any brand: VERIFIED_FEATURES) needs none
    const usersVerified = isVerifiedFeature(this.#family, current.model, feature, "write", this.#verifiedFeatures, switches);
    if (ROUTER_FAMILY_FACTS[this.#family].probe?.[feature] !== undefined && !usersVerified) {
      const capability = this.#capability?.model === current.model ? this.#capability : null;
      // This model was never identified, or before an upgrade by a version that did not ask, or while its
      // device list was empty: whether the router has it is not known yet
      if (capability === null || capability.unasked.has(feature)) return "unknown";
      if (capability.evidence[feature] !== true) return "unsupported";
    }
    // Open by default; its owner's "off" for this model wins, over a write users verified too
    if (this.disabledByOwner(feature)) return "disabled";
    return usersVerified ? "verified" : "enabled";
  }

  /**
   * Why `writeState` says what it says, for whoever explains it (the console, the device report, an AI
   * agent). It is worked out from the state and never changes it.
   */
  writeReason(feature: WriteFeature): WriteReason {
    const state = this.writeState(feature);
    const current = this.current;
    if (!current || state === "unknown") return "unknown";
    if (state === "verified" || state === "enabled") return "open";
    if (state === "disabled") return "disabled";
    if (isUnsupportedFeature(this.#family, current.model, feature)) return "unsupported";
    if (state === "not_implemented") return "not_implemented";
    return this.#capability?.model === current.model && this.#capability.verdicts[feature] === "unsupported" ? "unsupported" : "insufficient";
  }

  /**
   * Whether the gate lets a write through. A write goes by its feature, with one exception: taking a
   * lock off is open to whoever may put one on. Where the band lock is off or not on this router but
   * the cell lock is open, an unlock is not refused for the band lock's sake: a lock nobody may undo
   * is worse than either write. With both closed it is refused, as turned off when either lock was.
   */
  actionAccess(action: ControlAction, switches?: ReadonlyArray<SecuritySwitch>): FeatureWriteAccess {
    const access = this.writeAccess(CONTROL_FEATURES[action], switches);
    if (!gateRefuses(access) || !UNLOCK_ACTIONS.has(action)) return access;
    // A model is known here (the band lock was refused for it), so the cell lock's answer is one too
    const cell = this.writeAccess("cellLock");
    if (!gateRefuses(cell)) return cell;
    return access === "disabled" || cell === "disabled" ? "disabled" : "unavailable";
  }

  /**
   * Why a write is not offered to a person (`null`: it is): the gate refuses it, or the router's model
   * is known but not yet whether it has what the write needs, so it would be refused as not identified.
   * With no model known at all it is offered: the write reads the model in its own session.
   */
  refusal(action: ControlAction): "disabled" | "unavailable" | "unknown" | null {
    const access = this.actionAccess(action);
    if (gateRefuses(access)) return access;
    return access === "unknown" && this.current !== null ? "unknown" : null;
  }

  writeAccess(feature: WriteFeature, switches?: ReadonlyArray<SecuritySwitch>): FeatureWriteAccess {
    const state = this.writeState(feature, switches);
    if (state === "unknown") return "unknown";
    if (state === "verified") return "allowed";
    if (state === "enabled") return "experimental";
    return state === "disabled" ? "disabled" : "unavailable";
  }

  /** LTE bands a generic band lock may use on the current model (`null`: a verified model, or none advertised). */
  get experimentalLteBands(): number[] | null {
    const current = this.current;
    if (!current || !this.unverifiedModel || this.#capability?.model !== current.model) return null;
    return this.#capability.lteBands ? [...this.#capability.lteBands] : null;
  }

  /** The sides of `net/lock-freq` a generic lock may write on the current model (`null`: a verified model, or no probe of it). */
  get experimentalLockRats(): Array<"LTE" | "NR"> | null {
    const current = this.current;
    if (!current || !this.unverifiedModel || this.#capability?.model !== current.model) return null;
    return [...this.#capability.lockRats];
  }

  /** The model's verification does not cover this read section: what the router answers decides. */
  #readByAnswer(section: ReadSection): boolean {
    const current = this.current;
    if (!current) return false;
    if (this.unverifiedModel) return true;
    const feature = sectionFeature(section);
    return feature !== null && !verificationCovers(this.#family, current.model, feature, this.#verifiedFeatures);
  }

  /**
   * What the router answered for a read section its model's verification does not cover: `null` when it
   * provided it, its error code (or `null` too, with `available: false`) when not. Returns `true` when
   * that changed what is known; for any other section only the time of the read is kept.
   */
  noteRead(section: ReadSection, outcome: { available: true } | { available: false; code: string | null }, nowMs: number = Date.now()): boolean {
    const current = this.current;
    if (outcome.available) this.#readAt = { family: this.#family, model: current?.model ?? null, at: { ...this.#readTimes(), [section]: new Date(nowMs).toISOString() } };
    // Before any model is known only a read that worked is kept, for the model identified next
    if (!current) {
      if (outcome.available) this.#pending[section] = { state: "available", code: null };
      return false;
    }
    if (!this.#readByAnswer(section)) return false;
    if (this.#reads?.model !== current.model) this.#reads = { model: current.model, reads: {} };
    const next: ReadCapability = outcome.available ? { state: "available", code: null } : { state: "unavailable", code: outcome.code };
    const before = this.#reads.reads[section];
    this.#reads.reads[section] = next;
    return before?.state !== next.state || before.code !== next.code;
  }

  /** The read times that belong to the router in use: another brand or model starts over. */
  #readTimes(): Partial<Record<ReadSection, string>> {
    const kept = this.#readAt;
    return kept && kept.family === this.#family && (kept.model === null || kept.model === (this.current?.model ?? null)) ? kept.at : {};
  }

  readState(section: ReadSection): ReadCapability {
    // A driver family reads the sections it documents (in the form of the interface the router speaks); the others are not on it
    const feature = sectionFeature(section);
    if (isDriverFamily(this.#family) && (feature === null || !familyCapabilities(this.#family, this.variant).reads.includes(feature))) {
      return { state: "unavailable", code: null };
    }
    const current = this.current;
    if (!current) return { state: "unknown", code: null };
    if (!this.#readByAnswer(section)) return { state: "verified", code: null };
    const known = this.#reads?.model === current.model ? this.#reads.reads[section] : undefined;
    return known ? { ...known } : { state: "unknown", code: null };
  }

  /** The background sweeps leave out a section this model does not provide; a read someone asks for still tries. */
  skips(section: ReadSection): boolean {
    return this.readState(section).state === "unavailable";
  }

  /** What to store with the identification (`null`: nothing learnt). */
  get readRecord(): ReadRecord | null {
    return this.#reads ? { model: this.#reads.model, reads: { ...this.#reads.reads } } : null;
  }

  /** The record an earlier run stored; it only counts while the model is the same. */
  restoreReads(record: unknown): void {
    this.#reads = isReadRecord(record) ? { model: record.model, reads: { ...record.reads } } : null;
  }

  get lanSections(): LanSection[] {
    if (!this.confirmed || this.driverFamily) return [];
    const model = this.current?.model ?? "";
    const probed = this.#capability?.model === model ? this.#capability.lan : [];
    if (this.generic) return [...probed];
    // A verified model: the sections verified on it, and those its identification found
    return (Object.keys(ROUTER_FAMILY_FACTS[this.#family].lan ?? {}) as LanSection[]).filter(
      (section) => probed.includes(section) || verificationCovers(this.#family, model, lanSectionFeature(section), this.#verifiedFeatures)
    );
  }

  snapshot(): DeviceAccessSnapshot {
    const current = this.current;
    const switches = this.verifiedSwitches;
    return {
      family: this.#family,
      model: current ? modelLabel(current.model) : null,
      verification: deviceVerification(current?.model ?? null, current?.softwareVersion ?? null, this.#family, this.#verifiedFeatures, this.variant),
      confirmed: this.confirmed,
      writes: this.writes,
      reads: Object.fromEntries(READ_SECTIONS.map((section) => [section, this.readState(section)])) as Record<ReadSection, ReadCapability>,
      features: Object.fromEntries(WRITE_FEATURES.map((feature) => [feature, this.writeState(feature)])) as Record<WriteFeature, WriteFeatureState>,
      writeReasons: Object.fromEntries(WRITE_FEATURES.map((feature) => [feature, this.writeReason(feature)])) as Record<WriteFeature, WriteReason>,
      ...(switches ? { verifiedSwitches: switches } : {}),
      readAtIso: { ...this.#readTimes() },
      lteBands: this.experimentalLteBands,
      lockRats: this.experimentalLockRats,
      ...(this.lanSections.length ? { lanSections: this.lanSections } : {}),
    };
  }
}
