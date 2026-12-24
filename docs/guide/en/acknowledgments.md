---
title: Acknowledgments
description: The projects FengSui consulted when adding support for each brand of router.
section: Help
order: 23
---

When adding support for each brand of router, FengSui consulted the interface notes these projects collect and took facts only: endpoint paths, parameter names, values and answer formats. The commit each project was consulted at and its licence are in the developer notes' [implementation sources](https://github.com/cky008/cpe-dash/blob/main/docs/dev/sources.md).

## Huawei

The device notes from [PlayFaster](https://github.com/PlayFaster/ha-huawei-router-5g-monitor) document redial and preferred network mode on an H165-383. The status mappings in [Huawei-HiLink](https://github.com/AndreasAmMueller/Huawei-HiLink) and [huawei-e586](https://github.com/pawelpbm/huawei-e586) helped identify the SIM and roaming indicators.

The HiLink web interface preserved in [adron-s/e3372h_my_webroot](https://github.com/adron-s/e3372h_my_webroot) documents the SIM states and remaining-attempt fields used by the H165-383 reader.

The [Huawei HiLink console](https://github.com/vzakharchenko/huawei-hilink) records the flight-mode field alongside the connection state.

The [Huawei Mobile WiFi SMS client](https://github.com/cyyself/HUAWEI-Mobile-WiFi-SMS-API-VB.NET) documents per-recipient success and failure fields.

Thanks to [Salamek/huawei-lte-api](https://github.com/Salamek/huawei-lte-api): when building compatibility for other Huawei models, FengSui referenced its API and model research (including the network mode, operator selection, roaming, clearing the traffic counters and USSD). FengSui does not contain its code or depend on it.

[kenshaw/hilink](https://github.com/kenshaw/hilink) provided a second reference for the SMS submission fields and status read.

[Huawei-Hilink-API](https://github.com/if0xx/Huawei-Hilink-API) documents how its SMS client checks the failed-recipient list.

[cpemanager](https://github.com/yuan-666/cpemanager) lists the read and write paths for Huawei radio locks.

Thanks to [d-donne/mifi-control](https://github.com/d-donne/mifi-control): FengSui consulted the interface notes it collects when adding the plain band number and the battery percentage for other Huawei models. FengSui contains none of its code and does not depend on it.

Thanks to [root-secyrity/routwatch](https://github.com/root-secyrity/routwatch): FengSui consulted the interface notes it collects when adding the plain band number, a network mode that takes after an error code and the 5G band worked out from its channel for other Huawei models. FengSui contains none of its code and does not depend on it.

Thanks to [Esi-Abolfazl/cpe-band-scan](https://github.com/Esi-Abolfazl/cpe-band-scan): FengSui consulted the interface notes it collects when adding the H155-381's band list in a lock, its network mode fields and its 4G cell lock for other Huawei models. FengSui contains none of its code and does not depend on it.

Thanks to [ds1s1s1/Mawja](https://github.com/ds1s1s1/Mawja): FengSui consulted the interface notes it collects when adding the 5G cell of a 4G + 5G connection for other Huawei models. FengSui contains none of its code and does not depend on it.

Thanks to [fanoso/Huawei-router-Hack](https://github.com/fanoso/Huawei-router-Hack): FengSui consulted the interface notes it collects when adding the 5G band worked out from its channel and signal values with a sign for other Huawei models. FengSui contains none of its code and does not depend on it.

Thanks to [EdouardVanbelle/huawei-e3372](https://github.com/EdouardVanbelle/huawei-e3372): FengSui consulted the interface notes it collects when adding the CQI values that mean none for other Huawei models. FengSui contains none of its code and does not depend on it.

Thanks to [zinen/node-red-contrib-huawei-router](https://github.com/zinen/node-red-contrib-huawei-router): FengSui consulted the interface notes it collects when adding signal values with a sign for other Huawei models. FengSui contains none of its code and does not depend on it.

Thanks to [boychongzen18/Modem_Webui_Ori-End-Mod](https://github.com/boychongzen18/Modem_Webui_Ori-End-Mod): FengSui consulted the interface notes it collects when adding bandwidths reported in kHz and the mixed antenna mode for other Huawei models. FengSui contains none of its code and does not depend on it.

Thanks to [tombuildsstuff/huawei-e5573-mifi-sdk-go](https://github.com/tombuildsstuff/huawei-e5573-mifi-sdk-go): FengSui consulted the interface notes it collects when adding the battery percentage for other Huawei models. FengSui contains none of its code and does not depend on it.

Thanks to [chanakalin/hilinkapi](https://github.com/chanakalin/hilinkapi): FengSui consulted the interface notes it collects when adding the meaning of error 108005 for other Huawei models. FengSui contains none of its code and does not depend on it.

Thanks to [jinxo13/HuaweiB525Router](https://github.com/jinxo13/HuaweiB525Router): FengSui consulted the interface notes it collects when adding the meaning of error 108005 for other Huawei models. FengSui contains none of its code and does not depend on it.

Thanks to [icjvc/Router-Setup](https://github.com/icjvc/Router-Setup): FengSui consulted the interface notes it collects when adding the antenna codes of older models for other Huawei models. FengSui contains none of its code and does not depend on it.

Thanks to [alrescha79-cmd/huawei-manager-mobile](https://github.com/alrescha79-cmd/huawei-manager-mobile): FengSui consulted the interface notes it collects when adding the antenna codes of older models for other Huawei models. FengSui contains none of its code and does not depend on it.

Thanks to [Renset/b311-221-chrome-extension](https://github.com/Renset/b311-221-chrome-extension): FengSui consulted the interface notes it collects when adding the B311-221's antenna codes for other Huawei models. FengSui contains none of its code and does not depend on it.

Thanks to [tpoechtrager/Huawei_Tool](https://github.com/tpoechtrager/Huawei_Tool): FengSui consulted the interface notes it collects when adding the antenna codes of older models for other Huawei models. FengSui contains none of its code and does not depend on it.

Thanks to [saadsalam85/huawei-n5368x-tool](https://github.com/saadsalam85/huawei-n5368x-tool): FengSui consulted the interface notes it collects when adding the N5368X's cell and channel lock for other Huawei models. FengSui contains none of its code and does not depend on it.

## ZTE

Thanks to [exbyte-dev/zltrouter](https://github.com/exbyte-dev/zltrouter): FengSui consulted the interface notes it collects when adding SMS for ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [paulo-correia/ZTE_API_and_Hack](https://github.com/paulo-correia/ZTE_API_and_Hack): FengSui consulted the interface notes it collects when adding SMS for ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [teixeluis/zte-lte-modem](https://github.com/teixeluis/zte-lte-modem): FengSui consulted the interface notes it collects when adding SMS for ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [tpoechtrager/ZTE-Web-Script](https://github.com/tpoechtrager/ZTE-Web-Script): FengSui consulted the interface notes it collects when adding cell locks and unlocking for ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [kanoqwq/UFI-TOOLS](https://github.com/kanoqwq/UFI-TOOLS): FengSui consulted the interface notes it collects when adding the write signature, battery, SIM slot and access point (APN) of ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [zhovner/mf823-pro](https://github.com/zhovner/mf823-pro): FengSui consulted the interface notes it collects when adding login results and connected devices for ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [Damecek/zte-mce888-ultra-daemon](https://github.com/Damecek/zte-mce888-ultra-daemon): FengSui consulted the interface notes it collects when adding connected devices for ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [j0sp0r/ZTE-MC801-change-DNS](https://github.com/j0sp0r/ZTE-MC801-change-DNS): FengSui consulted the interface notes it collects when adding the write signature and the 5G band lock read-back for ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [PlayFaster/ha-zte-router-5g-monitor](https://github.com/PlayFaster/ha-zte-router-5g-monitor): FengSui consulted the interface notes it collects when adding the write signature, the MC888 Pro's readings and secondary carriers for ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [ghal/MU5001-unlocker](https://github.com/ghal/MU5001-unlocker): FengSui consulted the interface notes it collects when adding the write signature for ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [altmeme/Zte-Mc8020-js](https://github.com/altmeme/Zte-Mc8020-js): FengSui consulted the interface notes it collects when adding the MC8020's band and cell locks for ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [ITOTI-Y/f50-cell](https://github.com/ITOTI-Y/f50-cell): FengSui consulted the interface notes it collects when adding the F50's cell lock for ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [zhiquanchi/u30pro-panel](https://github.com/zhiquanchi/u30pro-panel): FengSui consulted the interface notes it collects when adding the U30 Pro's signal readings for ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [Asunano/UFI-AXIS](https://github.com/Asunano/UFI-AXIS): FengSui consulted the interface notes it collects when adding band locks on the F50 family for ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [SaikoC9/MatchiTOOL](https://github.com/SaikoC9/MatchiTOOL): FengSui consulted the interface notes it collects when adding band and cell locks on the F50 family for ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [huyin324/F50_Pro_Monitor](https://github.com/huyin324/F50_Pro_Monitor): FengSui consulted the interface notes it collects when adding the F50 Pro's signal readings for ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [r3zound/ZTE-V50-MU3351-Linux](https://github.com/r3zound/ZTE-V50-MU3351-Linux): FengSui consulted the interface notes it collects when adding recognising the V50 for ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [nieaowei/F50App](https://github.com/nieaowei/F50App): FengSui consulted the interface notes it collects when adding the list of locked cells on the F50 family for ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [ossianericson/netsentinel](https://github.com/ossianericson/netsentinel): FengSui consulted the interface notes it collects when adding secondary carriers for ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [Cerix/zte-advanced-router-panel](https://github.com/Cerix/zte-advanced-router-panel): FengSui consulted the interface notes it collects when adding the 5G band lock for standalone 5G and 5G beside 4G, and the 5G cell lock written as one value for ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [nazriel/zetapp](https://github.com/nazriel/zetapp): FengSui consulted the interface notes it collects when adding the MC889's 5G band lock for ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [Paflis/zte-5g-ultimate-dashboard](https://github.com/Paflis/zte-5g-ultimate-dashboard): FengSui consulted the interface notes it collects when adding the 5G cell lock written as one value for ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [riuzenn/zte-4g-portable-wifi-advanced-webui](https://github.com/riuzenn/zte-4g-portable-wifi-advanced-webui): FengSui consulted the interface notes it collects when adding the F30A's 4G band lock for ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [ghani-cloud/WingleManager](https://github.com/ghani-cloud/WingleManager): FengSui consulted the interface notes it collects when adding the 4G band lock of ZTE's 4G sticks for ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [nowhere1975/f50-dashboard](https://github.com/nowhere1975/f50-dashboard): FengSui consulted the interface notes it collects when adding the login password's form where the login switch is 1 for ZTE's goform interface. FengSui contains none of its code and does not depend on it.

FengSui used the zWRT band, neighbor and router-side cell scan interface records from [zte-advanced-router-panel-ng](https://github.com/papatsonis/zte-advanced-router-panel-ng).

[CPEPanel](https://github.com/academic-cat95/CPEPanel) documents the order of the PCI and channel in the ZTE G5 series’ list of nearby 5G cells.

[Kajkac’s ZTE integration](https://github.com/Kajkac/ZTE-MC-Home-assistant-repo) shows how the G5 series counts Wi-Fi devices and returns the last page of the list.

The [MC7500 interface notes](https://github.com/OurKode/ZTE-MC7500) document the decimal LTE band mask, CPU temperature units and the developer-options login the MC7500 asks for before a radio change.

Thanks to [1zun4/zte-cpe-rs](https://github.com/1zun4/zte-cpe-rs): FengSui consulted the interface notes it collects when adding SMS, operator selection, band locks, carriers, the connection state and access points for ZTE's zWRT interface. FengSui contains none of its code and does not depend on it.

Thanks to [Stantastic/ZTE-SMS-Gateway](https://github.com/Stantastic/ZTE-SMS-Gateway): FengSui consulted the interface notes it collects when adding SMS for ZTE's zWRT interface. FengSui contains none of its code and does not depend on it.

Thanks to [jesther-ai/open-u60-pro](https://github.com/jesther-ai/open-u60-pro): FengSui consulted the interface notes it collects when adding SMS, mobile data, the SIM card, roaming, operator selection and the access point (APN) for ZTE's zWRT interface. FengSui contains none of its code and does not depend on it.

Thanks to [KevinTan2025/ZTE-G5TS](https://github.com/KevinTan2025/ZTE-G5TS): FengSui consulted the interface notes it collects when adding the mobile data switch, the network mode's names, the way back to an automatic operator and the G5TS's 4G cell lock for ZTE's zWRT interface, and when deciding not to send the router's own cell scan to a G5TS. FengSui contains none of its code and does not depend on it.

Thanks to [maigougou/cellular-modem-monitor](https://github.com/maigougou/cellular-modem-monitor): FengSui consulted the interface notes it collects when adding the 5G band lock, the network mode's names, the way back to an automatic operator and the MC7530CA's write headers for ZTE's zWRT interface. FengSui contains none of its code and does not depend on it.

Thanks to [Patryk-S-W/zte-g5-max-pro-snippet](https://github.com/Patryk-S-W/zte-g5-max-pro-snippet): FengSui consulted the interface notes it collects when adding the 5G band lock for ZTE's zWRT interface. FengSui contains none of its code and does not depend on it.

Thanks to [scoltzero/u60pro-devui-remix](https://github.com/scoltzero/u60pro-devui-remix): FengSui consulted the interface notes it collects when adding the battery request and the 5G band lock for ZTE's zWRT interface. FengSui contains none of its code and does not depend on it.

Thanks to [33333s/zwrt-datad](https://github.com/33333s/zwrt-datad): FengSui consulted the interface notes it collects when adding the longer list of 4G carriers for ZTE's zWRT interface. FengSui contains none of its code and does not depend on it.

Thanks to [Zisbusy/PortableWiFi-Web](https://github.com/Zisbusy/PortableWiFi-Web): FengSui consulted the interface notes it collects when adding the battery, SIM card and PIN, roaming, data plan, firmware updates, operator selection, the access point (APN) and USSD of ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [xcfstudio/LinkUI-ZXIC](https://github.com/xcfstudio/LinkUI-ZXIC): FengSui consulted the interface notes it collects when adding the battery and the access point (APN) of ZTE's goform interface. FengSui contains none of its code and does not depend on it.

Thanks to [dklasens/MU5250-OpenUI](https://github.com/dklasens/MU5250-OpenUI): FengSui consulted the interface notes it collects when adding the SIM card, its PIN and the data limit of ZTE's zWRT interface. FengSui contains none of its code and does not depend on it.

Thanks to [MavisTok/ZTE_Desktop_Status](https://github.com/MavisTok/ZTE_Desktop_Status): FengSui consulted the interface notes it collects when adding the battery of ZTE's zWRT interface. FengSui contains none of its code and does not depend on it.

Thanks to [Primovist/Scripting](https://github.com/Primovist/Scripting): FengSui consulted the interface notes it collects when adding the battery of ZTE's zWRT interface. FengSui contains none of its code and does not depend on it.

Thanks to [amenekowo/mu5250_tweaking](https://github.com/amenekowo/mu5250_tweaking): FengSui consulted the interface notes it collects when adding the battery and SIM card of ZTE's zWRT interface. FengSui contains none of its code and does not depend on it.

## Pinsu

Thanks to [appmocca/PocketPulse-NC03](https://github.com/appmocca/PocketPulse-NC03): FengSui consulted the interface notes it collects when adding readings, the connection state, the 5G mode, mobile data, roaming, connected devices and the second form of the network mode for Pinsu routers. FengSui contains none of its code and does not depend on it.

Thanks to [mejmo/hass-flybox-component](https://github.com/mejmo/hass-flybox-component): FengSui consulted the interface notes it collects when adding readings and the connection state for Pinsu routers. FengSui contains none of its code and does not depend on it.

Thanks to [AnLingzhi/router_r106](https://github.com/AnLingzhi/router_r106): FengSui consulted the interface notes it collects when adding the SIM slot and the battery for Pinsu routers. FengSui contains none of its code and does not depend on it.

Thanks to [tsu-nera/saru9000](https://github.com/tsu-nera/saru9000): FengSui consulted the interface notes it collects when adding the battery for Pinsu routers. FengSui contains none of its code and does not depend on it.

Thanks to [JmDemisana/maru-desktop-projects](https://github.com/JmDemisana/maru-desktop-projects): FengSui consulted the interface notes it collects when adding readings and connected devices for Pinsu routers. FengSui contains none of its code and does not depend on it.

Thanks to [shitalo/github-pic](https://github.com/shitalo/github-pic): FengSui consulted the interface notes it collects when adding the service state and the connection state for Pinsu routers. FengSui contains none of its code and does not depend on it.

## Tozed (ZLT)

Thanks to [assad2008/5g-traffic-monitoring-system](https://gitee.com/assad2008/5g-traffic-monitoring-system): FengSui consulted the interface notes it collects when adding SMS for Tozed (China Unicom VN007+). FengSui contains none of its code and does not depend on it.

Thanks to [aabichou/rezo](https://github.com/aabichou/rezo): FengSui consulted the interface notes it collects when reading whether a Tozed router is connected, and for the write token, the network mode's own command and the commands the S200 and X31C answer to. FengSui contains none of its code and does not depend on it.

Thanks to [mralinp/zlt-x28-openwrt](https://github.com/mralinp/zlt-x28-openwrt): FengSui consulted the interface notes it collects when reading whether a Tozed router is connected, and when adding deleting SMS and USSD. FengSui contains none of its code and does not depend on it.

Thanks to [Ariiima/ZLT-X28-Pro](https://github.com/Ariiima/ZLT-X28-Pro): FengSui consulted the interface notes it collects when handling the network mode of a Tozed X28 PRO, its answers to a band lock and the reasons it gives for a refusal. FengSui contains none of its code and does not depend on it.

Thanks to [ARASHz4/zlt-x28](https://github.com/ARASHz4/zlt-x28): FengSui consulted the interface notes it collects when handling the network mode, the mobile data switch and the refusal reasons of Tozed routers. FengSui contains none of its code and does not depend on it.

Thanks to [SajjadSamaei/ModemBar](https://github.com/SajjadSamaei/ModemBar): FengSui consulted the interface notes it collects when telling a wrong password from a locked login on Tozed routers, and when handling the network mode of an X28 PRO. FengSui contains none of its code and does not depend on it.

Thanks to [mattDev0/celldeck](https://github.com/mattDev0/celldeck): FengSui consulted the interface notes it collects when recognising a refused login, a failed cell lock and the operator's name on Tozed routers, and when adding their mobile data switch. FengSui contains none of its code and does not depend on it.

Thanks to [AbadanVpn/X28Pro-Panel](https://github.com/AbadanVpn/X28Pro-Panel): FengSui consulted the interface notes it collects when recognising a refused login on Tozed routers and reading their mobile data switch. FengSui contains none of its code and does not depend on it.

Thanks to [donething/myrouter-go](https://github.com/donething/myrouter-go): FengSui consulted the interface notes it collects when handling the empty answer to a reboot and a refused login on Tozed routers (China Unicom VN007+). FengSui contains none of its code and does not depend on it.

## FiberHome

Thanks to [Curtion/fiberhome-cpe-lg6121f-sms-notice](https://github.com/Curtion/fiberhome-cpe-lg6121f-sms-notice): FengSui consulted the interface notes it collects when adding SMS for FiberHome. FengSui contains none of its code and does not depend on it.

Thanks to [upchr/fiberhome-cpe](https://github.com/upchr/fiberhome-cpe): FengSui consulted the interface notes it collects when adding SMS for FiberHome. FengSui contains none of its code and does not depend on it.

Thanks to [neon9809/FiberHome-CPE-HA](https://github.com/neon9809/FiberHome-CPE-HA): FengSui consulted the interface notes it collects when adding SMS and the connection state for FiberHome. FengSui contains none of its code and does not depend on it.

Thanks to [kukume/fiberhome-cpe](https://github.com/kukume/fiberhome-cpe): FengSui consulted the interface notes it collects when adding signal readings and SMS for FiberHome's Pro series. FengSui contains none of its code and does not depend on it.

Thanks to [xxtg666/FiberHome-LG6851F-SMS-Forward](https://github.com/xxtg666/FiberHome-LG6851F-SMS-Forward): FengSui consulted the interface notes it collects when adding signal readings and SMS for FiberHome's Pro series. FengSui contains none of its code and does not depend on it.

Thanks to [ERDF59/Cmodem-APP](https://github.com/ERDF59/Cmodem-APP): FengSui consulted the interface notes it collects when adding login answers, cell locks and the SMS encoding for FiberHome routers. FengSui contains none of its code and does not depend on it.

Thanks to [0dayfa/FiberHome-Manager](https://github.com/0dayfa/FiberHome-Manager): FengSui consulted the interface notes it collects when adding cell locks, secondary carriers and the Pro series' band and cell locks, network mode, airplane mode and data roaming for FiberHome routers. FengSui contains none of its code and does not depend on it.

Thanks to [ronglongliu/cpe-control-lan](https://github.com/ronglongliu/cpe-control-lan): FengSui consulted the interface notes it collects when adding secondary carriers, the network mode (the Pro series' too) and the Pro series' band lock, mobile data switch and data roaming for FiberHome routers. FengSui contains none of its code and does not depend on it.

Thanks to [msojocs/fiberhome-LG6121F-inspection](https://github.com/msojocs/fiberhome-LG6121F-inspection): FengSui consulted the interface notes it collects when adding the names of the router's settings for FiberHome routers. FengSui contains none of its code and does not depend on it.

Thanks to viacairn's public LG6851F client on GitHub: FengSui consulted the interface notes it collects when adding the Pro series' 5G readings, connection state, band lock, cell lock, airplane mode, mobile data switch and SMS sending, and the SMS encoding for FiberHome routers. FengSui contains none of its code and does not depend on it.

Thanks to [libo0118/fiberhome-cpe-monitor](https://github.com/libo0118/fiberhome-cpe-monitor): FengSui consulted the interface notes it collects when adding SMS sending and the restart for FiberHome's Pro series. FengSui contains none of its code and does not depend on it.

Thanks to Hdyos123's public LG6121F client on GitHub: FengSui consulted the interface notes it collects when adding the SMS encoding for FiberHome routers. FengSui contains none of its code and does not depend on it.

## NRadio

Thanks to [561410590/ssh-nradio-plugin-installer](https://github.com/561410590/ssh-nradio-plugin-installer): FengSui consulted the interface notes it collects when adding connected devices, the signal, the band and cell locks, the network mode, SMS, the SIM switch, access points and the router's own scan for nearby cells for NRadio. FengSui contains none of its code and does not depend on it.

Thanks to [afiradavizaa-hub/nradio-c2000-pro-manager](https://github.com/afiradavizaa-hub/nradio-c2000-pro-manager): FengSui consulted the interface it records when checking how the C2000 Pro reads and writes its locks, network mode, SMS and SIM switch. FengSui contains none of its code and does not depend on it.

Thanks to [lichuanqi/ha-kunpeng-cpe](https://github.com/lichuanqi/ha-kunpeng-cpe): FengSui consulted the answer format it records when checking how the C2000 Pro reports its signal. FengSui contains none of its code and does not depend on it.

## D-Link

Thanks to [gammy/dwr960utils](https://github.com/gammy/dwr960utils): FengSui consulted the interface notes it collects when adding sign-in, status readings, SMS and reboot for D-Link's DWR routers. FengSui contains none of its code and does not depend on it.

Thanks to [Kladz-glitch/dwr960-manager](https://github.com/Kladz-glitch/dwr960-manager): FengSui consulted the interface notes it collects when adding the signal, connected devices, the network mode, the access point, USSD and mobile data for D-Link's DWR routers. FengSui contains none of its code and does not depend on it.

Thanks to [KamiliSebastian/SMS-Collector-D-Link-DWR-961-Webhook](https://github.com/KamiliSebastian/SMS-Collector-D-Link-DWR-961-Webhook): FengSui consulted the interface notes it collects when adding sign-in and SMS for the D-Link DWR-961. FengSui contains none of its code and does not depend on it.

## TP-Link

Thanks to [AlexandrErohin/TP-Link-Archer-C6U](https://github.com/AlexandrErohin/TP-Link-Archer-C6U): FengSui consulted the interface notes it collects when adding sign-in, the signal, serving cells, connected devices (the Wi-Fi association tables too), SMS and USSD for TP-Link's Archer MR and NX routers and the Deco X50-5G. FengSui contains none of its code and does not depend on it.

Thanks to [fgabriel78/DigiRouterApp](https://github.com/fgabriel78/DigiRouterApp): FengSui consulted the interface notes it collects when listing the clients of TP-Link EasyMesh controllers. FengSui contains none of its code and does not depend on it.

Thanks to [hertzg/jsr-monorepo](https://github.com/hertzg/jsr-monorepo): FengSui consulted the interface notes it collects when adding the sign-in steps and request forms for TP-Link's Archer MR and NX routers. FengSui contains none of its code and does not depend on it.

Thanks to [plewin/tp-link-modem-router](https://github.com/plewin/tp-link-modem-router): FengSui consulted the interface notes it collects when adding SMS for TP-Link's Archer MR routers. FengSui contains none of its code and does not depend on it.

## OpenWrt and cellular modules

Thanks to [FUjr/QModem](https://github.com/FUjr/QModem): FengSui consulted the interface notes it collects when adding SMS sending and dialling for OpenWrt routers and carrier aggregation for Fibocom modules. FengSui contains none of its code and does not depend on it.

Thanks to [nokia-steward/moler](https://github.com/nokia-steward/moler) and [11Lying/fm170-webui](https://github.com/11Lying/fm170-webui): FengSui consulted the interface notes they collect when locking 5G cells on Fibocom modules. FengSui contains none of their code and does not depend on them.

Thanks to [openwrt/luci](https://github.com/openwrt/luci): FengSui consulted the interface notes it collects when adding connected devices for OpenWrt routers. FengSui contains none of its code and does not depend on it.

Thanks to [fildunsky/luci-app-5gmodem](https://github.com/fildunsky/luci-app-5gmodem): FengSui consulted the interface notes it collects when adding carrier aggregation for Fibocom modules. FengSui contains none of its code and does not depend on it.

Thanks to [ddimension/wwand](https://github.com/ddimension/wwand): FengSui consulted the interface notes it collects when adding the FM350's band and temperature readings for OpenWrt routers with a cellular module. FengSui contains none of its code and does not depend on it.

Thanks to [LianXia233/modem-pro-unified](https://github.com/LianXia233/modem-pro-unified): FengSui consulted the interface notes it collects when adding band locks and signal readings of Fibocom modules for OpenWrt routers with a cellular module. FengSui contains none of its code and does not depend on it.

Thanks to [LianXia233/luci-app-fm350](https://github.com/LianXia233/luci-app-fm350): FengSui consulted the interface notes it collects when adding the FM350's band lock for OpenWrt routers with a cellular module. FengSui contains none of its code and does not depend on it.

Thanks to [tcpqueue/immortalwrt-openfi6c-25.12](https://github.com/tcpqueue/immortalwrt-openfi6c-25.12): FengSui consulted the interface notes it collects when adding band locks and 5G cell locks for Fibocom modules. FengSui contains none of its code and does not depend on it.

Thanks to [dr-dolomite/QManager-RM520N](https://github.com/dr-dolomite/QManager-RM520N): FengSui consulted the interface notes it collects when adding traffic counters for Quectel modules. FengSui contains none of its code and does not depend on it.

Thanks to [tcpqueue/quectel-rgmii-toolkit-Rust](https://github.com/tcpqueue/quectel-rgmii-toolkit-Rust): FengSui consulted the interface notes it collects when adding traffic counters for Quectel modules. FengSui contains none of its code and does not depend on it.

Thanks to [asterfusion/Helium_DPU](https://github.com/asterfusion/Helium_DPU): FengSui consulted the interface notes it collects when adding traffic counters for Quectel modules. FengSui contains none of its code and does not depend on it.

## History

[vnStat](https://github.com/vergoh/vnstat) documents keeping different resolutions for different lengths of time.

[Prometheus](https://github.com/prometheus/prometheus) explains how to precompute common queries.

[Grafana](https://github.com/grafana/grafana) explains how to size a query to the chart.

[nlbwmon](https://github.com/jow-/nlbwmon) documents accounting periods that follow the billing date.
