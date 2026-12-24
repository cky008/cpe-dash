import { accessHosts, normalizeMac } from "./access-state.ts";
import { isIpv4 } from "./input/fields.ts";
import { validPeriod } from "./history-validation.ts";
import type { GlobalTelemetrySnapshot, NeighborScanSnapshot, TerminalTopologySnapshot } from "./cpe-domain.ts";
import { DAY, HISTORY_CATEGORIES, HOUR, type HistoryCategory, type HistoryRemoval, type HistoryPolicy } from "./history-retention.ts";
import {
  JOURNAL_SHARD, JOURNAL_LIMIT, addUsage, beyondLine, otherSource, periodKey, byteDelta, calendarDate, cellToken, combinationOf, cycleReading, lastClearDate, monthBytes, forgetCategory, intervals,
  journalStart, localMonthsBefore, measuredCarrierCount, measuredMode, mediumOf, track, unitStart, type ClientDay, type HistoryDay, type HistoryEvent,
  type HistoryPeriod, type JournalBlock, type JournalSnapshot, type JournalTier, type MeasuredMode, type PeriodTraffic,
} from "./history-period.ts";
import { reportedIccid, reportedImsi, reportedSlot, reportedWan } from "./router-status.ts";
import { recoverDay } from "./history-recovery.ts";
import { measuredTraffic, measurementGap, measuredUptime, uptimeRestarted, type TrafficMeasurement } from "./traffic-measurements.ts";

const tiers = ["usageHour", "usageDay"] as const;
const startOfBlock = (tier: JournalTier, at: number) => Math.floor(at / JOURNAL_SHARD[tier]) * JOURNAL_SHARD[tier];
const empty = (r: HistoryDay) => !HISTORY_CATEGORIES.some(k => r[k]) && !r.cycles && !r.sensors && !r.carriers && !r.clients && !r.outages;
const hasNumber = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
const trafficOf = (r: HistoryPeriod): PeriodTraffic => r.traffic ??= { bytes: null, down: null, up: null, measuredMs: 0, resets: 0 };
const cellsOf = (r: HistoryDay) => r.cells ??= { combinations: [], neighbors: [], switches: 0 };
/** Seconds as the router said them. Anything else is not written: the file would not read again. */
const secondsOf = (key: "connectedSec" | "totalConnectedSec", n: number | null) => n !== null && Number.isSafeInteger(n) && n >= 0 ? { [key]: n } : {};
const uptimeOf = (s: GlobalTelemetrySnapshot) => measuredUptime(s.status?.system?.uptimeSec ??
  (s.unavailable?.includes("uptime") || !s.device.uptimeSec ? null : s.device.uptimeSec));

/**
 * Marks of the router, the SIM card and the slot a counter was read from, so that a change is known after a
 * restart too. Each is a check sum of 24 bits. That does not make it anonymous: of the numbers of one router model
 * it can fit a single one. It stays in the encrypted journal and is to be kept like the numbers in the encrypted state.
 */
function sourceOf(s: GlobalTelemetrySnapshot): string {
  const ids = s.device.sensitiveRedacted ? null : s.device;
  const parts = [["d", ids?.imei], ["c", reportedIccid(ids?.iccid)], ["m", reportedImsi(ids?.imsi)], ["s", reportedSlot(s.status?.sim)]] as const;
  return parts.flatMap(([kind, id]) => {
    if (!id) return [];
    // FNV-1a, of which 24 bits are kept. Two numbers that differ in their last digit alone always differ here
    let sum = 0x811c9dc5;
    for (let i = 0; i < id.length; i++) sum = Math.imul(sum ^ id.charCodeAt(i), 0x01000193);
    return [kind + (sum & 0xffffff).toString(16).padStart(6, "0")];
  }).join(" ");
}

type Cycle = NonNullable<HistoryDay["cycles"]>[number];
/**
 * How long a counter may read as almost nothing and still be taken for a false reading, as while a router starts.
 * An hour, so that slow polling that meets it twice in a row is covered. Its length does not decide how much a real
 * clear could lose: every reading in between is almost nothing and the count comes back to within a tenth of what it
 * held, so what it held, all that is left out, is no more than was used between the last two readings.
 */
const FALSE_ZERO_MS = 60 * 60_000;

const offsetAt = (at: number) => new Date(at).getTimezoneOffset();
// Normalize the two addresses only for the in-memory comparison. A router
// reporting the unspecified address during a disconnect has no new lease.
function comparableWan(raw: string, version: 4 | 6): string {
  const ip = raw?.trim().split("/")[0] ?? "";
  if (version === 4) return isIpv4(ip) && ip !== "0.0.0.0" ? ip : "";
  if (!/^[\da-f:.]{2,45}$/i.test(ip)) return "";
  try {
    const normalized = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
    return normalized === "::" ? "" : normalized;
  } catch { return ""; }
}

interface Previous {
  at: number;
  offset: number;
  day: string;
  uptime: number | null;
  observeRouter: boolean;
  traffic: TrafficMeasurement | null;
  cycle: string | null;
  connected: boolean | null;
  roaming: boolean | null;
  operator: string;
  plmn: string;
  v4: string;
  v6: string;
  mode: MeasuredMode | null;
  carriers: number;
  cells: string | null;
}

/**
 * The journal holds observations by local calendar hour and day. Raw addresses, the previous
 * counter and sample times live only between consecutive polls. No polls are scheduled here.
 */
export class HistoryJournal {
  #policy: HistoryPolicy;
  readonly #blocks: Record<JournalTier, Map<number, JournalBlock>> = { usageHour: new Map(), usageDay: new Map() };
  #last: Previous | null = null;
  #lastUptime: number | null = null;
  #connectionUptime: number | null = null;
  #outage: { at: number; durationMs: number; complete: boolean } | null = null;
  #lastHosts: { at: number; offset: number; known: Map<string, ClientDay> } | null = null;
  // Transient only. A replacement of the same model can otherwise join two independent counters.
  #lastModem = "";
  // Kept with the counters as well, and taken from them after a restart.
  #source = "";
  #splitCycle = false;
  #tickOffset = 0;
  #tick = 0;
  #pruned = 0;

  constructor(policy: HistoryPolicy) { this.#policy = policy; }

  #latestCycle() {
    let latest: { block: JournalBlock; cycle: Cycle } | undefined;
    for (const block of this.#blocks.usageDay.values()) for (const row of block.rows.values()) {
      const cycle = row.cycles?.at(-1);
      if (cycle && (!latest || cycle.at > latest.cycle.at)) latest = { block, cycle };
    }
    return latest;
  }

  /**
   * The last reading before the count was read as almost nothing, when it now comes straight back to what it held
   * then, as after a reading taken while the router was starting. Null when the counter was cleared and used again.
   */
  #cameBack(prior: Cycle, now: Cycle): Cycle | null {
    const bytes = BigInt(now.bytes), nothing = (c: Cycle) => bytes > BigInt(c.bytes) * 10n;
    // Read as almost nothing for longer than that, it was cleared and has been used since
    if (!nothing(prior) || prior.at - (prior.firstAt ?? prior.at) > FALSE_ZERO_MS) return null;
    let old: Cycle | null = null;
    for (const block of this.#blocks.usageDay.values()) for (const row of block.rows.values()) for (const c of row.cycles ?? []) {
      // The false readings can be in several stretches, over midnight in two days. Any other count between ends the search
      if (c.at < prior.at && (!old || c.at > old.at) && !(nothing(c) && !c.closed && prior.at - c.at <= FALSE_ZERO_MS)) old = c;
    }
    // FengSui cleared the counters itself, or changed the SIM slot
    if (!old || old.closed || (old.cleared && now.cleared && old.cleared !== now.cleared)) return null;
    const before = BigInt(old.bytes), off = bytes - before;
    return (off < 0n ? -off : off) * 10n <= before ? old : null;
  }

  /** A known counter reset is a boundary even when the new reading exceeds
   * the old one. Keep WAN and topology observations continuous. */
  resetTrafficBaseline(): void {
    if (this.#last) this.#last.traffic = null;
    this.#splitCycle = true;
    // A restart before the first post-reset reading must not merge both bills.
    const last = this.#latestCycle();
    if (last && !last.cycle.closed) {
      last.cycle.closed = true;
      last.block.revision++;
    }
  }

  resetContinuity(): void {
    this.resetTrafficBaseline();
    this.#resetSamples();
  }

  #resetSamples(): void {
    this.#lastModem = "";
    this.#source = "";
    this.#last = null;
    this.#lastUptime = null;
    this.#connectionUptime = null;
    this.#outage = null;
    this.#lastHosts = null;
  }

  /** A confirmed wall-clock correction invalidates mixed periods. There is no safe way to
   * split a peak or a counter total after the fact. Keep independent, completed earlier periods. */
  rewind(now: number): void {
    this.#resetSamples();
    this.#tick = this.#pruned = 0;
    const damaged: HistoryDay[] = [];
    for (const tier of tiers) for (const block of this.#blocks[tier].values()) {
      for (const [at, row] of block.rows) {
        if (row.last >= now) {
          if (tier === "usageDay" && row.first < now) damaged.push(row);
          block.rows.delete(at);
          block.revision++;
        } else if (row.outages?.some(o => o.at + o.durationMs >= now)) {
          row.outages = row.outages.filter(o => o.at + o.durationMs < now);
          block.revision++;
        }
      }
      if (!block.rows.size) this.#blocks[tier].delete(block.start);
    }
    if (!damaged.length) return;
    // A changed time zone can give several periods the same local date.
    // Exclude hours already accounted for by a retained daily row.
    const dates = new Set(damaged.map(d => d.date));
    const kept = this.days(now).filter(d => dates.has(d.date));
    const hours = new Set(this.hours(now).filter(h => dates.has(h.date) && !kept.some(d => d.date === h.date &&
      (h.dayEpochMs === undefined ? d.first <= h.first && d.last >= h.last : h.dayEpochMs === d.epochMs))));
    for (const day of damaged.sort((a,b) => b.first - a.first)) {
      const earlier = [...hours].filter(h => h.date === day.date &&
        (h.dayEpochMs === undefined ? h.first >= day.first : h.dayEpochMs === day.epochMs));
      if (earlier.length) this.#add("usageDay", recoverDay(day, earlier));
      for (const h of earlier) hours.delete(h);
    }
  }

  #add(tier: JournalTier, row: HistoryDay): HistoryDay {
    const start = startOfBlock(tier, row.epochMs);
    let block = this.#blocks[tier].get(start);
    if (!block) {
      block = { tier, start, rows: new Map(), revision: 0 };
      this.#blocks[tier].set(start, block);
    }
    block.revision++;
    const key = periodKey(row.epochMs, row.date, row.hour, row.dayEpochMs);
    if (!block.rows.has(key) && block.rows.size >= JOURNAL_LIMIT[tier]) {
      // Repeated manual clock changes must not produce an unreadable encrypted part.
      const oldest = block.rows.values().next().value;
      if (oldest) oldest.truncated = true;
      return row;
    }
    block.rows.set(key, row);
    return row;
  }

  #period(tier: JournalTier, time: number): HistoryDay {
    const d = new Date(time);
    const epochMs = unitStart(tier, time);
    const block = this.#blocks[tier].get(startOfBlock(tier, epochMs));
    const date = calendarDate(d);
    const hour = tier === "usageHour" ? d.getHours() : 0;
    // A time-zone change can leave a clock hour unchanged but change
    // its local midnight. Keep these slices separate until reporting.
    const dayEpochMs = tier === "usageHour" ? unitStart("usageDay", time) : undefined;
    const existing = block?.rows.get(periodKey(epochMs, date, hour, dayEpochMs));
    if (existing && block) {
      block.revision++;
      existing.first = Math.min(existing.first, time);
      existing.last = Math.max(existing.last, time);
      return existing;
    }
    return this.#add(tier, { epochMs, date, hour, first: time, last: time, ...(dayEpochMs === undefined ? {} : { dayEpochMs }) });
  }

  #pair(at: number): [HistoryPeriod, HistoryDay] {
    if (at - this.#pruned >= HOUR) this.#prune(at);
    return [this.#period("usageHour", at), this.#period("usageDay", at)];
  }

  #prune(now: number, next = this.#policy, forget: readonly HistoryCategory[] = []): void {
    const devices = localMonthsBefore(now, Math.min(this.#policy.deviceMonths, next.deviceMonths));
    const cells = localMonthsBefore(now, Math.min(this.#policy.cellMonths, next.cellMonths));
    for (const tier of tiers) {
      const oldest = Math.max(journalStart(tier, this.#policy, now), journalStart(tier, next, now));
      const deviceStart = unitStart(tier, devices);
      const cellStart = unitStart(tier, cells);
      for (const block of this.#blocks[tier].values()) {
        if (block.start + JOURNAL_SHARD[tier] <= oldest) { this.#blocks[tier].delete(block.start); continue; }
        if (!forget.length && block.start >= Math.max(oldest, deviceStart, cellStart)) continue;
        for (const [key, row] of block.rows) {
          const at = row.epochMs;
          if (at < oldest) { block.rows.delete(key); block.revision++; continue; }
          if (at < deviceStart && (row.devices || row.clients)) { forgetCategory(row, "devices"); block.revision++; }
          if (at < cellStart && row.cells) { forgetCategory(row, "cells"); block.revision++; }
          for (const category of forget) { forgetCategory(row, category); block.revision++; }
          if (empty(row)) { block.rows.delete(key); block.revision++; }
        }
        if (!block.rows.size) this.#blocks[tier].delete(block.start);
      }
    }
    this.#pruned = now;
  }

  /** A save can filter the affected periods while the active journal keeps receiving polls.
   * Only the row and its traffic member are edited by forgetCategory. */
  projectInto(target: HistoryJournal, next: HistoryPolicy, now: number, forget: readonly HistoryCategory[]): void {
    target.#policy = this.#policy;
    for (const tier of tiers) {
      const oldest = Math.max(journalStart(tier, this.#policy, now), journalStart(tier, next, now));
      const privateRows = Math.max(...[this.#policy, next].map(p => unitStart(tier, localMonthsBefore(now, Math.min(p.deviceMonths, p.cellMonths)))));
      for (const [at, block] of this.#blocks[tier]) {
        if (at + JOURNAL_SHARD[tier] <= oldest) continue;
        if (!forget.length && at >= Math.max(oldest, privateRows)) target.#blocks[tier].set(at, block);
        else {
          const rows = new Map<string, HistoryDay>();
          for (const [t, r] of block.rows) rows.set(t, { ...r, ...(r.traffic ? { traffic: { ...r.traffic } } : {}) });
          target.#blocks[tier].set(at, { ...block, rows });
        }
      }
    }
  }

  preview(next: HistoryPolicy, now: number, forget: readonly HistoryCategory[], out: HistoryRemoval): void {
    this.#prune(now);
    for (const tier of tiers) {
      const oldest = journalStart(tier, next, now);
      const devices = unitStart(tier, localMonthsBefore(now, next.deviceMonths));
      const cells = unitStart(tier, localMonthsBefore(now, next.cellMonths));
      for (const b of this.#blocks[tier].values()) for (const r of b.rows.values()) {
        const t = r.epochMs;
        if (empty(r)) continue;
        if (t < oldest) {
          if (tier === "usageHour") out.hours++;
          else out.days++;
        }
        if ((r.devices || r.clients) && (t < Math.max(oldest, devices) || forget.includes("devices"))) {
          out.devicePeriods++;
          out.devices += r.clients?.length ?? 0;
        }
        if (r.cells && (t < Math.max(oldest, cells) || forget.includes("cells"))) {
          out.cellPeriods++;
          out.cells += r.cells.combinations.length + r.cells.neighbors.length;
        }
        for (const key of forget) if (r[key] || (key === "traffic" && r.cycles) ||
          (key === "signal" && (r.carriers || r.traffic?.byRat)) || (key === "router" && r.sensors) ||
          (key === "connection" && r.outages) || (key === "devices" && r.clients)) {
          out.categories[key] = (out.categories[key] ?? 0) + 1;
        }
      }
    }
  }

  configure(policy: HistoryPolicy, now: number, forget: readonly HistoryCategory[]): void {
    this.#prune(now, policy, forget);
    // A longer retention window or an unrelated switch does not interrupt
    // observations. Break only the streams whose samples stopped or were erased.
    const changed = (key: HistoryCategory) => policy.categories[key] !== this.#policy.categories[key] || forget.includes(key);
    if (changed("service")) this.#tick = 0;
    if (changed("devices")) this.#lastHosts = null;
    if (changed("traffic")) this.#source = "";
    if (changed("connection")) {
      this.#outage = null;
      this.#connectionUptime = null;
    }
    const last = this.#last;
    if (last) {
      if (changed("traffic")) { last.traffic = null; last.cycle = null; }
      if (changed("connection")) {
        last.connected = last.roaming = null;
        last.v4 = last.v6 = last.operator = last.plmn = "";
      }
      if (changed("signal")) { last.mode = null; last.carriers = 0; }
      if (changed("cells")) last.cells = null;
      if (changed("router")) last.observeRouter = false;
    }
    this.#policy = policy;
  }

  blocks(now: number): JournalBlock[] {
    this.#prune(now);
    return tiers.flatMap(tier => [...this.#blocks[tier].values()]);
  }

  #list(tier: JournalTier, now: number): HistoryDay[] {
    this.#prune(now);
    const rows: HistoryDay[] = [];
    for (const b of this.#blocks[tier].values()) for (const r of b.rows.values()) if (!empty(r)) rows.push(r);
    return rows.sort((a,b) => a.epochMs - b.epochMs);
  }

  hours(now: number): HistoryPeriod[] { return this.#list("usageHour", now); }
  days(now: number): HistoryDay[] { return this.#list("usageDay", now); }

  /** For a reader that pauses. Polls write only to the periods they are in or have just left, so only
   * those are copied: with years of rows a full copy would hold up everything else. Older rows change
   * with the history settings or a corrected clock, and the reader starts again after either. */
  recentCopied(now: number): JournalSnapshot {
    const copied = (rows: HistoryDay[]) => rows.map(row => row.last > now - 2 * DAY ? structuredClone(row) : row);
    return { usageHour: copied(this.hours(now)), usageDay: copied(this.days(now)) };
  }

  snapshot(now: number): JournalSnapshot {
    return structuredClone({ usageHour: this.hours(now), usageDay: this.days(now) });
  }

  restore(data: JournalSnapshot | undefined, policy: HistoryPolicy, now: number): void {
    this.#splitCycle = false;
    this.#resetSamples();
    this.#policy = policy;
    for (const tier of tiers) {
      this.#blocks[tier].clear();
      const rows = data?.[tier];
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        if (validPeriod(row, tier) && row.epochMs <= now + 300_000 && row.epochMs >= journalStart(tier, policy, now)) {
          this.#add(tier, structuredClone(row));
        }
      }
    }
    this.#prune(now);
    const latest = this.#latestCycle()?.cycle;
    this.#splitCycle = latest?.closed === true;
    this.#source = latest?.source ?? "";
  }

  event(kind: HistoryEvent, at: number, count = 1): void {
    const c = this.#policy.categories;
    if (!Number.isSafeInteger(count) || count < 1) return;
    if (kind === "sent" || kind === "received") {
      if (c.messages) for (const r of this.#pair(at)) {
        const messages = r.messages ??= {};
        messages[kind] = (messages[kind] ?? 0) + count;
      }
    } else if (kind === "redials" || kind === "heals") {
      if (c.connection) for (const r of this.#pair(at)) {
        const connection = r.connection ??= {};
        connection[kind] = (connection[kind] ?? 0) + count;
      }
    } else if (c.service) for (const r of this.#pair(at)) {
      const service = r.service ??= {};
      service[kind] = (service[kind] ?? 0) + count;
    }
  }

  tick(at: number): void {
    if (!this.#policy.categories.service) return;
    if (this.#tick && offsetAt(this.#tick) === this.#tickOffset && at - this.#tick <= 120_000) intervals(this.#tick, at, (t, elapsed) => this.event("upMs", t, elapsed));
    this.#tick = at;
    this.#tickOffset = offsetAt(at);
  }

  neighbors(s: NeighborScanSnapshot): void {
    if (!this.#policy.categories.cells) return;
    const day = this.#period("usageDay", s.capturedAtMs);
    const cells = cellsOf(day);
    cells.scanned = true;
    for (const cell of [...s.lteNeighbors, ...s.nrNeighbors]) {
      const token = cellToken(cell.band, cell.arfcn, cell.pci, cell.rat);
      if (!token) {
        cells.unidentifiedNeighbors = true;
        cells.truncated = true;
        continue;
      }
      if (cells.neighbors.includes(token)) continue;
      if (cells.neighbors.length < 256) cells.neighbors.push(token);
      else cells.truncated = true;
    }
  }

  topology(s: TerminalTopologySnapshot, intervalMs = 60_000): void {
    if (!this.#policy.categories.devices) return;
    const at = s.capturedAtMs;
    if (this.#lastHosts && at <= this.#lastHosts.at) return;
    if (s.source === "dhcp-leases") {
      // Neither a valid lease nor an empty table establishes who was online.
      this.#lastHosts = null;
      return;
    }
    const online = s.hosts.filter(host => host.active);
    const active = accessHosts(online);
    const unidentified = (s.unidentifiedActive ?? 0) + online.filter(host => !normalizeMac(host.macAddress)).length;
    const pair = this.#pair(at);
    const total = active.size + unidentified;
    for (const r of pair) {
      const stats = r.devices ??= { peak: total, at, samples: 0, sum: 0 };
      stats.sum += total;
      stats.samples++;
      if (total > stats.peak) { stats.peak = total; stats.at = at; }
    }
    const known = new Map<string, ClientDay>();
    const day = pair[1];
    if (unidentified) day.clientsTruncated = true;
    const clients = day.clients ??= [];
    const byMac = new Map(clients.map(c => [c.mac, c]));
    const prev = this.#lastHosts && offsetAt(this.#lastHosts.at) === this.#lastHosts.offset ? this.#lastHosts : null;
    for (const [mac, h] of active) {
      let client = byMac.get(mac);
      if (!client) {
        if (clients.length >= 128) { day.clientsTruncated = true; continue; }
        client = { mac, name: "", first: at, last: at, medium: mediumOf(h), onlineMs: 0 };
        clients.push(client);
      }
      client.name = h.displayName.slice(0, 80);
      client.last = at;
      client.medium = mediumOf(h);
      known.set(mac, client);
      const old = prev?.known.get(mac);
      if (prev && old && at - prev.at <= measurementGap(intervalMs)) {
        const duration = Math.min(at - prev.at, at - day.epochMs);
        client.onlineMs += duration;
        if (old !== client) {
          this.#period("usageDay", prev.at);
          old.onlineMs += at - prev.at - duration;
          if (prev.at < day.epochMs) client.first = Math.min(client.first, day.epochMs);
        }
      }
    }
    this.#lastHosts = { at, offset: offsetAt(at), known };
  }

  telemetry(s: GlobalTelemetrySnapshot, intervalMs = 5000): void {
    const at = s.capturedAtMs;
    if (!Number.isSafeInteger(at) || at <= 0 || (this.#last && this.#last.at >= at)) return;
    const c = this.#policy.categories;
    if (!c.traffic && !c.signal && !c.connection && !c.router && !c.cells) return;
    const modem = s.device.sensitiveRedacted ? "" : s.device.imei;
    if (modem) {
      if (this.#lastModem && this.#lastModem !== modem) this.resetContinuity();
      this.#lastModem = modem;
    }
    if (c.traffic) {
      const source = sourceOf(s);
      if (otherSource(this.#source, source)) {
        this.resetTrafficBaseline();
        this.#source = source;
      } else {
        // What a reading leaves out still holds. After a change it does not: the new card may report just one of them
        const kept = this.#source.split(" ").filter(mark => mark && !source.split(" ").some(other => other[0] === mark[0]));
        this.#source = [source, ...kept].filter(Boolean).join(" ");
      }
    }
    const m = c.traffic ? measuredTraffic(s.traffic) : null;
    const cycle = m ? cycleReading(s, m) : null;
    const status = reportedWan(s.device);
    const mode = c.signal || c.cells ? measuredMode(s.rf) : null;
    const now: Previous = {
      at, offset: offsetAt(at), day: calendarDate(new Date(at)), uptime: uptimeOf(s), observeRouter: c.router, traffic: m, cycle: cycle?.start ?? null,
      connected: !c.connection ? null : status === "901" ? true : status === "902" ? false : null,
      roaming: c.connection ? s.status?.roaming?.active ?? null : null,
      plmn: c.connection ? s.rf.plmnNumeric?.trim() ?? "" : "",
      operator: c.connection ? s.rf.operatorName?.trim() ?? "" : "",
      v4: c.connection ? comparableWan(s.device.wanIpv4, 4) : "", v6: c.connection ? comparableWan(s.device.wanIpv6, 6) : "",
      mode: c.signal ? mode : null, carriers: c.signal ? measuredCarrierCount(s.rf, mode) : 0,
      cells: c.cells ? combinationOf(s.rf) : null,
    };
    const previous = this.#last && offsetAt(this.#last.at) === this.#last.offset ? this.#last : null;
    const prev = previous && at - previous.at <= measurementGap(intervalMs) ? previous : null;
    this.#last = now;
    // A missing reading is a gap in the report, not a fresh counter baseline.
    const reboot = uptimeRestarted(this.#lastUptime, now.uptime);
    const recordedReboot = uptimeRestarted(this.#connectionUptime, now.uptime);
    if (now.uptime !== null) {
      this.#lastUptime = now.uptime;
      if (c.connection) this.#connectionUptime = now.uptime;
    }
    const current = this.#pair(at);
    const day = current[1];
    let leapt = false;
    let before: Cycle | null = null;
    if (cycle && m) {
      const list = day.cycles ??= [];
      const last = list.at(-1);
      // One direction can fall while the other grows more. Keep the final
      // monthly counters across midnight and restarts, separately from usage.
      // Returning to a previous zone can reopen an older row. Never overwrite
      // its closing counters if another row has been measured since.
      const prior = last && last.at === previous?.at ? last : this.#latestCycle()?.cycle;
      const decreased = (a: string | undefined, b: bigint | null) => a !== undefined && b !== null && b < BigInt(a);
      // More than the line carries is another counter's, or a false reading: no usage
      leapt = prior !== undefined && beyondLine(BigInt(cycle.bytes) - BigInt(prior.bytes), at - prior.at);
      let cleared = lastClearDate(s);
      before = prior ? this.#cameBack(prior, { ...cycle, cleared }) : null;
      const split = this.#splitCycle || leapt || before !== null || decreased(prior?.downloadBytes, m.monthDownloadBytes) ||
        decreased(prior?.uploadBytes, m.monthUploadBytes);
      // A date the router leaves out still holds for the same counter, and the cycle began on it
      if (prior?.cleared && !split && BigInt(prior.bytes) <= BigInt(cycle.bytes) && !/\d/.test(s.traffic.monthLastClearDate)) {
        cleared = cycle.start = now.cycle = prior.cleared;
      }
      const reading = {
        ...cycle,
        cleared,
        ...(this.#source ? { source: this.#source } : {}),
        ...(m.monthDownloadBytes != null ? { downloadBytes: String(m.monthDownloadBytes) } : {}),
        ...(m.monthUploadBytes != null ? { uploadBytes: String(m.monthUploadBytes) } : {}),
        ...secondsOf("connectedSec", m.monthSeconds),
        ...secondsOf("totalConnectedSec", m.totalSeconds),
      };
      const goesOn = !split && last !== undefined && last === prior && !last.closed && last.start === cycle.start && BigInt(last.bytes) <= BigInt(cycle.bytes);
      // What an earlier version read stays as it left it: the same counter goes on beside it. Only a full day has no room for that
      const kept = goesOn && last.cleared === undefined && list.length < 8;
      if (goesOn && !kept) {
        const firstAt = last.firstBytes === undefined ? last.at : last.firstAt;
        // A clock set back by seconds over a restart must not leave the first reading after the last
        const first = { firstBytes: last.firstBytes ?? last.bytes, ...(firstAt === undefined ? {} : { firstAt: Math.min(firstAt, at) }) };
        // How long it was connected goes with the reading that said so, never with a later one that does not
        const { connectedSec: _month, totalConnectedSec: _total, ...held } = last;
        list[list.length - 1] = { ...held, ...reading, ...first };
      } else {
        const part = split || kept || (last && last !== prior) ? { ...reading, separate: split } : reading;
        if (list.length < 8) list.push(part);
        else { day.truncated = true; list[list.length - 1] = part; }
      }
      this.#splitCycle = false;
    }
    // An interval ending exactly at midnight closes the old year. If it
    // straddles January 1, no counter tells us how much belongs to either.
    // Back from a false reading of nothing: what was used since the one before it, and no more
    const back = before && at - before.at <= FALSE_ZERO_MS && BigInt(before.bytes) <= (m && monthBytes(m) || 0n) ? before : null;
    const since = back ? calendarDate(new Date(back.at)) : prev?.day ?? "";
    if (m && prev?.traffic && !reboot && (!leapt || back) && (since.slice(0, 4) === now.day.slice(0, 4) ||
        new Date(at - 1).getFullYear() === Number(since.slice(0, 4)))) {
      const counter = (n: string | undefined) => n === undefined ? null : BigInt(n);
      const delta = back ? byteDelta({
        ...prev.traffic, monthDownloadBytes: counter(back.downloadBytes), monthUploadBytes: counter(back.uploadBytes), monthTotalBytes: counter(back.bytes),
        totalDownloadBytes: null, totalUploadBytes: null, sessionDownloadBytes: null, sessionUploadBytes: null,
      }, m, false, true) : byteDelta(prev.traffic, m, prev.day === now.day, prev.cycle === now.cycle);
      // Counter bytes are indivisible observations. Assign them to the closing sample's hour
      // (an exact boundary closes the previous hour), never prorate a burst or integrate rates.
      const measured = delta.reset || delta.bytes !== null;
      for (const r of measured ? this.#pair(at - 1) : []) {
        const traffic = trafficOf(r);
        if (delta.reset) traffic.resets++;
        if (delta.bytes !== null) {
          addUsage(traffic, { bytes: delta.bytes, down: delta.down, up: delta.up, measuredMs: at - prev.at });
          if (prev.mode && prev.mode === now.mode) {
            const rats = traffic.byRat ??= {};
            rats[now.mode] = (rats[now.mode] ?? 0) + delta.bytes;
          }
        }
      }
    }

    for (const r of current) {
      if (m && (m.downloadBytesPerSec !== null || m.uploadBytesPerSec !== null)) {
        const tr = trafficOf(r);
        if (hasNumber(m.downloadBytesPerSec)) tr.dl = track(tr.dl, m.downloadBytesPerSec * 8, at);
        if (hasNumber(m.uploadBytesPerSec)) tr.ul = track(tr.ul, m.uploadBytesPerSec * 8, at);
      }
      if (c.signal && (now.mode || hasNumber(s.rf.lteRsrpDbm) || hasNumber(s.rf.nrRsrpDbm))) {
        const sig = r.signal ??= {};
        if (hasNumber(s.rf.lteRsrpDbm)) sig.lte = track(sig.lte, s.rf.lteRsrpDbm, at);
        if (hasNumber(s.rf.nrRsrpDbm)) sig.nr = track(sig.nr, s.rf.nrRsrpDbm, at);
      }
      if (c.connection && (now.connected !== null || now.uptime !== null || now.plmn || now.operator || now.roaming !== null || now.v4 || now.v6)) {
        const conn = r.connection ??= {};
        if (now.connected !== null) conn.statusReads = (conn.statusReads ?? 0) + 1;
        if (recordedReboot) conn.reboots = (conn.reboots ?? 0) + 1;
        if (prev?.connected && now.connected === false) conn.drops = (conn.drops ?? 0) + 1;
        if (prev && ((prev.v4 && now.v4 && prev.v4 !== now.v4) || (prev.v6 && now.v6 && prev.v6 !== now.v6))) conn.ipChanges = (conn.ipChanges ?? 0) + 1;
        // The numeric code and the carrier label can disappear independently.
        const switched = prev?.plmn && now.plmn ? prev.plmn !== now.plmn :
          prev?.operator && now.operator && prev.operator !== now.operator;
        if (switched) conn.operatorChanges = (conn.operatorChanges ?? 0) + 1;
        if (prev?.roaming != null && now.roaming !== null && prev.roaming !== now.roaming) conn.roamingChanges = (conn.roamingChanges ?? 0) + 1;
      }
      if (c.router) {
        const cpu = s.status?.system?.cpuPercent;
        const memory = s.status?.system?.memoryPercent;
        const battery = s.status?.battery?.percent;
        const temperature = s.thermal.temperatureCelsius;
        if (hasNumber(cpu) || hasNumber(memory) || hasNumber(battery) || hasNumber(temperature) || now.uptime !== null) {
          const router = r.router ??= {};
          if (hasNumber(cpu)) router.cpu = track(router.cpu, cpu, at);
          if (hasNumber(memory)) router.memory = track(router.memory, memory, at);
          if (hasNumber(battery)) router.battery = track(router.battery, battery, at);
          if (hasNumber(temperature)) router.temperature = track(router.temperature, temperature, at);
          if (now.uptime !== null) { router.uptimeSec = now.uptime; router.uptimeAt = at; }
        }
      }
    }
    if (c.router) for (const sensor of s.thermal.sensors) {
      if (!hasNumber(sensor.celsius)) continue;
      const name = sensor.kind === "other" ? sensor.name?.slice(0, 32) || sensor.kind : sensor.kind;
      const sensors = day.sensors ??= [];
      const existing = sensors.find(v => v.name === name);
      if (existing) track(existing.temperature, sensor.celsius, at);
      else if (sensors.length < 12) sensors.push({ name, temperature: track(undefined, sensor.celsius, at) });
      else day.truncated = true;
    }
    if (c.signal) recordCarriers(day, s);
    if (c.cells && !now.cells && s.rf.ratCode !== "NONE" &&
      (mode === "NSA" || s.rf.caComponentCount > 1 || s.rf.lteScc.length || s.rf.nrScc.length)) cellsOf(day).truncated = true;
    if (now.cells) {
      const entries = cellsOf(day);
      const combo = entries.combinations.find(v => v.key === now.cells);
      if (combo) combo.samples++;
      else if (entries.combinations.length < 64) entries.combinations.push({ key: now.cells, samples: 1, ms: 0 });
      else entries.truncated = true;
      if (prev?.cells && !reboot) {
        entries.compared = true;
        if (prev.cells !== now.cells) entries.switches++;
      }
    }
    if (c.connection) {
      if (!prev || now.connected === null || reboot) this.#outage = null;
      if (this.#outage && prev?.connected === false) {
        this.#period("usageDay", this.#outage.at);
        this.#outage.durationMs += at - prev.at;
        if (now.connected) { this.#outage.complete = true; this.#outage = null; }
      }
      if (prev?.connected === true && now.connected === false) {
        const outages = day.outages ??= [];
        if (outages.length < 128) {
          this.#outage = { at, durationMs: 0, complete: false };
          outages.push(this.#outage);
        } else day.truncated = true;
      }
    }
    if (prev && !reboot) intervals(prev.at, at, (t, elapsed) => {
      const pair = this.#pair(t);
      for (const r of pair) {
        if (c.router && prev.observeRouter) {
          const router = r.router ??= {};
          router.observedMs = (router.observedMs ?? 0) + elapsed;
        }
        if (c.connection && prev.connected !== null && now.connected !== null) {
          const conn = r.connection ??= {};
          if (prev.connected) conn.onlineMs = (conn.onlineMs ?? 0) + elapsed;
          else conn.offlineMs = (conn.offlineMs ?? 0) + elapsed;
        }
        // Some routers report SIM roaming independently of the data connection.
        if (c.connection && prev.roaming !== null && now.roaming !== null) {
          const conn = r.connection ??= {};
          conn.roamingMs = (conn.roamingMs ?? 0) + (prev.roaming ? elapsed : 0);
        }
        if (prev.mode && now.mode) {
          const sig = r.signal ??= {};
          const modes = sig.modeMs ??= {};
          modes[prev.mode] = (modes[prev.mode] ?? 0) + elapsed;
          if (prev.carriers > 0) {
            const count = sig.carrierMs ??= {};
            count[prev.carriers] = (count[prev.carriers] ?? 0) + elapsed;
          }
        }
      }
      if (prev.cells && now.cells) {
        const group = cellsOf(pair[1]);
        const found = group.combinations.find(v => v.key === prev.cells);
        if (found) found.ms += elapsed;
        else if (group.combinations.length < 64) group.combinations.push({ key: prev.cells, samples: 0, ms: elapsed });
        else group.truncated = true;
      }
    });
  }
}

function recordCarriers(d: HistoryDay, s: GlobalTelemetrySnapshot): void {
  const rf = s.rf;
  const at = s.capturedAtMs;
  const record = (name: string, rsrp: number | null, rsrq: number | null, sinr: number | null, rssi: number | null) => {
    if (![rsrp, rsrq, sinr, rssi].some(hasNumber)) return;
    const carriers = d.carriers ??= [];
    let item = carriers.find(v => v.name === name);
    if (!item) {
      if (carriers.length >= 12) { d.truncated = true; return; }
      item = { name };
      carriers.push(item);
    }
    if (hasNumber(rsrp)) item.rsrp = track(item.rsrp, rsrp, at);
    if (hasNumber(rsrq)) item.rsrq = track(item.rsrq, rsrq, at);
    if (hasNumber(sinr)) item.sinr = track(item.sinr, sinr, at);
    if (hasNumber(rssi)) item.rssi = track(item.rssi, rssi, at);
  };
  const mode = measuredMode(rf);
  // Generic RSSI can describe a 3G or standalone NR connection.
  record("LTE", rf.lteRsrpDbm, rf.lteRsrqDb, rf.lteSinrDb, mode === "LTE" || mode === "NSA" ? rf.lteRssiDbm : null);
  // On EN-DC the first NR cell is also the NR leg of the primary link.
  const first = rf.nrScc[0];
  const fallback = mode === null && first && first.rsrpDbm === rf.nrRsrpDbm &&
    first.rsrqDb === rf.nrRsrqDb && first.sinrDb === rf.nrSinrDb;
  const leg = mode === "NSA" || fallback ? first : null;
  record("NR", rf.nrRsrpDbm ?? leg?.rsrpDbm ?? null, rf.nrRsrqDb ?? leg?.rsrqDb ?? null, rf.nrSinrDb ?? leg?.sinrDb ?? null, leg?.rssiDbm ?? null);
  for (const list of [rf.lteScc, rf.nrScc]) for (const [i,c] of list.entries()) {
    if (c === leg) continue;
    record(`${c.rat} SCC ${i + 1}`, c.rsrpDbm, c.rsrqDb, c.sinrDb, c.rssiDbm);
  }
}
