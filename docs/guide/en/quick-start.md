---
title: Quick start
seoTitle: Quick start: install with Docker in 10 minutes
description: Install FengSui on a NAS or computer with Docker, connect your router, and view signals within 10 minutes.
section: Get started
order: 3
---

This guide uses Docker Compose. If you prefer a graphical setup on a Synology NAS, follow the [Synology Container Manager instructions](install.md#synology-container-manager).

> [![Watch Full Bars, Slow 5G? on YouTube](../../screenshots/walkthrough-en.webp)](https://youtu.be/Mi2CpOVdCOg)
>
> **[Watch on YouTube](https://youtu.be/Mi2CpOVdCOg)** · About 4 minutes
>
> - [00:17 Install with Docker](https://youtu.be/Mi2CpOVdCOg?t=17)
> - [01:12 Connect your router](https://youtu.be/Mi2CpOVdCOg?t=72)
> - [01:30 Read the signal gauges](https://youtu.be/Mi2CpOVdCOg?t=90)
> - [02:50 Preview band and cell locks](https://youtu.be/Mi2CpOVdCOg?t=170)
>
> The video uses FengSui v1.11.6 and a simulated router. Copy the commands below to install the latest release.

## Prerequisites

- A NAS or computer capable of running Docker and Docker Compose (Linux, macOS, or Windows), on either `amd64` or `arm64`.
- The router management address (usually `http://192.168.8.1` on Huawei; see [Supported devices](supported-devices.md#brands) for other brands) and administrator password. You do not choose the brand: FengSui detects it.
- This machine and the router must be on the same local network.

> [!WARNING]
> Entering the router administrator password incorrectly several consecutive times (3 on Huawei) locks the router for a period. Verify the password in your browser before giving it to FengSui.

## 1. Download configuration files

Create a directory and download `docker-compose.yml` and `.env.example` (attached to each release as `env.example`) from the latest release. They follow the newest release, so upgrading later is a pull and nothing here has to be edited:

```bash
mkdir -p ~/cpe-dash/data && cd ~/cpe-dash
curl -fsSLO https://github.com/cky008/cpe-dash/releases/latest/download/docker-compose.yml
curl -fsSL -o .env https://github.com/cky008/cpe-dash/releases/latest/download/env.example
chmod 600 .env && chmod 700 data
```

## 2. Set the encryption key

FengSui encrypts the router password, SMS messages, and settings before storing them in `data/`. Open `.env` and set `DATA_ENCRYPTION_KEY` to a sufficiently long random string:

```bash
# Generate a random key and copy it to DATA_ENCRYPTION_KEY= in .env
openssl rand -hex 32
```

> [!IMPORTANT]
> Save a backup copy of this key. If you lose it, the data in `data/` cannot be recovered.

Then set two more variables in `.env`: `TZ` (timezone, such as `Asia/Shanghai`), and `PUID` / `PGID` (the user running the container, obtained by running `id -u` and `id -g` on this machine). You can leave everything else as is for now.

## 3. Start

```bash
docker compose pull          # Download the image (no source code required)
docker compose up -d
until docker compose logs cpe-dash | grep "setup code"; do sleep 2; done
```

The logs will show a one-time **setup code** (valid for an hour; restarting the container gives a new one).

## 4. Open the console

Open `http://<this machine IP>:18384` in your browser:

1. Enter the setup code and set a login password for the console.
2. Follow the setup wizard to enter the router address, administrator username (usually `admin`), and password. FengSui tests the login first and saves only after a successful test.
3. Within seconds, the dashboard will display your signals, carriers, and traffic.

![Initial setup: enter router connection](../../screenshots/settings-router.webp)

## Next steps

- Take the [guided tour](tour.md) to name devices, explore hourly traffic and read your annual report.
- To receive SMS messages and alerts on your phone or Telegram: see [Alerts and notifications](notifications.md).
- To lock bands or cells: read [Band and cell locking](locking.md) first to learn how to avoid losing your connection.
- To access the console remotely: read [Security and privacy](security.md) first. Do not map the port directly to the public internet.
- To adjust more settings: see [Configuration reference](configuration.md); each entry of `docker-compose.yml` is explained in [Docker Compose file](docker-compose.md).
