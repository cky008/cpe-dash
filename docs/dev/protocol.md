# 华为 HiLink 协议与算法

> **目标硬件**：华为 5G CPE Ultra 6 (`H168-383` / 硬件代号 `WL1H168M`)  
> **实测固件**：`4.4.0.1 (H1006SP19C00)` | **WebUI 版本**：`WEBUI 4.4.0.1 (W2SP24C03)`  
> **适用范围**：烽燧读写华为 HiLink 路由器的权威资料：会话与登录、已验证的接口与报文、锁频与锁小区算法（短信接口见 3.8 节；其他华为型号的未验证资料见附录 A）。对外接口见 [`api.md`](api.md)，架构见 [`architecture.md`](architecture.md)，每项实现的依据见 [`sources.md`](sources.md)  
> **脱敏审计承诺**：本文档全部报文样本均严格遵循 RFC 5737 / RFC 3849 / RFC 7042 与合成占位符规范，零真实密码、零真实公网 IP、零真实 MAC/IMEI/IMSI/ICCID/TAC/CellID；PCI、频点（EARFCN / NR-ARFCN）与载频同样换成了合成值（这些参数组合起来能定位到具体基站）。

---

## 1. 资料来源

本规范所有路由、字段语义、编码进制与位运算公式均经过以下两路证据源交叉印证：

1. **真机 WebInspector HAR 全量抓包审计**（`754` 条 HTTP 事务，提取去重 `122` 个 `/api/*` 接口、`17` 个 `/config/*.xml` 静态配置与 `44` 个 Vue 3 Webpack 组件包 `/js/*-vue.js`，覆盖 `150` 个 Vuex `commonGet`/`commonPost` 符号分发动作）。
2. **局域网 `192.168.8.1` 真机非破坏性探针实测**（`scripts/probe-*.ts` 共 8 组探针全部实机跑通；锁频段掩码与锁小区载荷由 `probe:locking` 对账真机频段表，见第 4、5 节）。

---

## 2. 会话生命周期、双层真人避让与错误码断路器规范

### 2.1 SCRAM-SHA256 + 非钳位大端 Curve25519 + AES-256-GCM 握手状态机

```mermaid
sequenceDiagram
    participant C as HuaweiCpeClient (cpe-dash)
    participant R as H168-383 (192.168.8.1)

    C->>R: 1. GET /api/user/state-login (免登录预检)
    R-->>C: <State>-1</State><lockstatus>0</lockstatus>
    Note over C: 若 lockstatus=1 -> 立即触发 108007 断路器锁死<br/>若 State!=-1 且 respectBrowserSession=true -> 立即返回 null 让位

    C->>R: 2. GET /api/monitoring/status (Update-Cookie: UpdateCookie)
    R-->>C: Set-Cookie: SessionID=... + __RequestVerificationTokenone

    C->>R: 3. POST /api/user/challenge_login (username, firstnonce, mode=1)
    R-->>C: salt (64-hex), iterations (1000), servernonce + 新 CSRF Token
    Note over C: 若跨 IP 真人在线返回 108003/108009 -> 第 2 层避让立即返回 null<br/>若返回 108006 -> 立即触发防爆破断路器锁死

    C->>R: 4. POST /api/user/authentication_login (clientproof, finalnonce)
    R-->>C: serversignature, ecc_server_pubkey, ecc_pubkey_signature + 双 Token 池
    Note over C: 校验 SCRAM ServerSignature 与 HMAC(serverKey, ecc_server_pubkey)<br/>生成非钳位大端 Curve25519 共享密钥 shareKeyHex

    C->>R: 5. 并发执行业务 GET / POST (明文 XML / JSON 或 enc-type=1|2|3 AES-256-GCM)
    R-->>C: 业务响应报文 (动态消费并补充 32 字符 CSRF Token 池)

    C->>R: 6. [finally 无条件执行] POST /api/user/logout (<Logout>1</Logout>)
    R-->>C: <response>OK</response>
```

#### 核心密码学细节（已封装于 [`src/protocols/hilink/crypto.ts`](../../src/protocols/hilink/crypto.ts)）
1. **SCRAM-SHA256 派生顺序（注意 HMAC 参数顺序与标准 RFC 相反，系华为私有实现）**：
   - `saltedPwd = PBKDF2-HMAC-SHA256(latin1(password), hex(salt), iterations, 32)`
   - 烽燧只接受 100 到 1000000 轮的挑战（`SCRAM_MIN_ITERATIONS` / `SCRAM_MAX_ITERATIONS`）：轮数过少的挑战让截获的证明容易被离线破解，此时不发送证明，按登录方式错误结束；H168-383 要 1000 轮。PBKDF2 在事件循环之外计算，登录时不会卡住 HTTP 与 MCP 请求
   - `clientKey = HMAC-SHA256(key = "Client Key", data = saltedPwd)`
   - `storedKey = SHA256(clientKey)`
   - `authMsg = utf8("${firstNonce},${serverNonce},${serverNonce}")`
   - `clientSig = HMAC-SHA256(key = authMsg, data = storedKey)`（注意：`authMsg` 作为 HMAC Key！）
   - `clientProof = clientKey XOR clientSig`
   - `serverKey = HMAC-SHA256(key = "Server Key", data = saltedPwd)`
   - `expectedServerSig = HMAC-SHA256(key = authMsg, data = serverKey)`
   - `eccPubSigCheck = HMAC-SHA256(key = serverKey, data = hex(ecc_server_pubkey))`
   - 签名不符时登录失败。路由器签过一次之后（记在 `state.json` 的 `eccSigned`），不带签名的密钥同样结束并登出会话，`/api/webserver/publickey` 取到的未签名密钥也不再代替（`CPE_REQUIRE_ECC_SIGNATURE`，默认开启）；从没签过名的路由器照旧
   - 路由器自己的登录页与上面逐项一致（2026-11-09 对照固件 4.4.0.1 不登录就能取到的 `js/main.js` 核实）：密码输入框里的字符串直接交给 node-forge 的 PBKDF2，没有先转成 UTF-8。forge 把字符串的每个 UTF-16 码元当作一个字节，U+0000–U+00FF 正好是 latin1；更高的码元没有确定的字节形式，两边可能不同，所以路由器密码应只用可打印 ASCII。密码含 U+00FF 以上字符时烽燧不发送证明，直接以登录方式错误结束，免得错误的证明计入路由器的密码错误次数。登录后 `serversignature` 与 `ecc_pubkey_signature` 两项都必须相符，缺一项也算登录失败（烽燧对从没签过名的其他型号放宽 ECC 签名，见上一条）
   - 登录页还有一个烽燧没有实现的分支：`challenge_login` 的应答带 `newType=1`、`newSalt`、`newIterations` 时，页面用新的盐与迭代次数再派生一次，在 `authentication_login` 里附上 `newStoredKey`、`newServerKey` 与 `hashOldNewPwd`（这两项与 `clientproof` 的十六进制串拼接后取 SHA-256），让路由器换用新的密码哈希。这会改写路由器保存的凭据，烽燧不做；H168-383 4.4.0.1 上没有见过 `newType=1`
2. **非钳位大端 Curve25519 (`curve25519Mul`)**：
   - 素数域 $p = 2^{255} - 19$，$A_{24} = 121665$，基点 $u = 9$；
   - 私钥为 32 字节随机数直接按**大端序**解析为 `BigInt`（**严禁执行 RFC 7748 小端反转与低 3 位清零钳位**），左移 256 位内保持 `64` 个十六进制字符定长输出。
3. **AES-256-GCM 载荷加解密 (`enc-type=1|2|3`)**：
   - URL 追加查询串：`?ecc-client-pubkey=<64-hex>&enc-type=<1|2|3>`（`1`=请求明文/响应密文，`2`=请求密文/响应明文，`3`=双向密文）；
   - Key = `shareKeyHex` 前 64 个 hex 字符（32 字节），AAD = **16 个零字节**（`Buffer.alloc(16, 0)`）；
   - 密文十六进制串结构：`[4字节小端序明文长度 Header (8 hex)] + [12字节随机 IV (24 hex)] + [16字节 AuthTag (32 hex)] + [Ciphertext]`（AuthTag 位于密文**之前**）；
   - 以上格式以 [`src/protocols/hilink/crypto.ts`](../../src/protocols/hilink/crypto.ts) 的 `aesGcmEncrypt` / `aesGcmDecrypt` 为准。仓库内目前仅有自洽往返测试覆盖，Phase 2 路由均未使用加密通道；后续启用前应先用真机加密响应完成一次解密验证。

---

### 2.2 真机实测会话占用耗时与双层真人避让机制

在局域网直连实测（[`scripts/probe-session-avoidance.ts`](../../scripts/probe-session-avoidance.ts)）中记录的真实耗时基准与固件行为：

| 操作场景 | 实测会话占用窗口 (`lastSessionHoldMs`) | 实测结论 |
| :--- | :--- | :--- |
| 单接口轻量采集（如 `status` / `traffic` / `HostInfo`） | **`25 ms – 47 ms`**（3 轮均值 `26 ms`） | 远低于 `200 ms` 设计上限，`logout` 后路由器瞬间恢复 `State=-1` |
| 5 接口并发采集（3CA 射频 + 邻区 + PLMN + RI） | **`219 ms – 443 ms`** | 单次短连一次性拉齐全部射频上下文 |
| 18 接口全量并发采集（Wi-Fi 7 + 天线 + DHCP + APN + SNTP） | **`130 ms – 260 ms`** | 证明 `Promise.all` 批处理可在单次瞬时窗口内完成全站巡检 |

#### ⚠️ 固件 `4.4.0.1` 会话作用域关键实测发现与双层避让契约
1. **Cookie 作用域特性**：在 H168-383 固件 `4.4.0.1` 上，`GET /api/user/state-login` 携带有效 `SessionID` Cookie 时返回 `<State>0</State><accounts_number>1</accounts_number>`；但**不携带 Cookie 的外部进程**请求同一接口时，固件可能返回 `<State>-1</State>`。
2. **同源 IP 与跨 IP 差异**：
   - **同源 IP**（如本机同时打开浏览器与运行探针）：瞬时探针完成 `login -> GET -> logout` **不会踢掉**同 IP 浏览器的活跃 `SessionID`（实测浏览器会话全程保持认证态）。
   - **跨局域网 IP**（生产典型拓扑：群晖 NAS `192.168.8.10` 轮询 vs 用户电脑/手机 `192.168.8.44` 登录网页后台）：当用户电脑已登录时，NAS 发起 `challenge_login` / `authentication_login` 会收到硬件级排他错误码 **`108003`**（已有其他管理员登录）或 **`108009`**（会话被占用），且**不会踢掉真人浏览器**。
3. **双层自动避让实现（[`HuaweiCpeClient.withSession()`](../../src/protocols/hilink/client.ts)）**：
   - **第 1 层（免握手预检）**：调用 `GET /api/user/state-login`，若 `State !== "-1"`，零 SCRAM 开销直接自增 `browserYieldCount` 并返回 `null`。
   - **第 2 层（跨 IP `108003`/`108009` 静默让位）**：当 `respectBrowserSession: true`（默认开启）且握手捕获 `isSessionOccupied` (`108003` / `108005` / `108009`) 时，禁止延迟重试，立即自增 `browserYieldCount`、执行 `finally` 清理并返回 `null`。

---

### 2.3 错误码全景矩阵与 `108006`/`108007` 熔断断路器规则

| 错误码 | 固件含义 | `HuaweiCpeClient` 强制处置策略 |
| :--- | :--- | :--- |
| `100002` | 系统不支持该接口 (`No support`) | 抛出非致命 `CpeApiError`（例如 `/api/monitoring/daily-data-limit`、`/api/ntwk/ethwanrate`）；调用方按特性降级处理 |
| `100003` | 权限不足、未登录或前置动作未触发 (`Unauthorized`) | 抛出非致命 `CpeApiError`（注意：`GET /api/net/lock-freq` 与未触发 `POST` 前的 `GET /api/diagnosis/ping_result` 均返回 `100003`） |
| `100004` | 系统繁忙 (`System busy`) | 非致命异常，等待下一轮轮询周期 |
| `100005` / `100006` | XML 格式错误 / 参数越界 (`Format / Parameter error`) | 立即终止当前控制指令并校验 `BandMask` / `PCI` / `ARFCN` 入参 |
| `108001` / `108002` / **`108006`** | 用户名或管理密码错误 (`Authentication failed`) | **立即触发防爆破断路器 (`CircuitBreaker`) 永久锁死**！严禁任何自动重试（H168-383 连续错 3 次即锁机），后续调用零网络请求直接短路报错，须人工修正 `.env` 并调用 `resetCircuitBreaker()` |
| **`108007`** | 密码错误超限，硬件账户已锁定 (`Login locked`) | **立即触发防爆破断路器锁死**，记录 `<remainwaittime>` 秒数 |
| `115002` | 路由器要求先修改管理密码 (`Password modify`；未在 H168-383 上见过，来自附录 A.5) | 同样熔断、不自动重试：先在路由器网页改密码，再在控制台保存新密码 |
| **`108003`** / `108005` / **`108009`** | 其他管理员已在线 / 会话被占用 (`Session occupied`) | `respectBrowserSession: true` 时立即静默让位返回 `null`；显式控制指令可按需提示“当前已有管理员在线” |
| `108010` | 登录过于频繁 (`Too frequent login`) | 退避至下一轮 `POLL_INTERVAL_MS`（建议 `>= 5000ms`） |
| `125001` / `125002` / `125003` | CSRF Token 错误 / 会话过期 / Session Token 无效 | 单次短连失效，`finally` 清理后由下一次 `withSession()` 重新获取干净会话 |

---

### 2.4 会话占用上限与采集保真规则（Phase 2.5）

1. **单会话占用上限**：`HuaweiCpeClient.withSessionDetailed()` 为每个会话（登录到登出）设置截止时间（`sessionMaxHoldMs`，默认 `90s`，运行时取 `max(90s, SMS_SEND_STATUS_TIMEOUT_MS + 30s)`）。会话内所有请求共用截止信号，登录与业务函数都与之竞速；到期后在途请求立即中止，`finally` 中的 `POST /api/user/logout` 改用独立的新信号执行，互斥锁随即释放（错误类型 `CpeSessionDeadlineError`）。`authentication_login` 发出后、路由器应答前一律视为「可能已登录」，因此被中止的握手同样会执行登出。截止或登出开始后，仍在运行的业务代码在该会话上发出的请求会在本地直接失败（`CpeSessionDeadlineError` / `CpeSessionClosedError`），不会携带已登出的 Cookie 再访问路由器。
   - **取消**（Phase 2.5 第二轮）：`HuaweiCpeClient.abortActiveSession(reason)` 取消当前会话：在途请求中止，尚未开始的登录与占用重试不再发生，`finally` 登出照常执行。守护进程停机时调度器先给在途会话 2s 宽限，再以 `SchedulerStoppedError` 取消，保证进程退出前释放管理员槽位。
   - **短信发送例外**：`send-sms` 被路由器接受后消息已在发送途中；之后的任何失败（截止、取消、断线）都报告为「已提交、状态未确认」，绝不报告为发送失败，以免重发。
2. **读取失败绝不变成数据**：会话内的可选读取只在路由器返回 CPE 错误码（如 `100002`）时降级为空；超时、连接重置等传输层失败使整个快照失败。遥测核心接口（`/api/device/signal`、`/api/monitoring/status`、`/api/monitoring/traffic-statistics`、`/api/monitoring/month_statistics`）与全部路由器配置接口必须成功。
3. **读-改-写**：`/api/security/firewall-switch`、`/api/security/dmz` 的写入以严格读取的当前值为基础，读取失败或缺字段即在任何写入之前中止。`/api/wlan/wlandbho` 同样先读，读不到就不写，但只发要改的那一项，不把另一项一起写回（3.7 节）。
4. **唯一 CPE 进程**：只有 `serve` 守护进程连接 CPE，并独占数据目录（`state.json.lock`）。`cpe-dash mcp` 是转发到守护进程 `/mcp` 的零状态 stdio 桥接，不会登录 CPE。跨主机的第二个守护进程由签名 LAN 信标（UDP `18385`，密钥派生自控制台保存的路由器密码）发现，较晚启动者待机、不登录 CPE。

---

## 3. 已验证 API 路由与脱敏报文全量字典

> **通用请求头规范**：
> - 所有请求统一携带：`X-Requested-With: XMLHttpRequest`、`_ResponseSource: Broswer`（注：固件原生拼写即为 `Broswer`）；
> - 所有 `POST` 请求额外携带：`Content-Type: application/x-www-form-urlencoded; charset=UTF-8`、`Cookie: SessionID=...` 以及单次消费的 32 字符 `__RequestVerificationToken` 请求头；
> - 每次 `POST` 响应头会返回新的 `__RequestVerificationToken`（登录成功时返回 64 字符拼接串或 `__RequestVerificationTokenone` + `two`）。

### 3.1 鉴权与会话管理接口

#### `GET /api/user/state-login`（免登录预检）
- **加密模式**：明文 XML
- **最小完备脱敏响应样本**：
```xml
<?xml version="1.0" encoding="UTF-8"?>
<response>
  <extern_password_type>1</extern_password_type>
  <wifipwdsamewithwebpwd>0</wifipwdsamewithwebpwd>
  <rsapadingtype>1</rsapadingtype>
  <lockstatus>0</lockstatus>
  <remainwaittime>0</remainwaittime>
  <State>-1</State>
  <password_type>4</password_type>
  <firstlogin>0</firstlogin>
  <history_login_flag>0</history_login_flag>
  <accounts_number>1</accounts_number>
</response>
```
*(注：携带已登录 `SessionID` 时 `<State>` 为 `0`，并额外返回 `<Username>admin</Username><userlevel>2</userlevel>`。)*

#### `GET /api/webserver/token`
- **加密模式**：明文 XML（取 `<token>` 后 32 位作为初始 `__RequestVerificationToken`）
```xml
<?xml version="1.0" encoding="UTF-8"?>
<response>
  <token>0000000000000000000000000000000011111111111111111111111111111111</token>
</response>
```

#### `POST /api/user/logout`
- **请求体**：
```xml
<?xml version="1.0" encoding="UTF-8"?><request><Logout>1</Logout></request>
```
- **响应体**：`<?xml version="1.0" encoding="UTF-8"?><response>OK</response>`

---

### 3.2 3CA 载波聚合、高阶射频与基站参数接口

#### `GET /api/device/signal`（主小区 PCC + 5G NR 锚点 + MCS + 发射功率核心遥测）
- **鉴权要求**：需 `SessionID` Cookie | **编码**：明文 XML
- **完整响应样本**（字段与格式取自真机，标识与小区参数为合成值）：
```xml
<?xml version="1.0" encoding="UTF-8"?>
<response>
  <pci>211</pci>
  <sc></sc>
  <cell_id>134217758</cell_id>
  <rsrq>-5.5dB</rsrq>
  <rsrp>-87dBm</rsrp>
  <rssi>-72dBm</rssi>
  <sinr>13dB</sinr>
  <rscp></rscp>
  <ecio></ecio>
  <mode>7</mode>
  <ulbandwidth>20MHz</ulbandwidth>
  <dlbandwidth>20MHz</dlbandwidth>
  <txpower>PPusch:12dBm PPucch:-9dBm PSrs:0dBm PPrach:-3dBm</txpower>
  <tdd></tdd>
  <ul_mcs>mcsUpCarrier1:27@256QAM</ul_mcs>
  <dl_mcs>mcsDownCarrier1Code0:20@256QAM mcsDownCarrier1Code1:18@64QAM</dl_mcs>
  <earfcn>DL:300 UL:18300</earfcn>
  <rrc_status>1</rrc_status>
  <rac></rac>
  <lac></lac>
  <tac>10001</tac>
  <band>20MHz@300(B1) + 20MHz@1850(B3) + 100MHz@650000(N78)</band>
  <bandInfo>B1</bandInfo>
  <nei_cellid></nei_cellid>
  <plmn>27201</plmn>
  <ims>0</ims>
  <wdlfreq></wdlfreq>
  <lteulfreq>19500</lteulfreq>
  <ltedlfreq>21400</ltedlfreq>
  <transmode>TM[4]</transmode>
  <enodeb_id>0524288</enodeb_id>
  <cqi0>12</cqi0>
  <cqi1>11</cqi1>
  <ulfrequency>1950000kHz</ulfrequency>
  <dlfrequency>2140000kHz</dlfrequency>
  <nrulbandwidth>100MHz</nrulbandwidth>
  <nrdlbandwidth>100MHz</nrdlbandwidth>
  <nrulmcs>NRmcsUpCarrier1:20@256QAM</nrulmcs>
  <nrdlmcs>NRmcsDownCarrier1Code0:17@64QAM NRmcsDownCarrier1Code1:0</nrdlmcs>
  <nrtxpower>PPusch:23dBm PPucch:23dBm PSrs:0dBm PPrach:5dBm</nrtxpower>
  <nrearfcn>650000</nrearfcn>
  <nrulfreq>3750000kHz</nrulfreq>
  <nrdlfreq>3750000kHz</nrdlfreq>
  <nrsinr>8dB</nrsinr>
  <nrrsrp>-95dBm</nrrsrp>
  <nrrsrq>-10.0dB</nrrsrq>
  <nrrssi>-72dBm</nrrssi>
  <nrbler>0</nrbler>
  <nrrank>1</nrrank>
  <nrcqi0>12</nrcqi0>
  <nrcqi1>11</nrcqi1>
  <scc_pci>211</scc_pci>
</response>
```

#### `GET /api/device/seccellinfo`（次载波聚合分量表 SCC）
- **编码**：明文 XML（分号 `;` 分隔行，逗号 `,` 分隔 **8 列**：`earfcn,band,bandwidth,pci,rsrp,rsrq,rssi,sinr;`）
```xml
<?xml version="1.0" encoding="UTF-8"?>
<response>
  <lteseccell_list>1850,B3,20MHz,211,-84dBm,-6dB,-70dBm,14dB;</lteseccell_list>
  <nrseccell_list>650000,N78,100MHz,211,-95dBm,-10dB,-72dBm,8dB;</nrseccell_list>
</response>
```

#### `GET /api/device/ri`（4G LTE MIMO 空间流数 Rank Indicator）
```xml
<?xml version="1.0" encoding="UTF-8"?>
<response><ri>2</ri></response>
```

#### `GET /api/net/cell-info`（十六进制 ECI 与 TAC 交叉校验）
```xml
<?xml version="1.0" encoding="UTF-8"?>
<response>
  <cellinfo>0800001E</cellinfo>
  <lac>2711</lac>
</response>
```
*(真机数学恒等已验证：`parseInt("0800001E", 16) === 134217758 === Number(cell_id)`；`parseInt("2711", 16) === 10001 === Number(tac)`。)*

#### `GET /api/net/current-plmn`（当前注册运营商与接入制式）
```xml
<?xml version="1.0" encoding="UTF-8"?>
<response>
  <State>0</State>
  <FullName>Carrier-Lab</FullName>
  <ShortName>CARRIER</ShortName>
  <Numeric>27201</Numeric>
  <Rat>7</Rat>
  <Spn></Spn>
</response>
```

---

### 3.3 4G / 5G 邻区基站扫描接口

#### `GET /api/device/nbrcellinfo`
- **编码**：明文 XML（分号 `;` 分隔行，逗号 `,` 分隔 **7 列**：`earfcn,band,pci,rsrp,rsrq,rssi,sinr;`，未测出项为 `--`）
```xml
<?xml version="1.0" encoding="UTF-8"?>
<response>
  <nbrcell_ltelist>1850,B3,211,-87dBm,-10dB,-69dBm,--;1850,B3,142,-93dBm,-16dB,-69dBm,--;300,B1,142,-96dBm,-12dB,-70dBm,--;</nbrcell_ltelist>
  <nbrcell_nrlist></nbrcell_nrlist>
</response>
```

---

### 3.4 锁频段 (`BandMask`) 与锁小区 (`PCI + ARFCN`) 控制接口

#### `GET /api/net/net-feature-switch`（硬件锁频/锁频点能力开关读取）
```xml
<?xml version="1.0" encoding="UTF-8"?>
<response>
  <net_premode_switch>2</net_premode_switch>
  <lteband_switch>0</lteband_switch>
  <select_band_switch>1</select_band_switch>
  <lock_freq_switch>3</lock_freq_switch>
  <antenna_select_switch>0</antenna_select_switch>
  <reconnect_switch>1</reconnect_switch>
  <net_mode_enable>1</net_mode_enable>
</response>
```

#### `GET / POST /api/net/net-mode`（网络制式切换与 4G LTE 频段掩码读写）
- **`GET` 响应样本**：
```xml
<?xml version="1.0" encoding="UTF-8"?>
<response>
  <NetworkMode>00</NetworkMode>
  <NetworkBand>2000004680380</NetworkBand>
  <LTEBand>40000007A0880800D5</LTEBand>
  <networkOption>2</networkOption>
  <LTEBandOption>0</LTEBandOption>
</response>
```
- **`POST` 锁定 4G B1+B3 频段请求模板**（`NetworkMode`: `00`=自动, `03`=仅4G, `08`=仅5G）：
```xml
<?xml version="1.0" encoding="UTF-8"?>
<request>
  <NetworkMode>00</NetworkMode>
  <NetworkBand>3fffffff</NetworkBand>
  <LTEBand>5</LTEBand>
  <networkOption>2</networkOption>
</request>
```
- **网络制式与锁频的关系（2026-11-13 真机核对，[#3](https://github.com/cky008/cpe-dash/issues/3)）**：这个接口只接受「当前制式的那一个字段」：`00` 配 `networkOption`，`03` 配 `LTEBandOption`；不带、或者配错（`03` 配 `networkOption`）都以 `-1` 拒绝。上面的锁频请求在默认制式（`00` + `networkOption 2`）下逐字节不变；用户改过制式时，烽燧带上 5 秒轮询读到的那个字段（`03` 时换成 `<LTEBandOption>`），锁频之后制式不变（`NetModeKeep`，[`src/drivers/huawei/band-lock.ts`](../../src/drivers/huawei/band-lock.ts)）。仅 4G 时烽燧拒绝锁 5G 频段（路由器自己的锁频页这时也去掉 `nr_info`）。切换制式本身见附录 A.12.1。

#### `POST /api/net/lock-freq`（5G NR 锁频段 & 4G/5G 锁频点/锁小区统一控制）
- **重要边界**：H168-383 零售固件 `4.4.0.1` 上 `GET /api/net/lock-freq` 返回 `[CPE 100003]`（仅开放 `POST` 下发），因此 Phase 2 后端须在本地加密状态文件 [`data/state.json`](../../src/encrypted-file.ts) 中持久化当前用户下发的锁小区/NR 锁频配置，并与 `/api/device/signal` 实测驻留频点/PCI 对账校验！
  - **实现状态**：本地持久化已实现（`lockState`）；Phase 2.5 起由 [`verifyLockState()`](../../src/cpe-domain.ts) 对账：LTE 频段掩码以 `GET /api/net/net-mode` 的 `<LTEBand>` 读回（真机解锁时为 `40000007a0880800d5`，即 14 个全频段）；NR 锁频段与锁小区对照 `/api/device/signal` 的主小区（`<bandInfo>`、`<earfcn>` 的 `DL:`、`<pci>`）、`<band>` 载波聚合横幅与 `/api/device/seccellinfo` 辅小区判断。结果以 `lockVerification` 暴露，持续不一致时触发 `LOCK_DRIFT` 告警（见 [`api.md`](api.md) §2.2）。
- **这个 `100003` 说的是烽燧自己的会话**。管理页在自己的会话里能不能读到，不在这条结论里。所以烽燧的锁定记录只是它自己写过什么，管理页上另设的锁它不知道，解除后也写不回去。
- **一次锁定会动到哪些字段**（[`src/lock-scope.ts`](../../src/lock-scope.ts)，锁定确认框照它说明，不发任何请求）：
  - 锁 4G 频段只写 `net/net-mode`。制式照读到的写回；`NetworkBand` 总是写同一个固定值，原来不是这个值的话写不回去。
  - 锁 4G 小区只写 `lte_info`，已有的 5G 锁还在。
  - 锁 5G 频段或 5G 小区写 `nr_info`，同时清掉 `lte_info`，之前的 4G 频点或小区锁跟着解除。
  - 全部解除先写 `lock-freq` 两侧，再写 `net/net-mode`。
- **载荷模板详见第 4.2 节**。

---

### 3.5 分周期流量审计与实时速率接口

#### `GET /api/monitoring/month_statistics`（当日流量 + 当月流量核心数据源）
```xml
<?xml version="1.0" encoding="UTF-8"?>
<response>
  <CurrentMonthDownload>1160491161608</CurrentMonthDownload>
  <CurrentMonthUpload>587430687669</CurrentMonthUpload>
  <MonthDuration>2511543</MonthDuration>
  <MonthLastClearTime>2026-10-01</MonthLastClearTime>
  <CurrentDayUsed>11888746002</CurrentDayUsed>
  <CurrentDayDuration>13250</CurrentDayDuration>
</response>
```

#### `GET /api/monitoring/traffic-statistics`（瞬时上下行字节速率 + 本次拨号与历史累计总流量）
```xml
<?xml version="1.0" encoding="UTF-8"?>
<response>
  <CurrentConnectTime>346909</CurrentConnectTime>
  <CurrentUpload>80240562176</CurrentUpload>
  <CurrentDownload>191780421632</CurrentDownload>
  <CurrentDownloadRate>14722</CurrentDownloadRate>
  <CurrentUploadRate>6897</CurrentUploadRate>
  <TotalUpload>2418923415594</TotalUpload>
  <TotalDownload>5541561494560</TotalDownload>
  <TotalConnectTime>12193610</TotalConnectTime>
  <showtraffic>1</showtraffic>
</response>
```

#### `GET /api/monitoring/start_date`（结算日与月度流量配额阈值）
```xml
<?xml version="1.0" encoding="UTF-8"?>
<response>
  <StartDay>1</StartDay>
  <DataLimit>0MB</DataLimit>
  <DataLimitAwoke>0</DataLimitAwoke>
  <MonthThreshold>90</MonthThreshold>
  <DayThreshold>90</DayThreshold>
  <SetMonthData>0</SetMonthData>
</response>
```
*(注：`GET /api/monitoring/daily-data-limit` 在当前固件配置下返回 `100002` 不支持，客户端需捕获忽略。)*

---

### 3.6 终端拓扑、接入介质分类与静态 DHCP 绑定接口

#### `GET /api/system/HostInfo`（注意：返回 **JSON 数组**，非 XML！）
- **最小完备脱敏响应样本**：
```json
[
  {
    "ID": "InternetGatewayDevice.LANDevice.1.Hosts.Host.1.",
    "MACAddress": "00:00:5E:00:53:01",
    "HostName": "lan-client-01",
    "ActualName": "lan-client-01",
    "IPAddress": "192.168.8.10",
    "IPv6Address": "fe80::1;2001:db8::42",
    "V6Active": true,
    "Active": true,
    "InterfaceType": "Ethernet",
    "Layer2Interface": "LAN1",
    "Frequency": "",
    "PhyType": 1000,
    "EthernetSpeed": 1000,
    "rate": 0,
    "rssi": 0,
    "AddressSource": "STATIC",
    "LeaseTime": 0,
    "AssociatedTime": 86400
  },
  {
    "ID": "InternetGatewayDevice.LANDevice.1.Hosts.Host.2.",
    "MACAddress": "00:00:5E:00:53:02",
    "HostName": "lan-client-02",
    "ActualName": "",
    "IPAddress": "192.168.8.44",
    "IPv6Address": "fe80::1",
    "V6Active": true,
    "Active": true,
    "InterfaceType": "Wireless",
    "Layer2Interface": "SSID7",
    "Frequency": "5GHz_1",
    "PhyType": 0,
    "EthernetSpeed": 0,
    "rate": 864,
    "rssi": 31,
    "AddressSource": "DHCP",
    "LeaseTime": 72302,
    "AssociatedTime": 14400
  }
]
```

#### `GET /api/system/topology`（JSON 树形 Mesh 拓扑结构）
```json
[
  {
    "ConnectedDevices": [],
    "LinkQuality": "High",
    "Active": true,
    "HiLinkType": "None",
    "MACAddress": "00:00:5E:00:53:02",
    "HostID": "InternetGatewayDevice.LANDevice.1.Hosts.Host.2.",
    "RSSI": 31,
    "AccessType": "Wireless",
    "LastAccessTime": 41
  }
]
```

#### `GET /api/dhcp/settings`

只读地址池起止、网关与子网掩码、租期（秒）、DNS 和 DHCP 开关。打开 DHCP 面板时才读详细设置。识别未验证机型时只保留应答结构。固定地址需要同会话读取这份设置、完整的绑定表以及 `HostInfo`。自选地址时按设备原地址核实唯一的在线设备，再核对目标地址是否可用。地址冲突、绑定表不完整、有不能原样保留的条目或管理设备会被换地址时，不提交。表上限 32 项。只提交一次，再读绑定表逐行核对 MAC 和地址，名称不参与核对。H168-383 上已在真机验证（#999）。

#### `GET / POST /api/dhcp/static-addr-info`（DHCP 静态 MAC-IP 绑定）
- **名称由路由器决定**：2026-12-22 在 H168-383（固件 4.4.0.1）上写入一条带名称的绑定，MAC 和 IP 照写，读回的 `hostname` 却是设备自己上报的主机名。不带名称的绑定 2026-12-23 也试过，写入后读回的 MAC 和 IP 一致。
- **`GET` 响应样本**：
```xml
<?xml version="1.0" encoding="UTF-8"?>
<response>
  <Hosts>
    <Host>
      <ID>InternetGatewayDevice.LANDevice.1.LANHostConfigManagement.DHCPStaticAddress.1</ID>
      <HostIndex>1</HostIndex>
      <HostEnabled>1</HostEnabled>
      <HostHw>00:00:5E:00:53:01</HostHw>
      <HostIp>192.168.8.10</HostIp>
      <hostname>lan-static-01</hostname>
    </Host>
  </Hosts>
</response>
```
- **`POST` 更新静态绑定请求模板**（全量提交 `<Hosts><Host>...</Host></Hosts>` 列表）：
```xml
<?xml version="1.0" encoding="UTF-8"?>
<request>
  <Hosts>
    <Host>
      <index>1</index>
      <hostname>lan-static-01</hostname>
      <HostHw>00:00:5E:00:53:01</HostHw>
      <HostIp>192.168.8.10</HostIp>
    </Host>
  </Hosts>
</request>
```

---

### 3.7 拓展网管能力接口（Wi-Fi 7 MLO、天线切换、双栈 APN、系统维护与诊断）

| 能力域 | 方法与路径 | 载荷编码 | 关键字段与真机实测值 |
| :--- | :--- | :--- | :--- |
| **Wi-Fi 7 MLO 与双频优选** | `GET / POST /api/wlan/wlandbho` | **JSON** | 读到 `{"MloEnable":true,"DbhoEnable":true}`（原生支持 802.11be MLO 多链路聚合开关）；写入要多包一层 `data`，见表后的说明 |
| **Wi-Fi 7 三射频模式与信道优化** | `GET /api/wlan/multi-security-settings-ex` | XML | `Radio.1`: `b/g/n/ax/be`；`Radio.2`: `a/n/ac/ax/be`；`Radio.3`: `a/n/ac/ax`；`WifiChannelAutoOptimize`: `0\|1` |
| **外置/内置天线切换** | `GET / POST /api/device/antenna_set_type` | XML | `<antennasettype>0</antennasettype>`（`0`=自动检测, `1`=内置天线, `2`=外置天线） |
| **物理外置天线插入状态** | `GET /api/device/antenna_type` | XML | `<antenna1insertstatus>0\|1</antenna1insertstatus>`、`<antenna2insertstatus>0\|1</antenna2insertstatus>` |
| **APN 双栈协议配置** | `GET / POST /api/dialup/profiles` | XML | `<iptype>2</iptype>`（`0`=IPv4, `1`=IPv6, `2`=IPv4v6 双栈）；`ReadOnly` 标识运营商预置锁定状态 |
| **蜂窝移动数据总开关** | `GET / POST /api/dialup/mobile-dataswitch` | XML | `<dataswitch>1</dataswitch>`（`1`=开启, `0`=关闭） |
| **蜂窝重拨 / 重新搜网** | `POST /api/net/reconnect` | XML | `<request><reconnect_action>1</reconnect_action></request>` |
| **定时重启维护窗口** | `GET / POST /api/diagnosis/time_reboot` | XML | `<enable>1</enable><dayinterval>7</dayinterval><begintime>60</begintime><endtime>300</endtime>` |
| **设备软重启控制** | `POST /api/device/control` | XML | `<request><Control>1</Control></request>`（高危写操作，前端须二次确认） |
| **Ping / Traceroute 诊断** | `POST` 触发 -> `GET` 轮询 `/api/diagnosis/ping_result` & `traceroute_result` | XML | 重要边界：未先发送 `POST` 触发任务前直接 `GET` 返回 `100003`；触发后轮询 `<DiagnosticsState>` 直至 `Complete` |

**`wlan/wlandbho` 的写法**：2026-12-24 机主在 H168-383 的原厂管理页上抓到的请求（四次写入，两项各关、开一次）：

- 正文 `{"data":{"MloEnable":false}}` 或 `{"data":{"DbhoEnable":false}}`，每次只带一项。
- 请求头 `Content-Type: application/json;charset=UTF-8`（分号后没有空格）和 `_ResponseFormat: JSON`，其余和烽燧别的 `POST` 一样。
- 应答是 JSON，`errcode` 为数字 0。
- 原厂页面在每次写入后约 3–4 秒才 `GET`，四次都读到新值，另一项不变。

烽燧以前把两项放在一个正文里，没有 `data` 这一层，也没有 `_ResponseFormat`。H168-383 和 H165-383 都答成功，但值不变。现在照原厂页面写，两项都要改时分两次发，第一项读回一致才发第二项。

**烽燧自己发的写入已在 H168-383 上确认**：2026-12-24 机主在 H168-383（固件 4.4.0.1(H1006SP19C00)）上用烽燧的控制台把两项各关、开了一次，顺序是多链路关、多链路开、双频优选关、双频优选开。四次路由器都收下，读回都和写入的一致，最后再读一次两项都是开。H165-383 上由 [#71](https://github.com/cky008/cpe-dash/issues/71) 的报告确认（2026-12-25，烽燧 1.13.0，固件 4.4.0.1(H1600SP1C983)）：双频优选开、关一次，再把多链路开、关一次，四次都读回一致，最后两项都是原来的关。

当时一台连着 Wi-Fi 的电脑上看到的现象（只有这一台，仅供参考）：关多链路时断开约 4 秒；重新打开时它没有断线，也没有马上回到 Wi-Fi 7。关双频优选后它留在原来的名称上，那个名称只剩 2.4 GHz；重新打开后几秒内回到 5 GHz。这次没有比较开关前后的速度。

抓包里没有的，烽燧这样处理：

- **写后立刻读是不是新值，没有证据。** 所以先立刻读一次，还不是新值就每秒再读一次，最多 5 次，每次最多等 3 秒，写入不重发。重读失败时沿用上一次读到的。
- **被拒绝时应答长什么样，没有证据。** XML 的 `<error><code>` 和 JSON 里不是 0 的 `errcode`（数字或文字）都算拒绝。应答里没有认得出的 `errcode` 时只看读回：读到新值算成功，否则报错。
- **一次带两项会怎样，没有证据**，烽燧不这样发。

### 3.8 短信接口（Phase 2.2 纳入，封装于 `src/drivers/huawei/sms.ts`）

> **来源与验证状态**：路由、载荷与加密格式和 `cpe-sms` 在同一台 H168-383（固件 `4.4.0.1`）上实际运行的实现一致。「烽燧」侧由加密 Mock 路由器（`test/helpers/mock-sms-cpe.ts`）覆盖。2026-10-30 已用只读探针 `npm run probe:sms` 在真机确认：明文 `POST /api/sms/sms-list` 可用（未触发加密回退），单次会话 `259 ms` 内完成 193 条全量拉取，列表条数与 `sms-count` 收件箱 + 发件箱计数一致，免登录 `check-notifications` 正常；同日 `serve` 守护进程完成首轮同步（33 个会话）。加密列表回退（`sms-list-contact` / `sms-list-phone`）在该固件上未被触发，仅由 Mock 测试覆盖；发送、标记已读与删除按铁律只在 Mock 路由器上验证。
>
> **会话约束**：除免登录的 `check-notifications` 外，以下接口都必须在 `MutexSessionScheduler` 分配的瞬时会话内调用（铁律四），严禁独立登录轮询。

#### 3.8.1 接口总表

| 能力 | 方法与路径 | 编码（`enc-type`） | 说明 |
| :--- | :--- | :--- | :--- |
| 未读与存储满探测（免登录） | `GET /api/monitoring/check-notifications` | 明文 | `<UnreadMessage>`、`<SmsStorageFull>`；让位期间每 5s 探测，零会话 |
| 短信计数 | `GET /api/sms/sms-count` | 明文 | `<LocalUnread>`、`<LocalInbox>`、`<LocalOutbox>`、`<LocalDraft>`、`<LocalMax>`；捎带在 5s 遥测会话内，作为同步触发器 |
| 按信箱分页列表（首选） | `POST /api/sms/sms-list` | 明文 XML | `BoxType` `1`=收件箱、`2`=发件箱；每页 ≤50 |
| 会话（联系人）列表（回退） | `POST /api/sms/sms-list-contact` | `enc-type=1` | 每个会话的最新一条；`sms-list` 返回 CPE 错误码时启用 |
| 会话总数 | `GET /api/sms/sms-count-contact` | 明文 | `<count>` |
| 单号码消息数 | `POST /api/sms/sms-count-contact` | `enc-type=2` | 请求体 `<phone>` 需经 Huawei `xss()` 转义 |
| 单号码消息列表（回退） | `POST /api/sms/sms-list-phone` | `enc-type=3` | 双向消息，每页 ≤20 |
| 发送 | `POST /api/sms/send-sms` | `enc-type=2` | 最多 5 个收件人、4 段 |
| 发送状态轮询 | `POST /api/sms/send-status` | `enc-type=1` | 每 2s 一次，最长 45s 墙钟时间（`SMS_SEND_STATUS_TIMEOUT_MS`；单次轮询变慢时提前结束，而不是轮询满 `45 / 2` 次） |
| 标记已读 | `POST /api/sms/set-read` | 明文 XML | 每批 ≤20 个 `<Index>` |
| 删除 | `POST /api/sms/delete-sms` | 明文 XML | 每批 ≤20 个 `<Index>` |

#### 3.8.2 加密通道（`enc-type`）

1. 会话内首次加密调用前，`GET /api/webserver/publickey` 取得 `<ecc_server_pubkey>`；客户端按 2.1 节的非钳位大端 Curve25519 生成临时密钥对并派生共享密钥（同一会话内复用）。
2. 请求 URL 追加查询串 `?ecc-client-pubkey=<客户端公钥 hex>&enc-type=<1|2|3>`：

   | `enc-type` | 请求体 | 响应体 |
   | :--- | :--- | :--- |
   | `1` | 明文 XML | AES-256-GCM 密文 |
   | `2` | AES-256-GCM 密文 | 明文 XML |
   | `3` | AES-256-GCM 密文 | AES-256-GCM 密文 |

3. 密文为十六进制串：`[8 hex：uint32 LE 明文 UTF-8 字节长度][24 hex：12 字节 IV][32 hex：16 字节 GCM Tag][密文 hex]`，**AAD 固定为 16 个零字节**。解密后截取明文长度，并从 `<response>` 或 `<error>` 起始处解析；`<error><code>…</code></error>` 按 2.3 节错误码处理。

#### 3.8.3 请求模板与脱敏样本

```xml
<!-- POST /api/sms/sms-list（明文） -->
<?xml version="1.0" encoding="UTF-8"?>
<request><PageIndex>1</PageIndex><ReadCount>50</ReadCount><BoxType>1</BoxType><SortType>0</SortType><Ascending>0</Ascending><UnreadPreferred>0</UnreadPreferred></request>

<!-- 响应（仅列出「烽燧」解析的字段；字段名大小写不敏感） -->
<response>
  <Messages>
    <Message><Smstat>0</Smstat><Index>40001</Index><Phone>DemoBank</Phone><Content>Your verification code is 482913</Content><Date>2026-10-29 09:00:00</Date></Message>
    <Message><Smstat>1</Smstat><Index>40002</Index><Phone>+353830000001</Phone><Content>Dinner at 7?</Content><Date>2026-10-29 18:00:00</Date></Message>
  </Messages>
</response>

<!-- POST /api/sms/sms-list-contact?ecc-client-pubkey=…&enc-type=1（请求明文，响应解密后） -->
<request><pageindex>1</pageindex><readcount>20</readcount></request>
<response><messages><message><smstat>0</smstat><index>40002</index><phone>+353830000001</phone><content>Dinner at 7?</content><date>2026-10-29 18:00:00</date><curbox>0</curbox></message></messages></response>

<!-- POST /api/sms/sms-list-phone?…&enc-type=3（加密前明文） -->
<request><phone>+353830000001</phone><pageindex>1</pageindex><readcount>20</readcount></request>

<!-- POST /api/sms/send-sms?…&enc-type=2（加密前明文；Content 已按 xss() 转义，Length 为转义后长度） -->
<request><Index>-1</Index><Phones><Phone>+353830000001</Phone></Phones><Sca></Sca><Content>See you at 7 &#40;table for 2&#41;</Content><Length>34</Length><Reserved>1</Reserved><Date>2026-10-30 09:00:00</Date></request>

<!-- POST /api/sms/send-status?…&enc-type=1 响应（解密后）：<Phone> 非空表示仍在发送 -->
<response><Phone></Phone><SucPhone>+353830000001</SucPhone><FailPhone></FailPhone><SendFailCode>0</SendFailCode></response>

<!-- POST /api/sms/set-read 与 /api/sms/delete-sms（明文，每批 ≤20） -->
<request><Index>40001</Index><Index>40002</Index></request>
```

#### 3.8.4 字段语义与编码规则

- **`Smstat`**：`0` 未读来信、`1` 已读来信、`3` 已发送、`4` 发送失败；加密列表中的 `<curbox>`（`0` 收件、`1` 发件）优先决定方向。
- **`Index` 会被复用**：删除后 CPE 可能把同一索引分配给新短信，因此「烽燧」以 `sha256(index \0 date \0 phone)` 截断得到的不透明 `uid` 识别消息，对外不暴露号码。
- **文本模式 `Reserved`**：`1` = GSM 7-bit（单段 160、长短信每段 153 个 septet，扩展字符计 2）；`0` = UCS-2（单段 70、长短信每段 67 个码元）。单次发送上限 4 段，超出在会话前拒绝。
- **Huawei `xss()` 转义**：`send-sms` 的 `Content` 与 `sms-count-contact` 的 `phone` 须预先转义 `& ' " < > / ( )` 为 `&amp; &#39; &quot; &lt; &gt; &#x2F; &#40; &#41;`，并原样写入 XML（`PreEscapedXmlText`，避免二次转义）；`Length` 取转义后的字符数。响应中的正文按同一映射反转义，保留原始换行。
- **发送状态判定**：轮询直到 `<Phone>` 为空；`<SucPhone>` / `<FailPhone>` 以逗号或分号分隔，`<SendFailCode>` 非 `0` 视为失败码（如 `113018`）。45s 内未收敛时视为「已提交、状态未确认」。
- **同步策略**：计数中 `LocalInbox` 增长且不超过 20 条、发件箱不变 → 只拉取收件箱首页（增量）；其余变化（删除、发件箱变化、大量到达）→ 全量对账（分页拉取两个信箱，或回退为逐会话拉取）。另有 30 分钟兜底全量对账，失败后退避 60s。

---

### 3.9 设备访问控制接口（v1.1.0 纳入，报文在 `src/protocols/hilink/access-control.ts`，读写序列在 `src/drivers/huawei/access-control.ts`）

#### 设备昵称

可用的 HiLink 改名操作从 `GET /api/system/HostInfo` 中核对唯一的设备标识、MAC 和原名。仅对版本一致的目标发一次 `POST /api/lan/changedevicename`（`ID`、`ActualName`），然后读回。H168-383 上已在真机验证（#999）。不支持的型号、没有可用标识或改名提交明确返回 `100002` 时，烽燧可用本地昵称。界面和接口会说明是哪种原因（`nickname.reason`）。暂停、用户禁用、网络故障、读取错误和无法核实的写入都不能触发自动保存。

本地昵称按连接来源、品牌、型号、已知硬件标识与唯一的单播 MAC 匹配，在加密状态中最多保存 512 条。路由器原生保存的名称沿用设备列表，成功核对后不另留一份本地昵称。重新读取时，名称相同可移除本地副本，有差异时要机主明确选择。按名称冲突处理时先重新核对同一设备，版本变化后原选择失效。本地提交成功后再更新显示和推送，审计只记录操作结果。处理冲突时用路由器实际报告的名称核对，显示文字的脱敏替换不参与比较。合并重复 MAC 时保留歧义标记，不应用或编辑本地昵称。名单和时段自动填入的名称只来自原备注或路由器，手动填入的备注保持原样。

若先前同来源、品牌、型号及 MAC 的昵称是在缺少硬件标识时保存，补报标识后不自动沿用。确认后只在烽燧内迁移这一条，或删除旧昵称。入口重新读取设备列表并核对版本。需要写回路由器的冲突另行处理。

#### IP 地址规则

`/api/security/lan-ip-filter` 和 `/api/security/white-lan-ip-filter` 分别保存黑名单和白名单。后者的 `currentmode` 为 0 时选用黑名单，1 时选用白名单。管理页把 `IPFilters/IPFilter` 整表提交到选中的接口。表项字段以 `LanIPFilter` 开头。黑名单 `Policy=1`，白名单为 0。IPv4 的 `Flag=0`，IPv6 为 1。`Protocol` 分别用 0、1、6、17 表示 TCP/UDP、ICMP、TCP、UDP。状态 1 启用，0 停用。IPv4 掩码数字按末尾通配段数，IPv6 用 `SrcPreFix` 和 `DestPreFix`。手填地址的 `LanMacAddress` 为空，从设备中选择时带 MAC。

`feature-switch` 的 `whitelist_display` 和 `ipv6_enable` 分别决定白名单和 IPv6 选项。`ipflt_anyone_para_enable` 的低两位各表示允许空一侧地址和 IPv4 范围。写入前核对两张表、版本和被保护的地址。提交一次，回读两表、模式与开关。模式切换和 IPv6 待真机核对。

2026-12-22 在 H168-383（固件 4.4.0.1）上看到：

- 四个端口字段不能为空，空着提交回 `9003`。原厂页面不填端口时发起始 `1`、结束 `65535`，读回也是这两个值。烽燧照此发送，读到 `1` 和 `65535`（或两个 `0`）就当作不限端口。
- 读回的行没有 `LanEndAddress`、`WanEndAddress`、`SrcPreFix`、`DestPreFix`（都带 `LanIPFilter` 前缀），多一个 `ID`。顶层标签的先后每次读取会变。`Status=0` 的行会保存并读回。
- 外网端口留空：原厂页面同样发 `1` 和 `65535`，被接受并原样读回。
- 没测过：ICMP 规则、IPv6、白名单的行。前两种按同一规则发 `1` 和 `65535`。烽燧自己这样发，2026-12-23 用停用的 TCP 规则复测过，局域网端口和外网端口各留空一次，都被接受并读回一致。

#### 域名过滤规则

管理页用 `urlfilters/urlfilter` 整表提交到 `/api/security/url-filter`（黑名单）或 `/api/security/white-url-filter`（白名单）。白名单接口读取的 `currentmode` 为 0 时是黑名单，1 时是白名单。每条含 `value`、`status`。仅在当前列表支持设备范围时带 `devicemacs/devicemac`。支持范围由 `url_devmac_enable` 和 `url_trustlist_devmac_enable` 分别决定。`url_whitelist_display` 控制是否有白名单。`urlfilter` 下的 `number`、`device_number`、`max_device_number` 限制条目数、每条设备数、整表设备数。模式切换待真机核对。

2026-12-22 在 H168-383（固件 4.4.0.1）上看到：

- 指定了设备的行，读回是 `devicemacs`、`status`、`ID`、`value`。`ID` 是路由器给的行号，烽燧读的时候跳过，写的时候不发。停用的新规则（`status` 为 0）会保存并读回。
- URL 过滤开关（`firewallurlfilterswitch`）关着时，`url-filter` 回 `100002`，打开后又能读，内容没变。烽燧读名单遇到 `100002`，且同一会话里 `firewall-switch` 显示这份名单没有生效，就返回 `hidden: true`，不当成故障，也不当成空名单。名单应当生效却回 `100002`，仍是路由器错误。IP 过滤和总开关走同一段代码，但它们关着时名单读不读得到，没在真机上看过。
- 打开开关前先检查将要生效的名单，在 H168-383 上只限带了名单版本（`expectedRevision`）的请求。控制台切防火墙总开关和 MAC 过滤时才可能带，单独打开 URL 或 IP 过滤从不带，也就不检查，这是原有行为。没验证过的型号每次都检查。被藏起来的名单没法检查，直接放行，确认框里写明。
- 面向所有设备的行，读回是 `status`、`ID`、`value`，没有 `devicemacs` 这个元素。停用后形状不变，`status` 为 0。这是原厂页面写入后读到的。
- 原厂页面新增这种规则只发 `value` 和 `status`，停用时发 `status`、`ID`、`value` 和空的 `devicename`，删掉唯一一行时发空的 `urlfilters`，三次都被接受。烽燧没指定设备时也不发 `devicemacs`，但每次都写回整表，不发 `ID` 和 `devicename`。烽燧这样新增、修改和删除，2026-12-23 用停用的规则在同一台上复测过，都读回一致。
- `devicemacs` 里出现空的 `devicemac` 时，烽燧整表拒读，免得下次写回时把规则扩大到所有设备。真机上没出现过这种形状。
- 没测过：白名单的行、总开关或 IP 过滤关着时名单读不读得到。

#### 虚拟服务器

`/api/security/virtual-servers` 的 `Servers/Server` 是整表。字段以 `VirtualServer` 开头，含 `IPName`、`Status`、`RemoteIP`、`WanPort`、`WanEndPort`、`LanPort`、`LanEndPort`、`IPAddress`、`MacAddress` 和 `Protocol`（0 为 TCP/UDP，6 为 TCP，17 为 UDP）。单个端口起止相同。来源地址为空表示所有来源。`virtualserverexcludeports/excludeport` 下的 `virtual_server_special_ports` 和 `virtual_server_special_portintervals` 给出不可用端口和区间。新增和改动先读当前局域网，要求外部端口不与保留范围冲突，提交带 `virtual_server_check_upnp=1`。仅删除原行时省略这个字段。

#### UPnP 端口映射（只读）

按需核对 `upnp_portmapping_display` 和 `UpnpStatus`，再读 `GET /api/ntwk/lan_upnp_portmapping`。`upnpportmappings/upnpportmapping` 每行只取 `internalclient`、`protocol`、`externalport`、`internalport` 和 `portmappingdesc`。缺列表和空列表分开处理。说明来自局域网客户端，按不可信文本处理。

#### SIP ALG

`GET /api/security/sip` 只接受 `SipStatus`（0 或 1）和 `SipPort`（1–65535）。同会话检查 `global/module-switch`，对未明确禁用的模块依次读 `lan/switch-ipmode`（只确认过 switchmode 2 且 ipmode 3）、`security/bridgemode`（0）、`cradle/status-info`（connectstatus 902）。其他组合只读。确认版本和上网模式未变后整份 POST，同会话回读。关闭保留端口。写法来自管理页，待实机核对。

#### 路由器日志

仅当全局菜单配置的顶层 `systemlog_enabled` 唯一且为 1，才提供只读入口。打开面板时复核菜单、读取 `GET /api/log/loginfo`。将 `LogContent` 解码一次，拆分换行，去掉显示控制符。只按纯文本显示，不保存。最多 200 行，每行 1024 个 UTF-16 码元，合计 32000，截断时提示。脱敏输出保留行数，移除整份正文，MCP 标记为不可信的第三方内容。

#### 设备名单和上网时段


> **来源与验证状态**：2026-10-31 的 WebInspector 抓包（路由器自带的"设备管理"页拉黑 / 恢复一台 5 GHz 设备，"MAC 地址过滤"页添加 / 删除一条记录）、需登录才能下载的页面代码（`devicemanagement` / `macfilter` / `wifimacfilter` / `childrenprotect` 页面块）和一次只读会话（287 ms，未改任何设置）交叉印证。同日用一台 5 GHz 手机做了真机写验证：经 `applyWifiAccessChange` 写入黑名单后约 **16 s** 该设备在 HostInfo 中变为 `Active=false`，解除后约 **5 s** 重新连上，结束时路由器配置与测试前逐字段一致。下文样本只用 RFC 7042 文档保留 MAC。

| 能力 | 方法与路径 | 报文 | 说明 |
| --- | --- | --- | --- |
| 读 Wi-Fi MAC 过滤 | `GET /api/wlan/multi-macfilter-settings-ex` | XML | 全局 `<enable>`（0/1）与 `<wifimacfilterstatus>`（1 白名单 / 2 黑名单），13 个 `<Ssid>`（`Index` 0–12）各有 `<wifimacwhitelist>` 与 `<wifimacblacklist>`，条目为成对的 `<WifiMacFilterMac{n}>` / `<wifihostname{n}>` |
| 写 Wi-Fi MAC 过滤 | `POST /api/wlan/multi-macfilter-settings` | XML（明文） | 只发一个 `<Ssid>`：`<WifiMacFilterStatus>`（0 关 / 1 写并执行白名单 / 2 写并执行黑名单）、`<Index>0</Index>` 与完整名单；空标签清空该槽位 |
| 名单上限 | `GET /api/wlan/wifi-feature-switch` | XML | `<wifimaxmacfilternum>64</wifimaxmacfilternum>`（缺省时路由器页面按 10 处理），`<wifimacfilterextendenable>1` 表示使用 `-ex` 读接口 |
| 上网时段（家长控制） | `GET` / `POST /api/timerule/timerule` | XML | `<TimeControlRules>` + `<TimeRuleMaxNum>16</TimeRuleMaxNum>`；写入 `<Action>` 为 `create` / `update` / `delete` |
| 识别请求方 | `GET /api/system/HostInfo` | JSON | 每个终端带 `IsLocalDevice`：路由器标出**发起本次请求的客户端**。对守护进程而言就是运行烽燧的主机 |
| 防火墙 MAC 过滤（待真机核对） | `GET` / `POST /api/security/mac-filter` | XML | `<policy>`（1 允许 / 2 禁止）+ 整表替换的 `<macfilters><macfilter><status>1</status><value>MAC</value></macfilter></macfilters>`，上限 `/config/webuicfg/config.xml` 的 `<lanmacfilter><number>32`；拦的是上网而非 Wi-Fi 接入，也对有线设备生效 |

**防火墙 MAC 名单**

识别时 `global/module-switch` 要明确报告 `fw_macfilter_enabled=1`，还要有设备列表。H168-383 上已在真机验证（#999），核对步骤见[真机核对](access-verification.md)。允许与禁止共用一张表。切换模式时替换整张表，增删条目时保留模式和其余条目的 `status`。空的禁止名单用空 `macfilters`。空的允许名单、未知标签、无效地址和重复条目都不能写入。开关与名单分别确认。这份名单可用时，后台读访问控制会多 3 条 GET：名单、界面设置（`/config/webuicfg/config.xml`）和防火墙开关；主人关掉这项写入后仍然读。总开关和 `firewallmacfilterswitch` 都打开后，设备才能受到限制。建立中的连接何时受影响还要实测。

**Wi-Fi MAC 过滤要点**

1. **只写 `Index 0`**：路由器页面（设备管理与 Wi-Fi MAC 过滤页）都只提交 `Index 0`，回读时名单也只出现在 `Index 0`。真机验证确认它对 5 GHz（`Index 6` / `10` 所在射频）上的设备同样生效。
2. **局部更新**：未出现在请求中的 SSID 保持不变；同一 SSID 内按槽位写入，写空标签即清空该槽位。名单变短时必须把多出来的槽位写成空标签，否则旧条目会留在原槽位。
3. **开关语义**：首次以状态 2 写入会把 `<enable>` 从 0 置为 1；名单清空后 `<enable>` 仍为 1（空黑名单不拦任何设备）。状态 0 关闭过滤但保留名单。黑白两份名单分开保存，切换模式时写入另一份名单并带上新的状态码。
4. **主机名**：`<wifihostname{n}>` 按路由器页面的 `xss()` 规则转义（`'` → `&#39;` 等）。

```xml
<!-- 拉黑（与路由器"设备管理"页的 POST 逐字一致） -->
<request><Ssids><Ssid><WifiMacFilterStatus>2</WifiMacFilterStatus><Index>0</Index>
  <WifiMacFilterMac0>00:00:5E:00:53:03</WifiMacFilterMac0><wifihostname0>phone</wifihostname0></Ssid></Ssids></request>
<!-- 恢复：清空槽位 0，保持黑名单模式 -->
<request><Ssids><Ssid><WifiMacFilterStatus>2</WifiMacFilterStatus><Index>0</Index>
  <WifiMacFilterMac0></WifiMacFilterMac0><wifihostname0></wifihostname0></Ssid></Ssids></request>
```

**上网时段要点**

1. **语义是"允许上网时段"**：路由器帮助文本为"设置允许接入网络的时间段"；某设备一旦有启用的规则，就只能在这些时段上网，其余时间被断网。
2. **字段**：`<WeekEnable>` 为 7 位、周一在前（`1111111` 每天）；`<TimeMode>` 为 0（每天）或 1（自定义星期）；`<StartTime>` / `<EndTime>` 为 `HH:mm`，路由器页面只提供 15 分钟粒度，开始晚于结束表示跨天。页面拒绝：未选星期（`0000000`）、开始等于结束、结束为 `00:00`。
3. **写入**：每台设备一条规则（`<DevicesMACs><DevicesMAC>` 与 `<DevicesNames><DevicesName>` 各一项），`create` 时 `<ID>` 为空、由路由器分配；`update` / `delete` 带原 `<ID>` 与完整字段。
4. **真机回读格式**（与页面代码推断的不同，v1.1.1 起按此解析）：`<ID>` 是 TR-069 路径（`InternetGatewayDevice.X_FireWall.TimeRule.1.`），元素顺序为 `DevicesNames`、`ID`、`Enable`、`StartTime`、`EndTime`、`WeekEnable`、`TimeMode`、`DevicesMACs`，且 `</DevicesMACs>` 之后**重复出现一次第一个 `<DevicesMAC>`**。设备 MAC 只能从 `<DevicesMACs>` 容器内读取，否则同一设备会被算两次。
5. **真机验证**（2026-10-31，同一台 5 GHz 手机）：新建、修改、删除都已写入并回读核对，测试后规则表为空。有规则期间 HostInfo 中该设备 `ParentControlEnable=true`，删除后恢复 `false`；时段外设备仍保持 Wi-Fi 连接（`Active=true`、`ParentControl=false`），即上网时段拦的是上网而不是 Wi-Fi 接入，路由器侧看不到"当前是否被拦"。

```xml
<!-- 回读（真机，MAC 已替换） -->
<response><TimeRuleMaxNum>16</TimeRuleMaxNum><TimeControlRules><TimeControlRule><DevicesNames><DevicesName>phone</DevicesName></DevicesNames>
  <ID>InternetGatewayDevice.X_FireWall.TimeRule.1.</ID><Enable>1</Enable><StartTime>03:00</StartTime><EndTime>04:00</EndTime><WeekEnable>1111111</WeekEnable><TimeMode>0</TimeMode>
  <DevicesMACs><DevicesMAC>00:00:5E:00:53:03</DevicesMAC></DevicesMACs><DevicesMAC>00:00:5E:00:53:03</DevicesMAC></TimeControlRule></TimeControlRules></response>
<!-- 新建 -->
<request><TimeControlRules><TimeControlRule><Action>create</Action><Enable>1</Enable><TimeMode>1</TimeMode><ID></ID>
  <DevicesMACs><DevicesMAC>00:00:5E:00:53:03</DevicesMAC></DevicesMACs><DevicesNames><DevicesName>phone</DevicesName></DevicesNames>
  <WeekEnable>1111100</WeekEnable><StartTime>07:00</StartTime><EndTime>21:30</EndTime></TimeControlRule></TimeControlRules></request>
```

**未实现**：固件的 321 个接口中没有按设备限速（QoS / 带宽上限）的接口，`appturbo`（游戏加速）与 `security/acl`（远程管理访问控制）都不是限速，因此"即时限速 / 定时限速"无法在这台 CPE 上实现。

## 4. 核心算法与数学计算公式（已封装于 `src/drivers/huawei/band-lock.ts` 与 `src/protocols/hilink/parsers.ts`）

### 4.1 4G LTE / 5G NR `BandMask` 位掩码算法

华为巴龙基带将 3GPP 频段号 $N \in [1, 255]$ 映射为从第 0 位起算的精确位偏移：

$$
\text{BitOffset}(N) = N - 1, \qquad \text{BandMask}(\mathcal{B}) = \sum_{N \in \mathcal{B}} 2^{N - 1}
$$

编码为**不含 `0x` 前缀、去除前导零的小写十六进制字符串**（见 [`bandsToHexMask()`](../../src/rf-bounds.ts) 与 [`hexMaskToBands()`](../../src/rf-bounds.ts)）：

| 常见频段 | 位偏移 ($N-1$) | 单频段掩码 (`hex`) | H168-383 实测说明 |
| :--- | :--- | :--- | :--- |
| `B1` / `N1` | `0` | `1` | 实测主力 4G PCC (20 MHz) |
| `B3` / `N3` | `2` | `4` | 实测主力 4G SCC (20 MHz) |
| `B5` | `4` | `10` | FDD 低频覆盖 |
| `B7` | `6` | `40` | FDD 2600 MHz |
| `B8` | `7` | `80` | FDD 900 MHz |
| `B20` | `19` | `80000` | 欧洲主力 800 MHz 低频 |
| `B28` / `N28` | `27` | `8000000` | 700 MHz 黄金广覆盖频段 |
| `B32` | `31` | `80000000` | 1500 MHz SDL 辅助下行 |
| `B38` | `37` | `2000000000` | TDD 2600 MHz |
| `B40` | `39` | `8000000000` | TDD 2300 MHz |
| `B41` / `N41` | `40` | `10000000000` | TDD 2500 MHz |
| `B42` | `41` | `20000000000` | TDD 3500 MHz |
| `B43` | `42` | `40000000000` | TDD 3700 MHz |
| `B71` | `70` | `400000000000000000` | 600 MHz 超远距频段 |
| `N78` | `77` | `20000000000000000000` | 实测主力 5G NR 3.5 GHz (100 MHz) |
| **H168-383 原厂 14 频段全集** | `{1,3,5,7,8,20,28,32,38,40,41,42,43,71}` | **`40000007a0880800d5`** | 真机 `/api/net/net-mode` 100% 逐位吻合 |
| **LTE 自动全频段常量** | `0..62` | **`7fffffffffffffff`** | 恢复 4G 自动选频固定常量 |
| **2G/3G `NetworkBand` 自动常量** | `0..29` | **`3fffffff`** | 写入 `/api/net/net-mode` 固定常量 |

#### 锁定参数边界（Phase 2.5，[`src/rf-bounds.ts`](../../src/rf-bounds.ts)）

- **LTE 频段白名单**：真机 `GET /api/net/net-mode-list` 的 `<LTEBandList>` 通告 `LTE BC1/BC3/BC5/BC7/BC8/BC20/BC28/BC32/BC38/BC40/BC41/BC42/BC43/BC71`（掩码 `40000007a0880800d5`，与 HAR 抓包一致）。锁 LTE 频段（`buildLteBandNetModeXml`）与 LTE 锁小区只接受这 14 个频段：锁到设备不支持的频段会让调制解调器失去 LTE 锚点，也就失去全部连接。
- **NR 频段白名单**：路由器不通告 NR 频段（`net-mode-list` 只含 LTE）。白名单取自 Huawei H168-383 规格书：FDD `n1/3/5/7/8/20/28/71/75`、TDD `n38/40/41/77/78/79`（即 `N1/N3/N5/N7/N8/N20/N28/N38/N40/N41/N71/N75/N77/N78/N79`）。同一规格书的 LTE 列表与路由器通告的 14 个频段逐一吻合，`n78` 在真机上实际服务；SUL `n80–n84` 仅上行，不可锁定。
- **ARFCN 与频段一致**：锁小区 / 锁频点的频点必须落在该频段的下行范围内：

| LTE 频段 | DL EARFCN（TS 36.101 表 5.7.3-1） | NR 频段 | DL NR-ARFCN（TS 38.101-1 表 5.4.2.3-1） |
| :--- | :--- | :--- | :--- |
| B1 | 0–599 | N1 | 422000–434000 |
| B3 | 1200–1949 | N3 | 361000–376000 |
| B5 | 2400–2649 | N5 | 173800–178800 |
| B7 | 2750–3449 | N7 | 524000–538000 |
| B8 | 3450–3799 | N8 | 185000–192000 |
| B20 | 6150–6449 | N20 | 158200–164200 |
| B28 | 9210–9659 | N28 | 151600–160600 |
| B32 | 9920–10359 | N38 | 514000–524000 |
| B38 | 37750–38249 | N40 | 460000–480000 |
| B40 | 38650–39649 | N41 | 499200–537999 |
| B41 | 39650–41589 | N71 / N75 | 123400–130400 / 286400–303400 |
| B42 | 41590–43589 | N77 | 620000–680000 |
| B43 | 43590–45589 | N78 | 620000–653333 |
| B71 | 68586–68935 | N79 | 693334–733333 |

  样本中的 `1850,B3`、`300,B1`、`650000,N78` 均落在表内。

---

### 4.2 `POST /api/net/lock-freq` 四种锁定模式载荷规范 (`lock_mode = 0..3`)

- **`lock_mode = 0`**：解除锁定（恢复基带自动选频/选小区）
- **`lock_mode = 1`**：锁频点（指定 `band` + `freq`，不限 `pci`）
- **`lock_mode = 2`**：锁物理小区（精确指定 `band` + `freq` + `pci`）。`pci` 按制式取值：LTE `0..503`（TS 36.211 §6.11，504 个物理小区标识），NR `0..1007`（TS 38.211 §7.4.2.1，1008 个）；越界值在下发前即被拒绝
- **`lock_mode = 3`**：5G NR 锁频段（`<freq_infos>` 枚举 `<band>`，`<all_bands>` 填入十六进制 `BandMask`）

```xml
<!-- 示例 A：5G NR 锁定 N78 频段 (buildNrBandLockXml(["N78"])) -->
<?xml version="1.0" encoding="UTF-8"?>
<request>
  <lte_info>
    <lock_mode>0</lock_mode>
    <freq_infos></freq_infos>
    <all_bands></all_bands>
  </lte_info>
  <nr_info>
    <lock_mode>3</lock_mode>
    <freq_infos>
      <freq_info><band>78</band></freq_info>
    </freq_infos>
    <all_bands>20000000000000000000</all_bands>
  </nr_info>
</request>

<!-- 示例 B：4G LTE 锁物理小区 B3 / EARFCN 1850 / PCI 211 (buildLteCellLockXml) -->
<?xml version="1.0" encoding="UTF-8"?>
<request>
  <lte_info>
    <lock_mode>2</lock_mode>
    <freq_infos>
      <freq_info>
        <band>3</band>
        <freq>1850</freq>
        <pci>211</pci>
      </freq_info>
    </freq_infos>
    <all_bands>4</all_bands>
  </lte_info>
</request>

<!-- 示例 C：5G NR 锁物理小区 N78 / NR-ARFCN 650000 / PCI 211 (buildNrCellLockXml) -->
<?xml version="1.0" encoding="UTF-8"?>
<request>
  <lte_info>
    <lock_mode>0</lock_mode>
    <freq_infos></freq_infos>
    <all_bands></all_bands>
  </lte_info>
  <nr_info>
    <lock_mode>2</lock_mode>
    <freq_infos>
      <freq_info>
        <band>78</band>
        <freq>650000</freq>
        <pci>211</pci>
      </freq_info>
    </freq_infos>
    <all_bands>20000000000000000000</all_bands>
  </nr_info>
</request>
```
*(注：固件根据 3GPP NR 频段表在基带内部自动推导子载波间隔 SCS，无需且禁止传入额外 SCS 标签。全量解锁时依次执行 `POST /api/net/lock-freq` (`buildUnlockAllLocksXml()`) 与 `POST /api/net/net-mode` (`buildLteBandNetModeXml("all")`)。)*

---

### 4.3 基站标识位拆分与双周期流量换算公式

1. **28-bit 4G LTE ECI 拆分（[`decomposeLteEci()`](../../src/rf-math.ts)）**：
   $$
   \text{eNodeB ID} = \text{ECI} \ggg 8 \quad (\text{高 20 位}), \qquad \text{Sector ID} = \text{ECI} \ \& \ \mathtt{0xFF} \quad (\text{低 8 位})
   $$
2. **36-bit 5G NR NCI 拆分（[`decomposeNrNci()`](../../src/rf-math.ts)，运营商可配高 $k \in [22, 32]$ 位为 `gNodeB ID`，默认 $k=24$）**：
   $$
   \text{gNodeB ID} = \text{NCI} \gg (36 - k), \qquad \text{Sector ID} = \text{NCI} \ \& \ \left(2^{36 - k} - 1\right)
   $$
3. **分周期流量与速率换算（[`parseTrafficSnapshot()`](../../src/protocols/hilink/parsers.ts)）**：
   - **瞬时下行 / 上行比特率 (`bps`)**：`8 * CurrentDownloadRate` / `8 * CurrentUploadRate`（WebUI 按 `1024` 二进制阶梯换算 `Kbps` / `Mbps` / `Gbps`）；
   - **当日累计总流量 (`当日流量`)**：直接读取 `/api/monitoring/month_statistics` 中的 `<CurrentDayUsed>`（单位：Bytes）；
   - **当月累计总流量 (`当月流量`)**：`BigInt(CurrentMonthDownload) + BigInt(CurrentMonthUpload)`（单位：Bytes）；
   - **历史累计总流量**：`max(BigInt(TotalDownload) + BigInt(TotalUpload), monthTotalBytes)`。

---

## 5. Phase 1 探针脚本索引与真机验证结论总表

| 探针脚本 | 执行命令 | 核心职责 | 真机 (`192.168.8.1`) 验证结论 |
| :--- | :--- | :--- | :--- |
| [`scripts/probe-har-endpoints.ts`](../../scripts/probe-har-endpoints.ts) | `npm run probe:har -- --har <path>` | 流式解构 HAR 抓包，提取去重 API 路由与自动脱敏样本 | 成功解构 `754` 条请求、`122` 个 `/api/*` 端点，零敏感数据残留 |
| [`scripts/probe-locking-algo.ts`](../../scripts/probe-locking-algo.ts) | `npm run probe:locking` | 验证 `BandMask` 与锁小区载荷，对账真机频段表 | `37 ms` 完成短连，真机 14 频段掩码 `0x40000007a0880800d5` 100% 吻合 |
| [`scripts/probe-rf-ca.ts`](../../scripts/probe-rf-ca.ts) | `npm run probe:rf` | 抓取 3CA 聚合链、256QAM MCS、MIMO 流数、发射功率与基站恒等校验 | 实测 `B1(20M)+B3(20M)+N78(100M)` 140MHz 3CA、UL/DL 256QAM、TM4 RI=2、PUSCH 12/23dBm |
| [`scripts/probe-neighbor-cells.ts`](../../scripts/probe-neighbor-cells.ts) | `npm run probe:neighbors` | 扫描周边 4G/5G 候选邻区并生成只读锁小区预览 XML | 成功抓取 B1/B3 多扇区候选邻区（样本中的 PCI 为合成值）及 RSRP/RSRQ/RSSI |
| [`scripts/probe-traffic.ts`](../../scripts/probe-traffic.ts) | `npm run probe:traffic` | 验证瞬时上下行速率、当日流量与当月流量双周期统计 | `30 ms` 短连读取当日流量、当月上下行明细、结算日及 `100002` 降级边界 |
| [`scripts/probe-topology.ts`](../../scripts/probe-topology.ts) | `npm run probe:topology` | 解析 `HostInfo` 与 `topology` JSON，分类千兆网口与双频 Wi-Fi 终端 | `47 ms` 识别 `32` 台历史设备、`12` 台在线（`LAN_1000M` / `2.4G` / `5G`）、双栈 IPv6 与租期 |
| [`scripts/probe-session-avoidance.ts`](../../scripts/probe-session-avoidance.ts) | `npm run probe:session` | 压测瞬时短连耗时，验证 Cookie 作用域与双层真人浏览器避让 | 3 轮均值 `26 ms` 即登出释放；验证同 IP 零抢占及 `State=0` / `108003` 双层静默让位 |
| [`scripts/probe-extended-capabilities.ts`](../../scripts/probe-extended-capabilities.ts) | `npm run probe:extended` | 探索 Wi-Fi 7 MLO、天线切换、静态 DHCP、双栈 APN 与网络诊断 | `130 ms` 并发拉取 18 接口，确认 `802.11be` MLO、5 条静态绑定、IPv4v6 双栈 APN 与定时重启 |
| [`scripts/probe-sms.ts`](../../scripts/probe-sms.ts) | `npm run probe:sms` | 只读验证短信计数、列表通道（明文 `sms-list` 或加密回退）与全量拉取会话耗时，仅输出聚合计数 | `259 ms` 单次会话完成 193 条全量拉取（与 `sms-count` 一致，容量 500 占用 39%），确认明文 `sms-list` 可用、无需加密回退；不发送、不标记已读、不删除 |
| [`scripts/audit-secrets.ts`](../../scripts/audit-secrets.ts) | `npm run audit:secrets` | 扫描工作区与全量 `git log -p --all` 历史，拦截密钥/PII 与纯 `.js` | 全仓源码、测试、文档与全量提交历史 100% 通过门禁 |

---

## 附录 A：其他华为型号（未验证）

> **来源与状态**：本附录为多型号兼容（阶段 0 起）整理的事实。标「参考项目」的条目取自 [Salamek/huawei-lte-api](https://github.com/Salamek/huawei-lte-api)（LGPL-3.0，`master` 分支，2026-11-02 阅读），只摘录接口路径、字段名、错误码、流程顺序与型号差异，**未拷贝任何代码或测试数据**，烽燧也不依赖它。这些条目 **均未在真机验证**：我们手上只有 H168-383。标「H168-383 实测」的条目来自 2026-11-02 的免登录只读 GET（不带凭据、不建会话，分别从局域网内的一台电脑和 NAS 发出，响应只在管道里提取标签名与错误码，未保存、未打印任何取值）。标「推断」的是我们自己的判断。

### A.1 识别接口

| 接口 | 事实 | 来源 | H168-383 实测（免登录） |
| :--- | :--- | :--- | :--- |
| `GET /api/user/state-login` | `State`：`0` 已登录、`-1` 未登录、`-2` 重复登录；`password_type`：`0` base64、`3`（参考项目自注「改密码后的 base64」，名称不确定）、`4` SHA-256；缺 `password_type` 时按 `0` 处理；`rsapadingtype` 决定 RSA 加密写入的填充方式（见 A.3）；本接口返回 `100002` 时视为设备无需登录 | 参考项目 `huawei_lte_api/enums/user.py`、`api/User.py`（`login`）、`Session.py`（`_get_rsa_padding`） | **免登录**。标签：`password_type`、`firstlogin`、`history_login_flag`、`accounts_number`、`extern_password_type`、`wifipwdsamewithwebpwd`、`rsapadingtype`、`lockstatus`、`remainwaittime`、`State`、`userlevel`、`username`（不带 Cookie 时也有 `userlevel` / `username` 两个标签，取值未读） |
| `GET /api/device/basic_information` | 基本信息；同一路径另有一个写 `restore_default_status` 的 `POST`（烽燧绝不调用） | 参考项目 `api/Device.py` | **免登录**。标签：`classify`、`multimode`、`restore_default_status`、`sim_save_pin_enable`、`devicename`（型号）、`spreadname_en`、`spreadname_zh`；**不含固件与网页版本** |
| `GET /api/device/basicinformation` | `basic_information` 的替代接口（拼写变体），部分型号只有其一 | 参考项目 `api/Device.py` | 未登录返回 `100003`（电脑与 NAS 一致）；登录后是否存在未验证 |
| `GET /api/device/information` | 需要登录；返回示例的字段有 `DeviceName`、`SerialNumber`、`Imei`、`Imsi`、`Iccid`、`Msisdn`、`HardwareVersion`、`SoftwareVersion`、`WebUIVersion`、`MacAddress1`、`MacAddress2`、`ProductFamily`、`Classify`、`supportmode`、`workmode` | 参考项目 `README.md` | **需登录**：未登录时电脑得到 `125002`、NAS 得到 `100003`。同一接口的错误码因客户端而异，`100003` 与 `125002` 都应读作「需要登录」 |

**结论（H168-383）**：登录前只能从 `basic_information` 得到型号、从 `state-login` 得到 `password_type`；固件与网页版本要登录后从 `device/information` 读取。

### A.2 能力接口

| 接口 | 事实 | 来源 | H168-383 |
| :--- | :--- | :--- | :--- |
| `GET /api/device/device-feature-switch` | 设备功能开关；参考项目只给路径，不解析字段 | 参考项目 `api/Device.py` | 未验证 |
| `GET /api/net/net-feature-switch` | 网络功能开关 | 参考项目 `api/Net.py` | 已知（3.4 节）。注意 `antenna_select_switch=0` 而 `/api/device/antenna_set_type` 照样可用：**开关取值不能直接当作「功能是否存在」**（推断，来自这一实测） |
| `GET /api/wlan/wifi-feature-switch` | Wi-Fi 功能开关 | 参考项目 `api/WLan.py` | 已知（3.9 节）：`wifimaxmacfilternum`、`wifimacfilterextendenable` |
| `GET /api/system/devcapacity` | 设备容量 / 能力 | 参考项目 `api/System.py` | 未验证 |
| `GET /api/net/net-mode-list` | 可选网络制式与频段 | 参考项目 `api/Net.py` | 已知（4.1 节）：`<LTEBandList><LTEBand><Name>` / `<Value>`，`Value` 为 LTE 频段掩码；不通告 NR 频段 |
| `GET /api/global/module-switch` | 模块开关 | 参考项目 `api/Global.py` | 未验证 |
| `GET /api/monitoring/statistic-feature-switch`、`GET /api/user/web-feature-switch` | 另外两组开关 | 参考项目 `api/Monitoring.py`、`api/User.py` | 烽燧不探测 |

**与写操作相关的型号差异**（供阶段 3 参考）：

- 重拨 `POST /api/net/reconnect`：参考项目的请求体是 `<ReconnectAction>1</ReconnectAction>`（`api/Net.py`），H168-383 实测是 `<reconnect_action>1</reconnect_action>`（3.7 节）。同名接口的字段名会因型号而异。
- 锁 LTE 频段 `POST /api/net/net-mode`：参考项目发 `NetworkMode`、`NetworkBand`、`LTEBand`（`api/Net.py`），H168-383 另带 `networkOption`（3.4 节）。H168-383 实测（2026-11-13）：不带 `networkOption` 的写入一律以 `-1` 拒绝，所以通用实现在 `net-mode` 应答带 `networkOption` 时也带上当前制式的那一个字段（A.12.1）。
- 信号格数：部分型号在 `/api/monitoring/status` 的 `SignalIcon`，部分在 `SignalIconNr`（参考项目 `api/Monitoring.py`）。#71 的 H165-383 在 5G SA 下 `SignalIcon` 为 0，烽燧这时改读 `SignalIconNr`（A.10）。
- `GET /api/net/plmn-list`（参考项目 `api/Net.py`）：推断它对应官方网页的手动搜网，可能打断数据连接，**绝不列入任何探测清单**。

### A.3 令牌与加密写入

1. **令牌来源顺序**（参考项目 `Session.py` 的 `_initialize_csrf_tokens_and_session` 与 `_get_token`）：先 `GET /`（首页）从 `<meta name="csrf_token" content="…">` 取；没有时 `GET /api/webserver/token` 取 `<token>`；它返回 `100002` 时再 `GET /api/webserver/SesTokInfo` 取 `<TokInfo>`（`api/WebServer.py` 注明 `SesTokInfo`「~Valid for: B310s-22」）。参考项目只读取 `<TokInfo>`；令牌流程的细节见 A.8。
2. **令牌的传递与轮换**（`Session.py` 的 `_post` / `get`）：请求头 `__RequestVerificationToken`；`POST` 响应头 `__RequestVerificationTokenone`（及 `…two`）或 `__RequestVerificationToken` 带回新令牌；令牌池只剩一个时 `GET` 也带上它。参考项目把 `<token>` 整串当作令牌，H168-383 取后 32 位（3.1 节）。
3. **`webserver/token` 与 `SesTokInfo` 的区别**：前者只给令牌，H168-383 用它（登录前的第一个 `POST` 之前取一次，之后靠响应头轮换）；后者是旧型号的令牌入口，只在前者不支持（`100002`）时使用。
4. **RSA 加密写入**（`encrypt_transmit`，参考项目 `Session.py` 的 `_post` / `_encrypt_data` 与 `Tools.py` 的 `rsa_encrypt`）：部分写请求（如 `wlan/wlan-guide-settings`）的请求体先 base64，再按 `state-login` 的 `rsapadingtype` 分块 RSA 加密（`0` → PKCS#1 v1.5、每块 245 字节；`1` → OAEP、每块 214 字节），拼成十六进制；公钥取 `GET /api/webserver/publickey` 的 `encpubkeyn` / `encpubkeye`；请求头 `Content-Type: application/x-www-form-urlencoded; charset=UTF-8;enc` 与 `encrypt_transmit: encrypt_transmit`。H168-383 的 `webserver/publickey` 返回 ECC 公钥（3.8.2 节），机制不同。

### A.4 登录方式（为阶段 1 整理，细节见 A.8）

- **旧式 `POST /api/user/login`**（参考项目 `api/User.py` 的 `_login`、`_encode_password`）：请求体 `Username`、`Password`、`password_type`，成功返回 `OK`。`password_type=0`：`Password = base64(password)`；`password_type=4`：`Password = base64(hex(sha256(username + base64(hex(sha256(password))) + 当前令牌)))`。
- **SCRAM**（`api/User.py` 的 `scram_client_proof` 与 `_login_scram`）：`user/challenge_login`（`username`、`firstnonce`、`mode=1`）→ `user/authentication_login`（`clientproof`、`finalnonce`）。HMAC 的密钥与消息位置与 RFC 5802 相反，按 RFC 正确实现会被设备以 `108006` 拒绝，与烽燧在 H168-383 上分析得出的结论一致（2.1 节）。参考项目要求 `serversignature` 必须存在且一致，缺失也算失败。
- **方式选择**（`api/User.py` 的 `login`）：`password_type=4` 时先做 SCRAM 挑战，挑战只发用户名和随机数、不发密码；只有挑战返回 `100002` / `100003` 或响应不是挑战（缺 `salt` / `iterations` / `servernonce`）时才回退旧式 `user/login`；提交 `clientproof` 之后的任何错误都不回退（参考项目 `tests/test_user_scram_session.py` 覆盖了 `100002`、`100003`、`108006` 三种）。报告 `password_type=4` 却拒绝旧式 SHA-256（`108006`）的型号有 5G CPE Pro H112-370、B610h-72a（`_login_scram` 的注释），所以 **`password_type=4` 本身区分不了 SCRAM 与旧式 SHA-256**。

### A.5 错误码

| 码 | 参考项目中的名称（`enums/client.py`、`enums/user.py`） | 补充 |
| :--- | :--- | :--- |
| `100001` | `ERROR_SYSTEM_UNKNOWN` | |
| `100002` | `ERROR_SYSTEM_NO_SUPPORT`（No support） | 某些不支持的接口不回错误码，而是重定向到首页；参考项目把这种响应也当作 `100002`（`Session.py` 的 `_process_response_data`）。烽燧的请求一律 `redirect: "error"`，这种情况会表现为传输错误（SCRAM 挑战收到重定向时与 `100002` 一样回退，见 A.9 第 2 条；旧式 `user/login` 收到重定向时按无法判断的应答熔断，见 A.9 第 6 条） |
| `100003` | `ERROR_SYSTEM_NO_RIGHTS`（No rights, needs login） | **不等于不支持**：H168-383 登录后 `GET /api/net/lock-freq` 仍返回 `100003`（3.4 节） |
| `100004` | `ERROR_SYSTEM_BUSY` | |
| `100005` | `ERROR_FORMAT_ERROR` | |
| `120001` | `ERROR_VOICE_BUSY` | 参考项目标注未使用 |
| `125001` | `ERROR_WRONG_TOKEN` | 参考项目标注未使用；烽燧的 H168-383 Mock 对重复或未知的令牌返回它（2.3 节列为 CSRF 令牌错误） |
| `125002` | `ERROR_SYSTEM_CSRF`（Session error） | 参考项目收到后重新取令牌、重试一次（`Session.py` 的 `_try_or_reload_and_retry`）；H168-383 未登录读 `device/information` 时也可能返回它（A.1） |
| `125003` | `ERROR_WRONG_SESSION_TOKEN` | |
| `108001` / `108002` / `108003` / `108006` / `108007` | `USERNAME_WRONG` / `PASSWORD_WRONG` / `ALREADY_LOGIN` / `USERNAME_PWD_WRONG` / `USERNAME_PWD_OVERRUN` | 处置见 2.3 节（铁律五） |
| `115002` | `USERNAME_PWD_MODIFY`（Password modify） | 阶段 1 起熔断，不自动重试（A.9） |

### A.6 参考项目列出的已测型号（来自其 `README.md`，烽燧未验证）

- **3G / LTE 路由器**：B310s-22、B311-221、B315s-22、B525s-23a、B525s-65a、B715s-23c、B528s、B535-232、B628-265、B612-233、B818-263、E5180s-22、E5186s-22a、E5576-320、E5577Cs-321、E8231、E5573s-320、SoyeaLink B535-333。
- **3G / LTE 网卡（HiLink 模式）**：E3131、E8372h-608、E3372、E3531、E5530As-2。
- **5G 路由器**：5G CPE Pro 2（H122-373）、5G CPE Pro（H112-372）、5G CPE 6（H165-383）。
- **不能用**：B2368-22、B593s-22（固件不兼容）。

H168-383 通过了协议验证。其他型号按功能登记真机报告：华为 H165-383（#71）已有 26 项（USSD 由路由器关着；防火墙总开关关不掉，防火墙仍是实验性）；中兴 MC8512（#45）已有 4 项。完整范围见[支持的设备](../guide/zh/supported-devices.md)。没有实测记录的功能仍按接口资料标注。

### A.7 烽燧的识别与能力探测（阶段 0：只记录）

烽燧在两个时机识别路由器：**守护进程启动后一次**（低优先级读会话，排在首轮轮询之后），以及 **控制台「测试连接 / 保存连接」时**（测试会话登录成功后顺带执行）。识别 **不进入 5 秒轮询**，也不改变 H168-383 的登录方式、轮询请求与写操作（[`test/device-identify.test.ts`](../../test/device-identify.test.ts) 逐条比对轮询会话的请求序列）。

- **只发这些 GET**（[`DEVICE_PROBE_PATHS`](../../src/device-profile.ts)，按顺序、逐个发出，同一会话内）：
  1. `GET /api/user/state-login`
  2. `GET /api/device/information`
  3. `GET /api/device/basic_information`
  4. `GET /api/device/basicinformation`
  5. `GET /api/device/device-feature-switch`
  6. `GET /api/net/net-feature-switch`
  7. `GET /api/wlan/wifi-feature-switch`
  8. `GET /api/system/devcapacity`
  9. `GET /api/net/net-mode-list`
  10. `GET /api/global/module-switch`

  识别出的型号 **不在验证清单上** 时（阶段 3 起），同一会话再按清单读取以下接口（[`EXPERIMENTAL_PROBE_PATHS`](../../src/device-profile.ts)）：其中包括实验性写入前后要核对的接口（见 A.11）和安全菜单的显示标记，探测结果决定「烽燧设置 → 设备」能不能提供对应的实验性开关。认不出型号的路由器不发：

  11. `GET /api/net/net-mode`
  12. `GET /api/dialup/mobile-dataswitch`
  13. `GET /api/sms/sms-count`
  14. `GET /api/net/lock-freq`
  15. `GET /api/security/upnp`
  16. `GET /api/security/dmz`
  17. `GET /api/security/firewall-switch`
  18. `GET /api/wlan/wlandbho`
  19. `GET /api/device/antenna_set_type`
  20. `GET /api/wlan/multi-macfilter-settings-ex`
  21. `GET /api/system/HostInfo`
  22. `GET /api/security/feature-switch`
  23. `GET /api/security/lan-ip-filter`
  24. `GET /api/security/url-filter`
  25. `GET /api/security/virtual-servers`
  26. `GET /api/security/sip`
  27. `GET /config/global/config.xml`
  28. `GET /api/dhcp/settings`
  29. `GET /api/dhcp/static-addr-info`

  H168-383 只追加它没登记过的写入和局域网分区要看、固定清单里又没读的几条，顺序同上。现在写入都登记过，只剩 UPnP 端口映射和路由器日志要看的 3 条：第 15、22、27 条。清单由登记情况和品牌事实算出来。原来的识别请求是它的前缀，逐字节不变；5 秒轮询也不变。
- **四种接口状态**：路由器格式的响应（根元素为 `<response>` 的 XML，或 JSON，全局菜单配置只认 `<config>`，记录系统日志和安全页面的显示标记）为 `supported`；`100002` 为 `unsupported`；`100003` 为 `restricted`（**不等于不支持**）；其他错误码、传输失败、单个请求超时、读不了的响应（过大、中途断开、错误码不是数字）以及不是路由器格式的响应（例如官方网页的 HTML、纯文本；只记格式，不记字段）为 `unknown`。每个请求最多等 5 秒（`PROBE_REQUEST_TIMEOUT_MS`），整次探测最多 70 秒（`PROBE_BUDGET_MS`）：每个请求只给它 5 秒和剩余时间里较短的那个，剩余不到 1 秒时后面的接口不再发送、记为 `unknown`。这样不回应陌生接口的路由器最多占用管理员会话 70 秒，加上登录和注销仍在 90 秒的会话上限之内；正常应答的路由器 21 个请求不到一秒。会话仍可用时，单个接口出什么错都只记在它自己名下，所以某个接口的异常响应不会让已经登录成功的测试连接失败；会话截止、登出或停机等结束会话的错误才会中止整次探测，不记录任何猜测值。
- **真人避让与熔断**：探测走调度器的普通读会话（`read`），有人登录官方后台时让位跳过，熔断时不登录、不发任何请求；测试连接沿用其「只登录一次、绝不重试」的一次性客户端。
- **补识别**：启动时的识别被跳过（有人登录官方后台、熔断、另一台守护进程在主导）或失败（连不上）时，识别记为「欠着」：等待期间不多发任何请求；之后第一个成功的读会话一结束，就以高优先级补做一次（排在其他已排队的读之前），成功为止。补识别连续失败 3 次就停下，直到下次启动或控制台测试连接；测试或保存当前路由器的连接也算识别过。
- **保存**：结果加密存入 `state.json`（`deviceProbe`），重启后仍在。读入时校验结构（`isDeviceProbeResult`），读不懂的结果（例如其他版本写的）按「尚未识别」处理，启动后照常重新识别。测试连接只在测试的就是当前使用的路由器（地址相同）时更新它；保存新连接时采用该次测试的结果。
- **没有应答不盖掉上次的结论**（[`keepAnswers`](../../src/device-profile.ts)）：型号、固件和接口写法都和上次相同时，这次超时或没有应答的接口沿用上次读到的应答，记录里带 `kept: true`。路由器明确答了的按新的算：错误码、应答里没有要的标记、开关关着。型号、固件或接口写法变了，或能看出换了一台路由器，就全部重算。烽燧不为没应答的接口自动再识别一次；要重新识别，重启烽燧，或在「烽燧设置 → 路由器」测试连接。
- **设备列表是空的不算「不提供」**：停电后路由器刚启动时，`system/HostInfo` 可能一条记录都没有。上次有能改名的记录就沿用，没有就记为还没识别到。之后平常读已连接设备时看到能改名的记录，烽燧把依据补进存下的识别记录，不多发请求；平常读取只会打开这项写入，不会关掉。列表里有记录、但都没有可改名的标识，才是「不提供」。
- **只保留结构**：结构扫描与 XML 一致：引号内的 `>` 不结束标签，CDATA 按其中的字面文本处理。每个接口只记标签路径与值的「形状」（`int`、`hex(18)`、`text(12)`、`empty` 等）；取值只保留白名单：型号、固件与网页版本、`spreadname_en`、`state-login` 的 `password_type`、功能开关里的 0–99 小整数；型号、版本与 `spreadname_en` 合并空白后，只在全部字符属于字母、数字、空格和 `._()+-` 且不超过 64 个字符时保留，否则整个丢弃（阶段 1 复审 R0-04 起；以前是替换成 `?`、截断到 64 个字符，被截断的标识可能剩下第二道防线认不出的片段）；`net-mode-list` 的 LTE 掩码换算成频段号；代表「全部频段」的掩码 `7fffffffffffffff`（参考项目的 `LTEBandEnum.ALL`）不算通告了频段（阶段 3 起：只有它时频段为 `null`，烽燧不能用它核对锁频）。
- **对外**：`GET /api/device/profile` 与控制台的设备报告，见 [`api.md`](api.md) 2.9 节。

### A.8 旧式登录、令牌流程与回退条件（阶段 1 整理，未在真机验证）

本节是多型号兼容阶段 1 从参考项目（`master@d2eb2af`，2026-11-02 阅读）整理的事实，补充 A.3、A.4。**全部未在真机验证**；标「推断」的是我们自己的判断。

**旧式 `POST /api/user/login`**（参考项目 `api/User.py` 的 `_encode_password`、`_login`；`tests/test_session.py`）：

| 项 | 事实 |
| :--- | :--- |
| 请求体 | `<request><Username>…</Username><Password>…</Password><password_type>…</password_type></request>`，`password_type` 是 `state-login` 报告的值原样回填 |
| 成功响应 | `<response>OK</response>`（参考项目只在等于 `OK` 时算登录成功） |
| `password_type=0` | `Password = base64(utf8(password))`；例：`secret` → `c2VjcmV0`（参考项目测试里的字面值） |
| `password_type=3` | 参考项目的枚举名是「改密码后的 base64」并自注名称不确定；编码走与 `0` 相同的 base64 分支 |
| `password_type=4` | `Password = base64(hex(sha256(utf8(username) + base64(hex(sha256(utf8(password)))) + token)))`，`hex` 为小写 |
| 用哪个令牌 | 这次请求头 `__RequestVerificationToken` 里发出的那个令牌（令牌池的第一个）。前一步 SCRAM 探测被拒时：探测的响应头带了新令牌就用它，没带就重新取一个（`tests/test_user_scram_session.py` 的 `test_legacy_fallback_uses_current_csrf_token`） |
| 字符编码 | 参考项目对密码一律按 UTF-8 编码（包括 SCRAM 的 PBKDF2）。烽燧按 H168-383 网页脚本实现的 SCRAM 按 latin1 编码（2.1 节，2026-11-09 已对照路由器登录页的脚本核实）；ASCII 密码两者相同 |
| 登录后 | 请求带 `refresh_csrf`：响应到达后清空令牌池，只用响应头带回的新令牌 |

**令牌流程**（参考项目 `Session.py` 的 `_initialize_csrf_tokens_and_session`、`_get_token`、`_post`、`get`、`_try_or_reload_and_retry`；`api/WebServer.py`）：

- **初始令牌**：先 `GET /`（首页）取 `<meta name="csrf_token" content="…">`；首页没有时 `GET /api/webserver/token` 取 `<token>`；它返回 `100002` 时 `GET /api/webserver/SesTokInfo` 取 `<TokInfo>`；也返回 `100002` 就没有令牌。烽燧不读首页，只用后两个接口。
- **`SesTokInfo` 的响应字段**：参考项目只读取 `<TokInfo>`，并把整串当作令牌；`api/WebServer.py` 注明此接口「~Valid for: B310s-22」。参考项目没有读取 `SesInfo`，会话 Cookie 由 HTTP 库从 `Set-Cookie` 自动保存。**推断**（参考项目未出现）：公开的 HiLink 资料里同一响应还带 `<SesInfo>SessionID=…</SesInfo>`，即会话 Cookie 本身。
- **令牌长度**：参考项目对 `<token>` 与 `<TokInfo>` 都整串使用；H168-383 取 `<token>` 的后 32 位（3.1 节）。两种做法对 32 位令牌结果相同。
- **请求头名**：`__RequestVerificationToken`。
- **新令牌从哪里来**：`POST` 响应头 `__RequestVerificationTokenone`（及 `__RequestVerificationTokentwo`）或 `__RequestVerificationToken`，追加到令牌池。
- **令牌池怎么用**：`POST` 时池里多于一个就取走第一个，只剩一个就重复使用它；`GET` 只在池里恰好一个令牌时带上它。所以不轮换令牌的旧型号会在整个会话里反复使用同一个令牌。
- **什么时候刷新**：登录相关请求（`challenge_login`、`authentication_login`、`user/login`）的响应到达后清空令牌池；任何请求收到 `125002` 时重新取令牌（等同重新初始化会话）并把同一请求重发一次。**烽燧不做这个重发**：写操作与登录绝不重放（铁律四、五），`125002` 只让这次会话失败。

**`State`**（`enums/user.py`、`api/User.py` 的 `login`）：`0` 已登录、`-1` 未登录、`-2` 重复登录。参考项目在 `State=0` 且未要求强制登录时跳过登录（它的 `UserSession` 总是强制登录）。烽燧的处置不变：`State` 不为 `-1` 即让位（铁律四第 1 层）。

**错误码：旧式与 SCRAM 的差异**（`api/User.py` 的 `_login_error`、`_get_scram_challenge`、`_login_scram`）：

- 两条登录路径用同一张映射：`108001` 用户名错、`108002` 密码错、`108003` 已有人登录、`108006` 用户名或密码错、`108007` 错误次数超限、`115002` 需要修改密码。参考项目没有说明各型号具体返回 `108002` 还是 `108006`，也不读 `remaincount`。
- SCRAM 的错误可能来自两步：挑战（`challenge_login`）或认证（`authentication_login`）。挑战返回 `100002` / `100003` 以外的错误码（包括 `108006`）时按登录错误抛出，**不回退**；认证返回任何错误码（包括 `100002`、`100003`）都 **不回退**。旧式只有 `user/login` 一步。
- `serversignature` 必须存在且与计算值一致（`hmac.compare_digest`），缺失、为空或不符都算登录失败。

**SCRAM 挑战探测在旧固件上的失败形态与回退条件**（`_get_scram_challenge`、`login`；`tests/test_user_scram.py`、`tests/test_user_scram_session.py`）：

- 只有 `state-login` 的 `password_type` 为 `4` 且有密码时才做 SCRAM 挑战；`password_type` 为 `0`（或 `3`）时直接旧式登录，不探测（`test_no_scram_for_non_sha256_password_type`）。
- 允许回退旧式 `user/login` 的只有三种挑战结果：`100002`、`100003`、以及能解析但不是挑战的 XML 响应（缺 `salt`、`iterations`、`servernonce` 任一，测试里用的是 `<response/>` 与 `<response>OK</response>`）。挑战成功时的响应还带 `<modeselected>1</modeselected>`。
- 参考项目把重定向转成 `100002`（A.5），挑战被重定向因此同样回退（我们对它代码的解读，测试里没有这种情形）。
- 挑战只发 `username`、`firstnonce`（32 字节随机数的十六进制）和 `mode=1`，不含密码。

**SCRAM 已知答案向量**（输入取自参考项目 `tests/test_user_scram.py`；它的测试在运行时计算期望值、没有写出输出，下表输出是我们用 Python 标准库按 2.1 节公式另行计算，并与 `src/protocols/hilink/crypto.ts` 的 `computeScram` 一致）：

| 输入 | 值 |
| :--- | :--- |
| 密码 | `s3cret` |
| `salt` | `6b1e6a6c3b0f4a2e9d8c7b6a5f4e3d2c1b0a99887766554433221100ffeeddcc` |
| `iterations` | `100` |
| `firstnonce` | 64 个 `a` |
| `servernonce` | 64 个 `a` 加 `bcdef0123456789` |
| → `clientproof` | `ec838a9f3cdf1fe7712471926ee115da4701a9f3f0af64529d77eacc9bf6b08a` |
| → 期望的 `serversignature` | `d667a5114dae06ef567123b1fe2436b95f62fd52b3427635548ad69917cb3537` |
| → 按 RFC 5802 参数顺序算出的 `clientproof`（设备会拒绝） | `93553f268fba24d183e007680e604512bc3d987e2e868797eca3e63b57f4a7e4` |

旧式编码的向量（输入取自 `tests/test_session.py`）：用户名 `admin`、密码 `secret`、令牌 `csrf-token`，`password_type=4` → `ODNiZmIxMzRiYWJjNjJlMDY3ZGE2NGJmNWRmYjg4ODllNTFiNzJmOTU3NzViMjQ4YWNiZWEzNGU3MjM1OTU0ZQ==`（我们用 `shasum` 与 Python 两种方式计算，结果相同）；`password_type=0` → `c2VjcmV0`。

### A.9 烽燧的登录方式选择（阶段 1；只在 Mock 上验证）

实现在 [`src/protocols/hilink/auth.ts`](../../src/protocols/hilink/auth.ts) 与 [`src/protocols/hilink/client.ts`](../../src/protocols/hilink/client.ts)。原则：**提交任何密码之前确定方式，一次会话只提交一次密码，绝不拿同一个密码换方式重试**（每次错误的提交都会消耗路由器 3 次机会之一）。

1. **依据**：会话开始时本来就要读的 `state-login`（铁律四的预检），不多发请求。
2. **按 `password_type` 选择**：

   | `password_type` | 做法 |
   | :--- | :--- |
   | `4` | 先做 SCRAM 挑战（不含密码）。挑战成功 → SCRAM；挑战被拒（A.8 的三种形态，或被重定向：A.5 记载某些型号对没有的接口以重定向代替 `100002`）→ 旧式 SHA-256 |
   | `0`、`3` | 同样先做 SCRAM 挑战（`password_type` 来自没有签名的 `state-login`，中间人可以把它改成 `0`）。挑战成功 → SCRAM；被拒 → 旧式 base64，但 base64 就是密码本身，只有设了 `CPE_ALLOW_PLAINTEXT_LOGIN=true`（默认 `false`）才提交，否则**不提交密码**，报告「不支持的登录方式」并说明这个开关；已知用 SHA-256 登录过的路由器即使开了也不提交 base64 |
   | 缺失或其他值 | 先做 SCRAM 挑战；成功 → SCRAM；被拒 → **不提交密码**，报告「不支持的登录方式」（不按参考项目的默认值 `0` 去猜） |

3. **已知用 SCRAM 的路由器绝不回退**（其他品牌的驱动同理：记住用过的最强方式，强弱为 base64 < 不加盐的 SHA-256 < 带随机数或令牌的 SHA-256 < SCRAM，之后要求更弱的方式时不提交密码，见 ZTE goform 驱动）：这台路由器用 SCRAM 登录成功过（后台会话登录成功，或控制台保存连接时的测试是 SCRAM），之后挑战被拒就让这次会话失败，不提交旧式密码。这个「已知登录方式」在 `state.json` 里单独加密保存，重启后沿用；只有后台登录成功和保存连接会改动它，没有保存的测试不会（阶段 2 之前写下的状态文件没有这一项时，读当时存下的识别结果）。控制台的「测试连接」也遵守这条（用户 2026-11-02 的决定），报告 `scram_refused`；只读探针脚本（`scripts/probe-*.ts`）是 H168-383 的工具，每个客户端从第一个会话起就固定只用 SCRAM（用户 2026-11-03 的决定）。H168-383 因此在任何挑战异常下都不会收到旧式密码。后台会话遇到这种拒绝时记为「CPE 不可达」，所以会告警（只有用户能处理）。同一地址换成了只支持旧式登录的型号时，建议重新部署全新的容器（新的空 `data` 目录）；要保留数据，就临时设 `CPE_ALLOW_LEGACY_LOGIN_AFTER_SCRAM=true`（默认 `false`）并重启：只有控制台的测试会重新识别，保存后记住新的登录方式，再改回 `false`。
4. **只在上述条件下回退**：挑战的响应不是路由器的 XML（例如 HTML 页面）、重定向以外的传输失败、超时，或挑战返回其他错误码（`108003` 让位、`108006` / `108007` 熔断）时都不回退。
5. **令牌流程**：先 `GET /api/webserver/token`（H168-383 不变）；它返回 `100002` 时改用 `GET /api/webserver/SesTokInfo`，并在整次会话里沿用。`SesTokInfo` 响应里的 `SesInfo` 只在还没有会话 Cookie 时采用，不覆盖已有的（例如登录后路由器用 `Set-Cookie` 换的新 Cookie）。令牌池用完就按本会话的令牌流程重新取。
6. **熔断与避让一视同仁**：`108001` / `108002` / `108006` / `108007` 与 `lockstatus=1` 对所有方式熔断（铁律五）；阶段 1 起 `115002`（需要修改密码）也熔断，不自动重试，控制台提示先在路由器网页改密码；旧式 `user/login` 一旦得到路由器的应答，除了 `OK` 和已知的「密码检查之前就拒绝」的错误码（`100002`–`100005`、`108003` / `108005` / `108009`、`108010`、`125001`–`125003`）以外一律熔断：未知的错误码，以及页面、空的、截断或过大的响应和重定向（熔断码 `unconfirmed`；请求一律 `redirect: "error"`，重定向表现为请求失败，但路由器已收到密码并作了应答）。未验证的型号，那次提交可能已经算作一次错误。没有得到应答（取不到这次请求的令牌、连接失败、超时）时与 SCRAM 一样，允许下次会话再试。阶段 2 起，对识别为未验证型号的路由器（本次运行看到的型号，或上次存下的识别结果），SCRAM 的证明（`authentication_login`）也套用这条规则：未知的错误码、没有 `serversignature` 的应答、被重定向都熔断（用户 2026-11-03 的决定，R1-04）；H168-383 和还没有识别结果的路由器保持已验证的处置（这类应答让这次会话失败，下次再试）；`108003` / `108005` / `108009` 对所有方式让位；`finally` 里的 `logout` 对所有方式执行。
7. **加密通道**：只有 SCRAM 登录响应带的 ECC 公钥会启用（与改动前相同）；旧式登录没有可验证的密钥，不启用加密通道，需要它的请求直接失败，不去取未经验证的公钥。
8. **测试连接**：控制台「测试连接」走同一条路径，结果附带识别到的型号、固件、登录方式、令牌流程和是否启用了加密通道；`115002` 报告为「需要先改密码」，不支持的登录方式报告为 `unsupported_login`（密码没有发出），已知用 SCRAM 的路由器拒绝挑战报告为 `scram_refused`（密码没有发出），无法判断的旧式应答报告为 `unconfirmed_login`（可能已用掉一次机会）。
9. **验证**：[`test/helpers/cpe-family.ts`](../../test/helpers/cpe-family.ts) 的 Mock 路由器家族（4 种登录方式 × 2 种令牌流程），按本附录的事实自己编写；H168-383 仍以 [`test/helpers/strict-cpe.ts`](../../test/helpers/strict-cpe.ts) 为唯一的已验证基准，[`test/h168-wire.test.ts`](../../test/h168-wire.test.ts) 逐条比对它的登录、轮询与写操作请求。

### A.10 其他型号的读取策略（阶段 2；只在 Mock 上验证）

阶段 2 起，烽燧对识别为 **未验证型号** 的路由器换一种更宽容的读法（它能写什么由写闸门决定，见 [`api.md`](api.md) 2.10 节与本附录 A.11）：每个读取项各自成败，路由器对某一项回 `100002` / `100003`、或回了烽燧读不懂的内容，就把这一项记为「此型号不可用」，**绝不让它拖垮这一轮的其他项**。H168-383 与还没有识别结果的路由器继续走已验证的严格读法（一个核心接口出错就整轮失败，不拼凑数据），请求不变。以下事实取自参考项目 `master@d2eb2af`（2026-11-03 阅读），**均未在真机验证**；标「推断」的是我们自己的判断。

| 读取项 | 已知实现（按顺序尝试） | 来源 | 烽燧的处置 |
| :--- | :--- | :--- | :--- |
| 遥测：信号 | `GET /api/device/signal` | 参考项目 `api/Device.py` | LTE-only 型号没有 `nr*` 字段，对应值为 `null`（不是 0）；不认识的字段忽略，单个值读不懂就是 `null` |
| 遥测：联网状态 | `GET /api/monitoring/status`；信号格数有的型号在 `SignalIcon`、有的在 `SignalIconNr` | 参考项目 `api/Monitoring.py`（`status` 的注释） | 烽燧先读 `SignalIcon`；它缺失或为 0 时读 `SignalIconNr`（0–5 之外的值不采用）。#71 报告 H165-383 在 5G SA 下 `SignalIcon` 为 0。只解析已有的应答，不多发请求，H168-383 的请求序列不变 |
| 遥测：流量 | `GET /api/monitoring/traffic-statistics`、`GET /api/monitoring/month_statistics`、`GET /api/monitoring/start_date` | 参考项目 `api/Monitoring.py` | 回错误码的那一部分列进快照的 `unavailable`（`traffic` / `month`），数值不当真；没有流量统计的型号不写吞吐时序（没有数据，就不画一条假的 0） |
| 遥测：网络 | `GET /api/net/current-plmn`、`GET /api/net/net-mode`、`GET /api/net/cell-info` | 参考项目 `api/Net.py` | 本来就是可缺项 |
| 遥测：载波聚合细节 | `GET /api/device/seccellinfo`、`GET /api/device/ri` | 参考项目没有这两个接口（H168-383 实测，3.2 节） | 本来就是可缺项；其他型号多半没有 |
| 邻区 | `GET /api/device/nbrcellinfo` | 参考项目没有这个接口（H168-383 实测，3.3 节） | 回错误码就是「此型号不可用」，后台扫描不再问它，用户手动刷新时才再试 |
| 频段 | `GET /api/net/net-mode-list` 的 `LTEBandList`（识别时读，A.7） | 参考项目 `api/Net.py` | 设备页显示它通告的 LTE 频段；没有就显示「没有列出」。参考项目没有按型号整理的频段表，烽燧也不猜；H168-383 用已验证的频段表 |
| 终端列表 | ① `GET /api/system/HostInfo`（JSON 数组，H168-383）② `GET /api/lan/HostInfo` ③ `GET /api/wlan/host-list`（只有 Wi-Fi 客户端） | 参考项目 `api/System.py`（`hostinfo`）、`api/Lan.py`（`host_info`）、`api/WLan.py`（`host_list`）：后两个返回 `<Hosts><Host>…</Host></Hosts>`，只有一台设备时可能只有一个 `Host`，也可能什么都没有 | 依次尝试，用第一个读得懂的（回 `100002` / `100003` 才换下一个；其他错误码让这次读取失败，下次再试）；快照的 `source` 记下来源（`wlan/host-list` 时界面注明只有 Wi-Fi 设备）。**推断**：参考项目没有列出 `Host` 里的字段名，烽燧按 `system/HostInfo` 的字段名（`MacAddress` / `MACAddress`、`IpAddress`、`HostName`、`ActualName`、`Active`、`InterfaceType`、`Frequency` 等，不分大小写）读取；没有 MAC 的条目丢弃；有条目却一个都读不懂时算「读不懂」，不显示成「没有设备」 |
| 路由器设置（UPnP、DMZ、防火墙、NAT、桥接、Wi-Fi 7、天线、移动数据） | H168-383 的 9 个接口（[`fetchRouterSettings`](../../src/drivers/huawei/requests.ts)，3.7 节） | — | 仍是全有或全无（开关值不能猜）；任何一个回错误码或读不懂，就整项「此型号不可用」（未验证型号本来也不能写） |
| 访问控制（Wi-Fi MAC 过滤、上网时段） | `GET /api/wlan/multi-macfilter-settings-ex` 等（3.9 节） | — | 同上 |
| 短信 | `GET /api/sms/sms-count`；明文 `POST /api/sms/sms-list`（字段顺序 `PageIndex`、`ReadCount`、`BoxType`、`SortType`、`Ascending`、`UnreadPreferred`，参考项目注明「至少 B525s-23a 对顺序敏感」；消息字段 `Index`、`Smstat`、`Phone`、`Content`、`Date`）；明文被拒时才用 H168-383 的加密列表 | 参考项目 `api/Sms.py`（`sms_count`、`get_sms_list`、`Message.from_dict`） | 烽燧的明文请求本来就是这个顺序。没有 `sms-count` 的型号「短信不可用」，后台不再同步；旧式登录没有加密通道，明文被拒时加密列表也不可用 |

- **什么算「此型号不可用」**：路由器对该项回 `100002`（不支持）或 `100003`（无权限），或者回了烽燧的解析器拒绝的内容（缺必需的标签、JSON 形状不对、旧式登录要用加密通道）。其他错误码（例如忙、令牌错误）、传输失败、会话超时照旧让这次读取失败，下次再试，不记为不可用。
- **记住多久**：结果跟着型号加密存进 `state.json`，重启后立即生效；看到另一个型号就清空重来。后台的定时扫描跳过「不可用」的项，用户或智能体主动刷新时仍会再试一次。
- **验证**：[`test/read-strategies.test.ts`](../../test/read-strategies.test.ts) 在阶段 1 的 Mock 家族（4 种登录方式 × 2 种令牌流程）上跑完整一轮只读采集，并覆盖缺失整段、陌生字段与终端列表的回退；H168-383 的请求序列由 [`test/h168-wire.test.ts`](../../test/h168-wire.test.ts) 与复审工具逐条比对。

### A.11 实验性写入（阶段 3；只在 Mock 上验证）

未验证的华为 HiLink 型号上，烽燧只为请求格式在参考项目里写得确切的写操作提供 **通用实现**（HiLink 请求格式），其余标为「暂不支持」，不猜。这些写入统称「实验性」写入：v1.9.0 起，路由器具备条件（见下面的「能力判断」）的通用写入默认开启，用户可以在「烽燧设置 → 设备」逐项关闭；此前要逐项同意才打开（契约 2.11）。以下事实取自参考项目 `master@d2eb2af`（2026-11-03 阅读），**均未在真机验证**；标「推断」的是我们自己的判断。H168-383 协议验证过的写操作不走这里，请求逐字节不变。

**有通用实现的写操作**：

| 功能 | 请求（字段按顺序） | 来源 | 烽燧的做法 |
| :--- | :--- | :--- | :--- |
| 锁 LTE 频段 / 解锁（`bandLock`） | `POST /api/net/net-mode`：`<NetworkMode>`、`<NetworkBand>`、`<LTEBand>`。`LTEBand` 是频段掩码（第 `n − 1` 位为频段 `n`），小写十六进制、不带 `0x`；「全部频段」为 `7fffffffffffffff`；`NetworkBand` 是 2G/3G 频段掩码，「全部」为 `3fffffff`；`NetworkMode` 取 `00` 自动、`03` 仅 4G 等 | 参考项目 `api/Net.py`（`set_net_mode`）、`enums/net.py`（`NetworkModeEnum`、`NetworkBandEnum`、`LTEBandEnum`） | 只锁 LTE；频段只能取 `net/net-mode-list` 通告的；同一会话先 `GET /api/net/net-mode`，`NetworkMode` 与 `NetworkBand` 按路由器回报的原样写回，只改 `LTEBand`。H168-383 另带 `networkOption`（3.4 节）；应答带 `networkOption` 的 5G 机型，通用实现在三个字段之后带上当前制式的那一个字段（A.12.1） |
| 重启（`reboot`） | `POST /api/device/control`：`<Control>1</Control>`。同一接口 `2` 为 **恢复出厂设置**、`3` 为备份配置、`4` 为关机 | 参考项目 `api/Device.py`（`set_control`）、`enums/device.py`（`ControlModeEnum`） | 只发 `1`；`2`–`4` 绝不发送。与 H168-383 的请求相同 |
| 重拨（`reconnect`） | `POST /api/net/reconnect`：`<ReconnectAction>1</ReconnectAction>` | 参考项目 `api/Net.py`（`reconnect`） | H168-383 用 `<reconnect_action>`（3.7 节），同名接口的字段名因型号而异 |
| 移动数据开关（`mobileData`） | `GET` / `POST /api/dialup/mobile-dataswitch`：`<dataswitch>0\|1</dataswitch>` | 参考项目 `api/DialUp.py`（`mobile_dataswitch`、`set_mobile_dataswitch`） | 与 H168-383 的请求相同 |
| 发短信（`smsWrite`） | 明文 `POST /api/sms/send-sms`：`<Index>-1</Index>`、`<Phones><Phone>…</Phone></Phones>`（每个收件人一个）、`<Sca>`（空）、`<Content>`（正文，按 XML 转义）、`<Length>`（正文的字符数）、`<Reserved>`（编码：`0` UCS-2、`1` 7 位、`2` 8 位）、`<Date>`（`yyyy-MM-dd HH:mm:ss`）；之后 `GET /api/sms/send-status` | 参考项目 `api/Sms.py`（`send_sms`、`send_status`）、`enums/sms.py`（`TextModeEnum`）、`Tools.py`（`datetime_to_string`） | H168-383 用加密通道（`enc-type=2`，3.8 节）。参考项目把请求体编码为 CESU-8（`Session.py` 的 `_create_request_xml`），烽燧发 UTF-8，两者只在基本多文种平面以外的字符（如表情）上不同，所以通用实现拒绝这类字符，不猜路由器怎么解。**推断**：`send-status` 的字段（`Phone`、`SucPhone`、`FailPhone`、`SendFailCode`）参考项目没有列出，烽燧按 H168-383 解密后的字段读取；读不到就记「无法核对」 |
| 标记已读、删除短信（`smsWrite`） | `POST /api/sms/set-read`、`POST /api/sms/delete-sms`：`<Index>…</Index>`，每个请求一条 | 参考项目 `api/Sms.py`（`set_read`、`delete_sms`） | 每条消息一个请求（H168-383 一个请求可带多条，3.8 节） |

**请求头**（**推断**，未在真机验证）：通用写入与烽燧其他明文 `POST` 一样带 `Content-Type: application/x-www-form-urlencoded; charset=UTF-8`（官方网页的做法，阶段 1 的旧式登录也是），请求体是 `<?xml version="1.0" encoding="UTF-8"?><request>…</request>`；参考项目的明文 `POST` 用 `application/xml`（`Session.py` 的 `_post`）。我们推断固件按 XML 解析请求体、不看这个头，两种都接受；如果某个型号只认其中一种，写入会被路由器拒绝，错误码记进「最近写入结果」，不重试。

**沿用 H168-383 请求的写操作**（[`src/drivers/huawei/shared-writes.ts`](../../src/drivers/huawei/shared-writes.ts)；[#71](https://github.com/cky008/cpe-dash/issues/71) 之后加入。H165-383 的真机结果：5G 锁频、4G 和 5G 锁小区、Wi-Fi 7 的两个开关、UPnP、DMZ、天线（自动、内置）和访问控制都通过了，已登记。锁在烽燧 1.12.0 上以 `-1` 被拒，原因是 `all_bands` 的写法：它要十进制列表。Wi-Fi 7 在 1.12.0 上收下但不生效，改成原厂页面的写法后生效。防火墙的 WAN 口 Ping 能切换，关闭总开关（`security/firewall-switch`）答 `100002`，值没变，所以防火墙仍是实验性写入。其他型号没有真机结果）：锁小区、5G 锁频、路由器开关、Wi-Fi 7、天线和访问控制，以前因为参考项目没有写法或写法和 H168-383 不同而不做。H165-383 的两份报告和其他开源项目（见实现依据「华为：其他 HiLink 型号沿用 H168-383 的请求」）表明，同一代 HiLink 网页在这些接口上用的是 H168-383 的写法，所以烽燧照发 H168-383 的请求体（同一个构造函数），只把「这台路由器决定的东西」换掉：频段按 3GPP 表和路由器通告的 LTE 频段检查（不用 H168-383 的频段表），开关按路由器报告的整份设置写回。每项都只在识别时对应接口有答复的型号上提供（见下面的「能力判断」），写前读、只发一次、同一会话回读：

| 功能 | 请求 | 写前读与检查 | 回读 |
| :--- | :--- | :--- | :--- |
| 5G 锁频（`bandLock` 的 NR 部分） | `POST /api/net/lock-freq`，H168-383 的 `nr_info`（`lock_mode` 3，逐个 `freq_info/band`，`all_bands` 先发十进制列表，H168 系列先发十六进制掩码）；解除为两边 `lock_mode` 0 | `GET /api/net/lock-freq` 必须有 `nr_info`；每个频段是 3GPP NR 频段；网络制式为仅 4G（`03`）时拒绝。同时锁 4G 和 5G 频段时先读 `lock-freq` 再写 `net/net-mode`，读不到就一个都不写；5G 那步被路由器拒绝时，立刻把锁前读到的 LTE 掩码写回（只发一次、回读），再报错，不留下只锁了一半、没有回退看着的状态 | `nr_info` 的 `lock_mode` 3 且频段相同；`all_bands` 为空、或与写入的十六进制掩码相同、或是同样频段的十进制逗号列表（另一种写法，见实现依据），其他取值为不一致（解除：每一边都是 0） |
| 4G 锁频（`bandLock` 的 LTE 部分，只在 H155、H153、H158） | `POST /api/net/lock-freq` 一个请求带两边：要锁的一边 `lock_mode` 3、逐个 `freq_info/band`、`all_bands` 为十进制逗号列表（如 `1,3`；这几个型号自己的 4.x 管理页这样写，见实现依据），解除为 `lock_mode` 0；不锁的一边按读到的原样写回。网络制式为仅 4G（`03`）时不带 `nr_info`，仅 5G（`08`）时不带 `lte_info`，和它们的管理页一样 | 这几个型号的 `net/net-mode` 对带 `LTEBand` 的写入答 `-1`（cpe-band-scan 的一处观察，见实现依据），所以 4G 频段不经它：锁频、锁小区、解除和 3 分钟回退都只写 `lock-freq`，只在识别时 `lock-freq` 读到 4G 一边的路由器上这样做。制式在同一会话里读（读不到才用最近一次轮询的）。`GET /api/net/lock-freq` 必须有要锁的那一边；原样写回的一边读到的不是普通内容（模式不是 0–3、频段不是数字、`all_bands` 有别的字符）就一个都不写；仅 5G 时拒绝锁 4G 频段和 4G 小区，仅 4G 时拒绝 5G 的。锁 5G 小区时 4G 一边按读到的原样写回，4G 频段锁保留。解除和回退两边都写（不按制式省掉一边），免得制式改回来时还留着锁；锁频段时只省掉没人要改的那一边，要解的那一边照发。锁小区的回退只解小区，4G 频段锁保留。锁定状态按 `lock-freq` 两边实际保留的内容记（没动的一边沿用锁前读到的），不再借 `net-mode` 的掩码。锁之前的 4G 锁带只作辅载波的频段（`all_bands` 比 `freq_info` 多）时不保存要写回的设置，回退改为解锁 | 锁的一边按模式、频段和 `all_bands` 核对，原样写回的一边按模式和每条 `freq_info` 核对 |
| 锁小区、锁频点（`cellLock`） | 同一接口，`lock_mode` 2（频段、频点、PCI）或 1（只有频段和频点），H168-383 的载荷 | 写的那一边（`lte_info` / `nr_info`）必须在应答里；频段同上（LTE 还要在通告的频段里），频点在频段的下行范围内 | 那一边的 `lock_mode` 和唯一一条 `freq_info` 与写入的相同，`all_bands` 的核对同上（只有这一个频段） |
| 安全开关（`securitySwitches`） | `POST /api/security/upnp`、`/api/security/dmz`、`/api/security/firewall-switch` | 先读这三个接口，任一读不到或有不是普通设置的内容（标签与取值都按白名单；有嵌套、属性或重名的标签也算）就一个都不写，报错里写出是哪个接口，白名单不收的标签也写出标签名（都不带取值）；每个接口把读到的全部设置按原顺序写回，只改要改的开关（华为网页的做法，不会把烽燧不认识的设置清掉）；DMZ 主机必须是 IPv4 | 再读三个接口，每项设置都与写入的相同为一致 |
| Wi-Fi 7 MLO 与「5 GHz 优先」（`wifi`） | `POST /api/wlan/wlandbho`，和 H168-383 是同一个函数（`requests.ts` 的 `updateWifi7Mlo`，写法见 3.7 节）：一次一项，两项都改时先 MLO 后 DBHO | `GET` 同一接口，读不到就不写 | 每发一项就 `GET` 一次；还不是写入的值就每秒再读一次，最多 5 次。第一项对上才发第二项。最后两项都和预期相同为一致 |
| 天线（`antenna`） | `POST /api/device/antenna_set_type`，`antennasettype`：`0` 自动、`1` 内置、`2` 外置；B311-221、B312、B525s-65a、B618s-22d 是 `1` 外置、`2` 内置（公开资料，未在真机上验证） | 先读 `antennasettype`：不是 0、1、2 的不写；`3` 是「混合」（一内一外），只显示，不发 | 设置读回相同；路由器报告 `antenna_type` 的 `antenna1type` / `antenna2type`（0 内置、1 外置）时，选内置或外置还要两路都对上（设置已经读回、两路还报着原来的天线时，每 3 秒再读一次，最多 5 次，仍对不上才记为不一致；每次重读最多等 3 秒，没有应答就沿用上次读到的；写入不重发。H165-383 上写后立刻读到的还是原来的天线，13 秒后再读已经是新的，#71）；不报告时内置、外置记为「未知」（来源对编号的说法相反，单看设置分不出） |
| 访问控制（`accessControl`） | H168-383 的 Wi-Fi MAC 过滤（`/api/wlan/multi-macfilter-settings`）与上网时段请求（[`access-control.ts`](../../src/drivers/huawei/access-control.ts)） | 和 H168-383 一样，不让一次修改切断运行烽燧的机器和发出请求的设备：设备列表（`system/HostInfo`）没标出这两台时，可能断开设备的改动不发 | 回读的名单或时段与写入的相同；读回失败记为无法核对，不算写入失败 |

`all_bands` 有两种写法，各有出处：`mask` 是 H168-383 管理页的十六进制频段掩码（第 b 个频段是第 b − 1 位，B1 + B3 写 `5`）；`decimal` 是 H155-381 的 4.x 管理页的十进制逗号列表（B1 + B3 写 `1,3`，锁小区时就是那一个频段号；cpe-band-scan）。上表各行写的是每个型号**先发**的那一种：认出型号的都先发 `decimal`、再发 `mask`，只有 H168 系列（型号以 `H168-` 开头，H168-383 的同系列型号）先发 `mask`、再发 `decimal`（`listAllBands`）。这样排是因为除了 H168-383，每一份有记录的型号用的都是列表（H155-381 的管理页、H165-383 的真机报告），掩码只在 H168-383 上有记录。没认出型号时先发 `mask`，和以前一样。H165-383 只发 `decimal`，没有第二种。

**哪一种在一个型号上生效，由回读定**（2026-12-24 起；[`sendLockFreq`](../../src/drivers/huawei/shared-writes.ts)、[`write-forms.ts`](../../src/drivers/write-forms.ts)；依据见实现依据第 37 节）。H165-383（SP1）上，十进制写法已由 [#71](https://github.com/cky008/cpe-dash/issues/71) 的真机报告确认：5G 锁频、5G 锁小区、4G 锁小区都生效，回读一致；十六进制写法被 `-1` 拒绝。所以它只发 `decimal`（`confirmedAllBands`），回读和等待同下面第 1、2 步，没生效时不换写法，设置被改动过的照样写回。其他型号都还没有真机报告。没人确认过写法的型号上，两种写法在同一会话里按顺序发，上次在这个型号上生效的那一种排最前：

1. `GET /api/net/lock-freq` 读锁前的两边（原来就读）。
2. `POST` 第一种写法，再 `GET` 回读。请求点名的那一边读着是要求的样子（模式、频段或小区相同；`all_bands` 为空，或是同样频段的任一种写法）就是这种写法生效了（`applied`），停下。
3. 没生效就 `POST` 另一种，再回读。每种写法记一个结果：`refused`（路由器答了错误码，两边读着和锁前一样）、`no_effect`（答了 OK 或没有应答，读着和锁前一样）、`differs`（读着既不是锁前的样子，也不是要求的样子）、`unknown`（回读失败，或回读里缺了点名的那一边、缺了锁前有的任何一边：这时不再发下一种。锁没被前一种改动过时，路由器答了 OK 的记为无法核对，请求失败的报那个错误）。请求超时或没有应答时同样先回读：读着已经是要求的样子就算生效。锁本来就是要求的样子、发完也没变的，这次写入算回读一致，但说明不了这种写法有没有用：记 `unknown`，也不记住它。
4. 两种都没生效时：有一种让设置变了样（`differs`）的，把锁前读到的两边原样写回一次（记为 `restore`）再回读；第一种改动了锁、第二种却读不回来的也一样，先写回，再按写回后的回读说结果（和锁前一样：有被拒的报错误码，没有的记回读不一致；仍读不出来：记为无法核对；读着是别的：记为回读不一致）。按网络制式省掉的那一边，写回时也不带（这次写入自己点了名的除外）。断网回退发的锁不写回：锁前的那一个正是断网的锁，两种写法都试过之后，读着是什么样就留成什么样；设置没动、其中有被拒的，不写回，报那个错误码，错误消息末尾写明试过的写法；都答了 OK 却没变的，记为回读不一致（`WRITE_READBACK_MISMATCH`）。

一种写法发出后没有马上显出来时（被拒、没变化、或回读里还缺这次写的那一侧），烽燧隔 4 秒再读一次 `GET /api/net/lock-freq`，最多读 4 次，读到生效就停，读满了才发下一种；写回原来的锁之后也这样读。这是因为 HiLink 路由器有先答错误码、过几秒照样生效的记录（`net/net-mode`，见 A.12 里 H165-383 首选网络的写法），`lock-freq` 也有了一次记录：H165-383 锁 4G 小区时答 `-1`，锁却生效了（[#71](https://github.com/cky008/cpe-dash/issues/71)）；而在一个还没落地的锁上再发另一种写法，两种都判断不了。

发另一种写法之前还有两个条件：从发第一种算起不到 20 秒（第一种马上被拒时，等满约 12.5 秒），而且这项写入仍然开着（等待期间用户关掉了就不发；锁已被改动的先写回，再报权限变了）。这些回读每次最多等 3 秒。

会话最长 90 秒。只算等待和读到超时的回读，两种写法加写回都在这之内：第一种超过 20 秒就没有第二种，之后每发一次最多再等 24 秒（4 次回读各 3 秒，加 12 秒等待）。写入请求自己挂到超时（15 秒）的不在这个保证里，仍可能把会话用完；会话一到期就什么都发不出去了，锁也不会写回。

锁 4G 小区或频点还有第三种写法 `decimal-both`：十进制的 `lte_info`，后面加 `lock_mode` 0、内容为空的 `nr_info`（H155-381 的管理页两边都发）。排在最后，只在锁前读到 5G 一侧没有锁时发，因为它会把 5G 的锁解掉。只有两种写法时，第二种最晚在第一种发出后 20 秒内发出；有这第三种时放宽到 30 秒：前两种各等满（约 25 秒）之后第三种还发得出去，再加上写回，也在会话的 90 秒之内。未在真机上验证。

N5368X 的 `net/lock-freq` 没有两侧，只有 `Mode`、`Enable`、`Freq`、`Band`、`CellId`：`Enable` 0 无锁、1 锁频点、2 锁小区，`CellId` 写 PCI，全 0 解除。烽燧按读到的应答认出它，只提供 4G，`Mode` 一律发 0。已经锁着时先解除再锁；答错误码或没有应答时每 4 秒读一次，最多 4 次，由回读决定；没锁上就把原来的写回一次，新锁被拒、之后又什么都读不出来时也写回一次（原来那把已经为它解除了）；断网回退时不写回（原来那把就是造成断网的锁），读不懂的锁也先解除再写。未在真机上验证。

**`net/net-mode` 答错误码时**（上表的 LTE 锁频和 A.12 的网络制式都这样；依据见实现依据第 45 节）：路由器答 `-1` 或 `100006` 时先不算失败：马上读一次，之后每 5 秒再读，最多 5 次。读到要的值就算成功；仍和原来一样就报路由器的错误码。答 OK 但还没变的，也这样再读。请求只发一次，其他错误码立即报错。H168-383 不走这里。未在真机上验证。

两种写法写出来一样的不分：解除（`lock_mode` 0，`all_bands` 留空）、只锁 B1 或 B2（n1、n2）时字面相同，只发一次，记录里没有 `forms`（H165-383 只有一种写法，锁定的记录里照样有 `forms`；解除没有）。同时锁 4G 和 5G 频段的写入里，`net/net-mode` 的 LTE 掩码只有一种写法，只发一次；换写法的只是 `lock-freq` 那一步，它两种都被拒之后，LTE 掩码照旧立刻写回。H168-383 不走这里，它的请求一个字节都没变。

一种写法可能被只认另一种的路由器读成别的频段：`3` 是 B3 的列表，也是 B1 + B2 的掩码；`28` 是 B28 的列表，也是 B4 + B6 的掩码。所以每次都核对回读的 `freq_info`，对不上就是 `differs`，接着发另一种，都不对就写回锁前的设置；3 分钟的断网观察（见下）照旧开着。每种写法的结果记进写入记录的 `forms`（[`api.md`](api.md) 2.11），生效的那一种按型号记在 `state.json` 的 `knownWriteForms`。在真机上，先发掩码被 `-1` 拒绝、再发列表生效，这个过程在 H165-383 锁 5G 频段时走通过一次（#71，烽燧 1.13.0）；其余情况只在模拟应答上验证。

H155、H153、H158 不同固件的 4G 锁频写法不同。烽燧在加密的锁定记录里用 `lteBandPath` 记下本次实际使用的 `net-mode` 或 `lock-freq`，重启后按同一接口核对和回退。重新识别时暂时没读到该接口，也不会改用另一套频段设置判断锁定已变。即使 `freq_infos` 不完整，只要 `all_bands` 明确与目标不符，就保留路由器上新的设置。

实验性锁定至少观察 3 分钟，设置了更长的回滚时间就按较长的算。到期仍确认断网时，回退把 5G 锁频写回锁前读到的 5G 频段设置，把锁小区解除，和 LTE 锁频的回退一样；锁前 5G 是频点或小区锁（频段设置写不回去）时，5G 回到全部频段，LTE 频段按锁前的写回，不顺带解掉没碰过的 4G 锁；锁 5G 时，即使请求带了 `lte_info` 解锁，也要从回读确认 4G 是否真的解除。回退仍按原设置恢复 LTE 频段。只锁 5G 频段时，回退要写回的 LTE 掩码在锁的那次会话里读（读不到才用最近一次轮询的）；锁小区的回退只解 `lock-freq`，锁定状态里保留路由器上仍在的 LTE 频段锁（回退后读 `net/net-mode`），不记成「全部解锁」。

各品牌在本次会话中读到用户已经改过原来的锁定，就结束对应的旧观察。后续写入被拒绝、未生效或只解开部分限制，都不会让旧观察恢复。回读明确表明新的锁定没有生效时，不把请求里的目标当成已生效的限制。缺项或暂时读不到不代表已经解除。用户没有改过的旧目标仍沿用原观察时间，回退前再次核对。

有多个候选小区时核对完整列表，顺序变化不影响结果。缺少任一候选的频点或 PCI 时先等下一次完整读取。对独立的频段设置，如果恢复一项必须同时清除用户原有的小区、其他频段或网络制式，烽燧停止自动操作并提示手动检查。

第一次锁小区时，如果另一制式已经锁住了小区，烽燧记录这个原有小区供回退时核对。期间该小区发生变化时停止回退，未变时只解除烽燧本次加上的限制。

同一条请求里，路由器可能只接受一侧。在恢复前继续调整时也核对待确认的解除结果。首次锁定若临时读不到已识别的另一制式，保留原设置，不发新的限制指令。首次锁频前已有的小区只供以后比对，后续锁小区和重启均保留它。两侧原有小区分别记下。双制式写入若仅 4G 频段生效，5G 设置被忽略或被拒后 4G 未能恢复，按实际留下的 4G 限制和原有小区继续观察。两次操作之间手动新增了另一侧的小区，新锁以这次操作前读到的小区为准。若替换了另一侧正在观察的小区，或在新锁之后再次手动调整，仍停止自动回退。只有在另一侧频段、频点和小区标识等信息完整且未改变时，才将它作为新观察中需要保留的设置。写前已发现手动改动，且回读确认两侧均未接受新小区请求时，结束旧观察，保留实际读数。即使以后手动选中了相同小区，烽燧也不会自动解开它。只有主载波条目和全部频段都与上次一致，才沿用之前的观察。已确认的解除结果立即更新，即使接下来的设置失败或未生效，原来的观察期限也不变。如果最后一个观察目标已经解除，立即结束这次观察。用户原有的其他频段限制不属于锁小区的回退目标。下一次锁定重新记录写前设置，手动全部解锁失败也不会恢复已经结束的观察。每种制式只跟踪本次真正增加的限制。只剩另一侧仍在观察时，已放开的频段不再写回。再次限制这一侧时，以刚刚读到的设置为恢复依据。一侧缺项时先记下已确认的另一侧，再决定能否继续。请求解除频段或小区时，分别记下回读中缺失的制式。下次操作或回退前，要看见对应制式已解除，才能移除原目标。另一侧没有改动时，沿用写前确认的限制。缺少原有锁定的必要信息时，在写入前停止，期间另选的小区仍受保护。经由 net-mode 单独释放的 4G 频段另行核对。锁小区后如果一时读不到这份设置，沿用之前已确认的频段，不用小区所在的频段代替。烽燧分别核对 4G 和 5G。只解除了 4G、5G 仍是原设置时，放弃这次没有生效的 5G 目标，原先仍在观察的小区继续观察。只锁住了 5G 时，保留仍在观察的 4G 小区。对于用户原有或已确认可用的 4G 小区，恢复 5G 时原样保留。双制式锁频同样只把确实改动的制式纳入本次恢复范围，避免清除另一侧原有的小区。同一命令中，5G 失败、4G 也无法撤回时，按回读确认的 4G 结果更新观察范围。如果稍后才确认最后一个受限频段已经解除，后续只恢复仍在观察的小区，重启后也一样。

使用 `lock-freq` 只锁 5G 频段时，如果原有的 4G 频点、小区或仅用于辅载波的频段无法写成掩码，烽燧只保存 5G 一侧的恢复目标。回退时按最新读到的值原样保留 4G 一侧，重启后同样处理。若本次修改已覆盖了无法写回的 4G 锁定，回退只解除改过的限制。

使用 `net-mode` 单独锁 4G 频段时，如果识别时已读到 `lock-freq`，首次锁频也会先读取那里的限制。这样在紧接着改 5G 时，能识别未变的原有设置，保留第一次锁 4G 之前的掩码。发现已在路由器上改过，就从这次的 4G 设置开始单独观察，回退只写回 4G 掩码，保留手动修改。无法核对原有一侧的锁定模式，或保留另一项锁定时读不到恢复所需的 4G 掩码，就先不增加限制。解除 4G 频段限制仍然可用。

没有设置可写回时，烽燧按观察期内记下的锁定种类回退。单看当前模式无法判断这次改了什么，因为只改频段时，另一侧保留的小区锁也会让模式显示为锁小区。

- 锁小区的回退只解除频点和小区锁。烽燧保留 `lock-freq` 两侧原有的频段锁。按十六进制写 `all_bands` 的型号按频段重建掩码，其他型号原样写回。只改 4G 小区时只发 `lte_info`，仍在的 5G 锁也记入锁定状态。
- 只有准备读取返回路由器错误、还没有发送写入且仅识别出一侧时，才可尝试单侧解除。再次核对发现人工改动、需要保留的频段锁或无法判断的模式时停止。已经发出 POST 后，即使路由器拒绝，也不扩大解除范围或重发。
- 锁频段的回退解除本次可能施加的锁定。

自动回退会在发送前重新核对目标。第一次读取失败，后一次仍能确认目标时可以继续。到了发请求前仍读不到先前的小区、频点、PCI 或频段，烽燧等待下次核对。发现主人换过目标就停止恢复。解除两种制式后，缺少一侧的应答不能说明它已解除。从「全部解锁」或频段设置解除时，逐侧移除已经确认解除的目标。尚未确认的一侧继续受观察。最后一个受观察目标已确认解除就结束观察，另一侧缺失不影响这项判断。单独的 LTE 掩码仍以 net-mode 的回读为准。之后即使有人重新选中刚刚解除的小区，烽燧也不会顺带把它解掉。

回退前分别核对两种制式和各个锁定字段。已确认机主改了频点、频段或小区时，即使另一个字段暂缺也结束原观察。若仅缺少读数，保留观察并等候下次核对。机主主动要求解除全部时仍可以继续。

解除全部锁定时先写 `net/net-mode` 的 LTE 频段（H165-383 上核对过的请求），再解 `lock-freq`，后者被拒也不影响前者；前者失败时照样解 `lock-freq`（手动解除时读回 LTE 频段记进状态，读不到才报错；断网回退读回已是全部频段时算完成，否则报失败（带路由器自己的错误码），`lock-freq` 读回已解开时锁定状态记下剩下的锁，过一分钟再试），锁频段对这台路由器关着（没有可用的 `net-mode`，或主人关了）时不写 `net-mode`；只把频段放回「全部」的请求不另开观察期（已有的看护照旧，转到它上面）；看护期内又锁一次时，回退写回的仍是第一次锁之前的设置，新锁有自己的观察期，频段锁和锁小区混在一起时回退解除全部锁定；手动解除时 `net-mode` 被拒，记录为不一致（读回已是全部频段时记为一致）；`lock-freq` 先读一次，只有一边的路由器只发那一边（读不到时按识别时找到的边；两边都有时请求和 H168-383 的一样）。H168-383 不走这里，它的请求逐字节不变（请求序列比对证明）。

**能力判断**（[`experimentalEvidence`](../../src/device-profile.ts)；只看标签名，不看取值）：识别时多读的 GET（A.7，H168-383 只读它的实验性写入要看的那些）连同固定清单，决定某项通用写入在这台路由器上可不可用（可用的默认开启，「烽燧设置 → 设备」里有它的开关）。写操作本身无法用 `GET` 探测，所以依据是它回读核对要读的接口，只写接口则看同一模块有没有应答：

| 功能 | 能力为 `supported` 的条件 |
| :--- | :--- |
| `bandLock` | `net/net-mode-list` 通告了至少一个 LTE 频段（「全部频段」不算，A.7），且 `net/net-mode` 应答带 `NetworkMode`、`NetworkBand`、`LTEBand` |
| `reboot` | `device/information` 有应答（`device/control` 属于这个模块；**推断**） |
| `reconnect` | `net/net-mode` 或 `net/net-mode-list` 有应答（`net/reconnect` 属于这个模块；**推断**） |
| `mobileData` | `dialup/mobile-dataswitch` 应答带 `dataswitch` |
| `smsWrite` | `sms/sms-count` 应答带 `LocalUnread` 与 `LocalInbox` |
| `bandLock` 的 5G 部分 | `net/lock-freq` 应答带 `nr_info/lock_mode`（只影响能不能锁 5G 频段，LTE 锁频照上一行） |
| `cellLock` | `net/lock-freq` 应答带 `lte_info/lock_mode`、`nr_info/lock_mode`，或 `Enable`、`Freq`、`Band`、`CellId` 四项（只提供 4G）；只能锁应答里有的那一边 |
| `domainFilter` | `security/feature-switch` 和 `system/HostInfo` 有应答，并且 `security/url-filter` 有应答，或 `security/feature-switch` 带 `url_whitelist_display` 与 `url_devmac_enable`，且安全菜单完整读到并显示 `urlfilter`（H168-383 的 URL 过滤关着时名单接口回 `100002`）。名单接口有应答时，没有安全菜单的老布局也算，认得出菜单的仍要有 `urlfilter` |
| `securitySwitches` | `security/upnp` 带 `UpnpStatus`，`security/dmz` 带 `DmzStatus` 与 `DmzIPAddress`，`security/firewall-switch` 带五个开关（`FirewallMainSwitch`、`FirewallIPFilterSwitch`、`FirewallWanPortPingSwitch`、`firewallmacfilterswitch`、`firewallurlfilterswitch`） |
| `wifi` | `wlan/wlandbho` 有应答（JSON） |
| `antenna` | `device/antenna_set_type` 带 `antennasettype` |
| `accessControl` | `wlan/multi-macfilter-settings-ex` 带 `enable` 与 `wifimacfilterstatus`，且 `system/HostInfo` 有应答 |

**回读核对**（每次实验性写入都做；只看标签与计数，结果不含写入的取值，见契约 2.11）：

| 写操作 | 怎么核对 | 一致 / 不一致 / 无法核对 |
| :--- | :--- | :--- |
| 锁 LTE 频段、解锁 | 同一会话里写完再 `GET /api/net/net-mode`，读 `LTEBand` | 掩码相同为一致（解锁时，全部频段掩码或通告的每个频段都开着也算一致；没有通告频段可比时，只有全部频段掩码算一致，其他掩码为无法核对）；不同为不一致；读不到为无法核对 |
| 移动数据 | 同一会话里再 `GET /api/dialup/mobile-dataswitch`，读 `dataswitch` | 与写入的 0 / 1 相同为一致 |
| 发短信 | 同一会话里轮询明文 `GET /api/sms/send-status`（与加密版相同的超时） | `SucPhone` 列出了每个收件人为一致，进了 `FailPhone`（或有失败码）为不一致；一直没有结果，或结果里列出的成功收件人比收件人少（例如 `send-status` 是别的字段，一个都没列）为无法核对；发送请求只发一次 |
| 标记已读、删除 | 写之前、写之后各 `GET /api/sms/sms-count` | `LocalUnread`（删除看 `LocalInbox + LocalOutbox + LocalDraft`）正好少了条数为一致，没变为不一致，变化对不上为无法核对 |
| 重拨、重启 | 之后的 5 秒轮询（不多发请求）：重拨看流量统计的 `CurrentConnectTime`（WAN 已连接时），重启看 `device/information` 的 `uptime`（没有就看连接时长） | 从写入之后重新计起为一致；2 分钟后仍在继续累加为不一致；15 分钟内没有轮询能判断为无法核对。计数为 0 不算证据（流量统计没有 `CurrentConnectTime` 时也读成 0），等下一次轮询 |

读回失败不会让已被路由器接受的写入算作失败；同一个请求不发第二次（写法不止一种的 `lock-freq` 锁定按上面的顺序换写法）。验证：[`test/generic-writes.test.ts`](../../test/generic-writes.test.ts)（每种请求在严格 Mock 上的确切格式、回读一致与不一致、拒绝时只发一次）、[`test/experimental-gate.test.ts`](../../test/experimental-gate.test.ts)（经过闸门的完整写入、记录与告警）。

#### 其他品牌的回退核对（模拟测试）

后续单独解除频段或网络制式限制时，若一项回读缺失，烽燧保留这次请求中所有解除项。下次操作或回退时再核对。5G 同时有 SA 和 NSA 两份频段设置时，两份都要确认。最后只剩小区锁时，仅解除这次设置的小区。设备支持按频段或子载波间隔锁定时，还要核对这些参数。缺少必要读数时暂缓，发现人工改动时停止。

OpenWrt 接移远模组时，网络制式可能需要依次写 `nr5g_disable_mode` 和 `mode_pref`。两项分别核对。若只确认了第一项，恢复前要重新读取两项，仍与上次观察一致才继续。已经恢复的设置不会在下一次恢复时重发。若后续步骤失败，前面收到确认但没有读到结果的步骤仍需复核。每一项只接受原值或已提交且被接受的目标值，拒绝的步骤不会获得这项许可。再次读到小区已解除，就从待解除名单中移除。全部频段解除后再提交新组合，以新操作前的设置为恢复依据。以上用模拟路由器核对，尚未在这些模组上实测。

有些路由器用完整的频段清单表示「全部」。烽燧在回读记录中保留解释这份选择所需的频段选项，供下一次比对。回退前读到的选项比先前少时，先等下一次核对，避免把少读的频段误当成用户改动或解除成功。后续完整表包含先前所有选项时，继续按实际读数判断。对设备逐项列出的原始选择，即使恰好勾满首次上报的短表，也按当时的实际清单恢复。用户逐项选满某一制式的所有可选频段时，按解除这一侧的限制处理。有既存回退时，等回读确认后才停止保护这一侧。

- 中兴 zWRT 保留实际读到的 NSA 选择，另用默认表核对。定向解除 5G 小区会同时重置频段，缺少相应默认表时先等待。能单独恢复的项目照常处理。恢复一侧需要默认表时，如果另一侧原有独立限制，缺读不改用全局复位。保留 zWRT 已报告过的默认表，后续表缩短时暂停恢复，避免对照残缺表判定已经全开。用户明确要求同时解除两种制式时仍使用路由器的共同复位操作。
- 移远模组的 LTE、5G SA 和 NSA 三张清单分开核对。回读缺项时可以使用本次会话刚读到的完整表。写回全部频段时必须重新取得完整表，任一项缺失都不开始整组解除。
- TP-Link EX/NX 的 LTE、5G SA 和 NSA 三组选择分开保留。手动选择只选了其中一组时，其他组的空列表也是明确设置。恢复时逐组核对，控制台分别显示 SA 和 NSA 的实际选择。回读暂时缺项时，即便只限制了 NSA 也继续观察。写后缺读的频段标为待核对。只有服务频段同时落在原设置和请求范围以外，才据此报告偏差。已确认只支持 4G 的表单收到「5G 全部」时仍保留原来的 LTE 选择供回退使用。

以上只经过模拟验证。

### A.12 蜂窝设置的通用写入（v1.9.0；H168-383 上四项在真机上核对过）

v1.9.0 给烽燧加了一组「蜂窝设置」（[`src/cellular.ts`](../../src/cellular.ts)，契约见 [`api.md`](api.md) 2.13）。它们是在 H168-383 验证之后才有的。H168-383 上，2026-11-13 主人在场核对过四项（数据漫游、网络制式、选网与搜网、清零流量统计；登记在 `VERIFIED_FEATURES`，[#3](https://github.com/cky008/cpe-dash/issues/3)），请求和下表相同（网络制式与选网按 A.12.1 的写法）；USSD 它自己报告关着（`ussd_enabled` 为 0，登记在 `UNSUPPORTED_FEATURES`），烽燧不向它发送。未验证的华为 HiLink 型号上，请求格式有记录的五项走通用实现（[`src/protocols/hilink/generic-writes.ts`](../../src/protocols/hilink/generic-writes.ts)），规则同 A.11：每次只发一次，同一会话回读，不重试。事实取自参考项目 `master@d2eb2af`、接口资料库（见 [`sources.md`](sources.md) 18.6）与 H168-383 自带的管理页脚本（18.9）；H165-383 上的搜网、手动与自动选网、清零流量统计也已由 [#71](https://github.com/cky008/cpe-dash/issues/71) 的真机报告确认。

| 功能 | 请求（字段按顺序） | 烽燧的做法 |
| :--- | :--- | :--- |
| 网络制式（`networkMode`） | `POST /api/net/net-mode`：`<NetworkMode>`、`<NetworkBand>`、`<LTEBand>`。`NetworkMode` 是一到两个两位接入代码，靠前的优先：`00` 自动、`08` 仅 5G、`0803` 5G + 4G、`03` 仅 4G、`0302` 4G + 3G、`02` 仅 3G、`01` 仅 2G | 先 `GET net/net-mode-list` 读 `<AccessList><Access>`：只接受它列出的代码（两段的组合要两段都列出），没有列表就一个都不提供。`NetworkBand` 与 `LTEBand` 按本次会话读到的原样回传，只改制式。回读 `NetworkMode`。`net-mode` 应答带 `networkOption` 的 5G 机型改用 A.12.1 的两字段写法 |
| 搜索运营商（`operatorSelect`） | `GET /api/net/plmn-list`：路由器搜完才应答（一分钟上下，期间可能断网） | 这一个请求等到 240 秒（H168-383 自己的管理页也等 240 秒；实测 56–76 秒），会话最多占 250 秒（调度器的 `CONTROL_HOLD_MS`）。应答里每个 `<Network>` 读 `State`（0 未知、1 可用、2 当前、3 禁止）、`FullName`（没有则 `ShortName`）、`Numeric`、`Rat`，与 `net/current-plmn` 的字段同名；外层容器叫什么没有记录，所以不管它在哪一层都读。最多留 64 个。没有可回读的状态 |
| 选运营商（`operatorSelect`） | `POST /api/net/register`：`<Mode>`、`<Plmn>`、`<Rat>`。`Mode` 为 `1` 手动、`0` 自动（自动时 `Plmn`、`Rat` 为空）；`Rat` 为 `0` 2G、`2` 3G、`7` 4G | 先 `GET net/register` 读原来的选择（断网回退时改回它）。参考项目没有给 5G 的 `Rat`，选 5G 或不指定时 `Rat` 留空，由路由器决定。`net/net-feature-switch` 的 `plmn_list_combine_enable` 为 1（同一个运营商只列一次）时 `Rat` 发 `255`，和 H168-383 的管理页一样。路由器注册完才应答（H168-383 实测 3–27 秒），等到 240 秒，会话最多占 250 秒。回读 `Mode`（手动时还有 `Plmn`；H168-383 手动时 `Plmn` 读回来是空的，不算不一致） |
| 数据漫游（`roaming`） | `POST /api/dialup/connection`：`<RoamAutoConnectEnable>`、`<MaxIdelTime>`、`<ConnectMode>`、`<MTU>`、`<auto_dial_switch>`、`<pdp_always_on>` | 这个接口一次写全部连接设置，所以先 `GET dialup/connection`，把路由器报告的那几个标签原样回传（老固件只有五个，就回传五个），只改 `RoamAutoConnectEnable`。前四个缺任何一个就不写。回读 `RoamAutoConnectEnable` |
| 清零流量统计（`trafficReset`） | `POST /api/monitoring/clear-traffic`：`<ClearTraffic>1</ClearTraffic>` | 前后各读一次 `monitoring/traffic-statistics` 的 `TotalConnectTime`：变小算一致；没变小只说「看不出」（流量一直在走），不算不一致。H168-383 实测清零后所有流量和时长计数都变小，`month_statistics` 的 `MonthLastClearTime` 不变（2026-11-13 实测，清零前后读到的日期相同。清零前它报的是哪天没有记录，所以不能从这次断定手动清零会不会更新它）。2026-12-24 它报 2026-11-13，用总联网时长倒推，总计数也是那天开始的；12 月 1 日自动换月清了月计数，没有更新这个日期 |
| USSD（`ussd`） | `POST /api/ussd/send`：`<content>`（指令）、`<codeType>codeType</codeType>`、`<timeout>`（空）；之后 `GET /api/ussd/status`（`result` ≥ 1 表示还在等）与 `GET /api/ussd/get`（`content` 是应答） | 发送前先 `GET global/module-switch`，`ussd_enabled` 不是 `1` 就不发。`ussd/status` 每秒问一次，最多 30 次，等不到就返回「没有应答」。会话里回复运营商的提问就是再发一次；参考项目没有结束会话的调用，所以「取消」在这里拒绝。指令和应答都不进任何记录 |

H165-383 的首选网络使用普通移动网络页面的写法，与下文 H168-383 的开发者页面分别处理。型号确认后使用 `AccessList` 的 00/03/08，携带当前的两个频段掩码与独立的 5G 偏好；收到 `-1` 后等射频重新注册，在同一会话核对结果。重拨使用 `dialup/dial` 的两个动作，并在会话中断时于注销前补发欠下的连接动作。[#71](https://github.com/cky008/cpe-dash/issues/71) 在 SP1 固件 `4.4.0.1(H1600SP1C983)` 上复测了这两项（烽燧 1.11.5）：自动 → 仅 4G → 自动，回读一致，独立的 5G 偏好保持不变；重拨后网络自动恢复。

H165-383 的「5G 模式」（`networkOption`：`0` 仅 NSA、`1` 仅 SA、`2` SA + NSA）和首选网络分开设置（[#71](https://github.com/cky008/cpe-dash/issues/71) 的报告人那里只有 SA 能收发短信；华为说它较早的几款 5G CPE 在 SA 下收发不了短信，所以这不是通用的办法）。网络制式的写入可以带 `fiveGMode`（`nsa`、`sa`、`sa_nsa`；REST、MCP 和网页都有），和制式在同一个请求里发出、同一会话回读两项；不带就保持原值。和路由器自己的页面一样只在「自动」（`00`）下提供：仅 4G（`03`）下页面隐藏这一项、留着的值不再有效，带了就在发送前拒绝；仅 5G（`08`）永远写成 SA（页面也这样），只接受 `sa`。断网 3 分钟回退时把原来的 5G 模式一起写回（回退到仅 5G 时照样写成 SA）。其他路由器带 `fiveGMode` 一律在发送前拒绝（和制式不配的组合也一样，在登录之前；还没识别过型号时在会话里查）。蜂窝设置的读取在 `networkMode.fiveGMode` 报告当前值，只在「自动」下有，其他制式下为 `null`，另给 `kept`：路由器为切回「自动」留着的那个；网页切回「自动」时不改它，除非你改了选择（PlayFaster 只记录了仅 4G 时它保留上次的值；切回「自动」后路由器是否沿用它没有测过，是推断）。**切换 5G 模式在真机上核对过一部分**：#71 的 H165-383 上从仅 NSA 切到 SA + NSA 再切回来，两次都回读一致；切到仅 SA 没有试过，网页的确认框单独说明。

#### A.12.1 5G 机型的两字段写法（H168-383 真机核对，2026-11-13）

出处是 H168-383（固件 4.4.0.1）自带的管理页脚本（登录后才给；只读取事实，见 [`sources.md`](sources.md) 18.9），每一条都在真机上核对过：

- **怎么认**：`GET /api/net/net-mode` 的应答带 `<networkOption>`（H168-383 还带 `<LTEBandOption>`）。烽燧对这类路由器改用下面的写法（`usesModeOption`），其他路由器照旧。
- **制式的写法**：`POST /api/net/net-mode` 只发两个字段（`js/networkmode.js` 的 `postConversionValue`），超时 90 秒：

  | 管理页选项（`net_mode_list` 里的编号） | 烽燧的制式 | 请求 |
  | :---: | :--- | :--- |
  | 0 仅 SA | `nr_sa` | `<NetworkMode>00</NetworkMode><networkOption>1</networkOption>` |
  | 1 仅 NSA | `nr_nsa` | `00` + `networkOption 0` |
  | 2 SA + NSA | `auto` | `00` + `networkOption 2` |
  | 3 仅 4G | `lte` | `<NetworkMode>03</NetworkMode><LTEBandOption>0</LTEBandOption>` |
  | 4 仅 4G TDD | `lte_tdd` | `03` + `LTEBandOption 2` |
  | 5 仅 4G FDD | `lte_fdd` | `03` + `LTEBandOption 1` |

  读的时候 `00` 看 `networkOption`，`03` 看 `LTEBandOption`（另一个字段的值不管）。有哪几种看 `GET /config/network/net-mode.xml` 的 `<net_mode_list>`（H168-383 是 `0;1;2;3;4;5`）；H168-383 上读不到这个清单就一种都不提供，它的 `net-mode-list` 的 `AccessList`（`00`、`08`、`03`）不用来定选项。未验证的型号读不到时，用 `net-mode-list` 的 `AccessList`：`00` 自动、`08` 仅 5G、`03` 仅 4G；写入按 `option`、`bands`、`bands-option` 的顺序试（H122 开头的先发 `bands`），由回读决定（依据见实现依据第 45 节，未在真机上验证）。H165-383 仍用自己的写法。回读两个字段都对才算一致。
- **被拒的写法**：三个字段（`NetworkMode`、`NetworkBand`、`LTEBand`）不带 `networkOption` 的，任何制式都拒（连写回当前值也拒）；`03` 或 `0803` 配 `networkOption` 的，不论取值都拒。错误码都是 `-1`。大小写、`NetworkBand` 取值都不影响结果（7 种格式逐一试过）。
- **锁频**：三个字段之后带上当前制式的那一个字段（`modeOptionOf`；`00` 带 `networkOption`，`03` 带 `LTEBandOption`），锁频之后制式不变。H168-383 自己的锁频走 3.4 节（`NetModeKeep`）。
- **实际制式**：仅 4G 生效后 10 秒内 `device/signal` 的 5G 读数（`nrrsrp` 等）消失，改回 SA + NSA 后 10–30 秒回来；`monitoring/status` 的 `CurrentNetworkTypeEx` 一直是 `1011`，不能用来判断。
- **选网**（`js/mobilesearch-mobilesearch-vue.js`）：搜网 `GET net/plmn-list` 与选网 `POST net/register` 都等 240 秒（另有 243 秒的计时器，到点提示改回自动）；手动时 `Mode "1"`、`Plmn` = 选中那一项的 `Numeric`、`Rat` = `plmn_list_combine_enable` 为 1 时 `"255"`，否则那一项的 `Rat`；自动时 `Mode "0"`、`Plmn ""`、`Rat ""`。`plmn_list_combine_enable` 为 1 时页面把同一 `Numeric` 的几条合并；系统忙的错误码是 `100004`。
- **清零**（`js/statistic-statistic-vue.js`）：`POST monitoring/clear-traffic`，`ClearTraffic 1`，和 A.12 表里一样。

**能力判断**（`experimentalEvidence`，同 A.11 只看标签名）：

| 功能 | 能力为 `supported` 的条件 |
| :--- | :--- |
| `networkMode` | `net/net-mode` 应答带 `NetworkMode`、`NetworkBand`、`LTEBand`，且 `net/net-mode-list` 有应答 |
| `operatorSelect` | `net/net-mode` 或 `net/net-mode-list` 有应答（`net/register`、`net/plmn-list` 属于这个模块；**推断**） |
| `roaming` | `dialup/mobile-dataswitch` 有应答（`dialup/connection` 属于这个模块；**推断**；写入时缺字段照样不写） |
| `trafficReset` | `global/module-switch` 里有 `statistic_enabled` |
| `ussd` | `global/module-switch` 的 `ussd_enabled` 为 `1`（为 `0` 表示关闭；写入的会话里再核对一次） |

识别时不为这些功能多发请求：依据全部来自 A.7 已有的探测。

**没有通用实现的**（闸门拒绝，表里留空）：

| 功能 | 原因 |
| :--- | :--- |
| SIM PIN（`simPin`） | 参考项目的 `pin/operate` 走加密提交（RSA），烽燧的通用写入只有明文；H165-383 的 `pin/status` 现已按报告 #71 实现只读，详见实现依据 |
| 接入点（`apn`） | `dialup/profiles` 的写入同样走加密提交，读取的应答格式没有记录 |
| SIM 卡槽、飞行模式开关、流量上限 | 两份资料库和参考项目都没有对应的接口 |
| 5G 独立外置天线开关（`antenna_ext_td_switch`） | 两份资料库给的请求体互相矛盾（`antennasettype` 与 `extantennaswitch`） |

验证：[`test/generic-cellular.test.ts`](../../test/generic-cellular.test.ts)（严格 Mock：请求体不是上表的形式就回 `100005`）。
