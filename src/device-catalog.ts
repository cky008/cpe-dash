import { deviceIssueUrl } from "./feedback.ts";
import { UNSUPPORTED_FEATURES, type UnsupportedFeature, VERIFIED_FEATURES, VERIFIED_FIRMWARE, type VerifiedFeature, confirmedSwitches, isProtocolVerified, isReportVerifiedModel, isVerifiedModel, reportVerifiedModels } from "./firmware.ts";
import { type DeviceFeature, FEATURES, FEATURE_COLUMNS, type FeatureColumn, type FeatureRecord, SECURITY_SWITCHES, featureAccess } from "./features.ts";
import { DETECTION_ORDER, ROUTER_FAMILY_FACTS, ROUTER_FAMILY_LABELS, type RouterFamily, familyImplements, routerVariant } from "./router-family.ts";
import type { SupportedLocale } from "./types.ts";

/**
 * Every router model FengSui's interface notes record, by brand, and what FengSui does on each: the one
 * list of models (the "Supported devices" guide page is written from it, between `<!-- devices:begin -->`
 * and `<!-- devices:end -->` in docs/guide/{zh,en}/supported-devices.md; test/device-catalog.test.ts keeps
 * the pages identical to `supportedDevicesSection`, and every model of docs/dev/device-notes.md in the list).
 *
 * A cell's mark comes from three layers, in this order: what FengSui implements for the interface the
 * model connects through (the brand's facts, `ROUTER_FAMILY_FACTS`); what is particular to the model
 * (`MODEL_FACTS`: a condition makes the cell △, an absence —); and what someone verified on a real router
 * (`VERIFIED_FEATURES` makes it ✓, `UNSUPPORTED_FEATURES` —). A cell FengSui has nothing for stays empty.
 * The daemon gives the console the row of the router it talks to (`deviceSupportRow`); the table itself
 * stays on the documentation site.
 *
 * The Huawei HiLink models of the "Tested on" list of Salamek/huawei-lte-api (README at df87e5f,
 * 2026-08-13) are in the list too (facts only, none of its code; the guide credits it once, on "Other
 * models and brands").
 */

/** ✓ verified, ? implemented and on by default (waiting for a report), △ partial or conditional, — not available; `""`: FengSui has nothing for it yet. */
export type SupportMark = "✓" | "?" | "△" | "—" | "";

/**
 * How the model is built: an indoor or outdoor CPE, a mobile router (the only kind with a battery), a USB
 * modem, a cellular module (in an OpenWrt router) or an industrial gateway.
 */
export type DeviceForm = "indoor" | "outdoor" | "mobile" | "usb" | "module" | "gateway";

/** A section of the page: one brand, or several sold on one interface. */
export interface CatalogSection {
  id: "huawei" | "brovi" | "td-tech" | "soyealink" | "zte" | "pinsu" | "tozed" | "fiberhome" | "nradio" | "openwrt" | "reference" | "dlink" | "tplink";
  zh: string;
  en: string;
  /** What the notes say of the models FengSui has no implementation for: the whole brand, or the rows of it left empty. */
  about?: { zh: string; en: string };
}

export type CatalogSectionId = CatalogSection["id"];

export const CATALOG_SECTIONS: ReadonlyArray<CatalogSection> = [
  { id: "huawei", zh: "华为", en: "Huawei" },
  { id: "brovi", zh: "博纬（华为智选）", en: "Brovi" },
  { id: "td-tech", zh: "鼎桥", en: "TD Tech" },
  { id: "soyealink", zh: "源 Link", en: "SoyeaLink" },
  { id: "zte", zh: "中兴", en: "ZTE" },
  { id: "pinsu", zh: "品速", en: "Pinsu" },
  { id: "tozed", zh: "通则康威 / ZLT（含联通 VN007）", en: "Tozed / ZLT (also China Unicom VN007)" },
  { id: "fiberhome", zh: "烽火", en: "FiberHome" },
  { id: "nradio", zh: "鲲鹏无限（NRadio）", en: "NRadio" },
  { id: "openwrt", zh: "OpenWrt + 移远 / 广和通模组", en: "OpenWrt with a Quectel or Fibocom module" },
  { id: "reference", zh: "展锐 / 高通公版方案", en: "UNISOC and Qualcomm reference designs" },
  {
    id: "dlink",
    zh: "D-Link",
    en: "D-Link",
    about: {
      zh: "资料记载这几款用 OpenWrt 的 LuCI 接口，公开资料里找不到它们读取信号的接口，烽燧还没有实现；其中 DWR-2000M 的管理页只走 HTTPS，它的蜂窝模组接口对管理账号是关着的",
      en: "The notes say these use OpenWrt's LuCI interface, and no public record names how they report the signal, so FengSui has no implementation for them yet; the DWR-2000M's page is HTTPS only, and its cellular module's interface is closed to the admin account",
    },
  },
  {
    id: "tplink",
    zh: "TP-Link",
    en: "TP-Link",
    about: {
      zh: "这两款是 TP-Link 国内版的管理页，公开资料里找不到它读取蜂窝信号的接口，烽燧还没有实现",
      en: "These two have the page of TP-Link's China models, and no public record names how it reports the cellular signal, so FengSui has no implementation for them yet",
    },
  },
];

/** The section a model only known from a report goes under: the brand of the interface it connected through. */
const FAMILY_SECTION: Readonly<Record<RouterFamily, CatalogSectionId>> = {
  huawei: "huawei",
  "zte-goform": "zte",
  "zte-zwrt": "zte",
  pinsu: "pinsu",
  tozed: "tozed",
  fiberhome: "fiberhome",
  nradio: "nradio",
  dlink: "dlink",
  tplink: "tplink",
  openwrt: "openwrt",
};

export interface CatalogModel {
  section: CatalogSectionId;
  /** Who makes it, shown before the model where a section lists several makers. */
  maker?: string;
  model: string;
  /** What the router reports itself as when that differs from the name it is sold under (shown in brackets). */
  code?: string;
  /** Other names the router may report: recognised, not shown. */
  aliases?: ReadonlyArray<string>;
  /** The interfaces its notes name (none: FengSui has no implementation for it). Brand detection picks the first in `DETECTION_ORDER`. */
  families: ReadonlyArray<RouterFamily>;
  /** `null`: no particular form (a row that stands for every router of a brand whose routers name no model). */
  form: DeviceForm | null;
}

type Spec = [model: string, form: DeviceForm | null, extra?: Partial<Pick<CatalogModel, "maker" | "code" | "aliases" | "families">>];

function models(section: CatalogSectionId, families: ReadonlyArray<RouterFamily>, list: ReadonlyArray<Spec>): CatalogModel[] {
  return list.map(([model, form, extra]) => ({ section, model, form, families, ...extra }));
}

const ZTE_BOTH: ReadonlyArray<RouterFamily> = ["zte-zwrt", "zte-goform"];
const ZTE_ZWRT: ReadonlyArray<RouterFamily> = ["zte-zwrt"];
const FIBOCOM = { maker: "Fibocom" } as const;
const QUECTEL = { maker: "Quectel" } as const;

/** The models, by section, as the interface notes (cpe-specs, cpe-protocal) and docs/dev/device-notes.md list them. */
export const DEVICE_CATALOG: ReadonlyArray<CatalogModel> = [
  ...models("huawei", ["huawei"], [
    ["H168-383", "indoor"],
    ["H165-383", "indoor"],
    ["H158-381", "indoor"],
    ["H155-381", "indoor"],
    ["H155-382", "indoor"],
    ["H155-383", "indoor"],
    ["H153-381", "indoor"],
    ["H138-380", "indoor"],
    ["H122-373", "indoor"],
    ["H112-373", "indoor"],
    ["H112-372", "indoor"],
    ["H112-370", "indoor"],
    ["H352-381", "outdoor"],
    ["H312-371", "outdoor"],
    ["N5368X", "outdoor"],
    ["B818-263", "indoor"],
    ["B818-260", "indoor"],
    ["B715s-23c", "indoor"],
    ["B628-265", "indoor"],
    ["B628-350", "indoor"],
    ["B618s-22d", "indoor"],
    ["B618s-65d", "indoor"],
    ["B612-233", "indoor"],
    ["B612s-25d", "indoor"],
    ["B535-836", "indoor"],
    ["B535-232", "indoor"],
    ["B528s-23a", "indoor", { aliases: ["B528s"] }],
    ["B525s-23a", "indoor"],
    ["B525s-65a", "indoor"],
    ["B316-855", "indoor"],
    ["B315s-22", "indoor"],
    ["B315s-936", "indoor"],
    ["B311-221", "indoor"],
    ["B311-521", "indoor"],
    ["B311As-853", "indoor"],
    ["B311B-853", "indoor"],
    ["B310s-22", "indoor"],
    ["B310s-927", "indoor"],
    ["B310As-852", "indoor"],
    ["E5180s-22", "indoor"],
    ["E5186s-22a", "indoor"],
    ["E6888-982", "mobile"],
    ["E6878-370", "mobile"],
    ["E6878-870", "mobile"],
    ["E5885Ls-93a", "mobile"],
    ["E5785-320", "mobile"],
    ["E5785Lh-22c", "mobile"],
    ["E5577Cs-321", "mobile"],
    ["E5576-320", "mobile"],
    ["E5576-855", "mobile"],
    ["E5573s-320", "mobile"],
    ["E8231", "usb"],
    ["E8372h-153", "usb"],
    ["E8372h-320", "usb"],
    ["E8372h-608", "usb"],
    ["E3372", "usb"],
    ["E3372h-153", "usb"],
    ["E3131", "usb"],
    ["E3531", "usb"],
    ["E5530As-2", "usb"],
  ]),
  ...models("brovi", ["huawei"], [
    ["H155-380", "indoor"],
    ["H151-370", "indoor"],
  ]),
  ...models("td-tech", ["huawei"], [
    ["MT5710-CN", "gateway"],
    ["MH5000-31", "gateway"],
    ["MH5000-82M", "gateway"],
    ["MT5700M-CN", "module"],
  ]),
  ...models("soyealink", ["huawei"], [
    ["B535-333", "indoor"],
    ["B535-932", "indoor"],
    ["B628-540", "indoor"],
    ["SLT869-A51", "indoor", { aliases: ["SLT869"] }],
    ["SRT873", "indoor"],
  ]),
  ...models("zte", ["zte-goform"], [
    ["U60 Pro", "mobile", { code: "MU5250", families: ZTE_BOTH }],
    ["G5 Ultra", "indoor", { code: "MC8530", families: ZTE_BOTH }],
    ["G5 Ultra", "indoor", { code: "MC8531", families: ZTE_BOTH }],
    ["G5 Pro", "indoor", { code: "MC8512", families: ZTE_BOTH }],
    ["G5TS", "indoor", { code: "MC8520", aliases: ["G5 TS"], families: ZTE_BOTH }],
    ["G5F", "outdoor", { code: "MC7510", aliases: ["G51F"], families: ZTE_BOTH }],
    ["G5 Max", "outdoor", { code: "MC7520", families: ZTE_ZWRT }],
    ["G5 Max", "outdoor", { code: "MC7530CA", aliases: ["MC7530"], families: ZTE_ZWRT }],
    ["G5 Plus", "outdoor", { code: "MC7500", families: ZTE_ZWRT }],
    ["G5 Pro", "indoor", { code: "MC8532B", families: ZTE_ZWRT }],
    ["G5TC", "indoor", { code: "MC7523", families: ZTE_ZWRT }],
    ["MC888D", "indoor", { families: ZTE_BOTH }],
    ["U50 Pro", "mobile", { code: "MU5120", families: ZTE_BOTH }],
    ["MC8510", "indoor"],
    ["G5C", "indoor"],
    ["G5B", "indoor"],
    ["MC888 Ultra", "indoor"],
    ["MC888 Pro", "indoor"],
    ["MC888", "indoor"],
    ["MC888S", "indoor"],
    ["MC8020", "indoor"],
    ["MC801A", "indoor"],
    ["MC801A1", "indoor"],
    ["MC801", "indoor"],
    ["MC889 Pro", "outdoor"],
    ["MC889A Pro", "outdoor"],
    ["MC889", "outdoor"],
    ["MC7010", "outdoor"],
    ["MC7010D", "outdoor"],
    ["MC8830", "gateway"],
    ["MU5001", "mobile"],
    ["MU5001A", "mobile"],
    ["MU5001U", "mobile"],
    ["MU5002", "mobile"],
    ["MU510", "mobile"],
    ["U50", "mobile"],
    ["U50S", "mobile"],
    ["U30 Air", "mobile"],
    ["U10S Pro", "mobile"],
    ["F50 Pro", "mobile"],
    ["F50", "mobile"],
    ["MF971R", "mobile"],
    ["MF935", "mobile"],
    ["MF920U", "mobile"],
    ["MF79U", "usb"],
    ["MF297D", "indoor"],
    ["MF289F", "indoor"],
    ["MF286", "indoor"],
    ["MF286A", "indoor"],
    ["MF286C", "indoor"],
    ["MF286D", "indoor"],
    ["MF286R", "indoor"],
    ["MF283+", "indoor"],
    ["MF283U", "indoor"],
    ["MF253S", "indoor"],
  ]),
  ...models("pinsu", ["pinsu"], [
    ["R200C", "indoor"],
    ["R200", "indoor"],
    ["R200P", "indoor"],
    ["R100", "indoor"],
    ["PS-R500", "indoor"],
    ["PS-R600", "indoor"],
    ["U200", "mobile"],
    ["M1", "mobile"],
    ["M200", "mobile"],
    ["M200 Pro", "mobile"],
    ["PS-M50", "mobile"],
    ["F10", "mobile"],
    // Not every firmware names the product: every Pinsu router goes by this row, and a report of one is registered here
    ["Pinsu", null],
  ]),
  ...models("tozed", ["tozed"], [
    ["VN007", "indoor"],
    ["VN007+", "indoor"],
    ["VN009", "indoor"],
    ["ZLT X20", "indoor"],
    ["ZLT X21", "indoor"],
    ["ZLT X21G", "indoor"],
    ["ZLT X25", "indoor"],
    ["ZLT X28", "indoor"],
    ["ZLT X28 Pro", "indoor"],
    ["ZLT X30", "indoor"],
    ["ZLT X100", "indoor"],
    ["ZLT X300M", "indoor"],
    ["LT500", "indoor"],
    ["ZLT S10", "indoor"],
    ["ZLT S10G", "indoor"],
    ["ZLT S12 Pro", "indoor"],
    ["ZLT S20", "indoor"],
    ["ZLT S25", "indoor"],
    ["ZLT S50", "indoor"],
    ["ZLT X11", "outdoor"],
    ["ZLT P11", "outdoor"],
    ["ZLT P28", "outdoor"],
    ["ZLT T30", "outdoor"],
    ["ZLT T20", "gateway"],
    ["MP510", "gateway"],
    // One note has the M30S on the http.cgi interface, a field report on ZTE's (its reqproc spelling): both are named
    ["ZLT M30S", "mobile", { families: ["tozed", "zte-goform"] }],
    ["ZLT M60", "mobile"],
    // A ZXIC-platform 4G router: ZTE's interface in its reqproc spelling, not http.cgi
    ["ZLT T10D MAX", "indoor", { families: ["zte-goform"] }],
  ]),
  ...models("fiberhome", ["fiberhome"], [
    ["LG6121F", "indoor"],
    ["LG6151M", "indoor"],
    ["LG6121", "indoor"],
    ["LG522", "indoor"],
    // The Pro series: the same calls under `/fh_api/`, another key (ROUTER_FAMILY_FACTS.fiberhome.variants)
    ["LG6851F", "indoor"],
  ]),
  ...models("nradio", ["nradio"], [
    ["C8-668GL", "indoor"],
    ["C8-660", "indoor"],
    ["C8-620", "indoor"],
    ["C8-520", "indoor"],
    ["C8-500", "indoor"],
    ["C5800-500", "indoor"],
    ["C2000 Ultra", "indoor"],
    ["C2000 Max", "indoor"],
    ["C2000 Pro", "indoor"],
    ["C2000", "indoor"],
    ["C3000", "gateway"],
    ["C5000", "gateway"],
    ["C5200", "gateway"],
    ["C9100", "outdoor"],
  ]),
  ...models("openwrt", ["openwrt"], [
    ["RM551E-GL", "module", QUECTEL],
    ["RM530N-GL", "module", QUECTEL],
    ["RM520N-GL", "module", QUECTEL],
    ["RM520N-CN", "module", QUECTEL],
    ["RM521F-GL", "module", QUECTEL],
    ["RM510Q-GL", "module", QUECTEL],
    ["RM505Q-AE", "module", QUECTEL],
    ["RM502Q-AE", "module", QUECTEL],
    ["RM502Q-GL", "module", QUECTEL],
    ["RM500Q-GL", "module", QUECTEL],
    ["RM500Q-AE", "module", QUECTEL],
    ["RM500U-CN", "module", QUECTEL],
    ["RG650E", "module", QUECTEL],
    ["RG650V", "module", QUECTEL],
    ["RG520N-EU", "module", QUECTEL],
    ["RG520N-EB", "module", QUECTEL],
    ["RG520N-CN", "module", QUECTEL],
    ["RG502Q-EA", "module", QUECTEL],
    ["RG501Q-EU", "module", QUECTEL],
    ["RG500Q-EA", "module", QUECTEL],
    ["RG500Q-CN", "module", QUECTEL],
    ["RG500U-CN", "module", QUECTEL],
    ["RG200U-CN", "module", QUECTEL],
    ["EM160R-GL", "module", QUECTEL],
    ["EM12-G", "module", QUECTEL],
    ["EC25", "module", QUECTEL],
    ["EC200U", "module", QUECTEL],
    ["FG370", "module", FIBOCOM],
    ["FG370-NA", "module", FIBOCOM],
    ["FM350-GL", "module", FIBOCOM],
    ["FM160-CN", "module", FIBOCOM],
    ["FM160-EAU", "module", FIBOCOM],
    ["FG160-EAU", "module", FIBOCOM],
    ["FM150-AE", "module", FIBOCOM],
    ["FG150-AE", "module", FIBOCOM],
    ["FM650-CN", "module", FIBOCOM],
    ["L860-GL", "module", FIBOCOM],
    ["L850-GL", "module", FIBOCOM],
    ["GL-X3000", "indoor", { maker: "GL.iNet" }],
    ["GL-XE3000", "mobile", { maker: "GL.iNet" }],
    ["GL-X750V2", "indoor", { maker: "GL.iNet" }],
    ["GL-XE300", "mobile", { maker: "GL.iNet" }],
    ["O1", "indoor", { maker: "Suncomm" }],
    ["O2", "indoor", { maker: "Suncomm" }],
    ["O8 Pro", "indoor", { maker: "Suncomm" }],
    ["CP520", "indoor", { maker: "Kunlun" }],
    ["OpenWrt 5G CPE", "indoor", { maker: "Kunlun" }],
    ["OpenWrt 5G CPE", "indoor", { maker: "Zhilian" }],
    ["OpenWrt 5G CPE", "indoor", { maker: "Trend-Link" }],
    ["RM520N", "indoor", { maker: "QWRT" }],
    ["5G", "indoor", { maker: "ROOter" }],
  ]),
  ...models("reference", ["tozed"], [
    ["V510 mgdb", "indoor", { maker: "UNISOC", aliases: ["V510"], families: ["pinsu"] }],
    ["SRT838", "indoor"],
    ["SRT853", "indoor"],
    ["CPE905", "indoor"],
    ["FNR310", "indoor"],
    ["A50", "indoor"],
    ["H80", "indoor"],
    ["T1", "indoor"],
  ]),
  ...models("dlink", [], [
    ["DWR-2000M", "indoor", { maker: "D-Link" }],
    ["DWR-2101", "mobile", { maker: "D-Link" }],
    ["DWR-953V2", "indoor", { maker: "D-Link" }],
    ["DWR-960", "indoor", { maker: "D-Link", families: ["dlink"] }],
    ["DWR-961", "indoor", { maker: "D-Link", families: ["dlink"] }],
  ]),
  ...models("tplink", [], [
    ["Archer NX200", "indoor", { families: ["tplink"] }],
    ["NX510v", "indoor", { families: ["tplink"], aliases: ["Archer NX510v"] }],
    ["NX540v", "indoor", { families: ["tplink"], aliases: ["Archer NX540v"] }],
    ["Archer NX205", "indoor", { families: ["tplink"] }],
    ["Archer NX505", "indoor", { families: ["tplink"] }],
    ["Archer NX600", "indoor", { families: ["tplink"] }],
    ["Archer NX200-Outdoor", "outdoor", { families: ["tplink"] }],
    ["NE200-Outdoor", "outdoor", { families: ["tplink"] }],
    ["Archer MX1500", "indoor", { families: ["tplink"] }],
    ["Archer MX700", "indoor", { families: ["tplink"] }],
    ["MX515v", "indoor", { families: ["tplink"] }],
    ["Archer MR550", "indoor", { families: ["tplink"] }],
    ["Archer MR500-Outdoor", "outdoor", { families: ["tplink"] }],
    ["M8550", "mobile", { families: ["tplink"] }],
    ["Deco X50-5G", "indoor", { families: ["tplink"], aliases: ["X50-5G"] }],
    ["TL-TR961 5G", "mobile", { aliases: ["TL-TR961"] }],
    ["TL-XDR3020 5G", "indoor", { aliases: ["TL-XDR3020"] }],
    ["Archer MR600", "indoor", { families: ["tplink"] }],
    ["Archer MR402", "indoor", { families: ["tplink"] }],
    ["Archer MR402-Outdoor", "outdoor", { families: ["tplink"] }],
    ["Archer MR202", "indoor", { families: ["tplink"] }],
    ["TL-MR100-Outdoor", "outdoor", { families: ["tplink"] }],
    ["TL-MR110-Outdoor", "outdoor", { families: ["tplink"] }],
    ["TL-MR101", "indoor", { families: ["tplink"] }],
    ["TL-MR108", "indoor", { families: ["tplink"] }],
    ["Archer MR400", "indoor", { families: ["tplink"] }],
    ["TL-MR100", "indoor", { families: ["tplink"] }],
    ["TL-MR105", "indoor", { families: ["tplink"] }],
    ["TL-MR150", "indoor", { families: ["tplink"] }],
    ["TL-MR6400", "indoor", { families: ["tplink"] }],
    ["TL-MR6500v", "indoor", { families: ["tplink"] }],
  ]),
];

/**
 * What is particular to some models (or every model of an interface): a condition (the cells of its
 * features show △), something they do not have (—), or, with no features, a note under the brand's
 * table. The generator writes each one under the table where it applies; nothing model-specific is
 * written into the generator itself.
 */
export interface ModelFact {
  family: RouterFamily;
  /** Only these models (their name, code or an alias); none: every model connecting through `family`. */
  models?: ReadonlyArray<string>;
  /**
   * Only routers speaking this form of the family's interface (`ROUTER_FAMILY_FACTS[family].variants`),
   * or with `null` only those speaking the family's own form.
   */
  variant?: string | null;
  /** Only models of these forms. */
  forms?: ReadonlyArray<DeviceForm>;
  features: ReadonlyArray<DeviceFeature>;
  /** `condition` (the default) marks the features △, `absent` marks them —. */
  effect?: "condition" | "absent";
  zh: string;
  en: string;
}

/** The models on record with ZTE's interface in its `reqproc` spelling (the ZXIC 4G firmware). */
export const ZTE_REQPROC_MODELS: ReadonlyArray<string> = ["ZLT T10D MAX", "ZLT M30S"];

/**
 * Huawei models whose own page locks 4G bands on `net/lock-freq` (the driver's `lteOnLockFreq`; a test keeps
 * the two the same).
 */
export const HUAWEI_LTE_ON_LOCK_FREQ_MODELS: ReadonlyArray<string> = ["H158-381", "H155-381", "H155-382", "H155-383", "H153-381", "H155-380"];

/** The ZTE goform models that open their developer options before a lock (the driver's `wantsDeveloperMode`). */
export const ZTE_DEVELOPER_OPTION_MODELS: ReadonlyArray<string> = ["MC8020", "MC888", "MC888 Pro", "MC888S", "MC888 Ultra", "MC888D", "MC889", "MC889 Pro", "MC889A Pro", "MC8830"];

/** The models of the F50 family (the driver's branch 5), which need not restart for a cell lock. */
export const ZTE_F50_MODELS: ReadonlyArray<string> = ["F50", "F50 Pro", "U30 Air"];

/** The forms that have no battery (only a mobile router carries one). */
const NO_BATTERY_FORMS: ReadonlyArray<DeviceForm> = ["indoor", "outdoor", "usb", "module", "gateway"];

/** One fact per brand that reads a battery: the forms without one show — there. */
const NO_BATTERY_FACTS: ReadonlyArray<ModelFact> = (["huawei", "zte-goform", "zte-zwrt", "pinsu"] as const).map((family) => ({
  family,
  forms: NO_BATTERY_FORMS,
  features: ["battery"],
  effect: "absent",
  zh: "只有随身路由器有电池",
  en: "only a mobile router has a battery",
}));

/** How FengSui signs in to the Archer routers, in both forms of their interface (the Deco line shows none of this before a login). */
const TPLINK_ARCHER_SESSION: ReadonlyArray<ModelFact> = ([null, "ex"] as const).map((variant) => ({
  family: "tplink",
  variant,
  features: [],
  zh: "登录和每个请求都按路由器管理页自己的方式加密。固件用的是哪一代加密，烽燧在发送密码之前从路由器给出的密钥和页面脚本里读出来，认不出时不发送密码。路由器同一时间只让一个人登录管理页：你登录着的时候烽燧会让位，登录页显示已锁定时烽燧不登录，每次读完也会注销",
  en: "The login and every request are encrypted the way the router's own page does it. Which generation of it a firmware uses is read off the key the router hands out and its page's script before the password is sent; where FengSui cannot tell, it sends no password. The router lets one person into its page at a time: FengSui yields while you are signed in, stays away while the login page shows a lock, and signs out after every read",
}));

export const MODEL_FACTS: ReadonlyArray<ModelFact> = [
  ...NO_BATTERY_FACTS,
  {
    family: "huawei",
    models: ["H165-383"],
    features: [],
    zh: "实测固件是 4.4.0.1(H1600SP1C983)：附近的基站在 4G 和 5G SA 下都读到了，4G 锁频可用。5G 锁频和 4G、5G 锁小区在烽燧 1.13.0 上都生效了，回读一致，也都解除了。这台路由器要频段写成十进制列表，H168-383 的十六进制写法被它以错误码 `-1` 拒绝，所以这三种锁烽燧对它只发十进制写法。锁 4G 小区时它回了 `-1`，锁却生效了，烽燧以回读为准。Wi-Fi 7 的两个开关（多链路和双频优选）都改过，也都改回了原样。安全开关切换过 UPnP、DMZ 和防火墙里的 WAN 口 Ping；关闭防火墙总开关被路由器以错误码 `100002` 拒绝，总开关一直开着，所以防火墙这一项仍作为实验性写入提供。固定 IP 加过一条又删掉。IP 过滤、域名过滤和端口转发各只加过一条停用的规则，加完就删了。上网时段只新建、删除过一条规则，没有核对到点会不会断网。天线只在自动和内置之间切换过，没有试外置。SIP ALG 没有试：报告人的网络只有 IPv6。报告人的网络上，路由器的「5G 模式」设为 SA 时短信才能收发；设为 NSA 或只用 4G 时，路由器自己的管理页也收发不了。烽燧可以在网络制式旁边切换 5G 模式（仅 SA、仅 NSA、SA + NSA），从仅 NSA 切到 SA + NSA 再切回来已在真机上核对过。这个固件关着 USSD",
    en: "Tested on build 4.4.0.1(H1600SP1C983): nearby cells were read on 4G and 5G SA, and 4G band locking worked. With FengSui 1.13.0, a 5G band lock, a 5G cell lock and a 4G cell lock each took effect, read back as asked and came off again. This router wants the bands written as a decimal list and refused the H168-383’s hexadecimal form with error `-1`, so FengSui sends it these three locks in the decimal form only. On the 4G cell lock it answered `-1` and applied the lock all the same; FengSui goes by what it reads back. Both Wi-Fi 7 switches (multi-link and dual-band steering) were changed and put back. Of the security switches, UPnP, the DMZ and the firewall’s WAN ping were switched; the router refused to turn the firewall itself off (error `100002`) and kept it on, so the firewall is still offered as an experimental write. One IP reservation was added and removed. For IP filters, domain filters and port forwarding, one disabled rule each was added and then deleted. One time rule was created and deleted; nobody checked whether the internet stops at the set time. The antenna was switched between automatic and internal only; external was not tried. SIP ALG was not tried: the tester’s connection is IPv6 only. On the tester’s network, SMS went out and came in only with the router’s 5G mode set to SA; on NSA or 4G only, the router’s own page could not send or receive either. FengSui can switch the 5G mode (SA only, NSA only, SA + NSA) beside the network mode; NSA only to SA + NSA and back was checked on a real router. This build has USSD switched off",
  },
  {
    family: "openwrt",
    features: ["simCard"],
    zh: "PIN 和 PUK 的剩余次数只有移远模组报告（`AT+QPINC`）；广和通模组只报告卡是否可用",
    en: "only a Quectel module reports the PIN and PUK tries left (`AT+QPINC`); a Fibocom one reports whether the card is usable",
  },
  {
    family: "huawei",
    features: ["bandLock"],
    zh: "4G 频段从路由器通告的列表里选。5G 锁频用 H168-383 的请求（`net/lock-freq`），只在识别时这个接口报告了 5G 部分的型号上提供",
    en: "4G bands come from the list the router advertises; 5G band locking uses the H168-383's request (`net/lock-freq`) and is offered only where that endpoint reports a 5G part at identification",
  },
  {
    family: "huawei",
    models: HUAWEI_LTE_ON_LOCK_FREQ_MODELS,
    features: ["bandLock"],
    zh: "4G 频段也走 `net/lock-freq`（这些型号自己的管理页就这样写，`net/net-mode` 不接受频段），频段写成十进制列表；只在模拟应答上验证过",
    en: "the 4G bands go through `net/lock-freq` too (as these models' own page does; their `net/net-mode` takes no bands), with the bands written as a decimal list; checked only against simulated routers",
  },
  {
    family: "huawei",
    features: ["cellLock"],
    zh: "用 H168-383 的请求（`net/lock-freq`），只在识别时这个接口有答复的型号上提供，4G、5G 按它报告的部分分别提供；也可以只锁频点",
    en: "uses the H168-383's request (`net/lock-freq`), offered only where that endpoint answers at identification, for the 4G and 5G parts it reports; a channel alone can be locked too",
  },
  {
    family: "huawei",
    models: ["N5368X"],
    features: ["cellLock"],
    zh: "这台的 `net/lock-freq` 是另一种写法，只能锁一个 4G 小区或频点；已经锁着时，烽燧先解锁再换，新的没锁上就把原来的写回去（依据公开资料，未在真机上验证）",
    en: "its `net/lock-freq` is written differently and holds one 4G cell or channel only; with a lock already on, FengSui takes it off first and writes it back if the new one does not take (from public records, not verified on a real router)",
  },
  {
    family: "huawei",
    features: ["securitySwitches"],
    zh: "用 H168-383 的请求，只在识别时 UPnP、DMZ 和防火墙的接口都有答复的型号上提供；每个开关连同路由器报告的其他设置一起写回，只改你选的那项",
    en: "uses the H168-383's requests, offered only where the UPnP, DMZ and firewall endpoints all answer at identification; each is written back with every setting the router reported, changing only the one you pick",
  },
  {
    family: "huawei",
    features: ["wifi"],
    zh: "用 H168-383 的请求（`wlan/wlandbho`），只在识别时这个接口有答复的型号上提供",
    en: "uses the H168-383's request (`wlan/wlandbho`), offered only where that endpoint answers at identification",
  },
  {
    family: "huawei",
    features: ["antenna"],
    zh: "用 H168-383 的编号（自动、内置、外置），只在识别时 `device/antenna_set_type` 有答复的型号上提供；有的型号页面上还有「混合」，烽燧会显示，但不发。B311-221、B312、B525s-65a 和 B618s-22d 的内置、外置编号正好相反，烽燧按它们自己的编号显示和发送（依据公开资料，未在真机上验证）",
    en: "uses the H168-383's codes (auto, internal, external), offered only where `device/antenna_set_type` answers at identification; the mixed mode some pages offer is shown but not sent. The B311-221, B312, B525s-65a and B618s-22d number internal and external the other way round, and FengSui shows and sends their own numbers (from public records, not verified on a real router)",
  },
  {
    family: "huawei",
    features: ["accessControl"],
    zh: "用 H168-383 的请求，只在识别时 Wi-Fi MAC 过滤和设备列表都有答复的型号上提供；设备列表没标出运行烽燧的那台机器时，可能断开设备的改动不发",
    en: "uses the H168-383's requests, offered only where the Wi-Fi MAC filter and the device list answer at identification; a change that could cut a device off is not sent unless the device list names the machine running FengSui",
  },
  {
    family: "huawei",
    features: ["deviceNickname"],
    zh: "设备列表需提供可唯一对应的设备编号、MAC 和昵称，保存后重新读取核对",
    en: "the device list must supply unique IDs, MAC addresses and a nickname field. FengSui reads the name back after saving",
  },
  {
    family: "huawei",
    features: ["dhcpReservation"],
    zh: "固定 IP 需要路由器同时提供 DHCP 设置、绑定表和设备列表",
    en: "reserving an address requires DHCP settings, a reservation table and the connected device list",
  },
  {
    family: "huawei",
    features: ["ipFilter"],
    zh: "IP 过滤需要安全菜单、IP 规则表和设备列表，白名单、IPv6 和地址范围按路由器报告提供",
    en: "IP filtering requires the security menu, IP table and hosts. Allow lists, IPv6 and ranges follow the advertised options",
  },
  {
    family: "huawei",
    features: ["domainFilter"],
    zh: "域名过滤需要安全菜单、域名规则表和设备列表，按设备设置和白名单由路由器决定",
    en: "domain filtering requires the security menu, domain lists and hosts. The router decides whether you can select devices or use an allow list",
  },
  {
    family: "huawei",
    features: ["portForward"],
    zh: "端口转发需要虚拟服务器表和局域网地址设置。新增和改动要能读到保留端口，遇到 UPnP 冲突不强制覆盖",
    en: "port forwarding requires virtual server and LAN settings. Additions and edits require reserved port information. FengSui does not override UPnP conflicts",
  },
  {
    family: "huawei",
    features: ["upnpMappings"],
    zh: "路由器报告支持显示 UPnP 映射、且 UPnP 已开启时，可在开关旁查看设备申请的端口",
    en: "shows ports requested by LAN devices beside the UPnP switch when the router offers the list and UPnP is enabled",
  },
  {
    family: "huawei",
    features: ["sipAlg"],
    zh: "SIP ALG 需要开关和端口都能读到，桥接、以太网上行和未确认兼容的 IP 模式下只读",
    en: "SIP ALG requires both the switch and port. It is read-only on a bridge, an Ethernet uplink or an unconfirmed IP mode",
  },
  {
    family: "huawei",
    features: ["routerLog"],
    zh: "路由器明确提供系统日志菜单时按需读取，不保存日志正文",
    en: "reads the router log on demand only if the router offers the menu. FengSui does not store log text",
  },
  {
    family: "huawei",
    features: ["firewallMacFilter"],
    zh: "识别时要读到设备列表，且路由器报告支持防火墙 MAC 过滤。总开关和 MAC 过滤开关都打开后名单才生效",
    en: "requires the device list and advertised support for firewall MAC filtering at identification. Both the firewall and its MAC filter must be on for the list to take effect",
  },
  {
    family: "huawei",
    features: ["neighbors"],
    zh: "烽燧读的是 H168-383 的附近基站接口，路由器没有这个接口时这一项是空的",
    en: "FengSui reads the H168-383's nearby-cells endpoint; a router without it leaves this empty",
  },
  { family: "huawei", forms: ["usb"], features: [], zh: "USB 上网卡要在 HiLink 模式（有网页管理界面）下才能连", en: "A USB modem connects only in HiLink mode, with its web interface" },
  {
    family: "zte-goform",
    features: [],
    zh: "锁小区要重启路由器后才生效，解除也一样；烽燧不会替你重启，所以重启前读回的是设置，断网保护自动解除小区锁后也要等重启才能生效",
    en: "A cell lock takes effect once the router restarts, and so does its removal. FengSui reads the saved setting and never restarts the router for you. Automatic rollback of a cell lock also needs a restart",
  },
  {
    family: "zte-goform",
    models: ZTE_F50_MODELS,
    features: [],
    zh: "例外：这几款锁小区可能马上生效；没生效时，切换一次网络制式或重启路由器再看",
    en: "Exception: on these a cell lock can take effect at once; if it does not, switch the network mode once or restart the router",
  },
  {
    family: "zte-zwrt",
    features: [],
    zh: "这类路由器只允许一个管理会话，新的登录会把网页上已登录的人登出：烽燧在运行时，每 5 秒的读取会让你在路由器自己的网页上被登出；要用路由器网页时，先在「烽燧设置 → 路由器」暂停连接",
    en: "These routers keep one admin session, and a new login signs out whoever is on their web page: while FengSui runs, its reading every 5 seconds signs you out of the router's own page; pause the connection under FengSui settings → Router in FengSui before you use that page",
  },
  {
    family: "zte-zwrt",
    features: [],
    zh: "解除锁小区之后，要切换一次网络制式或重启路由器，才会回到原来的小区；烽燧不会替你做",
    en: "After a cell lock is removed, the router goes back to the cell it would choose once the network mode is switched or it restarts; FengSui does neither for you",
  },
  {
    family: "zte-zwrt",
    models: ["G5TS"],
    features: ["cellLock"],
    zh: "4G 小区不一定锁得上，公开资料说法不一：一个项目说它的接口不接受，另一个项目在 B05 固件的真机上锁成功过；5G 小区可以锁",
    en: "a 4G cell lock may not work, and public records disagree: one project says its interface takes none, another locked a 4G cell on a real router with firmware B05; 5G cells lock",
  },
  {
    family: "zte-zwrt",
    features: [],
    zh: "让路由器扫描附近的基站时，移动数据会断开约 30 秒，扫完烽燧会把它恢复原样。做法来自一个公开项目，它说在 MC7530、G5TC、MC8512 和 MC8532B 上能用（依据公开资料，未在真机上验证；G5TS 除外）",
    en: "While the router scans for nearby cells itself, mobile data is off for about 30 seconds; FengSui puts it back as it was afterwards. This comes from one public project, which says it works on the MC7530, G5TC, MC8512 and MC8532B (from public records; not yet verified on a real router; the G5TS is an exception)",
  },
  {
    family: "zte-zwrt",
    models: ["G5TS"],
    features: ["neighborScan"],
    effect: "absent",
    zh: "公开的真机记录里，让它自己扫描附近的基站什么也扫不到，还会卡住搜索运营商，重启才恢复，所以烽燧不发",
    en: "on public record from a real router, its own scan for nearby cells finds nothing and leaves the operator search stuck until a restart, so FengSui does not send it",
  },
  {
    family: "zte-zwrt",
    models: ["MC7510", "MC7520"],
    features: ["neighborScan"],
    zh: "公开记录里，MC7510 和 B11 固件的 MC7520 都不让网页登录的会话扫描；这时烽燧会告诉你路由器拒绝了",
    en: "on public record, the MC7510 and an MC7520 with firmware B11 refuse the scan to a web login; FengSui then tells you the router refused",
  },
  {
    family: "zte-zwrt",
    models: ["MC7520"],
    features: ["neighbors"],
    zh: "公开记录里，沃达丰意大利版 B11 固件拒绝附近基站的全部接口，登录后也一样；这种固件上这一项是空的，其他固件没有记录",
    en: "on public record, the Vodafone Italy firmware B11 refuses all the nearby-cell calls even when signed in, so this stays empty there; nothing is on record for other firmware",
  },
  {
    family: "zte-zwrt",
    models: ["G5TC"],
    features: ["operatorSelect"],
    zh: "用户反映它在带 5G 的网络制式下搜不了运营商：先把网络制式切到仅 4G，再搜索",
    en: "users report that it cannot search for operators in a 5G mode: switch the network mode to 4G only first, then search",
  },
  {
    family: "zte-zwrt",
    models: ["G5TC"],
    features: ["bandLock"],
    zh: "能不能锁上看固件：公开资料里 B07 能锁 4G 和 SA 的 5G 频段，锁不了 NSA 的 5G 频段；B12 和 B17 上有用户反映锁频都失败",
    en: "whether it works depends on the firmware: on public record B07 locks 4G bands and the 5G bands of SA, but not those of NSA, and users of B12 and B17 report that band locks fail",
  },
  {
    family: "zte-zwrt",
    models: ["MC7500"],
    features: [],
    zh: "改频段、小区或网络制式之前，路由器要多一次开发者登录：烽燧用同一个管理密码，每次会话最多登一次；5G 锁频在它上面只管 SA，公开记录里它拒绝锁 NSA 的那个接口",
    en: "Before a change of bands, cell or network mode the router asks for one more login, the developer one: FengSui uses the same admin password, at most once a session. A 5G band lock covers SA only on it: on public record it refuses the call that locks the NSA bands",
  },
  {
    family: "zte-zwrt",
    models: ["MC7510"],
    features: [],
    zh: "每改一次频段、小区或网络制式，路由器要重新连网约 20 秒；改得太密可能一直没有信号，断电重启才恢复，所以两次改动之间请多等一会儿",
    en: "After each change of bands, cell or network mode the router takes about 20 seconds to reconnect; changes that follow each other too fast can leave it without a signal until it is powered off and on, so leave some time between them",
  },
  {
    family: "zte-goform",
    features: [],
    zh: "短信读写的是路由器自己的存储，存在 SIM 卡上的短信不显示",
    en: "SMS is read from and written to the router's own storage; messages kept on the SIM card are not shown",
  },
  {
    family: "zte-goform",
    models: ZTE_REQPROC_MODELS,
    features: ["bandLock", "cellLock"],
    zh: "这类 4G 固件的接口资料里没有锁频段和锁小区的指令，烽燧发的是中兴 goform 页面的写法，路由器不一定接受；网络制式只能设成自动或仅 4G",
    en: "the notes on this 4G firmware name no band lock or cell lock, so FengSui sends the forms of ZTE's goform pages, which the router may not take; the network mode can be automatic or 4G only",
  },
  {
    family: "zte-goform",
    models: ZTE_REQPROC_MODELS,
    features: [],
    zh: "这是中兴芯片平台的 4G 路由器，用的是中兴接口的另一种写法（`/reqproc/`），连接时烽燧会自己认出来",
    en: "A 4G router on ZTE's chip platform: it uses another spelling of ZTE's interface (`/reqproc/`), which FengSui recognises when it connects",
  },
  {
    family: "zte-zwrt",
    features: [],
    zh: "短信读写的是路由器自己的存储，存在 SIM 卡上的短信不显示",
    en: "SMS is read from and written to the router's own storage; messages kept on the SIM card are not shown",
  },
  {
    family: "zte-goform",
    models: ZTE_DEVELOPER_OPTION_MODELS,
    features: ["bandLock", "cellLock"],
    zh: "锁定前，烽燧会先用同一个管理密码打开路由器的开发者选项，并在这次写入的记录里写明；被拒之后不会反复再发",
    en: "before the lock FengSui opens the router's developer options with the same admin password, and names it in the write's record; after a refusal it does not keep sending it",
  },
  {
    family: "nradio",
    variant: null,
    features: ["neighborScan"],
    zh: "只有 NROS 2 固件有让路由器自己扫描的做法，来自 C2000 MAX 的公开资料，未在真机上验证；扫描最多要等两分钟，其间移动网络可能断开",
    en: "only NROS 2 firmware has a way on record to have the router scan by itself, from public records of the C2000 MAX, not yet verified on a real router; a scan may take up to two minutes, and mobile data may drop meanwhile",
  },
  {
    family: "nradio",
    features: ["bandLock"],
    zh: "锁 5G 频段要路由器的锁频页列出 5G 频段，或者蜂窝模组报告它的 5G 频段设置，两样都没有的型号只能锁 4G 频段",
    en: "locking 5G bands needs the router's lock page to list 5G bands, or its cellular module to report the 5G band setting; a model with neither locks 4G bands only",
  },
  {
    family: "nradio",
    features: ["bandLock", "cellLock", "networkMode"],
    zh: "锁频、锁小区和网络制式都是实验性的，在某个型号上可能不起作用：写法来自 C2000 MAX 和 C2000 Pro 的公开资料，还没有在真机上验证过。烽燧先用路由器自己设置页的写法，读回来没变再换另一种",
    en: "the band lock, the cell lock and the network mode are experimental and may not work on a given model: how they are written comes from public records of the C2000 MAX and C2000 Pro, not yet verified on a real router. FengSui starts with what the router's own settings pages send, and tries another way when the setting reads back unchanged",
  },
  {
    family: "fiberhome",
    variant: null,
    features: ["smsRead"],
    zh: "短信走的是路由器网页自己的加密接口，烽燧用它已经登录的会话去读；路由器要求另外登录网页才给读时，这一项是空的",
    en: "SMS is on the encrypted interface of the router's own web page, which FengSui asks in the session it is signed in with; a router that wants a separate web sign-in for it leaves this empty",
  },
  {
    family: "fiberhome",
    variant: null,
    features: ["smsWrite"],
    zh: "能发中文和其他文字，但正文只能是一行，并且不发送含 ` $ \" \\ 的正文：路由器会把正文交给命令行；删除只能整段对话一起删",
    en: "sends text in any script, on one line, and never text with a backquote, a dollar sign, a double quote or a backslash, because the router hands the text to a command line; deletes a whole conversation at a time",
  },
  {
    family: "fiberhome",
    variant: "pro",
    features: [],
    zh: "这是烽火的 Pro 系列：同一套网页接口换了路径（`/fh_api/`）和加密密钥，连接时烽燧会自己认出来。烽燧在它上面读信号（4G 和 5G 的服务小区、辅载波）、本月流量和短信，能把短信标为已读、发短信，也能锁频段、锁小区、改网络制式（包括只用 3G）、开关移动数据、数据漫游和飞行模式，还能重启。后面这八项依据公开资料，未在真机上验证。附近的基站，烽燧在它上面还没有做",
    en: "FiberHome's Pro series: the same web interface under another path (`/fh_api/`) with another encryption key, which FengSui recognises when it connects. FengSui reads its signal (the 4G and 5G serving cells and the secondary carriers), this month's traffic and SMS there, can mark messages read and send them, can lock bands and a cell, can change the network mode (3G only included), can switch mobile data, data roaming and airplane mode, and can restart the router. Everything after marking messages read follows public records and has not been verified on a real router. Nearby cells are not built for it yet",
  },
  {
    family: "fiberhome",
    variant: "pro",
    features: ["smsWrite"],
    zh: "能标为已读和发送，不能删除：这类固件的接口资料里没有删除短信的写法。能发中文和其他文字，但正文只能是一行，并且不发送含 ` $ \" \\ 的正文",
    en: "marks messages read and sends them, and cannot delete one: this firmware's interface notes have no way to. Sends text in any script, on one line, and never text with a backquote, a dollar sign, a double quote or a backslash",
  },
  {
    family: "fiberhome",
    variant: "pro",
    features: ["telemetry"],
    zh: "烽燧用路由器下发的令牌（用这个系列固件里固定的私钥解开）或资料里记的令牌打开路由器的加密应答；两者都打不开时，烽燧不发送密码，信号这一项是空的",
    en: "FengSui opens the router's encrypted answers with the token the router hands out (unsealed with the key fixed in this series' firmware) or the token on record; where neither opens them, FengSui sends no password and this stays empty",
  },
  {
    family: "tozed",
    features: ["smsWrite"],
    zh: "能发送短信、删除收到的短信；删除发出的短信和标为已读，路由器的接口资料里没有记录，烽燧在这里不能做",
    en: "sends messages and deletes received ones; deleting a sent message and marking one read are not on record for the router's interface, so FengSui can do neither here",
  },
  {
    family: "tozed",
    features: ["mobileData"],
    zh: "烽燧先读路由器有没有这个开关，读不到的固件上不发任何指令",
    en: "FengSui first reads whether the router has this switch; on firmware that does not show it, FengSui sends no command",
  },
  {
    family: "tozed",
    features: [],
    zh: "哪些短信没读过由烽燧自己记（路由器上的未读标记烽燧改不了）",
    en: "FengSui keeps track of what you have not read (it cannot change the router's own unread mark)",
  },
  { family: "openwrt", features: ["reboot"], zh: "「重启」只重启蜂窝模组，不重启整台路由器", en: "\"Reboot\" restarts the cellular module, not the whole router" },
  {
    family: "openwrt",
    features: ["reconnect", "mobileData"],
    zh: "重拨和移动数据开关用的是 QModem 自己的拨号接口，要路由器装有 QModem；没有装的固件上烽燧不发任何拨号指令",
    en: "redial and the mobile data switch use QModem's own dial calls, so they need QModem on the router; on firmware without it FengSui sends no dial command",
  },
  {
    family: "openwrt",
    features: ["smsWrite"],
    zh: "发送短信要路由器装有 QModem；没有装的固件上，烽燧能读取和删除短信，不能发送",
    en: "sending needs QModem on the router; on firmware without it FengSui reads and deletes messages but cannot send",
  },
  {
    family: "openwrt",
    features: [],
    zh: "短信读的是蜂窝模组当前选用的存储（SIM 卡或模组自身）。模组一列出短信就把它记成已读，所以哪些短信没读过由烽燧自己记；模组不保存发出的短信，发件只留在烽燧里",
    en: "SMS is read from the storage the cellular module is set to (the SIM card or the module's own). The module marks a message read as soon as it lists it, so FengSui keeps track of what you have not read; the module keeps no copy of what it sends, so sent messages are kept by FengSui only",
  },
  {
    family: "openwrt",
    models: ["FG370", "FG370-NA", "FM350-GL", "FM160-CN", "FM160-EAU", "FG160-EAU", "FM150-AE", "FG150-AE", "FM650-CN", "L860-GL", "L850-GL"],
    features: ["bandLock"],
    zh: "广和通模组的网络制式只能设成自动或仅 5G 独立组网（SA）",
    en: "a Fibocom module's network mode can be set to automatic or 5G standalone (SA) only",
  },
  {
    family: "openwrt",
    features: [],
    zh: "烽燧通过路由器的 ubus 接口给模组发 AT 指令，自己分辨移远和广和通",
    en: "FengSui sends AT commands to the module through the router's ubus interface and tells Quectel from Fibocom itself",
  },
  { family: "tozed", features: [], zh: "有些运营商定制固件给接口加了一层加密，烽燧连不上这样的固件", en: "Some operator builds wrap the interface in a layer of encryption; FengSui cannot connect to those" },
  {
    family: "tplink",
    variant: null,
    features: ["telemetry"],
    zh: "读得到服务小区的信号和频段。频点、PCI 和小区号只在带「锁小区」页面的固件上、注册在 4G 时读得到（路由器自己的状态页也是这样）；载波聚合时第二个载波只报告频段",
    en: "reads the serving cell's signal and band. Its channel, PCI and cell identity are read only on firmware whose page has a cell lock, while registered on 4G (as the router's own status page does); under carrier aggregation the second carrier is named by its band alone",
  },
  {
    family: "tplink",
    variant: null,
    features: ["bandLock"],
    zh: "只能选 4G 频段。路由器的管理页只列出它搜到的频段；烽燧不做这次搜索，直接写入你选的频段",
    en: "selects 4G bands only. The router's page lists the bands a search of its own found; FengSui does not run that search and writes the bands you choose",
  },
  {
    family: "tplink",
    variant: null,
    features: ["cellLock"],
    zh: "只有管理页带「锁小区」的固件才有（TP-Link 官方模拟器里 Archer MR600 v5 有、v3 没有），只能锁 4G 小区；没有的固件上烽燧会拒绝并说明，不发送任何请求",
    en: "only on firmware whose page has a cell lock (in TP-Link's own emulators the Archer MR600 v5 has one, the v3 has none), and for 4G cells only; on firmware without it FengSui refuses and says so, sending nothing",
  },
  {
    family: "tplink",
    variant: "ex",
    features: ["bandLock"],
    zh: "频段从路由器列出的支持频段里选（4G，5G 机型还有 5G），一起写入",
    en: "bands are chosen from the ones the router lists (4G, and 5G on a 5G model), written together",
  },
  {
    family: "tplink",
    variant: "ex",
    features: ["cellLock"],
    zh: "只有管理页带「锁小区」的固件才有（路由器管理页自己的脚本写明了有没有：TP-Link 官方模拟器里 NX540v 有）；4G 小区和 5G 独立组网（SA）小区各有一把锁，5G 非独立组网下不能锁小区；没有的固件上烽燧会拒绝并说明，不发送任何请求",
    en: "only on firmware whose page has a cell lock (the router's own page script says whether: in TP-Link's emulators the NX540v has one); a 4G cell and a 5G standalone cell each have a lock of their own, and a 5G cell cannot be locked in non-standalone mode; on firmware without it FengSui refuses and says so, sending nothing",
  },
  ...([null, "ex"] as const).map(
    (variant): ModelFact => ({
      family: "tplink",
      variant,
      features: ["antenna"],
      zh: "只在固件带天线切换时提供（路由器管理页自己的脚本写明了有没有：官方模拟器里 NX540v 有、Archer MR600 没有），只有内置和外置两种；管理页要重启路由器才能切换的机型上，烽燧不切换",
      en: "only where the firmware has the antenna switch (the router's own page script says whether: in TP-Link's emulators the NX540v has it, the Archer MR600 has not), between internal and external only; on a model whose page restarts the router to switch, FengSui does not switch",
    })
  ),
  ...([null, "ex"] as const).map(
    (variant): ModelFact => ({
      family: "tplink",
      variant,
      features: ["operatorSelect"],
      zh: "只能选路由器最近一次搜网列出的运营商：先搜网，再选",
      en: "only an operator the router's last search listed can be chosen: search first, then choose",
    })
  ),
  {
    family: "tplink",
    variant: null,
    features: ["networkMode"],
    zh: "有三种：4G 优先（自动）、仅 4G、仅 3G；管理页只在 SIM 卡可用时才改，烽燧也一样",
    en: "three modes: 4G preferred (automatic), 4G only, 3G only; the page changes it only with a usable SIM card, and so does FengSui",
  },
  {
    family: "tplink",
    features: ["simCard"],
    zh: "轮询里只报告 SIM 卡的状态（在不在、要不要 PIN）；PIN 的剩余次数在写入 PIN 之前当场读取",
    en: "the poll reports the SIM card's state only (whether it is there, whether it wants its PIN); the tries a PIN has left are read right before a PIN is written",
  },
  {
    family: "tplink",
    variant: "ex",
    features: ["smsRead"],
    zh: "只读收件箱：这种写法的接口资料里没有已发短信的读法，烽燧发出的短信留在烽燧里",
    en: "reads the inbox only: the notes on this form have no read for sent messages, so what FengSui sends is kept by FengSui",
  },
  {
    family: "tplink",
    variant: "deco",
    features: ["telemetry"],
    zh: "只读得到蜂窝模组的信号（RSRP、RSRQ、SINR、RSSI）、网络制式和已用流量：这套接口不报告频段、频点和小区，也不报告运营商名",
    en: "reads the modem's signal (RSRP, RSRQ, SINR, RSSI), the network type and the data used only: this interface reports no band, channel or cell, and no operator name",
  },
  {
    family: "tplink",
    variant: "deco",
    features: [],
    zh: "这是 Deco 系列自己的接口，连接时烽燧会自己认出来。它的管理页里没有短信；重启只重启带蜂窝模组的那一台主机。登录前路由器不说有没有人登录着，所以烽燧在这里没法让位",
    en: "The Deco line's own interface, which FengSui recognises when it connects. Its page has no SMS; a restart restarts the main unit, the one with the modem. The router does not say before a login whether someone is signed in, so FengSui cannot yield here",
  },
  {
    family: "tplink",
    variant: "ex",
    features: [],
    zh: "这是 TP-Link 较新的机型用的写法（每个请求一条 JSON），连接时烽燧会自己认出来",
    en: "The form TP-Link's newer models use (one JSON action per request), which FengSui recognises when it connects",
  },
  ...TPLINK_ARCHER_SESSION,
  {
    family: "pinsu",
    features: [],
    zh: "烽燧里它们的型号都叫「Pinsu」，写入开关和实测登记都按这个名字。路由器的固件报告产品名和固件版本时，首页、设备报告和「烽燧设置 → 设备」会一起显示。依据公开资料，未在真机上验证",
    en: "FengSui's model for each of them is \"Pinsu\", and the write switches and reports go by that name. Where the router's firmware reports a product name and a firmware version, the home page, the device report and FengSui settings → Device show them with it. From public records; not yet verified on a real router",
  },
  {
    family: "pinsu",
    models: ["Pinsu"],
    features: [],
    zh: "每台品速路由器都按这一行算：烽燧里它们的型号都是「Pinsu」，实测报告也登记在这一行",
    en: "Every Pinsu router goes by this row, whatever name it reports: FengSui's model for each of them is \"Pinsu\", and a report of one is registered here",
  },
  {
    family: "pinsu",
    features: [],
    zh: "联网状态看固件报不报告。不报告时，锁频段或锁小区后烽燧可从主机检查联网情况，辅助判断回退；关闭检查后请手动解锁，网络制式和 SIM 卡槽也要手动改回，自愈也不会自动重拨",
    en: "Whether the router says it is connected depends on its firmware. Where it does not, FengSui can check connectivity from its host during a band or cell lock watch; with checks off, unlock manually, the network mode and the SIM slot must be put back by hand, and self-healing does not redial",
  },
  {
    family: "pinsu",
    features: ["topology", "battery"],
    zh: "路由器的固件报告时才显示",
    en: "shown only where the router's firmware reports it",
  },
  {
    family: "pinsu",
    features: ["reconnect"],
    zh: "先关移动数据再打开，路由器的固件要有移动数据开关。依据公开资料，未在真机上验证",
    en: "switches mobile data off and on again, so the router's firmware needs the mobile data switch. From public records; not yet verified on a real router",
  },
  {
    family: "pinsu",
    features: ["mobileData", "simSlot", "roaming"],
    zh: "烽燧先读路由器有没有这项设置，读不到的固件上不发任何指令",
    en: "FengSui first reads whether the router has this setting; on firmware that does not show it, FengSui sends no command",
  },
  {
    family: "pinsu",
    features: ["simSlot"],
    zh: "路由器只报告卡槽 1 和 2，烽燧把 1 当作实体卡、2 当作内置卡，你的路由器可能不是这样",
    en: "the router only reports slots 1 and 2; FengSui takes 1 for the card in the tray and 2 for the built-in card, which may differ on yours",
  },
  {
    family: "tplink",
    models: ["TL-MR6400"],
    features: [],
    zh: "v7 的管理页登录时不加密（用户名和密码用路由器的 RSA 公钥加密，请求不加密），烽燧还不会这种登录：连接时会说明原因，不发送密码；v5 和其他 MR 型号一样",
    en: "The v7's page signs in without the encryption (the user name and the password under the router's RSA key, every request in plain text), a login FengSui does not speak yet: it says so when connecting and sends no password; the v5 signs in as the other MR models do",
  },
  {
    family: "dlink",
    features: ["telemetry"],
    zh: "只读得到 4G 服务小区的频段、频点和信号，路由器的接口不报告 PCI，也没有载波聚合的读数",
    en: "reads the 4G serving cell's band, channel and signal only; the router's interface reports no PCI and no carrier aggregation",
  },
  {
    family: "dlink",
    features: ["simCard"],
    zh: "只报告 SIM 卡在不在，不报告 PIN 的状态和剩余次数",
    en: "reports whether a SIM card is there, not the state of its PIN or the tries left",
  },
  {
    family: "dlink",
    features: ["smsRead"],
    zh: "只读收件箱：路由器存的已发短信在接口资料里没有读法，烽燧发出的短信留在烽燧里",
    en: "reads the inbox only: the notes have no read for the messages the router keeps of what it sent, so what FengSui sends is kept by FengSui",
  },
  {
    family: "dlink",
    features: ["reconnect", "mobileData"],
    zh: "用的是管理页的「连接 / 断开」按钮：路由器设成自动拨号时，断开之后它可能自己重新连上",
    en: "uses the page's connect and disconnect button: a router set to dial by itself may connect again after a disconnect",
  },
  {
    family: "dlink",
    features: ["apn"],
    zh: "改的是路由器正在用的那一个接入点；IP 类型保持路由器原来的设置",
    en: "changes the one access point the router uses; the IP type stays as the router has it",
  },
  {
    family: "dlink",
    features: [],
    zh: "路由器同一时间只让一个人登录管理页：你登录着的时候烽燧会让位，烽燧每次读完也会注销。登录密码按路由器登录页自己的写法发送，烽燧认不出登录页的写法时不发送密码",
    en: "The router lets one person into its page at a time: FengSui yields while you are signed in, and signs out after every read. The password is sent in the form the router's own login page writes it; where FengSui does not know the page's form it sends no password",
  },
  {
    family: "tozed",
    models: ["SRT838", "SRT853", "CPE905", "FNR310", "A50", "H80", "T1"],
    features: [],
    zh: "资料说这些机型用通则康威那套 `/cgi-bin/http.cgi` 接口，或者 `/cgi-bin/lua.cgi` 的变体；烽燧只实现了前一种",
    en: "The notes say these use Tozed's `/cgi-bin/http.cgi` interface or a `/cgi-bin/lua.cgi` variant of it; FengSui implements the first only",
  },
];

const FORM_LABELS: Readonly<Record<DeviceForm, { zh: string; en: string }>> = {
  indoor: { zh: "室内 CPE", en: "Indoor CPE" },
  outdoor: { zh: "室外 CPE", en: "Outdoor CPE" },
  mobile: { zh: "随身路由器", en: "Mobile router" },
  usb: { zh: "USB 上网卡", en: "USB modem" },
  module: { zh: "模组", en: "Module" },
  gateway: { zh: "工业网关", en: "Industrial gateway" },
};

/** The interface a model connects through, as the table's Interface column names it. */
const INTERFACE_LABELS: Readonly<Record<RouterFamily, { zh: string; en: string }>> = {
  huawei: { zh: "HiLink", en: "HiLink" },
  "zte-goform": { zh: "goform", en: "goform" },
  "zte-zwrt": { zh: "zWRT", en: "zWRT" },
  pinsu: { zh: "品速", en: "Pinsu" },
  tozed: { zh: "通则康威", en: "Tozed" },
  fiberhome: { zh: "烽火", en: "FiberHome" },
  nradio: { zh: "NROS", en: "NROS" },
  dlink: { zh: "D-Link 网页接口", en: "D-Link web interface" },
  tplink: { zh: "TP-Link 网页接口", en: "TP-Link web interface" },
  openwrt: { zh: "ubus + AT", en: "ubus + AT" },
};

// ── Names ────────────────────────────────────────────────────────────────────

/** How a model is matched: case, spaces and the maker's name before it aside. */
function normalize(name: string): string {
  return name.toUpperCase().replace(/\s+/g, "");
}

/** The model as the table shows it: maker, name and, in brackets, what the router reports itself as. */
export function displayName(entry: Pick<CatalogModel, "maker" | "model" | "code">): string {
  return `${entry.maker ? `${entry.maker} ` : ""}${entry.model}${entry.code ? ` (${entry.code})` : ""}`;
}

function namesOf(entry: CatalogModel): string[] {
  return [entry.model, displayName(entry), ...(entry.code ? [entry.code] : []), ...(entry.aliases ?? [])];
}

/** The model goes by this name (its name, maker and name, code or an alias). */
export function catalogMatches(entry: CatalogModel, name: string): boolean {
  const wanted = normalize(name);
  return wanted !== "" && namesOf(entry).some((known) => normalize(known) === wanted);
}

/** The interface brand detection connects the model through: the first of its interfaces in `DETECTION_ORDER`. */
export function primaryFamily(entry: Pick<CatalogModel, "families">): RouterFamily | null {
  return DETECTION_ORDER.find((family) => entry.families.includes(family)) ?? null;
}

/** The catalog's entry for a router of `family` that reports `model` (its own interface first), or `null`. */
export function findCatalogModel(family: RouterFamily, model: string | null | undefined): CatalogModel | null {
  if (!model?.trim()) return null;
  const candidates = DEVICE_CATALOG.filter((entry) => catalogMatches(entry, model));
  return candidates.find((entry) => entry.families.includes(family)) ?? null;
}

// ── Marks ────────────────────────────────────────────────────────────────────

/** The model (or a router not in the list) a mark is worked out for. */
interface Subject {
  family: RouterFamily | null;
  /** The catalog entry, or `null` for a router the list does not have. */
  entry: CatalogModel | null;
  /** Names a report may give it (a router not in the list: what it reports). */
  names: ReadonlyArray<string>;
  form: DeviceForm | null;
  /** The form of its family's interface it speaks (`null`: the family's own). */
  variant: string | null;
}

/**
 * A model as the marks see it through `family`: in the form of the interface its driver reported
 * (`reported`), else the one any of its names is on record with.
 */
function subjectOf(family: RouterFamily | null, entry: CatalogModel | null, names: ReadonlyArray<string>, form: DeviceForm | null, reported?: string | null): Subject {
  const variant = family === null ? null : reported !== undefined ? routerVariant(family, reported) : (names.map((name) => routerVariant(family, undefined, name)).find((v) => v !== null) ?? null);
  return { family, entry, names, form, variant };
}

interface Records {
  verified: ReadonlyArray<VerifiedFeature>;
  unsupported: ReadonlyArray<UnsupportedFeature>;
}

function named(subject: Subject, name: string): boolean {
  return subject.entry ? catalogMatches(subject.entry, name) : subject.names.some((known) => normalize(known) === normalize(name));
}

/** The facts that apply to the subject (on its interface, its model and form). */
function factsFor(subject: Subject): ModelFact[] {
  return MODEL_FACTS.filter(
    (fact) =>
      fact.family === subject.family &&
      (!fact.models || fact.models.some((name) => named(subject, name))) &&
      (fact.variant === undefined || fact.variant === subject.variant) &&
      (!fact.forms || (subject.form !== null && fact.forms.includes(subject.form)))
  );
}

interface FeatureMark {
  mark: SupportMark;
  /** The facts behind a △ or —. */
  facts: ModelFact[];
}

function featureMark(subject: Subject, feature: DeviceFeature, records: Records): FeatureMark {
  // The verified model's verification covers what FengSui read and wrote then. What came later is
  // filed where it was checked on it (✓, or — where it lacks one), and otherwise marked from the facts,
  // as on any other model
  if (subject.names.some((name) => isVerifiedModel(name)) && isProtocolVerified(feature)) return { mark: "✓", facts: [] };
  const family = subject.family;
  if (family === null) return { mark: "", facts: [] };
  const access = featureAccess(feature);
  if (records.unsupported.some((e) => e.family === family && e.feature === feature && named(subject, e.model))) return { mark: "—", facts: [] };
  const confirmed = records.verified.filter((e) => e.family === family && e.feature === feature && e.access === access && named(subject, e.model));
  // Some of the security switches only: supported in part, and the model's facts say which
  const inPart = feature === "securitySwitches" && confirmedSwitches(confirmed).length < SECURITY_SWITCHES.length;
  if (confirmed.length > 0 && !inPart) return { mark: "✓", facts: [] };
  const facts = factsFor(subject).filter((fact) => fact.features.includes(feature));
  const absent = facts.filter((fact) => fact.effect === "absent");
  if (absent.length > 0) return { mark: "—", facts: absent };
  if (!familyImplements(family, feature, subject.variant)) return { mark: "", facts: [] };
  return facts.length > 0 || confirmed.length > 0 ? { mark: "△", facts } : { mark: "?", facts: [] };
}

/** A note under a table: a condition of some cells, or something said of the models it names. */
interface Note {
  zh: string;
  en: string;
}

interface ModuleCell {
  mark: SupportMark;
  /** Why the cell is △ or —: the facts, and a module done in part. */
  notes: Note[];
  /** Its features' marks differ (all of them set): the cell lists them in order. */
  mixed: boolean;
}

/**
 * A module's cell: one mark when its features agree; △ when FengSui does some of them and nothing yet
 * for the others (a note names which); else each feature's mark in order (`✓/?`).
 */
/** A feature few interfaces have (`rare` in the registry). */
const isRare = (feature: DeviceFeature): boolean => (FEATURES[feature] as FeatureRecord).rare === true;

function moduleCell(column: FeatureColumn, every: ReadonlyArray<FeatureMark>): ModuleCell {
  // A feature few interfaces have counts where FengSui has something for it; elsewhere the cell goes by the others
  const kept = column.features.flatMap((feature, i) => (every[i]?.mark === "" && isRare(feature) ? [] : [i]));
  const pick = <T>(list: ReadonlyArray<T>): T[] => kept.flatMap((i) => (list[i] === undefined ? [] : [list[i]]));
  const module: FeatureColumn = { ...column, features: pick(column.features), ...(column.parts ? { parts: { zh: pick(column.parts.zh), en: pick(column.parts.en) } } : {}) };
  const marks = pick(every);
  const notes: Note[] = [];
  for (const { facts } of marks) for (const fact of facts) if (!notes.some((n) => n.zh === fact.zh)) notes.push({ zh: fact.zh, en: fact.en });
  const set = [...new Set(marks.map((m) => m.mark))];
  if (set.length === 1) return { mark: set[0] ?? "", notes, mixed: false };
  if (marks.some((m) => m.mark === "")) {
    const done = module.features.map((_, i) => i).filter((i) => marks[i]?.mark !== "");
    const missing = module.features.map((_, i) => i).filter((i) => marks[i]?.mark === "");
    const part = (lang: "zh" | "en", list: number[]): string => joinAll(list.map((i) => module.parts?.[lang][i] ?? ""), lang === "en");
    notes.push({
      zh: `只有${part("zh", done)}，${part("zh", missing)}烽燧在这里还没有做`,
      en: `${part("en", done)} only; FengSui does not do ${part("en", missing)} here yet`,
    });
    return { mark: "△", notes, mixed: false };
  }
  return { mark: marks.map((m) => m.mark).join("/") as SupportMark, notes, mixed: true };
}

/** `a, b and c` / `a、b和c` (a space between 和 and a Latin word, as the Chinese guide writes it). */
function joinAll(items: ReadonlyArray<string>, en: boolean): string {
  if (items.length < 2) return items.join("");
  const head = items.slice(0, -1).join(en ? ", " : "、");
  const last = items.at(-1) ?? "";
  if (en) return `${head} and ${last}`;
  return `${head}${/[ -~]$/.test(head) ? " " : ""}和${/^[ -~]/.test(last) ? " " : ""}${last}`;
}

interface Row {
  subject: Subject;
  display: string;
  cells: ModuleCell[];
  /** Notes about the model that change no mark. */
  general: Note[];
}

function rowOf(subject: Subject, display: string, records: Records): Row {
  const cells = FEATURE_COLUMNS.map((module) =>
    moduleCell(
      module,
      module.features.map((feature) => featureMark(subject, feature, records))
    )
  );
  const verifiedModel = subject.names.some((name) => isVerifiedModel(name));
  const general = verifiedModel ? [] : factsFor(subject).filter((fact) => fact.features.length === 0);
  return { subject, display, cells, general: general.map(({ zh, en }) => ({ zh, en })) };
}

/** A catalog model through `family` (by default the interface brand detection picks for it). */
function catalogSubject(entry: CatalogModel, family: RouterFamily | null = primaryFamily(entry), reported?: string | null): Subject {
  return subjectOf(family, entry, namesOf(entry), entry.form, reported);
}

/**
 * A feature's mark on a catalog model (by its name as the table shows it, or a name the router reports),
 * through the interface brand detection picks; a model the list lacks gets its brand's defaults.
 */
export function supportMark(
  family: RouterFamily,
  model: string,
  feature: DeviceFeature,
  verified: ReadonlyArray<VerifiedFeature> = VERIFIED_FEATURES,
  unsupported: ReadonlyArray<UnsupportedFeature> = UNSUPPORTED_FEATURES
): SupportMark {
  const entry = DEVICE_CATALOG.find((e) => e.families.includes(family) && (displayName(e) === model || catalogMatches(e, model))) ?? null;
  const subject = entry ? catalogSubject(entry, family) : subjectOf(family, null, [model], null);
  return featureMark(subject, feature, { verified, unsupported }).mark;
}

// ── The row the console shows ────────────────────────────────────────────────

/** One router's row, as the daemon hands it to FengSui settings → Device (`GET /api/device/profile`). */
export interface DeviceSupportRow {
  family: RouterFamily;
  /** The model as the table names it; `null` when the list does not have it (the brand's defaults apply). */
  model: string | null;
  /** The page's section, `brand-<section>` its anchor. */
  section: CatalogSectionId;
  modules: Array<{ zh: string; en: string; mark: SupportMark }>;
  /** The conditions of its △ and — cells, then what else the list says of it. */
  notes: Note[];
}

/**
 * The row of the router in use: by its brand and model, in the form of the brand's interface its driver
 * reported (`variant`; left out: the one the model is on record with).
 */
export function deviceSupportRow(
  family: RouterFamily,
  model: string | null,
  options: { variant?: string | null; verified?: ReadonlyArray<VerifiedFeature>; unsupported?: ReadonlyArray<UnsupportedFeature> } = {}
): DeviceSupportRow {
  const verified = options.verified ?? VERIFIED_FEATURES;
  const unsupported = options.unsupported ?? UNSUPPORTED_FEATURES;
  const entry = findCatalogModel(family, model);
  // Marks follow the interface the router connected through, which may be the model's second one
  const subject = entry ? catalogSubject(entry, family, options.variant) : subjectOf(family, null, model?.trim() ? [model.trim()] : [], null, options.variant);
  const row = rowOf(subject, entry ? displayName(entry) : (model ?? ""), { verified, unsupported });
  const notes: Note[] = [];
  row.cells.forEach((cell, i) => {
    const module = FEATURE_COLUMNS[i];
    if (!module || (cell.mark !== "△" && cell.mark !== "—" && !cell.mixed)) return;
    for (const note of cell.notes) notes.push({ zh: `${module.zh}：${note.zh}`, en: `${module.en}: ${note.en}` });
  });
  notes.push(...row.general);
  return {
    family,
    model: entry ? displayName(entry) : null,
    section: entry?.section ?? FAMILY_SECTION[family],
    modules: FEATURE_COLUMNS.map((module, i) => ({ zh: module.zh, en: module.en, mark: row.cells[i]?.mark ?? "" })),
    notes,
  };
}

// ── The page ─────────────────────────────────────────────────────────────────

type Lang = "zh" | "en";

/** How the section's routers are reached: their usual address, how to sign in, the brand to choose. */
function sectionIntro(section: CatalogSection, families: ReadonlyArray<RouterFamily>, lang: Lang): string {
  if (families.length === 0) {
    const about = section.about ? ` ${section.about[lang]}` : "";
    return lang === "zh"
      ? `烽燧还没有这个品牌的实现：「烽燧设置 → 路由器」里选不到它，自动识别也认不出来，所以表里整行留空。${about.trim()}有这里的路由器，也欢迎提交实测报告。`
      : `FengSui has no implementation for this brand yet: you cannot choose it under FengSui settings → Router and detection does not recognise it, so its rows are empty.${about} If you have one of these routers, a report still helps.`;
  }
  const address = [...new Set(families.map((f) => ROUTER_FAMILY_FACTS[f].defaultAddress))];
  const users = [...new Set(families.map((f) => ROUTER_FAMILY_FACTS[f].defaultUsername))];
  const labels = families.map((f) => `「${ROUTER_FAMILY_LABELS[f]["zh-CN"]}」`);
  const labelsEn = families.map((f) => `"${ROUTER_FAMILY_LABELS[f].en}"`);
  const where = address.map((a) => `\`${a}\``);
  if (lang === "zh") {
    const login = users.length === 1 && users[0] === "" ? "只用管理密码登录（没有用户名）" : users.length === 1 ? `用管理页的用户名 \`${users[0]}\` 和密码登录` : "用管理页的用户名和密码登录";
    return `常见地址 ${where.join(" 或 ")}，${login}。在「烽燧设置 → 路由器」把品牌留在「自动识别」，或者选${labels.join("或")}。`;
  }
  const login = users.length === 1 && users[0] === "" ? "sign in with the admin password (there is no user name)" : users.length === 1 ? `sign in with the user name \`${users[0]}\` and the admin password` : "sign in with the user name and password of the router's page";
  return `Usually at ${where.join(" or ")}; ${login}. Leave the brand on "Detect automatically" under FengSui settings → Router, or choose ${labelsEn.join(" or ")}.`;
}

function rowsOfSection(section: CatalogSectionId, records: Records): Row[] {
  const rows = DEVICE_CATALOG.filter((entry) => entry.section === section).map((entry) => rowOf(catalogSubject(entry), displayName(entry), records));
  // A model only a report names (verified or not working) gets a row under its brand
  for (const record of [...VERIFIED_FIRMWARE.map((e) => ({ family: "huawei" as const, model: e.model })), ...records.verified, ...records.unsupported]) {
    if (FAMILY_SECTION[record.family] !== section) continue;
    if (DEVICE_CATALOG.some((entry) => entry.families.includes(record.family) && catalogMatches(entry, record.model))) continue;
    if (rows.some((row) => row.subject.entry === null && row.subject.family === record.family && named(row.subject, record.model))) continue;
    rows.push(rowOf(subjectOf(record.family, null, [record.model], null), record.model, records));
  }
  return rows;
}

/** `a, b` or `every model but a` / `every model in this table`, for a note that applies to some of the rows. */
function appliesTo(all: ReadonlyArray<Row>, rows: ReadonlyArray<Row>, lang: Lang): string {
  if (rows.length === all.length) return lang === "zh" ? "这一节的全部型号" : "every model in this table";
  const others = all.filter((row) => !rows.includes(row));
  if (rows.length > others.length && others.length <= 5) {
    const list = joinAll(others.map((row) => row.display), lang === "en");
    return lang === "zh" ? `除 ${list} 外的全部型号` : `every model but the ${list}`;
  }
  return joinAll(rows.map((row) => row.display), lang === "en");
}

/** The notes under a section's table, each once with the models (and columns) it applies to. */
function sectionNotes(rows: ReadonlyArray<Row>, lang: Lang): string[] {
  const groups = new Map<string, { note: Note; modules: string[]; rows: Row[]; mark: "△" | "—" | null }>();
  const add = (note: Note, row: Row, module: string | null, mark: "△" | "—" | null): void => {
    const key = `${mark ?? ""}|${note.zh}`;
    const group = groups.get(key) ?? { note, modules: [], rows: [], mark };
    if (module && !group.modules.includes(module)) group.modules.push(module);
    if (!group.rows.includes(row)) group.rows.push(row);
    groups.set(key, group);
  };
  for (const row of rows) {
    row.cells.forEach((cell, i) => {
      const module = FEATURE_COLUMNS[i];
      if (!module || (cell.mark !== "△" && cell.mark !== "—" && !cell.mixed)) return;
      for (const note of cell.notes) add(note, row, lang === "zh" ? module.zh : module.en, cell.mark === "—" ? "—" : "△");
    });
    for (const note of row.general) add(note, row, null, null);
  }
  return [...groups.values()].map(({ note, modules, rows: applied, mark }) => {
    const scope = appliesTo(rows, applied, lang);
    if (mark === null) return lang === "zh" ? `- ${note.zh}（${scope}）。` : `- ${note.en} (${scope}).`;
    const columns = modules.map((m) => (lang === "zh" ? `「${m}」` : m)).join(lang === "zh" ? "、" : ", ");
    return lang === "zh" ? `- ${mark} ${columns}：${note.zh}（${scope}）。` : `- ${mark} ${columns}: ${note.en} (${scope}).`;
  });
}

function sectionTable(section: CatalogSection, records: Records, lang: Lang): { text: string; mixed: boolean; twoInterfaces: boolean; unsupported: boolean } {
  const rows = rowsOfSection(section.id, records);
  const families = DETECTION_ORDER.filter((family) => rows.some((row) => (row.subject.entry ? row.subject.entry.families.includes(family) : row.subject.family === family)));
  const interfaces = (row: Row): ReadonlyArray<RouterFamily> => (row.subject.entry ? DETECTION_ORDER.filter((f) => row.subject.entry?.families.includes(f)) : row.subject.family ? [row.subject.family] : []);
  const showInterface = new Set(rows.map((row) => interfaces(row).join(","))).size > 1;
  const twoInterfaces = rows.some((row) => interfaces(row).length > 1);
  let mixed = false;
  const header = [
    lang === "zh" ? "型号" : "Model",
    lang === "zh" ? "形态" : "Form",
    ...(showInterface ? [lang === "zh" ? "接口" : "Interface"] : []),
    ...FEATURE_COLUMNS.map((module) => module[lang]),
    lang === "zh" ? "实测反馈" : "Your results",
  ];
  const lines = [`| ${header.join(" | ")} |`, `| :--- | :--- |${showInterface ? " :--- |" : ""} ${FEATURE_COLUMNS.map(() => ":---:").join(" | ")} | :--- |`];
  for (const row of rows) {
    if (row.cells.some((cell) => cell.mixed)) mixed = true;
    const form = row.subject.form ? FORM_LABELS[row.subject.form][lang] : "";
    const iface = interfaces(row)
      .map((f) => INTERFACE_LABELS[f][lang])
      .join(" · ");
    // Nothing left to report on a verified model, or on one reports verified
    const verified = row.subject.names.some((name) => isVerifiedModel(name)) || (row.subject.family !== null && row.subject.names.some((name) => isReportVerifiedModel(row.subject.family as RouterFamily, name, records.verified, records.unsupported, row.subject.variant)));
    const report = verified ? "" : `[${lang === "zh" ? "提交报告" : "Report"}](${deviceIssueUrl({ model: row.display, softwareVersion: null })})`;
    lines.push(`| ${[row.display, form, ...(showInterface ? [iface] : []), ...row.cells.map((cell) => cell.mark), report].join(" | ")} |`);
  }
  const notes = sectionNotes(rows, lang);
  // The rows left empty next to implemented ones: what the notes say of those models
  const unbuilt = rows.filter((row) => interfaces(row).length === 0);
  if (section.about && families.length > 0 && unbuilt.length > 0) notes.push(lang === "zh" ? `- ${section.about.zh}（${appliesTo(rows, unbuilt, lang)}）。` : `- ${section.about.en} (${appliesTo(rows, unbuilt, lang)}).`);
  const parts = [`<a id="brand-${section.id}"></a>`, "", `## ${section[lang]}`, "", sectionIntro(section, families, lang), "", lines.join("\n")];
  if (notes.length > 0) parts.push("", lang === "zh" ? "这一节的说明：" : "Notes for this table:", "", notes.join("\n"));
  if (section.id === "zte") parts.unshift('<a id="brands"></a>', "");
  return { text: parts.join("\n"), mixed, twoInterfaces, unsupported: rows.some((row) => row.cells.some((cell) => cell.mark.includes("—"))) };
}

/**
 * The page's generated part: what the marks mean, the brands, then one section per brand (how its routers
 * are reached, a row per model with a mark per console module and where to report it, and the notes behind
 * its △ and — cells).
 */
export function supportedDevicesSection(
  locale: SupportedLocale,
  verified: ReadonlyArray<VerifiedFeature> = VERIFIED_FEATURES,
  unsupported: ReadonlyArray<UnsupportedFeature> = UNSUPPORTED_FEATURES
): string {
  const lang: Lang = locale === "en" ? "en" : "zh";
  const en = lang === "en";
  const records: Records = { verified, unsupported };
  const tables = CATALOG_SECTIONS.map((section) => sectionTable(section, records, lang));
  const mixed = tables.some((table) => table.mixed);
  const twoInterfaces = tables.some((table) => table.twoInterfaces);
  const verifiedModels = joinAll([...new Set(VERIFIED_FIRMWARE.map((entry) => entry.model))], en);
  const byReports = reportVerifiedModels(verified, unsupported).map((entry) => {
    const found = DEVICE_CATALOG.find((e) => e.families.includes(entry.family) && catalogMatches(e, entry.model));
    return found ? displayName(found) : entry.model;
  });
  const reportSentence = byReports.length === 0 ? "" : en ? ` Reports confirmed every feature FengSui does on the ${joinAll(byReports, true)}, which therefore ${byReports.length === 1 ? "counts" : "count"} as verified too.` : `${joinAll(byReports, false)} 上烽燧做的每项功能都有真机报告确认过，也算验证过的型号。`;
  const switches = FEATURE_COLUMNS.find((module) => module.features.includes("securitySwitches"))?.parts;
  const split = FEATURE_COLUMNS.filter((module) => module.features.length > 1);
  const anyUnsupported = tables.some((table) => table.unsupported);
  // The columns with something the verified model's verification does not cover and nobody has checked on it since
  const checked = (feature: DeviceFeature): boolean =>
    isProtocolVerified(feature) || verified.some((entry) => VERIFIED_FIRMWARE.some((own) => own.model === entry.model) && entry.feature === feature);
  // A feature few interfaces have, and the verified model's does not, takes nothing from its column
  const later = FEATURE_COLUMNS.filter((module) => module.features.some((feature) => !checked(feature) && !(isRare(feature) && !familyImplements("huawei", feature))));
  const laterZh = later.map((module) => `「${module.zh}」`).join("、");
  const laterEn = joinAll(later.map((module) => module.en), true);
  const legend = en
    ? [
        "What the marks mean:",
        "",
        `- **✓ Verified**: someone confirmed it on a real router, and it is recorded in the code (\`VERIFIED_FEATURES\`). Everything is verified on the ${verifiedModels} but the ${laterEn} columns (added later: ✓ only where it was checked on a real one and recorded; the rest is marked like on any other model); it also works as usual on another firmware build and warns once with \`FIRMWARE_UNVERIFIED\`.${reportSentence}`,
        "- **? Waiting for a report**: FengSui implements it from the interface notes and it is on by default; nobody has confirmed it on a real router yet. Each request is sent once and read back, and you can turn each one off under FengSui settings → Device.",
        "- **△ Partly, or with a condition**: the conditions are under each brand's table.",
        `- **— Not available**: the router or its interface does not have the feature (a CPE has no battery), or someone tested it and it did not work${anyUnsupported ? "" : " (no such report in the table yet)"}.`,
        "- An empty cell: FengSui does not do this there yet.",
        ...(mixed ? [`- Where a cell has more than one mark, they follow the column's parts in order: ${split.map((module) => `${module.en} is ${(module.parts?.en ?? []).join(" / ")}`).join("; ")}.`] : []),
        `- "Router switches" are ${joinAll(switches?.en ?? [], true)}, where the router has them (Wi-Fi 7, for one, takes a Wi-Fi 7 router).`,
        ...(twoInterfaces ? ["- Where the Interface column names two, detection connects through the first; you can choose the other under FengSui settings → Router."] : []),
      ]
    : [
        "表里的符号：",
        "",
        `- **✓ 已验证**：有人在真机上确认过，并已登记进代码（\`VERIFIED_FEATURES\`）。${verifiedModels} 上除了${laterZh}这几列（后来加的：在它上面真机核对过、登记过的才标 ✓，其余的和其他型号一样标），全部功能都验证过；它换了别的固件也照常工作，只发一次 \`FIRMWARE_UNVERIFIED\` 提醒。${reportSentence}`,
        "- **? 等待回报**：烽燧按接口资料实现了，默认开启，还没有人在真机上确认。每个请求只发一次，写后回读核对，可以在「烽燧设置 → 设备」逐项关闭。",
        "- **△ 部分支持或有条件**：条件写在各品牌的表下面。",
        `- **— 不支持**：路由器或它的接口没有这项功能（比如室内 CPE 没有电池），或者有人实测过不能用${anyUnsupported ? "" : "（实测不能用的，表里暂时还没有）"}。`,
        "- 空白：烽燧还没有做。",
        ...(mixed ? [`- 一格里有几个符号时，依次对应这一列包含的功能：${split.map((module) => `「${module.zh}」是${(module.parts?.zh ?? []).join(" / ")}`).join("，")}。`] : []),
        `- 「路由器开关」指${joinAll(switches?.zh ?? [], false)}，路由器本身有这些功能才谈得上（比如 Wi-Fi 7 要路由器支持 Wi-Fi 7）。`,
        ...(twoInterfaces ? ["- 「接口」一列有两套时，自动识别选第一套；你也可以在「烽燧设置 → 路由器」手动选另一套。"] : []),
      ];
  const contents = `${en ? "Brands: " : "按品牌查看："}${CATALOG_SECTIONS.map((section) => `[${section[lang]}](#brand-${section.id})`).join(" · ")}`;
  return [legend.join("\n"), contents, ...tables.map((table) => table.text)].join("\n\n");
}
