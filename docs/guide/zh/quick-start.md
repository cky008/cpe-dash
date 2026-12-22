---
title: 快速开始
seoTitle: 快速开始：用 Docker 十分钟装好烽燧
description: 用 Docker 在 NAS 或电脑上装好烽燧，连上路由器，十分钟内看到信号。
section: 开始使用
order: 3
---

下面用 Docker Compose 安装烽燧。想用群晖的图形界面安装，可以看[群晖 Container Manager](install.md#群晖-container-manager)。

> [![在 B 站观看《5G 满格怎么还卡？》](../../screenshots/walkthrough-zh.webp)](https://www.bilibili.com/video/BV1TXUsz9EAV/)
>
> **[在 B 站看演示](https://www.bilibili.com/video/BV1TXUsz9EAV/)** · 约 4 分钟
>
> - [00:16 用 Docker 安装](https://www.bilibili.com/video/BV1TXUsz9EAV/?t=16)
> - [01:10 连接路由器](https://www.bilibili.com/video/BV1TXUsz9EAV/?t=70)
> - [01:28 读懂信号指标](https://www.bilibili.com/video/BV1TXUsz9EAV/?t=88)
> - [02:46 预览锁频段和锁小区](https://www.bilibili.com/video/BV1TXUsz9EAV/?t=166)
>
> 片中用烽燧 v1.11.6 和模拟路由器演示。安装最新版时，请复制下方的命令。

## 准备工作

- 一台能运行 Docker 和 Docker Compose 的 NAS 或电脑（Linux、macOS、Windows 都可以），`amd64` 或 `arm64` 均可。
- 路由器的管理地址（华为通常是 `http://192.168.8.1`，其他品牌见[支持的设备](supported-devices.md#brands)）和管理员密码。品牌不用自己选，烽燧会自动识别。
- 这台机器和路由器在同一个局域网里。

> [!WARNING]
> 路由器的管理员密码连续输错几次（华为是 3 次）会被锁定一段时间。先在浏览器里确认密码正确，再交给烽燧。

## 1. 下载配置文件

新建一个目录，从最新的发布版下载 `docker-compose.yml` 和 `.env.example`（发布页上的附件名是 `env.example`）。两份文件跟着最新发布版，以后升级只要重新拉取镜像，不用改文件：

```bash
mkdir -p ~/cpe-dash/data && cd ~/cpe-dash
curl -fsSLO https://github.com/cky008/cpe-dash/releases/latest/download/docker-compose.yml
curl -fsSL -o .env https://github.com/cky008/cpe-dash/releases/latest/download/env.example
chmod 600 .env && chmod 700 data
```

## 2. 设置加密密钥

烽燧会把路由器密码、短信和设置加密后存进 `data/`。打开 `.env`，给 `DATA_ENCRYPTION_KEY` 填一串足够长的随机字符：

```bash
# 生成一个随机密钥，复制到 .env 的 DATA_ENCRYPTION_KEY=
openssl rand -hex 32
```

> [!IMPORTANT]
> 把这个密钥另外保存一份。丢了它，`data/` 里的数据就再也打不开。

再在 `.env` 里填两项：`TZ`（时区，如 `Asia/Shanghai`），以及 `PUID` / `PGID`（运行容器的用户，在这台机器上执行 `id -u` 和 `id -g` 得到）。其他都可以先不管。

## 3. 启动

```bash
docker compose pull          # 下载镜像（不需要源码）
docker compose up -d
until docker compose logs cpe-dash | grep "setup code"; do sleep 2; done
```

日志里会有一行一次性**设置码**（1 小时内有效，重启容器会生成新的）。

## 4. 打开控制台

在浏览器里打开 `http://<这台机器的 IP>:18384`：

1. 输入设置码，给控制台设一个登录密码。
2. 按引导填写路由器地址、管理员账号（通常是 `admin`）和密码。烽燧会先测试一次登录，成功才保存。
3. 几秒后，控制台上就会出现信号、载波和流量。

![首次设置：填写路由器连接](../../screenshots/settings-router.webp)

## 接下来

- 跟着[图解导览](tour.md)给设备改名，查看分时流量和年度报告。
- 想在手机或 Telegram 上收短信和告警：看[告警与通知](notifications.md)。
- 想锁定频段或小区：先读[锁频与锁小区](locking.md)，里面讲了怎样避免断网。
- 准备在外面访问控制台：先读[安全与隐私](security.md)。不要把端口直接映射到公网。
- 想调整更多设置：看[配置参考](configuration.md)；`docker-compose.yml` 的每一项见 [Docker Compose 配置](docker-compose.md)。
