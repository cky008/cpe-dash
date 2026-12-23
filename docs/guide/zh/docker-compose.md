---
title: Docker Compose 配置
description: 示例 docker-compose.yml 的完整内容：每一项做什么、哪些可以改、怎么改，以及它和 .env 的关系。
section: 管理
order: 14
---

烽燧以 Docker Compose 项目的形式运行。仓库里的 [`docker-compose.yml`](../../../docker-compose.yml) 就是推荐配置，[快速开始](quick-start.md)和[安装与升级](install.md)下载的都是它，大多数人不需要改动。本页逐项解释它的内容。烽燧自己的设置（加密密钥、短信、通知等）写在 `.env` 里，见[配置参考](configuration.md)。

## 示例文件

下面是完整内容，和仓库里的文件一致：

```yaml
# 烽燧 FengSui (cpe-dash) — Synology DS923+ / any Docker host, also `container-compose` on macOS.
#
#   mkdir -p data && cp .env.example .env    # then set DATA_ENCRYPTION_KEY and TZ
#   docker compose up -d                       # Web console: http://<nas-ip>:18384
#
# Every line is explained in the guide: https://fengsui.iocky.com/en/docs/docker-compose/
#
# Run exactly ONE daemon per router: it owns the router's single admin slot and the Telegram bot
# token. Stop any other cpe-dash / cpe-sms instance (NAS or laptop) before starting this one.

services:
  cpe-dash:
    # The newest release: `docker compose pull` upgrades. A version such as 1.9.6 in FENGSUI_IMAGE_TAG (.env) stays
    # on it, and 1 stays below the next major version
    image: ghcr.io/cky008/cpe-dash:${FENGSUI_IMAGE_TAG:-latest}
    container_name: cpe-dash
    restart: unless-stopped
    init: true
    # Unprivileged user; set PUID/PGID to the owner of ./data and ./.env (`id -u` / `id -g` on the NAS)
    user: "${PUID:-1000}:${PGID:-1000}"
    environment:
      # Container networking: listen on every interface of the container, store state in the volume.
      # Everything else (encryption key, SMS / Telegram / alert settings) comes from the mounted .env;
      # the router connection, the console password and the tokens are set in the console.
      - TZ=${TZ:-UTC}
      - WEB_HOST=0.0.0.0
      - WEB_PORT=18384
      - STATE_FILE=/app/data/state.json
    # After editing .env: `docker compose up -d --force-recreate` (`restart` may keep the old file)
    volumes:
      - ./data:/app/data
      - ./.env:/app/.env:ro
    # BIND_ADDR in .env: the host address the console is opened on (a LAN or Tailscale IP); every interface when unset
    ports:
      - "${BIND_ADDR:-0.0.0.0}:${WEB_PORT:-18384}:18384"
    # The cross-host duplicate-daemon guard (PEER_DISCOVERY_ENABLED=true, UDP 18385 broadcast beacons,
    # off by default) needs the host network: Docker's bridge does not forward LAN broadcasts. To use
    # it, uncomment the next line and remove `ports:` above (the console is then served on port 18384
    # of the host: WEB_PORT under `environment:`, not the one in .env).
    # network_mode: host
    read_only: true
    tmpfs:
      - /tmp
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    # Bounds for a runaway process, far above normal use, so it cannot starve the NAS
    mem_limit: 1g
    # Synology DSM kernels have no pids cgroup, so Docker would drop this with a warning on every
    # start; on other Linux hosts, uncomment it as a second bound
    # pids_limit: 256
    # SIGTERM → queued requests 503, in-flight CPE session logs out, encrypted stores flush (< 10 s)
    stop_grace_period: 15s
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
```

## 和 .env 的关系

`docker-compose.yml` 旁边的 `.env` 有两个用途：

1. **给 Compose 填变量**。Compose 启动项目时读取项目目录里的 `.env`，替换文件里的 `${…}` [[Docker：在 Compose 文件中使用变量插值](https://docs.docker.com/compose/how-tos/environment-variables/variable-interpolation/)]。这个文件只用到四个变量：`TZ`、`WEB_PORT`、`PUID`、`PGID`。`${TZ:-UTC}` 的意思是：`.env` 里的 `TZ` 有值就用它，否则用 `UTC`。
2. **给烽燧读设置**。同一个文件以只读方式挂进容器，成为 `/app/.env`，烽燧启动时从这里读取设置。

`environment:` 下的几项以环境变量的形式传进容器。同一个设置在 `.env` 和环境变量里都有时，烽燧以环境变量为准。所以 `.env` 里的 `WEB_HOST`、`WEB_PORT`、`STATE_FILE` 在容器里不起作用；`.env` 的 `WEB_PORT` 只决定宿主机上的端口（见下文 `ports`）。

## 逐项说明

### 镜像与容器

| 项 | 作用 |
| :--- | :--- |
| `image` | 使用的镜像。`ghcr.io/cky008/cpe-dash` 同时提供 amd64 和 arm64 两种架构。标签取自 `.env` 的 `FENGSUI_IMAGE_TAG`，没写时是 `latest`：最新发布版。写成 `1.9.6` 这样的版本号就固定在这个版本，见下文「固定版本」 |
| `container_name` | 容器名固定为 `cpe-dash`，日志和命令里都用这个名字。同一台主机上不会再建出第二个同名容器 |
| `restart: unless-stopped` | 进程退出或 NAS 重启后自动启动；你手动停止以后不再自动启动 [[Docker：定义服务](https://docs.docker.com/reference/compose-file/services/#restart)] |
| `init: true` | 在容器里运行一个很小的初始化进程（PID 1），负责转发停止信号、回收子进程 [[Docker：定义服务](https://docs.docker.com/reference/compose-file/services/#init)]，让烽燧收到停止信号后能按下文 `stop_grace_period` 说的步骤退出 |
| `user` | 运行烽燧的用户和组（UID:GID），默认 `1000:1000`。要和 `data/`、`.env` 的属主一致，否则容器读不到 `.env`、写不了 `data/`。群晖上用 SSH 执行 `id -u` 和 `id -g` 查看（常见是 `1026` 和 `100`），填进 `.env` 的 `PUID` / `PGID` |

### 环境变量（`environment`）

| 项 | 作用 |
| :--- | :--- |
| `TZ=${TZ:-UTC}` | 时区，取自 `.env` 的 `TZ`。影响日志时间和发出短信的时间戳，应该和路由器所在地一致 |
| `WEB_HOST=0.0.0.0` | 在容器的所有网络接口上监听，端口映射才能生效。不要改 |
| `WEB_PORT=18384` | 容器里的监听端口，保持不变即可，宿主机上的端口由 `ports` 决定。使用主机网络时，它就是宿主机上的端口：要换端口就改这一行，而不是 `.env` 里的 `WEB_PORT`。镜像自带的健康检查也访问这个端口 |
| `STATE_FILE=/app/data/state.json` | 把运行状态放进挂载的 `data/` 目录。短信、通讯录、设置等其他数据文件默认都在它旁边，所以 `data/` 目录就是烽燧的全部数据 |

### 数据与设置文件（`volumes`）

| 项 | 作用 |
| :--- | :--- |
| `./data:/app/data` | 烽燧的全部数据，都已加密。备份时连同加密密钥一起保存，见[备份与恢复](backup.md) |
| `./.env:/app/.env:ro` | 设置文件。`ro` 表示只读挂载：容器只能读、不能改 [[Docker：绑定挂载](https://docs.docker.com/engine/storage/bind-mounts/)]。改完以后怎样生效，见[修改后怎样生效](#apply) |

### 端口与网络

| 项 | 作用 |
| :--- | :--- |
| `ports` | 「宿主机地址:宿主机端口:容器端口」。宿主机端口取自 `.env` 的 `WEB_PORT`，默认 `18384`，改它就能换端口，容器里不用动。宿主机地址取自 `.env` 的 `BIND_ADDR`；不设时是 `0.0.0.0`，Docker 在宿主机的所有网络接口上开放这个端口，而且不经过宿主机的防火墙规则 [[Docker：定义服务](https://docs.docker.com/reference/compose-file/services/#ports)]，所以不要把它转发到公网。见[只在一个地址上打开控制台](#bind-addr) |
| `network_mode: host` | 默认注释掉。只有打开 `PEER_DISCOVERY_ENABLED`（多台机器上的烽燧互相发现）时才需要，因为 Docker 的默认网络不转发局域网广播。做法见下文「常见修改」 |

### 安全限制

这几项让容器只拿到运行烽燧必需的权限。烽燧本身不需要其中任何一项被放宽。

| 项 | 作用 |
| :--- | :--- |
| `read_only: true` | 容器的文件系统只读 [[Docker：定义服务](https://docs.docker.com/reference/compose-file/services/#read_only)]，只有 `data/` 和 `/tmp` 可写。即使进程出了问题，也改不了镜像里的程序 |
| `tmpfs` | 在内存里挂一个临时目录 `/tmp`，容器重建后清空 |
| `cap_drop: ALL` | 去掉全部 Linux 内核能力（capabilities）。烽燧监听的是高位端口，不需要任何特权；Docker 也建议只保留进程确实需要的能力 [[Docker Engine 安全：Linux 内核能力](https://docs.docker.com/engine/security/#linux-kernel-capabilities)] |
| `security_opt: no-new-privileges:true` | 禁止进程借 setuid 之类的程序获得更多权限 [[Linux 内核文档：No New Privileges Flag](https://docs.kernel.org/userspace-api/no_new_privs.html)] |

### 资源、停止与日志

| 项 | 作用 |
| :--- | :--- |
| `mem_limit: 1g` | 容器内存上限为 1 GB，避免拖慢 NAS。调整时请为历史记录和加载、备份时的临时开销留出余量。见[常见问题](faq.md)。 |
| `pids_limit` | 进程数上限，默认注释掉：群晖 DSM 的内核不支持这项限制，Docker 每次启动都会警告并忽略它。在其他 Linux 主机上可以取消注释 |
| `stop_grace_period: 15s` | 停止时 Docker 先发停止信号，最多等 15 秒再强制结束 [[Docker：定义服务](https://docs.docker.com/reference/compose-file/services/#stop_grace_period)]。烽燧通常几秒内退出，最迟 12 秒：新请求一律回绝，正在进行的路由器会话先退出登录，加密数据写回磁盘。直接用 `docker run` 时，加上 `--stop-timeout 15` 给它同样的时间（Docker 默认只等 10 秒） |
| `logging` | 日志用 `json-file` 驱动，单个文件到 10 MB 就轮换，最多保留 3 个 [[Docker：JSON File 日志驱动](https://docs.docker.com/engine/logging/drivers/json-file/)]，加起来不超过约 30 MB |

<a id="apply"></a>

## 修改后怎样生效

- **改了 `docker-compose.yml`，或 `.env` 里的 `TZ`、`WEB_PORT`、`PUID`、`PGID`**：运行 `docker compose up -d`。Compose 发现配置变了，会重建容器，`data/` 不受影响 [[Docker：docker compose up](https://docs.docker.com/reference/cli/docker/compose/up/)]。
- **只改了 `.env` 里的其他设置**：运行 `docker compose up -d --force-recreate`。这时 Compose 的配置没变，普通的 `up -d` 不会重建容器；`docker compose restart` 则沿用原来的挂载，如果编辑器保存时用新文件替换了 `.env`，容器看到的仍是旧文件 [[moby/moby#15793：File mount does not update with changes from host](https://github.com/moby/moby/issues/15793)]。

```bash
docker compose up -d --force-recreate
```

群晖上同样用 SSH 进入项目目录运行。

## 常见修改

### 换一个端口

把 `.env` 里的 `WEB_PORT` 改成想用的端口（例如 `8443`），再运行 `docker compose up -d`。控制台就在 `http://<NAS 的 IP>:8443`。

<a id="bind-addr"></a>

### 只在一个地址上打开控制台

NAS 往往连着好几个网络：局域网、Tailscale、Docker 自己的网桥、给访客的另一个网口。只想在其中一个上打开控制台，在 `.env` 里把 `BIND_ADDR` 设为宿主机在那个网络里的地址，例如局域网 IP `192.168.1.10` 或 Tailscale IP `100.64.0.10`，再执行 `docker compose up -d`。控制台就只在这个地址上可用，宿主机的其他网络连不到它。容器启动时这个地址必须属于宿主机，否则 Docker 启动不了容器。

### 只允许本机访问

在同一台主机上用反向代理提供 HTTPS 时，可以让端口只在本机开放：在 `.env` 里设置 `BIND_ADDR=127.0.0.1`。

这时烽燧看到的请求来自 Docker 网络的网关地址，而不是 `127.0.0.1`。按[经反向代理访问](security.md#reverse-proxy)设置 `ALLOWED_HOSTS`，并把这个网关地址写进 `TRUSTED_PROXIES`。网关地址可以这样查（网络名是「项目目录名_default」）：

```bash
docker network inspect cpe-dash_default --format '{{(index .IPAM.Config 0).Gateway}}'
```

### 固定版本

在 `.env` 里写：

```bash
FENGSUI_IMAGE_TAG=1.9.6
```

升级或回滚时只改这一行，再运行 `docker compose pull && docker compose up -d`（完整步骤见[安装与升级](install.md#升级)）。可用的标签：`1.9.6` 固定这一个版本；`1.9` 固定次版本，会收到 1.9.x 的补丁；`1` 固定大版本，会收到 1.x 的所有更新；`latest` 永远是最新发布版，包括以后的大版本。

### 从源码构建

```bash
git clone https://github.com/cky008/cpe-dash.git && cd cpe-dash
cp .env.example .env && chmod 600 .env    # 填 DATA_ENCRYPTION_KEY 和 TZ
mkdir -p data && chmod 700 data
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

`docker-compose.yml` 本身只拉取发布的镜像，没有 `build`；源码目录里的 `docker-compose.build.yml` 加上 `build: .`，并把本地构建的镜像叫作 `cpe-dash:local`，不会和发布的 `ghcr.io/cky008/cpe-dash` 混在一起。之后的 `docker compose` 命令都带上这两个 `-f`。

想让「烽燧设置 → 设备」和 `GET /api/health` 写明运行的是哪次提交，把最后一条换成先构建、再启动。不带这个参数也能用，只是显示「未知」。

```bash
docker compose -f docker-compose.yml -f docker-compose.build.yml build --build-arg BUILD_COMMIT="$(git rev-parse HEAD)"
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d
```

### 使用主机网络

需要 `PEER_DISCOVERY_ENABLED` 时：取消 `network_mode: host` 一行的注释，删掉 `ports:` 和它下面的一行，再运行 `docker compose up -d`。控制台在宿主机的 `18384` 端口；要换端口，改 `environment:` 下的 `WEB_PORT=18384`。主机网络下容器和宿主机共用网络，少了一层隔离。

### 健康检查

镜像每 30 秒请求一次 `GET /api/health`，Docker 据此把容器显示为 `healthy`（健康）或 `unhealthy`（不健康）。有两点要知道：

- `.env` 里设了 `WEB_ENABLED=false`（只做采集、短信同步和通知）时，没有网页服务来应答，容器明明在正常工作，却一直显示不健康。在 `cpe-dash:` 下关掉检查：

  ```yaml
      healthcheck:
        disable: true
  ```

- `restart: unless-stopped` 只在容器退出时重启它，不会因为「不健康」重启：Docker 只报告这个状态。守护进程不再应答时，它会一直运行，直到你手动重启（`docker compose restart cpe-dash`）。有一些工具会自动重启不健康的容器，但它们要访问 Docker 套接字，等于拿到了整台主机的控制权，所以 compose 文件里没有加。

### 在群晖以外的 Linux 上限制进程数

取消 `# pids_limit: 256` 的注释，再运行 `docker compose up -d`。
