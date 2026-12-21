---
title: 配置参考
description: .env 里每一项设置的含义和默认值。大多数人只需要填加密密钥和时区。
section: 管理
order: 15
---

烽燧在启动时读取 `.env`（容器里是 `/app/.env`）和环境变量。完整模板见仓库里的 [`.env.example`](../../../.env.example)。

大多数人只需要设置三项：`DATA_ENCRYPTION_KEY`、`TZ`，以及 Docker 下的 `PUID` / `PGID`。路由器连接、控制台密码和令牌都在网页控制台里管理，加密保存在 `data/settings.json`。

AI 智能体、自愈、告警和部分短信设置也可以直接在控制台「设置」里改，立即生效，不用重建容器。控制台里没改过的跟随 `.env`；改过的以控制台为准，选「跟随 .env」就恢复。下面各节写明了哪些设置可以这样改、在哪一页。

改完 `.env` 后，用 `docker compose up -d --force-recreate` 让它生效（原因见 [Docker Compose 配置](docker-compose.md#apply)）。`docker-compose.yml` 本身每一项的作用也在那一页。

## 基本

| 设置 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `DATA_ENCRYPTION_KEY` | 无（必填） | 加密 `data/` 里所有文件的主密钥。用 `openssl rand -hex 32` 生成，另外保存一份；丢失后数据无法打开。短于 32 个字符时，启动时会提醒。更换请用 `rekey`（见[备份与恢复](backup.md)） |
| `TZ` | `UTC` | 时区，如 `Asia/Shanghai`。发出的短信按这个时区打时间戳，请和路由器所在地一致 |
| `DEFAULT_LOCALE` | `zh-CN` | 界面和通知的默认语言（`zh-CN` 或 `en`） |
| `PUID` / `PGID` | `1000` / `1000` | 只给 Docker Compose 用：容器以哪个用户运行。填 `data/` 和 `.env` 的属主 |
| `FENGSUI_IMAGE_TAG` | `latest` | 只给 Docker Compose 用：运行哪个版本的镜像。`latest` 是最新发布版；`1.9.6` 这样的版本号固定在这个版本；`1` 停在 1.x（[升级与回滚](install.md#升级)） |

## 路由器

这几项只在**第一次启动**时导入一次，之后以控制台「设置 → 路由器」为准，可以不填。

| 设置 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `CPE_URL` | `http://192.168.8.1` | 路由器管理地址。只接受局域网地址 |
| `CPE_USERNAME` | `admin` | 管理员账号 |
| `CPE_PASSWORD` | 空 | 管理员密码。密码首尾有空格或含有 ` #` 时，用单引号括起来（`CPE_PASSWORD='…'`）：不加引号时，首尾空格会被去掉，` #` 之后会被当作注释。在控制台里填写的密码原样保存，不受影响 |
| `CPE_REQUIRE_ECC_SIGNATURE` | `true` | 路由器登录时给出的加密密钥签过名之后，烽燧就要求它一直签名：某次登录的密钥没有签名（应答可能在途中被改过），就结束并登出这次会话，不用这个密钥加密。从没签过名的路由器不受影响；固件更新后路由器确实不再签名时设为 `false` |
| `CPE_ALLOW_LEGACY_LOGIN_AFTER_SCRAM` | `false` | 同一地址换成了只支持更弱登录方式的路由器时临时设为 `true`（华为是 SCRAM 之后的旧式登录，其他品牌是比记住的更弱的方式），测试并保存新路由器后改回。推荐的做法是用一个新的空 `data/` 重新部署 |
| `CPE_ALLOW_PLAINTEXT_LOGIN` | `false` | 有的登录页要求把密码 Base64 编码后提交（较老的 ZTE 页面、`password_type` 为 0 或 3 的华为路由器），这等于把密码原样交给中间网络上的任何人。烽燧默认拒绝这种登录并说明原因；只有确实是这样的路由器、所在网络又可信时才设为 `true`。与此无关，烽燧会记住每台路由器用过的最强登录方式，之后它要求更弱的方式时不发送密码 |
| `RESPECT_BROWSER_SESSION` | `true` | 有人登录官方网页时自动让开。强烈建议保持开启 |
| `REQUEST_TIMEOUT_MS` | `15000` | 单次请求路由器的超时（毫秒） |
| `POLL_INTERVAL_MS` | `5000` | 读取信号和速率的间隔。连不上路由器时（重启中、断电），读取逐步放慢到 30 秒一次，路由器一回应就恢复这个间隔 |
| `NEIGHBOR_SCAN_INTERVAL_MS` | `60000` | 扫描附近基站的间隔 |

## 网页、登录与令牌

| 设置 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `WEB_ENABLED` | `true` | 是否启动网页控制台、API 和 MCP。设为 `false` 时只做采集、短信同步和通知 |
| `WEB_HOST` / `WEB_PORT` | `0.0.0.0` / `18384` | 监听地址和端口。Docker 下 `WEB_PORT` 决定宿主机端口 |
| `BIND_ADDR` | 空 | 仅 Docker Compose：在宿主机哪个地址上打开控制台，例如 NAS 的局域网或 Tailscale IP。留空则在宿主机所有网卡上打开（见[只在一个地址上打开控制台](docker-compose.md#bind-addr)） |
| `TLS_CERT_FILE` / `TLS_KEY_FILE` | 空 | PEM 证书和它的私钥：控制台在 `WEB_PORT` 上用 HTTPS 提供，这个端口上的普通 HTTP 只回应本机。两个一起设或都不设（见[用 HTTPS 提供控制台](security.md#https)） |
| `ALLOWED_HOSTS` | 空 | 额外允许的访问域名，如 `cpe.example.com`。局域网 IP、`localhost`、`*.local`、`*.lan`、`*.internal`、`*.ts.net` 总是允许 |
| `TRUSTED_PROXIES` | `127.0.0.1,::1` | 反向代理的 IP 或网段。只有来自这里的请求，烽燧才相信 `X-Forwarded-For` / `X-Forwarded-Proto`（见[安全与隐私](security.md#经反向代理访问)） |
| `SESSION_TTL_MS` | `86400000` | 控制台登录有效期（24 小时） |
| `SESSION_IDLE_MS` | `7200000` | 控制台登录这么久没用就退出（2 小时）。开着且在前台的控制台每隔几秒会确认一次登录，不会被退出 |
| `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX_AUTH_FAILURES` | `60000` / `8` | 登录失败限流：每分钟最多 8 次失败 |
| `API_TOKEN` | 空 | 只在第一次启动时导入：成为控制台登录密码，也成为一个拥有全部权限的令牌。之后在控制台管理，不必填写 |
| `API_TOKEN_READONLY` | 空 | 只在第一次启动时导入为一个能查看数据和读短信、不能改动任何东西的令牌。新令牌请在「设置 → 令牌与 AI」生成 |
| `STATIC_DIR` | 构建产物 | 控制台静态文件目录，一般不用改 |
| `SSE_HEARTBEAT_MS` / `SSE_MAX_CLIENTS` | `15000` / `32` | 实时事件流的心跳间隔和最大连接数 |
| `METRICS_ENABLED` | `false` | 打开 `GET /metrics`（Prometheus 格式，需要任意令牌）。控制台「设置 → 安全」里的开关优先 |

## AI 智能体（MCP）

除了 `MCP_HTTP_ENABLED` 和 `MCP_DAEMON_URL`，这一节的设置都可以在控制台「设置 → 令牌与 AI」里改（`MCP_ALLOW_EXPERIMENTAL` 在「设置 → 设备」）。

| 设置 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `MCP_HTTP_ENABLED` | `true` | 是否提供 `POST /mcp` |
| `MCP_ALLOW_MUTATIONS` | `false` | 是否允许智能体调用会改动路由器的工具。默认只能读取 |
| `MCP_ALLOW_EXPERIMENTAL` | `false` | 是否允许 AI 智能体测试这台路由器：只读地查找烽燧还没用到的接口；在有逐项开关的型号上还能关闭或恢复写入（另需 `MCP_ALLOW_MUTATIONS=true` 和有「改动路由器」权限的令牌）。见 [AI 智能体](agents.md#testing) |
| `MCP_ALLOW_ACCESS_CONTROL` | `false` | 是否允许智能体断网、改 Wi-Fi 黑白名单和上网时段（还需要上一项为 `true`） |
| `MCP_SMS_ACCESS` | `read` | 智能体的短信权限：`none`（不能用短信工具）、`read`（只读）或 `full`（还能发送、标记已读、删除和改通讯录，另需 `MCP_ALLOW_MUTATIONS=true`） |
| `MCP_SMS_SEND_POLICY` | `known` | `known`：只能发给你保存的联系人或发过短信的号码；`any`：不限制。用 API 令牌调用 `POST /api/sms/send` 同样适用 |
| `MCP_SMS_SEND_LIMIT_PER_HOUR` | `10` | 智能体每小时最多发几条（`0` 表示禁止）；MCP 与 API 令牌共用一份额度，每个收件人算一条 |
| `MCP_USSD_CODES` | （空） | 令牌和智能体只能用这些 USSD 代码开始会话，逗号分隔（`*100#,*101#`）。留空：任何代码都行，但以 `**`、`*#`、`##`、`#` 开头的补充业务码（比如呼叫转移）不行。不管哪种，代码和回复里有 7 位以上连续数字（比如电话号码）都会被拒绝。控制台和 Telegram 不受限 |
| `MCP_USSD_LIMIT_PER_HOUR` | `5` | 令牌和智能体每小时最多发几次 USSD（代码和回复都算，`0` 表示禁止） |
| `MCP_DAEMON_URL` | 自动推导 | stdio 桥接转发的 `/mcp` 地址。`https://` 任何地址都行；明文 `http://` 只接受局域网、私网和 Tailscale 的地址 |
| `REDACT_SENSITIVE_IN_API` | `true` | 给令牌访问的 API、实时事件和 MCP 的数据打码（IMEI、IMSI、号码、MAC、WAN 地址、小区标识）。网页控制台不受影响 |

## 短信

`SMS_AUTO_MARK_READ`、`SMS_TRASH_RETENTION_DAYS` 和 `DEFAULT_COUNTRY_CODE` 也可以在控制台「设置 → 常规」里改。[短信转发](./sms.md)默认关闭，只能在控制台里设置接收号码和开关。

| 设置 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `SMS_ENABLED` | `true` | 是否启用短信 |
| `DEFAULT_COUNTRY_CODE` | 空（按 SIM 卡） | 不带 `+` 的本地号码按哪个国家区号补全，如 `+86`。留空时按路由器 SIM 卡的国家推断；推断不出时要求输入完整号码或选择国家 |
| `SMS_AUTO_MARK_READ` | `false` | 同步新短信后在路由器上标为已读，和转发、通知互相独立 |
| `SMS_TRASH_RETENTION_DAYS` | `30` | 删除的短信在短信中心的「最近删除」里保留几天（`0` 到 `365`），期间可以恢复，到期自动彻底删除。`0` 表示删除后立即彻底删除。见[短信](sms.md#trash) |
| `SMS_SEED_EXISTING_ON_START` | `true` | 第一次同步时，把路由器上已有的短信当作历史，不推送 |
| `SMS_FULL_SYNC_INTERVAL_MS` | `1800000` | 完整核对一次的间隔（30 分钟） |
| `SMS_SEND_STATUS_TIMEOUT_MS` | `45000` | 发送后等待路由器报告结果的最长时间 |
| `SMS_FILE` / `CONTACTS_FILE` | `data/` 下 | 加密的短信镜像和通讯录文件 |

## 通知与告警

`ALERTS_ENABLED`、`ALERT_NOTIFY_MIN_SEVERITY` 和两个阈值也可以在控制台「设置 → 常规」里改。

| 设置 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `TELEGRAM_BOT_TOKEN` | 空 | Telegram 机器人令牌（找 `@BotFather` 创建） |
| `TELEGRAM_CHAT_IDS` | 空 | 预先授权的聊天 ID（逗号分隔）。一般用绑定码，不需要填。只写群 ID（负数）的群只收通知。要让人在群里操作（看短信和验证码、发短信、执行命令），每人写一项 `群ID:用户ID`，例如 `-1001234:42,-1001234:43`；群里其他人不会得到回应。用群组绑定码绑定的群只有你能操作 |
| `TELEGRAM_API_BASE` | `https://api.telegram.org` | 自建 Bot API 时改成你的地址 |
| `TELEGRAM_STATE_FILE` | `data/telegram.json` | 加密的 Telegram 状态文件 |
| `WEBHOOK_URL` / `WEBHOOK_SECRET` | 空 | 新短信和告警的推送地址，以及签名密钥 |
| `ALERTS_ENABLED` | `true` | 是否启用告警 |
| `ALERT_NOTIFY_MIN_SEVERITY` | `warning` | 推送的最低级别：`info`、`warning` 或 `critical` |
| `ALERT_RSRP_THRESHOLD_DBM` / `ALERT_SINR_THRESHOLD_DB` | `-110` / `0` | 信号变差告警的阈值 |
| `ALERT_BATTERY_LOW_PERCENT` | `20` | 随身路由器没在充电、电量降到这个百分比（含）时告警；`0` 关闭。没有电池的路由器不会触发 |

## 自愈（默认关闭）

这两项也可以在控制台「设置 → 常规」里改，立即生效。

| 设置 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `LOCK_ROLLBACK_AFTER_MIN` | `0`（关闭） | 锁定后 WAN 仍断开多少分钟就自动解除全部锁定（`3` 到 `1440`） |
| `WAN_AUTO_RECONNECT_AFTER_MIN` | `0`（关闭） | WAN 断开多少分钟后自动重拨（`1` 到 `1440`），24 小时最多 4 次，从不重启路由器 |
| `LOCK_WAN_CHECK` | `true` | 锁频段或锁小区的观察期内，未报告联网状态或报告断网时，从烽燧主机发 HTTPS HEAD，见[联网检查](locking.md#lock-check)。主机有其他出口、走 VPN 或不希望使用外部检查时请关闭 |
| `WAN_PROBE_URL` | 空（关闭） | 一个 `http(s)` 地址，烽燧每分钟向它发一个 `HEAD` 请求。连续 3 次没有回应时，自愈把 WAN 当作断开，即使路由器显示已连接（移动网络连接卡住、运营商故障）。留空就关闭这项持续检查。锁定观察期的检查有独立开关。只在运行烽燧的机器经这台路由器上网时有意义，例如 `https://connectivitycheck.gstatic.com/generate_204` |

详见[锁频与锁小区](locking.md#rollback)。

## 数据与存储

| 设置 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `STATE_FILE` | `./data/state.json` | 加密的运行状态（缓存、告警）；历史曲线存在它旁边的 `timeseries.json` 索引和加密分片里。容器里是 `/app/data/state.json` |
| `HISTORY_RETENTION_HOURS` | `168` | 首次启动或升级时，分钟档的初始保留时长（7 天）。已有保留设置后，以加密索引中的设置为准 |
| `STATE_FLUSH_INTERVAL_MS` | `600000` | 多久把状态和历史曲线写一次硬盘（10 分钟；停止时总会写）。NAS 开了硬盘休眠、又没有别的写入时，可以调大到几小时，避免反复唤醒硬盘 |

### 设置历史记录

在 **设置 → 历史** 选一个预设，或直接调整各档时长。预计磁盘占用随输入变化。首次启动或从旧版本升级时，分钟档从 `HISTORY_RETENTION_HOURS` 取初值，首次保存历史后再改这个环境变量不会覆盖设置。

| 记录 | 省空间 | 默认 | 详细 | 可选范围 |
| :--- | :--- | :--- | :--- | :--- |
| 每 5 秒 | 3 小时 | 3 小时 | 24 小时 | 3–24 小时 |
| 每分钟 | 24 小时 | 168 小时 | 720 小时 | 1–720 小时 |
| 每小时 | 1 个月 | 13 个月 | 36 个月 | 1–36 个月 |
| 每天 | 1 年 | 5 年 | 10 年 | 1–10 年 |
| 设备、小区明细（分别设置） | 1 个月 | 13 个月 | 36 个月 | 1–36 个月，最晚随所在日汇总到期 |

默认记录八类数据。设备明细包括名称、MAC 地址和每天在线时长，小区组合可能透露位置。短信历史统计只记条数。关闭任一类会停记新数据，选预设不会重新打开它。要删除已有历史，关闭该类后再勾选清除。缩短时长或清除历史都要先看影响条数，再单独确认。已有的备份、短信、当前读数和审计记录不受影响。延长时间无法恢复已经删掉或汇总掉的细节。

希望年终仍能逐小时查看用量时，建议保留默认的 13 个月。「省空间」会缺少早期的小时、设备和小区记录。小时和日统计采用守护进程的本地时区，只统计实际观测到的时段。路由器不提供读数、停止轮询或计数器清零都可能留下空缺。

每一代历史文件合计最多 128 MiB，分片解压后合计最多 192 MiB。保存期间还要给新分片和备份留空间。在线演示的限制分别是 16 和 12 MiB，五秒档最多 3 小时、分钟档 48 小时、小时及明细档 1 个月、日汇总 1 年。

### 年终总结

在控制台「流量」卡片点 **年终总结 → 生成新报告**，随时查看今年 1 月 1 日到生成时刻的记录。报告顶部显示最早有记录的日期，各类统计另列覆盖时间。用量来自相邻且可比较的计数器差值。跨年且无法划分的采样区间不计入用量。下载量和上传量只在各自覆盖的区间与总量一致时显示。账期和路由器累计值另列，缺失读数显示为「—」。在「流量」里选日期看每小时用量，展开热力图看每周最常用的时段。日期和小时分组沿用烽燧运行地的日历，具体时刻按浏览器时区显示。

设备排行按观察到的在线时间排序。小区按组合统计。每次打开时，设备名、小区和传感器名称都隐藏，截图前请先检查。报告里的陪伴时间从当前数据目录的创建时间算起，迁移目录可能改变起点。本年运行时长单独按实际记录计算。

新报告不会改动旧报告。展开报告选择框可切换，最多保存 48 份，总体积上限 32 MiB。报告保存在本机加密文件里，关闭历史分类、缩短保留期或清除原始记录后仍会保留。要移除，请选中对应报告再点 **删除报告** 并确认。备份中的副本需分开处理。

## 多机与开发

| 设置 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PEER_DISCOVERY_ENABLED` / `PEER_DISCOVERY_PORT` | `false` / `18385` | 多台机器上运行烽燧时互相发现，避免两个同时管理一台路由器。需要 host 网络；信标密钥由「设置 → 路由器」中保存的路由器密码派生，局域网里的设备可以拿它离线猜弱密码，所以默认关闭 |
| `CPE_HAR_PATH` | 空 | 只给开发用的只读探针脚本使用，不要提交到仓库 |
