---
title: API 参考
description: 用令牌从脚本、仪表盘或智能家居系统调用烽燧：怎么认证、有哪些接口、返回什么，以及实时事件和 Prometheus 指标。
section: 管理
order: 16
---

烽燧的网页控制台用的就是这套 REST API。脚本、仪表盘和智能家居系统可以用令牌调用同样的接口：读取信号和历史、马上刷新、锁频、收发短信，或者订阅实时事件。

AI 智能体请用 [MCP](agents.md)：它在这套接口之上多了工具说明和更严格的限制。

## 准备令牌

在控制台「烽燧设置 → 令牌与 AI」生成令牌。令牌只显示一次，请马上复制保存，再点「我已复制」（没点就关闭设置，控制台会先问一句）；可以设有效期（1 到 365 天或永不过期），随时可以撤销（见[安全与隐私](security.md)）。

每个令牌都能读取路由器的数据，并能让烽燧马上刷新一次。其他事情要在生成时勾选权限，已有的令牌在「烽燧设置 → 令牌与 AI」点「改权限」修改：

| 权限 | 允许 |
| :--- | :--- |
| 不勾任何权限 | 读取信号、历史、附近的小区、已连接设备、路由器设置、告警和审计日志；马上刷新这些数据 |
| 读短信和验证码 | 读取短信会话、通讯录和「最近删除」，同步和预览短信；实时事件里包括短信事件 |
| 改动路由器 | 锁频段、锁小区、解锁、UPnP / DMZ / 防火墙、Wi-Fi 7、天线、移动数据、重拨、重启、解除熔断 |
| 管理设备上网 | 断开或恢复设备的 Wi-Fi、Wi-Fi 黑白名单、上网时段 |
| 发短信、删短信、改通讯录 | 发送、标为已读、删除、恢复短信，修改和导入通讯录 |

> [!NOTE]
> 令牌的权限经 REST 和经 [MCP](agents.md) 都一样。

只有登录后的控制台能查看或更改短信转发设置、修改控制台设置、彻底删除「最近删除」里的短信。任何令牌访问都会收到 `403 CONSOLE_ONLY`。自动转发不会把接收号码加入智能体可以发信的名单。令牌读到的转发副本会隐藏正文，事件流也不会推送这些副本。控制台自己用的接口（`/api/auth/*`、`/api/setup/*`、`/api/console/*`）不对令牌开放，下面不列。

## 发请求

把令牌放在 `Authorization` 头里：

```bash
# 读取
curl -H "Authorization: Bearer <令牌>" http://<NAS 的 IP>:18384/api/telemetry

# 改动：POST，请求体是 JSON
curl -X POST \
  -H "Authorization: Bearer <令牌>" \
  -H "Content-Type: application/json" \
  -d '{"mode":"auto"}' \
  http://<NAS 的 IP>:18384/api/control/antenna
```

- **每个 `POST` 都要带 `Content-Type: application/json`**，没有参数时发 `{}`。请求体最大 64 KiB（导入通讯录 4 MiB）。
- **读取不会登录路由器。** `GET` 接口直接返回烽燧内存里的最新数据，可以频繁调用。烽燧默认每 5 秒读一次信号（`POLL_INTERVAL_MS`），每 60 秒扫描一次附近的小区和已连接设备（`NEIGHBOR_SCAN_INTERVAL_MS`），见[配置参考](configuration.md)。
- **刷新和改动会登录路由器。** 路由器同一时间只允许一个管理员会话，烽燧把所有请求排队，一次一个。请不要高频调用刷新接口。
- **有人登录路由器自己的管理页时，烽燧会让开**：这期间的刷新和改动返回 `409 BROWSER_SESSION_YIELDED`，什么都不做。
- **用域名访问**（例如经过反向代理）时，把域名加进 `ALLOWED_HOSTS`，否则返回 `421 MISDIRECTED_HOST`（见[安全与隐私](security.md#reverse-proxy)）。
- **令牌请求不需要 `X-Requested-With`。** 只有浏览器里用控制台的登录 Cookie 调用时才需要它，那是防跨站请求伪造（CSRF）的检查。
- **默认打码。** 用令牌拿到的数据里，IMEI 只留前 6 位，IMSI 只留运营商代码，号码、MAC 和 WAN 地址只留一部分，小区标识和设备名称隐去。每个令牌单独决定：在「烽燧设置 → 令牌与 AI」里，令牌那一行就写着「遮住设备标识」是开是关，随时能改。登录后的控制台看到原值。

<a id="errors"></a>

## 返回和错误

成功时返回 `200`，JSON 里 `ok` 为 `true`，数据在同一层的字段里。例如锁频段返回（节选）：

```json
{ "ok": true, "lockState": { "mode": "band_lock", "lteBands": [1, 3], "nrBands": [] } }
```

失败时返回对应的 HTTP 状态码，JSON 里 `ok` 为 `false`：

```json
{ "ok": false, "errorCode": "VALIDATION_ERROR", "message": "…" }
```

脚本请按 `errorCode` 判断，不要按 `message`：`message` 可能是中文或英文，措辞也会改。脚本会遇到的错误码：

<!-- api-errors:begin -->
| 状态码 | `errorCode` | 意思 |
| :--- | :--- | :--- |
| 400 / 413 / 415 | `BAD_PAYLOAD` | 请求体不是 JSON 对象、超过上限，或没有 `Content-Type: application/json` |
| 400 | `VALIDATION_ERROR` | 参数不对：比如频段不在路由器支持的列表里、缺少 `confirm: true` |
| 401 | `UNAUTHORIZED` | 没带令牌，或令牌错误、已撤销 |
| 401 | `TOKEN_EXPIRED` | 令牌已过期。在控制台「烽燧设置 → 令牌与 AI」续期就能接着用，令牌的值不变 |
| 403 | `READ_ONLY_TOKEN` | 这个令牌不能做任何改动 |
| 403 | `TOKEN_NOT_PERMITTED` | 令牌缺少这项权限，`permission` 字段写着缺哪一项 |
| 403 | `CONSOLE_ONLY` | 只能在登录的控制台里做 |
| 403 | `RECIPIENT_NOT_ALLOWED` | 用令牌发短信，收件人不是主人保存过或发过短信的号码（智能体发送策略为 `known`），什么都没发 |
| 404 | `NOT_FOUND` | 没有这个接口（`/metrics` 没打开时也是这个） |
| 404 | `SMS_DISABLED` | 短信功能关着（`SMS_ENABLED=false`） |
| 405 | `METHOD_NOT_ALLOWED` | 方法不对，比如该用 `POST` 的用了 `GET` |
| 409 | `BROWSER_SESSION_YIELDED` | 有人正登录路由器自己的管理页，烽燧让位，什么都没做 |
| 409 | `PEER_DAEMON_ACTIVE` | 另一台机器上的烽燧在管理这台路由器，这一个在待机 |
| 409 | `CPE_NOT_CONFIGURED` | 还没在控制台连上路由器 |
| 409 | `DEVICE_UNVERIFIED_READ_ONLY` | 烽燧在这台路由器上没有实现这项写入，什么都没发 |
| 409 | `DEVICE_WRITE_DISABLED` | 这项写入在「烽燧设置 → 设备」里关掉了，什么都没发 |
| 409 | `DEVICE_NOT_IDENTIFIED` | 还没识别完这台路由器（型号，或这项写入要看的条件），写入没有执行 |
| 409 | `ROUTER_PAUSED` | 连接路由器已暂停（「烽燧设置 → 路由器」），什么都没发；`pause.untilIso` 是自动恢复的时间 |
| 409 | `CONNECTION_CHANGED` | 这项写入等待期间，路由器连接换成了另一台路由器（另一个地址或另一个品牌），什么都没发 |
| 421 | `MISDIRECTED_HOST` | 访问用的主机名不在允许范围内，把它加进 `ALLOWED_HOSTS` |
| 423 | `CIRCUIT_BREAKER_OPEN` | 路由器密码错误或账户被锁，烽燧停止登录；到「烽燧设置 → 路由器」改正 |
| 429 | `RATE_LIMITED` | 认证失败太多次，`retryAfterSec` 秒后再试 |
| 429 | `SMS_RATE_LIMITED` | 用令牌发短信超过了智能体每小时的额度（与 MCP 的 `send_sms` 共用），什么都没发 |
| 429 | `SSE_LIMIT_REACHED` | 实时事件的连接太多 |
| 500 | `INTERNAL_ERROR` | 烽燧内部出错 |
| 502 | `CPE_UPSTREAM_ERROR` | 路由器没有应答，或返回了错误 |
| 502 | `SMS_SEND_FAILED` | 路由器收下了短信，但报告发送失败 |
| 503 | `QUEUE_FULL` | 排队的请求太多，或烽燧正在停止 |
| 503 | `WRITE_OUTCOME_UNKNOWN` | 这项写入正在会话里时烽燧停止了，可能已经生效，也可能没有：先读一下当前状态，不要直接重发 |
<!-- api-errors:end -->

<a id="endpoints"></a>

## 接口

「需要的权限」一栏是令牌除了读取之外还要勾选的权限。会改动东西的请求（路由器的设置、短信、通讯录）请求体里都要带 `"confirm": true`，没有它就返回 `400 VALIDATION_ERROR`，什么都不做；示例里都带着。每个接口的请求和返回字段见开发者文档的[接口契约](../../dev/api.md)。

修改防火墙 MAC 名单、Wi-Fi MAC 名单或上网时段前，先调用 `POST /api/access-control/refresh`。可以把应答中的 `accessControl.routerRevision` 作为 `expectedRouter` 随写入发送。要修改两份名单，两次都带上同一个值。要避免覆盖别人在确认期间改过的内容，把 `accessControl` 里对应的 `firewallMacFilter`、`wifiMacFilter` 或 `timeRules` 的 `revision` 作为 `expectedRevision` 送出。每张表都有自己的版本。切换路由器后，旧确认会被拒绝。第二次失败时，第一次已生效的改动会保留。删除上网时段只用规则 `id` 指定目标。修改 UPnP、DMZ 或防火墙开关时，也可以把 `POST /api/settings/refresh` 返回的 `settings.routerRevision` 作为 `expectedRouter` 发给 `POST /api/control/security`。打开防火墙总开关或 MAC 过滤时，还可以带上 `accessControl.firewallMacFilter.revision` 作为 `expectedRevision`：烽燧先只读核对名单，名单变了或会断掉受保护的设备就返回 `400 VALIDATION_ERROR`，什么都不写。

<!-- api-routes:begin -->
### 读取

| 方法 | 路径 | 需要的权限 | 说明 |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/telemetry` | 任何令牌 | 最新的信号、载波、速率、流量和 WAN 状态，以及锁定状态和最近的告警 |
| `GET` | `/api/timeseries` | 任何令牌 | 查看历史速率、RSRP 和 SINR。`?preset=1h`（或 `6h`、`12h`、`24h`、`7d`、`30d`、`1y`），或 `?preset=custom&fromMs=…&toMs=…` |
| `GET` | `/api/year-reports` | 任何令牌 | 列出保存的副本。用 `?year=2026` 按自然年读取现有历史，`?year=auto` 在 1 月选上一年，其余月份选今年。`?id=…` 读取副本。加 `&date=YYYY-MM-DD` 只附上那一天的小时用量。`trend` 是只留下曲线的部分：速率、信号和温度，没有用量和在线时长，峰值可能只知道在哪个时段；`dates` 列出有统计的日期，`usage` 表示当天量到了用量。较早保存的副本没有这两个字段。`traffic.total` 和 `traffic.months[].bytes` 是烽燧自己量到的；烽燧的记录有缺口、路由器的计数又算得上是这个月的月份另带 `router`（路由器记的当月用量，可能偏少，个别情况偏多），这时 `traffic.shown` 是控制台显示的年度用量 |
| `GET` | `/api/neighbors` | 任何令牌 | 附近的基站（上一次扫描的结果） |
| `GET` | `/api/topology` | 任何令牌 | 已连接设备 |
| `GET` | `/api/settings` | 任何令牌 | 路由器设置：UPnP、DMZ、防火墙、Wi-Fi 7、天线、移动数据 |
| `GET` | `/api/access-control` | 任何令牌 | Wi-Fi 和防火墙 MAC 名单、上网时段 |
| `GET` | `/api/cellular` | 任何令牌 | 蜂窝设置（上一次读到的）：网络制式和路由器提供的选项、可切换的 SIM 卡槽、运营商怎么选、接入点（APN）、路由器自己的流量上限 |
| `GET` | `/api/session/status` | 任何令牌 | 烽燧和路由器之间的状态：是否在让位、是否熔断、自愈在做什么 |
| `GET` | `/api/device/profile` | 任何令牌 | 识别到的型号、固件和能力，以及它在「支持的设备」表里的那一行（不含设备标识） |
| `GET` | `/api/alerts` | 任何令牌 | 最近 100 条告警，以及每个通知渠道的发送统计 |
| `GET` | `/api/audit` | 任何令牌 | 审计日志：谁在什么时候改了什么（`?limit=`，最多 500 条） |

### 刷新

| 方法 | 路径 | 需要的权限 | 说明 |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/telemetry/refresh` | 任何令牌 | 马上读一次信号 |
| `POST` | `/api/neighbors/scan` | 任何令牌 | 马上扫描附近的基站 |
| `POST` | `/api/topology/refresh` | 任何令牌 | 马上读一次已连接设备 |
| `POST` | `/api/settings/refresh` | 任何令牌 | 马上读一次路由器设置 |
| `POST` | `/api/access-control/refresh` | 任何令牌 | 马上读取 Wi-Fi 和防火墙 MAC 名单、上网时段 |
| `POST` | `/api/cellular/refresh` | 任何令牌 | 马上读一次蜂窝设置 |

### 路由器控制

| 方法 | 路径 | 需要的权限 | 说明 | 请求体示例 |
| :--- | :--- | :--- | :--- | :--- |
| `POST` | `/api/control/band-lock` | 改动路由器 | 锁频段（`lteBands`、`nrBands`，`"all"` 为全部频段；只给一种制式时另一种不变） | `{"lteBands":["B1","B3"],"confirm":true}` |
| `POST` | `/api/control/cell-lock` | 改动路由器 | 锁小区；不给 `pci` 时只锁频点 | `{"rat":"NR","band":"N78","arfcn":650000,"pci":211,"confirm":true}` |
| `POST` | `/api/control/unlock` | 改动路由器 | 解除烽燧在这台路由器上支持的锁定 | `{"confirm":true}` |
| `POST` | `/api/control/reboot` | 改动路由器 | 重启路由器 | `{"confirm":true}` |
| `POST` | `/api/control/reconnect` | 改动路由器 | 重拨移动网络（不重启路由器） | `{"confirm":true}` |
| `POST` | `/api/control/security` | 改动路由器 | UPnP、DMZ、防火墙（`upnpEnabled`、`dmz`、`firewall`，只给要改的） | `{"upnpEnabled":false,"confirm":true}` |
| `POST` | `/api/control/wifi7` | 改动路由器 | Wi-Fi 7 多链路（`mloEnable`）和双频优选（`dbhoEnable`） | `{"mloEnable":true,"confirm":true}` |
| `POST` | `/api/control/antenna` | 改动路由器 | 天线：`auto`、`internal`、`external` | `{"mode":"auto","confirm":true}` |
| `POST` | `/api/control/mobile-data` | 改动路由器 | 打开或关闭移动数据 | `{"enabled":true,"confirm":true}` |
| `POST` | `/api/neighbors/router-scan` | 改动路由器 | 让路由器自己扫描附近的基站：扫描时最多断网一分钟，结果可能要等两分钟 | `{"confirm":true}` |
| `POST` | `/api/control/network-mode` | 改动路由器 | 网络制式：`auto`、`nr_sa`、`nr_nsa`、`nr_lte`、`lte`、`lte_tdd`、`lte_fdd`、`lte_wcdma`、`wcdma`、`gsm` 中路由器提供的（见 `GET /api/cellular`）；5G 模式单独设置的路由器（H165-383、部分品速固件）还可带 `fiveGMode`：`sa`、`nsa`、`sa_nsa`，只配 `auto`（`nr_sa` 只配 `sa`）。断网 3 分钟没恢复，烽燧自动改回 | `{"mode":"auto","confirm":true}` |
| `POST` | `/api/control/operator-scan` | 改动路由器 | 搜索附近的运营商网络：最长一分钟，期间可能断网 | `{"confirm":true}` |
| `POST` | `/api/control/operator` | 改动路由器 | 选运营商：`auto` 交回路由器自己选，`manual` 加 `plmn`（和可选的 `rat`）固定到一个网络。断网 3 分钟没恢复，烽燧自动改回 | `{"mode":"auto","confirm":true}` |
| `POST` | `/api/control/sim-slot` | 改动路由器 | 切换 SIM 卡槽：`physical`（实体卡）或 `embedded`（内置卡，`index` 是第几张）。断网 3 分钟没恢复，烽燧自动切回 | `{"kind":"physical","confirm":true}` |
| `POST` | `/api/control/sim-pin` | 改动路由器 | SIM 卡 PIN：`enter` 输入 PIN，`lock` / `unlock` 开关「开机要 PIN」。只发一次；路由器没有报告剩余次数、或只剩一次时不发。`accepted: false` 表示卡没有接受 | `{"action":"enter","pin":"1234","confirm":true}` |
| `POST` | `/api/control/airplane-mode` | 改动路由器 | 飞行模式：打开后路由器断开移动网络，烽燧不会自己关掉它 | `{"enabled":false,"confirm":true}` |
| `POST` | `/api/control/roaming` | 改动路由器 | 数据漫游：漫游时用不用流量 | `{"enabled":false,"confirm":true}` |
| `POST` | `/api/control/apn` | 改动路由器 | 接入点（APN）：`auto` 由路由器按 SIM 卡选，`manual` 加 `apn`（和可选的 `ipType`、`auth`、`username`、`password`）。断网 3 分钟没恢复，烽燧自动换回 | `{"mode":"auto","confirm":true}` |
| `POST` | `/api/control/data-limit` | 改动路由器 | 路由器自己的流量上限：`enabled`、`bytes`、`alertPercent`（到多少比例时提醒） | `{"enabled":false,"confirm":true}` |
| `POST` | `/api/control/traffic-reset` | 改动路由器 | 清零路由器自己记的流量统计 | `{"confirm":true}` |
| `POST` | `/api/control/ussd` | 改动路由器 | USSD：发送一条指令（`code`），`action` 为 `reply` 时回复运营商的提问，为 `cancel` 时结束会话。应答是运营商写的文字 | `{"code":"*100#","confirm":true}` |
| `POST` | `/api/session/reset-breaker` | 改动路由器 | 解除路由器账户被锁（错误码 108007）引起的熔断，并重新读取 `.env`；密码错误引起的熔断请在「烽燧设置 → 路由器」改正密码 | `{"confirm":true}` |
| `POST` | `/api/session/pause` | 改动路由器 | 暂停连接路由器 `minutes` 分钟（1–120）：这段时间烽燧不登录路由器、不发任何请求，到时间自动恢复；正在改动路由器、或还有改动在看守期内时不能暂停 | `{"minutes":30,"confirm":true}` |
| `POST` | `/api/session/resume` | 改动路由器 | 结束暂停，恢复连接路由器 | `{"confirm":true}` |
| `POST` | `/api/control/port-forwarding` | 改动路由器 | 替换虚拟服务器整表。先读 portForward 核对保留端口，确认外网开放范围。启用的行保存后就生效，限定来源不等于停用 | `{"revision":"<portForward.revision>","rules":[{"name":"Lab","enabled":false,"protocol":"tcp","wanPorts":"9443","lan":"192.0.2.21","lanPorts":"443","remote":"198.51.100.10"}],"confirm":true}` |
| `POST` | `/api/control/sip-alg` | 改动路由器 | 更改 SIP ALG 开关或端口。先读 sipAlg 检查上网模式，关闭时保留原端口 | `{"revision":"<sipAlg.revision>","enabled":true,"port":5060,"confirm":true}` |

### 设备上网管理

| 方法 | 路径 | 需要的权限 | 说明 | 请求体示例 |
| :--- | :--- | :--- | :--- | :--- |
| `POST` | `/api/control/wifi-access` | 管理设备上网 | 断开或恢复一台设备的 Wi-Fi（`block`、`unblock`） | `{"action":"unblock","macAddress":"02:00:5E:10:00:01","confirm":true}` |
| `POST` | `/api/control/wifi-mac-filter` | 管理设备上网 | Wi-Fi 黑白名单：`off`、`deny`、`allow`，或增删名单里的设备 | `{"mode":"off","confirm":true}` |
| `POST` | `/api/control/firewall-device-access` | 管理设备上网 | 断外网时加入禁止名单或移出允许名单，恢复时反向操作 | `{"action":"unblock","macAddress":"02:00:5E:10:00:01","confirm":true}` |
| `POST` | `/api/control/firewall-mac-filter` | 管理设备上网 | 增删防火墙 MAC 名单条目，或用整份新名单切换允许、禁止模式 | `{"remove":["02:00:5E:10:00:01"],"confirm":true}` |
| `POST` | `/api/control/time-rule` | 管理设备上网 | 新建或修改单设备上网时段，按 ID 删除整条时段会影响全部成员 | `{"action":"delete","id":"1","confirm":true}` |
| `POST` | `/api/lan-settings/refresh` | 任何令牌 | 按需读取局域网和安全设置，dhcp 返回地址池和固定 IP，ipFilter 和 domainFilter 分别返回 IP 或域名规则和版本，portForward 返回端口转发和限制，sipAlg 返回开关、端口和冲突，upnpMappings 只看设备申请的端口，routerLog 按需读取日志。settings 为 null 表示没读到，不等于没有条目。hidden 为 true 表示路由器在过滤关着时不给看名单，不等于名单是空的 | `{"section":"dhcp"}` |
| `POST` | `/api/control/ip-filter` | 管理设备上网 | 替换并选用一份 IP 过滤表。先读 ipFilter，保留原有规则，固定设备地址。过滤开关打开时，启用的行保存后就生效 | `{"revision":"<ipFilter.revision>","mode":"deny","rules":[{"enabled":true,"protocol":"tcp","lan":"192.0.2.21","wanPorts":"443"}],"confirm":true}` |
| `POST` | `/api/control/domain-filter` | 管理设备上网 | 替换并选用一份域名过滤表。先读 domainFilter，保留原有条目及其适用设备。过滤开关打开时，启用的行保存后就生效 | `{"revision":"<domainFilter.revision>","mode":"deny","rules":[{"enabled":true,"domain":"media.example.org","macAddresses":["02:00:5E:10:00:03"]}],"confirm":true}` |
| `POST` | `/api/control/device-nickname` | 管理设备上网 | 用设备列表里的 nickname.revision 设昵称、恢复原名、移除烽燧昵称或解决昵称冲突。nickname.reason 说明为什么只能存在烽燧里 | `{"revision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","nickname":"Desk","confirm":true}` |
| `POST` | `/api/control/dhcp-reservation` | 管理设备上网 | 为一台设备固定 IPv4 地址或解除 DHCP 绑定。verified 只表示绑定表已核对，设备续租或重连后才可能换地址。nameReplaced 表示地址已经固定，但路由器没有采用给的名字 | `{"action":"reserve","macAddress":"02:00:5E:10:00:02","ipAddress":"192.0.2.21","confirm":true}` |

### 短信

| 方法 | 路径 | 需要的权限 | 说明 | 请求体示例 |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/sms/status` | 读短信和验证码 | 短信数量和同步状态 |  |
| `GET` | `/api/sms/forwarding` | 只能在控制台 | 自动转发的号码、暂停状态和上次结果 |  |
| `POST` | `/api/sms/forwarding` | 只能在控制台 | 更改自动转发（带上当前 revision），只影响以后的新短信 | `{"action":"add","phone":"+353830000001","revision":0,"confirm":true}` |
| `GET` | `/api/sms/countries` | 读短信和验证码 | 国家和地区的电话区号 |  |
| `GET` | `/api/sms/threads` | 读短信和验证码 | 会话列表（`?filter=all`、`unread`、`otp`，`&search=`） |  |
| `GET` | `/api/sms/thread` | 读短信和验证码 | 一个会话的全部短信（`?key=` 号码或会话标识） |  |
| `GET` | `/api/sms/contacts` | 读短信和验证码 | 通讯录（`?search=`） |  |
| `GET` | `/api/sms/trash` | 读短信和验证码 | 「最近删除」里的短信 |  |
| `POST` | `/api/sms/preview` | 读短信和验证码 | 预览一条短信：分几段、用什么编码，不发送 | `{"phone":"+353830000001","content":"Hello"}` |
| `POST` | `/api/sms/sync` | 读短信和验证码 | 马上同步短信（`full` 或 `incremental`） | `{"mode":"incremental"}` |
| `POST` | `/api/sms/send` | 发短信、删短信、改通讯录 | 发短信（`phone`，或 `phones` 最多 5 个）；只发一次，失败不重发 | `{"phone":"+353830000001","content":"Hello","confirm":true}` |
| `POST` | `/api/sms/read` | 发短信、删短信、改通讯录 | 标为已读（`uids` 或 `threadKey`） | `{"threadKey":"+353830000001","confirm":true}` |
| `POST` | `/api/sms/delete` | 发短信、删短信、改通讯录 | 删除短信，放进「最近删除」 | `{"uids":["<uid>"],"confirm":true}` |
| `POST` | `/api/sms/trash/restore` | 发短信、删短信、改通讯录 | 从「最近删除」放回原来的会话 | `{"uids":["<uid>"],"confirm":true}` |
| `POST` | `/api/sms/trash/purge` | 只能在控制台 | 彻底删除「最近删除」里的短信 | `{"all":true,"confirm":true}` |
| `POST` | `/api/sms/contacts/upsert` | 发短信、删短信、改通讯录 | 新建或修改联系人 | `{"phone":"+353830000001","name":"Example","confirm":true}` |
| `POST` | `/api/sms/contacts/delete` | 发短信、删短信、改通讯录 | 删除联系人 | `{"id":"<id>","confirm":true}` |
| `POST` | `/api/sms/contacts/import-vcf` | 发短信、删短信、改通讯录 | 导入 vCard（`.vcf` 文件的内容） | `{"vcf":"BEGIN:VCARD…","confirm":true}` |

### 其他

| 方法 | 路径 | 需要的权限 | 说明 |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/health` | 不需要令牌 | 存活检查：版本、运行时长，路由器队列卡住时答 503 |
| `GET` | `/api/events` | 任何令牌 | 实时事件流（见[实时事件](#events)） |
| `GET` | `/metrics` | 任何令牌 | Prometheus 指标（打开后才有，见 [Prometheus 指标](#metrics)） |
<!-- api-routes:end -->

改动路由器的接口遵守和控制台一样的规则：在任何型号上，烽燧没有实现、或路由器不具备条件的写入返回 `409 DEVICE_UNVERIFIED_READ_ONLY`，你在「烽燧设置 → 设备」关掉的返回 `409 DEVICE_WRITE_DISABLED`，两种情况都不会给路由器发任何请求。型号还没读到，或还没识别到这项写入要的条件时，返回 `409 DEVICE_NOT_IDENTIFIED`，不写入，稍后再试（见[其他型号与品牌](other-routers.md#writes)）。

<a id="events"></a>

## 实时事件

`GET /api/events` 是 [Server-Sent Events](https://html.spec.whatwg.org/multipage/server-sent-events.html) 流。连上后先收到一条 `hello`（当前的状态），之后数据一变就推送：

```bash
curl -N -H "Authorization: Bearer <令牌>" http://<NAS 的 IP>:18384/api/events
```

每条消息有 `event:`（事件名）和 `data:`（一行 JSON）。另外每 15 秒有一行以 `:` 开头的心跳（`SSE_HEARTBEAT_MS`），客户端忽略它即可。流的开头有一行 `retry:`，让自己重连的客户端（`EventSource`）断线后等 5 到 10 秒再连，烽燧重启时各个客户端不会同时涌回来。断线重连后会重新收到 `hello`；烽燧不补发断线期间的事件。

<!-- api-events:begin -->
| 事件 | 什么时候发 |
| :--- | :--- |
| `hello` | 连上时先发当前状态、信号、锁定和短信计数。重连后 `historyRevision` 若有变化，清空缓存并重新查询图表 |
| `speed` | 有速率读数时发送（默认每 5 秒）。缺测的方向列在 `unreportedRates`（`download` 或 `upload`）里，对应的数值 0 仅为兼容旧客户端 |
| `telemetry` | 与 `GET /api/telemetry` 的 `telemetry` 相同。即使两向速率均缺测也会发送。`device.connectionInferred` 为真时，只能确认驻留小区，尚未确认外网连通。`traffic.unreportedUsage` 标明缺测的 `today`、`month`、`monthDownload` 或 `monthUpload`，这些项的数值 0 仅用于兼容 |
| `neighbors` | 附近的小区扫描完成（默认每 60 秒） |
| `topology` | 已连接设备读完（默认每 60 秒） |
| `settings` | 路由器设置读完或改动之后（没有定时推送） |
| `access-control` | Wi-Fi 和防火墙 MAC 名单、上网时段读完或改动之后 |
| `history:changed` | 历史设置已保存。记下 `historyRevision`，重新查询图表。clearLive 为真时还要清空已缓存的实时速率 |
| `settings:invalidated` | 当前路由器设置已无法确认。清空旧设置，等候重新读取。事件数据为空对象 |
| `router:changed` | 更换连接或路由器，清空之前的设备、访问控制和设置缓存。事件数据为空对象 |
| `session:pause` | 连接路由器被暂停，或暂停结束（主动恢复或到时间） |
| `session:avoidance` | 有人登录或退出路由器自己的管理页，烽燧开始或结束让位 |
| `control:applied` | 一项写操作完成（任何入口：控制台、令牌、智能体、自愈） |
| `alert` | 一条新告警 |
| `sms:new` | 收到一条新短信（每条一次）（要「读短信和验证码」） |
| `sms:sent` | 一条短信发完（任何入口）（要「读短信和验证码」） |
| `sms:updated` | 短信被标为已读、删除、恢复或彻底删除（要「读短信和验证码」） |
| `sms:sync` | 一次短信同步完成（要「读短信和验证码」） |
| `sms:status` | 短信计数或同步状态变了（要「读短信和验证码」） |
| `contacts:updated` | 通讯录变了（要「读短信和验证码」） |
<!-- api-events:end -->

- 连接数有上限：总共 `SSE_MAX_CLIENTS` 条（默认 32），每个地址 6 条，超出返回 `429 SSE_LIMIT_REACHED`。
- 令牌被撤销或到期时，用它打开的连接立即断开。

<a id="metrics"></a>

## Prometheus 指标

在控制台「烽燧设置 → 安全」打开（或在 `.env` 里设 `METRICS_ENABLED=true`）后，`GET /metrics` 返回 [Prometheus](https://prometheus.io/docs/instrumenting/exposition_formats/) 文本格式的指标：信号（RSRP、RSRQ、SINR）、载波和带宽、速率、流量、WAN 状态、短信数量、路由器自己报告的状态（电量与是否在充电、SIM 卡是否在等 PIN、飞行模式、漫游、CPU 与内存、各类温度传感器），会话和排队情况，以及烽燧自己的内存、CPU 和事件循环延迟。指标里没有任何设备标识。没打开时返回 `404`。

任何令牌都能读取指标，不需要勾选权限。Prometheus 的抓取配置：

```yaml
scrape_configs:
  - job_name: fengsui
    metrics_path: /metrics
    authorization:
      credentials: <令牌>
    static_configs:
      - targets: ["<NAS 的 IP>:18384"]
```

## 存活检查

`GET /api/health` 不需要令牌，返回版本和运行时长，适合存活监控工具。Docker 镜像自带的健康检查用的也是它。

如果路由器会话的队列被同一个任务占住超过 10 分钟（任何会话都不会这么久），它答 `503`、`"ok": false`：守护进程卡住了，重启就能恢复。`busySec` 是队列里正在跑的任务已经跑了多少秒（没有任务时为 `null`）。路由器离线、暂停连接或还没设置都不会让检查失败，所以断网不会引起重启。检查失败时 Docker 只把容器标成 unhealthy，不会自己重启；需要自动重启的话，在旁边跑一个 autoheal 之类的容器。
