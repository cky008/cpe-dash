---
title: Manage devices and access
seoTitle: Connected devices: pause access and set access hours
description: See who is connected to your network, pause Internet access for a device, or set scheduled access hours.
section: Use FengSui
order: 9
---

FengSui can manage internet access, Wi-Fi access and time rules separately. The options depend on your router.

![Connected devices and access control](../../screenshots/topology-access.webp)

## View devices

The **Connected devices** card at the bottom of the Dashboard lists all devices connected to the router:

- Connection type: wired (`LAN 1000M`) or Wi-Fi (2.4G / 5G). A device on the Wi-Fi of a Mesh node counts as Wi-Fi too; the router just cannot see which band it uses.
- IPv4 and IPv6 addresses, negotiated link speed (the speed of the link, not data usage), and Wi-Fi signal strength.
- Remaining DHCP lease time.

Turn on "Show offline" to view devices that are currently offline.

## Edit a device nickname

In **Connected devices**, choose the pencil beside a name, enter a nickname and confirm. The limit is 32 UTF-8 bytes. You can rename an offline device if it is still listed.

**Where is it saved?** FengSui checks the device and its old name, writes the nickname to the router once and reads it back. If the name cannot go to the router, FengSui keeps an encrypted local nickname, marked **FengSui nickname** in the list. The editor says why: FengSui has not implemented the write, the router does not support renaming, or too little was read this time. On the H168-383, changing the name on the router is verified on a real one. FengSui never saves a local nickname in place of a failed or unconfirmed write. Refresh the list first.

Local nicknames are specific to a router and a device MAC address. FengSui waits to show or edit them while confirming the router’s identity or when an identifier it previously read is missing. Scheduled access changes also wait for confirmation, even across a FengSui restart. For models that never supply an identifier, FengSui uses the brand, model and management address. Two routers of the same model at the same address may be indistinguishable.

If the router starts reporting an identifier later, choose **Check old nickname**. Verify that both the router and the device are the same. **Keep in FengSui** assigns the earlier local name to this router. If the router supports renaming and both names match exactly, FengSui merges them immediately. Writing a different name to the router requires separate confirmation. If part of the name is hidden, check it on the router first. You can also use the router name and remove the old nickname, or cancel to leave both unchanged.

**What if the names differ after reconnecting?** Select **Names differ** to compare them. FengSui never overwrites either on its own. **Use the router name** removes the local copy. **Write nickname to router** checks the device and existing name again, writes the nickname and removes the local copy only after verification. You can also decide later. Matching names reconcile automatically.

Connected devices and the lists under Devices share the current name. FengSui keeps local nicknames out of the labels it sends to your router for Wi-Fi lists, time rules and scheduled changes. Labels you enter yourself are saved with the rule. Saved reports, history entries and separate DHCP labels keep their original names. **Remove FengSui nickname** removes only the local name and leaves the router unchanged. Where the router supports renaming and reports an original name, choose **Restore original name**.

Local names are specific to the router and the device's MAC address. A randomized MAC may need a new nickname. Missing, invalid or duplicate MAC addresses prevent editing. Disabling device nicknames in **FengSui settings → Device** also disables local edits, and FengSui does not save names locally instead. Existing FengSui nicknames stay.

## Reserve an IP address

In **Connected devices**, choose **Reserve IP** under a device name. Keep the current IPv4 address or type another available address on the same subnet. When addresses are hidden, type a new one directly or use the eye button to check the full address. The gateway, network address, broadcast address and addresses already in use are unavailable.

Check the device number, current address and proposed reservation before confirming. FengSui checks the router, DHCP table, online devices and address conflicts again. If the device has moved to another address, refresh the device list and select it again. The machine running FengSui and the device you're using to make the change must keep their current addresses.

After saving, FengSui checks the reservation table. A new address may take effect only after the device renews its lease or reconnects. When the reservation differs from the **IP in the device list**, the DHCP panel shows both: the device may not have renewed yet, or the list may be out of date. To change it again, reopen **Reserve IP** or select **Edit** beside a reserved online device in the DHCP card under **Router settings → Ports & LAN**. Choose **Remove reservation** to undo a reservation. The device may then keep its current address, even after reconnecting. The panel also shows the address pool, lease time and DNS servers.

This option is available on some HiLink routers. Changes require a complete reservation table and device list.

On the H168-383, this write is [verified on a real one](https://github.com/cky008/cpe-dash/issues/999), and so are device names, IP filters, domain filters, port forwarding, SIP ALG and the firewall list. On the H165-383, reports confirm IP reservations, device names, IP filters, domain filters, port forwarding and the firewall list ([#71](https://github.com/cky008/cpe-dash/issues/71)). On other Huawei models, and for SIP ALG on the H165-383, they are experimental and on by default. You can turn each one off under FengSui settings → Device, and it stays off across upgrades and restarts. Each change is sent once and read back after saving. If the router did not show the interface a write needs, the write is marked "not on this router".

Where a card in the **Firewall** or **Ports & LAN** group of **Router settings** can only be viewed, it says why: the write is turned off, FengSui did not read what it needs to change it, or FengSui cannot change it on this router.

## Filter by IP address

Reserve the device’s address first so that a lease change cannot block the wrong device. In the **IP filters** card under **Router settings → Firewall**, select the block or allow list. Viewing a list does not activate it. When the list is not in force (the firewall or the IP filter switch is off), the card says so and offers a button to turn the switch on. To apply your edits, choose **Save rules** or **Save and switch mode**, then confirm. The confirmation marks each rule **Added or changed** or **Unchanged**. Leaving the panel or refreshing discards unsaved edits. Use the eye button to reveal addresses before editing.

- The block list stops matching traffic. The allow list lets only matching traffic through. Before switching, allow all ports and destinations for the FengSui host and the device making the request. Cover every address they use, including IPv6 where available. Keep the current mode if you cannot ensure access.
- Enter an address or pick a connected device. The router decides whether you can use IPv4 ranges, IPv6 prefixes or leave one address blank. Enter a single port or range. ICMP has no ports.
- Both the firewall and IP filter switches must be on. Enabled rules then take effect once saved. Saving leaves the switches alone. If someone else changed the list, refresh and check their edits first. On the H168-383, TCP rules for IPv4 are verified. ICMP rules, IPv6 rules and the allow list have not been tried on a real router.
- If the router's settings differ from what you saved, the panel says so and shows what the router reports now.

## Filter by domain

Open **Router settings → Firewall** and, in the **Domain filters** card, enter a domain such as `media.example.org`. Leave out the scheme, port and path. The block list blocks the domains it names. Before selecting the allow list, check that you can still reach any services you use to manage the router. Matching depends on the router.

Where available, select one or more devices. **An empty selection applies the rule to every device**, including the FengSui host and the one you are using. The two lists may have different device options. Check the mode and scope before saving, then check the result. Both the firewall and its domain filter must be enabled separately. With both on, enabled rules take effect once saved.

On the H168-383, adding a rule to the block list, reading it back and removing it are verified. The allow list has not been tried on a real router.

## Port forwarding (virtual servers)

Reserve the server’s address, then open the **Port forwarding** card under **Router settings → Ports & LAN**. A private or shared carrier WAN IPv4 address means this forward alone cannot accept incoming connections from the internet. Even with a public address your carrier or device might restrict inbound traffic.

1. Check the router’s unavailable WAN ports. Give the rule a name and a protocol, then choose the LAN host and ports. Use equal numbers of ports on both sides. If you bind a device, keep it online when saving or enabling the rule. Its IP and MAC addresses must match without conflicts.
2. **A blank source allows every source.** Restrict it to the remote address you need where possible. A source limit restricts who can connect. The rule is still active. Keep management pages off the public internet.
3. New rules default to disabled. Some routers may not accept that, so check the result after saving. To open the ports, choose **Enable**, save and check the exposure before confirming. FengSui stops on a UPnP conflict. Check the existing mapping first. Disable or remove a rule and save when you no longer need it.

On the H168-383, adding a disabled rule, reading it back and removing it are verified. Connecting from the internet has not been tried.

## See ports opened by devices

Open **Router settings → Ports & LAN**: the **UPnP mappings** card is right under the UPnP switch. The list is read-only and available on supported routers even if you disabled switch changes. Each entry shows the protocol, WAN port, LAN port and client address. FengSui also shows the connected device’s name when its address matches. Use the eye button to reveal the address and application description.

The list is read-only. Refreshing it neither creates nor deletes a mapping. A missing list or a failed read gives no information about open ports. A listed port may still be unreachable from the internet.

If FengSui shows no list, check the router's own page.

## Configure SIP calls

Open the SIP ALG card under **Router settings → Ports & LAN**. Changing address translation or the signalling port can drop calls. Record the original settings and wait until calls finish. Turning the helper off keeps the port. Bridge mode, an Ethernet uplink or an unconfirmed IP mode makes this panel read-only. FengSui checks only the switch and port. Make a test call after saving. On the H168-383, turning it off and on is verified. No call has been tried.

## Read the router log

Open **Router settings → System** and press **Read** to see the router log. The log is read only when you ask; it does not update by itself. FengSui signs in and out on each poll, every 5 seconds by default. This can produce regular pairs of login and logout events. Check other sources and unusual activity.

Log entries can reveal accounts, device names and addresses. Use the eye button to reveal the text in privacy mode. Closing the panel discards it. FengSui keeps no copy in history or audit records. Remove private details before sharing a screenshot.

## Pause Internet access for a device

Choose **Block internet** in Connected devices. By default, only the firewall list changes. The device can still reach the router and LAN. Once the list applies, connections already open may keep working for a while. New ones are restricted. One address that still opens does not mean other pages do. FengSui does not test whether a device has internet access. Open a few new pages on it to check.

For a wireless device, you can also check **Also block Wi-Fi**. FengSui updates and checks the firewall first, then Wi-Fi. Each list keeps its own mode. Blocking adds the device to a deny list or removes it from an allow list. The device row shows which list is blocking it, with both labels when both apply. If the router changes between updates, FengSui stops before the Wi-Fi change. If only one update succeeds, switch back to the original router and refresh **Access control** to check each list.

**Restore** restores internet access by default. Choose **Also restore Wi-Fi** to let the device join again, or edit the lists separately under **Router settings → Devices**. Restoring removes the device from a deny list or adds it back to an allow list. Time rules still apply.

Once the Wi-Fi list is restored, the device usually reconnects. That can take a few minutes, and it may join a different Mesh node. If it stays offline, connect it to Wi-Fi by hand.

**Recent changes** under Router settings → Devices keeps the list, whether the device is online and its internet access apart. It covers only changes made on this page, until you reload it. The Wi-Fi list, Internet time, firewall list and device list each show when they were read, or that they were not.

In MCP, specify a device by either MAC address or IPv4 address. If you use IPv4, exactly one online device must use that address. FengSui checks again before writing. Use the MAC address for an offline device.

Open **Router settings → Devices** and see the list under **Block internet (firewall MAC filter)**.

- Both the firewall and its [MAC filter](router-switches.md#fw-mac) must be on. Editing the list leaves both switches alone.
- Deny mode blocks active entries. Allow mode lets only active entries through. Switching modes replaces the entire list, so check the selection before confirming.
- Choose a device or enter its MAC address. The limit is 32 entries. FengSui encrypts local labels and recent changes. The router receives only the addresses and their active flags.

On a router with just the Wi-Fi access list, **Block** disconnects a Wi-Fi device. For wired devices, use Security → MAC address filter on the router's page. Where the H168-383 reports a firewall list, FengSui can read and change it. That write is verified on a real one.

Whether the Wi-Fi list reaches a device on a Mesh node's Wi-Fi has not been checked on every model and node. In one test on an H168-383, the device dropped off when listed, and came back on the main router, not on its old node.

<a id="mac-filter"></a>

## Blocklists and allowlists

Every network adapter has a MAC address. With **MAC filtering**, the router decides whether to let a device connect to Wi-Fi based on this address [[Huawei: Setting a Wi-Fi blocklist or allowlist on a CPE](https://consumer.huawei.com/en/support/content/en-us00761358/)]. Note that smartphones can change their MAC addresses easily (many use randomized addresses for each Wi-Fi network by default), so MAC filtering is useful for home device management rather than security.

You can switch the Wi-Fi MAC filtering mode under Router settings → Devices:

- **Disabled**: all devices can connect.
- **Blocklist**: devices on the list cannot connect.
- **Allowlist**: only devices on the list can connect. Use the selector to choose permitted devices before enabling.

The router stores up to 64 entries. The card shows how many slots are currently used.

The list only works on wireless devices, so:

- "Choose from connected devices" lists Wi-Fi devices only, and marks those on a Mesh node's Wi-Fi "via a Mesh node";
- a typed MAC that belongs to a known wired device is not added; FengSui points you to the firewall MAC filter instead;
- a wired device already on the list is marked "Wired: this list has no effect on it".

<a id="time-rule"></a>

## Scheduled access hours

This uses the router's parental control feature [[Huawei: Setting parental controls on a CPE](https://consumer.huawei.com/en/support/content/en-us00761375/)]. You can set permitted online times per device: select the days of the week and choose time slots in 15-minute increments. Schedules can span across midnight (such as 22:00 to 07:00 the next day). If time slots overlap for the same device, FengSui warns you of the conflict. A window limits internet access, so the device still shows as online.

## Pause for an hour, grant temporary access or set a bedtime

Open the **Access schedules** card under **Router settings → Devices**. Pick a device and check who will run the schedule. The card lists the schedules FengSui runs and the internet time windows the router enforces itself. After you turn off the access-control writes, this group keeps one **Access schedules** button, so existing schedules stay in reach.

- **Router.** When the router can express a schedule, FengSui saves an Internet time rule. A daily bedtime from 22:00 to 07:00 becomes an allowed window from 07:00 to 22:00 every day. Edit or remove it under Internet time. It uses the router's clock.
- **FengSui.** A pause or grant lasts 1 to 1,440 minutes. Once the original setting is restored, the plan ends even if the clock moves back or FengSui restarts. FengSui also handles bedtimes on selected days and schedules on routers with no native time rules. It uses the host's local time. Overnight periods start on the selected days. Online hours block access outside the window, including on unselected days. Bedtime blocks access only during the selected periods.
- **Check the list.** Keep at least one permanent member on an allow list so temporary entries can be removed at expiry. The firewall MAC list controls internet access. The Wi-Fi list controls wireless access. A pause adds the device to a deny list or removes it from an allow list. A grant needs a restricted device. FengSui needs an active list and a reliable reading of existing time rules. It leaves switches alone and avoids using IP addresses that can be reassigned to another device.

**Keep FengSui running.** The current restriction or grant may last longer if FengSui is offline, paused or waiting for the router admin page. It checks what should apply when it resumes and skips missed periods. Up to eight local schedules can run, one per device. Restores do not count toward the limit of 12 starts per hour. If a schedule temporarily removes an entry, FengSui reserves its place. After reconnecting, FengSui waits for a new reading and for any previously reported router identifier to return.

Choose **End and restore** to undo the change. Check the router first if you changed routers, someone edited the list or FengSui could not verify a change. **Forget schedule** leaves the router as it is. You will need to restore access manually. A schedule that just finished stays under **Just ended**, which says whether the list was read back as restored.

## Never get locked out

Every modification executes within a single login session: "read devices → read current list → plan changes → write → read back to verify". Two devices are never blocked:

- **The machine running FengSui** (the router identifies the device making the request).
- **The device you are currently using**, when FengSui can match its address. If you connect through a proxy, select it yourself before switching to an allow list.

If a planned change would disconnect either of them, FengSui refuses the change and explains why.
