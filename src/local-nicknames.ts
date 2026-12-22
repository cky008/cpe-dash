import { randomBytes } from "node:crypto";
import { normalizeMac } from "./access-state.ts";
import { CpeControlValidationError } from "./control-error.ts";
import type { TerminalTopologySnapshot } from "./cpe-domain.ts";
import { MAX_LOCAL_NICKNAMES, nicknameMatches, type NicknameChange, type NicknameLocalReason, type NicknameOption, type NicknameUpdate } from "./device-nickname.ts";
import { maskedNameKey } from "./host-name.ts";
import type { MutexSessionScheduler } from "./scheduler.ts";
import { NicknameUnsupported } from "./session-errors.ts";

type Patch = NonNullable<NicknameUpdate["patch"]>;
type Selection = {
  router: string;
  observation: number;
  mac: string;
  reported: string;
  masked: boolean;
  native: NicknameOption | undefined;
  local: string | undefined;
  maskedKey?: string;
  unbound?: { router: string; name: string; matches: boolean };
  option: NicknameOption;
};

function stale(): never {
  throw new CpeControlValidationError("Refresh the device list and select the device again.");
}

/**
 * Local names are keyed by router and unicast MAC. Only a fresh, unique row
 * may issue a selection. The original router selection stays private so a
 * client cannot accidentally bypass conflict resolution with a cached draft.
 */
export class LocalNicknames {
  readonly #scheduler: MutexSessionScheduler;
  #rows = new Map<string, Selection>();
  #rejected = new Map<string, string>();
  #tail: Promise<void> = Promise.resolve();

  constructor(scheduler: MutexSessionScheduler) { this.#scheduler = scheduler; }

  // The host list, encrypted name set and the selection resulting from a
  // completed write must advance together, even across two browser tabs.
  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(work);
    this.#tail = next.then(() => undefined, () => undefined);
    return next;
  }

  /** Why this row's name stays in FengSui. A row the router could rename, but could not single out in
   * this list, says so: a local save is then the owner's choice, never a quiet stand-in for the write. */
  #localReason(native: NicknameOption | undefined, rejected: boolean): NicknameLocalReason | undefined {
    if (native) return rejected ? "unsupported" : undefined;
    const reason = this.#scheduler.device.writeReason("deviceNickname");
    return reason === "not_open" || reason === "not_implemented" || reason === "unsupported" ? reason : "insufficient";
  }

  #selection(row: Omit<Selection, "option">, previous?: Selection, matched = false): Selection {
    const { router, observation, mac, reported, native, local } = row;
    const rejected = !!native && this.#rejected.get(router + mac) === native.revision;
    const available = native && !matched && !rejected;
    if (available && !local && !row.unbound) return { ...row, option: native };
    const mode = available || row.unbound ? "conflict" : "local";
    const reason = mode === "local" ? this.#localReason(native, rejected) : undefined;
    const same = previous && previous.masked === row.masked && previous.router === router && previous.observation === observation && previous.mac === mac &&
      previous.local === local && previous.reported === reported && previous.maskedKey === row.maskedKey && previous.native?.revision === native?.revision &&
      previous.unbound?.name === row.unbound?.name && previous.unbound?.router === row.unbound?.router &&
      previous.option.mode === mode && previous.option.reason === reason;
    const option: NicknameOption = {
      revision: same ? previous.option.revision : randomBytes(32).toString("hex"),
      canRestore: mode === "local" && !!local,
      mode,
      ...(reason ? { reason } : {}),
      ...(row.unbound ? { needsBinding: true as const, unboundName: row.unbound.name } : {}),
      ...(mode === "conflict" ? row.masked ? { routerNameMasked: true as const } : { routerName: reported } : {}),
    };
    return { ...row, option };
  }

  read(read: () => Promise<TerminalTopologySnapshot | null>): Promise<TerminalTopologySnapshot | null> {
    return this.#serial(async () => {
      const snap = await read();
      if (!snap) return null;
      const { device, nicknameScope: router, stateStore } = this.#scheduler;
      if (!router) {
        this.#rows.clear();
        return { ...snap, hosts: snap.hosts.map(({ nickname: _option, ...host }) => host) };
      }
      const observation = device.observation;
      const names = stateStore.getState().localNicknames;
      const saved = new Map(names.filter(row => row.router === router).map(row => [row.mac, row.name]));
      // When the hardware identifier first appears, the former address
      // and model alone cannot prove this is still the same router.
      const fallback = device.current && this.#scheduler.routerKey(device.current.model);
      const unbound = new Map(names.filter(row => row.router !== router && row.router === fallback).map(row => [row.mac, row]));
      const retired = new Set<string>();
      const counts = new Map<string, number>();
      for (const host of snap.hosts) {
        const mac = normalizeMac(host.macAddress);
        if (mac) counts.set(mac, host.ambiguousMac ? 2 : (counts.get(mac) ?? 0) + 1);
      }
      const disabled = device.disabledByOwner("deviceNickname");
      if (!disabled && saved.size) {
        for (const host of snap.hosts) {
          const mac = normalizeMac(host.macAddress);
          const local = mac && saved.get(mac);
          if (mac && local && counts.get(mac) === 1 && host.nickname && nicknameMatches.get(host.nickname)?.(local) &&
              this.#rejected.get(router + mac) !== host.nickname.revision) retired.add(mac);
        }
        if (retired.size) {
          try {
            await stateStore.saveNicknames(names.filter(row => row.router !== router || !retired.has(row.mac)));
            for (const mac of retired) saved.delete(mac);
          } catch {
            // The two names agree. Keep the durable local copy until a
            // later read can retire it, without blocking the host list.
          }
        }
      }
      const next = new Map<string, Selection>();
      const hosts = snap.hosts.map(host => {
        const { nickname: native, ...raw } = host;
        // Native revisions already cover the original name, including any
        // text omitted from the display after a successful router write.
        const maskedKey = native ? undefined : maskedNameKey(host);
        const matches = native && nicknameMatches.get(native);
        const masked = maskedKey !== undefined || matches?.(host.displayName) === false;
        if (native) nicknameMatches.delete(native);
        const mac = normalizeMac(host.macAddress);
        if (!mac || counts.get(mac) !== 1) return raw;
        const local = saved.get(mac);
        const reported = host.displayName;
        const shown = local ? { ...raw, displayName: local, routerDisplayName: reported } : raw;
        if (disabled) return shown;
        const candidate = !local && !retired.has(mac) ? unbound.get(mac) : undefined;
        const row = this.#selection({ router, observation, mac, reported, masked, maskedKey, native, local,
          ...(candidate ? { unbound: { ...candidate, matches: !!native && this.#rejected.get(router + mac) !== native.revision && matches?.(candidate.name) === true } } : {}) }, this.#rows.get(mac), !!local && retired.has(mac));
        next.set(mac, row);
        return { ...shown, nickname: row.option };
      });
      if (router !== this.#scheduler.nicknameScope || observation !== device.observation) return null;
      this.#rows = next;
      return { ...snap, hosts };
    });
  }

  #assertCurrent(row: Selection): void {
    const { device, nicknameScope, stateStore } = this.#scheduler;
    if (row.router !== nicknameScope || row.observation !== device.observation || device.disabledByOwner("deviceNickname") ||
        !stateStore.getState().latestTopology?.hosts.some(host => host.nickname?.revision === row.option.revision)) stale();
  }

  async #save(row: Selection, name: string | undefined): Promise<void> {
    const { stateStore } = this.#scheduler;
    try {
      this.#assertCurrent(row);
      const source = row.unbound?.router ?? row.router;
      const next = stateStore.getState().localNicknames.filter(entry => entry.router !== source || entry.mac !== row.mac);
      if (name) {
        if (next.length >= MAX_LOCAL_NICKNAMES) throw new CpeControlValidationError("The local nickname list is full. Remove an unused nickname first.");
        next.push({ router: row.router, mac: row.mac, name });
      }
      if (row.unbound || row.local !== name) await stateStore.saveNicknames(next);
      this.#scheduler.auditLocalNickname("applied");
    } catch (error) {
      this.#scheduler.auditLocalNickname("failed");
      throw error;
    }
  }

  #current(change: NicknameChange): Selection {
    this.#scheduler.checkNicknameAccess(this.#rows.size > 0);
    const row = [...this.#rows.values()].find(item => item.option.revision === change.revision);
    if (!row || ("resolve" in change) !== (row.option.mode === "conflict")) stale();
    this.#assertCurrent(row);
    return row;
  }

  /** Reject invalid selections before a conflict can trigger a router read. */
  needsFreshList(change: Extract<NicknameChange, { resolve: string }>): boolean {
    const row = this.#current(change);
    return !!row.unbound || change.resolve === "router";
  }

  change(change: NicknameChange, write: (target: NicknameChange) => Promise<NicknameUpdate>, patch: (result: Patch) => void): Promise<NicknameUpdate> {
    return this.#serial(async () => {
      const row = this.#current(change);
      const show = (next: Selection) => {
        this.#rows.set(next.mac, next);
        patch({ displayName: next.local ?? next.reported, nickname: next.option, ...(next.local ? { routerDisplayName: next.reported } : {}) });
      };
      const save = async (name: string | undefined) => {
        await this.#save(row, name);
        const { unbound, ...bound } = row;
        show(this.#selection({ ...bound, local: name }));
        return { changed: !!unbound || row.local !== name, verified: true, storage: "local" as const };
      };
      if ("resolve" in change && change.resolve === "router") return await save(undefined);
      if (row.unbound) return await save(row.unbound.matches ? undefined : row.unbound.name);
      if (row.option.mode === "local") {
        if ("nickname" in change) return await save(change.nickname);
        if (!row.local) stale();
        return await save(undefined);
      }
      if (!row.native) stale();
      const request = "resolve" in change ? { revision: row.native.revision, nickname: row.local ?? stale() } : change;
      let result: NicknameUpdate;
      try {
        result = await write(request);
      } catch (error) {
        if (!(error instanceof NicknameUnsupported) || !("nickname" in request)) throw error;
        this.#assertCurrent(row);
        this.#rejected.set(row.router + row.mac, row.native.revision);
        if (this.#rejected.size > MAX_LOCAL_NICKNAMES) this.#rejected.delete(this.#rejected.keys().next().value!);
        try {
          return await save(request.nickname);
        } catch (failure) {
          // A failed disk write must not re-enable the rejected router
          // operation if the user retries in the same list.
          show(this.#selection(row));
          throw failure;
        }
      }
      if (result.verified && result.patch) {
        const { displayName, nickname } = result.patch;
        const masked = nicknameMatches.get(nickname)?.(displayName) === false;
        nicknameMatches.delete(nickname);
        const updated = { ...row, reported: displayName, masked, maskedKey: undefined, native: nickname };
        if (row.local) {
          try { await this.#save(row, undefined); }
          catch {
            // The native write is already final. A later fresh list can
            // retry local cleanup without issuing another router write.
            show(this.#selection(updated, undefined, true));
            return { changed: result.changed, verified: true, cleanupPending: true };
          }
        }
        show(this.#selection({ ...updated, local: undefined }));
      }
      return { changed: result.changed, verified: result.verified };
    });
  }
}
