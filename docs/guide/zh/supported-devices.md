---
title: 支持的设备
seoTitle: 支持的路由器：华为、中兴、TP-Link、D-Link 等型号
description: 查看华为 H168-383、H165-383 和中兴 MC8512 的真机报告、固件和已验证功能，以及其他型号的支持情况。
section: 开始使用
order: 2
---

## 已验证设备

- **[华为 H168-383](https://github.com/cky008/cpe-dash/issues/3)** · 固件 4.4.0.1 已通过协议验证。维护者的报告还确认了 4 项蜂窝设置，以及[外网名单、设备改名、固定 IP、IP 过滤、域名过滤、端口转发和 SIP ALG](https://github.com/cky008/cpe-dash/issues/999)。烽燧在它上面提供的写入都在真机上验证过。
- **[华为 H165-383](https://github.com/cky008/cpe-dash/issues/71)** · 固件 4.4.0.1(H1600SP1C983) 已验证 26 项，包括短信、4G 和 5G 锁频、锁小区、重拨、移动数据、网络制式、设备改名、外网名单、Wi-Fi 名单和上网时段、固定 IP、IP 过滤、域名过滤、端口转发和 Wi-Fi 7 的两个开关。安全开关里确认的是 UPnP 和 DMZ，天线只在自动和内置之间切换过。报告人的网络上，路由器的「5G 模式」设为 SA 时短信才能收发。锁 5G 频段和锁小区时，这台路由器收十进制的频段列表，以错误码 `-1` 拒绝十六进制写法，所以烽燧对它只发十进制写法。防火墙里的 WAN 口 Ping 能切换，关闭总开关被路由器以错误码 `100002` 拒绝，所以防火墙这一项仍是实验性写入。SIP ALG 和外置天线还没有测过。
- **[中兴 MC8512](https://github.com/cky008/cpe-dash/issues/45)** · 固件 BD_FLYMODEMCNMC8512V1.0.0B04 已验证 4 项，包括信号与流量、SIM 状态、网络制式和流量上限。B07 仍需真机报告。

下表的 ✓ 表示已在真机上验证。「数据设置」合并了多个功能，标为 △ 时也可能有单项实测通过，例如 H165-383 的数据漫游和清零流量统计，以及 MC8512 的流量上限。其他固件仍需单独核对。还没有真机报告的写入是实验性的，标 ? 或 △，所有型号都默认开着，可以到「烽燧设置 → 设备」逐项关闭。标 △ 的有条件：识别时看到路由器有对应接口才打开。在 H165-383 和 MC8512 上，已验证的写操作也能逐项关闭。

你不用知道自己的路由器走哪套接口：在「烽燧设置 → 路由器」把品牌留在「自动识别」，烽燧会先认出品牌再登录。表里没有你的型号也可以试试，同一品牌的型号大多用同一套接口，烽燧按这个品牌的情况工作。烽燧在这些路由器上怎样工作，见[其他型号与品牌](other-routers.md)。控制台的「烽燧设置 → 设备」会显示你这台路由器在这张表里的那一行。

想先看看烽燧在没验证过的路由器上的样子，可以打开[在线演示的「其他华为型号」模式](https://cky008.github.io/fengsui-demo/?router=other)。

<!-- devices:begin -->
表里的符号：

- **✓ 已验证**：有人在真机上确认过，并已登记进代码（`VERIFIED_FEATURES`）。H168-383 上除了「电池」、「SIM 卡」、「飞行模式」、「数据设置」、「USSD」、「局域网与安全」这几列（后来加的：在它上面真机核对过、登记过的才标 ✓，其余的和其他型号一样标），全部功能都验证过；它换了别的固件也照常工作，只发一次 `FIRMWARE_UNVERIFIED` 提醒。
- **? 等待回报**：烽燧按接口资料实现了，默认开启，还没有人在真机上确认。每个请求只发一次，写后回读核对，可以在「烽燧设置 → 设备」逐项关闭。
- **△ 部分支持或有条件**：条件写在各品牌的表下面。
- **— 不支持**：路由器或它的接口没有这项功能（比如室内 CPE 没有电池），或者有人实测过不能用。
- 空白：烽燧还没有做。
- 一格里有几个符号时，依次对应这一列包含的功能：「附近的基站」是读取 / 让路由器扫描，「短信」是读取 / 发送与管理，「重启与重拨」是重启 / 重拨，「路由器开关」是安全开关 / Wi-Fi 7 / 天线，「访问控制」是Wi-Fi 名单和上网时段 / 断外网，「SIM 卡」是状态 / 切换卡槽 / PIN，「飞行模式」是状态 / 开关，「网络制式与选网」是网络制式 / 手动选网，「数据设置」是数据漫游 / 接入点（APN） / 流量上限 / 清零流量统计，「局域网与安全」是设备昵称 / 固定 IP / IP 地址过滤 / 域名过滤 / 端口转发 / UPnP 端口映射 / SIP ALG / 路由器日志。
- 「路由器开关」指安全开关、Wi-Fi 7 和天线，路由器本身有这些功能才谈得上（比如 Wi-Fi 7 要路由器支持 Wi-Fi 7）。
- 「接口」一列有两套时，自动识别选第一套；你也可以在「烽燧设置 → 路由器」手动选另一套。

按品牌查看：[华为](#brand-huawei) · [博纬（华为智选）](#brand-brovi) · [鼎桥](#brand-td-tech) · [源 Link](#brand-soyealink) · [中兴](#brand-zte) · [品速](#brand-pinsu) · [通则康威 / ZLT（含联通 VN007）](#brand-tozed) · [烽火](#brand-fiberhome) · [鲲鹏无限（NRadio）](#brand-nradio) · [OpenWrt + 移远 / 广和通模组](#brand-openwrt) · [展锐 / 高通公版方案](#brand-reference) · [D-Link](#brand-dlink) · [TP-Link](#brand-tplink)

<a id="brand-huawei"></a>

## 华为

常见地址 `192.168.8.1`，用管理页的用户名 `admin` 和密码登录。在「烽燧设置 → 路由器」把品牌留在「自动识别」，或者选「华为（HiLink，含博纬、鼎桥、源 Link）」。

| 型号 | 形态 | 信号与流量 | 附近的基站 | 已连接设备 | 短信 | 锁频段 | 锁小区 | 重启与重拨 | 移动数据 | 路由器开关 | 访问控制 | 电池 | SIM 卡 | 飞行模式 | 网络制式与选网 | 数据设置 | USSD | 局域网与安全 | 实测反馈 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| H168-383 | 室内 CPE | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — | △ |  | ✓ | △ | — | ✓/✓/✓/✓/✓/△/✓/△ |  |
| H165-383 | 室内 CPE | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | △/✓/✓ | ✓ | — | △ |  | ✓ | △ | — | ✓/✓/✓/✓/✓/△/△/✓ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H165-383) |
| H158-381 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H158-381) |
| H155-381 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H155-381) |
| H155-382 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H155-382) |
| H155-383 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H155-383) |
| H153-381 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H153-381) |
| H138-380 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H138-380) |
| H122-373 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H122-373) |
| H112-373 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H112-373) |
| H112-372 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H112-372) |
| H112-370 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H112-370) |
| H352-381 | 室外 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H352-381) |
| H312-371 | 室外 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H312-371) |
| N5368X | 室外 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+N5368X) |
| B818-263 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B818-263) |
| B818-260 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B818-260) |
| B715s-23c | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B715s-23c) |
| B628-265 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B628-265) |
| B628-350 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B628-350) |
| B618s-22d | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B618s-22d) |
| B618s-65d | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B618s-65d) |
| B612-233 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B612-233) |
| B612s-25d | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B612s-25d) |
| B535-836 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B535-836) |
| B535-232 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B535-232) |
| B528s-23a | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B528s-23a) |
| B525s-23a | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B525s-23a) |
| B525s-65a | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B525s-65a) |
| B316-855 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B316-855) |
| B315s-22 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B315s-22) |
| B315s-936 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B315s-936) |
| B311-221 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B311-221) |
| B311-521 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B311-521) |
| B311As-853 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B311As-853) |
| B311B-853 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B311B-853) |
| B310s-22 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B310s-22) |
| B310s-927 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B310s-927) |
| B310As-852 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B310As-852) |
| E5180s-22 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E5180s-22) |
| E5186s-22a | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E5186s-22a) |
| E6888-982 | 随身路由器 | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | ? | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E6888-982) |
| E6878-370 | 随身路由器 | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | ? | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E6878-370) |
| E6878-870 | 随身路由器 | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | ? | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E6878-870) |
| E5885Ls-93a | 随身路由器 | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | ? | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E5885Ls-93a) |
| E5785-320 | 随身路由器 | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | ? | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E5785-320) |
| E5785Lh-22c | 随身路由器 | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | ? | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E5785Lh-22c) |
| E5577Cs-321 | 随身路由器 | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | ? | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E5577Cs-321) |
| E5576-320 | 随身路由器 | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | ? | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E5576-320) |
| E5576-855 | 随身路由器 | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | ? | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E5576-855) |
| E5573s-320 | 随身路由器 | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | ? | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E5573s-320) |
| E8231 | USB 上网卡 | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E8231) |
| E8372h-153 | USB 上网卡 | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E8372h-153) |
| E8372h-320 | USB 上网卡 | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E8372h-320) |
| E8372h-608 | USB 上网卡 | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E8372h-608) |
| E3372 | USB 上网卡 | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E3372) |
| E3372h-153 | USB 上网卡 | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E3372h-153) |
| E3131 | USB 上网卡 | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E3131) |
| E3531 | USB 上网卡 | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E3531) |
| E5530As-2 | USB 上网卡 | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+E5530As-2) |

这一节的说明：

- — 「电池」：只有随身路由器有电池（H168-383、H165-383、H158-381、H155-381、H155-382、H155-383、H153-381、H138-380、H122-373、H112-373、H112-372、H112-370、H352-381、H312-371、N5368X、B818-263、B818-260、B715s-23c、B628-265、B628-350、B618s-22d、B618s-65d、B612-233、B612s-25d、B535-836、B535-232、B528s-23a、B525s-23a、B525s-65a、B316-855、B315s-22、B315s-936、B311-221、B311-521、B311As-853、B311B-853、B310s-22、B310s-927、B310As-852、E5180s-22、E5186s-22a、E8231、E8372h-153、E8372h-320、E8372h-608、E3372、E3372h-153、E3131、E3531 和 E5530As-2）。
- △ 「SIM 卡」：只有状态，切换卡槽和 PIN烽燧在这里还没有做（这一节的全部型号）。
- △ 「数据设置」：只有数据漫游和清零流量统计，接入点（APN）和流量上限烽燧在这里还没有做（这一节的全部型号）。
- △ 「局域网与安全」：路由器报告支持显示 UPnP 映射、且 UPnP 已开启时，可在开关旁查看设备申请的端口（这一节的全部型号）。
- △ 「局域网与安全」：路由器明确提供系统日志菜单时按需读取，不保存日志正文（除 H165-383 外的全部型号）。
- △ 「路由器开关」：用 H168-383 的请求，只在识别时 UPnP、DMZ 和防火墙的接口都有答复的型号上提供；每个开关连同路由器报告的其他设置一起写回，只改你选的那项（除 H168-383 外的全部型号）。
- △ 「局域网与安全」：SIP ALG 需要开关和端口都能读到，桥接、以太网上行和未确认兼容的 IP 模式下只读（除 H168-383 外的全部型号）。
- 实测固件是 4.4.0.1(H1600SP1C983)：附近的基站在 4G 和 5G SA 下都读到了，4G 锁频可用。5G 锁频和 4G、5G 锁小区在烽燧 1.13.0 上都生效了，回读一致，也都解除了。这台路由器要频段写成十进制列表，H168-383 的十六进制写法被它以错误码 `-1` 拒绝，所以这三种锁烽燧对它只发十进制写法。锁 4G 小区时它回了 `-1`，锁却生效了，烽燧以回读为准。Wi-Fi 7 的两个开关（多链路和双频优选）都改过，也都改回了原样。安全开关切换过 UPnP、DMZ 和防火墙里的 WAN 口 Ping；关闭防火墙总开关被路由器以错误码 `100002` 拒绝，总开关一直开着，所以防火墙这一项仍作为实验性写入提供。固定 IP 加过一条又删掉。IP 过滤、域名过滤和端口转发各只加过一条停用的规则，加完就删了。上网时段只新建、删除过一条规则，没有核对到点会不会断网。天线只在自动和内置之间切换过，没有试外置。SIP ALG 没有试：报告人的网络只有 IPv6。报告人的网络上，路由器的「5G 模式」设为 SA 时短信才能收发；设为 NSA 或只用 4G 时，路由器自己的管理页也收发不了。烽燧可以在网络制式旁边切换 5G 模式（仅 SA、仅 NSA、SA + NSA），从仅 NSA 切到 SA + NSA 再切回来已在真机上核对过。这个固件关着 USSD（H165-383）。
- △ 「附近的基站」：烽燧读的是 H168-383 的附近基站接口，路由器没有这个接口时这一项是空的（除 H168-383 和 H165-383 外的全部型号）。
- △ 「锁频段」：4G 频段从路由器通告的列表里选。5G 锁频用 H168-383 的请求（`net/lock-freq`），只在识别时这个接口报告了 5G 部分的型号上提供（除 H168-383 和 H165-383 外的全部型号）。
- △ 「锁频段」：4G 频段也走 `net/lock-freq`（这些型号自己的管理页就这样写，`net/net-mode` 不接受频段），频段写成十进制列表；只在模拟应答上验证过（H158-381、H155-381、H155-382、H155-383 和 H153-381）。
- △ 「锁小区」：用 H168-383 的请求（`net/lock-freq`），只在识别时这个接口有答复的型号上提供，4G、5G 按它报告的部分分别提供；也可以只锁频点（除 H168-383 和 H165-383 外的全部型号）。
- △ 「路由器开关」：用 H168-383 的请求（`wlan/wlandbho`），只在识别时这个接口有答复的型号上提供（除 H168-383 和 H165-383 外的全部型号）。
- △ 「路由器开关」：用 H168-383 的编号（自动、内置、外置），只在识别时 `device/antenna_set_type` 有答复的型号上提供；有的型号页面上还有「混合」，烽燧会显示，但不发。B311-221、B312、B525s-65a 和 B618s-22d 的内置、外置编号正好相反，烽燧按它们自己的编号显示和发送（依据公开资料，未在真机上验证）（除 H168-383 和 H165-383 外的全部型号）。
- △ 「访问控制」：用 H168-383 的请求，只在识别时 Wi-Fi MAC 过滤和设备列表都有答复的型号上提供；设备列表没标出运行烽燧的那台机器时，可能断开设备的改动不发（除 H168-383 和 H165-383 外的全部型号）。
- △ 「访问控制」：识别时要读到设备列表，且路由器报告支持防火墙 MAC 过滤。总开关和 MAC 过滤开关都打开后名单才生效（除 H168-383 和 H165-383 外的全部型号）。
- △ 「局域网与安全」：设备列表需提供可唯一对应的设备编号、MAC 和昵称，保存后重新读取核对（除 H168-383 和 H165-383 外的全部型号）。
- △ 「局域网与安全」：固定 IP 需要路由器同时提供 DHCP 设置、绑定表和设备列表（除 H168-383 和 H165-383 外的全部型号）。
- △ 「局域网与安全」：IP 过滤需要安全菜单、IP 规则表和设备列表，白名单、IPv6 和地址范围按路由器报告提供（除 H168-383 和 H165-383 外的全部型号）。
- △ 「局域网与安全」：域名过滤需要安全菜单、域名规则表和设备列表，按设备设置和白名单由路由器决定（除 H168-383 和 H165-383 外的全部型号）。
- △ 「局域网与安全」：端口转发需要虚拟服务器表和局域网地址设置。新增和改动要能读到保留端口，遇到 UPnP 冲突不强制覆盖（除 H168-383 和 H165-383 外的全部型号）。
- △ 「锁小区」：这台的 `net/lock-freq` 是另一种写法，只能锁一个 4G 小区或频点；已经锁着时，烽燧先解锁再换，新的没锁上就把原来的写回去（依据公开资料，未在真机上验证）（N5368X）。
- USB 上网卡要在 HiLink 模式（有网页管理界面）下才能连（E8231、E8372h-153、E8372h-320、E8372h-608、E3372、E3372h-153、E3131、E3531 和 E5530As-2）。

<a id="brand-brovi"></a>

## 博纬（华为智选）

常见地址 `192.168.8.1`，用管理页的用户名 `admin` 和密码登录。在「烽燧设置 → 路由器」把品牌留在「自动识别」，或者选「华为（HiLink，含博纬、鼎桥、源 Link）」。

| 型号 | 形态 | 信号与流量 | 附近的基站 | 已连接设备 | 短信 | 锁频段 | 锁小区 | 重启与重拨 | 移动数据 | 路由器开关 | 访问控制 | 电池 | SIM 卡 | 飞行模式 | 网络制式与选网 | 数据设置 | USSD | 局域网与安全 | 实测反馈 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| H155-380 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H155-380) |
| H151-370 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H151-370) |

这一节的说明：

- △ 「附近的基站」：烽燧读的是 H168-383 的附近基站接口，路由器没有这个接口时这一项是空的（这一节的全部型号）。
- △ 「锁频段」：4G 频段从路由器通告的列表里选。5G 锁频用 H168-383 的请求（`net/lock-freq`），只在识别时这个接口报告了 5G 部分的型号上提供（这一节的全部型号）。
- △ 「锁频段」：4G 频段也走 `net/lock-freq`（这些型号自己的管理页就这样写，`net/net-mode` 不接受频段），频段写成十进制列表；只在模拟应答上验证过（H155-380）。
- △ 「锁小区」：用 H168-383 的请求（`net/lock-freq`），只在识别时这个接口有答复的型号上提供，4G、5G 按它报告的部分分别提供；也可以只锁频点（这一节的全部型号）。
- △ 「路由器开关」：用 H168-383 的请求，只在识别时 UPnP、DMZ 和防火墙的接口都有答复的型号上提供；每个开关连同路由器报告的其他设置一起写回，只改你选的那项（这一节的全部型号）。
- △ 「路由器开关」：用 H168-383 的请求（`wlan/wlandbho`），只在识别时这个接口有答复的型号上提供（这一节的全部型号）。
- △ 「路由器开关」：用 H168-383 的编号（自动、内置、外置），只在识别时 `device/antenna_set_type` 有答复的型号上提供；有的型号页面上还有「混合」，烽燧会显示，但不发。B311-221、B312、B525s-65a 和 B618s-22d 的内置、外置编号正好相反，烽燧按它们自己的编号显示和发送（依据公开资料，未在真机上验证）（这一节的全部型号）。
- △ 「访问控制」：用 H168-383 的请求，只在识别时 Wi-Fi MAC 过滤和设备列表都有答复的型号上提供；设备列表没标出运行烽燧的那台机器时，可能断开设备的改动不发（这一节的全部型号）。
- △ 「访问控制」：识别时要读到设备列表，且路由器报告支持防火墙 MAC 过滤。总开关和 MAC 过滤开关都打开后名单才生效（这一节的全部型号）。
- — 「电池」：只有随身路由器有电池（这一节的全部型号）。
- △ 「SIM 卡」：只有状态，切换卡槽和 PIN烽燧在这里还没有做（这一节的全部型号）。
- △ 「数据设置」：只有数据漫游和清零流量统计，接入点（APN）和流量上限烽燧在这里还没有做（这一节的全部型号）。
- △ 「局域网与安全」：设备列表需提供可唯一对应的设备编号、MAC 和昵称，保存后重新读取核对（这一节的全部型号）。
- △ 「局域网与安全」：固定 IP 需要路由器同时提供 DHCP 设置、绑定表和设备列表（这一节的全部型号）。
- △ 「局域网与安全」：IP 过滤需要安全菜单、IP 规则表和设备列表，白名单、IPv6 和地址范围按路由器报告提供（这一节的全部型号）。
- △ 「局域网与安全」：域名过滤需要安全菜单、域名规则表和设备列表，按设备设置和白名单由路由器决定（这一节的全部型号）。
- △ 「局域网与安全」：端口转发需要虚拟服务器表和局域网地址设置。新增和改动要能读到保留端口，遇到 UPnP 冲突不强制覆盖（这一节的全部型号）。
- △ 「局域网与安全」：路由器报告支持显示 UPnP 映射、且 UPnP 已开启时，可在开关旁查看设备申请的端口（这一节的全部型号）。
- △ 「局域网与安全」：SIP ALG 需要开关和端口都能读到，桥接、以太网上行和未确认兼容的 IP 模式下只读（这一节的全部型号）。
- △ 「局域网与安全」：路由器明确提供系统日志菜单时按需读取，不保存日志正文（这一节的全部型号）。

<a id="brand-td-tech"></a>

## 鼎桥

常见地址 `192.168.8.1`，用管理页的用户名 `admin` 和密码登录。在「烽燧设置 → 路由器」把品牌留在「自动识别」，或者选「华为（HiLink，含博纬、鼎桥、源 Link）」。

| 型号 | 形态 | 信号与流量 | 附近的基站 | 已连接设备 | 短信 | 锁频段 | 锁小区 | 重启与重拨 | 移动数据 | 路由器开关 | 访问控制 | 电池 | SIM 卡 | 飞行模式 | 网络制式与选网 | 数据设置 | USSD | 局域网与安全 | 实测反馈 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| MT5710-CN | 工业网关 | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MT5710-CN) |
| MH5000-31 | 工业网关 | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MH5000-31) |
| MH5000-82M | 工业网关 | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MH5000-82M) |
| MT5700M-CN | 模组 | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MT5700M-CN) |

这一节的说明：

- △ 「附近的基站」：烽燧读的是 H168-383 的附近基站接口，路由器没有这个接口时这一项是空的（这一节的全部型号）。
- △ 「锁频段」：4G 频段从路由器通告的列表里选。5G 锁频用 H168-383 的请求（`net/lock-freq`），只在识别时这个接口报告了 5G 部分的型号上提供（这一节的全部型号）。
- △ 「锁小区」：用 H168-383 的请求（`net/lock-freq`），只在识别时这个接口有答复的型号上提供，4G、5G 按它报告的部分分别提供；也可以只锁频点（这一节的全部型号）。
- △ 「路由器开关」：用 H168-383 的请求，只在识别时 UPnP、DMZ 和防火墙的接口都有答复的型号上提供；每个开关连同路由器报告的其他设置一起写回，只改你选的那项（这一节的全部型号）。
- △ 「路由器开关」：用 H168-383 的请求（`wlan/wlandbho`），只在识别时这个接口有答复的型号上提供（这一节的全部型号）。
- △ 「路由器开关」：用 H168-383 的编号（自动、内置、外置），只在识别时 `device/antenna_set_type` 有答复的型号上提供；有的型号页面上还有「混合」，烽燧会显示，但不发。B311-221、B312、B525s-65a 和 B618s-22d 的内置、外置编号正好相反，烽燧按它们自己的编号显示和发送（依据公开资料，未在真机上验证）（这一节的全部型号）。
- △ 「访问控制」：用 H168-383 的请求，只在识别时 Wi-Fi MAC 过滤和设备列表都有答复的型号上提供；设备列表没标出运行烽燧的那台机器时，可能断开设备的改动不发（这一节的全部型号）。
- △ 「访问控制」：识别时要读到设备列表，且路由器报告支持防火墙 MAC 过滤。总开关和 MAC 过滤开关都打开后名单才生效（这一节的全部型号）。
- — 「电池」：只有随身路由器有电池（这一节的全部型号）。
- △ 「SIM 卡」：只有状态，切换卡槽和 PIN烽燧在这里还没有做（这一节的全部型号）。
- △ 「数据设置」：只有数据漫游和清零流量统计，接入点（APN）和流量上限烽燧在这里还没有做（这一节的全部型号）。
- △ 「局域网与安全」：设备列表需提供可唯一对应的设备编号、MAC 和昵称，保存后重新读取核对（这一节的全部型号）。
- △ 「局域网与安全」：固定 IP 需要路由器同时提供 DHCP 设置、绑定表和设备列表（这一节的全部型号）。
- △ 「局域网与安全」：IP 过滤需要安全菜单、IP 规则表和设备列表，白名单、IPv6 和地址范围按路由器报告提供（这一节的全部型号）。
- △ 「局域网与安全」：域名过滤需要安全菜单、域名规则表和设备列表，按设备设置和白名单由路由器决定（这一节的全部型号）。
- △ 「局域网与安全」：端口转发需要虚拟服务器表和局域网地址设置。新增和改动要能读到保留端口，遇到 UPnP 冲突不强制覆盖（这一节的全部型号）。
- △ 「局域网与安全」：路由器报告支持显示 UPnP 映射、且 UPnP 已开启时，可在开关旁查看设备申请的端口（这一节的全部型号）。
- △ 「局域网与安全」：SIP ALG 需要开关和端口都能读到，桥接、以太网上行和未确认兼容的 IP 模式下只读（这一节的全部型号）。
- △ 「局域网与安全」：路由器明确提供系统日志菜单时按需读取，不保存日志正文（这一节的全部型号）。

<a id="brand-soyealink"></a>

## 源 Link

常见地址 `192.168.8.1`，用管理页的用户名 `admin` 和密码登录。在「烽燧设置 → 路由器」把品牌留在「自动识别」，或者选「华为（HiLink，含博纬、鼎桥、源 Link）」。

| 型号 | 形态 | 信号与流量 | 附近的基站 | 已连接设备 | 短信 | 锁频段 | 锁小区 | 重启与重拨 | 移动数据 | 路由器开关 | 访问控制 | 电池 | SIM 卡 | 飞行模式 | 网络制式与选网 | 数据设置 | USSD | 局域网与安全 | 实测反馈 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| B535-333 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B535-333) |
| B535-932 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B535-932) |
| B628-540 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+B628-540) |
| SLT869-A51 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+SLT869-A51) |
| SRT873 | 室内 CPE | ? | △ | ? | ? | △ | △ | ? | ? | △ | △ | — | △ |  | ? | △ | ? | △ | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+SRT873) |

这一节的说明：

- △ 「附近的基站」：烽燧读的是 H168-383 的附近基站接口，路由器没有这个接口时这一项是空的（这一节的全部型号）。
- △ 「锁频段」：4G 频段从路由器通告的列表里选。5G 锁频用 H168-383 的请求（`net/lock-freq`），只在识别时这个接口报告了 5G 部分的型号上提供（这一节的全部型号）。
- △ 「锁小区」：用 H168-383 的请求（`net/lock-freq`），只在识别时这个接口有答复的型号上提供，4G、5G 按它报告的部分分别提供；也可以只锁频点（这一节的全部型号）。
- △ 「路由器开关」：用 H168-383 的请求，只在识别时 UPnP、DMZ 和防火墙的接口都有答复的型号上提供；每个开关连同路由器报告的其他设置一起写回，只改你选的那项（这一节的全部型号）。
- △ 「路由器开关」：用 H168-383 的请求（`wlan/wlandbho`），只在识别时这个接口有答复的型号上提供（这一节的全部型号）。
- △ 「路由器开关」：用 H168-383 的编号（自动、内置、外置），只在识别时 `device/antenna_set_type` 有答复的型号上提供；有的型号页面上还有「混合」，烽燧会显示，但不发。B311-221、B312、B525s-65a 和 B618s-22d 的内置、外置编号正好相反，烽燧按它们自己的编号显示和发送（依据公开资料，未在真机上验证）（这一节的全部型号）。
- △ 「访问控制」：用 H168-383 的请求，只在识别时 Wi-Fi MAC 过滤和设备列表都有答复的型号上提供；设备列表没标出运行烽燧的那台机器时，可能断开设备的改动不发（这一节的全部型号）。
- △ 「访问控制」：识别时要读到设备列表，且路由器报告支持防火墙 MAC 过滤。总开关和 MAC 过滤开关都打开后名单才生效（这一节的全部型号）。
- — 「电池」：只有随身路由器有电池（这一节的全部型号）。
- △ 「SIM 卡」：只有状态，切换卡槽和 PIN烽燧在这里还没有做（这一节的全部型号）。
- △ 「数据设置」：只有数据漫游和清零流量统计，接入点（APN）和流量上限烽燧在这里还没有做（这一节的全部型号）。
- △ 「局域网与安全」：设备列表需提供可唯一对应的设备编号、MAC 和昵称，保存后重新读取核对（这一节的全部型号）。
- △ 「局域网与安全」：固定 IP 需要路由器同时提供 DHCP 设置、绑定表和设备列表（这一节的全部型号）。
- △ 「局域网与安全」：IP 过滤需要安全菜单、IP 规则表和设备列表，白名单、IPv6 和地址范围按路由器报告提供（这一节的全部型号）。
- △ 「局域网与安全」：域名过滤需要安全菜单、域名规则表和设备列表，按设备设置和白名单由路由器决定（这一节的全部型号）。
- △ 「局域网与安全」：端口转发需要虚拟服务器表和局域网地址设置。新增和改动要能读到保留端口，遇到 UPnP 冲突不强制覆盖（这一节的全部型号）。
- △ 「局域网与安全」：路由器报告支持显示 UPnP 映射、且 UPnP 已开启时，可在开关旁查看设备申请的端口（这一节的全部型号）。
- △ 「局域网与安全」：SIP ALG 需要开关和端口都能读到，桥接、以太网上行和未确认兼容的 IP 模式下只读（这一节的全部型号）。
- △ 「局域网与安全」：路由器明确提供系统日志菜单时按需读取，不保存日志正文（这一节的全部型号）。

<a id="brands"></a>

<a id="brand-zte"></a>

## 中兴

常见地址 `192.168.0.1`，只用管理密码登录（没有用户名）。在「烽燧设置 → 路由器」把品牌留在「自动识别」，或者选「中兴（zWRT 接口，G5 / U60 / U50 系列）」或「中兴（goform 网页接口）」。

| 型号 | 形态 | 接口 | 信号与流量 | 附近的基站 | 已连接设备 | 短信 | 锁频段 | 锁小区 | 重启与重拨 | 移动数据 | 路由器开关 | 访问控制 | 电池 | SIM 卡 | 飞行模式 | 网络制式与选网 | 数据设置 | USSD | 局域网与安全 | 实测反馈 |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| U60 Pro (MU5250) | 随身路由器 | zWRT · goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+U60+Pro+%28MU5250%29) |
| G5 Ultra (MC8530) | 室内 CPE | zWRT · goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+G5+Ultra+%28MC8530%29) |
| G5 Ultra (MC8531) | 室内 CPE | zWRT · goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+G5+Ultra+%28MC8531%29) |
| G5 Pro (MC8512) | 室内 CPE | zWRT · goform | ✓ | —/? | — | ? | — | ? | ? | ? |  |  | — | ✓/?/? |  | ✓/? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+G5+Pro+%28MC8512%29) |
| G5TS (MC8520) | 室内 CPE | zWRT · goform | ? | ?/— | ? | ? | ? | △ | ? | ? |  |  | — | ? |  | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+G5TS+%28MC8520%29) |
| G5F (MC7510) | 室外 CPE | zWRT · goform | ? | ?/△ | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+G5F+%28MC7510%29) |
| G5 Max (MC7520) | 室外 CPE | zWRT | ? | △ | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+G5+Max+%28MC7520%29) |
| G5 Max (MC7530CA) | 室外 CPE | zWRT | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+G5+Max+%28MC7530CA%29) |
| G5 Plus (MC7500) | 室外 CPE | zWRT | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+G5+Plus+%28MC7500%29) |
| G5 Pro (MC8532B) | 室内 CPE | zWRT | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+G5+Pro+%28MC8532B%29) |
| G5TC (MC7523) | 室内 CPE | zWRT | ? | ? | ? | ? | △ | ? | ? | ? |  |  | — | ? |  | ?/△ | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+G5TC+%28MC7523%29) |
| MC888D | 室内 CPE | zWRT · goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC888D) |
| U50 Pro (MU5120) | 随身路由器 | zWRT · goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+U50+Pro+%28MU5120%29) |
| MC8510 | 室内 CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC8510) |
| G5C | 室内 CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+G5C) |
| G5B | 室内 CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+G5B) |
| MC888 Ultra | 室内 CPE | goform | ? | ? | ? | ? | △ | △ | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC888+Ultra) |
| MC888 Pro | 室内 CPE | goform | ? | ? | ? | ? | △ | △ | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC888+Pro) |
| MC888 | 室内 CPE | goform | ? | ? | ? | ? | △ | △ | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC888) |
| MC888S | 室内 CPE | goform | ? | ? | ? | ? | △ | △ | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC888S) |
| MC8020 | 室内 CPE | goform | ? | ? | ? | ? | △ | △ | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC8020) |
| MC801A | 室内 CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC801A) |
| MC801A1 | 室内 CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC801A1) |
| MC801 | 室内 CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC801) |
| MC889 Pro | 室外 CPE | goform | ? | ? | ? | ? | △ | △ | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC889+Pro) |
| MC889A Pro | 室外 CPE | goform | ? | ? | ? | ? | △ | △ | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC889A+Pro) |
| MC889 | 室外 CPE | goform | ? | ? | ? | ? | △ | △ | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC889) |
| MC7010 | 室外 CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC7010) |
| MC7010D | 室外 CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC7010D) |
| MC8830 | 工业网关 | goform | ? | ? | ? | ? | △ | △ | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MC8830) |
| MU5001 | 随身路由器 | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MU5001) |
| MU5001A | 随身路由器 | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MU5001A) |
| MU5001U | 随身路由器 | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MU5001U) |
| MU5002 | 随身路由器 | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MU5002) |
| MU510 | 随身路由器 | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MU510) |
| U50 | 随身路由器 | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+U50) |
| U50S | 随身路由器 | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+U50S) |
| U30 Air | 随身路由器 | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+U30+Air) |
| U10S Pro | 随身路由器 | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+U10S+Pro) |
| F50 Pro | 随身路由器 | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+F50+Pro) |
| F50 | 随身路由器 | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+F50) |
| MF971R | 随身路由器 | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF971R) |
| MF935 | 随身路由器 | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF935) |
| MF920U | 随身路由器 | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | ? | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF920U) |
| MF79U | USB 上网卡 | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF79U) |
| MF297D | 室内 CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF297D) |
| MF289F | 室内 CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF289F) |
| MF286 | 室内 CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF286) |
| MF286A | 室内 CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF286A) |
| MF286C | 室内 CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF286C) |
| MF286D | 室内 CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF286D) |
| MF286R | 室内 CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF286R) |
| MF283+ | 室内 CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF283%2B) |
| MF283U | 室内 CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF283U) |
| MF253S | 室内 CPE | goform | ? | ? | ? | ? | ? | ? | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MF253S) |

这一节的说明：

- △ 「数据设置」：只有数据漫游、接入点（APN）和流量上限，清零流量统计烽燧在这里还没有做（这一节的全部型号）。
- 这类路由器只允许一个管理会话，新的登录会把网页上已登录的人登出：烽燧在运行时，每 5 秒的读取会让你在路由器自己的网页上被登出；要用路由器网页时，先在「烽燧设置 → 路由器」暂停连接（U60 Pro (MU5250)、G5 Ultra (MC8530)、G5 Ultra (MC8531)、G5 Pro (MC8512)、G5TS (MC8520)、G5F (MC7510)、G5 Max (MC7520)、G5 Max (MC7530CA)、G5 Plus (MC7500)、G5 Pro (MC8532B)、G5TC (MC7523)、MC888D 和 U50 Pro (MU5120)）。
- 解除锁小区之后，要切换一次网络制式或重启路由器，才会回到原来的小区；烽燧不会替你做（U60 Pro (MU5250)、G5 Ultra (MC8530)、G5 Ultra (MC8531)、G5 Pro (MC8512)、G5TS (MC8520)、G5F (MC7510)、G5 Max (MC7520)、G5 Max (MC7530CA)、G5 Plus (MC7500)、G5 Pro (MC8532B)、G5TC (MC7523)、MC888D 和 U50 Pro (MU5120)）。
- 让路由器扫描附近的基站时，移动数据会断开约 30 秒，扫完烽燧会把它恢复原样。做法来自一个公开项目，它说在 MC7530、G5TC、MC8512 和 MC8532B 上能用（依据公开资料，未在真机上验证；G5TS 除外）（U60 Pro (MU5250)、G5 Ultra (MC8530)、G5 Ultra (MC8531)、G5 Pro (MC8512)、G5TS (MC8520)、G5F (MC7510)、G5 Max (MC7520)、G5 Max (MC7530CA)、G5 Plus (MC7500)、G5 Pro (MC8532B)、G5TC (MC7523)、MC888D 和 U50 Pro (MU5120)）。
- 短信读写的是路由器自己的存储，存在 SIM 卡上的短信不显示（这一节的全部型号）。
- — 「电池」：只有随身路由器有电池（G5 Ultra (MC8530)、G5 Ultra (MC8531)、G5 Pro (MC8512)、G5TS (MC8520)、G5F (MC7510)、G5 Max (MC7520)、G5 Max (MC7530CA)、G5 Plus (MC7500)、G5 Pro (MC8532B)、G5TC (MC7523)、MC888D、MC8510、G5C、G5B、MC888 Ultra、MC888 Pro、MC888、MC888S、MC8020、MC801A、MC801A1、MC801、MC889 Pro、MC889A Pro、MC889、MC7010、MC7010D、MC8830、MF79U、MF297D、MF289F、MF286、MF286A、MF286C、MF286D、MF286R、MF283+、MF283U 和 MF253S）。
- △ 「附近的基站」：公开的真机记录里，让它自己扫描附近的基站什么也扫不到，还会卡住搜索运营商，重启才恢复，所以烽燧不发（G5TS (MC8520)）。
- △ 「锁小区」：4G 小区不一定锁得上，公开资料说法不一：一个项目说它的接口不接受，另一个项目在 B05 固件的真机上锁成功过；5G 小区可以锁（G5TS (MC8520)）。
- △ 「附近的基站」：公开记录里，MC7510 和 B11 固件的 MC7520 都不让网页登录的会话扫描；这时烽燧会告诉你路由器拒绝了（G5F (MC7510) 和 G5 Max (MC7520)）。
- 每改一次频段、小区或网络制式，路由器要重新连网约 20 秒；改得太密可能一直没有信号，断电重启才恢复，所以两次改动之间请多等一会儿（G5F (MC7510)）。
- △ 「附近的基站」：公开记录里，沃达丰意大利版 B11 固件拒绝附近基站的全部接口，登录后也一样；这种固件上这一项是空的，其他固件没有记录（G5 Max (MC7520)）。
- 改频段、小区或网络制式之前，路由器要多一次开发者登录：烽燧用同一个管理密码，每次会话最多登一次；5G 锁频在它上面只管 SA，公开记录里它拒绝锁 NSA 的那个接口（G5 Plus (MC7500)）。
- △ 「锁频段」：能不能锁上看固件：公开资料里 B07 能锁 4G 和 SA 的 5G 频段，锁不了 NSA 的 5G 频段；B12 和 B17 上有用户反映锁频都失败（G5TC (MC7523)）。
- △ 「网络制式与选网」：用户反映它在带 5G 的网络制式下搜不了运营商：先把网络制式切到仅 4G，再搜索（G5TC (MC7523)）。
- 锁小区要重启路由器后才生效，解除也一样；烽燧不会替你重启，所以重启前读回的是设置，断网保护自动解除小区锁后也要等重启才能生效（MC8510、G5C、G5B、MC888 Ultra、MC888 Pro、MC888、MC888S、MC8020、MC801A、MC801A1、MC801、MC889 Pro、MC889A Pro、MC889、MC7010、MC7010D、MC8830、MU5001、MU5001A、MU5001U、MU5002、MU510、U50、U50S、U30 Air、U10S Pro、F50 Pro、F50、MF971R、MF935、MF920U、MF79U、MF297D、MF289F、MF286、MF286A、MF286C、MF286D、MF286R、MF283+、MF283U 和 MF253S）。
- △ 「锁频段」、「锁小区」：锁定前，烽燧会先用同一个管理密码打开路由器的开发者选项，并在这次写入的记录里写明；被拒之后不会反复再发（MC888 Ultra、MC888 Pro、MC888、MC888S、MC8020、MC889 Pro、MC889A Pro、MC889 和 MC8830）。
- 例外：这几款锁小区可能马上生效；没生效时，切换一次网络制式或重启路由器再看（U30 Air、F50 Pro 和 F50）。

<a id="brand-pinsu"></a>

## 品速

常见地址 `192.168.0.1`，用管理页的用户名 `admin` 和密码登录。在「烽燧设置 → 路由器」把品牌留在「自动识别」，或者选「品速」。

| 型号 | 形态 | 信号与流量 | 附近的基站 | 已连接设备 | 短信 | 锁频段 | 锁小区 | 重启与重拨 | 移动数据 | 路由器开关 | 访问控制 | 电池 | SIM 卡 | 飞行模式 | 网络制式与选网 | 数据设置 | USSD | 局域网与安全 | 实测反馈 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| R200C | 室内 CPE | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | — | △ |  | △ | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+R200C) |
| R200 | 室内 CPE | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | — | △ |  | △ | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+R200) |
| R200P | 室内 CPE | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | — | △ |  | △ | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+R200P) |
| R100 | 室内 CPE | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | — | △ |  | △ | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+R100) |
| PS-R500 | 室内 CPE | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | — | △ |  | △ | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+PS-R500) |
| PS-R600 | 室内 CPE | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | — | △ |  | △ | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+PS-R600) |
| U200 | 随身路由器 | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | △ | △ |  | △ | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+U200) |
| M1 | 随身路由器 | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | △ | △ |  | △ | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+M1) |
| M200 | 随身路由器 | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | △ | △ |  | △ | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+M200) |
| M200 Pro | 随身路由器 | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | △ | △ |  | △ | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+M200+Pro) |
| PS-M50 | 随身路由器 | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | △ | △ |  | △ | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+PS-M50) |
| F10 | 随身路由器 | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | △ | △ |  | △ | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+F10) |
| Pinsu |  | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | △ | △ |  | △ | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Pinsu) |

这一节的说明：

- △ 「已连接设备」、「电池」：路由器的固件报告时才显示（这一节的全部型号）。
- △ 「重启与重拨」：先关移动数据再打开，路由器的固件要有移动数据开关。依据公开资料，未在真机上验证（这一节的全部型号）。
- △ 「移动数据」、「SIM 卡」、「数据设置」：烽燧先读路由器有没有这项设置，读不到的固件上不发任何指令（这一节的全部型号）。
- — 「电池」：只有随身路由器有电池（R200C、R200、R200P、R100、PS-R500 和 PS-R600）。
- △ 「SIM 卡」：路由器只报告卡槽 1 和 2，烽燧把 1 当作实体卡、2 当作内置卡，你的路由器可能不是这样（这一节的全部型号）。
- △ 「SIM 卡」：只有切换卡槽，状态和 PIN烽燧在这里还没有做（这一节的全部型号）。
- △ 「网络制式与选网」：只有网络制式，手动选网烽燧在这里还没有做（这一节的全部型号）。
- △ 「数据设置」：只有数据漫游，接入点（APN）、流量上限和清零流量统计烽燧在这里还没有做（这一节的全部型号）。
- 烽燧里它们的型号都叫「Pinsu」，写入开关和实测登记都按这个名字。路由器的固件报告产品名和固件版本时，首页、设备报告和「烽燧设置 → 设备」会一起显示。依据公开资料，未在真机上验证（这一节的全部型号）。
- 联网状态看固件报不报告。不报告时，锁频段或锁小区后烽燧可从主机检查联网情况，辅助判断回退；关闭检查后请手动解锁，网络制式和 SIM 卡槽也要手动改回，自愈也不会自动重拨（这一节的全部型号）。
- 每台品速路由器都按这一行算：烽燧里它们的型号都是「Pinsu」，实测报告也登记在这一行（Pinsu）。

<a id="brand-tozed"></a>

## 通则康威 / ZLT（含联通 VN007）

常见地址 `192.168.0.1`，用管理页的用户名和密码登录。在「烽燧设置 → 路由器」把品牌留在「自动识别」，或者选「通则康威 / ZLT（含联通 VN007）」或「中兴（goform 网页接口）」。

| 型号 | 形态 | 接口 | 信号与流量 | 附近的基站 | 已连接设备 | 短信 | 锁频段 | 锁小区 | 重启与重拨 | 移动数据 | 路由器开关 | 访问控制 | 电池 | SIM 卡 | 飞行模式 | 网络制式与选网 | 数据设置 | USSD | 局域网与安全 | 实测反馈 |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| VN007 | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+VN007) |
| VN007+ | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+VN007%2B) |
| VN009 | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+VN009) |
| ZLT X20 | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+X20) |
| ZLT X21 | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+X21) |
| ZLT X21G | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+X21G) |
| ZLT X25 | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+X25) |
| ZLT X28 | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+X28) |
| ZLT X28 Pro | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+X28+Pro) |
| ZLT X30 | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+X30) |
| ZLT X100 | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+X100) |
| ZLT X300M | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+X300M) |
| LT500 | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+LT500) |
| ZLT S10 | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+S10) |
| ZLT S10G | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+S10G) |
| ZLT S12 Pro | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+S12+Pro) |
| ZLT S20 | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+S20) |
| ZLT S25 | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+S25) |
| ZLT S50 | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+S50) |
| ZLT X11 | 室外 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+X11) |
| ZLT P11 | 室外 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+P11) |
| ZLT P28 | 室外 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+P28) |
| ZLT T30 | 室外 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+T30) |
| ZLT T20 | 工业网关 | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+T20) |
| MP510 | 工业网关 | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MP510) |
| ZLT M30S | 随身路由器 | 通则康威 · goform | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+M30S) |
| ZLT M60 | 随身路由器 | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+M60) |
| ZLT T10D MAX | 室内 CPE | goform | ? | ? | ? | ? | △ | △ | ? | ? |  |  | — | ? |  | ? | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ZLT+T10D+MAX) |

这一节的说明：

- △ 「短信」：能发送短信、删除收到的短信；删除发出的短信和标为已读，路由器的接口资料里没有记录，烽燧在这里不能做（除 ZLT T10D MAX 外的全部型号）。
- △ 「重启与重拨」：只有重启，重拨烽燧在这里还没有做（除 ZLT T10D MAX 外的全部型号）。
- △ 「移动数据」：烽燧先读路由器有没有这个开关，读不到的固件上不发任何指令（除 ZLT T10D MAX 外的全部型号）。
- △ 「网络制式与选网」：只有网络制式，手动选网烽燧在这里还没有做（除 ZLT T10D MAX 外的全部型号）。
- 哪些短信没读过由烽燧自己记（路由器上的未读标记烽燧改不了）（除 ZLT T10D MAX 外的全部型号）。
- 有些运营商定制固件给接口加了一层加密，烽燧连不上这样的固件（除 ZLT T10D MAX 外的全部型号）。
- △ 「锁频段」、「锁小区」：这类 4G 固件的接口资料里没有锁频段和锁小区的指令，烽燧发的是中兴 goform 页面的写法，路由器不一定接受；网络制式只能设成自动或仅 4G（ZLT T10D MAX）。
- — 「电池」：只有随身路由器有电池（ZLT T10D MAX）。
- △ 「数据设置」：只有数据漫游、接入点（APN）和流量上限，清零流量统计烽燧在这里还没有做（ZLT T10D MAX）。
- 锁小区要重启路由器后才生效，解除也一样；烽燧不会替你重启，所以重启前读回的是设置，断网保护自动解除小区锁后也要等重启才能生效（ZLT T10D MAX）。
- 短信读写的是路由器自己的存储，存在 SIM 卡上的短信不显示（ZLT T10D MAX）。
- 这是中兴芯片平台的 4G 路由器，用的是中兴接口的另一种写法（`/reqproc/`），连接时烽燧会自己认出来（ZLT T10D MAX）。

<a id="brand-fiberhome"></a>

## 烽火

常见地址 `192.168.8.1`，用管理页的用户名 `admin` 和密码登录。在「烽燧设置 → 路由器」把品牌留在「自动识别」，或者选「烽火」。

| 型号 | 形态 | 信号与流量 | 附近的基站 | 已连接设备 | 短信 | 锁频段 | 锁小区 | 重启与重拨 | 移动数据 | 路由器开关 | 访问控制 | 电池 | SIM 卡 | 飞行模式 | 网络制式与选网 | 数据设置 | USSD | 局域网与安全 | 实测反馈 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| LG6121F | 室内 CPE | ? | ? |  | △ | ? | ? | △ |  |  |  |  |  | ? | △ |  |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+LG6121F) |
| LG6151M | 室内 CPE | ? | ? |  | △ | ? | ? | △ |  |  |  |  |  | ? | △ |  |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+LG6151M) |
| LG6121 | 室内 CPE | ? | ? |  | △ | ? | ? | △ |  |  |  |  |  | ? | △ |  |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+LG6121) |
| LG522 | 室内 CPE | ? | ? |  | △ | ? | ? | △ |  |  |  |  |  | ? | △ |  |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+LG522) |
| LG6851F | 室内 CPE | △ |  |  | ?/△ | ? | ? | △ | ? |  |  |  |  | ? | △ | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+LG6851F) |

这一节的说明：

- △ 「短信」：短信走的是路由器网页自己的加密接口，烽燧用它已经登录的会话去读；路由器要求另外登录网页才给读时，这一项是空的（除 LG6851F 外的全部型号）。
- △ 「短信」：能发中文和其他文字，但正文只能是一行，并且不发送含 ` $ " \ 的正文：路由器会把正文交给命令行；删除只能整段对话一起删（除 LG6851F 外的全部型号）。
- △ 「重启与重拨」：只有重启，重拨烽燧在这里还没有做（这一节的全部型号）。
- △ 「网络制式与选网」：只有网络制式，手动选网烽燧在这里还没有做（这一节的全部型号）。
- △ 「信号与流量」：烽燧用路由器下发的令牌（用这个系列固件里固定的私钥解开）或资料里记的令牌打开路由器的加密应答；两者都打不开时，烽燧不发送密码，信号这一项是空的（LG6851F）。
- △ 「短信」：能标为已读和发送，不能删除：这类固件的接口资料里没有删除短信的写法。能发中文和其他文字，但正文只能是一行，并且不发送含 ` $ " \ 的正文（LG6851F）。
- △ 「数据设置」：只有数据漫游，接入点（APN）、流量上限和清零流量统计烽燧在这里还没有做（LG6851F）。
- 这是烽火的 Pro 系列：同一套网页接口换了路径（`/fh_api/`）和加密密钥，连接时烽燧会自己认出来。烽燧在它上面读信号（4G 和 5G 的服务小区、辅载波）、本月流量和短信，能把短信标为已读、发短信，也能锁频段、锁小区、改网络制式（包括只用 3G）、开关移动数据、数据漫游和飞行模式，还能重启。后面这八项依据公开资料，未在真机上验证。附近的基站，烽燧在它上面还没有做（LG6851F）。

<a id="brand-nradio"></a>

## 鲲鹏无限（NRadio）

常见地址 `192.168.66.1`，用管理页的用户名 `root` 和密码登录。在「烽燧设置 → 路由器」把品牌留在「自动识别」，或者选「鲲鹏无限（NRadio）」。

| 型号 | 形态 | 信号与流量 | 附近的基站 | 已连接设备 | 短信 | 锁频段 | 锁小区 | 重启与重拨 | 移动数据 | 路由器开关 | 访问控制 | 电池 | SIM 卡 | 飞行模式 | 网络制式与选网 | 数据设置 | USSD | 局域网与安全 | 实测反馈 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| C8-668GL | 室内 CPE | ? | ? | ? |  | △ | △ | ? | ? | △ |  |  |  |  | △ |  |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C8-668GL) |
| C8-660 | 室内 CPE | ? | ? | ? |  | △ | △ | ? | ? | △ |  |  |  |  | △ |  |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C8-660) |
| C8-620 | 室内 CPE | ? | ? | ? |  | △ | △ | ? | ? | △ |  |  |  |  | △ |  |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C8-620) |
| C8-520 | 室内 CPE | ? | ? | ? |  | △ | △ | ? | ? | △ |  |  |  |  | △ |  |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C8-520) |
| C8-500 | 室内 CPE | ? | ? | ? |  | △ | △ | ? | ? | △ |  |  |  |  | △ |  |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C8-500) |
| C5800-500 | 室内 CPE | ? | ? | ? |  | △ | △ | ? | ? | △ |  |  |  |  | △ |  |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C5800-500) |
| C2000 Ultra | 室内 CPE | ? | ? | ? |  | △ | △ | ? | ? | △ |  |  |  |  | △ |  |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C2000+Ultra) |
| C2000 Max | 室内 CPE | ? | ?/△ | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C2000+Max) |
| C2000 Pro | 室内 CPE | ? | ?/△ | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C2000+Pro) |
| C2000 | 室内 CPE | ? | ? | ? |  | △ | △ | ? | ? | △ |  |  |  |  | △ |  |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C2000) |
| C3000 | 工业网关 | ? | ? | ? |  | △ | △ | ? | ? | △ |  |  |  |  | △ |  |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C3000) |
| C5000 | 工业网关 | ? | ? | ? |  | △ | △ | ? | ? | △ |  |  |  |  | △ |  |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C5000) |
| C5200 | 工业网关 | ? | ? | ? |  | △ | △ | ? | ? | △ |  |  |  |  | △ |  |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C5200) |
| C9100 | 室外 CPE | ? | ? | ? |  | △ | △ | ? | ? | △ |  |  |  |  | △ |  |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+C9100) |

这一节的说明：

- △ 「锁频段」：锁 5G 频段要路由器的锁频页列出 5G 频段，或者蜂窝模组报告它的 5G 频段设置，两样都没有的型号只能锁 4G 频段（这一节的全部型号）。
- △ 「锁频段」、「锁小区」、「网络制式与选网」：锁频、锁小区和网络制式都是实验性的，在某个型号上可能不起作用：写法来自 C2000 MAX 和 C2000 Pro 的公开资料，还没有在真机上验证过。烽燧先用路由器自己设置页的写法，读回来没变再换另一种（这一节的全部型号）。
- △ 「路由器开关」：只有天线，安全开关和 Wi-Fi 7烽燧在这里还没有做（这一节的全部型号）。
- △ 「网络制式与选网」：只有网络制式，手动选网烽燧在这里还没有做（这一节的全部型号）。
- △ 「附近的基站」：只有 NROS 2 固件有让路由器自己扫描的做法，来自 C2000 MAX 的公开资料，未在真机上验证；扫描最多要等两分钟，其间移动网络可能断开（C2000 Max 和 C2000 Pro）。
- △ 「SIM 卡」：只有切换卡槽，状态和 PIN烽燧在这里还没有做（C2000 Max 和 C2000 Pro）。
- △ 「数据设置」：只有接入点（APN），数据漫游、流量上限和清零流量统计烽燧在这里还没有做（C2000 Max 和 C2000 Pro）。

<a id="brand-openwrt"></a>

## OpenWrt + 移远 / 广和通模组

常见地址 `192.168.1.1`，用管理页的用户名 `root` 和密码登录。在「烽燧设置 → 路由器」把品牌留在「自动识别」，或者选「OpenWrt + 移远 / 广和通模组」。

| 型号 | 形态 | 信号与流量 | 附近的基站 | 已连接设备 | 短信 | 锁频段 | 锁小区 | 重启与重拨 | 移动数据 | 路由器开关 | 访问控制 | 电池 | SIM 卡 | 飞行模式 | 网络制式与选网 | 数据设置 | USSD | 局域网与安全 | 实测反馈 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| Quectel RM551E-GL | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RM551E-GL) |
| Quectel RM530N-GL | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RM530N-GL) |
| Quectel RM520N-GL | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RM520N-GL) |
| Quectel RM520N-CN | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RM520N-CN) |
| Quectel RM521F-GL | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RM521F-GL) |
| Quectel RM510Q-GL | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RM510Q-GL) |
| Quectel RM505Q-AE | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RM505Q-AE) |
| Quectel RM502Q-AE | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RM502Q-AE) |
| Quectel RM502Q-GL | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RM502Q-GL) |
| Quectel RM500Q-GL | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RM500Q-GL) |
| Quectel RM500Q-AE | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RM500Q-AE) |
| Quectel RM500U-CN | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RM500U-CN) |
| Quectel RG650E | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RG650E) |
| Quectel RG650V | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RG650V) |
| Quectel RG520N-EU | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RG520N-EU) |
| Quectel RG520N-EB | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RG520N-EB) |
| Quectel RG520N-CN | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RG520N-CN) |
| Quectel RG502Q-EA | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RG502Q-EA) |
| Quectel RG501Q-EU | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RG501Q-EU) |
| Quectel RG500Q-EA | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RG500Q-EA) |
| Quectel RG500Q-CN | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RG500Q-CN) |
| Quectel RG500U-CN | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RG500U-CN) |
| Quectel RG200U-CN | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+RG200U-CN) |
| Quectel EM160R-GL | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+EM160R-GL) |
| Quectel EM12-G | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+EM12-G) |
| Quectel EC25 | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+EC25) |
| Quectel EC200U | 模组 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Quectel+EC200U) |
| Fibocom FG370 | 模组 | ? | ? | ? | ?/△ | △ | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Fibocom+FG370) |
| Fibocom FG370-NA | 模组 | ? | ? | ? | ?/△ | △ | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Fibocom+FG370-NA) |
| Fibocom FM350-GL | 模组 | ? | ? | ? | ?/△ | △ | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Fibocom+FM350-GL) |
| Fibocom FM160-CN | 模组 | ? | ? | ? | ?/△ | △ | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Fibocom+FM160-CN) |
| Fibocom FM160-EAU | 模组 | ? | ? | ? | ?/△ | △ | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Fibocom+FM160-EAU) |
| Fibocom FG160-EAU | 模组 | ? | ? | ? | ?/△ | △ | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Fibocom+FG160-EAU) |
| Fibocom FM150-AE | 模组 | ? | ? | ? | ?/△ | △ | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Fibocom+FM150-AE) |
| Fibocom FG150-AE | 模组 | ? | ? | ? | ?/△ | △ | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Fibocom+FG150-AE) |
| Fibocom FM650-CN | 模组 | ? | ? | ? | ?/△ | △ | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Fibocom+FM650-CN) |
| Fibocom L860-GL | 模组 | ? | ? | ? | ?/△ | △ | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Fibocom+L860-GL) |
| Fibocom L850-GL | 模组 | ? | ? | ? | ?/△ | △ | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Fibocom+L850-GL) |
| GL.iNet GL-X3000 | 室内 CPE | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+GL.iNet+GL-X3000) |
| GL.iNet GL-XE3000 | 随身路由器 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+GL.iNet+GL-XE3000) |
| GL.iNet GL-X750V2 | 室内 CPE | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+GL.iNet+GL-X750V2) |
| GL.iNet GL-XE300 | 随身路由器 | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+GL.iNet+GL-XE300) |
| Suncomm O1 | 室内 CPE | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Suncomm+O1) |
| Suncomm O2 | 室内 CPE | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Suncomm+O2) |
| Suncomm O8 Pro | 室内 CPE | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Suncomm+O8+Pro) |
| Kunlun CP520 | 室内 CPE | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Kunlun+CP520) |
| Kunlun OpenWrt 5G CPE | 室内 CPE | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Kunlun+OpenWrt+5G+CPE) |
| Zhilian OpenWrt 5G CPE | 室内 CPE | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Zhilian+OpenWrt+5G+CPE) |
| Trend-Link OpenWrt 5G CPE | 室内 CPE | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Trend-Link+OpenWrt+5G+CPE) |
| QWRT RM520N | 室内 CPE | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+QWRT+RM520N) |
| ROOter 5G | 室内 CPE | ? | ? | ? | ?/△ | ? | ? | △ | △ |  |  |  | △ | ? | ? | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+ROOter+5G) |

这一节的说明：

- △ 「短信」：发送短信要路由器装有 QModem；没有装的固件上，烽燧能读取和删除短信，不能发送（这一节的全部型号）。
- △ 「重启与重拨」：「重启」只重启蜂窝模组，不重启整台路由器（这一节的全部型号）。
- △ 「重启与重拨」、「移动数据」：重拨和移动数据开关用的是 QModem 自己的拨号接口，要路由器装有 QModem；没有装的固件上烽燧不发任何拨号指令（这一节的全部型号）。
- △ 「SIM 卡」：PIN 和 PUK 的剩余次数只有移远模组报告（`AT+QPINC`）；广和通模组只报告卡是否可用（这一节的全部型号）。
- △ 「SIM 卡」：只有状态和 PIN，切换卡槽烽燧在这里还没有做（这一节的全部型号）。
- △ 「数据设置」：只有接入点（APN），数据漫游、流量上限和清零流量统计烽燧在这里还没有做（这一节的全部型号）。
- 短信读的是蜂窝模组当前选用的存储（SIM 卡或模组自身）。模组一列出短信就把它记成已读，所以哪些短信没读过由烽燧自己记；模组不保存发出的短信，发件只留在烽燧里（这一节的全部型号）。
- 烽燧通过路由器的 ubus 接口给模组发 AT 指令，自己分辨移远和广和通（这一节的全部型号）。
- △ 「锁频段」：广和通模组的网络制式只能设成自动或仅 5G 独立组网（SA）（Fibocom FG370、Fibocom FG370-NA、Fibocom FM350-GL、Fibocom FM160-CN、Fibocom FM160-EAU、Fibocom FG160-EAU、Fibocom FM150-AE、Fibocom FG150-AE、Fibocom FM650-CN、Fibocom L860-GL 和 Fibocom L850-GL）。

<a id="brand-reference"></a>

## 展锐 / 高通公版方案

常见地址 `192.168.0.1`，用管理页的用户名 `admin` 和密码登录。在「烽燧设置 → 路由器」把品牌留在「自动识别」，或者选「通则康威 / ZLT（含联通 VN007）」或「品速」。

| 型号 | 形态 | 接口 | 信号与流量 | 附近的基站 | 已连接设备 | 短信 | 锁频段 | 锁小区 | 重启与重拨 | 移动数据 | 路由器开关 | 访问控制 | 电池 | SIM 卡 | 飞行模式 | 网络制式与选网 | 数据设置 | USSD | 局域网与安全 | 实测反馈 |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| UNISOC V510 mgdb | 室内 CPE | 品速 | ? |  | △ |  | ? | ? | ?/△ | △ |  |  | — | △ |  | △ | △ |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+UNISOC+V510+mgdb) |
| SRT838 | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+SRT838) |
| SRT853 | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+SRT853) |
| CPE905 | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+CPE905) |
| FNR310 | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+FNR310) |
| A50 | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+A50) |
| H80 | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+H80) |
| T1 | 室内 CPE | 通则康威 | ? | ? |  | ?/△ | ? | ? | △ | △ |  |  |  |  |  | △ |  | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+T1) |

这一节的说明：

- △ 「已连接设备」：路由器的固件报告时才显示（UNISOC V510 mgdb）。
- △ 「重启与重拨」：先关移动数据再打开，路由器的固件要有移动数据开关。依据公开资料，未在真机上验证（UNISOC V510 mgdb）。
- △ 「移动数据」、「SIM 卡」、「数据设置」：烽燧先读路由器有没有这项设置，读不到的固件上不发任何指令（UNISOC V510 mgdb）。
- — 「电池」：只有随身路由器有电池（UNISOC V510 mgdb）。
- △ 「SIM 卡」：路由器只报告卡槽 1 和 2，烽燧把 1 当作实体卡、2 当作内置卡，你的路由器可能不是这样（UNISOC V510 mgdb）。
- △ 「SIM 卡」：只有切换卡槽，状态和 PIN烽燧在这里还没有做（UNISOC V510 mgdb）。
- △ 「网络制式与选网」：只有网络制式，手动选网烽燧在这里还没有做（这一节的全部型号）。
- △ 「数据设置」：只有数据漫游，接入点（APN）、流量上限和清零流量统计烽燧在这里还没有做（UNISOC V510 mgdb）。
- 烽燧里它们的型号都叫「Pinsu」，写入开关和实测登记都按这个名字。路由器的固件报告产品名和固件版本时，首页、设备报告和「烽燧设置 → 设备」会一起显示。依据公开资料，未在真机上验证（UNISOC V510 mgdb）。
- 联网状态看固件报不报告。不报告时，锁频段或锁小区后烽燧可从主机检查联网情况，辅助判断回退；关闭检查后请手动解锁，网络制式和 SIM 卡槽也要手动改回，自愈也不会自动重拨（UNISOC V510 mgdb）。
- △ 「短信」：能发送短信、删除收到的短信；删除发出的短信和标为已读，路由器的接口资料里没有记录，烽燧在这里不能做（除 UNISOC V510 mgdb 外的全部型号）。
- △ 「重启与重拨」：只有重启，重拨烽燧在这里还没有做（除 UNISOC V510 mgdb 外的全部型号）。
- △ 「移动数据」：烽燧先读路由器有没有这个开关，读不到的固件上不发任何指令（除 UNISOC V510 mgdb 外的全部型号）。
- 哪些短信没读过由烽燧自己记（路由器上的未读标记烽燧改不了）（除 UNISOC V510 mgdb 外的全部型号）。
- 有些运营商定制固件给接口加了一层加密，烽燧连不上这样的固件（除 UNISOC V510 mgdb 外的全部型号）。
- 资料说这些机型用通则康威那套 `/cgi-bin/http.cgi` 接口，或者 `/cgi-bin/lua.cgi` 的变体；烽燧只实现了前一种（除 UNISOC V510 mgdb 外的全部型号）。

<a id="brand-dlink"></a>

## D-Link

常见地址 `192.168.0.1`，用管理页的用户名 `admin` 和密码登录。在「烽燧设置 → 路由器」把品牌留在「自动识别」，或者选「D-Link（DWR 系列 4G 路由器）」。

| 型号 | 形态 | 接口 | 信号与流量 | 附近的基站 | 已连接设备 | 短信 | 锁频段 | 锁小区 | 重启与重拨 | 移动数据 | 路由器开关 | 访问控制 | 电池 | SIM 卡 | 飞行模式 | 网络制式与选网 | 数据设置 | USSD | 局域网与安全 | 实测反馈 |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| D-Link DWR-2000M | 室内 CPE |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+D-Link+DWR-2000M) |
| D-Link DWR-2101 | 随身路由器 |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+D-Link+DWR-2101) |
| D-Link DWR-953V2 | 室内 CPE |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+D-Link+DWR-953V2) |
| D-Link DWR-960 | 室内 CPE | D-Link 网页接口 | △ |  | ? | △/? |  |  | ?/△ | △ |  |  |  | △ |  | △ | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+D-Link+DWR-960) |
| D-Link DWR-961 | 室内 CPE | D-Link 网页接口 | △ |  | ? | △/? |  |  | ?/△ | △ |  |  |  | △ |  | △ | △ | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+D-Link+DWR-961) |

这一节的说明：

- △ 「信号与流量」：只读得到 4G 服务小区的频段、频点和信号，路由器的接口不报告 PCI，也没有载波聚合的读数（D-Link DWR-960 和 D-Link DWR-961）。
- △ 「短信」：只读收件箱：路由器存的已发短信在接口资料里没有读法，烽燧发出的短信留在烽燧里（D-Link DWR-960 和 D-Link DWR-961）。
- △ 「重启与重拨」、「移动数据」：用的是管理页的「连接 / 断开」按钮：路由器设成自动拨号时，断开之后它可能自己重新连上（D-Link DWR-960 和 D-Link DWR-961）。
- △ 「SIM 卡」：只报告 SIM 卡在不在，不报告 PIN 的状态和剩余次数（D-Link DWR-960 和 D-Link DWR-961）。
- △ 「SIM 卡」：只有状态，切换卡槽和 PIN烽燧在这里还没有做（D-Link DWR-960 和 D-Link DWR-961）。
- △ 「网络制式与选网」：只有网络制式，手动选网烽燧在这里还没有做（D-Link DWR-960 和 D-Link DWR-961）。
- △ 「数据设置」：改的是路由器正在用的那一个接入点；IP 类型保持路由器原来的设置（D-Link DWR-960 和 D-Link DWR-961）。
- △ 「数据设置」：只有接入点（APN），数据漫游、流量上限和清零流量统计烽燧在这里还没有做（D-Link DWR-960 和 D-Link DWR-961）。
- 路由器同一时间只让一个人登录管理页：你登录着的时候烽燧会让位，烽燧每次读完也会注销。登录密码按路由器登录页自己的写法发送，烽燧认不出登录页的写法时不发送密码（D-Link DWR-960 和 D-Link DWR-961）。
- 资料记载这几款用 OpenWrt 的 LuCI 接口，公开资料里找不到它们读取信号的接口，烽燧还没有实现；其中 DWR-2000M 的管理页只走 HTTPS，它的蜂窝模组接口对管理账号是关着的（除 D-Link DWR-960 和 D-Link DWR-961 外的全部型号）。

<a id="brand-tplink"></a>

## TP-Link

常见地址 `192.168.1.1`，只用管理密码登录（没有用户名）。在「烽燧设置 → 路由器」把品牌留在「自动识别」，或者选「TP-Link（Archer MR / NX 系列与 Deco 5G）」。

| 型号 | 形态 | 接口 | 信号与流量 | 附近的基站 | 已连接设备 | 短信 | 锁频段 | 锁小区 | 重启与重拨 | 移动数据 | 路由器开关 | 访问控制 | 电池 | SIM 卡 | 飞行模式 | 网络制式与选网 | 数据设置 | USSD | 局域网与安全 | 实测反馈 |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| Archer NX200 | 室内 CPE | TP-Link 网页接口 | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+NX200) |
| NX510v | 室内 CPE | TP-Link 网页接口 | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+NX510v) |
| NX540v | 室内 CPE | TP-Link 网页接口 | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+NX540v) |
| Archer NX205 | 室内 CPE | TP-Link 网页接口 | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+NX205) |
| Archer NX505 | 室内 CPE | TP-Link 网页接口 | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+NX505) |
| Archer NX600 | 室内 CPE | TP-Link 网页接口 | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+NX600) |
| Archer NX200-Outdoor | 室外 CPE | TP-Link 网页接口 | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+NX200-Outdoor) |
| NE200-Outdoor | 室外 CPE | TP-Link 网页接口 | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+NE200-Outdoor) |
| Archer MX1500 | 室内 CPE | TP-Link 网页接口 | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+MX1500) |
| Archer MX700 | 室内 CPE | TP-Link 网页接口 | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+MX700) |
| MX515v | 室内 CPE | TP-Link 网页接口 | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+MX515v) |
| Archer MR550 | 室内 CPE | TP-Link 网页接口 | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+MR550) |
| Archer MR500-Outdoor | 室外 CPE | TP-Link 网页接口 | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+MR500-Outdoor) |
| M8550 | 随身路由器 | TP-Link 网页接口 | ? |  | ? | △/? | △ | △ | ? | ? | △ |  |  | △ |  | ?/△ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+M8550) |
| Deco X50-5G | 室内 CPE | TP-Link 网页接口 | △ |  | ? |  |  |  | △ |  |  |  |  | △ |  |  |  |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Deco+X50-5G) |
| TL-TR961 5G | 随身路由器 |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+TL-TR961+5G) |
| TL-XDR3020 5G | 室内 CPE |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+TL-XDR3020+5G) |
| Archer MR600 | 室内 CPE | TP-Link 网页接口 | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+MR600) |
| Archer MR402 | 室内 CPE | TP-Link 网页接口 | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+MR402) |
| Archer MR402-Outdoor | 室外 CPE | TP-Link 网页接口 | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+MR402-Outdoor) |
| Archer MR202 | 室内 CPE | TP-Link 网页接口 | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+MR202) |
| TL-MR100-Outdoor | 室外 CPE | TP-Link 网页接口 | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+TL-MR100-Outdoor) |
| TL-MR110-Outdoor | 室外 CPE | TP-Link 网页接口 | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+TL-MR110-Outdoor) |
| TL-MR101 | 室内 CPE | TP-Link 网页接口 | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+TL-MR101) |
| TL-MR108 | 室内 CPE | TP-Link 网页接口 | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+TL-MR108) |
| Archer MR400 | 室内 CPE | TP-Link 网页接口 | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+Archer+MR400) |
| TL-MR100 | 室内 CPE | TP-Link 网页接口 | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+TL-MR100) |
| TL-MR105 | 室内 CPE | TP-Link 网页接口 | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+TL-MR105) |
| TL-MR150 | 室内 CPE | TP-Link 网页接口 | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+TL-MR150) |
| TL-MR6400 | 室内 CPE | TP-Link 网页接口 | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+TL-MR6400) |
| TL-MR6500v | 室内 CPE | TP-Link 网页接口 | △ |  | ? | ? | △ | △ | ? | ? | △ |  |  | △ |  | △ | ? | ? |  | [提交报告](https://github.com/cky008/cpe-dash/issues/new?template=device-report.yml&title=Device+report%3A+TL-MR6500v) |

这一节的说明：

- △ 「短信」：只读收件箱：这种写法的接口资料里没有已发短信的读法，烽燧发出的短信留在烽燧里（Archer NX200、NX510v、NX540v、Archer NX205、Archer NX505、Archer NX600、Archer NX200-Outdoor、NE200-Outdoor、Archer MX1500、Archer MX700、MX515v、Archer MR550、Archer MR500-Outdoor 和 M8550）。
- △ 「锁频段」：频段从路由器列出的支持频段里选（4G，5G 机型还有 5G），一起写入（Archer NX200、NX510v、NX540v、Archer NX205、Archer NX505、Archer NX600、Archer NX200-Outdoor、NE200-Outdoor、Archer MX1500、Archer MX700、MX515v、Archer MR550、Archer MR500-Outdoor 和 M8550）。
- △ 「锁小区」：只有管理页带「锁小区」的固件才有（路由器管理页自己的脚本写明了有没有：TP-Link 官方模拟器里 NX540v 有）；4G 小区和 5G 独立组网（SA）小区各有一把锁，5G 非独立组网下不能锁小区；没有的固件上烽燧会拒绝并说明，不发送任何请求（Archer NX200、NX510v、NX540v、Archer NX205、Archer NX505、Archer NX600、Archer NX200-Outdoor、NE200-Outdoor、Archer MX1500、Archer MX700、MX515v、Archer MR550、Archer MR500-Outdoor 和 M8550）。
- △ 「路由器开关」：只在固件带天线切换时提供（路由器管理页自己的脚本写明了有没有：官方模拟器里 NX540v 有、Archer MR600 没有），只有内置和外置两种；管理页要重启路由器才能切换的机型上，烽燧不切换（除 Deco X50-5G、TL-TR961 5G 和 TL-XDR3020 5G 外的全部型号）。
- △ 「路由器开关」：只有天线，安全开关和 Wi-Fi 7烽燧在这里还没有做（除 Deco X50-5G、TL-TR961 5G 和 TL-XDR3020 5G 外的全部型号）。
- △ 「SIM 卡」：轮询里只报告 SIM 卡的状态（在不在、要不要 PIN）；PIN 的剩余次数在写入 PIN 之前当场读取（除 TL-TR961 5G 和 TL-XDR3020 5G 外的全部型号）。
- △ 「SIM 卡」：只有状态和 PIN，切换卡槽烽燧在这里还没有做（除 Deco X50-5G、TL-TR961 5G 和 TL-XDR3020 5G 外的全部型号）。
- △ 「网络制式与选网」：只能选路由器最近一次搜网列出的运营商：先搜网，再选（除 Deco X50-5G、TL-TR961 5G 和 TL-XDR3020 5G 外的全部型号）。
- 这是 TP-Link 较新的机型用的写法（每个请求一条 JSON），连接时烽燧会自己认出来（Archer NX200、NX510v、NX540v、Archer NX205、Archer NX505、Archer NX600、Archer NX200-Outdoor、NE200-Outdoor、Archer MX1500、Archer MX700、MX515v、Archer MR550、Archer MR500-Outdoor 和 M8550）。
- 登录和每个请求都按路由器管理页自己的方式加密。固件用的是哪一代加密，烽燧在发送密码之前从路由器给出的密钥和页面脚本里读出来，认不出时不发送密码。路由器同一时间只让一个人登录管理页：你登录着的时候烽燧会让位，登录页显示已锁定时烽燧不登录，每次读完也会注销（除 Deco X50-5G、TL-TR961 5G 和 TL-XDR3020 5G 外的全部型号）。
- △ 「信号与流量」：只读得到蜂窝模组的信号（RSRP、RSRQ、SINR、RSSI）、网络制式和已用流量：这套接口不报告频段、频点和小区，也不报告运营商名（Deco X50-5G）。
- △ 「重启与重拨」：只有重启，重拨烽燧在这里还没有做（Deco X50-5G）。
- △ 「SIM 卡」：只有状态，切换卡槽和 PIN烽燧在这里还没有做（Deco X50-5G）。
- 这是 Deco 系列自己的接口，连接时烽燧会自己认出来。它的管理页里没有短信；重启只重启带蜂窝模组的那一台主机。登录前路由器不说有没有人登录着，所以烽燧在这里没法让位（Deco X50-5G）。
- △ 「信号与流量」：读得到服务小区的信号和频段。频点、PCI 和小区号只在带「锁小区」页面的固件上、注册在 4G 时读得到（路由器自己的状态页也是这样）；载波聚合时第二个载波只报告频段（Archer MR600、Archer MR402、Archer MR402-Outdoor、Archer MR202、TL-MR100-Outdoor、TL-MR110-Outdoor、TL-MR101、TL-MR108、Archer MR400、TL-MR100、TL-MR105、TL-MR150、TL-MR6400 和 TL-MR6500v）。
- △ 「锁频段」：只能选 4G 频段。路由器的管理页只列出它搜到的频段；烽燧不做这次搜索，直接写入你选的频段（Archer MR600、Archer MR402、Archer MR402-Outdoor、Archer MR202、TL-MR100-Outdoor、TL-MR110-Outdoor、TL-MR101、TL-MR108、Archer MR400、TL-MR100、TL-MR105、TL-MR150、TL-MR6400 和 TL-MR6500v）。
- △ 「锁小区」：只有管理页带「锁小区」的固件才有（TP-Link 官方模拟器里 Archer MR600 v5 有、v3 没有），只能锁 4G 小区；没有的固件上烽燧会拒绝并说明，不发送任何请求（Archer MR600、Archer MR402、Archer MR402-Outdoor、Archer MR202、TL-MR100-Outdoor、TL-MR110-Outdoor、TL-MR101、TL-MR108、Archer MR400、TL-MR100、TL-MR105、TL-MR150、TL-MR6400 和 TL-MR6500v）。
- △ 「网络制式与选网」：有三种：4G 优先（自动）、仅 4G、仅 3G；管理页只在 SIM 卡可用时才改，烽燧也一样（Archer MR600、Archer MR402、Archer MR402-Outdoor、Archer MR202、TL-MR100-Outdoor、TL-MR110-Outdoor、TL-MR101、TL-MR108、Archer MR400、TL-MR100、TL-MR105、TL-MR150、TL-MR6400 和 TL-MR6500v）。
- v7 的管理页登录时不加密（用户名和密码用路由器的 RSA 公钥加密，请求不加密），烽燧还不会这种登录：连接时会说明原因，不发送密码；v5 和其他 MR 型号一样（TL-MR6400）。
- 这两款是 TP-Link 国内版的管理页，公开资料里找不到它读取蜂窝信号的接口，烽燧还没有实现（TL-TR961 5G 和 TL-XDR3020 5G）。
<!-- devices:end -->

## 帮忙验证你的路由器

点你的型号那一行的「提交报告」，会在 GitHub 打开一个标题已经写好的新 issue。怎么生成设备报告并提交，见[报告兼容性](other-routers.md#report)；也可以让 AI 智能体替你测试并起草报告，见[用 AI 智能体测试](other-routers.md#ai)。

报告里读到了数据的读取项，和写入记录里回读一致的写入项，登记进代码后，表里那一格就会变成 ✓。表随文档站更新；控制台里显示「已验证」，要等包含这条登记的下一个版本。
