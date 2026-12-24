---
title: 致谢
description: 烽燧为各品牌路由器做兼容时参考过的项目。
section: 帮助
order: 23
---

烽燧为各品牌的路由器做兼容时，参考了下面这些项目整理的接口资料，只取其中的事实：接口路径、参数名、取值和应答格式。每个项目参考时的提交和许可证记在开发者文档的[实现依据](https://github.com/cky008/cpe-dash/blob/main/docs/dev/sources.md)里。

## 华为

[PlayFaster](https://github.com/PlayFaster/ha-huawei-router-5g-monitor) 的真机记录提供了 H165-383 重拨和首选网络制式的依据。[Huawei-HiLink](https://github.com/AndreasAmMueller/Huawei-HiLink) 与 [huawei-e586](https://github.com/pawelpbm/huawei-e586) 记录了 SIM 和漫游状态的取值。

[adron-s/e3372h_my_webroot](https://github.com/adron-s/e3372h_my_webroot) 保存的 HiLink 管理页提供了 H165-383 读取 SIM 状态和剩余次数时使用的字段与取值依据。

感谢 [Huawei HiLink 控制台](https://github.com/vzakharchenko/huawei-hilink)记录飞行模式字段和联网状态的对应样本。

感谢 [Huawei Mobile WiFi 短信客户端](https://github.com/cyyself/HUAWEI-Mobile-WiFi-SMS-API-VB.NET)记录逐收件人的成功和失败回执。

感谢 [Salamek/huawei-lte-api](https://github.com/Salamek/huawei-lte-api)：烽燧为其他华为型号做兼容时，参考了它整理的接口与机型资料（包括网络制式、手动选网、漫游、清零流量统计与 USSD）。烽燧不包含它的代码，也不依赖它。

[kenshaw/hilink](https://github.com/kenshaw/hilink) 提供了短信提交字段与发送状态读取的另一份接口对照。

[Huawei-Hilink-API](https://github.com/if0xx/Huawei-Hilink-API) 记录了短信客户端怎样核对失败收件人列表。

[cpemanager](https://github.com/yuan-666/cpemanager) 列出了华为射频锁的读写路径。

感谢 [d-donne/mifi-control](https://github.com/d-donne/mifi-control)：烽燧为其他华为型号的纯数字的服务频段与电量百分比做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [root-secyrity/routwatch](https://github.com/root-secyrity/routwatch)：烽燧为其他华为型号的纯数字的服务频段、答了错误码之后才生效的网络制式与由频点推出的 5G 频段做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [Esi-Abolfazl/cpe-band-scan](https://github.com/Esi-Abolfazl/cpe-band-scan)：烽燧为其他华为型号的 H155-381 锁定里的频段列表、网络制式的字段与 4G 锁小区做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [ds1s1s1/Mawja](https://github.com/ds1s1s1/Mawja)：烽燧为其他华为型号的 4G + 5G 同时在线时的 5G 小区做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [fanoso/Huawei-router-Hack](https://github.com/fanoso/Huawei-router-Hack)：烽燧为其他华为型号的由频点推出的 5G 频段与带符号的信号值做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [EdouardVanbelle/huawei-e3372](https://github.com/EdouardVanbelle/huawei-e3372)：烽燧为其他华为型号的表示「没有」的 CQI 取值做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [zinen/node-red-contrib-huawei-router](https://github.com/zinen/node-red-contrib-huawei-router)：烽燧为其他华为型号的带符号的信号值做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [boychongzen18/Modem_Webui_Ori-End-Mod](https://github.com/boychongzen18/Modem_Webui_Ori-End-Mod)：烽燧为其他华为型号的以 kHz 报告的带宽与混合天线做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [tombuildsstuff/huawei-e5573-mifi-sdk-go](https://github.com/tombuildsstuff/huawei-e5573-mifi-sdk-go)：烽燧为其他华为型号的电量百分比做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [chanakalin/hilinkapi](https://github.com/chanakalin/hilinkapi)：烽燧为其他华为型号的错误码 108005 的含义做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [jinxo13/HuaweiB525Router](https://github.com/jinxo13/HuaweiB525Router)：烽燧为其他华为型号的错误码 108005 的含义做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [icjvc/Router-Setup](https://github.com/icjvc/Router-Setup)：烽燧为其他华为型号的老型号的天线编号做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [alrescha79-cmd/huawei-manager-mobile](https://github.com/alrescha79-cmd/huawei-manager-mobile)：烽燧为其他华为型号的老型号的天线编号做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [Renset/b311-221-chrome-extension](https://github.com/Renset/b311-221-chrome-extension)：烽燧为其他华为型号的 B311-221 的天线编号做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [tpoechtrager/Huawei_Tool](https://github.com/tpoechtrager/Huawei_Tool)：烽燧为其他华为型号的老型号的天线编号做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [saadsalam85/huawei-n5368x-tool](https://github.com/saadsalam85/huawei-n5368x-tool)：烽燧为其他华为型号的 N5368X 的锁小区与锁频点做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

## 中兴

感谢 [exbyte-dev/zltrouter](https://github.com/exbyte-dev/zltrouter)：烽燧为中兴 goform 接口的短信做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [paulo-correia/ZTE_API_and_Hack](https://github.com/paulo-correia/ZTE_API_and_Hack)：烽燧为中兴 goform 接口的短信做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [teixeluis/zte-lte-modem](https://github.com/teixeluis/zte-lte-modem)：烽燧为中兴 goform 接口的短信做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [tpoechtrager/ZTE-Web-Script](https://github.com/tpoechtrager/ZTE-Web-Script)：烽燧为中兴 goform 接口的锁小区与解除锁定做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [kanoqwq/UFI-TOOLS](https://github.com/kanoqwq/UFI-TOOLS)：烽燧为中兴 goform 接口的写入签名、电池、SIM 卡槽与接入点（APN）做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [zhovner/mf823-pro](https://github.com/zhovner/mf823-pro)：烽燧为中兴 goform 接口的登录结果与已连接设备做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [Damecek/zte-mce888-ultra-daemon](https://github.com/Damecek/zte-mce888-ultra-daemon)：烽燧为中兴 goform 接口的已连接设备做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [j0sp0r/ZTE-MC801-change-DNS](https://github.com/j0sp0r/ZTE-MC801-change-DNS)：烽燧为中兴 goform 接口的写入签名与 5G 频段锁的回读做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [PlayFaster/ha-zte-router-5g-monitor](https://github.com/PlayFaster/ha-zte-router-5g-monitor)：烽燧为中兴 goform 接口的写入签名、MC888 Pro 的读数与辅载波做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [ghal/MU5001-unlocker](https://github.com/ghal/MU5001-unlocker)：烽燧为中兴 goform 接口的写入签名做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [altmeme/Zte-Mc8020-js](https://github.com/altmeme/Zte-Mc8020-js)：烽燧为中兴 goform 接口的 MC8020 的频段锁与小区锁做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [ITOTI-Y/f50-cell](https://github.com/ITOTI-Y/f50-cell)：烽燧为中兴 goform 接口的 F50 的小区锁做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [zhiquanchi/u30pro-panel](https://github.com/zhiquanchi/u30pro-panel)：烽燧为中兴 goform 接口的 U30 Pro 的信号读数做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [Asunano/UFI-AXIS](https://github.com/Asunano/UFI-AXIS)：烽燧为中兴 goform 接口的 F50 系列的频段锁做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [SaikoC9/MatchiTOOL](https://github.com/SaikoC9/MatchiTOOL)：烽燧为中兴 goform 接口的 F50 系列的频段锁与小区锁做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [huyin324/F50_Pro_Monitor](https://github.com/huyin324/F50_Pro_Monitor)：烽燧为中兴 goform 接口的 F50 Pro 的信号读数做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [r3zound/ZTE-V50-MU3351-Linux](https://github.com/r3zound/ZTE-V50-MU3351-Linux)：烽燧为中兴 goform 接口的 V50 的识别做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [nieaowei/F50App](https://github.com/nieaowei/F50App)：烽燧为中兴 goform 接口的 F50 系列已锁小区的列表做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [ossianericson/netsentinel](https://github.com/ossianericson/netsentinel)：烽燧为中兴 goform 接口的辅载波做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [Cerix/zte-advanced-router-panel](https://github.com/Cerix/zte-advanced-router-panel)：烽燧为中兴 goform 接口的独立组网与非独立组网分开的 5G 频段锁、写成一个值的 5G 锁小区做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [nazriel/zetapp](https://github.com/nazriel/zetapp)：烽燧为中兴 goform 接口的 MC889 的 5G 频段锁做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [Paflis/zte-5g-ultimate-dashboard](https://github.com/Paflis/zte-5g-ultimate-dashboard)：烽燧为中兴 goform 接口的写成一个值的 5G 锁小区做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [riuzenn/zte-4g-portable-wifi-advanced-webui](https://github.com/riuzenn/zte-4g-portable-wifi-advanced-webui)：烽燧为中兴 goform 接口的 F30A 的 4G 频段锁做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [ghani-cloud/WingleManager](https://github.com/ghani-cloud/WingleManager)：烽燧为中兴 goform 接口的 4G 上网棒的 4G 频段锁做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [nowhere1975/f50-dashboard](https://github.com/nowhere1975/f50-dashboard)：烽燧为中兴 goform 接口的登录开关为 1 时密码的写法做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

烽燧核对 zWRT 锁频、邻区读取和让路由器自己扫描附近的基站时参考了 [zte-advanced-router-panel-ng](https://github.com/papatsonis/zte-advanced-router-panel-ng) 的接口记录。

[CPEPanel](https://github.com/academic-cat95/CPEPanel) 记录了中兴 G5 系列在网络信息里列出 5G 邻区的物理小区标识（PCI）和频点的顺序。

[Kajkac 的中兴集成](https://github.com/Kajkac/ZTE-MC-Home-assistant-repo) 记录了 G5 系列怎样统计 Wi-Fi 设备和读取列表的最后一页。

感谢 [MC7500 的接口记录](https://github.com/OurKode/ZTE-MC7500)说明 LTE 十进制掩码、CPU 温度单位和 MC7500 射频写入之前的开发者选项登录。

感谢 [1zun4/zte-cpe-rs](https://github.com/1zun4/zte-cpe-rs)：烽燧为中兴 zWRT 接口的短信、手动选网、锁频段、载波、联网状态与接入点做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [Stantastic/ZTE-SMS-Gateway](https://github.com/Stantastic/ZTE-SMS-Gateway)：烽燧为中兴 zWRT 接口的短信做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [jesther-ai/open-u60-pro](https://github.com/jesther-ai/open-u60-pro)：烽燧为中兴 zWRT 接口的短信、移动数据、SIM 卡、漫游、手动选网与接入点（APN）做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [KevinTan2025/ZTE-G5TS](https://github.com/KevinTan2025/ZTE-G5TS)：烽燧为中兴 zWRT 接口的移动数据开关、网络制式的名字、回到自动选网、G5TS 的 4G 锁小区，以及决定不向 G5TS 发路由器自己的基站扫描时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [maigougou/cellular-modem-monitor](https://github.com/maigougou/cellular-modem-monitor)：烽燧为中兴 zWRT 接口的5G 频段锁、网络制式的名字、回到自动选网与 MC7530CA 写入时带的请求头做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [Patryk-S-W/zte-g5-max-pro-snippet](https://github.com/Patryk-S-W/zte-g5-max-pro-snippet)：烽燧为中兴 zWRT 接口的5G 频段锁做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [scoltzero/u60pro-devui-remix](https://github.com/scoltzero/u60pro-devui-remix)：烽燧为中兴 zWRT 接口的电池读数的请求与 5G 频段锁做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [33333s/zwrt-datad](https://github.com/33333s/zwrt-datad)：烽燧为中兴 zWRT 接口的较长的 4G 载波列表做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [Zisbusy/PortableWiFi-Web](https://github.com/Zisbusy/PortableWiFi-Web)：烽燧为中兴 goform 接口的电池、SIM 卡与 PIN、漫游、套餐、固件更新、手动选网、接入点（APN）与 USSD 做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [xcfstudio/LinkUI-ZXIC](https://github.com/xcfstudio/LinkUI-ZXIC)：烽燧为中兴 goform 接口的电池与接入点（APN）做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [dklasens/MU5250-OpenUI](https://github.com/dklasens/MU5250-OpenUI)：烽燧为中兴 zWRT 接口的 SIM 卡、PIN 与流量上限做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [MavisTok/ZTE_Desktop_Status](https://github.com/MavisTok/ZTE_Desktop_Status)：烽燧为中兴 zWRT 接口的电池做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [Primovist/Scripting](https://github.com/Primovist/Scripting)：烽燧为中兴 zWRT 接口的电池做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [amenekowo/mu5250_tweaking](https://github.com/amenekowo/mu5250_tweaking)：烽燧为中兴 zWRT 接口的电池与 SIM 卡做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

## 品速

感谢 [appmocca/PocketPulse-NC03](https://github.com/appmocca/PocketPulse-NC03)：烽燧为品速路由器的读数、联网状态、5G 模式、移动数据、漫游、已连接设备与网络制式的第二种写法做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [mejmo/hass-flybox-component](https://github.com/mejmo/hass-flybox-component)：烽燧为品速路由器的读数与联网状态做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [AnLingzhi/router_r106](https://github.com/AnLingzhi/router_r106)：烽燧为品速路由器的SIM 卡槽与电池做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [tsu-nera/saru9000](https://github.com/tsu-nera/saru9000)：烽燧为品速路由器的电池做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [JmDemisana/maru-desktop-projects](https://github.com/JmDemisana/maru-desktop-projects)：烽燧为品速路由器的读数与已连接设备做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [shitalo/github-pic](https://github.com/shitalo/github-pic)：烽燧为品速路由器的服务状态与联网状态做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

## 通则康威（ZLT）

感谢 [assad2008/5g-traffic-monitoring-system](https://gitee.com/assad2008/5g-traffic-monitoring-system)：烽燧为通则康威（联通 VN007+）的短信做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [aabichou/rezo](https://github.com/aabichou/rezo)：烽燧读通则康威路由器是否联网，以及处理写入令牌、网络制式自己的那条命令和 S200、X31C 认的命令时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [mralinp/zlt-x28-openwrt](https://github.com/mralinp/zlt-x28-openwrt)：烽燧读通则康威路由器是否联网、为它做删除短信与 USSD 时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [Ariiima/ZLT-X28-Pro](https://github.com/Ariiima/ZLT-X28-Pro)：烽燧为通则康威 X28 PRO 的网络制式、频段锁的应答和被拒原因做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [ARASHz4/zlt-x28](https://github.com/ARASHz4/zlt-x28)：烽燧为通则康威路由器的网络制式、移动数据开关和被拒原因做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [SajjadSamaei/ModemBar](https://github.com/SajjadSamaei/ModemBar)：烽燧辨认通则康威路由器的登录失败与登录锁定、为 X28 PRO 的网络制式做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [mattDev0/celldeck](https://github.com/mattDev0/celldeck)：烽燧辨认通则康威路由器的登录失败、锁小区失败和运营商名称，并为它做移动数据开关时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [AbadanVpn/X28Pro-Panel](https://github.com/AbadanVpn/X28Pro-Panel)：烽燧辨认通则康威路由器的登录失败、读它的移动数据开关时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [donething/myrouter-go](https://github.com/donething/myrouter-go)：烽燧处理通则康威（联通 VN007+）重启时的空应答和登录失败时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

## 烽火

感谢 [Curtion/fiberhome-cpe-lg6121f-sms-notice](https://github.com/Curtion/fiberhome-cpe-lg6121f-sms-notice)：烽燧为烽火的短信做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [upchr/fiberhome-cpe](https://github.com/upchr/fiberhome-cpe)：烽燧为烽火的短信做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [neon9809/FiberHome-CPE-HA](https://github.com/neon9809/FiberHome-CPE-HA)：烽燧为烽火的短信和联网状态做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [kukume/fiberhome-cpe](https://github.com/kukume/fiberhome-cpe)：烽燧为烽火 Pro 系列的信号与短信做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [xxtg666/FiberHome-LG6851F-SMS-Forward](https://github.com/xxtg666/FiberHome-LG6851F-SMS-Forward)：烽燧为烽火 Pro 系列的信号与短信做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [ERDF59/Cmodem-APP](https://github.com/ERDF59/Cmodem-APP)：烽燧为烽火路由器的登录应答、锁小区与短信编码做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [0dayfa/FiberHome-Manager](https://github.com/0dayfa/FiberHome-Manager)：烽燧为烽火路由器的锁小区、辅载波与 Pro 系列的锁频段、锁小区、网络制式、飞行模式、数据漫游做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [ronglongliu/cpe-control-lan](https://github.com/ronglongliu/cpe-control-lan)：烽燧为烽火路由器的辅载波、网络制式（含 Pro 系列）与 Pro 系列的锁频段、移动数据开关、数据漫游做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [msojocs/fiberhome-LG6121F-inspection](https://github.com/msojocs/fiberhome-LG6121F-inspection)：烽燧为烽火路由器的路由器各项设置的名字做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 viacairn 在 GitHub 上公开的 LG6851F 客户端：烽燧为烽火路由器 Pro 系列的 5G 读数、联网状态、锁频段、锁小区、飞行模式、移动数据开关、短信编码和发短信做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [libo0118/fiberhome-cpe-monitor](https://github.com/libo0118/fiberhome-cpe-monitor)：烽燧为烽火 Pro 系列的发短信和重启做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 Hdyos123 在 GitHub 上公开的 LG6121F 客户端：烽燧为烽火路由器的短信编码做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

## 鲲鹏无限

感谢 [561410590/ssh-nradio-plugin-installer](https://github.com/561410590/ssh-nradio-plugin-installer)：烽燧为鲲鹏无限的已连接设备、信号、锁频、锁小区、网络制式、短信、SIM 卡切换、接入点和让路由器自己扫描附近的基站做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [afiradavizaa-hub/nradio-c2000-pro-manager](https://github.com/afiradavizaa-hub/nradio-c2000-pro-manager)：烽燧核对 C2000 Pro 的锁频、锁小区、网络制式、短信和 SIM 卡切换怎样读写时，参考了它记录的接口。烽燧不包含它的代码，也不依赖它。

感谢 [lichuanqi/ha-kunpeng-cpe](https://github.com/lichuanqi/ha-kunpeng-cpe)：烽燧核对 C2000 Pro 怎样报告信号时，参考了它记录的应答格式。烽燧不包含它的代码，也不依赖它。

## D-Link

感谢 [gammy/dwr960utils](https://github.com/gammy/dwr960utils)：烽燧为D-Link DWR 系列的登录、状态读数、短信和重启做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [Kladz-glitch/dwr960-manager](https://github.com/Kladz-glitch/dwr960-manager)：烽燧为D-Link DWR 系列的信号、已连接设备、网络制式、接入点、USSD 和移动数据做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [KamiliSebastian/SMS-Collector-D-Link-DWR-961-Webhook](https://github.com/KamiliSebastian/SMS-Collector-D-Link-DWR-961-Webhook)：烽燧为D-Link DWR-961 的登录和短信做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

## TP-Link

感谢 [AlexandrErohin/TP-Link-Archer-C6U](https://github.com/AlexandrErohin/TP-Link-Archer-C6U)：烽燧为 TP-Link Archer MR 与 NX 系列、Deco X50-5G 的登录、信号、服务小区、已连接设备（包括 Wi-Fi 关联表）、短信和 USSD 做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [fgabriel78/DigiRouterApp](https://github.com/fgabriel78/DigiRouterApp)：烽燧列出 TP-Link EasyMesh 主控上的设备时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [hertzg/jsr-monorepo](https://github.com/hertzg/jsr-monorepo)：烽燧为TP-Link Archer MR 与 NX 系列的登录步骤和请求写法做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [plewin/tp-link-modem-router](https://github.com/plewin/tp-link-modem-router)：烽燧为TP-Link Archer MR 系列的短信做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

## OpenWrt 与蜂窝模组

感谢 [FUjr/QModem](https://github.com/FUjr/QModem)：烽燧为 OpenWrt 路由器的短信发送、拨号与广和通模组的载波聚合做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [nokia-steward/moler](https://github.com/nokia-steward/moler) 与 [11Lying/fm170-webui](https://github.com/11Lying/fm170-webui)：烽燧为广和通模组锁 5G 小区做兼容时，参考了它们整理的接口资料。烽燧不包含它们的代码，也不依赖它们。

感谢 [openwrt/luci](https://github.com/openwrt/luci)：烽燧为 OpenWrt 路由器的已连接设备做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [fildunsky/luci-app-5gmodem](https://github.com/fildunsky/luci-app-5gmodem)：烽燧为广和通模组的载波聚合做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [ddimension/wwand](https://github.com/ddimension/wwand)：烽燧为 OpenWrt 蜂窝模组的FM350 的频段与温度读数做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [LianXia233/modem-pro-unified](https://github.com/LianXia233/modem-pro-unified)：烽燧为 OpenWrt 蜂窝模组的广和通模组的频段锁与信号读数做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [LianXia233/luci-app-fm350](https://github.com/LianXia233/luci-app-fm350)：烽燧为 OpenWrt 蜂窝模组的FM350 的频段锁做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [tcpqueue/immortalwrt-openfi6c-25.12](https://github.com/tcpqueue/immortalwrt-openfi6c-25.12)：烽燧为广和通模组的频段锁与锁 5G 小区做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [dr-dolomite/QManager-RM520N](https://github.com/dr-dolomite/QManager-RM520N)：烽燧为移远模组的流量计数做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [tcpqueue/quectel-rgmii-toolkit-Rust](https://github.com/tcpqueue/quectel-rgmii-toolkit-Rust)：烽燧为移远模组的流量计数做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

感谢 [asterfusion/Helium_DPU](https://github.com/asterfusion/Helium_DPU)：烽燧为移远模组的流量计数做兼容时，参考了它整理的接口资料。烽燧不包含它的代码，也不依赖它。

## 历史记录

[vnStat](https://github.com/vergoh/vnstat) 说明了怎样按数据精度分别设置保留期。

[Prometheus](https://github.com/prometheus/prometheus) 介绍了怎样提前计算常用指标。

[Grafana](https://github.com/grafana/grafana) 说明了怎样按图表宽度取点。

[nlbwmon](https://github.com/jow-/nlbwmon) 记录了按结算日分期统计流量的做法。
