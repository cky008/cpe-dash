---
title: Supported devices
seoTitle: Supported routers: Huawei, ZTE, TP-Link, D-Link and more
description: Verified features by router and firmware, reports for the Huawei H168-383, H165-383 and ZTE MC8512, and support for other models.
section: Get started
order: 2
---

## Verified devices

- **[Huawei H168-383](https://github.com/cky008/cpe-dash/issues/3)** · Protocol verified on firmware 4.4.0.1. The maintainer’s reports also confirm four cellular settings, and [the firewall list, device names, IP reservations, IP and domain filters, port forwarding and SIP ALG](https://github.com/cky008/cpe-dash/issues/999). Every write FengSui offers on it has been verified on a real one.
- **[Huawei H165-383](https://github.com/cky008/cpe-dash/issues/71)** · 26 features verified on 4.4.0.1(H1600SP1C983), including SMS, 4G and 5G band locks, cell locks, redial, mobile data, network mode, device names, the firewall list, Wi-Fi lists and time rules, IP reservations, IP and domain filters, port forwarding and both Wi-Fi 7 switches. Of the security switches, UPnP and the DMZ are confirmed, and the antenna was switched between automatic and internal only. On the tester’s network, SMS needed the router’s 5G mode set to SA. For 5G band locks and cell locks, this router takes the bands as a decimal list and refuses the hexadecimal form with error `-1`, so FengSui sends it the decimal form only. The firewall’s WAN ping could be switched, but the router refused to turn the firewall itself off (error `100002`), so the firewall is still an experimental write. SIP ALG and an external antenna still need a test.
- **[ZTE MC8512](https://github.com/cky008/cpe-dash/issues/45)** · 4 features verified on BD_FLYMODEMCNMC8512V1.0.0B04. Signal and traffic, SIM status, network mode and the data limit worked. B07 still needs a report.

A ✓ indicates a device check. The Data settings column groups several features under △. Reports confirmed data roaming and clearing traffic counters on the H165-383, and the data limit on the MC8512. A check on one firmware does not confirm other builds. Writes without a device report are experimental and marked ? or △. They are on by default on every model, and you can turn each one off under FengSui settings → Device. A △ has a condition: the write opens only if FengSui saw the matching interface when it identified the router. On the H165-383 and MC8512, you can turn verified writes off there too.

You do not need to know which interface your router uses: leave the brand on "Detect automatically" under FengSui settings → Router, and FengSui tells the brand before it signs in. If your model is not listed, try it anyway: models of one brand mostly share an interface, and FengSui works as it does for the brand. How FengSui works on these routers is under [Other models and brands](other-routers.md). FengSui settings → Device in the console shows your router's row of this table.

To see what FengSui looks like on a router nobody verified, open the [live demo's other-model mode](https://cky008.github.io/fengsui-demo/?router=other).

<!-- devices:begin -->
What the marks mean:

- **✓ Verified**: someone confirmed it on a real router, and it is recorded in the code (`VERIFIED_FEATURES`). Everything is verified on the H168-383 but the Battery, SIM card, Airplane mode, Data settings, USSD and LAN & security columns (added later: ✓ only where it was checked on a real one and recorded; the rest is marked like on any other model); it also works as usual on another firmware build and warns once with `FIRMWARE_UNVERIFIED`.
- **? Waiting for a report**: FengSui implements it from the interface notes and it is on by default; nobody has confirmed it on a real router yet. Each request is sent once and read back, and you can turn each one off under FengSui settings → Device.
- **△ Partly, or with a condition**: the conditions are under each brand's table.
- **— Not available**: the router or its interface does not have the feature (a CPE has no battery), or someone tested it and it did not work.
- An empty cell: FengSui does not do this there yet.
- Where a cell has more than one mark, they follow the column's parts in order: Nearby cells is reading / router-side scan; SMS is reading / sending and managing; Reboot & redial is reboot / redial; Router switches is the security switches / Wi-Fi 7 / the antenna; Access control is Wi-Fi lists and time rules / internet blocking; SIM card is its status / switching slots / the PIN; Airplane mode is its state / the switch; Network mode & operator is the network mode / choosing the operator; Data settings is data roaming / the access point (APN) / the data limit / clearing the traffic counters; LAN & security is Device nicknames / DHCP reservations / IP filtering / Domain filtering / Port forwarding / UPnP mappings / SIP ALG / Router log.
- "Router switches" are the security switches, Wi-Fi 7 and the antenna, where the router has them (Wi-Fi 7, for one, takes a Wi-Fi 7 router).
- Where the Interface column names two, detection connects through the first; you can choose the other under FengSui settings → Router.

Brands: [Huawei](#brand-huawei) · [Brovi](#brand-brovi) · [TD Tech](#brand-td-tech) · [SoyeaLink](#brand-soyealink) · [ZTE](#brand-zte) · [Pinsu](#brand-pinsu) · [Tozed / ZLT (also China Unicom VN007)](#brand-tozed) · [FiberHome](#brand-fiberhome) · [NRadio](#brand-nradio) · [OpenWrt with a Quectel or Fibocom module](#brand-openwrt) · [UNISOC and Qualcomm reference designs](#brand-reference) · [D-Link](#brand-dlink) · [TP-Link](#brand-tplink)

<a id="brand-huawei"></a>

## Huawei

Usually at `192.168.8.1`; sign in with the user name `admin` and the admin password. Leave the brand on "Detect automatically" under FengSui settings → Router, or choose "Huawei (HiLink, also Brovi, TD Tech, SoyeaLink)".

| Model | Form | Signal & traffic | Nearby cells | Connected devices | SMS | Band lock | Cell lock | Reboot & redial | Mobile data | Router switches | Access control | Battery | SIM card | Airplane mode | Network mode & operator | Data settings | USSD | LAN & security | Your results |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| H168-383 | Indoor CPE | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — | △ |  | ✓ | △ | — | ✓/✓/✓/✓/✓/△/✓/△ |  |
| H165-383 | Indoor CPE | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | △/✓/✓ | ✓ | — | △ |  | ✓ | △ | — | ✓/✓/✓/✓/✓/△/△/✓ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H165-383) |
| H158-381 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H158-381) |
| H155-381 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H155-381) |
| H155-382 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H155-382) |
| H155-383 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H155-383) |
| H153-381 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H153-381) |
| H138-380 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H138-380) |
| H122-373 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H122-373) |
| H112-373 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H112-373) |
| H112-372 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H112-372) |
| H112-370 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H112-370) |
| H352-381 | Outdoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H352-381) |
| H312-371 | Outdoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H312-371) |
| N5368X | Outdoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+N5368X) |
| B818-263 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B818-263) |
| B818-260 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B818-260) |
| B715s-23c | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B715s-23c) |
| B628-265 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B628-265) |
| B628-350 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B628-350) |
| B618s-22d | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B618s-22d) |
| B618s-65d | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B618s-65d) |
| B612-233 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B612-233) |
| B612s-25d | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B612s-25d) |
| B535-836 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B535-836) |
| B535-232 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B535-232) |
| B528s-23a | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B528s-23a) |
| B525s-23a | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B525s-23a) |
| B525s-65a | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B525s-65a) |
| B316-855 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B316-855) |
| B315s-22 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B315s-22) |
| B315s-936 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B315s-936) |
| B311-221 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B311-221) |
| B311-521 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B311-521) |
| B311As-853 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B311As-853) |
| B311B-853 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B311B-853) |
| B310s-22 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B310s-22) |
| B310s-927 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B310s-927) |
| B310As-852 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B310As-852) |
| E5180s-22 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E5180s-22) |
| E5186s-22a | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E5186s-22a) |
| E6888-982 | Mobile router | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | ? | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E6888-982) |
| E6878-370 | Mobile router | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | ? | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E6878-370) |
| E6878-870 | Mobile router | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | ? | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E6878-870) |
| E5885Ls-93a | Mobile router | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | ? | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E5885Ls-93a) |
| E5785-320 | Mobile router | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | ? | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E5785-320) |
| E5785Lh-22c | Mobile router | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | ? | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E5785Lh-22c) |
| E5577Cs-321 | Mobile router | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | ? | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E5577Cs-321) |
| E5576-320 | Mobile router | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | ? | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E5576-320) |
| E5576-855 | Mobile router | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | ? | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E5576-855) |
| E5573s-320 | Mobile router | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | ? | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E5573s-320) |
| E8231 | USB modem | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E8231) |
| E8372h-153 | USB modem | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E8372h-153) |
| E8372h-320 | USB modem | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E8372h-320) |
| E8372h-608 | USB modem | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E8372h-608) |
| E3372 | USB modem | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E3372) |
| E3372h-153 | USB modem | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E3372h-153) |
| E3131 | USB modem | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E3131) |
| E3531 | USB modem | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E3531) |
| E5530As-2 | USB modem | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E5530As-2) |

Notes for this table:

- — Battery: only a mobile router has a battery (H168-383, H165-383, H158-381, H155-381, H155-382, H155-383, H153-381, H138-380, H122-373, H112-373, H112-372, H112-370, H352-381, H312-371, N5368X, B818-263, B818-260, B715s-23c, B628-265, B628-350, B618s-22d, B618s-65d, B612-233, B612s-25d, B535-836, B535-232, B528s-23a, B525s-23a, B525s-65a, B316-855, B315s-22, B315s-936, B311-221, B311-521, B311As-853, B311B-853, B310s-22, B310s-927, B310As-852, E5180s-22, E5186s-22a, E8231, E8372h-153, E8372h-320, E8372h-608, E3372, E3372h-153, E3131, E3531 and E5530As-2).
- △ SIM card: its status only; FengSui does not do switching slots and the PIN here yet (every model in this table).
- △ Data settings: data roaming and clearing the traffic counters only; FengSui does not do the access point (APN) and the data limit here yet (every model in this table).
- △ LAN & security: shows ports requested by LAN devices beside the UPnP switch when the router offers the list and UPnP is enabled (every model in this table).
- △ LAN & security: reads the router log on demand only if the router offers the menu. FengSui does not store log text (every model but the H165-383).
- △ Router switches: uses the H168-383's requests, offered only where the UPnP, DMZ and firewall endpoints all answer at identification; each is written back with every setting the router reported, changing only the one you pick (every model but the H168-383).
- △ LAN & security: SIP ALG requires both the switch and port. It is read-only on a bridge, an Ethernet uplink or an unconfirmed IP mode (every model but the H168-383).
- Tested on build 4.4.0.1(H1600SP1C983): nearby cells were read on 4G and 5G SA, and 4G band locking worked. With FengSui 1.13.0, a 5G band lock, a 5G cell lock and a 4G cell lock each took effect, read back as asked and came off again. This router wants the bands written as a decimal list and refused the H168-383’s hexadecimal form with error `-1`, so FengSui sends it these three locks in the decimal form only. On the 4G cell lock it answered `-1` and applied the lock all the same; FengSui goes by what it reads back. Both Wi-Fi 7 switches (multi-link and dual-band steering) were changed and put back. Of the security switches, UPnP, the DMZ and the firewall’s WAN ping were switched; the router refused to turn the firewall itself off (error `100002`) and kept it on, so the firewall is still offered as an experimental write. One IP reservation was added and removed. For IP filters, domain filters and port forwarding, one disabled rule each was added and then deleted. One time rule was created and deleted; nobody checked whether the internet stops at the set time. The antenna was switched between automatic and internal only; external was not tried. SIP ALG was not tried: the tester’s connection is IPv6 only. On the tester’s network, SMS went out and came in only with the router’s 5G mode set to SA; on NSA or 4G only, the router’s own page could not send or receive either. FengSui can switch the 5G mode (SA only, NSA only, SA + NSA) beside the network mode; NSA only to SA + NSA and back was checked on a real router. This build has USSD switched off (H165-383).
- △ Nearby cells: FengSui reads the H168-383's nearby-cells endpoint; a router without it leaves this empty (every model but the H168-383 and H165-383).
- △ Band lock: 4G bands come from the list the router advertises; 5G band locking uses the H168-383's request (`net/lock-freq`) and is offered only where that endpoint reports a 5G part at identification (every model but the H168-383 and H165-383).
- △ Band lock: the 4G bands go through `net/lock-freq` too (as these models' own page does; their `net/net-mode` takes no bands), with the bands written as a decimal list; checked only against simulated routers (H158-381, H155-381, H155-382, H155-383 and H153-381).
- △ Cell lock: uses the H168-383's request (`net/lock-freq`), offered only where that endpoint answers at identification, for the 4G and 5G parts it reports; a channel alone can be locked too (every model but the H168-383 and H165-383).
- △ Router switches: uses the H168-383's request (`wlan/wlandbho`), offered only where that endpoint answers at identification (every model but the H168-383 and H165-383).
- △ Router switches: uses the H168-383's codes (auto, internal, external), offered only where `device/antenna_set_type` answers at identification; the mixed mode some pages offer is shown but not sent. The B311-221, B312, B525s-65a and B618s-22d number internal and external the other way round, and FengSui shows and sends their own numbers (from public records, not verified on a real router) (every model but the H168-383 and H165-383).
- △ Access control: uses the H168-383's requests, offered only where the Wi-Fi MAC filter and the device list answer at identification; a change that could cut a device off is not sent unless the device list names the machine running FengSui (every model but the H168-383 and H165-383).
- △ Access control: requires the device list and advertised support for firewall MAC filtering at identification. Both the firewall and its MAC filter must be on for the list to take effect (every model but the H168-383 and H165-383).
- △ LAN & security: the device list must supply unique IDs, MAC addresses and a nickname field. FengSui reads the name back after saving (every model but the H168-383 and H165-383).
- △ LAN & security: reserving an address requires DHCP settings, a reservation table and the connected device list (every model but the H168-383 and H165-383).
- △ LAN & security: IP filtering requires the security menu, IP table and hosts. Allow lists, IPv6 and ranges follow the advertised options (every model but the H168-383 and H165-383).
- △ LAN & security: domain filtering requires the security menu, domain lists and hosts. The router decides whether you can select devices or use an allow list (every model but the H168-383 and H165-383).
- △ LAN & security: port forwarding requires virtual server and LAN settings. Additions and edits require reserved port information. FengSui does not override UPnP conflicts (every model but the H168-383 and H165-383).
- △ Cell lock: its `net/lock-freq` is written differently and holds one 4G cell or channel only; with a lock already on, FengSui takes it off first and writes it back if the new one does not take (from public records, not verified on a real router) (N5368X).
- A USB modem connects only in HiLink mode, with its web interface (E8231, E8372h-153, E8372h-320, E8372h-608, E3372, E3372h-153, E3131, E3531 and E5530As-2).

<a id="brand-brovi"></a>

## Brovi

Usually at `192.168.8.1`; sign in with the user name `admin` and the admin password. Leave the brand on "Detect automatically" under FengSui settings → Router, or choose "Huawei (HiLink, also Brovi, TD Tech, SoyeaLink)".

| Model | Form | Signal & traffic | Nearby cells | Connected devices | SMS | Band lock | Cell lock | Reboot & redial | Mobile data | Router switches | Access control | Battery | SIM card | Airplane mode | Network mode & operator | Data settings | USSD | LAN & security | Your results |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| H155-380 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H155-380) |
| H151-370 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H151-370) |

Notes for this table:

- △ Nearby cells: FengSui reads the H168-383's nearby-cells endpoint; a router without it leaves this empty (every model in this table).
- △ Band lock: 4G bands come from the list the router advertises; 5G band locking uses the H168-383's request (`net/lock-freq`) and is offered only where that endpoint reports a 5G part at identification (every model in this table).
- △ Band lock: the 4G bands go through `net/lock-freq` too (as these models' own page does; their `net/net-mode` takes no bands), with the bands written as a decimal list; checked only against simulated routers (H155-380).
- △ Cell lock: uses the H168-383's request (`net/lock-freq`), offered only where that endpoint answers at identification, for the 4G and 5G parts it reports; a channel alone can be locked too (every model in this table).
- △ Router switches: uses the H168-383's requests, offered only where the UPnP, DMZ and firewall endpoints all answer at identification; each is written back with every setting the router reported, changing only the one you pick (every model in this table).
- △ Router switches: uses the H168-383's request (`wlan/wlandbho`), offered only where that endpoint answers at identification (every model in this table).
- △ Router switches: uses the H168-383's codes (auto, internal, external), offered only where `device/antenna_set_type` answers at identification; the mixed mode some pages offer is shown but not sent. The B311-221, B312, B525s-65a and B618s-22d number internal and external the other way round, and FengSui shows and sends their own numbers (from public records, not verified on a real router) (every model in this table).
- △ Access control: uses the H168-383's requests, offered only where the Wi-Fi MAC filter and the device list answer at identification; a change that could cut a device off is not sent unless the device list names the machine running FengSui (every model in this table).
- △ Access control: requires the device list and advertised support for firewall MAC filtering at identification. Both the firewall and its MAC filter must be on for the list to take effect (every model in this table).
- — Battery: only a mobile router has a battery (every model in this table).
- △ SIM card: its status only; FengSui does not do switching slots and the PIN here yet (every model in this table).
- △ Data settings: data roaming and clearing the traffic counters only; FengSui does not do the access point (APN) and the data limit here yet (every model in this table).
- △ LAN & security: the device list must supply unique IDs, MAC addresses and a nickname field. FengSui reads the name back after saving (every model in this table).
- △ LAN & security: reserving an address requires DHCP settings, a reservation table and the connected device list (every model in this table).
- △ LAN & security: IP filtering requires the security menu, IP table and hosts. Allow lists, IPv6 and ranges follow the advertised options (every model in this table).
- △ LAN & security: domain filtering requires the security menu, domain lists and hosts. The router decides whether you can select devices or use an allow list (every model in this table).
- △ LAN & security: port forwarding requires virtual server and LAN settings. Additions and edits require reserved port information. FengSui does not override UPnP conflicts (every model in this table).
- △ LAN & security: shows ports requested by LAN devices beside the UPnP switch when the router offers the list and UPnP is enabled (every model in this table).
- △ LAN & security: SIP ALG requires both the switch and port. It is read-only on a bridge, an Ethernet uplink or an unconfirmed IP mode (every model in this table).
- △ LAN & security: reads the router log on demand only if the router offers the menu. FengSui does not store log text (every model in this table).

<a id="brand-td-tech"></a>

## TD Tech

Usually at `192.168.8.1`; sign in with the user name `admin` and the admin password. Leave the brand on "Detect automatically" under FengSui settings → Router, or choose "Huawei (HiLink, also Brovi, TD Tech, SoyeaLink)".

| Model | Form | Signal & traffic | Nearby cells | Connected devices | SMS | Band lock | Cell lock | Reboot & redial | Mobile data | Router switches | Access control | Battery | SIM card | Airplane mode | Network mode & operator | Data settings | USSD | LAN & security | Your results |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| MT5710-CN | Industrial gateway | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MT5710-CN) |
| MH5000-31 | Industrial gateway | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MH5000-31) |
| MH5000-82M | Industrial gateway | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MH5000-82M) |
| MT5700M-CN | Module | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MT5700M-CN) |

Notes for this table:

- △ Nearby cells: FengSui reads the H168-383's nearby-cells endpoint; a router without it leaves this empty (every model in this table).
- △ Band lock: 4G bands come from the list the router advertises; 5G band locking uses the H168-383's request (`net/lock-freq`) and is offered only where that endpoint reports a 5G part at identification (every model in this table).
- △ Cell lock: uses the H168-383's request (`net/lock-freq`), offered only where that endpoint answers at identification, for the 4G and 5G parts it reports; a channel alone can be locked too (every model in this table).
- △ Router switches: uses the H168-383's requests, offered only where the UPnP, DMZ and firewall endpoints all answer at identification; each is written back with every setting the router reported, changing only the one you pick (every model in this table).
- △ Router switches: uses the H168-383's request (`wlan/wlandbho`), offered only where that endpoint answers at identification (every model in this table).
- △ Router switches: uses the H168-383's codes (auto, internal, external), offered only where `device/antenna_set_type` answers at identification; the mixed mode some pages offer is shown but not sent. The B311-221, B312, B525s-65a and B618s-22d number internal and external the other way round, and FengSui shows and sends their own numbers (from public records, not verified on a real router) (every model in this table).
- △ Access control: uses the H168-383's requests, offered only where the Wi-Fi MAC filter and the device list answer at identification; a change that could cut a device off is not sent unless the device list names the machine running FengSui (every model in this table).
- △ Access control: requires the device list and advertised support for firewall MAC filtering at identification. Both the firewall and its MAC filter must be on for the list to take effect (every model in this table).
- — Battery: only a mobile router has a battery (every model in this table).
- △ SIM card: its status only; FengSui does not do switching slots and the PIN here yet (every model in this table).
- △ Data settings: data roaming and clearing the traffic counters only; FengSui does not do the access point (APN) and the data limit here yet (every model in this table).
- △ LAN & security: the device list must supply unique IDs, MAC addresses and a nickname field. FengSui reads the name back after saving (every model in this table).
- △ LAN & security: reserving an address requires DHCP settings, a reservation table and the connected device list (every model in this table).
- △ LAN & security: IP filtering requires the security menu, IP table and hosts. Allow lists, IPv6 and ranges follow the advertised options (every model in this table).
- △ LAN & security: domain filtering requires the security menu, domain lists and hosts. The router decides whether you can select devices or use an allow list (every model in this table).
- △ LAN & security: port forwarding requires virtual server and LAN settings. Additions and edits require reserved port information. FengSui does not override UPnP conflicts (every model in this table).
- △ LAN & security: shows ports requested by LAN devices beside the UPnP switch when the router offers the list and UPnP is enabled (every model in this table).
- △ LAN & security: SIP ALG requires both the switch and port. It is read-only on a bridge, an Ethernet uplink or an unconfirmed IP mode (every model in this table).
- △ LAN & security: reads the router log on demand only if the router offers the menu. FengSui does not store log text (every model in this table).

<a id="brand-soyealink"></a>

## SoyeaLink

Usually at `192.168.8.1`; sign in with the user name `admin` and the admin password. Leave the brand on "Detect automatically" under FengSui settings → Router, or choose "Huawei (HiLink, also Brovi, TD Tech, SoyeaLink)".

| Model | Form | Signal & traffic | Nearby cells | Connected devices | SMS | Band lock | Cell lock | Reboot & redial | Mobile data | Router switches | Access control | Battery | SIM card | Airplane mode | Network mode & operator | Data settings | USSD | LAN & security | Your results |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| B535-333 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B535-333) |
| B535-932 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B535-932) |
| B628-540 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B628-540) |
| SLT869-A51 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+SLT869-A51) |
| SRT873 | Indoor CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+SRT873) |

Notes for this table:

- △ Nearby cells: FengSui reads the H168-383's nearby-cells endpoint; a router without it leaves this empty (every model in this table).
- △ Band lock: 4G bands come from the list the router advertises; 5G band locking uses the H168-383's request (`net/lock-freq`) and is offered only where that endpoint reports a 5G part at identification (every model in this table).
- △ Cell lock: uses the H168-383's request (`net/lock-freq`), offered only where that endpoint answers at identification, for the 4G and 5G parts it reports; a channel alone can be locked too (every model in this table).
- △ Router switches: uses the H168-383's requests, offered only where the UPnP, DMZ and firewall endpoints all answer at identification; each is written back with every setting the router reported, changing only the one you pick (every model in this table).
- △ Router switches: uses the H168-383's request (`wlan/wlandbho`), offered only where that endpoint answers at identification (every model in this table).
- △ Router switches: uses the H168-383's codes (auto, internal, external), offered only where `device/antenna_set_type` answers at identification; the mixed mode some pages offer is shown but not sent. The B311-221, B312, B525s-65a and B618s-22d number internal and external the other way round, and FengSui shows and sends their own numbers (from public records, not verified on a real router) (every model in this table).
- △ Access control: uses the H168-383's requests, offered only where the Wi-Fi MAC filter and the device list answer at identification; a change that could cut a device off is not sent unless the device list names the machine running FengSui (every model in this table).
- △ Access control: requires the device list and advertised support for firewall MAC filtering at identification. Both the firewall and its MAC filter must be on for the list to take effect (every model in this table).
- — Battery: only a mobile router has a battery (every model in this table).
- △ SIM card: its status only; FengSui does not do switching slots and the PIN here yet (every model in this table).
- △ Data settings: data roaming and clearing the traffic counters only; FengSui does not do the access point (APN) and the data limit here yet (every model in this table).
- △ LAN & security: the device list must supply unique IDs, MAC addresses and a nickname field. FengSui reads the name back after saving (every model in this table).
- △ LAN & security: reserving an address requires DHCP settings, a reservation table and the connected device list (every model in this table).
- △ LAN & security: IP filtering requires the security menu, IP table and hosts. Allow lists, IPv6 and ranges follow the advertised options (every model in this table).
- △ LAN & security: domain filtering requires the security menu, domain lists and hosts. The router decides whether you can select devices or use an allow list (every model in this table).
- △ LAN & security: port forwarding requires virtual server and LAN settings. Additions and edits require reserved port information. FengSui does not override UPnP conflicts (every model in this table).
- △ LAN & security: shows ports requested by LAN devices beside the UPnP switch when the router offers the list and UPnP is enabled (every model in this table).
- △ LAN & security: SIP ALG requires both the switch and port. It is read-only on a bridge, an Ethernet uplink or an unconfirmed IP mode (every model in this table).
- △ LAN & security: reads the router log on demand only if the router offers the menu. FengSui does not store log text (every model in this table).

<a id="brands"></a>

<a id="brand-zte"></a>

## ZTE

Usually at `192.168.0.1`; sign in with the admin password (there is no user name). Leave the brand on "Detect automatically" under FengSui settings → Router, or choose "ZTE (zWRT interface: G5, U60, U50 series)" or "ZTE (goform web interface)".

| Model | Form | Interface | Signal & traffic | Nearby cells | Connected devices | SMS | Band lock | Cell lock | Reboot & redial | Mobile data | Router switches | Access control | Battery | SIM card | Airplane mode | Network mode & operator | Data settings | USSD | LAN & security | Your results |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| U60 Pro (MU5250) | Mobile router | zWRT · goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+U60+Pro+%28MU5250%29) |
| G5 Ultra (MC8530) | Indoor CPE | zWRT · goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+G5+Ultra+%28MC8530%29) |
| G5 Ultra (MC8531) | Indoor CPE | zWRT · goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+G5+Ultra+%28MC8531%29) |
| G5 Pro (MC8512) | Indoor CPE | zWRT · goform | ✓ | —/? | — | ? | — | ? | ? | ? |  |  | — | ✓/?/? |  | ✓/? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+G5+Pro+%28MC8512%29) |
| G5TS (MC8520) | Indoor CPE | zWRT · goform | ? | ?/— | ? | ? | ? | △ | ? | ? |  |  | — | ? |  | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+G5TS+%28MC8520%29) |
| G5F (MC7510) | Outdoor CPE | zWRT · goform | ? | ?/△ | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+G5F+%28MC7510%29) |
| G5 Max (MC7520) | Outdoor CPE | zWRT | ? | △ | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+G5+Max+%28MC7520%29) |
| G5 Max (MC7530CA) | Outdoor CPE | zWRT | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+G5+Max+%28MC7530CA%29) |
| G5 Plus (MC7500) | Outdoor CPE | zWRT | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+G5+Plus+%28MC7500%29) |
| G5 Pro (MC8532B) | Indoor CPE | zWRT | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+G5+Pro+%28MC8532B%29) |
| G5TC (MC7523) | Indoor CPE | zWRT | ? | ? | ? | ? | △ | ? | ? | ? |  |  | — | ? |  | ?/△ | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+G5TC+%28MC7523%29) |
| MC888D | Indoor CPE | zWRT · goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC888D) |
| U50 Pro (MU5120) | Mobile router | zWRT · goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+U50+Pro+%28MU5120%29) |
| MC8510 | Indoor CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC8510) |
| G5C | Indoor CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+G5C) |
| G5B | Indoor CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+G5B) |
| MC888 Ultra | Indoor CPE | goform | ? | ? | ? | ? | △ | △ | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC888+Ultra) |
| MC888 Pro | Indoor CPE | goform | ? | ? | ? | ? | △ | △ | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC888+Pro) |
| MC888 | Indoor CPE | goform | ? | ? | ? | ? | △ | △ | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC888) |
| MC888S | Indoor CPE | goform | ? | ? | ? | ? | △ | △ | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC888S) |
| MC8020 | Indoor CPE | goform | ? | ? | ? | ? | △ | △ | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC8020) |
| MC801A | Indoor CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC801A) |
| MC801A1 | Indoor CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC801A1) |
| MC801 | Indoor CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC801) |
| MC889 Pro | Outdoor CPE | goform | ? | ? | ? | ? | △ | △ | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC889+Pro) |
| MC889A Pro | Outdoor CPE | goform | ? | ? | ? | ? | △ | △ | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC889A+Pro) |
| MC889 | Outdoor CPE | goform | ? | ? | ? | ? | △ | △ | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC889) |
| MC7010 | Outdoor CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC7010) |
| MC7010D | Outdoor CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC7010D) |
| MC8830 | Industrial gateway | goform | ? | ? | ? | ? | △ | △ | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC8830) |
| MU5001 | Mobile router | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MU5001) |
| MU5001A | Mobile router | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MU5001A) |
| MU5001U | Mobile router | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MU5001U) |
| MU5002 | Mobile router | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MU5002) |
| MU510 | Mobile router | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MU510) |
| U50 | Mobile router | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+U50) |
| U50S | Mobile router | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+U50S) |
| U30 Air | Mobile router | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+U30+Air) |
| U10S Pro | Mobile router | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+U10S+Pro) |
| F50 Pro | Mobile router | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+F50+Pro) |
| F50 | Mobile router | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+F50) |
| MF971R | Mobile router | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF971R) |
| MF935 | Mobile router | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF935) |
| MF920U | Mobile router | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF920U) |
| MF79U | USB modem | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF79U) |
| MF297D | Indoor CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF297D) |
| MF289F | Indoor CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF289F) |
| MF286 | Indoor CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF286) |
| MF286A | Indoor CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF286A) |
| MF286C | Indoor CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF286C) |
| MF286D | Indoor CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF286D) |
| MF286R | Indoor CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF286R) |
| MF283+ | Indoor CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF283%2B) |
| MF283U | Indoor CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF283U) |
| MF253S | Indoor CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF253S) |

Notes for this table:

- △ Data settings: data roaming, the access point (APN) and the data limit only; FengSui does not do clearing the traffic counters here yet (every model in this table).
- These routers keep one admin session, and a new login signs out whoever is on their web page: while FengSui runs, its reading every 5 seconds signs you out of the router's own page; pause the connection under FengSui settings → Router in FengSui before you use that page (U60 Pro (MU5250), G5 Ultra (MC8530), G5 Ultra (MC8531), G5 Pro (MC8512), G5TS (MC8520), G5F (MC7510), G5 Max (MC7520), G5 Max (MC7530CA), G5 Plus (MC7500), G5 Pro (MC8532B), G5TC (MC7523), MC888D and U50 Pro (MU5120)).
- After a cell lock is removed, the router goes back to the cell it would choose once the network mode is switched or it restarts; FengSui does neither for you (U60 Pro (MU5250), G5 Ultra (MC8530), G5 Ultra (MC8531), G5 Pro (MC8512), G5TS (MC8520), G5F (MC7510), G5 Max (MC7520), G5 Max (MC7530CA), G5 Plus (MC7500), G5 Pro (MC8532B), G5TC (MC7523), MC888D and U50 Pro (MU5120)).
- While the router scans for nearby cells itself, mobile data is off for about 30 seconds; FengSui puts it back as it was afterwards. This comes from one public project, which says it works on the MC7530, G5TC, MC8512 and MC8532B (from public records; not yet verified on a real router; the G5TS is an exception) (U60 Pro (MU5250), G5 Ultra (MC8530), G5 Ultra (MC8531), G5 Pro (MC8512), G5TS (MC8520), G5F (MC7510), G5 Max (MC7520), G5 Max (MC7530CA), G5 Plus (MC7500), G5 Pro (MC8532B), G5TC (MC7523), MC888D and U50 Pro (MU5120)).
- SMS is read from and written to the router's own storage; messages kept on the SIM card are not shown (every model in this table).
- — Battery: only a mobile router has a battery (G5 Ultra (MC8530), G5 Ultra (MC8531), G5 Pro (MC8512), G5TS (MC8520), G5F (MC7510), G5 Max (MC7520), G5 Max (MC7530CA), G5 Plus (MC7500), G5 Pro (MC8532B), G5TC (MC7523), MC888D, MC8510, G5C, G5B, MC888 Ultra, MC888 Pro, MC888, MC888S, MC8020, MC801A, MC801A1, MC801, MC889 Pro, MC889A Pro, MC889, MC7010, MC7010D, MC8830, MF79U, MF297D, MF289F, MF286, MF286A, MF286C, MF286D, MF286R, MF283+, MF283U and MF253S).
- △ Nearby cells: on public record from a real router, its own scan for nearby cells finds nothing and leaves the operator search stuck until a restart, so FengSui does not send it (G5TS (MC8520)).
- △ Cell lock: a 4G cell lock may not work, and public records disagree: one project says its interface takes none, another locked a 4G cell on a real router with firmware B05; 5G cells lock (G5TS (MC8520)).
- △ Nearby cells: on public record, the MC7510 and an MC7520 with firmware B11 refuse the scan to a web login; FengSui then tells you the router refused (G5F (MC7510) and G5 Max (MC7520)).
- After each change of bands, cell or network mode the router takes about 20 seconds to reconnect; changes that follow each other too fast can leave it without a signal until it is powered off and on, so leave some time between them (G5F (MC7510)).
- △ Nearby cells: on public record, the Vodafone Italy firmware B11 refuses all the nearby-cell calls even when signed in, so this stays empty there; nothing is on record for other firmware (G5 Max (MC7520)).
- Before a change of bands, cell or network mode the router asks for one more login, the developer one: FengSui uses the same admin password, at most once a session. A 5G band lock covers SA only on it: on public record it refuses the call that locks the NSA bands (G5 Plus (MC7500)).
- △ Band lock: whether it works depends on the firmware: on public record B07 locks 4G bands and the 5G bands of SA, but not those of NSA, and users of B12 and B17 report that band locks fail (G5TC (MC7523)).
- △ Network mode & operator: users report that it cannot search for operators in a 5G mode: switch the network mode to 4G only first, then search (G5TC (MC7523)).
- A cell lock takes effect once the router restarts, and so does its removal. FengSui reads the saved setting and never restarts the router for you. Automatic rollback of a cell lock also needs a restart (MC8510, G5C, G5B, MC888 Ultra, MC888 Pro, MC888, MC888S, MC8020, MC801A, MC801A1, MC801, MC889 Pro, MC889A Pro, MC889, MC7010, MC7010D, MC8830, MU5001, MU5001A, MU5001U, MU5002, MU510, U50, U50S, U30 Air, U10S Pro, F50 Pro, F50, MF971R, MF935, MF920U, MF79U, MF297D, MF289F, MF286, MF286A, MF286C, MF286D, MF286R, MF283+, MF283U and MF253S).
- △ Band lock, Cell lock: before the lock FengSui opens the router's developer options with the same admin password, and names it in the write's record; after a refusal it does not keep sending it (MC888 Ultra, MC888 Pro, MC888, MC888S, MC8020, MC889 Pro, MC889A Pro, MC889 and MC8830).
- Exception: on these a cell lock can take effect at once; if it does not, switch the network mode once or restart the router (U30 Air, F50 Pro and F50).

<a id="brand-pinsu"></a>

## Pinsu

Usually at `192.168.0.1`; sign in with the user name `admin` and the admin password. Leave the brand on "Detect automatically" under FengSui settings → Router, or choose "Pinsu".

| Model | Form | Signal & traffic | Nearby cells | Connected devices | SMS | Band lock | Cell lock | Reboot & redial | Mobile data | Router switches | Access control | Battery | SIM card | Airplane mode | Network mode & operator | Data settings | USSD | LAN & security | Your results |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| R200C | Indoor CPE | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | — | △ |  | △ | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+R200C) |
| R200 | Indoor CPE | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | — | △ |  | △ | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+R200) |
| R200P | Indoor CPE | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | — | △ |  | △ | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+R200P) |
| R100 | Indoor CPE | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | — | △ |  | △ | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+R100) |
| PS-R500 | Indoor CPE | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | — | △ |  | △ | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+PS-R500) |
| PS-R600 | Indoor CPE | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | — | △ |  | △ | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+PS-R600) |
| U200 | Mobile router | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | △ | △ |  | △ | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+U200) |
| M1 | Mobile router | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | △ | △ |  | △ | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+M1) |
| M200 | Mobile router | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | △ | △ |  | △ | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+M200) |
| M200 Pro | Mobile router | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | △ | △ |  | △ | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+M200+Pro) |
| PS-M50 | Mobile router | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | △ | △ |  | △ | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+PS-M50) |
| F10 | Mobile router | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | △ | △ |  | △ | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+F10) |
| Pinsu |  | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | △ | △ |  | △ | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Pinsu) |

Notes for this table:

- △ Connected devices, Battery: shown only where the router's firmware reports it (every model in this table).
- △ Reboot & redial: switches mobile data off and on again, so the router's firmware needs the mobile data switch. From public records; not yet verified on a real router (every model in this table).
- △ Mobile data, SIM card, Data settings: FengSui first reads whether the router has this setting; on firmware that does not show it, FengSui sends no command (every model in this table).
- — Battery: only a mobile router has a battery (R200C, R200, R200P, R100, PS-R500 and PS-R600).
- △ SIM card: the router only reports slots 1 and 2; FengSui takes 1 for the card in the tray and 2 for the built-in card, which may differ on yours (every model in this table).
- △ SIM card: switching slots only; FengSui does not do its status and the PIN here yet (every model in this table).
- △ Network mode & operator: the network mode only; FengSui does not do choosing the operator here yet (every model in this table).
- △ Data settings: data roaming only; FengSui does not do the access point (APN), the data limit and clearing the traffic counters here yet (every model in this table).
- FengSui's model for each of them is "Pinsu", and the write switches and reports go by that name. Where the router's firmware reports a product name and a firmware version, the home page, the device report and FengSui settings → Device show them with it. From public records; not yet verified on a real router (every model in this table).
- Whether the router says it is connected depends on its firmware. Where it does not, FengSui can check connectivity from its host during a band or cell lock watch; with checks off, unlock manually, the network mode and the SIM slot must be put back by hand, and self-healing does not redial (every model in this table).
- Every Pinsu router goes by this row, whatever name it reports: FengSui's model for each of them is "Pinsu", and a report of one is registered here (Pinsu).

<a id="brand-tozed"></a>

## Tozed / ZLT (also China Unicom VN007)

Usually at `192.168.0.1`; sign in with the user name and password of the router's page. Leave the brand on "Detect automatically" under FengSui settings → Router, or choose "Tozed / ZLT (also China Unicom VN007)" or "ZTE (goform web interface)".

| Model | Form | Interface | Signal & traffic | Nearby cells | Connected devices | SMS | Band lock | Cell lock | Reboot & redial | Mobile data | Router switches | Access control | Battery | SIM card | Airplane mode | Network mode & operator | Data settings | USSD | LAN & security | Your results |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| VN007 | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+VN007) |
| VN007+ | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+VN007%2B) |
| VN009 | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+VN009) |
| ZLT X20 | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+X20) |
| ZLT X21 | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+X21) |
| ZLT X21G | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+X21G) |
| ZLT X25 | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+X25) |
| ZLT X28 | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+X28) |
| ZLT X28 Pro | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+X28+Pro) |
| ZLT X30 | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+X30) |
| ZLT X100 | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+X100) |
| ZLT X300M | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+X300M) |
| LT500 | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+LT500) |
| ZLT S10 | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+S10) |
| ZLT S10G | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+S10G) |
| ZLT S12 Pro | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+S12+Pro) |
| ZLT S20 | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+S20) |
| ZLT S25 | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+S25) |
| ZLT S50 | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+S50) |
| ZLT X11 | Outdoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+X11) |
| ZLT P11 | Outdoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+P11) |
| ZLT P28 | Outdoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+P28) |
| ZLT T30 | Outdoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+T30) |
| ZLT T20 | Industrial gateway | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+T20) |
| MP510 | Industrial gateway | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MP510) |
| ZLT M30S | Mobile router | Tozed · goform | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+M30S) |
| ZLT M60 | Mobile router | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+M60) |
| ZLT T10D MAX | Indoor CPE | goform | ? | ? | ? | ? | △ | △ | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+T10D+MAX) |

Notes for this table:

- △ SMS: sends messages and deletes received ones; deleting a sent message and marking one read are not on record for the router's interface, so FengSui can do neither here (every model but the ZLT T10D MAX).
- △ Reboot & redial: reboot only; FengSui does not do redial here yet (every model but the ZLT T10D MAX).
- △ Mobile data: FengSui first reads whether the router has this switch; on firmware that does not show it, FengSui sends no command (every model but the ZLT T10D MAX).
- △ Network mode & operator: the network mode only; FengSui does not do choosing the operator here yet (every model but the ZLT T10D MAX).
- FengSui keeps track of what you have not read (it cannot change the router's own unread mark) (every model but the ZLT T10D MAX).
- Some operator builds wrap the interface in a layer of encryption; FengSui cannot connect to those (every model but the ZLT T10D MAX).
- △ Band lock, Cell lock: the notes on this 4G firmware name no band lock or cell lock, so FengSui sends the forms of ZTE's goform pages, which the router may not take; the network mode can be automatic or 4G only (ZLT T10D MAX).
- — Battery: only a mobile router has a battery (ZLT T10D MAX).
- △ Data settings: data roaming, the access point (APN) and the data limit only; FengSui does not do clearing the traffic counters here yet (ZLT T10D MAX).
- A cell lock takes effect once the router restarts, and so does its removal. FengSui reads the saved setting and never restarts the router for you. Automatic rollback of a cell lock also needs a restart (ZLT T10D MAX).
- SMS is read from and written to the router's own storage; messages kept on the SIM card are not shown (ZLT T10D MAX).
- A 4G router on ZTE's chip platform: it uses another spelling of ZTE's interface (`/reqproc/`), which FengSui recognises when it connects (ZLT T10D MAX).

<a id="brand-fiberhome"></a>

## FiberHome

Usually at `192.168.8.1`; sign in with the user name `admin` and the admin password. Leave the brand on "Detect automatically" under FengSui settings → Router, or choose "FiberHome".

| Model | Form | Signal & traffic | Nearby cells | Connected devices | SMS | Band lock | Cell lock | Reboot & redial | Mobile data | Router switches | Access control | Battery | SIM card | Airplane mode | Network mode & operator | Data settings | USSD | LAN & security | Your results |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| LG6121F | Indoor CPE | ? | ? |  | △ | ? | ? | △ |  |  |  |  |  | ? | △ |  |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+LG6121F) |
| LG6151M | Indoor CPE | ? | ? |  | △ | ? | ? | △ |  |  |  |  |  | ? | △ |  |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+LG6151M) |
| LG6121 | Indoor CPE | ? | ? |  | △ | ? | ? | △ |  |  |  |  |  | ? | △ |  |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+LG6121) |
| LG522 | Indoor CPE | ? | ? |  | △ | ? | ? | △ |  |  |  |  |  | ? | △ |  |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+LG522) |
| LG6851F | Indoor CPE | △ |  |  | ?/△ | ? | ? | △ | ? |  |  |  |  | ? | △ | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+LG6851F) |

Notes for this table:

- △ SMS: SMS is on the encrypted interface of the router's own web page, which FengSui asks in the session it is signed in with; a router that wants a separate web sign-in for it leaves this empty (every model but the LG6851F).
- △ SMS: sends text in any script, on one line, and never text with a backquote, a dollar sign, a double quote or a backslash, because the router hands the text to a command line; deletes a whole conversation at a time (every model but the LG6851F).
- △ Reboot & redial: reboot only; FengSui does not do redial here yet (every model in this table).
- △ Network mode & operator: the network mode only; FengSui does not do choosing the operator here yet (every model in this table).
- △ Signal & traffic: FengSui opens the router's encrypted answers with the token the router hands out (unsealed with the key fixed in this series' firmware) or the token on record; where neither opens them, FengSui sends no password and this stays empty (LG6851F).
- △ SMS: marks messages read and sends them, and cannot delete one: this firmware's interface notes have no way to. Sends text in any script, on one line, and never text with a backquote, a dollar sign, a double quote or a backslash (LG6851F).
- △ Data settings: data roaming only; FengSui does not do the access point (APN), the data limit and clearing the traffic counters here yet (LG6851F).
- FiberHome's Pro series: the same web interface under another path (`/fh_api/`) with another encryption key, which FengSui recognises when it connects. FengSui reads its signal (the 4G and 5G serving cells and the secondary carriers), this month's traffic and SMS there, can mark messages read and send them, can lock bands and a cell, can change the network mode (3G only included), can switch mobile data, data roaming and airplane mode, and can restart the router. Everything after marking messages read follows public records and has not been verified on a real router. Nearby cells are not built for it yet (LG6851F).

<a id="brand-nradio"></a>

## NRadio

Usually at `192.168.66.1`; sign in with the user name `root` and the admin password. Leave the brand on "Detect automatically" under FengSui settings → Router, or choose "NRadio".

| Model | Form | Signal & traffic | Nearby cells | Connected devices | SMS | Band lock | Cell lock | Reboot & redial | Mobile data | Router switches | Access control | Battery | SIM card | Airplane mode | Network mode & operator | Data settings | USSD | LAN & security | Your results |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| C8-668GL | Indoor CPE | ? | ? | ? |  | △ | △ | ? | ? | △ |  |  |  |  | △ |  |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C8-668GL) |
| C8-660 | Indoor CPE | ? | ? | ? |  | △ | △ | ? | ? | △ |  |  |  |  | △ |  |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C8-660) |
| C8-620 | Indoor CPE | ? | ? | ? |  | △ | △ | ? | ? | △ |  |  |  |  | △ |  |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C8-620) |
| C8-520 | Indoor CPE | ? | ? | ? |  | △ | △ | ? | ? | △ |  |  |  |  | △ |  |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C8-520) |
| C8-500 | Indoor CPE | ? | ? | ? |  | △ | △ | ? | ? | △ |  |  |  |  | △ |  |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C8-500) |
| C5800-500 | Indoor CPE | ? | ? | ? |  | △ | △ | ? | ? | △ |  |  |  |  | △ |  |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C5800-500) |
| C2000 Ultra | Indoor CPE | ? | ? | ? |  | △ | △ | ? | ? | △ |  |  |  |  | △ |  |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C2000+Ultra) |
| C2000 Max | Indoor CPE | ? | ?/△ | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C2000+Max) |
| C2000 Pro | Indoor CPE | ? | ?/△ | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C2000+Pro) |
| C2000 | Indoor CPE | ? | ? | ? |  | △ | △ | ? | ? | △ |  |  |  |  | △ |  |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C2000) |
| C3000 | Industrial gateway | ? | ? | ? |  | △ | △ | ? | ? | △ |  |  |  |  | △ |  |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C3000) |
| C5000 | Industrial gateway | ? | ? | ? |  | △ | △ | ? | ? | △ |  |  |  |  | △ |  |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C5000) |
| C5200 | Industrial gateway | ? | ? | ? |  | △ | △ | ? | ? | △ |  |  |  |  | △ |  |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C5200) |
| C9100 | Outdoor CPE | ? | ? | ? |  | △ | △ | ? | ? | △ |  |  |  |  | △ |  |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C9100) |

Notes for this table:

- △ Band lock: locking 5G bands needs the router's lock page to list 5G bands, or its cellular module to report the 5G band setting; a model with neither locks 4G bands only (every model in this table).
- △ Band lock, Cell lock, Network mode & operator: the band lock, the cell lock and the network mode are experimental and may not work on a given model: how they are written comes from public records of the C2000 MAX and C2000 Pro, not yet verified on a real router. FengSui starts with what the router's own settings pages send, and tries another way when the setting reads back unchanged (every model in this table).
- △ Router switches: the antenna only; FengSui does not do the security switches and Wi-Fi 7 here yet (every model in this table).
- △ Network mode & operator: the network mode only; FengSui does not do choosing the operator here yet (every model in this table).
- △ Nearby cells: only NROS 2 firmware has a way on record to have the router scan by itself, from public records of the C2000 MAX, not yet verified on a real router; a scan may take up to two minutes, and mobile data may drop meanwhile (C2000 Max and C2000 Pro).
- △ SIM card: switching slots only; FengSui does not do its status and the PIN here yet (C2000 Max and C2000 Pro).
- △ Data settings: the access point (APN) only; FengSui does not do data roaming, the data limit and clearing the traffic counters here yet (C2000 Max and C2000 Pro).

<a id="brand-openwrt"></a>

## OpenWrt with a Quectel or Fibocom module

Usually at `192.168.1.1`; sign in with the user name `root` and the admin password. Leave the brand on "Detect automatically" under FengSui settings → Router, or choose "OpenWrt with a Quectel or Fibocom module".

| Model | Form | Signal & traffic | Nearby cells | Connected devices | SMS | Band lock | Cell lock | Reboot & redial | Mobile data | Router switches | Access control | Battery | SIM card | Airplane mode | Network mode & operator | Data settings | USSD | LAN & security | Your results |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| Quectel RM551E-GL | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RM551E-GL) |
| Quectel RM530N-GL | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RM530N-GL) |
| Quectel RM520N-GL | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RM520N-GL) |
| Quectel RM520N-CN | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RM520N-CN) |
| Quectel RM521F-GL | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RM521F-GL) |
| Quectel RM510Q-GL | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RM510Q-GL) |
| Quectel RM505Q-AE | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RM505Q-AE) |
| Quectel RM502Q-AE | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RM502Q-AE) |
| Quectel RM502Q-GL | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RM502Q-GL) |
| Quectel RM500Q-GL | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RM500Q-GL) |
| Quectel RM500Q-AE | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RM500Q-AE) |
| Quectel RM500U-CN | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RM500U-CN) |
| Quectel RG650E | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RG650E) |
| Quectel RG650V | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RG650V) |
| Quectel RG520N-EU | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RG520N-EU) |
| Quectel RG520N-EB | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RG520N-EB) |
| Quectel RG520N-CN | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RG520N-CN) |
| Quectel RG502Q-EA | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RG502Q-EA) |
| Quectel RG501Q-EU | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RG501Q-EU) |
| Quectel RG500Q-EA | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RG500Q-EA) |
| Quectel RG500Q-CN | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RG500Q-CN) |
| Quectel RG500U-CN | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RG500U-CN) |
| Quectel RG200U-CN | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RG200U-CN) |
| Quectel EM160R-GL | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+EM160R-GL) |
| Quectel EM12-G | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+EM12-G) |
| Quectel EC25 | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+EC25) |
| Quectel EC200U | Module | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+EC200U) |
| Fibocom FG370 | Module | ? | ? | ? | ?/△ | △ | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Fibocom+FG370) |
| Fibocom FG370-NA | Module | ? | ? | ? | ?/△ | △ | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Fibocom+FG370-NA) |
| Fibocom FM350-GL | Module | ? | ? | ? | ?/△ | △ | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Fibocom+FM350-GL) |
| Fibocom FM160-CN | Module | ? | ? | ? | ?/△ | △ | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Fibocom+FM160-CN) |
| Fibocom FM160-EAU | Module | ? | ? | ? | ?/△ | △ | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Fibocom+FM160-EAU) |
| Fibocom FG160-EAU | Module | ? | ? | ? | ?/△ | △ | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Fibocom+FG160-EAU) |
| Fibocom FM150-AE | Module | ? | ? | ? | ?/△ | △ | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Fibocom+FM150-AE) |
| Fibocom FG150-AE | Module | ? | ? | ? | ?/△ | △ | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Fibocom+FG150-AE) |
| Fibocom FM650-CN | Module | ? | ? | ? | ?/△ | △ | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Fibocom+FM650-CN) |
| Fibocom L860-GL | Module | ? | ? | ? | ?/△ | △ | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Fibocom+L860-GL) |
| Fibocom L850-GL | Module | ? | ? | ? | ?/△ | △ | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Fibocom+L850-GL) |
| GL.iNet GL-X3000 | Indoor CPE | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+GL.iNet+GL-X3000) |
| GL.iNet GL-XE3000 | Mobile router | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+GL.iNet+GL-XE3000) |
| GL.iNet GL-X750V2 | Indoor CPE | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+GL.iNet+GL-X750V2) |
| GL.iNet GL-XE300 | Mobile router | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+GL.iNet+GL-XE300) |
| Suncomm O1 | Indoor CPE | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Suncomm+O1) |
| Suncomm O2 | Indoor CPE | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Suncomm+O2) |
| Suncomm O8 Pro | Indoor CPE | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Suncomm+O8+Pro) |
| Kunlun CP520 | Indoor CPE | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Kunlun+CP520) |
| Kunlun OpenWrt 5G CPE | Indoor CPE | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Kunlun+OpenWrt+5G+CPE) |
| Zhilian OpenWrt 5G CPE | Indoor CPE | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Zhilian+OpenWrt+5G+CPE) |
| Trend-Link OpenWrt 5G CPE | Indoor CPE | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Trend-Link+OpenWrt+5G+CPE) |
| QWRT RM520N | Indoor CPE | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+QWRT+RM520N) |
| ROOter 5G | Indoor CPE | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ROOter+5G) |

Notes for this table:

- △ SMS: sending needs QModem on the router; on firmware without it FengSui reads and deletes messages but cannot send (every model in this table).
- △ Reboot & redial: "Reboot" restarts the cellular module, not the whole router (every model in this table).
- △ Reboot & redial, Mobile data: redial and the mobile data switch use QModem's own dial calls, so they need QModem on the router; on firmware without it FengSui sends no dial command (every model in this table).
- △ SIM card: only a Quectel module reports the PIN and PUK tries left (`AT+QPINC`); a Fibocom one reports whether the card is usable (every model in this table).
- △ SIM card: its status and the PIN only; FengSui does not do switching slots here yet (every model in this table).
- △ Data settings: the access point (APN) only; FengSui does not do data roaming, the data limit and clearing the traffic counters here yet (every model in this table).
- SMS is read from the storage the cellular module is set to (the SIM card or the module's own). The module marks a message read as soon as it lists it, so FengSui keeps track of what you have not read; the module keeps no copy of what it sends, so sent messages are kept by FengSui only (every model in this table).
- FengSui sends AT commands to the module through the router's ubus interface and tells Quectel from Fibocom itself (every model in this table).
- △ Band lock: a Fibocom module's network mode can be set to automatic or 5G standalone (SA) only (Fibocom FG370, Fibocom FG370-NA, Fibocom FM350-GL, Fibocom FM160-CN, Fibocom FM160-EAU, Fibocom FG160-EAU, Fibocom FM150-AE, Fibocom FG150-AE, Fibocom FM650-CN, Fibocom L860-GL and Fibocom L850-GL).

<a id="brand-reference"></a>

## UNISOC and Qualcomm reference designs

Usually at `192.168.0.1`; sign in with the user name `admin` and the admin password. Leave the brand on "Detect automatically" under FengSui settings → Router, or choose "Tozed / ZLT (also China Unicom VN007)" or "Pinsu".

| Model | Form | Interface | Signal & traffic | Nearby cells | Connected devices | SMS | Band lock | Cell lock | Reboot & redial | Mobile data | Router switches | Access control | Battery | SIM card | Airplane mode | Network mode & operator | Data settings | USSD | LAN & security | Your results |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| UNISOC V510 mgdb | Indoor CPE | Pinsu | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | — | △ |  | △ | △ |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+UNISOC+V510+mgdb) |
| SRT838 | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+SRT838) |
| SRT853 | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+SRT853) |
| CPE905 | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+CPE905) |
| FNR310 | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+FNR310) |
| A50 | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+A50) |
| H80 | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H80) |
| T1 | Indoor CPE | Tozed | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+T1) |

Notes for this table:

- △ Connected devices: shown only where the router's firmware reports it (UNISOC V510 mgdb).
- △ Reboot & redial: switches mobile data off and on again, so the router's firmware needs the mobile data switch. From public records; not yet verified on a real router (UNISOC V510 mgdb).
- △ Mobile data, SIM card, Data settings: FengSui first reads whether the router has this setting; on firmware that does not show it, FengSui sends no command (UNISOC V510 mgdb).
- — Battery: only a mobile router has a battery (UNISOC V510 mgdb).
- △ SIM card: the router only reports slots 1 and 2; FengSui takes 1 for the card in the tray and 2 for the built-in card, which may differ on yours (UNISOC V510 mgdb).
- △ SIM card: switching slots only; FengSui does not do its status and the PIN here yet (UNISOC V510 mgdb).
- △ Network mode & operator: the network mode only; FengSui does not do choosing the operator here yet (every model in this table).
- △ Data settings: data roaming only; FengSui does not do the access point (APN), the data limit and clearing the traffic counters here yet (UNISOC V510 mgdb).
- FengSui's model for each of them is "Pinsu", and the write switches and reports go by that name. Where the router's firmware reports a product name and a firmware version, the home page, the device report and FengSui settings → Device show them with it. From public records; not yet verified on a real router (UNISOC V510 mgdb).
- Whether the router says it is connected depends on its firmware. Where it does not, FengSui can check connectivity from its host during a band or cell lock watch; with checks off, unlock manually, the network mode and the SIM slot must be put back by hand, and self-healing does not redial (UNISOC V510 mgdb).
- △ SMS: sends messages and deletes received ones; deleting a sent message and marking one read are not on record for the router's interface, so FengSui can do neither here (every model but the UNISOC V510 mgdb).
- △ Reboot & redial: reboot only; FengSui does not do redial here yet (every model but the UNISOC V510 mgdb).
- △ Mobile data: FengSui first reads whether the router has this switch; on firmware that does not show it, FengSui sends no command (every model but the UNISOC V510 mgdb).
- FengSui keeps track of what you have not read (it cannot change the router's own unread mark) (every model but the UNISOC V510 mgdb).
- Some operator builds wrap the interface in a layer of encryption; FengSui cannot connect to those (every model but the UNISOC V510 mgdb).
- The notes say these use Tozed's `/cgi-bin/http.cgi` interface or a `/cgi-bin/lua.cgi` variant of it; FengSui implements the first only (every model but the UNISOC V510 mgdb).

<a id="brand-dlink"></a>

## D-Link

Usually at `192.168.0.1`; sign in with the user name `admin` and the admin password. Leave the brand on "Detect automatically" under FengSui settings → Router, or choose "D-Link (DWR series 4G routers)".

| Model | Form | Interface | Signal & traffic | Nearby cells | Connected devices | SMS | Band lock | Cell lock | Reboot & redial | Mobile data | Router switches | Access control | Battery | SIM card | Airplane mode | Network mode & operator | Data settings | USSD | LAN & security | Your results |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| D-Link DWR-2000M | Indoor CPE |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+D-Link+DWR-2000M) |
| D-Link DWR-2101 | Mobile router |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+D-Link+DWR-2101) |
| D-Link DWR-953V2 | Indoor CPE |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+D-Link+DWR-953V2) |
| D-Link DWR-960 | Indoor CPE | D-Link web interface | △ |  | ? | △/? |  |  | ?/△ | △ |  |  |  | △ |  | △ | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+D-Link+DWR-960) |
| D-Link DWR-961 | Indoor CPE | D-Link web interface | △ |  | ? | △/? |  |  | ?/△ | △ |  |  |  | △ |  | △ | △ | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+D-Link+DWR-961) |

Notes for this table:

- △ Signal & traffic: reads the 4G serving cell's band, channel and signal only; the router's interface reports no PCI and no carrier aggregation (D-Link DWR-960 and D-Link DWR-961).
- △ SMS: reads the inbox only: the notes have no read for the messages the router keeps of what it sent, so what FengSui sends is kept by FengSui (D-Link DWR-960 and D-Link DWR-961).
- △ Reboot & redial, Mobile data: uses the page's connect and disconnect button: a router set to dial by itself may connect again after a disconnect (D-Link DWR-960 and D-Link DWR-961).
- △ SIM card: reports whether a SIM card is there, not the state of its PIN or the tries left (D-Link DWR-960 and D-Link DWR-961).
- △ SIM card: its status only; FengSui does not do switching slots and the PIN here yet (D-Link DWR-960 and D-Link DWR-961).
- △ Network mode & operator: the network mode only; FengSui does not do choosing the operator here yet (D-Link DWR-960 and D-Link DWR-961).
- △ Data settings: changes the one access point the router uses; the IP type stays as the router has it (D-Link DWR-960 and D-Link DWR-961).
- △ Data settings: the access point (APN) only; FengSui does not do data roaming, the data limit and clearing the traffic counters here yet (D-Link DWR-960 and D-Link DWR-961).
- The router lets one person into its page at a time: FengSui yields while you are signed in, and signs out after every read. The password is sent in the form the router's own login page writes it; where FengSui does not know the page's form it sends no password (D-Link DWR-960 and D-Link DWR-961).
- The notes say these use OpenWrt's LuCI interface, and no public record names how they report the signal, so FengSui has no implementation for them yet; the DWR-2000M's page is HTTPS only, and its cellular module's interface is closed to the admin account (every model but the D-Link DWR-960 and D-Link DWR-961).

<a id="brand-tplink"></a>

## TP-Link

Usually at `192.168.1.1`; sign in with the admin password (there is no user name). Leave the brand on "Detect automatically" under FengSui settings → Router, or choose "TP-Link (Archer MR and NX series, Deco 5G)".

| Model | Form | Interface | Signal & traffic | Nearby cells | Connected devices | SMS | Band lock | Cell lock | Reboot & redial | Mobile data | Router switches | Access control | Battery | SIM card | Airplane mode | Network mode & operator | Data settings | USSD | LAN & security | Your results |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| Archer NX200 | Indoor CPE | TP-Link web interface | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+NX200) |
| NX510v | Indoor CPE | TP-Link web interface | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+NX510v) |
| NX540v | Indoor CPE | TP-Link web interface | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+NX540v) |
| Archer NX205 | Indoor CPE | TP-Link web interface | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+NX205) |
| Archer NX505 | Indoor CPE | TP-Link web interface | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+NX505) |
| Archer NX600 | Indoor CPE | TP-Link web interface | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+NX600) |
| Archer NX200-Outdoor | Outdoor CPE | TP-Link web interface | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+NX200-Outdoor) |
| NE200-Outdoor | Outdoor CPE | TP-Link web interface | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+NE200-Outdoor) |
| Archer MX1500 | Indoor CPE | TP-Link web interface | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+MX1500) |
| Archer MX700 | Indoor CPE | TP-Link web interface | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+MX700) |
| MX515v | Indoor CPE | TP-Link web interface | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MX515v) |
| Archer MR550 | Indoor CPE | TP-Link web interface | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+MR550) |
| Archer MR500-Outdoor | Outdoor CPE | TP-Link web interface | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+MR500-Outdoor) |
| M8550 | Mobile router | TP-Link web interface | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+M8550) |
| Deco X50-5G | Indoor CPE | TP-Link web interface | △ |  | ? |  |  |  | △ |  |  |  |  | △ |  |  |  |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Deco+X50-5G) |
| TL-TR961 5G | Mobile router |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+TL-TR961+5G) |
| TL-XDR3020 5G | Indoor CPE |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+TL-XDR3020+5G) |
| Archer MR600 | Indoor CPE | TP-Link web interface | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+MR600) |
| Archer MR402 | Indoor CPE | TP-Link web interface | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+MR402) |
| Archer MR402-Outdoor | Outdoor CPE | TP-Link web interface | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+MR402-Outdoor) |
| Archer MR202 | Indoor CPE | TP-Link web interface | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+MR202) |
| TL-MR100-Outdoor | Outdoor CPE | TP-Link web interface | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+TL-MR100-Outdoor) |
| TL-MR110-Outdoor | Outdoor CPE | TP-Link web interface | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+TL-MR110-Outdoor) |
| TL-MR101 | Indoor CPE | TP-Link web interface | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+TL-MR101) |
| TL-MR108 | Indoor CPE | TP-Link web interface | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+TL-MR108) |
| Archer MR400 | Indoor CPE | TP-Link web interface | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+MR400) |
| TL-MR100 | Indoor CPE | TP-Link web interface | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+TL-MR100) |
| TL-MR105 | Indoor CPE | TP-Link web interface | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+TL-MR105) |
| TL-MR150 | Indoor CPE | TP-Link web interface | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+TL-MR150) |
| TL-MR6400 | Indoor CPE | TP-Link web interface | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+TL-MR6400) |
| TL-MR6500v | Indoor CPE | TP-Link web interface | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [Report](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+TL-MR6500v) |

Notes for this table:

- △ SMS: reads the inbox only: the notes on this form have no read for sent messages, so what FengSui sends is kept by FengSui (Archer NX200, NX510v, NX540v, Archer NX205, Archer NX505, Archer NX600, Archer NX200-Outdoor, NE200-Outdoor, Archer MX1500, Archer MX700, MX515v, Archer MR550, Archer MR500-Outdoor and M8550).
- △ Band lock: bands are chosen from the ones the router lists (4G, and 5G on a 5G model), written together (Archer NX200, NX510v, NX540v, Archer NX205, Archer NX505, Archer NX600, Archer NX200-Outdoor, NE200-Outdoor, Archer MX1500, Archer MX700, MX515v, Archer MR550, Archer MR500-Outdoor and M8550).
- △ Cell lock: only on firmware whose page has a cell lock (the router's own page script says whether: in TP-Link's emulators the NX540v has one); a 4G cell and a 5G standalone cell each have a lock of their own, and a 5G cell cannot be locked in non-standalone mode; on firmware without it FengSui refuses and says so, sending nothing (Archer NX200, NX510v, NX540v, Archer NX205, Archer NX505, Archer NX600, Archer NX200-Outdoor, NE200-Outdoor, Archer MX1500, Archer MX700, MX515v, Archer MR550, Archer MR500-Outdoor and M8550).
- △ Router switches: only where the firmware has the antenna switch (the router's own page script says whether: in TP-Link's emulators the NX540v has it, the Archer MR600 has not), between internal and external only; on a model whose page restarts the router to switch, FengSui does not switch (every model but the Deco X50-5G, TL-TR961 5G and TL-XDR3020 5G).
- △ Router switches: the antenna only; FengSui does not do the security switches and Wi-Fi 7 here yet (every model but the Deco X50-5G, TL-TR961 5G and TL-XDR3020 5G).
- △ SIM card: the poll reports the SIM card's state only (whether it is there, whether it wants its PIN); the tries a PIN has left are read right before a PIN is written (every model but the TL-TR961 5G and TL-XDR3020 5G).
- △ SIM card: its status and the PIN only; FengSui does not do switching slots here yet (every model but the Deco X50-5G, TL-TR961 5G and TL-XDR3020 5G).
- △ Network mode & operator: only an operator the router's last search listed can be chosen: search first, then choose (every model but the Deco X50-5G, TL-TR961 5G and TL-XDR3020 5G).
- The form TP-Link's newer models use (one JSON action per request), which FengSui recognises when it connects (Archer NX200, NX510v, NX540v, Archer NX205, Archer NX505, Archer NX600, Archer NX200-Outdoor, NE200-Outdoor, Archer MX1500, Archer MX700, MX515v, Archer MR550, Archer MR500-Outdoor and M8550).
- The login and every request are encrypted the way the router's own page does it. Which generation of it a firmware uses is read off the key the router hands out and its page's script before the password is sent; where FengSui cannot tell, it sends no password. The router lets one person into its page at a time: FengSui yields while you are signed in, stays away while the login page shows a lock, and signs out after every read (every model but the Deco X50-5G, TL-TR961 5G and TL-XDR3020 5G).
- △ Signal & traffic: reads the modem's signal (RSRP, RSRQ, SINR, RSSI), the network type and the data used only: this interface reports no band, channel or cell, and no operator name (Deco X50-5G).
- △ Reboot & redial: reboot only; FengSui does not do redial here yet (Deco X50-5G).
- △ SIM card: its status only; FengSui does not do switching slots and the PIN here yet (Deco X50-5G).
- The Deco line's own interface, which FengSui recognises when it connects. Its page has no SMS; a restart restarts the main unit, the one with the modem. The router does not say before a login whether someone is signed in, so FengSui cannot yield here (Deco X50-5G).
- △ Signal & traffic: reads the serving cell's signal and band. Its channel, PCI and cell identity are read only on firmware whose page has a cell lock, while registered on 4G (as the router's own status page does); under carrier aggregation the second carrier is named by its band alone (Archer MR600, Archer MR402, Archer MR402-Outdoor, Archer MR202, TL-MR100-Outdoor, TL-MR110-Outdoor, TL-MR101, TL-MR108, Archer MR400, TL-MR100, TL-MR105, TL-MR150, TL-MR6400 and TL-MR6500v).
- △ Band lock: selects 4G bands only. The router's page lists the bands a search of its own found; FengSui does not run that search and writes the bands you choose (Archer MR600, Archer MR402, Archer MR402-Outdoor, Archer MR202, TL-MR100-Outdoor, TL-MR110-Outdoor, TL-MR101, TL-MR108, Archer MR400, TL-MR100, TL-MR105, TL-MR150, TL-MR6400 and TL-MR6500v).
- △ Cell lock: only on firmware whose page has a cell lock (in TP-Link's own emulators the Archer MR600 v5 has one, the v3 has none), and for 4G cells only; on firmware without it FengSui refuses and says so, sending nothing (Archer MR600, Archer MR402, Archer MR402-Outdoor, Archer MR202, TL-MR100-Outdoor, TL-MR110-Outdoor, TL-MR101, TL-MR108, Archer MR400, TL-MR100, TL-MR105, TL-MR150, TL-MR6400 and TL-MR6500v).
- △ Network mode & operator: three modes: 4G preferred (automatic), 4G only, 3G only; the page changes it only with a usable SIM card, and so does FengSui (Archer MR600, Archer MR402, Archer MR402-Outdoor, Archer MR202, TL-MR100-Outdoor, TL-MR110-Outdoor, TL-MR101, TL-MR108, Archer MR400, TL-MR100, TL-MR105, TL-MR150, TL-MR6400 and TL-MR6500v).
- The v7's page signs in without the encryption (the user name and the password under the router's RSA key, every request in plain text), a login FengSui does not speak yet: it says so when connecting and sends no password; the v5 signs in as the other MR models do (TL-MR6400).
- These two have the page of TP-Link's China models, and no public record names how it reports the cellular signal, so FengSui has no implementation for them yet (TL-TR961 5G and TL-XDR3020 5G).
<!-- devices:end -->

## Help verify your router

Choose "Report" on your model's row to open a new GitHub issue with its title already written. How to create and post a device report is under [Report compatibility](other-routers.md#report); an AI agent can also run the tests and draft the report for you, see [Test with an AI agent](other-routers.md#ai).

Once a read that had data, or a write that read back as written in the report's write record, is recorded in the code, its cell turns into ✓. The table follows on the documentation site; the console shows "verified" from the next release that carries the record.
