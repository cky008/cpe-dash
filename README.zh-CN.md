<p align="center">
  <img src="web/brand/logo.svg" width="72" height="72" alt="" />
</p>

<h1 align="center">烽燧 FengSui</h1>

<p align="center">
  5G 路由器的自托管控制台：看清信号，管好路由器，短信和告警一处收。
</p>

<p align="center">
  <a href="https://github.com/cky008/cpe-dash/releases"><img src="https://img.shields.io/github/v/release/cky008/cpe-dash?style=flat-square&label=%E7%89%88%E6%9C%AC" alt="最新版本" /></a>
  <a href="https://github.com/cky008/cpe-dash/actions/workflows/ci-docker.yml"><img src="https://github.com/cky008/cpe-dash/actions/workflows/ci-docker.yml/badge.svg" alt="CI" /></a>
  <a href="https://fengsui.iocky.com/docs/agents/"><img src="https://img.shields.io/badge/MCP-%E5%86%85%E7%BD%AE%E6%9C%8D%E5%8A%A1%E5%99%A8-7C3AED?style=flat-square&logo=modelcontextprotocol&logoColor=white" alt="内置 MCP 服务器，供 AI 智能体使用" /></a>
  <a href="https://glama.ai/mcp/servers/cky008/cpe-dash"><img src="https://glama.ai/mcp/servers/cky008/cpe-dash/badges/score.svg" alt="MCP 服务器的 Glama 评分" /></a>
  <img src="https://img.shields.io/badge/Docker-amd64_|_arm64-2496ED?style=flat-square&logo=docker&logoColor=white" alt="Docker amd64 和 arm64" />
  <a href="https://github.com/cky008/cpe-dash/pkgs/container/cpe-dash"><img src="https://img.shields.io/badge/dynamic/regex?url=https://github.com/cky008/cpe-dash/pkgs/container/cpe-dash&search=Total%20downloads%3C%2Fspan%3E%5Cs*%3Ch3%5B%5E%3E%5D*title%3D%22(%5B%5Cd%2C%5D%2B)%22&replace=%241&style=flat-square&label=%E9%95%9C%E5%83%8F%E6%8B%89%E5%8F%96&logo=docker&logoColor=white&color=2496ED" alt="GitHub Container Registry 镜像拉取次数" /></a>
  <img src="https://img.shields.io/badge/%E8%BF%90%E8%A1%8C%E6%97%B6%E4%BE%9D%E8%B5%96-0-black?style=flat-square" alt="零运行时依赖" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF-PolyForm_NC_1.0.0-orange?style=flat-square" alt="PolyForm Noncommercial 1.0.0" /></a>
</p>

<p align="center">
  <a href="https://fengsui.iocky.com/docs/quick-start/"><b>快速开始</b></a> ·
  <a href="https://fengsui.iocky.com/">文档站</a> ·
  <a href="https://cky008.github.io/fengsui-demo/">在线演示</a> ·
  <a href="https://www.bilibili.com/video/BV1TXUsz9EAV/">视频教程（B 站）</a> ·
  <a href="README.md">English</a>
</p>

<p align="center">
  <img src="docs/screenshots/dashboard-sujian.webp" alt="烽燧的控制台" width="100%" />
</p>

烽燧是一个装在你自己 NAS 或电脑上的网页控制台（管理面板），用来查看和管理 4G / 5G 路由器：真机验证覆盖华为 H168-383，以及华为 H165-383 和中兴 MC8512 的部分功能。也能连接 TP-Link、D-Link 等品牌和 OpenWrt 的路由器。它把官方网页里分散的信息集中到一个页面上，再补上官方网页没有的东西：历史曲线、告警、Telegram 通知、短信会话，以及内置的 MCP 服务器（给 AI 智能体用）。数据只留在你家里。

## 它能做什么

- **看清信号**。每 5 秒刷新 RSRP、SINR、调制方式、发射功率和 4G、5G 各载波的频段与带宽。
- **数据分析与年度报告**。随时按月、日或小时查看用量、网速峰值和采样均值。按年份回看年度报告，按需保存副本。可按类别选择记录内容，默认保留 13 个月的小时记录和 5 年的每日汇总。
- **锁频锁站，可以撤回**。锁定前先预览选中的频段或小区。支持断网回退的条件见下方「写操作」。
- **短信中心**支持会话视图、验证码一键复制、导入通讯录，还能把新短信全文自动转发到最多 5 个手机号。短信加密保存在本地。
- **管理已连接设备**。支持的路由器可以给设备断外网或设定上网时段。无线设备确认时还能勾选同时禁用 Wi-Fi 接入。设备列表分别标明哪些限制正在生效。
- **告警与 Telegram**：断网、信号变差、路由器重启、短信存满时提醒你；在 Telegram 里也能收发短信。
- **交给 AI 助手**：内置 MCP 服务器，Claude、Cursor 等可以查信号、看历史；能做什么（包括改动路由器）看你给它的令牌勾了什么权限，经 REST 和 MCP 都一样；每次改动还要带 `confirm: true`。给每个智能体单独建一个令牌，只勾它需要的权限。

它也被设计成不添乱：你登录路由器官方网页时它会让开；密码错一次就停下，不会把路由器锁死；运行时只用 Node.js 自带模块，没有第三方依赖。

## 快速开始

需要一台能运行 Docker 的 NAS 或电脑，和路由器在同一个局域网里。

```bash
mkdir -p ~/cpe-dash/data && cd ~/cpe-dash
curl -fsSLO https://github.com/cky008/cpe-dash/releases/latest/download/docker-compose.yml
curl -fsSL -o .env https://github.com/cky008/cpe-dash/releases/latest/download/env.example
chmod 600 .env && chmod 700 data
sed -i.bak "s/^DATA_ENCRYPTION_KEY=$/DATA_ENCRYPTION_KEY=$(openssl rand -hex 32)/; s/^PUID=.*/PUID=$(id -u)/; s/^PGID=.*/PGID=$(id -g)/" .env && rm .env.bak
# 再编辑 .env：TZ 改成你的时区，并把 DATA_ENCRYPTION_KEY 另外保存一份
docker compose pull && docker compose up -d
until docker compose logs cpe-dash | grep "setup code"; do sleep 2; done
```

打开 `http://<这台机器的 IP>:18384`，输入日志里的设置码，按引导连上路由器。完整步骤（包括群晖图形界面）见[快速开始](https://fengsui.iocky.com/docs/quick-start/)。

> [!CAUTION]
> 不要把 `18384` 端口直接映射到公网。要在外面访问，请用 Tailscale 等 VPN 或 HTTPS 反向代理，见[安全与隐私](https://fengsui.iocky.com/docs/security/)。

## 截图

| 短信中心 | 路由器设置 |
| :---: | :---: |
| <img src="docs/screenshots/sms-suzhi.webp" alt="短信中心" /> | <img src="docs/screenshots/controls-chenxi.webp" alt="停在首页右边的「路由器设置」：锁频段、锁小区、移动数据和移动网络的其他设置" /> |
| **设备与上网管理** | **手机布局** |
| <img src="docs/screenshots/topology-access.webp" alt="已连接设备与访问控制" /> | <img src="docs/screenshots/mobile.webp" alt="手机上的控制台" width="60%" /> |

更多界面可以直接在[在线演示](https://cky008.github.io/fengsui-demo/)里点：数据全是虚构的，刷新即复原。

## 兼容性

### 已验证设备

- 华为 H168-383（固件 4.4.0.1）已通过协议验证。[报告 #3](https://github.com/cky008/cpe-dash/issues/3) 确认了 4 项蜂窝设置，[报告 #999](https://github.com/cky008/cpe-dash/issues/999) 确认了外网名单、设备改名、固定 IP、IP 过滤、域名过滤、端口转发和 SIP ALG。烽燧在它上面提供的写入都在真机上验证过。
- **华为 H165-383** · [固件 4.4.0.1(H1600SP1C983) 已验证 22 项](https://github.com/cky008/cpe-dash/issues/71)，包括短信、LTE 锁频、重拨、移动数据、网络制式、选网、数据漫游、流量统计、设备改名、外网名单、Wi-Fi 名单和上网时段、IP 过滤、端口转发、UPnP、天线（自动和内置）和路由器日志。报告人的网络上，路由器的「5G 模式」设为 SA 时短信才能收发。在烽燧 1.12.0 上，5G 锁频和 4G、5G 锁小区被路由器以错误码 `-1` 拒绝；Wi-Fi 7 的开关路由器收下了，但没有生效：当时烽燧的写法和原厂页面不一样，现在已照原厂页面改正。锁定请求现在会依次用两种写法发出，以回读为准。这两处都等复测，锁小区和 Wi-Fi 7 仍是实验性写入。固定 IP、域名过滤和 SIP ALG 还没有测过。
- **中兴 MC8512** · [固件 BD_FLYMODEMCNMC8512V1.0.0B04 已验证 4 项](https://github.com/cky008/cpe-dash/issues/45)，包括信号与流量、SIM 状态、网络制式和流量上限。邻区、已连接设备和锁频仍待复测。

### 其他路由器和实验性写入

- **其他路由器**：其他华为 HiLink 路由器，以及中兴、品速、通则康威（ZLT）、烽火、鲲鹏无限、D-Link、TP-Link 和 OpenWrt（移远 / 广和通模组）的路由器也能连上，品牌由烽燧自动识别。每项功能的实测情况见设备表。
- **写操作**：烽燧在你的路由器上实现了的功能直接可用，写操作也是。所有品牌和型号都一样，H168-383 也不例外。「烽燧设置 → 设备」里，每项写操作标着「已验证」或「实验性」（还没有在这个型号的真机上确认过）。实验性写入不用先打开：它们默认开着，你可以在那里逐项关闭，关掉的在升级和重启后仍然关着。烽燧还没识别完路由器时，有些写操作暂时不能用。每个请求只发一次，大多数写入会在写后回读核对。H168-383 开启锁频回滚后（烽燧设置 → 常规 → 自愈，最少 3 分钟，默认关闭），烽燧会在锁定引发持续断网时回退。即使没开普通回滚，实验性锁定也至少观察 3 分钟。观察期内路由器未报告联网状态或报告断网时，烽燧主机会做 [HTTPS 联网检查](https://fengsui.iocky.com/docs/locking/#lock-check)，默认开启。主机有其他出口或走 VPN 时建议关闭。请保留手动解锁的途径。
- **帮忙验证**：欢迎用控制台生成设备报告并提交，帮助验证更多路由器；也可以把控制台里现成的提示词交给 AI 智能体，让它帮你测试并起草报告。
- **详细情况**：每个品牌和型号的支持情况见[支持的设备](https://fengsui.iocky.com/docs/supported-devices/)，烽燧在这些路由器上怎样工作见[其他型号与品牌](https://fengsui.iocky.com/docs/other-routers/)，各品牌型号的资料汇总见[设备资料表](docs/dev/device-notes.md)；想先看看效果，可以打开[在线演示的「其他华为型号」模式](https://cky008.github.io/fengsui-demo/?router=other)。

## 文档

完整文档在[文档站](https://fengsui.iocky.com/)上，支持搜索：

- **开始使用**：[烽燧是什么](https://fengsui.iocky.com/docs/overview/) · [支持的设备](https://fengsui.iocky.com/docs/supported-devices/) · [快速开始](https://fengsui.iocky.com/docs/quick-start/) · [图解导览](https://fengsui.iocky.com/docs/tour/) · [安装与升级](https://fengsui.iocky.com/docs/install/)
- **使用烽燧**：[控制台](https://fengsui.iocky.com/docs/dashboard/) · [锁频与锁小区](https://fengsui.iocky.com/docs/locking/) · [路由器开关](https://fengsui.iocky.com/docs/router-switches/) · [短信](https://fengsui.iocky.com/docs/sms/) · [设备与上网管理](https://fengsui.iocky.com/docs/devices/) · [告警与通知](https://fengsui.iocky.com/docs/notifications/) · [AI 智能体（MCP）](https://fengsui.iocky.com/docs/agents/)
- **看懂数据**：[看懂信号](https://fengsui.iocky.com/docs/signal/) · [频段、载波与小区](https://fengsui.iocky.com/docs/bands-and-cells/)
- **管理**：[Docker Compose 配置](https://fengsui.iocky.com/docs/docker-compose/) · [配置参考](https://fengsui.iocky.com/docs/configuration/) · [API 参考](https://fengsui.iocky.com/docs/api/) · [安全与隐私](https://fengsui.iocky.com/docs/security/) · [备份与恢复](https://fengsui.iocky.com/docs/backup/) · [其他型号与品牌](https://fengsui.iocky.com/docs/other-routers/) · [架构与协议](https://fengsui.iocky.com/docs/architecture/)
- **帮助**：[排障](https://fengsui.iocky.com/docs/troubleshooting/) · [常见问题](https://fengsui.iocky.com/docs/faq/) · [致谢](https://fengsui.iocky.com/docs/acknowledgments/)

开发者文档在 [`docs/dev/`](docs/dev/README.md)：[华为 HiLink 协议](docs/dev/protocol.md) · [架构与设计](docs/dev/architecture.md) · [实现依据](docs/dev/sources.md) · [审计记录](docs/dev/audits.md) · [接口契约（REST / SSE / MCP）](docs/dev/api.md) · [设备资料表](docs/dev/device-notes.md) · [标志](docs/dev/brand.md) · [贡献者许可协议的签署设置](docs/dev/cla.md)。改动记录见[更新日志](CHANGELOG.md)。

## 参与

- 问题和建议：[GitHub Issues](https://github.com/cky008/cpe-dash/issues)
- 参与开发：[CONTRIBUTING.md](CONTRIBUTING.md)（不需要路由器：`npm run demo` 在本机模拟一台）
- 安全问题：按 [SECURITY.md](SECURITY.md) 私下报告
- 行为准则：[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- 赞助：[GitHub Sponsors](https://github.com/sponsors/cky008) · [Buy Me a Coffee](https://buymeacoffee.com/iocky)

## 许可与声明

- **许可**：[PolyForm Noncommercial 1.0.0](LICENSE)。个人、学习、研究等非商业用途可以免费使用和修改；商业使用需要另外取得作者授权；贡献者签有简短的[贡献者许可协议](CLA.md)，所以这样的授权也能涵盖他们的代码。构建产物包含的第三方组件见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- **非官方项目**：烽燧是独立的开源项目，与华为、群晖及任何运营商均无关联，也未获其认可。所有商标归各自所有者。
- **按现状提供**：不附带任何担保。锁频、锁小区、重启、断网等操作可能让你暂时无法上网；短信按运营商资费计费，内容由你负责。只在你有权管理的设备和网络上使用，并遵守当地法规和运营商条款。

## 致谢

烽燧为各品牌路由器做兼容时参考过的项目，列在[致谢](https://fengsui.iocky.com/docs/acknowledgments/)。

---

**本项目开放源码（PolyForm Noncommercial 1.0.0），仅供个人与非商业免费使用，严禁任何形式的商业售卖、付费代部署及商业捆绑。**
