---
title: What FengSui is
seoTitle: What FengSui is: a self-hosted 5G CPE dashboard with MCP
description: A console for 4G / 5G routers (Huawei, ZTE, TP-Link and more) running on your own NAS. Take two minutes to learn what it can and cannot do.
section: Get started
order: 1
---

FengSui (repository name `cpe-dash`) is a web console that runs on your home NAS or computer to monitor and manage 4G / 5G cellular routers (indoor CPEs, mobile routers and the like): Huawei, ZTE, Pinsu, Tozed (ZLT), FiberHome, NRadio, D-Link and TP-Link, and OpenWrt routers with a Quectel or Fibocom module.

It brings scattered information from the router's own web page onto a single dashboard, adding features the router's own web page lacks: historical charts, alerts, Telegram notifications, threaded SMS views, and interfaces for AI agents.

![FengSui dashboard](../../screenshots/dashboard-sujian.webp)

## What it can do

- **Follow your signal**. See RSRP, SINR, modulation, transmit power, bands and bandwidth for 4G and 5G. The dashboard refreshes every 5 seconds.
- **Explore your data**. Compare usage by month, day or hour and check peak and average speeds. Revisit past years and save copies on demand. Choose what to record. The default keeps hourly history for 13 months and daily summaries for 5 years.
- **Lock bands and cells**: Fix the router to specific bands or a specific cell. Preview before locking; if you lose connection after locking, you can set it to unlock automatically a few minutes later.
- **Send and receive SMS**: Threaded view, one-click verification code copying, and contacts. Messages are stored encrypted on your hard drive.
- **Manage connected devices**. On supported routers, block internet access or pause it on a schedule. You can also block Wi-Fi when you confirm. The device list shows which restrictions apply.
- **Alerts and notifications**: Get notified when the connection drops, signal degrades, the router restarts, or SMS storage is full. Forward notifications to Telegram or your own webhook.
- **Connect AI agents**: Built-in MCP server allows Claude, Cursor, and other tools to read signals and history; whether they can change the router depends on the permissions you tick for their token.

## Who it is for

- People who use a 4G / 5G router at home or in the office and want to monitor signals and optimize bands.
- People who have a NAS (Synology, QNAP, or custom Linux) or an always-on computer and know how to use Docker.
- People who want to forward SMS messages received by the router to their phone or Telegram.

## Supported routers

FengSui’s protocol is verified on the Huawei H168-383 (firmware 4.4.0.1). Device reports confirm 26 features on the Huawei H165-383 (SP1) and 4 on the ZTE MC8512 (B04). [Supported devices](supported-devices.md) shows which features have hardware evidence. FengSui detects other Huawei HiLink routers and routers from ZTE, Pinsu, Tozed (ZLT), FiberHome, NRadio, D-Link and TP-Link, as well as OpenWrt with Quectel or Fibocom modules. See [Other models and brands](other-routers.md) for available writes and how to turn them off.

## What it will not do

- **Does not compete with you for the router**. Many routers allow only one administrator logged in at a time. Where the router tells that someone is on its web page (Huawei, for example), FengSui steps aside when you log in there and resumes after you log out; its own logins each last well under a second.
- **Does not lock you out of the router**. On many routers a few wrong passwords in a row lock the login (3 on the Huawei H168-383). FengSui stops immediately on its first login failure and waits for you to fix it in the console; it never retries automatically.
- **Local storage**. FengSui sends no usage data to the developers. Notifications go only to Telegram or webhooks you configure. By default, the [lock check](locking.md#lock-check) contacts external sites during a rollback watch if a router reading lacks WAN status or indicates an outage. Those sites can see the public source IP. Set `LOCK_WAN_CHECK=false` to opt out.
- **Does not bypass carrier restrictions**. It uses only features already available on the router's own web page and does not alter RF parameters or transmit power.

<a id="name"></a>

## About the name

FengSui is 烽燧 (fēng suì), China's beacon fires: sentinels on the frontier passed warnings from tower to tower with smoke by day and fire by night [[Wikipedia: Beacon](https://en.wikipedia.org/wiki/Beacon)]. FengSui watches your router's signal and warns you when something goes wrong, hence the name. It has nothing to do with feng shui (风水), although search engines often take one for the other.

## Try before deciding

If you do not want to install it yet, open the [live demo](https://cky008.github.io/fengsui-demo/): the full console runs in your browser with simulated data. Every button is clickable, and refreshing resets everything.

When you are ready, follow [Quick start](quick-start.md) to set it up.
