import crypto from "node:crypto";
import net from "node:net";
import { type AccessControlSnapshot, type ListPosition, type ScheduledWrite, accessGuardFromHosts } from "./access-control.ts";
import { accessHosts, routerLabel } from "./access-state.ts";
import { completeAccessGuard, cleanDeviceName, planFirewallChange, planWifiAccessChange } from "./access-plan.ts";
import { type AccessLayer, type AccessPlan, type AccessPlanChange, checkScheduledList, invalidSchedule, nativeWindow, temporaryActive } from "./access-schedule.ts";
import { type AccessTimerState, type AccessTimerView, type SavedAccessTimer, type TimerIssue, MAX_ACCESS_STARTS, MAX_ACCESS_TIMERS, ownsAccess, restoreSlots } from "./access-timer-state.ts";
import { RouterIdentityUnavailableError } from "./control-error.ts";
import type { TerminalHostEntry } from "./cpe-domain.ts";
import { BrowserSessionYieldedError, ConnectionPausedError, DeviceWriteDisabledError, PeerDaemonStandbyError, SchedulerQueueFullError, SchedulerStoppedError } from "./scheduler.ts";
import type { EncryptedStateStore } from "./state-store.ts";

type Change = { kind: "block" | "unblock"; name: string; macAddress: string; expectedMode: AccessPlan["policy"] };
type Context = { requesterIp: string; schedule: ScheduledWrite; confirm: true };
type Connection = { key: string; available: boolean };
export interface AccessTimersOptions {
  stateStore: EncryptedStateStore;
  now?: () => number;
  /** Null while unconfirmed, paused, standing by or yielding to a browser. */
  connection(layer: AccessLayer): Connection | null;
  /** Keep concurrent manual writes out from the first read until ownership is saved. */
  prepareSchedule?(work: () => Promise<void>): Promise<void>;
  readAccess(): Promise<AccessControlSnapshot | null>;
  readHosts(): Promise<readonly TerminalHostEntry[] | null>;
  apply(layer: AccessLayer, change: Change, ctx: Context): Promise<{ changed: boolean; verified?: boolean }>;
  notify(issue: TimerIssue): void;
}

function position(job: SavedAccessTimer, applied: boolean): ListPosition {
  const blocked = (job.timing.kind !== "grant") === applied;
  const listed = (job.policy === "deny") === blocked;
  return { blocked, name: listed && job.layer === "wifi" ? job.entryName : "" };
}

function matches(a: ListPosition, b: ListPosition): boolean {
  return a.blocked === b.blocked && a.name === b.name;
}

function transition(job: SavedAccessTimer, applied: boolean): Change {
  return { kind: position(job, applied).blocked ? "block" : "unblock", macAddress: job.macAddress, name: job.entryName, expectedMode: job.policy };
}

function guardFor(hosts: readonly TerminalHostEntry[], plan: AccessPlan, requesterIp: string, extraPeer?: string, restoring = false) {
  const guard = accessGuardFromHosts(hosts, requesterIp, extraPeer);
  if (!completeAccessGuard(guard) ||
      guard.protectedDevices.some(d => d.macAddress === plan.macAddress)) invalidSchedule("Cannot protect the host and requester for this schedule");
  const target = accessHosts(hosts).get(plan.macAddress);
  if (!restoring && plan.layer === "wifi" && target?.active && !target.medium.startsWith("WIFI_")) {
    invalidSchedule("A Wi-Fi schedule needs a wireless device");
  }
  return { guard, target };
}

const desired = (job: SavedAccessTimer, now: number) => !job.ending && temporaryActive(job.timing, job.createdAt, now);
const finished = (job: SavedAccessTimer, now: number) =>
  job.ending || ("minutes" in job.timing && now >= job.createdAt + job.timing.minutes * 60_000);

/** A calendar over the existing access operations. No router session, protocol or second writer lives
 * here. All edits are serialized, including an owner's cancellation during a scheduled change. */
export class AccessTimers {
  readonly #opts: AccessTimersOptions;
  readonly #now: () => number;
  #timer: ReturnType<typeof setInterval> | null = null;
  #queue: Promise<void> = Promise.resolve();
  #busy = false;
  #stopped = false;
  #generation = 0;
  readonly #disabling = { wifi: 0, firewall: 0 };
  #unsavedHold = false;
  #failedAt: number | null = null;

  constructor(options: AccessTimersOptions) {
    this.#opts = options;
    this.#now = options.now ?? Date.now;
  }

  get #state(): AccessTimerState { return this.#opts.stateStore.getState().accessTimers; }

  list(): AccessTimerView[] {
    return this.#state.jobs.map(({ id, name, createdAt, layer, policy, macAddress, timing, applied, pending, ending, issue }) =>
      ({ id, name, createdAt, layer, policy, macAddress, timing: { ...timing }, applied, pending, ending, issue }));
  }

  #serial(run: () => Promise<void>): Promise<void> {
    const next = this.#queue.then(run);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  #save(next: AccessTimerState): Promise<void> {
    return this.#opts.stateStore.flushAsync(next);
  }

  #put(job: SavedAccessTimer, starts = this.#state.starts): Promise<void> {
    const jobs = this.#state.jobs.filter(t => t.id !== job.id);
    return this.#save({ jobs: [...jobs, job], starts });
  }

  #remove(id: string): Promise<void> {
    return this.#save({ ...this.#state, jobs: this.#state.jobs.filter(t => t.id !== id) });
  }

  async #hold(job: SavedAccessTimer, issue: TimerIssue): Promise<void> {
    if (job.issue === issue) return;
    if (issue === "disabled") return this.#pauseLayer(job.layer);
    return this.#pauseWhere(issue, saved => saved.id === job.id);
  }

  #starts(now: number): number[] { return this.#state.starts.filter(t => t > now - 3_600_000); }

  change(change: AccessPlanChange, requesterIp: string | null): Promise<void> {
    return this.#serial(async () => {
      if (this.#stopped || !requesterIp || !net.isIP(requesterIp)) invalidSchedule("Cannot identify the scheduling request");
      if (change.action === "create") {
        const run = () => this.#create(change, requesterIp);
        return this.#opts.prepareSchedule ? this.#opts.prepareSchedule(run) : run();
      }
      const job = this.#state.jobs.find(t => t.id === change.id);
      if (!job) invalidSchedule("Refresh the saved schedules");
      if (change.action === "forget" || (!job.pending && !job.applied)) return this.#remove(job.id);
      if (job.issue === "connection") invalidSchedule("This schedule belongs to another router");
      // Only a new explicit cancellation authorizes one new attempt at an
      // uncertain restore. The original edit must have been confirmed. Read
      // the live row again: if already restored, no new command is due.
      const ending = { ...job, pending: job.pending && !job.applied, issue: null, ending: true, endingPeer: requesterIp };
      await this.#put(ending);
      await this.#step(ending);
    });
  }

  async #create(plan: Extract<AccessPlanChange, { action: "create" }>, requesterIp: string): Promise<void> {
    if (this.#state.jobs.length >= MAX_ACCESS_TIMERS || this.#state.jobs.some(job => ownsAccess(job) && job.macAddress === plan.macAddress)) {
      invalidSchedule("Remove the existing schedule for this device or make room for a new one");
    }
    const connection = this.#opts.connection(plan.layer);
    if (!connection?.available) invalidSchedule("Check the connection and the write permission for this list");
    const now = this.#now();
    if (temporaryActive(plan.timing, now, now) && this.#starts(now).length >= MAX_ACCESS_STARTS) invalidSchedule("Hourly access schedule limit reached");
    const generation = this.#generation;
    const ac = await this.#opts.readAccess();
    if (plan.expectedRouter !== undefined && ac?.routerRevision !== plan.expectedRouter) invalidSchedule("The router changed. Refresh access control.");
    const hosts = ac && await this.#opts.readHosts();
    if (!ac || !hosts || generation !== this.#generation || this.#opts.connection(plan.layer)?.key !== connection.key) {
      invalidSchedule("Refresh the current router and its devices");
    }
    const { guard, target: host } = guardFor(hosts, plan, requesterIp);
    const current = checkScheduledList(ac, plan, hosts);
    if (!host || (plan.layer === "wifi" && !host.medium.startsWith("WIFI_"))) invalidSchedule("Choose a device shown by this router");
    if (current.blocked !== (plan.timing.kind === "grant")) invalidSchedule("Check whether this device is already restricted");
    if (current.name !== cleanDeviceName(current.name)) invalidSchedule("Check the Wi-Fi label before scheduling access");
    const name = cleanDeviceName((plan.layer === "wifi" ? routerLabel(host) : host.displayName) || current.name);
    const listed = (plan.policy === "deny") === current.blocked;
    const prior = listed && plan.layer === "firewall" ? (ac.firewallNotes ?? ac.firewallHistory)?.find(
      e => e.macAddress === plan.macAddress && e.policy === plan.policy) : null;
    const original = prior?.action === "add" ? cleanDeviceName(prior.name) : "";
    const job: SavedAccessTimer = {
      id: crypto.randomBytes(16).toString("hex"), connection: connection.key, requesterIp,
      macAddress: plan.macAddress, policy: plan.policy, layer: plan.layer, timing: { ...plan.timing },
      createdAt: this.#now(), name, entryName: listed && plan.layer === "wifi" ? current.name : original || name,
      applied: false, pending: false, ending: false, issue: null,
    };
    guard.restoreSlots = restoreSlots([...this.#state.jobs, job], plan.layer, job.macAddress);
    // Catch empty allow lists, full lists and collateral changes before saving a future window.
    try {
      if (job.layer === "wifi") planWifiAccessChange(ac.wifiMacFilter, transition(job, true), guard);
      else planFirewallChange(ac.firewallMacFilter!, transition(job, true), guard);
    } catch { invalidSchedule("Check the list's capacity and protected devices before scheduling a change"); }
    await this.#put(job);
    if (desired(job, this.#now())) await this.#step(job, { ac, hosts });
  }

  async #step(
    job: SavedAccessTimer, readings?: { ac: AccessControlSnapshot; hosts: readonly TerminalHostEntry[] },
  ): Promise<void> {
    const now = this.#now();
    if (job.issue || this.#stopped) return;
    if (!job.pending && !job.applied && finished(job, now)) return this.#remove(job.id);
    if (this.#disabling[job.layer]) return this.#hold(job, "disabled");
    const generation = this.#generation;
    const connection = this.#opts.connection(job.layer);
    if (!connection) return;
    if (job.connection !== connection.key) return this.#hold(job, "connection");
    if (!connection.available) return this.#hold(job, "disabled");
    if (!job.pending && desired(job, now) === job.applied) return;
    let ac, hosts;
    try {
      ac = readings?.ac ?? await this.#opts.readAccess();
      hosts = ac && (readings?.hosts ?? await this.#opts.readHosts());
    } catch { this.#failedAt = now; return; }
    if (this.#stopped) return;
    if (!ac || !hosts) { this.#failedAt = now; return; }
    if (generation !== this.#generation) return this.#hold(job, "connection");
    const restoring = !desired(job, this.#now());
    try { guardFor(hosts, job, job.requesterIp, job.endingPeer, restoring); }
    catch { return this.#hold(job, "protected"); }
    let live;
    try { live = checkScheduledList(ac, job, hosts, restoring); }
    catch { return this.#hold(job, "conflict"); }

    if (job.pending) {
      // A crash could fall on either side of the router's POST. Resolve from the live row.
      // Never replay the same transition when it isn't there.
      if (matches(live, position(job, !job.applied))) {
        // A confirmed restore consumes a one-time plan, even if the host
        // clock has moved back inside the window since the reservation.
        if (job.applied && ("minutes" in job.timing || job.ending)) return this.#remove(job.id);
        job = { ...job, applied: !job.applied, pending: false };
        await this.#put(job);
      } else if (finished(job, this.#now()) && matches(live, position(job, false))) {
        return this.#remove(job.id);
      } else return this.#hold(job, "unverified");
    }
    if (!matches(live, position(job, job.applied))) {
      if (job.ending && matches(live, position(job, false))) return this.#remove(job.id);
      return this.#hold(job, "conflict");
    }
    const next = desired(job, this.#now());
    if (!job.applied && finished(job, this.#now())) return this.#remove(job.id);
    if (next === job.applied) return;
    if (next && this.#starts(this.#now()).length >= MAX_ACCESS_STARTS) return this.#hold(job, "limit");

    const previousStarts = this.#state.starts;
    let reserved = false;
    let atLimit = false;
    let disabled = false;
    const stillDue = (): boolean => {
      const current = this.#opts.connection(job.layer);
      if (this.#stopped || generation !== this.#generation || current?.key !== job.connection) return false;
      disabled = !current.available || this.#disabling[job.layer] > 0;
      return !disabled && desired(job, this.#now()) === next;
    };
    const prepare = async (): Promise<void> => {
      if (reserved || !stillDue()) invalidSchedule("The scheduled edit is no longer due");
      const at = this.#now();
      const starts = this.#starts(at);
      // The clock may have moved backwards while the command was queued.
      // Charge the same instant at which the rolling quota was checked.
      if (next && starts.length >= MAX_ACCESS_STARTS) {
        atLimit = true;
        invalidSchedule("Hourly access schedule limit reached");
      }
      if (next) starts.push(at);
      await this.#put({ ...job, pending: true }, starts);
      if (!stillDue()) {
        if (!disabled) await this.#put(job, previousStarts);
        invalidSchedule("The scheduled edit is no longer due");
      }
      reserved = true;
    };
    let missedWindow = false;
    const checkBeforeSend = (): void => {
      if (reserved && stillDue()) return;
      missedWindow = true;
      invalidSchedule("The scheduled edit is no longer due");
    };
    let confirmed = false;
    try {
      const result = await this.#opts.apply(job.layer, transition(job, next), {
        requesterIp: job.endingPeer ?? job.requesterIp, confirm: true,
        schedule: { target: job, restoring: !next, originalRequesterIp: job.requesterIp, expected: live, prepare, checkBeforeSend,
          checkFirewall: ac.firewallMacFilter !== undefined, preferNative: nativeWindow(job.timing) !== null },
      });
      confirmed = reserved && result.verified === true && result.changed;
    } catch (error) {
      // An explicit refusal at the first command guarantees that nothing went out.
      // Keep the plan on hold, without spending a start or recording an uncertain write.
      if (disabled || error instanceof DeviceWriteDisabledError) {
        return this.#pauseLayer(job.layer, { job, starts: previousStarts });
      }
      // A late token can cross either edge of a window. Only this pre-send
      // refusal proves the old row is intact even after durable reservation.
      if (missedWindow) {
        await this.#put(job, previousStarts);
        if (!job.applied && finished(job, this.#now())) await this.#remove(job.id);
        return;
      }
      // Before reservation wait for a busy router or an inconclusive identity
      // check. After reservation never resend an uncertain command.
      if (!reserved) {
        if (atLimit) return this.#hold(job, "limit");
        if (error instanceof RouterIdentityUnavailableError || error instanceof BrowserSessionYieldedError || error instanceof ConnectionPausedError ||
            error instanceof PeerDaemonStandbyError || error instanceof SchedulerQueueFullError || error instanceof SchedulerStoppedError) {
          this.#failedAt = this.#now();
          return;
        }
        if (generation !== this.#generation) return this.#hold(job, "connection");
        if (!job.applied && finished(job, this.#now())) return this.#remove(job.id);
        if (!stillDue()) return;
        return this.#hold(job, "conflict");
      }
    }
    if (!confirmed) return this.#hold({ ...job, pending: reserved }, reserved ? "unverified" : "conflict");
    if (!next && ("minutes" in job.timing || job.ending)) return this.#remove(job.id);
    await this.#put({ ...job, applied: next, pending: false });
  }

  /** A clock correction can put a failed read in the future. In that case
   * recheck the router instead of extending a one-minute wait indefinitely. */
  #waiting(): boolean {
    if (this.#failedAt === null) return false;
    const elapsed = this.#now() - this.#failedAt;
    if (elapsed >= 0 && elapsed < 60_000) return true;
    this.#failedAt = null;
    return false;
  }

  /** Process one pass at a time. Waiting has no network cost. A missed window never
   * produces a burst of past changes. Overdue restorations go first. */
  tick(): Promise<void> {
    if (this.#busy || this.#stopped || (!this.#unsavedHold && (!this.#state.jobs.length || this.#waiting()))) return Promise.resolve();
    this.#busy = true;
    return this.#serial(async () => {
      if (this.#unsavedHold) await this.#flushHold();
      const jobs = [...this.#state.jobs].sort((a, b) => Number(b.applied) - Number(a.applied));
      for (const { id } of jobs) {
        if (this.#stopped || this.#waiting()) break;
        // A previous step can have paused this entire layer.
        const live = this.#state.jobs.find(job => job.id === id);
        if (live) await this.#step(live);
      }
    }).finally(() => { this.#busy = false; });
  }

  #pauseLayer(layer: AccessLayer, unsent?: { job: SavedAccessTimer; starts: number[] }): Promise<void> {
    return this.#pauseWhere("disabled", job => job.layer === layer && !job.issue, unsent);
  }

  /** A pause only withdraws permission from committed plans. Publish it
   * immediately, including to a storage alert's save. A failed disk write must
   * not re-arm a timer. Never publish an uncommitted creation or deletion. */
  async #pauseWhere(issue: TimerIssue, select: (job: SavedAccessTimer) => boolean, unsent?: { job: SavedAccessTimer; starts: number[] }): Promise<void> {
    let changed = false;
    const jobs = this.#state.jobs.map(job => {
      if (job.issue === issue || !select(job)) return job;
      changed = true;
      const base = unsent?.job.id === job.id ? unsent.job : job;
      return { ...base, issue };
    });
    if (changed) {
      this.#unsavedHold = true;
      this.#opts.stateStore.update({ accessTimers: { jobs, starts: unsent?.starts ?? this.#state.starts } });
      this.#opts.notify(issue);
    }
    if (this.#unsavedHold) await this.#flushHold();
  }

  async #flushHold(): Promise<void> {
    await this.#opts.stateStore.flushAsync();
    this.#unsavedHold = false;
  }

  /** Withdraw the current layer's automatic changes immediately, then persist the hold in
   * the same queue as pending edits. Re-enabling a feature does not re-arm its old plans. */
  disable(layer: AccessLayer): Promise<void> {
    this.#disabling[layer]++;
    return this.#serial(async () => {
      try {
        await this.#pauseLayer(layer);
      } finally { this.#disabling[layer]--; }
    });
  }

  /** A change of address, family or model disarms timers even if the old router returns. */
  disconnect(): Promise<void> {
    this.#generation++;
    return this.#serial(() => this.#pauseWhere("connection", () => true));
  }

  start(): void {
    if (this.#timer || this.#stopped) return;
    const sweep = () => { void this.tick().catch(() => { this.#failedAt = this.#now(); }); };
    this.#timer = setInterval(sweep, 5_000);
    this.#timer.unref?.();
    sweep();
  }

  stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    return this.#queue;
  }
}
