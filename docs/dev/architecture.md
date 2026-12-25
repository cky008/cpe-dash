# 烽燧架构与设计记录

> **宿主机目标画像**：群晖 Synology DS923+（AMD Ryzen Embedded R1600 双核四线程 `2.6–3.1 GHz`，配备 **32 GB ECC DDR4 内存**，7×24×365 家庭内网/Tailscale 无人值守运行）  
> **受控网元设备**：华为 5G CPE Ultra 6（`H168-383` / `WL1H168M`，零售固件 `4.4.0.1(H1006SP19C00)`，网关 `192.168.8.1`，单管理员排他会话）  
> **前置权威契约**：[`AGENTS.md`](../../AGENTS.md) 与 [`docs/dev/protocol.md`](protocol.md)  
> **怎么读**：本文是架构与设计：第 1–5 节是选型、调度器、时序引擎与短信融合，第 7–10 节是控制台、访问控制、在线演示与主题，第 17 节是多品牌与统一后端。各轮审计在 [`audits.md`](audits.md)（第 6、11–16 节），每项能力的实现依据在 [`sources.md`](sources.md)（第 18 节起）。三份共用一套节号，沿用拆分前的编号，所以别处引用的「§12」「§18.4」仍然有效，只是在另一份文件里。  
> **文档性质**：第 1–4 节为实现前的架构评估，部分内部命名为设计期草案；REST / SSE / MCP 字段与行为以 [`docs/dev/api.md`](api.md) 和 `src/` 为准。第 5 节（Phase 2.2 短信融合）按已实现的代码撰写；1.3 节分层图已按审计后的模块更新。

---

## 1. 后端语言与运行时架构选型论证

### 1.1 四套候选技术栈多维客观评估

在拥有 **32 GB 充裕物理内存** 与双核 Zen+ 算力的群晖 DS923+ 宿主机上，单节点 5G CPE 监控与控制守护进程的并发吞吐量（每秒 `0.2–2` 次路由器短连采样、`< 20` 个局域网浏览器 SSE 订阅流与内网 AI Agent MCP 调用）远未触及任何现代语言运行时的 CPU 或内存瓶颈。真正的架构胜负手在于 **全生命周期（5–10 年）无人值守免维护性、零供应链投毒攻击面、华为私有密码学协议保真度** 以及 **前后端与 MCP 契约的端到端强类型同构能力**。

| 评估维度 | 方案 A：Node.js 22+ 原生零依赖 + 100% 严格 TypeScript（选定方案） | 方案 B：Go (`net/http` 编译单二进制) | 方案 C：Rust (`axum` / `tokio`) | 方案 D：Node.js + Fastify / NestJS 框架体系 |
| :--- | :--- | :--- | :--- | :--- |
| **生产运行时第三方依赖数** | **`0` 个外部 npm 包**（100% `node:http` / `node:crypto` / `node:fs` / `node:net` / `fetch`） | 标准库为主，但 Curve25519 非钳位大端数学与 MCP Schema 常引入若干模块 | 典型引入 `tokio`、`axum`、`hyper`、`serde`、`ring` 等 `120–250` 个传递 crate | Fastify 约 `40+` 传递包；NestJS 达 `150–300+` 传递包（含反射装饰器链） |
| **供应链投毒风险面** | **趋近于 0**（无运行时 `node_modules` 分发，彻底免疫 `postinstall` 与传递包投毒） | 低（Go Checksum DB 保护，但仍需跟进第三方模块 CVE） | 中低（`build.rs` 宏执行面与庞大 crate 树审计成本高） | **高**（深层传递依赖频繁爆出原型链污染、路径穿越与上游弃坑维护警报） |
| **华为私有密码学协议保真度** | **100% 已真机验证复用**（非钳位大端 `BigInt` Curve25519、反向 HMAC Key SCRAM-SHA256、`enc-type=1\|2\|3` AES-256-GCM 均已在 [`src/crypto.ts`](../../src/protocols/hilink/crypto.ts) 跑通） | **需完全重写并重验边界**（标准 `crypto/ecdh` 强制执行 RFC 7748 小端钳位，直接调用会导致握手失败，须用 `math/big` 手写蒙哥马利梯） | **需完全重写**（`x25519-dalek` 同样强制 RFC 7748 钳位，无法直接对接华为非标实现） | 复用 Node `crypto`，但装饰器/插件生命周期徒增复杂度，且违反 `erasableSyntaxOnly` |
| **5–10 年 NAS 无人值守免维护性** | **极高**（容器镜像仅含 Node LTS 官方二进制 + 纯标准 API，无框架大版本迁移债务） | 极高（静态单文件部署简便，但前后端与 i18n/MCP 类型需双语言重复维护） | 高（运行稳健，但交叉编译群晖 `x86_64` musl/glibc 与重构心智负担过重） | **差**（框架每 12–18 个月发生 Breaking Change，`npm audit` 告警迫使人工频繁介入） |
| **端到端类型同构（后端 + 前端 + MCP）** | **原生 100% 共享** [`src/types.ts`](../../src/types.ts) 接口定义，零代码生成漂移 | 需维护 OpenAPI/JSON Schema 代码生成器同步 TS 前端类型 | 需借助 `ts-rs` 等外部工具导出前端类型 | 虽同属 TS，但 NestJS 依赖实验性装饰器元数据，与现代 TypeScript 7 类型擦除相悖 |
| **DS923+ (32GB RAM) 资源占用** | 常驻 RSS 约 **`55–75 MiB`**（仅占 32GB 内存的 **`0.22%`**），事件循环空闲 CPU `< 0.3%` | 常驻 RSS 约 `18–30 MiB` | 常驻 RSS 约 `10–20 MiB` | 常驻 RSS 约 `110–190 MiB` |

### 1.2 核心因果推演与最终选型结论

1. **算力充裕场景下的“依赖树熵增定律”**：在 32GB 内存的 DS923+ 上，用 Rust/Go 节省出的 `40 MiB` 内存对系统稳定性没有任何实质增益；相反，任何引入数百个第三方依赖包的框架（如 NestJS / Fastify 生态插件）都会在长达数年的家庭 NAS 静默运行期中持续积累 CVE 漏洞与传递依赖腐化风险。
2. **非标硬件密码学的“零回归铁律”**：Phase 1 的协议分析与真机探针已证实，H168-383 的 ECDH 协商采用**非钳位大端序 Curve25519**，且 SCRAM-SHA256 将 `authMsg` 作为 HMAC Key（与 RFC 5802 相反）。Node.js 22+ 原生 `BigInt` 与 `node:crypto` 已在真机实现 `~26 ms` 零误差握手，继续采用 **Node.js `>= 22.6.0` 原生零运行时依赖 + 100% 严格 TypeScript (`strict: true`)** 能够实现 **零协议重写风险、零外部运行时依赖、100% 前后端类型同构** 的帕累托最优解。

### 1.3 后端六层自包含分层架构

```mermaid
flowchart TD
    subgraph Clients["内网消费端 (LAN / Tailscale)"]
        WEB["浏览器大屏控制台<br/>(HTTP REST + /api/events SSE)"]
        MCP_STDIO["本地 AI 智能体<br/>(Claude Desktop / Antigravity / Cursor via stdio)"]
        BRIDGE["cpe-dash mcp<br/>零状态 stdio→HTTP 桥接（不连接 CPE）"]
        MCP_HTTP["内网远程 AI 智能体<br/>(Streamable HTTP POST /mcp)"]
    end

    subgraph FengSui["「烽燧」cpe-dash 零依赖后端引擎 (Default :18384)"]
        L6["Layer 6 · 接入与安全网关层<br/>src/http-server.ts · src/http-auth.ts · src/http-static.ts · src/sse-bus.ts · src/mcp-server.ts · src/mcp-core-tools.ts · src/mcp-tool-provider.ts · src/mcp-schema.ts · src/control-input.ts<br/>(SameSite=Strict Cookie / Bearer 常量时间鉴权 / CSRF / XFF 限流 / CSP / 工具 Schema 强制校验)"]
        L5["Layer 5 · 读写服务与唯一会话出口<br/>src/cpe-monitor.ts (采集/缓存/时序) · src/cpe-controls.ts (控制写) · src/sms/service.ts<br/>src/scheduler.ts (MutexSessionScheduler：优先级队列 + 双层避让 + 熔断告警) · src/core.ts"]
        L4["Layer 4 · 多尺度环形时序与加密持久化层<br/>src/timeseries.ts · src/timeseries-store.ts · src/state-store.ts · src/encrypted-file.ts<br/>(5 秒 / 分钟 / 小时 / 天分片 + scrypt/HKDF/AES-256-GCM 0600 落盘 + 数据目录进程锁)"]
        L3["Layer 3 · H168-383 业务领域函数与纯函数解析层<br/>src/cpe-domain.ts · src/parsers.ts · src/band-lock.ts · src/sanitize.ts"]
        L2["Layer 2 · 瞬时会话与防锁死断路器通信层<br/>src/cpe-client.ts (HuaweiCpeClient / EphemeralCpeSession / CircuitBreaker)"]
        L1["Layer 1 · 原生密码学、安全 XML 与配置基石<br/>src/crypto.ts · src/xml.ts · src/config.ts · src/i18n.ts"]
    end

    CPE["华为 5G CPE Ultra 6 (H168-383)<br/>http://192.168.8.1 (单管理员排他槽位)"]
    HUMAN["真人管理员浏览器<br/>直接访问 http://192.168.8.1"]

    WEB --> L6
    MCP_STDIO --> BRIDGE
    BRIDGE -- "POST /mcp + Bearer" --> L6
    MCP_HTTP --> L6
    L6 --> L5
    L6 --> L4
    L5 --> L3
    L5 --> L4
    L3 --> L2
    L2 --> L1
    L2 -- "~26ms-260ms 瞬时会话 + finally logout" --> CPE
    HUMAN -. "State != -1 或 108003 触发礼貌让位" .-> CPE
```

### 1.4 现代高危 Web 漏洞纵深防御落地矩阵

| 威胁类别 | 攻击向量剖析 | 「烽燧」代码级强制防御落地细节 |
| :--- | :--- | :--- |
| **1. 原型链污染 (Prototype Pollution)** | 攻击者构造含 `{"__proto__":{"isAdmin":true}}` 或 `?constructor.prototype.x=1` 的 JSON / Query / XML 载荷篡改全局 `Object.prototype` | ① JSON 请求体解析统一传入自定义 `reviver`，显式丢弃 `__proto__`、`constructor`、`prototype` 键；<br/>② URL Query、`.env`、XML 键值表及 i18n 词典全部基于 `Object.create(null)` 或 `Map` 存储，严禁向普通对象动态挂接未白名单化的外部键名。 |
| **2. 正则回溯拒绝服务 (ReDoS)** | 超长畸形 XML/JSON/Header 触发指数级 NFA 回溯卡死 Node 单线程事件循环 | ① HTTP 请求体实施硬性字节上限截断（控制/MCP JSON 上限 `64 KiB`，超限立即返回 `413 Payload Too Large` 并销毁流）；<br/>② [`src/xml.ts`](../../src/protocols/hilink/xml.ts) 采用 `indexOf` 确定性线性 `O(N)` 扫描提取标签，全仓严禁对外部输入使用嵌套量词正则。 |
| **3. 服务端请求伪造 (SSRF)** | 通过篡改目标地址或诱导 CPE 返回 `302 Location: http://169.254.169.254/...` 探测宿主机内网其他服务 | ① [`normalizeCpeUrl()`](../../src/config.ts) 仅允许 `http:` / `https:`，阻断内嵌凭据、查询串与 `#fragment`，并强制校验目标属于合法私网/局域网地址空间；<br/>② 所有 `fetch()` 强制设置 `redirect: "error"`，且后端无任何接收用户传入任意 URL 发起请求的图片/Webhook 代理接口。 |
| **4. 跨站请求伪造 (CSRF) 与同站跨端口隔离** | 外网恶意页面或群晖同 IP 其他容器端口（RFC 6265 Cookie 不隔离端口）伪造状态变更请求 | ① 会话 Cookie (`fengsui_sid`) 强制设置 `HttpOnly; SameSite=Strict; Path=/`（TLS 或可信 HTTPS 反代下追加 `Secure`），登录成功强制轮换全新随机 Session ID；<br/>② 不下发任何宽松 CORS 响应头并拒绝跨源 `OPTIONS` 预检，使同 IP 异端口无法附加自定义头；<br/>③ Cookie 鉴权下的状态变更（`POST`/`PUT`/`DELETE`）强制校验 `X-Requested-With: XMLHttpRequest`、`Content-Type: application/json` 及精确 `URL.origin` 同源匹配（显式拦截 `Origin: null`），且所有 `GET` 路由严格保持只读无副作用（刷新/扫描操作均走 `POST`）；<br/>④ 当请求携带 `Authorization: Bearer` 时严格走独立令牌通道（忽略 Cookie）；口令与令牌统一经 SHA-256 定长摘要后执行 `crypto.timingSafeEqual`。 |
| **5. DNS 重绑定攻击 (DNS Rebinding)** | 攻击者域名 TTL 过期重绑定至 `127.0.0.1` 或 NAS 局域网 IP，绕过单纯 `Origin === Host` 比对攻击本地 `/api/*` 或 `/mcp` | 接入层在路由分发前优先校验 `Host` 头：仅放行合法局域网/私网 IP、本机 `localhost`/单标签主机名、`.local`/`.lan`/`.ts.net` 或 `.env` 显式配置的 `ALLOWED_HOSTS`，其余一律立即返回 `421 Misdirected Request`；即使是 `127.0.0.1` 回环请求也绝不豁免鉴权。 |
| **6. 伪造反向代理头绕过限流 (XFF Spoofing)** | 攻击者伪造随机 `X-Forwarded-For` 或 IPv6 SLAAC 临时地址绕过 `/api/auth/login` 防爆破限流 | 基于 Node 原生 `net.BlockList` 升级 [`resolveClientIp()`](../../src/config.ts)，原生支持单 IP 与 CIDR 网段（如 `172.16.0.0/12`），逐跳执行 `net.isIP` 合法性校验；未命中 `TRUSTED_PROXIES` 时彻底忽略转发头，并结合单 IP 桶（IPv6 归并至 `/64` 前缀）+ 全局失败预算双重限流。 |
| **7. AI 智能体误触与提示词注入防护** | MCP 客户端误调用高危动作，或局域网终端恶意 `HostName` 夹带换行/提示词注入污染上下文 | ① `reboot_cpe` 等高危工具强制校验 `confirm === true` 且在真人避让期间返回礼貌拒绝（`409/423`），绝不排队延迟突袭重启；<br/>② MCP 与 Bearer API 输出默认对 IMEI/IMSI/TAC/CellID 等敏感标识执行 [`redact.ts`](../../src/redact.ts) 脱敏（v1.0.1 起按调用方生效，见 7.5 节），并对外部不可信文本进行结构化 JSON 封装隔离；SSE 数据帧强制单行 `JSON.stringify` 阻断 `\n\nevent:` 帧注入。 |

---

## 2. 前端架构与多语言 (`i18n`) 选型权衡

### 2.1 内网零 SEO 定位与纯静态离线自包含前端架构

- **严禁引入 SSR 的安全与复杂度依据**：「烽燧」部署于家庭私有群晖 NAS（`192.168.8.1` 局域网或 Tailscale 私网），**搜索引擎收录（SEO）需求严格为 `0`**。若盲目引入 Next.js / Nuxt / SvelteKit 等同构 SSR 框架，不仅会引入数千个 npm 依赖与 RSC 序列化攻击面，还会带来服务端环境变量（`CPE_PASSWORD` / `API_TOKEN`）意外打包穿透至客户端 Bundle 的致命隐患。
- **确定性单端口离线托管方案**：
  - 前端全部源码在 Phase 3 采用 **100% 严格 TypeScript (`tsconfig.web.json`)** 编写，预编译输出纯静态资产至构建产物目录（并严守 [`scripts/audit-secrets.ts`](../../scripts/audit-secrets.ts) 禁止在 `src/` 下存放任何 `.js` 文件的红线，编译产物输出至 `dist/web/public/`，静态模板与样式置于 `public/`）。
  - 静态页面、CSS、字体与 SVG 图标 **100% 本地自包含**，严禁引用 Google Fonts、jsdelivr、unpkg 等任何外部 CDN，确保家庭宽带断网排障（恰恰是用户最需要进入 CPE 控制台查看基站失联原因的时刻！）时依然 **毫秒级秒开渲染**。
  - HTTP 响应强制下发严格 CSP 头：`default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'; base-uri 'self'`。

### 2.2 多语言 (`i18n`) 方案深度对比：自研零依赖强类型引擎 vs `i18next`

| 对比维度 | 方案 A：自研零依赖强类型 `src/i18n.ts` + `locales/*.json`（选定方案） | 方案 B：引入开源库 `i18next` (+ 插件生态) |
| :--- | :--- | :--- |
| **运行时依赖与产物体积** | **`0` 依赖，核心引擎 `< 1.8 KiB`**（完美契合零外部依赖铁律） | 核心 + 语言检测与格式化包未压缩 `> 45 KiB`（gzip 后仍 `~15 KiB`），破坏零运行时依赖契约 |
| **编译期类型安全性** | 基于 `keyof typeof zhCN` 推导联合字面量类型 `I18nKey`，**任何拼写错误的翻译键在 `npm run typecheck` 编译期即报错拦截**，且单元测试自动校验 `zh-CN.json` 与 `en.json` 键集合 100% 对称 | 默认接受宽泛 `string` 或依赖复杂的递归模板字面量类型体操，大型字典易触发 TS 类型实例化深度上限 |
| **占位插值与复数表达** | 原生支持 `{variable}` 确定性安全替换（无正则回溯、默认返回纯文本由安全 DOM `textContent` 渲染防 XSS）及基于 `Intl.PluralRules` 的复数分支选择 | 功能庞杂（嵌套命名空间、上下文后缀、HTML 插值），其中富文本插值若配置不当易引入 DOM XSS |
| **前后端与 MCP 双语复用** | 后端 REST 错误提示、SSE 真人避让广播（中英双字段同步推送）、MCP 工具说明与前端 UI 共享同一套 `locales/zh-CN.json` 与 `locales/en.json`（通过 `GET /api/i18n/:locale` 零开销下发） | 需在前后端分别初始化运行时实例 |

**确立结论**：采用 **自研零依赖强类型 `src/i18n.ts` + 扁平化点分命名空间词典（`locales/zh-CN.json` / `locales/en.json`）**，由单元测试强制守卫中英文键集合 100% 对齐。

---

## 3. 多用户并发与真人登录避让引擎设计 (`MutexSessionScheduler`)

### 3.1 问题本质：多源并发请求与单管理员硬件槽位的冲突

在生产运行态下，后端同时面对四类并发触发源：
1. **高频遥测轮询器**（默认每 `5s` 采集一次 3CA 射频、MCS、双栈 IP 与实时速率/双周期流量）；
2. **低频重负载扫描器**（默认每 `60s` 扫描一次 4G/5G 邻区基站表与接入终端拓扑）；
3. **Web 控制台多标签页用户操作**（手动强制刷新、下发锁频段/锁小区、切换天线或重启）；
4. **内网 AI Agent MCP 并发工具调用**（智能体连续调用 `get_cpe_telemetry` -> `list_neighbor_cells` -> `lock_cell`）。

若不加以统一调度而直接并发触发登录，不仅会在路由器侧引发 `108003` / `108005` 会话互踢与 `__RequestVerificationToken` 乱序失效，更会在真人用户打开 `http://192.168.8.1` 时造成争抢。

### 3.2 `MutexSessionScheduler` 核心并发控制机制

```mermaid
stateDiagram-v2
    [*] --> IDLE: 启动初始化
    IDLE --> PROBING_STATE: 定时 Tick / REST / MCP 任务入队出列
    PROBING_STATE --> CIRCUIT_TRIPPED: lockstatus == 1 (108007)
    PROBING_STATE --> YIELDING_BROWSER: State != "-1" 且 respectBrowserSession == true
    PROBING_STATE --> AUTH_EPHEMERAL: State == "-1" (槽位空闲)

    AUTH_EPHEMERAL --> YIELDING_BROWSER: 跨 IP 浏览器抢占返回 108003 / 108009
    AUTH_EPHEMERAL --> CIRCUIT_TRIPPED: 密码错误返回 108001 / 108002 / 108006 / 108007
    AUTH_EPHEMERAL --> IDLE: 业务采集/控制完成 -> finally POST /api/user/logout (~26-260ms)

    YIELDING_BROWSER --> PROBING_STATE: 下一轮免登录轻量探测 GET /api/user/state-login
    YIELDING_BROWSER --> IDLE: 检测到真人已登出 (State == "-1")，广播恢复正常监控

    CIRCUIT_TRIPPED --> IDLE: 人工修正 .env 后调用 resetCircuitBreaker()
```

1. **全局单实例 FIFO 优先级互斥队列 (`#queue`)**：
   - 所有需访问 CPE 的任务统一进入单实例串行调度器：控制类写操作（`priority: "high"`，如锁频、锁站、重启）排在后台常规轮询（`priority: "normal"`）与低频扫描（`priority: "low"`）之前，但严格等待当前正在执行的 `~200ms` 瞬时会话自然 `logout` 完毕后再出列执行，**绝不允许两个 `EphemeralCpeSession` 重叠存活**。
   - 队列设有硬性积压上限（`maxQueueDepth = 32`），防止网络超时期间无限堆积内存请求。读取（普通、低优先级）与高优先级的任务（写入及其回退、连接测试、换连接）各占 32 个位置，读取再多也挤不掉一次写入或锁定之后的回退（2026-11-19，final-7 的 F7-005）。
2. **只读请求单飞合并 (Single-Flight Request Coalescing)**：
   - 当 5 个浏览器标签页与 2 个 MCP 智能体在同一窗口内同时请求 `getTelemetry(forceRefresh)`、`scanNeighbors` 或 `getTopology` 时，调度器通过 `#inflightReads` Map 将同类型只读请求合并复用同一个 Promise，仅向路由器发起 **1 次** `~26–200ms` 瞬时会话即可同时满足所有调用方。
3. **双层真人在线礼貌避让与实时广播**：
   - **第 1 层（零认证开销预检）**：每次开启会话前先调用免登录接口 `GET /api/user/state-login`；若 `<State>` 不为 `"-1"`，立即进入 `YIELDING_BROWSER` 状态，不发送任何 SCRAM 握手包。
   - **第 2 层（跨终端并发兜底）**：若预检至握手的数毫秒间隙内局域网另一台电脑刚登录了 `192.168.8.1`，路由器在 `challenge_login` 返回 `108003` / `108009`，客户端立即静默放弃并返回让位结果。
   - **状态广播与平滑恢复**：进入避让态时，调度器立即通过 `SseEventBus`（事件名 `session:avoidance`）与 MCP 会话状态暴露双语通知：
     - `messageZh`: `"用户正在使用 CPE 后台，监控自动避让中"`
     - `messageEn`: `"Human administrator is using the CPE WebUI; monitoring is politely yielding"`
   - 避让期间，REST / MCP 只读查询直接返回最近一次缓存快照 + `avoidance.active = true` 标记（零阻塞、零报错）；待后续免登录探测发现 `<State>-1</State>` 后，自动解除避让并推送恢复事件。
4. **`__RequestVerificationToken` 会话级完全隔离与写操作安全边界**：
   - Token 池 (`session.tokens`) 严格封装在单次 `EphemeralCpeSession` 实例内部，单次会话内的多个 `POST` 控制指令按顺序消费 `consumeToken()`，杜绝跨会话 Token 串扰。
   - **写操作零自动重放**：占用重试仅允许发生在 `session.login()` 阶段（`fn(session)` 执行前）；一旦进入业务回调绝不自动重放写请求，且在真人避让期间对写控制指令立即返回礼貌拒绝（`409 Conflict`），防止陈旧的重启/锁频指令在数十分钟后突袭生效。
5. **并发安全与持久化故障边界不变量（经 Opus 5.5 深度交叉审计加固）**：
   - **防抖动冷却退避（Anti-Flapping Backoff）**：由于固件 `4.4.0.1` 的 `GET /api/user/state-login` 在无 Cookie 时对跨 IP 会话仍可能返回 `State=-1`（由第 2 层 `108003`/`108009` 捕获），第 2 层触发避让后强制进入指数退避静默期（`45s -> 90s -> 180s -> 300s` 封顶，每级附加固定 `+5%` 余量；由 `layer2InitialBackoffMs` / `layer2MaxBackoffMs` 配置），避免每 `5s` 反复触发 `challenge_login` 干扰真人会话；SSE `session:avoidance` 仅在状态跃迁时推送，杜绝事件风暴。
   - **跨重启熔断器记忆与热重载（Persistent Circuit Breaker）**：将熔断状态与当前 `CPE_PASSWORD` 的 SHA-256 指纹持久化至 `EncryptedStateStore`；若容器因 `restart: always` 重启但错误密码未改，启动即保持熔断锁死，严防 3 次重启累计触发 `108007` 硬件锁机；当检测到 `.env` 密码指纹已更新或人工执行 `reloadAndResetBreaker()` 时安全解锁。
   - **防重入死锁与有界 `logout` 超时**：使用 `AsyncLocalStorage` 检测并阻断 `withSession` 嵌套重入死锁；为 `logout()` 设置独立短超时上限（`3s`）。进程收到 `SIGINT`/`SIGTERM` 时，在途瞬时会话有 `2s` 宽限自然完成，之后被 `abortActiveSession()` 取消，`finally` 登出照常执行，确保路由器管理员槽位在退出前释放（第二轮审计 G3/G4）。

---

## 4. 时序数据流与多尺度环形缓冲区设计 (`TimeSeriesRingBuffer`)

### 4.1 硬件实情对齐：关于设备温度指标的诚实建模

根据 [`docs/dev/protocol.md`](protocol.md) 对全部 `122` 个真实 HAR 接口与 `8` 组真机探针的穷尽核查，H168-383 零售固件 `4.4.0.1` 的 HTTP API（含 `/api/device/signal`、`/api/device/information`、`/api/monitoring/status`）**未暴露基带或 CPU 温度标签**（`coulometer_enabled=0`）。遵循“严禁臆造 CPE 字段或伪造假数据”的铁律：
- 遥测解析器支持读取可选的 `<temperature>` / `<chip_temp>` 标签（兼容未来固件升级），当固件未返回时诚实输出 `temperatureCelsius: null` 并附带能力标识 `temperatureSupported: false`；
- 时序环形缓冲区完整保留 `temperatureCelsius: number | null` 通道（聚合时自动跳过 `null` 样本而不污染均值），确保前端图表与契约面向未来 100% 兼容。

### 4.2 四档曲线和本机汇总

每个读数只进各档一次。5 秒、分钟、小时和日档按固定时间网格合并增量，各个通道独立保存 `sum / count / min / max`。缺失的速率不影响温度和信号，跨格平均值按总和除以样本数求得。默认保留 3 小时、7 天、13 个月和 5 年。每档独立设限，设置范围见[配置说明](../guide/zh/configuration.md)，估算与测量见[实现依据](sources.md)。

`HistoryJournal` 使用守护进程的本地时间按小时和天汇总现有读数。流量使用同一来源的计数差，跨重启、计数清零或长时间观测中断时留空。设备在线明细和小区组合只进入日汇总，分别设保留期。八类开关只影响历史。关闭时可以另选清除已有记录，清除和缩短保留期都需要同一控制台会话先预览、再确认。

`EncryptedTimeSeriesStore` 把四个曲线层和两个汇总层分片，守护进程定期、退出和修改设置时保存。先固定有改动的分片，再逐片压缩加密写入新文件。未变化的分片沿用上一次索引中的文件。最后原子替换 `timeseries.json` 加密索引，才清理被替换的旧分片。索引里同时保存待清理的本地分片编号。某个文件暂时删不掉时，继续清理其他文件并告警，下次保存时重试。恢复备份不继承来源目录的待清理清单。

五秒档只有最近 24 小时、分钟档只有最近 7 天常驻内存（`staysInMemory`），小时、天和两个汇总层全部常驻。更早的块在内存里只留起点、行数和读取方法：启动时用索引里的行数，只核对文件在不在、大小对不对，不解密。行数是分片记录上新加的可选字段 `rows`，旧版本会忽略它，旧索引没有它时启动时逐片数一次。查询读到旧块时才解密解析，最多同时留 8 块，按最近使用淘汰。块变旧以后，要等它的当前内容落盘，下一次保存完成后才放出内存。时钟往回调、样本落进旧块时，整块读回内存，改完随下一次保存重写。

查询、年报和预览写成分步的生成器（`turns.ts`），REST 和 MCP 每读一块就让出一次事件循环，轮询照常进行。改保留策略时，先逐块读旧分片、只留下父档需要的合计，再在一份投影上改，逐块读、改、写，投影存好后主内存才接过去，期间新来的样本不丢。

读不出来的旧分片：查询、年报、预览和改策略明确失败（`HistoryReadError`），不当成空白，也不删除或覆盖。普通保存照旧在索引里保留它，换密钥也保留原文件。文件缺失或大小不对时启动就报错停下，内容损坏则在用到时或 `doctor` 里才发现。取舍是旧时段的查询变慢（见[实现依据](sources.md)的实测），换来内存与这两档的保留时长无关。格式 1 中的曲线能补出小时和天档，旧版本未记录的用量和设备活动无法补出。

### 4.3 时间范围和降采样

`preset` 支持 `1h`、`6h`、`12h`、`24h`、`7d`、`30d`、`1y` 和 `custom`。自选 `fromMs`、`toMs` 受保留时长限制。查询选能覆盖所需时段的最细档，跨档边界避免重复计数。`maxPoints` 默认 360，上限 1,440。控制台、REST 和 MCP 共用同一查询。曲线只返回时间、样本数、上下行速率、信号和温度，设备名、MAC 地址与小区组合不进入曲线。

---

## 5. 短信业务融合架构（Phase 2.2）

### 5.1 问题：两个进程争抢同一个管理员槽位

旧架构中，`cpe-sms`（短信）与 `cpe-dash`（遥测）各自运行独立的登录与轮询。H168-383 同一时刻只允许一个管理员会话，而在对方看来，另一个进程的会话与真人浏览器登录无从区分：
- 一方会话期间，另一方的第 1 层 `state-login` 预检看到 `State=0`，于是进入避让；
- 双方以各自的节奏轮询（遥测 5s、短信轮询），会话窗口交错，结果是彼此频繁让位、SSE `session:avoidance` 抖动、遥测断点与短信延迟；
- 两套熔断器各自计算密码错误次数，可能叠加触发 `108007` 硬件锁定。

没有进程间协议时，这个冲突无法靠调参解决。Phase 2.2 的结论是**把短信并入「烽燧」，由同一个 `MutexSessionScheduler` 调度所有 CPE 访问**。`cpe-dash` 仍保持 100% 独立仓库，不引用 `cpe-sms` 的任何代码或数据；短信镜像直接从 CPE 同步（存储上限 500 条，无需迁移旧归档）。

### 5.2 模块分层

| 层 | 模块 | 职责 |
| :--- | :--- | :--- |
| 协议 | `src/sms/codec.ts`、`src/sms/phone.ts`、`src/sms/protocol.ts` | GSM-7 / UCS-2 分段、验证码提取、报文解析；54 国号码解析与收件人归一化；明文 / 加密列表、发送与状态轮询、已读与删除（只接受调度器分配的 `EphemeralCpeSession`） |
| 存储 | `src/sms/mirror.ts`、`src/sms/contacts.ts`、`src/notify/telegram-bot.ts`（`TelegramStateStore`） | 加密短信镜像（不透明 `uid`、已推送集合、首次同步标记）、通讯录（≤5000，vCard 导入）、Telegram 授权聊天与回复路由 |
| 应用 | `src/sms/service.ts` | REST / MCP / Telegram 的唯一短信入口：变化检测、单飞同步、发送回读、事件广播 |
| 告警 | `src/alert-engine.ts` | 基于遥测与调度器状态的持续窗口 + 迟滞规则 |
| 通知 | `src/notify/hub.ts`、`telegram-api.ts`、`telegram-bot.ts`、`webhook.ts` | 扇出到各通道，单通道故障互不影响 |
| 接口 | `src/sms/http-routes.ts`、`src/sms/mcp-tools.ts`、`src/sse-bus.ts` | `/api/sms/*`、MCP 短信工具、SSE 短信事件 |
| 装配 | `src/cli.ts` | 数据目录进程锁（单守护进程）、有序启停、`.env` 热重载后的密钥轮换与 `TZ` 应用 |

### 5.3 调度与同步：零额外会话的变化检测

```mermaid
sequenceDiagram
    participant T as 遥测定时器 (5s)
    participant S as MutexSessionScheduler
    participant C as H168-383
    participant M as SmsService
    participant N as NotificationHub

    T->>S: refreshTelemetry (normal)
    S->>C: 同一瞬时会话：信号 / 流量 / … + GET /api/sms/sms-count
    S-->>M: telemetry 事件（含 SmsCounters）
    alt 计数与上次同步一致
        M-->>M: 无操作（零额外会话）
    else 收件箱新增 ≤20 且发件箱不变
        M->>S: executeRead 增量同步（收件箱首页）
    else 其他变化（删除、发件、大量到达）
        M->>S: executeRead 全量对账
    end
    S->>C: 瞬时会话 + finally logout
    S-->>M: 同步结果写入加密镜像
    M-->>N: 会话释放后发出 sms:new（仅新未读来信）
    N-->>N: Telegram / Webhook 扇出
```

- **计数捎带**：`sms-count` 随每次遥测会话读取，不单独登录；只有计数与「上次同步时的计数」不一致才排队同步。
- **单飞与合并**：同一时刻最多一个同步在途；全量同步可吸收并发的增量请求，增量期间到来的全量请求排在其后。
- **兜底与退避**：每 `SMS_FULL_SYNC_INTERVAL_MS`（默认 30 分钟）以 `low` 优先级全量对账一次；同步失败后 60s 内不再自动重试。
- **让位期间**：真人登录 `192.168.8.1` 时不开任何会话，改用免登录的 `check-notifications` 每 5s 探测未读数与存储满状态，并在 `sms:status` 中标记 `syncPending`。真人退出后，下一次遥测计数驱动补同步。
- **写操作**：发送、已读、删除都经 `executeControl`（`high` 优先级），真人在线时直接返回 `409`。发送在同一会话内轮询 `send-status`（2s 间隔、最长 45s），随后读回该号码的会话，用 CPE 的真实发件记录替换临时记录；读回失败时保留 `pending` 临时记录，等待下一次同步。
- **通知在会话外**：`sms:new` 在会话释放后才发出，Telegram / Webhook 的网络延迟不会延长管理员槽位占用。

| 操作 | 会话开销 |
| :--- | :--- |
| 无变化 | 0（只多一次 `GET` 捎带在遥测会话内） |
| 新到 1 条短信 | 1 次读会话：计数 + 收件箱首页 |
| 全量对账（`N` 条） | 1 次读会话：`ceil(收件 / 50) + ceil(发件 / 50)` 页；回退通道为逐会话分页 |
| 发送 | 1 次控制会话：提交 + 状态轮询 + 回读 |

### 5.4 存储：加密镜像而非历史归档

- **镜像语义**：本地镜像始终与 CPE 一致。全量对账会移除 CPE 上已不存在的记录（包括未被确认的临时发件），删除操作同时作用于 CPE 与镜像，因此不存在「仅本地归档」的数据。
- **标识**：CPE 索引会被复用，消息以 `sha256(index \0 date \0 phone)` 截断的 `uid` 标识，对外不暴露号码。
- **只推送一次**：已推送 `uid` 集合（上限 3000）与首次同步标记一同持久化。全新部署的首次同步把已有短信视为历史；之后服务离线期间到达的未读来信会在重启后补推。
- **加密与原子性**：镜像、通讯录与 Telegram 状态均为 `StorageCipher`（scrypt + HKDF-SHA256 + AES-256-GCM）密文，`0600` 临时文件 + `fsync` + `rename` 串行写入；无法解密的文件改名为 `*.unreadable-<时间戳>` 隔离，不覆盖。
- **单进程独占**（Phase 2.5 起）：守护进程启动时先锁定数据目录（`<STATE_FILE>.lock`，记录持有者 PID，Linux 上另记本次开机的 `boot_id` 与进程的启动时刻）。存活的另一个守护进程持有锁时，第二个守护进程直接以 `DaemonAlreadyRunningError` 退出；PID 已失效、等于自身 PID（容器重启复用 PID），或者已经属于锁写下之后才启动的进程（断电、`kill -9` 之后 PID 被别的进程复用，`/proc` 里的启动标识对不上）的锁视为陈旧锁并接管。只有 PID 的锁（旧版本写的，或读不到 `/proc` 的系统）照旧只看 PID 是否存活。`cpe-dash doctor` 用同一个判断。未配置 `CPE_PASSWORD` / `DATA_ENCRYPTION_KEY` 时拒绝启动，任何存储都不会明文落盘。
- **密钥轮换**：`POST /api/session/reset-breaker` 重新读取 `.env` 后，用新密钥立即重写全部加密文件。`DATA_ENCRYPTION_KEY` 留空时等于 `CPE_PASSWORD`，因此更换路由器密码也会更换数据密钥；启动时若检测到这种回退会打印提示，建议配置独立密钥。

### 5.5 通知与告警

- **`NotificationHub`**：订阅 `SmsService` 的 `sms:new` 与调度器的 `alert`，按 `ALERT_NOTIFY_MIN_SEVERITY` 过滤告警后用 `Promise.allSettled` 扇出，单通道失败只计入统计（`GET /api/alerts`），日志不含号码与正文。
- **Telegram 双向机器人**（长轮询，仅 `serve` 进程）：
  - 来信通知：有唯一验证码时验证码和来源在第一行，其余正文在前，来源与时间在最后；「对话」「更多」按钮，「更多」里是「标为已读」「删除（二次确认）」；回复通知先进确认卡片（第 27 节）；
  - 写短信 `/new`、`/send`：一张卡片上填号码、正文、确认，点「发送」才发出（第 27 节）；
  - `/inbox`、`/unread`、`/chat`、`/contacts`、`/contact`、`/status`、`/alerts` 读取镜像与遥测缓存，不额外开会话；`/sync` 显式同步；`/mute` 暂停告警推送（最长 7 天）；发送 `.vcf` 文件导入通讯录；
  - 授权：`TELEGRAM_CHAT_IDS` 预授权（群组写成 `群ID:用户ID` 才有人能在群里操作，只写群 ID 的群只收推送），或 `/auth <绑定码>`（控制台生成的一次性绑定码，私聊也接受完整权限令牌；常量时间比对，单聊天 5 次 / 全局 20 次每 10 分钟限流，消息自动删除）。群组只接受控制台按次显式生成的**群组绑定码**（`pair-group`），群组绑定码也只能绑定群组（私聊里发送被拒、不作废，留给原来的群）：私聊绑定码与令牌在群组中被拒，私聊绑定码发到群里即作废（防止成员抄去私聊绑定）；群组绑定记下发送 `/auth` 的成员（匿名发送者被拒），群里只有他的命令、回复、文件与按钮生效，其他成员只能看到推送；在论坛话题中绑定则推送进该话题；群组升级为超级群组时（`migrate_to_chat_id`）绑定随之迁移；`/reset` 仅限私聊，且默认关闭（控制台「烽燧设置 → 安全」打开，`telegramResetChosen` 记下是控制台的选择，旧版本未经询问保存的开启升级后不保留）；群里写给其他机器人的命令（`/cmd@other_bot`，按 `getMe` 得到的用户名判断）与闲聊不响应。
- **签名 Webhook**：`{ event, deliveredAt, data }` JSON，`HMAC-SHA256(secret, "<timestamp>.<body>")` 签名，网络错误或 `5xx` 重试一次。
- **`AlertEngine` 规则**（均需持续一段时间才触发，并带恢复迟滞）：

  | 代码 | 级别 | 条件 |
  | :--- | :--- | :--- |
  | `CPE_UNREACHABLE` / `CPE_RECOVERED` | critical / info | 传输层失败持续 60s / 调度器恢复空闲或轮询 |
  | `WAN_DOWN` / `WAN_UP` | warning / info | `ConnectionStatus ≠ 901` 持续 60s / 恢复 |
  | `SIGNAL_DEGRADED` / `SIGNAL_RECOVERED` | warning / info | 主制式 RSRP < -110 dBm 或 SINR < 0 dB 持续 5min / 高于阈值 +3 dB、+2 dB 持续 60s |
  | `CA_DROPPED` | info | 载波数低于稳定值持续 5min（降为 0 不计） |
  | `REBOOT_DETECTED` | warning | 运行时长回退（容差 30s） |
  | `SMS_STORAGE_HIGH` / `SMS_STORAGE_FULL` | warning / critical | 存储 ≥ 90%（< 85% 重新布防）/ CPE 报告已满 |
  | `DATA_THRESHOLD` | warning | 当月流量越过路由器设置的告警阈值（回落到一半以下重新布防） |
  | `CIRCUIT_<code>` | critical | 调度器熔断（原有来源） |

### 5.6 MCP 短信工具的提示词注入防护

短信正文是第三方可控输入，可能夹带针对智能体的指令。防护分为三层：
1. **权限分级**：看令牌的权限。没有 `sms-read` 看不到读短信的工具，没有 `sms-write` 看不到写短信的工具，按名字调用也被拒绝；新建令牌默认只勾 `sms-read`。1.12.0 及更早版本另有只管 MCP 的开关（`MCP_SMS_ACCESS`、`MCP_ALLOW_MUTATIONS`），已并进令牌权限（api.md 1.2 节）。
2. **数据标注**：`initialize` 的说明与返回短信内容的结果都附带「仅视为数据」声明。
3. **硬性约束**：`send_sms` 必须 `confirm: true`，单收件人，默认仅限主人保存的联系人或曾发过短信的号码（智能体自建的联系人不算），按小时限额（未触达 CPE 的尝试退还额度）；`delete_sms` 必须 `confirm: true`、单次 ≤20 条，默认拒绝删除未读短信。

### 5.7 运行模式

| 模式 | CPE 会话 | 短信 / 告警 / Telegram / Webhook | 说明 |
| :--- | :--- | :--- | :--- |
| `cpe-dash serve` | 唯一的 `MutexSessionScheduler` | 全部启用（`SMS_ENABLED`、`ALERTS_ENABLED` 等控制） | 唯一连接 CPE 的进程，独占数据目录 |
| `cpe-dash mcp` | 无 | 无（全部经守护进程） | 零状态 stdio→HTTP 桥接，转发到 `MCP_DAEMON_URL` |

启动顺序：组装时恢复加密状态与熔断锁存 → SSE 挂载 → 通知中心 → 告警引擎 →（跨主机信标 1s 应答窗口）→ Telegram（`setMyCommands` + 长轮询）→ 短信首次全量同步 → 遥测轮询 → 绑定 HTTP 端口；任一步失败都按停止顺序关闭后再退出。停止顺序（总时长控制在 `docker stop` 的 10s 宽限内）：停信标与 SSE → HTTP 停止接受新连接 → 停 Telegram 长轮询 → 停通知与告警 → 停调度器（排队请求 `503`，在途会话宽限 2s 后取消并登出）→ 有界等待 Telegram 在途回复 → 刷新短信与通讯录 → HTTP 剩余连接最多再等 5s → 刷新 Telegram 状态并释放数据目录锁。

---

## 7. Phase 3：Web 控制台与生产容器（2026-10-31，v1.0.0）

### 7.1 Web 控制台的实际实现（与第 2 节规划的差异）

- **构建**：[`scripts/build-web.ts`](../../scripts/build-web.ts) 用 esbuild 输出带内容哈希的 ES 模块（代码分割、压缩），Tailwind CSS v4 CLI + daisyUI v5（只编译用到的组件）生成样式，产物写入 `dist/web/public/`，由 [`src/http-static.ts`](../../src/http-static.ts) 托管。前端源码在 `web/`（而非第 2.1 节设想的 `public/`），由 `tsconfig.web.json` 以严格模式检查。
- **体积**：构建报告首屏（`index.html` + `boot.js` + CSS + 入口及其静态依赖 + 较大的一份词典）是否在 80 KiB gzip 目标内（v1.0.0 为 59.8 KiB；2026-11-02 起目标由 60 KiB 放宽到 80 KiB，当时为 69.4 KiB）；首屏与懒加载合计超过 160 KiB gzip 时构建失败（同日由 120 KiB 放宽，当时合计 119.9 KiB，为多型号兼容阶段 2、3 留出余量；2026-11-11 智能体测试的提示词加上锁小区、5G 频段与路由器网页选项后合计 160.3 KiB，放宽到 176 KiB；2026-11-12 控制抽屉加上蜂窝设置后合计 175.7 KiB，放宽到 192 KiB；在线演示为 200 KiB，2026-11-12 路由器状态读数让控制台首屏多了 3 KiB、演示合计到 201.3 KiB，放宽到 210 KiB，同日蜂窝设置与它在演示里的后端让演示合计到 217.2 KiB，放宽到 226 KiB；2026-11-14 演示的路由改由操作登记生成，登记里每个操作的 MCP 说明与「API 参考」的中英说明随之进了演示，合计到 234.4 KiB，放宽到 240 KiB；2026-11-29 前端审核的修复让控制台合计超过 192 KiB（第一批修复后为 192.6 KiB），按 `docs/dev/audits.md` 22.6 主人的决定放宽到 208 KiB；2026-11-30 合入 2026-11 审核的修复时在线演示合计到 490.1 KiB（全部合入后约 511 KiB），同样按 22.6 由 490 KiB 放宽到 520 KiB，同日控制台合计到 209.3 KiB（全部合入后约 217 KiB），由 208 KiB 放宽到 224 KiB；2026-11-30 加上绑定账号登录（GitHub、Cloudflare Access、OpenID Connect）和它的设置页之后，控制台合计 223.8 KiB、在线演示合计 522.2 KiB，主人同意放宽，分别到 232 KiB 和 528 KiB；2026-12-07 #45 的 zWRT 读写让在线演示合计到 528.8 KiB，放宽到 532 KiB；2026-12-11 Telegram 在一张卡片上写短信、验证码按它旁边的说法判断之后，在线演示合计 536.9 KiB，主人同意放宽到 540 KiB。加入历史设置后，控制台在 Node 26.12.1 上合计 233.2 KiB，经同意调至 248 KiB。双名单和定时恢复保护加入后，同版本共 253,960 字节，超出 8 字节。控制台上限调至 250 KiB。清除历史后各控制台同步撤下旧图表，同版本实测 250.1 KiB，经同意调至 256 KiB。演示沿用守护进程的年报与历史校验、多步回退保护后，Node 26.12.1 上合计 543.8 KiB，经同意调至 550 KiB。加入逐设备备注、权限复核和小区续守后，同版本为 550.1 KiB，经同意调至 560 KiB。加入年度报告、数据分析和设备昵称后，控制台上限调至 280 KiB。在线演示在 Node 26.12.1 上加入刷新保护后实测 584.1 KiB，经同意将演示上限从 584 KiB 调至 592 KiB。加入固定地址编辑和校验后，同版本控制台合计 280.2 KiB，经同意将控制台上限调至 284 KiB。加入部分解锁的核对与断线后的状态同步后，同版本演示略超 592 KiB。本地昵称与路由器重连核对加入后，演示为 600.2 KiB，补充身份与锁定回读检查后为 604.2 KiB，处理支持表缺项和各制式分别回退后为 608.2 KiB，上限调至 612 KiB。补齐设备保护信息并让慢速轮询正常更新后，同版本控制台略超 284 KiB，经同意将控制台上限调至 286 KiB。2026-12-22 H168-383 实测后的跟进（写入分开显示「已提交」和实际效果、年报用曲线补上统计缺的日子、访问控制与局域网面板的说明）让控制台合计到 300.8 KiB、演示到 635.2 KiB，主人同意必要时放宽，分别调至 304 KiB 和 640 KiB；所有型号的实验性写入默认开启之后为 301.4 KiB 和 636.9 KiB，上限不变；圣诞主题（四套配色在首屏，装饰和彩蛋只在用着节日主题时按需加载）之后为 329.0 KiB 和 665.4 KiB，上限调至 332 KiB 和 668 KiB；路由器设置合成一个面板（一组一个「读取」、开着时每 15 秒更新、操作前再读一次）之后，CI 上是 336.3 KiB 和 673.0 KiB，主人同意必要时放宽，上限调至 340 KiB 和 676 KiB）。短信中心、控制抽屉、蜂窝设置、锁小区表单、外观面板与告警列表按需加载。
- **CSP**：服务端下发 `default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'`。无内联脚本（主题在首帧前由外链的 `boot.js` 应用）；源码守卫测试禁止 `innerHTML` 与任何外部源，Trusted Types 不设任何策略，字符串到不了 HTML 与脚本的接收点；内联样式只经 CSSOM 设置（`style-src` 不管 CSSOM），所以不允许任何内联样式；SVG 文件（favicon）另发 `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'`，留住它自带的 `<style>`；浏览器测试中任何 CSP 违规都算失败。
- **安全头**：[`src/http-headers.ts`](../../src/http-headers.ts) 在每个请求进来时统一下发 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Cross-Origin-Resource-Policy` 与 `Cross-Origin-Opener-Policy`（`same-origin`）、`Referrer-Policy: no-referrer` 和关掉摄像头、麦克风、定位、支付、USB 的 `Permissions-Policy`，JSON、SSE、`/metrics` 与 `/mcp` 都一样；这些数据响应另带 `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; sandbox`，控制台文件保留上面的 CSP。
- **词典**：第 2.2 节计划前后端共用 `locales/*.json`。Web 端实际采用 `web/src/i18n/zh-CN.ts`（键的唯一来源）与受其键类型约束的 `en.ts`，每种语言一个懒加载 chunk：缺键或多键在 `tsc` 阶段即报错，切换语言不依赖 `/api/i18n`。`locales/*.json` 继续服务 REST、SSE、MCP 文案与 `GET /api/i18n/:locale`。
- **分层**：`web/src/core/` 不触碰 DOM（API 客户端与错误分类、SSE 重连状态机、状态 store 与 SSE reducer、格式化、射频与流量判定、图表数学、时间范围、短信发送结果分类、隐私状态），纳入 c8 覆盖率门禁；`web/src/ui/` 只做渲染与交互，接口调用与状态变更都经由 `core/`。[`src/api-contract.ts`](../../src/api-contract.ts)、[`src/rf-bounds.ts`](../../src/rf-bounds.ts)、[`src/privacy-mask.ts`](../../src/privacy-mask.ts) 与 [`src/sms/text-mode.ts`](../../src/sms/text-mode.ts) 由前后端共用同一实现，契约漂移在类型检查阶段暴露。
- **实时数据**：任一时刻只有一个 `EventSource`；出错后先探测会话，再以带抖动的指数退避（0.5–30 s）重连。store 按主题通知视图，订阅多个主题的卡片每帧最多渲染一次；实时速率曲线挂载时用守护进程的 5 s 档历史填充最近 15 分钟。
- **状态语义**：`423 CIRCUIT_BREAKER_OPEN`、`409` 避让 / 对端待机、`503` 停机或队列满、`401` 会话过期分别对应不同的界面状态，熔断从不显示为「离线」；路由器已受理但状态轮询超时的短信显示为琥珀色「已提交、状态未确认」，从不显示为失败。

### 7.2 容器与发布

- [`Dockerfile`](../../Dockerfile)：多阶段构建，构建阶段运行在构建平台（`--platform=$BUILDPLATFORM`）；运行层 `node:26-alpine` 只含 `dist/` 与 `locales/`，无 `node_modules`，`USER node`，`HEALTHCHECK` 以 busybox `wget` 访问 `/api/health`，`STOPSIGNAL SIGTERM`。Node 自带的 ICU 已能解析 `TZ`，无需 `tzdata`。
- [`docker-compose.yml`](../../docker-compose.yml)：`PUID` / `PGID` 用户映射、`./data` 与只读 `./.env` 挂载、只读根文件系统 + `tmpfs /tmp`、`cap_drop: ALL`、`no-new-privileges`、`init`、15 s 停机宽限与日志轮转。
- [`ci-docker.yml`](../../.github/workflows/ci-docker.yml)：Node 22.12.0（正好是 `engines` 下限）、24.x（Claude Desktop 运行扩展用的 Node）与 26.x 跑完整门禁（每周一在 `main` 上也定时跑一次），每个版本都打一次 Claude Desktop 扩展；随后在 amd64 与 arm64 两种 runner 上各构建一次镜像，用 Grype 扫描（有修复版本的 HIGH / CRITICAL 漏洞即失败），先在空数据目录上起上一个发布版、再用 `docker-compose.yml`（加只换镜像和健康检查节奏的 `.github/ci/compose.ci.yml`）在同一目录上起新镜像，断言没有文件被隔离、`doctor` 通过，并以无特权、只读方式运行，验证健康检查、Web 与 CSP、登录、SSE `hello`、MCP `initialize`、未鉴权 `401`、`SIGTERM` 后 10 s 内以退出码 0 停止、状态只以密文落盘。[`release.yml`](../../.github/workflows/release.yml) 在 `v*.*.*` 标签上发布 `linux/amd64` + `linux/arm64` 到 GHCR，只有该作业拥有 `packages: write`；同一个标签打出 Claude Desktop 扩展（`.mcpb`，带构建来源证明）附到 GitHub Release，文件附上之后再凭 GitHub OIDC 把它登记到官方 MCP Registry（`io.github.cky008/fengsui`，不存任何密钥；依据见 [`sources.md`](sources.md) 第 24 节）。
- 首次 CI 即在 Node 22 上发现一个真实缺陷：会话截止计时器被 `unref()`，只剩截止计时器在等待的会话可能让事件循环提前结束。计时器改为保持引用（由 `finally` 清除）。

### 7.3 Phase 3 前端审计（长时间驻留标签页与契约一致性）

| 发现 | 处理 |
| :--- | :--- |
| `2xx` 响应体在超时后中断或被截断时以 `null` 返回给期望类型化结果的调用方 | 改为抛出 `ApiError`（`timeout` / `network`），先写失败测试 |
| 历史曲线在吞吐 / 信号间切换时重复追加同 id 的 `<linearGradient>` | 渐变随所属序列一并移除，用无头浏览器验证切换后 id 唯一 |
| 刷选条先释放指针捕获再解绑监听；释放抛错时监听泄漏 | 先解绑，仅在仍持有捕获时释放，并处理 `lostpointercapture` 与多指针 |
| 订阅多个主题的卡片每次轮询重建两次（`speed` 与 `telemetry` 同时到达） | 按动画帧合并渲染 |
| 会话过期后 60 s 历史刷新仍在请求并收到 `401` | 大屏不可见时跳过 |
| 每次重新登录都追加一个通知授权点击监听 | 每个页面只注册一次 |
| 未带错误信封的裸 `409` 应回退为「避让」 | 未采纳：守护进程的 `409` 一律带错误信封，反代不会产生 `409` |

契约一致性复核：`web/src/core/endpoints.ts` 的全部 REST 调用（方法、路径、查询参数、请求体、响应类型）与 `src/http-server.ts`、`src/sms/http-routes.ts` 一致；15 种 SSE 事件全部被 reducer 处理；所有 `POST` 均携带 `X-Requested-With` 与 JSON `Content-Type`。

### 7.4 已知限制（Phase 3）

1. **固件未开放的指标**：H168-383 `4.4.0.1` 不提供温度、连接数（conntrack）与 gNodeB ID，界面显示为 `N/A`，基站标识只显示 eNodeB。
2. **契约外的开关**：「仅 5G」网络模式不在后端契约内。控制抽屉给出说明而不提供切换，以免 NSA 网络下断网。当时还有一条说明叫人到路由器管理页关闭「DDoS 防御」，它没有出处：2026-12-23 主人在 H168-383 `4.4.0.1` 的管理页里没有找到这个开关，协议记录和公开资料里也没有它的接口，这条说明已删除。
3. **Apple `container-compose`**：不对 `user:` 字段做变量插值，并忽略 `tmpfs`；README 给出字面量写法，Docker Compose 不受影响。
4. **私有镜像**：GHCR 包随私有仓库默认为私有，拉取需要具备 `read:packages` 权限的令牌，或在 NAS 上本地构建。

### 7.5 v1.0.1：`REDACT_SENSITIVE_IN_API` 改为按调用方生效

> 之后又改为按令牌生效：每个令牌自己决定是否遮住设备标识，这个环境变量只是没有自己设置的令牌的初始值。现行规则见 [`api.md`](api.md) 1.2 节第 4 条，下面是 v1.0.1 的记录。

**问题**：v1.0.0 在采集时脱敏（`fetchGlobalTelemetry` / `fetchTerminalTopology` 的 `redactSensitive` / `sanitize` 选项），快照进入缓存、SSE 与 REST 之前就已掩码。开关默认开启，于是 Web 控制台从未收到原值，顶栏与卡片上的眼睛按钮无法显示 IMEI、IMSI、本机号码、WAN 地址与基站指纹。部分字段还沿用了 Phase 1 探针的占位替换（[`sanitize.ts`](../../src/sanitize.ts)）：私网 WAN 地址被改写成 `192.168.8.x`、DNS 显示为 `198.51.100.42`、终端显示为 `lan-client-NN` 并配文档保留 MAC 与 `fe80::1`。这些值看起来像真实数据。

**改动**：

| 层 | v1.0.0 | v1.0.1 |
|---|---|---|
| 采集与缓存（`CpeMonitor`、加密 `state.json`） | 按开关脱敏后存储 | 始终保存原值（落盘仍为 AES-256-GCM） |
| Cookie 会话（Web 控制台）的 REST 与 SSE | 脱敏值 | 原值，前端默认屏幕掩码、按需显示 |
| Bearer REST 与 SSE、MCP 工具与资源 | 脱敏值 | 开关为 `true` 时为 [`src/redact.ts`](../../src/redact.ts) 生成的脱敏副本 |
| 掩码形式 | 部分字段为以假乱真的占位值 | 一律为一眼可辨的掩码（前缀 + `*`、`<REDACTED>`） |
| 修改开关 | 需重启 | 重启，或 `POST /api/session/reset-breaker` 对 REST、SSE、MCP 同时生效 |

- SSE 为每个订阅者记录是否需要脱敏；同一事件的脱敏帧只在存在 Bearer 订阅者时生成一次，两类订阅者共用同一个事件 `id`。
- 升级兼容：首次启动时，若缓存遥测带有 `sensitiveRedacted: true`（v1.0.0 在采集时脱敏的标志），连同同期的拓扑缓存一起丢弃，等待下一次采集，避免把占位值当真实数据展示。
- 不变：探针（`scripts/probe-*.ts`）仍使用 `sanitize.ts` 的 RFC 占位替换，便于把输出贴进文档；邻区、路由器配置（含 DMZ 局域网地址）与时序数据不含个人标识，不做脱敏。
- 测试：`test/device-identifiers.test.ts` 覆盖脱敏副本的每个字段与幂等性；`test/runtime.test.ts` 端到端验证 Cookie / Bearer REST、两类 SSE 订阅者、MCP 工具与资源、`reset-breaker` 热切换，以及旧缓存丢弃。

## 8. v1.1.0：设备访问控制（2026-10-31）

### 8.1 需求与可行性

需求：拓扑表对 Wi-Fi 设备一键"断网 / 恢复"，管理 MAC 黑白名单（切换模式、增删、显示上限），按星期和时间段自动断网并提示冲突。另一份参考清单里的"即时限速 / 定时限速"经核实**无法实现**：固件网页的 321 个接口中没有按设备限速的接口（`appturbo` 是游戏加速，`security/acl` 是远程管理访问控制）。

协议来源（详见 `protocol.md` 3.9 节）：
- 用户提供的 WebInspector 抓包（643 条请求）。由 agy（gemini-3.8-flash-high）按脱敏后的交换记录与页面代码整理成协议清单（MAC、名称、SSID 均替换后才交给它），关键结论逐条对照源码核实。
- 需要登录才能下载的页面代码与一次只读会话（287 ms）：补齐上网时段格式、名单上限、`IsLocalDevice` 与 `wifimacfilterstatus` 的位置。
- 路由器公开的语言文件：确认上网时段的语义是"允许上网时段"。

### 8.2 架构

| 层 | 模块 | 职责 |
| :--- | :--- | :--- |
| 状态 | [`src/access-state.ts`](../../src/access-state.ts) | 零依赖：过滤状态类型、`normalizeMac`、`isDeviceBlocked`（首屏也只需要它） |
| 规划 | [`src/access-plan.ts`](../../src/access-plan.ts) | 零依赖（仅依赖 access-state）：拉黑 / 恢复 / 模式切换 / 名单编辑的写入规划、上网时段校验与冲突检测、受保护设备规则；守护进程执行、前端预览共用同一份代码 |
| 协议 | `src/protocols/hilink/access-control.ts` 与 `src/drivers/huawei/access-control.ts` | 解析和构造报文。在同一控制会话读设备、读当前状态、规划、写入并回读 |
| 调度 | `CpeControlService.setFirewallMacFilter` / `setWifiAccess` / `manageTimeRule` | 通过后端动词排队，强制 `confirm: true`，写后只更新读回的那一部分缓存（各部分的读取时间见 `readAtMs`），推送 SSE `access-control` |
| 读侧 | `CpeMonitor.refreshAccessControl` | 低优先级，随拓扑刷新。确认机型支持断外网后加读名单、容量与开关。用户关闭名单写入后仍会读取，以显示设备的限制并检查定时计划冲突 |
| 适配 | REST（2.7 节）、SSE、MCP（4.5 节） | Bearer / MCP 输出按令牌的 `redact` 脱敏；MCP 写工具要令牌的 `access` 权限，和 REST 一样 |
| 界面 | `web/src/ui/access.ts`（按需加载） | 拓扑行操作、访问控制抽屉、两份名单与时段编辑 |

关键设计选择：
- **按效果分开两份名单**。具备条件的 HiLink 型号用防火墙 MAC 禁止名单给有线和无线设备断外网，仍可访问局域网。Wi-Fi 名单只管接入，沿用设备管理页的 `Index 0`。旧 Wi-Fi 接口保留原意，不迁移条目。H168-383 上，Wi-Fi 名单与时段、防火墙名单都已验证（#999）。
- **受保护设备在服务端判定**：运行烽燧的主机取自路由器在 HostInfo 中标出的 `IsLocalDevice`（守护进程自己的请求），无需配置 MAC；调用方设备按请求来源 IP 匹配局域网终端。两者都在写会话内用实时数据判定，界面上的禁用按钮只是提示。终端列表无法解析、为空或没有 `IsLocalDevice` 标记时，可能断网的写入一律拒绝（失效关闭），恢复类操作照常执行。
- **写入可验证**。按同一会话回读结果核对模式、名单和条目状态。未确认时明确告警，不重发。防火墙名单的备注、操作人和变更时间在本地加密，名称只按不可信文本显示。

### 8.3 测试与真机验证

- `test/access-plan.test.ts`（15 项）：MAC 规范化、拉黑 / 恢复 / 模式 / 名单编辑的规划、受保护设备、容量、白名单连带断开、上网时段校验与跨天冲突。
- `test/access-control.test.ts`（8 项）：抓包格式的解析、与官方页面逐字一致的请求体、槽位清理、受保护设备在写入前被拒、"回了 OK 但未生效"被识别、上网时段增删改。
- `test/runtime.test.ts`（2 项）：经真实 HTTP 的 Cookie 与 Bearer 调用、确认要求、两类受保护设备、脱敏、MCP 默认不暴露与开启后的写入。
- 严格 Mock 路由器按固件行为模拟这四个接口，演示环境预置一条黑名单与一条上网时段。
- **真机**（2026-10-31，用户指定的一台 5 GHz 手机）：经 `applyWifiAccessChange` 拉黑后约 16 s 设备断开，恢复后约 5 s 重新连上，结束时路由器配置与测试前逐字段一致；同时证实 `Index 0` 的名单对 5 GHz 射频同样生效。
- **上网时段真机验证与 v1.1.1 修复**：首次经 NAS 上的 v1.1.0 新建规则时，路由器已保存规则，但写后回读核对报告"未生效"（`502`）。原因是真机回读格式与页面代码推断不同：规则 ID 是 TR-069 路径，且 `</DevicesMACs>` 之后重复了一次 MAC，解析器把同一设备算了两次。回读核对按设计把这个差异暴露了出来，没有静默当作成功。该规则随即经守护进程删除（OnePlus 断网约 1 分钟）。v1.1.1 只从 `<DevicesMACs>` 读取 MAC 并去重，严格 Mock 路由器改为按真机格式应答；随后在真机上完成新建、修改、删除的写入与回读核对，规则表恢复为空。时段外设备仍保持 Wi-Fi 连接，"时段外不能上网"需在设备上确认，路由器侧无对应字段。

## 9. v1.2.0：GitHub Pages 在线演示（2026-10-31）

> **现在的做法见 19.10（2026-11-14）**：页面里跑的是守护进程自己的服务与 API，接在演示路由器（`web/src/demo/worlds.ts`）上，不再有页面内重写的后端、种子和对照测试。下面 9.2–9.6 记的是在那之前的做法。

### 9.1 目标与约束

不装任何东西、不连路由器，打开网页就能体验完整控制台。GitHub Pages 只托管静态文件，没有守护进程；本仓库保持私有，Pages 留给以后的文档与官网，所以演示放在单独的公开仓库 `cky008/fengsui-demo`，只发布构建产物。

### 9.2 架构：页面内后端

控制台本身一行不改，只多了一个可注入的传输层（`startApp(transport)`：`fetch` 与 `EventSource` 工厂）。生产入口 `web/src/main.ts` 用浏览器自带的实现；演示入口 `web/src/demo/main.ts` 换成页面内的 `DemoBackend`：

| 模块 | 职责 |
| :--- | :--- |
| `scripts/demo-router.ts` | 演示世界：严格 Mock 路由器 + 家庭场景（信号漂移、流量、6 台终端、一条黑名单、一条上网时段、短信），`npm run demo`、种子采集与契约测试共用 |
| `scripts/capture-demo-seed.ts` | 构建时在进程内启动**真守护进程**接演示路由器，像浏览器一样登录，等各路轮询落地后录下控制台启动时读取的每个快照，外加守护进程的 `controls.*` / `sms.*` / `alerts.*` 文案（约 26 KiB） |
| `web/src/demo/seed.ts` | 读取并校验种子；把所有时间（ISO、`…Ms` 纪元毫秒、路由器本地时间的短信日期）平移到访客的"现在" |
| `web/src/demo/world.ts` | 家庭节奏：按本地时刻起伏的用量、确定性值噪声生成的浏览 / 视频突发、随负载下沉的 SINR；同一函数回填 24 h 历史并驱动 5 s 实时推送 |
| `web/src/demo/sms-box.ts` | 内存中的短信与通讯录 |
| `web/src/demo/backend.ts` | 全部 REST 路由与 16 种 SSE 事件；控制操作按排队会话模拟延迟，重启会离线 45 s 并触发告警 |

为了让演示与真守护进程**用同一份代码**而不是各写一份，把几处逻辑从依赖 Node 的模块里拆成零依赖模块（守护进程原模块改为再导出，行为不变）：`src/control-error.ts`、`src/control-input.ts`（去掉 `node:net`，并收入安全设置请求体解析）、`src/units.ts`、`src/sms/otp.ts`、`src/sms/vcard.ts`（`Buffer` 换成 `TextEncoder` / `TextDecoder`）、`src/sms/thread-view.ts`（会话列表、筛选、搜索）。于是演示里的入参校验、锁频状态、访问控制规划、会话列表、验证码识别、短信分段、vCard 导入与 24 h 时序（真实的 `TimeSeriesRingBuffer`）都与守护进程一致。`test/browser-shared.test.ts` 保证 `web/src` 运行时只引用这些零依赖模块。

### 9.3 契约测试

`test/demo-backend.test.ts` 在进程内同时运行真守护进程与 `DemoBackend`，两者从同一份刚采集的种子出发、接收同样的请求：
- 15 个读接口的返回结构逐字段一致（键路径与 JSON 类型）；
- 锁频、锁小区、解锁后的锁定状态相同；拉黑、恢复、名单编辑、上网时段增删改后的 Wi-Fi 过滤状态与规则表**完全相同**，`changed` / `alsoBlocked` 相同；
- 25 种非法请求（越界频点、受保护设备、空白名单、冲突时段、空短信、超过 5 个收件人等）双方都返回 `400`，且错误信息逐字相同；
- 另有重启告警、拉黑后设备下线、发短信后自动回复、未登录 401、坏请求体等行为测试。

### 9.4 构建与发布

- `npm run build:demo`：`build-web.ts --demo` 输出到 `dist/demo/`（资源用相对路径，可挂在任意子路径；页面带 CSP meta，因为 Pages 不能设响应头；页脚链接指向演示仓库），随后 `capture-demo-seed.ts` 写入 `demo-seed.json`。
- `.github/workflows/demo-pages.yml`：由发布工作流（`release.yml`）在标签通过门禁、镜像发布之后调用（`workflow_call`；也可手动触发），检出的就是标签的提交（不用 `workflow_run`：那样会带着本仓库的 Secret 检出另一次运行指定的提交），并以单个新提交强推到 `cky008/fengsui-demo` 的 `gh-pages` 分支。推送用只对该仓库有写权限的部署密钥（Secret `DEMO_DEPLOY_KEY`），GitHub 的 SSH 主机密钥从其 meta API 取得并严格校验。
- 自定义域名放在 Actions 变量 `DEMO_DOMAIN`，部署时才写入 `CNAME`，本仓库不出现个人域名（铁律二）；README 链接 `https://cky008.github.io/fengsui-demo/`，配置自定义域名后 GitHub 会自动跳转。

### 9.5 已知限制

- 访客的操作只存在于当前页面，刷新即复原；"退出登录"会重新载入并回到初始状态。
- 演示不模拟真人登录避让、熔断与多守护进程互斥（这些仍可用 `DEMO_SCENARIO=yield|breaker npm run demo` 在本地体验；`DEMO_SCENARIO=unverified` 换成一台未验证的型号，看只读的样子）。
- 演示仓库的部署提交由 `github-actions[bot]` 署名、不带用户签名；本仓库自身的提交规则不变。

### 9.6 其他华为型号模式（2026-11-10）

`?router=other` 把在线演示换成一台烽燧没验证过的华为路由器：演示世界里那台只有 4G 的 B535-232（旧式 SHA-256 登录，不报营销名称，也不报运行时长）。

- **两份种子**：`npm run build:demo` 录下 `demo-seed.json`（H168-383）与 `demo-seed-other.json`。采集先等识别完成，再等每个部分要么读到、要么被记为「此型号不提供」；邻区、路由器设置和访问控制在这台上是 `null`。
- **同一套规则**：`web/src/demo/device.ts` 用守护进程自己的零依赖模块重建写闸门。`DeviceAccess` 从种子里的识别结果恢复（`noteEvidence` 接收探测证据，读取项按种子登记），同意走 `changeExperimentalConsent`，一键测试走 `agent-test.ts` 的规则，输入校验用 `validateGenericBandLock` 与 `validateGenericSmsContent`（为此从依赖 Node 的模块挪进了 `control-input.ts` 与 `sms/text-mode.ts`）。没同意的写操作返回 `409 DEVICE_UNVERIFIED_READ_ONLY` 并记审计；同意后按通用格式写入，回读结果进设备报告，摘要带「实验性写入，回读一致」；重拨和重启等路由器回来后才回读一致。
- **锁定核对**：通用锁频后，下一次轮询前路由器还显示旧的 LTE 掩码（`settling`，问题文字与守护进程相同），轮询后一致。
- **契约测试**：`test/demo-backend-other.test.ts` 在同一台未验证路由器上逐项对照演示与真守护进程：读取、拒绝、同意、通用写入与回读、轮询前后的锁定核对、一键测试与设备报告（两边各有同样的两个令牌）。

## 10. v1.3.0：主题系统（2026-11-01）

### 10.1 需求

原有四套主题里两套浅色（素纸、晨曦）偏黄，"跟随系统"又固定成素纸 / 极夜，换不了。用户希望：参考 cpe-sms 原来的干净配色和中国 / 日本传统色增加配色；能自己调；能选主题和强调色；跟随系统时白天、夜间分别选主题。

### 10.2 结构

- **两层 CSS 变量**（`web/styles.css`）：明暗层 `[data-scheme="light|dark"]` 放同一明暗下共用的状态色、信号质量色阶、上下行色、印章色与光晕；配色层 `[data-theme]` 放底色、文字、主 / 次 / 强调色和卡片表面，可覆盖明暗层。daisyUI 只读这些变量，所以主题不再写成 daisyUI 主题插件块，每套约 20 行。暗色专属样式（网格背景、卡片内光）改为按 `data-scheme` 生效，不再枚举主题名。
- **14 套内置配色**：浅色素笺（cpe-sms 原版，默认白天）、月白、天青（中国色）、樱、若竹（日本色）、素纸、晨曦；深色素笺·夜（cpe-sms 原版，默认夜间）、墨、绀琉璃、夜樱（日本色）、黛蓝（中国色）、极夜、紫溟。旧主题 ID 与数值保留，已保存的偏好照常生效。
- **自定义主题** `fengsui-custom`：用户选明暗和背景、文字、主色三种颜色，其余（次级底色、边框、卡片表面、中性色）由 CSS `color-mix` 从这三色调出；按钮文字色由 `readableOn()` 按 WCAG 对比度在黑白中择优；文字对背景低于 4.5:1 时面板提示。
- **强调色** 9 种预设（每种有浅色、深色两个色值）+ 自定义取色，覆盖主题主色；"随主题"用回主题原色。
- **节日主题**（2026-12，`web/src/core/seasonal.ts`）：节日有固定或逐年登记的日期（圣诞是 12 月 24 日到 1 月 1 日，按浏览器本地日期），每个节日按年出「版本」，和年报选设计一样：当年有新版本就用新的，没有就从往年版本里抽一版并记住。节日期间，版本的一对主题盖在用户自己的主题上（深色盖深色，浅色盖浅色），用户保存的主题和强调色不动，在「烽燧设置 → 外观」可以换回，这一季不再自动换；用户自己的主题已经属于这个节日（留下的那一对，或奖励主题）时不盖，只有当年出了新版本才盖。版本登记自己的彩蛋：找到一个，这对主题留在主题库；全部找齐，再多出登记的奖励主题（圣诞 2026 是「炉边」和「姜饼」）。`web/styles.css` 只放节日主题的配色，装饰和彩蛋是按需加载的模块（`web/src/ui/decor-christmas-2026*.ts`、`eggs-christmas-2026.ts`），以构造样式表挂上，主题换走就撤掉，不占布局、不接收点击；持续的动效（飘雪、炉火）跟随系统的「减少动态效果」，并有自己的开关。自动化（`scripts/cdp.ts`）默认关掉节日主题，所以日期不会改变截图和浏览器测试。新节日只在 `FESTIVALS` 和 `EDITIONS` 登记并加自己的模块。
- **偏好模型**（`web/src/core/prefs.ts`）：`dayTheme` / `nightTheme` / `theme`（固定）/ `followSystem` / `accent` / `accentColor` / `customTheme`，逐项校验，坏值回落默认。`resolveAppearance()` 算出 `<html>` 的 `data-theme` / `data-scheme` / `data-accent` 与自定义色 CSS 变量，`boot.ts`（首帧前）与 `theme.ts` 共用，避免闪烁。面板的选择逻辑（改白天、夜间还是固定主题；关闭"跟随系统"时保留当前画面；自定义主题切换明暗时保留用户颜色）在 `web/src/core/theme-choice.ts`，纯函数。
- **面板**（`web/src/ui/appearance.ts`，懒加载）：跟随系统 / 固定主题；跟随时有"白天 / 夜间"两个标签，点卡片设置当前标签；卡片标注来源并用太阳 / 月亮标记白天、夜间所用主题。面板文案移到 `web/src/i18n/appearance.ts`，跟面板一起懒加载。

### 10.3 测试

`test/web-theme.test.ts`：颜色解析与 WCAG 对比度、偏好读写与损坏修复、`resolveAppearance` / `applyAppearance`、面板选择逻辑；并解析 `web/styles.css`，检查注册表里的每个主题都有配色块且没有多余主题、每套内置配色都声明了全部变量、明暗归属与底色亮度一致，以及**每套配色的正文对底色 ≥ 7:1、主 / 次 / 强调 / 中性按钮文字 ≥ 4.5:1，每种强调色浅深两版 ≥ 4.5:1**（由 OKLCH 换算 sRGB 亮度）。这条检查当场发现 cpe-sms 原版蓝配白字只有 3.95:1、极夜的次要色（短信未读角标）只有 2.92:1 等问题，已调整到达标。旧四套主题重构前后逐张截图比对，无可见差异（极夜角标除外）。


## 17. 多品牌、统一后端与规范交叉审计（2026-11-10，v1.8.3）

### 17.1 范围

v1.8.3 之前，烽燧只会说华为 HiLink。这一版加入七个品牌的驱动（中兴 goform、中兴 zWRT、品速、通则康威 ZLT、烽火、鲲鹏无限、OpenWrt + 移远 / 广和通模组），并把品牌做成连接的一部分。当时这些驱动按接口资料编写。后续有了中兴 MC8512（#45，4 项）和华为 H165-383（#71，四次报告，26 项）的真机报告。逐项验证只计入 `VERIFIED_FEATURES`。H168-383 的协议验证单独记录在 `VERIFIED_FIRMWARE`。

### 17.2 架构

- **品牌（`RouterFamily`，[`src/router-family.ts`](../../src/router-family.ts)）**随连接保存。缺省是 `huawei`，升级上来的安装不变。
- **识别品牌（[`src/drivers/detect.ts`](../../src/drivers/detect.ts)）**：每个品牌有一个自己的免登录特征请求（它的登录页自己也会发的第一个读请求）。控制台把品牌留在「自动识别」时，八个请求并行发出，按固定顺序取第一个命中的：NROS 和中兴 zWRT 底下都是 OpenWrt，也会应答 `/ubus`，所以排在通用 OpenWrt 之前；HiLink 排最后。整个过程不带密码、不建会话；认不出就是一次失败的测试（`unknown_brand`）。守护进程从不在后台自行识别。
- **统一后端（[`src/router-backend.ts`](../../src/router-backend.ts)）**：`RouterBackend` 列出烽燧对一台路由器的全部动词。`HilinkBackend` 是华为 HiLink（H168-383 的已验证序列与其他 HiLink 型号的通用写入，原样从 `CpeMonitor` / `CpeControlService` 搬出），`DriverBackend` 是其他品牌。两者返回同样的快照与锁定状态，读写服务不再判断品牌；选哪个后端只在 `selectRouterBackend` 一处决定，每次调用时取当前连接的品牌，所以保存另一个品牌的连接后，下一个动词就换了后端。`test/router-backend.test.ts` 禁止这条线以上的文件出现 `isDriverMode()` 或 `executeDriver*`。
- **调度器**仍是唯一的会话调度器：HiLink 客户端与驱动客户端共用同一个队列、避让、熔断与写闸门。驱动模式下 `executeRead` 返回 `null`、`executeControl` 拒绝，任何 HiLink 请求都不会发到其他品牌的路由器。
- **写闸门**：其他品牌只放行驱动实现的锁频、锁小区、重启，都是逐项同意的实验性写入，写后在同一会话回读。解除锁定只要求两种锁定中任一项已开启（此前归在锁频名下：只开了锁小区的人能锁不能解）。
- **以后怎么加能力**：给一个品牌加上别的品牌已有的能力（下一步是短信），在它的后端里实现对应的动词；所有品牌都要的新能力，先加到 `RouterBackend`。只有 HiLink 实现的写入（重拨、移动数据、路由器开关、访问控制、短信）目前仍是 HiLink 会话，等第二个品牌实现时再移到后端。

### 17.3 规范交叉审计

方法：两份资料库（下称 A、B）各自与七个驱动逐项比对，由 14 次无工具的子代理运行完成（源码与规范整份内联；首批 8 次里有 3 次超过输入上限被截断，拆成 6 次重跑），每条结论都回到规范原文与代码核对后才动手。

修复（都带测试）：

| 驱动 | 问题 | 处理 |
| :--- | :--- | :--- |
| openwrt | 「全部频段」时什么都不写，锁定状态却报成功 | 写回模组自己的能力频段表；读不到表就拒绝 |
| openwrt | 模组没应答的锁定设置读成「未锁定」 | 读成未知（`null`） |
| openwrt | 被模组拒绝（`ERROR`）的锁频指令被忽略 | 停在被拒的那一条并报错 |
| openwrt（广和通） | 锁频时丢掉没点名的频段；网络制式参数被忽略 | 保留路由器报告的频段与偏好；制式只支持资料写明的自动与仅 5G SA，其余拒绝 |
| openwrt | 信号格数是编出来的（没有小区时也是 4 格） | 模组不报告格数，置空 |
| openwrt | 运营商名称恒为空 | 读 `AT+COPS?`（3GPP TS 27.007） |
| nradio | 规范定义了 5G 频段锁定与 SA / NSA 制式，驱动只做了 4G | 按模组自己报告的标签（`NR5GBand` 或 `NRBand`）写 5G 掩码；模组不报告就只锁 4G |
| nradio | 新固件把请求令牌写成 JSON，取不到 | 两种写法都认 |
| pinsu | 登录前不做页面自己的握手（`/goform/sync`） | 先握手：不是这个品牌的路由器拿不到密码 |
| pinsu | 只给倒计时、不给剩余次数的锁定被当成密码错误 | 有倒计时即视为锁定 |
| zte-goform | 没读累计流量；开发者选项登录不在写入记录里 | 读 `total_rx_bytes` / `total_tx_bytes`；记入该次写入的记录 |
| 控制写入 | 只锁 5G 频段而读不到当前 4G 频段时，会把 4G 频段写成「全部」 | 拒绝并提示同时给出 4G 频段 |
| 入参 | 网络制式代码按对象属性查找（原型链键）、频段不是列表时抛 `TypeError` | 只认自有键；先校验类型与长度 |

复核后**不改**的（两份资料互相矛盾，或子代理误报）：

- **中兴 `AD` 签名的种子**：A 说只有 MC888 拼接 `cr_version`，B 说一律拼接。驱动一律拼接（与 B 一致；多数型号的 `cr_version` 为空，两种算法结果相同）。
- **中兴解除锁小区的哨兵值**：A 是 `1` / `1,1,1,1` / `UNLOCK_ALL_CELL`，B 是 `0`。驱动按 A，读回时 `0` 和 `1` 都视为未锁。
- **中兴 5G 锁小区的子载波间隔编码**（A：0 / 1，B：kHz 数值）、**自动制式的取值**（A：`WL_AND_5G`，B：`NETWORK_auto`）：驱动按 A，读回两种都认。
- **中兴硬件分支按 `cr_version` 判 4 型**（A 独有）：标准一代的版本号里同样带 `V1.0.0`，照做会把 MC801A 判错，所以仍只按硬件版本与型号判断。
- **中兴 32 位 `LD` 的 MD5 登录**（B 独有）：没有第二处佐证，仍然不发密码。
- **表单里的 `%2C` / `%3d`**：传输层已做 URL 编码，再替换一次会变成双重编码（误报）。
- **中兴 MC8020 / MC888 的开发者选项登录**：脱敏后的 A 删掉了这一节，脱敏前的原文有（新的 `LD`、同一套密码算法、不带 `AD`），驱动与原文一致。
- **通则康威的 AES 传输加密**：规范只有算法和测试向量，没有运营商固件的真实密钥，无法实现；驱动注释如实说明。
- **广和通的载波聚合、OpenWrt 的流量计数**：资料只有指令名，没有应答格式，不猜。
- **「驱动写后没有回读」**：回读在各驱动的写方法里（`settleBandLock` 等），误报。

没有发现「只写纯函数、不接传输层」或故意省略登录步骤的残留：七个驱动的登录、读取、写入和注销都经传输层发出，并有对应的模拟路由器测试。

### 17.4 短信

| 品牌 | 资料里的短信接口 | 烽燧的实现 |
| :--- | :--- | :--- |
| 华为 HiLink | 完整（协议规范 3.8） | 读取、发送、标为已读、删除、计数 |
| 中兴 goform | A 只有未读数等状态字段，没有列表 / 发送 / 删除；B 没有 | 无 |
| 中兴 zWRT | 两份都没有 | 无 |
| 品速、通则康威、烽火、鲲鹏无限 | 两份都没有 | 无 |
| OpenWrt | B 只提到 `sms_tool` 的名字，没有指令与编码 | 无 |

两份资料都没有给出其他品牌可以照着实现的短信接口，所以这一版没有可补的缺口。其他品牌上短信读取标为「此型号不提供」，写入由闸门拒绝。接入时在 `RouterBackend` 增加短信动词，由 `SmsService` 调用；`HilinkBackend` 用现有的 `sms/protocol.ts`，驱动品牌各自实现。

### 17.5 已知限制

1. 七个驱动都没有在真机上运行过。写入默认关闭、逐项同意、只发一次、写后回读，是为了让第一次真机运行出错时损失最小。
2. 其他品牌没有已连接设备、路由器设置、访问控制、短信、重拨和移动数据；自愈的自动重拨在这些品牌上不起作用（锁定回滚有）。
3. OpenWrt 的「重启」重启的是蜂窝模组，不是整台路由器；流量计数、广和通的载波聚合没有读。
4. 品牌识别依赖每个品牌的特征请求；固件改了登录页的品牌认不出，需要手动选择。
5. `docs/dev/device-notes.md` 是接口资料里的型号汇总，不是实测结果；其中 D-Link / TP-Link 一节当时没有对应的实现（v1.9.0 第 7 步实现了其中有公开接口记录的型号，见 [`sources.md`](sources.md) 18.10）。

## 19. 统一的会话层与后端（2026-11-12，v1.9.0）

### 19.1 为什么改

到第 6 步为止，烽燧对华为和其他品牌各有一套路径：两个会话客户端（`HuaweiCpeClient`、`DriverCpeClient`）各自实现了互斥、限时、让位、熔断和 `finally` 注销；调度器里有一组 HiLink 的读写（`executeRead`、`executeControl`），旁边又有一组驱动的读写（`executeDriverTelemetryRead` 等七个）；`RouterBackend` 有两个实现（`HilinkBackend`、`DriverBackend`），每个动词的排队、闸门、审计各写一遍。新能力要写两遍，新品牌要懂两套。主人的要求是把架构做到最好，不为「不碰已验证的代码」保留平行的路径；H168-383 的约束只是发给路由器的请求逐字节不变，这由请求序列比对证明，和代码怎样组织无关。

### 19.2 现在的分层

```mermaid
flowchart TD
    E["入口：控制台 · REST · SSE · MCP · Telegram · 自愈"] --> R["共用的规则：入参校验（control-input）· 写闸门（device-access）· 审计（audit-log）"]
    R --> S["不分品牌的服务：CpeMonitor · CpeControlService · SmsService · 告警 · 自愈 · 时序"]
    S --> B["RouterBackend 动词，唯一实现 SessionBackend<br/>只管排队、闸门、审计、读取记录；不知道品牌"]
    B --> Q["MutexSessionScheduler：一条读路径 read · 一条写路径 control / refuse<br/>持有当前连接 RouterConnection"]
    Q --> C["SessionClient（session-client.ts）：互斥 · 限时 · 让位 · 只交一次密码 · 熔断 · finally 注销"]
    C --> D1["华为驱动 drivers/huawei/<br/>driver：HilinkRouterSession · huaweiDriver<br/>requests · band-lock · access-control · sms：H168-383 的已验证序列"]
    C --> D2["其他品牌 drivers/adapter.ts<br/>DriverRouterSession 套在各自驱动的 DriverSession 上"]
    D2 --> P2["各品牌驱动：zte/（goform · zwrt）· pinsu · tozed · fiberhome · nradio · dlink/ · tplink/ · openwrt"]
    D1 --> K["协议部件 protocols/：hilink/（client · auth · crypto · xml · parsers · generic-writes · access-control · sms）<br/>ubus · at/（common · quectel · fibocom · sms）<br/>共用：transport · values · readings · ussd"]
    P2 --> K
```

| 层 | 文件 | 只做什么 |
| :--- | :--- | :--- |
| 后端 | `src/router-backend.ts` | `RouterBackend` 的每个动词：入队前的检查交给品牌的 `RouterDriver`，读取包在 `readSection` 里记录可用与否，写入经 `control` 排队过闸门。文件里不出现任何品牌名（`test/router-backend.test.ts` 检查） |
| 会话层 | `src/router-session.ts` | `RouterSession`：一次会话里对路由器的全部读写；`RouterDriver`：品牌在会话之外的事实（实现了哪些写入、哪些读取值得开会话、入队前的检查、免登录的未读数） |
| 连接 | `src/drivers/connection.ts` | 唯一一处按品牌挑选会话客户端和会话对象：调度器持有的当前连接、控制台的测试连接都由它用连接设置建出；华为的客户端和它的登录记忆只在华为的连接里（19.6） |
| 调度器 | `src/scheduler.ts` | 队列、避让、熔断、写闸门、读取与写入记录；所有品牌同一条读路径和写路径 |
| 会话客户端 | `src/session-client.ts` | 铁律四、五只实现一次；品牌只提供 `SessionProtocol`（登录前检查、一次登录、注销，以及「有人在线」的登录应答能否再试） |
| 品牌 | `src/drivers/huawei/`、`src/drivers/adapter.ts` 与各驱动（中兴的两套接口在 `src/drivers/zte/`） | 发什么：华为是 H168-383 的已验证序列与其他 HiLink 型号的通用写入；其他品牌由适配层把各自驱动的精简会话变成同样的快照与锁定状态 |
| 协议部件 | `src/protocols/` | 怎样和一种接口对话，不含只对某个品牌或型号成立的事实：HiLink 的会话、登录、报文与按接口资料写的通用请求（`hilink/`），ubus 的 JSON-RPC，移远 / 广和通 / 通用 AT 指令（含 `+COPS`）与模组短信应答的解析；驱动与部件都要用的传输（`transport.ts`）、取值清洗（`values.ts`）、读数的形状（`readings.ts`）和 USSD 的应答（`ussd.ts`）也在这里。部件不引用 `src/drivers/`（19.7） |

### 19.3 不变的东西与证明

- **H168-383 的请求**：每一块搬动后都在严格模拟路由器上跑请求序列比对（`~/.cpe-dash-multimodel/reviews/phase-0-tools/seq-harness.ts` 与 `phase-1-tools/wire-record.ts`，导出改动前的提交逐一对照）：请求序列 15384 字节、报文记录 4712 字节，五次比对全部相同。测试连接（含输错密码的那次）在比对范围内。
- **其他品牌的请求**：没有变化，由各驱动的模拟路由器测试守着（它们逐条检查发出的请求）。
- **全部测试**：每个提交都通过 `npm run check`（单元测试、覆盖率、浏览器测试、密钥扫描）。

### 19.4 顺带修掉的问题

1. 其他品牌的「测试连接」用的临时客户端没有登记，守护进程停止时不会中断它、等它注销（华为的一直登记着）。合并成一条路径后两者一样。
2. OpenWrt 的登录在拿到会话令牌后还会读模组信息；这时会话超时或被停止，客户端丢掉了登录正要返回的会话，`finally` 无从注销，令牌留在路由器上直到过期。现在注销前先限时等登录收尾，拿到会话就注销（`test/driver-runtime.test.ts`）。
3. OpenWrt 的 JSON-RPC 错误码写成了 `rpc--32601`（多一个负号），与 zWRT 的 `rpc-32601` 不一致；共用 ubus 部件后统一，路由器自己的错误文字也不再进错误信息。
4. 一个品牌所有接口写法都没有的写入，在本次运行还没看到型号时也直接拒绝，不再先开一个会话确认型号再拒绝。

### 19.5 以后怎么加

- **新品牌**：在 `src/drivers/` 写它的 `DriverProtocol`（免登录识别、登录前检查、一次登录、注销）与 `DriverSession`（一个文件；有两套接口的品牌像中兴那样建自己的目录，两套接口共用的部件放在里面），用得上的协议部件从 `src/protocols/` 直接组合，它的接口是别的品牌也会用的一种（像 ubus、AT 指令）就先把这种接口写成协议部件；在 `src/router-family.ts` 加它的事实，在 `src/drivers/brands.ts` 注册。不需要碰后端、调度器、连接工厂或服务。
- **新能力**：先在能力登记表 `src/features.ts` 登记这项功能（19.8），再在 `RouterBackend` 与 `RouterSession` 各加一个动词，在 `SessionBackend` 里写一行排队与闸门；在有记录的品牌的会话里实现（其他品牌的驱动加一个可选方法，由适配层调用）。
- **新协议部件**：两个以上驱动用到、又不含品牌事实的部分，放进 `src/protocols/`。部件要用的东西只从 `src/protocols/` 和 `src/` 顶层拿，不从 `src/drivers/` 拿（`test/router-backend.test.ts` 检查）。

### 19.6 连接设置、HiLink 与中兴各归其位（2026-11-13）

第 19.2 节的分层定下以后，还有三处没有照它摆好。这一轮只搬不改：行为不变，H168-383 的请求序列与报文记录每搬一块比对一次（方法见 19.3）。

**调度器拿到的是连接设置。** 此前调度器的构造参数是一个 `HuaweiCpeClient`，当作「连接设置」来读：其他品牌的客户端用它身上的地址、账号、密码建出来，华为自己的登录记忆（上次的登录方式、路由器是否给加密密钥签名、是不是未验证型号）也挂在它身上，连的是别的品牌时也一样。现在：

- 调度器接收 `ConnectionOptions`（地址、账号、密码、请求怎样发出）加品牌，由 [`src/drivers/connection.ts`](../../src/drivers/connection.ts) 的 `routerConnection` 建出这个品牌的连接。华为的客户端只在华为的连接里，和其他品牌的客户端对等。
- 连接自己说它对路由器的登录知道什么（`knownLogin`，照旧存进 `state.json`），启动时接上存下的（`rememberLogin`）；登录不需要记忆的品牌什么都不记。「是不是未验证型号」不再抄给客户端，登录时直接问写闸门（`RouterSessionContext.device`）。
- 同品牌改凭据或地址，在原连接上更新（新凭据清掉旧的熔断，会话计数接着算）；换品牌换一个连接，并且只在两次会话之间换：`reset-breaker` 那条路径以前是当场换，现在和保存连接一样排进队列，正在进行的会话先结束并注销。
- 换了品牌就是换了路由器：华为的登录记忆不再留到别的品牌之后。
- 测试的初始化统一用 `test/helpers/connection.ts` 的 `mockConnection`。

**华为的文件：先定去处，再搬。** 判断的办法是问这段代码「对任何一台 HiLink 路由器都成立，还是只因为在 H168-383 上验证过才成立」。前者是协议，进 `src/protocols/hilink/`；后者是品牌的事实，进 `src/drivers/huawei/`；每个品牌都要用的类型与规则留在 `src/` 顶层。不留转发用的旧文件。

| 现在的文件 | 去处 | 理由 |
| :--- | :--- | :--- |
| `src/cpe-client.ts` | `src/protocols/hilink/client.ts`；`CpeEncryptionUnavailableError` 到 `src/session-errors.ts` | 会话、Cookie 与令牌轮换、加密通道、登录与注销、免登录读取，任何 HiLink 路由器都这样对话；「没有加密通道」这个错误，调度器和「此型号不提供」的判断都要认 |
| `src/cpe-auth.ts` | `src/protocols/hilink/auth.ts`；`LOGIN_UNCONFIRMED_CODE` 到 `src/session-errors.ts` | 登录方式的选择是协议的一部分；「应答无法判断」这个代码各品牌的登录都在用 |
| `src/crypto.ts` | `src/protocols/hilink/crypto.ts`；`timingSafeEqualString` 到 `src/constant-time.ts` | Curve25519、SCRAM、AES-GCM 与网页的转义都是 HiLink 的；常量时间比对 Telegram 机器人也用 |
| `src/xml.ts` | `src/protocols/hilink/xml.ts` | HiLink 的请求与应答外壳（`<request>`、`<error><code>`、转义、日期）；鲲鹏无限有几个接口用同一种外壳，它的驱动引用这个部件 |
| `src/parsers.ts` | 解析函数到 `src/protocols/hilink/parsers.ts`；射频、载波、邻区、终端条目的类型到 `src/cpe-domain.ts` | 应答的格式属于协议；这些类型是每个品牌的读数都要转成的形状 |
| `src/generic-writes.ts` | `src/protocols/hilink/generic-writes.ts`；`newWriteCheck`、`settleCheck` 到 `src/device-access.ts` | 按接口资料写的通用请求，按路由器自己报告的字段走，没有只在 H168-383 上成立的事实；写入核对怎么记各品牌共用 |
| `src/sms/codec.ts` | `src/protocols/hilink/sms.ts` | 短信条数与单条短信的报文解析；它转出的文本模式与验证码函数不再转出，引用方直接引用 `sms/text-mode.ts`、`sms/otp.ts` |
| `src/access-control.ts` | 报文的解析与拼法到 `src/protocols/hilink/access-control.ts`；读写序列到 `src/drivers/huawei/access-control.ts`；类型与「这次改动不能拦哪些设备」留在原处 | 格式属于协议；「读设备、读现状、规划、写、回读」这套序列只在 H168-383 上验证过；类型与受保护设备的算法不分品牌 |
| `src/sms/protocol.ts` | 请求序列到 `src/drivers/huawei/sms.ts`；发送前的检查（收件人、正文、分段上限）到 `src/sms/submission.ts` | 文件里有 H168-383 的加密列表与发送，也有未验证型号的明文写入，两者共用状态轮询与编号清洗，拆开要互相引用，按含有 H168-383 的事实整体归驱动；发送前的检查各品牌共用 |
| `src/band-lock.ts` | `src/drivers/huawei/band-lock.ts`；ECI / NCI 的拆分到 `src/rf-math.ts` | `net-mode` 与 `lock-freq` 的载荷是在 H168-383 上验证的写法；小区标识的拆分是 3GPP 的算术 |
| `src/cpe-domain.ts` | 请求序列到 `src/drivers/huawei/requests.ts`；快照与指令的类型、锁定核对、「此型号不提供」的判断留在原处 | 读哪些接口、按什么顺序、写什么，是 H168-383 验证下来的（未验证型号的宽容读法是同一批请求）；类型与核对每个品牌都用 |
| `src/drivers/huawei.ts` | `src/drivers/huawei/driver.ts` | 华为的会话对象与 `RouterDriver` |

留在原处的：`src/device-profile.ts`（识别探测要读的接口清单；零依赖，控制台与在线演示同一实现）、`src/endpoint-discovery.ts`（智能体的只读探查；零依赖）、`src/rf-bounds.ts`（锁定边界，前后端共用）。调度器仍然认一个 HiLink 的错误类型（`CpeLoginMethodError`：登录方式定不下来，密码没有发出），和其他品牌的 `DriverLoginMethodError` 并排判断；搬移时没有动，随后合成了一个（19.7）。

**中兴与 `+COPS`。** `src/drivers/cellular.ts` 里混着三样东西，按它们各自是什么分开：

| `src/drivers/` 里现在的 | 去处 | 理由 |
| :--- | :--- | :--- |
| `cellular.ts` 的 `parseCops`、`parseCopsScan`、`CopsState`、`operatorRatOf`、`operatorActOf`、`operatorName`、`operatorChoice`、`MAX_SCAN_ROWS`、`MAX_SCAN_CHARS` | `src/protocols/at/common.ts` | 3GPP TS 27.007 第 7.3 节：`+COPS` 的当前选择、搜网结果的一行、接入技术的编号。模组、中兴两套接口和华为的搜网结果都按它读 |
| `cellular.ts` 的中兴部分：网络制式的名字、搜网结果与注册进度、接入点配置档、地址类型与鉴权的名字、卡槽编号、流量上限的写法、USSD 的应答 | `src/drivers/zte/cellular.ts` | 只有中兴的两套接口用 |
| `sms.ts` 的中兴部分：短信列表、条数、时间、编号列表、指令状态 | `src/drivers/zte/sms.ts` | 同上 |
| `zte-goform.ts`、`zte-zwrt.ts` | `src/drivers/zte/goform.ts`、`src/drivers/zte/zwrt.ts` | 一个品牌的两套接口和它们共用的部件放在一起 |
| `cellular.ts` 余下的：较长的应答字段、USSD 的应答文字与等待次数、烽燧自己那份接入点配置档的名字、流量上限的回读、没有可回读内容的写入怎么记 | 留在 `src/drivers/cellular.ts` | 两个以上品牌的驱动在用 |

**搬的时候顺带定下的几件事。**

- `band-lock.ts`、`parsers.ts`、`cpe-domain.ts`、`sms/codec.ts` 原先顺手把 `rf-bounds.ts`、`units.ts`、`sms/text-mode.ts`、`sms/otp.ts` 的东西再转出一遍，引用方从哪边拿的都有。现在每样东西只有一个出处，`test/browser-shared.test.ts` 守着。
- 短信镜像给自己记的条目写时间用 `sms/mirror.ts` 的 `mirrorDate`，不再借 HiLink 请求里的日期格式；两者的写法相同，有测试对照。
- `cpe-domain.ts` 不再引用 HiLink：锁频指令里的网络制式写成三个代码本身（`"00"`、`"03"`、`"08"`）。
- 守线的测试跟着改了：写服务与短信服务不得引用任何协议部件或驱动（`test/router-backend.test.ts`）；烽燧已用的接口清单对照的是 `src/protocols/hilink/` 与 `src/drivers/huawei/` 两个目录（`test/endpoint-discovery.test.ts`）。
- 搬出来才看清的一处：MCP 的 `lock_cell` 在任何品牌上都先用 H168-383 的锁小区载荷检查一遍入参（`src/mcp-core-tools.ts` 引用 `drivers/huawei/requests.ts` 的 `prepareCellLockPayload`），REST 没有这一步。这是原有行为，搬移时没有动，随后改掉了（19.7）。

**证明。** 五个改动代码的提交（调度器、先把共用的部分拿出来、协议、华为驱动、中兴与 `+COPS`）之后各比对一次，请求序列 15384 字节、报文记录 4712 字节，全部与 `863249d` 逐字节相同。比对工具的导入路径跟着改过，改完先在基准上重跑，输出不变。

### 19.7 搬完以后收的四处（2026-11-14）

19.6 搬的时候看见四处没有照分层摆好的地方，当时只记下来。主人看过以后一并改掉；前两处改了行为，各有单独的提交和 CHANGELOG 条目，后两处只搬不改。

1. **入口问的是路由器自己品牌的检查。** MCP 的 `lock_cell` 先拿 H168-383 的锁小区载荷检查入参，不管连的是哪个品牌：H168-383 没有的频段（LTE B2、B34、B39 等）在其他品牌上被这个工具拒绝，控制台却能锁。现在 `RouterBackend` 多一个 `checkCellLock`（就是 `lockCell` 入队前做的那一步，单独拿出来，不发任何请求），MCP 先问它，再做自己那条「只能锁已经观测到的小区」的规则。H168-383 上顺序和结果都不变：先是它自己的边界，再是有没有观测到。
2. **登录方式定不下来，只有一个错误类型。** [`src/session-errors.ts`](../../src/session-errors.ts) 的 `LoginMethodError`：密码没有发出，带上路由器拒绝时给的代码（没有就是 `null`）和「这是不是它以前登录成功过的方式」。HiLink 的 `CpeLoginMethodError` 与各驱动的 `DriverLoginMethodError` 都继承它，调度器只认这一个，不再引用任何协议部件。合并之前先修了一处不一致：其他品牌的登录方式定不下来时，「测试连接」报的是「连不上路由器」，后台轮询却把它当作「路由器有应答」；现在测试连接同样报 `unsupported_login`，控制台对其他品牌有自己的说明（请核对品牌或改成自动识别），不再出现 HiLink 的 `password_type` 与 SCRAM。
3. **写后回读只有一个记法。** 驱动里的 `settleSetting` 与 `src/device-access.ts` 的 `settleCheck` 做的是同一件事（一致、不一致、读不到），留下 `settleCheck`。
4. **驱动引用协议部件，协议部件不引用驱动。** AT、ubus 和 HiLink 的部件原先从 `src/drivers/` 拿传输、取值清洗、读数的类型和 USSD 的几个函数，两个目录互相引用。这些是两边都要用的底层部件，搬到协议部件这一侧：

| 原来在 `src/drivers/` | 现在 | 是什么 |
| :--- | :--- | :--- |
| `transport.ts` | `src/protocols/transport.ts` | 只到路由器本机地址的 HTTP、响应上限、Cookie |
| `values.ts` | `src/protocols/values.ts` | 取值清洗：路由器报的文字、数字、频段、PCI、信号读数，各自有界，读不出就是 `null` |
| `types.ts` 里的 `DriverCell`、`DriverCarrier`、`DriverNeighbour`、`DriverTraffic`、`CellLockState`、`DriverNetworkMode`、`DriverRat`、`ServingMode`、`SubcarrierSpacingKhz`，`snapshot.ts` 的 `emptyCell` | `src/protocols/readings.ts` | 读数的形状：小区、载波、邻区、流量计数、读回来的小区锁定、网络制式的名字。`types.ts` 留下驱动会话的契约（`DriverSession` 与它的可选部件、遥测、锁定状态、锁定目标） |
| `cellular.ts` 的 `ussdText`、`USSD_POLLS`、`USSD_POLL_MS`、`emptyUssd` | `src/protocols/ussd.ts` | USSD 的应答文字、等待次数、空应答；HiLink 的通用请求和中兴的驱动都用 |
| `sms.ts` 的 `SmsSegment` | `src/protocols/at/sms.ts` | `AT+CMGL=4` 列出的一段短信；拼成整条仍在 `drivers/sms.ts` |

守线的测试加了两条（`test/router-backend.test.ts`）：`src/protocols/` 下没有文件引用 `src/drivers/`；驱动以上的代码（入口、服务、后端、调度器）不引用任何驱动或协议部件，只有调度器引用连接工厂 `drivers/connection.ts` 和品牌识别 `drivers/detect.ts`（只引用类型的不算，`src/index.ts` 是对外的导出）。

**证明。** 五个改动代码的提交之后各比对一次，请求序列 15384 字节、报文记录 4712 字节，与 `863249d` 逐字节相同。

### 19.8 一份能力登记表（2026-11-14）

「一项功能是什么」原先散在六个文件里，名单各写一遍，再靠测试对齐：

| 名单 | 在哪 | 说的是什么 |
| :--- | :--- | :--- |
| `DEVICE_FEATURES` | `device-profile.ts` | 功能名单 |
| `CONTROL_FEATURES`、`WRITE_FEATURES`、`READ_SECTIONS` | `device-access.ts` | 每个写操作归哪项功能、控制台列写入的顺序、读取分区 |
| `STATUS_READ_FEATURES`、`CELLULAR_WRITE_FEATURES`、`FAMILY_WRITE_FEATURES`、`READ_FEATURE_SECTIONS` | `router-family.ts` | 状态读数、蜂窝设置、某个品牌实现了的写入、读取功能在哪个分区读（设备报告里还有一份） |
| `MODULES`、`READ_FEATURES` | `device-catalog.ts` | 「支持的设备」表的列、列里的功能和叫法、哪些是读取 |
| `EXPERIMENTAL_FEATURES`、`experimentalEvidence` | `device-profile.ts` | 华为的通用写入（与 `ROUTER_FAMILY_FACTS.huawei.writes` 是同一份名单）和它们在未验证型号上的能力依据（写在函数里） |
| `AGENT_TEST_FEATURES` | `agent-test.ts` | 一键 AI 智能体测试覆盖的写入 |

驱动的适配层里还有一份蜂窝设置名单。加一项功能要改五六处，漏一处要等测试才发现。

**登记表。** [`src/features.ts`](../../src/features.ts)，零依赖，守护进程、控制台和在线演示共用。一项功能一条记录，键就是功能名（与 `VERIFIED_FEATURES`、设备报告的 `checks`、控制台的开关同名）：

| 字段 | 哪类功能有 | 写什么 | 取代 |
| :--- | :--- | :--- | :--- |
| `access` | 全部 | `read` 或 `write` | `READ_FEATURES`、`WRITE_FEATURES` |
| `column` | 全部 | 在「支持的设备」表的哪一列；列的中英文名在同一个文件的列清单里 | `MODULES` 的列与 `features` |
| `part` | 一列有几项功能时 | 表下的说明里怎样称呼这一项（中英） | `MODULES` 的 `parts` |
| `read` | 读取 | 在哪个读取分区的会话里读（`READ_SECTIONS` 之一，分区清单也在这个文件里），或 `status`：5 秒轮询顺带读的路由器状态 | `READ_FEATURE_SECTIONS`、`STATUS_READ_FEATURES` |
| `actions` | 写入 | 归到它名下的写操作，也包括烽燧自己发起的那些（自动解锁、自动重拨、断网后改回原样）；关掉这项功能就关掉它们 | `CONTROL_FEATURES`（由这里反推出来） |
| `cellular` | 写入 | 蜂窝设置：H168-383 验证之后才加的，已验证的几项登记在 `VERIFIED_FEATURES`，其余和别的型号一样按实验性写入处理 | `CELLULAR_WRITE_FEATURES` |
| `agentTest` | 写入 | 一键 AI 智能体测试覆盖它 | `AGENT_TEST_FEATURES` |

功能名单、写入、状态读数、蜂窝设置、写操作到功能的对应、表的列，都由这张表算出来。记录的先后就是表的列序：同一列的功能挨在一起，列按表里的顺序排，设备报告的 `checks`、控制台「烽燧设置 → 设备」的功能和实验开关、MCP `set_experimental_write` 的取值都按它列。原先功能名单和写入清单各有一个顺序（短信写入、SIM 卡和飞行模式的位置两边不同），现在只有一个。

**能力依据分在三处，各说各的事。**

1. 功能是什么：登记表。
2. 品牌实现了什么：[`src/router-family.ts`](../../src/router-family.ts) 每个品牌（和品牌下的接口写法 `variants`）一份 `reads`、`writes`，只能写登记表里的名字；`reads` 写的是读取功能的名字（`smsRead`），不再写分区名（`sms`），分区由登记表的 `read` 查出。品牌实现了的写入总表 `FAMILY_WRITE_FEATURES` 由各品牌的 `writes` 算出。
   未验证的 HiLink 型号上，通用写入还要识别探测先看到写后回读要读的接口：这是华为这个品牌的事实，写在 `ROUTER_FAMILY_FACTS.huawei.probe`，每项通用写入一条（哪些接口要有应答、应答要带哪些标签，或者几个接口有一个应答就行，要不要读到 LTE 频段），[`src/device-profile.ts`](../../src/device-profile.ts) 的 `experimentalEvidence` 照着判断。写闸门问的是「这个品牌的事实给这项写入写了探测依据没有」，不再问「是不是驱动品牌」。原先的 `EXPERIMENTAL_FEATURES` 去掉了：它和华为的 `writes` 是同一份名单。
3. 谁在真机上验证了什么、哪个型号有什么差别：`VERIFIED_FIRMWARE`、`VERIFIED_FEATURES`、`UNSUPPORTED_FEATURES`（`firmware.ts`），型号清单 `DEVICE_CATALOG` 与型号事实 `MODEL_FACTS`（`device-catalog.ts`）留在原处，只引用登记表里的名字。

设备报告里每项 `checks` 的依据也由记录定：`read` 是分区的看分区的读取状态，是 `status` 的看最近一次轮询有没有带上，写入看写入记录里这项功能最近一次的回读。

**谁从登记表取。** 写闸门（`device-access.ts`：写操作所属的功能、每项写入的状态、读取分区）、「支持的设备」表的生成器与控制台里这台路由器的那一行（`device-catalog.ts`：列、列里的功能和叫法、读还是写）、设备报告的 `checks`、控制台「烽燧设置 → 设备」（功能列表与实验开关）、实验开关本身（`experimental-switch.ts`，MCP 的取值）、智能体测试（`agent-test.ts`）、驱动的适配层（蜂窝设置名单）。控制台给每项功能显示的名字仍在控制台的中英词典里：界面文字只有那一个出处。词典的键就是 `feature_` 加功能名（`feature_networkMode`），控制台用 `featureKey()` 拼出来，不再有一张对应表（主人 2026-11-14 的意见，在 6f 里改）；加功能时只补这两句，漏了类型检查不过。

**加一项功能**，现在改这几处：登记表一条；实现它的品牌（事实里列上名字，驱动或会话对象里实现；华为的通用写入再加一条 `probe`）；控制台的两句名字。其余名单都跟着变。守线的测试在 `test/features.test.ts`：每项功能恰好在一列里，同一列的挨着、列按表序；一列有几项功能时每项都有叫法，只有一项的没有；每项写入至少有一个写操作，一个写操作只归一项功能；读取功能写明在哪里读，一个分区最多归一项读取功能；各品牌与接口写法的 `reads` 只列读取功能、`writes` 只列写入功能；`VERIFIED_FEATURES`、`UNSUPPORTED_FEATURES`、`MODEL_FACTS` 只用登记表里的名字；华为的 `probe` 恰好覆盖它的 `writes`，规则里的接口都在识别探测的清单里。

**不变的东西。** 生成的文档（`npm run docs:sync -- --check`）逐字不变；H168-383 发给路由器的请求逐字节不变：改动代码的每个提交之后都比对了请求序列与报文记录（方法见 19.3），15384 与 4712 字节，与 `0afc470` 相同，另外十份复审脚本（测试连接、待机、让位、重定向、MCP 工具清单等）的输出也都相同。变的只有上面说的列序，单独一个提交，写进了 CHANGELOG。

### 19.9 每个读写操作只登记一次（2026-11-14）

一个读写操作（例如「改网络制式」）原先在好几处各写一遍，靠 `contract-manifest`、`api-reference` 这些测试对齐：

| 写在哪 | 写了什么 |
| :--- | :--- |
| `src/http-server.ts` | 路由的两个 `switch`（GET、POST）、读请求的 POST 清单 `READ_ONLY_POSTS`、访问控制的路径 `ACCESS_CONTROL_ROUTES`、只能在控制台做的 `SMS_PURGE_ROUTE`、令牌权限 `permissionForRoute` |
| `src/http-cellular.ts` | 蜂窝设置的路径和处理（又一份路径清单 `CELLULAR_CONTROL_ROUTES`） |
| `src/sms/http-routes.ts` | 短信路由的两个 `switch` 和各自的入参检查 |
| `src/mcp-core-tools.ts`、`mcp-access-tools.ts`、`mcp-cellular-tools.ts`、`sms/mcp-tools.ts` | 工具定义（名字、说明、`inputSchema`），哪些会改动，要什么权限，归哪项功能（`CORE_WRITE_FEATURES`、`CORE_WRITE_ACTIONS`、各自的 `feature`），要哪个读取分区（`TOOL_SECTIONS`） |
| `src/mcp-server.ts` | 未验证型号上给写工具补 `confirm` 的兜底（每个写工具其实都自己带着） |
| `scripts/api-reference.ts` | 「API 参考」的路由：路径、方法、分组、中英说明、示例请求体 |
| `src/notify/telegram-bot.ts` | 三条蜂窝设置指令各自写的功能名和入参检查 |
| `web/src/demo/backend.ts`、`web/src/demo/cellular.ts` | 演示的路由表、入参检查、蜂窝设置路径的又一份清单 |

加一个操作要改七八处；给网络制式加两种取值，MCP 说明、API 参考、Telegram 和控制台的文字各改一遍。

**操作登记。** [`src/operations/`](../../src/operations/registry.ts)，零依赖，守护进程、脚本和在线演示共用。一个操作一条记录，键是操作名（`networkMode`）；同一件事的几种问法（REST 路由、MCP 工具、Telegram 指令）放在同一条记录里：

| 字段 | 写什么 | 谁用 |
| :--- | :--- | :--- |
| `access` | `read` 或 `write`：会不会改动什么（路由器，或烽燧自己的数据） | MCP 与 REST 的 `confirm: true`、什么都不能改的令牌得到的 `READ_ONLY_TOKEN`；REST 的读请求 |
| `actions` | 改动路由器时调度器跑的写操作（`set_network_mode`）。所属功能由能力登记表查出（`CONTROL_FEATURES`），写闸门按每个写操作判断；没有 `actions` 的写操作只改烽燧自己的东西（通讯录、实验开关、熔断） | MCP：未验证型号上工具是否列出、拒绝时报哪项功能；Telegram 的闸门 |
| `section` | 要路由器的哪个读取分区 | MCP：这台路由器没有这一部分时不列出工具 |
| `permission` | 令牌要的权限，`null` 是任何令牌 | `permissionForRoute`、MCP |
| `input` | 入参的第一层检查（见下） | REST（POST 读请求体，GET 读查询串）、MCP（记录没有另写智能体的写法时）、Telegram、演示 |
| `rest` | `method`、`path`；「API 参考」的 `group`、中英 `summary`、`example`（示例请求体）、`needsState`；`consoleOnly`（令牌得到 `403 CONSOLE_ONLY`）、`served`（服务器在分派之前自己处理的：存活检查、事件流、指标）、`maxBodyBytes` | REST 路由表、「API 参考」 |
| `mcp` | `tool`、`title`、`description`、`annotations`、`properties`、`required`；`input`（智能体的参数写法与 REST 不同时，如平铺的安全开关）、`onUnverified`（未验证型号上的写法，如只锁 LTE 的锁频） | MCP 工具定义 |
| `telegram` | 跑这个操作的机器人指令 | 机器人的指令与记录对上 |

记录按「API 参考」的顺序排（按 `rest.group` 分表）。MCP 的工具顺序另有一张表 `MCP_TOOLS`：每个提供者（核心、访问控制、蜂窝设置、短信）列出它的操作，顺序就是 `tools/list` 的顺序。两个顺序不能合成一个：比如 REST 是重启、重拨、安全开关，MCP 是安全开关、重拨、重启，都不能改（对外行为不变）。

同一件事在 REST 和 MCP 上的写法不同的，仍是一条记录，记录里另写智能体的那一种：MCP 的读工具一次调用里读缓存、按要求再读路由器（REST 分成 GET 和刷新两个路由），平铺的安全开关、按 IPv4 找设备的访问控制、单收件人的发短信。一个工具同时做两件事的（`set_wifi_and_antenna`：Wi-Fi 7 和天线）是它自己的一条记录，只有 MCP 这一种问法。控制台自己的路由（`/api/console/*`、`/api/auth/*`、`/api/setup/*`、`/api/i18n/*`）不进登记：它们是控制台的设置，令牌和智能体都不能用，仍在 `src/http-settings.ts`。

**入参的两层检查。** 登记的是第一层：不分品牌的形状与取值范围（`src/control-input.ts`、`src/cellular.ts`、`src/sms/input.ts`），抛 `CpeControlValidationError`，各入口在任何会话之前把它映射成 `VALIDATION_ERROR`。第二层是路由器自己品牌的边界（频段、信道、一次能锁几个小区），由后端在入队前问品牌的 `RouterDriver`；入口要单独用它时经 `RouterBackend` 问（`checkCellLock`，MCP 的 `lock_cell` 在用），不在入口引用品牌的模块（`test/router-backend.test.ts` 守着）。锁频、发短信、天线的同类检查目前只跟着各自的写动词走，登记需要时照 `checkCellLock` 的样子加。MCP 在第一层之前还按 `inputSchema` 校验一次（未知参数、类型），信息与 REST 不同，这是原有行为。

**由登记生成的。**

1. REST 路由表：`方法 路径` 对到操作，`src/http-server.ts` 和 `src/sms/http-routes.ts` 查到操作后先跑它的第一层检查，再调这个操作的处理函数。处理函数按操作名写成一张表，类型要求每个登记了 REST 路由的操作都有一个（`served` 的除外）。没有登记的路径照旧：GET 是 `404`，其他方法 `405`，POST 先读请求体再 `404`，短信下的未知路径不读请求体就 `404`。
2. `permissionForRoute`：登记了的路由用记录的权限；没有登记的（拼错的、子路径、控制台的路由）照原来按前缀判断。
3. MCP 工具定义：名字、标题、说明、提示来自记录；`inputSchema` 是 `{ type: "object", properties, required, additionalProperties: false }`，写操作的工具加上必填的 `confirm`（布尔，放在最后；记录自己写了 `confirm` 的，按它的说明和位置），所以没有一个写工具缺它，`mcp-server.ts` 里那段兜底删掉。服务器从记录拿「是否改动」、权限、写闸门（`actions`）和读取分区；提供者只管它现在提供哪些工具（访问控制写入、短信分级、智能体测试这些运行时开关）、额外的可用条件（蜂窝设置写入只在烽燧实现了的路由器上列出）、处理函数、资源和说明。
4. 「API 参考」的接口表（`scripts/api-reference.ts`：事件和错误码的说明仍写在那里）。
5. 在线演示的路由：演示的处理函数也是一张按操作名的表，类型要求每个登记了的 REST 路由都有（事件流与指标除外）；入参用同一份第一层检查。
6. Telegram：`/netmode`、`/airplane`、`/ussd` 与短信的回复、标为已读、删除用记录的第一层检查和 `actions` 判断闸门；文案仍是人写的。

**加一个操作**，之前要改：REST 的路由与入参（`http-server.ts` 或 `http-cellular.ts`、`sms/http-routes.ts`，权限不在 `/api/control/` 下的还有 `permissionForRoute`）、MCP 工具的定义与功能对应（四个提供者之一）、`scripts/api-reference.ts`、演示的路由、Telegram（有指令的）、`docs/dev/api.md`。之后：登记一条记录；在它出现的每个入口写处理函数（类型检查会指出缺哪个）；`docs/dev/api.md`。

**对外行为一个字节都不变。** REST 的路径、方法、状态码、错误码、响应体，MCP 的工具名、说明、`inputSchema` 与工具顺序，指南生成的块（`npm run docs:sync -- --check`）都逐字一致：先写一个「改之前的快照」测试（每个路径与方法要的权限、守护进程对每个路径与方法的应答、三种路由器上的 MCP 工具清单、API 参考的三个块），改完仍然通过，再换成从登记生成的检查。H168-383 的请求逐字节不变，由请求序列比对证明（方法见 19.3）。

**文件。** [`src/operations/record.ts`](../../src/operations/record.ts) 是记录的形状；六个部分各一个文件：`reads.ts`（读取与刷新，含访问控制和蜂窝设置的读取：它们在「API 参考」的读取表里）、`router.ts`（路由器控制）、`cellular-settings.ts`、`access.ts`、`sms.ts`、`daemon.ts`（熔断、存活检查、事件流、指标，以及只给智能体的测试工具）；[`src/operations/registry.ts`](../../src/operations/registry.ts) 把它们合在一起，给出 `MCP_TOOLS`、各种查找（`restOperation`、`apiOperation`、`smsOperation`、`toolOperation`）、`permissionForRoute`、生成的工具定义，以及入口处理函数表的类型（`OperationHandlers`、`ToolHandlers`）和执行它们的 `runOperation`、`runTool`。处理函数仍在各入口：`src/http-server.ts`、`src/http-cellular.ts`、`src/sms/http-routes.ts`、四个 MCP 提供者、`web/src/demo/backend.ts` 与 `web/src/demo/cellular.ts`。登记零依赖，在线演示也加载它，所以每个操作的 MCP 说明和「API 参考」的中英说明进了演示：演示合计由 220.0 KiB 到 234.4 KiB，上限由 226 调到 240 KiB；控制台不加载登记，体积不变。

**搬的时候发现的不一致。** 按 bug 修的，各自一个提交、写进了 CHANGELOG：

1. 在线演示的锁频读请求体里的 `networkMode`，在其他品牌的演示路由器上顺带改网络制式；守护进程的 REST 路由和 MCP 工具都不收这个字段（`aff66a3`）。
2. 演示的短信路由有自己的一份字段检查，和守护进程的已经走样：`null` 被拒绝（守护进程当作没给），名单里超过 128 个字符的条目被接受（守护进程拒绝）；现在用守护进程的 `src/sms/input.ts`（`5187614`）。
3. 演示读历史窗口的查询串时，同一个键给了两次取第一个，守护进程取最后一个；改用登记的检查后和守护进程一样（`23566e5`）。

另外几处写法不同、但对外没有区别，合成一份时没有改行为：MCP 的 `lock_cell` 原先不接受 `pci: null`、REST 接受，现在用同一个检查，MCP 的 `inputSchema` 本来就先拒绝 `null`；Telegram 的 `/netmode` 原先用 `isNetworkMode` 判断按钮，现在用登记的检查，结果相同。对外有区别、当时按要求没有改的两处，主人看过后同意改，见下面的收尾。

**证明。** 「改之前的快照」测试（`test/operations-snapshot.test.ts`，`44971de`）在每个改动代码的提交之后都通过：每个路径与方法要的权限、守护进程对每个路径与方法（空对象、不是 JSON 的请求体）的应答、三种路由器（H168-383、未验证的 HiLink 型号、中兴）上的 MCP 工具清单、说明、按名字调用的应答，以及「API 参考」的三个块，逐字节相同；之后换成从登记生成的检查（`test/operations.test.ts`：每个提供者列出的正是登记里它那张表的定义、「API 参考」的路由正是登记的路由；`contract-manifest`、`api-reference` 两个测试从登记取清单）。改动代码的每个提交之后都跑了请求序列比对（方法见 19.3），请求序列 15384 字节、报文记录 4712 字节，另外十份复审脚本（测试连接、待机、让位、重定向、MCP 工具清单等）的输出，都与 `0afc470` 相同。

**收尾（2026-11-14，主人同意的五条建议）。** 登记定型以后接着做了四条，第五条（演示直接用守护进程的处理函数表）依赖 6g，写进了 6g 的提示词：

1. **REST 的写操作一律要 `confirm: true`。** 原先只有蜂窝设置、重启、重拨和设备上网管理要，锁频、锁小区、解锁、安全开关、Wi-Fi 7、天线、移动数据、熔断重置和短信、通讯录的写入都不要。现在登记的 `runOperation` 在入参检查之前统一检查：记录的 `access` 是 `write` 而请求体没有 `confirm: true`，就返回 `400 VALIDATION_ERROR`（`POST <路径> requires explicit { confirm: true }`），什么都不做；守护进程的路由、短信路由和在线演示都走它，演示里各自那份检查删掉了。控制台的客户端给每个写操作自动带上。每个写操作在「API 参考」里的示例请求体都带着它，有测试把每个写操作不带它发一遍，路由器什么都没收到。这改了 API：脚本要在写请求里加上它（CHANGELOG 的 `### Upgrading`）。
2. **MCP 的 `set_mobile_data`。** 控制台和 REST 能开关移动数据，智能体不能。`mobileData` 的记录加上 MCP 的问法，核心提供者在 `reconnect_cellular` 后面列出它；`confirm`、权限、写闸门都按记录来。
3. **控制台的 REST 客户端取自登记。** [`src/operations/routes.ts`](../../src/operations/routes.ts) 是每个路由在客户端眼里的样子：方法、路径、是不是写操作。`web/src/core/endpoints.ts` 按操作名调登记了的路由，路径不再写在控制台里（控制台自己的路由除外）。控制台不能把整个登记打包进去（MCP 说明和「API 参考」的文字会让首屏多十几 KiB），所以构建时由 esbuild 插件（`scripts/operation-routes.ts`）把 `routes.ts` 换成它算出来的常量；测试核对这个常量与模块相同，并且打出来的客户端里有每个路径、没有登记里的文字。控制台首屏由 86.0 到 86.7 KiB（路由本身）。拆成「路由」和「文字」两份记录也能做到，但一个操作又要写两处，没有选。
4. **Telegram 的指令菜单取自登记。** 记录的 `telegram` 写明哪些指令跑这个操作：`menu` 的进菜单，`more` 的要带参数、不进菜单（`/send`、`/contact`、`/chat`）。机器人按 `/help` 的分组排菜单：短信、设备（加上它自己的 `/mute`）、蜂窝设置、`/help`。

这几条以后，**加一个读写操作**仍是三处：登记一条记录（REST、MCP、Telegram 的问法都在里面），在它出现的入口写处理函数，`docs/dev/api.md`。控制台用到它时在 `endpoints.ts` 加一个按操作名调用的包装（路径和方法不用写）。

### 19.10 在线演示跑真正的服务（2026-11-14）

#### 评估（动代码之前写）

**现状。** 在线演示（第 9 节）的后端是把守护进程在浏览器里重写了一份：`web/src/demo/` 的 `backend.ts`（REST 与 SSE，1102 行）、`device.ts`（写闸门、实验性写入、设备报告、一键测试，426 行）、`cellular.ts`（蜂窝设置，178 行）、`console.ts`（控制台设置与审计日志，408 行）、`sms-box.ts`（短信与通讯录，412 行），起点是构建时从真守护进程录下的种子（`seed.ts`、`scripts/capture-demo-seed.ts`）。两边靠对照测试（`test/demo-backend*.test.ts` 与 `test/helpers/demo-contract.ts`，约 1450 行）保持一致。每加一项能力都要在演示里再写一遍；6f 搬登记时又查出三处已经走样（19.9）。

**守护进程能不能在浏览器里跑。** 守护进程本来就有一个切口：会话客户端发给路由器的每个请求都经注入的 `fetchImpl`，所有测试、`npm run demo` 和截图都在这里接上模拟路由器（`test/helpers/strict-cpe.ts`、`cpe-family.ts`、`zte-goform-router.ts`，以及 `scripts/demo-router.ts` 布置好的三台演示路由器）。在这个切口以上，服务、后端、调度器、会话客户端、各品牌驱动和协议部件都是普通的 TypeScript，用到的 Node 内置模块逐个看：

| Node 内置 | 谁在用（演示要跑的部分） | 浏览器里用什么 | 对守护进程的代码 |
| :--- | :--- | :--- | :--- |
| `node:crypto` | 调度器、短信镜像、通讯录、状态存储的 `randomUUID`；HiLink 的 SCRAM（PBKDF2、HMAC-SHA256、SHA-256）与加密通道（AES-256-GCM）；中兴的 SHA-256 / MD5；控制台密码的 scrypt、令牌的 SHA-256、`timingSafeEqual`；模拟路由器同样用这些 | **同步**的实现。WebCrypto 只有异步接口，换成它要把协议代码改成异步，H168-383 的请求序列也会跟着动，不值得；而且 MD5 和 scrypt 它都没有。所以演示自带一份只含用到的算法的实现（SHA-256、MD5、HMAC、PBKDF2、AES-256-GCM、scrypt；随机数取自 `crypto.getRandomValues`），与 Node 的结果逐字节对照测试。RSA（只有中兴 zWRT 与烽火的登录用，不在演示里）直接报「演示里没有」 | 不变 |
| `Buffer`（全局） | HiLink 的加解密与 XML 上限、中兴的 base64、短信 PDU、脱敏 | 演示自带一个 `Uint8Array` 上的 `Buffer`，只含用到的方法与编码（utf8、hex、base64、base64url、latin1），同样与 Node 对照测试 | 不变 |
| `node:events` | 调度器、监控、短信服务的 `EventEmitter` | 演示自带一个（`on`、`once`、`off`、`emit` 等） | 不变 |
| `node:async_hooks` | `AsyncLocalStorage`：审计记下的调用方（`runAsActor`）、会话重入检查（`insideSession`） | 浏览器没有能跨 `await` 传下去的上下文（TC39 的 AsyncContext 还没有浏览器实现）。演示的替身只在同步范围内有效：会话重入检查只是防编程错误的保险，对正确的代码没有影响；审计的调用方要在 `await` 之前读到 | 审计的调用方在请求开始时读，不在 `await` 之后读（几处小改，Node 里结果相同） |
| `node:net` | `isIP`（脱敏、访问控制、HiLink 的读法）；`BlockList`（`normalizeCpeUrl` 判断路由器地址是不是局域网地址） | 演示自带 `isIP` 与只含用到的方法的 `BlockList`，与 Node 对照测试 | 不变 |
| `node:fs`、`node:fs/promises`、`node:path`、`node:url` | 加密存储（`state.json`、短信镜像、通讯录、审计日志、控制台设置）、`i18n.ts` 读 `locales/`、`config.ts` 读 `.env` | 演示自带一个内存里的文件系统，开机时放进两份词典；存储用不带密钥的 `StorageCipher`（守护进程的测试和工具本来就这样用，明文 JSON），所以浏览器里不跑落盘加密 | 不变 |
| `process`（全局） | `process.pid`（临时文件名）、`process.cwd()`（找 `locales/`） | 演示给一个只有这两样的 `process` | 不变 |
| `node:http`、`node:tls` | HTTP 服务器：监听、Host 白名单、Cookie 会话、CSRF、限流、静态文件、`/mcp`、`/metrics` | 不进演示。演示没有网络传输：控制台的 `fetch` 与 `EventSource` 直接交给页面里的传输层。所以守护进程这边要把**登录之后**的分派从 HTTP 服务器里拆出来（见下） | 拆分，行为不变 |
| `node:dgram`、`node:stream`、`node:perf_hooks`、`node:child_process` | 跨主机的重复守护进程保护、MCP 的 stdio 桥、`/metrics` 的进程读数、维护命令 | 不进演示：都是进程外壳的事 | 服务的装配要从进程外壳里拆出来（见下） |
| `Response`、`Headers`（全局） | 模拟路由器造应答，会话客户端读 `Set-Cookie` | 浏览器按规范把 `new Response()` 里的 `Set-Cookie` 丢掉，HiLink 的会话 Cookie 就丢了。演示自带一个不过滤的 `Response`，只用在页面内部的路由器与守护进程之间 | 不变 |
| `AbortSignal.any` | 传输层与 HiLink 客户端的限时 | Safari 17.4 之前没有；演示在缺的时候补上 | 不变 |

这些替身只在 `build-web.ts --demo` 时由 esbuild 换进去（`node:*` 换成 `web/src/demo/node/` 的模块，`Buffer`、`process`、`Response` 用 `inject`）；控制台和守护进程都不引用它们，测试守着。

**守护进程这边要改的两处（只拆不改，行为不变）。**

1. **登录之后的分派。** `src/http-server.ts` 的 `#buildApiHandlers`、`#dispatchProtectedApi`、`#dispatchSmsApi`、控制台路由（`SettingsHttpRoutes`）的分派、错误到状态码与信封的映射、SSE 的 `hello` 快照、`/api/health` 的应答，都和 `node:http` 绑在同一个类里。拆进一个不引用 `node:http` 的模块：输入是方法、路径、查询串、请求体和调用方（是否脱敏、客户端地址、会话），输出是状态码和应答体。HTTP 服务器在认证之后调用它；演示的传输层直接调用它。`reset-breaker` 里重读 `.env`、换密钥的那一步留给进程（守护进程注入，演示里没有 `.env`）。
2. **服务的装配。** `src/cli.ts` 的 `assembleRuntime` 里，设置、审计、核心、短信、告警、自愈、一键测试、Telegram、通知中心、SSE 总线，以及它们之间的接线（写入的审计、短信恢复与清空的审计、国家代码、行为设置的应用、自愈的锁定看护）是服务；数据目录锁、跨主机保护、MCP、HTTP 监听、进程读数、启动提示是进程外壳。把前者拆成一个模块，两边都用它装配：接线只有一份。SSE 总线只用到应答对象的几个方法，类型收窄到这几个，演示给一个把帧交给 `EventSource` 替身的对象。

**演示自己留下的。** 这些不是守护进程的行为，是演示这个场合要的：

- **登录。** `/api/auth/*`：演示一打开就是登录状态，退出后任何密码都能进（公开的演示没有秘密可守）。HTTP 服务器的认证、CSRF、限流不进演示。
- **演示世界。** `scripts/demo-router.ts` 里的三台路由器（H168-383、未验证的 B535-232、中兴 MU5001）挪到一个不引用 Node 的模块，`npm run demo`、截图、浏览器测试和在线演示共用；家里的节奏（按时刻起伏的用量、突发、随负载下沉的信号，`web/src/demo/world.ts`）喂给这三台路由器，24 小时的历史在开机时写进真正的时序缓冲；每 5 秒走一步，隔一阵来一条验证码短信；重启后路由器离线一会儿（真正的告警引擎会看到）。这些写进路由器一侧，`npm run demo` 也一样有。
- **路由器的密码。** 控制台「烽燧设置 → 路由器」测试连接时，访客不知道演示路由器的密码；传输层把请求里的密码换成演示路由器的。改控制台密码时同理换掉「当前密码」。
- **开机。** 种子原来记的是真守护进程开机后读到的东西；现在页面里跑的就是守护进程，开机时自己读到：布置好通讯录、令牌、Telegram 的聊天，启动服务，等第一轮轮询、型号识别、设备、设置、访问控制、短信同步和邻区扫描都落地（就是 `capture-demo-seed.ts` 等的那些），再启动控制台。开机这段时间路由器不模拟延迟，之后照常。种子与录种子的脚本不再需要。

**体积。** 用 esbuild 量过（压缩后 gzip）：现在的演示后端约 58 KiB；真服务加控制台设置、SSE 总线和三台模拟路由器约 192 KiB，再加 Telegram 机器人约 214 KiB；其中和控制台共用的模块（操作登记、入参检查、能力登记等）约 40 KiB 已经在演示包里。估计演示合计由 235 KiB 到 330–360 KiB。演示的代码按需加载（控制台先画出来，后端的块并行下载），控制台本身（192 KiB 的上限）不受影响。

**做不到或不值得的。**

- **`AsyncLocalStorage` 跨 `await`**：做不到（上表）。代价是审计的调用方要在请求开始时读，守护进程这边改几处；会话重入检查在浏览器里只管同步的嵌套。
- **HTTP 服务器本身**（认证、Cookie、CSRF、Host 白名单、限流、静态文件、MCP、指标）：可以把 `node:http` 也换成替身，让演示连这些一起跑，但要模拟请求与应答流、要在开机时算两次默认强度的 scrypt（浏览器里纯 JS 要一两秒），演示包还要多带 MCP 与进程外壳的代码。这些是传输的事，演示没有网络，不值得。
- **落盘加密**：演示里用不带密钥的存储，不跑 scrypt、HKDF 与 AES-GCM 落盘；加密存储由守护进程的测试守着。
- **RSA**：中兴 zWRT 与烽火的登录用到，它们不在演示里，替身直接报错。
- **只给浏览器测试用的场景**（鲲鹏无限、OpenWrt、让位、熔断、Telegram）：照旧由 `scripts/demo-router.ts` 在 Node 里跑真守护进程，不进在线演示。

**决定。** 照上面做：先拆守护进程的两处（各一个提交，行为不变，请求序列比对证明 H168-383 的请求不变），再加演示的 Node 替身（与 Node 对照测试），再把演示世界挪出来，最后把演示的后端换成真服务、删掉重写的那一份与种子，对照测试换成「演示在 Node 里跑真服务」的测试和一个在无头 Chrome 里打开构建好的演示的浏览器测试（替身只在浏览器里用得上，只有在浏览器里才测得到）。演示的体积上限按量出来的调。

#### 结果（2026-11-14）

照评估做了，提交 `c609d54..4ab2cb3`：

| 提交 | 做了什么 |
| :--- | :--- |
| `1c89ba7` | 登录之后的分派搬进 [`src/http-api.ts`](../../src/http-api.ts)（`FengSuiApi`）：处理函数表、短信与控制台的路由、错误映射、SSE 的 `hello`、存活检查。HTTP 服务器认证之后交给它；`reset-breaker` 重读 `.env` 与换密钥、改密码后撤销其他会话，由进程注入 |
| `316f532` | 服务的装配与接线搬进 [`src/services.ts`](../../src/services.ts)（`assembleServices`）；`cli.ts` 只留进程外壳（数据目录锁、跨主机保护、MCP、HTTP 监听、进程读数、启动提示） |
| `c609d54` | 审计记下的调用方随请求交给 API（`ApiCaller.actor`），在读完请求体、调用处理函数的那一刻设上；控制台自己的路由只有控制台会话能进，审计时直接写明是网页控制台 |
| `4217021` | 收回 `316f532` 里一处不必要的放宽：服务装配里的存储照旧拒绝空密钥 |
| `f82adb9` | SSE 总线只要求请求与应答的几个成员（`SseRequest`、`SseResponse`），不再引用 `node:http` |
| `643739b` | 演示的 Node 替身（`web/src/demo/node/`）与逐项对照测试（`test/demo-node.test.ts`） |
| `4ab2cb3` | 演示改跑真服务：页面运行时 [`web/src/demo/runtime.ts`](../../web/src/demo/runtime.ts)、传输层 [`transport.ts`](../../web/src/demo/transport.ts)、演示世界 [`worlds.ts`](../../web/src/demo/worlds.ts) 与射频模型 [`radio.ts`](../../web/src/demo/radio.ts)；删掉重写的后端、种子与录种子的脚本、三份对照测试 |

**跑真服务的。** 浏览器里跑的是守护进程自己的：设置、审计、核心（调度器、监控、写服务）、`SessionBackend`、会话客户端、华为与中兴的驱动、HiLink 协议部件（SCRAM、ECC、AES-GCM 加密通道）、短信服务与加密镜像、通讯录、告警、自愈、一键测试、Telegram 机器人（接一个离线的 Bot API 替身，和 `npm run demo --telegram` 用的是同一个）、SSE 总线、登录之后的整套 REST 分派，以及测试用的严格模拟路由器。存储照常加密落盘（内存里的文件系统，密钥是页面开机时随机生成的）。

**和评估不一样的三处。**

1. **存储也加密。** 评估打算用不带密钥的存储；状态存储按设计拒绝空密钥（运行状态从不明文落盘），所以演示也给一个密钥，替身补上 HKDF。开机后的 `state.json` 约 17 KB，替身加密一次约 5 ms。
2. **审计的调用方。** 评估说「几处小改」；实际是把调用方随请求交给 API（上表 `c609d54`），控制台路由与一键测试写明是网页控制台。浏览器测试核对锁频、发短信、改密码这三类记录的调用方都是网页控制台。
3. **应答延迟。** 演示世界原来只有 H168-383 模拟应答延迟；页面里开机后三台都加上，`npm run demo`、截图和测试里另外两台仍不延迟（未验证型号的识别探测一慢，有一条测试的时序就变了）。

**演示世界补上的。** 真服务会核对的，演示世界都要在路由器一侧答得出来：锁频段、锁小区和解锁后服务小区跟着变（H168-383 还会报告它收到的频段掩码，原来的严格模拟路由器不改），关掉移动数据就没有流量，天线和 UPnP 开关记得住，重启后 45 秒不在网上，信号与流量按家里的节奏走，页面里发出的短信几秒后有回复。这些都写在路由器一侧，`npm run demo` 也一样有。

**体积。** 演示首屏 93.9 KiB（原来 146.3，服务按需加载）加按需 332.9 KiB，合计 426.8 KiB（原来 235.0）；上限由 240 调到 440 KiB。大头是服务本身（约 236 KiB），其中 Telegram 机器人约 20 KiB、演示里用不到的其他品牌驱动约 22 KiB（驱动注册表静态引用，不为演示另做一张注册表）。控制台本身不变（86.7 + 92.3 / 192 KiB）。浏览器测试会构建演示，所以 `npm run check` 现在也检查演示的上限（原来只在打标签时检查）。

**删掉的。** 4303 行：`web/src/demo/` 的 `backend.ts`、`device.ts`、`cellular.ts`、`console.ts`、`sms-box.ts`、`seed.ts`，`scripts/capture-demo-seed.ts`，`test/demo-backend*.test.ts` 三份与 `test/helpers/demo-contract.ts`。新加的：替身约 1440 行，页面运行时、传输层、世界与射频模型约 1240 行（世界里的三台路由器原来就在 `scripts/demo-router.ts`，那边少了约 400 行），测试约 730 行。`npm run build:demo` 只构建，不再录种子。

**证明。** 每个改动守护进程的提交之后都跑了请求序列比对（方法见 19.3）：请求序列 15384 字节、报文记录 4712 字节和另外十份复审脚本的输出都与 `0afc470` 相同（MCP 工具清单与 `88543bd` 相同）。替身与 Node 逐项对照（`test/demo-node.test.ts`）；页面的后端在 Node 里测（`test/demo-runtime.test.ts`：三台路由器的开机、登录、事件流、锁频与锁小区、移动数据、重启、自动回复）；构建好的演示在无头 Chrome 里测（`test/ui/demo.test.ts`：三台路由器、写闸门与审计的调用方、加密通道上的短信、实验性写入开关、登出再登录）。

**以后加一项能力**，演示不用另外改：守护进程实现了、模拟路由器答得出来（测试本来就要），演示里就有。只有这项能力在真路由器上会改变它在网络上的样子（像锁频改变服务小区），才在演示世界里补上路由器那一侧的反应。


## 22. 暂停连接（2026-11-16）

### 22.1 为什么

有的路由器只允许一个管理会话。中兴 zWRT 上，新的登录会把网页上的人登出（`sources.md` 21.12），烽燧每 5 秒登录读取一次，主人就用不了路由器自己的网页；之前的说明只能叫人先把烽燧停掉。别的品牌上烽燧会让位，但让位要等路由器说出「有人在线」，人得先抢到那个会话。所以给一个明确的开关：在一段时间内，烽燧完全不碰路由器。

### 22.2 放在调度器

暂停放在调度器这一层，因为它是唯一打开路由器会话的地方（第 19 节）：别的层都不用知道暂停，也绕不过去。

| 暂停期间 | 怎样处理 |
| :--- | :--- |
| 读取（5 秒轮询、附近的基站、已连接设备、短信同步、识别） | 跳过，和有人在线时一样返回「没读到」，各接口回缓存 |
| 写入（REST、MCP、Telegram、自愈） | 在任何会话之前拒绝：`ConnectionPausedError`，`409 ROUTER_PAUSED`；暂停开始时已经在排队的，轮到时同样拒绝 |
| 免登录的请求（`state-login`、短信未读数） | 不发：暂停说的是「不向路由器发任何请求」，不只是不登录 |
| 控制台的连接测试、品牌识别、看证书 | 不做，以 `paused` 失败（看证书回「看不了」）。要测先恢复 |
| 正在进行的那一次会话 | 照常结束（包括它的注销），不打断 |

暂停结束（到时间，或主人点恢复）后，烽燧把路由器当作可能换过：先重新确认型号，再接受写入，和从待机回来时一样。

### 22.3 和断网回退、自愈的关系

断网 3 分钟的回退（未验证路由器上的锁定；SIM 卡槽、网络制式、运营商选择、接入点的改动）是烽燧不经人请求就写路由器的唯一场合，暂停了它就写不了。三种做法里选了最不会出意外的一种：**还有看守开着时不能暂停**（`WanSelfHeal.pauseBlock()`，调度器经 `setPauseGuard` 问它）。看守最多开三分钟加重试（路由器从没报告过联网状态的，到三分钟就结束，不写：看不出断没断网，等下去永远结不了），主人等一会儿就能暂停；控制台在这段时间把暂停的控件换成一句说明。**一项写入正在它的会话里时也不能暂停**（调度器自己知道，`pause.blocked` 的 `reason` 是 `write`）：看守是写入生效之后才开的，网络制式、选运营商这类写入要路由器做完才应答（几十秒到几分钟），这段时间里开始的暂停会盖在随后才开的看守上，回退要等暂停结束，超过一小时就放弃了（final-6 在模拟路由器上复现过）。反过来，暂停期间写入都被拒，已经在排队的轮到时也被拒，所以不会有新的看守在暂停里开出来，两者不会同时存在。可选的断网重拨（默认关闭）靠遥测触发，暂停期间没有遥测，自然不动；万一撞上，暂停的拒绝不算一次失败。

没有选「允许暂停、回退等恢复后再算」：那样一次会断网的改动可能被搁置两小时，违背回退的本意。

### 22.4 时长与到点

- 时长是 1–120 分钟的整数（`PAUSE_MAX_MINUTES`），控制台给 15 / 30 / 60 / 120 四档。没有「一直暂停」：烽燧一定会自己回来。暂停中再暂停是换成新的时长。
- 结束时间按墙上时钟记，存进加密的 `state.json`（`connectionPause: { sinceMs, untilMs }`），守护进程重启后接着暂停到原来的时间。读回来时，已经过期的、起止不合理的、剩余时间超过上限的记录都丢弃（系统时钟被往回拨、文件被改）。
- 本次运行内同时按单调时钟计时，两个钟里先到的那个算数：时钟往回拨不会让暂停变长。
- 到点时有一个定时器把结束广播出去（SSE `session:pause`），不用等有人来问；它不保活进程。

### 22.5 入口

- REST：`POST /api/session/pause`（`{ minutes, confirm: true }`）与 `POST /api/session/resume`，登记在操作登记里，令牌要有 `control` 权限，只读令牌不能暂停。它们不是路由器写入，不经写闸门。
- 控制台：「烽燧设置 → 路由器」最上面；暂停期间首页有横幅和「现在恢复」，页头的状态显示「已暂停」。
- MCP：没有工具。智能体没有理由让烽燧停下来；它从 `get_cpe_session_status` 的 `pause` 和写工具的 `ROUTER_PAUSED` 知道现在是暂停。Telegram 也没有指令，`/status` 会说已暂停。
- 状态：`SchedulerStatusSnapshot.mode` 多一个 `paused`（次于熔断和待机），`pause` 是 `{ active, sinceIso, untilIso, blocked }`；开始时发一条 `CONNECTION_PAUSED` 告警（info）。暂停、恢复都进审计日志。
- 在线演示跑的是同一套服务，暂停在演示里同样可用。

### 22.6 测试

`test/connection-pause.test.ts`：暂停期间严格模拟路由器收到零个请求（读、写、免登录、连接测试、品牌识别）；排队中的写入被拒；到点与主动恢复；重启后接着暂停、过期与超限的记录被丢弃；有看守时不能暂停；REST 与 MCP 的应答。`test/brand-walk.test.ts` 在每个品牌的模拟路由器上走一遍暂停：每个读取照常应答，每个写入有错误码和一句话，调度器没有开出任何会话。H168-383 不暂停时发给路由器的请求不变（请求序列比对）。

## 23. 会话被截断时的收尾（2026-11-17）

### 23.1 问题

一次会话有两种提前结束的方式：到了期限（默认 90 秒，搜网与选网 250 秒），或者守护进程在停止（`stop()` 给正在进行的会话 2 秒，然后取消）。这时共用的会话客户端不再等这次会话的工作，直接去注销。其他品牌的驱动里有三处「先断开、再连上」的写入：没有专门重拨指令的路由器的重拨（中兴 goform 与 zWRT、鲲鹏无限、D-Link、TP-Link）、中兴 goform 照路由器页面在断开状态下选网和改接入点、D-Link 改网络制式或接入点之后重启数据连接。它们的「连上」写在 `finally` 里，可是会话被截断之后传输已经中止，这个请求发不出去，路由器就停在断开状态，直到有人再连上它。在模拟路由器上复现过：重拨在断开之后等路由器报告「已断开」时会话到期，记录到的是断开、注销，没有连上。

同一处还有第二个问题：被截断的工作并没有停下，只是没人等它了。它醒来之后（常见的是一次 1 秒的等待结束）继续往下走，而注销为了发自己的请求把传输重新接通了，于是它的请求在注销期间或注销之后照样发得出去：发给几个收件人的短信在截断之后会继续去发下一个收件人。HiLink 的会话没有这个问题，它的注销请求和工作的请求分得开（`EphemeralCpeSession` 的 `#releasing`）；其他品牌的驱动共用一个传输对象，分不开。

### 23.2 做法

| 部件 | 做什么 |
| :--- | :--- |
| `LanHttp.owe(send)`（`src/protocols/transport.ts`） | 登记一个这次会话欠路由器的请求，返回发送它的函数：不管调用几次只发一次；发送时会话已被截断而失败的，算没发出去，仍然欠着。会话已经被截断时不再登记，直接抛出截断的原因：它要跟着的「断开」已经发不出去，什么都不欠（2026-11-19，final-7 的 F7-003：自愈重拨前读数据开关时被截断，读不到被当成「不知道」，照样登记了「连上」，收尾时把主人有意关掉的数据打开了） |
| `LanHttp.settleOwed()` | 把还欠着的按登记顺序各发一次，不抛错。由驱动的会话客户端在注销之前调用（`src/drivers/client.ts`），用注销自己的限时信号，最多等一半的时间，剩下的留给注销 |
| `LanHttp.sleep(ms)`、`LanHttp.cut` | 会话内的等待：会话被截断时立刻结束。适配层交给驱动的等待和短信状态轮询的等待都用它，被截断的工作当场收尾，不会过一会儿才醒 |
| `LanHttp.close()` | 注销之后关闭这次会话的传输：谁还拿着它都发不出任何请求，请求也不会交到 `fetch` |
| 会话客户端（`src/session-client.ts`） | 会话被截断时，先等这次会话的工作结束（最多 `CUT_UNWIND_MS` = 250 毫秒），再注销。这时传输还是中止的，工作收尾时发不出任何请求；它欠下的「连上」随后由注销之前的那一步发出 |
| `sessionTransport(session)`（`src/drivers/client.ts`） | 适配层由此拿到这次会话的传输，登记重拨的「连上」、取会话内的等待；不是客户端打开的会话（测试里的替身）返回 `null`，照旧 `try` / `finally` |

顺序是：截断 → 工作在中止的传输上收尾（它的 `finally` 去发「连上」，发不出去，仍然欠着）→ 传输接到注销的信号上 → 补发欠着的请求 → 注销 → 关闭传输。没被截断的会话里，「连上」照旧由工作自己发出，收尾时没有欠着的东西，多出来的只有最后的关闭。

### 23.3 取舍

- 「两条指令各只发一次」有一个例外：「连上」发送到一半时会话被截断，烽燧不知道它到没到，收尾时会再发一次。连上是把路由器放回在线状态，重复一次没有害处；不发的后果是家里断网。
- 中兴 goform 的断开指令被路由器拒绝时，以前直接报错、不发连上，现在和重拨、D-Link 一样补发一次连上。
- 仍然留着的窗口：工作卡在一个不认会话信号的等待上，超过 250 毫秒没收尾，注销就开始了；它在注销的那一小段时间里醒来的话还能发出请求，注销之后不能。驱动里原来的那一处（中兴 zWRT 删除短信后的状态轮询用普通定时器）已改用会话的等待（final-7 的 F7-001）。
- 登录被截断的情况没有变：登录在路由器发了会话之后才失败，由各驱动自己尽力注销（第 19.4 节第 2 条、`audits.md` 21.2 的 F4-012），这时传输已经中止的话注销发不出去，会话留到路由器自己超时。登录在截断之后才以「密码不对」或「已锁定」结束的（中兴 goform 拒绝之后还要免登录读一次剩余次数和锁定，截断落在这次请求上），会话客户端在注销之后照样锁上熔断，同一个密码不会再试（2026-11-19，final-7 的 F7-008）。
- H168-383 发给路由器的请求不变。会话客户端的改动只影响被截断的会话：注销最多晚 250 毫秒；HiLink 的工作在截断后本来就发不出请求。

### 23.4 测试

`test/session-cut.test.ts`：传输的四个行为（欠着的请求只发一次、截断时失败的仍欠着并在收尾时补发、会话内的等待随截断结束、关闭后请求不会交到 `fetch`）；会话客户端先等工作收尾再注销、工作不结束时照样在期限内释放；中兴 goform 的重拨分别被期限和停止截断、搜网被停止截断，D-Link 的重启数据连接被停止截断，记录到的都是断开、连上、注销，之后没有任何请求；发给两个收件人的短信在等第一个的状态时被截断，第二个不再发出，结果记为「已提交、未确认」。三处变异（不等工作收尾、注销后不关闭、收尾时不补发）各有测试拦下。

## 27. Telegram 的来信通知与写短信（2026-12-11）

### 27.1 来信通知

排版在 `src/notify/telegram-layout.ts`，机器人只负责把短信、联系人和时间交给它。

- 短信里有一个能确定的验证码（`extractVerificationCode`，见下面 27.3）时，第一行是 `<code>验证码</code> · 来源`，第二行起是正文，最后一行是时间；其余短信第一行就是正文，最后一行是「来源 · 时间」。
- 来源先用联系人名字，没有就用号码。号码发来的短信里自称的品牌只写成「号码 · 自称「品牌」」，不当作发件人；用字母名字发来的（`DemoBank`）只写名字。来源每一部分最多 36 个字符。
- 正文和来源都经 HTML 转义，按字素（`Intl.Segmenter`）截断，不切开实体或表情；整条消息不超过 3900 个字符，截断时写明「正文太长，已截断」。空短信写「（空白短信）」。
- 每条新短信单独发一条，不编辑旧通知；链接预览照旧关闭，离线暂存、话题与重试照旧。
- 按钮：默认「对话」「更多」；「更多」换成「标为已读」「删除」和「对话」「收起」，删除仍要确认，取消删除时按钮回到默认。路由器做不到的（不能发送、只能整段删除）不给对应按钮，也不接受回复。

### 27.2 写短信

草稿在 `src/notify/telegram-compose.ts`（`ComposeRegistry`），卡片的样子和输入处理在机器人里。

| 规则 | 怎么做到 |
| :--- | :--- |
| 草稿按「聊天 + 话题 + 发起人」各一份 | 键是 `chatId:话题:发起人`；私聊的发起人就是这个聊天 |
| 按钮只对当前这张卡片、当前版本、发起人有效 | 回调数据 `cs:<随机标识>.<版本>:<操作>[:参数]`（不超过 64 字节）；标识是 12 字节随机数，每次改动版本号加 1；点按钮时核对范围、标识、版本和卡片的消息 ID |
| 同一时刻只发一次 | 「发送」在任何 `await` 之前同步把草稿改成「发送中」并加版本号（`consume`），之后的点击、Telegram 重复送来的更新、`/cancel`、带参数的 `/new` 都动不了它 |
| 结果不明不重发 | `SmsService.send` 返回已接受但没等到状态，或抛出不是「发送前被拒」的错误：卡片写「已提交，结果未确认」，只给「对话」，不自动重发，也不算成功或失败；路由器明确说失败、写闸门或暂停在发送前拒绝时，回到确认这一步、写明原因，要重新点「发送」 |
| 确认两分钟有效 | 过时的「发送」不发，卡片换一个新版本的「发送」 |
| 草稿 15 分钟过期 | 过期的草稿在下一次查到它时结束，卡片写「草稿已过期」；正在发送的不过期；最多 200 份，满了先结束最旧的 |
| 其他命令不丢草稿 | `/status` 之类照常回答；`/new` 不带参数回到草稿（旧卡片写「草稿已移到下面」，新卡片在最下面）；`/new 号码 [内容]` 换成新草稿，旧卡片写「这份草稿已被新的取代」 |
| 群里不要求关隐私模式 | 群里只认回复输入提示或卡片的消息。每一步发一条短的输入提示：`force_reply` + `selective`，回复发起人的命令消息（`reply_parameters`，原消息没了也照发），没有命令可回复时用 `tg://user?id=` 提到发起人。编辑卡片不会重新打开回复框，所以每一步都发新提示，旧提示的回复不再算数 |
| 快捷写法不猜 | `/new` 后面的第一个词必须是不带空格的号码；正文以数字开头时提示把号码连着写；号码里有字母时提示用 `/new` 按名字找。带 `+` 的号码原样，3–6 位短号码不加区号，本地号码按卡片上的区号补全 |

卡片的编辑一次只跑一个（`#refresh` / `#render`），总是显示最新状态。编辑失败按 Telegram 的说明分开处理：内容没变算成功；卡片已经不在（`message to edit not found`、`MESSAGE_ID_INVALID`、`message can't be edited`）时，还在进行或要告诉结果的草稿重发一张卡片并改用它，已经结束的不重发；网络错误、`429`（等待不超过 5 秒）、`5xx` 最多再试两次；其他错误记日志，草稿保持原样。

### 27.3 验证码

`src/sms/otp.ts` 只看短信前 2048 个字符，最多 64 个候选。

- 先排除不是验证码的数字：链接、邮箱、日期、时间、电话号码、金额、数量、订单号或房间号、优惠码、邮编。
- 剩下的候选按挨着的字样（「验证码」「code」「登录」之类）判断，字样比位数更算数；有两个不同、又分不出哪个是验证码的候选时，不给验证码。
- 要隐藏的范围和「能复制的那一个」分开算：挨着这类字样的片段都隐藏，即使烽燧不会复制它（九位数、旧的码、两个码之一）。
- 令牌和智能体（REST / MCP）读短信时，从烽燧第一次看到这条短信起十分钟内能看到验证码，之后 `hideVerificationCode` 把这些片段换成 `[code hidden]`。
- 镜像加载时重新分析历史短信的验证码，`notified` 标记保留；候选和打分不出现在任何接口里。

### 27.4 测试

`test/telegram-layout.test.ts`（排版）、`test/telegram-compose.test.ts`（草稿）、`test/notify.test.ts`（机器人：通知、各种 `/new` 写法、群里的输入、两个人两个话题、过期、重复点击、结果不明、发送失败、编辑失败、中文文案）、`test/sms-otp.test.ts`（验证码）。

## 34. 写入之后，怎样判断改没改

路由器回「OK」只表示收下了请求。烽燧把三件事分开记，不拿一件代替另一件：路由器收下了、之后读到了什么、家里的设备实际怎样。最后一件烽燧量不到，也不说。

- **规则只有一份**：[`src/write-effect.ts`](../../src/write-effect.ts)，零依赖，守护进程、控制台和在线演示共用。
- **设置缓存只放读到的值**。Wi-Fi 7、天线和移动数据写入后，要求写成什么另记在 `writes`，不改缓存里的值。驱动在写入的会话里读回时用读到的值；没有读回的保持 `unread`，等下一次读取再判断，不为它多开会话，也不重发。
- **重拨看之后的轮询**：断线、新的连接、恢复联网分开记，看 120 秒。没看到断线也没看到新连接时是「没有确认」，不是失败。公网 IP 变没变不作依据。
- **摘要不抢先说改好了**。Wi-Fi 7、天线、移动数据和多数蜂窝设置的摘要写「已提交…」，锁定、重启和重拨写「已下发」。Telegram、审计和 `control:applied` 用的是同一句。
- **断网 3 分钟的改回**也分「路由器收下了」和「读到了原值」，后者没有时告警写明还没核对到。
- **写不了要说原因**。`features` 决定能不能写，`writeReasons` 只解释：烽燧没做、路由器没有、读到的不够、主人关掉了，是不同的话。
- **没问到不等于没有**。型号已知、还没识别到条件的写入是 `unknown`，以 `409 DEVICE_NOT_IDENTIFIED` 拒绝，识别完才分出能写和路由器不提供。同一型号、同一固件再识别时，没有应答的接口沿用上次的应答，所以停电后一起启动、路由器还没缓过来，不会把已经打开的写入关掉。路由器明确答了的按新的算。规则在 [`keepAnswers`](../../src/device-profile.ts)，细节见 [`protocol.md`](protocol.md) 附录 A.7。
- **打开防火墙前先看名单**。路由器里存着的名单会随开关立即生效，所以控制台带着看过的那一版名单去开，服务端先只读核对会不会断掉受保护的设备。H168-383 上这只在写入之前多几次读取，写入请求不变。
- **访问控制**：名单读回来了、设备在不在线、能不能上网，在界面上分开写（[`web/src/core/access-evidence.ts`](../../web/src/core/access-evidence.ts)）。

字段见 [`api.md`](api.md) 的 2.2、2.3、2.7、2.10 和 2.13 节。

## 35. 「路由器设置」面板（2026-12-23）

### 35.1 为什么

路由器自己的设置原来分在三处：右上角的「控制」抽屉（锁频、移动数据、蜂窝设置、开关、重启）、设备卡片里的「访问控制」抽屉、同一张卡片里的「局域网与安全」弹窗。再加上齿轮图标的「设置」，四个入口里有三个改的是路由器，名字上看不出来。

### 35.2 做法

- **一个面板，六组**：移动网络、Wi-Fi、设备上网、防火墙、端口与局域网、系统。哪一块归哪一组写在 [`web/src/core/router-groups.ts`](../../web/src/core/router-groups.ts)，面板在 [`web/src/ui/controls.ts`](../../web/src/ui/controls.ts)。每一块是一张卡片，烽燧自己的功能（WAN 自愈、定时访问控制里由烽燧执行的计划）在卡片上标明。一组里这台路由器什么都没有时，这一组不出现。
- **齿轮是「烽燧设置」**：登录、令牌、通知、历史、外观。两个入口各说各的。
- **宽屏停靠，窄屏弹层**：从 1280 px 起，面板停在首页右边（`dialog.show()`，不是模态，首页照常更新，首页让出面板的宽度）；窄屏上是盖住页面的模态弹层（`showModal()`）。提示（toast）只在弹层是模态时放进弹层里，停靠时在页面上。路由器换了一台时，停靠着的面板收起并说明。
- **首页上的按钮开到对应的组**：设备卡片的「设备上网」「固定 IP」、防火墙名单的入口等，经 `ctx.routerSettings({ group, lan?, host? })`。
- **卡片在面板开着期间一直留着**：换到别的分组再回来，名单里还没保存的改动、设备上网里勾了一半的选择都还在，也不为换一次分组重新登录读一遍；面板关掉才丢。只有首页上为某台设备点的「固定 IP」会让那一张卡片为这台设备重新开始。别处开关了一项写入（「烽燧设置 → 设备」）时，面板跟着重画：新出现的卡片补上内容，留下的卡片说明现在能不能改。
- **关掉又马上打开**：`dialog.close()` 的 `close` 事件最多晚一帧才到。面板在这之前又被首页上的按钮打开时，上一次打开留下的东西在打开时就放掉（`letGoOfOpening`），迟到的 `close` 事件看到面板开着就什么都不做；否则它会把刚打开的面板清空、把停靠的首页收回去。

### 35.3 读取

- **一个「读取」**，在面板标题旁，读当前这一组显示的全部内容；标题下写上次更新的时间（这一组里最早的那次读取）。路由器日志只在点它自己的「读取」时读。
- **面板开着每 15 秒读一次**（`AUTO_READ_MS`）。条件：面板开着、页面在前台（`ctx.onTick` 只在页面可见时走）、没有读取在途、没有别的弹窗开着（确认框）、这个页面没有写入在途（`writing()`，[`web/src/core/endpoints.ts`](../../web/src/core/endpoints.ts)）。读到的和显示的一样，只更新时间，不重画，正在填的内容和焦点都留着；不一样才重画。读取失败不提示。上一次定时读取还没有应答时不发下一次（守护进程的队列被一次很长的会话占着时，不让读取越排越多）；3 秒内刚读过的部分不再读；第一次读取失败的卡片，定时读取时再试。每个分组各记各的上次读取时间。
- **名单卡片上还没保存的改动**：读回来的名单内容没变、只是「是否生效」变了（它的开关刚被打开），改动留着，换到新读数的版本号上；内容变了才丢掉改动，这时如果有改动被丢掉或者正在输入，提示一句，没有人在改就不提示。
- 写入在途时不读的原因见 35.5。

### 35.4 改之前先核对

面板里依据显示内容的改动（开关、天线、蜂窝设置、各份名单、锁频、解除锁定）发出之前，显示的内容如果是 3 秒之前读的（`FRESH_READ_MS`，按页面自己的时钟），先再读一次。读到的和显示的一样（`sameReading`，不看读取时间这类字段），照常弹出确认；不一样，面板换成最新的，提示核对，这一次什么都不发。重启、重拨和清零流量统计不依据显示的内容，不先读。

**读不到就不改。** 有人在用路由器自己的管理页、连接暂停或熔断时，守护进程不登录路由器，`POST /api/*/refresh` 返回 `200` 和它原来就有的那份读数。页面分不出这是不是「现在」的读数，所以这六个接口的应答加了 `fresh`（`ReadNow`，[`src/api-contract.ts`](../../src/api-contract.ts)）：改之前的核对只认 `fresh: true`，否则这一次什么都不发，并用应答里的调度器状态说明原因（`notReadText`，[`web/src/core/controls-block.ts`](../../web/src/core/controls-block.ts)）。锁频和解除锁定每次都自己读一次再核对：事件流里的遥测不带锁定的核对结果，不能当作刚读过。

这是界面上的一层，不替代服务端的检查：名单类写入仍带着看过的版本号（`expectedRouter` / `revision`），服务端在会话里核对。

### 35.5 顺带修掉的竞态

别的页面、智能体或面板自己的定时读取，可能正好在防火墙开关写入的会话期间请求读取设置。这次读取排在写入自己的回读前面：它先看到开关变了，把防火墙名单作废并开始重读；写入自己的回读随后到，看到名单已经作废，不再等，写入的应答就在名单读回来之前发出，页面拿到的名单是「未知」。

- **守护进程**（[`src/cpe-monitor.ts`](../../src/cpe-monitor.ts)）：一次设置读取如果碰上名单正在因为开关变化而重读，也等它读完再应答（`#listAfterSwitch`）。不多发请求。
- **页面**：写入在途时不发起定时读取，不去制造这个时序。

### 35.6 体积与测试

- 控制台 336.3 KiB，上限由 332 调到 340 KiB；在线演示 673.0 KiB，上限由 668 调到 676 KiB（主人同意在需要时提高）。这是 CI 上的数字，用的是 nodejs.org 发布的 Node 自带的 zlib；链接系统 zlib 的 Node（Homebrew 装的就是）算出来分别少约 2 KiB 和 4 KiB，本机过门禁要用官方发布的 Node。
- 浏览器测试：[`test/ui/router-settings.test.ts`](../../test/ui/router-settings.test.ts)（一个「读取」与更新时间、停靠与弹层、定时读取不重画、确认框开着和写入在途时不读、改前核对与路由器不一样时停下、读不到路由器时不改并说明原因（开关与锁定各一条）、名单里没保存的改动跨分组、跨自己的开关和定时读取都留着、设备名单读到一样的内容不重画、别处开关写入后面板跟着变、定时读取不叠加与读取失败的卡片自己再读、确认框关掉后按宽度换停靠或弹层、关掉又马上打开时内容完整、路由器只「收下」的写入在下一次定时读取时核对、手机上的定时卡片）；原有的控制、访问控制、局域网测试改到面板上。单元测试：`test/web-router-groups.test.ts`、`test/web-shell.test.ts`（写入在途）、`test/web-controls-block.test.ts`（读不到时说什么）、`test/runtime.test.ts`（上面的竞态、六个接口的 `fresh`）。

## 36. 升级后页面自己刷新（2026-12-23）

### 36.1 为什么

升级时守护进程重启，开着没关的页面还是旧的控制台：它没取过的按需加载文件已经不在了，点开就失败；它发的请求也可能不是新守护进程要的。原来只在点到坏掉的地方时提示「请刷新页面」（[`err.reload_after_update`](../../web/src/i18n/zh-CN.ts)）。主人的意见是不要提示，直接刷新。

### 36.2 页面怎么知道

- **构建在页面里写明自己是哪一版**：[`scripts/build-web.ts`](../../scripts/build-web.ts) 把填好全部带哈希文件名之后的 `index.html` 取 SHA-256，前 16 位写进 `<meta name="fengsui-build">`。任何一个文件变了，入口的文件名跟着变，这个值也就变了；只改页面本身的标记也一样。启动脚本的文件名不能当这个值用：它只在启动脚本自己变了才变。
- **页面拿自己的值和守护进程现在发的页面比**（[`web/src/core/new-build.ts`](../../web/src/core/new-build.ts)、[`web/src/ui/new-build.ts`](../../web/src/ui/new-build.ts)）：请求一次自己的地址（`cache: "no-cache"`，页面本来就是 `no-cache`，没变时是一次 304），只看开头 16 KiB 里的那个 `<meta>`。应答不是控制台的页面（反代的登录页、错误页）时读不出值，什么都不做。不需要守护进程多一个接口，从源码重建、版本号没变的也认得出。
- **什么时候问**：
  - 页面被登出、回到登录页时（`showLogin(true)`）。这是升级后最常见的情况：控制台的会话只在守护进程的内存里，重启之后都没了，开着的页面先掉到登录页。
  - 每次收到 `hello`（事件流重连；页面从后台回来、从往返缓存里出来也会重连）。
  - 任何一块按需加载的内容没载入时（`loaded()` 通知，[`web/src/core/feedback.ts`](../../web/src/core/feedback.ts) 的 `onFailedLoad`；顶栏按钮走的 `lazyLoad` 也问）。
  - 重叠的几次只发一个请求；这个请求 15 秒没有应答就算没问到，不让等它的提示一直卡着。

### 36.3 什么时候刷新

发现守护进程发的是另一版，就刷新，不问。只有这几种情况先等：

- 页面上盖着一个弹窗（`dialog:modal`；宽屏上停靠在旁边的「路由器设置」不算）。
- 光标在一个输入框或下拉框里，或者两分钟内在页面上打过字（`RECENT_TYPING_MS`）。停靠的面板里填了一半的表单没有弹窗盖着，光标一离开就看不出还没填完，这两分钟是留给它的。开关和下拉选择不算：它们要么立即生效，要么先进确认框。
- 有还没保存、没发出去的内容，各自通过 [`holdsUnsavedWork`](../../web/src/ui/dom.ts) 报告：名单里暂存的改动、选了一半的设备名单、正在建的上网时段、填了一半的设备名；「路由器设置」开着时勾了或填了但还没应用的频段；写了没发的短信回复；蜂窝设置里填了没发的 PIN、USSD 指令和接入点的用户名密码（这一节看得见时）。接入点名称、流量上限的数字、DMZ 地址这类短内容只靠上面的两分钟。
- 这个页面发出的一项改动还没收到应答（[`writing()`](../../web/src/core/endpoints.ts)）：这时刷新会丢掉结果和「结果未确认」的提示。它自己会结束，所以不提示。

登录页上只看一件事：登录表单里已经填了内容就等，没填就立刻刷新。登录时打的字不算进那两分钟，登进去之后马上刷新。

等完之后不是直接刷新，而是先再问一次守护进程，拿到的还是另一版才刷新：等的这段时间里它可能又升了一次、退回了原来那版，或者正好连不上。连不上时不刷新（否则好好的页面会换成浏览器的错误页），5 秒后再问（`ASK_AGAIN_MS`）；退回原来那版就不再等。

开始等的时候提示一次「烽燧升级了。等你关掉弹窗、填完手上的内容，页面会自己刷新到新版本」；等的时候又点到一块载入不了的内容，再提示一次。这些都没有了，一秒之内刷新（页面在后台时等它回到前台）。刷新出来的页面提示一次「烽燧升级了，页面已自动刷新到新版本」。

### 36.4 不会反复刷新

刷新前把目标版本记在这个标签页的 `sessionStorage` 里。刷新之后页面还不是那一版（中间有东西一直发旧页面），就不再为这一版刷新，回到原来的提示；页面确实成了那一版，记录就清掉，下次升级照常。浏览器不让用 `sessionStorage` 时记不下来，页面分不清第一次和第二次刷新，就不自己刷新，仍是原来的提示。在线演示没有会升级的守护进程，从不询问。

### 36.5 限制

页面里要有这段代码才会自己刷新：从更早的版本升上来的那一次，旧页面还是要手动刷新一次。

### 36.6 测试

- [`test/web-new-build.test.ts`](../../test/web-new-build.test.ts)：读出页面写明的版本（引号、属性顺序不同也认，别的页面读不出），什么时候为新版本刷新、什么时候不再刷，弹窗、输入、未保存内容各自让刷新等到结束并只提示一次，改动还没应答时等着但不提示，等完先再问一次（连不上不刷新、隔 5 秒再问，又升了一次就按新的那版，退回原版就不等了），记不下来时不自己刷新，打过字之后等多久，重叠的询问只问一次，问不到时不动。
- [`test/web-feedback.test.ts`](../../test/web-feedback.test.ts)：没载入的每一块通知一次。
- [`test/ui/console.test.ts`](../../test/ui/console.test.ts)：事件流重连后页面自己刷新、弹窗开着时等到关掉并提示在等什么、刷新后说明一次、再重连不再刷新、下一次升级照常刷新；一块内容没载入而守护进程发的是另一版时自己刷新；守护进程发的还是同一版时仍是原来的提示；会话没了、页面掉到登录页时自己刷新；登录表单里有内容时不刷新，登进去之后马上刷新；勾了没应用的频段在时不刷新，改回去就刷新。
- 体积：控制台 337.7 KiB（上限 340 不变），在线演示 677.0 KiB，上限由 676 调到 684 KiB（主人同意在需要时提高）。在线演示里这段代码也在，只是从不询问。

## 37. 一项写入有几种写法时（2026-12-24）

### 37.1 为什么

同一项设置，不同型号的管理页写法可能不一样，而公开记录常常只覆盖其中一两个型号。以前的规则是「实验性写入只发一次」：发错了写法，用户看到一个错误码，得等报告、改代码、发版才能再试。主人 2026-12-24 定下新的规则：登录之后，一种写法没生效就自己换下一种，不问用户，直到生效或全部试完。

### 37.2 规则

- **回读说了算**。每发一种就在同一会话里回读：生效了就停；被拒、没生效都换下一种。请求超时或出错也先回读再决定，因为请求可能已经到了。
- **读不出来就停**。回读失败，或回读里没有这次写的那一部分，说明不了这种写法有没有生效：不凭猜测发下一种（它可能把已经生效的那次改掉）。设置没被前面的写法改动过时，路由器答了 OK 的记为无法核对，请求失败的报那个错误；已经被改动过的，先照下一条恢复，再说结果。
- **都没生效就恢复**。设置被改动过的，把写入前读到的设置写回一次；设置没动的不写回。告诉用户试过哪几种。不管为什么停下（写法用完、读不出来、写入被关掉、时间不够），被改动过的都先写回再结束，不会只丢下一个错误码。写回之后读着和原来一样，就按「没生效」结束；读不出来，记为无法核对；读着是别的，记为回读不一致。
- **本来就是要求的样子，不算证据**。写入前后读着都是要求的样子时，这次写入算回读一致，但这种写法记 `unknown`，也不记住它。
- **发下一种之前再问一次**。等待期间用户可能把这项写入关掉：第二种起，每发一种之前再查一次能不能写（`recheck`）。第一种由原来的检查管，写回不查。驱动自己不带 `recheck` 的，用这次写入自己的那一个：其他品牌的驱动只拿到写入的 `WriteCheck`，适配层在交给它之前把写入的检查挂在上面（`bindWriteGate`），所以每个品牌的每一次换写法都会再问。
- **时间不够就不发下一种**。驱动可以定「从开始算起多久之内才发下一种」（`nextFormWithinMs`），留出写回的时间；过了就当作写法已经用完。写回不受这个限制。驱动不定也有一条底线：一次换写法总共 70 秒（`FORMS_WITHIN_MS`，90 秒的会话去掉登录、写入前的读取和注销；会话更长的写入自己给 `withinMs`）。发下一种之前算一下：已经用掉的时间，加上「再发一种」和「写回」各按目前最慢的那一种算，超过了就不发。路由器答得快时这条规则碰不到；答得慢时，宁可少试一种，也不让会话在写回之前被截断。
- **不该写回的不写回**。断网回退要改掉的，正是写入前读到的那个设置（造成断网的锁、制式、接入点）：写法照样逐种试，最后读着是什么样就留成什么样，如实报告回读不一致。华为的锁把 `restore` 设为 `null`；其他品牌由适配层在回退开始时给这次写入做上记号（`markRollback`），这次写入里的每一次换写法都不写回，驱动自己另有写回的地方先问 `isRollback`。
- **驱动可以从里面喊停或跳过**。路由器的应答说明换哪种写法都没用时（比如账号权限不够），驱动让 `goesOn` 答「不」，这次换写法就此结束，已经改动的照样写回。某种写法这一轮根本发不出去时（拿不到它要的令牌、它自己的前提不成立了），它的 `send` 抛 `FormUnsent`：不记进记录、不回读，接着发下一种；一种都没发出去就把原因抛出来。同一次写入里，驱动在换写法之外另发请求（或另起一轮只有一种写法的）之前，用 `askWriteGate` 自己再问一次闸门。
- **记住生效的那一种**。按型号记在加密的 `state.json`（`knownWriteForms`：型号、哪项写入、写法的名字），下次排最前；换了路由器型号不沿用。
- **每种写法只发一次**，同一种不发第二次。
- **给它一点时间**。有的路由器答完过几秒才让设置生效，甚至先答一个错误码再照做。驱动可以给一项写入定「最多读几次、隔多久读一次」（`settle`）：没显出来就隔一会儿再读，读到生效就停；读满了还没显出来，才发下一种。一种写法被拒、而设置本来就是要求的样子时不等，多读几次也说明不了什么。写回原设置之后同样这样读。等待用会话自己的限时等待，会话到期就整个结束。
- **各读各的**。两种写法把同一项设置存在路由器的两个地方时（比如一个走网页的设置页，一个走另一套接口），每种写法带上自己的回读、自己的「和写入前一样」和自己的写回（`own`）。都没生效时，被改动过的每一处各写回一次。
- **真机验证过的写法不变**：H168-383 只发它原来那一种，请求序列逐字节不变。
- **不换写法的**：登录和密码（输错会锁账户，铁律五）、SIM PIN（输错会锁卡）、发短信（会重复发出）、USSD（会重复向运营商发指令）、重启。

### 37.3 做法

[`src/drivers/write-forms.ts`](../../src/drivers/write-forms.ts) 的 `sendInForms` 不分品牌，驱动给它四样东西：几种写法（各自怎样发、回读怎样算这种写法生效）、怎样回读、怎样算「和写入前一样」、怎样把原设置写回去；另有几样可选的：等多久（`settle`）、发下一种之前的检查（`recheck`）、多久之内才发下一种（`nextFormWithinMs`）、总共能用多久（`withinMs`）、要不要接着发（`goesOn`）、某种写法自己的回读和写回（`own`，它写到别的地址时连地址一起记）。一种写法的 `send` 被拒时要抛出错误：拒绝是以文字夹在应答里的（AT 指令的 `ERROR`），由那种写法自己转成 `CpeApiError`，否则会被当成「已应答」。它把每种写法的结果记到这次写入的 `WriteCheck.forms`：写法的名字、结果（`applied`、`refused`、`no_effect`、`differs`、`unknown`）和路由器的错误码，从不记取值。调度器把它们写进写入记录（`WriteResultRecord.forms`），`control:applied` 的摘要、审计、「烽燧设置 → 设备」的「最近写入结果」和设备报告都带着。

「这种写法生效了」和「这次写入回读一致」是两件事：前者只看请求点名的那一部分读着对不对，后者还看请求顺带动到的另一部分。一种写法生效之后，原来的回读核对、不一致告警和断网回退照旧。

驱动经写入上下文的 `forms.known(kind)` 问上次哪种写法生效、用 `forms.took(kind, form)` 报告这次生效的，不直接碰存储（[`src/router-contract.ts`](../../src/router-contract.ts)）。调度器按这次会话确认的型号存取；型号没认出来时不记。

其他品牌的驱动会话拿到的只有这次写入的 `WriteCheck`，拿不到整个上下文。所以 `adapter.ts` 的 `guardWrite` 在每次写入开始时把这份记忆系到 `WriteCheck` 上（`bindFormMemory`），驱动用 `formsInOrder(check, kind, forms)` 把上次生效的写法排到最前面，用 `tookForm(check, kind)` 当 `onForm`。`kind` 是驱动自己给这项写入起的短名字。接口里不报型号的品牌（品速）只有一个代称，记忆也就按这个代称存。

### 37.4 现在用在哪里

只有其他 HiLink 型号在 `net/lock-freq` 上的锁（锁频段、锁小区、锁频点）：`all_bands` 写成十六进制掩码还是十进制列表。一种写法没马上显出来时，隔 4 秒再读，最多读 4 次（共 12 秒），还没有才发下一种。每次回读最多等 3 秒，离发第一种已满 20 秒就不再发第二种。请求顺序见协议附录 A.11，依据和「复测之后怎么看」见实现依据第 37 节。

报告在真机上确认过写法的型号只发那一种：现在只有 H165-383，它在 `net/lock-freq` 上的锁只发十进制列表（`confirmedAllBands`，[#71](https://github.com/cky008/cpe-dash/issues/71)），以前记住的是哪种都不影响。它仍经过 `sendInForms`，只是后面没有下一种：路由器答了错误码也照样隔 4 秒再读、最多读 4 次，由回读决定。这台路由器锁 4G 小区时答过 `-1`，锁却生效了。

品速的网络制式（`/action/mnet_set_prefer_net_mode` 带不带 `mnet_band`）是第二处：先发烽燧原来的写法，读回 `mnet_acqorder`，没生效再发不带 `mnet_band` 的；写之前读不到制式的路由器只发原来那一种。出处见实现依据第 41 节。

烽火第一代的锁小区是第三处，也是第一处用到「各读各的」（`own`）的：固件把锁存在三个地方之一（网页节点 `LockCellList`、`app_set_cell_list` 的列表、`app_set_lockcell` 的单项），三种写法各自回读、各自写回自己那一处。先读路由器答得出哪几处，答不出的那处不写；已经有锁的那处只写那一处；只剩列表或单项一种时不经过换写法，记录里也就没有 `forms`。只剩网页表格这一种时仍按一种写法走一遍：表格要发好几个请求（关开关、删旧行、加新行），中途被拒就把原来的表格写回一次，断网回退时不写回。回读的行里没有 `act`（没说是 4G 还是 5G）算「没说」，不算不一致，也不会在它上面再发一种写法。LG6151M 仍只写列表。出处见实现依据第 42 节。

鲲鹏无限是第四处：锁频段、锁小区、解除锁定和网络制式都先走路由器自己的管理页（`page`，锁小区另有 `route`），烽燧原来发的 `/api/` 那一种留在最后。每种写法最多读回 3 次、每次隔 2 秒。`/api/` 的锁小区没有回读，记成 `unknown`，不会被记住。网络制式和频段存在两处（设置页、模组的 `/api/` 接口）：每种写法之后两处一起读，按烽燧显示的那个值（设置页的）判断，设置页留着别的值时不算一致，两处都写回；设置页留着别的制式或锁定时先写设置页，不管上次记住的是哪种。小区状态没读到算「不知道」，不算锁上也不算解除。锁前和回退前对「锁有没有被别人改过」的比较只在第一种写法之前做一次。换写法之后驱动自己再发的请求（最后那一种 `/api/` 锁小区、频段锁之后和解锁里的制式、解锁里 `/api/` 的频段与两次小区解除）先用 `askWriteGate` 再问一次闸门。没有这些管理页的路由器照旧只发原来的请求。管理页表单的读写在 `src/drivers/nradio-pages.ts`，出处见实现依据第 43 节。

中兴 zWRT 是第五处：5G 频段锁有三种写法（`sa-list`、`type-0`、`type-sa`），4G 频段锁两种（`list`、`mask`），回到自动选网两种（`resend-mode`、`auto-select`），网络制式按型号有几种名字。先发哪一种按型号定，MC8512 的 5G 频段先发 `type-sa`。这些路由器答完之后才生效，中间还可能断一下连接，所以每种写法每秒读一次、最多 8 次（MC7510 每 2 秒一次、最多 16 次）。时间从登录算起，请求耗时也算在内：45 秒后不再换写法，60 秒后不再等待，写回最多再等 10 秒，剩下的留给还要发的请求和最后一次读取；锁小区之后的核对用同一个时钟，读取一直不答时记「未知」，看守照设。不带请求头的写法被 `-32002` 拒绝、设置又还读得到时，同一请求加上 `Z-Mode: 0` 和空的 `Z-Tag` 再发一次，记成写法名加 `-zmode0`：这些重发的写法事先列在各种写法之后、和它们在同一轮里，原写法没被 `-32002` 拒绝的算没发出（`FormUnsent`），不进记录，发出前同样要过写闸门。4G 频段的列表和掩码各自核对、各自写回，写回只用路由器收下过的写法，掩码写回读到的原值。路由器收下却一直没显示、别的写法又被拒时，记回读不一致，不记被拒。一次写入分几步发出时（4G 频段、5G 频段、网络制式，解锁的重置和制式，接入点后面的两个请求，短信后面的几批），后面每一步发出前用 `askWriteGate` 再问一次闸门；写回不问。MC8512 的网络制式和流量上限已在真机上验证，只发原来那一种。出处见实现依据第 44 节。

华为其他型号的网络制式是第六处：报告 `networkOption` 的未验证型号有三种写法（`option`、`bands`、`bands-option`，H122 开头的先发 `bands`），回读决定，都没生效而制式变了就把原来的写回一次（断网回退时不写回：原来的制式正是造成断网的那个）。制式写入的会话有两分钟，换写法连同写回最多用 100 秒：一种写法没有应答时连回读要 45 秒，这之后就不再发下一种。H168-383 和 H165-383 不走这里。锁 4G 小区另有第三种写法 `decimal-both`（十进制的 `lte_info` 后面带一个不锁任何东西的 `nr_info`），排在最后，只在锁前读到 5G 一侧没有锁时发，单独记住。N5368X 的 `net/lock-freq` 只有一种写法，按应答认出来，不轮流试。写法在 `src/drivers/huawei/mode-forms.ts`，出处见实现依据第 45 节。

中兴 goform 是第七处，用得最多：页面没写明签名方式时，被拒的写入读回后换另一种签名再发一次（`signature`，生效的那种本次会话接着用，注销也用它）；MC888 / MC889 的 5G 频段锁（`split`、`list`，MC888 另有 `merge`）、MC888 的 5G 锁小区（`packed`、`fields`）、4G 频段锁（`network`、`select`、`lte`，按型号排先后）、漫游、接入点和流量上限，都按有记录的写法依次发。锁定类和接入点接受之后多读两次、每次隔 1 秒。只有路由器答应了的写入才能确定签名用哪种摘要；被拒之后设置自己变了的，不发第二次，记「未知」（连接和断开除外：连接本来就会自己变，被拒就照被拒算）。MC888 / MC889 的独立组网和非独立组网频段分别按各自支持的频段核对；5G 小区锁的两处存放位置都要核对，另一处留着别的锁时不算生效，写回时两处都顾到（记录里只有一种解除写法，两处一起清，所以清掉一处错锁要先解除、再把原来的锁发回去）。接入点保存后没带上接入点名的不算生效，列表读不到记「未知」；流量上限路由器只收了一部分时改发短的那种，结果记不一致。同一会话里的几轮（先 4G 后 5G）共用从登录算起的 70 秒。分几步发出的写入（5G 频段和网络制式、解锁的后几步、断开之后的改动或搜网、短信后面的几批）每一步发出前用 `askWriteGate` 再问一次闸门；写回、重新连上、取消 USSD 和注销不问。写之前读不到设置的只发原来那一种。接入点无论走哪条路都是断开一次、再连上一次。登录、PIN、短信、USSD、重启不换写法。没有公开出处的写法排在最后，实现依据里照实写明。出处见实现依据第 47 节。

OpenWrt 上的模组是第八处：广和通 `AT+GTACT`（锁频段和网络制式）在 FM350、FM150、FM160、FM190、FG190、FG131、FG370、FM650 上各有两种写法，按型号排先后；`AT+GTCELLLOCK` 的 5G 锁小区在 FG650、FG360、FG370 上有两到三种（`pair`、`plain-band`、`coded-band`）。模组答 `ERROR` 就是被拒，读回之后发下一种；FM350 答了 OK 的写法最多等 30 秒，答 `ERROR` 的等 15 秒，每次回读最多 5 秒，答了 OK 却一直没生效的不再发下一种（剩下的时间只够写回）。模组的应答不进错误信息：开着回显的模组会把指令连同小区一起答回来。其他型号照旧只发一种。移远 EC2x 一类的网络制式只有一种写法（`AT+QCFG="nwscanmode"`），不换。形式由 `ATI` 认出的厂商和型号定，一种厂商的写法不会发给另一种。出处见实现依据第 48 节。

通则康威是第九处：锁 5G 小区有三种写法（`plain`、`band`、`band-scs`），先发哪种看 `160` 的应答里有没有对应字段和型号，解除锁定也用记住的那一种；`233` 不给写入令牌的固件，每项设置先带空令牌（`no-token`）、再带 `232` 新给的（`token-232`，没有公开出处，未经真机验证），哪种令牌生效单独记住，之后别的写入也先用它；网络制式只在 `218` 和 `256` 都显示制式时有两种（`code-256`、`pair-218`），各自回读、各自写回；两处都读成要的制式才算一致，两处说法不同记「未知」、不记住写法。路由器答权限不够时不再换写法（`goesOn`），已经改动的先写回。拿不到 `232` 令牌的那一轮、或写入自己的前提不再成立时，那种写法算没发出（`FormUnsent`），不进记录。几种写法的时间从会话开始算，共 70 秒。重启、短信、USSD 不换。出处见实现依据第 49 节。

以后别的写入遇到同样的情况（有记录的写法不止一种，又定不下来），给 `sendInForms` 配上写法和回读即可，不用另写一套顺序；写法只有一种的写入照旧只发一次。每加一处，在实现依据里写明每种写法的出处。

### 37.5 测试

`test/write-forms.test.ts`：没带检查时用写入自己的、回退里不写回、总时间不够就不发下一种、驱动喊停、没发出去的写法不进记录、驱动自己问闸门；顺序与停止条件（生效、被拒、没生效、读成别的、读不回来、超时后已生效、被拒但设置本来就是要求的样子）、恢复（写得回、写不回、恢复后仍不对）、记录的合并与校验、只认列表或只认掩码的模拟路由器上三种锁、经守护进程的记录、摘要文字、记住的写法在下一次和重启后先发；等一会儿再读（读到生效就停、每种写法各读满、先答错误码后生效、读失败后再读、写回之后同样等、等待中会话结束）、各读各的（各自的地址进记录、改动过的每一处各写回一次、写不回的照实留着）、答 `-1` 却在几秒后生效的锁不再被第二种写法盖上；第一种改动了设置、第二种读不回来时先写回（四种结局）、发下一种之前的检查和时限、本来就是要求的样子时不记功、断网回退只成功一半时不把断网的锁写回、按制式省掉的一边写回时也不带、换了型号不沿用记住的写法。`test/experimental-gate.test.ts` 里原来按「只发一次」写的几条改成了新规则（被拒的锁两种写法各发一次，再报错）。

### 37.6 体积

在线演示带着它模拟的那几台路由器的驱动（华为、中兴 goform、D-Link），控制台不带。按公开记录重查各品牌之后驱动变大：中兴 goform 的读数和签名把在线演示带到 685.3 KiB，中兴和华为的「换写法」写完是 695.4 KiB，所以在线演示的上限由 684 调到 700 KiB（主人说过需要时提高、事后告知）。控制台 338.8 KiB，上限 340 不变。数字是 nodejs.org 的 Node 算的，和 CI 一样。

## 46. 月用量什么时候用路由器记的数（2026-12-23，12-24 重做判断）

### 46.1 为什么

数据分析和年度报告的用量只加烽燧自己量到的：相邻两次读数的计数器之差。两次读数隔得太久（烽燧没在运行、把会话让给了登录路由器的人）就不算，那段时间的流量进不了任何一天。按天的用量又是 v1.12.0 才开始记的，主人的十二月只有最后十天，比路由器自己的当月计数少了一大截。

路由器只保留「本月」和「今日」两个计数，没有往期；往期只有烽燧记下的各账期最后一次读数（`HistoryDay.cycles`，v1.12.0 起连下载、上传分项一起记）。

### 46.2 规则（主人定的）

主人的话：两边都采集，对得上就一样；对不上时，烽燧的数据全就用烽燧的，不全就用路由器按月的；有缺口时谁高用谁。落到每个自然月，[`src/year-usage.ts`](../../src/year-usage.ts) 的 `routerMonth` 这样定：

1. **路由器的计数算得上是这个自然月的**，才考虑路由器的数（见 46.3）。其余一律用烽燧自己的数，不加标记。
2. **烽燧的记录没有缺口，用烽燧自己的数。** 从当月 1 日到烽燧在这个月里的最后一次读数（这个计数器的，或者紧接着它的那个的：时钟快的路由器会在烽燧的月底之前几小时清零），没量到的时间不超过 10 分钟（`GAP_SLACK_MS`：相隔几秒的读数加起来不会正好到秒，升级一次要一分钟，轮询慢的时候新年后的第一个读数在 1 月的几分钟之后）。这时月用量等于各天之和，和路由器的数有出入也不换。
3. **两个数差不到 1%，算对得上，用烽燧自己的数**（`SAME_COUNT`）。一个月里少量了几分钟，差的是谁也读不出来的零头；不这样定，几乎每个月都会被标成路由器的数，而主人要的是默认用烽燧自己的。1% 是我定的数，主人可以改。
4. **有缺口，路由器的数又比烽燧的多出 1% 以上，用路由器记的数。** 所以月用量不会比烽燧量到的少。
5. **烽燧这一年一点用量都没量到时不用。** 那时页面会说「只记录到速率，没有用量」，不拿路由器的计数单独凑一个年度用量。

### 46.3 怎么认定计数是这个月的

主人 2026-12-24 定的：

- 每个月只取带本月标记的最后一次读数，不能用到下个月的。
- 烽燧亲眼看到计数在月初前后清零，才用路由器的月总数。路由器自己报了清零日期的，也可以看这个日期。日期停在旧日子的，再看联网时长（12-24 加的第三种证明，见下面第 3 条）。
- 当月按这个日期显示过的数，过了月不许变小，所以日期和读数一起存。
- **v1.12.0 和更早版本记下的读数全部留下。** 它们没有凭据，也照样显示路由器的数，写明「记到哪一天」；能证明不是这个月的才不用。
- 其余证明不了的显示烽燧自己的数，不加标记。

第一版信了账期起点这个标记，所以会算错：路由器不报清零日期时，起点是按结算日推出来的，每个月都写着「1 日」，计数器从不清零也一样。现在起点只用来排除（写着别的日子就不是自然月），不当凭据。

**日志里多存的几样**（`HistoryDay.cycles[]`，都是可选字段，格式号不变，v1.12.0 读得了）：

- `cleared`：路由器亲口说的上次清零日期。没说、或者说的是将来的日子，存 `null`。按结算日推出来的不存在这里。**每次读数都写这一项，所以没有它的就是旧版本记的**，只读到一次的行也分得清。
- `firstAt`：这段第一次读数的时刻，和 `firstBytes` 一起。没有它的按最晚的可能算。
- `source`：计数是哪台路由器、哪张卡、哪个卡槽的，用来在重启之后认出换了。存的是 IMEI、ICCID、IMSI、卡槽各自的 24 位校验值（FNV-1a）。**它不是匿名的**：知道路由器型号的话，那个型号的 100 万个 IMEI 里可能只对得上一个。它只存在加密的历史里，不出现在 REST、SSE、MCP、设备报告、年终总结、日志和告警里，和 `state.json` 里本来就加密存着的标识同等对待。

- `connectedSec`、`totalConnectedSec`：路由器说的本月联网时长和总联网时长，秒。它们属于这一段的最后一次读数（`at`、`bytes` 那一次）：那次没报就没有，不留旧读数的。只在真读到时写，缺标签时的占位 0 不写。总联网时长只有华为 HiLink 的 `TotalConnectTime`；本月联网时长还有中兴的 `monthly_time`、`flux_monthly_time`、`month_time`，但中兴的驱动没有清零日期，用不上。和 `source` 一样只存在加密的历史里。

路由器报过的清零日期，之后某次读数没带也接着算，这一段不断开；计数变小、换了计数器，或者报了另一个日期（将来的日子也算）就不再算。

旧版本记的行原样留着：新版本接着读同一个计数器时另起一段，不改旧的那段（那天已有 8 段时除外，没有位置了）。

判断都在 [`src/year-usage.ts`](../../src/year-usage.ts)：

1. **`stretchesOf`：每段读数和前一段比，只有三种结论。**
   - `same`，同一个计数器：没变小，或者只少了不到十分之一（路由器重启会丢掉还没存下的一点），不管起点怎么写、中间断了多久。
   - `cleared`，清零了：不到原来的十分之一。原来就是 0 的不算，看不出来。
   - `other`，说不清：少了十分之一以上但没到清零那么少；换了路由器、卡或卡槽；在烽燧里清过零（`closed`）；一天超过 8 段、有读数没留下；或者涨得超过线路能跑出来的量。
   - 没有 `source` 的行沿用前一行的（在烽燧里清过零的除外）。退回旧版本跑几天、停着的时候换了卡，再升级时就认得出来。
2. **涨得太多就不是同一个计数器**（`beyondLine`）：上限每秒 20 Gbit，是 [ITU-R M.2410](https://www.itu.int/dms_pub/itu-r/opb/rep/R-REP-M.2410-2017-PDF-E.pdf) 对 5G 下行峰值的要求（理想条件下），家里的线路远到不了；另加一分钟，因为路由器可能隔一阵才更新计数。日志记读数时也查一次，这样的一跳不算进用量。读到接近 0（不到回来的数的十分之一）不超过 60 分钟、下一次又回到原来的数（差不到十分之一），日志也当成两个计数器，不当成清零：路由器刚启动时可能这样。往前找「原来的数」时跳过这 60 分钟里接近 0 的行，因为午夜前后各读到一次 0 会分在两天里；中间读到过别的数就停在那里，不算误读。路由器前后报了两个不同的清零日期的，或者是在烽燧里清零的，是真的清零。
   - 烽燧自己的用量按同一条规则算：回来的数不低于掉之前的，而且这两次读数相隔不超过 60 分钟、中间读到的全都接近 0，这一跳只计「回来的减掉之前的」。相隔更久、或者回来的数更小，照旧当成清零后又用了这么多。跨年的那一跳分不清是哪年的，不计。v1.12.0 会把整个计数再算一遍。
   - 60 分钟（`FALSE_ZERO_MS`，两处用同一个）是为了轮询慢的时候也认得出来：每 5 分钟读一次、连着两次读到 0，前后就隔了 15 分钟。它和「没有缺口」的 10 分钟没有关系。
   - 代价：路由器不报清零日期，真的清了零，60 分钟内又用到清零前的 1.0 到 1.1 倍，中间读到的还全都接近 0，会少算清零前的那个数。因为要「全都接近 0」又要「差不到十分之一」，少算的不会超过最后一次接近 0 的读数和回来那次之间实际用掉的，和 60 分钟这个窗口多长无关。一天超过 8 段后，掉之前的那个数可能没留下，两个方向都会错：中间真用掉的一段可能少算一次，仍不超过最后一跳用掉的（例：实际 7.1 GB，记成 2.11 GB）；误读又会整个重算（例：100 GB 的计数每 30 分钟误读一次，前 5 次后合计 0.17 GB，第 6 次后 100.36 GB，第 8 次后 300.83 GB，实际 0.24 GB）。v1.12.0 每次误读都整个重算。
3. **`monthBegins`：这个月的计数从哪一段开始。** 先找亲眼看到的清零：清零前最后一次读数不早于月初前 14 小时，清零后第一次读数不晚于月初后 14 小时（`EDGE_SLACK_MS`：没有哪个时区离 UTC 超过 14 小时）。清零后要看路由器对这个计数器第一次亲口报的日子（`cleared`，头几次读数可能没报；按结算日推出来的起点不算）。只看这个月里的读数：月过完之后它才报的日子不算，过完的月不会因此少掉已经显示的数。它是一个新的日子、又不是当月 1 日的，这次清零不算：路由器自己说这个计数是从另一天开始的，多半是换了卡或路由器，标识又没报出来。日期还停在清零前那个日子，或者清零后一直没报日期的，照样算。清零前那次是旧版本记的，没有 `cleared`，就拿它的起点比。找不到再看日期：这个月里最后一次写着「上次清零是当月 1 日」的读数，从它往回接到这个计数器的第一段。那一段之前还有别的读数、而计数没有降到十分之一以下的，日期不算数；月初 14 小时之前就读到过这个计数器的，也不算。

   前两种都没有，再看**联网时长**（`beganAbout`）。有的路由器自动换月时清了月计数，报的清零日期却停在更早的一天。日期就是当月 1 日的不走这里，只按上面的日期规则判断：那里因为更早的读数说明没清过而不算的，这里不能再放行。读数时刻是 `at`，本月联网 `c` 秒，总联网 `t` 秒，清零日期那天的零点是 `D`，月计数开始的时刻就夹在两条线中间：

   - 不晚于 `at − c`：连着的时间不会比计数器存在的时间长。
   - 不早于 `D + (t − c)`：总计数是 `D` 那天清零的，从那时到月计数开始，路由器连着 `t − c` 秒，至少要过这么久。

   两条线都落在月初前后 14 小时以内才算。这和亲眼看到清零的保证一样，用的也是同一个 `EDGE_SLACK_MS`，所以没有另定容差。另外 `c`、`t` 都要真读到，`c` 要大于 0（有的路由器可能一直报 0，这时「最晚」就是读数那一刻，每月头 14 小时里几乎总成立），`t ≥ c`，而且「最早」不能比「最晚」还晚：那说明总共连着的时间比那天到现在还长，那天清的不是总计数。这一项单独检查，因为窗口有 28 小时宽，顺序反了也可能都落在里面。月初 14 小时之前的读数算上一个计数器的，哪怕后来的数更大、看不出中间清过零。

   还有一条反证。`t − c` 是月计数开始那一刻的总联网时长。同一个计数器在月初 14 小时之前也读到过，那次报的清零日期相同、总联网时长却已经比 `t − c` 长，就说明月计数在那次读数之前就开始了，月初没有清过，不算。正好相等的不是反证：可能读完就断网了，到月初才清零。

   主人的 H168-383，2026-12-24 13:44:27 读到：清零日期 2026-11-13，`c` = 2036051，`t` = 3547601，本月用量 1439377046311 字节。最晚是 12-01 00:10:16，离上限还有 13 小时 50 分；最早是 11-30 11:52:30，离下限还有 1 小时 52 分 30 秒。所以 12 月成立。

   这几种不会被认错：

   - 总计数和月计数从 `D` 一起清零之后没再清过，只是中间断网很久：`c = t`，最早就是 `D` 那天，太早。
   - 月中手动清零：也是 `c = t`。日期跟着变了，最晚在月中，太晚；日期没变，和上一条一样。
   - 路由器不报这两个时长，或者本月时长报 0：这一条不适用，照旧。
   - 换了卡或路由器：第 4 条要求这个月里只读到这一个计数器，照样拦住。

   它靠一条假设：路由器报的清零日期是总计数清零的那天。主人的 H168-383 上对得上：现在减去总联网时长，落在 11-13 当天。

   已知的局限：

   - 清零那天越晚、之后断网越久，「最早」就越早，越容易证明不了。那时照旧显示烽燧自己的数。
   - 路由器的时区比烽燧早几小时，它的零点也早几小时，「最早」就会算晚几小时。
   - **那天只清了本期、没清总计数的，烽燧又没有月初 14 小时之前带时长的读数，有一种从数字上分不出来。** 有这样的读数时，多半能靠上面那条反证认出来。没有的时候，总联网时长里混进了清零前的部分。例：11-13 只清了本期，清零前已经连着 17.5 天；之后再没清过，但断网加起来正好 17.5 天。读到的两个时长和「12 月 1 日清零、一直连着」几乎一样，本期却是从 11-13 算起的，12 月会多算。总联网时长比「清零日期零点到读数时刻」还长的，上面那项检查挡得住；断网时间正好抵消的这一种挡不住。H168-383 手动清零是总计数和本期一起清的（[协议文档](protocol.md)里的实测记录），不属于这种情形。
   - 反证没有容差，总联网时长正好相等才不算反证。路由器在月初前断电、换月后才恢复，月初前最后那段读数又早于月初前 14 小时开始时，重启丢掉一两秒总时长，或者两个接口先后读差了一秒，都会被当成反证，那个月就显示烽燧自己的数。很少见，只会偏少。没有加容差，因为没有依据定一个数。
   - 清零前那次读数是 v1.12.0 或更早版本记的时，分不出它的起点是路由器报的还是按结算日推的。清零后路由器报的日子正好等于它，就当成「还是原来那个日子」认下来。要在月初前后 14 小时内看到清零、清零前的读数又是旧版本记的才会遇到；真要多算，还得同时换了卡或路由器、标识没报出来、新报的日子又正好相同。
   - 月中计数又清过一次，日期没变，烽燧没看到，再读到时已经超过原来的数：显示的是清零之后的数。例：12-03 读到 100 GB，12-10 清零，12-24 读到 700 GB，显示 700 GB，少了清零之前那段。只会偏少，不会偏多。
4. **`monthReading`：取哪一次读数。** 从那一段起接着没断的都是它。月初 14 小时之后、月末 14 小时之前读到的，必须都是这一个计数器，起点都和拿来证明的那次读数一样。起点在月内不能变，但不必是当月 1 日：路由器可能一直报着旧日子，亲眼看到清零时也不能被它否决。亲眼看到清零的有一处例外：这个月里只要有读数写着当月 1 日，就认 1 日，没有才认清零后第一次读数的起点。路由器的钟比烽燧快几小时的，清零后头几次读数按结算日还写着上个月 1 日，到烽燧的零点才变成当月 1 日，这样原来认的月份照样认。然后取这个月里最后一次带着这个起点的读数。月底之后的一概不用。
5. **`earlierReading`：上面都没有时，看旧版本留下的读数。** 取它在这个月里的最后一次。下面有一条就不用：
   - 不是在这个月里读的，或者起点写着别的日子；
   - 最后一次读数在当月 1 日 14:00 之前：路由器可能还没清零；
   - 这个计数器在月初之前就读到过，或者前面有别的读数、而计数没有降到十分之一以下；
   - 这个月 14:00 之后还读到过别的计数：月中清过零，或者换了卡、换了路由器；
   - 新版本接着读同一个计数器时，路由器说它上次清零是别的日子；
   - 同一个计数器后来在某个月初的前后 14 小时内都读到过，过了 14 小时还在接着涨：它不按月清零；
   - 新版本亲眼看到计数在这个月月底 14 小时之前清零（前后各有一次读数，后一次不到前一次的十分之一），路由器后来又说那次清零是下个月 1 日：它的时钟快，这个月的计数也是提前开始的。没看到清零的不算：停了几周再开，新的计数已经超过旧的，看不出中间清过零，旧读数照样留着。
6. **`routerMonth`：和烽燧自己的数比**，按 46.2 的第 2 到第 4 条。

新版本记的行走不了第 5 条。一个月前半是旧版本、后半是新版本记的：路由器报了日期，就按第 3 条连着算到月底；没报，就显示旧版本最后一次读数，写「记到升级那一天」。

报告只取这一年的日子。这一年之前最后 3 个有读数的日子（不管隔多久）和之后头 40 个另外拿来（`yearUsage` 的 `beside`），用来看两头的元旦有没有清零。以前保存的副本不重算。

**这个数可能偏少**（但不会少于烽燧自己量到的）：路由器晚几小时才清零、重启丢了没存下的部分、月中停在某一天，或者烽燧停着的时候又清过一次零、再读到时已经超过原来的数。

**这个数可能偏多，烽燧认不出来的情况**：

- **旧版本的月份碰上从不清零的计数器。** 例：12 月 14 日装上时计数已有 800 GB，每天再涨 10 GB，12 月 24 日升级。12 月会显示「路由器记到 12 月 24 日的当月用量 900 GB」，其实 12 月用不到这么多。烽燧在 1 月 1 日前后都读到了它、过了 14:00 还没清零，才改回自己的数。跨月那几个小时烽燧没在运行的，要等到下一个看得到的月初。这是「旧读数全部留下」的代价。旧版本运行期间把结算日改成 1 日、停着的时候换了路由器或卡，也是一样，有的一直认不出来。路由器时钟快几天的，升级后的版本看到过一次那样的提前清零就能挡住；那次清零时烽燧没在运行，或者跑的还是旧版本，就挡不住（例：时钟快 7 天，12 月 5 日到 14 日由旧版本记，显示 1008 GB，到那天实际 672 GB）。
- **退回 v1.12.0 跑了几天，计数器又从不清零。** 例：新版本 12 月 10 日装上，计数已有 3000 GB，12 日到 14 日退回 v1.12.0，之后再升级。12 月 20 日显示「记到 12 月 14 日的当月用量 3672 GB」，实际 960 GB，退回之前显示的是烽燧自己的数。跨过月初之后同样会改回来。退回之前就读到过上个月的不会这样。**没有改，等主人定。** 改法是在 `earlierReading` 里加一个条件：这个计数器的第一段是新版本记的（`all[first].cleared !== undefined`），就不用旧版本的读数。它和「旧版本的读数证明不了也照样显示」字面上有出入。
- **路由器不报清零日期、也不在 1 日自己清零，结算日是 1 日，有人在月底最后 14 小时内手动清零。** 烽燧前后都读到了，就会当成下个月的清零。下个月烽燧有超过 10 分钟没记录到、路由器的数又多出 1% 以上时，就会显示它。多算的是从清零到月底这段时间里用掉的全部流量，不是一个固定的小数目：最多 14 小时，但测试的例子里这段时间用了 260 GB，1 月实际 31 GB，显示 291 GB。平时不会遇到。
- **路由器的时区比烽燧早**（比如容器留在 UTC）：每个月提前几小时清零，这几小时的用量同样会算进下个月。时区差到 14 小时以上（两边在日期变更线两侧）而路由器报了日期时，差多少小时就多多少。
- **路由器报的日期不对。** 时钟快几天，或者报了 1 日但计数没清，烽燧又没有更早的读数可以比：显示的数带着上个月的。
- **烽燧停着的时候换了路由器或卡**，路由器不报 IMEI、ICCID、IMSI 和卡槽，新的计数又更大：接成同一个计数器。旧版本记的行里没有 `source`，前面也没有新版本记的行可以沿用时，路由器报了号码也认不出来。
- **正好在月初前后 14 小时内换成计数不到原来十分之一的路由器或卡**，又没有报这些号码：当成清零，多出的是新计数原有的部分（例：原有 80 GB，显示 1568 GB，实际 1488 GB）。

路由器报的「本月时长」（`MonthDuration`）只用来证明（第 3 条），不当反证。它是联网时长还是距清零的时长，没有在真机上单独核对过。两种都不影响第 3 条：距清零的时长只会比联网时长更长，这时「最晚」正好是清零的时刻，「最早」只会算得更早。

### 46.4 计数停在月底之前

旧版本留下的读数（46.3 第 5 条）总是写明记到哪一天。其余的：路由器最后一次被读到的时刻比月底（还没过完的月份是生成报告的时刻）早 14 小时以上，这个数是「路由器记到那一天的当月用量」，`router.until` 记下那一天，界面照这样写。烽燧自己的记录比的也是同一段时间（从 1 日到这次读数）。

### 46.5 报告里怎么放

烽燧自己量到的数一个都不改：`total`、`months[].bytes`、`days`、`weekday`、`weekend`、`heatmap` 还是原来的意思，按天的平均、最高的一天都靠它们算。显示用的数放在旁边：

- `months[].router?`：这个月显示路由器的数时才有，`{ bytes, down, up, at, until? }`。`down`、`up` 两项都有而且加起来等于 `bytes` 才给，否则都是 `null`。
- `shown?`：各月按显示的数加起来的年度用量（`monthsAsShown`）；没有月份用路由器的数时不出现。
- 控制台的 `shownMonth()`、`shownYear()`（[`web/src/core/year-highlights.ts`](../../web/src/core/year-highlights.ts)）给出「显示的月」和「显示的年」，界面只用这两个。控制台运行时不引用 `src/year-usage.ts`，只取它的类型（`test/browser-shared.test.ts` 守着）。

都是可选字段，保存的副本格式号不变；以前保存的副本没有它们，照原样显示。读副本时核对这几个数自己对得上（`validShown`）：`router.bytes` 比烽燧自己的多；`down`、`up` 要么都没有，要么加起来等于 `bytes`；`until` 是这个月里的一天；`shown` 正好是各月显示的数之和，有 `router` 的月份才有 `shown`。`router.at` 只是记录，不核对。

### 46.6 界面

用了路由器数字的月份才有标记，其余和原来一样：

- 每月柱状图选中时、每月明细那一行写「路由器记的当月总数」（或「路由器记到 X 月 X 日的当月用量」），明细那一行还写烽燧记录到多少；
- 年度用量的大数字下面（年报详细页）和总量那一格写「其中 N 个月用的是路由器记的数」，另列「烽燧记录到的用量」；年报里「用量最多的月份」是这样的月份时也标出来；
- 每月柱状图下有一段说明，一页只说一次。

按天、按小时的明细不补、不估。智能体和接口读到的 `traffic.total` 仍是烽燧自己量到的，`get_year_report` 的说明和「API 参考」写了什么时候看 `traffic.shown`。

### 46.7 测试

- [`test/year-report.test.ts`](../../test/year-report.test.ts)：规则的每一条和边界（10 分钟、1%、十分之一、14 小时）；只有起点写着 1 日不算证据；没看到月初的月份；计数器跨过月初继续数；小幅变小、原来是 0、换过路由器都不算清零；旧文件没有 `firstAt`；按路由器报的日期（过月不变、和更早的读数对不上时不用，隔 1、6、40 天都一样）；按联网时长（主人 12 月的真实读数、两条线的边界各差 1 秒、两条线顺序反了、本月时长报 0、月初之前的读数说明没清过、不该认的每一种）；看到清零而日期停在旧日子，或者换成了另一个日子；旧版本留下的读数，每一条反证各有一例，新版本的行走不了这条路；换了卡或路由器、涨得超过线路上限；路由器清零早或晚几秒、8 小时；月底之后的读数不用；计数停在月底之前的 `until`；下载加上传对不上总数；一年没有自己的用量；保存的副本自己对不上时不读，没有这些字段的旧副本照样读。
- [`test/history-journal.test.ts`](../../test/history-journal.test.ts)：读数经过真实的日志模块再出报告。一月缺三天，路由器清零早或晚几秒、8 小时，起点由清零日期给出或按结算日算，八种都认得出一月。另有第一版算错的三类：空闲的月份、从不清零的计数器（5、10、15 分钟轮询，12 月 23 日才装上）、年中换过时区。中间漏报一次清零日期、午夜前后各读到一次 0。还有主人那种情形（12 月中旬装上旧版本，22 日起才有按天用量，跨元旦前后同一个数、同一个标记；元旦后才升级的也有）、从不清零的计数器在旧版本月份里显示多少、`firstAt`、`cleared`、`source` 的记法、读到一次 0 又回来、时钟回拨几十秒；两个联网时长和读数一起更新、没报就不留、存盘后读得回来。
- [`test/data-upgrade.test.ts`](../../test/data-upgrade.test.ts)：1.12.0 的数据样本读入之后，同一个计数器接着读两次（一分钟后、31 天后，每次都从磁盘重新读入）：新的读数确实记进了日志，清理和存盘之后，原来的读数逐条不变。
- [`test/web-year-story.test.ts`](../../test/web-year-story.test.ts)：`shownMonth()`、`shownYear()`。
- [`test/ui/console.test.ts`](../../test/ui/console.test.ts)：数据分析里这样的月份显示路由器的数和各处的标记，说明只出现一次，按天的明细仍是烽燧记录到的；计数停在月底之前时写到哪一天。同样的读数去掉月初那次清零，页面就只有烽燧自己的数、不带标记。每月头 11 分钟里还没有缺口，用上个月来测「显示」的部分；元旦头 11 分钟没有这样的月份，只做前一项。

没有写成测试的：夏令时切换的月份（月初月末用本地午夜算；复审时用一次性脚本看过三月和十月，没有误判）；真机上路由器清零的实际时刻。

## 50. 品速：路由器报告的名字只用于显示（2026-12-24）

品速的接口在有的固件上报告产品名和固件版本，有的不报告。烽燧给这个品牌的每台路由器同一个型号名（`unnamedModel`，「Pinsu」），写闸门、被关掉的写入清单、实测登记和设备报告都按它算。产品名来了也不换这个名字：换了，主人已经关掉的写入会因为型号变了又打开，登记也对不上。

- 驱动把产品名放在遥测的 `productName` 里，快照把它放进 `marketingName`。它不是型号。
- 识别那一步不为名字多发请求。`CpeMonitor.getDeviceProbe()` 把最近一次轮询读到的产品名和固件版本补进识别结果里空着的两项，只对轮询不报告型号的路由器这样做；补上的不存盘，不进写闸门。
- 轮询的键分三组：信号，状态，产品名和固件版本。路由器拒绝时从最后一组开始去掉再问。
- 重拨是适配器的「先断开再连上」。驱动记着这次会话发过「关」：之后发「开」不再先读开关。

实现依据见 `sources.md` 第 50 节。

## 51. 烽火 Pro 系列的写入（2026-12-24）

Pro 系列（`/fh_api/`）原来只有读数和短信的读取。它的页面自己把锁、网络制式和飞行模式存在 TR-098 风格的节点里，烽燧现在照页面的写法写这些节点，写完按节点回读。

- 写入的应答只用来看路由器有没有明说拒绝；生没生效只看回读：公开记录没有写明应答能不能说明生效。
- 锁小区是 `sendInForms` 的又一处：行里的数字写成文字或写成数字两种写法，名字是 `pro-cell-lock`，规则见第 37 节。写回的是整张表和它的开关。
- 第一代和 Pro 共用三段代码：一次锁的两组频段怎样定（`bandsToLock`）、读小区表（`readCellRows`）、往表里放一个锁（`putCellRows`）。第一代发出的请求没有变。
- Pro 的识别结果带 `variant: "pro"`，写闸门按 `ROUTER_FAMILY_FACTS.fiberhome.variants.pro` 算：现在列了锁频段、锁小区、网络制式、飞行模式和短信的标为已读。
- 联网状态读蜂窝那一路的 `ConnectionStatus`。走网线上网时它说的不是「能不能上网」，所以算未知，断网回退不会据此动手。

实现依据见 `sources.md` 第 51 节。

## 52. 设备报告里的应答结构（2026-12-24）

设备报告的 `answers` 由 `src/answer-shapes.ts` 的 `AnswerShapes` 记录：每个守护进程一份，在 `createFengSuiCore` 里建，经连接设置传到各品牌的传输层。它只看已经读到的应答，不发请求，只在内存里，连接换到另一台路由器（`connection:changed`、`device:changed`）时清空。

驱动给读取起名字，名字在名单上才记：`LanHttp` 有 `saw(名字, 应答)` 和请求选项 `shown`（应答是 2xx 才记）；ubus 由品牌给出方法名单；AT 按固定指令名；加密的应答（烽火、TP-Link）在解密之后交；华为由 HiLink 会话的 `onAnswer` 告知登录之后的 GET，`src/drivers/connection.ts` 按 `SHOWN_ANSWERS` 挑。登录过程里的读取、智能体的接口探查、连接测试都不记。

记录器放在 `src/` 而不在 `src/protocols/`，因为 `src/core.ts` 不能引用协议部件（`test/router-backend.test.ts`）。

值的形状是一张封闭的表（`int(-2)`、`decimal(-2.1)`、`text(n)`、`0x(n)`、`list(n)`、`empty`、`private` 等），可能本身就是数据的键名记成 `*`。一份报告最多 64 条读取。

实现依据见 `sources.md` 第 52 节。

## 53. 中兴 goform 的开发者选项登录（2026-12-24）

中兴 goform 的开发者选项登录（`#ensureDeveloperMode`）是普通登录之外唯一会再发一次管理密码的地方。它只在这次会话的普通登录成功之后发，密码相同，算法不比登录时弱；一次会话最多一次，接受或拒绝都算用掉。它在各种写法开始之前发，不参与轮换。被拒不算登录失败：熔断只看会话开头的登录，会话里的应答碰不到它；锁定照常发，结果以路由器对锁定的应答为准。哪些型号发由 `wantsDeveloperMode` 决定，「支持的设备」的名单与它逐个对照（测试守着）。MC889 依据公开资料加入，未在真机上验证。

实现依据见 `sources.md` 第 53 节。

## 54. 鲲鹏无限的两代接口（2026-12-24）

- 鲲鹏无限有两代网页接口。NROS 2 是这个品牌的本来写法，第一代记成 `variants.nros1`，能做的更少。用哪一代只看状态页上的系统版本（2 及以上是 NROS 2），不为此多发请求；版本读不到时按第一代算。
- 另一种写法「能做的更少」是这个字段一直以来的意思（烽火 Pro 也是这样），所以把第一代记成另一种写法。适配器在开会话之前按这台路由器的写法看短信读不读（`familyCapabilities`）：认出是第一代之后，不为短信开会话；认出来之前按品牌本来的清单。
- 短信、SIM 卡切换、接入点各在自己的文件里（`nradio-sms.ts`、`nradio-sim.ts`、`nradio-apn.ts`），经一个很小的端口使用会话，不各自开会话。
- SIM 卡切换有两种页面。写之前先看这台路由器有哪一种，就用哪一种，所以不走「换写法重试」。
- 切卡和换接入点时，路由器先重启连接再应答。请求发出后丢了应答，不当作失败，接着回读；短信在同样情况下记为「未确认」，绝不再发。

实现依据见 `sources.md` 第 54 节。

## 55. 中兴 zWRT 的 NSA 频段锁与按型号的请求（2026-12-24）

- **zWRT 的 5G 频段锁分两步。** 先按原来的几种写法锁 SA，以它的回读决定整次锁定的结果；生效后再写一次 NSA 那份列表（`nsa-type-1`），有自己的回读和自己的写入记录，不换写法、不重发，也不会让锁定失败。锁定前两份列表说的不一样就不写。会话剩的时间不够也不写，记为 `nsa-no-time`。
- **NSA 列表是谁写的**，单看读数有时分不出来（NSA 原来单独设成 B78，用户又锁了 B78）。驱动按路由器地址在内存里记一份：是原来就单独设的，还是烽燧随锁频写的。读数一变，这条记录就不算数。它不落盘，守护进程重启后只能凭两份读数是否相同判断。
- **回退与解锁**沿用原来的路径：能分别写两份列表就分别写；只能用共用的重置时，重置后 NSA 仍是烽燧锁的样子，就再按路由器自己列出的 NSA 全部频段写一次。
- **按型号加请求头**：读到型号或固件名是 MC7530CA 后，`zte_nwinfo_api` 的每个调用都带 `Z-Mode: 0` 和空的 `Z-Tag`，写法里不再有不带头的那一份。其他路由器的请求不变，被拒后带头重发一次的旧做法也保留。
- **MC7500 的开发者登录**发生在一次会话的第一次射频写入之前，每个会话最多一次，复用刚登录成功的密码，不经过登录熔断，也不属于任何一组写法。被拒之后记在内存里（按路由器地址，连同型号、固件名和密码的摘要，不落盘），不再向这台路由器发这次登录，直到换密码、重新保存连接、固件变了或烽燧重启；剩余次数只剩 2 次或更少、或登录正在倒计时也不发。射频写入照常发出，写入记录里有一条 `dev-login…` 说明这次登录的结果。

实现依据见 `sources.md` 第 55 节。

## 56. 烽火 Pro 系列的其余写入（2026-12-24）

- **重复了会出事的请求只发一次。** 发短信和重启走会话里的 `#command`：路由器拒绝、HTTP 出错、连接根本没到路由器，都算错误；请求已经发出去之后应答丢了不算，路由器可能已经照办。两者靠 `onWire` 分开：它在取到会话标识之后、请求发出之前被调用。
- **短信**：`#command` 一返回就算路由器接受了（`onAccepted`），所以应答丢了的结果是「未确认」，不是「失败」。之后到路由器的短信列表里找这条已发短信，最多看两次。`newlySent` 和第一代共用，第一代的请求没有变。
- **网络制式**：Pro 的会话自己报它的清单（多一个 `wcdma`）。品牌的 `selectableModes` 和锁定用的制式（`MODES`）没有变。
- **读取**：蜂窝设置把锁定设置和 `RoamingEnable` 放在一个请求里读，设备报告里叫 `cellular settings`；移动数据的读取叫 `mobile data`。短信的调用不进报告。
- **移动数据**没有重拨：品牌事实里没有 `reconnect`，重拨仍由闸门拒绝。现在读得到移动数据开着没有，所以断网回退遇到主人自己关掉数据的 Pro 路由器会跳过。
- **候选小区**：`setCellLock` 和 `setCellLocks` 共用 `#lockCells`，一个小区一行；回读比对整张表，不看行的先后。
- Pro 系列现在有第一代的每一项写入。「这次运行还没认出路由器时，写入在自己的会话里被拒」那条测试原来借用 Pro 没有的写入，改用 TP-Link 的 Deco（`test/driver-tplink-deco.test.ts`）。

实现依据见 `sources.md` 第 56 节。

## 57. 中兴 goform：记住被拒的开发者选项登录（2026-12-24）

中兴 goform 的开发者选项登录被拒后会记住（`developerRefusal`，和 `pageDigest` 放在一起，`forgetConnection()` 一并清掉）。只在内存里，不落盘。键是路由器地址、型号、固件，加上密码的 SHA-256：重新载入凭据不会调用 `forgetConnection()`，所以密码要算进键里。

应答 `3`，或者剩余次数比发之前少，算密码错误，不再发。其他拒绝可能是签名的问题，只记「这种签名被拒」；以后的会话换了另一种签名，才再发一次，再被拒就不发了。没有应答的不记。发之前先读剩余次数，剩两次或更少就不发；这次读取放在取 `LD` 之前。

这一步的结果记在写入记录的 `forms` 里，端点是 `zte-goform:DEVELOPER_OPTION_LOGIN`：`developer-login`（接受）、`developer-login-3` 或 `developer-login-failure`（被拒和应答）、`developer-login-not-repeated`（以前被拒过，没有发）、`developer-login-few-tries`（剩余次数太少，没有发）。只在 `endpoints` 里出现、`forms` 里没有的，是没有收到应答。锁定、解锁和回退照常发，熔断不受影响。依据公开资料，未在真机上验证。

只改了中兴 goform 自己的驱动，共用的登录代码没有动。zWRT 的 MC7500 有同样的规矩，在它自己的驱动里（第 55 节）。实现依据见 `sources.md` 第 57 节。

## 58. 让路由器自己扫描附近的基站（2026-12-24）

让路由器自己扫描附近的基站是一次写入，不是读取：扫描会断网，所以它走 `SessionBackend` 的写路径（写闸门、审计、写入记录），后台每 60 秒的那次仍然只读路由器现成的列表。

动词叫 `scanNeighbors`，品牌驱动里是 `DriverSession` 上可选的方法，返回的列表和读附近的基站一样。结果由 `CpeMonitor.keepNeighbors` 存下并发出 `neighbors` 事件，和后台读到的走同一处，控制台不用新画面。空列表不替换之前的。

这个写操作的会话上限是 150 秒，记在 `CONTROL_HOLD_MS`，和搜索运营商同一种办法，其他写入仍是默认的 90 秒。

中兴的扫描会关掉移动数据。驱动把「打开数据」记成会话欠路由器的请求（`LanHttp.owe`），会话中途被截断时，它在注销之前补发。

能力登记表里，这一项（`neighborScan`）和读取放在同一列「附近的基站」，并标了 `rare`：只有少数接口才有的功能。一个品牌没有实现它时，这一列的格子只看其余功能，表下也不写「只有读取」：H168-383 和 H165-383 那两格仍是 ✓，不会因为华为没有这种扫描降成 △。有它的品牌照常并排标出（`?`、`?/△`、`?/—`）。`rare` 的功能排在它那一列的最后，这样少了它的格子里符号的先后仍然对得上。

在线演示量出来是 700.5 KiB（首屏 158.5 + 按需 542.0），过了 700 的上限：这一层没有给演示加驱动，多出来的是操作登记和型号清单里的文字，演示跟着守护进程的服务一起带着。上限调到 704 KiB（主人说过需要时提高、事后告知）。控制台 339.1 KiB，上限 340 不变。数字是 nodejs.org 的 Node 量的。

这一层没有做控制台按钮，只能从 REST 和智能体的工具使用；按钮后来加了，见第 60 节。

中兴 zWRT 与鲲鹏无限 NROS 2 都是依据公开资料，未在真机上验证。实现依据见 `sources.md` 第 58 节。

## 59. 鲲鹏无限 NROS 2 的已读状态由烽燧自己记

依据公开资料，未在真机上验证。出处与请求见实现依据第 54、59 节。

- **规则**：路由器标已读的写法和删除共用一个接口、只靠一个附加字段区分时，烽燧不发，改为自己记。品牌事实 `smsReadState: "fengsui"` 的注释里写了这第三种原因（前两种：接口没有标已读；一列出就全标成已读）。
- **鲲鹏无限**有了这条事实之后，驱动不再有 `markRead`。`RouterBackend.markSmsRead` 对这类品牌直接返回：不开会话，不经过写闸门，也不留写入记录，所以关掉「发送与管理短信」后仍然可以在烽燧里标为已读。服务层没有为它加任何判断，走的是通则康威、OpenWrt 已经在走的那条路。
- **计数**：这类品牌的 `localUnread` 恒为 0，否则角标会一直停在路由器的数字上。鲲鹏无限把路由器的新短信条数放进 `newest`（`SmsCounters`），变了就同步；`newest` 的说明从「最新一条的存储句柄」放宽成「随新短信变化的一个数」。
- **未读数怎么显示**：控制台的角标一直取烽燧的数和路由器的数里较大的一个（`unreadBadgeCount`）。Telegram 的 `/status` 原来在路由器报了数时只用路由器的，这类品牌上就一直是 0；现在用同一个规则。
- SMS 在 NROS 2 上还没有随任何版本发布过，没有存下来的数据要迁移，数据格式号不变。

## 60. 控制台「附近的小区」里的「让路由器扫描」按钮

依据公开资料，未在真机上验证。写入本身见第 58 节，这一节只讲控制台。

- **两个按钮，两件事**：「立即扫描」是读取（`POST /api/neighbors/scan`），只读路由器现成的列表，不断网。「让路由器扫描（会断网）」是写入（`POST /api/neighbors/router-scan`），路由器自己扫一遍，移动网络断开约一分钟。按钮的名字里直接写了「会断网」，不靠提示文字区分。
- **什么时候显示**：`web/src/core/neighbor-scan.ts` 的 `routerScanOffered`。只有守护进程报告 `neighborScan` 这项写入是 `enabled` 或 `verified` 时才显示；主人在「烽燧设置 → 设备」关掉了、路由器没有这项、型号还不知道，都不显示，面板和以前一样。这和锁小区按钮（先显示、由守护进程把关）不同：大多数路由器没有这项写入，先显示再消失会晃一下。
- **确认框**：用控制台原有的确认框。正文说清四件事：路由器自己扫、断网约一分钟、结果最多等两分钟、只发一次并且烽燧不会自己扫。未验证的写入照例多一段 `ctl.experimental_note`。取消什么都不发。
- **等待**：「正在扫描」的状态放在面板里，不放在按钮上，重画、切到短信页再回来都不会再发一次。这期间「立即扫描」不显示，其余照常可用。控制台等这个请求 240 秒（和搜索运营商同一个上限）：会话最多 150 秒，前面还可能要排队。整页刷新之后页面不知道有扫描在进行，会再显示按钮，但不会自己发，仍要点按钮并确认。
- **结果**：扫到了，列表换成扫到的小区，提示「路由器扫到 N 个小区」。没扫到，提示路由器没扫到或还没扫完、没有再发一次、原来的列表还在；服务端那句英文说明不直接显示。路由器或写闸门拒绝，用控制台平常的写入失败提示。
- **读不到列表的路由器**：路由器自己的列表读不出来（面板本来显示「此型号不提供」）、但它自己扫到了小区时，面板显示扫到的小区（`missingNeighbors`）。
- **晚到的旧列表**：控制台成批载入快照时（`Store.loadSnapshots`），附近的小区原来是无条件写进去的，请求发出之后才到的扫描结果会被晚到的旧列表盖掉。现在和已连接设备一样：发出请求之后列表又更新过，就保留更新的。
- **测试**：不碰 DOM 的规则在 `web/src/core/`（`test/web-neighbor-scan.test.ts` 5 条，`test/web-shell.test.ts` 多 2 条）。浏览器测试是单独一个文件 `test/ui/neighbour-scan.test.ts`（2 条，每个文件有自己的时限）：鲲鹏无限 NROS 2 的模拟路由器上有按钮，取消什么都不发，确认后显示等待状态再显示小区，没扫到时列表不变，手机宽度不横向溢出；H168-383 上没有按钮。`scripts/demo-router.ts` 的 `inFront` 只给测试用：站在模拟路由器前面，记录、按住或代答请求。中兴 zWRT 的驱动真的要等 30 秒才读结果，所以浏览器测试不用它。
- **体积**：控制台量出来是 340.3 KiB（首屏 146.6 + 按需 193.7），过了 340 的上限 0.3 KiB：多出来的是确认框正文、两句结果提示和按钮名的中英文，加上面板里的等待状态。上限调到 341 KiB（主人说过必要时调整）。在线演示 707.0 KiB（159.1 + 547.9），上限 712 不变。数字是 nodejs.org 的 Node 量的。

**没有做的**

- 整页刷新后不知道上一次扫描还在进行（见上）。守护进程不拒绝排在后面的第二次扫描。
- 从这台路由器自己的移动网络访问控制台的人，扫描期间连接会断，页面多半报网络错误，其实扫描成功了。确认框里没有单独说这一点。
- 守护进程下一次后台读取（每 60 秒）会用路由器现成的列表换掉扫到的小区，那份列表可能更短。这是第 58 节就有的行为。
