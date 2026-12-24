import type {
  AccessControlEndpointResponse,
  AccessControlSnapshot,
  AccessGuardInfo,
  AlertEventRecord,
  AntennaModeName,
  AvoidanceBroadcastPayload,
  GlobalTelemetrySnapshot,
  LockVerification,
  NeighborScanSnapshot,
  PersistedLockState,
  RouterSettingsSnapshot,
  SchedulerStatusSnapshot,
  SettingWrite,
  SmsStatusSnapshot,
  TerminalTopologySnapshot,
  TimeSeriesBucketPoint,
} from "../../../src/api-contract.ts";
import type { SelfHealStatus } from "../../../src/self-heal-status.ts";
import type { SseEvent, SseStatus } from "./sse.ts";

/**
 * Dashboard state and the pure reducer that folds `/api/events` frames into it. Views subscribe to
 * topics and re-render only their slice; nothing here touches the DOM.
 */

export interface LiveSample {
  tsMs: number;
  downloadBps: number | null;
  uploadBps: number | null;
}

export interface AppState {
  routerEpoch: number;
  settingsEpoch: number;
  historyRevision: string | null;
  sse: SseStatus;
  scheduler: SchedulerStatusSnapshot | null;
  /** What WAN self-healing will do next (from `GET /api/session/status`, "scheduler" topic). */
  selfHeal: SelfHealStatus | null;
  avoidance: AvoidanceBroadcastPayload | null;
  telemetry: GlobalTelemetrySnapshot | null;
  lockState: PersistedLockState | null;
  lockVerification: LockVerification | null;
  neighbors: NeighborScanSnapshot | null;
  topology: TerminalTopologySnapshot | null;
  settings: RouterSettingsSnapshot | null;
  /** Wi-Fi MAC filter and internet time rules (`GET /api/access-control`, then `access-control` frames). */
  accessControl: AccessControlSnapshot | null;
  /** Devices this browser may not cut off (FengSui's host, this device), from `GET /api/access-control`. */
  accessGuard: AccessGuardInfo | null;
  /** `null` until known; the daemon sends `hello.sms = null` when SMS is disabled. */
  sms: SmsStatusSnapshot | null;
  smsEnabled: boolean;
  /** Oldest first, at most `MAX_ALERTS`. */
  alerts: AlertEventRecord[];
  /** Live throughput ring from `speed` frames, oldest first. */
  live: LiveSample[];
  /** Bumped by SMS events so the messaging views refetch (the payloads are deltas, not lists). */
  smsRevision: number;
  contactsRevision: number;
}

export type Topic =
  | "sse"
  | "scheduler"
  | "telemetry"
  | "locks"
  | "neighbors"
  | "topology"
  | "settings"
  | "accessControl"
  | "sms"
  | "smsMessages"
  | "contacts"
  | "alerts"
  | "history"
  | "live";

export const MAX_ALERTS = 100;
/** One hour of 5 s samples. */
export const LIVE_CAPACITY = 720;

export function initialState(): AppState {
  return {
    sse: { state: "stopped", attempt: 0, nextRetryAtMs: null, downSinceMs: null },
    scheduler: null,
    routerEpoch: 0,
    settingsEpoch: 0,
    historyRevision: null,
    selfHeal: null,
    avoidance: null,
    telemetry: null,
    lockState: null,
    lockVerification: null,
    neighbors: null,
    topology: null,
    settings: null,
    accessControl: null,
    accessGuard: null,
    sms: null,
    smsEnabled: true,
    alerts: [],
    live: [],
    smsRevision: 0,
    contactsRevision: 0,
  };
}

export function appendLive(live: ReadonlyArray<LiveSample>, sample: LiveSample, capacity = LIVE_CAPACITY): LiveSample[] {
  const last = live[live.length - 1];
  // Out-of-order or duplicate ticks (manual refresh racing the poll) would fold the curve back
  if (last && sample.tsMs <= last.tsMs) return [...live];
  const next = live.length >= capacity ? live.slice(live.length - capacity + 1) : [...live];
  next.push(sample);
  return next;
}

/**
 * Prepend the daemon's recent 5 s history to the live ring so the live chart is not blank after a
 * page load. Only buckets that closed before the first live sample are taken, so a bucket never
 * duplicates a frame the SSE stream already delivered.
 */
export function seedLive(
  live: ReadonlyArray<LiveSample>,
  history: ReadonlyArray<Pick<TimeSeriesBucketPoint, "tsMs" | "dlAvgBps" | "ulAvgBps">>,
  bucketMs: number,
  capacity = LIVE_CAPACITY
): LiveSample[] {
  const firstLiveMs = live[0]?.tsMs ?? Number.POSITIVE_INFINITY;
  const seeded: LiveSample[] = [];
  for (const point of [...history].sort((a, b) => a.tsMs - b.tsMs)) {
    if (point.tsMs + bucketMs > firstLiveMs || point.tsMs === seeded.at(-1)?.tsMs) continue;
    if (!seeded.length && point.dlAvgBps === null && point.ulAvgBps === null) continue;
    seeded.push({ tsMs: point.tsMs, downloadBps: point.dlAvgBps, uploadBps: point.ulAvgBps });
  }
  const merged = [...seeded, ...live];
  return merged.length > capacity ? merged.slice(merged.length - capacity) : merged;
}

export function mergeAlerts(current: ReadonlyArray<AlertEventRecord>, incoming: ReadonlyArray<AlertEventRecord>): AlertEventRecord[] {
  const byId = new Map<string, AlertEventRecord>();
  for (const alert of [...current, ...incoming]) byId.set(alert.id, alert);
  return [...byId.values()].sort((a, b) => a.tsIso.localeCompare(b.tsIso)).slice(-MAX_ALERTS);
}

export interface Reduction {
  patch: Partial<AppState>;
  topics: Topic[];
}

/** A reconnect sends the last snapshot without a speed frame. Normal
 * polls send speed first. Never reinsert the same sample after a clear. */
function liveFromTelemetry(state: Readonly<AppState>, snapshot: GlobalTelemetrySnapshot | null): LiveSample[] | null {
  if (!snapshot || !Number.isFinite(snapshot.capturedAtMs)) return null;
  const tsMs = snapshot.capturedAtMs;
  const previous = state.live.at(-1)?.tsMs ?? state.telemetry?.capturedAtMs;
  if (previous != null && previous >= tsMs) return null;
  const traffic = snapshot.unavailable?.includes("traffic") ? null : snapshot.traffic;
  return appendLive(state.live, {
    tsMs,
    downloadBps: traffic?.unreportedRates?.includes("download") ? null : traffic?.downloadBps ?? null,
    uploadBps: traffic?.unreportedRates?.includes("upload") ? null : traffic?.uploadBps ?? null,
  });
}

/** Fold one SSE frame into state. Side effects (toasts, notifications) stay in the UI layer. */
export function reduceSseEvent(state: Readonly<AppState>, event: SseEvent): Reduction {
  // A read can overtake an ordered series of pushes. Replaying a table
  // we already moved past would discard drafts on the current revision.
  if (event.name === "access-control" || event.name === "topology" || event.name === "settings") {
    const current = state[event.name === "access-control" ? "accessControl" : event.name];
    if (current?.routerRevision && current.routerRevision === event.data.routerRevision && current.capturedAtMs > event.data.capturedAtMs) {
      return { patch: {}, topics: [] };
    }
  }
  switch (event.name) {
    case "hello": {
      const d = event.data;
      const missed = state.historyRevision !== null && (!d.historyRevision || state.historyRevision !== d.historyRevision);
      const live = missed ? [] : liveFromTelemetry(state, d.telemetry);
      return {
        patch: {
          historyRevision: d.historyRevision ?? "",
          ...(live && { live }),
          scheduler: d.schedulerStatus,
          avoidance: d.avoidance,
          telemetry: d.telemetry,
          lockState: d.lockState,
          lockVerification: d.lockVerification,
          sms: d.sms,
          smsEnabled: d.sms !== null,
          smsRevision: state.smsRevision + 1,
        },
        topics: ["scheduler", "telemetry", "locks", "sms", "smsMessages", ...(missed ? ["history" as const] : []), ...(live ? ["live" as const] : [])],
      };
    }
    case "speed":
      return {
        patch: {
          live: appendLive(state.live, {
            tsMs: event.data.tsMs,
            downloadBps: event.data.unreportedRates?.includes("download") ? null : event.data.downloadBps,
            uploadBps: event.data.unreportedRates?.includes("upload") ? null : event.data.uploadBps,
          }),
        },
        topics: ["live"],
      };
    case "telemetry": {
      const live = liveFromTelemetry(state, event.data);
      return { patch: { telemetry: event.data, ...(live && { live }) }, topics: live ? ["telemetry", "live"] : ["telemetry"] };
    }
    case "neighbors":
      return { patch: { neighbors: event.data }, topics: ["neighbors"] };
    case "topology":
      return { patch: { topology: event.data }, topics: ["topology"] };
    case "settings":
      return { patch: { settings: event.data }, topics: ["settings"] };
    case "settings:invalidated":
      return { patch: { settings: null, settingsEpoch: state.settingsEpoch + 1 }, topics: ["settings"] };
    case "history:changed":
      return {
        patch: { historyRevision: event.data.historyRevision ?? "", ...(event.data.clearLive ? { live: [] } : {}) },
        topics: event.data.clearLive ? ["history", "live"] : ["history"],
      };
    case "router:changed":
      return {
        patch: {
          routerEpoch: state.routerEpoch + 1, live: [], telemetry: null, topology: null, neighbors: null,
          settings: null, accessControl: null, accessGuard: null, lockState: null, lockVerification: null, selfHeal: null,
        },
        topics: ["live", "telemetry", "topology", "neighbors", "settings", "accessControl", "locks", "scheduler"],
      };
    case "access-control":
      return { patch: { accessControl: event.data }, topics: ["accessControl"] };
    case "session:avoidance": {
      const scheduler = state.scheduler ? { ...state.scheduler, avoidance: event.data } : null;
      return { patch: { avoidance: event.data, scheduler }, topics: ["scheduler"] };
    }
    case "session:pause": {
      // The pause shows in the status at once; the mode follows with the next status
      const scheduler = state.scheduler ? { ...state.scheduler, pause: event.data, mode: event.data.active ? ("paused" as const) : state.scheduler.mode === "paused" ? ("idle" as const) : state.scheduler.mode } : null;
      return { patch: { scheduler }, topics: ["scheduler"] };
    }
    case "control:applied":
      return event.data.lockState ? { patch: { lockState: event.data.lockState, lockVerification: null }, topics: ["locks"] } : { patch: {}, topics: [] };
    case "alert":
      return { patch: { alerts: mergeAlerts(state.alerts, [event.data]) }, topics: ["alerts"] };
    case "sms:status":
      return { patch: { sms: event.data, smsEnabled: true }, topics: ["sms"] };
    case "sms:new":
    case "sms:sent":
    case "sms:updated":
    case "sms:sync":
      return { patch: { smsRevision: state.smsRevision + 1 }, topics: ["smsMessages"] };
    case "contacts:updated":
      return { patch: { contactsRevision: state.contactsRevision + 1 }, topics: ["contacts", "smsMessages"] };
  }
}

/** The AI agent test's newest reminder among the alerts (the alerts panel marks it read when it shows it). */
export function latestAgentTestReminder(alerts: ReadonlyArray<AlertEventRecord>): AlertEventRecord | null {
  let latest: AlertEventRecord | null = null;
  for (const alert of alerts) if (alert.code === "AGENT_TEST_STILL_ON" && (latest === null || alert.tsIso >= latest.tsIso)) latest = alert;
  return latest;
}

/** Bell badge: warnings and criticals newer than the last look at the alerts panel (`seenAtIso`); info never counts. */
export function unseenAlertCount(alerts: ReadonlyArray<AlertEventRecord>, seenAtIso: string): number {
  return alerts.filter((alert) => alert.severity !== "info" && alert.tsIso > seenAtIso).length;
}

/** Unread badge: the mirror's count, or the router's while new messages wait for a sync. */
export function unreadBadgeCount(sms: SmsStatusSnapshot | null): number {
  if (!sms) return 0;
  return Math.max(sms.mirror.unreadTotal, sms.unreadOnCpe ?? 0);
}

function withSetting(settings: RouterSettingsSnapshot, setting: SettingWrite["setting"], value: SettingWrite["requested"]): RouterSettingsSnapshot {
  if (setting === "antennaMode") {
    // The router's code for the mode comes with the next read
    return typeof value === "string" ? { ...settings, antenna: { ...settings.antenna, mode: value as AntennaModeName } } : settings;
  }
  if (typeof value !== "boolean") return settings;
  return setting === "mobileDataEnabled" ? { ...settings, mobileDataEnabled: value } : { ...settings, wifi7: { ...settings.wifi7, [setting]: value } };
}

export class Store {
  #state: AppState;
  readonly #listeners = new Map<Topic, Set<() => void>>();

  constructor(state: AppState = initialState()) {
    this.#state = state;
  }

  get state(): Readonly<AppState> {
    return this.#state;
  }

  /** A manual edit can end an existing watch without a new timestamp
   * or a write event. Never pair a newer choice with a late poll's verdict. */
  syncLocks(before: Readonly<AppState>, snapshot: Pick<AppState, "lockState" | "lockVerification">): void {
    const now = this.#state;
    if (now.routerEpoch !== before.routerEpoch || now.lockState !== before.lockState || now.lockVerification !== before.lockVerification) return;
    if (!snapshot.lockState || !snapshot.lockVerification) return;
    const same = JSON.stringify(now.lockState) === JSON.stringify(snapshot.lockState);
    const lockVerification = snapshot.lockVerification;
    if (same && JSON.stringify(now.lockVerification) === JSON.stringify(lockVerification)) return;
    this.update({ lockState: same ? now.lockState : snapshot.lockState, lockVerification }, ["locks"]);
  }

  /** The list and the caller's protection have independent lifetimes.
   * Keep a valid list reply after a topology push, but let the new
   * device snapshot's own cache read determine who is protected. */
  loadAccess(before: Readonly<AppState>, { accessControl, guard }: Pick<AccessControlEndpointResponse, "accessControl" | "guard">): void {
    if (before.routerEpoch !== this.#state.routerEpoch) return;
    this.update({ accessControl, ...(before.topology === this.#state.topology && { accessGuard: guard }) }, ["accessControl"]);
  }

  /**
   * A write's reply, where the event stream did not bring its record already. The settings shown stay
   * the last ones read from the router; the record says what was asked for. A reply that comes after a
   * newer write or a newer reading, or for another router, changes nothing.
   */
  noteSettingWrites(before: Readonly<AppState>, writes: ReadonlyArray<SettingWrite>): void {
    const { settings, routerEpoch, settingsEpoch } = this.#state;
    if (!settings || routerEpoch !== before.routerEpoch || settingsEpoch !== before.settingsEpoch) return;
    let next = settings;
    for (const write of writes) {
      const known = next.writes?.find((w) => w.setting === write.setting);
      if ((known && known.acceptedAtMs >= write.acceptedAtMs) || next.capturedAtMs > write.acceptedAtMs) continue;
      next = { ...next, writes: [...(next.writes ?? []).filter((w) => w.setting !== write.setting), write] };
      const read = write.observed ?? write.before;
      if (read !== null) next = withSetting(next, write.setting, read);
    }
    if (next !== settings) this.update({ settings: next }, ["settings"]);
  }

  /** Merge a batch of cached reads once. A push received in flight takes
   * priority, then the newest capture. Do not mix observation revisions. */
  loadSnapshots(before: Readonly<AppState>, snapshots: Partial<Pick<AppState, "topology" | "accessControl" | "accessGuard" | "settings" | "neighbors">>): void {
    const now = this.#state;
    if (now.routerEpoch !== before.routerEpoch) return;
    const fields = ["topology", "accessControl", "settings"] as const;
    // The nearby cells carry no revision: only a list drawn since the request takes priority
    const all = [...fields, "neighbors"] as const;
    const pushed = fields.find(k => now[k] !== before[k] && now[k]?.routerRevision);
    const patch = { ...snapshots };
    for (const field of all) {
      if (now[field] !== before[field] || (field === "settings" && now.settingsEpoch !== before.settingsEpoch)) delete patch[field];
    }
    const newest = fields.map(k => patch[k]).filter(item => item?.routerRevision)
      .sort((a, b) => b!.capturedAtMs - a!.capturedAtMs)[0];
    const revision = pushed ? now[pushed]?.routerRevision : newest?.routerRevision;
    for (const field of fields) {
      if (revision && patch[field] && patch[field]?.routerRevision !== revision) delete patch[field];
    }
    if (!("accessControl" in patch) || now.topology !== before.topology) delete patch.accessGuard;
    const topics: Topic[] = all.filter(k => k in patch);
    if (topics.length) this.update(patch, topics);
  }

  update(patch: Partial<AppState>, topics: ReadonlyArray<Topic>): void {
    this.#state = { ...this.#state, ...patch };
    // An empty list cache still returns a guard object. It can predate the
    // first device scan. Request current protection when the list arrives.
    if (patch.accessControl === null) this.#state.accessGuard = null;
    // A settings read is also an observation of the current router.
    // An earlier device selection must not survive a change of revision.
    const revision = patch.settings?.routerRevision ?? patch.accessControl?.routerRevision ?? patch.topology?.routerRevision;
    if (revision) {
      for (const field of ["settings", "accessControl", "topology"] as const) {
        const prior = this.#state[field]?.routerRevision;
        if (prior && prior !== revision) {
          this.#state[field] = null;
          if (field !== "settings") this.#state.accessGuard = null;
          topics = [...topics, field];
        }
      }
    }
    // A missed change event or a late HTTP reply must not pair one router's
    // device picker with a list the next router will accept.
    const { topology, accessControl } = this.#state;
    if ((patch.topology || patch.accessControl) && topology && accessControl && topology.routerRevision !== accessControl.routerRevision) {
      this.#state.accessGuard = null;
      if (patch.accessControl) {
        this.#state.topology = null;
        topics = [...topics, "topology"];
      } else {
        this.#state.accessControl = null;
        topics = [...topics, "accessControl"];
      }
    }
    const settings = this.#state.settings;
    const table = accessControl?.firewallMacFilter;
    if ((patch.settings || patch.accessControl) && settings?.firewall && accessControl && table &&
        (table.mainSwitch !== settings.firewall.mainSwitch || table.macFilterSwitch !== settings.firewall.macFilterSwitch)) {
      // A newer reading wins. With no trustworthy switch state leave
      // the list unavailable until a matching snapshot arrives.
      if (accessControl.capturedAtMs > settings.capturedAtMs) {
        // The list has a newer observation of exactly two switches.
        // Preserve the rest of the settings and their actual sample time.
        const { mainSwitch, macFilterSwitch } = table;
        this.#state.settings = mainSwitch === null || macFilterSwitch === null ? null :
          { ...settings, firewall: { ...settings.firewall, mainSwitch, macFilterSwitch } };
        topics = [...topics, "settings"];
      } else {
        this.#state.accessControl = { ...accessControl, firewallMacFilter: null };
        topics = [...topics, "accessControl"];
      }
    }
    const notified = new Set<() => void>();
    for (const topic of topics) {
      for (const listener of this.#listeners.get(topic) ?? []) {
        if (notified.has(listener)) continue;
        notified.add(listener);
        listener();
      }
    }
  }

  apply(reduction: Reduction): void {
    if (reduction.topics.length > 0) this.update(reduction.patch, reduction.topics);
  }

  subscribe(topics: Topic | ReadonlyArray<Topic>, listener: () => void): () => void {
    const list = typeof topics === "string" ? [topics] : topics;
    for (const topic of list) {
      let set = this.#listeners.get(topic);
      if (!set) {
        set = new Set();
        this.#listeners.set(topic, set);
      }
      set.add(listener);
    }
    return () => {
      for (const topic of list) this.#listeners.get(topic)?.delete(listener);
    };
  }
}
