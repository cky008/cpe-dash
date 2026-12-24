---
title: 安全与隐私
description: 怎样安全地从外面访问控制台，令牌怎么用，以及烽燧保存了哪些数据。
section: 管理
order: 17
---

烽燧能改动你的路由器、读你的短信，所以请像对待路由器管理页面一样对待它。

## 不要直接暴露到公网

> [!CAUTION]
> 不要在路由器上把 `18384` 端口转发到公网，也不要给这台机器开 DMZ。除非[打开 HTTPS](#https)，控制台使用普通 HTTP，登录密码、会话、令牌和短信验证码都会以明文经过网络。

要在外面访问，用下面任意一种：

- **Tailscale 或其他 VPN**（最简单）：手机连上 VPN 后访问 NAS 的内网地址。`*.ts.net` 主机名默认就被允许。
- **HTTPS 反向代理**：例如群晖自带的反向代理、Caddy、Nginx，并且设置一个足够强的控制台密码。

<a id="https"></a>

## 用 HTTPS 提供控制台

普通 HTTP 能被同一网络里的任何设备读到，包括同一 Wi-Fi 里被攻破的摄像头或电视。要在内网也加密，给烽燧一份证书和它的私钥（PEM 文件）：

1. 生成证书，例如用 `mkcert`、`tailscale cert`、自己的 CA，或者自签名：
   ```bash
   mkdir -p data/tls
   openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 825 \
     -keyout data/tls/key.pem -out data/tls/cert.pem -subj "/CN=fengsui" \
     -addext "subjectAltName=IP:192.168.1.10"
   ```
   把 `192.168.1.10` 换成你打开控制台用的地址，并让容器用户（`PUID`）能读这两个文件。
2. 在 `.env` 里设置 `TLS_CERT_FILE=/app/data/tls/cert.pem` 和 `TLS_KEY_FILE=/app/data/tls/key.pem`（容器内的路径），然后重建容器。
3. 打开 `https://<NAS 地址>:18384`。守护进程启动时会在日志里打印证书的 SHA-256 指纹；用自签名证书时，先和浏览器显示的指纹比对一致再信任。

HTTPS 和普通 HTTP 共用这个端口。普通 HTTP 只回应本机（容器的健康检查和 `cpe-dash` 命令用它），其他设备会被转到 HTTPS 地址。HTTPS 下登录 Cookie 改名为 `__Host-fengsui_sid` 并带 `Secure`，同一台主机上的其他服务读不到也改不了它；打开 HTTPS 后需要重新登录一次。

<a id="reverse-proxy"></a>

## 经反向代理访问

1. 在 `ALLOWED_HOSTS` 里写上你的域名，例如 `cpe.example.com`。否则烽燧会以 `421` 拒绝陌生域名的请求（这是为了防止 DNS 重绑定攻击）。
2. 在 `TRUSTED_PROXIES` 里写上反向代理的 **准确 IP**。只有来自这个地址的请求，烽燧才会相信它带来的真实客户端地址和 HTTPS 标记。
   - 代理和烽燧在同一台机器、且烽燧用 host 网络：保持默认的 `127.0.0.1,::1`。
   - 代理在另一个 Docker 容器里：写代理容器在 Docker 网络里的地址，例如 `172.18.0.2`。
3. 设置正确后，登录 Cookie 会改名为 `__Host-fengsui_sid` 并加上 `Secure`，登录限流也会按真实客户端计算。

> [!WARNING]
> 如果 `TRUSTED_PROXIES` 没设对，所有访问者在烽燧看来都来自代理的地址：登录失败的限流会作用于所有人，Cookie 也不会带 `Secure`。

## 控制台密码与令牌

- **控制台密码**：首次设置时创建，在「烽燧设置 → 登录」修改。只保存它的 scrypt 哈希。
- **令牌**：在「烽燧设置 → 令牌与 AI」生成。每个令牌都能查看路由器数据；它还能做什么由你勾选：读短信和验证码、改动路由器、管理设备上网、发短信与改通讯录，之后可以随时修改。令牌可以设有效期（1 到 365 天或永不过期），只显示一次，随时可以撤销。任何令牌都不能修改控制台设置。
- **交给智能体、仪表盘或脚本**：每个单独建一个令牌，只勾它确实需要的权限；只看数据的，一项都不勾。经 REST 和 MCP 都按勾的来。给智能体的尤其要少勾：短信正文、USSD 的回复和设备名里可能夹着给它的指令。
- **忘记密码**：在 NAS 上执行 `docker exec cpe-dash node dist/cli.js reset-login` 拿到 15 分钟有效的重置码，或在已绑定的 Telegram 私聊里发 `/reset`（默认关闭，需先在「烽燧设置 → 安全」打开），然后在登录页点「忘记密码」。

## 不用密码登录

控制台只有你一个主人，没有账号体系。除了密码，你可以在「烽燧设置 → 登录」里把外面的账号绑定到控制台，绑几个都行，哪个来源的都算你本人；不认识的、不用了的，随时在同一个地方移除，用它登录着的会话会立刻退出。

- **GitHub 账号**：点「一键创建并绑定」。烽燧替你在 GitHub 建一个只用来登录的应用：你在 GitHub 点 Create GitHub App，再点授权，回来就绑定好了，Client ID 和 secret 不用你抄。想用自己建的 OAuth 应用，展开下面的「手动设置」：页面给出回调地址和一个已经填好的注册链接，把 Client ID 和 client secret 填回来，再点「绑定一个 GitHub 账号」。烽燧不向 GitHub 要任何权限，只读账号的 ID 和用户名，拿到就把访问令牌丢掉。回调地址跟着你打开控制台的地址走，换了地址要回 GitHub 改。
- **Cloudflare Access**：只适用于流量经过 Cloudflare 的域名（橙云代理或 Tunnel，在 Access 里建 Self-hosted 应用）。先在 Cloudflare Zero Trust 里给控制台的域名建好这个应用，再通过那个域名打开控制台。「烽燧设置 → 登录」会自己认出团队域名和 AUD，点一下就启用并绑定你当前的身份，不用手填。之后通过 Access 打开控制台会自动登录。烽燧每次都验证 Cloudflare 的签名，不看没有签名的请求头。域名是 DNS only，或者指向内网、Tailscale 的，流量不经过 Cloudflare，这一栏用不了：在 Access 里建一个 SaaS 应用、选 OIDC，按下一条填。
- **其他登录服务（OpenID Connect）**：Google、Microsoft、Authentik、Keycloak、GitLab、Cloudflare Access（SaaS 应用）这类支持 OpenID Connect 的服务都可以，分三步：
  1. 在对方那边新建一个应用，把页面上给出的回调地址贴到它的 Redirect URL（也叫 Callback URL）里，保存。
  2. 把对方给的 Issuer、Client ID、Client secret 填回来，起个名字（登录页按钮上显示）。
  3. 点「保存并绑定」：会跳到对方登录，回来就绑定好了。

  Issuer 必须是 HTTPS 地址。末尾多一个或少一个斜杠、没写 `https://`、贴成了 `/.well-known/openid-configuration` 的地址都不要紧，烽燧会按对方的写法保存。贴成了 authorization、token 这类端点地址时，烽燧会告诉你这是哪个地址、Issuer 应该是什么。对方报 redirect_uri 不匹配，就是回调地址没在它那边存上。
- **只用绑定的账号、不用密码**：先退出，用绑定的账号登录进来，再把「允许用密码登录」关掉。必须这样关，是为了确认那个账号真的登得进来。
- **免登录**：默认关闭。打开后，选中网段里的设备打开控制台不用登录，默认只有 Tailscale 的网段，可以加局域网或自己的网段。只适合纯内网。免登录进来的会话要修改登录方式，还是得输入控制台密码。

> [!WARNING]
> 免登录按烽燧看到的客户端地址判断。经过反向代理或 Docker 桥接网络时，烽燧看到的是代理的地址：页面上会显示它看到的地址，打开之前先核对，并把代理写进 `TRUSTED_PROXIES`。代理没写进去、请求又带着转发头（比如 `X-Forwarded-For`）时，烽燧不放行；但一个转发头都不加的代理它分辨不出来。

不管怎么设置，烽燧都不会让你把自己锁在外面：会让你没有任何登录方式的修改会被拒绝；真的都登不上时，`reset-login` 或 Telegram `/reset` 给的重置码照样能进。令牌和 MCP 不受这些设置影响，照旧要带令牌。

## 烽燧保存了什么

所有文件都在 `data/` 里，用 `DATA_ENCRYPTION_KEY` 加密（AES-256-GCM），文件权限为 `0600`：

| 文件 | 内容 |
| :--- | :--- |
| `settings.json` | 路由器连接（含路由器密码，以及你信任的路由器证书的指纹）、控制台密码哈希、令牌哈希、你关闭的实验性写入 |
| `state.json` | 最新数据缓存、告警、锁定状态、自愈记录和访问控制计划 |
| `timeseries.json`、`timeseries.json.part-*` | 历史曲线和统计的索引与分片，按历史设置保留 |
| `year-reports.json` | 已保存的年报，直到手动删除 |
| `sms.json` / `contacts.json` | 短信和通讯录 |
| `telegram.json` | 绑定的 Telegram 聊天 |
| `audit.json` | 最近 500 条审计记录 |

**审计日志**（「烽燧设置 → 审计」）记录每次改动路由器、每次登录控制台和每次修改设置：谁（网页、哪个令牌、MCP、Telegram、自愈）、什么时候、做了什么、结果如何。

烽燧不向开发者发送使用数据。通知只发往你配置的 Telegram 或 Webhook。

[锁定后联网检查](locking.md#lock-check)默认开启。仅在回退观察期内，路由器的新读数显示断网或缺少 WAN 状态时，烽燧主机才会向 Cloudflare、Apple 和 Google 发出 HTTPS `HEAD` 请求。目标站能看到公网出口 IP。请求不带正文、设备标识、设备名或路由器凭据，也不跟随跳转。在「烽燧设置 → 常规 → 自愈」中关闭，或设 `LOCK_WAN_CHECK=false`。控制台设置优先。另行配置的 `WAN_PROBE_URL` 独立运行。

## 隐私模式

- 在**外观 → 打开控制台时**选择「默认打码」或「默认显示全部」。首次打开会打码。选择后立即生效，下次在这个浏览器打开时沿用。顶部眼睛仅临时切换。数据分析也跟随顶部开关，分析页内的眼睛只影响这次查看。
- 页头的眼睛图标隐藏 IMEI、IMSI、号码、MAC、WAN 地址和短信内容，适合截图和投屏。已连接设备的名字不会隐藏。数据分析打码后，设备只显示编号。截图前请再看一眼设备名。
- 用令牌访问的 API、实时事件和 MCP 默认拿到打码后的数据。这个开关跟着令牌走：「烽燧设置 → 令牌与 AI」里每个令牌都标着「遮住设备标识」是开是关。只给确实要用真实内容的令牌关掉。

## 报告安全问题

请按 [SECURITY.md](../../../SECURITY.md) 私下报告，不要发公开 issue。
