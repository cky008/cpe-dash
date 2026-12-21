import { hostAdmission } from "../hosts.ts";
import { type DriverCarrier, type DriverCell, emptyCell } from "../../protocols/readings.ts";
import { arfcnOf, bandOf, counterOf, identityOf, intOf, ipv4Of, labelOf, nonNegativeOf, numberOf, pciOf, rsrpOf, rsrqOf, rssiOf, sinrOf, smallIntOf, textOf } from "../../protocols/values.ts";
import type { SimState } from "../../router-status.ts";
import type { SmsWireMessage } from "../../sms/types.ts";
import { dateOfParts, wireMessage } from "../sms.ts";
import { cellHasData } from "../snapshot.ts";
import type { DriverHost, DriverTelemetry } from "../types.ts";
import { tplinkServingBands } from "./cellular.ts";
import { hostInstances, instance, instances, type TplinkResult } from "./frames.ts";

/**
 * What a TP-Link cellular router's data model answers, read into FengSui's shapes. The two forms of
 * the interface name the same things: the MR series `LTE_NET_STATUS`, the EX and NX series
 * `DEV2_LTE_NET_STATUS`, with the same attributes. Nothing here sends a request.
 */

/** `networkType` as the router's page names it. */
const NETWORK_TYPES: Readonly<Record<number, DriverTelemetry["mode"]>> = { 0: "NONE", 2: "WCDMA", 3: "LTE", 7: "LTE", 8: "SA" };

/**
 * `simStatus` as the page's texts name it: 1 no card, 2 a card error, 3 ready, 4 locked (the card
 * wants its PIN), 5 unlocked, 6 the PIN is blocked (it wants the PUK), 7 locked for good. 0 says
 * "no card or a card error", which is neither.
 */
const SIM_STATES: Readonly<Record<number, SimState>> = { 1: "absent", 2: "error", 3: "ready", 4: "pin_required", 5: "ready", 6: "puk_required", 7: "error" };

/** The router's "no value" for a cell reading. */
const NO_VALUE = "268435455";

function reading(value: string | undefined): string | null {
  const text = textOf(value);
  return text === null || text === NO_VALUE ? null : text;
}

/** A signal-to-noise ratio the router writes in tenths of a decibel (`110` is 11.0 dB). */
function tenthsOf(value: string | undefined): number | null {
  const n = numberOf(reading(value));
  return n === null ? null : sinrOf(n / 10);
}

/** A byte count the router writes with a decimal point (`2948105728.0`): its whole bytes. */
export function tplinkBytes(value: string | undefined): bigint | null {
  const text = textOf(value);
  return text === null || !/^\d{1,18}(?:\.\d{1,6})?$/.test(text) ? null : counterOf(text.split(".")[0]);
}

/** A bandwidth the router writes in kHz, as MHz. */
function megahertzOf(value: string | undefined): number | null {
  const n = nonNegativeOf(reading(value));
  return n === null || n === 0 || n > 400_000 ? null : n / 1000;
}

/** One entry of the serving cell list (`DEV2_LTE_SERVING_CELL_INFO`) as a cell; NR entries carry their signal as SS-RSRP. */
function servingCell(entry: Record<string, string>, rat: "LTE" | "NR"): DriverCell {
  return {
    ...emptyCell(),
    band: bandOf(reading(entry["band"])),
    arfcn: arfcnOf(reading(entry["ARFCN"]), rat, { zeroIsNone: true }),
    pci: pciOf(reading(entry["PCI"]), rat),
    rsrpDbm: rsrpOf(reading(entry["RSRP"])) ?? rsrpOf(reading(entry["SSRSRP"])),
    rsrqDb: rsrqOf(reading(entry["RSRQ"])) ?? rsrqOf(reading(entry["SSRSRQ"])),
    sinrDb: tenthsOf(entry["SNR"]) ?? tenthsOf(entry["SSSINR"]),
    rssiDbm: rssiOf(reading(entry["RSSI"])),
    bandwidthMhz: megahertzOf(entry["downBandWidth"]),
    ulBandwidthMhz: megahertzOf(entry["upBandWidth"]),
    cellId: identityOf(reading(entry["cid"]), 10),
    tac: identityOf(reading(entry["TAC"]), 10),
    cqi: smallIntOf(reading(entry["CQI"]), 15),
    mimoLayers: smallIntOf(reading(entry["RI"]), 8),
  };
}

function carrierOfCell(rat: "LTE" | "NR", cell: DriverCell): DriverCarrier {
  return { rat, band: cell.band, arfcn: cell.arfcn, pci: cell.pci, bandwidthMhz: cell.bandwidthMhz, rsrpDbm: cell.rsrpDbm, rsrqDb: cell.rsrqDb, rssiDbm: cell.rssiDbm, sinrDb: cell.sinrDb };
}

export interface TplinkReadings {
  /** `IGD_DEV_INFO` / `DEV2_DEV_INFO`. */
  info: TplinkResult;
  /** The LTE link (`…LTE_LINK_CFG`): network type, SIM status, roaming. */
  link: TplinkResult;
  /** The LTE interface (`…LTE_INTF_CFG`): the traffic total and the rates. */
  intf: TplinkResult;
  /** `…LTE_NET_STATUS`: the signal. */
  net: TplinkResult;
  /** `…LTE_PROF_STAT`: the operator. */
  prof: TplinkResult;
  /** The serving cells, where the router lists them (the EX and NX series). */
  cells: TplinkResult;
  /** The WAN connections (`WAN_IP_CONN` / `DEV2_ADT_WAN`). */
  wan: TplinkResult;
  /** The MR series' cell lock (`LTE_CELL_LOCK`), on firmware that has one: its status page shows the serving cell from it. */
  cell: TplinkResult;
  /** The cellular settings (`…LTE_WAN_CFG`): the roaming switch. */
  cfg: TplinkResult;
}

function flag(value: string | undefined): boolean | null {
  const n = intOf(value);
  return n === null ? null : n === 1;
}

/**
 * One poll in FengSui's shape. The serving cells are named one by one on the EX and NX series (the
 * first connected 4G and 5G entries are the cells, the others carriers next to them). The MR series
 * reports the serving cell's signal and its band (with a second band next to it under carrier
 * aggregation, of which it says nothing more); its channel, PCI and identity are read where the
 * firmware has a cell lock, as the status page does: registered on plain 4G only.
 */
export function parseTplinkTelemetry(read: TplinkReadings): DriverTelemetry {
  const info = instance(read.info);
  const link = instance(read.link);
  const intf = instance(read.intf);
  const net = instance(read.net);
  const prof = instance(read.prof);
  const type = intOf(link?.["networkType"]);
  const connected = instances(read.cells).filter((entry) => entry["cellConnectionStatus"] === "1");
  const lteCells = connected.filter((entry) => ["3", "7"].includes(entry["networkType"] ?? "")).map((entry) => servingCell(entry, "LTE"));
  const nrCells = connected.filter((entry) => entry["networkType"] === "8").map((entry) => servingCell(entry, "NR"));
  // The status' own signal, for a router that lists no cells; the band it names and the cell lock's cell are 4G ones
  const signal: DriverCell = { ...emptyCell(), rsrpDbm: rsrpOf(net?.["rfInfoRsrp"]), rsrqDb: rsrqOf(net?.["rfInfoRsrq"]), sinrDb: tenthsOf(net?.["rfInfoSnr"]), rssiDbm: rssiOf(reading(net?.["rfInfoRssi"])) };
  const bands = tplinkServingBands(net?.["rfInfoBand"]);
  const own = type === 3 && net?.["regStat"] === "1" ? instance(read.cell) : null;
  const summary: DriverCell = {
    ...signal,
    band: bands.primary,
    arfcn: arfcnOf(own?.["rfInfoEARFCN"], "LTE", { zeroIsNone: true }),
    pci: own === null ? null : pciOf(own["rfInfoPCI"], "LTE"),
    cellId: own === null ? null : identityOf(reading(own["rfInfoCellID"]), 10),
  };
  let mode = type === null ? null : (NETWORK_TYPES[type] ?? null);
  // 5G next to a connected 4G cell is the NR leg of EN-DC
  if (mode === "SA" && lteCells.length > 0) mode = "NSA";
  const lte = lteCells[0] ?? (mode === "LTE" && cellHasData(summary) ? summary : null);
  const nr = nrCells[0] ?? (mode === "SA" && cellHasData(signal) ? signal : null);
  const wan = instances(read.wan).filter((entry) => entry["enable"] !== "0");
  // An enabled row can include an address without a connection state. A
  // connected row settles availability, but an outage needs every row.
  const states = (entry: Record<string, string>) => [entry["connectionStatus"], entry["connStatusV4"]]
    .filter(v => v !== undefined).map(v => v.trim().toLowerCase());
  const up = wan.find(entry => states(entry).includes("connected"));
  const down = !up && wan.length > 0 && wan.every(entry => {
    const values = states(entry);
    return values.length > 0 && values.every(v => /^(?:disconnected|connecting|disconnecting|pendingdisconnect|authenticating|unconfigured)$/.test(v));
  });
  const sim = intOf(link?.["simStatus"]);
  return {
    model: labelOf(info?.["modelName"]),
    softwareVersion: labelOf(info?.["softwareVersion"]),
    hardwareVersion: labelOf(info?.["hardwareVersion"]),
    operatorName: labelOf(prof?.["ispName"]) ?? labelOf(prof?.["spn"]),
    plmn: null,
    mode,
    lte: mode === "SA" ? null : lte,
    nr: mode === "LTE" ? null : nr,
    carriers: [
      ...lteCells.slice(1).map((cell) => carrierOfCell("LTE", cell)),
      ...nrCells.slice(1).map((cell) => carrierOfCell("NR", cell)),
      // The second band the MR series' status names: a carrier it says nothing more about
      ...(lteCells.length === 0 && mode === "LTE" && bands.secondary !== null ? [carrierOfCell("LTE", { ...emptyCell(), band: bands.secondary })] : []),
    ],
    wan: {
      connected: up ? true : down ? false : null,
      ipv4: ipv4Of(up?.["externalIPAddress"] ?? up?.["connIPv4Address"]),
      ipv6: null,
      uptimeSec: null,
    },
    traffic:
      intf === null
        ? null
        : {
            downloadBytesPerSec: nonNegativeOf(intf["curRxSpeed"]),
            uploadBytesPerSec: nonNegativeOf(intf["curTxSpeed"]),
            totalDownloadBytes: null,
            totalUploadBytes: null,
            sessionDownloadBytes: null,
            sessionUploadBytes: null,
            sessionSeconds: null,
            monthDownloadBytes: null,
            monthUploadBytes: null,
            // The one total the router counts against its data plan, both ways together
            monthTotalBytes: tplinkBytes(intf["totalStatistics"]),
            monthSeconds: null,
          },
    temperatureC: null,
    signalBars: smallIntOf(net?.["sigLevel"], 5),
    status: {
      sim: { state: sim === null ? null : (SIM_STATES[sim] ?? null), pinLockEnabled: null, pinAttemptsLeft: null, pukAttemptsLeft: null, slot: null },
      roaming: { active: flag(link?.["roamingStatus"]), dataAllowed: flag(instance(read.cfg)?.["roamingEnabled"]) },
    },
  };
}

// ── Connected devices ────────────────────────────────────────────────────────

/** How a device is connected, by the page's number for it (the same on both forms up to 5 GHz). */
const LINKS: Readonly<Record<string, DriverHost["link"]>> = { "0": "lan", "1": "wifi_2_4", "2": "wifi_2_4", "3": "wifi_5", "4": "wifi_5" };

/** The host table (`LAN_HOST_ENTRY` / `DEV2_HOST_ENTRY`): the devices that are there now. */
export function parseTplinkHosts(result: TplinkResult): DriverHost[] {
  const hosts: DriverHost[] = [];
  const admit = hostAdmission(hosts);
  for (const entry of hostInstances(result)) {
    const mac = textOf(entry["MACAddress"]) ?? textOf(entry["physAddress"]) ?? "";
    const ipv4 = ipv4Of(entry["IPAddress"]);
    if (entry["active"] === "0" || (!mac && (!ipv4 || entry["active"] !== "1")) || !admit(mac)) continue;
    const type = entry["X_TP_ConnType"] ?? entry["X_TP_LanConnType"] ?? "";
    hosts.push({
      mac,
      name: labelOf(entry["hostName"]),
      ipv4,
      ipv6: [],
      link: LINKS[type] ?? (/^\d+$/.test(type) ? "wifi" : null),
      connectedSec: null,
      leaseSec: nonNegativeOf(entry["leaseTimeRemaining"]),
      rssiDbm: null,
    });
  }
  return hosts;
}

/** A MAC address as two tables may write it (case, `-` or `:`), for telling one device from another. */
const sameMac = (mac: string): string => mac.trim().toUpperCase().replace(/-/g, ":");

/**
 * The MR series' Wi-Fi association table (`LAN_WLAN_ASSOC_DEV`, as the router's own Wi-Fi statistics page and
 * tplinkrouterc6u's `client/mr.py` read it), after the host table: a station the host table lacks (a device with an
 * address of its own, say) is added as a Wi-Fi device, band unknown; one it has is left as it lists it.
 */
export function withTplinkStations(hosts: ReadonlyArray<DriverHost>, stations: TplinkResult): DriverHost[] {
  const out = hosts.map(host => ({ ...host }));
  const known = new Map(out.map(host => [sameMac(host.mac), host]));
  const stationsSeen = new Set<string>();
  for (const entry of instances(stations)) {
    const mac = textOf(entry["associatedDeviceMACAddress"]);
    if (mac === null) continue;
    const key = sameMac(mac);
    const existing = known.get(key);
    if (existing && stationsSeen.has(key)) existing.ambiguousMac = true;
    if (!existing && out.length >= 256) continue;
    stationsSeen.add(key);
    if (existing) continue;
    const host: DriverHost = { mac, name: null, ipv4: null, ipv6: [], link: "wifi", connectedSec: null, leaseSec: null, rssiDbm: null };
    known.set(key, host);
    out.push(host);
  }
  return out;
}

/** An EasyMesh client's radio, by the second number of its stack: 2.4 and 5 GHz by name, 6 GHz as Wi-Fi. */
const MESH_RADIOS: Readonly<Record<string, DriverHost["link"]>> = { "1": "wifi_2_4", "2": "wifi_5" };

/**
 * The EasyMesh controller's clients on the EX / NX form (`DEV2_WIFI_APDEV_ASSOCDEV` for Wi-Fi, `…_ETHASSOCDEV` for
 * wired), which some firmware lists instead of the host table (tplinkrouterc6u `client/ex.py`, DigiRouterApp). A Wi-Fi
 * client's band is named only on the first network of its radio (third stack number `1`); a guest or IoT one is Wi-Fi.
 */
export function parseTplinkMeshClients(wifi: TplinkResult, wired: TplinkResult): DriverHost[] {
  const hosts: DriverHost[] = [];
  const admit = hostAdmission(hosts);
  const add = (entry: Record<string, string>, ip: string | undefined, link: DriverHost["link"]): void => {
    if (entry["active"] !== "1") return;
    const mac = textOf(entry["MACAddress"]) ?? "";
    const ipv4 = ipv4Of(ip);
    if ((!mac && !ipv4) || !admit(mac)) return;
    const host = { mac, name: labelOf(entry["X_TP_HostName"]), ipv4, ipv6: [], link, connectedSec: null, leaseSec: null, rssiDbm: null };
    hosts.push(host);
  };
  for (const entry of hostInstances(wifi)) {
    const [, radio = "", bss = ""] = (entry["stack"] ?? "").split(",");
    add(entry, entry["X_TP_IPAddress"], bss === "1" ? (MESH_RADIOS[radio] ?? "wifi") : "wifi");
  }
  for (const entry of hostInstances(wired)) add(entry, entry["IPAddress"], "lan");
  return hosts;
}

// ── SMS ──────────────────────────────────────────────────────────────────────

/** Sent messages get handles of their own range: each box numbers its messages from the start. */
export const TPLINK_SENT_BASE = 1_000_000;

export interface TplinkSms {
  /** The page of its box the message was listed on, and its instance there: what a write names it by. */
  page: number;
  stack: string;
  message: SmsWireMessage;
}

/**
 * One page of a box (`…SMS_RECVMSGENTRY`, `…SMS_SENDMSGENTRY`): the router's own index of each
 * message, who it is from or to, the text and the time (`yyyy-MM-dd HH:mm:ss`).
 */
export function parseTplinkSmsPage(result: TplinkResult, page: number, box: "in" | "out"): TplinkSms[] {
  const out: TplinkSms[] = [];
  for (const entry of instances(result).slice(0, 64)) {
    const index = intOf(entry["index"]);
    const stack = entry["stack"];
    if (index === null || index < 0 || stack === undefined) continue;
    out.push({
      page,
      stack,
      message: wireMessage({
        // Above zero, and apart from the other box's
        index: index + 1 + (box === "out" ? TPLINK_SENT_BASE : 0),
        phone: entry[box === "in" ? "from" : "to"] ?? "",
        date: dateOfParts((entry[box === "in" ? "receivedTime" : "sendTime"] ?? "").split(/[-/.:\sT]+/)),
        unread: box === "in" && entry["unread"] === "1",
        outgoing: box === "out",
        content: entry["content"] ?? "",
      }),
    });
  }
  return out;
}
