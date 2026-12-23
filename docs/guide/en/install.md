---
title: Installation and upgrade
seoTitle: Install on a Synology NAS, Docker or Node.js
description: Install FengSui on Synology, other Docker hosts, or directly with Node.js, and how to upgrade, stop, and uninstall.
section: Get started
order: 4
---

FengSui runs as a single container, published on GitHub Container Registry (`ghcr.io/cky008/cpe-dash`), supporting `amd64` and `arm64`. Choose the method that fits your setup.

> [!NOTE]
> One router can be managed by only **one** FengSui instance: it exclusively holds the router administrator session and Telegram bot. Stop the first instance before installing a second.

## Synology Container Manager

Applies to DSM 7.2 and above.

1. **Prepare the directory**. Create `docker/cpe-dash/data` in File Station, or log in to the NAS via SSH:

   ```bash
   mkdir -p /volume1/docker/cpe-dash/data && cd /volume1/docker/cpe-dash
   curl -fsSLO https://github.com/cky008/cpe-dash/releases/latest/download/docker-compose.yml
   curl -fsSL -o .env https://github.com/cky008/cpe-dash/releases/latest/download/env.example
   chmod 600 .env && chmod 700 data
   id -u && id -g      # For example 1026 and 100; fill these into PUID / PGID in .env
   ```

2. **Edit `.env`**: Fill in `DATA_ENCRYPTION_KEY` (a random string generated with `openssl rand -hex 32`), `TZ` (such as `Asia/Shanghai`), and `PUID` / `PGID`. You will configure router and console passwords later in the web interface.
3. **Create the project**: Open "Container Manager → Project → Create", select `/volume1/docker/cpe-dash` as the path, choose "Use existing docker-compose.yml" as the source, and start the project.
4. **Find the setup code**: Once the container status changes to "Healthy", look for `setup code` in "Container → cpe-dash → Log", then follow step 4 of [Quick start](quick-start.md#4-open-the-console) to complete setup.

## Other Docker hosts

Linux, macOS (Docker Desktop or OrbStack), and Windows are all supported. The steps are the same as [Quick start](quick-start.md):

```bash
docker compose pull
docker compose up -d
```

Common commands:

```bash
docker compose logs -f cpe-dash    # View logs
docker compose restart cpe-dash    # Restart
docker compose down                # Stop: logs out of the router, saves data, exits within 10 seconds
```

## Run directly with Node.js

Suitable for anyone who wants to inspect the source code or contribute. Requires Node.js 22.12 or later.

```bash
git clone https://github.com/cky008/cpe-dash.git && cd cpe-dash
npm ci
cp .env.example .env && chmod 600 .env    # Fill in DATA_ENCRYPTION_KEY
npm run build
npm start                                  # http://<local IP>:18384
```

If you do not want to connect to a real router and only want to inspect the interface, run `npm run demo`: it simulates a router in the same process, does not read `.env`, requires no internet access, and opens `http://127.0.0.1:18484` with the login password `fengsui-demo`.

### Run as a system service (systemd)

`npm start` stops when you close the terminal, is not restarted after a crash and does not start at boot. To run FengSui for good on Linux (a Raspberry Pi or a small PC), let systemd manage it. The example assumes the source is in `/opt/cpe-dash` and `npm run build` has run. The daemon reads `.env` from its working directory, so the unit needs no `EnvironmentFile`; use the Node path that `command -v node` prints in `ExecStart`.

Save as `/etc/systemd/system/fengsui.service`:

```ini
[Unit]
Description=FengSui (cpe-dash) router console
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=fengsui
Group=fengsui
WorkingDirectory=/opt/cpe-dash
ExecStart=/usr/bin/node --enable-source-maps dist/cli.js serve
Restart=on-failure
RestartSec=10
KillSignal=SIGTERM
TimeoutStopSec=15
UMask=0077
MemoryMax=1G
NoNewPrivileges=yes
CapabilityBoundingSet=
ProtectSystem=strict
ReadWritePaths=/opt/cpe-dash/data
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictNamespaces=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
LockPersonality=yes

[Install]
WantedBy=multi-user.target
```

Do not add `MemoryDenyWriteExecute=yes`: Node's JIT needs memory that is both writable and executable. Then create a user of its own and start it:

```bash
sudo useradd --system --home /opt/cpe-dash --shell /usr/sbin/nologin fengsui
sudo mkdir -p /opt/cpe-dash/data
sudo chown -R fengsui:fengsui /opt/cpe-dash && sudo chmod 700 /opt/cpe-dash/data && sudo chmod 600 /opt/cpe-dash/.env
sudo systemctl daemon-reload && sudo systemctl enable --now fengsui
until journalctl -u fengsui | grep "setup code"; do sleep 2; done
```

`systemctl stop fengsui` sends `SIGTERM`: the daemon logs out of the router and saves its data before it exits, as in the container. The running daemon needs no `node_modules`, so after the build `npm prune --omit=dev` removes the development dependencies.

## Upgrade

Changes and manual steps for each release are documented under "Before you upgrade" in [GitHub Releases](https://github.com/cky008/cpe-dash/releases). Review them before upgrading.

You follow the newest release by default (`FENGSUI_IMAGE_TAG=latest` in `.env`), so an upgrade changes nothing there. Back up, pull, recreate the container, then run the self-check:

```bash
docker exec cpe-dash node dist/cli.js backup && \
docker compose pull && docker compose up -d && \
sleep 20 && docker exec cpe-dash node dist/cli.js doctor
```

After an upgrade, a console page you left open reloads by itself to the new version. While you are typing, have a dialog open or have something you have not saved or sent (a list, bands you ticked, a text message you wrote), it says that it is waiting and reloads when you are done.

To stay on one version, set `FENGSUI_IMAGE_TAG` to it, such as `1.9.6`, and change that line before the command above; set to `1` it stays on 1.x and never moves to 2.0. Backups are kept in `data/backups/`; see [Backup and restore](backup.md).

In the Synology web UI (edit `.env` first if you pinned a version): "Project → cpe-dash → Action → Stop", then "Start" (Container Manager pulls the version `.env` names).

## Go back to the previous version

If the new version gives you trouble:

1. Stop it: `docker compose stop cpe-dash`
2. Set `FENGSUI_IMAGE_TAG` in `.env` to the version you ran before, such as `1.9.6`, then run `docker compose pull`.
3. If `docker compose run --rm cpe-dash node dist/cli.js doctor` reports a file "written by a newer FengSui", the new version has already written it in a newer format: restore the backup made before the upgrade:
   `docker compose run --rm cpe-dash node dist/cli.js restore /app/data/backups/fengsui-backup-<time>`
4. Start it: `docker compose up -d`, then run `docker exec cpe-dash node dist/cli.js doctor`.

## Uninstall

```bash
docker compose down
rm -rf ~/cpe-dash     # Deletes all data in data/; make sure you no longer need it first
```

FengSui leaves nothing on the router. If you configured band locking, Wi-Fi blocklists, or internet access schedules, remove them in the console before uninstalling, or revert them later in the router's own web page.

## Ports and networking

| Purpose | Port | Description |
| :--- | :--- | :--- |
| Web console, API, MCP | `18384` | Change host port using `WEB_PORT` in `.env` |
| LAN beacon | `18385` (UDP) | Used only when `PEER_DISCOVERY_ENABLED` is enabled; disabled by default |

The default Docker network (bridge) is sufficient. Change compose to `network_mode: host` only if you need FengSui instances on multiple machines to discover each other, at the cost of losing container network isolation. What each entry in `docker-compose.yml` does, and common changes, are in [Docker Compose file](docker-compose.md).
