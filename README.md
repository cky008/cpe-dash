<p align="center">
  <img src="web/brand/logo.svg" width="72" height="72" alt="" />
</p>

<h1 align="center">FengSui 烽燧</h1>

<p align="center">
  A self-hosted console for 5G routers. See your signal, run your router, and get SMS and alerts in one place.
</p>

<p align="center">
  <a href="https://github.com/cky008/cpe-dash/releases"><img src="https://img.shields.io/github/v/release/cky008/cpe-dash?style=flat-square&label=release" alt="Latest release" /></a>
  <a href="https://github.com/cky008/cpe-dash/actions/workflows/ci-docker.yml"><img src="https://github.com/cky008/cpe-dash/actions/workflows/ci-docker.yml/badge.svg" alt="CI" /></a>
  <a href="https://fengsui.iocky.com/en/docs/agents/"><img src="https://img.shields.io/badge/MCP-built--in_server-7C3AED?style=flat-square&logo=modelcontextprotocol&logoColor=white" alt="Built-in MCP server for AI agents" /></a>
  <a href="https://glama.ai/mcp/servers/cky008/cpe-dash"><img src="https://glama.ai/mcp/servers/cky008/cpe-dash/badges/score.svg" alt="Glama score of the MCP server" /></a>
  <img src="https://img.shields.io/badge/Docker-amd64_|_arm64-2496ED?style=flat-square&logo=docker&logoColor=white" alt="Docker amd64 and arm64" />
  <a href="https://github.com/cky008/cpe-dash/pkgs/container/cpe-dash"><img src="https://img.shields.io/badge/dynamic/regex?url=https://github.com/cky008/cpe-dash/pkgs/container/cpe-dash&search=Total%20downloads%3C%2Fspan%3E%5Cs*%3Ch3%5B%5E%3E%5D*title%3D%22(%5B%5Cd%2C%5D%2B)%22&replace=%241&style=flat-square&label=Docker%20pulls&logo=docker&logoColor=white&color=2496ED" alt="Docker pulls on GitHub Container Registry" /></a>
  <img src="https://img.shields.io/badge/runtime_deps-0-black?style=flat-square" alt="No runtime dependencies" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-PolyForm_NC_1.0.0-orange?style=flat-square" alt="PolyForm Noncommercial 1.0.0" /></a>
</p>

<p align="center">
  <a href="https://fengsui.iocky.com/en/docs/quick-start/"><b>Quick start</b></a> ·
  <a href="https://fengsui.iocky.com/en/">Documentation</a> ·
  <a href="https://cky008.github.io/fengsui-demo/">Live demo</a> ·
  <a href="https://youtu.be/Mi2CpOVdCOg">Video walkthrough</a> ·
  <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <img src="docs/screenshots/dashboard-sujian.webp" alt="The FengSui dashboard" width="100%" />
</p>

FengSui is a web console that runs on your own NAS or computer and lets you see and manage a 4G / 5G router. Hardware tests cover the Huawei H168-383 and selected features of the Huawei H165-383 and ZTE MC8512. FengSui also connects to TP-Link, D-Link and OpenWrt routers, among others. It brings what the router's own web page scatters across many screens onto one dashboard, and adds what that page lacks: history charts, alerts, Telegram notifications, SMS threads and a built-in MCP server for AI agents. Your data stays at home.

## What it does

- **Follow your signal**. See RSRP, SINR, modulation, transmit power, bands and bandwidth for 4G and 5G. The dashboard refreshes every 5 seconds.
- **Explore your data**. Compare usage by month, day or hour and check peak and average speeds. Revisit past years and save copies on demand. Choose what to record. The default keeps hourly history for 13 months and daily summaries for 5 years.
- **Band and cell locks you can undo**. Preview the bands or cell before applying a lock. See the rollback conditions under **Writes** below.
- **SMS** threads, one-click copy for verification codes and contact import. Automatically forward full incoming messages to up to five phone numbers. Messages are stored encrypted on your disk.
- **Manage connected devices**. On supported routers, block internet access or pause it on a schedule. You can also block Wi-Fi when you confirm. The device list shows which restrictions apply.
- **Alerts and Telegram**: get told when the WAN drops, the signal weakens, the router restarts or the SMS box fills up. Read and answer SMS in Telegram.
- **Works with AI agents**: a built-in MCP server lets Claude, Cursor and others read the signal and its history. What each may do, changing the router included, is what you tick for its token, the same through REST and MCP; every change also needs `confirm: true`. Give each agent a token of its own with only the permissions it needs.

It is also built not to get in the way: it steps aside when you sign in to the router's own page, it stops after one wrong password instead of locking the router, and it uses only what ships with Node.js, with no third-party runtime dependencies.

## Quick start

You need a NAS or computer that runs Docker, on the same network as the router.

```bash
mkdir -p ~/cpe-dash/data && cd ~/cpe-dash
curl -fsSLO https://github.com/cky008/cpe-dash/releases/latest/download/docker-compose.yml
curl -fsSL -o .env https://github.com/cky008/cpe-dash/releases/latest/download/env.example
chmod 600 .env && chmod 700 data
sed -i.bak "s/^DATA_ENCRYPTION_KEY=$/DATA_ENCRYPTION_KEY=$(openssl rand -hex 32)/; s/^PUID=.*/PUID=$(id -u)/; s/^PGID=.*/PGID=$(id -g)/" .env && rm .env.bak
# Edit .env: set TZ to your time zone, and keep a copy of DATA_ENCRYPTION_KEY somewhere safe
docker compose pull && docker compose up -d
until docker compose logs cpe-dash | grep "setup code"; do sleep 2; done
```

Open `http://<this machine's IP>:18384`, enter the setup code from the log and follow the steps to connect your router. The full walkthrough, including Synology's Container Manager, is in the [quick start](https://fengsui.iocky.com/en/docs/quick-start/).

> [!CAUTION]
> Do not forward port `18384` to the internet. To reach the console from outside, use a VPN such as Tailscale or an HTTPS reverse proxy; see [Security and privacy](https://fengsui.iocky.com/en/docs/security/).

## Screenshots

| SMS | Router settings |
| :---: | :---: |
| <img src="docs/screenshots/sms-ziming-en.webp" alt="SMS threads" /> | <img src="docs/screenshots/controls-chenxi.webp" alt="Router settings beside the dashboard: band and cell locks, mobile data and the other settings of the mobile network" /> |
| **Devices and access** | **On a phone** |
| <img src="docs/screenshots/topology-access.webp" alt="Connected devices and access control" /> | <img src="docs/screenshots/mobile.webp" alt="The dashboard on a phone" width="60%" /> |

You can try the rest in the [live demo](https://cky008.github.io/fengsui-demo/): every value is made up, and a reload resets it.

## Compatibility

### Verified devices

- FengSui’s protocol is verified on the Huawei H168-383 (firmware 4.4.0.1). [Report #3](https://github.com/cky008/cpe-dash/issues/3) confirms four cellular settings, and [report #999](https://github.com/cky008/cpe-dash/issues/999) the firewall list, device names, IP reservations, IP and domain filters, port forwarding and SIP ALG. Every write FengSui offers on it has been verified on a real one.
- **Huawei H165-383** · [22 features on 4.4.0.1(H1600SP1C983)](https://github.com/cky008/cpe-dash/issues/71), including SMS, LTE band locking, redial, mobile data, network mode, operator selection, data roaming, the traffic counters, device names, the firewall list, Wi-Fi lists and time rules, IP filters, port forwarding, UPnP, the antenna (automatic and internal) and the router log. On the tester’s network, SMS worked only with the router’s 5G mode set to SA. With FengSui 1.12.0, the router refused the 5G band lock and both the 4G and 5G cell locks with error `-1`, and it took the Wi-Fi 7 switches without effect. FengSui’s Wi-Fi 7 request differed from the router’s own page then and now follows the page, and a lock is now sent in two forms in turn, going by what the router reads back. Both await a retest; cell locking and Wi-Fi 7 stay available as experimental writes. IP reservations, domain filters and SIP ALG still need a test.
- **ZTE MC8512** · [4 features on BD_FLYMODEMCNMC8512V1.0.0B04](https://github.com/cky008/cpe-dash/issues/45). Signal and traffic, SIM status, network mode and the data limit. Nearby cells, connected devices and band locking still need a retest.

### Other routers and experimental writes

- **Other routers**: Other Huawei HiLink routers connect too, and so do routers from ZTE, Pinsu, Tozed (ZLT), FiberHome, NRadio, D-Link and TP-Link, and OpenWrt routers with a Quectel or Fibocom module; FengSui detects the brand automatically. Check the marks for each feature before using it.
- **Writes**: What FengSui implements for your router works straight away, writes included. This holds for every brand and model, the H168-383 too. FengSui settings → Device marks each write as verified or experimental (not yet confirmed on a real router of that model). The experimental ones need no setup: they are on by default, and you can turn each one off there. It then stays off after upgrades and restarts. While FengSui is still identifying the router, some writes are not available yet. Each request is sent once, and most writes are read back. On the H168-383, once lock rollback is on (FengSui settings → General → Self-healing, at least 3 minutes, off by default), FengSui undoes locks that leave the internet down. Experimental locks are watched for at least 3 minutes even with ordinary rollback off. During a lock watch, if WAN status is missing or down, the FengSui host makes [HTTPS connectivity checks](https://fengsui.iocky.com/en/docs/locking/#lock-check), on by default. Turn them off if the host uses another route or a VPN. Be ready to unlock manually.
- **Help verify more routers**: Device reports from the console help get more routers verified, and you can hand the console's ready-made prompt to an AI agent to run the tests and draft the report.
- **Details**: Where each brand and model stands is under [Supported devices](https://fengsui.iocky.com/en/docs/supported-devices/), how FengSui works on these routers is under [Other models and brands](https://fengsui.iocky.com/en/docs/other-routers/), and the notes on each brand's models are in the [device reference](docs/dev/device-notes.md); or see it first in the [live demo's other-model mode](https://cky008.github.io/fengsui-demo/?router=other).

## Documentation

The full documentation, with search, is on the [documentation site](https://fengsui.iocky.com/en/):

- **Get started**: [What FengSui is](https://fengsui.iocky.com/en/docs/overview/) · [Supported devices](https://fengsui.iocky.com/en/docs/supported-devices/) · [Quick start](https://fengsui.iocky.com/en/docs/quick-start/) · [Guided tour](https://fengsui.iocky.com/en/docs/tour/) · [Install and upgrade](https://fengsui.iocky.com/en/docs/install/)
- **Use FengSui**: [Dashboard](https://fengsui.iocky.com/en/docs/dashboard/) · [Band and cell locks](https://fengsui.iocky.com/en/docs/locking/) · [Router switches](https://fengsui.iocky.com/en/docs/router-switches/) · [SMS](https://fengsui.iocky.com/en/docs/sms/) · [Devices and internet access](https://fengsui.iocky.com/en/docs/devices/) · [Alerts and notifications](https://fengsui.iocky.com/en/docs/notifications/) · [AI agents (MCP)](https://fengsui.iocky.com/en/docs/agents/)
- **Understand the readings**: [Signal readings](https://fengsui.iocky.com/en/docs/signal/) · [Bands, carriers and cells](https://fengsui.iocky.com/en/docs/bands-and-cells/)
- **Manage**: [Docker Compose file](https://fengsui.iocky.com/en/docs/docker-compose/) · [Configuration](https://fengsui.iocky.com/en/docs/configuration/) · [API reference](https://fengsui.iocky.com/en/docs/api/) · [Security and privacy](https://fengsui.iocky.com/en/docs/security/) · [Backup and restore](https://fengsui.iocky.com/en/docs/backup/) · [Other models and brands](https://fengsui.iocky.com/en/docs/other-routers/) · [Architecture and protocols](https://fengsui.iocky.com/en/docs/architecture/)
- **Help**: [Troubleshooting](https://fengsui.iocky.com/en/docs/troubleshooting/) · [FAQ](https://fengsui.iocky.com/en/docs/faq/) · [Acknowledgments](https://fengsui.iocky.com/en/docs/acknowledgments/)

The developer notes (in Chinese) are in [`docs/dev/`](docs/dev/README.md): [Huawei HiLink protocol](docs/dev/protocol.md) · [Architecture and design](docs/dev/architecture.md) · [Implementation sources](docs/dev/sources.md) · [Audit record](docs/dev/audits.md) · [API contract (REST / SSE / MCP)](docs/dev/api.md) · [Device reference](docs/dev/device-notes.md) · [Logo](docs/dev/brand.md) · [Contributor licence agreement setup](docs/dev/cla.md). Changes are in the [changelog](CHANGELOG.md).

## Contributing

- Questions and ideas: [GitHub Issues](https://github.com/cky008/cpe-dash/issues)
- Development: [CONTRIBUTING.md](CONTRIBUTING.md) (no router needed: `npm run demo` simulates one)
- Security problems: report privately as described in [SECURITY.md](SECURITY.md)
- Code of conduct: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- Sponsoring: [GitHub Sponsors](https://github.com/sponsors/cky008) · [Buy Me a Coffee](https://buymeacoffee.com/iocky)

## Licence and disclaimers

- **Licence**: Source-available under the [PolyForm Noncommercial License 1.0.0](LICENSE) (free for personal and non-commercial use). Commercial use needs separate permission from the author; contributors sign a short [Contributor Licence Agreement](CLA.md) so that this permission can cover their code too. Third-party components in the build are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- **Unofficial**: FengSui is an independent project, not affiliated with or endorsed by Huawei, Synology or any carrier. All trademarks belong to their owners.
- **As is**: no warranty of any kind. Band and cell locks, reboots and blocking can leave you without internet for a while; SMS is billed by your carrier and you are responsible for what you send. Use it only on equipment and networks you are allowed to manage, and follow local law and your carrier's terms.

## Acknowledgements

The projects FengSui consulted when adding support for each brand of router are listed under [Acknowledgements](https://fengsui.iocky.com/en/docs/acknowledgments/).
