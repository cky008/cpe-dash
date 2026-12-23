import {
  MAX_MAC_FILTER_ENTRIES,
  readFirewallAccessTool,
  readFirewallDevice,
  readFirewallTable,
  readTimeRuleChange,
  readTimeRuleTool,
  readWifiAccessTool,
  readWifiDeviceAccess,
  readWifiMacFilterChange,
  readWifiMacFilterTool,
} from "../control-input.ts";
import { expectedRevision, expectedRouter, type Fields } from "../input/fields.ts";
import type { OperationTable } from "./record.ts";

/**
 * Who reaches the internet: one Wi-Fi device blocked or let back on, the Wi-Fi MAC filter, the
 * internet time rules. They take the token's `access` permission. An agent names a device by its MAC
 * or by its LAN IPv4 from the connected devices: its tools have forms of their own (`…Tool` in
 * control-input.ts), and the tool looks the device up.
 */

const DEVICE_PROPS = {
  macAddress: { type: "string", maxLength: 17, description: "The device's MAC address (AA:BB:CC:DD:EE:FF), as list_terminal_topology gives it." },
  ipv4Address: { type: "string", maxLength: 15, description: "Specify only one of macAddress and ipv4Address. Use a LAN IPv4 address only for a single online device. FengSui checks it again before writing. Use macAddress for offline devices." },
} as const;

const FIREWALL_MACS = { type: "array", items: { type: "string", maxLength: 17 }, maxItems: 32, description: "Unicast MAC addresses of the devices to include in this edit." } as const;

const bound = <T>(read: (fields: Fields) => T) => (fields: Fields) => ({ ...read(fields), ...expectedRouter(fields), ...expectedRevision(fields) });

export const ACCESS_OPERATIONS = {
  wifiAccess: {
    access: "write",
    actions: ["set_wifi_access"],
    section: "accessControl",
    permission: "access",
    input: bound(readWifiDeviceAccess),
    rest: {
      method: "POST",
      path: "/api/control/wifi-access",
      group: "access",
      example: '{"action":"unblock","macAddress":"02:00:5E:10:00:01","confirm":true}',
      summary: { "zh-CN": "断开或恢复一台设备的 Wi-Fi（`block`、`unblock`）", en: "Block or unblock one device's Wi-Fi (`block`, `unblock`)" },
    },
    mcp: {
      tool: "set_device_internet_access",
      title: "Block or Restore a Wi-Fi Device",
      description:
        "Cut one Wi-Fi device off the network (action 'block', add to the deny list or remove from the active allow list) or let it back on ('unblock'). FengSui refuses to block the machine it runs on. Use it only for a device the user named; get_access_control shows who is blocked. The result confirms the list only: read list_terminal_topology again to see whether the device left or came back, which can take minutes.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      properties: { expectedMode: { type: "string", enum: ["allow", "deny", "off"], description: "Stop if the mode changed or enabling the list would block other devices." }, action: { type: "string", enum: ["block", "unblock"], description: "'block' cuts the device off, 'unblock' lets it back on." }, ...DEVICE_PROPS },
      required: ["action"],
      input: readWifiAccessTool,
    },
  },
  wifiMacFilter: {
    access: "write",
    actions: ["set_wifi_access"],
    section: "accessControl",
    permission: "access",
    input: bound(readWifiMacFilterChange),
    rest: {
      method: "POST",
      path: "/api/control/wifi-mac-filter",
      group: "access",
      example: '{"mode":"off","confirm":true}',
      summary: { "zh-CN": "Wi-Fi 黑白名单：`off`、`deny`、`allow`，或增删名单里的设备", en: "The Wi-Fi MAC filter: `off`, `deny`, `allow`, or add and remove entries" },
    },
    mcp: {
      tool: "set_wifi_mac_filter",
      title: "Change the Wi-Fi MAC Filter",
      description:
        "Turn the router's Wi-Fi MAC filter off, to a blacklist ('deny': listed devices cannot join) or to a whitelist ('allow': only listed devices can), optionally with the complete list for that mode; or add and remove addresses on the list in use. A whitelist cuts off every Wi-Fi device not on it, so make sure the user's own devices are listed. get_access_control shows the current filter.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      properties: {
        expectedMode: { type: "string", enum: ["off", "allow", "deny"], description: "Stop if the mode differs from the one you checked." },
        mode: { type: "string", enum: ["off", "allow", "deny"], description: "'off', 'deny' (blacklist) or 'allow' (whitelist)." },
        macAddresses: { type: "array", items: { type: "string", maxLength: 17 }, maxItems: MAX_MAC_FILTER_ENTRIES, description: "The complete list of MAC addresses for mode, replacing the one there." },
        add: { type: "array", items: { type: "string", maxLength: 17 }, maxItems: MAX_MAC_FILTER_ENTRIES, description: "MAC addresses to add to the list in use." },
        remove: { type: "array", items: { type: "string", maxLength: 17 }, maxItems: MAX_MAC_FILTER_ENTRIES, description: "MAC addresses to take off the list in use." },
      },
      input: readWifiMacFilterTool,
    },
  },
  firewallDeviceAccess: {
    access: "write", actions: ["set_firewall_mac_filter"], section: "accessControl", permission: "access",
    input: bound(readFirewallDevice),
    rest: {
      method: "POST", path: "/api/control/firewall-device-access", group: "access",
      example: '{"action":"unblock","macAddress":"02:00:5E:10:00:01","confirm":true}', needsState: true,
      summary: { "zh-CN": "断外网时加入禁止名单或移出允许名单，恢复时反向操作", en: "Block one device by adding it to the deny list or removing it from the allow list. Restore reverses this." },
    },
    mcp: {
      tool: "set_device_firewall_access", title: "Block or Restore Internet Access",
      description: "Block one device on the firewall by adding it to the deny list or removing it from the allow list. Restore reverses this. LAN and Wi-Fi stay connected. Connections already open may keep working for a while, and one site that still loads does not prove that others do. Requires both firewall switches for enforcement. Check get_access_control first.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      properties: { expectedMode: { type: "string", enum: ["allow", "deny"], description: "Stop if the current mode differs from the one you checked." }, action: { type: "string", enum: ["block", "unblock"], description: "Block the device or restore internet access." }, ...DEVICE_PROPS }, required: ["action"], input: readFirewallAccessTool,
    },
  },
  firewallMacFilter: {
    access: "write", actions: ["set_firewall_mac_filter"], section: "accessControl", permission: "access",
    input: bound(readFirewallTable),
    rest: {
      method: "POST", path: "/api/control/firewall-mac-filter", group: "access",
      example: '{"remove":["02:00:5E:10:00:01"],"confirm":true}', needsState: true,
      summary: { "zh-CN": "增删防火墙 MAC 名单条目，或用整份新名单切换允许、禁止模式", en: "Edit the firewall MAC list, or change policy with a complete replacement list" },
    },
    mcp: {
      tool: "set_firewall_mac_filter", title: "Change the Firewall MAC List",
      description: "Add and remove addresses on the current list, or replace it when choosing a mode. Allow mode blocks every unlisted device. Supply the entire new list, including this device and the host running FengSui. Never change policy without explicit permission. Connections already open may keep working for a while, and one site that still loads does not prove that others do.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      properties: { expectedPolicy: { type: "string", enum: ["allow", "deny"], description: "For list edits, stop if the policy no longer matches the one you checked." }, mode: { type: "string", enum: ["allow", "deny"], description: "Allow only listed devices, or deny listed devices." }, macAddresses: FIREWALL_MACS, add: FIREWALL_MACS, remove: FIREWALL_MACS },
      input: args => readFirewallTable(args, true),
    },
  },
  timeRule: {
    access: "write",
    actions: ["manage_time_rule"],
    section: "accessControl",
    permission: "access",
    input: bound(readTimeRuleChange),
    rest: {
      method: "POST",
      path: "/api/control/time-rule",
      group: "access",
      example: '{"action":"delete","id":"1","confirm":true}',
      needsState: true,
      summary: { "zh-CN": "新建或修改单设备上网时段，按 ID 删除整条时段会影响全部成员", en: "Create or update a single-device schedule. Deleting by ID removes the whole window for all members." },
    },
    mcp: {
      tool: "manage_internet_time_rule",
      title: "Create, Update or Delete an Internet Time Rule",
      description:
        "Create or update a single-device internet time rule (parental control). Delete removes the whole rule by ID for all devices listed, including shared rules. A rule is an ALLOWED online window on chosen weekdays: once a device has rules, it is cut off outside all of its windows. The router repeats it every week and enforces it itself. Times are HH:mm in 15-minute steps; an end before the start runs past midnight. get_access_control lists the rules and their ids.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      properties: {
        action: { type: "string", enum: ["create", "update", "delete"], description: "'create' a rule, 'update' or 'delete' the one with id." },
        id: { type: "string", maxLength: 128, description: "The rule's id, as get_access_control lists it (update and delete only)." },
        ...DEVICE_PROPS,
        weekMask: { type: "string", maxLength: 7, description: "Seven 0s and 1s for the days the window applies, Monday first: 1111100 is Monday to Friday." },
        startTime: { type: "string", maxLength: 5, description: "When the allowed window opens, HH:mm in 15-minute steps." },
        endTime: { type: "string", maxLength: 5, description: "When it closes, HH:mm in 15-minute steps; earlier than startTime runs past midnight." },
        enabled: { type: "boolean", description: "false keeps the rule but stops applying it." },
      },
      required: ["action"],
      input: readTimeRuleTool,
    },
  },
} satisfies OperationTable;
