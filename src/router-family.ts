import type { LanSection } from "./lan-settings.ts";
/**
 * The router families FengSui can talk to, chosen with the router connection (FengSui settings → Router).
 * `huawei` is the HiLink stack (the H168-383 is the verified model); every other family has its own
 * driver in `src/drivers/` and counts as a model nobody verified: it reads, and writes what FengSui
 * implements for the family (`writes` below), each as an experimental write (the write gate,
 * `src/device-access.ts`).
 *
 * Zero dependencies: the daemon, the web console and the docs build share these facts.
 */

import type { NetworkMode } from "./cellular.ts";
import { DEVICE_FEATURES, type DeviceFeature, type ReadFeature, WRITE_FEATURES, type WriteFeature, featureAccess } from "./features.ts";

export const ROUTER_FAMILIES = ["huawei", "zte-goform", "zte-zwrt", "pinsu", "tozed", "fiberhome", "nradio", "dlink", "tplink", "openwrt"] as const;

export type RouterFamily = (typeof ROUTER_FAMILIES)[number];

/** Every family but Huawei's: the ones a driver in `src/drivers/` speaks. */
export type DriverFamily = Exclude<RouterFamily, "huawei">;

export const DRIVER_FAMILIES = ROUTER_FAMILIES.filter((f): f is DriverFamily => f !== "huawei");

/**
 * The order brand detection names a router in when it answers more than one family's signature
 * (`src/drivers/detect.ts`). NROS and ZTE's zWRT are OpenWrt underneath (they answer `/ubus` as well),
 * and NROS' module bridge answers HiLink-style paths: the family with pages or objects of its own goes
 * first, plain OpenWrt and HiLink last. A model whose notes name two families connects through the
 * first of them here unless its owner picks the other. D-Link's web interface is told by paths no
 * OpenWrt router has (`data.ria`, its login page), and a D-Link router that runs OpenWrt answers none
 * of them: either is named for what it is.
 */
export const DETECTION_ORDER: ReadonlyArray<RouterFamily> = ["nradio", "zte-zwrt", "fiberhome", "tozed", "pinsu", "zte-goform", "dlink", "tplink", "openwrt", "huawei"];

/** The brand left to FengSui in a connection test or save: told from the router's login-free answers, then stored as a family. */
export const FAMILY_AUTO = "auto";

/** What the console's brand field holds: a family, or "detect it". */
export type RouterFamilyChoice = RouterFamily | typeof FAMILY_AUTO;

export function isRouterFamily(value: unknown): value is RouterFamily {
  return typeof value === "string" && (ROUTER_FAMILIES as ReadonlyArray<string>).includes(value);
}

export function isDriverFamily(value: unknown): value is DriverFamily {
  return isRouterFamily(value) && value !== "huawei";
}

/** What a family reads and writes, and how its owner signs in. */
export interface RouterFamilyFacts {
  /** The user name the router's own login page uses (`""`: the page asks for a password only). */
  defaultUsername: string;
  /** The router's usual address, a hint for the connection form. */
  defaultAddress: string;
  /**
   * The read features the family implements (`src/features.ts`): the sections it reads (the others are
   * not available on it) and the status the 5 s poll reads besides the signal (`battery`, the
   * `simCard`, `airplaneMode`).
   */
  reads: ReadonlyArray<ReadFeature>;
  /**
   * The writes FengSui implements for the routers of this family: a driver family's are what its driver
   * sends, Huawei's are the shared HiLink writes (appendix A.11 of the protocol spec, each only where
   * the identification probe found what it reads back). Each is on by default on every model, as an
   * experimental write until it is verified there; one added here is too, with nothing else to set.
   */
  writes: ReadonlyArray<WriteFeature>;
  /**
   * Who keeps a message's read state on this family (it reads SMS when `reads` names `smsRead`). Left
   * out: the router does, and FengSui follows it. `fengsui`: the family's interface cannot mark a
   * message read, marks every message it lists, or marks one through the endpoint that deletes, so
   * FengSui keeps the state itself and writes none.
   */
  smsReadState?: "fengsui";
  /** Network modes the driver can switch to with a band lock (none: the family's interface has no band lock on record). */
  networkModes: ReadonlyArray<"auto" | "lte" | "nr_sa" | "nr_nsa">;
  /** The driver can lock 5G NR bands (a driver with a band lock locks LTE bands). */
  nrBandLock: boolean;
  /**
   * The network modes the family's `networkMode` write can switch a router to (`src/cellular.ts`), in
   * the order the console lists them; a router that reports its own list is offered that instead.
   */
  selectableModes?: ReadonlyArray<NetworkMode>;
  /** The driver can lock a channel without naming a cell on it (a cell lock otherwise always names its PCI). */
  frequencyLock?: true;
  /**
   * The RATs on which some router of the family locks several candidate cells at once (the session
   * refuses on a model or module that cannot).
   */
  multiCellLock?: ReadonlyArray<"LTE" | "NR">;
  /**
   * Other forms of the family's interface, by the name the driver reports for a router that speaks
   * one (its identification's `variant`): what such a router reads and writes instead of `reads` and
   * `writes` above.
   */
  variants?: Readonly<Record<string, RouterFamilyVariant>>;
  /**
   * The writes that open, on a model where nobody verified them, only once the identification probe
   * (`src/device-profile.ts`) found what each needs, and what that is: HiLink's generic writes, which
   * read back from endpoints a model may lack. A write listed in `writes` without one opens by the
   * facts alone (every driver family's). A write users verified on the model needs no such sign.
   */
  probe?: Readonly<Partial<Record<WriteFeature, ProbeSign>>>;
  /** Which panels to offer after identification. Partial reads can be useful on their own. */
  lan?: Readonly<Partial<Record<LanSection, ProbeSign>>>;
  /**
   * The family's interface names no model on every firmware (only some Pinsu firmware gives a product
   * name, which is shown beside this one): every router of the family goes by this name instead, so that the write gate, the device report and
   * FengSui settings → Device have a model to go by. Left out: the router names its model, and a write waits
   * until FengSui has read it.
   */
  unnamedModel?: string;
  /** The router keeps how 5G attaches (SA, NSA or both) apart from its network mode, on firmware that shows it. */
  fiveGMode?: true;
  /**
   * When a cell lock takes effect, where the family's notes say it does not at once: `restart`, a lock
   * and its removal once the router restarts (ZTE goform: the community's ZTE script and notes library
   * B); `unlock-toggle`, a removal once the network mode is switched or the router restarts (ZTE zWRT:
   * the same script). FengSui restarts or switches nothing for it; the console and Supported devices say so.
   */
  cellLockEffect?: "restart" | "unlock-toggle";
}

/** The model a router of `family` goes by when its interface names none (`null`: the family's routers name theirs). */
export function unnamedModel(family: RouterFamily): string | null {
  return ROUTER_FAMILY_FACTS[family].unnamedModel ?? null;
}

/** Recognised entries in the HiLink security menu, independent of the switches inside each page. */
export const SECURITY_MENU = ["macfilter", "lanipfilter", "virtualserver", "sipalgsettings", "upnp", "urlfilter"] as const;

/** An endpoint of the identification probe that answered, with these tags in its answer (names only, never values). */
export interface ProbeAnswer {
  path: string;
  tags?: ReadonlyArray<string>;
  /** In a sign's `any`: counts only where the security menu was read whole and shows the sign's own entry. */
  needsMenu?: true;
}

/**
 * What the identification probe must have found for a write: every answer of `all`, at least one of
 * `any`, and with `lteBands` the LTE bands of the router's band list.
 */
export interface ProbeSign {
  all?: ReadonlyArray<ProbeAnswer>;
  any?: ReadonlyArray<ProbeAnswer>;
  lteBands?: true;
  /** A known security menu can hide an endpoint that still answers. Older layouts retain their endpoint checks. */
  menu?: (typeof SECURITY_MENU)[number];
  /** An allowlisted module switch: 1 enables the write, 0 explicitly disables it. */
  enabledSwitch?: { path: string; tag: string };
}

/** The H168-383's lock endpoint for 5G bands, channels and cells (protocol notes 4.2). */
const LOCK_FREQ = "/api/net/lock-freq";

/** `net/net-mode` with the settings a generic band lock or mode change sends back and checks. */
const NET_MODE_SETTINGS: ProbeAnswer = { path: "/api/net/net-mode", tags: ["NetworkMode", "NetworkBand", "LTEBand"] };
/** `net/net-mode` or `net/net-mode-list`: the router has the `net` module (`net/reconnect`, `net/register` and `net/plmn-list` are in it). */
const NET_MODULE: ReadonlyArray<ProbeAnswer> = [{ path: "/api/net/net-mode" }, { path: "/api/net/net-mode-list" }];

/**
 * The domain list, or its options where the security menu shows its page: the H168-383 answers `100002`
 * for the list while its switch is off. The options alone prove nothing, another model may name them as 0. Not `firewall-switch`: identifying that model does not read it.
 */
const DOMAIN_FILTER: ReadonlyArray<ProbeAnswer> = [
  { path: "/api/security/url-filter" },
  { path: "/api/security/feature-switch", tags: ["url_whitelist_display", "url_devmac_enable"], needsMenu: true },
];

/**
 * A form of a family's interface some of its routers speak, with fewer of the family's features on
 * record (FiberHome's Pro series). The driver says which form a router speaks; until it has, a model on
 * record with the form (`models`) counts as speaking it.
 */
export interface RouterFamilyVariant {
  /** The models on record with this form (their name as the router reports it). */
  models: ReadonlyArray<string>;
  reads: RouterFamilyFacts["reads"];
  writes: ReadonlyArray<WriteFeature>;
}

/**
 * Connected devices (`topology`) and SMS are read where a family's interface for them is on record
 * (`docs/dev/sources.md` §18.3 and §18.4 name each source).
 */
export const ROUTER_FAMILY_FACTS: Readonly<Record<RouterFamily, RouterFamilyFacts>> = {
  huawei: {
    defaultUsername: "admin",
    defaultAddress: "192.168.8.1",
    reads: ["telemetry", "neighbors", "topology", "smsRead", "battery", "simCard", "routerLog", "upnpMappings"],
    // The shared writes of a HiLink model (the H168-383's own requests for its locks, switches and
    // access control among them, where the router has their endpoints). The H168-383 has those verified
    // and goes by this list for what came later, as every model does
    writes: [
      "bandLock", "cellLock", "reboot", "reconnect", "mobileData", "securitySwitches", "wifi", "antenna", "accessControl", "firewallMacFilter", "smsWrite", "deviceNickname", "dhcpReservation",
      "ipFilter",
      "domainFilter",
      "portForward",
      "sipAlg",
      "networkMode", "operatorSelect", "roaming", "trafficReset", "ussd",
    ],
    networkModes: ["auto", "lte", "nr_sa"],
    nrBandLock: true,
    // What each generic write reads back, or for a write-only endpoint the module it belongs to (protocol spec A.11, A.12)
    lan: {
      dhcp: { any: [{ path: "/api/dhcp/settings" }, { path: "/api/dhcp/static-addr-info" }] },
      ipFilter: { menu: "lanipfilter", all: [{ path: "/api/security/feature-switch" }, { path: "/api/security/lan-ip-filter" }] },
      domainFilter: { menu: "urlfilter", all: [{ path: "/api/security/feature-switch" }], any: DOMAIN_FILTER },
      portForward: { menu: "virtualserver", all: [{ path: "/api/security/feature-switch" }, { path: "/api/security/virtual-servers" }] },
      upnpMappings: { menu: "upnp", enabledSwitch: { path: "/api/security/feature-switch", tag: "upnp_portmapping_display" }, all: [{ path: "/api/security/upnp", tags: ["UpnpStatus"] }] },
      sipAlg: { menu: "sipalgsettings", all: [{ path: "/api/security/sip", tags: ["SipStatus", "SipPort"] }] },
      routerLog: { enabledSwitch: { path: "/config/global/config.xml", tag: "systemlog_enabled" } },
    },
    probe: {
      // `net/net-mode-list` advertises LTE bands, and `net/net-mode` has what the write sends back
      bandLock: { lteBands: true, all: [NET_MODE_SETTINGS] },
      // `net/lock-freq` answers with a side to lock (the H168-383 refuses this read; the H165-383 answers it, #71), or with the N5368X's plain fields for one 4G lock
      cellLock: { any: [{ path: LOCK_FREQ, tags: ["lte_info.lock_mode"] }, { path: LOCK_FREQ, tags: ["nr_info.lock_mode"] }, { path: LOCK_FREQ, tags: ["Enable", "Freq", "Band", "CellId"] }] },
      // The three switches the write reads first and writes back whole
      securitySwitches: {
        all: [
          { path: "/api/security/upnp", tags: ["UpnpStatus"] },
          { path: "/api/security/dmz", tags: ["DmzStatus", "DmzIPAddress"] },
          { path: "/api/security/firewall-switch", tags: ["FirewallMainSwitch", "FirewallIPFilterSwitch", "FirewallWanPortPingSwitch", "firewallmacfilterswitch", "firewallurlfilterswitch"] },
        ],
      },
      // JSON: the write itself refuses an answer without both switches
      wifi: { all: [{ path: "/api/wlan/wlandbho" }] },
      antenna: { all: [{ path: "/api/device/antenna_set_type", tags: ["antennasettype"] }] },
      deviceNickname: { all: [{ path: "/api/system/HostInfo", tags: ["@nickname"] }] },
      dhcpReservation: { all: [{ path: "/api/dhcp/settings", tags: ["DhcpIPAddress", "DhcpLanNetmask", "DhcpStatus"] }, { path: "/api/dhcp/static-addr-info" }, { path: "/api/system/HostInfo" }] },
      ipFilter: { menu: "lanipfilter", all: [{ path: "/api/security/feature-switch" }, { path: "/api/security/lan-ip-filter" }, { path: "/api/system/HostInfo" }] },
      domainFilter: { menu: "urlfilter", all: [{ path: "/api/security/feature-switch" }, { path: "/api/system/HostInfo" }], any: DOMAIN_FILTER },
      portForward: { menu: "virtualserver", all: [{ path: "/api/security/feature-switch" }, { path: "/api/security/virtual-servers" }, { path: "/api/dhcp/settings", tags: ["DhcpIPAddress", "DhcpLanNetmask"] }] },
      sipAlg: { menu: "sipalgsettings", all: [{ path: "/api/security/sip", tags: ["SipStatus", "SipPort"] }] },
      firewallMacFilter: { menu: "macfilter", enabledSwitch: { path: "/api/global/module-switch", tag: "fw_macfilter_enabled" }, all: [{ path: "/api/system/HostInfo" }] },
      accessControl: { all: [{ path: "/api/wlan/multi-macfilter-settings-ex", tags: ["enable", "wifimacfilterstatus"] }, { path: "/api/system/HostInfo" }] },
      // `device/control` is in the module of `device/information`
      reboot: { all: [{ path: "/api/device/information" }] },
      reconnect: { any: NET_MODULE },
      mobileData: { all: [{ path: "/api/dialup/mobile-dataswitch", tags: ["dataswitch"] }] },
      smsWrite: { all: [{ path: "/api/sms/sms-count", tags: ["LocalUnread", "LocalInbox"] }] },
      // The write takes only a mode `net/net-mode-list` names
      networkMode: { all: [NET_MODE_SETTINGS, { path: "/api/net/net-mode-list" }] },
      operatorSelect: { any: NET_MODULE },
      // `dialup/connection` is in that module; the write reads it first and writes nothing when it lacks the settings it must send back
      roaming: { all: [{ path: "/api/dialup/mobile-dataswitch" }] },
      // The statistics module; the USSD write reads its switch first
      trafficReset: { all: [{ path: "/api/global/module-switch", tags: ["statistic_enabled"] }] },
      ussd: { enabledSwitch: { path: "/api/global/module-switch", tag: "ussd_enabled" } },
    },
  },
  "zte-goform": {
    defaultUsername: "",
    defaultAddress: "192.168.0.1",
    reads: ["telemetry", "neighbors", "topology", "smsRead", "battery", "simCard"],
    writes: ["bandLock", "cellLock", "reboot", "reconnect", "mobileData", "smsWrite", "networkMode", "operatorSelect", "simSlot", "simPin", "roaming", "apn", "dataLimit", "ussd"],
    networkModes: ["auto", "lte", "nr_sa", "nr_nsa"],
    nrBandLock: true,
    selectableModes: ["auto", "nr_sa", "nr_nsa", "lte", "lte_wcdma", "wcdma"],
    cellLockEffect: "restart",
  },
  "zte-zwrt": {
    defaultUsername: "",
    defaultAddress: "192.168.0.1",
    reads: ["telemetry", "neighbors", "topology", "smsRead", "battery", "simCard"],
    writes: ["bandLock", "cellLock", "reboot", "reconnect", "mobileData", "smsWrite", "networkMode", "operatorSelect", "simSlot", "simPin", "roaming", "apn", "dataLimit", "neighborScan"],
    networkModes: ["auto", "lte", "nr_sa", "nr_nsa"],
    nrBandLock: true,
    selectableModes: ["auto", "nr_sa", "nr_nsa", "lte", "lte_wcdma", "wcdma"],
    cellLockEffect: "unlock-toggle",
  },
  pinsu: {
    defaultUsername: "admin",
    defaultAddress: "192.168.0.1",
    reads: ["telemetry", "topology", "battery"],
    writes: ["bandLock", "cellLock", "reboot", "reconnect", "mobileData", "networkMode", "simSlot", "roaming"],
    unnamedModel: "Pinsu",
    fiveGMode: true,
    networkModes: ["auto", "lte", "nr_sa"],
    nrBandLock: true,
    selectableModes: ["auto", "nr_sa", "lte"],
  },
  tozed: {
    defaultUsername: "admin",
    defaultAddress: "192.168.0.1",
    reads: ["telemetry", "neighbors", "smsRead"],
    writes: ["bandLock", "cellLock", "reboot", "mobileData", "smsWrite", "networkMode", "ussd"],
    smsReadState: "fengsui",
    networkModes: ["auto", "lte", "nr_sa", "nr_nsa"],
    nrBandLock: true,
    selectableModes: ["auto", "nr_sa", "nr_nsa", "lte", "wcdma"],
  },
  fiberhome: {
    defaultUsername: "admin",
    defaultAddress: "192.168.8.1",
    reads: ["telemetry", "neighbors", "smsRead", "airplaneMode"],
    writes: ["bandLock", "cellLock", "reboot", "smsWrite", "networkMode", "airplaneSwitch"],
    networkModes: ["auto", "lte", "nr_sa", "nr_nsa"],
    nrBandLock: true,
    selectableModes: ["auto", "nr_sa", "nr_nsa", "lte"],
    // LG6151M's cell list (`app_set_cell_list`) and the Pro series' table of cells: one or more cells, 4G or 5G
    multiCellLock: ["LTE", "NR"],
    // The Pro series (`/fh_api/`): the nodes its own page reads and writes, SMS listed and marked read
    variants: { pro: { models: ["LG6851F"], reads: ["telemetry", "smsRead", "airplaneMode"], writes: ["bandLock", "cellLock", "reboot", "mobileData", "smsWrite", "networkMode", "roaming", "airplaneSwitch"] } },
  },
  nradio: {
    defaultUsername: "root",
    defaultAddress: "192.168.66.1",
    // NROS 2 (C2000 MAX 2.1.7, C2000 Pro 2.2.5)
    reads: ["telemetry", "neighbors", "topology", "smsRead"],
    writes: ["bandLock", "cellLock", "reboot", "reconnect", "mobileData", "antenna", "smsWrite", "networkMode", "simSlot", "apn", "neighborScan"],
    // The router's page marks a message read by a delete with one more field, which a firmware may ignore
    smsReadState: "fengsui",
    networkModes: ["auto", "lte", "nr_sa", "nr_nsa"],
    nrBandLock: true,
    // 3G only and 2G only as well, on a module whose own list names them (read in the session)
    selectableModes: ["auto", "nr_sa", "nr_nsa", "lte"],
    frequencyLock: true,
    // The first generation (NROS 1): its web interface has no SMS on record. The driver goes by the version the router shows
    variants: {
      nros1: {
        models: ["C8-668GL", "C8-660", "C8-620", "C8-520", "C8-500", "C5800-500", "C2000 Ultra", "C2000", "C3000", "C5000", "C5200", "C9100"],
        reads: ["telemetry", "neighbors", "topology"],
        writes: ["bandLock", "cellLock", "reboot", "reconnect", "mobileData", "antenna", "networkMode"],
      },
    },
  },
  dlink: {
    defaultUsername: "admin",
    defaultAddress: "192.168.0.1",
    // The web interface of the DWR 4G routers: its notes name no nearby cells and no band or cell lock
    reads: ["telemetry", "topology", "smsRead", "simCard"],
    writes: ["reboot", "reconnect", "mobileData", "smsWrite", "networkMode", "apn", "ussd"],
    networkModes: [],
    nrBandLock: false,
    selectableModes: ["auto", "lte", "wcdma", "gsm"],
  },
  tplink: {
    // The page asks for a password only: the user name is its own (`admin` on the MR series, `user` on the EX and NX series)
    defaultUsername: "",
    defaultAddress: "192.168.1.1",
    // The MR series (text requests): the signal and the band (the cell on firmware with a cell lock), SMS with the sent box, and what
    // the page's own forms write: band selection (4G), cell lock, the cellular settings, the data limit, the PIN, USSD
    reads: ["telemetry", "topology", "smsRead", "simCard"],
    writes: ["bandLock", "cellLock", "reboot", "reconnect", "mobileData", "antenna", "smsWrite", "simPin", "networkMode", "operatorSelect", "roaming", "apn", "dataLimit", "trafficReset", "ussd"],
    // The page's band selection leaves the network mode alone
    networkModes: [],
    // The EX and NX series select 5G bands as well; the MR series' session refuses them
    nrBandLock: true,
    // A router of the EX and NX series lists its own; the MR series has the first, 4G only and 3G only
    selectableModes: ["auto", "nr_sa", "nr_nsa", "nr_lte", "lte", "lte_wcdma", "wcdma"],
    variants: {
      // The EX and NX series (JSON requests): the serving cells one by one, SMS without the sent box, the same forms under other names
      // (the access point as a profile, or where the page keeps several at once, as a table of FengSui's own)
      ex: {
        models: [
          "Archer NX200",
          "NX510v",
          "Archer NX510v",
          "NX540v",
          "Archer NX540v",
          "Archer NX205",
          "Archer NX505",
          "Archer NX600",
          "Archer NX200-Outdoor",
          "NE200-Outdoor",
          "Archer MX1500",
          "Archer MX700",
          "MX515v",
          "Archer MR550",
          "Archer MR500-Outdoor",
          "M8550",
        ],
        reads: ["telemetry", "topology", "smsRead", "simCard"],
        writes: ["bandLock", "cellLock", "reboot", "reconnect", "mobileData", "antenna", "smsWrite", "simPin", "networkMode", "operatorSelect", "roaming", "apn", "dataLimit", "trafficReset", "ussd"],
      },
      // The Deco line (LuCI forms): the modem's signal without a band or a cell, the mesh's devices, a restart; no SMS in its page
      deco: { models: ["Deco X50-5G", "X50-5G"], reads: ["telemetry", "topology", "simCard"], writes: ["reboot"] },
    },
  },
  openwrt: {
    defaultUsername: "root",
    defaultAddress: "192.168.1.1",
    reads: ["telemetry", "neighbors", "topology", "smsRead", "simCard", "airplaneMode"],
    writes: ["bandLock", "cellLock", "reboot", "reconnect", "mobileData", "smsWrite", "networkMode", "operatorSelect", "airplaneSwitch", "simPin", "apn"],
    smsReadState: "fengsui",
    networkModes: ["auto", "lte", "nr_sa", "nr_nsa"],
    nrBandLock: true,
    // The module's own list is read in the session (a Quectel module also has 3G only, a Fibocom one two modes)
    selectableModes: ["auto", "nr_sa", "nr_nsa", "lte"],
    // A Quectel module's `AT+QNWLOCK="common/4g"` takes several LTE cells; its 5G lock and Fibocom's take one
    multiCellLock: ["LTE"],
  },
};

/**
 * The form of the family's interface a router speaks (`null`: the family's own): the one its driver
 * reported (`reported`; `null` for the family's own), else, nothing reported yet, the one its model is
 * on record with. A name the family does not have counts as its own form.
 */
export function routerVariant(family: RouterFamily, reported: string | null | undefined, model?: string | null): string | null {
  const variants = ROUTER_FAMILY_FACTS[family].variants ?? {};
  if (reported !== undefined) return reported !== null && Object.keys(variants).includes(reported) ? reported : null;
  const name = model?.trim().toLowerCase();
  if (!name) return null;
  return Object.entries(variants).find(([, form]) => form.models.some((known) => known.toLowerCase() === name))?.[0] ?? null;
}

/** What a router of the family reads and writes in the form it speaks (`null`: the family's own). */
export function familyCapabilities(family: RouterFamily, variant: string | null = null): Pick<RouterFamilyFacts, "reads" | "writes"> {
  const facts = ROUTER_FAMILY_FACTS[family];
  return (variant !== null ? facts.variants?.[variant] : undefined) ?? facts;
}

/**
 * Every feature FengSui implements for a router of this family that nobody verified (in the form of
 * its interface it speaks): the reads its interface provides (signal, nearby cells, connected devices,
 * SMS, the status) and its writes, in the registry's order. A model is verified by reports once each of
 * these is confirmed on a real one of it (`isReportVerifiedModel`, firmware.ts).
 */
export function familyFeatures(family: RouterFamily, variant: string | null = null): Array<{ feature: DeviceFeature; access: "read" | "write" }> {
  const facts = familyCapabilities(family, variant);
  const reads: ReadonlyArray<string> = facts.reads;
  const writes: ReadonlyArray<string> = facts.writes;
  return DEVICE_FEATURES.filter((feature) => (featureAccess(feature) === "read" ? reads : writes).includes(feature)).map((feature) => ({ feature, access: featureAccess(feature) }));
}

/** Some form of the family's interface has this write (the gate decides for the router in use, by the form it speaks). */
export function familyWritesAnywhere(family: RouterFamily, feature: string): boolean {
  const facts = ROUTER_FAMILY_FACTS[family];
  return [facts, ...Object.values(facts.variants ?? {})].some((form) => (form.writes as ReadonlyArray<string>).includes(feature));
}

/** Every write some family implements for a router nobody verified (an experimental write: sent once, read back after), in the registry's order. */
export const FAMILY_WRITE_FEATURES: ReadonlyArray<WriteFeature> = WRITE_FEATURES.filter((feature) => ROUTER_FAMILIES.some((family) => familyWritesAnywhere(family, feature)));

/** FengSui implements the feature for routers of this family (in that form of its interface; nobody verified it on a real one). */
export function familyImplements(family: RouterFamily, feature: string, variant: string | null = null): boolean {
  return familyFeatures(family, variant).some((entry) => entry.feature === feature);
}

/** The family's name as the console and the docs show it. */
export const ROUTER_FAMILY_LABELS: Readonly<Record<RouterFamily, { "zh-CN": string; en: string }>> = {
  huawei: { "zh-CN": "华为（HiLink，含博纬、鼎桥、源 Link）", en: "Huawei (HiLink, also Brovi, TD Tech, SoyeaLink)" },
  "zte-goform": { "zh-CN": "中兴（goform 网页接口）", en: "ZTE (goform web interface)" },
  "zte-zwrt": { "zh-CN": "中兴（zWRT 接口，G5 / U60 / U50 系列）", en: "ZTE (zWRT interface: G5, U60, U50 series)" },
  pinsu: { "zh-CN": "品速", en: "Pinsu" },
  tozed: { "zh-CN": "通则康威 / ZLT（含联通 VN007）", en: "Tozed / ZLT (also China Unicom VN007)" },
  fiberhome: { "zh-CN": "烽火", en: "FiberHome" },
  nradio: { "zh-CN": "鲲鹏无限（NRadio）", en: "NRadio" },
  dlink: { "zh-CN": "D-Link（DWR 系列 4G 路由器）", en: "D-Link (DWR series 4G routers)" },
  tplink: { "zh-CN": "TP-Link（Archer MR / NX 系列与 Deco 5G）", en: "TP-Link (Archer MR and NX series, Deco 5G)" },
  openwrt: { "zh-CN": "OpenWrt + 移远 / 广和通模组", en: "OpenWrt with a Quectel or Fibocom module" },
};

/** Map a family hint of the stored settings (absent before 1.8.3: Huawei). */
export function routerFamilyOf(value: unknown): RouterFamily {
  return isRouterFamily(value) ? value : "huawei";
}
