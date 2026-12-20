---
title: Manage devices and access
seoTitle: Connected devices: pause access and set access hours
description: See who is connected to your network, pause Internet access for a device, or set scheduled access hours.
section: Use FengSui
order: 9
---

FengSui uses the router's built-in Wi-Fi MAC filtering and parental controls. This is the same list found under Device Management on the router's own web page, so changes made on either side stay in sync.

![Connected devices and access control](../../screenshots/topology-access.webp)

## View devices

The **Connected devices** card at the bottom of the Dashboard lists all devices connected to the router:

- Connection type: wired (`LAN 1000M`) or Wi-Fi (2.4G / 5G). A device on the Wi-Fi of a Mesh node counts as Wi-Fi too; the router just cannot see which band it uses.
- IPv4 and IPv6 addresses, negotiated link speed, and Wi-Fi signal strength.
- Remaining DHCP lease time.

Turn on "Show offline" to view devices that are currently offline.

## Pause Internet access for a device

Clicking "Block" next to a Wi-Fi device adds it to the router's Wi-Fi blocklist, disconnecting it immediately. Blocked devices remain in the list; click "Restore" to reconnect them.

A wired device's row has no such button. It says "Wired: the Wi-Fi list can't block it" instead: the Wi-Fi list only decides who may join Wi-Fi, so a device on a cable is not affected.

A device on the Wi-Fi of a Mesh node (for example another Huawei router plugged into one of the router's LAN ports) keeps its button, but the confirmation says that whether the list reaches it depends on whether the node takes over the router's list, which we have not checked on a real device yet.

> [!NOTE]
> You can currently pause only Wi-Fi devices. For wired devices, use the router's own web page: Security → MAC address filter (the [firewall MAC filter](router-switches.md#fw-mac)). The router firmware provides no API for per-device rate limiting, so FengSui does not offer rate limiting either.

<a id="mac-filter"></a>

## Blocklists and allowlists

Every network adapter has a MAC address. With **MAC filtering**, the router decides whether to let a device connect to Wi-Fi based on this address [[Huawei: Setting a Wi-Fi blocklist or allowlist on a CPE](https://consumer.huawei.com/en/support/content/en-us00761358/)]. Note that smartphones can change their MAC addresses easily (many use randomized addresses for each Wi-Fi network by default), so MAC filtering is useful for home device management rather than security.

You can switch the Wi-Fi MAC filtering mode in the Access control drawer:

- **Disabled**: all devices can connect.
- **Blocklist**: devices on the list cannot connect.
- **Allowlist**: only devices on the list can connect. Use the selector to choose permitted devices before enabling.

The router stores up to 64 entries. The drawer shows how many slots are currently used.

The list only works on wireless devices, so:

- "Choose from connected devices" lists Wi-Fi devices only, and marks those on a Mesh node's Wi-Fi "via a Mesh node";
- a typed MAC that belongs to a known wired device is not added; FengSui points you to the firewall MAC filter instead;
- a wired device already on the list is marked "Wired: this list has no effect on it".

<a id="time-rule"></a>

## Scheduled access hours

This uses the router's parental control feature [[Huawei: Setting parental controls on a CPE](https://consumer.huawei.com/en/support/content/en-us00761375/)]. You can set permitted online times per device: select the days of the week and choose time slots in 15-minute increments. Schedules can span across midnight (such as 22:00 to 07:00 the next day). If time slots overlap for the same device, FengSui warns you of the conflict.

## Never get locked out

Every modification executes within a single login session: "read devices → read current list → plan changes → write → read back to verify". Two devices are never blocked:

- **The machine running FengSui** (the router identifies the device making the request).
- **The device you are currently using**.

If a planned change would disconnect either of them, FengSui refuses the change and explains why.
