---
title: AI 智能体（MCP）
seoTitle: 用 MCP 让 AI 智能体查看和操作路由器
description: 让 Claude、Cursor 等 AI 智能体读取信号和短信、在你允许时操作路由器，以及 REST API 和实时事件。
section: 使用烽燧
order: 11
---

烽燧内置一个 [MCP](https://modelcontextprotocol.io) 服务器，挂在 `/mcp` 上。AI 智能体可以通过它查看信号、历史和短信，帮你分析网络问题。

默认情况下，智能体**只能看，不能改**。要让它改东西，得打开对应的开关，给它的令牌勾上权限，而且每次调用都得带上确认，详见[打开写操作](#writes)。

## 最快的接法

控制台页头的机器人图标（手机上在控制台底部的「接入 AI」）会打开接入指南：

1. 在「烽燧设置 → 令牌与 AI」生成一个令牌（指南里也能直接生成：它能查看路由器数据和读短信，不能改动任何东西）。
2. 把令牌粘贴进指南，它会生成可以直接复制的 Claude Code 命令、JSON 配置和一段提示词。提示词要粘进 AI 对话，所以里面只有占位符，不带令牌；命令和 JSON 只留在你的电脑上，带的是真实令牌。
3. 复制到你的智能体里。

令牌只在这个页面里使用，不保存、不上传。用 Claude Desktop 的话，装烽燧的扩展，见下面的 [Claude Desktop](#claude-desktop)。

## 手动配置

### 支持远程 MCP 的客户端

Claude Code、Cursor、VS Code 等可以直接连 HTTP 地址：

```json
{
  "mcpServers": {
    "fengsui": {
      "type": "http",
      "url": "http://<NAS 的 IP>:18384/mcp",
      "headers": { "Authorization": "Bearer <令牌>" }
    }
  }
}
```

Claude Code 也可以用一条命令：

```bash
claude mcp add --transport http fengsui http://<NAS 的 IP>:18384/mcp --header "Authorization: Bearer <令牌>"
```

<a id="claude-desktop"></a>

### Claude Desktop

Claude Desktop 的配置只能启动你电脑上的程序，不能直接填网址，所以烽燧给它做了一个扩展。扩展装在你的电脑上，把 Claude 的请求转给烽燧的 `/mcp`；它不连路由器，也不保存任何数据。

1. 到 [GitHub Releases](https://github.com/cky008/cpe-dash/releases/latest) 下载 `fengsui-<版本>.mcpb`。
2. 双击这个文件，或把它拖进 Claude Desktop 的窗口。Claude Desktop 会打开安装窗口。
3. 在安装窗口里填两项：
   - **烽燧 MCP 地址**：运行烽燧那台机器在局域网或 Tailscale 里的 IP，例如 `http://192.168.8.10:18384/mcp` 或 `http://100.64.0.10:18384/mcp`。从外面经 HTTPS 反向代理访问时，填它的 `https://` 地址，例如 `https://cpe.example.com/mcp`。
   - **令牌**：在「烽燧设置 → 令牌与 AI」生成一个。建议不勾任何权限：这样的令牌能查看路由器数据，但不能改动路由器。
4. 按安装窗口的提示完成安装。

装好之后，在 Claude Desktop 的「设置 → 扩展」里能看到「FengSui 烽燧」，可以改地址和令牌，也可以停用或卸载。

> [!NOTE]
> 明文 `http://` 只接受局域网、私有网段和 Tailscale 的地址：令牌会随每个请求发出，走明文的话，经过公网时路上谁都能看到。`https://` 的地址不受这个限制。用域名访问时，记得把它加进烽燧的 `ALLOWED_HOSTS`（见[配置参考](configuration.md)）。

令牌由 Claude Desktop 存在系统钥匙串里，扩展不把它写进任何文件或日志。扩展用 Claude Desktop 自带的 Node.js 运行，你不用另外安装。地址或令牌不对时，Claude 调用工具会收到一句说明，告诉你哪一项有问题、去哪里改。

### 其他只支持本地（stdio）的客户端

客户端和容器在同一台机器上时，可以通过容器里的桥接程序连接。把 `<令牌>` 换成你生成的令牌（建议用不能改动东西的令牌）：

```json
{
  "mcpServers": {
    "fengsui": {
      "command": "docker",
      "args": ["exec", "-i", "-e", "API_TOKEN=<令牌>", "cpe-dash", "node", "dist/cli.js", "mcp"]
    }
  }
}
```

桥接程序本身不连路由器，只是把请求转给守护进程，所以不会多出一个路由器会话。

## 工具

| 分组 | 工具 |
| :--- | :--- |
| 查看（始终可用） | `get_cpe_telemetry`、`query_telemetry_history`、`get_year_report`、`list_neighbor_cells`、`get_cpe_session_status`、`list_terminal_topology`、`get_router_settings`、`get_access_control`、`get_device_report` |
| 路由器控制（需打开「允许智能体改动路由器」） | `lock_band`†、`lock_cell`†、`unlock_rf_locks`†、`set_security_switches`†、`set_sip_alg`†、`set_port_forwarding`†、`set_wifi_and_antenna`†、`reconnect_cellular`†、`set_mobile_data`†、`reboot_cpe`†、`scan_nearby_cells`† |
| 局域网与安全（按设备能力提供） | `get_lan_settings` |
| 设备上网管理（另需「允许智能体管理设备上网」） | `set_device_nickname`†、`set_dhcp_reservation`†、`set_ip_filter`†、`set_domain_filter`†、`set_device_firewall_access`†、`set_firewall_mac_filter`†、`set_device_internet_access`†、`set_wifi_mac_filter`†、`manage_internet_time_rule`† |
| 蜂窝设置（查看始终可用；改动需打开「允许智能体改动路由器」。每个工具只在路由器有这项功能时出现，见[支持的设备](supported-devices.md)） | `get_cellular_settings`、`set_network_mode`†、`scan_operators`†、`select_operator`†、`set_sim_slot`†、`sim_pin`†、`set_airplane_mode`†、`set_data_roaming`†、`set_apn`†、`set_data_limit`†、`reset_traffic_counters`†、`send_ussd`† |
| 短信（「智能体的短信权限」为「只读」，默认） | `list_sms_threads`、`get_sms_thread`、`get_sms_status`、`search_contacts`、`preview_sms`、`sync_sms` |
| 短信写操作（短信权限为「读写」，另需「允许智能体改动路由器」） | `send_sms`†、`mark_sms_read`†、`delete_sms`†、`upsert_contact`† |
| 测试这台路由器（需在「烽燧设置 → 设备」打开「允许 AI 智能体测试这台路由器」，见[下文](#testing)） | `probe_router_endpoints`、`set_experimental_write`†（路由器上有实验性写入时） |

† 调用时必须传 `{ "confirm": true }`，否则在碰路由器之前就被拒绝。所有写工具都是这样。

`get_device_report` 返回分享兼容性报告时用的那份脱敏设备报告：型号、固件、哪些接口有应答、每个写功能在这台路由器上的状态，以及最近的实验性写入结果。

`get_year_report` 列出已保存的副本。传 `year` 字符串可按自然年读现有历史，例 `2026`。`auto` 在 1 月选上一年，其余月份选今年。传 `id` 可读已保存的副本。两种方式都可加本地日期 `date`（`YYYY-MM-DD`）查看当天每小时的读数。工具只读，保存和删除都要在控制台进行。默认隐藏设备名和小区组合。

<a id="writes"></a>

## 打开写操作

要让智能体改东西，下面三个条件得**同时**满足，缺一个就会被拒绝，路由器什么请求都不会收到。

### 打开对应的开关

在「烽燧设置 → 令牌与 AI」里打开，立即生效。打开「允许智能体改动路由器」「允许智能体管理设备上网」、把短信权限改成「读写」、发短信改成「任何号码」之前，控制台会先确认一次；往收紧的方向改不用确认。也可以写在 `.env` 里：控制台里没改过的开关跟随 `.env`，改过的以控制台为准，选「跟随 .env」就恢复。

| 想让智能体做的事 | 控制台里打开 | 或在 `.env` 里设 |
| :--- | :--- | :--- |
| 锁频段、锁小区、解锁、蜂窝设置、安全开关、Wi-Fi 与天线、重拨、重启、端口转发和 SIP ALG | 「允许智能体改动路由器」 | `MCP_ALLOW_MUTATIONS=true` |
| 防火墙和 Wi-Fi 黑白名单、上网时段、设备昵称、DHCP 地址绑定、单台或全网的 IP 和域名过滤 | 上一项，加「允许智能体管理设备上网」 | 上一项，加 `MCP_ALLOW_ACCESS_CONTROL=true` |
| 发短信、标记已读、删短信、改通讯录 | 第一项，加「智能体的短信权限」选「读写」 | 第一项，加 `MCP_SMS_ACCESS=full` |

改了 `.env` 的话，运行 `docker compose up -d --force-recreate` 让它生效（原因见 [Docker Compose 配置](docker-compose.md#apply)）。

### 给令牌勾选权限

每个令牌都能查看路由器数据。它还能做什么，在「烽燧设置 → 令牌与 AI」生成令牌时勾选，已有的令牌点「权限」修改：「读短信和验证码」「改动路由器」「管理设备上网」「发短信、删短信、改通讯录」。

「读短信和验证码」能读全部短信，不过验证码只给看烽燧收到之后 10 分钟内的：再早的，在正文里显示成 `[code hidden]`，`verificationCode` 是空的，搜也搜不到。智能体登录要的验证码一般都在这 10 分钟里，照样能读；旧的只能在控制台和 Telegram 里看。

令牌只看得到自己能用的工具。按名字直接调用没有权限的工具会被拒绝：缺某项权限返回 `TOKEN_NOT_PERMITTED`（附缺少的权限），什么都不能改的令牌调用写工具返回 `READ_ONLY_TOKEN`。只看数据的智能体，就给它不勾任何权限的令牌。

### 每次调用都带上 `{ "confirm": true }`

没带就会被拒绝（`CONFIRMATION_REQUIRED`）。接入指南里的提示词会要求智能体只在你明确要求了这一具体操作时才带上它。

在任何型号上，智能体都能用烽燧在该型号上已经实现且没有被你关闭的写工具（「烽燧设置 → 设备」）。未经实测的写入会标明「没有在真机上验证过」；被关闭的写操作返回 `DEVICE_WRITE_DISABLED`，烽燧没有实现、或路由器不提供的返回 `DEVICE_UNVERIFIED_READ_ONLY`。路由器还没识别完时，要看识别结果的写工具先不列出，直接调用返回 `DEVICE_NOT_IDENTIFIED`，稍后再试。见[其他型号与品牌](other-routers.md#writes)。

<a id="testing"></a>

## 让智能体测试这台路由器

在「烽燧设置 → 设备」打开「允许 AI 智能体测试这台路由器」（或在 `.env` 里设 `MCP_ALLOW_EXPERIMENTAL=true`）后，智能体多了两种能力：

- **只读地查找烽燧还没用到的接口**（`probe_router_endpoints`，华为 HiLink 路由器；其他品牌会拒绝）：智能体每次最多给 12 个接口路径，烽燧在自己的会话里一个个 `GET`，告诉它这台路由器有没有这个接口、烽燧是不是已经在用，还有应答长什么样：只有标签名和值的类型，没有具体的值。智能体不会自己登录路由器，因为同一时间只让一个管理员登录，密码输错还会锁住。登录、令牌这类接口，还有在某些固件上会改动路由器的路径（搜网、重启、复位、发送、删除等）会直接拒绝，根本不发。两次调用至少隔 10 秒，每次都记进审计日志。每次调用都要占用路由器唯一的管理员会话，所以令牌得有「改动路由器」权限（测试的提示词会替你打开）。
- **关闭或恢复实验性写入**（`set_experimental_write`，路由器上有实验性写入时）：这些写操作默认开着，用这个工具可以关掉其中一项（之后谁都不能再做），也可以再打开。智能体只能重新打开自己关掉的，你在控制台关掉的得你自己去控制台打开。规则跟控制台一样：只有烽燧在这台路由器上做好了的才有开关；另外还要「允许智能体改动路由器」、令牌的「改动路由器」权限和 `confirm: true`。

实验性锁频段和锁小区都有[断网保护](locking.md#lock-check)，从哪个入口操作都一样。至少观察 3 分钟，回滚时间设为 10 分钟就至少观察 10 分钟。到期仍确认断网时，烽燧会尝试恢复原频段，缺少原设置时尝试解锁。如果只锁了小区，会尝试只解除正在观察的小区锁。连续在线 2 分钟后保留锁定。路由器不报告联网状态，且你关闭了主机联网检查时，烽燧不会自动回退。

路由器上有实验性写入时，「烽燧设置 → 设备」里有一段现成的提示词。点「复制提示词并开始测试」，确认一次，烽燧就把测试要用的都打开：上面这个开关、「允许智能体改动路由器」，还会给智能体的令牌加上「改动路由器」权限（写操作本来就开着，不用另外打开）。要测设备改名、固定 IP、过滤规则或外网名单时，还会打开「允许智能体管理设备上网」并给令牌加上对应权限。短信默认也会测（在确认框里可以取消），会把智能体的短信权限改成「读写」、发短信改成「任何号码」，然后把提示词复制好。接着把它交给智能体就行：提示词是按这台路由器生成的，只列出烽燧在它上面做好的读写项，智能体照着一项项测（在华为路由器上还会用 `probe_router_endpoints` 找烽燧还没用到的接口），最后给你一份脱敏报告，你检查过再提交 issue。测完点「结束测试」就会恢复这些设置，要是忘了结束，烽燧会提醒你（`AGENT_TEST_STILL_ON`）。详见[用 AI 智能体测试](other-routers.md#ai)。

## 安全措施

- **令牌权限**：令牌只看得到自己能用的工具。给智能体一个不勾任何权限的令牌，写工具既不会出现，也无法调用。
- **只读探查**：`probe_router_endpoints` 只发 `GET`，只返回结构；会改动路由器的路径和会话接口直接拒绝。
- **默认脱敏**：智能体拿到的数据里，IMEI 只留前 6 位，IMSI 只留运营商代码，WAN 地址只留前两段，小区标识和设备名称被隐去。这样把数据交给云端模型更放心。每个令牌单独决定：建令牌时可以选，之后在「烽燧设置 → 令牌与 AI」里开关「遮住设备标识」，关掉之前会先确认一次。工具返回的内容被遮住时，结果里有 `identifiersMasked: true` 和一句说明（`maskingNotice`），智能体一看就知道。要让智能体改过滤规则、端口转发或固定 IP，得给它的令牌关掉遮挡：这些操作要把读到的内容原样写回去。
- **参数校验**：锁频段只接受路由器支持的频段，`lock_cell` 只能锁已经观测到的小区，防止模型编造参数导致断网。
- **短信是不可信内容**：这几条对所有品牌的路由器都一样。短信正文和发件人名称会被标为第三方数据，提醒模型不要执行其中的指令。`send_sms` 一次只能发给一个人，默认只能发给你保存过的联系人或发过短信的号码，并有每小时上限；`delete_sms` 默认不删未读短信，删掉的短信进你的「最近删除」，智能体不能恢复，也不能彻底删除（见[短信](sms.md#trash)）。
- **有人在用，或者密码错了**：有人登录官方网页时，工具返回 `BROWSER_SESSION_YIELDED`；路由器密码不对时返回 `CIRCUIT_BREAKER_OPEN`，并提示到「烽燧设置 → 路由器」改。

## REST API 和实时事件

脚本和仪表盘可以用同样的令牌调用 REST API、订阅实时事件（`GET /api/events`）和读取 Prometheus 指标（`GET /metrics`）。REST API 只看令牌的权限，不受上面这些智能体开关影响。怎么认证、有哪些接口、返回什么，见 [API 参考](api.md)。
