import type { LanSection } from "../../../src/lan-settings.ts";

/** The groups of the router's settings (ui/controls.ts), in the order of their tabs. */
export type RouterGroup = "cellular" | "wifi" | "devices" | "firewall" | "lan" | "system";

/**
 * Each group, and the LAN panels shown in it as cards, in their order: a list in the card of the switch that
 * turns it on, the two switches of the LAN group first, the log with the router itself.
 */
export const ROUTER_GROUPS: ReadonlyArray<{ id: RouterGroup; lan: ReadonlyArray<LanSection> }> = [
  { id: "cellular", lan: [] },
  { id: "wifi", lan: [] },
  { id: "devices", lan: [] },
  { id: "firewall", lan: ["ipFilter", "domainFilter"] },
  { id: "lan", lan: ["upnpMappings", "sipAlg", "dhcp", "portForward"] },
  { id: "system", lan: ["routerLog"] },
];

/** The panels read only when asked for: the log is the router's own record of who did what. The others are read as their group opens. */
export const LAN_ASKED: ReadonlySet<LanSection> = new Set<LanSection>(["routerLog"]);

/** The firewall switch that puts a filter list in force, beside the firewall's own. */
export const FILTER_SWITCH = { ipFilter: "ipFilterSwitch", domainFilter: "urlFilterSwitch" } as const;

/** The group a LAN panel is in: where a button that names the panel goes. */
export function lanGroup(section: LanSection): RouterGroup {
  return ROUTER_GROUPS.find((group) => group.lan.includes(section))?.id ?? "lan";
}

/** While the drawer is open and looked at, what its group shows is read from the router again this often. */
export const AUTO_READ_MS = 15_000;

/**
 * How long a read stands for the router's present state. A change asked for later than that is checked
 * against the router once more before its confirmation: somebody may have changed the router elsewhere
 * since the last read.
 */
export const FRESH_READ_MS = 3_000;

const ordered = (value: unknown, left: ReadonlyArray<string>): unknown =>
  Array.isArray(value)
    ? value.map((item) => ordered(item, []))
    : value !== null && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([key]) => !left.includes(key))
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([key, inner]) => [key, ordered(inner, [])])
        )
      : value;

/**
 * Whether two reads show the same, in whatever order their fields come. `apart` names the fields of the
 * read itself that are no part of what it shows: when it was made, what was written since.
 */
export function sameReading(a: object, b: object, apart: ReadonlyArray<string> = []): boolean {
  return JSON.stringify(ordered(a, apart)) === JSON.stringify(ordered(b, apart));
}
