---
title: Frequently asked questions
description: Short answers about cost, privacy, compatibility, and usage.
section: Help
order: 22
---

## Is FengSui free?

Yes. FengSui is released under the [PolyForm Noncommercial 1.0.0](../../../LICENSE) license: free to use and modify for personal, educational, research, and other non-commercial purposes. Commercial use requires a separate license from the author.

## Does my data get uploaded anywhere?

FengSui stores device history and annual reports locally in encrypted files. It sends no usage data to the developers. Only Telegram bots and webhooks you configure receive notifications.

The [lock check](locking.md#lock-check) is on by default. It contacts external sites only during a rollback watch when a fresh router reading lacks WAN status or indicates an outage. The sites can see the public source IP. The requests contain no device names, identifiers or credentials. To opt out, turn it off in **FengSui settings → General → Self-healing** or set `LOCK_WAN_CHECK=false`. The console setting takes precedence.

## Does it interfere with my own router logins?

No. The router allows only one administrator session at a time. FengSui logs in for only tens to hundreds of milliseconds each poll, reads metrics, and logs out immediately. When it detects that you logged in on the router's own web page, it steps aside and waits until you log out.

## Can it lock me out of the router by guessing passwords?

No. FengSui stops immediately on its first failed login (the breaker trips) until you correct the password in the console. It never retries automatically, and it never tries different login schemes with the same password.

## Can I use it if my router is not an H168-383?

Yes. Device reports confirm 14 features on the Huawei H165-383 (SP1) and 4 on the ZTE MC8512 (B04). See [Supported devices](supported-devices.md) for the individual results. Other Huawei models connect, and so do routers from ZTE, Pinsu, Tozed, FiberHome, NRadio, D-Link and TP-Link, and OpenWrt routers with a Quectel or Fibocom module; FengSui tells the brand itself. What FengSui implements for those routers works straight away, and its writes are on by default: each request is sent once and read back, and you can turn each one off. See [Other models and brands](other-routers.md). You can also submit a device report to help verify more models.

## Do I need a NAS?

No. Any computer that stays on and can run Docker or Node.js 22.12 or later works, including `arm64` devices like Raspberry Pi boards. It only needs to be on the same local network as the router.

## How many system resources does it use?

Memory use depends on retention and how many devices and cells are recorded. With 16 simulated devices, the history alone used about 8 MiB of heap on Compact, 48 MiB on Standard and 120 MiB on Detailed. Only recent five-second and minute readings are held in memory and older ones are read from disk when you look at them, so raising those two periods to their limits (a week and a year) still takes about 120 MiB. The rest of the process also needs memory, and reading the history at start, backing up and changing encryption keys need working space too. See [history settings](configuration.md) and the [benchmark](https://github.com/cky008/cpe-dash/blob/main/docs/dev/sources.md).

## Can I run two FengSui instances at the same time?

Not recommended. The router only allows a single administrator session, so two instances will interfere with each other. A `data/` directory can only be used by one process anyway.

## Can I use it on a company or school network?

Yes, as long as you manage the router and have its administrator password. Do not use it on equipment you do not have permission to manage.

## Does band locking violate rules?

FengSui only calls features already present on the router's own web page. It does not alter radio parameters or transmit power. However, locking changes how your router connects to carrier networks, so follow local regulations and your carrier's terms of service.

## Is this affiliated with Huawei?

No. FengSui is an independent project and is neither affiliated with nor endorsed by Huawei, Synology, or any carrier. All trademarks belong to their respective owners.

## Is FengSui related to feng shui?

No. FengSui is 烽燧 (fēng suì), the beacon fires that carried warnings along China's old frontier. See [About the name](overview.md#name).

## How do I contribute or give feedback?

- Issues and feature requests: [GitHub Issues](https://github.com/cky008/cpe-dash/issues)
- Contributing: [CONTRIBUTING.md](../../../CONTRIBUTING.md)
- Security vulnerabilities: report privately according to [SECURITY.md](../../../SECURITY.md)

## How can I support FengSui?

Starring the repository, reporting problems and sending a compatibility report for another model all help. To sponsor the project, use [GitHub Sponsors](https://github.com/sponsors/cky008) or [Buy Me a Coffee](https://buymeacoffee.com/iocky). The author's site is [iocky.com](https://iocky.com/).
