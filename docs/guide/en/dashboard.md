---
title: Dashboard
seoTitle: Dashboard: signal, carrier aggregation, nearby cells
description: What each section on the Dashboard shows: Signal, Carrier aggregation, Nearby cells, Data usage, Connected devices, and historical charts.
section: Use FengSui
order: 5
---

New to the dashboard? Follow the [guided tour](tour.md) to explore the device list and analytics.

When you log in, you see the Dashboard. Data refreshes every 5 seconds. When reading the router, FengSui stays logged in for only a few dozen to a few hundred milliseconds and logs out immediately, so you can log into the router's own web page at any time.

When the readings are not being updated, the cards turn grey, nothing on them stays green (such as Connected), and the top of the page says when the readings were taken. That happens when the page loses its live connection to FengSui, when FengSui is paused or yielding to someone else, when it cannot reach the router, or when no new reading has come for six readings' time. The signal card's "Updated" turns amber after three. After a minute without the live connection, or five attempts, the banner at the top turns from reconnecting to a red "Disconnected from FengSui".

If the live demo reaches its stream limit, the dashboard retries automatically. Live readings resume when a connection slot opens.

The console works in Chrome and Edge 111, Firefox 128, and Safari 16.4 (iOS and iPadOS 16.4) or later. Older browsers show it with wrong colours.

![Dashboard (Polar Night theme)](../../screenshots/dashboard-full-jiye.webp)

## Header

- **Operator & SIM**: operator name, SIM status, and access mode (4G, 5G NSA, 5G SA), and, where the router reports them, the SIM slot, the PIN, roaming and airplane mode; see [Operator and SIM card](#sim) below.
- **Device**: model, firmware, and masked IMEI, IMSI, phone number and the SIM card's ICCID. Click the eye icon to reveal the values when needed; they stay masked by default for safe screenshots.
- **Network addresses**: IPv4, IPv6, and DNS addresses assigned by the operator network, also masked by default.
- **Router admin page status**: "free" means everything is normal; "Admin page in use · paused" means someone signed in to the router's own web page and FengSui waits for them to sign out; "Wrong router password · stopped" means you need to correct the password under FengSui settings → Router.
- **Alert bell**: recent alerts.

Hover over any term with a <kbd>?</kbd> to see a short explanation, or click it for detailed notes. If you do not need them, turn them off under FengSui settings → Appearance.

<a id="sim"></a>

## Operator and SIM card

On Huawei HiLink routers, the SIM and roaming indicators use the router’s status response. On the H165-383 the SIM card also shows the PIN and PUK attempts left when the router reports them. These readings do not send a PIN or change any settings.

On the H165-383, **Preferred network mode** follows the options reported by the router (Auto, 4G only, or 5G only). Selecting 5G only requires standalone 5G coverage. Redial drops and reconnects the mobile link. Both operations can briefly interrupt internet access. You can compare the result with the router’s page once service returns.

Each row appears only where the router reports it; brands and models report different things.

<a id="sim-pin"></a>

### PIN and PUK

The PIN is the SIM card's own code. When it is on, the router must enter it at every start before it can connect. After three wrong PINs in a row the card asks for its PUK; after ten wrong PUKs it is blocked for good, and only your operator can replace it [[ETSI TS 102 221](https://www.etsi.org/deliver/etsi_ts/102200_102299/102221/)] [[3GPP TS 31.102](https://www.3gpp.org/DynaReport/31102.htm)].

- "Asked at start" means the card's PIN is on; "3 tries left" is how many wrong codes the card still accepts.
- While the SIM card waits for its PIN or PUK, FengSui raises a `SIM_LOCKED` alert. The PUK is usually printed on the holder the SIM card came in, or your operator has it.

<a id="esim"></a>

### SIM slot: physical card or built-in card

Some mobile routers have a built-in card (eSIM) next to the tray for a physical one; the operator writes its subscription remotely [[Ericsson: eSIM benefits](https://www.ericsson.com/en/blog/2019/11/esim-benefits)]. The "SIM slot" row shows which one the router uses.

<a id="roaming"></a>

### Roaming

Roaming means the router is connected through another operator's network, usually abroad [[3GPP TS 23.122](https://www.3gpp.org/DynaReport/23122.htm)]. Data while roaming may cost extra, so routers usually have a switch for using data abroad; FengSui shows whether it is on.

<a id="airplane-mode"></a>

### Airplane mode

Airplane mode turns the router's cellular radio off, so it cannot connect to the mobile network; the local network and Wi-Fi keep working, so FengSui still reaches the router [[3GPP TS 27.007](https://www.3gpp.org/DynaReport/27007.htm)]. If it shows "On" and nobody turned it on on purpose, turn it off: under [Router settings → Mobile](router-switches.md#cellular-settings) on routers where FengSui can switch airplane mode, on the router's own web page otherwise.

## Carrier aggregation

Lists every carrier the router is currently using together, such as `B1(20M) + B3(20M) + n78(100M)`. More carriers and wider bandwidth provide higher peak speeds. To learn what these notations mean, see [Bands, carriers, and cells](bands-and-cells.md#ca).

## Signal

Split into 5G and 4G sections, this card shows signal strength, quality, modulation, transmit power, and other metrics. To learn what each number means, what counts as good, and what to do when the signal is poor, see [Understand signal readings](signal.md).

The three most important numbers are **RSRP** (signal strength), **RSRQ** (signal quality), and **SINR** (signal purity). Ring colors indicate rating levels from good to poor. Cell identifiers (TAC, Cell ID, eNodeB) are masked by default.

## Nearby cells

Lists neighboring cells the router detects, sorted by signal strength. The cell labeled "Serving" is the active one. You can click "Lock to this cell" on any row; see [Lock bands and cells](locking.md#lock-cell). The table refreshes every minute, or you can click "Scan now" to scan immediately. Both only read the list the router already has and do not interrupt the connection.

Some routers ([ZTE zWRT and NRadio on NROS 2](other-routers.md)) can also scan by themselves, and get another button, "Router scan (goes offline)". Once you confirm, the mobile connection drops for about a minute, and the result can take up to two minutes. It is sent once; if no cells are found, the earlier list stays.

## Data usage

The figures cover the whole router, not single devices.

- **Real-time rates**: upload and download rate curves.
- **Daily and monthly usage**: two gauge rings. Click "Usage caps" to set a monthly data cap; the ring changes color and triggers an alert when exceeded. The billing day follows the router's setting.

## Status

Uptime, number of connected devices, response time of the last read from the router, and lock status. FengSui checks whether the locks on the router match what it applied; if they differ, it displays "differs from router".

Where the router reports them, it also shows:

- **Battery** (mobile routers): the charge, whether it is charging, the router's estimate until full or empty, and the battery temperature. On battery at 20 % or less, FengSui raises an alert (`BATTERY_LOW`; the threshold is in the [Configuration reference](configuration.md)).
- **Temperature**: the hottest sensor; where the router reports its modem, power amplifier, Wi-Fi and other sensors apart, a line below lists each.
- **Router load**: the router's own CPU and memory use.
- **Wi-Fi**: whether Wi-Fi and the guest network are on.
- **Firmware update**: shown when the router knows of a newer firmware; you update it on the router's own web page.
- When the router does not report its own uptime, "Uptime" shows "—".

## Historical charts

Compare throughput and signal over 1, 6, 12 or 24 hours, or choose `7d`, `30d`, `1y` or a custom range. Drag the brush at the bottom to zoom in. When the selected period has router temperature readings, **Temperature** plots the average and maximum for each interval. Saving history settings refreshes the chart in connected consoles, including custom ranges. By default, FengSui keeps 5-second samples for 3 hours, minute summaries for 7 days, hourly summaries for 13 months and daily summaries for 5 years. Adjust the periods under [FengSui settings → History](configuration.md).

Open **Data analysis** below **Carrier aggregation** to explore usage, signal, devices and activity. January defaults to last year. Other months default to this year. Select a year to open its annual cards or **Save a copy** to keep the details. Outlined dates on the calendar have a curve but no usage. **Open the history chart** shows that part of the curve. In December and January, a **Year in review** link appears in the header on wide screens and on the right of the analysis card on smaller screens.

## Connected devices

See device names, connection types, IP addresses, link speeds and DHCP leases. A link speed is the speed of the link, not data usage. If the router offers firewall MAC filtering, **Block internet** applies to wired and wireless devices. For a wireless device, you can also block Wi-Fi in the confirmation. Each restriction has its own label. On routers with only a Wi-Fi list, blocking affects Wi-Fi access only. See [Manage devices and access](devices.md).

## Appearance

Switch between Chinese and English and choose a theme in the top right corner. FengSui includes 14 themes (7 light and 7 dark). When following the system appearance, you can pick separate themes for day and night, or create a custom theme using three colors; the editor warns when the text or the primary colour would be hard to read, or when the light or dark mode does not match the background, and offers the matching mode. Preferences are saved only in your browser.

From 24 December to 1 January the console puts on its Christmas themes: **Holly** if yours is dark, **Snow Letter** if it is light. Your own theme and accent are kept. Choose the button to switch back in **FengSui settings → Appearance** and they stay for the rest of the season. If your own theme is already a Christmas theme, it stays, unless that year brings a new design. While a Christmas theme is on, you can turn off the falling snow there too. Easter eggs are hidden in the console: find one to keep both themes all year, and find them all to add **Fireside** and **Gingerbread**.

## Add to your home screen

On a phone, the console can sit on the home screen like an app. On iPhone and iPad, open it in Safari, tap Share, then **Add to Home Screen**; this works over plain HTTP too. Chrome and Edge offer **Install** only over HTTPS, so open the console through an [HTTPS reverse proxy](security.md#access-behind-a-reverse-proxy) first.

Use an address that stays the same: a reverse proxy's domain name, or a DHCP reservation on the router for the machine FengSui runs on. An installed console and its saved preferences belong to the address it was installed from, and cannot move to a new one.
