/**
 * The console's term help: for each technical word on screen, a one-line explanation (shown on hover or
 * focus) and the place in the user guide that explains it properly (docs/guide/{zh,en}, published on the
 * documentation site). The words are in i18n/help.ts; the "?" marks themselves are drawn by ui/help.ts and can be
 * switched off in FengSui settings → Appearance.
 */
import { HELP_TEXT } from "../i18n/help.ts";
import { type Locale, interpolate } from "./i18n.ts";

/** The documentation site (GitHub Pages on the project's own domain, linked directly: no redirect to depend on). */
export const DOCS_SITE = "https://fengsui.iocky.com/";

export interface HelpTopic {
  /** Guide page (docs/guide/<lang>/<page>.md). */
  page: string;
  /** Its `<a id="…"></a>` anchor. */
  anchor: string;
  /** The term as shown, for the "?" mark's accessible name. */
  term: Readonly<Record<Locale, string>>;
  tip: Readonly<Record<Locale, string>>;
}

/** Where the guide explains each topic; its words are in i18n/help.ts. */
const PLACES = {
  rsrp: { page: "signal", anchor: "rsrp" },
  rsrq: { page: "signal", anchor: "rsrq" },
  sinr: { page: "signal", anchor: "sinr" },
  rssi: { page: "signal", anchor: "rssi" },
  cqi: { page: "signal", anchor: "cqi" },
  mcs: { page: "signal", anchor: "mcs" },
  mimo: { page: "signal", anchor: "mimo" },
  rrc: { page: "signal", anchor: "rrc" },
  qci: { page: "signal", anchor: "qci" },
  wcdma: { page: "signal", anchor: "wcdma" },
  "tx-power": { page: "signal", anchor: "tx-power" },
  band: { page: "bands-and-cells", anchor: "band" },
  bandwidth: { page: "bands-and-cells", anchor: "bandwidth" },
  ca: { page: "bands-and-cells", anchor: "ca" },
  "pcc-scc": { page: "bands-and-cells", anchor: "pcc-scc" },
  anchor: { page: "bands-and-cells", anchor: "anchor" },
  "nsa-sa": { page: "bands-and-cells", anchor: "nsa-sa" },
  arfcn: { page: "bands-and-cells", anchor: "arfcn" },
  pci: { page: "bands-and-cells", anchor: "pci" },
  "cell-id": { page: "bands-and-cells", anchor: "cell-id" },
  neighbors: { page: "bands-and-cells", anchor: "neighbors" },
  "lock-band": { page: "locking", anchor: "lock-band" },
  "lock-cell": { page: "locking", anchor: "lock-cell" },
  "self-heal": { page: "locking", anchor: "self-heal" },
  upnp: { page: "router-switches", anchor: "upnp" },
  dmz: { page: "router-switches", anchor: "dmz" },
  firewall: { page: "router-switches", anchor: "firewall" },
  "wan-ping": { page: "router-switches", anchor: "wan-ping" },
  "fw-mac": { page: "router-switches", anchor: "fw-mac" },
  mlo: { page: "router-switches", anchor: "mlo" },
  dbho: { page: "router-switches", anchor: "dbho" },
  antenna: { page: "router-switches", anchor: "antenna" },
  "mobile-data": { page: "router-switches", anchor: "mobile-data" },
  "sim-pin": { page: "dashboard", anchor: "sim-pin" },
  esim: { page: "dashboard", anchor: "esim" },
  roaming: { page: "dashboard", anchor: "roaming" },
  "airplane-mode": { page: "dashboard", anchor: "airplane-mode" },
  "network-mode": { page: "router-switches", anchor: "network-mode" },
  "operator-select": { page: "router-switches", anchor: "operator-select" },
  apn: { page: "router-switches", anchor: "apn" },
  "data-limit": { page: "router-switches", anchor: "data-limit" },
  ussd: { page: "router-switches", anchor: "ussd" },
  "mac-filter": { page: "devices", anchor: "mac-filter" },
  "time-rule": { page: "devices", anchor: "time-rule" },
} as const satisfies Record<string, Pick<HelpTopic, "page" | "anchor">>;

export type HelpTopicId = keyof typeof PLACES;

// A topic added here without its term and tip in both languages fails the typecheck
const TEXT: Readonly<Record<Locale, Readonly<Record<`term_${HelpTopicId}` | `tip_${HelpTopicId}`, string>>>> = HELP_TEXT;

export const HELP_TOPICS: Readonly<Record<HelpTopicId, HelpTopic>> = Object.fromEntries(
  (Object.keys(PLACES) as HelpTopicId[]).map((id) => [
    id,
    {
      ...PLACES[id],
      term: { "zh-CN": TEXT["zh-CN"][`term_${id}`], en: TEXT.en[`term_${id}`] },
      tip: { "zh-CN": TEXT["zh-CN"][`tip_${id}`], en: TEXT.en[`tip_${id}`] },
    },
  ])
) as Record<HelpTopicId, HelpTopic>;


/** Where the guide explains `id`, in the reader's language. */
export function helpUrl(id: HelpTopicId, locale: Locale): string {
  const topic = HELP_TOPICS[id];
  return `${DOCS_SITE}${locale === "en" ? "en/" : ""}docs/${topic.page}/#${topic.anchor}`;
}

/** The "?" mark's accessible name: what it explains. */
export function helpLabel(id: HelpTopicId, locale: Locale): string {
  return interpolate(HELP_TEXT[locale]["help_label"], { term: HELP_TOPICS[id].term[locale] });
}
