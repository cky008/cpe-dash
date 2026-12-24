---
title: Lock bands and cells
seoTitle: Lock LTE / 5G NR bands and cells (PCI) on your router
description: Fix the router to specific bands or a specific cell, and learn how to automatically restore Internet access if a lock fails.
section: Use FengSui
order: 6
---

The router normally decides which band to use and which cell to connect to on its own, but its choice is not always the fastest. Band and cell locking lets you make that decision for it.

> [!WARNING]
> Locking changes how the router connects to the operator network. Only lock to networks and bands that you are legally authorized to use, and follow local regulations and your operator's terms of service.

## Why lock

Operators transmit signals across different **bands** (such as B1 and B3 on 4G, or n78 on 5G). Lower frequencies travel farther, while higher frequencies provide faster speeds. Each **cell** is a coverage area facing a specific direction from a base station [[3GPP TS 36.101](https://www.3gpp.org/DynaReport/36101.htm)] [[3GPP TS 38.101-1](https://www.3gpp.org/DynaReport/38101-1.htm)]. For detailed explanations of these terms, see [Bands, carriers, and cells](bands-and-cells.md).

By default, the router picks the band and cell with the strongest signal, but the strongest signal does not always mean the fastest speed:

- The strongest cell might be congested with many users.
- Lower frequencies have stronger signals but slower speeds, while higher frequencies are faster but have weaker signals.
- The router might switch back and forth between two cells, causing an unstable connection.

**Band locking** restricts the router to only the bands you select, such as 5G n78 and 4G B3, avoiding congested or slow bands. **Cell locking** goes a step further by fixing the router to a specific cell, which is useful when you already know which base station is fastest and most reliable [[Huawei: Slow Internet access with a SIM card (band selection)](https://consumer.huawei.com/en/support/content/en-us00768304/)].

The trade-off is that the router can no longer switch to other bands or cells on its own. If that band or cell degrades, undergoes maintenance, or shuts down, you might lose Internet access. Observe performance on the console for a few days to confirm that the target cell is actually better before locking.

<a id="lock-band"></a>

## Lock a band

1. Open **Router settings** in the top right corner and choose **Mobile**.
2. Under 4G (LTE) and 5G (NR), select the bands you want to keep. You can only choose bands supported by this router.
3. Click "Lock". The confirmation dialog lists the changes and explains whether automatic rollback will trigger if the connection drops. 4G and 5G are written together, a network you did not change included.

Band locks apply to both 5G SA and NSA. To remove the lock, click "Unlock" to return to "All bands". This is not the same as the settings from before the lock.

ZTE zWRT routers keep the 5G bands of SA and NSA in two lists. Where both said the same before, FengSui locks SA first and, once that took, NSA to the same bands; going back restores both. An NSA list you had set differently is left alone. Where the router refuses the NSA step or does not show it, the lock still counts by its SA bands, the write record says so, and NSA is not restricted by this lock. This step follows public records and has not been verified on a real router.

On the H168-383, the confirmation also says which settings are written and which earlier ones cannot be restored. For example, the router does not let FengSui read its cell locks and 5G band locks: if you set any on the router's own page, FengSui cannot know or restore them.

<a id="lock-cell"></a>

## Lock a cell

Cell locking fixes the router to a specific base station sector. A cell is identified by its band, [frequency](bands-and-cells.md#arfcn), and [PCI](bands-and-cells.md#pci).

1. In the **Nearby cells** table on the Dashboard, find a cell with good signal and click "Lock to this cell", or fill in the details manually under **Router settings → Mobile**.
2. FengSui only allows locking to cells that have **already been observed**: the current serving cell, carrier aggregation cells, or cells seen in the latest scan of "Nearby cells". This prevents connection drops caused by mistyped numbers.
3. You can also select "Frequency only (no PCI)" to lock only the frequency.
4. Some routers lock several **candidate cells** at once and pick one of them to connect to: OpenWrt routers with a Quectel module (4G only), and FiberHome's LG6151M and Pro series (such as the LG6851F), 4G or 5G. On the Pro series this follows public records and has not been verified on a real router. On those, the cell lock dialog has "Add a candidate cell": same network, a PCI for each, at most 10 with the first. Every other router locks one cell at a time, and the API refuses further cells there too.
5. On a model nobody checked for real, the dialog says this write was never checked on a real router of this model. A click beside it does not close it, and what you typed stays; use Cancel or Esc to close it.

![Confirmation dialog for locking a cell](../../screenshots/cell-lock.webp)

<a id="rollback"></a>

## What to do if you lose Internet access after locking

You have three recovery options, from fastest to slowest:

1. **Automatic rollback** is off by default for ordinary locks. Choose 3 to 1,440 minutes in **FengSui settings → General → Self-healing** or set `LOCK_ROLLBACK_AFTER_MIN` in `.env`. For example, with 10 minutes selected, FengSui tries to clear all locks if the WAN is still down after 10 minutes. It does not restore the settings from before the lock. The dashboard shows the deadline and **Unlock now**. A successful rollback raises a `LOCK_ROLLED_BACK` alert.
2. **Click "Unlock" in the console**: FengSui accesses the router over your local network and does not depend on the Internet, so you can still unlock even when the Internet connection is down.
3. **Log into the router's own web page** (usually `http://192.168.8.1`) to restore all bands, or restart the router.

<a id="lock-check"></a>

## When the router leaves out WAN status

**Check internet after locking** is on by default. It does not turn on ordinary rollback or redial. Experimental band and cell locks have their own watch of at least 3 minutes. A longer configured window takes precedence. FengSui tries to restore the previous bands for an experimental band lock. Without a saved setting it tries to unlock.

For an experimental cell lock on its own, FengSui asks the router to release the watched cells and keep the band selection and network mode. Some routers can only clear a 5G cell by resetting the bands too. When that could erase a separate selection, FengSui stops and alerts you. Check the router locally. Combining band and cell changes during the same watch can require a full unlock.

Some modems lock only one radio at a time. If you lock 4G and then 5G, FengSui watches only 5G once the router confirms the 4G release. It watches both when both remain locked. If a reading was missing after the write, FengSui checks it again before recovery. It keeps a different selection you made in the meantime.

Some ZTE zWRT recovery commands reset all bands. If that could erase a 5G NSA restriction set separately (not one FengSui wrote with the lock), FengSui stops the automatic recovery and alerts you to check the bands on the router.

On OpenWrt, a rollback tries to restore the previous settings for a combined change. If you later release a restriction separately and the router confirms the full change, it stays released. For example, lock both 4G and 5G bands, then release 4G. A subsequent 5G rollback leaves 4G unrestricted. Check the router admin page if a reading is incomplete or a release fails.

On OpenWrt, a serving cell without a QModem data status counts as missing WAN information. Only during a lock watch, a fresh router reading with missing or negative WAN status triggers a check from the machine running FengSui. If there are no fresh readings at all, FengSui will not write on that basis. **WAN self-healing**, at the bottom of **Router settings → Mobile**, shows the check.

- At most once every 30 seconds, FengSui sends HTTPS `HEAD` requests to Cloudflare (`1.1.1.1`), Apple (`captive.apple.com`) and Google (`www.google.com`). Each round lasts at most 5 seconds. Any reply ends the round and defers rollback. Two minutes online ends the watch and keeps the lock.
- Rollback requires both the deadline and three consecutive rounds with no reply from any target. A restart preserves the deadline but collects fresh evidence. The actual change may be later than the countdown. If the router reports recovery inside the session, the failure count starts over. Mobile data being off, a different lock or an expired check before the first write stops that rollback. FengSui leaves a replacement lock in place when the router reports the change. A different serving band alone does not establish a change. Turning off experimental band writes blocks automatic restoration of the previous band selection even if cell locking stays on.
- No device names, identifiers, router credentials or request body are sent. Redirects are never followed. Each service can see the public source IP. The check uses the host’s network path. A second uplink or VPN can mask an outage, and a firewall blocking all targets can look like one. To opt out, use **FengSui settings → General → Self-healing** or set `LOCK_WAN_CHECK=false`. A console choice takes precedence.
- With this check off, be ready to unlock manually if the router has no WAN status. Automatic redial and restoration of SIM slot, network mode, operator and APN settings still require a WAN reading from the router.

FengSui ties pending changes to the router address, brand, model and, when available, a local digest of the modem identifier. A replacement router ends the watch. If an identifier goes missing, FengSui waits for a new reading. Two routers at the same address with the same model cannot be distinguished if neither supplies a unique identifier.

Switching off mobile data or enabling airplane mode in FengSui ends pending repairs. Even after a restart FengSui holds off automatic redials until you reverse the setting or the router reports a sustained connection for two minutes.

<a id="self-heal"></a>

## Automatic WAN reconnection

For disconnections unrelated to locking (such as operator network issues), FengSui can reconnect automatically. Enter the minutes down under FengSui settings → General → Self-healing (or set `WAN_AUTO_RECONNECT_AFTER_MIN` in `.env`), such as `3`. FengSui reconnects once after the WAN has been disconnected for 3 minutes, then retries at intervals of 10, 30, and 60 minutes, up to 4 times within 24 hours. FengSui **never** restarts the router automatically.

If the router reports a connection when nothing gets through, you can separately set `WAN_PROBE_URL` to an address such as `https://connectivitycheck.gstatic.com/generate_204`. FengSui sends one `HEAD` request per minute. After 3 consecutive failures self-healing treats the WAN as down. This continuous check is off by default and independent of the lock check.

Ordinary lock rollback and automatic redial are off by default. The **WAN self-healing** card under **Router settings → Mobile** shows the following details.

- Whether each option is enabled.
- When the lock observation period expires and when WAN recovered.
- **Watch after a change**: after you change the network mode, operator, SIM slot or access point, when the watch ends and how it went.
- How many reconnect attempts were used in the last 24 hours and the earliest time for the next attempt.

Self-healing uses fresh router readings. It checks the WAN and mobile data switch again where available, and waits if the router reports an active administrator session.

## Lock status mismatch

FengSui remembers the locks it applied and checks the actual state on the router on every read. If someone changes locks in the router's own web page, the Status card on the Dashboard displays "differs from router" and raises a lock drift alert. Reapply the lock or unlock to align them again. When too little was read to tell, FengSui says neither that they match nor that they differ.
