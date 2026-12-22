/**
 * What is known of a write after the router took it (no I/O, no dependency: the daemon, the console
 * and the live demo go by the same rules). Three things are kept apart, and none stands in for another:
 *
 * 1. the router accepted the request (the record exists at all);
 * 2. a reading taken after it (`state` and `observed` for a setting, the polls for a redial);
 * 3. what it did for the devices on the network, which FengSui does not measure and never claims.
 */

/** The settings whose writes are followed: the H168-383 answers them with an "OK" that promises nothing. */
export type WatchedSetting = "mloEnable" | "dbhoEnable" | "antennaMode" | "mobileDataEnabled";
/** A switch, or the antenna mode by its name. */
export type SettingValue = boolean | string;

/**
 * What the readings since the router accepted the write say of the setting:
 * - `unread`: none yet, so nothing is known (`missedRead`: one was tried and brought nothing);
 * - `confirmed`: the newest one has the value asked for;
 * - `unchanged`: the newest one still has the value from before the write. Why is not known;
 * - `differs`: the newest one has another value, or it is not known what the setting was before;
 * - `changed_later`: one had the value asked for, a newer one no longer has it.
 */
export type SettingWriteState = "unread" | "confirmed" | "unchanged" | "differs" | "changed_later";

/** `S`: the setting it is about (data roaming is read with the cellular settings, not with those the records above go with). */
export interface SettingWrite<S extends string = WatchedSetting> {
  setting: S;
  requested: SettingValue;
  /** The last value read before the write (`null`: none was). */
  before: SettingValue | null;
  acceptedAtIso: string;
  acceptedAtMs: number;
  state: SettingWriteState;
  /** The newest value read since, and when. */
  observed: SettingValue | null;
  observedAtMs: number | null;
  /**
   * The newest attempt to read since brought nothing: it `failed`, or was `skipped` (someone is on the
   * router's own page, the connection is paused, or the router does not answer this read).
   */
  missedRead?: "failed" | "skipped";
  /** Someone else was logged in to the router between the write and its first reading, and may have changed the setting too. */
  otherSession?: true;
}

/** How long after a write its record still goes with the settings, once a reading has judged it. */
export const SETTING_WRITE_SHOWN_MS = 15 * 60_000;

export function acceptedWrite<S extends string>(setting: S, requested: SettingValue, before: SettingValue | null, atMs: number): SettingWrite<S> {
  return { setting, requested, before, acceptedAtIso: new Date(atMs).toISOString(), acceptedAtMs: atMs, state: "unread", observed: null, observedAtMs: null };
}

/** The record after a reading that began once the router had accepted the write. */
export function observeSetting<S extends string>(write: SettingWrite<S>, value: SettingValue, atMs: number): SettingWrite<S> {
  const { missedRead: _missed, ...rest } = write;
  const held = write.state === "confirmed" || write.state === "changed_later";
  const state: SettingWriteState = value === write.requested ? "confirmed" : held ? "changed_later" : value === write.before ? "unchanged" : "differs";
  return { ...rest, state, observed: value, observedAtMs: atMs };
}

/** A judged record is dropped from the readings that come long after its write; an unread one waits for a reading. */
export function settingWriteOver(write: SettingWrite, atMs: number): boolean {
  return write.state !== "unread" && atMs - write.acceptedAtMs > SETTING_WRITE_SHOWN_MS;
}

/** What a poll says of the mobile connection. */
export interface LinkSample {
  atMs: number;
  wan: "up" | "down" | "unknown";
  /** When the connection now up began, by the router's own timer (`null`: down, or it gives none). */
  sessionStartMs: number | null;
}

/**
 * - `watching`: too early to say;
 * - `observed`: a poll saw the connection go down, or a new one that began after the request;
 * - `unconfirmed`: neither was seen in time (`reason`). It does not say that nothing happened.
 */
export type RedialEffect = "watching" | "observed" | "unconfirmed";

/**
 * - `still_connected`: every poll found the connection up, and its timer running on from before;
 * - `no_sample`: no poll got through;
 * - `no_evidence`: polls got through, but the router does not say enough to tell;
 * - `other_change`: another change that can cut the connection, or start its timer over, was made meanwhile.
 */
export type RedialReason = "still_connected" | "no_sample" | "no_evidence" | "other_change";

/** A redial the router accepted, and what the regular polls have seen since. The public address plays no part in it. */
export interface RedialStatus {
  source: "request" | "self_heal";
  requestedAtIso: string;
  requestedAtMs: number;
  /** The last poll before the request, unless it was too old to go by. */
  before: LinkSample | null;
  samples: number;
  lastSampleAtMs: number | null;
  /** `already_down`: the connection was down before the request, so finding it down proves nothing. */
  interruption: "seen" | "not_seen" | "already_down" | "unknown";
  /** A connection that began after the request, by the router's own timer. */
  newSession: "seen" | "not_seen" | "unknown";
  /** The connection in the newest poll. */
  wan: "up" | "down" | "unknown";
  /** The first poll that found the connection up again (it was down, or it is a new one). */
  recoveredAtMs: number | null;
  otherChange?: true;
  effect: RedialEffect;
  reason?: RedialReason;
}

/** How long the polls after a redial may show its effect before it counts as unconfirmed. */
export const REDIAL_WINDOW_MS = 120_000;
/** How long the result goes with the telemetry. */
export const REDIAL_SHOWN_MS = 15 * 60_000;
/** Allowance for the router's timer (whole seconds, read somewhere inside a poll). */
const TIMER_SLACK_MS = 10_000;
/** A poll older than this says nothing of the connection right before the request. */
const BEFORE_MAX_AGE_MS = 60_000;

export function acceptedRedial(source: RedialStatus["source"], requestedAtMs: number, before: LinkSample | null): RedialStatus {
  const known = before !== null && before.atMs <= requestedAtMs && requestedAtMs - before.atMs <= BEFORE_MAX_AGE_MS ? before : null;
  return {
    source,
    requestedAtIso: new Date(requestedAtMs).toISOString(),
    requestedAtMs,
    before: known,
    samples: 0,
    lastSampleAtMs: null,
    interruption: known?.wan === "down" ? "already_down" : "unknown",
    newSession: "unknown",
    wan: "unknown",
    recoveredAtMs: null,
    effect: "watching",
  };
}

/** The status after one more poll. One from before the request, or not newer than the last one, changes nothing. */
export function observeRedial(status: RedialStatus, sample: LinkSample): RedialStatus {
  if (sample.atMs <= status.requestedAtMs || sample.atMs <= (status.lastSampleAtMs ?? 0)) return status;
  const inWindow = sample.atMs - status.requestedAtMs <= REDIAL_WINDOW_MS;
  const next: RedialStatus = { ...status, samples: status.samples + 1, lastSampleAtMs: sample.atMs, wan: sample.wan };
  if (sample.wan === "down") {
    // Only a connection seen up before can be seen to go down
    const wasUp = status.wan === "unknown" ? status.before?.wan === "up" || status.interruption === "not_seen" : status.wan === "up";
    if (inWindow && wasUp) next.interruption = "seen";
  } else if (sample.wan === "up") {
    // Up now after a poll that found it down is no "never went down", whatever was known before the request
    if (status.interruption === "unknown" && (status.wan === "up" || (status.before?.wan === "up" && status.wan !== "down"))) next.interruption = "not_seen";
    const start = sample.sessionStartMs;
    if (start !== null && status.newSession !== "seen") {
      const earlier = status.before?.sessionStartMs ?? null;
      // A late poll still tells: the connection it finds must have begun right after the request
      const fresh = start >= status.requestedAtMs - TIMER_SLACK_MS && (earlier === null || start - earlier > TIMER_SLACK_MS);
      // One that began much later hides what the redial did: it adds nothing either way
      if (start <= status.requestedAtMs + REDIAL_WINDOW_MS) next.newSession = fresh ? "seen" : "not_seen";
    }
    if (next.recoveredAtMs === null && (status.wan === "down" || next.interruption === "seen" || next.interruption === "already_down" || next.newSession === "seen")) next.recoveredAtMs = sample.atMs;
  }
  return settleRedial(next, sample.atMs);
}

/** Another change that can cut the connection or start its timer over: what is seen from now on is not put down to the redial. */
export function disturbRedial(status: RedialStatus): RedialStatus {
  return status.effect === "watching" ? { ...status, otherChange: true } : status;
}

/** The effect as of `nowMs`: a watch nobody could decide ends unconfirmed, also when no poll came at all. */
export function settleRedial(status: RedialStatus, nowMs: number): RedialStatus {
  if (status.effect === "observed" || status.reason === "other_change") return status;
  const seen = status.interruption === "seen" || status.newSession === "seen";
  if (seen && !status.otherChange) {
    const { reason: _reason, ...rest } = status;
    return { ...rest, effect: "observed" };
  }
  if (!seen && nowMs - status.requestedAtMs < REDIAL_WINDOW_MS) return status;
  const reason: RedialReason = status.otherChange ? "other_change"
    : status.samples === 0 ? "no_sample"
    : status.interruption === "not_seen" && status.newSession === "not_seen" && status.wan === "up" ? "still_connected"
    : "no_evidence";
  return status.effect === "unconfirmed" && status.reason === reason ? status : { ...status, effect: "unconfirmed", reason };
}

// ── Records read back from the stored state ──────────────────────────────────

const isTime = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isTimeOrNull = (value: unknown): boolean => value === null || isTime(value);
const isValueOrNull = (value: unknown): boolean => value === null || typeof value === "boolean" || typeof value === "string";
const isOneOf = (value: unknown, names: ReadonlyArray<string>): boolean => typeof value === "string" && names.includes(value);
const WATCHED: ReadonlyArray<WatchedSetting> = ["mloEnable", "dbhoEnable", "antennaMode", "mobileDataEnabled"];
const WRITE_STATES: ReadonlyArray<SettingWriteState> = ["unread", "confirmed", "unchanged", "differs", "changed_later"];
const LINKS: ReadonlyArray<LinkSample["wan"]> = ["up", "down", "unknown"];

function isStoredWrite(value: unknown): value is SettingWrite {
  if (typeof value !== "object" || value === null) return false;
  const w = value as Partial<Record<keyof SettingWrite, unknown>>;
  return isOneOf(w.setting, WATCHED) && isOneOf(w.state, WRITE_STATES) && typeof w.acceptedAtIso === "string" && isTime(w.acceptedAtMs) &&
    w.requested !== null && isValueOrNull(w.requested) && isValueOrNull(w.before) && isValueOrNull(w.observed) && isTimeOrNull(w.observedAtMs) &&
    (w.missedRead === undefined || isOneOf(w.missedRead, ["failed", "skipped"])) && (w.otherSession === undefined || w.otherSession === true);
}

/** The write records in a stored snapshot; one that is not in this shape counts as no record. */
export function storedWrites(value: unknown): SettingWrite[] {
  return Array.isArray(value) ? value.filter(isStoredWrite) : [];
}

function isStoredSample(value: unknown): value is LinkSample {
  if (typeof value !== "object" || value === null) return false;
  const s = value as Partial<Record<keyof LinkSample, unknown>>;
  return isTime(s.atMs) && isOneOf(s.wan, LINKS) && isTimeOrNull(s.sessionStartMs);
}

/** The redial in a stored snapshot (`null`: none, or not in this shape). */
export function storedRedial(value: unknown): RedialStatus | null {
  if (typeof value !== "object" || value === null) return null;
  const r = value as Partial<Record<keyof RedialStatus, unknown>>;
  const known = isOneOf(r.source, ["request", "self_heal"]) && typeof r.requestedAtIso === "string" && isTime(r.requestedAtMs) &&
    (r.before === null || isStoredSample(r.before)) && isTime(r.samples) && isTimeOrNull(r.lastSampleAtMs) && isTimeOrNull(r.recoveredAtMs) &&
    isOneOf(r.interruption, ["seen", "not_seen", "already_down", "unknown"]) && isOneOf(r.newSession, ["seen", "not_seen", "unknown"]) && isOneOf(r.wan, LINKS) &&
    isOneOf(r.effect, ["watching", "observed", "unconfirmed"]) && (r.otherChange === undefined || r.otherChange === true) &&
    (r.reason === undefined || isOneOf(r.reason, ["still_connected", "no_sample", "no_evidence", "other_change"]));
  return known ? (value as RedialStatus) : null;
}
