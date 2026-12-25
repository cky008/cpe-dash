# 烽燧实现依据

> **写什么**：每个品牌每项能力用的接口与出处（资料库的文件与行号、厂商手册、开源项目的地址、提交与许可证），以及查过却没有找到记录的地方；一个里程碑一节。[`AGENTS.md`](../../AGENTS.md) 第 4 节第 1 条要求每项实现把依据记在这里。  
> **从哪来**：2026-11-11 从 [`architecture.md`](architecture.md) 拆出，正文未改，只给指向其他文件的节号加了文件名。节号沿用拆分前的编号（第 18 节起），与 [`architecture.md`](architecture.md)、[`audits.md`](audits.md) 共用一套，所以代码注释里的「§18.4」仍然有效。  
> **另见**：架构（含第 17 节多品牌与统一后端、17.3 规范交叉审计）见 [`architecture.md`](architecture.md)；各轮审计见 [`audits.md`](audits.md)。

---

## 18. v1.9.0：各品牌的能力补齐（2026-11-10 起，按里程碑记录）

v1.9.0 分成几个里程碑，一个里程碑一节。每个里程碑推送之后 CI 与 CodeQL 全绿、三类告警清零才算完成；发版是单独的决定。这一版的规则写在 [`AGENTS.md`](../../AGENTS.md) 第 4 节（记录了就实现；实现了的写入默认开启、保护不变；每类能力是一个后端动词；H168-383 的请求不变；只说验证过的；即使有记录也不实现的几类），下面每一节只记当时的决定、依据和验证。

### 18.1 第 1 步：实现了的写入，在未验证的路由器上默认开启

**决定（主人，2026-11-10）**：烽燧已经实现的写入，在没有验证过的路由器上不再默认拒绝，而是默认开启、可以逐项关闭；没有实现的写入仍然拒绝。v1.6.0–v1.8.3 的做法是默认拒绝、逐项输入型号同意（architecture.md 17.2、17.5 第 1 条记的是当时的状态）。这一步没有新增任何路由器接口，也没有参考新的外部项目：通用写入的请求格式仍是协议附录 A.11，其他品牌的写入仍是 17 节审计过的驱动。

**闸门（[`src/device-access.ts`](../../src/device-access.ts)）**

| 以前的状态 | 现在的状态 | 闸门 |
| :--- | :--- | :--- |
| `consented`（用户同意了） | `enabled`（烽燧为这台路由器实现了，默认） | 放行，作为实验性写入 |
| `available`（可以同意，还没同意） | `disabled`（用户关闭了） | 拒绝，`409 DEVICE_WRITE_DISABLED` |
| `unsupported`、`not_implemented` | 不变 | 拒绝，`409 DEVICE_UNVERIFIED_READ_ONLY` |

- 「实现了」由每个品牌自己的清单决定：`ROUTER_FAMILY_FACTS[品牌].writes`（[`src/router-family.ts`](../../src/router-family.ts)）。此前所有驱动共用一份 `DRIVER_WRITE_FEATURES`，HiLink 另用 `EXPERIMENTAL_FEATURES`；现在闸门对两者用同一条规则，某个品牌以后多实现一项写入，只改它自己那一行。HiLink 型号仍然要求识别探测找到这项写入回读所读的接口（附录 A.11 的「能力判断」），找不到是 `unsupported`。
- `schedulerStatus.device.writes` 在未验证型号上从 `read_only` 改为 `experimental`：这个值不再表示「只读」，哪些写入可用看 `features`。
- 解除锁定仍然跟着两种锁定走（任一项开着就放行）。MCP 的 `unlock_rf_locks` 以前只按 `bandLock` 判断是否列出，所以只开着锁小区时智能体能锁不能解；现在按动作问闸门（`McpToolProvider.routerWriteActions`），与调度器一致。

**关闭清单（[`src/console-settings.ts`](../../src/console-settings.ts) 的 `disabledWrites`）**

- 按「型号 + 功能」记录，加密存在 `settings.json`。**换型号时不清空**（替主人定的）：条目各自带着型号，闸门只认当前型号的条目。换上另一个型号，它从「实现了的都开着」开始；换回原来的路由器，关掉的仍然是关的。理由：关闭表达的是「我不要在这台路由器上做这件事」，换回同一台时仍然成立；而把它带到另一个型号上没有依据。旧的同意清单在换型号时清空，是因为同意必须对着具体型号重新确认，关闭没有这个问题。清单最多 120 条，超出时丢最早的。
- 守护进程启动时还不知道型号（例如 `state.json` 丢了）时，清单原样保留，识别出型号后照常生效。旧做法在这种情况下会清空同意；关闭清单不清空，因为「看不到路由器」不是把写入重新打开的理由。
- 旧版本存下的同意记录（`experimental`）读入时忽略、下次保存时去掉，不会被解释成「没同意的就是关闭」：升级后所有实现了的写入都是开着的，这是这一版默认行为的改变，写在 `CHANGELOG.md` 的 `### Upgrading` 里。`cpe-dash doctor`、`backup`、`restore` 对新旧文件都通过（[`test/maintenance.test.ts`](../../test/maintenance.test.ts)）。

**保护不变，安全网扩大（[`src/self-heal.ts`](../../src/self-heal.ts)）**

- 每次写入只发一次、同一会话回读、回读不一致告警，控制台每个写操作的确认框，MCP 的 `confirm: true`、总开关与令牌权限，都没有改动。
- 断网 3 分钟的回退以前只看守 AI 智能体（MCP）发起的锁频。现在未验证的路由器上任何入口的锁频段和锁小区都看守：`CpeControlService.onExperimentalLock` 在写入生效后通知 `WanSelfHeal.guardExperimentalLock`，不再看调用方是谁。锁频段写回锁前在同一会话里读到的 LTE 频段；锁小区没有可以写回的设置，回退是解除全部锁定（`RouterBackend.lockCell` 为此返回这次写入是不是实验性写入）。final-4 起写回锁前读到的 LTE、NR 频段与网络制式：当时只有华为的通用锁频（只锁 LTE），之后各品牌的驱动都能锁 NR 频段、带上网络制式，只写回 LTE 会让 NR 频段和制式停在锁定的样子（F4-003）。现在锁前的 LTE 频段之外，这次锁定改了的 NR 频段与网络制式也一起存下（`SavedBandSetting`）；锁前 LTE 是全部频段或读不到、或这次锁定改了的哪一项锁前读不到时，回退改为解除全部锁定，绝不只写回一半。
- 它独立于 `LOCK_ROLLBACK_AFTER_MIN`（取两者中较长的窗口），并且在守护进程重启后接着算：看守标记与锁前的频段设置随锁定看守一起存进 `state.json`（`selfHealLockWatch.guard`、`restoreLteMask`，final-4 起另有 `restoreNrMask` 与 `restoreNetworkMode`，只在这次锁定改了它们时存在），重启时按锁定的时间重新算出同一个期限，已经被 WAN 证明可用或已经回退过的锁定不会再看守。存下的掩码不是十六进制掩码（NR 也可以是 `all`）、或网络制式不是驱动的四种之一时，整组都不写回，改为解除全部锁定；v1.9.0 存下的记录只有 LTE 掩码，照旧只写回 LTE（那时的锁定没有存 NR 与制式）。v1.8.3 存下的看守记录没有这个标记，按原来的规则处理。

**各入口**

- 错误码：被关闭是 `409 DEVICE_WRITE_DISABLED`（`DeviceWriteDisabledError`，`DeviceReadOnlyError` 的子类，所以各适配器原有的处理都还成立），没有实现仍是 `409 DEVICE_UNVERIFIED_READ_ONLY`。
- MCP `set_experimental_write` 保留名字（替主人定的）：名字说的是「设置一项实验性写入开不开」，新含义仍然成立，改名只会让已经接入的智能体失效。它不再接收型号；`enabled: false` 关闭，`true` 恢复。
- 一键 AI 智能体测试只打开智能体的开关和令牌权限，不再碰任何一项写入的开关；主人关掉的写入，测试不会重新打开。结束测试只恢复这些设置。提示词只改了两处会说错的话（看不到工具时去看这项写入是不是被关掉了；没通过的那一项请主人关掉），其余留给后面的里程碑。
- 控制台：页头从「未验证型号 · 只读」改为「未验证型号」；「烽燧设置 → 设备」的开关默认是开，去掉输入型号的同意框，开关旁和每个写操作的确认框里保留「没有在真机上验证过」。
- 在线演示的页面内后端用同一套规则（`web/src/demo/device.ts`），与守护进程逐项对照（`test/demo-backend-other.test.ts`）。这一份重写与对照测试在 2026-11-14 删掉了，演示直接跑守护进程的服务（architecture.md 19.10）。

**验证**

- H168-383 的请求序列与写入报文在这一步前后逐字节相同：用以前留下的请求序列比对工具，在 v1.8.3 的代码和这一步的代码上各跑一遍严格模拟路由器（26 个操作、233 个请求、22 次写入：登录、每种轮询、短信同步与发送、全部写操作、连接测试、密码错误后的熔断），输出完全一致。仓库内的 [`test/h168-wire.test.ts`](../../test/h168-wire.test.ts) 同样通过。
- 闸门、关闭清单、两种错误码、安全网、MCP、Telegram、一键测试与控制台各有测试；浏览器测试覆盖开关默认是开、关闭与恢复各一次点击、页头在最长的徽标下不溢出。
- 体积：控制台 154.9 / 160 KiB，演示 190.0 / 200 KiB，没有调上限（去掉同意框的文字后略有减少）。

**已知限制**

1. 重拨、移动数据、路由器开关、访问控制和短信仍由服务直接打开华为会话，没有搬到 `RouterBackend` 动词后面；其他品牌上它们是 `not_implemented`。后面的里程碑逐项搬。
2. 「支持的设备」页的符号还是 ○ △ ? ×，这一步只把图例里的说法改到如实；符号和按型号列表留给下一个里程碑。
3. `docs/screenshots/experimental-writes.webp` 拍的是已经去掉的同意框。截图只在发版时重拍，所以指南里暂时不引用这张图；`scripts/screenshots.ts` 里这一张的步骤已经改成拍开关列表。

### 18.2 第 2 步：「支持的设备」按型号列出，四态符号，从报告到 ✓

**决定（主人，2026-11-10）**：「支持的设备」不再一个品牌一行，而是记录过的每个型号一行，按品牌分节，所有品牌用同一个生成器；符号换成 ✓ ? △ —，烽燧还没有做的格子留空；「有人在真机上确认 → 登记 → 表里变成 ✓」这条链路在所有品牌上走通。这一步没有新增路由器接口，也没有参考新的外部项目。

**型号清单（[`src/device-catalog.ts`](../../src/device-catalog.ts) 的 `DEVICE_CATALOG`，248 个型号）**

- 起点是`docs/dev/device-notes.md`（两份资料库的汇总），再逐个对照两份资料库各协议文档开头的「适用型号」表，补上汇总里漏掉的：华为 B818-260、B612s-25d、B310As-852、E5785Lh-22c、E8372h-320、N5368X，源 Link SRT873，鼎桥 MT5700M-CN；中兴 MU5001A、U50S、MC889A Pro、MF286A；品速 PS-R500、PS-R600、PS-M50；通则康威 ZLT X21G、ZLT S20；移远 RM520N-CN、RM521F-GL、RM502Q-GL、RM505Q-AE、RM510Q-GL、RG520N-EB、RG501Q-EU、RG502Q-EA、RG650V、EM160R-GL、EM12-G、EC25、EC200U；广和通 L860-GL、L850-GL；OpenWrt 整机 Suncomm O1 / O2 / O8 Pro、Kunlun CP520、QWRT RM520N、ROOter；展锐 / 高通公版 SRT838、SRT853、CPE905、FNR310、A50、H80、T1（资料库 B 的品速 / ODM 一节）。原表里来自 huawei-lte-api「Tested on」清单的型号（E5180s-22、B612-233、E3131、E3531、E5530As-2、E8231 等）保留。
- 没有列：品速那一行里的 `X55`、`X62`（高通基带的名字，不是型号）；`C8-52x`（型号的写法模式）；公版表里的 `NX200`、`C8-660`（已在 TP-Link、鲲鹏无限两节）；MediaTek 芯片名。
- 两份资料不一致的地方：ZLT P28（A：5G 室外 ODU；B：4G Cat.4 CPE），按描述更细的 A 记为室外；MT5700M-CN（B：鼎桥 5G 工业 CPE；鲲鹏无限资料：模组），记为模组；G5 系列、U60 Pro、MC8512（A：zWRT，A 的 goform 资料里也有 MC8512 / U60 Pro 分支；B：goform），两套接口都记。
- 每个型号记：所在的节（品牌）、资料里的接口（`families`；有两套时自动识别按 `DETECTION_ORDER` 选第一套，这个顺序从 `src/drivers/detect.ts` 搬到零依赖的 `src/router-family.ts`，控制台和文档构建也能用）、形态（室内 / 室外 CPE、随身路由器、USB 上网卡、模组、工业网关；只有随身路由器有电池，第 5 步要用）、别名（路由器自报的名字与市场名不同时的 `code`，以及其他认得的名字）。D-Link 与 TP-Link 的接口为空，整行留空（第 7 步补）。
- `test/device-catalog.test.ts` 把 `docs/dev/device-notes.md` 各表里出现的型号逐个对照清单，漏一个就失败。

**每一格怎么算**

1. 这个型号走的那套接口实现了什么：`ROUTER_FAMILY_FACTS[接口]` 的 `reads` 与 `writes`（读取项新增 `sms`：HiLink 读短信这件事以前写死在表的生成器里，现在是品牌的事实，第 3 步给其他品牌加短信时只改这一处）。实现了是 `?`，没实现留空。
2. 型号自己的事实（`MODEL_FACTS`）：条件让那几格变 `△`，「没有这项功能」让它变 `—`（目前没有这一类）；没有功能的事实是表下的说明，不改符号。一格包含几个功能、只做了其中一部分时也是 `△`，说明由生成器写出（「只有重启，重拨烽燧在这里还没有做」）。
3. 真机报告：`VERIFIED_FEATURES` 让那一格变 `✓`，`UNSUPPORTED_FEATURES` 让它变 `—`。已验证型号（H168-383）整行 `✓`。
4. 一格里几个功能都有符号但不同时，按顺序列出（`✓/?`），图例这时才加上说明。

目前的型号事实与依据：华为未验证型号锁频段只锁 4G（协议附录 A.11 的通用写入只有 LTE 掩码）、附近的基站读的是 H168-383 的接口（附录 A.10）、USB 上网卡要在 HiLink 模式下；中兴 zWRT 只能锁 5G 小区；中兴 goform 的 MC8020、MC888 系列、MC889 系列、MC8830 锁定前打开开发者选项（驱动的 `wantsDeveloperMode`，测试对照；F50、MF79U 不发）；鲲鹏无限锁 5G 频段要模组报告 5G 频段设置；OpenWrt 的重启只重启模组、广和通模组的网络制式只能自动或仅 5G SA；通则康威部分运营商固件加密连不上；公版那几款资料说用 `http.cgi` 或 `lua.cgi` 变体，烽燧只实现了前一种。这些以前是指南里手写的一段，现在由事实生成到各品牌的表下面。

**页面与搜索**

- 页首是品牌目录，每个品牌一节（锚点 `brand-<节>`，控制台链接用；原来的 `brands` 锚点放在第一个非 HiLink 品牌之前，别的页面还链着它），节首一句写常见地址、怎么登录、在「烽燧设置 → 路由器」选哪个品牌，都取自品牌的事实。表在手机宽度下在自己的容器里横向滚动（文档站原有的宽表样式）。
- 文档站的搜索索引原来每页只留前 6000 个字符，大部分型号搜不到。Markdown 渲染器现在记下每个标题下面的文字，索引随标题带上（每节最多 4000 字），搜索词落在某一节里时直接打开那一节。索引 gzip 后从 36 KB 增到 47 KB，仍然只在打开搜索时加载。

**从报告到 ✓**

- `VERIFIED_FEATURES` 的条目加上品牌（`family`，替主人定的：必填），型号写路由器自报的名字（设备报告的 `identity.model`），所以同名的另一个品牌的路由器不算。闸门（`DeviceAccess.writeState`）对所有品牌都读这份清单：登记过的写入是 `verified`。
- 顺带发现并修了一处：控制台的写操作面板在未验证型号上只列 `enabled` 的写入，登记成 `verified` 的写入反而从面板上消失了；现在一起列出，确认框里「没有在真机上验证过」只对还没确认的写入出现。
- 设备报告末尾加 `checks`：每个功能一行，名字和读 / 写的划分与 `VERIFIED_FEATURES` 相同，结果 `works` / `failed` / `untested` 和依据（读取项所在读取项的状态；写入项写入记录里最近一次的回读）；`access.family` 给出品牌。在线演示用同一个函数按当时的状态算。issue 表单说明了 `checks`，并加了「其他品牌」一项，D-Link、TP-Link 的报告也有地方选。
- 登记步骤写进 `CONTRIBUTING.md`（什么样的报告算数、改哪里、什么时候生效），指南「其他型号与品牌」的「报告兼容性」同步。`test/verified-features.test.ts` 用一条只在测试里的假登记走完整条链路：表里那一格变 ✓、闸门是 `verified`、控制台显示「已验证」、确认框不再提示没验证过、这台路由器的那一行也是 ✓。
- 控制台「烽燧设置 → 设备」只显示这台路由器的那一行：守护进程按闸门所用的品牌与型号算好，放在 `GET /api/device/profile` 的 `support` 里（表里没有的型号按品牌的默认情况，`model` 为 `null`，从不回显路由器自报的名字），并链接到文档站对应的一节；整张表不进控制台的包。

**测试运行器漏报（这一步开工前，主人要求的「测试总数下限」）**

- `scripts/test-count-reporter.ts` 跟 spec 报告器一起跑在 `npm run test:coverage` 与 `npm run test:ui` 里。第一版按「开始了的测试必须报结果」检查，推上去后 Node 22 的 CI 立刻失败：`maintenance.test.ts` 里「backup / restore」这一组开始了却没有结果。追下去发现是运行器自己的问题：进程隔离模式下，每个测试结束时子进程都发出了 `test:complete`，但运行器重新排序报告时会丢掉紧跟在异步测试后面的那个结果（Node 26 丢下一个测试，Node 22 丢这一组的结束）；`--test-isolation=none` 时不丢。把一个故意失败的测试放到那个位置，TAP 报告显示 `fail 0`、整个运行通过。
- 所以报告器改成拿 `test:complete` 核对报告：失败被漏报就让运行失败；通过被漏报只列出来（测试本身是通过的），并且照样计入测试数；各目录跑过的测试数不得低于下限（加了测试就调高）。Node 22 的 CI 现在每次列出那一组。

**验证**

- 这一步没有改华为的请求代码（只改了闸门读 `VERIFIED_FEATURES` 的条件、型号清单和报告），`test/h168-wire.test.ts` 照常通过。
- 体积：控制台 156.1 / 160 KiB（首屏 79.7 KiB，「烽燧设置 → 设备」那一行约 1 KB，在按需加载的设置块里），没有调上限。

**替主人定的**

1. `VERIFIED_FEATURES` 条目必须带品牌，型号按路由器自报的名字写。
2. 一格只做了一部分时标 `△` 并写明哪部分没做，而不是 `?/` 这样带空白的组合。
3. 未验证的华为型号上，附近的基站与锁频段标 `△`（条件见上）；路由器开关和访问控制在这些型号上烽燧不写，留空。
4. 「一个型号的全部功能都登记过之后算不算已验证型号」：我建议不自动算、等固件核对后再手动加；**主人否决**（2026-11-11）：别人提交报告、开了 issue，确认后登记、更新文档即可。所以烽燧在一个型号上实现的每项功能都登记过（或报告为路由器没有）时，它就是验证过的型号（`isReportVerifiedModel`，验证状态 `report-verified`）：控制台与表里称它验证过，不再发 `MODEL_UNVERIFIED`，表里那一行不再有报告链接。它和 H168-383 的区别只在写入：仍按它的品牌发送（`DeviceAccess.writes` 仍是 `experimental`，`generic` 仍为真），绝不走 H168-383 的请求，所以 `VERIFIED_FIRMWARE` 不收这类型号。登记它的提交同时把它写进所有说明「在哪些路由器上验证过」的页面，测试列出这些页面并检查。

**设备报告的摘要**（主人同意的建议，2026-11-11）：控制台生成报告后，在报告上方按 `checks` 显示「能用 N 项」「不能用 N 项」「还没试 N 项」并列出各项的名称（与控制台其他地方同名），方便填 issue 表单的「能用的功能」「不能用或有问题的」两栏。

### 18.3 第 3 步：短信成为后端动词，其他品牌的短信

**决定**：短信不再由 `SmsService` 直接打开华为会话，而是 `RouterBackend` 的动词；资料里查得到短信接口的品牌都实现，实现后默认可用。architecture.md 17.4 记的是 v1.8.3 的状态（两份本地资料库里其他品牌没有可照着实现的短信接口），这一步靠联网检索补齐。

**架构**

- `RouterBackend` 新增五个动词：`listSms`（列表，连同同一会话里读到的计数）、`peekSmsUnread`（有人登录路由器网页期间的免登录未读数）、`sendSms`、`markSmsRead`、`deleteSms`。计数仍然捎带在 `readTelemetry` 的 5 秒会话里，不另开登录。
- `HilinkBackend` 调用的还是 [`src/drivers/huawei/sms.ts`](../../src/drivers/huawei/sms.ts) 里的同一批函数、同样的顺序；`SmsService` 只留下不分品牌的部分（收件人与正文校验、镜像、「路由器接受之后的任何失败都记为未确认」）。验证：请求序列比对工具在重构前后的输出逐字节相同（26 个操作、233 个请求、22 次写入），`test/sms-protocol.test.ts`、`test/sms-service.test.ts`、`test/h168-wire.test.ts` 原样通过。`test/router-backend.test.ts` 新增一条：`SmsService` 不得出现 `executeRead(` / `executeControl(` / `probePublic(`，从华为协议模块只能引入两个不分品牌的校验函数。
- 驱动会话多一组可选的短信方法（[`src/drivers/types.ts`](../../src/drivers/types.ts) 的 `DriverSms`：`list`、`counters`、`send`、`markRead`、`delete`）。`DriverBackend` 把动词交给它们：逐个收件人发送，每个只发一次；第一条发出去之后再有收件人被拒，剩下的记为失败而不重发，也不把已经发出的记成失败。没有某个方法的品牌，对应的写入在会话里以明确的说明拒绝，什么都不发。
- 两个由品牌事实决定的差别（[`src/router-family.ts`](../../src/router-family.ts) 的 `smsReadState` 与驱动的 `keepsSent`，服务层不判断品牌）：
  - **已读状态由谁保管。** 通则康威的接口没有「标为已读」，OpenWrt 的模组一列出短信就把它记成已读（3GPP TS 27.005 的 `+CMGL`）。这两个品牌上已读状态由烽燧自己记：镜像在同步时保留已有记录的已读状态，标为已读不开会话、不写路由器，计数里的未读数恒为 0（角标用烽燧自己的未读数）。后来鲲鹏无限（NROS 2）也这样，原因不同，见第 54、59 节。
  - **路由器留不留发件。** 模组不保存 `AT+CMGS` 发出的短信，所以这类路由器上发出的短信在镜像里是烽燧自己的副本（`localOnly`，全量同步不清掉），而不是等路由器副本来替换的临时记录。
- 计数里新增可选的 `newest`（最新一条的存储句柄）：通则康威没有计数接口，5 秒轮询读的是收件箱第一页；一页满了之后新短信不改变条数，所以连同最新句柄一起比较。
- 公共编解码：[`src/sms/pdu.ts`](../../src/sms/pdu.ts)（3GPP TS 23.040 的 SMS-DELIVER / SMS-SUBMIT、TS 23.038 的 7-bit 打包与扩展表、UCS-2、长短信的 UDH、地址与时间戳）。7-bit 字母表就是 `text-mode.ts` 里编辑框计数用的那一张（现在按 septet 顺序导出），没有第二套；测试核对编码与分段数和编辑框显示的一致。

**各品牌的实现与依据**

| 品牌 | 读取与计数 | 发送 | 标为已读 | 删除 | 依据 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 中兴 goform | `cmd=sms_data_total`（`page` / `data_per_page=500` / `mem_store=1` / `tags=10` / `order_by`），正文是 UTF-16 十六进制；`cmd=sms_capacity_info` 加 `sms_unread_num` | `SEND_SMS`（`Number`、`sms_time`、`MessageBody`、`ID=-1`、`encode_type`、`notCallback`），再轮询 `sms_cmd_status_info&sms_cmd=4`（`3` 成功、`2` 失败） | `SET_MSG_READ`（`msg_id=1;2;`、`tag=0`） | `DELETE_SMS`（每次 20 个 id），轮询 `sms_cmd=6` | zltrouter、ZTE_API_and_Hack、zte-lte-modem |
| 中兴 zWRT | `zwrt_wms.zte_libwms_get_sms_data`、`zwrt_wms_get_wms_capacity` | `zte_libwms_send_sms`，轮询 `zwrt_wms_get_cmd_status`（`sms_cmd: 4`） | `zwrt_wms_modify_tag` | `zwrt_wms_delete_sms`（`sms_cmd: 6`） | zte-cpe-rs、ZTE-SMS-Gateway、open-u60-pro |
| OpenWrt | `AT+CPMS?`、`AT+CMGF=0`、`AT+CMGL=4`（PDU） | QModem 的 `qmodem.send_raw_pdu`（每段一个 PDU，应答里的 `+CMGS` 算发出） | 不写（烽燧保管已读状态） | `AT+CMGD`（长短信的每一段） | 3GPP TS 27.005 / 23.040 / 23.038、QModem 的 rpcd 接口文档 |
| 通则康威 | `cmd 12`（`subcmd` 0 收件箱 / 1 发件箱，`page_num`），`sms_list` 是逗号分隔的 Base64，每条「索引 已读标记 号码 日期 时间 正文」 | `cmd 13`（`phoneNo`、Base64 的 `content`、`cmd 233` 给的 `token`），应答 `message` 为 `0` 即发出 | 没有记录 | 没有记录 | 5G流量监控（VN007+） |
| 烽火 | `FHAPIS` 的 `get_sms_data`（会话 → 短信：`msg_content`、`time`、`childnode`、`isOpened`、`rcvorsend`） | `send_msg`（`recv_number`、`encode_schema: "GSM_8BIT"`、`content`） | `set_value_by_xmlnode`（`…SMS_Recv.SMS_RecvMsg.<n>.isOpened`） | `sms_del_session`（`del_phone`，整段对话） | fiberhome-cpe-lg6121f-sms-notice、fiberhome-cpe、FiberHome-CPE-HA、Codming 的固件分析文章 |
| 品速、鲲鹏无限 | 没有记录 | | | | 见下 |

逐项说明：

- **中兴 goform。** 读的是路由器自己的存储（`mem_store=1`）；SIM 卡存储的取值两处出处说法不一（`0` 与 `2`），所以不读。长短信由路由器自己拼好，一行一条。计数永远用容量接口加未读数这两个请求（列表之后也是）：有固件的未读数滞后于列表，如果两种算法混用，每次轮询都会和上次同步的计数不同而反复同步。有固件会把控制字符直接写进 JSON，解析前去掉。写入都经驱动原有的 `#post`（带 `AD`，不需要它的旧固件忽略）。
- **中兴接口的另一种写法（`/reqproc/`）。** ZXIC 平台的固件（多见于贴牌的 4G CPE / MiFi，包括 ZLT 牌子的一些型号）把同一套接口写成 `GET /reqproc/proc_get` 与 `POST /reqproc/proc_post`：`cmd` 键和 `goformId` 动作相同，短信的字段完全相同，不同的是登录和写入的签名。登录：`cmd=get_random_login` 取随机数，`username` 是用户名的 Base64，`password` 是「随机数 + 密码」的小写 SHA-256 再做 Base64，连同 `cmd=get_token` 的值（登录前为空）作为 `CSRFToken` 一起提交；之后每次写入前取一次新的 `get_token`，原样作为 `CSRFToken`，不带 `AD`。驱动现在两种写法都说：先按 goform 的写法发它一直在发的那个请求（goform 路由器上的请求序列没有变，原有测试原样通过），没有应答再按 `reqproc` 问。这类固件有的只在 `cr_version` 里报自己是谁，这时用版本串开头的平台名作型号。识别品牌时因此多一个免登录的 GET。依据：zltrouter 的协议说明（在 ZTE NV8645 平台的真机上核对过）。
- **中兴 zWRT。** 同一个存储，多一层：网页侧把正文和号码加密。会话向路由器要 RSA 公钥（`zwrt_web.web_crt_get`），把一把 AES-256 密钥（64 位十六进制文本，PKCS #1 v1.5）交给它（`web_http_enstr_set`），之后这两个字段是 AES-256-GCM（Base64 的 IV 12 字节 + tag 16 字节 + 密文）。密钥只在列表或发送时才交换，5 秒轮询不做。没有这套交换的固件按明文字段收发（ubus 对象本身就是明文，open-u60-pro 在设备上这样调用）。发件人号码是否写成十六进制看 `uci zwrt_wms.config.zte_wms_number_encode`。这个固件对删除请求总是回同样的应答、并且不删 SIM 卡上的行，所以删除以列表回读为准，没删掉就告警。
- **OpenWrt。** 模组之上没有短信接口，所以直接说 3GPP TS 27.005。读取、计数、删除经驱动原有的 AT 通道，哪个通道都行。发送要两步（`AT+CMGS=<长度>` 之后在提示符下发 PDU 和 Ctrl-Z），一次只发一条指令的 AT 通道做不到：按 QModem 文档，它的 `qmodem.send_raw_pdu`（`config_section`、`cmd` 为 PDU）替它完成这个交互，所以装有 QModem 的路由器能发送，其他通道上发送在会话里被拒绝、读取和删除可用。顺带把 QModem 自己的 `qmodem.send_at`（要 `config_section` 和 `params.at` / `params.port`，取自 `uci get qmodem`）加进驱动尝试的 AT 通道，否则只有 QModem 的路由器根本连不上。读取会执行 `AT+CMGF=0`（把这个端口切到 PDU 格式，不改任何存储的设置）；读的是模组当前选用的存储，烽燧不改 `AT+CPMS`。存储索引从 0 起，烽燧的句柄是索引加一；长短信按「发件人 + 参考号 + 总段数」拼接，删除时删掉每一段。
- **通则康威。** 来源是一个 VN007+ 的桌面工具，它的请求对齐路由器网页的 `login.js`。没有查到删除和标为已读的指令号（查过：两份本地资料库、GitHub 与 Gitee 上能找到的 VN007 / ZLT 项目、恩山与相关博客），所以这两项不做，删除时明确说明。收件箱和发件箱各自从头编号，发件箱的句柄另加一百万以免相撞。
- **烽火。** 短信在网页自己的 `FHAPIS` 上：请求和应答都是 AES-128-CBC（密钥是这次请求的 `sessionid` 前 16 个字符，IV 固定为 112 到 127 这 16 个字节，十六进制）。三处限制，都在写入之前拦下：① 固件把短信正文拼进命令行（`mn_send_pdu '<号码>' '<编码>' "<正文>"`），所以烽燧只发可打印 ASCII（资料里这个调用只有 `GSM_8BIT` 一种编码），并且拒绝含反引号、`$`、双引号、反斜杠的正文；删除时会话的发件人名同样会进命令行，含其他字符的拒绝。② 路由器按整段对话删除，所以只有选中了这段对话的全部短信才发删除。③ 驱动登录用的是手机 App 的接口（`app_do_login`），`FHAPIS` 就在这个会话里请求；路由器要求网页登录（`DO_WEB_LOGIN`）才应答时，烽燧读不懂它的应答，短信记为「此型号不提供」，**不会为它再发一次密码**（一个会话只提交一次密码，铁律五）。发送后路由器不给结果，以随后的列表里出现一条新的同号码同正文的发件为「已发出」，否则是「未确认」。Pro 系列（`/fh_api/` 路径、请求体带前缀、另一套密钥协商）没有实现。
- **品速、鲲鹏无限：没有做，因为查不到任何接口记录。** 鲲鹏无限的官方说明书写明网页后台和 App 里有短信功能，但没有任何公开资料给出它的请求路径或格式；品速没有查到任何短信相关的资料。查过的地方：两份本地资料库、GitHub 与 Gitee 的代码搜索（`nradioadv`、`get_mgdb_params`、`/action/` 等关键词）、恩山无线论坛与相关博客、两家的官方文档页。

**参考过的项目（只取事实：路径、参数名、取值、应答格式；没有复制代码或测试数据，没有新增依赖）**

| 项目 | 提交（日期） | 许可证 | 取了什么 |
| :--- | :--- | :--- | :--- |
| [exbyte-dev/zltrouter](https://github.com/exbyte-dev/zltrouter) | `60a47a6`（2026-08-20） | MIT | goform / reqproc 的短信列表参数、发送字段、状态槽 4 与 6、id 列表写法、空闲槽不返回状态、未读数不可靠 |
| [paulo-correia/ZTE_API_and_Hack](https://github.com/paulo-correia/ZTE_API_and_Hack) | `7272fc6`（2022-05-03） | 仓库里没有许可证文件 | goform 的列表、发送、删除请求（`notCallback`、`encode_type`） |
| [teixeluis/zte-lte-modem](https://github.com/teixeluis/zte-lte-modem) | `d9abd56`（2024-01-07） | Apache-2.0 | `sms_nv_*`、`sms_unread_num` 等字段名 |
| [1zun4/zte-cpe-rs](https://github.com/1zun4/zte-cpe-rs) | `c85b47b`（2026-11-04） | GPL-3.0 | `zwrt_wms` 的方法与参数、标签取值、字段加密的格式与密钥交换、号码十六进制开关 |
| [Stantastic/ZTE-SMS-Gateway](https://github.com/Stantastic/ZTE-SMS-Gateway) | `2a57b8d`（2026-03-17） | MIT | zWRT 发送的握手与字段（与上一个互相印证） |
| [jesther-ai/open-u60-pro](https://github.com/jesther-ai/open-u60-pro) | `5596b8d`（2026-11-04） | MIT | 设备上 ubus 的明文字段、删除应答不可信 |
| [FUjr/QModem](https://github.com/FUjr/QModem) | `1eae689`（2026-11-08） | MPL-2.0 | `qmodem` 对象的 `send_at`、`send_raw_pdu` 及其参数、UCI 配置的 `at_port` |
| [assad2008/5g-traffic-monitoring-system](https://gitee.com/assad2008/5g-traffic-monitoring-system) | `29ba04b`（2026-07-12） | 木兰宽松许可证 v2 | 通则康威 `cmd 12` / `13` / `233` 的字段与应答 |
| [Curtion/fiberhome-cpe-lg6121f-sms-notice](https://github.com/Curtion/fiberhome-cpe-lg6121f-sms-notice) | `1f3d4a1`（2025-09-12） | 仓库里没有许可证文件 | `FHAPIS` 的加密格式、`get_sms_data` 的结构、标为已读的节点 |
| [upchr/fiberhome-cpe](https://github.com/upchr/fiberhome-cpe)（及其分支 kukume/fiberhome-cpe） | `85a8707`（2026-03-23） | 仓库里没有许可证文件 | 同上（互相印证）；分支记录了 Pro 系列的不同路径 |
| [neon9809/FiberHome-CPE-HA](https://github.com/neon9809/FiberHome-CPE-HA) | `6382cb4`（2026-05-17） | MIT | 同上（互相印证） |

另外读过但没有取用事实的：`obsy/sms_tool`（Apache-2.0）与 `4IceG/luci-app-sms-tool-js`（GPL-3.0，读的是它们的用法说明，烽燧用的是标准本身）、`mattfaraday/vn007`（没有短信接口）。烽火 Pro 系列的两个出处见下面「烽火 Pro 系列」一段。烽火发送与删除的字段、以及正文进命令行这件事，出自 Codming 的《烽火 LG6121F 5G CPE 安全研究》（2026-04-12）。没有许可证文件的仓库同样只取了接口事实。致谢按约定只写在 `other-routers.md` 的「致谢」与两份 README 的致谢行。

**烽火 Pro 系列**（第 3 步之后补上）

- 出处：[kukume/fiberhome-cpe](https://github.com/kukume/fiberhome-cpe)（`facd8fd`，2026-04-04，仓库里没有许可证文件：Pro 系列的路径、`is_encrypt`、密钥的推导、令牌 `JJ8Hs`、网页登录的结果码、TR-069 节点名、`get_sms_data` 与标为已读）与 [xxtg666/FiberHome-LG6851F-SMS-Forward](https://github.com/xxtg666/FiberHome-LG6851F-SMS-Forward)（`ee32f48`，2026-08-10，MIT：同一套密钥推导与 IV，互相印证；另记了令牌本身在 `is_encrypt` 的 `data` 里用 RSA 加密下发）。两者都只取了事实，没有复制代码。
- 接口：与第一代同一套 `{dataObj, ajaxmethod, sessionid}` 调用，路径在 `/fh_api/` 下（`tmp/FHNCAPIS` 免登录、`tmp/FHAPIS` 登录后、`sign/DO_WEB_LOGIN` / `DO_WEB_LOGOUT`）。`is_encrypt` 的 `enable` 为 `1` 时请求体是 6 个随机字符加 AES-128-CBC 的十六进制，IV 是字节 111 到 126；应答同样格式，也可能是明文 JSON。密钥 16 字节：第 5、7、10、11、13 位取令牌的字符，加上会话 ID 第 2 个字符的编码模 3 再减 1；其余位取会话 ID 从倒数第 2 个字符起每隔 4 个往前、减 1，越过开头后从前往后、加 1。
- 识别与会话：先按第一代问 `/api/tmp/FHNCAPIS`，没有回答再问 `/fh_api/tmp/FHNCAPIS`（识别因此多一个免登录 GET）。登录前检查记下这台是哪一代，登录照着走，不再多问；第一代发给路由器的请求一个字节都没变（`test/driver-fiberhome.test.ts` 原样通过）。
- 密钥：令牌先取路由器在 `is_encrypt` 的 `data` 里下发的那个：base64 解开后用这个系列固件里固定的 RSA 私钥（2048 位，PKCS #1 v1.5）解密。私钥取自 xxtg666/FiberHome-LG6851F-SMS-Forward（MIT），那里套的是 PKCS #1 的标签，正文其实是 PKCS #8，仓库里照正文标成 `PRIVATE KEY`（`FIBERHOME_PRO_RSA_KEY`）。它是每台路由器网页里都有的同一把私钥，保护不了用户的任何东西；项目所有者 2026-11-11 决定放进仓库（那个仓库的 README 请求不要外传，已告知所有者）。Node 不再做 PKCS #1 v1.5 解密（防填充预言攻击），所以这里用无填充解密后按 RFC 8017 §7.2.2 自己去掉填充；令牌只接受 5 到 64 个可打印字符。路由器的令牌解不开或打不开应答时，再用资料里记的 `JJ8Hs`。两者都在发送密码之前用一次免登录调用（`get_device_info`）核对；都打不开就抛 `DriverLoginMethodError`：不发密码、不触发熔断。
- 审计：`audit:secrets` 照旧拦所有 PEM 私钥，只按 DER 的 SHA-256 放行这一把（`scripts/audit-secrets.ts` 的 `PUBLIC_VENDOR_KEYS`），工作区与 `git log -p`（跳过行首的差异标记）都按同一规则；改动一个字符、另一种标签或缺结尾行的都会被拦（`test/audit-gate.test.ts`）。仓库的 GitHub 密钥扫描只开了服务商模式，通用私钥不在其中。
- 登录结果：`0` 成功，`1` 别处已登录（让位），`2` 锁定（等 60 秒，熔断），`3` 账户停用（熔断），`4` 密码错误（熔断）。
- 读取：`get_value_by_xmlnode` 的 15 个节点：型号、软硬件版本、RSRP / RSSI / SINR / RSRQ、频段、PCI、`SSB_RSRP`（有值就是 NR 服务小区，否则 LTE）、运营商名、5G / 4G 模组温度（千分之一度）、本月收发字节。制式、频点和辅载波不在节点里，留空。附近的基站在资料里没有，按「此型号不提供」处理。
- 短信：列表与标为已读（`set_value_by_xmlnode` 写 `SMS_RecvMsg.N.isOpened`，写后读列表核对）。发送、删除、锁频、锁小区、重启在资料里没有，短信能力报告 `{ send: false, delete: "none", markRead: "router" }`，控制台不显示发送和删除。
- 接口写法：品牌事实多一个 `variants`（[`src/router-family.ts`](../../src/router-family.ts)），烽火记一种 `pro`：资料里用它的型号（LG6851F）、能读的（信号、短信）与能写的（`smsWrite`）。驱动识别时在身份里报告 `variant: "pro"`（第一代不报告），随识别结果存进 `state.json`；写操作在自己的会话里确认型号时也一并确认写法。闸门（`DeviceAccess.variant`）按「驱动报告的写法，没有报告时按型号在资料里的写法」取这一份事实：Pro 上锁频、锁小区、重启是 `not_implemented`，「烽燧设置 → 设备」不显示它们的开关，请求以 `409 DEVICE_UNVERIFIED_READ_ONLY` 拒绝、不建会话；附近的基站按「此型号不提供」，后台不再去读。驱动会话里的拒绝留作最后一道防线。
- 「支持的设备」：加 LG6851F，格子由同一份写法事实算出（资料里没有的留空）；`ModelFact.variant` 让一条说明只适用于某种写法（`null`：品牌自己的写法），第一代的两条短信说明因此不落到 Pro 上。`GET /api/device/profile` 的 `support` 行同样按闸门取的写法算。

**各入口与保护**

- 闸门：短信写入是这五个品牌清单里的 `smsWrite`，默认开启，可以在「烽燧设置 → 设备」关闭；写入记录只有指令名和回读结果，没有号码和正文。回读：中兴看写后的列表（标为已读、删除）与状态槽（发送），OpenWrt 删除看 `AT+CPMS?` 前后的条数，烽火看写后的列表。
- 镜像、最近删除、通讯录、Telegram、Webhook、MCP 的 `send_sms` 策略（已知号码、每小时限额、`confirm`）都在 `SmsService` 之上，没有改动；每个品牌的测试都走了「遥测捎带计数 → 同步 → 发送 → 标为已读 → 删除 → 最近删除」这条链路里它做得到的部分。存储空间告警只在路由器报告容量时才有（中兴、OpenWrt）。
- REST、MCP 没有新增路由或工具；契约里 `via` 多一个取值 `driver`，`SmsCounters` 多一个可选的 `newest`，`localMax` 为 0 表示路由器不报告容量，`SmsSyncSummary.mode` 是实际做的同步。
- 「支持的设备」表的短信一列由事实重新生成：中兴 `?`，OpenWrt、通则康威、烽火 `?/△`（读取 `?`，发送与管理有条件，条件写在各自的表下）。

**替主人定的**

1. 烽火不为短信再发一次网页登录的密码（见上）；代价是「要求网页登录才给读」的固件上短信不可用。
2. 烽火的发送限制为可打印 ASCII 并拒绝四个字符，而不是照网页的做法转义后发送：网页怎么转义没有记录，而这里错了的后果是在路由器上执行命令。
3. 通则康威、OpenWrt 的已读状态由烽燧保管（鲲鹏无限 NROS 2 后来也是，见第 59 节）；OpenWrt 上发出的短信只留在烽燧里。
4. 已读状态由烽燧保管的品牌，计数里的未读数报 0。
5. 中兴只读路由器自己的存储，不读 SIM 卡存储。
6. 多个收件人在其他品牌上逐个发送；一次最多 4 段、5 个收件人的限制沿用华为的。
7. 一格里读取与写入符号不同时显示 `?/△`（第 2 步定的规则第一次用上），图例随之多出一句说明。

**留给后面的步骤**

- 中兴 `/reqproc/` 写法的固件现在连得上、能读写短信，但「支持的设备」的型号清单里还没有这类型号（两份资料库都没有记）；它们的网络制式取值（`NETWORK_auto`、`TD_W_LTE` 等 4G 制式）和锁频也没有逐项核对。
- 通则康威的写入（`cmd 160` / `161` / `218`）没有带 `cmd 233` 的写令牌，而网页是带的；这一步只在短信发送里带了。
- 烽火 Pro 系列的接口变体。
- 控制台没有按品牌隐藏做不了的按钮（通则康威的删除、没有 QModem 时的发送）：现在是点了之后给出明确的说明。

### 18.4 第 4 步：补齐上一版留下的缺口

**决定**：烽燧对路由器的每一项读写都是 `RouterBackend` 的动词。重拨、自愈重拨、移动数据、安全开关、Wi-Fi 7、天线、Wi-Fi MAC 过滤和上网时段此前由 `CpeControlService` 直接打开华为会话，这一步搬到后端后面；其他品牌按资料实现它们有记录的那几项。architecture.md 17.3、17.5 里因为「资料只有指令名」搁置的几项，这一步查公开资料补齐了应答格式后实现。

**架构**

- `RouterBackend` 新增八个写动词：`reconnect`、`autoReconnect`、`setMobileData`、`setSecuritySwitches`、`setWifi7`、`setAntennaMode`、`setWifiAccess`、`manageTimeRule`。`HilinkBackend` 里是原来的函数、原来的顺序；`DriverBackend` 对一个品牌（连同它的各种接口写法）都没有实现的写入调用 `MutexSessionScheduler.refuseDriverWrite`，拒绝和审计与以前 `executeControl` 在其他品牌上的拒绝完全相同（不排队、不建会话）。`test/router-backend.test.ts` 新增一条：写服务里不得出现 `executeRead(` / `executeControl(`，也不得引入 `generic-writes.ts`、`access-control.ts`。
- 驱动会话多三组可选部件（[`src/drivers/types.ts`](../../src/drivers/types.ts)）：`data`（`enabled`、`set`、可选的 `redial`）、`hosts()`、`setAntennaMode()`。没有某个部件的品牌，对应的读返回「此型号不提供」，写在会话里以明确的说明拒绝（闸门在前面已经按品牌事实拒绝过）。
- **重拨**：路由器有自己的重拨指令就用它；没有的，`DriverBackend` 先 `set(false)` 再在 `finally` 里 `set(true)`，所以断开失败（被拒、会话出错）时也会发「连上」，两条指令各发一次，回读交给之后的轮询（`pending`，和华为通用写入的重拨同一套判断）。断开之后会在同一会话里等路由器报告断开（最多问 8 次、间隔 1 秒），免得「连上」落在断开的过程里。
- **自愈重拨**：会话里先读遥测，WAN 已经连上就跳过（`wan_up`）；能读到数据开关且开关是关的就跳过（`mobile_data_off`，用户有意关掉的）；读不到 WAN 的会话直接失败，不盲目重拨。自愈仍然默认关闭。
- **已连接设备**：`MutexSessionScheduler.executeDriverTopologyRead` 与 [`src/drivers/hosts.ts`](../../src/drivers/hosts.ts) 把驱动列出的设备转成与华为相同的快照：MAC 校验后统一写法、同一台设备只留一次、名字与华为一样经 `sanitizeFreeText` 清理。接入方式新增 `UNKNOWN`（控制台显示「接入方式未知」）：DHCP 租约不说设备是有线还是 Wi-Fi，不猜。
- **流量计数**：`DriverTraffic.counterSource` 记下累计值来自哪个计数器，`CounterRates` 在计数器换了的时候重新开始，模组在 4G 和 5G 之间切换不会被算成一阵流量；`DriverTraffic.todayBytes` 进入快照的「今日流量」（此前所有驱动都是 0）。

**各项的实现与依据**

| 品牌 | 能力 | 接口 | 依据 |
| :--- | :--- | :--- | :--- |
| 中兴 goform | 重拨、移动数据 | `DISCONNECT_NETWORK` / `CONNECT_NETWORK`（带 `notCallback=true`，照常签 `AD` 或 `CSRFToken`），应答 `result: success`；回读 `ppp_status`（路由器没有可读的开关，只有连接状态，所以连接没跟上记为「未知」而不是不一致） | 两份资料库（A 第 290–291 行，B 第 331 行） |
| 中兴 goform | 已连接设备 | `cmd=lan_station_list`（`mac_addr`、`hostname`、`ip_addr`、`connect_time` 秒）与 `cmd=station_list`（`mac_addr`、`hostname`），各自单独问，和路由器网页一样 | 资料 B 只有名字；格式取自 zte-mce888-ultra-daemon 的接口样本与 ZTE MF823 固件网页的 `service.js` |
| 中兴 zWRT | 重拨、移动数据 | `zwrt_data.get_wwaniface`（`enable`、`connect_mode`、`roam_enable`、`connect_status`）与 `set_wwaniface`：照路由器 App 的写法带回当前的 `connect_mode`（打开时为 1）和 `roam_enable`，读不到时退回资料 A 的最简写法（`source_module`、`cid`、`enable`）；回读 `enable` | 资料 A 第 226 行；open-u60-pro 的 `mobile.rs` |
| 鲲鹏无限 | 重拨、移动数据 | 模组桥接的 `/api/dialup/mobile-dataswitch`（GET 读 `<dataswitch>`，POST 带 `?token=` 写 0 / 1）；资料说切换它就是重拨 | 资料 A 表 3.2 第 13、14 行 |
| OpenWrt（装有 QModem） | 重拨、移动数据 | QModem 的 rpcd 对象 `qmodem`，每次带模组的 `config_section`：`modem_hang` / `modem_dial` / `modem_redial`（应答 `result.status` 为 `1` 即执行了；有专门的重拨，不用先断开再连上），`dial_status` 的 `running`（拨号进程在不在跑，即数据开关）作回读，`get_connect_status` 的 `connection_status`（`Yes` / `No`）作为遥测里的 WAN 状态（没有 QModem 时仍按有没有服务小区）。QModem 的拨号进程拥有数据连接，用 netifd 停掉网络接口并不会断开它，所以不走 netifd；没有 QModem 的路由器在会话里拒绝、什么都不发 | 资料里没有；QModem 的 `usr/libexec/rpcd/qmodem`、`luci-app-qmodem-next` 的 `qmodem.js` 与 `lib/netifd/proto/qmodem_runtime.sh` |
| 鲲鹏无限 | 天线 | `/api/device/antenna_set_type`，`0` 自动、`1` 外置、`2` 内置（`3` 混合不提供）；H168-383 的 1 / 2 与它相反，各按各自的资料写；回读按 HiLink 的写法 `GET antenna_set_type`，读不到为「未知」 | 资料 A 表 3.2 第 16 行 |
| 鲲鹏无限 | 已连接设备 | `/cgi-bin/luci/nradio/client/all_list` 的 `result.client[]`：`mac`、`hostname`、`type`（`wired` 或 Wi-Fi）、`frequency`（含 `2.4` / `5.` 分出频段）、`rssi`、`exsit`（`1` 为在线，页面只列这些） | 资料 A 表 3.1 第 5 行只有路径；格式取自 C2000 MAX 固件解出的 `nradio_status/terminal.htm`（ssh-nradio-plugin-installer） |
| 鲲鹏无限 | 硬件版本、PLMN | 识别时读一次模组桥接的 `/api/device/information` 的 `<HardwareVersion>`；`cpe_4.isp` 是数字时作为 PLMN 并按表命名运营商 | 资料 A 表 3.2 第 8 行、4.2 节 |
| OpenWrt | 流量 | 移远：4G 读 `AT+QGDCNT?`，5G（SA、NSA）读 `AT+QGDNRCNT?`，都是 `<bytes_sent>,<bytes_recv>` | 资料 B 第 117 行只有名字；格式取自移远 5G 模组 AT 手册（Helium_DPU 仓库里的转写，第 9.7 节）与 EC25 手册的 `AT+QGDCNT`；QManager 记录了 SDX55 固件把 `QGDNRCNT` 两个字段写反、SDX65 两个计数器互为镜像，烽燧按手册的顺序读 |
| OpenWrt | 载波聚合（广和通） | `AT+GTCAINFO?`：`PCC:` 一行（服务小区，已由 `AT+GTCCINFO?` 读到）与每个辅载波一行 `SCC <n>:state,ul_cfg,band,pci,earfcn,dl_bw,ul_bw,dl_mimo,ul_mimo,dl_mod,ul_mod,rsrp`；频段码 LTE 为 100 + 频段，NR 为 500 + 频段或 5000 + 频段；`state` 为 2 才是激活的；LTE 带宽是资源块数（6/15/25/50/75/100），NR 带宽各固件编码不同，不填；RSRP 已是 dBm | 资料 B 第 16 行只有名字；格式取自 luci-app-5gmodem 的 `docs/modems/fibocom.md` 与 QModem 的 `vendor/fibocom.sh` |
| OpenWrt | 已连接设备 | LuCI 的 `luci-rpc` `getDHCPLeases`：`dhcp_leases`（`macaddr`、`hostname`、`ipaddr`、`expires` 秒或 `false`）、`dhcp6_leases`（`ip6addr` / `ip6addrs`，按 MAC 合并）。租期不能用来判断在线，整表不计入在线设备数量或时长。没有 LuCI 的路由器读为「此型号不提供」 | LuCI 的 `libs/rpcd-mod-luci/src/luci.c` 与状态页 `40_dhcp.js` |
| 通则康威、烽火 | 运营商 | 路由器只报 PLMN，按两份资料里的大陆运营商对照表命名（CMCC / CUCC / CTCC / CBN），其他号码留空 | 通则康威资料第 958–975 行、烽火资料第 199 行 |
| 品速 | PLMN | `mnet_operator_name` 是数字时作为 PLMN 并按表命名运营商 | 品速资料第 259 行 |
| 烽火 | 今日流量 | `todayRxBytes` + `todayTxBytes` | 烽火资料第 233–234 行 |

**两份资料互相矛盾的中兴细节（architecture.md 17.3），查公开出处裁决**

| 项目 | 资料 A | 资料 B | 公开出处 | 处理 |
| :--- | :--- | :--- | :--- | :--- |
| `AD` 签名的种子 | 只有 MC888 拼接 `cr_version` | 一律拼接 | ZTE-Web-Script 与 UFI-TOOLS 的接口文档都是 `hash(hash(wa_inner_version + cr_version) + RD)`，不分型号 | 维持一律拼接（驱动原本如此） |
| 解除锁小区 | `1` / `1,1,1,1` | `0` / `0,0,0,0` | ZTE-Web-Script 写 `lte_pci_lock=0`、`lte_earfcn_lock=0`、`nr5g_cell_lock=0,0,0,0` | 改为写 0；读回仍把 0 和 1 都当作未锁 |
| 5G 锁小区的子载波间隔 | 编码 0 / 1 | kHz 数值 | ZTE-Web-Script 写 `pci,arfcn,band,30`，并只接受 15 / 30 / 60 / 120 / 240 | 改为 kHz；第 2 支（`Z5g_lockcell_scs`）原本就是 kHz |
| 自动制式的名字 | `WL_AND_5G` | `NETWORK_auto` | 两种都存在：ZTE-Web-Script 列的是 5G 路由器的 `WL_AND_5G` 一组；4G 固件（`reqproc` 写法与 MF286A 一类）用 `NETWORK_auto` | 两种都支持：路由器读回的制式是 `NETWORK_auto` 时按 4G 固件的名字写，并拒绝 5G 制式 |
| 按 `cr_version` 判第 4 支 | 有 | 无 | 没有找到出处 | 维持按硬件版本与型号判断 |
| 32 位 `LD` 的 MD5 登录 | 无 | 有 | ZTE-Web-Script 的登录是 `SHA256(SHA256(password) + LD)`；没有找到 MD5 写法的出处 | 维持不发密码 |
| 登录结果 `2` | 锁定 | 锁定 | 中兴自己网页的 `service.js`：`2` 是 duplicateUser（另一个用户已登录），`4` 是本机已登录、按成功处理 | 结果 `2` 时读路由器的剩余次数：还有次数且没有锁定，视为别处已登录、让位；有锁定或读不到次数，仍按锁定熔断。`4` 让位（这个会话不是烽燧这一次开的，可能属于同一台机器上的人；含义与理由见 22.3） |

**中兴的「有人在线」检查（这一步的第 5 项）：查过，没有可用的标志**

- `loginfo`：中兴自己网页的 `service.js` 用 `loginfo == "ok"` 判断「本机」是否已登录（会话按客户端区分），登录前它对烽燧总是空的，说明不了别人在不在线。
- `check_web_conflict`：GitHub 代码搜索、两份资料库与相关项目（zte-lte-modem、ZTE-MF79U-api、zte-mf286-api、ZTE-MC-Home-assistant、zte-exporter、TBox 的样本等）里都只有键名，没有任何地方写明取值的含义；有项目在注释里写着「不知道能不能用它在登录前避让」。
- 所以登录前检查仍是「没人在线」，避让靠登录应答：`4`、以及上面改过的 `2`。

**这一步没有做的（只因为查不到记录，或属于不实现的几类）**

- **品速、通则康威、烽火的重拨与移动数据**：两份资料库都没有；GitHub / Gitee 代码搜索与这几家的公开项目里也没有。（品速的移动数据开关和重拨后来查到了记录，见第 41、50 节。）烽火资料里有飞行模式（`app_get_airplane` / `app_set_airplane`），那是新的功能种类，归第 5、6 步。
- **没有 QModem 的 OpenWrt 路由器的重拨与移动数据**：netifd 有公开的 `network.interface.<名字>` `up` / `down`，但哪一个接口是蜂窝接口没有记录，而且拨号程序（如 QModem）自己拥有数据连接时停掉接口并不断开它，所以不做。装有 QModem 的路由器用 QModem 自己的拨号接口（主人同意了这一条建议后补上，见上表）。
- **中兴 zWRT、品速、通则康威、烽火的已连接设备**：zWRT 只查到设备数量（`zwrt_router.api` `router_get_user_list_num`，open-u60-pro 与 MU5250-OpenUI 的 rpcd 权限表），没有设备列表（2026-11-30 更正：zte-cpe-rs 记有 G5 TS 的已连接设备接口，见第 26 节）；品速的公版写法（`http.cgi` 的 `cmd: 10` `dhcp_client_list`）只有字段名、且是烽燧没有实现的那种写法；通则康威、烽火查不到。
- **路由器开关（UPnP、DMZ、防火墙）、Wi-Fi 设置、访问控制**：其他品牌的资料里都没有（中兴 goform 只有 `wifi_onoff_state` 等读取键名，没有写入）。有线设备的断外网已在具备条件的 HiLink 型号上实现，见下文「防火墙 MAC 名单」。
- **品速的 `lua.cgi` 写法**：资料 B 只有识别请求（`{"cmd":"get_device_info"}`）和一套登录摘要与 AES 加密，没有登录请求本身和任何读取指令；公开项目里查到的 `/cgi-bin/lua.cgi` 是 ZLT 路由器上同一套 `cmd` 编号接口（`cmd 100` 登录、`cmd 165` / `166` 读写 4G 频段），没有信号读取的记录。烽燧的驱动以信号读取为基础，所以这一步不做，列为第 7 步的建议（作为通则康威接口的另一种写法）。
- **OpenWrt 在没有 QModem 的路由器上发短信（第 3 步的尾巴）**：再查了一次，发送仍然只有 QModem 的 `send_raw_pdu` 有记录；其他 AT 通道一次只发一条指令，做不到 `AT+CMGS` 的两步交互。
- 不实现的几类（改身份、解锁运营商、远程 shell、刷写、关闭登录保护）：这一步查到的资料里，ZLT 一类路由器有打开 telnet 的脚本、鲲鹏无限有安装 SSH 插件的项目，只从后者取了设备列表的页面字段，没有实现任何这类功能。

**参考过的项目（只取事实，没有复制代码或测试数据，没有新增依赖）**

| 项目 | 提交（日期） | 许可证 | 取了什么 |
| :--- | :--- | :--- | :--- |
| [tpoechtrager/ZTE-Web-Script](https://github.com/tpoechtrager/ZTE-Web-Script) | `3206010`（2025-12-13） | 仓库里没有许可证文件 | goform 的 `AD` 种子、锁 / 解锁小区的取值、5G 锁小区的子载波间隔写法、制式名 |
| [kanoqwq/UFI-TOOLS](https://github.com/kanoqwq/UFI-TOOLS) | `cf83b81`（2026-10-09） | MIT | `AD` 的计算（印证）、`loginfo` 的含义、`station_list` / `lan_station_list` 的键名 |
| [zhovner/mf823-pro](https://github.com/zhovner/mf823-pro) | `15c64d9`（2016-10-25） | 仓库里没有许可证文件 | 中兴固件网页 `service.js`：登录结果码、`loginfo`、`station_list` 的字段 |
| [Damecek/zte-mce888-ultra-daemon](https://github.com/Damecek/zte-mce888-ultra-daemon) | `3905793`（2025-10-28） | 仓库里没有许可证文件 | `lan_station_list` 的应答格式 |
| [561410590/ssh-nradio-plugin-installer](https://github.com/561410590/ssh-nradio-plugin-installer) | `d4dbd3a`（2026-10-20） | MIT | 鲲鹏无限固件网页读 `client/all_list` 的字段 |
| [openwrt/luci](https://github.com/openwrt/luci) | `fa567d5`（2026-11-11） | Apache-2.0 | `luci-rpc` `getDHCPLeases` 的应答字段 |
| [fildunsky/luci-app-5gmodem](https://github.com/fildunsky/luci-app-5gmodem) | `eb054a5`（2026-11-11） | GPL-3.0 | `AT+GTCAINFO?` 的字段顺序、频段码、状态与带宽编码 |
| [FUjr/QModem](https://github.com/FUjr/QModem) | `1eae689`（2026-11-08） | MPL-2.0 | `AT+GTCAINFO?` 的辅载波字段与频段、带宽换算（印证）；拨号接口 `modem_dial` / `modem_hang` / `modem_redial` / `dial_status` / `get_connect_status` 的参数与应答 |
| [jesther-ai/open-u60-pro](https://github.com/jesther-ai/open-u60-pro) | `5596b8d`（2026-11-04） | MIT | `get_wwaniface` / `set_wwaniface` 的字段与 App 的写法 |
| [asterfusion/Helium_DPU](https://github.com/asterfusion/Helium_DPU) | `ee9d08d`（2026-11-09） | Apache-2.0 | 移远 5G 模组 AT 手册转写里的 `AT+QGDNRCNT`（第 9.7 节） |
| [tcpqueue/quectel-rgmii-toolkit-Rust](https://github.com/tcpqueue/quectel-rgmii-toolkit-Rust) | `a357aea`（2026-10-16） | MIT | `QGDNRCNT` 字段顺序（引用移远手册的页码，印证「发送、接收」） |
| [dr-dolomite/QManager-RM520N](https://github.com/dr-dolomite/QManager-RM520N) | `b1ed828`（2026-11-04） | 没有标注许可证 | 两个计数器在 SDX55 / SDX65 上的差别 |

另外读过但没有取用事实的：dr-dolomite/QuecManager-JS（MIT，按制式选计数器的写法与手册一致）、16c-top/wifiadmin（MIT）、chami2000/band（没有许可证文件，`lua.cgi` 的登录与 4G 频段指令，见上面「没有做的」）、AlienWolfX/ZLT-S12-PRO、33333s/zwrt-datad、dklasens/MU5250-OpenUI。致谢写在指南的致谢页（`docs/guide/{zh,en}/acknowledgments.md`，按品牌分节；主人 2026-11-11 要求把 README 与「其他型号与品牌」里越来越长的致谢搬到一页），README 与「其他型号与品牌」只留指向它的一句。

**验证**

- 重构前后 H168-383 的请求序列逐字节相同：用以前留下的比对工具在重构前（`1259856`）与重构后各跑一遍严格模拟路由器，26 个操作、233 个请求、22 次写入，输出一致；`test/h168-wire.test.ts` 原样通过。
- 每个品牌的新能力都有模拟路由器测试：中兴 goform、zWRT、鲲鹏无限的数据连接（断开被拒时仍发「连上」、连接没跟上时回读为未知、自愈在 WAN 已连上或数据被有意关掉时不重拨），三个品牌的设备列表（含 IPv6 合并、不在线的不列、没有列表时读为「此型号不提供」），移远计数器按制式读、两个计数器之间不算速率，广和通辅载波，中兴的三处取值与结果码 `2`，鲲鹏无限的天线与硬件版本，运营商对照表。
- 体积：控制台首屏 80.1 KiB（超过 80 KiB 的目标 0.1 KiB）+ 按需 80.3 KiB，共 160.4 / 176 KiB，没有调上限。新的天线小节在控制抽屉里（按需加载）。

**替主人定的**

1. 断开之后、连上之前在同一会话里等路由器报告断开，最多 8 秒。
2. 中兴 goform 的数据写入回读的是连接状态，连接没跟上记为「未知」，不报不一致告警。
3. zWRT 的数据开关照路由器 App 的写法带回漫游设置，而不是只发资料 A 的三个字段。
4. 接入方式新增 `UNKNOWN`，而不是把 DHCP 租约标成有线。
5. 鲲鹏无限的天线按它自己资料的编码写，和 H168-383 相反；控制台的天线按钮不显示当前模式（读不到）。
6. 中兴结果码 `2` 按路由器的剩余次数区分；`4` 仍然让位而不是按中兴网页那样当作成功。

**留给后面的步骤**

- 第 5、6 步：烽火的飞行模式、zWRT 的电池与 SIM 卡槽等资料里有、烽燧还没有这类功能的项目；一个非华为的演示路由器（控制台里驱动品牌才有的天线小节、接入方式未知的设备，还没有浏览器测试）。
- ZLT 的 `lua.cgi` 写法（通则康威接口的另一种写法）：第 7b 步又查了一遍，公开资料里仍然没有它的信号读取，不做（18.11）。

### 18.5 第 5 步：资料里有、烽燧还没有的能力（盘点），以及其中的读取

**决定**：先按品牌盘点两份资料库（下文「资料 A」是 `cpe-specs/protocols/`，「资料 B」是 `cpe-protocal/protocols/`）里有、烽燧还没有的每一项能力，再实现其中的读取；写入归第 6 步，另一种接口写法归第 7 步，不实现的几类照 AGENTS.md 第 4 节第 7 条列出。每项读取都捎带在 5 秒轮询的同一个会话里，不另开登录；同一类读数在各品牌上统一单位，路由器没报告的留 `null`。

**架构**

- [`src/router-status.ts`](../../src/router-status.ts)（零依赖，守护进程、控制台与在线演示共用）：`RouterStatusSnapshot` 是电池、SIM 卡、飞行模式、漫游、路由器自己的运行时间与负载、固件更新、Wi-Fi 开关；`TemperatureSensor` 把各个温度分开记（`thermal.sensors`），`thermal.temperatureCelsius` 仍是最热的那个。共用规则：`batteryIsLow`（默认 20 %，`DEFAULT_BATTERY_LOW_PERCENT`）、`simIsLocked`。遥测快照新增 `status`、`device.iccid`、`rf.wcdma`、`rf.rrcConnected`、`rf.qci`、`rf.ulMimoLayers`（字段说明见 [`api.md`](api.md)）；旧的加密状态文件读回时补上这些字段（`status` 为 `null`）。
- **华为只从已经在读的应答里取**：电池取 `monitoring/status` 的 `<BatteryLevel>`（1–4 档乘 25，0 记为 `null`）与 `<BatteryStatus>`；ICCID 取 `device/information` 的 `<Iccid>`；3G 取 `device/signal` 的 `<rscp>`、`<ecio>`、`<sc>`。H168-383 发出的请求一个字节都没变（见下面「验证」）。
- **驱动**：`DriverTelemetry` 多了可选的 `status`、`temperatures`、`ids`、`wcdma`、`rrcConnected`、`qci`、`ulMimoLayers` 与小区的 `cqi1`、`ulBandwidthMhz`、`puschTxDbm`、`pucchTxDbm`、`transmissionMode`；新读的请求失败时只丢这些新读数（`.catch(() => null)`），原有遥测照常。路由器没有自己的运行时间时，快照的 `unavailable` 含 `uptime`，控制台显示「—」，不再把连接时长当作运行时间。
- **功能与表**：`STATUS_READ_FEATURES`（`battery`、`simCard`、`airplaneMode`；当时在 `src/router-family.ts`，现在由能力登记表 [`src/features.ts`](../../src/features.ts) 算出，见 architecture.md 19.8）是三个新的读取功能，「支持的设备」多三列；它们不随 H168-383 的「已验证型号」一并标 ✓，也不计入 `isReportVerifiedModel`（有的设备没有这样的硬件），只凭自己的报告登记；设备报告按最近一次轮询有没有带上判断「读到了没有」。室内 CPE 没有电池，电池格是 `—`（型号清单的 `forms` 事实）。
- **告警**：`BATTERY_LOW`（`ALERT_BATTERY_LOW_PERCENT`，默认 20，`0` 关闭；没在充电、持续 1 分钟；充电或回到阈值 + 5 以上重新布防）与 `SIM_LOCKED`（SIM 卡等 PIN 或 PUK）。
- **`/metrics`**：温度（最热的一个，以及每类传感器中最热的一个，标签只有 `sensor` 类别）、电量、充电、电池温度、SIM 卡锁住、飞行模式、漫游、路由器的 CPU 与内存；ICCID 一类标识不导出。
- **控制台**：读数只在路由器报告了的地方出现（运营商卡片的 SIM 卡状态、卡槽、PIN 与剩余次数、漫游、飞行模式；身份卡片的 ICCID，和 IMEI 一样默认遮住；健康卡片的电池、各传感器、负载、Wi-Fi、固件更新；信号卡片的上行 MIMO、RRC / QCI、3G）；术语帮助新增 SIM PIN、eSIM、漫游、飞行模式、RRC、QCI、WCDMA。
- **在线演示**：第三个世界 `?router=zte`，一台中兴 MU5001（goform）随身路由器，有电池与 SIM 卡槽；种子 `demo-seed-zte.json` 由真守护进程录制，`test/demo-backend-zte.test.ts` 对照守护进程（2026-11-14 起页面里直接跑守护进程，种子与对照测试都删了，见 architecture.md 19.10）。浏览器测试另有只给测试用的鲲鹏无限、OpenWrt 场景（驱动品牌才有的天线小节、「接入方式未知」的设备）。

**盘点表**

状态一栏：「已实现」后面是提交；「第 6 步」「第 7 步」是留给的步骤；「不做」写明原因（查不到记录或取值、会改变 H168-383 的请求等）；「不实现」是 AGENTS.md 第 4 节第 7 条的几类；「暂缓」是主人的决定。出处里的「中兴网页」指中兴固件自带网页的脚本（公开副本见下面的参考表）。

| 能力 | 品牌 | 读 / 写 | 出处 | 缺什么细节 | 归属 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 电池：电量、充电、电池温度 | 中兴 goform | 读 | 资料 A zte-goform 第 270、346–348 行；`battery_pers` 是 0–4 档（中兴网页的电量图标） | 资料没写 `battery_pers` 是档位，按中兴网页补齐 | 第 5 步 | 已实现（`be6de2e`） |
| 电池：电量、充电、充满 / 用完的剩余分钟、电池温度 | 中兴 zWRT | 读 | 资料 A zte-zwrt 第 219、272–275 行（`get_device_info` 的 `deviceInfoList`） | `bat_charger_connect` 只有样本，含义取自 Primovist/Scripting 与 ZTE_Desktop_Status | 第 5 步 | 已实现（`10fc7c5`） |
| 电池：电量、充电 | 华为 | 读 | 资料 A huawei-hilink-scram 第 351–352 行 | `<BatteryPercent>` 两份资料都没有，公开抓包里有（mifi-control `25a262856589`，见第 45 节）；1–100 时优先用，否则用 `BatteryLevel` | 第 5 步 | 已实现（`b52d821`，只从已读的应答取） |
| SIM 卡状态、PIN 是否开启、PIN / PUK 剩余次数、卡槽（实体卡 / 内置卡 1、2） | 中兴 goform | 读 | 资料 A zte-goform 第 269–270、278、292 行；取值取自中兴网页 | `pin_status`、`modem_main_state` 的取值资料没写，按中兴网页补齐 | 第 5 步 | 已实现（`be6de2e`） |
| SIM 卡状态、PIN、卡槽（实体卡 / eSIM） | 中兴 zWRT | 读 | 资料 A zte-zwrt 第 220 行（`get_sim_info_before`）；`get_sim_info` 的字段取自 open-u60-pro，网页账号可调用取自 MU5250-OpenUI 的 rpcd 权限表 | `get_sim_info` 资料里没有；读不到时退回 `get_sim_info_before` | 第 5 步 | 已实现（`10fc7c5`） |
| SIM 卡状态、PIN 剩余次数 | OpenWrt（AT） | 读 | 3GPP TS 27.007 `AT+CPIN?`；移远 AT 手册 `AT+QPINC?` | 资料里没有；剩余次数只在移远模组上读 | 第 5 步 | 已实现（`818ab69`，每台路由器 60 秒读一次） |
| ICCID | 中兴 goform、华为、鲲鹏无限、OpenWrt | 读 | 资料 B zte-web 第 182 行；资料 A huawei-hilink-scram 第 346 行；资料 A nradio 第 961–995 行；资料 B quectel-fibocom 第 105 行 | 鲲鹏无限的 `overview_status` 只出现在资料的示例代码里，不在接口表 | 第 5 步 | 已实现（各品牌提交） |
| 切换 SIM 卡槽 | 中兴 goform（`SET_SIM_SLOT`）、zWRT（`zwrt_mdm_change_provision_session`）、鲲鹏无限（SIM 选择页） | 写 | 资料 A zte-goform 第 292 行；资料 A zte-zwrt 第 178、183、227 行；鲲鹏无限的页面取自 ssh-nradio-plugin-installer 解出的网页 | 鲲鹏无限的请求要从页面内嵌的数据补齐 | 第 6 步 | 已实现：中兴 goform（`188a7be`）、zWRT（`305045e`）；鲲鹏无限不做（切卡页发什么请求查不到，见 18.6） |
| 输入 SIM PIN、开关 PIN | 中兴 zWRT、华为 | 写 | 资料里没有；zWRT 的方法名见 MU5250-OpenUI 的 rpcd 权限表，华为的 `pin/operate` 见 huawei-lte-api | 参数与应答格式 | 第 6 步 | 已实现：goform（`188a7be`）、zWRT（`305045e`）、OpenWrt 移远（`7939ea2`）；华为不做（参考实现里 PIN 是加密后提交的，见 18.6） |
| 华为 SIM PIN 状态（`pin/status`） | 华为 | 读 | huawei-lte-api 只有接口名 | 字段含义查不到；而且会给 H168-383 新增请求 | — | 不做 |
| 飞行模式 | 烽火 | 读 | 资料 A fiberhome 第 56、122 行（`app_get_airplane` 的 `airplaneOn`） | — | 第 5 步 | 已实现（`c056963`） |
| 飞行模式 | OpenWrt（AT） | 读 | 3GPP TS 27.007 §8.2 `AT+CFUN?`（`1` 正常，`0` / `4` 记为飞行模式） | 资料里没有 | 第 5 步 | 已实现（`818ab69`） |
| 飞行模式开关 | 烽火 | 写 | 资料 A fiberhome 第 54、123 行（`app_set_airplane`） | 应答格式只有一部分 | 第 6 步 | 已实现（`d276d79`）；OpenWrt 用 `AT+CFUN`（`7939ea2`） |
| `RadioOff` | 中兴 goform | — | 资料 A zte-goform 第 270 行只有键名 | 中兴网页里它是 Wi-Fi 的开关，不是飞行模式（交叉核对时纠正了这一条） | — | 不做（不是飞行模式） |
| 第二码字 CQI、5G 上行带宽、上行发射功率 | 中兴 goform | 读 | 资料 B zte-web 第 183–184 行 | 取值格式按同组字段推断，越界的丢掉 | 第 5 步 | 已实现（`be6de2e`） |
| 3G 服务小区（RSCP、Ec/Io、扰码） | 中兴 goform | 读 | 资料 A zte-goform 第 322–324 行 | — | 第 5 步 | 已实现（`be6de2e`） |
| 3G 服务小区 | 华为 | 读 | 资料 A huawei-hilink-scram 第 292–293、357–361 行 | — | 第 5 步 | 已实现（`b52d821`，只从已读的应答取） |
| 3G 服务小区（CESQ 索引） | 品速 | 读 | 资料 A pinsu 第 173–174、265–266 行 | — | 第 5 步 | 已实现（`7abf990`） |
| PUSCH / PUCCH 发射功率、上行带宽、传输模式、上行 MIMO、QCI、RRC 状态 | 烽火 | 读 | 资料 A fiberhome 第 198–223 行 | — | 第 5 步 | 已实现（`c056963`） |
| DL / UL AMBR | 烽火 | 读 | 资料 A fiberhome 第 221–222 行 | 单位（kbps 还是 bps）查不到 | — | 不做 |
| CSI（MCS、秩、CQI） | OpenWrt 移远 | 读 | 资料 B quectel-fibocom 第 114–115、208–213 行（`AT+QNWCFG="lte_csi"` / `"nr5g_csi"`） | — | 第 5 步 | 已实现（`818ab69`） |
| 上行带宽、发射功率 | OpenWrt 移远 | 读 | 资料 B quectel-fibocom `AT+QENG="servingcell"` 的字段表 | 发射功率绝对值大于 40 时按 0.1 dBm 换算 | 第 5 步 | 已实现（`818ab69`） |
| 各接收通道的 RSRQ / SINR | OpenWrt 移远 | 读 | 资料 B quectel-fibocom 第 112 行（`AT+QRSRQ`、`AT+QSINR`） | 只有指令名与应答片段 | — | 未做（建议，见报告） |
| 其他华为型号的 RRC 状态、5G PRACH 功率 | 华为 | 读 | 资料 A huawei-hilink-scram 第 332、376 行 | 解析 H168-383 已验证的应答要另开分支 | — | 未做（建议） |
| 辅载波详情（`ca-scell-info`）、漫游自动连接（`dialup/connection`）、APN 列表（`dialup/profiles`） | 华为 | 读 | 资料 B huawei-hilink 第 323、349、350、430–433 行 | 会给 H168-383 新增请求 | — | 未做（建议放在未验证型号的宽容读取里） |
| 混合天线（`3`）、5G 外置天线开关（`antenna_ext_td_switch`）、天线状态（`antenna_type`） | 鲲鹏无限 | 读 / 写 | 资料 A nradio 第 166–168 行 | 应答格式只有一部分 | 第 6 步 | 已实现混合天线（`bb67f7c`）；`antenna_ext_td_switch` 不做（两份资料对请求体的说法不一致）；天线状态没有读 |
| 同上 | 华为 | 读 / 写 | 资料 A huawei-hilink-scram 第 277、753 行 | 会给 H168-383 新增请求 | — | 不做（资料 A 的天线代码和 H168-383 验证过的对应关系相反，见 18.6） |
| 3G、4G / 3G 等制式 | 中兴 goform、zWRT | 写 | 资料 A zte-goform 第 289 行；资料 A zte-zwrt 第 221、240 行 | — | 第 6 步 | 已实现（goform `188a7be`、zWRT `305045e`） |
| 只用 3G（`WCDMA_ONLY` / `11`） | 通则康威 | 写 | 资料 A tozed 第 329 行 | — | 第 6 步 | 已实现（`c32bb0f`，品速的 `mnet_set_prefer_net_mode` 同一提交） |
| 2G、3G、4G + 5G 优先、`networkOption` | 鲲鹏无限 | 写 | 资料 A nradio 第 162、289–299 行 | — | 第 6 步 | 已实现制式（`bb67f7c`，只列路由器 `<AccessList>` 里有的）；`<networkOption>` 不发（资料写明可选，取值只有一张示例表） |
| 2G、3G 制式与 `networkOption` | 其他华为型号 | 写 | 资料 A huawei-hilink-scram 第 609–629 行 | — | 第 6 步 | 已实现制式（`60914bb`）；`<networkOption>` 同上不发 |
| `mode_pref` 的 WCDMA | OpenWrt 移远 | 写 | 资料 B quectel-fibocom 第 119、223–227 行 | — | 第 6 步 | 已实现（`7939ea2`） |
| `AT+GTACT` 制式与优先频段 | OpenWrt 广和通 | 写 | 资料 B quectel-fibocom 第 266–278 行 | — | 第 6 步 | 已实现制式（`7939ea2`：自动与仅 5G SA，优先频段照模组报告的原样写回） |
| 5G SA / NSA 分开锁频段 | 中兴 goform | 写 | 资料 B zte-web 第 64、291–301 行 | 只在较新的固件上 | — | 不做（查无记录：只有资料 B 的一句注记；公开的中兴脚本都用 `WAN_PERFORM_NR5G_BAND_LOCK`，查不到这两个请求怎么回读、哪些固件支持） |
| 多个候选小区一起锁 | 烽火（LG6151M）、OpenWrt 移远（`QNWLOCK="common/4g"`） | 写 | 资料 A fiberhome 第 130–131、341–366 行；资料 B quectel-fibocom 第 125–126、242–251 行 | 列表长度上限 | — | 未做（锁小区这个动词的入参是一个小区，见 18.6「没做的」） |
| 只锁频点（不带 PCI） | 鲲鹏无限 | 写 | 资料 A nradio 第 163、443–490 行 | — | 第 6 步 | 已实现（`bb67f7c`） |
| 漫游状态 | 中兴 goform | 读 | 资料 A zte-goform 第 270 行（`simcard_roam`）；取值取自中兴网页 | 取值资料没写，按中兴网页补齐 | 第 5 步 | 已实现（`be6de2e`） |
| 漫游时的数据开关 | 中兴 zWRT | 读 | `get_wwaniface` 的 `roam_enable`（open-u60-pro） | 资料只有 `enable` | 第 5 步 | 已实现（`10fc7c5`） |
| 漫游开关 | 中兴 zWRT、goform | 写 | zWRT 见 open-u60-pro；goform 的 `roam_setting_option` 资料 A 第 270 行只有键名 | goform 的写法查不到 | 第 6 步 | 已实现：zWRT（`305045e`）、goform（`188a7be`，写法取自中兴网页的 `SET_CONNECTION_MODE`）、其他华为型号（`60914bb`） |
| 套餐上限与提醒比例 | 中兴 goform | 读 | 资料 A zte-goform 第 270 行；含义取自中兴网页 | 只按流量（`data`）的套餐读，按时长的不读 | 第 5 步 | 已实现（`be6de2e`） |
| 设置月流量上限 | 中兴 zWRT | 写 | MU5250-OpenUI 的 rpcd 权限表（`set_wwandst_monthlimit`） | 参数与应答 | 第 6 步 | 已实现：zWRT（`305045e`）、goform 的 `DATA_LIMIT_SETTING`（`188a7be`） |
| 清零流量统计 | 华为 | 写 | 资料 B huawei-hilink 第 346 行（`monitoring/clear-traffic`） | — | 第 6 步 | 已实现（`60914bb`，未验证的华为型号） |
| APN | 中兴 goform（`APN_PROC_EX`）、zWRT、OpenWrt（`AT+CGDCONT`）、华为 | 读 / 写 | UFI-TOOLS 的接口文档；MU5250-OpenUI 的 rpcd 权限表；资料 B quectel-fibocom 第 127 行；资料 B huawei-hilink 第 350 行 | 华为的应答格式没有；读取只为改 APN 服务，和写入一起做 | 第 6 步 | 已实现：goform（`982f65d`）、zWRT（`1fe7075`）、OpenWrt（`7939ea2`，只有名称和地址类型）；华为不做（参考实现里是加密后提交的，见 18.6） |
| USSD | — | 读 / 写 | 两份资料库都没有 | 公开项目里有华为的接口名，第 6 步查清参数与应答再定 | 第 6 步 | 已实现：中兴 goform（`188a7be`）、其他华为型号（`60914bb`）；zWRT 查无记录，OpenWrt 不做（见 18.6） |
| 分开的温度传感器 | 中兴 goform、烽火 Pro、OpenWrt 移远 | 读 | 资料 A zte-goform 第 275、342–345 行；烽火 Pro 的 4G / 5G 温度；资料 B quectel-fibocom 第 118 行（`AT+QTEMP`） | — | 第 5 步 | 已实现 |
| CPU 与内存占用 | 中兴 goform | 读 | 资料 B zte-web 第 186 行 | 格式按百分比解析（UFI-TOOLS 印证键名） | 第 5 步 | 已实现（`be6de2e`） |
| 运行时间、CPU、内存 | 鲲鹏无限 | 读 | 资料 A nradio 第 961–995 行（示例代码） | 只在示例代码里，按记录实现 | 第 5 步 | 已实现（`943d8de`） |
| 运行时间、内存 | OpenWrt | 读 | OpenWrt 的 ubus `system info`（procd） | 资料只有 `system.board` | 第 5 步 | 已实现（`818ab69`） |
| 固件更新提示 | 中兴 goform | 读 | 资料 A zte-goform 第 270 行；`fota_new_version_state` 的取值取自中兴网页 | `new_version_state` 的取值查不到，只读前者 | 第 5 步 | 已实现（`be6de2e`） |
| Wi-Fi 开关、访客网络（读） | 中兴 goform | 读 | 资料 A zte-goform 第 270 行；含义取自中兴网页 | — | 第 5 步 | 已实现（`be6de2e`） |
| Wi-Fi 设置写入 | 华为以外的品牌 | 写 | 两份资料库都只有读取的键名 | 没有写入记录 | — | 不做 |
| 夜间模式 / 指示灯 | 中兴 goform | 读 | 资料 A zte-goform 第 270 行（`is_night_mode`）只有键名 | 取值查不到 | — | 不做 |
| 品速公版接口（`http.cgi` 的 `cmd` 1–6、10、160、162、164、302：设备信息、SIM 卡、信号、载波聚合、邻区、流量、多个温度与负载、终端、制式、5G NSA 频段、桥接 / NAT / MTU） | 品速 | 读 / 写 | 资料 B pinsu-unisoc-qualcomm 第 152–292 行 | 另一种接口写法，烽燧的品速驱动用的是 `get_mgdb_params` | 不做 | 登录摘要有三种写法、公开资料里没有一处能定下是哪一种，`cmd` 编号又和已实现的通则康威接口在同一个地址上含义不同（18.11） |
| 手动选网（运营商列表、注册） | 华为 | 读 / 写 | 资料 B huawei-hilink 第 334–336 行 | 扫描要 30–60 秒、会断网 | 第 6 步 | 已实现（主人决定做）：其他华为型号（`60914bb`）、goform（`982f65d`）、zWRT（`1fe7075`）、OpenWrt（`c27e409`） |
| 恢复出厂 | 华为 | 写 | 资料 B huawei-hilink（`device/control` 的 `4`） | 恢复后路由器密码回到默认，烽燧会连不上 | — | 不实现（主人的决定，已写进 AGENTS.md 第 4 节第 7 条） |
| GNSS、BLER、时间提前量、定时重启、eSIM 配置下载 | — | — | 两份资料库都没有接口记录 | — | — | 不做（查不到记录） |
| 型号表里写到的硬件能力（PoE、看门狗、NFC 等） | 各品牌 | — | 资料只在型号表里提到，没有接口 | — | — | 不做（查不到接口） |
| 改设备身份（IMEI、序列号、蜂窝侧 MAC） | 各品牌 | 写 | — | — | — | 不实现 |
| 解除运营商锁或 SIM 锁（如 zWRT 的 `set_simlock_nck`） | 中兴 zWRT 等 | 写 | rpcd 权限表 | — | — | 不实现 |
| 打开 telnet / ADB / SSH（鲲鹏无限的 SSH 插件等） | 各品牌 | 写 | 公开项目 | — | — | 不实现 |
| 刷固件、写 NV / 校准分区 | 各品牌 | 写 | — | — | — | 不实现 |
| 关闭登录保护（HiLink 的免密登录、调试模式） | 华为 | 写 | — | — | — | 不实现 |
| 有线设备拦截（防火墙 MAC 过滤） | 华为 | 写 | — | — | — | 已实现，H168-383 上已在真机验证（#999） |

**单位与取值的统一**

- 电量一律是 0–100 的百分比：只按档报告的（华为 1–4、中兴 `battery_pers` 0–4）乘 25；`-1` 一类无效值为 `null`。
- 剩余时间一律是分钟，温度是 °C，发射功率是 dBm（-50 到 33 之外丢掉），上行带宽是 MHz。
- SIM 卡状态归成五种：`ready`、`absent`、`pin_required`、`puk_required`、`error`；各品牌的原始取值在驱动里换算（中兴 `modem_main_state`，zWRT `sim_states`，AT `+CPIN`）。
- 卡槽：`physical` 是实体卡，`embedded` 是内置卡（eSIM，按路由器的编号）。
- 漫游：`active` 是正在漫游，`dataAllowed` 是漫游时用不用数据。

**参考过的项目（只取事实，没有复制代码或测试数据，没有新增依赖）**

| 项目 | 提交（日期） | 许可证 | 取了什么 |
| :--- | :--- | :--- | :--- |
| [Zisbusy/PortableWiFi-Web](https://github.com/Zisbusy/PortableWiFi-Web) | `68347b1`（2025-06-29） | 仓库里没有许可证文件 | 中兴固件网页的 `com.js`：`battery_pers` 的档位、`pin_status`、`modem_main_state`、`simcard_roam`、套餐字段、`fota_new_version_state`、`wifi_cur_state`、`m_ssid_enable` 的取值，`RadioOff` 是 Wi-Fi 开关 |
| [xcfstudio/LinkUI-ZXIC](https://github.com/xcfstudio/LinkUI-ZXIC) | `3e7522b`（2026-07-08） | MIT | 设备信息页读 `battery_vol_percent`、`battery_charging`、`battery_pers` 的写法（印证） |
| [kanoqwq/UFI-TOOLS](https://github.com/kanoqwq/UFI-TOOLS) | `cf83b81`（2026-10-09） | MIT | `cpu_usage`、`mem_usage`、`sim_slot`、电量键名（印证）；`APN_PROC_EX`（第 6 步） |
| [jesther-ai/open-u60-pro](https://github.com/jesther-ai/open-u60-pro) | `5596b8d`（2026-11-04） | MIT | zWRT `get_sim_info` 的字段与 `sim_states` 的取值；`get_wwaniface` 的 `roam_enable` |
| [dklasens/MU5250-OpenUI](https://github.com/dklasens/MU5250-OpenUI) | `33fdb98`（2026-10-24） | 没有标注许可证 | rpcd 权限表：网页账号可调用 `get_sim_info`、`get_device_info`；第 6 步的方法名 |
| [MavisTok/ZTE_Desktop_Status](https://github.com/MavisTok/ZTE_Desktop_Status) | `18a0e0a`（2026-01-08） | 仓库里没有许可证文件 | zWRT `get_device_info` 的电池字段（印证） |
| [Primovist/Scripting](https://github.com/Primovist/Scripting) | `8654be7`（2026-10-26） | 仓库里没有许可证文件 | `bat_charger_connect` 为 1 是接了充电器 |
| [amenekowo/mu5250_tweaking](https://github.com/amenekowo/mu5250_tweaking) | `bd38bbb`（2026-08-18） | GPL-3.0 | zWRT 电池与 SIM 卡字段名（印证） |
| [Salamek/huawei-lte-api](https://github.com/Salamek/huawei-lte-api) | `d2eb2af`（2026-10-26） | LGPL-3.0 | 只用来确认 `pin/status` 与 `<BatteryPercent>` 没有字段说明（因此不做） |

另外依据的标准与手册：3GPP TS 27.007（`AT+CFUN`、`AT+CPIN`、`AT+CESQ`）、移远 AT 手册（`AT+QPINC`、`AT+QTEMP`、`AT+QNWCFG`）、OpenWrt 的 ubus 文档（`system info`）。读过但没有取用事实的：DarkNikGr/mifi-mu5001-lib-gui、Invalid8/mf935-telemetry、teixeluis/zte-lte-modem 的字段表、fildunsky/luci-app-5gmodem 的中兴与联发科随身路由器说明。

**交叉核对**：盘点由 10 份按品牌的简报（资料全文附行号）做出，再用 5 次核对把每条结论对回资料原文。纠正的：中兴 `RadioOff` 被当成飞行模式（实为 Wi-Fi 开关）；zWRT 的一份盘点混进了 goform 的项目；华为 `<BatteryPercent>`、`<RoamingStatus>` 在资料里不存在；鲲鹏无限的 `overview_status` 只在示例代码里。关键取值（SIM 卡状态、漫游、电池档位、卡槽编号）另外用中兴网页与开源项目逐一核对。

**验证**

- H168-383 的请求不变：用以前留下的比对工具在第 5 步之前（`07b068c`）与之后各跑一遍严格模拟路由器，请求序列（15384 字节）与报文记录（请求头、Cookie 名、请求体，4712 字节）逐字节相同。
- 每个品牌的新读数都有模拟路由器测试（单位换算、无效值为 `null`、新请求失败时只丢新读数）；告警、`/metrics`、控制台文字（`test/web-status-view.test.ts`）、设备报告与「支持的设备」都有测试；演示的中兴世界与守护进程逐项对照；浏览器测试覆盖中兴的电池与 SIM 卡行、鲲鹏无限的天线、OpenWrt 的「接入方式未知」。单元测试 1280 条，浏览器测试 26 条。
- 体积：控制台首屏 83.1 KiB + 按需 80.5 KiB，共 163.6 / 176 KiB；演示 201.3 KiB，上限由 200 调到 210 KiB。

**替主人定的**

1. 状态读数（电池、SIM 卡、飞行模式）不计入「全部功能都由报告确认过的型号」，也不随 H168-383 的已验证一并标 ✓：有的设备没有这样的硬件，只凭自己的报告登记。
2. 低电量告警默认开启，阈值 20 %，持续 1 分钟才告警，回到阈值 + 5 % 或开始充电才重新布防。
3. 其他品牌的路由器没有自己的运行时间时显示「—」，不再把连接时长当作运行时间。
4. ICCID 和 IMEI 一样，在 API 的脱敏副本与控制台里默认遮住（留前 6 位）。
5. 中兴 goform 只按流量的套餐读上限（按时长的不读）；`new_version_state` 不读。
6. OpenWrt 的 SIM 卡读数每台路由器 60 秒读一次（PIN 状态不会每 5 秒变）。
7. 烽火的 AMBR 不读（单位查不到）。
8. 在线演示的上限由 200 调到 210 KiB。

**留给后面的步骤**

- 第 6 步：上表归第 6 步的写入，结果见 18.6（主人定了手动选网做、恢复出厂不做）。
- 品速公版接口（`http.cgi`）与 ZLT 的 `lua.cgi` 写法：第 7b 步查过，都不做，原因见 18.11。

### 18.6 第 6 步：盘点出来的写入（蜂窝设置）

**决定**：第 5 步盘点表里归第 6 步的写入，这一步做成一组「蜂窝设置」：网络制式、手动选网、SIM 卡槽、SIM PIN、飞行模式、数据漫游、接入点（APN）、路由器自己的流量上限、清零流量统计、USSD，另有鲲鹏无限的混合天线与只锁频点。主人中途定了两件事：手动选网做，恢复出厂不做（已写进 AGENTS.md 第 4 节第 7 条）。已验证的 H168-383 这些写入都不提供：它的验证早于这些写入，闸门对它报 `not_implemented`，表里留空，发给它的请求一个字节都不变。

**架构**

- [`src/cellular.ts`](../../src/cellular.ts)（零依赖，守护进程、控制台与在线演示共用）：各项设置的类型与入参校验，`CellularSettingsSnapshot`（一次读到的全部设置），`LinkChange`（会意外断网的四种更改与它原来的值），PIN 的发送条件（`pinAttemptAllowed`、`PIN_REFUSALS`）。
- 每项设置是 `RouterBackend` 的一个动词（`setNetworkMode`、`scanOperators`、`selectOperator`、`setSimSlot`、`enterSimPin`、`setSimPinLock`、`setAirplaneMode`、`setRoaming`、`setApn`、`setDataLimit`、`resetTraffic`、`sendUssd`，读是 `readCellular`，回退是 `revertLinkChange`）。其他品牌交给驱动会话的 `cellular` 部分（`DriverCellular`），华为走通用写入（[`protocol.md`](protocol.md) 附录 A.12）。十个功能名（`CELLULAR_WRITE_FEATURES`）进了写闸门、每个品牌的事实和「支持的设备」表。
- **断网 3 分钟的回退**：网络制式、手动选网、SIM 卡槽、接入点四项，写入的会话里先读原值，写入后交给 `WanSelfHeal.guardLinkChange` 看守（记在 `state.json` 的 `selfHealLinkWatches`，守护进程重启后接着算）。3 分钟后 WAN 仍断开就把这一项改回原值；WAN 已恢复、移动数据关着、飞行模式开着时什么都不写。告警 `SETTING_ROLLED_BACK`、`SETTING_ROLLBACK_FAILED`、`SETTING_NOT_ROLLED_BACK`（原值读不到）。把运营商交还给路由器自己选（自动）不看守；飞行模式和关闭移动数据是有意断网，不回退。
- **PIN**：会话里先读剩余次数，没有报告或只剩一次就不发；发一次，路由器说不对就停。不做 PUK 和修改 PIN。
- **不留痕**：PIN、接入点的名称与凭据、USSD 的指令与应答不进摘要、审计、写入记录和事件；写入记录只留指令名，没有可回读的写入（搜索、USSD、被拒的 PIN）记 `readback: "none"`。
- **入口**：REST `GET /api/cellular`、`POST /api/cellular/refresh` 与 `/api/control/` 下十一条写路由（[`api.md`](api.md) 2.13）；MCP `get_cellular_settings` 与每项一个写工具（4.6）；控制抽屉的「蜂窝设置」小节（按需加载）；Telegram 没有新指令。

**每项用的接口与出处**

| 设置 | 品牌 | 接口 | 出处 |
| :--- | :--- | :--- | :--- |
| 网络制式 | 中兴 goform | `SET_BEARER_PREFERENCE`，取值 `WL_AND_5G`、`Only_5G`、`LTE_AND_5G`、`Only_LTE`、`WCDMA_AND_LTE`、`Only_WCDMA`；4G 固件只有 `NETWORK_auto` 与 `Only_LTE` | 资料 A zte-goform 第 289 行；4G 固件的取值取自中兴网页 |
| 网络制式 | 中兴 zWRT | `zte_nwinfo_api.nwinfo_set_netselect {net_select}`，取值同上 | 资料 A zte-zwrt 第 221、240 行 |
| 网络制式 | 品速、通则康威 | 品速 `mnet_set_prefer_net_mode`；通则康威的 `networkMode` / `mode5g`，只用 3G 是 `11` | 资料 A pinsu 第 147、288 行；资料 A tozed 第 329 行 |
| 网络制式 | 烽火 | `app_set_network_info`（`networkMode` 与 `ENDC` 两个字段） | 资料 A fiberhome 第 125、136 行 |
| 网络制式 | 鲲鹏无限、其他华为型号 | `POST /api/net/net-mode` 的 `<NetworkMode>`（`00`、`01`、`02`、`03`、`08`、`0803`、`0302`），`NetworkBand` / `LTEBand` 照路由器报告的原样写回；只列 `net-mode-list` 的 `<AccessList>` 里有的 | 资料 A nradio 第 289–299 行；资料 A huawei-hilink-scram 第 609–629 行 |
| 网络制式 | OpenWrt | 移远 `AT+QNWPREFCFG="mode_pref"`（含 WCDMA）与 `"nr5g_disable_mode"`；广和通 `AT+GTACT`（自动、仅 5G SA，优先频段原样写回） | 资料 B quectel-fibocom 第 119、223–227、266–278 行 |
| 手动选网 | 中兴 goform | 搜索 `SCAN_NETWORK`，`m_netselect_status` 为 `manual_selecting` 时继续等，结果在 `m_netselect_contents`（`状态,"名称",代码,制式[,子制式]` 以 `;` 分隔）；注册 `SET_NETWORK {NetworkNumber, Rat, nSubrat}`（`Rat` 只收 0、2、7），`m_netselect_result` 为 `manual_success` / `manual_fail`，最多等 120 秒；改回自动是用当前制式再发一次 `SET_BEARER_PREFERENCE`；状态读 `net_select_mode` / `m_netselect_save`。网页只在数据连接断开时允许搜索和注册 | 中兴网页（PortableWiFi-Web 的 `com.js`、`net.js`） |
| 手动选网 | 中兴 zWRT | `nwinfo_manual_scan`、`nwinfo_m_netselect_status`（`manual_selecting`、`manual_search_fail` 或结束）、`nwinfo_m_netselect_contents`（数组，每行 `name` / `mcc_mnc` / `rat` / `status`）、`nwinfo_manual_register {m_mcc_mnc, m_rat}`（`m_rat` 是搜索结果里的原文）、`nwinfo_m_netselect_result`；改回自动 `nwinfo_set_netselect {net_select_mode: "auto_select"}` | open-u60-pro（`modem_ext.rs`、`operators.js`、`advanced.js`）；zte-cpe-rs（状态与结果的取值） |
| 手动选网 | OpenWrt | `AT+COPS=?`、`AT+COPS=1,2,"<代码>"[,<制式>]`、`AT+COPS=0`、`AT+COPS?` | 3GPP TS 27.007 §7.3；移远 AT 手册给 `AT+COPS` 的最长应答时间是 180 秒 |
| 手动选网 | 其他华为型号 | `GET /api/net/plmn-list`（最长等 120 秒）、`POST /api/net/register {Mode, Plmn, Rat}`、`GET /api/net/register` | 资料 B huawei-hilink 第 334–336 行；`Rat` 的取值取自 huawei-lte-api |
| SIM 卡槽 | 中兴 goform | `SET_SIM_SLOT {sim_slot}`（`0` 卡托，`1`、`2` 内置卡），读 `sim_slot` | 资料 A zte-goform 第 292 行；UFI-TOOLS |
| SIM 卡槽 | 中兴 zWRT | 一次请求里两条 `zwrt_mdm_change_provision_session`（要启用的卡槽 `active_flag: 1`，另一个 `0`） | 资料 A zte-zwrt 第 178、183、227 行 |
| SIM PIN | 中兴 goform | `ENTER_PIN {PinNumber}`、`ENABLE_PIN` / `DISABLE_PIN {OldPinNumber}`；剩余次数 `pinnumber` | 中兴网页 |
| SIM PIN | 中兴 zWRT | `sim_verify_pin_puk {pin_num, puk_num: "", pin_encode_flag: "0"}`、`sim_change_pin_mode {pin_num_m, pin_mode, pin_encode_flag: "0"}` | MU5250-OpenUI 的 rpcd 权限表（方法名）；open-u60-pro（参数） |
| SIM PIN | OpenWrt | `AT+CPIN="<PIN>"`、`AT+CLCK="SC",<0\|1>,"<PIN>"`；剩余次数只有移远的 `AT+QPINC="SC"` 报告，所以广和通模组上不发 PIN | 3GPP TS 27.007 §8.3、§7.4；移远 AT 手册 |
| 飞行模式 | 烽火 | `app_set_airplane`，读 `app_get_airplane` | 资料 A fiberhome 第 54、123 行 |
| 飞行模式 | OpenWrt | `AT+CFUN=4` 打开、`AT+CFUN=1` 关闭 | 3GPP TS 27.007 §8.2 |
| 数据漫游 | 中兴 goform | `SET_CONNECTION_MODE {ConnectionMode, roam_setting_option}`，拨号方式照路由器当前的写回 | 中兴网页 |
| 数据漫游 | 中兴 zWRT | `set_wwaniface` 的 `roam_enable`，数据连接的其他设置原样写回 | open-u60-pro |
| 数据漫游 | 其他华为型号 | `POST /api/dialup/connection` 的 `RoamAutoConnectEnable`，其余几项照路由器报告的写回（少于四项就不写） | 资料 B huawei-hilink 第 349 行；huawei-lte-api |
| 接入点 | 中兴 goform | `APN_PROC_EX`：自动 `apn_mode=auto`；手动先 `apn_action=save`（`profile_name`、`wan_dial=*99#`、`pdp_type`、`pdp_select=auto`、`index` 与各地址类型的字段），再 `apn_action=set_default`；配置档读 `APN_configtmp0…19`（`名称($)APN($)…($)认证($)用户名($)密码($)地址类型…`）；网页在数据连接断开时才改 | 中兴网页；UFI-TOOLS 与 LinkUI-ZXIC（印证） |
| 接入点 | 中兴 zWRT | `zwrt_apn_object`：`get_apn_mode` / `set_apn_mode {apn_mode: 0\|1}`、`get_manu_apn_list`（`apnListArray`）、`add_manu_apn` / `modify_manu_apn {profilename, wanapn, pdpType 1\|2\|3, pppAuthMode 0\|1\|2, username, password}`、`enable_manu_apn_id {profileId}` | open-u60-pro（`router.rs`、`controls.js`） |
| 接入点 | OpenWrt | `AT+CGDCONT=1,"<类型>","<名称>"`，读 `AT+CGDCONT?`；没有用户名和密码的指令记录，所以不收 | 3GPP TS 27.007 §10.1.1；资料 B quectel-fibocom 第 127 行 |
| 流量上限 | 中兴 goform | `DATA_LIMIT_SETTING`（`data_volume_limit_switch`、`_unit=data`、`_size=<数量>_<每单位 MB>`、`data_volume_alert_percent`） | 中兴网页 |
| 流量上限 | 中兴 zWRT | `zwrt_data.set_wwandst_monthlimit {enable, type: 2, value, ratio, overflow_auto_disconn}` | MU5250-OpenUI（方法名）；open-u60-pro（参数） |
| 清零流量统计 | 其他华为型号 | `POST /api/monitoring/clear-traffic {ClearTraffic: 1}` | 资料 B huawei-hilink 第 346 行 |
| USSD | 中兴 goform | `USSD_PROCESS`（`ussd_send` / `ussd_reply` / `ussd_cancel`），`ussd_write_flag` 为 15 时继续等、16 有应答、13 已取消，应答在 `ussd_data_info`（UTF-16 十六进制，`ussd_action` 为 1 表示等回复） | 中兴网页 |
| USSD | 其他华为型号 | `module-switch` 的 `ussd_enabled` 为 1 才发；`POST /api/ussd/send`，`GET /api/ussd/status`、`GET /api/ussd/get` | huawei-lte-api |
| 天线 | 鲲鹏无限 | `antenna_set_type` 的 `3`（内置加外置） | 资料 A nradio 第 166 行 |
| 只锁频点 | 鲲鹏无限 | 锁小区的请求不带 PCI | 资料 A nradio 第 163、443–490 行 |

**中兴的两点做法**

- **接入点只写烽燧自己的那一份配置。** 路由器的配置档一个都不改：第一次在列表末尾加一份名为 `FengSui` 的配置，以后只覆盖这一份；改回去是把原来那份重新设为默认。当前用的就是 `FengSui` 这份时，没有原值可回，回退会在告警里说明。配置列表读不出来或已满就不写。
- **goform 照网页的做法先断开再改。** 网页只在数据连接断开时允许搜索、注册和改接入点。驱动在连接开着时先发 `DISCONNECT_NETWORK`，结束时无论成败都再发一次 `CONNECT_NETWORK`；本来就断着的不替用户连上。注册失败（`manual_fail`）记为「回读不一致」而不是报错，这样断网 3 分钟的回退照常接手。

**没做的，和为什么**

| 项目 | 状态 | 原因 |
| :--- | :--- | :--- |
| 恢复出厂 | 不实现 | 主人的决定：恢复后路由器的密码和设置回到默认，烽燧会连不上（AGENTS.md 第 4 节第 7 条） |
| 输入 PUK、修改 PIN | 不实现 | PUK 输错十次 SIM 卡永久作废（AGENTS.md 第 4 节第 8 条） |
| 华为的 SIM PIN 与 APN | 不做 | huawei-lte-api 里这两项是用路由器的 RSA 公钥加密后提交的；通用写入只有明文格式，没有哪份资料写明未验证型号收明文 |
| 华为的天线 | 不做 | 资料 A 给的天线代码和 H168-383 验证过的对应关系相反，分不清其他型号用哪一种 |
| 鲲鹏无限的 `antenna_ext_td_switch` | 不做 | 资料 A 第 168 行与同一份资料的示例对请求体的说法不一致 |
| 鲲鹏无限切换 SIM 卡 | 查无记录 | 资料 A 没有这个接口；官方说明书（C8、C2000、TT 系列）只写了网页上点哪里；公开检索没有找到这个页面发的请求 |
| 中兴 goform 的 5G SA / NSA 分开锁频段 | 查无记录 | 只有资料 B 第 291–301 行的一句注记；公开的中兴脚本都用 `WAN_PERFORM_NR5G_BAND_LOCK`，查不到这两个请求怎么回读、哪些固件支持 |
| 中兴 zWRT 的 USSD | 查无记录 | 资料 A、open-u60-pro、MU5250-OpenUI 的 rpcd 权限表和 zte-cpe-rs 里都没有 USSD 的方法 |
| OpenWrt 的 USSD | 不做 | `AT+CUSD` 的应答是模组主动上报的一行，各个 ubus AT 接口只回指令自己的应答，没有资料写明哪个接口能带回它 |
| 华为 USSD 的「结束会话」 | 不做 | huawei-lte-api 没有这个请求 |
| `<networkOption>` | 不发 | 资料写明可选，取值只有一张示例表；制式本身已经用 `<NetworkMode>` 实现 |
| 多个候选小区一起锁（烽火 LG6151M、移远 `QNWLOCK="common/4g"`） | 未做 | 锁小区这个动词的入参是一个小区；多个小区要改 REST、MCP、控制台和断网回退的入参，这一步没有做，留作建议 |

**参考过的项目（只取事实，没有复制代码或测试数据，没有新增依赖）**

| 项目 | 提交（日期） | 许可证 | 取了什么 |
| :--- | :--- | :--- | :--- |
| [Zisbusy/PortableWiFi-Web](https://github.com/Zisbusy/PortableWiFi-Web) | `68347b1`（2025-06-29） | 仓库里没有许可证文件 | 中兴固件网页的 `com.js`、`net.js`：`SCAN_NETWORK` / `SET_NETWORK` 的流程与取值、`APN_PROC_EX` 的三种表单与配置档格式、`ENTER_PIN` / `ENABLE_PIN` / `DISABLE_PIN`、`SET_CONNECTION_MODE`、`DATA_LIMIT_SETTING`、`USSD_PROCESS` 与 `ussd_write_flag` 的取值、网页在连接断开时才允许选网和改接入点 |
| [xcfstudio/LinkUI-ZXIC](https://github.com/xcfstudio/LinkUI-ZXIC) | `3e7522b`（2026-07-08） | MIT | `APN_PROC_EX` 的 `set_default` 表单（印证） |
| [kanoqwq/UFI-TOOLS](https://github.com/kanoqwq/UFI-TOOLS) | `cf83b81`（2026-10-09） | MIT | `SET_SIM_SLOT`、`APN_PROC_EX` 的字段名（印证；它记的是另一种字段写法，没有采用） |
| [jesther-ai/open-u60-pro](https://github.com/jesther-ai/open-u60-pro) | `5596b8d`（2026-11-04） | MIT | zWRT 的选网方法与结果取值、`zwrt_apn_object` 的方法与字段、PIN 与流量上限的参数、`roam_enable` |
| [dklasens/MU5250-OpenUI](https://github.com/dklasens/MU5250-OpenUI) | `33fdb98`（2026-10-24） | 没有标注许可证 | rpcd 权限表：网页账号可调用的 PIN、流量上限方法名 |
| [1zun4/zte-cpe-rs](https://github.com/1zun4/zte-cpe-rs) | 2.1.0（2026-11-04，docs.rs 上的源码） | GPL-3.0 | `m_netselect_status` 的 `manual_selecting` / `manual_search_fail`、`m_netselect_result` 的 `manual_success` / `manual_fail`、`m_rat` 是搜索结果里的制式原文 |
| [Salamek/huawei-lte-api](https://github.com/Salamek/huawei-lte-api) | `d2eb2af`（2026-10-26） | LGPL-3.0 | `net/register` 的 `Rat` 取值、`dialup/connection` 的字段、`ussd/send` / `status` / `get`、`monitoring/clear-traffic`；PIN 与 APN 是加密后提交的（因此不做） |

另外依据的标准与手册：3GPP TS 27.007（`AT+COPS` §7.3、`AT+CLCK` §7.4、`AT+CFUN` §8.2、`AT+CPIN` §8.3、`AT+CGDCONT` §10.1.1）、3GPP TS 23.122（选网）、移远 AT 手册（`AT+QNWPREFCFG`、`AT+QPINC`，`AT+COPS` 的最长应答时间）、鲲鹏无限官方说明书（只确认切卡没有公开的接口）。

**验证**

- 每个品牌的每项写入都有模拟路由器测试：发了什么、怎么回读、哪些在发送之前就拒绝；经守护进程的测试覆盖闸门、PIN 的条件、回退要用的原值，以及摘要、审计与写入记录里没有 PIN、接入点和 USSD 文字。回退（`test/self-heal-links.test.ts`）覆盖到期改回、WAN 恢复后不动、有意断网时不动、原值读不到、守护进程重启后接着算。
- REST 与 MCP（`test/cellular-http-mcp.test.ts`）：每条路由的校验、`confirm: true`、令牌权限，H168-383 上全部拒绝且不发任何请求，USSD 应答带不可信声明。
- 在线演示：页面内后端的每条蜂窝路由与真守护进程在同一台模拟路由器上逐条比对（应答与写入记录），中兴与未验证华为两个世界各一组。
- 浏览器测试：中兴场景（小节里有哪些行、制式的确认框与写入、PIN 确认框里的剩余次数、USSD 的应答与不留痕、手机宽度），OpenWrt 场景（飞行模式的确认文字、接入点没有凭据栏）。单元测试 1404 条，浏览器测试 28 条。
- H168-383 的请求不变：用以前留下的比对工具在第 6 步之前（`8657c67`）与之后各跑一遍严格模拟路由器，请求序列（15384 字节）与报文记录（请求头、Cookie 名、请求体，4712 字节）逐字节相同。
- 体积：控制台首屏 84.2 KiB + 按需 91.8 KiB，共 176.0 KiB（小节刚加进来时 175.7 KiB），上限由 176 调到 192 KiB；演示 217.2 KiB，上限由 210 调到 226 KiB。
- 浏览器测试在 CI 上暴露了两个界面问题，都已修正：确认框的 `close` 事件晚一拍到达，会把紧接着弹出的确认框当成「取消」（`7754614`）；轮询让抽屉重画时回到顶部、并清掉正在填写的 PIN 或 USSD 指令（`7a4f7a8`）。

**替主人定的**

1. H168-383 不提供这些蜂窝设置写入（它的验证不覆盖），直到有人在真机上验证。（2026-12-22 主人撤销了这一条：没登记过的写入在所有型号上都是实验性的，默认开启。）
2. PIN 只在路由器报告还剩不止一次时才发；读不到次数的（广和通模组、没有 `pinnumber` 的固件）不发。
3. 同一项在看守期内再改一次，回退用的是第一次之前的值。
4. 把运营商交还给路由器（自动）不看守；手动选定才看守。
5. 中兴的接入点只写烽燧自己的配置档，名字固定为 `FengSui`。
6. goform 的搜索、注册、改接入点在连接开着时由烽燧先断开、结束时连上（网页要求用户自己先断开）。
7. 注册失败记为「回读不一致」并交给回退，而不是当作请求失败。
8. OpenWrt 的接入点只改第一个 PDP 上下文的名称和地址类型，不收凭据。
9. OpenWrt 选网带制式时用 `AT+COPS` 的 0、2、7、12；不带制式时让模组自己定。
10. 改完数据漫游，烽燧把新值并进上次读到的蜂窝设置，不另开会话。
11. 蜂窝设置的写入和其他写入一样计入「全部功能都由报告确认过的型号」。
12. 控制台上限调到 192 KiB，演示调到 226 KiB。

**留给后面的步骤**

- 品速公版接口（`http.cgi`）与 ZLT 的 `lua.cgi` 写法：第 7b 步查过，都不做，原因见 18.11。
- 建议（不在这一步里）：多个候选小区一起锁；H168-383 上验证蜂窝设置写入；Telegram 的蜂窝设置指令。

### 18.7 第 6b 步：多个候选小区一起锁

一次锁小区可以给出一组候选小区（同一种网络），路由器在其中挑一个连接。入参是第一个小区加上 `more`（最多 9 个，各带 PCI）；上限 10 是烽燧自己定的：移远记录的是 20，烽火没有记录。

| 品牌 | 写法 | 出处 | 回读 |
| :--- | :--- | :--- | :--- |
| OpenWrt + 移远模组（只限 4G） | `AT+QNWLOCK="common/4g",<num of cells>,<freq>,<pci>[,<freq>,<pci>]...` | 资料 B quectel-fibocom 第 125、247 行（单个小区的写法，`1` 就是小区数）；多个小区的写法与 `<num of cells>` 的范围 0–20 来自 Quectel 官方论坛上技术支持的回答（forums.quectel.com，「Force 4G for Quectel EM12-G」与「EP06-A Cell lock」两帖，2026-11-13 查阅）；RM5xx 系列公开的 AT 手册里没有这条指令，技术支持说它只用于测试 | 读 `AT+QNWLOCK="common/4g"`，应答同样是小区数加频点 / PCI 列表；逐个比对（`settleCellLocks`） |
| 烽火 LG6151M | `app_set_cell_list`：`{ enable: "1", lock_cell: [{ arfcn, pci }, ...] }` | 资料 A fiberhome 第 130–131、341–366 行（「单个或多个」）；列表长度没有记录，公开检索（产品说明书、评测）也没有 | `app_get_cell_list` 的 `lock_cell` 列表，逐个比对 |

- 移远的 5G 锁小区（`common/5g`）、广和通的 `AT+GTCELLLOCK`、烽火第一代的 `app_set_lockcell` 都只收一个小区：会话里在发送前拒绝。其他品牌和华为在排队前拒绝（品牌事实 `multiCellLock` 没有这种网络；华为是 `assertOneCell`）。
- 断网回退照旧：未验证的路由器上锁小区后断网 3 分钟，解除锁定。

### 18.8 第 6b 步：华为与模组的新读数

| 读数 | 型号 | 接口 | 出处 | 状态 |
| :--- | :--- | :--- | :--- | :--- |
| LTE 辅载波详情（频段、频点、带宽、PCI、RSRP、RSRQ、SINR、RSSI） | 其他华为型号（`device/seccellinfo` 列不出辅载波时） | `GET /api/net/ca-scell-info`：`<scells><scell>` 的 `scell_band`、`scell_earfcn`、`scell_dl_bw`、`scell_pci`、`scell_rsrp`、`scell_rsrq`、`scell_sinr`、`scell_rssi` | 资料 B huawei-hilink 第 323、430–453 行 | 已实现（`parseCaScellInfoXml`）。只在宽容读取（未验证型号）且 `seccellinfo` 为空时多发这一个 GET；H168-383 不变 |
| 当前接入点（方式、名称、地址类型、认证方式、是否设了用户名） | 其他华为型号 | `GET /api/dialup/profiles`：`CurrentProfile` 与各 `<Profile>` 的 `Index`、`IsValid`、`ApnIsStatic`、`ApnName`、`iptype`、`AuthMode`、`Username` | 资料 B huawei-hilink 第 350 行；标签与取值（`AuthMode` 0 自动 / 1 PAP / 2 CHAP，`iptype` 0 / 1 / 2）取自 Salamek/huawei-lte-api（`d2eb2af`，LGPL-3.0，`enums/dialup.py` 与 `api/DialUp.py`） | 已实现（`hilinkApnOf`），随蜂窝设置的读取；用户名只看有没有，用户名和密码本身不保留。写入仍不做（参考实现是加密提交的，见 18.6） |
| 漫游自动连接（`RoamAutoConnectEnable`） | 其他华为型号 | `GET /api/dialup/connection` | 资料 B 第 349 行 | 第 6 步已读（蜂窝设置的 `dataRoaming`） |
| SRS、PRACH 发射功率 | 所有华为型号 | `device/signal` 的 `<txpower>`、`<nrtxpower>`（`PSrs`、`PPrach`） | 资料 A huawei-hilink-scram 第 376 行 | 早已解析（`parseTxPowerMetrics`），这一步只是在控制台显示出来；不增加请求，H168-383 也一样 |
| RRC 状态（`<rrc_status>`） | 华为 | `device/signal` | 资料 A 第 332 行只有一个值为 `1` 的示例 | 不做：取值说明查无记录（资料库、huawei-lte-api、公开检索都没有说明 0 / 1 各指什么），不猜 |
| 各接收通道的 RSRQ / SINR | OpenWrt 移远 | `AT+QRSRQ`、`AT+QSINR`：`+QRSRQ: <PRX>,<DRX>,<RX2>,<RX3>,<sysmode>`，`-32768` 无效 | 移远 RM5xx AT 手册 5.11、5.12 节 | 暂不做：各通道的 RSRP（中兴、移远）早已读到，但转成快照时没有带上，控制台也没有显示；只加读取不会让任何人看到，反而让每 5 秒的轮询多两条指令。建议整体做「各接收通道读数」的显示（见汇报） |


### 18.9 H168-383 真机核对：蜂窝设置在验证过的型号上开放（2026-11-13，主人在场）

**决定**：H168-383 验证之后才加的蜂窝设置，主人在场时逐项在真机上核对（先只读探测结构，再写入、同会话回读、改回原样、改前改后逐项比对，最后用烽燧的真代码再跑一遍），通过的登记进 `VERIFIED_FEATURES`（[#3](https://github.com/cky008/cpe-dash/issues/3)），在 H168-383 上开放；没有通过、或者核对不了的不开放（当时的规则；2026-12-22 起没登记过的写入也默认开启，标为实验性）。H168-383 原有的请求序列逐字节不变（请求序列 15384 字节、报文记录 4712 字节，和改动前相同）；唯一的例外是锁频在用户改过制式时带上当前制式的字段（默认制式下逐字节不变）。

**出处**：真机的应答，以及 H168-383（固件 4.4.0.1）自带的管理页脚本（路由器在登录后才给的 `js/networkmode.js`、`js/mobilesearch-mobilesearch-vue.js`、`js/lockband.js`、`js/statistic-statistic-vue.js`；`js/main.js` 免登录可读）。只取事实（接口路径、字段名、取值、超时），没有复制代码，也不进仓库。

| 能力 | 接口与写法 | 出处 | 真机结果 | 状态 |
| :--- | :--- | :--- | :--- | :--- |
| 数据漫游（`roaming`） | `POST dialup/connection`：六个标签原样回传，只改 `RoamAutoConnectEnable` | 第 6 步的通用写法（18.6） | 写入、改回回读一致，6 个标签和改之前相同 | 已登记（#3），H168-383 上开放 |
| 网络制式（`networkMode`） | `POST net/net-mode` 两个字段：`00` + `networkOption`（1 仅 SA、0 仅 NSA、2 SA + NSA），`03` + `LTEBandOption`（0 仅 4G、2 仅 TDD、1 仅 FDD）；选项来自 `/config/network/net-mode.xml` 的 `net_mode_list` | `js/networkmode.js`（`postConversionValue`、`postData`、`initPage`），超时 90 秒 | 通用的三字段写法以 `-1` 拒绝（7 种格式：只要不带 `networkOption` 就拒）；`03` 配 `networkOption` 也拒；两字段写法通过：仅 4G 后 5G 读数 10 秒内消失、90 秒没有，仅 NSA 保持 5G，改回 SA + NSA 后 5 个标签相同 | 已登记（#3）；同一写法用在所有报告 `networkOption` 的华为机型（`usesModeOption`），新增 `lte_tdd`、`lte_fdd` 两种制式 |
| 仅 4G 下锁 4G 频段（`bandLock`） | `POST net/net-mode` `03`、`3fffffff`、频段掩码、`LTEBandOption` | 真机核对（管理页自己的锁频走 `net/lte-band-info`，`js/lockband.js`） | 被接受，制式保持仅 4G、频段不变 | H168-383 的锁频带上当前制式（`NetModeKeep`）；通用锁频带上 `networkOption` / `LTEBandOption`（`modeOptionOf`）；仅 4G 时拒绝锁 5G 频段 |
| 选网与搜网（`operatorSelect`） | 搜网 `GET net/plmn-list`；手动 `POST net/register` `Mode 1`、`Plmn`、`Rat 255`（`plmn_list_combine_enable` 为 1 时）；自动 `Mode 0` | `js/mobilesearch-mobilesearch-vue.js`（`dialogSubmit`、`registerNetwork`），两者都等 240 秒 | 搜网 56–76 秒、3 个网络；手动选网 3–27 秒后应答，回读 `Mode 1`、`Plmn` 为空，仍在同一运营商；改回自动 3 个标签相同 | 已登记（#3）；等待上限 240 秒、会话最多占 250 秒（`CONTROL_HOLD_MS`；之前 15 秒 / 120 秒、会话 90 秒，H168-383 上会超时） |
| 清零流量统计（`trafficReset`） | `POST monitoring/clear-traffic` `ClearTraffic 1` | `js/statistic-statistic-vue.js`（和第 6 步的写法相同） | 清零后流量与时长计数全部变小；`MonthLastClearTime` 不变（清零前后读到的日期相同；清零前它报的是哪天没有记录，不能从这次断定手动清零会不会更新它）。2026-12-24 它报 2026-11-13，总联网时长倒推的起点也在那一天，12 月 1 日自动换月没有更新它 | 已登记（#3）；加了同会话回读（`TotalConnectTime` 变小即一致） |
| USSD（`ussd`） | `POST ussd/send` | 第 6 步 | 没有发：路由器报告 `global/module-switch` 的 `ussd_enabled` 为 0 | 登记进 `UNSUPPORTED_FEATURES`（#3），表里为 — |
| 蜂窝设置的读取（制式、漫游、选网方式、接入点） | `net/net-mode`、`net-mode.xml`、`dialup/connection`、`net/register`、`dialup/profiles` | 只读探测（结构）与真代码读取 | 都有；接入点读到方式、地址类型、是否设了用户名（名称和密码不保留） | H168-383 上有一项蜂窝设置开着时就读（只在打开蜂窝设置时，不进 5 秒轮询） |
| SRS、PRACH 发射功率 | `device/signal` 的 `txpower`、`nrtxpower` | 18.8 | 4G、5G 都有 `PSrs`、`PPrach` | 早已显示（18.8），不增加请求 |
| `net/ca-scell-info` | — | 18.8 | `100003` | H168-383 不提供，不加 |
| 实际制式的判断 | `monitoring/status` 的 `CurrentNetworkTypeEx` | — | 仅 4G 时一直是 `1011` | 不用它判断；看 `device/signal` 的 5G 读数在不在 |

核对用的脚本在仓库外（`~/.cpe-dash-multimodel/v1.9.0/h168-real-device/`），只输出结构、开关、制式代码和是否一致；结论在协议笔记附录 A.12.1 和 #3。

---

### 18.10 第 7 步：两个新品牌，D-Link 与 TP-Link（2026-11-15）

**决定**：第二份资料库和 [`device-notes.md`](device-notes.md) 第 8 节记了这两个品牌的 11 个型号，但只有概述（D-Link 记的是 OpenWrt 的 LuCI RPC，TP-Link 只写了「Web JSON、新固件 RSA + AES」），拼不出能用的登录和读取。细节全部来自公开的开源实现，只取事实（路径、参数名、取值、应答格式），不复制代码和测试数据。结果是：有公开接口记录的型号实现了，没有记录的那几行在表里保持空白，并在表下写明原因。

两个品牌各是一个 `RouterFamily`（`dlink`、`tplink`）。TP-Link 的三种接口写法是同一个品牌下的三种形式（MR 是品牌自己的，另有 `variants.ex` 和 `variants.deco`），驱动在识别时报告路由器说的是哪一种，闸门和「支持的设备」表按它算（和烽火 Pro 系列同一套机制）。

**登录方式在发送密码之前定下（AGENTS.md 铁律四）**。两个品牌的登录都不止一种写法，参考实现大多是「逐种试，哪种登得上用哪种」；烽燧不这样做，因为每试错一次路由器都记一次失败：

| 品牌 | 有几种写法 | 烽燧凭什么定 | 定不下来时 |
| :--- | :--- | :--- | :--- |
| D-Link | 密码发 MD5（旧登录页 `index.html`），或发登录页自己的 `encode_passwd`（新登录页 `login.html`） | 免登录读 `/login.html`：有 `encode_passwd` 用后一种；没有这个页面（404）是旧页面，用 MD5；页面里自己写了 `md5` 也用 MD5 | 页面两样都没有：不发送密码（`DriverLoginMethodError`） |
| TP-Link | 请求写法两种（MR 文本帧、EX / NX 的 JSON）；加密三代（AES-CBC + 不填充的 RSA 签名；AES-GCM，签名不填充或 RSA-OAEP；AES-CBC + P-224 上的 ECIES） | 写法看哪个取密钥的接口有应答（`/cgi/getGDPRParm` 是 JSON 写法，`/cgi/getParm` 是文本写法）；密钥是曲线上的点就是第三代；否则免登录读路由器自己的 `/js/tpEncrypt.js`，里面写了 `gcm` 是第二代、写了 `encryptOAEP` 是 OAEP 签名，都没写（或没有这个脚本）是第一代 | 拿不到密钥，或 MR 文本写法配 GCM（参考实现里这种组合的登录写不通，标签放在哪里没有记录）：不发送密码 |

读不到这个脚本（不是 404 的错误，或者那个地址答的是一个网页）时同样不发送密码。没有这个脚本（404）时再读一次路由器自己的 `/js/oid_str.js`：管理页按其中的 `INCLUDE_LOGIN_GDPR_ENCRYPT` 决定登录加不加密（TP-Link 的模拟器里登录页的写法：为 0 时请求走明文的 `/cgi?`，登录是 `/cgi/login?UserName=…&Passwd=…`，用户名和 Base64 后的密码都用登录页给的 RSA 公钥加密），写着 0 的固件烽燧不发送密码；没有这个开关或写着 1 的照第一代登录。`/js/tpEncrypt.js` 里用 `gcm`、`encryptOAEP` 两个词区分，是我按出处的描述定的判据（出处只说「`tpEncrypt.js` 用 `encryptOAEP` 的固件」；GCM 的判据是推断：实现 GCM 的脚本必然写到这个词），等真机报告校正。

**D-Link（`src/drivers/dlink/`）**

| 能力 | 接口与写法 | 出处 | 状态 |
| :--- | :--- | :--- | :--- |
| 登录、注销 | `POST /login.cgi`（表单 `uname`、`passwd`；成功给 `SessId` 或 Cookie `qSessId`，失败给 `login_fail`，正文里有 `configured by IP` 是别人登录着）；登录页自己写的 Cookie `DWRLOGGEDID`、`DWRLOGGEDUSER`、`DWRLOGGEDTIMEOUT`；注销是 `POST /login.cgi` 的 JSON `{logout: 会话号}`；新登录页登录前发 `check_attempt_count=1`、带 `X-Date`，登录后发 `check_valid` | dwr960utils、dwr960-manager、SMS-Collector-D-Link-DWR-961-Webhook | 已实现；有人在线时路由器在登录应答里才说，烽燧让位、不再发第二次 |
| 密码的两种写法 | MD5 十六进制；`encode_passwd`：每个字符变成 4 位数字，是它的十进制编码把最后一位换成那一位数字自己的字符编码（`H` → `0750`，`z` → `1250`） | dwr960utils、dwr960-manager（MD5）；SMS-Collector-D-Link-DWR-961-Webhook（`encode_passwd`） | 已实现；编码超过三位数的字符没有写法，不发送密码 |
| 信号与流量 | `GET /data.ria?DynUpdate=up_5s`（连接、SIM 卡、运行时间、信号格数）、`get_networkserviceinfo`（RSRP、RSRQ、SINR、RSSI、`bm_currentBand`、`earfcn`、`cell_id`、`tac`、`PLMN`、漫游）、`nw_usage`（本期 `rx` / `tx`）、`about_sys`（型号、固件、IMEI 等） | dwr960utils（`up_5s`、`about_sys`）、dwr960-manager（其余，频段编号表出自路由器的 `internet.js`） | 已实现；接口不报告 PCI，频段编号不在表里时由频点推出 |
| 已连接设备 | `GET /data.ria?CfgType=get_client_list`（`WiFi_2.4G_clilist`、`WiFi_5G_clilist`、`lan_clilist`） | dwr960-manager | 已实现 |
| 写入的令牌与应答 | 每次写入前 `GET /data.ria?token=1` 取 `authID`，`POST /webpost.cgi` 的 JSON 带上它；应答 `cmd_status: Done` | 三个项目一致 | 已实现；没有令牌不写 |
| 短信 | 收件箱 `CfgType=sms_action&cont=inbox&index=0`（`total`、`M1`…：`tag`、`phone`、`date`、`msg`、`read`）；发送 `sms_action` / `sms_send`（`msg`、`phone_list`）；标为已读和删除 `sms_action` / `inbox` 的 `set_read`、`del`（按 `tag`） | dwr960utils、dwr960-manager、SMS-Collector-D-Link-DWR-961-Webhook（`Done` 只表示路由器收下了） | 已实现；发件箱没有读法；发送记为「未确认」 |
| 重启 | `reboot_reset` / `reboot` | dwr960utils、dwr960-manager | 已实现 |
| 重拨、移动数据 | `connect_btn`：`connect` 1（`ifc: lte`）、0（`ifc: all`） | dwr960-manager | 已实现；回读看 `up_5s` 的连接状态 |
| 网络制式 | `CfgType: apn` 的 `COMMON.netpref_value`：0 自动、6 仅 4G、7 仅 3G、8 仅 2G；读 `get_apn_cfg`；改完重启一次数据连接（管理页的做法） | dwr960-manager | 已实现 |
| 接入点 | `CfgType: apn` 的 `APN_0`（`type` 0 自动 / 1 手动、`apn`、`uname`、`passwd`、`re_passwd`、`auth` 0 无 / 1 PAP / 2 CHAP / 3 自动、`pdp_type`） | dwr960-manager | 已实现；`pdp_type` 的取值没有记录，路由器报了就原样带回，没报就不带；`re_passwd` 照出处不编码 |
| USSD | `do_ussd` 的 `send`（`code`）、`cancel`；`DynUpdate=get_ussd_state` 的 `resp_data` | dwr960-manager | 已实现；会话内回复没有记录 |
| 附近的基站、锁频段、锁小区、手动选网、漫游开关、流量上限、PIN | — | 查过上面三个项目和 GitHub 代码搜索（`data.ria`、`webpost.cgi`、`bm_currentBand`、`check_attempt_count`） | 没有记录，不做 |

没有实现的 D-Link 型号：

- **DWR-2000M**：公开的记录（dwr-2000m-tunisie-telecom）说它是 OpenWrt 21.02 加厂商自己的页面，管理页只走 HTTPS（自签名证书，HTTP 一律跳转），登录是 LuCI 的表单或 ubus 的 `session.login`；管理账号的权限里没有蜂窝模组的对象（`modem_pdn`、`ql-netd` 被拒绝），也没有能发 AT 指令的途径。读不到信号，烽燧也不接受自签名证书，所以不做。
- **DWR-2101、DWR-953V2**：GitHub 仓库和代码搜索里没有找到它们的接口记录。

**TP-Link（`src/drivers/tplink/`）**

| 能力 | 接口与写法 | 出处 | 状态 |
| :--- | :--- | :--- | :--- |
| 会话的步骤 | 登录页 `GET /`（脚本变量里有 `authTimes`、`forbidFlag`、`forbidTime`）→ 取密钥 → `POST /cgi/getBusy`（`isLogined`、`isBusy`）→ 登录 → 再 `GET /` 取 `var token`，之后每个请求带 `TokenID` 头和 Cookie `JSESSIONID` | @hertzg/tplink-api（步骤、忙碌标志、锁定计数）、TP-Link-Archer-C6U、tp-link-modem-router | 已实现；登录页显示已锁定就不登录，`isLogined` 为 1 就让位 |
| 密钥 | `POST /cgi/getParm`（MR）或 `/cgi/getGDPRParm`（EX / NX）：`var nn`、`var ee`、`var seq`；新固件给 JSON 的 `eccPubKey_X_HEX`、`eccPubKey_Y_HEX`、`seq` | 同上 | 已实现 |
| 加密与签名 | 载荷 AES-128（密钥是 16 个字符的文本，IV 在 CBC 下 16 个字符、GCM 下 12 个；CBC，或 GCM 加 Base64 的标签）；签名串登录时是 `key=…&iv=…&h=…&s=…`，其余是 `h=…&s=…`，`h` 是 MD5(用户名 + 密码)（曲线那一代是 SHA-256），`s` 是 `seq` 加密文长度；RSA 按模数长度分块、不填充（末块补零）或 OAEP(SHA-1)；曲线那一代用 P-224 上的 ECIES 封装签名串，另带载荷的 HMAC-SHA256 | TP-Link-Archer-C6U（三代）、tp-link-modem-router（第一代）、@hertzg/tplink-api（第一代，签名长度由模数决定） | 已实现；密钥和 IV 用系统随机源生成 |
| 登录 | MR：`POST /cgi/login?data=…&sign=…&Action=1&LoginStatus=0&isMobile=0`，明文是「用户名换行密码」；EX / NX：`POST /cgi_gdpr?9`，明文是 `cgi` 操作 `/cgi/login` 的 JSON，用户名和密码各自 Base64。应答 `$.ret=0`；`71233` 是密码错（带 `currAuthTimes`、`currForbidTime`）；有的固件密码错了也答 0，只是不给会话 | TP-Link-Archer-C6U、@hertzg/tplink-api（密码错与对答得一样）；错误码的名字出自路由器管理页自己的 `err.js` | 已实现；`LoginStatus` 一直是 0，烽燧从不把别人挤下线 |
| 请求的两种写法 | MR：`POST /cgi_gdpr`，一帧多个动作，`[对象#实例#0,0,0,0,0,0]序号,属性数` 加属性行，动作编号 1 读、2 写、4 删、5 列表、6 子列表、7 操作、8 脚本，值里的换行写成控制字符；EX / NX：`POST /cgi_gdpr?9`，一次一个动作的 JSON（`go`、`so`、`do`、`gl`、`gs`、`op`、`cgi`），写操作带 `isuseractive` | TP-Link-Archer-C6U、tp-link-modem-router、@hertzg/tplink-api | 已实现 |
| 信号与流量 | `…LTE_LINK_CFG`（`networkType` 0 无服务、2 3G、3 / 7 4G、8 5G；`simStatus`；`roamingStatus`）、`…LTE_INTF_CFG`（`totalStatistics`、`curRxSpeed`、`curTxSpeed`）、`…LTE_NET_STATUS`（`sigLevel`、`rfInfoRsrp`、`rfInfoRsrq`、`rfInfoSnr`，后者是 0.1 dB）、`…LTE_PROF_STAT`（`ispName`）；MR 的实例是 `2,1,0,0,0,0`（接口是 `2,0,0,0,0,0`），EX / NX 是 `1,0,0,0,0,0` | TP-Link-Archer-C6U | 已实现 |
| 服务小区（EX / NX） | `DEV2_LTE_SERVING_CELL_INFO` 列表：`networkType`、`cellConnectionStatus`、`band`、`ARFCN`、`PCI`、`cid`、`TAC`、`RSRP`、`RSRQ`、`SNR`（0.1 dB）、`RSSI`、`upBandWidth` / `downBandWidth`（kHz）、5G 的 `SSRSRP`、`SSRSRQ`、`SSSINR`；`268435455` 表示没有值 | TP-Link-Archer-C6U（代码与 NX510v 的 issue #135 里的样例） | 已实现：第一个已连接的 4G / 5G 条目是服务小区，其余是载波 |
| 已连接设备 | `LAN_HOST_ENTRY`（`MACAddress`、`X_TP_ConnType`）/ `DEV2_HOST_ENTRY`（`physAddress`、`X_TP_LanConnType`）：0 有线、1 / 2 2.4 GHz、3 / 4 5 GHz | TP-Link-Archer-C6U | 已实现 |
| 短信 | 先 `SET …SMS_RECVMSGBOX` 的页号（MR 是 `PageNumber`，EX / NX 是 `pageNumber`，每页 8 条），再列 `…SMS_RECVMSGENTRY`（`index`、`from`、`content`、`receivedTime`、`unread`）；MR 另有发件箱 `LTE_SMS_SENDMSGBOX` / `…SENDMSGENTRY`（`to`、`sendTime`）；发送 `SET …SMS_SENDNEWMSG`（`index=1`、`to`、`textContent`）；标为已读 `SET` 条目的 `unread=0`，删除是对条目的删除操作，都按「页号 + 页内实例」定位；MR 读 `sendResult`（1 发出、3 还没处理） | TP-Link-Archer-C6U、tp-link-modem-router（发件箱、`sendResult`） | 已实现；每次写入前在同一会话里重新按路由器的 `index` 找到那条短信（删除会让后面的条目前移） |
| USSD（MR） | `SET LTE_USSD`（`action=1`、`reqContent`），再读 `ussdStatus`（0 等待、1 有应答、2 失败）和 `response` | TP-Link-Archer-C6U | 已实现；回复和取消没有记录 |
| 重启、注销 | 操作 `ACT_REBOOT`；脚本 `/cgi/logout` | TP-Link-Archer-C6U、tp-link-modem-router | 已实现 |
| MR 系列的频段和小区（`LTE_BANDINFO`） | 只有对象名 | @hertzg/tplink-api 的例子 | 属性名没有记录，不做 |
| 附近的基站、锁频段、锁小区、移动数据开关、网络制式、接入点、PIN | — | 查过上面三个项目和 TP-Link-Archer-C6U 的 issue（NX200 #160、NX510v #135、MR600 #93、Deco #132） | 没有记录（`WAN_LTE_LINK_CFG` 的 `enable`、`WAN_LTE_INTF_CFG` 的 `dataLimit` 只有读，没有写法），不做 |

**Deco X50-5G（`src/drivers/tplink/deco.ts`，形式 `deco`）**：Deco 系列是另一套接口，出处是 TP-Link-Archer-C6U 的 Deco 客户端和它的测试样例。

| 能力 | 接口与写法 | 状态 |
| :--- | :--- | :--- |
| 登录 | `POST /cgi-bin/luci/;stok=/login?form=keys&operation=read` 给加密密码用的 RSA 公钥（应答在 `result` 下，普通 TP-Link Wi-Fi 路由器在 `data` 下）；`form=auth` 给签名用的公钥和 `seq`；`form=login` 的请求体是 `sign=…&data=…`，明文 `{params: {password: 加密后的密码}, operation: "login"}`，密码和签名都是 PKCS #1 v1.5 的 RSA（签名按「模数长度减 11」分块，签名串是 `k=…&i=…&h=…&s=…`），载荷 AES-128-CBC；应答的 `data` 解密后有 `error_code` 和 `result.stok`，会话 Cookie 是 `sysauth` | 已实现。路由器能解开请求却没有开会话（`error_code` 不为 0，或没有 `stok`）记为密码被拒；解不开的应答记为「未确认」。两者都熔断。密码长到一个 RSA 块放不下时不发送 |
| 信号与流量 | `admin/network?form=internet` 的 `mobile_cpe`：`rsrp`、`rsrq`、`snr`（dB）、`rssi`、`signal_strength`（百分比）、`network_type`（`lte`、`lte_plus`、`5g_nr`、`5g_nsa`、`5g_sa`、`wcdma`、`gsm`）、`sim_status`（`ready`、`locked`、`absent`、`error`）、`dial_status`、`data_usage`、`downlink_rate`、`uplink_rate`；地址在 `form=wan_ipv4` | 已实现；没有 SIM 卡时各项读数都是 0，不当作读数。`profile_name` 是接入点配置的名字，不当运营商名 |
| 型号与固件 | `admin/device?form=device_list` 里 `role` 为 `master` 的那台（`device_model`、`hardware_ver`、`software_ver`） | 已实现 |
| 已连接设备 | `admin/client?form=client_list`（`{operation: "read", params: {device_mac: "default"}}`）：`online`、`wire_type`、`connection_type`（`band2_4`、`band5`、`band6`），名字是 Base64 | 已实现 |
| 重启、注销 | `admin/device?form=system`（`{operation: "reboot", params: {mac_list: [{mac}]}}`）；`admin/system?form=logout` | 已实现；出处把整个 Mesh 的每一台都放进 `mac_list`，烽燧只放带蜂窝模组的主机 |
| 登录前有没有人在线、短信、频段与小区 | — | 没有记录（出处的作者在 issue #132 里说管理页里没有短信）；不做，烽燧在这种形式上没法让位 |

没有实现的 TP-Link 型号：

- **TL-TR961 5G、TL-XDR3020 5G**：国内版管理页（`/stok=…/ds` 一类），公开的客户端里只有 WAN、Wi-Fi 和终端的读法，没有蜂窝信号的读法。没有记录，不做。

**参考过的项目**（都只取事实；致谢写在指南的致谢页）

| 项目 | 提交 | 许可证 | 用了哪些事实 |
| :--- | :--- | :--- | :--- |
| [gammy/dwr960utils](https://github.com/gammy/dwr960utils) | `29e7947`（2025-12-30） | GPL-2.0 | DWR-960 的登录（MD5）、`up_5s`、`about_sys`、短信、令牌、重启 |
| [Kladz-glitch/dwr960-manager](https://github.com/Kladz-glitch/dwr960-manager) | `50d8acd`（2026-10-10） | 没有许可证文件 | DWR-960 的信号、流量、设备、网络制式、接入点、USSD、连接按钮、注销、频段编号表 |
| [KamiliSebastian/SMS-Collector-D-Link-DWR-961-Webhook](https://github.com/KamiliSebastian/SMS-Collector-D-Link-DWR-961-Webhook) | `9c494b3`（2026-08-14） | 没有许可证文件 | DWR-961 新登录页的步骤与 `encode_passwd`、短信 |
| [souhaiebtar/dwr-2000m-tunisie-telecom](https://github.com/souhaiebtar/dwr-2000m-tunisie-telecom) | `cc4fffa`（2026-11-12） | MIT | DWR-2000M 的接口形态（没有实现的依据） |
| [AlexandrErohin/TP-Link-Archer-C6U](https://github.com/AlexandrErohin/TP-Link-Archer-C6U) | `71e2c5b`（2026-11-13） | GPL-3.0 | TP-Link 两种写法、三代加密、LTE 状态、服务小区、短信、USSD、已连接设备；README 里测过的型号（18.11 用它确认 TL-MR100-Outdoor、TL-MR110-Outdoor 的真机是加密登录） |
| [hertzg/jsr-monorepo](https://github.com/hertzg/jsr-monorepo)（`@hertzg/tplink-api`） | `043192f`（2026-10-25） | GPL-2.0 | 会话步骤、`getBusy`、登录页的锁定计数、JSON 写法的操作名与 `isuseractive` |
| [plewin/tp-link-modem-router](https://github.com/plewin/tp-link-modem-router) | `108b7f3`（2021-11-28） | GPL-3.0 | MR 的帧格式、发件箱、`sendResult` |

TP-Link 的登录错误码名字（`71233` 是 `ERR_HTTP_ERR_USER_PWD_NOT_CORRECT`）取自路由器管理页自己的 `err.js`（一个公开的管理页模拟仓库里有它的副本）；只用来确认含义。

**即使有记录也不实现的**（AGENTS.md 第 4 节第 7 条）：DWR-2000M 的记录里有打开 SSH、Telnet 和改管理密码的厂商接口，D-Link `data.ria` 的记录里有恢复出厂（`restore_state`）和导出配置；都不做。

**验证**：两个品牌各有一个模拟路由器（`test/helpers/dlink-router.ts`、`test/helpers/tplink-router.ts`）。TP-Link 的那个按路由器的做法反向处理烽燧发来的东西：用私钥解开签名、从登录的签名里取出会话密钥、核对摘要和序号、解密载荷、加密应答，所以签名或载荷写错一处就登不上，而不是测试照着实现自己再算一遍。它的 RSA 密钥是 2048 位（真机是 512 位）：驱动按拿到的模数长度分块，同一段代码两种长度都走得通，测试里不生成弱密钥；512 位模数的分块另用一个写死的数核对。识别品牌的测试加了 D-Link 与 OpenWrt 双向的用例（普通 OpenWrt 不会被认成 D-Link，跑 OpenWrt 的 D-Link 机型按它的接口认成 OpenWrt）。

**这一步没有做、已有记录的接口写法**（留给后面单独的一步）：

- 18.5 的盘点里标给第 7 步的两种写法（这一步只做了 D-Link 和 TP-Link 两个新品牌）：**品速公版接口**（`http.cgi` 的 `cmd` 1–6、10、160、162、164、302，资料 B 里有完整的读写）和 **ZLT 的 `lua.cgi` 写法**（只有登录和 4G 频段的读写，要先查到信号读取的记录）。

**这一步顺手改掉的旧问题**：控制台「烽燧设置 → 路由器」里品牌下面的那段说明还是 1.8.3 的写法（「锁频、锁小区和重启默认关闭」「短信、已连接设备在这个品牌上还不可用」），第 1 步改成默认开启、第 3 / 4 步给其他品牌加上短信和已连接设备之后一直没有跟上。现在这段话由品牌的事实生成：列出烽燧在这个品牌上读什么、能改什么。

**这一步发现的旁支问题**：`src/protocols/values.ts` 的 `numberOf` 只读整数部分的前 9 位，十位以上的数会被悄悄截短（`"2948105728.0"` 读成 294810572）。TP-Link 的流量总数因此单独解析。第 7b 步修了（18.11）。

### 18.11 第 7b 步：已有记录、还没实现的几种写法（2026-11-15）

**决定**：第 7 步和前面的盘点留下几种「有记录、没实现」的写法，这一步逐项处理：能实现的实现，实现不了的写明查过哪里、为什么不行。

#### 取值清洗里的大数截断（修掉）

`numberOf` 用的正则只取整数部分的前 9 位，`"2948105728.0"` 被读成 `294810572`，不报错。现在一个数整个读：整数部分超过 15 位（双精度数表示不了的）不读，其余原样。受过影响的读数查了一遍：

- OpenWrt 的 `system info` 内存（字节数，内存 1 GB 以上的路由器上总量和可用量都被截短，控制台显示的内存占用是错的）。
- TP-Link 密钥应答里的 `seq`（新固件是 JSON，值在 10 位以上时签名里的序号会算错，登录被拒）。
- 其余用 `numberOf` / `nonNegativeOf` / `megabytesToBytes` 的地方读的是信号、频点、PCI、百分比、秒数和以 MB 计的流量，都到不了 10 位。字节数的计数器走的是 `counterOf`（`bigint`），不受影响。

H168-383 不走这些函数；请求序列比对（`reviews/v1.9.0-tools/compare.sh … all`）前后一致。

#### TP-Link：管理页自己的蜂窝表单（实现）

第 7 步里 TP-Link 的 MR 系列只读得到信号，频段、频点和小区都没有记录；两种写法也都没有任何锁定和蜂窝设置的记录。这一步找到了厂商自己的记录：**TP-Link 官方公开的管理页模拟器**（[tp-link.com/en/support/emulator](https://www.tp-link.com/en/support/emulator/) 列出，托管在 `emulator.tp-link.com`），它就是固件里的那套网页，页面脚本里写着每个表单读写哪个对象、哪些属性。读的是这三个：

| 模拟器 | 写法 | 读了哪些页面 |
| :--- | :--- | :--- |
| Archer MR600 v3（`/mr600v3/`） | MR（文本帧） | 状态、蜂窝设置（`advanceLte`）、流量设置、PIN 管理、USSD |
| Archer MR600 v5（`/MR600v5 emulator/`） | MR（文本帧） | 同上，另有锁小区（`ltecelllock`） |
| NX540v (EU) 1.0（`/NX540v(EU)1.0_Emulator/`） | EX / NX（JSON） | 状态、蜂窝设置、频段选择（`bandlock`）、锁小区（`celllock`）、流量设置、PIN 管理、USSD、几个接入点的表（`lteMultiapnEdit`） |
| MX1500 v2（`/MX1500V2-Emulator/`） | EX / NX（JSON） | 只有一个接入点列表的蜂窝设置与「新建配置档」（`lteProfileAdd`） |

厂商的页面是公开资料，这里只取事实（对象名、属性名、取值、页面自己的取值范围），不复制它的脚本。

列表里别的蜂窝型号的模拟器后来也读了（2026-11-15，型号名取自列表页给每个模拟器写的 `model_name`），看每个型号的页面用哪种写法、读写哪些对象、带哪些编译开关：

| 型号（模拟器） | 写法 | 结论 |
| :--- | :--- | :--- |
| Archer NX205、NX505、NX600（v2）、NX200-Outdoor、NE200-Outdoor（v2）、MX1500（v2）、MX700、MX515v、MR550（v2）、MR500-Outdoor | EX / NX（JSON），开着登录加密（`INCLUDE_LOGIN_GDPR_ENCRYPT=1`） | 页面读写的对象和 NX540v 一一相同（MX515v 没有锁小区的对象），列进「支持的设备」，归在 `ex` 写法下。锁小区（只有 NX540v 带）、天线切换（NE200-Outdoor、NX200-Outdoor、MR500-Outdoor 没有）、几个接入点的表（只有 NX540v）都由页面脚本里的开关决定，烽燧连接时照着判断；4G 机型（MX1500、MX700、MX515v、MR550、MR500-Outdoor）的频段列表里只有 4G |
| TL-MR100-Outdoor、TL-MR101、TL-MR110-Outdoor、Archer MR402、MR402-Outdoor、MR202、TL-MR108 | MR（文本帧） | 页面读写的对象和 MR600 一一相同（TL-MR101 和 MR402-Outdoor 没有锁小区），网络制式同样是三种，列进「支持的设备」，用 MR 系列自己的写法。这几款（以及 Archer MR600 v5）的模拟器在页面脚本里关着登录加密（`INCLUDE_LOGIN_GDPR_ENCRYPT=0`），那是模拟器自己的改动：TP-Link-Archer-C6U 的 README 记着 TL-MR100-Outdoor v1.0 和 TL-MR110-Outdoor v1.0 用它加密登录的 MR 客户端测过。真机的页面脚本要是写着 0，烽燧不发送密码（见 18.10「登录方式在发送密码之前定下」）。这种登录确有真机在用：TP-Link-Archer-C6U 为 TL-MR6400 v7 单独写了一个客户端（2026-01 的 #134，按抓包写成），它的密钥应答是 JSON 的 `nn`、`ee`、`seq`，用户名和 Base64 后的密码都用这把 RSA 公钥按 PKCS #1 v1.5 加密，请求走明文的 `/cgi?`。烽燧在这种应答上同样不发送密码。两种迹象下拒绝的原因都写明证据，出现在测试连接的结果里（控制台在提示下面显示原因和「在 GitHub 报告」按钮）和会话状态的 `lastError` 里（一键测试的提示词让智能体遇到登录失败就把 `lastError` 原样写进报告），等真机报告来了再实现这种登录 |
| M8200 | EX / NX（JSON） | 页面脚本只声明开关、不写取值，烽燧读编译开关的办法在它上面不成立，没有列 |

之后主人同意把参考项目 TP-Link-Archer-C6U 在真机上测过、表里还没有的蜂窝型号也补上（它的 README 的型号列表）：TL-MR100、TL-MR105、TL-MR150、TL-MR6400、TL-MR6500v、Archer MR400 用 MR 系列自己的写法（这个项目里它们走的都是 MR 的客户端，TL-MR150 v2 在它的 issue #91 里报告过能用）；M8550 是在它给 JSON 写法修 NE200 的同一个提交（`4008b7a`）里加进列表的，归到 `ex` 写法。TL-MR6400 v7 用的是上面说的不加密的登录（它的 #134），表下写明。
| M7310 v2、TL-MR3620 | — | M7310 是另一套随身路由器页面，TL-MR3620 接的是 USB 上网卡，都不是这两种写法 |

固件带不带某个表单，由管理页自己的脚本 `/js/oid_str.js` 里的编译开关决定（`INCLUDE_LTE_CELL_LOCK`、`INCLUDE_LTE_SEARCH_BAND`、`INCLUDE_LTE_ANTENNA_TYPE` 等）：MR600 v3 没有锁小区，v5 有；两个 MR600 都没有天线切换，NX540v 有。烽燧的做法：写入之前先读这个表单自己要读的对象，读不到就拒绝、不发送任何写入；天线切换是硬件的事（对象里有属性不代表机器上有开关），所以像管理页一样看 `oid_str.js` 里的开关。

| 能力 | MR 系列 | EX / NX 系列 |
| :--- | :--- | :--- |
| 频段（读） | 状态 `LTE_NET_STATUS` 的 `rfInfoBand`：低字节是所在频段、高一个字节是载波聚合的第二个频段，都是调制解调器自己的编号（120–133 是 B1–B14，其后逐个排，和 D-Link 的 `bm_currentBand` 是同一张表，现在放在 `src/drivers/bands.ts`）；`rfInfoRssi` | 第 7 步已有（服务小区列表） |
| 频点、PCI、小区号（读） | 带锁小区的固件上，状态页从 `LTE_CELL_LOCK` 读（`rfInfoEARFCN`、`rfInfoPCI`、`rfInfoCellID`），只在注册上、网络类型是普通 4G（`networkType` 3）时显示；烽燧照做，单独一个请求，没有这个对象的固件只丢这几项 | 同上 |
| 锁频段 | 蜂窝设置 `LTE_WAN_CFG`：`bandSelectSwitch` 加两个掩码 `bandSelectedMaskL` / `bandSelectedMaskH`（第 `band - 1` 位、33 以上第 `band - 33` 位）。页面用 32 位有符号数算掩码、又把负数当成「没有频段」，所以 32 和 64 是它自己写不了的，烽燧拒绝。页面只列出它搜到的频段（`LTE_BAND_SEL` 的 `searchAction`）；烽燧不发起这次搜索 | `DEV2_LTE_BAND_SEARCH`：`supportBandList` 列出支持的频段（`B3` 是 4G，`N78S` 是 5G SA，`N78N` 是 5G NSA，不带后缀的两者都是），`selectedMode` 1 自动、2 手动，`selectedBand` 是选中的。频段只能从支持的里面选；选中的包含全部支持的频段时写成自动 |
| 锁小区 | `LTE_CELL_LOCK`（实例 `0,0,0,0,0,0`）：`rfInfoCellIDLock=1`、`rfInfoCellID`（表单里可以留空，烽燧发空值）、`rfInfoEARFCN`（页面限 1–65535）、`rfInfoPCI`；解锁只发 `rfInfoCellIDLock=0` | `DEV2_LTE_4G_CELL_LOCK`（`pci`、`EARFCN` 0–65535、`band`、`lteCelllockEnable`）和 `DEV2_LTE_5G_CELL_LOCK`（`pci`、`NRARFCN`、`band`、`scs`、`nrCelllockEnable`）；频段要在支持的里面，5G 只能锁 SA 的（页面注明 5G 锁小区只在 SA 下起作用）。两种写法的菜单都只在 `INCLUDE_LTE_CELL_LOCK=1` 的固件上列出锁小区页，烽燧照这个开关判断，没有就拒绝、不发送 |
| 移动数据、数据漫游 | `LTE_WAN_CFG` 的 `dataSwitchStatusBackup`、`roamingEnabled`，连同 `profileAction=0` | `DEV2_LTE_WAN_CFG`，同名属性 |
| 网络制式 | `networkPreferredMode`：3 是 4G 优先（带 3G，烽燧记作自动）、2 仅 4G、1 仅 3G；页面只在 SIM 卡可用（`simStatus` 3 或 5）时才改 | `networkPreferredModeSelected`，取值是 `networkPreferredModeOptionList` 列出的名字（`5G Preferred`、`5G/4G`、`5G NSA/4G`、`5G SA Only`、`4G Preferred`、`4G Only`、`3G Only`）；没有 5G 的机型上 `4G Preferred` 记作自动 |
| 搜网与选网 | `LTE_NET_SEL` 的 `searchAction=1`，每 2 秒读一次 `itemNum`，有了就列 `LTE_NET_SEL_LIST`（`ispName`、`mcc`、`mnc`、`itemStat`：1 可用、2 当前、3 禁用）。选定：带频段选择的固件写进 `LTE_WAN_CFG`（`networkSelectionMCC` / `MNC` / `ISP`、`networkSelectionMode=1`；自动是 `networkSelectionMode=0` 加三个清空的值），更早的固件写列表项的 `itemStat=10`、自动写 `LTE_NET_SEL` 的 `netSelType=0` | `DEV2_LTE_NETWORK_SEARCH`：`action=1` 开始，`status` 2 搜完、3 失败，`operatorList` 是 `名字,编号,状态;`。选定写 `selectedMode=2` 和列表里的那一项原文（`selectedOperator`），自动写 `selectedMode=1` |
| 流量上限、清零流量统计 | `WAN_LTE_INTF_CFG`：表单一次发全（`adjustStatistics`：-1 不动、其他值是把已用流量改成多少；`enableDataLimit`、`limitation` 字节、`warningPercent` 1–99、`enablePaymentDay`、`paymentDay`）。上限 1 MB 到 9999 GB。烽燧改上限时，结算日照路由器现有的发回去；清零就是把已用流量改成 0 | `DEV2_XTP_LTE_INTF_CFG`，同名属性 |
| SIM PIN | `LTE_SIMLOCK`：`simAction` 4 输入 PIN、1 打开「开机要 PIN」、2 关闭，带 `pin`；`remainPinUnlockTime` 是剩余次数，`pinState` 1 等 PIN、2 已输入、3 没开 PIN。页面发完等 3.5 秒再读一次显示结果，烽燧也是：读到的状态说了算，没读到就报「不知道」，不重发 | `DEV2_LTE_SIMLOCK`，同名属性 |
| USSD | 第 7 步已有发送。页面还有：应答后 `sessionStatus` 是 1 表示运营商等回复（回复和发送是同一个写入）；`action=2` 结束会话；`ussdStatus` 2–5 是没有应答的几种结束 | `DEV2_LTE_USSD`，同名属性（第 7 步记的是「这种写法没有 USSD」，模拟器里有） |
| 接入点（APN） | 配置档列表 `LTE_PROFILE`：`profileID` 就是它在列表里的位置；设置里 `activeProfile` 是在用的那一份，`defaultProfile` 是列表开头有几份路由器给这张 SIM 卡自带的（页面不让改，名字是 `NONE` 的不显示）。每一份有 `profileName`、`pdpType`（0 IPv4、1 IPv6、2 两者）和每种地址各一半：`ipv4ApnType`（0 手填、1 动态）、`ipv4Apn`、`ipv4Username`、`ipv4Password`、`ipv4AuthType`（0 无、1 PAP、2 CHAP、3 两者），`ipv6…` 同理。页面的每个配置档表单先写 `profileAction=4`；新建是 `profileAction=2`（「新建配置档」页，只带一种地址的那一半），保存并设为在用是 `profileAction=1`（带 `profileID`、`activeProfile` 和地址类型对应的各一半），删除是 `profileAction=3`（烽燧不删）。接入点名称最长 62 个字符，用户名和密码各 31 个字符以内；路由器自带的之外，主人自己最多建 8 份（页面按「列表长度减去自带的份数」算）。烽燧的做法：手填的接入点写进自己的一份（名为 `FengSui`，没有就先建），别的配置档不动；「自动」和断网后的改回，是把原来那一份连同路由器存着的字段原样设回在用（密码只在这次会话里经手，不落盘、不进记录）。读取不发 `profileAction=4` | 只有一个列表的固件同左，列表是 `DEV2_LTE_PROFILE`，字段不分地址类型：`pdpType`、`apnType`（0 手填，1 由网络给，这时 `apn` 为空）、`apn`、`username`、`password`、`authType`（0 无、1 PAP、2 CHAP、3 两者）；新建、保存并设为在用、上限都同左。固件带 `INCLUDE_LTE_MULTI_APN`（页面脚本里写明；模拟器里 NX540v 有，MX1500 v2、NX505 没有）时，页面按「接入点表」管理：每份配置另有 `tableIndex`（表号）和 `serviceType`（`Internet`、`IPTV`、`VOIP`、`TR069`、`Others`，逗号分隔）；`DEV2_LTE_PROF_STAT` 给出 `ispCount`（列表开头运营商的配置份数，其中名为 `NONE` 的页面不显示）、`ispTableCount`（运营商的表数，表号排在最前，页面不让改）、`usrTableCount`（主人自己的表数）和在用的表（`usrWhich` 大于 8 时是运营商的第 `ispWhich` 张，否则是 `ispTableCount + usrWhich`）；表名是表里第一份配置的名字。往表里加一份是 `profileAction=2`（带 `profileIndex` 表号、表内编号 `profileID`、上面的字段和 `serviceType`；新表在运营商的表之后找第一个空号），保存一份是 `profileAction=1`，删除一份是 `3`，让路由器换一张表拨号是 `profileIndex` 加 `profileAction=5`（页面在新表加完第一份之后自己发这一条，在「应用」时只在换了表才发）。上限：每张表 `INCLUDE_LTE_APN_NUM` 份（没写时 8），配置总数在写了这个数时 64、否则 32，主人自己的表最多 4 张。烽燧的做法：手填的接入点写进自己的一张表（名为 `FengSui`，表里一份 `Internet` 配置），没有就新建，再让路由器换到这张表；「自动」是换回运营商给这张卡的那张表（不止一张时请主人在管理页上选）；断网后的改回是按表号换回原来那张。换表只在路由器用的不是这张时才发，和页面一样 |
| 天线 | `LTE_WAN_CFG` 的 `antennaType`（0 内置、1 外置）连同 `profileAction=0`，只在 `INCLUDE_LTE_ANTENNA_TYPE=1` 的固件上 | 同左（`DEV2_LTE_WAN_CFG`）；`INCLUDE_LTE_Q8RX_SWITCH` 的机型上页面切换后会重启路由器，烽燧在这种机型上不切换 |

JSON 写法里页面把数值属性写成数字（`dataSwitchStatusBackup: 1`），烽燧一律写成字符串：页面自己在同一个对象上也把数值属性写成字符串（`warningPercent`、`paymentDay` 取的是输入框的文字），路由器两种都收。

**模拟器里有、烽燧没有做的**：

- 运营商锁（`plmnLock`，`INCLUDE_LTE_PLMN_LOCK`）、修改 PIN（`simAction` 3）、输入 PUK（`simAction` 5）：AGENTS.md 第 4 节第 7、8 条，不实现。
- 「重启后自动输入 PIN」（`simAction` 6 / `autoUnlockPin`）：让路由器自己记住 PIN，烽燧没有对应的功能；输入 PIN 和开关 PIN 时这个值照路由器现有的发回去。
- NAT、IPv6 转换（XLAT）、IMS、桥接模式、流量提醒短信的接收号码：烽燧没有对应的功能。

**验证**：`test/helpers/tplink-router.ts` 的模拟路由器加了这些对象（两种写法各一套），每个写入都核对发出去的对象、实例和属性；固件没有某个表单、SIM 卡不可用、频段不在支持列表里、搜网失败或不结束、PIN 写入后读不到状态，各有用例。

#### 在线演示的第四个世界：没有锁频的品牌

`?router=dlink`：一台 D-Link DWR-961，布置在 `test/helpers/dlink-router.ts` 的模拟路由器上（新登录页的写法；模拟路由器的读数改成可以由演示世界推动）。D-Link 的接口没有锁频段、锁小区和附近的基站，所以这是控制台在「这个品牌没有这些功能」时的样子：控制抽屉里没有锁定一节，「附近的基站」写明此型号不提供，其余（信号与频段、流量、已连接设备、短信、移动数据、网络制式、接入点、USSD）照常。它的管理页同一时间只让一个人登录，演示里有人登录着时烽燧让位。浏览器测试 `test/ui/console.test.ts` 核对这套界面，`test/ui/demo.test.ts` 和 `test/demo-runtime.test.ts` 核对这个世界本身。

#### 管理页只能用 HTTPS、证书由路由器自己签发的路由器（实现）

第 7 步查 D-Link 时见到这样的机型（DWR-2000M 的管理页只在 HTTPS 上，证书是路由器自己签的）；别的品牌的固件也有强制 HTTPS 的。以前烽燧连不上：Node 的 `fetch` 和浏览器一样拒绝没人担保的证书，而全局关掉校验（`NODE_TLS_REJECT_UNAUTHORIZED=0`）会让烽燧发出的每个请求都不再核对对方是谁，不能用。

**做法**：只信任用户核对过的那一张证书，按 SHA-256 指纹记（AGENTS.md 铁律六第 7 条）。

- 请求怎样发出：守护进程连路由器的请求函数换成 `createRouterFetch`（`src/pinned-fetch.ts`）。对有信任指纹的来源，它自己用 `node:tls` 握手（握手本身不校验证书链），拿到对方的证书后常量时间比对指纹，一致才在这条连接上发一个 HTTP/1.1 请求（`node:http`，`createConnection` 复用握手好的连接，一条连接一个请求）；不一致就销毁连接、以 `FENGSUI_CERT_CHANGED` 失败，请求和密码都没有发出。没有信任指纹的来源、以及所有 `http://` 请求，原样交给全局 `fetch`，校验一点不放宽。Node 的 `fetch` 没有零依赖的办法给单个请求换证书校验（要用 `undici` 的 `Agent`，那是外部依赖），所以这一小段 HTTP 是自己写的。
- 指纹代替了什么：证书链、主机名和有效期都不看。路由器的证书是自己签的、名字是厂商随便起的、常常早已过期；能认的只有「是不是同一张」。
- 信任记在哪里：随路由器连接存进 `settings.json`（加密）。守护进程里由 `CertificateTrust`（`src/router-trust.ts`）按来源记着：正在用的路由器一张；测试连接时，候选连接的那一张只在那一步队列任务里有效（测试串行地排在两次会话之间，不会和轮询交错）。
- 用户怎样核对：「测试连接」遇到 `https://` 地址先只握手、读出证书（`peekCertificate`，不发请求）。本机的证书机构不担保它、用户也还没信任它，就把指纹、名称和有效期交回控制台，测试到此为止。用户在浏览器里对照路由器管理页的证书信息，点「信任这张证书」后带着指纹重测。证书换了（恢复出厂、升级固件，或者有东西在冒充路由器）同样停下来让用户重新核对，烽燧不会自己改信任。
- 在线演示不带这部分（它的路由器是页面里的模拟路由器）：`pinned-fetch.ts` 由 `cli.ts` 放进连接设置，`services.ts` 不引用它，演示包不需要 `node:tls` 的替身。

**验证**：`test/pinned-fetch.test.ts` 起一个回环地址上的 TLS 服务器，证书在测试里用一个小的 DER 编码器现场生成（`test/helpers/self-signed.ts`，P-256 自签名；`audit:secrets` 不允许仓库里放私钥，所以不放现成的证书和密钥）：指纹一致时的请求、应答、多个 `Set-Cookie` 和各种请求体；指纹不一致时服务器一个请求都没收到；重定向不跟随、过大的应答、中止与连不上。`test/console-certificate-routes.test.ts` 走控制台的测试与保存接口（看证书、信任、保存、证书更换后停下、再次信任）。浏览器测试走完整流程：填 `https://` 地址、看到指纹、点信任、保存。

#### 品速公版接口（`http.cgi`）：不做

资料 B（`pinsu-unisoc-qualcomm-protocol-spec.md` 第 152–292 行）记了这套接口的 `cmd` 编号和应答字段，但有两处定不下来：

1. **登录**。它记的登录摘要有三种候选写法（SHA-256、MD5、HMAC-MD5），没有说哪种固件用哪一种，登录页里也没有记录能让烽燧在发密码之前分清。铁律四不允许逐种试。
2. **和通则康威撞号**。它和已经实现、有公开实现佐证的通则康威接口在同一个地址（`/cgi-bin/http.cgi`）上用同一批 `cmd` 编号表示不同的事（160、162、164 在通则康威是锁小区和频段）。没有一个免登录的请求能把两者分开，发错了就是把一种路由器的读取当成另一种的写入。

查过的地方：GitHub 代码搜索（`nr_sa_band_lock`、`nr_nsa_band_lock lte_band_lock`、`http.cgi LinkMode linkIP wanRouter`、`http.cgi dhcp_client_list`、`cgi-bin/http.cgi "cmd":162`），以及普通网页搜索；没有找到任何一个用这套编号的公开实现或固件网页副本。等有真机报告（登录页的脚本）再做。

#### ZLT 的 `lua.cgi` 写法：不做

公开资料里它仍然只有登录（`cmd 100`）和 4G 频段的读写（`cmd 165` / `166`），没有信号读取。查过 GitHub 的代码搜索与仓库搜索，以及普通网页搜索。没有信号读取，烽燧连不上之后什么都显示不了，所以不做。

### 18.12 第 8 步：按路由器生成的 AI 测试提示词（2026-11-15）

**决定**：控制台「烽燧设置 → 设备」给智能体的提示词原来是一段固定的文字，从华为路由器的角度写：点名别的品牌没有的工具，所有品牌都去跑华为 HiLink 的接口探查，还让智能体不要改网络制式。现在由控制台按正在用的路由器生成（`web/src/core/agent-test-view.ts`），这一步没有新增路由器接口，也没有参考新的外部项目。

- **从哪里来**：品牌与读取分区的状态、每项写入的状态取自调度器的设备快照（`DeviceAccessSnapshot`），型号、固件和接口写法取自设备档案的 `identity`，短信能做到哪一步取自一键测试的 `plan.sms`。只列快照里不是 `unavailable` 的读取分区对应的读工具，和状态是 `enabled` / `verified` 的写入；主人关掉的（`disabled`）写明跳过。
- **测试覆盖的写入**：能力登记表里 `agentTest` 的功能扩到智能体的工具在测试给的权限（`control`，含短信时加 `sms-read`、`sms-write`）下能写的全部：锁小区、移动数据、路由器的开关和全部蜂窝设置都进来了。SIM PIN 不测（AGENTS.md 第 4 节第 8 条：输错会锁卡）；访问控制要 `access` 权限，测试不给，而且它会让设备断网。
- **先问主人的写入**（`AGENT_TEST_ASK_FIRST`）：会断网的（重拨、重启、移动数据、飞行模式、SIM 卡槽、网络制式、手动选网、接入点、天线：切到外置天线而没接天线会断网，也没有断网回退）、改了就回不去的（清零流量统计）、会发到网络上的（USSD、测试短信）。第 8 步的提示词要求里列了重拨、重启、切 SIM 卡槽、飞行模式、改 APN、发测试短信、USSD，其余几项是我按同样的理由加的。
- **每项写入的做法**：锁频段只锁正在用的主频段，品牌能锁 5G 频段时再单独测一次 5G（华为未验证型号的通用锁频只锁 4G）；锁小区只锁正在用的服务小区；网络制式改成另一种仍包含正在用的网络的再改回；手动选网选正在用的运营商再改回自动；接入点只在正在用的那个不带用户名时，照抄名称设成手动再改回；移动数据和飞行模式烽燧不会自己改回，只在智能体不经过这台路由器上网时测。
- **华为与其他品牌的不同**：`probe_router_endpoints` 只读华为 HiLink 的接口（后端在没有 `discovery` 的会话上拒绝），所以只有华为路由器有这一步；其他品牌改为核对 `get_device_report` 的 `checks`、`access.reads`、`apiErrors` 和 `identity` 里为空的字段。
- **通过的条件**：`agentTestPassed` 把 `readback: "none"`、路由器接受了的写入也算通过：USSD 和搜网没有可回读的内容，原来的规则下它们一进覆盖范围，测试就永远过不了。
- **没有改的**：提交 issue 的标题仍是「型号 · 固件」（`deviceIssueTitle`），没有加品牌：设备报告里的 `access.family` 已经写明。设备报告的 `checks` 原来把回读为 `none` 的写入记成 `untested`，USSD 这类写入照登记规则（CONTRIBUTING.md）永远不会因为报告变成 ✓。主人同意之后改了：写入核对多了一种结果 `accepted`（路由器收下了、没有可回读的内容：搜网、运营商有应答的 USSD、结束的 USSD 会话），`checks` 里和 `match` 一样算 `works`；运营商一直没有应答的 USSD 记成 `unknown`（`no_evidence`）；`none` 仍是没有写成或没有核对（比如 SIM 卡拒绝了的 PIN），不算。控制台原来把 USSD 这类写入显示成「没有写成」，现在显示「路由器收下了，没有可回读的内容」。
- **审阅**：生成的提示词（三个品牌、中英文）连同拼装代码交给一个不带工具的模型独立审阅了一遍，成立的照改：测完手动选网改回「原来的设置」而不是一律改回自动；锁小区之后 `unlock_rf_locks` 会连测试前的锁频一起解掉，改成照 `lockState` 原样锁回去；天线改为先问；移动数据和飞行模式只在确定自己不经这台路由器上网时测；漫游看 `telemetry.status.roaming`；接入点连地址类型一起照抄；不能删短信的路由器上不点名 `delete_sms`；隐私规则写明只有设备报告已脱敏，别的工具的返回不原样贴；结果表里 `simPin` 一律 skipped，锁频段、锁小区和短信几行分项写结果；重拨、重启等恢复之后再看回读。没有照改的两条：华为已验证型号上的 5G 锁频（一键测试只在未验证型号上开），把 `unlock_rf_locks` 归到锁小区名下（它在操作登记里只归锁频段，这张表要和登记一致）。
- **验证**：`test/agent-test.test.ts` 核对提示词点名的每个工具都在操作登记里、读工具的读取分区和写工具的功能与登记一致、覆盖的写入每项都有工具；`test/web-agent-test.test.ts` 给每个品牌和它的每种写法生成中英两份提示词，检查点名的工具都存在、这台路由器没有的工具不出现、安全规则都在、中英文的步骤和工具顺序一致、结果表的行与品牌实现的功能一致。

### 18.13 第 9 步：品速路由器的型号（2026-11-16）

品速的接口资料（资料 A pinsu 第 145、157–252 行）列出的 `mgdb` 键里没有型号或固件版本，资料 B 的另一种写法（`http.cgi` 的 `cmd 1` 设备信息）不是烽燧的品速驱动用的接口。所以品速路由器不报告型号：品牌事实里记 `unnamedModel: "Pinsu"`，烽燧按这个名字认它（全品牌走查发现的问题，见 `audits.md` 第 20 节）。后来查到有的固件报告产品名和固件版本（第 50 节）：烽燧把它们显示出来，型号仍按「Pinsu」算。

## 21. final-4 修复的依据（2026-11-16）

final-4 只读审核（`audits.md` 第 21 节）之后的修复里新用到的事实。参考项目只取事实，不复制代码。

### 21.1 路由器是否联网：通则康威、烽火（F4-004）

断网 3 分钟的回退与自愈的重拨都靠遥测里的联网状态看出断网；驱动报不出它（`wan.connected` 为 `null`）时，`WanSelfHeal` 不看这份遥测，回退从不运行。

| 品牌 | 读法 | 取值 | 依据 |
| :--- | :--- | :--- | :--- |
| 通则康威 | `cmd 113`（`GET_SYS_STATUS`，路由器自己的登录页与首页都发它）的 `network_status`，与 `cmd 205` 同一会话 | `1` 已联网、`0` 没有；其他值或路由器不认这个命令时联网状态未知，其余读数照旧 | [aabichou/rezo](https://github.com/aabichou/rezo)（`b2e6c22`，2026-11-04，MIT）：`docs/api-reference.html` 的命令表（113 列有 `network_status`），`Rezo/Sources/Rezo/BoxMonitor.swift` 第 327 行按 `network_status == "1"` 判断已联网（ZLT X31）；[mralinp/zlt-x28-openwrt](https://github.com/mralinp/zlt-x28-openwrt)（`5ce5d6b`，2026-11-16，GPL-3.0，只取命令号）：`docs/vendor-command-map.md` 第 8、11 行，`home.js` 与 `login.js` 都发 `GET_SYS_STATUS(113)`（ZLT X28） |
| 烽火 | 网页接口 `GET /api/tmp/FHAPIS?ajaxmethod=get_header_info`（不加密）的 `connetStatus`（路由器原本的拼法），与 `app_get_base_info` 同一会话 | `1` / `true` 已联网、`0` / `false` 没有；其他值或没有这个调用时未知 | [neon9809/FiberHome-CPE-HA](https://github.com/neon9809/FiberHome-CPE-HA)（`6382cb4`，2026-05-17，MIT）：`api.py` 第 303–316 行（请求），`binary_sensor.py` 第 12–13、35–38 行（`connetStatus` 即「WAN Connected」，按 `1` / `true` 判断） |

查过没找到的：

- **品速**：资料 A（`pinsu-protocol-spec.md` 第 134–276 行）的 `mgdb` 键与动作里没有拨号或联网状态；资料 B 的 `http.cgi` 写法（`cmd 2` 有 `wan_ip`）不是烽燧的品速驱动用的接口（18.11）；公开项目里查到的 `mixingh/r200` 是刷入 shell 工具的程序，没有接口资料。所以品速上回退与重拨不起作用：型号清单里记一条说明（生成到「支持的设备」与「烽燧设置 → 设备」），控制抽屉的锁频段、锁小区与蜂窝设置的确认框按这台路由器最近一次读数里有没有联网状态写明「不会自动改回」（不分品牌，读不到新增请求的个别固件同样适用）。
- **烽火 Pro 系列**：它的 TR-069 节点（`get_value_by_xmlnode`）里查不到联网状态；这种写法只有短信写入，没有会断网的写入，所以不影响回退。（后来查到了联网状态的节点，也有了会断网的写入，见第 51 节。）

### 21.2 中兴 goform 第 2 类（MC888 / MC8830）的 NR 锁小区回读（F4-005）

资料 A（`zte-goform-web-protocol-spec.md`）写全了这一类的锁小区：锁定用 `Z5g_lockcell_pci` / `arfcn` / `band` / `scs`（第 305 行），解除与第 1 类相同，发 `nr5g_cell_lock`（第 307 行），回读包的「分支 C」读的是 `Z5g_lockcell_*`（第 277 行）。烽燧的解除写法与资料一致（零值，见 18.4），不改；回读以前先看 `nr5g_cell_lock`，它在这类固件上可能一直是「不锁」，于是锁着的小区被读成已解除。现在第 2 类先看 `Z5g_lockcell_*`，没有这几个字段时才看 `nr5g_cell_lock`；其他类别照旧。查过：`tpoechtrager/ZTE-Web-Script` 与 `Damecek/zte-mce888-ultra-daemon` 带的页面脚本只有 `nr5g_cell_lock` 一种写法（锁定与解除都是），没有 `Z5g_lockcell_*` 的「不锁」取值，所以不按锁定的字段解除。

### 21.3 中兴 goform 各类别锁频的回读（F4-008、F4-009）

- 第 3 类（MC8020 / `3351`）锁 NR 频段写 `Z5g_lockband_mask`（资料 A 控制表「5G NR 锁频 Type 3」），回读以前不读这个键。现在请求它，并且每一类先读自己写入的那个键（第 1 类 `nr5g_band_mask`、第 2 类 `Z5g_lockband_no_format_mask`、第 3 类 `Z5g_lockband_mask`、第 4 类 `nr_band_lock`），再按原来的顺序读其他键。
- 第 2 类的 NR 锁小区带 SCS（资料 A 控制表「5G NR 锁小区 Type 2」，`Z5g_lockcell_scs` 直接写 15 / 30）：表单在两种写法上都拒绝没有 SCS 的锁定；会话里 `checkCellLock` 按频段补上默认值，所以以前也没有发出过 `null`。
- 第 4 类（MC8512 / U60 Pro / MU5250 的 goform 兼容写法）的 LTE 锁频（F4-006）：资料 A 自己两处矛盾，频段表（5.2 节最后一列「Type 4 逗号编码值」）写十进制列表，参考实现（`buildLteBandLockForm`，第 572–576 行）写不带 `0x` 的十六进制掩码（对它做的逗号替换什么也不改）。按实现为准，写入不变（`LTE_BAND_LOCK&lte_band_lock=<掩码>`）；回读以前把没有 `0x`、也没有字母的值当频段列表，B1 + B3 的掩码 `5` 就被读成 B5。现在第 4 类回读先按掩码解析（带不带 `0x` 都行），解析不成才当列表。佐证：同一批型号在 zWRT 接口上读到的 `lte_band_lock` 是十六进制（`1zun4/zte-cpe-rs` `c85b47b`，GPL-3.0，`src/g5ts/api/network.rs` 第 742 行的样本；`dklasens/MU5250-OpenUI` 模拟代理第 1057 行），只取事实。

### 21.4 广和通模组的锁小区回读（OpenWrt，F4-007）

`AT+GTCELLLOCK?` 的应答与写入同一种字段顺序：`1,<制式：0 LTE、1 NR>,<锁定方式：0 PCI、1 只锁频点>,<频点>[,<PCI>[,<SCS>,<NR 频段>]]`。依据：[FUjr/QModem](https://github.com/FUjr/QModem)（`1eae689`，2026-11-08，MPL-2.0，只取事实）`application/qmodem/files/usr/share/qmodem/vendor/fibocom.sh` 第 1290–1316 行（逐字段读应答）与第 1360–1367 行（写入）；资料 B（`quectel-fibocom-at-ubus-protocol-spec.md` 第 280–283 行）的写入样例相同。烽燧写入一直按这个顺序，回读却把第 3 个字段（锁定方式）当成了制式，NR 锁小区因此读成 LTE。现在按第 2 个字段认制式；锁定方式为 1（只锁频点）时没有 PCI。写入里 QModem 在 SCS 之后还带 NR 频段，资料 B 的样例不带，烽燧当时照资料 B 不带。final-7 查到厂商手册的写法后改了，见 25.1。

### 21.5 中兴 zWRT 的「全部频段」（F4-010）

zWRT 接口里「全部频段」只有一个写法：`zte_nwinfo_api.nwinfo_reset_band_cell_setting`，它同时重置 LTE、NR 频段和锁小区；没有只把 NR 频段恢复成全部的写法（[tpoechtrager/ZTE-Web-Script](https://github.com/tpoechtrager/ZTE-Web-Script) `3206010`（2025-12-13）`ng/zte-script-ng.js` 第 1064–1075 行只按频段列表写 `nwinfo_set_nrbandlock`；两份资料库的 zWRT 文档同样）。所以：「LTE 全部、NR 不动」只在 NR 已经是全部频段、也没有锁小区时才用重置写，否则在发送之前拒绝；「LTE 一组、NR 全部」只在 NR 已经是全部频段时写（只写 LTE），否则拒绝。判断前在同一会话里读一次锁定。

断网 3 分钟的回退要写回的设置被品牌的表单这样拒绝时（发送之前、`CpeControlValidationError`），回退改为解除全部锁定（文档里的退路），不再按写入失败重试三次；告警按路由器实际收到的写入说「写回了锁前的设置」还是「解除了全部锁定」（`WanRepairOutcome.restored`）。

### 21.6 OpenWrt 的 ubus 会话时长与 status 6（F4-011）

`session.login` 的 `timeout` 是 rpcd 会话的空闲时长（秒）。搜网与手动选网的一次 `AT+COPS` 最长等 180 秒（模组手册），其间没有别的调用碰这个会话，60 秒的会话会在调用中途过期，之后的回读拿到 status 6。现在会话时长取最长一次调用加 120 秒（300 秒）；会话结束时照旧 `session.destroy`。status 6（permission denied）只在回答 `session.login` 时当作密码被拒，回答登录之后的调用时是会话过期或路由器的访问列表不允许（`ubus-6`），不再说成密码错误（熔断本来也只在登录时锁上）。

### 21.7 中兴 goform 页面的 SHA-256 开关（C-10）

资料 A（`zte-goform-web-protocol-spec.md` 第 52、86、92–93 行）按子串 `WEB_ATTR_IF_SUPPORT_SHA256:2` / `:1` 判断登录写法，其余当作 Base64。`config.js` 的原文没有在公开项目里找到（`1zun4/zte-cpe-rs` 带的页面脚本只用它，`n.WEB_ATTR_IF_SUPPORT_SHA256 ? … : …`）。写法若带空格或引号，以前会落到 Base64，向要 SHA-256 的路由器发出一次错误形式的密码。现在读取它的值时容忍空格与引号（取第一个写出了值的地方），值为 `2`、`1`、`0` 照资料处理；开关在而读不出值时不发送密码（「定不下来就不发」）。

### 21.8 中兴 goform 开发者选项登录的签名（C-08）

`DEVELOPER_OPTION_LOGIN`（第 2、3 类锁定前打开开发者选项）以前不带 `AD`。资料 A（`zte-goform-web-protocol-spec.md` 第 99 行）写明除 `LOGIN` 外所有发往 `goform_set_cmd_process` 的写入都带 `AD`；[tpoechtrager/ZTE-Web-Script](https://github.com/tpoechtrager/ZTE-Web-Script)（`3206010`）`legacy/zte-script-legacy.js` 第 292–305 行发这个请求时也带 `AD`。现在它和其他写入一样签名（`reqproc` 写法带 `CSRFToken`）。

### 21.9 中兴 zWRT 的 4G 锁小区（C-11）

以前 zWRT 只锁 5G 小区（型号清单的事实「只能锁 5G 小区」）。社区脚本有 4G 的写法：`zte_nwinfo_api.nwinfo_lock_lte_cell`，参数 `lock_lte_pci`、`lock_lte_earfcn`，解除时两者都写 `0`（[tpoechtrager/ZTE-Web-Script](https://github.com/tpoechtrager/ZTE-Web-Script) `3206010` `ng/zte-script-ng.js` 第 1092–1105 行；[dklasens/MU5250-OpenUI](https://github.com/dklasens/MU5250-OpenUI) 带的同一份脚本第 1095 行，它的模拟代理第 1091–1092 行与 `web-app/tools/test-cell-lock.cjs` 第 2 行给出回读：`nwinfo_get_netinfo` 的 `lock_lte_cell` 为「PCI,EARFCN」，空或全零为不锁）。烽燧照此实现，回读 `lock_lte_cell`。解除全部锁定时，路由器的重置（`nwinfo_reset_band_cell_setting`）没有记录说会清掉 4G 小区锁定，所以锁着时先发这个写法的解除再重置。[1zun4/zte-cpe-rs](https://github.com/1zun4/zte-cpe-rs)（`c85b47b`，GPL-3.0，只取事实）在 G5 TS 上写着「LTE 锁小区不能经 ubus 设置」（`src/g5ts/api/network.rs` 第 234 行）：型号清单为 G5 TS 记一条说明，写入照发，路由器拒绝时如实报告。

### 21.10 查过没找到（final-4 的候选）

- **通则康威命令表里只有编号的命令**（C-26）：[mralinp/zlt-x28-openwrt](https://github.com/mralinp/zlt-x28-openwrt) `docs/vendor-command-map.md` 只把网页脚本对到命令号与名字（短信删除 `14`、SIM 状态 `134`、解 PIN `340`、选网 `219`、漫游 `220`、飞行模式 `226`、移动数据 `227`、USSD `350`、Wi-Fi `2` / `211`），没有参数与应答；[aabichou/rezo](https://github.com/aabichou/rezo) 只记录 ZLT X31 固件的读取（`docs/api-reference.html`），没有任何写入的请求体。这些写入都查不齐，不做。（final-7 在同一仓库作者自己的页面里找到了短信删除与 USSD 的写法，见 25.3。）已连接设备（`223` / `224` / `225`，rezo 说与 `1000` 的列表相同）字段不全，留给下一轮。
- **品速登录前的锁定计数**（C-22）：资料 A 里 `remain_times` / `remain_secs` 只出现在 `/goform/login` 的应答（`retcode 201`），`/goform/sync` 与 `get_login_info` 的应答里没有。
- **D-Link 的 `check_attempt_count`**（C-20）：三个参考项目都发它、都不看它的应答，应答格式没有记录。
- **烽火短信的其他编码**（C-29）：有文章提到 `send_msg` 的 `encode_schema` 还有 `UCS2` 等取值，但没有写出那种编码下正文的格式；固件把正文拼进命令行，格式不明就不发。
- **华为其他型号 `net/register` 的 5G `Rat`**（C-01）：huawei-lte-api（`d2eb2af`）`api/Net.py` 第 119–126 行只列 `0` 2G、`2` 3G、`7` 4G。
- **TP-Link MR 系列的 AES-GCM 登录**（C-16）：当时记的是「有记录了」（tplinkrouterc6u `71e2c5b` `client/mr.py` 第 814–870 行：请求体多一行 `tag=`，`common/encryption.py` 第 206 行起：IV 12 字节）。下一轮核对后更正：那几行是登录之后的请求，登录本身没有记录，见 22.2。

### 21.11 中兴锁小区何时生效（D-2，主人决定只加说明）

- goform：锁小区和解除锁小区都要重启路由器才生效。[tpoechtrager/ZTE-Web-Script](https://github.com/tpoechtrager/ZTE-Web-Script)（`3206010`）`legacy/zte-script-legacy.js` 第 996–997、1073–1074 行（「You have to reboot your Router in order to remove the cell lock / for the cell lock to be active」）；资料 B（`zte-web-protocol-spec.md` 第 309、319 行）写解除之后执行重启生效。
- zWRT：解除之后要切换一次网络制式或重启，才回到原来的小区。同一项目 `ng/zte-script-ng.js` 第 2193、2227 行。
- 烽燧不替用户重启或切换制式（`AGENTS.md` 第 4 节第 2 条：除了断网回退，烽燧不主动写）。品牌事实 `cellLockEffect`（goform `restart`、zWRT `unlock-toggle`），「支持的设备」与「烽燧设置 → 设备」生成说明，控制抽屉的锁小区与解除锁定确认框写明。

### 21.12 中兴的登录会不会把网页上的人挤下线（D-1，主人决定先查资料、属实就写明）

agy 上网检索（只用 `search_web`），我抓原文核对：

- **zWRT：会。** [rosenrot00/ha-zte-ng-router](https://github.com/rosenrot00/ha-zte-ng-router)（`c855a27`，2026-11-14，MIT）README 第 18 行：「while this integration is running, you will be logged out from the webui on every poll as only a single login is allowed on these devices」（G5TC、G5TS、G5C、G5 Max、G5 Ultra，同一套 ubus 接口）。`zwrt_web.web_login_info` 的免登录应答只有盐、失败次数和锁定时间（OurKode/ZTE-MC7500 的 API 文档，检索摘要），没有「有人在线」的字段，所以烽燧没法先让位。型号清单为 zWRT 记一条说明，「其他型号与品牌」页写明：要用路由器网页时先停掉烽燧。
- **goform：拒绝第二个登录，不挤人。** MU5001 自己的页面脚本（gist `DarkNikGr/3c4ac5ad9cab5b639b608eeccc97e201`，`mifi-mu5001-api.js`）里登录结果 `2` 是 `duplicateUser`；烽燧在有剩余次数、没有锁定时把 `2` 当作有人在线并让位。同一份脚本把 `4` 与 `0` 一样当作登录成功（`"0" != e.result && "4" != e.result` 才进失败分支），与资料 B（`4` 为有人在线）矛盾：涉及登录路径，留给下一轮（结论见 22.3）。
- 不算数的：`juacas/zte_tracker`、`masoneff3/ha_zteh388x` 说的是中兴 H388X 等宽带网关（另一套接口）；`cmd=loginfo` 说的是发请求的这个会话自己有没有登录，不是别人。


## 22. final-5 修复的依据（2026-11-16）

这一轮先做上一轮留下的几项（`docs/dev/audits.md` 第 22 节），下面是其中要靠出处定下来的。

### 22.1 TP-Link 第二代加密（AES-GCM）管理页自己的写法（F5-002、F5-003）

第 7 步实现 EX / NX 写法的 GCM 登录时，依据只有一个参考项目（18.10），`/js/tpEncrypt.js` 里用 `gcm`、`encryptOAEP` 两个词区分是推断。这一轮读到了厂商自己的脚本：[TP-Link 官方模拟器列表](https://www.tp-link.com/en/support/emulator/)（2026-11-16 读取）列出的 153 个模拟器里，26 个带 `js/tpEncrypt.js`，其中 6 个是 GCM：Archer NX505 (EU) 1.0、NX540v (EU) 1.0、EB200v-PRO（这三个的签名是 OAEP）、EB831v (EU1) 1.0、VX231v、XB230v Pro (EU1) 1.0。读的是 `js/tpEncrypt.js`、`js/proxy.js` 和 NX540v 的登录页 `frame/login.htm`。

| 事实 | 管理页的写法 | 烽燧 |
| :--- | :--- | :--- |
| 怎样认出 GCM 与 OAEP | GCM 的脚本里有 `encryptGCM` 与 `'AES-GCM'`；OAEP 的固件写 `var rsaEncrypt = $.rsa.encryptOAEP;`，不填充的写 `$.rsa.encrypt`；CBC 的脚本两个词都没有 | 判据成立，不改 |
| 登录 | 取密钥是 `POST /cgi/getGDPRParm`；先 `getBusy`，`isLogined` 为 0 才登录；登录是 `/cgi/login` 这个动作（`UserName`、`Passwd` 都是 Base64，`Action`、`stack`、`pstack`），和别的请求一样经 `/cgi_gdpr` 发出，请求体 `sign=…\r\ndata=…\r\ntag=…\r\n`；`proxy.js` 看到数据里有 `/cgi/login` 就按登录签名 | 一致，不改 |
| 签名串 | 登录时 `key=…&iv=…&h=…&s=…`，其余 `h=…&s=…`；`key`、`iv` 是字节的 Base64；`h` 是 MD5(用户名 + 密码)，用户名取 Base64 之前的；`s` 是 `seq` 加密文（Base64 文本）的长度，不含标签 | 一致，不改 |
| 会话密钥 | `forge.random.getBytesSync`：16 个随机字节的密钥、12 个随机字节的 IV | 原来沿用第一代的做法，用 16 / 12 个十进制数字（约 53 位）；改成随机字节（F5-003）。第一代（CBC）的页面本来就用数字文本，不变 |
| 应答 | `decryptGCM`：把整段应答按 Base64 解码，最后 16 个字节是标签。forge 的解码逐组处理，所以密文和标签各自一段 Base64 前后相接、或者合成一段 Base64，页面都读得出 | 原来照参考项目把文本的最后 24 个字符当标签，只读得出前一种；改成和页面一样（F5-002） |

只取事实，没有复制它的代码。模拟器的页面脚本关着登录加密（`INCLUDE_LOGIN_GDPR_ENCRYPT=0`，18.11），上面读的是脚本里加密那一支的写法。

### 22.2 TP-Link MR 系列的 AES-GCM 登录：没有记录，不实现（C-16 的更正）

21.10 把它记成「有记录了」，这一轮动手实现前逐行核对，结论是登录这一步没有任何记录，维持「不发送密码」（18.10 当时的判断是对的）：

- **参考项目里这种组合登录不了。** tplinkrouterc6u（`71e2c5b`，GPL-3.0，只取事实）的 `TPLinkMRClientGCM` 继承 `TPLinkMRClientBase._req_login`（`client/mr.py` 第 691–735 行）：它从 `_prepare_data` 取两个值（签名、密文），拼成 `/cgi/login?data=…&sign=…&Action=1&LoginStatus=0`；GCM 的 `_prepare_data`（第 870–877 行）返回三个值（多一个标签），取值那一行就出错，`supports()` 把错误吞掉。所以这个类在任何路由器上都登录不了，也就没有写出标签在 `/cgi/login` 的地址里放在哪里。第 814–870 行记下的 `sign=…\r\ndata=…\r\ntag=…\r\n` 是登录之后经 `/cgi_gdpr` 发出的请求。这个类是和 EX 的 GCM 客户端一起加进去的（提交 `42cd40f`，PR #104），PR 里测的是 VX231v（EX 写法）。
- **公开资料里找不到用 GCM 的 MR 固件。** 22.1 的 26 个模拟器里，名字是 MR 的全部是 CBC（Archer MR202、MR402、MR402-Outdoor、MR500-Outdoor、MR550 v2、MR600 v5，TL-MR100-Outdoor、MR101、MR108、MR110-Outdoor）；6 个 GCM 的都是 EX / NX 这一代，登录走 `/cgi_gdpr`。两个上网检索的子代理（只用 `search_web`）各查了十几组关键词，没有找到任何 MR 型号的 GCM 页面脚本、能用的第三方实现或用户报告。
- **所以不实现。** 标签放在哪里只能猜，猜错的登录在真机上可能算一次密码错误；铁律四要求登录方式在发送密码之前凭路由器给的东西定下，定不下来就不发。MR 写法遇到 GCM 的脚本时照旧以「这种固件的登录没有记录」拒绝，不发送密码、不熔断。要实现它，需要这样一台路由器的登录页（`frame/login.htm` 里拼 `/cgi/login` 的那几行），或一次登录的请求记录（去掉密码）：有人报告时再做。

### 22.3 中兴 goform 登录结果 `4` 的含义（N-5）

18.3 的对照表已经记过「`4` 是本机已登录、按成功处理」，烽燧当时决定让位；21.12 又从 MU5001 的页面脚本看到同样的写法，留给这一轮核实。这一轮找到了中兴自己写明含义的地方：

- **中兴未压缩的页面脚本**（[zhovner/mf823-pro](https://github.com/zhovner/mf823-pro) `138_/web/js/service.js`，提交 `6051190`，2016-10-24，MF823 的管理页；仓库没有写许可证，只取事实）：登录的处理函数里写着注释「in doc, notes: If the user is 'already logged in' at the device, it calls back as success」，`0` 和 `4` 都算登录成功；`1` 是 Login Fail，`2` 是 duplicateUser，`3` 是 badPassword，被注释掉的一支把 `4` 叫作「already logged in」。
- **MU5001 的页面脚本**（gist `DarkNikGr/3c4ac5ad9cab5b639b608eeccc97e201`，这一轮下载核对）是同一段逻辑的压缩版，另外把 `5` 单独处理（置为未登录，不给错误类型，含义没有记录）。
- 资料 B 把 `4` 写成「已有其他管理员在线」，不准确：另一个用户在线是 `2`，`4` 是路由器认为**发请求的这一方**已经登录。
- 上网检索的两个子代理没有找到路由器一侧的源码，也没有找到把 `4` 当成功的第三方实现（它们一律只认 `0`）。

**烽燧的处理不变：让位，不在这个会话里读写，也不注销它**（主人 2026-11-16 决定保持）。理由：烽燧每次会话结束都注销，所以轮到它登录时路由器说「已经登录」，这个会话就不是它这一次开的。它可能是同一台机器上的人在浏览器里开的（烽燧和浏览器在同一台电脑上，或容器经这台电脑的地址出去），接着用再注销，会把这个人登出，违反铁律四；也可能是烽燧自己上一次没注销掉的（进程在会话中途被杀），这种会在路由器超时后自己结束，烽燧随后照常登录。代价是后一种情况下烽燧要等到路由器超时。代码里的说明原来写「另一个管理员在线」，改成了上面的意思；测试钉住登录应答 `4` 之后不再发任何表单。

**查到但没有采用的**：ZTE-Web-Script（`3206010`，`legacy/zte-script-legacy.js` 的 `check_log_in`）的注释说，`cmd=loginfo` 不带 `multi_data=1` 时，「别的浏览器里有会话在运行」也可能答 `ok`。这可能是一个不用登录就能看出有人在线的信号，但出处只有这一句、措辞也不肯定；读错的后果是烽燧一直让位、读不到路由器。先不用，等真机报告。（final-7 又查了一遍，结论不变，见 25.4。）

## 24. Claude Desktop 扩展（MCP Bundle，2026-11-18）

Claude Desktop 的 `claude_desktop_config.json` 只能启动本机程序（stdio）；能填网址的 Connectors 由 Anthropic 的服务器从公网去连、只支持 OAuth，而烽燧只在局域网 / Tailscale 里、用令牌认证。所以给 Desktop 做一个扩展（MCP Bundle，`.mcpb`，从前叫 DXT），里面只装现有的 stdio 桥接。主人定下的：放在本仓库、版本号随 `package.json`；用 Desktop 自带的 Node 运行（主人 2026-11-18 查到 Claude Desktop 6.6395.0 内置 Electron 45.3.3，Node 24.22.3），不自带 Node；令牌是敏感项；地址校验沿用 `MCP_DAEMON_URL` 的规则；CI 的门禁加上 Node 24.x。做到一半主人改了地址的规则（同一天，「要是有用户就想公网用呢，不要给他们加那么多枷锁」）：两个桥接（扩展与 `cpe-dash mcp`）都接受任何主机的 `https://` 地址，例如 HTTPS 反向代理的域名；明文 `http://` 仍只接受局域网、私网与 Tailscale 的主机，因为令牌随每个请求发出，明文经过公网时路上谁都能读到（主人在两种之间选了这一种）。

依据只取官方仓库与 Claude 的文档（2026-11-18 读取），没有参考其他项目：

- **规范**：[modelcontextprotocol/mcpb](https://github.com/modelcontextprotocol/mcpb)（提交 `70fe3b3`，2026-04-22；许可证见下）的 `MANIFEST.md`（「Current version: 0.3」，Last updated 2025-12-02）、`README.md`、`CLI.md`、`schemas/`，以及 Claude Desktop 用来加载和校验扩展的代码 `src/`（README 原话：「the code used by Claude for macOS and Windows to load and verify MCPB bundles」）。
- **官方 CLI**：npm 包 `@anthropic-ai/mcpb` 2.1.2（2025-12-04 发布，`gitHead` `2a78810`，即标签 `v2.1.2`）。
- **Claude 的说明**：[Build a desktop extension with MCPB](https://claude.com/docs/connectors/building/mcpb)。

| 事实 | 出处 | 烽燧 |
| :--- | :--- | :--- |
| `.mcpb` 是 zip，内含 `manifest.json` 与服务器；双击、拖进窗口或「Settings > Extensions > Advanced settings > Install Extension…」都会打开安装窗口，在里面填必填设置 | README「MCP Bundles」；Claude 的说明「Understand how users install your MCPB」 | 文档照这个写步骤，按钮名不写死 |
| manifest 用 `0.3`：新包的默认（`src/shared/constants.ts` 的 `DEFAULT_MANIFEST_VERSION`），`0.4` 只多了 `uv` 这种 Python 服务器 | `MANIFEST.md`「UV Runtime (v0.4+)」；`constants.ts` | `manifest_version: "0.3"` |
| 必填：`name`、`version`、`description`、`author.name`、`server`，以及 `manifest_version`（或旧的 `dxt_version`，zod 的 `refine` 要求二者之一） | `schemas/mcpb-manifest-v0.3.schema.json`；`src/schemas/0.3.ts` | `scripts/build-mcpb.ts` 由 `package.json` 生成；`checkBundle` 补查 `manifest_version` |
| `server.type: "node"`：Node 随 Claude for macOS 和 Windows 一起装，用户不用另装；`mcp_config` 写 `command: "node"`、`args: ["${__dirname}/server/index.js"]` | README「Language Choice Recommendation」；`MANIFEST.md`「Server Configuration」；Claude 的说明「Choose a language」 | 同上；入口是 ES 模块，包里另放 `package.json`（`"type": "module"`），和官方 `examples/hello-world-node` 一样 |
| `user_config`：每项要有 `type`、`title`、`description`；`sensitive` 对字符串「mask input and store securely」；`${user_config.KEY}` 在 `mcp_config.env` 里换成填的值；必填项没填时 Desktop 不生成启动配置（`getMcpConfigForManifest` 返回 `undefined`） | `MANIFEST.md`「User Configuration」；`src/shared/config.ts`（`replaceVariables`、`hasRequiredConfigMissing`） | 两项都必填；令牌 `sensitive: true`；分别作为 `MCP_DAEMON_URL`、`API_TOKEN` 传入（扩展只读这两个）；地址的说明写明 `https://` 任何地址、明文 `http://` 只限局域网与 Tailscale |
| `mcp_config` 里 `mcpb validate` 只认 `${__dirname}`、`${pathSeparator}`、`${/}`、`${user_config.…}`（`MANIFEST.md` 另列了 `${HOME}` 等，但校验器把它们算错误） | `src/node/validate.ts` 的 `VALID_VARIABLE_PATTERN` | `checkBundle` 照校验器的规则查，另查每个 `user_config` 变量都有声明 |
| `compatibility.runtimes.node` 是 semver 范围；`platforms` 取 `darwin`、`win32`、`linux`；Claude Desktop 运行在 macOS 和 Windows | `MANIFEST.md`「Compatibility」；Claude 的说明「Platform support」 | `runtimes.node` 取 `package.json` 的 `engines`（`>=22.6.0`）；三个平台都列（桥接是纯 JS） |
| 图标：`icon` 是包里的相对路径、必须是 PNG、不能用 `${__dirname}`；建议 512×512（最小 256×256），带透明；`icons` 可按尺寸和 `light` / `dark` 主题给多张，`size` 写成 `WxH` | `src/node/validate.ts` 的 `validateIcon`；Claude 的说明「Add an icon」；`MANIFEST.md`「Icons」 | `npm run brand:icon` 从 `web/brand/logo.svg` 画 512×512 的浅色、深色两张；`icon` 指浅色，`icons` 两张都列。规范没写 Desktop 用不用 `icons`，只写了没有 `icons` 时用 `icon` |
| 打包：`mcpb pack` 用 fflate 写最高压缩的 zip，每个文件标为 Unix（`os: 3`）带文件权限；`unpack` 用 fflate 的 `unzipSync` 解开、逐级建目录、按权限 `chmod`，并检查路径不越出安装目录 | `src/cli/pack.ts`、`src/cli/unpack.ts` | `scripts/zip.ts` 零依赖地写 store（不压缩）的 zip，每个文件标为 Unix、权限 `0644`，时间固定为 1980-01-01，同样的源文件打出同样的字节 |
| 签名：`mcpb sign` 把 PKCS#7 签名附在 zip 后面，没签名的包也是合法的 zip；`mcpb info` 对没签名的包提示「Not signed」 | `CLI.md`「Signature Format」 | 不签名（要代码签名证书，由主人决定） |
| Claude 的目录不再收扩展：「Desktop extension listings in the directory are deprecated, and the directory no longer accepts MCPB submissions」 | Claude 的说明「Distribute your MCPB」 | 只从 GitHub Release 分发 |

**没有用官方 CLI 打包**：`@anthropic-ai/mcpb@2.1.2` 装进来时 `npm audit` 报 6 项（3 项高危：`tmp` ≤ 0.2.5，经 `@inquirer/prompts` → `external-editor` 引入；`zod` < 4.6.6；上游都没有修复版本），作为开发依赖会让 Dependabot 告警不为 0。所以照任务书的另一条路：零依赖写 zip，用官方 schema 校验 manifest。schema 原样放在 `mcpb/mcpb-manifest-v0.3.schema.json`（git blob `64471c5`，与上游 `70fe3b3` 相同），上游的 `LICENSE`（blob `4a93985`）随附为 `mcpb/LICENSE-mcpb-schema`：项目正从 MIT 转到 Apache-2.0，新的代码和规范以 Apache-2.0 授权；`package.json` 的 `license` 字段仍写 MIT。校验器 `scripts/json-schema.ts` 只实现这份 schema 用到的关键字（`$ref`、`$schema`、`additionalProperties`、`anyOf`、`const`、`description`、`enum`、`format`、`items`、`minLength`、`pattern`、`properties`、`required`、`type`），遇到别的关键字就报错。

**用官方工具核对过**（2026-11-18，在仓库外的临时目录装 `@anthropic-ai/mcpb@2.1.2`，不进仓库）：`mcpb validate` 通过（只提示图标建议 512×512，已经是）；`mcpb info` 只提示没签名；用它的库 `unpackExtension` 解开、zod 的 `0.3` schema 通过、`getMcpConfigForManifest` 生成 Desktop 的启动配置（不填设置时不生成），再按那份配置启动包里的服务器，对着演示守护进程：`initialize` 得到 `fengsui-cpe-dash`，`tools/list` 列出 15 个读工具，`get_cpe_telemetry` 有数据，stdin 关闭后退出码 0，输出里没有令牌。

**发版**：`release.yml` 新增 `extension` 任务（只有 `contents: read`，外加打标签且仓库公开时做构建来源证明要的 `id-token`、`attestations`），打包后核对标签与 `package.json` 的版本一致，用 `actions/attest-build-provenance`（`v4.2.2`，与镜像同一个）证明，`actions/upload-artifact@v7.0.2`（`cf430e0`，2026-10-07）交给 `notes` 任务；`notes` 用 `actions/download-artifact@v8.0.2`（`9000827`，2026-10-07）取回，`gh release upload --clobber` 附到 Release。CI 的门禁矩阵加上 `24.x`，每个 Node 版本都打一次扩展；`test/mcpb.test.ts` 在门禁里打包并以 Desktop 的方式运行它。

### 24.1 登记到官方 MCP Registry（2026-11-18）

主人同意每次发版自动登记（「第二个可以呀」），名字用 `io.github.cky008/fengsui`。依据只取官方仓库 [modelcontextprotocol/registry](https://github.com/modelcontextprotocol/registry)（提交 `115f852`，2026-11-13；许可证与 MCPB 仓库同一份，见下）的 `docs/modelcontextprotocol-io/`（`quickstart.mdx`、`package-types.mdx`、`github-actions.mdx`、`versioning.mdx`）、`docs/reference/server-json/official-registry-requirements.md`，以及 Registry 自己的校验代码 `internal/validators/registries/mcpb.go` 与 `cmd/publisher/commands/`。Registry 还是预览版（文档原话：「Breaking changes or data resets may occur before general availability」）。

| 事实 | 出处 | 烽燧 |
| :--- | :--- | :--- |
| Registry 只存元数据（`server.json`），不托管文件；同一个版本只能登记一次，登记后不能改 | `quickstart.mdx`「The MCP Registry only hosts metadata」；`versioning.mdx`「MUST be unique for each publication」 | `server.json` 的 `version` 就是 `package.json` 的版本；工作流先查这个版本登记过没有（`GET /v0.1/servers/{serverName}/versions/{version}`：登记过 200，没有 404；`registry-aggregators.mdx`、`internal/api/handlers/v0/servers.go`，提交 `115f852`），登记过就跳过 |
| 用 GitHub 证明身份时名字必须以 `io.github.<用户名>/` 开头；在 GitHub Actions 里用 `mcp-publisher login github-oidc`，只要 `id-token: write`，不需要任何密钥 | `quickstart.mdx` Step 1；`github-actions.mdx`「GitHub OIDC Authentication: No dedicated secret necessary」 | 名字取 `package.json` 的仓库地址里的用户名：`io.github.cky008/fengsui`；`registry` 任务只有 `contents: read` 与 `id-token: write` |
| MCPB 包：`registryType: "mcpb"`，`identifier` 是完整的下载地址，只能是 GitHub 或 GitLab 的 Release 文件（路径 `/owner/repo/releases/download/tag/filename`），必须是 HTTPS、地址里要有 `mcp`，必须带 `fileSha256`，不能写 `registryBaseUrl` | `package-types.mdx`「MCPB Packages」；`mcpb.go` 的 `ValidateMCPB`、`validateMCPBUrl` | 地址是 `https://github.com/cky008/cpe-dash/releases/download/v<版本>/fengsui-<版本>.mcpb`（`release.yml` 已核对标签与版本一致）；`.mcpb` 扩展名里就有 `mcp`；SHA-256 是打出来的这个文件的 |
| 登记时 Registry 对这个地址发一次 HEAD，200 或带 `Location` 的跳转才算有这个文件，不跟随跳转 | `mcpb.go`「Verify the file exists and is publicly accessible」 | 登记放在 `notes` 任务把文件附到 Release 之后；仓库公开时才运行 |
| Registry 不核对 SHA-256，客户端安装前核对 | `package-types.mdx`「The MCP Registry does not validate this hash; however, MCP clients do」 | 测试核对 `server.json` 的 SHA-256 与写出的文件一致 |
| `description` 最长 100 个字符；`version` 不能是范围（`^1.2.3`、`1.x` 等），包的 `version` 不能是 `latest` | `quickstart.mdx` Step 4；`versioning.mdx`；schema | schema 校验加上 `checkRegistryServer` |
| `_meta` 只保留 `io.modelcontextprotocol.registry/publisher-provided` | `official-registry-requirements.md` | 不写 `_meta` |
| 图标：`icons` 每项的 `src` 必须是 HTTPS 地址（最长 255），可写 `mimeType`、`sizes`、`theme` | schema 的 `Icon` | 指向这个标签下仓库里的 `mcpb/icon.png` 与 `mcpb/icon-dark.png`（`raw.githubusercontent.com`），和扩展里的是同两张 |
| `mcp-publisher validate [file]` 与 `publish [file]` 都可以指定文件 | `cmd/publisher/commands/validate.go`、`publish.go` | 工作流先 `validate` 再 `publish` 取回的 `server.json` |

**schema**：Registry 校验时用的是仓库里的 `internal/validators/schemas/2025-12-11.json`（git blob `718aaca`，提交 `115f852`），比 `https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json`（2025-12-12 发布）多了 `cargo` 和包 `version` 的 `maxLength: 255`。原样放在 `mcpb/server-2025-12-11.schema.json`，`$schema` 仍写那个公开地址（Registry 按地址里的日期选 schema）。上游 `LICENSE`（blob `4a93985`，与 MCPB 仓库的同一份）随附为 `mcpb/LICENSE-registry-schema`。这份 schema 比 manifest 的多用了 `allOf`、`not`、`maxLength` 和几个只作说明的关键字（`$comment`、`$id`、`title`、`default`、`example`、`examples`、`definitions`），`scripts/json-schema.ts` 补上了这些，别的关键字仍然报错。

**mcp-publisher**：固定 `v1.8.21`（2026-11-27），工作流下载 `mcp-publisher_linux_amd64.tar.gz` 后核对 SHA-256 `ca2e5b24e8fc2718be4bb58ab086b39b7d60c79840c24b2057bc3f36d6ab2a59`。这个值与该版本的 `registry_1.8.21_checksums.txt` 一致，也与 GitHub 给这个发布文件算出的摘要一致；随附的 Sigstore 包里，证书身份是 `https://github.com/modelcontextprotocol/registry/.github/workflows/release.yml@refs/tags/v1.8.21`，签名对这个摘要验证通过，记在 Rekor（logIndex `4151190324`）。官方示例每次运行都用 cosign 校验签名；烽燧直接固定文件的 SHA-256，少一个 Action，换版本时两行一起改。

从 `v1.8.9` 换到 `v1.8.21`（2026-11-28）：其间 `login github-oidc`、`validate`、`publish` 的用法没有变；发布者一侧的改动只有认证失败时重试、可以从文件或环境变量读私钥（`v1.8.10`），其余都在 Registry 服务端（数据库查询、恶意包扫描、`v1.8.21` 给登记内容和其中的字符串加了大小上限，`/validate` 同样检查）。本机没有 cosign，这次用 Node 自带的 `crypto` 核对：证书链验到 Fulcio 的根证书（`https://fulcio.sigstore.dev/api/v1/rootCert`），签名时间在证书有效期内，ECDSA P-256 签名对上面的摘要验证通过，Rekor 里这一条（`hashedrekord`）的摘要、证书与签名都和 Sigstore 包一致；把摘要改动一位，签名与 Rekor 的核对都失败。

**本机核对**（2026-11-18）：`mcp-publisher validate`（darwin 版，同样按 checksums 核对过）对 `npm run build:mcpb` 写出的 `dist/server.json` 通过（「✅ server.json is valid」）。`validate` 会把文件发给 Registry 校验，里面只有本来就要公开的内容。2026-11-28 换版本时，把同样的 `dist/server.json` 直接发给 `validate` 调用的接口（`POST https://registry.modelcontextprotocol.io/v0/validate`，当时线上是 `1.8.21`）：`{"valid":true,"issues":[]}`。

## 25. final-7 调研的依据（2026-11-19）

上一轮留下的四项要先查公开资料。每项派两个子代理检索（`agy`，只能用网页搜索），我自己用 GitHub 的代码搜索找原文、逐个取下核对；下面只记核对过的原文。

### 25.1 广和通模组锁 5G 小区（`AT+GTCELLLOCK`，OpenWrt）

| 事实 | 出处 |
| :--- | :--- |
| 语法 `AT+GTCELLLOCK=<mode>[,<rat>,<type>,<earfcn>[,<PCI>][,<scs>][,<nrband>]]`；按 PCI 锁 5G 小区是 `1,1,0,<NR-ARFCN>,<PCI>,<SCS>,<NRBAND>`；SCS 写代码：`0` 15 kHz、`1` 30 kHz；NR 频段写手册的编码：小于 10 加 500、10–99 加 5000、100 以上加 50000 | [11Lying/fm170-webui](https://github.com/11Lying/fm170-webui) `fm170_control.cgi` 第 227–279 行（注明依据「Fibocom FM160/FG160 AT 手册 V1.3 §5.16」，没有许可证文件） |
| 同一语法，样例 `AT+GTCELLLOCK=1,1,0,649920,312,1,5078`（SCS `1`、n78 写 `5078`） | [nokia-steward/moler](https://github.com/nokia-steward/moler)（BSD-3-Clause）`moler/cmd/at/gt_cell_lock.py` 第 3、22 行 |
| 写入带 SCS 与频段，频段写成「50」加频段号（`fibocom_normalize_nr_band`），SCS 默认 `1` | [FUjr/QModem](https://github.com/FUjr/QModem)（`d28f330`，MPL-2.0）`application/qmodem/files/usr/share/qmodem/vendor/fibocom.sh` 第 63–79、1363–1367 行 |
| NRadio 出厂固件自己的脚本：FM6 系列模组（型号描述含 `FM6`）发 `GTCELLLOCK=1,1,0,<频点>,<PCI>`，不带 SCS 与频段；其他模组带上，SCS 按频段取 `0`（FDD）或 `1`（n38 / n40 / n41 / n48 / n77 / n78 / n79） | C2000MAX 固件 2.1.7.n0.c1 解包的 `/etc/cpetools/fibocom.sh` 第 633–664、718–727 行（收在 [561410590/ssh-nradio-plugin-installer](https://github.com/561410590/ssh-nradio-plugin-installer)，MIT） |

资料 B 的样例 `AT+GTCELLLOCK=1,1,0,633984,412,30` 把 SCS 写成千赫数、不带频段，与上面四个出处都不一致；烽燧原来照它发，在 FM6 以外的模组上 SCS 是错的。现在：FM6 系列（FM650）只发频点与 PCI；其他模组带 SCS 代码与频段编码；15、30 kHz 以外的间隔（毫米波）没有代码的记录，在发送之前拒绝。4G 的写法 `1,0,0,<EARFCN>,<PCI>` 各出处一致，不变。

### 25.2 TP-Link 已连接设备：Wi-Fi 关联表（C-17）

| 事实 | 出处 |
| :--- | :--- |
| MR 系列读完主机表 `LAN_HOST_ENTRY` 之后，再读 Wi-Fi 关联表：`gs`（子列表）`LAN_WLAN_ASSOC_DEV`，字段 `associatedDeviceMACAddress`、`X_TP_TotalPacketsSent`、`X_TP_TotalPacketsReceived`；主机表里没有的站点补成 Wi-Fi 设备（地址未知） | [AlexandrErohin/TP-Link-Archer-C6U](https://github.com/AlexandrErohin/TP-Link-Archer-C6U)（`b261b59`，GPL-3.0，只取事实）`tplinkrouterc6u/client/mr.py` 第 173–177、227–236 行 |
| 路由器自己的「无线站点状态」页按每个无线接口读同一个对象与字段：`$.act(ACT_GS, LAN_WLAN_ASSOC_DEV, null, wlanObj.__stack, ["AssociatedDeviceMACAddress","X_TP_TotalPacketsSent","X_TP_TotalPacketsReceived","X_TP_HostName"])`，之前先发一个刷新关联表的操作 `ACT_OP_WLAN_UPDATE_ASSOC` | TP-Link Archer C20 固件解包的 `web/main/wlStats.htm` 第 102、107 行（收在 [Insight8991/FirmVulnFlow](https://github.com/Insight8991/FirmVulnFlow)） |
| EX / NX 那套：有的 EasyMesh 主控固件主机表 `DEV2_HOST_ENTRY` 为空，或直接回错误 71011，客户端只在关联表里：`gl DEV2_WIFI_APDEV_ASSOCDEV`（Wi-Fi：`MACAddress`、`X_TP_IPAddress`、`X_TP_HostName`、`active`；实例编号第 2 个数是射频 1 / 2 / 3，第 3 个数为 1 是主网络）与 `gl DEV2_WIFI_APDEV_ETHASSOCDEV`（有线：`MACAddress`、`IPAddress`、`X_TP_HostName`、`active`）；只在主机表没有设备时读 | tplinkrouterc6u `client/ex.py` 第 55–60、214–252、419–424 行与 `test/test_client_ex.py` 第 225–234 行；[fgabriel78/DigiRouterApp](https://github.com/fgabriel78/DigiRouterApp)（MIT）`protocol/src/main/kotlin/es/routerapp/protocol/pages/ConnectedDevices.kt` 第 93–96、138–139、234–268 行 |

烽燧照此实现：MR 系列每次在主机表之后读关联表，补上主机表里没有的 Wi-Fi 站点（频段不知道就记作 Wi-Fi），固件没有这张表就只列主机表；不发刷新操作（它是一个「操作」，读取不发会改动路由器的请求，tplinkrouterc6u 也不发）。EX / NX 只在主机表没有设备或被拒绝时读两张 EasyMesh 表；两张都读不到时，主机表是空的就是空，被拒绝的照旧报告被拒绝。

### 25.3 通则康威按编号列出的命令（C-26）

[mralinp/zlt-x28-openwrt](https://github.com/mralinp/zlt-x28-openwrt)（`5ce5d6b`，GPL-3.0，只取事实）里，作者为 ZLT X28 真机写的 LuCI 页面把请求原样交给厂商自己的后端（`router/usr/lib/lua/luci/controller/vendor.lua` 第 19–27 行：只去掉 `token` 与 `sessionId`）：

| 命令 | 写法 | 出处 |
| :--- | :--- | :--- |
| 删除短信 `14` | `{cmd:14, method:'POST', index:String(i), subcmd:0}`，一条一条删收件箱；`12` 列表的 `subcmd` 同样是 0 收件箱 | `router/usr/lib/lua/luci/view/vendor/sms.htm` 第 17、31 行 |
| USSD `350` | 发送 `{cmd:350, method:'POST', subcmd:'0', ussd_code}`、回复 `subcmd:'2'`、结束 `subcmd:'1'`，`message` 为 `'0'` 是收下；之后 `{cmd:350, method:'GET'}` 每秒问一次：`message` 为 `'506'` 还在等、`'507'` 超时，其他是 UCS-2 十六进制的应答（去掉 `0000` 与 `0009`），`need_reply` 为 `'1'` 是运营商在等回复 | `router/usr/lib/lua/luci/view/vendor/ussd.htm` 第 14–30 行 |
| `340` `UNLOCK_SIM` | 不是 PIN：发的是 `unlock_nck_code`（网络解锁码），GET 回 `remainCount` | `docs/research/operator-lock.md` 第 12 行 |
| `219` `LOCK_PLMN` | 不是手动选网：`lockPlmn` 为 1 / 0 加最多 64 个运营商的 `lockPlmnList`（运营商白名单） | `docs/research/operator-lock.md` 第 13 行 |

烽燧照此实现删除收到的短信与 USSD；写入照这个品牌其他写入的做法带 `cmd 233` 发的写令牌，删除后读收件箱核对。发件箱也用 `14` 删除（`docs/vendor-command-map.md` 第 183 行），但参数没有记录，删除发出的短信在发送之前拒绝。`340` 是解运营商锁，按 `AGENTS.md` 第 4 节第 7 条不做；`219` 与烽燧的「手动选网」不是一回事，不套用。漫游 `220`、飞行模式 `226`、移动数据 `227`、SIM 状态 `134` 仍然只有命令名，没有参数与应答，不做。

### 25.4 中兴 `cmd=loginfo`：查过，不采用

问的是：登录之前问一次 `loginfo`，能不能看出别人（浏览器）正在登录着。

| 事实 | 出处 |
| :--- | :--- |
| 中兴自己的网页问 `loginfo` 时一律带 `multi_data=1`；`ok` 当作这个浏览器已经登录，其他值都当作没登录 | 固件网页 `service.js`（[zhovner/mf823-pro](https://github.com/zhovner/mf823-pro) `138_/web/js/service.js` 第 2203–2208 行）；MU5001 的网页脚本（gist `DarkNikGr/3c4ac5ad9cab5b639b608eeccc97e201`，`mifi-mu5001-api.js` 里问 `loginfo` 的那个函数，没有许可证） |
| 没登录时答 `no`（有的固件答空） | MF90 的接口文档（[wijayamin/zte-modem-api-docs](https://wijayamin.github.io/zte-modem-api-docs/) 开头的样例：登录之前的请求，应答 `"loginfo":"no"`）；空值见 18.4 |
| `/reqproc/` 写法（ZXIC 固件）的会话按发请求的地址绑定，不用 Cookie；登录失败不会结束这个地址已有的会话 | M30S Pro 的接口笔记（gist `frectonz/f04de3f15f1e608857563b6cd887c875`，没有许可证） |
| 固件判断「已登录」读的是一个 `loggedin_flag`；它按会话、按地址还是全机记，报告里没有写 | Cisco Talos TALOS-2021-1317（MF971R 的网页服务器反编译） |
| 只有一处说不带 `multi_data=1` 时，别的浏览器里有会话也「可能」答 `ok` | ZTE-Web-Script 的注释（22.3） |

两个子代理（`agy`）各查了中兴的网页文件与第三方工具、论坛（共 352 次检索），没有找到任何报告见过 `loginfo` 在发请求的一方没登录时答 `ok`，也没有工具用它判断别人在不在线；每个用到它的工具问的都是自己的会话。其他免登录字段：`psw_fail_num_str`、`login_lock_time` 是剩余次数与锁定（烽燧登录前已经在读），`user_ip_addr`、`login_status` 没有出处说明免登录能读、读出来是什么。

结论：按记录，`loginfo` 答的是发请求的这一方有没有登录，烽燧登录之前问它总是「没有」，看不出别人在不在线；相反的说法只有一句不肯定的注释。读错的后果是烽燧一直让位、读不到路由器，所以不用它，中兴 goform 的登录前检查不变。等真机报告。

## 26. 中兴 G5 系列的 zWRT 写法（issue #45，2026-11-30）

issue #45 的设备报告（G5 Pro MC8512）里有几项对不上。回头重读参考过的项目，zte-cpe-rs 的 `data/gt5s/` 是 **G5 TS（MC8520）** 网页的接口表，当初（第 2 步）只拿它查了短信，其余没有读；open-u60-pro 的 `ubus_probe_report.json` 是 U60 Pro 的完整方法清单，只用到一部分。U60 Pro 的写法在 G5 系列上不全对。

| 项目 | 烽燧的做法 | 出处 |
| :--- | :--- | :--- |
| 联网状态 | `get_wwandst` 没有 `ppp_status` 时，用 `get_wwaniface` 的 `connect_status` | zte-cpe-rs `data.rs`（`ipv4_ipv6_connected` 等取值）；第 2 步已记下 `get_wwaniface`，当时只用了漫游开关 |
| 开机时间 | ubus `system.info` 的 `uptime`，网页账号不许调用时不读 | OpenWrt procd；U60 Pro 的方法清单里有 `system.info` |
| 载波列表 | `lteca` / `nrca` 每行 `pci,band,序号,频点,带宽`；原来只按「频点在第 3 列」读，读出来的频段和频点对不上，整行丢掉 | zte-cpe-rs `network.rs` 的样例、open-u60-pro `SignalModels.swift`（两处一致） |
| 搜网结果 | `m_netselect_contents` 也可能是一个字符串，`状态,"名字",代码,制式` 用 `;` 隔开，和 goform 一样；原来只认数组 | zte-cpe-rs `network.rs`、G5 TS 网页 |
| 5G 锁频段 | MC8512、MC8520 用 `nwinfo_set_sa_bandlock {nr5g_sa_band_lock}`；其他型号仍是 `nwinfo_set_nrbandlock {nr5g_band, nr5g_type: "0"}` | zte-cpe-rs `commands/network.rs`（网页只发 SA 或 NSA 一种）。MC8520 是资料里的；**MC8512 是推断**：它的网页也把 SA、NSA 分成两组（#45），没有真机验证 |
| 解锁核对 | 解锁后路由器列出它支持的全部频段，也是没锁。判断方法：解锁后比之前多、原来的都在，就算解锁成功；一样多说明不了什么（记 `unknown`）；少了就是没解锁 | zte-cpe-rs 的样例 `lte_band_lock` 是整张掩码、`lte_band` 是整张列表；#45 的解锁现象 |
| 已连接设备 | 有线 `router_lan_access_list`，Wi-Fi `router_wireless_access_list {start_id, end_id}` 每页 64 台，数量看 `router_get_user_list_num` 的 `access_total_num`；`interface_type` 是 `Ethernet`、`5G`、`2.4G` 之类 | zte-cpe-rs `lan.rs` 的样例、G5 TS 网页；空列表可能是 `""` |
| 自动 APN | `getAutoApnList` 里 `isEnable` 的那一项；手动列表有的固件叫 `getManuApnList`（没有下划线），先试老名字 | zte-cpe-rs `apn.rs`、G5 TS 网页 |

**1.11.0 时查到的线索**（后续进展见下节）：

- **写 APN 的驼峰命名**（`addManuApn`、`modifyManuApn`）：只有 G5 TS 一处记录，先不换写法，读取能用就够了。
- **附近的小区**：`nwinfo_scan_nbr`、`nwinfo_get_lte_nbr_contents`、`nwinfo_get_nr5g_nbr_contents`（U60 Pro 清单）和 `lte_neighbor_cell`（`pci,频点`）、`nr_neighbor_cell`。前三个只有方法名，没有应答格式；后一个只有 LTE 的格式，#45 那台是纯 5G SA。等格式或真机数据。
- **锁 5G 频段的 NSA 一组**：`nr5g_band` 加 `nr5g_type: "1"`。烽燧的 5G 频段锁是一组，没有 SA / NSA 之分。
- `nwinfo_scan_nbr`、`nwinfo_set_sa_celllock` 等方法只在 U60 Pro 的方法清单里，没有参数。

许可：zte-cpe-rs 为 GPL-3.0，open-u60-pro 为 MIT。只取接口事实，没有复制代码和测试数据。


### MC8512 二次核对（#45，2026-12-07）

1.9.6 的报告在 B04 登记了四项。两个读取不可用、锁频回读不符按原始失败保留；空搜网、人工看到重拨 / 重启，以及写入前被拒的锁小区没有提升验证状态。B07 来自表单。以下兼容改动用模拟路由器回归，等待报告人按实际固件复测。

| 资料 | 查到的接口事实 |
| --- | --- |
| [zte-advanced-router-panel-ng](https://github.com/papatsonis/zte-advanced-router-panel-ng/blob/a4b80258cb134fd4822fa13c1e6b79e52367051b/zte-advanced-panel-ng.user.js)，AGPL-3.0 | LTE 的完整 `lte_band` 可含 B71，短掩码只到 B64。原厂的三组默认频段在 `uci.get(zwrt_zte_nwinfo, default_band_lock)`。分别核对 LTE、SA 和设备报出的 NSA。有默认列表时，单独还原 SA 可写整张 SA 列表。附近小区读上一次的 `nwinfo_get_lte_nbr_contents` 和 `nwinfo_get_nr5g_nbr_contents`，记录可能是对象或逗号分列的行。普通读取不发起主动无线扫描。另有独立的 CPU 温度读数：同一会话读取 <code>zwrt_bsp.thermal.get_cpu_temp</code> 的 <code>cpuss_temp</code>（摄氏度），无电池也能读。 |
| [zte-cpe-rs](https://github.com/1zun4/zte-cpe-rs/tree/120336c80efbb8f4a2e352cc7a76d9319a1dba24/src/g5ts)，GPL-3.0 | G5 TS 的 `lte_neighbor_cell` 提供 PCI 与 EARFCN。`nr5g_bandwidth` 以 MHz 表示；`get_wwaniface` 提供 WAN 地址和数据漫游开关。`getManuApnList`、`addManuApn`、`modifyManuApn` 使用同一套表单，口令字段用会话密钥作 AES-GCM 加密。 |
| [open-u60-pro](https://github.com/jesther-ai/open-u60-pro/tree/5596b8dfe6dd91144666986ce1b6143118a176b7)，MIT | U60 系列的 `simcard_roam` 和漫游开关是不同的值；另有下划线命名的 APN 表单。已有分支保留。 |

两个参考实现对 NSA 写操作给出不同的方法名。MC8512 的 B04/B07 还需要原厂 SA、NSA 各自的一次动作和回读。当日流量的接口见后续二次核对；运营商编号仍需要对照真机字段。没有复制参考项目的实现或数据。

### 华为 H165-383 真机报告（#71）

[设备报告 #71](https://github.com/cky008/cpe-dash/issues/71) 使用烽燧 1.9.6 和固件 `4.4.0.1(H1600SP1C983)`。已验证项按报告的 `checks` 登记。以下修复用模拟应答验证，等下个版本的真机报告。

- `monitoring/status` 的 `RoamingStatus`（0 本地、1 漫游）和 `SimStatus`（1 卡可用、255 没有卡）独立于电池。H165-383 的同一轮读取还使用报告确认存在的 `GET /api/pin/status`。`SimState` 的 255、256、257、260、261 分别表示无卡、错误、可用、需要 PIN、需要 PUK。`PinOptState` 的 258/259 表示 PIN 检查关/开。`SimPinTimes` 和 `SimPukTimes` 是剩余次数。依据为[管理页的常量和状态处理](https://github.com/adron-s/e3372h_my_webroot/blob/6b2c49854fc57b81bd0b60a0efa68cf1e466889f/WebApp/common/js/main.js)及[同一版本的 SIM 管理页](https://github.com/adron-s/e3372h_my_webroot/blob/6b2c49854fc57b81bd0b60a0efa68cf1e466889f/WebApp/common/js/pincodemanagement.js)（仓库未声明许可证，只取字段与取值）。读取不开放 PIN/PUK 写入，不向 H168-383 添加请求。
- LTE 主载波的下行频点被重复填进 `nrearfcn` 时，使用载波表和辅小区表中唯一明确的 NR 频点。没有独立证据或读到多个不同的 NR 频点时留空。写操作被路由器以 `-1` 拒绝时，把原始错误码保留在写入历史和 API 错误计数中。
- 报告中的重拨与网络制式写入均收到 `-1`。原厂页面将首选制式与 5G 模式分开，开发者选项中有 4G/5G 锁定。`lock-freq` 的 GET 只确认读到两种制式的字段，仍缺该固件成功写入的请求与回读。手动暂停连接可避免浏览器会话被挤掉；在浏览器已登录和无人登录时，本固件的免登录状态都可能是 `-1`。


H165-383 的另一台真机使用同系列固件 `4.4.0.1(H1600SP2…)`。根据[同型号实测记录](https://github.com/PlayFaster/ha-huawei-router-5g-monitor/blob/797e6946b8accf79e474f18baf1b05dda5b725c3/docs/huawei_how_to_access.md)（PlayFaster/ha-huawei-router-5g-monitor，提交 `797e694`，Apache-2.0），重拨直接向 `dialup/dial` 依次提交 `Action=0`、`Action=1`，联网时长重新计数。首选制式取自 `net-mode-list` 的 `AccessList`，只取实际列出的 00（自动）、03（仅 4G）、08（仅 5G）。保存首选制式的页面携带当前的两个频段掩码及独立的 `networkOption`（0 NSA、1 SA、2 SA+NSA，选仅 5G 时固定为 1）。该机曾经在自动模式已生效时仍对写入答 `-1`。烽燧只发一次写入，遇到这个答复等 15 秒再在同会话核对制式、两个掩码和 5G 偏好。原有的断网回退同时恢复之前读到的 5G 偏好。该资料没有验证 #71 的固件，报告中的三个失败记录仍保留。

基础 SIM 状态的取值也见 [AndreasAmMueller/Huawei-HiLink](https://github.com/AndreasAmMueller/Huawei-HiLink/tree/660a400317d5ea68414f958646d0c9e329733877)（MIT），漫游与 SIM 状态还可对照 [pawelpbm/huawei-e586](https://github.com/pawelpbm/huawei-e586/tree/c5b744dd001fa1d1ffa40e0d1d5a215cb5f1665f)（未声明许可证）。只取字段和含义。

#### #71 发版前交叉核对

- [huawei-lte-api 的短信实现](https://github.com/Salamek/huawei-lte-api/blob/b9c26426a14f31270cba9e31967e4801762a945b/huawei_lte_api/api/Sms.py)、同版本的 `enums/sms.py`、`api/DialUp.py`、`api/Net.py`（LGPL-3.0），以及 [kenshaw/hilink](https://github.com/kenshaw/hilink/blob/ccc8a1ffb07ae4ac3368650d840249c2f85238b3/client.go)（MIT），独立给出了普通 HiLink 短信提交字段的顺序、以 POST 提交且以 GET 读发送状态。前者的 `Reserved` 区分 GSM 7-bit（1）与 UCS-2（0）。通用库的网络制式常量不能代替 H165 自己列出的选项。重拨的动作顺序与 5G 制式的写法仍以本节前述同型号的 SP2 资料为依据。
- [原厂旧款 HiLink 短信页面](https://github.com/adron-s/e3372h_my_webroot/blob/6b2c49854fc57b81bd0b60a0efa68cf1e466889f/WebApp/common/js/sms.js)（未声明许可证）将正在发送的 `Phone` 和已成功、失败的 `SucPhone`、`FailPhone` 分开，后两项是收件人列表。在通用写入路径，只用本次收件人的记录核对本次发送。空列表、同样数量的其他号码和只确认了一部分都不足以认定全部成功。明确列为失败时，即使没有错误码也保留失败。测试覆盖这些情况，不向真实号码发短信。
- [Huawei-HiLink 的 PIN 读取](https://github.com/AndreasAmMueller/Huawei-HiLink/blob/660a400317d5ea68414f958646d0c9e329733877/hilink.class.php)（MIT）分别从 `GET /api/pin/status` 取 `SimPinTimes` 和 `SimPukTimes`。家中 H168-383 的只读核对看到了有效计数；#71 的 H165 SP1 报告保留了字段结构，新版在 SP1 的显示仍需报告人确认。

- [if0xx/Huawei-Hilink-API 的发送结果读取](https://github.com/if0xx/Huawei-Hilink-API/blob/5e77a07bd479029fb4ce7d87e3c2c4a0d9e0c49a/src/if0xx/HuaweiHilinkApi/Router.php)（MIT）也核对失败列表是否含实际收件人。[cpemanager 的接口清单](https://github.com/yuan-666/cpemanager/blob/09f3c5c00d951639b640eec8310e6f0f52738e77/docs/API_REFERENCE.md)（未声明许可证）列出华为 `net/lock-freq` 的读写路径，但未对应 #71 的 SP1 固件或给出它的写后回读和恢复记录，因此保留请报告人提供已有原厂抓包的步骤。以上只对照接口事实。

### #45 / #71 再核对：单个 LTE 数字、无电池状态和短信回执

- 中兴 zWRT 的两个字段用途不同：`lte_band` 是完整频段列表，单个 `5` 是 B5；`lte_band_lock` 在使用十进制掩码的固件上，同样的 `5` 表示 B1 和 B3。读取优先用完整列表。参见 [MC7500 的接口文档](https://github.com/OurKode/ZTE-MC7500/blob/5f71ad347051fc6ad4d464c25f66510c6354fbc0/docs/API.md)（MIT，十进制写格式，同时独立确认 `cpuss_temp` 为摄氏度）以及[带 MC8512 记录的面板](https://github.com/papatsonis/zte-advanced-router-panel-ng/blob/a4b80258cb134fd4822fa13c1e6b79e52367051b/zte-advanced-panel-ng.user.js)（AGPL-3.0，十进制和带前缀的十六进制读取）。不从短掩码推定固件不支持 B71。
- 华为 [HiLink 管理页的电池与 SIM 常量](https://github.com/adron-s/e3372h_my_webroot/blob/6b2c49854fc57b81bd0b60a0efa68cf1e466889f/WebApp/common/js/main.js)（未声明许可证）中 `BatteryStatus=2` 明确表示无电池。即使同时收到旧电量，也不应生成电池读数；同一应答中的 SIM 和漫游数据照常解析。复核了 [H165 参考机的 SIM 状态处理](https://github.com/PlayFaster/ha-huawei-router-5g-monitor/blob/797e6946b8accf79e474f18baf1b05dda5b725c3/custom_components/huawei_router_5g/binary_sensor.py) 和 [HiLink 短信收件人回执](https://github.com/cyyself/HUAWEI-Mobile-WiFi-SMS-API-VB.NET/blob/876071049b1d2cb1b4710ad120f3a016ac85c07b/sms.vb)（后者未声明许可证），与 v1.11.1 按收件人分别核对成功和失败的处理一致。型号与固件的验证仍以设备报告为准。

- #45 的当日流量在旧报告中为空。MC7500 的接口文档记录了实机上的 `get_wwandst`：`day_rx_bytes` 与 `day_tx_bytes` 合成当日总量，`total_` 是累计，`month_` 是月度；某方向缺失时不把它当零。仍需 B04/B07 复测。
- #71 报告仅确认 `monitoring/status` 有 `flymode`。[另一款 HiLink 的状态记录](https://github.com/vzakharchenko/huawei-hilink/blob/4387a99639298d2f429b696e49e9df62ed56bff1/README.md)（Apache-2.0）显示已联网时值为 0，未给出 H165 固件开关前后的一对回读。暂不据此增加飞行模式写入或实测登记。[华为关于部分旧型号 5G 下短信的说明](https://consumer.huawei.com/cn/support/content/zh-cn15798975/)给出 LTE 对照的思路，适用清单未含 H165；不能据此认定 #71 的原因是 SA。用同一 SIM、同一接收端，在原厂页和烽燧分别核对收发、必要时比较 LTE。MC8532B 与 MC8512 即使同叫 G5 Pro，固件实现也不能互相当真机证据。

### #45 / #71 复核（2026-12-12）

- [CPEPanel 的邻区显示](https://github.com/academic-cat95/CPEPanel/blob/e5014a9bfd1af13ee41184dae69305a5fe87f7a0/app/src/main/java/com/cpepanel/ui/SignalTab.kt#L124-L143)（MIT，`e5014a9`）补全了第 26 节缺的格式。`nwinfo_get_netinfo` 的 `nr_neighbor_cell` 按分号分行，前两列是 PCI 和 NR-ARFCN，后面的列含义不明。每种网络优先取已有邻区列表，缺失或为空时共用一次网络信息读取，不启动扫描。
- [zte-cpe-rs 的 G5 TS 字段](https://github.com/1zun4/zte-cpe-rs/blob/120336c80efbb8f4a2e352cc7a76d9319a1dba24/src/g5ts/api/network.rs#L71-L75)（GPL-3.0，`120336c`）将 `rmcc` 和 `rmnc` 读为整数。[中兴面板的运营商显示](https://github.com/papatsonis/zte-advanced-router-panel-ng/blob/a4b80258cb134fd4822fa13c1e6b79e52367051b/zte-advanced-panel-ng.user.js#L4910-L4912)（AGPL-3.0，`a4b8025`）另有 `mcc` 和 `mnc`。烽燧只取完整的一对，单个数字的 MNC 按两位显示，明确给出的三位原样保留。这个读数不用于手动选网。
- [H165-383 的切换实测](https://github.com/PlayFaster/ha-huawei-router-5g-monitor/blob/797e6946b8accf79e474f18baf1b05dda5b725c3/docs/huawei_how_to_access.md#L471-L514)（Apache-2.0，`797e694`）记录了重新注册期间的延迟。烽燧对首选制式、两个频段掩码和 5G 偏好一起核对。首次读到的值缺失或不一致时沿用同一会话中的 15 秒等待，再读一次。只写一次。部分字段比制式晚更新的情形由模拟测试覆盖，不能据此认定 SP1 固件已经通过复测。

- [中兴面板的 5G 副载波列表](https://github.com/papatsonis/zte-advanced-router-panel-ng/blob/a4b80258cb134fd4822fa13c1e6b79e52367051b/zte-advanced-panel-ng.user.js#L954-L986)（AGPL-3.0，`a4b8025`）还记录了另一种 `nrca` 写法。每行至少 11 列，第 2、4、5、6 列依次是 PCI、频段、频点和带宽。第 8 至 11 列是 RSRP、RSRQ、SINR 和 RSSI。仅在这种格式下，RSRP 不高于 −140 dBm 时四个读数都留空。烽燧先按原有两种格式读，读不到载波再试这种写法。
- [另一台 H165-383 的短信记录](https://github.com/PlayFaster/ha-huawei-router-5g-monitor/blob/797e6946b8accf79e474f18baf1b05dda5b725c3/docs/huawei_how_to_access.md#L564-L576)（Apache-2.0，`797e694`）分别记录路由器接受请求和手机收到短信。复测工具只在本次发送有执行记录且路由器确认时报告发送成功，手机是否收到由机主另记。这份记录不能解释 #71 中原厂页面也发送失败的原因。

以上只取接口事实。两份报告的实测登记和失败记录都保留。

### #45 / #71 第三轮核对（2026-12-12）

- [Kajkac/ZTE-MC-Home-assistant-repo](https://github.com/Kajkac/ZTE-MC-Home-assistant-repo/blob/d9a8a8a00b5713b266a8c05989b4977e3b8d7e24/custom_components/zte_router/g5_ultra_client.py#L464-L505)（GPL-3.0，`d9a8a8a`）的 [G5 系列说明](https://github.com/Kajkac/ZTE-MC-Home-assistant-repo/blob/d9a8a8a00b5713b266a8c05989b4977e3b8d7e24/README.md#L42)列出 MC8512。无线设备总数可单列为 `wireless_num`，一页至多 64 台，最后一页到实际台数。数量为 0 仍可能有设备。烽燧保留原来按 `access_total_num` 读取的办法作为后备，最多读 8 页。没有找到报告所用固件的分页实测。
- [中兴面板维护者的邻区测试](https://github.com/papatsonis/zte-advanced-router-panel-ng/issues/5#issuecomment-6919574526)（AGPL-3.0，2026-12-12 查阅）提到 MC8512 支持邻区接口，部分固件会拒绝读取。未给出 #45 的 B04 或 B07 固件结果。烽燧只读已有列表，不自动启动射频扫描。
- [PlayFaster 的 H165-383 月流量实测](https://github.com/PlayFaster/ha-huawei-router-5g-monitor/blob/797e6946b8accf79e474f18baf1b05dda5b725c3/docs/huawei_how_to_access.md#L317)（Apache-2.0，`797e694`）在同型号的另一固件上两次调整月流量上限，`trafficmaxlimit` 都随之变化。[字段说明](https://github.com/PlayFaster/ha-huawei-router-5g-monitor/blob/797e6946b8accf79e474f18baf1b05dda5b725c3/docs/huawei_how_to_access.md#L586)确认单位为字节。[开关](https://github.com/PlayFaster/ha-huawei-router-5g-monitor/blob/797e6946b8accf79e474f18baf1b05dda5b725c3/custom_components/huawei_router_5g/sensor.py#L285-L290)取 `SetMonthData`，提醒比例取 `MonthThreshold`。只在已认出 H165-383 后读取蜂窝设置时加一次 `GET /api/monitoring/start_date`。读到上限并不能说明超额会断网，写入仍不提供。
- [同一台 H165-383 的会话测试](https://github.com/PlayFaster/ha-huawei-router-5g-monitor/blob/797e6946b8accf79e474f18baf1b05dda5b725c3/docs/huawei_how_to_access.md#L43-L53)和 #71 对第二次登录的影响记录不同。未登录时都可能看到 `State=-1`，无法据此知道浏览器里有没有人在操作。[huawei-lte-api 的型号反馈](https://github.com/Salamek/huawei-lte-api/issues/264)（LGPL-3.0，2026-12-12 查阅）也没有分项结果。保留手动暂停的提示。没有一份记录能代替 SP1 的短信发送、重拨或制式切换复测。

### #45 / #71 第四、五轮核对（2026-12-12）

- [中兴面板的 NR 锁定核对](https://github.com/papatsonis/zte-advanced-router-panel-ng/blob/a4b80258cb134fd4822fa13c1e6b79e52367051b/zte-advanced-panel-ng.user.js#L896-L905)（AGPL-3.0，`a4b8025`）将空值和全零视作未锁定，核对 PCI、频点和频段。烽燧按字段位置分别核对，覆盖频点相同的 n77 和 n78。复测时如果解锁后字段消失或内容残缺，不能凭其余频段恢复默认就认定已解锁。
- [旧款 HiLink 的发送状态处理](https://github.com/adron-s/e3372h_my_webroot/blob/6b2c49854fc57b81bd0b60a0efa68cf1e466889f/WebApp/common/js/sms.js#L2265-L2278)（未声明许可证，`6b2c498`）区分等待发送的号码和成功、失败名单。通用路径轮询到期仍在发送时不采信名单，同一收件人出现在两份名单时也不下结论。只模拟回执，无法据此判定 #71 的原厂短信故障原因。

这两轮只核对接口事实，用模拟应答检验异常分支。没有在 MC8512 或 H165-383 上执行写入。

### 华为 H165-383 复测（#71，烽燧 1.11.5）

报告人 2026-12-17 在 `4.4.0.1(H1600SP1C983)` 上用烽燧 1.11.5 复测，附上了新的设备报告。

- **登记**：`checks` 里短信写入、重拨、移动数据、SIM 卡、网络制式和数据漫游都是 `works`，写入记录里最近一次都回读一致，按 `CONTRIBUTING.md` 登记进 `VERIFIED_FEATURES`。第一次报告留下的三项失败记录（短信写入、重拨、网络制式）撤下。`global/module-switch` 的 `ussd_enabled` 是 0，和 H168-383 一样记为路由器没有这项功能。这样烽燧当时在这个型号上做的每项功能都有了结论，按 `isReportVerifiedModel` 算验证过的型号；写入照旧按华为通用写入和 H165-383 自己的写法发送。之后烽燧给其他 HiLink 型号加了沿用 H168-383 请求的五项写入（见下一节），它们还没有报告，H165-383 又回到部分验证。
- **短信**：同一张 SIM 在手机上能收发。路由器原厂页在 5G NSA 和仅 4G 下都收发不了（关掉送达回执、导入 SIM、冷启动、换接入点都试过）。把原厂页的「5G 模式」改成 SA 后马上恢复，烽燧的发送、同步、标为已读和删除都回读一致。报告人推测原因是这台路由器没有 2G/3G 回落、`volte_enabled` 为 0，SA 下短信走 NAS。这只是报告人网络上的情况，烽燧没有据此改短信的写法，只在「支持的设备」里写明。
- **信号格数**：5G SA 下快照的 `device.signalIconBars` 是 0，NR 的 RSRP 正常。[huawei-lte-api 的 `Monitoring.status`](https://github.com/Salamek/huawei-lte-api/blob/b9c26426a14f31270cba9e31967e4801762a945b/huawei_lte_api/api/Monitoring.py)（LGPL-3.0，`b9c2642`）注明有的路由器把格数放在 `SignalIcon`，有的放在 `SignalIconNr`。烽燧先读 `SignalIcon`，它缺失或为 0 时改读 `SignalIconNr`，只收 0–5。只解析已经读到的应答，不多发请求，H168-383 的请求序列不变。控制台的信号格按 RSRP 自己算，不受影响；变的是 REST 和 MCP 里的这个读数。
- **TAC 核对**：5G SA 下 `rf.identityVerification.tacDecimalMatchesHex` 是 false，仅 4G 时是 true。这一项只比较 `device/signal` 的 `tac`（十进制）和 `net/cell-info` 的 `lac`（十六进制），供探针诊断用，别处不用。SA 下两个接口报的可能不是同一个区域码；报告里没有原始值（TAC 能定位基站，也不该公开），没有依据，不改。
- **其他**：`/api/device/ri` 在这台路由器上每轮都回 `100002`（报告的错误计数里 10 分钟 122 次）。它是遥测里的可缺项，回错误码不影响其他读数，这次没有改。原厂页的开发者选项里有 4G / 5G 的频段、频点和 PCI 锁定，报告没有附抓包，烽燧当时在这个型号上只做 LTE 锁频（后来的变化见下一节）。

### 华为：其他 HiLink 型号沿用 H168-383 的请求（#71）

#71 的报告人问 H165-383 为什么没有 5G 锁频、锁小区、路由器开关、天线和访问控制。这些写入以前只在 H168-383 上做，理由见协议附录 A.11 当时的「暂不支持」表。这次按 H165-383 的两份报告和下面的开源项目逐项核对，结论是同一代 HiLink 网页在这些接口上用 H168-383 的写法，于是沿用 H168-383 的请求（[`shared-writes.ts`](../../src/drivers/huawei/shared-writes.ts)），只在识别时接口有答复的型号上提供。没有在 H168-383 以外的真机上写过；H168-383 的请求不变。

- **H165-383 的报告（#71）**：`net/lock-freq` 的应答有 `lte_info` 和 `nr_info`（`lock_mode`、`freq_infos`、`all_bands`，未锁定时后两项为空）；`net/net-feature-switch` 的 `lock_freq_switch` 为 3、`antenna_select_switch` 为 0，和 H168-383 的设备报告完全相同；`global/module-switch` 的 `antenna_enabled`、`fw_macfilter_enabled`、`hostinfo_enable`、`timerule_enable`、`upnp_switch_without_hilink` 都是 1；`wlan/wifi-feature-switch` 的 `dbhoswitchshow` 为 1、`wifimaxmacfilternum` 为 64。复测报告里「设置」和「访问控制」两个读取分区都是 `available`，也就是 H168-383 读设置用的 9 个接口（含 `security/upnp`、`security/dmz`、`security/firewall-switch`、`wlan/wlandbho`、`device/antenna_set_type`）和访问控制的读取在这台路由器上都有应答。网页版本不同（H165-383 `W2SP2C7110`，H168-383 `W2SP24C03`）。
- **`net/lock-freq` 的写法**：[Esi-Abolfazl/cpe-band-scan 的协议说明](https://github.com/Esi-Abolfazl/cpe-band-scan/blob/dabd4fc4dd78e53108a6a52061d2a8482a2d78cc/skills/bandscan/reference.md)（未声明许可证，`dabd4fc`）读了 H155-381（4.0.0.5）自己网页的 `lockband.js`：`lock_mode` 0 不锁、3 锁频段、1 锁频点（`band` + `freq`）、2 锁小区（再加 `pci`）；仅 4G 时网页不发 `nr_info`，仅 5G SA 时不发 `lte_info`；`100006` 是频段组合被拒。[yuan-666/cpemanager](https://github.com/yuan-666/cpemanager/blob/09f3c5c00d951639b640eec8310e6f0f52738e77/src/cpemanager/client.py)（未声明许可证，`09f3c5c`）的请求结构相同。[ulas/h173dash](https://github.com/ulas/h173dash/blob/46f40994b7d9530f1934a079b19b15c915cbe761/files/usr/sbin/h173d)（MIT，`46f4099`）只读这个接口，字段相同。[lvcdy/huawei-cpe 的 H168-383 记录](https://github.com/lvcdy/huawei-cpe/blob/e690a2727b1650b9d9f97befce72e5f6262e5a88/docs/cpe-admin-panel-findings.md)（MIT，`e690a27`）只列出接口和缺 CSRF 令牌时的 `125002`。[ds1s1s1/Mawja](https://github.com/ds1s1s1/Mawja/blob/84c9cea41dec9887cc4e506fd1b4781ce7bc856b/ds1_router_lock/routers/huawei.py)（MIT，`84c9cea`）往同一路径发 `FreqLock` / `Earfcn` / `Pci`，和其他来源以及 H165-383 的应答结构都对不上，不采用。
- **`all_bands` 的编码：按型号分，各有出处。** H168-383 自己的网页写十六进制频段掩码（3.x 节，#3）；cpe-band-scan（H155-381，4.0.0.5）和 cpemanager 写十进制逗号列表（`3,7`）。H165-383 和 H168-383 是同一条 4.4.0.1 固件线，`net-feature-switch` 的取值也完全相同，所以烽燧在 H165-383 等型号上沿用 H168-383 的十六进制掩码；在 cpe-band-scan 记录的 H155、H153、H158 上改写十进制列表（`lteOnLockFreq`），和它们自己的网页一样。两种写法的 `lock_mode` 和 `freq_info` 频段相同；回读也核对 `all_bands`，两种写法表示的频段和写入的相同都算一致，留空不作判断，其他取值记为不一致。写入在 H165-383 等型号上发十六进制掩码，在 H155、H153、H158 上发十进制列表（下一条）。一个只有一位的取值（如 `4`）两种读法都通，这时由 `freq_info` 决定。路由器不认掩码时会回错误码，写入只发一次，不重试。#71 的两份报告里 `all_bands` 两边都为空（当时未锁定），定不了写法。只有 B1、B2 两种编码字面相同。需要 H165-383 原厂页面锁频时的请求抓包来定。
- **H155、H153、H158 的 4G 锁频走 `lock-freq`**：cpe-band-scan 的[协议说明第 16 行](https://github.com/Esi-Abolfazl/cpe-band-scan/blob/dabd4fc4dd78e53108a6a52061d2a8482a2d78cc/skills/bandscan/reference.md)（`dabd4fc`）记录，4.x 新网页的 H155-381、H155-181、H153、H158 上，`net/net-mode` 只接受制式字段，带 `LTEBand` 就在应用了制式部分之后答 `-1`；这些型号锁 4G 频段走 `lock-freq` 的 `lte_info`（`lock_mode` 3），一个请求带两边，仅 4G 时不带 `nr_info`、仅 5G SA 时不带 `lte_info`；`freq_info` 是可作主载波的频段，`all_bands` 是它们加上只作辅载波的频段（第 34–35 行，例子是 `freq_info` 7、`all_bands` `3,7`）。这些都出自它在一台 H155-381（4.0.0.5）上读到的网页，H153、H158、H155-181 只是列出，没有单独记录。它说的 10.x 也一样，与 [saadsalam85/huawei-n5368x-tool](https://github.com/saadsalam85/huawei-n5368x-tool/tree/a982966de5aab085efa65a04fe88b432dbd5d97e)（MIT，`a982966`）在 N5368X 10.0.5.2 上记录的 `lock-freq` 请求体（`Mode`、`Enable`、`Freq`、`Band`、`CellId`）对不上，所以烽燧只按 4.x 网页的写法做。`-1` 那条它归到 huawei-lte-api 的 `set_net_mode`，那个写法不带 `networkOption`；H168-383 上同样的三字段写法也答 `-1`（#3），带上 `networkOption` 就接受，所以「这些型号的 `net-mode` 不收频段」只有这一处观察，不能排除是缺字段所致。烽燧仍按这些型号自己网页的做法走 `lock-freq`：在型号名以 `H155-`、`H153-`、`H158-` 开头、并且识别时 `lock-freq` 读到了 4G 一边的路由器上（cpe-band-scan 自己也以「`lock-freq` 读得到」为准；3.x 固件读不到这个接口的照旧走 `net-mode`），锁 4G 频段、锁小区、解除和回退都只写 `lock-freq`，不再经 `net-mode`；锁频段时仅 4G 不带 `nr_info`、仅 5G 拒绝锁 4G 并不带 `lte_info`，制式在同一会话里读。解除和回退照 cpe-band-scan 和 cpemanager 的做法两边都写，免得制式改回来时还留着锁。锁 5G 小区时 4G 一边按读到的原样写回，4G 频段锁保留（H168-383 的锁小区请求会把它解掉）。锁之前的 4G 锁带只作辅载波的频段时，烽燧不保存要写回的设置（只写主载波频段会丢掉它们），断网回退改为解锁。H165-383、H168-383 两台都实测接受带 `LTEBand` 的 `net-mode`（#3、#71），照旧。只在模拟应答上验证。
- **H165-383 的 5G 模式**：PlayFaster 在另一台 H165-383 上记录（见上文「华为 H165-383 真机报告」；[第 503–512 行](https://github.com/PlayFaster/ha-huawei-router-5g-monitor/blob/797e6946b8accf79e474f18baf1b05dda5b725c3/docs/huawei_how_to_access.md#L503-L512)：仅 4G 时页面隐藏 5G 模式、`networkOption` 保留上次的值，仅 5G 时固定为 SA，自动 + SA 在没有 SA 覆盖时回落到 4G），首选网络页面保存时带独立的 `networkOption`（0 NSA、1 SA、2 SA + NSA，选仅 5G 时固定为 1）；#71 的报告人那里只有设为 SA 时短信能收发。烽燧据此让网络制式的写入可以一并改这一项（`fiveGMode`），只在 H165-383 上，切换 5G 模式本身没有真机记录。
- **安全开关整份写回**：[adron-s/e3372h_my_webroot 的 `firewallswitch.js`](https://github.com/adron-s/e3372h_my_webroot/blob/6b2c49854fc57b81bd0b60a0efa68cf1e466889f/WebApp/common/js/firewallswitch.js)（未声明许可证）是华为网页自己的写法：把读到的整份设置改掉一项再写回。[huawei-lte-api 的 `set_firewall_switch`](https://github.com/Salamek/huawei-lte-api/blob/72ac60914a397d65b4a3da20892c26be8734e9b5/huawei_lte_api/api/Security.py)（LGPL-3.0，`72ac609`）只写 5 个开关，而 [PlayFaster 在 H165-383 上](https://github.com/PlayFaster/ha-huawei-router-5g-monitor/blob/797e6946b8accf79e474f18baf1b05dda5b725c3/docs/huawei_how_to_access.md#L383)（Apache-2.0，`797e694`）读到 11 个，只写 5 个可能把另外 6 个清掉。烽燧按网页的做法写回读到的每一项。
- **Wi-Fi 7**：PlayFaster 在 H165-383 上记录 `wlan/wlandbho` 的 `DbhoEnable` 是网页的「5 GHz 优先」、`MloEnable` 是「Wi-Fi 频段聚合（MLO）」（[第 528–529 行](https://github.com/PlayFaster/ha-huawei-router-5g-monitor/blob/797e6946b8accf79e474f18baf1b05dda5b725c3/docs/huawei_how_to_access.md#L528-L529)），和 H168-383 的字段一致；它没有测写入。写入的写法出自机主 2026-12-24 在 H168-383 原厂管理页上抓到的请求：正文多一层 `data`、每次只带一项，请求头 `_ResponseFormat: JSON` 和 `Content-Type: application/json;charset=UTF-8`，应答 `errcode` 为 0，约 3–4 秒后页面读到新值（[协议 3.7 节](protocol.md)）。抓包里有密码和会话信息，不进仓库，这里只记结构。烽燧以前的写法没有 `data` 这一层，还把两项放在一起，H168-383 和 H165-383 都是收下但不生效。烽燧照原厂页面的写法发出的写入，2026-12-24 机主在 H168-383（固件 4.4.0.1(H1006SP19C00)）上用控制台试过：两项各关、开一次，四次都读回一致（[协议 3.7 节](protocol.md)）。H165-383 的原厂页面没有抓过包，两个型号的字段一样，先按同一种写法发，等 #71 复测。
- **天线**：huawei-lte-api 只读 `device/antenna_set_type`。[alrescha79-cmd/huawei-manager-mobile 的接口说明](https://github.com/alrescha79-cmd/huawei-manager-mobile/blob/b532b2097e95263bcd22eac3de41bd574c15cce2/docs/API_REFERENCE.md)（MIT，`b532b20`）写 `0` 自动、`1` 内置、`2` 外置，和 H168-383 相同；但同一提交的[代码](https://github.com/alrescha79-cmd/huawei-manager-mobile/blob/b532b2097e95263bcd22eac3de41bd574c15cce2/src/services/modem.service.ts#L498-L575)读写时把 `1` 当外置、`2` 当内置，[cpemanager 的命令行帮助](https://github.com/yuan-666/cpemanager/blob/09f3c5c00d951639b640eec8310e6f0f52738e77/src/cpemanager/cli.py#L84-L94)（未声明许可证，`09f3c5c`）也写「0=自动，1=外置，2=内置，3=混合」。这两处都没有真机记录，H168-383 的编号是唯一实测过的，但别的型号是不是同一套，没有记录能定（#71 的两份报告读得到 `antennasettype`，没有记下取值）。PlayFaster 在 H165-383 上做过对照：`antenna_type` 的 `antenna1type` / `antenna2type` 是正在用的天线，`0` 内置、`1` 外置，自动时都读 1，两者不同就是「混合」；`antenna1insertstatus` / `antenna2insertstatus` 在任何设置下都是 1，不说明有没有插外置天线（[第 600–602 行](https://github.com/PlayFaster/ha-huawei-router-5g-monitor/blob/797e6946b8accf79e474f18baf1b05dda5b725c3/docs/huawei_how_to_access.md#L600-L602)）。所以烽燧只在选内置或外置时核对这两项（路由器不报告这两项时，回读记为「未知」：单看设置分不出编号是哪一套），控制台在其他型号上不显示「是否插入」；「混合」没有记录的编号，不发，读到 0、1、2 以外的设置也不写。
- **访问控制**：H165-383 的 `system/HostInfo` 是 JSON 数组（PlayFaster [第 297 行](https://github.com/PlayFaster/ha-huawei-router-5g-monitor/blob/797e6946b8accf79e474f18baf1b05dda5b725c3/docs/huawei_how_to_access.md#L297)），和 H168-383 一样。烽燧照旧要求设备列表标出运行烽燧的机器和发出请求的设备，标不出时可能断开设备的改动不发。

**之后的变化**（2026-12-25，烽燧 1.13.0）：上面「`all_bands` 的编码」说要靠 H165-383 原厂页面的抓包来定，后来由回读定下来了：它要十进制列表，以 `-1` 拒绝十六进制掩码，烽燧现在对它只发列表。上面「Wi-Fi 7」等的复测也有了结果：两个开关都生效。见下文「华为 H165-383 复测（#71，烽燧 1.13.0）」。

### 华为 H165-383 复测（#71，烽燧 1.12.0）

报告人 2026-12-23 在 `4.4.0.1(H1600SP1C983)` 上用烽燧 1.12.0 复测，逐项写入、回读、改回原样。下面只记报告里写明的结果，通过的登记见 `VERIFIED_FEATURES`。依据是报告人用复测工具整理的逐项摘要。完整的 JSON 报告按我们的请求留在他本机，烽燧这边没有见到 `checks` 原文。

**通过，已登记：**

- **设备改名**（`lan/changedevicename`）：改名和还原各写一次，都回读一致。名称存在路由器里，不是烽燧自己的昵称。
- **断外网**（`security/mac-filter`）：拦截和放行都回读一致。备用手机关掉移动数据后，Wi-Fi 和局域网照常，新打开的网站加载不出来。
- **Wi-Fi 名单和上网时段**（`wlan/multi-macfilter-settings`、`timerule/timerule`）：加入黑名单后，备用手机约 10 秒内掉线，也连不回来；还原后重新连上。每周 15 分钟的时段规则新建一条、删除一条，都回读一致。时段到点有没有断网，报告没有写。
- **IP 过滤**（`security/lan-ip-filter`）：在原有的黑名单模式下加一条停用的规则再删掉，都回读一致。
- **端口转发**（`security/virtual-servers`）：加一条停用的规则再删掉，都回读一致，没有开放端口。
- **安全开关**：只切换了 UPnP（`security/upnp`，关 → 开 → 关），两次都回读一致。DMZ 和防火墙开关没有动，所以登记时写了 `switches: ["upnp"]`：只改 UPnP 算已验证，带上 DMZ 或防火墙的改动仍是实验性写入。
- **天线**（`device/antenna_set_type`）：没有接外置天线，自动 → 内置 → 自动。切到内置后立即回读记为不一致（`differs`，读到的值为空），13 秒后再读是内置（`rawCode` 为 1），信号和联网正常，说明这台路由器上编号 `1` 是内置。切回自动时立即回读一致。第一次不一致看起来是回读太早。外置没有试。
- **路由器日志**：按需读取有应答，正文已脱敏。

**没有成功，不登记，仍是实验性：**

这两项没有写进 `UNSUPPORTED_FEATURES`。那份清单记的是路由器做不到的功能，而这次只说明烽燧 1.12.0 发的请求没起作用。这台路由器自己的管理页有锁小区和 Wi-Fi 7 的两个开关，查到的线索是烽燧的写法和原厂页面不一样。所以表里仍标 `△`，写入默认开着、可以关闭，等复测再定。

- **锁小区**（`net/lock-freq`）：4G 和 5G 各锁一个正在用的小区，都被路由器以 `-1` 拒绝，锁定状态仍是未锁定，联网不受影响。锁现在按 `all_bands` 的两种写法依次发送、以回读为准，见第 37 节；这台路由器上哪一种生效要等复测。
- **Wi-Fi 7**（`wlan/wlandbho`）：多链路（MLO）和双频优选（DBHO）两项写入路由器都收下了，回读不一致，45 秒后再读仍是关。后来查到烽燧当时的请求和原厂页面不一样（没有 `data` 这一层，一次带了两个字段），已照原厂页面改正，见上面「Wi-Fi 7」那一条，等这台路由器复测。

**之后的变化**：锁小区、5G 锁频和 Wi-Fi 7 的两个开关在烽燧 1.13.0 上都生效了，已登记，见下面的「华为 H165-383 复测（#71，烽燧 1.13.0）」。

**没有单独登记：**

- **5G 锁频**（`net/lock-freq`）：同样以 `-1` 被拒，什么也没变。`bandLock` 按之前的 4G 实测保持登记。
- **5G 模式**：自动制式下从仅 NSA 切到 SA + NSA 再切回来，都回读一致。切换后连续两次读到 5G SA，超过 3 分钟，断网观察正常结束，没有触发回退。仅 SA 没有试。它属于已登记的 `networkMode`。
- **UPnP 端口映射**：读取有应答，`enabled` 跟着 UPnP 开关变，但读过之后 `access.reads.upnpMappings.state` 仍是 `unknown`，所以不登记。摘要没有写有没有映射条目。
- **固定 IP、域名过滤**：没有做。智能体的令牌拿到的 MAC 地址是遮住的，这两项（域名过滤按设备限定时）要完整的 MAC。
- **SIP ALG**：没有发出写入。上行只有 IPv6，烽燧在发送前以 `VALIDATION_ERROR` 拒绝。
- **原厂页面对照（HAR）**：没有做。

**其他记录：**

- 这次一共写了 24 次，写入记录只留 20 条，最早的 4 条（改名和断外网各两条）被挤掉，最后那份报告里这两项显示 `untested`。登记依据是报告人在过程中看到的结果：4 次都已写入、回读一致。
- 5G SA 下 `GET /api/device/ri` 答 `100002`（48 次）。它是遥测的可缺项。从 SA + NSA 切回仅 NSA 时，`net/ca-scell-info` 答过一次 `100003`。
- 5G SA 下信号格数现在是 5。1.11.5 上是 0，改读 `SignalIconNr` 的修复在真机上得到确认。

**还缺什么：** 烽燧在这台路由器的 `net/lock-freq` 上发的是 H168-383 的请求，三次都被拒，原因还不知道。未锁定时两边的 `all_bands` 都是空的，看不出它用哪种写法。要定下来，需要它自己的管理页锁一次 5G 频段或小区时发出的请求，只要结构（字段名、层次、取值的写法），不要真实的频点和 PCI。

**之后的变化**：不用抓包了。原因是 `all_bands` 的写法：这台路由器要十进制列表，见下一节。

### 华为 H165-383 复测（#71，烽燧 1.13.0）

报告人 2026-12-25 在 `4.4.0.1(H1600SP1C983)` 上用烽燧 1.13.0 复测，逐项写入、回读、改回原样。依据是报告人贴在 [#71](https://github.com/cky008/cpe-dash/issues/71) 的逐项摘要，不是完整的设备报告：完整的 JSON 报告照我们的请求留在报告人本机，烽燧这边没有见到 `checks` 原文。`CONTRIBUTING.md` 允许按这样的摘要登记。这一轮写了 19 次，锁定后只短暂重新接入，没有一直断网，所以断网后的自动改回仍没有真机结果。

**通过，已登记（功能数从 22 到 26）：**

- **三个锁**（`net/lock-freq`）：都由 `all_bands` 的十进制列表（`decimal`）生效，回读一致，再用解除锁定恢复成没有锁。锁上和解除后都能上网。
  - 5G 锁频：先发十六进制掩码（`mask`），被 `-1` 拒绝；接着发列表，生效。锁的是 N1、N2 以外的一个频段，所以两种写法不一样。它归在早已登记的 `bandLock` 下，不另加一条。
  - 5G 锁小区：这一次烽燧先发的就是列表（它会记下这台路由器上一次生效的写法），生效。
  - 4G 锁小区：也直接发列表。路由器答了 `-1`，锁却生效了，回读一致。所以 `lock-freq` 上的一个错误码不等于没锁上。
  - 两种锁小区合起来登记为 `cellLock`。掩码写法的锁小区在 1.12.0 上被 `-1` 拒绝过，这一轮没有再发。
- **Wi-Fi 7 的两个开关**（`wlan/wlandbho`，登记为 `wifi`）：双频优选（`DbhoEnable`）和多链路（`MloEnable`）各开、关一次，四次都回读一致，最后都是原来的关。照原厂页面改过的写法（协议 3.7 节）在这台上也生效。切换时移动网络没断，Wi-Fi 短暂重启，测试设备重新连上了。
- **固定 IP**（`dhcpReservation`）：给一台在线的备用设备加一条绑定，再删掉，都回读一致。另行读表，加的时候只多了这一条，删掉后和原来相同。
- **域名过滤**（`domainFilter`）：在原有的黑名单模式下加一条停用的规则，再删掉，都回读一致。规则是停用的，所以没有试过实际拦截。IP 过滤和端口转发上次也是这样登记的。
- **DMZ**（`security/dmz`）：关 → 开 → 关，两次都回读一致。`securitySwitches` 的 `switches` 因此从 `["upnp"]` 变成 `["upnp", "dmz"]`。

**没有登记：**

- **防火墙**（`security/firewall-switch`）：「WAN 口 Ping」关 → 开 → 关，两次都回读一致。关闭防火墙总开关被路由器以 `100002` 拒绝，另行读取仍是开。登记时防火墙是一个整体，总开关关不掉就不能算确认，所以改防火墙仍按实验性写入处理。
- **SIP ALG**：没有测。上行只有 IPv6，烽燧读设置时就报告了冲突（`conflict` 为 `ipMode`），报告人按提示跳过。
- **UPnP 端口映射**：读取有应答，但 UPnP 关着、表是空的，不算有数据，所以不登记。
- **外置天线**：没有接，没有测。

因为 SIP ALG、防火墙和 UPnP 映射还没有结论，H165-383 仍不算整台验证过的型号（`isReportVerifiedModel` 为 false）。

**锁着时 `GET net/lock-freq` 答什么**（取自设备报告的应答结构，只有字段名和形状，没有取值）：

| 锁着的是 | `lte_info` | `nr_info` |
| :--- | :--- | :--- |
| 5G 频段 | `lock_mode` 一位数字；`freq_infos`、`all_bands` 为空 | `lock_mode` 一位数字；`freq_infos.freq_info` 里只有 `band` 有值（两位数字），`freq`、`pci` 为空；`all_bands` 两位数字 |
| 5G 小区 | 同上 | `freq_info` 的 `band`（两位）、`freq`（六位）、`pci`（三位）都有值；`all_bands` 两位数字 |
| 4G 小区 | `freq_info` 的 `band`（一位）、`freq`（四位）、`pci`（一位）都有值；`all_bands` 一位数字 | `lock_mode` 一位数字；`freq_infos`、`all_bands` 为空 |

没有锁时两边的 `all_bands` 都是空的。

**据此改了什么**：H165-383 在 `net/lock-freq` 上的锁现在只发十进制列表（`confirmedAllBands`），不再试掩码。4G 锁频照旧走 `net/net-mode`。路由器答了错误码时，烽燧仍先回读几秒再下结论。其他型号都没有真机报告，仍是两种写法依次发、回读为准，只是顺序改了：除了 H168 系列，认出型号的都先发列表、再发掩码（以前只有 H155、H153、H158 这样）；H168-383 的同系列型号仍先发掩码。理由是除 H168-383 以外，有记录的型号用的都是列表。H168-383 的请求一个字节都没变。「烽燧设置 → 设备 → 最近写入结果」原来只列最近 10 条，这一轮写了 19 次，最早的锁定记录在界面上看不到，现在列出烽燧留着的全部。

## 27. 断外网、两个 MAC 过滤和路由器「安全」菜单（2026-12-20 起）

依据是主人在自己的 H168-383（固件 4.4.0.1）上抓的三份官方管理页 HAR（2026-10-30、10-31、12-20，本地，不公开），以及 HAR 里的页面脚本。下面只记事实，样本里的地址一律换成占位值。

### 已连接设备怎么连的（界面）

- `system/HostInfo` 的 `InterfaceType` 有三种取值：`Ethernet`、`Wireless`，以及 Wi-Fi 7 多链路设备的 `wifi7-mld`。`wifi7-mld` 的设备也有 `rssi`，烽燧以前只在 `Wireless` 上读它，现在凡是 Wi-Fi 设备都读。
- `Layer2Interface` 是设备挂在路由器的哪个口上：有线设备是 `LAN1`、`LAN2`，Wi-Fi 设备是 `SSID1`、`SSID5`、`SSID7`，也见过裸的 `SSID` 和空字符串（离线设备）。
- 插在 `LAN1` 上的 HiLink Mesh 子节点自己也发 Wi-Fi。连在它的 Wi-Fi 上的设备，路由器报 `InterfaceType: Wireless`、有 `rssi`，但 `Layer2Interface` 是 `LAN1`、`Frequency` 为空。烽燧把这样的设备当作「经 Mesh 子节点」的 Wi-Fi 设备（`web/src/core/access-view.ts` 的 `hostLink`）。路由器的 Wi-Fi 名单能不能拦住它，还没有在每种型号和子节点上确认，界面照实说。主人在一台 H168-383 的官方管理页上试过一次：加入名单后设备断开，移出后连到了主路由，没有回到原来的子节点。这次是在管理页上做的，不是烽燧发出的写入。

### 防火墙 MAC 名单（2026-12-20）

依据是 H168-383 管理页的模式选项、添加和清空名单时的请求，以及随后重新读取的结果。原始资料只在本机保存。管理页把允许和禁止分别写为 1 和 2。读写都用 `/api/security/mac-filter`。每次提交整份名单，新增条目启用，保留其余条目的状态。清空禁止名单时发送空的 `macfilters`。管理页删除条目时另有一种拼法，烽燧统一使用添加时的 `macfilter`。条数取自 `/config/webuicfg/config.xml` 的 `lanmacfilter/number`，最多 32 条。模拟器核对了请求格式，真机写入仍待逐项确认。

其他 HiLink 型号沿用现有防火墙开关写法。管理页会在提交前去掉 `firewallmainswitchdisplayenable` 和 `firewallwanpingswitchdisplayenable`，烽燧的通用写法会一起发回。下次真机核对请检查回读是否一致，以及管理页的开关是否还在。H168-383 的已验证序列仍只提交原有五个开关。

### DHCP 地址池和固定地址

依据是 HiLink 管理页的 DHCP 表单、静态绑定的添加与移除请求，以及各自的回读。地址池、租期和 DNS 来自 `/api/dhcp/settings`。管理页通过 `/api/dhcp/static-addr-info` 读取绑定表，提交时按顺序重新编号，用 `index`、`hostname`、`HostHw`、`HostIp` 组成整表。表单上限 32 条。响应里的 `ID`、`HostIndex` 和 `HostEnabled` 不在写入字段中。烽燧遇到停用项会保留原表并拒绝改动。控制台确认时附上绑定表的版本，绑定前在同一会话核对当前路由器、表内容以及唯一在线的设备与地址。REST 和 MCP 可显式传入同一版本，省略版本仍可手动指定地址。依据只说明报文格式，烽燧的请求仍待[逐项核对](access-verification.md)。

### IP 地址过滤

依据是 HiLink 管理页的 IP 过滤表单、IPv4 黑名单的添加、清空和回读。管理页读 `/api/security/feature-switch` 决定白名单、IPv6 和地址输入选项，从 `/config/webuicfg/config.xml` 的 `lanipfilter/number` 读取条数上限。未给上限时取 16，最多 32 条。白名单及模式切换、IPv6、通配符、地址范围的写法来自页面逻辑，仍待逐项实测。清单见[现场核对](access-verification.md)。

2026-12-22 在 H168-383（固件 4.4.0.1）上核对：烽燧把端口留空发出去，路由器回 `9003`，原表没变。原厂页面填同样的内容，发的是 `1` 和 `65535`，路由器接受并原样读回。读回的行带 `ID`，没有结束地址和前缀。外网端口留空时，原厂页面同样发 `1` 和 `65535`，被接受并原样读回。烽燧改成发 `1` 和 `65535` 之后，2026-12-23 在同一台上复测：两条停用的规则，分别不填局域网端口和外网端口，都写入成功、读回一致、删除后原表不变。ICMP、IPv6 和白名单的行没测。

### 域名过滤

HiLink 管理页的「域名过滤」读取 `/api/security/url-filter` 和 `/api/security/white-url-filter`。空表和 `currentmode` 有读数依据。写入依据管理页的表单和提交逻辑。模式、限额和设备范围分别取自 `security/feature-switch` 与 `webuicfg/config.xml`。页面选择接口来切换模式，需要专门核对两份名单是否保留。

2026-12-22 在 H168-383（固件 4.4.0.1）上核对：烽燧写入一条限定设备、停用的规则（现场执行者说明，这次只写过指定了设备的规则），路由器保存了，读回的行多一个 `ID`，旧版因此读不了整张表，也没能用烽燧删掉。规则后来在原厂页面删除。URL 过滤开关关着时，烽燧读 `url-filter` 得到 `100002`，重新打开后又能读，内容没变。面向所有设备的规则，同一天在原厂页面上写过：新增只发 `value` 和 `status`，读回是 `status`、`ID`、`value`，没有 `devicemacs`，停用后形状不变，删除时发空的 `urlfilters`。烽燧照此不发 `devicemacs`。修复后 2026-12-23 在同一台上复测，规则都是停用的：限定设备的一条，写入、读回、删除都对；不指定设备的一条，写入、读回、改成另一个域名、删除都对。URL 过滤关着时重启烽燧，识别时 `url-filter` 回 `100002`，域名过滤仍然可用，随后打开开关成功。没测的有：白名单的行、总开关或 IP 过滤关着时名单读不读得到。

识别时用 `security/feature-switch` 的 `url_whitelist_display` 和 `url_devmac_enable` 作名单接口之外的依据，这台 H168-383 的应答里两项都有。只看有没有这两项不够，别的型号可能写着 0，所以还要安全菜单里显示 `urlfilter`。没有用 `firewall-switch`：识别 H168-383 时不读它，加上就多发一个请求。

### 虚拟服务器（端口转发）

依据是 HiLink 管理页虚拟服务器的添加、清空、回读和冲突确认表单。`/api/security/virtual-servers` 返回规则和保留端口。管理页添加或编辑时用 `virtual_server_check_upnp=1` 检查冲突，冲突后另行确认才用 0 强制覆盖。烽燧不发 0，也不重试。删除时只发剩下的规则。读 `webuicfg/config.xml` 的 `virtualserver/number` 作为上限。WAN 地址提示沿用烽燧判断私网和共享地址的规则。 绑定设备的规则要求在线的 MAC 和地址一一对应。地址失效后仍可停用或移除原规则。

### UPnP 自动端口映射

HiLink 管理页在 `security/feature-switch` 的 `upnp_portmapping_display` 和 `security/upnp` 的 `UpnpStatus` 都为 1 时显示映射。只读 `/api/ntwk/lan_upnp_portmapping`。空列表的容器有读数依据，非空条目的字段取自管理页 UPnP 表格，仍需有设备开端口时核对。

### SIP ALG

依据 HiLink 管理页 SIP ALG 组件和设置应答。页面把 `SipStatus` 和 `SipPort` 一起发到 `/api/security/sip`，先检查 CLAT、桥接和以太网上行。未取得共用冲突判断的完整实现，只对照了页面可编辑时的模式组合。没有真机写入样本。烽燧只在相关模块明确不存在，或各自状态能确认兼容时提供修改。遇到新模式只显示当前设置，待机主核对。模拟验证含在编辑期间切换上行、保留原端口、回读不符与拒绝写入。

### 路由器日志

HiLink 管理页全局配置的 `systemlog_enabled` 是日志菜单标记。设置读取样本中 `/api/log/loginfo` 的 `LogContent` 是文本，有数字实体和转义换行。只用本地布尔检查核对了菜单标记和解析行数。模拟测试另覆盖空列表、内容过长、控制字符、重复字段和第三方标记。未向路由器写入任何内容。

### 安全菜单显示条件

管理页的全局配置在 `advanceset/security` 下列出各个页面。若烽燧认得这份菜单，即使某个隐藏页面的接口还会应答，也不提供相应的新面板或写入。旧固件没有这套菜单时沿用接口和模块开关判断。只记录已知项目是否出现，不记录菜单文字和链接。

页面内的选项另看 `/api/security/feature-switch`。IP 页按白名单、IPv6 和地址范围标记显示，域名页分别检查两份名单能否指定设备。UPnP 列表既要有显示标记，又要开关当前启用。每次打开时重新检查，矛盾的开关不能当成已开。

### 设备身份和恢复核对

MCP 根据 IPv4 选择设备时，只采用唯一的在线匹配，写入前再用同一会话已有的设备列表核对 MAC。保护发起者时同时识别 IPv4 映射地址和同一设备的不同接入记录。固定 IP 也要核对当前地址归属。错误原因里不回显受保护设备的地址。防火墙名单定时切换要求两个开关各有唯一且明确的开启标记。另一份名单后来增加的限制不能延长临时放行，恢复时仍核对原名单及设备身份。

## 28. 历史数据该留多久（2026-12-20）

### 先看已有做法

- [vnStat 2.13 默认配置](https://github.com/vergoh/vnstat/blob/master/cfg/vnstat.conf)（[GPL-2.0](https://github.com/vergoh/vnstat/blob/master/COPYING)）将分辨率与期限分开。5 分钟档 48 小时、小时档 4 天、日档 62 天、月档 25 个月，年度不限，另留 20 个最高用量日。烽燧要查今年任何一天的具体小时，因此不能直接沿用它的小时期限。
- [Prometheus 存储](https://prometheus.io/docs/prometheus/latest/storage/)和[预计算规则](https://prometheus.io/docs/prometheus/latest/configuration/recording_rules/)（[Apache-2.0](https://github.com/prometheus/prometheus)）分开处理保留与汇总。未设时间和容量时留 15 天，长期查询可提前计算常用指标。这里将分钟、小时和日汇总写在采样侧，查询无需读完整年的细格。
- [Grafana 图表查询](https://grafana.com/docs/grafana/latest/visualizations/panels-visualizations/query-transform-data/)（[AGPL-3.0](https://github.com/grafana/grafana)）按屏幕可用像素限制点数，可以用均值或极值缩减返回量。烽燧继续按图表宽度取点，每次最多 1,440 点，合并时保留峰值。
- [OpenWrt 的 nlbwmon 配置](https://github.com/openwrt/packages/blob/master/net/nlbwmon/files/nlbwmon.config)（[ISC](https://github.com/openwrt/packages/blob/master/net/nlbwmon/Makefile)）默认每月 1 日起算，保留 10 期，可按账单日调整。这里把自然月和路由器报告的结算周期分开。
- [Pixel 的移动流量统计](https://support.google.com/pixelphone/answer/2819524?hl=en)允许选时段，[Apple 支持文档](https://support.apple.com/en-us/109323)说明了怎样手动清零。不能把清零后的累计值当成过去一整个月的用量。运营商账单以运营商为准。

只参考这些公开说明和默认值。没有移植代码或测试数据。

### 设计前的容量测量

用本机 Node、固定种子的合成数据和仓库的 gzip、StorageCipher 预估。7 个通道是上下行速率、LTE 和 NR 的 RSRP、SINR、最高温度。每格 7 × 4 个浮点数加时间和样本数，仅按数值算 240 字节。跑满一天，每 5 秒一笔。按 720 个细格、1,440 个分钟格和 720 个模拟小时格分别打包，小时样本数设为 720。先压缩、转 Base64 再加密，含信封。用保留引用的 Map 和显式 GC 测读取后的堆增量。下表只算曲线，实际压缩率随读数变化。

| 粒度 | 每格 JSON / 加密后 / 堆（字节） | 全留一年的格数（365 天） | 每年磁盘 |
| --- | --- | --- | --- |
| 5 秒 | 422 / 91 / 688 | 6,307,200 | 547 MiB |
| 分钟 | 453 / 120 / 876 | 525,600 | 60 MiB |
| 小时 | 471 / 126 / 876 | 8,760 | 1.05 MiB |
| 每天 | 按小时格预估 | 365 | 45 KiB |

细格留一周要 120,960 格，分钟留 90 天要 129,600 格，仅这两层全放内存就要约 188 MiB（现在旧的部分只在磁盘上，见下面「自定义上限」一条）。按容量和排障需求，选以下边界。备份直接复制加密文件，一份完整备份约多占一份历史大小，还需另计其他文件。连续写入时，每 10 分钟保存一次。每次重写全年分钟格会写约 8.5 GiB/天。初步测算只改 1 小时的细格、6 小时的分钟格、7 天的小时格和 31 天的日格，7 通道的完整活动分片合计约 131 KiB，最多约 19 MiB/天，另计索引、较长周期的统计和文件系统写入。长期开机后用量主要取决于设备数和小区变化。初步用 8,640 个内存小时格分组求和约 0.4 ms，完整查询另测。

- 默认 5 秒 3 小时、分钟 7 天，沿用已有的短期排障窗口。小时 13 个月保证跨年回顾，日汇总 5 年便于看年际变化。省空间留 3 小时、1 天、1 个月、1 年。详细留 24 小时、30 天、36 个月、10 年。小时、日汇总和明细的自定义上限就是这一档；5 秒和分钟的自定义上限是一周和一年（168 小时、8760 小时，见下面「自定义上限」一条）。设备与小区另设保留期，默认各 13 个月，避免长期保留家庭作息和位置线索。各类记录默认全开。
- 小时和天都从逐次采样的增量汇总，保存和、次数和极值。关闭的通道、路由器没提供的读数和没有采样的时段都不假设为零。迁移只使用原有观测，延长保留期不会重建已删细节。

### 分片、内存与查询实测

用 `node --expose-gc --experimental-strip-types scripts/history-benchmark.ts standard` 复测。预设也可以是 `compact`、`detailed`、`longest`（「详细」再把 5 秒和分钟两档设到自定义上限）、`demo`，后面还可以写子进程的堆上限（MiB，默认 300）。脚本只在临时目录造数据，跑完删除，既不加载用户设置也不连接路由器。日、小时、分钟、精细层分别用每天一次、每小时两次、每分钟一次、每 5 秒一次的占位样本铺满保留期，带 16 台设备、两种制式和多个小区组合。一个进程写，另几个限了堆的新进程像守护进程重启那样读这份历史、查询、恢复和换密钥、改保留策略。真实用量还会随数值变化、设备数和断线次数变化。

以下是 Node 26.15.1、macOS 上的一轮（2026-12-23），子进程都限在 `--max-old-space-size=300`，全部跑完。当时机器上还有别的任务，`longest` 又和其他几档同时跑，耗时偏大，只看量级。

| 档位 | 文件数 | 加密文件合计 MiB | 明文 MiB | 启动后常驻堆 MiB | 查过一年分钟后 MiB | 末次落盘 KiB | 启动读入 ms | 一年曲线中位数 / P95 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 省空间 | 44 | 0.66 | 3.5 | 7.6 | 7.6 | 168 | 72 | 0.23 / 0.45 |
| 默认 | 266 | 4.53 | 24.5 | 47.8 | 48.1 | 208 | 477 | 0.21 / 0.42 |
| 详细 | 697 | 13.79 | 75.0 | 119.9 | 122.4 | 282 | 1265 | 0.25 / 0.44 |
| 自定义上限 | 2181 | 55.3 | 306.4 | 118.0 | 123.0 | 523 | 1189 | 0.20 / 0.51 |
| 演示上限 | 48 | 5.46 | 4.1 | 8.8 | 8.8 | 1146 | 123 | 0.22 / 0.34 |

- 一年曲线统计 5 次预热后的 100 次 `1y` 查询，最多 1,440 点，时间不含网络和绘制。堆增量是回收后的差值。
- 改动前全部行都常驻，同一脚本测「详细」是 151.9 MiB，当时的上限（48 小时、1440 小时）是 203.7 MiB。
- 自定义上限：5 秒 168 小时、分钟 8760 小时，其余各层与「详细」相同。5 秒只有最近 24 小时、分钟只有最近 7 天常驻，更早的查到才读，最多同时留 8 块，所以常驻量不随这两档增长。这两档最近的部分以外，常驻的主要是小时、天和逐小时、逐日统计。
- 设到上限时的耗时：查一整年的分钟 1.7 秒（最长一次占住事件循环 10 ms），查一周的 5 秒 0.31 秒（53 ms），年报 0.37 秒（76 ms），只有曲线、没有逐日统计的年报 0.79 秒，预览「清除信号」3.1 秒。真正清除时全部分片重写，49 秒，几乎都在等磁盘确认写入，所以同时写 4 个文件，控制台对预览和保存这两个请求等到 240 秒。
- 维护命令每个分片都核对：上限下恢复 177 秒、检查 5.3 秒、换密钥 149 秒；「详细」是 45、0.9、56 秒。恢复会把压缩后的内容全部读进内存，换密钥逐个处理，300 MiB 的堆都够。
- 脚本里 5 秒档以前的分钟格每格只有一个读数，真实的有 12 个，数字更长。按 5 秒档覆盖到的那些分钟分片折算（算出来的，不是直接测的），上限下加密文件约 72.0 MiB、明文约 314.8 MiB。
- 据此定的上限：单份历史最多 2500 个分片（设到上限时 2180 个），每片明文和密文各不超过 8 MiB，总明文 448 MiB，加密后 192 MiB。原来是 1000 个、192 MiB 和 128 MiB，新上限下明文会超。超限的写入不替换上一次完整索引。页面估计在上限下是 98.4 MiB，按默认档约 10.7 MiB，都给细节较多的家庭留了余量。
- 末次落盘在各分片接近写满时进行，统计 10 分钟内变化的文件和新索引。以这个量每 10 分钟写一次，默认档约 29 MiB/日，详细档约 40 MiB/日，上限约 74 MiB/日（索引要列出更多分片），文件系统额外写入另计。新旧分片短暂并存，备份和恢复时留存的旧副本另计。
- 分片格式没变（索引 `format` 2、分片 `version` 1），索引里每个分片多一个可选的行数 `rows`。1.12.0 的读取代码不检查多出来的字段，保留期没超过它的上限时照常能读；超过时它在读策略时就拒绝，不会覆盖。
- 演示只用内存，省去压缩，精细 3 小时、分钟 48 小时、小时 1 个月、日 1 年，设备和小区各 1 个月，明文 12 MiB、密文 16 MiB。表中演示用同一算法在 Node 下测，线上没有磁盘备份。

### 记录从哪里来

按 `src/drivers/` 中实际填的字段逐项核对。所有额外统计来自现有成功读取或本地事件，品牌没有提供的字段留空。某个固件即便有下表接口，也可能只给其中几项。

| 读取路径 | 上下行及周期累计值 |
| --- | --- |
| 华为 HiLink | `traffic-statistics` 的上下行速率、会话和总字节，`month_statistics` 的当日合计、当月分向字节、清零日，`start_date` 的结算日和套餐上限。缺失或格式不合的标记不拿来算差值 |
| 中兴 goform、zWRT | 实时速率、会话、累计和月分向计数，zWRT 另有当日值 |
| 品速、鲲鹏无限 | 上下行运行计数，同一计数器的连续读数可以算出速率 |
| 通则康威 ZLT | 会话分向计数和月合计，按原接口单位换算 |
| 烽火 | 月分向计数。另一套接口还会报当日累计和实时速率 |
| D-Link | 上下行累计，沿用驱动已有的月计数语义 |
| TP-Link、Deco | 当前速率与流量合计，只有合计时不拆成下载和上传。Deco 报告 `sim_status=absent` 时不采纳用量和速率的占位零，插卡后从新的有效计数开始比较。 |
| OpenWrt + 模组 | 只用驱动已读到的运行计数，切换计数器后重新取基线。没有计数器的组合留空 |

- 曲线按固定时间格聚合。年内统计另按守护进程的本地日期和小时汇总。月分向读数优先，其他读数只选同一来源前后可比的一组，按大整数相减。计数器回退、重启、长时间缺测、更换连接和跨来源的部分留空。连续观测之间的字节记在结束读数所在的小时，恰好整点时归上一小时，不用速率推算字节数。结算周期保留清零前最后一次读数，不能认作运营商最终账单。每天每段计数保留首末值，即使午夜清零后很快追平也能保留旧段。更换路由器另起一段，标识只在内存中比较。时区变更时不跨时区估算间隔，原来的日期和小时保留。年报按不同日期统计覆盖天数和设备活跃天数。跨年掉线只取本年内观测到的时长，不重复统计掉线次数。
- 信号、载波、温度和状态以各驱动填入的快照为准。主辅载波按制式和位置归组，信号统计不含频点和 PCI。设备在线时长要求前后两次都在线。相邻观测允许的间隔按轮询周期的三倍算，至少 15 秒，通常最多 10 分钟。慢速轮询的上限取一个周期再加 1 分钟，最长 61 分钟，避免把数小时的流量全部算进最后一小时。各小时保留设备数，设备身份只在日记录里，每天最多 128 台。每天另限 64 种服务小区组合、256 个邻区、12 个载波、12 个传感器、128 段断线和 8 项结算读数。超出明细上限会标注，仍继续计算可用的总体统计。
- WAN 状态时长、路由器响应时长和烽燧运行时长分别统计。地址、漫游和运营商只计变化。短信历史只计首次同步后新增的来信和路由器明确确认发出的收件人数。提交后超时或会话中断不重发，混合结果按收件人分别计数。Telegram 只计发送成功的通知。读取按实际进入会话的读操作计，浏览器让位另计，写入只计已执行的操作。历史不含号码、正文和通知目标。天气需要外部数据，暂不采集。

## 29. 能读到每台设备用了多少流量吗

目前无法在 H168-383 上确认。设备列表继续显示协商速率，年内统计可以根据相邻的在线记录计算观测时长。两者都不能用来分摊整台路由器的用量。

- 在已核对的 `/api/system/HostInfo` 应答中，在线记录带有 `RxKBytes`、`TxKBytes`、`DownRate` 和 `UpRate`，但四项都没有可验证的非零读数。`ShowDeviceRealRate` 为开启也不能证明提供了测量值。
- 已观察到的其他设备字段中，`rate` 和 `EthernetSpeed` 反映链路协商结果。参见 [HiLink 设备列表解析](../../src/protocols/hilink/parsers.ts)。当前[其他驱动返回的设备记录](../../src/drivers/types.ts)也不含可核实的分设备流量。没有为此增加任何轮询。
- 后续需在官方终端管理页和设备详情页，对照一台测试设备的空闲、下载、上传及重新连接。先确认数据来源、方向、单位、刷新间隔和清零条件，再考虑实时速率或按日累计。只在本机核对，勿上传原始记录。

## 30. 年终总结怎样算

- 按守护进程本地日历，1 月默认上一年，其余月份默认今年。从所选年份的 1 月 1 日算到该年年末或当前时刻，取较早的一个。打开和刷新只读取当前保留的历史，用户确认保存才写入副本。按各类记录实际覆盖的日期说明缺口。关闭的类别不再进入新报告，即使用户保留了这一类的旧历史。数据目录的创建时间只是陪伴时间的参考，复制或迁移目录可能改变它。守护进程实际运行时长来自心跳，路由器被观测到的时长和 WAN 已连接时长各自统计。
- 月用量由当月各天的计数差相加。有日汇总时，小时明细只用来解释一天内的分布。自定义保留期限让小时记录留得更久时，用仍保留的小时补算没有日汇总的日期，同时标明明细不全。周一到周日按记录时的本地日期排列。最常用时段按有非零流量的日期数比较，并列时选观测流量较高的那一小时。夏令时结束时重复的一小时保留两份明细，比较常用时段时当天只算一次。只用仪表的累计值和清零前的最后一次读数说明当前计数器和结算周期，不把它们加进年用量。切换 SIM 卡槽，或在同一运行期间从已有读数确认 ICCID 或 IMSI 变化后，重新计算流量差和速率，原账期单独保留。短暂缺少标识不等于换卡。比较时只在内存中保留上次有效值，不写入历史或年报。
- 平均速率和信号按样本数加权。最快一小时比较当小时观测的平均下载速率，最快瞬时速率单列。网络制式统计只用可识别且连续的观测。设备按 MAC 合并，按相邻在线读数间的时长排前十，接入方式取最近一次，Deco 明确报告的 `band6` 计作 6 GHz。缺少有效标识时仅统计观测到的同时在线数，去重结果标为不完整。没有可以识别的设备时去重数留空。报告不保留 MAC，设备名中的连续和分组地址一并遮去。小区组合按观测时长排序，时长相同按采样次数。掉线未观测到恢复时，保留已观测时长和未完成标记。
- 每日统计开始之前的日子只剩曲线。`src/year-trend.ts` 在读取时从曲线算出速率、信号和温度的平均与极值，按样本数和统计合并，不推算用量、在线时长和事件，也不改历史文件的格式。统计已经覆盖的时段不再取曲线。统计在某一格中间开始、又没有更细的记录可拆时，这一格只在当天显示并注明重叠，不进合计。
- `src/year-archive.ts` 的 `year-reports.json` 是另一个加密文件，由控制台主动创建和删除。每份报告单独压缩，最多 48 份，整份加密文件上限为 32 MiB，单份报告解压上限为 3 MiB。演示最多保留 5 份，不压缩。空间不足时保留旧报告，用户自己选择是否删除。

## 31. 定时访问控制

- 沿用第 27 节已实现的一个设备、一个名单的改动。按周允许上网的时段优先用路由器的时间表。每天都一样的睡觉时间能用相反的允许时段表达。指定某几晚才暂停、精确到分钟的时段、只暂停或放行一段时间，单条路由器规则不能表达时由烽燧计时。跨午夜的规则按开始的星期计算，结束时刻不属于这个时段。
- 只能改已经生效的名单。读不到时间表和路由器明确答复没有时间表（HiLink 错误码 100002）分开处理。已有同一设备的启用时段，或不能确定是否有时段时，不启动本地自动改动。写前再次核对目标条目、保护设备和名单开关。Wi-Fi 整表写回还要求能解释当前名单的每个槽位。
- 单凭 IP 过滤无法承诺整台设备断网。这里只能按地址、协议和端口匹配，地址可能重新分配，IPv6 也可能换地址，不能保证始终命中原设备。只有 IP 过滤时留给用户按地址手动管理。
- 定时记录和最近一小时开始的次数随 state.json 加密保存。每台设备同时一条，本机最多八条，每小时最多开始十二次。恢复不占开始次数。限时移出名单会为恢复原条目保留位置，手动增补与新安排都在写入的会话里复核余量。建立计划时与手动访问控制写入互斥。明确使用有线连接的设备不受 Wi-Fi 名单限制。切换前以当前名单再次核对，在发出请求前先落盘记下这次切换。进程重启后按时间和实际名单核对，不重新执行错过的时段，也不重复提交没有确认结果的改动。断开后必须等本次连接重新读到遥测。同型号暂时缺少之前报告的设备标识时等待，确认换机、名单冲突、禁用写入、保护设备冲突或无法核对写入时暂停该规则，留给用户处理。
- 设备名、MAC 和发起安排和请求提前恢复的客户端地址只在本机加密记录中用于恢复原条目、保护请求设备。列表不公开请求地址和连接标记。删除计划不影响已有的加密备份。

## 32. 锁定观察期的联网检查

- 在 [Cloudflare 的连通性说明](https://developers.cloudflare.com/1.1.1.1/check/)中有 `1.1.1.1/help`，数字地址不依赖域名解析。[Apple 的网络清单](https://support.apple.com/en-us/101555)列出 `captive.apple.com` 的联网检查用途。[Android 网络监视器](https://android.googlesource.com/platform/frameworks/base/+/1331068084d94141c06179506566093615f26151/services/core/java/com/android/server/connectivity/NetworkMonitor.java)使用 `https://www.google.com/generate_204`。这里只参考公开服务的地址和用途，没有引入外部代码。
- 烽燧自行实现 HTTPS HEAD 检查。只判断 TLS 连接后能否收到 HTTP 响应，站点拒绝 HEAD 或返回跳转也代表可达。不会读取正文，不跟随跳转。不能从主机证明流量实际经过某台路由器，使用其他出口时可关闭。实现和限制见[锁定说明](../guide/zh/locking.md#lock-check)。测试全部注入本地响应。
- 回退前在同一会话核对当前状态。在未经协议验证的 HiLink 上，只有本次锁定的联网检查仍有效时，才可在登录成功后的 WAN 状态接口明确返回不支持（`100002`）时继续检查移动数据。权限错误、登录检查失败和传输失败仍然阻止写入。首条改动发出前再次核对时效，已经开始的多步恢复按原序列收尾。回退前核对本机保存的锁定、路由器报告的锁定设置和用户的写入开关。只按配置判断换锁，不拿驻留小区代替。通用 HiLink 在涉及 lock-freq 时先读取两侧，防止只改回第一项。其他品牌在回退会话内读取驱动已有的锁定状态。H168-383 的已验证序列保持不变。

- OpenWrt 上的移远模组按[移远 RG50xQ 和 RM5xxQ AT 指令手册 1.2](https://www.quectel.com/content/uploads/2024/05/Quectel_RG50xQRM5xxQ_Series_AT_Commands_Manual_V1.2.pdf#page=125) 第 5.25 节分别读取、写入和核对 `AT+QNWPREFCFG` 的 `nr5g_band`（SA）与 `nsa_nr5g_band`（NSA）。控制台的一次 5G 选择仍应用到两者。回退分别保存两组原值，按同一会话中已发出、接受并回读确认的步骤恢复。模组单独报告 NSA 可用频段时，全频按该列表处理。此路径只有模拟测试，未计入真机确认。

- 移远和广和通模组、中兴 goform、品速、通则康威和 TP-Link MR、NX 的驱动分别设置频段和小区。重复提交已有设置不新增回退目标，放开频段后若回读未确认，继续看守原有目标。观察期间分别记住本轮限制的 LTE、NR 频段和网络制式，按回读确认逐项取消。分次放开本轮限制后，若只剩本轮锁定的小区，断网时只解除这些小区锁。单独放开频段仍要观察本轮锁定的网络制式。原已确认能上网的小区另行保留，恢复后来修改的独立频段前后均要核对原小区。有手动修改、缺少必要读数或必须连带清除旧小区时，不执行整组解锁。鲲鹏无限无法报告原小区，中兴 zWRT 的重置操作可能同时清除小区锁，无法安全恢复时会告警。上述组合在模拟器中验证。

- 中兴 zWRT 的依据见第 26 节。手动选择的频段和自动选择分开记录。重置后若设备把自动选择展开成一组数字，需要核对默认表，也要包含先前选中过或默认表里报告过的频段。通过「解除全部」或把两侧都选为「全部」恢复自动选择后，保留这份核对依据，不会把拼起来的频段当作默认值写回。如果展开结果比默认表还多，先保留待核对状态。下次获取完整读数后，分别判断 4G 和 5G 是否已经解除。设备上手动改过的选择不能被旧回退覆盖。`test/driver-runtime.test.ts` 使用模拟路由器覆盖单侧解除、短表、缺读、重新启动和用户手改，未据此新增实机验证记录。

## 33. 设备昵称

- 依据 HiLink 管理页的改名流程和修改前后的设备列表结构。在 `/api/system/HostInfo` 的同一条记录里核对 `ID`、`MACAddress`、`HostName` 及 `ActualName`。向 `/api/lan/changedevicename` 只提交 `ID` 和 `ActualName`。写后按原设备标识和地址回读。设备上报的名称仍保留，恢复时将它写回昵称。
- 32 个 UTF-8 字节是烽燧的输入限制。只读到设备列表不能证明固件一定接受改名。在有对应记录的未验证 HiLink 型号上按实验性写入处理。H168-383 也一样。测试使用虚构设备。
- 设备选择凭据绑定当前路由器、设备和变更前的名称。设备报告只增加一个表示记录可用的标记。写入结果只含是否修改和是否核对成功，审计不保存名称或设备标识。操作核对见[访问控制实机核对](access-verification.md#设备昵称)。

## 37. `net/lock-freq` 的 `all_bands`：两种写法都发，回读定夺（2026-12-24）

**现象**：[#71](https://github.com/cky008/cpe-dash/issues/71) 的复测里，H165-383（4.4.0.1 SP1）对烽燧发的三种 `POST /api/net/lock-freq`（5G 锁频、4G 锁小区、5G 锁小区）都答 `-1`。烽燧当时发的是 H168-383 的写法，`all_bands` 是十六进制掩码。这个选择只凭两台是同一条固件线（第 26 节「华为：其他 HiLink 型号沿用 H168-383 的请求」），没有 H165-383 自己的请求作依据。

**公开记录里有什么**：

- **十进制逗号列表**：[Esi-Abolfazl/cpe-band-scan 的协议说明](https://github.com/Esi-Abolfazl/cpe-band-scan/blob/dabd4fc4dd78e53108a6a52061d2a8482a2d78cc/skills/bandscan/reference.md)（未声明许可证，`dabd4fc`，只取事实）第 34–35 行，读自一台 **H155-381**（4.0.0.5）自己的网页：`freq_info` 7、`all_bands` `3,7`。这是 H155 的记录，不是 H165-383 的。
- **十六进制掩码**：只有 H168-383（协议文档 3.x 节，[#3](https://github.com/cky008/cpe-dash/issues/3) 真机验证）。
- **H165-383 上被接受的锁定请求**：没有公开记录。#71 的两份报告里 `all_bands` 两边都是空的（当时没锁），定不了写法。
- **错误码之后设置其实改了**：`net/net-mode` 上有这样的观察（cpe-band-scan 的协议说明第 16 行：H155 上带 `LTEBand` 的写入在应用了制式部分之后答 `-1`）。所以一个错误码不等于没改，每次都要回读。

**之后的变化**（2026-12-25）：H165-383 上被接受的锁定请求有记录了。[#71](https://github.com/cky008/cpe-dash/issues/71) 的报告确认它收十进制列表，锁 4G 小区时还答过一次 `-1` 却照样生效，见第 26 节「华为 H165-383 复测（#71，烽燧 1.13.0）」。

**所以怎么做**：H165-383 该发哪一种，现有记录定不下来；`-1` 也可能另有原因（请求里别的字段、当时的网络制式），换成列表不一定就被接受。烽燧不改成只发列表，而是两种都准备好，在同一会话里按顺序发，每发一种就回读，由回读说话（请求顺序和每种结果的记法见协议附录 A.11）。H165-383 等型号先发掩码（第一个请求和以前一样），被拒或没生效再发列表；H155、H153、H158 先发列表，再发掩码。生效的那一种按型号记住，下次先发。H168-383 不变，只发掩码。

**之后的变化**（2026-12-25）：上面是当时的决定。现在 H165-383 只发列表；其余认出型号的都先发列表再发掩码，只有 H168 系列（H168-383 的同系列型号）仍先发掩码。H168-383 不变。

**尚未在真机验证**（2026-12-24 时）：列表写法在 H165-383 上能不能锁住，两种写法在 H155、H153、H158 上各自的结果，都还没有真机报告；测试只在模拟路由器上（一台只认列表、一台只认掩码、两种都拒、答 OK 却不改、读成别的频段）。锁仍是实验性写入，`VERIFIED_FEATURES` 没有因此登记任何一项。

**之后的变化**（2026-12-25）：H165-383（SP1）上，十进制写法已由 [#71](https://github.com/cky008/cpe-dash/issues/71) 的真机报告确认：5G 锁频、5G 锁小区、4G 锁小区都生效、回读一致，`cellLock` 已登记；十六进制写法被 `-1` 拒绝。其他型号仍没有真机报告。

**有人复测之后怎么看**：设备报告「最近写入结果」里每条锁定带 `forms`，按顺序列出每种写法的结果和路由器的错误码（不含频段、频点、PCI）：

| 报告里的 `forms` | 说明 | 接下来 |
| :--- | :--- | :--- |
| `mask` refused（`-1`），`decimal` applied | 这个型号要列表 | 把它记成先发列表的型号；有回读一致的记录后按 `CONTRIBUTING.md` 登记 |
| `mask` applied | 掩码被接受，之前的 `-1` 另有原因 | 不用改写法，对照当时的制式和锁前状态找原因 |
| 两种都 refused | 不是 `all_bands` 写法的问题 | 需要原厂管理页锁定时的请求（脱敏 HAR） |
| 某一种 differs | 路由器把这种写法读成了别的频段 | 这种写法不能在这个型号上发，从它的顺序里去掉 |
| no_effect | 路由器答 OK 但不改 | 记为路由器不执行这项设置 |
| unknown，这条写入的回读不一致或无法核对，或者写入失败 | 回读失败，或回读里缺了一边 | 先看 `lock-freq` 读得到什么 |
| unknown，这条写入却是回读一致 | 写入之前锁就已经是要求的样子，发完没变 | 说明不了这种写法有没有用：先解锁，或换一组频段再锁一次 |

H165-383 的结果是第一行：锁 5G 频段时掩码被 `-1` 拒绝，列表生效。已照表里说的做了：登记，并且只发列表。

**风险与保护**：一种写法可能被只认另一种的路由器读成别的频段（`3` 是 B3 的列表，也是 B1 + B2 的掩码）。保护有三层：每次回读都核对 `freq_info` 的频段，对不上就记 `differs` 并发另一种；都不对就把锁前读到的设置写回一次；实验性锁定的断网观察（至少 3 分钟）照旧，到期仍断网就回退。同一种写法不发第二次。

实现：[`src/drivers/write-forms.ts`](../../src/drivers/write-forms.ts)（不分品牌的顺序、回读和记录）、[`src/drivers/huawei/shared-writes.ts`](../../src/drivers/huawei/shared-writes.ts)（`lockFreqForms`、`sendLockFreq`）、[`src/drivers/huawei/band-lock.ts`](../../src/drivers/huawei/band-lock.ts)（`inAllBandsForm`）。测试：[`test/write-forms.test.ts`](../../test/write-forms.test.ts)、[`test/experimental-gate.test.ts`](../../test/experimental-gate.test.ts)。设计见架构文档第 37 节。

## 38. 通则康威：登录失败、网络制式、重启、锁定与移动数据（2026-12-24）

依据公开资料，**未在真机上验证**。只取事实（命令号、字段名、取值、应答格式），没有复制代码或测试数据。

| 项目 | 接口与字段 | 公开资料怎么说 | 出处 |
| :--- | :--- | :--- | :--- |
| 登录失败 | `100` 的应答：`login_fail`、`login_fail2` 值为 `fail`，`login_time` 是剩余秒数 | 前者是账号或密码不对，后者是登录已锁；应答里仍可能是 `success: true`。烽燧先看 `login_fail2`，再看 `login_fail`，原来认的 `res` 保留。密码怎样发、发几次没有变 | ModemBar `Sources/ModemCore/ModemClient.swift`；celldeck `domain/RouterSession.kt`；X28Pro-Panel `ModemClient.kt`；myrouter-go `routers/vn007p/model.go` |
| 网络制式（X28 PRO） | `256`，只有 `networkMode`，十六进制：`1C` 自动、`10` 仅 SA、`C` 仅 NSA、`4` 仅 4G、`2` 仅 3G；`E`、`1E` 是带 3G 的自动，只读不写 | X28 PRO 8.5.4.3 的制式在 `256`；它的 `218` 是拨号、飞行模式和载波聚合。烽燧先读 `218`，有 `mode5g` 就照旧写 `218`；没有才读 `256`，读到制式才写 `256`；都读不到就照旧。两种写法的数字含义不同，从不换着试 | ZLT-X28-Pro `zlt.py`、README；ModemBar `ModemSettings.swift`；zlt-x28 `docs/API.md`；`2`、`E`、`1E` 另见 celldeck `model/FeatureModels.kt` |
| 重启 | `6` 的空应答 | VN007+ 的客户端写明：重启成功时什么都不回，只有出错才有应答。空应答算已接受，仍只发一次 | myrouter-go `routers/vn007p/` |
| 锁小区失败 | `160` 的 `lock_4g_flag`、`lock_5g_flag` | `1` 已锁，`-1` 锁定失败，其他是没锁。`-1` 一律不算锁上；开关还开着时，解锁照样会发 | celldeck `domain/BandLockCodec.kt`（`-1` 只有这一处）；`1` 另见 ZLT-X28-Pro README |
| 写入被拒的原因 | `message` | `LIMITED_ACCESS` 是账号权限不够：X28 PRO 8.5.4.3 上 `160` 要用 `root`。另有 `NO_AUTH`、`LOGIN_TIMEOUT`、`token error`、`Invalid CSRF Token`、`BUSY`、`Parameters of the CMD can't identify`。不认得的原文不显示 | ZLT-X28-Pro README；zlt-x28 `docs/API.md`；celldeck |
| 重复的频段锁 | `161` 的空应答 | 频段没变时，X28 PRO 成功也回空应答。烽燧去回读，由回读决定 | ZLT-X28-Pro README、`zlt.py` |
| 运营商名字 | `network_operator`、`PLMN` | 有的固件在前者给名字，号码在后者。是名字就直接显示 | celldeck（S200）；ZLT-X28-Pro `zlt.py`（`205` 的两个字段） |
| 移动数据 | `222`，`dialMode` 为 `1` / `0`；读 `222`，读不到时读 `218` 的 `dialMode` | 写法有三个项目一致。`222` 的读取见 celldeck，`218` 里的 `dialMode` 见 X28Pro-Panel 和 zlt-x28。两处都读不到就不写 | zlt-x28 `lib/http/network_api.dart`；celldeck `domain/CellDeckRepository.kt`；X28Pro-Panel `SettingsScreens.kt` |

| 项目 | 提交 | 许可证 |
| :--- | :--- | :--- |
| [Ariiima/ZLT-X28-Pro](https://github.com/Ariiima/ZLT-X28-Pro) | `42f9fdcf31` | MIT |
| [ARASHz4/zlt-x28](https://github.com/ARASHz4/zlt-x28) | `69ee87330a` | 没有写明 |
| [SajjadSamaei/ModemBar](https://github.com/SajjadSamaei/ModemBar) | `a38f0ca138` | MIT |
| [mattDev0/celldeck](https://github.com/mattDev0/celldeck) | `10727e4a90` | MIT |
| [AbadanVpn/X28Pro-Panel](https://github.com/AbadanVpn/X28Pro-Panel) | `f30e108156` | 没有写明 |
| [donething/myrouter-go](https://github.com/donething/myrouter-go) | `60b46e19a4` | 没有写明 |

**更正**：25.3 节说移动数据只有命令名（`227`）、没有参数。`227` 仍然如此，这里用的是 `222`。

**没做的**：

- 锁 5G 小区要带频段（`nr_lock_cell_band`）或子载波间隔（`nr_lock_scs`）的写法、写入令牌的其他来源：需要换着写法试，留到下一步。
- S200、X31C 用 `1000` 系列命令读信号，部分运营商固件连命令号都换了：等真机。
- 锁频段以后要不要重启才生效：等真机。
- `login_times` 各固件含义不一样（还剩几次、已经错了几次），不显示。

**还不清楚的**：X28 PRO 的 `218` 应答里到底有没有 `mode5g`；锁小区失败时，`160` 的其他字段是什么样。

## 39. 中兴 goform：写入签名、F50 系列、MC8020 与几项读数（2026-12-24）

本节都依据公开资料，未在真机上验证。只取接口名、字段名、取值和应答格式，没有复制代码或测试数据。

- **写入签名用哪种哈希**：`AD = H(H(wa_inner_version + cr_version) + RD)`，`H` 是 MD5（小写）还是 SHA-256（大写），登录方式看不出来，要看路由器网页的 `/js/service.js`：里面先对 `rd0+rd1` 求哈希，再取 `RD`，再求一次。函数叫 `hex_md5` 是 MD5，叫 `SHA256` 或 `cookWithRequest` 是 SHA-256。
  - 要 MD5 的：MC801A（真机，[j0sp0r/ZTE-MC801-change-DNS](https://github.com/j0sp0r/ZTE-MC801-change-DNS/tree/4c43f41f84b6) `4c43f41f84b6`，AGPL-3.0）、MC7010（真机，[PlayFaster/ha-zte-router-5g-monitor](https://github.com/PlayFaster/ha-zte-router-5g-monitor/tree/35535d06c1ea) `35535d06c1ea`，Apache-2.0）、MU5001（只有代码，[ghal/MU5001-unlocker](https://github.com/ghal/MU5001-unlocker/tree/577986cfe6c7) `577986cfe6c7`，MIT）。
  - 要 SHA-256 的：MC888 Pro（真机，同上 ha-zte-router-5g-monitor）、MC8020（网页脚本，[altmeme/Zte-Mc8020-js](https://github.com/altmeme/Zte-Mc8020-js/tree/3a3897fa0636) `3a3897fa0636`，未声明许可证）、F50（真机，[ITOTI-Y/f50-cell](https://github.com/ITOTI-Y/f50-cell/tree/c94de792ac88) `c94de792ac88`，未声明许可证）、U30 Pro（真机，[zhiquanchi/u30pro-panel](https://github.com/zhiquanchi/u30pro-panel/tree/60ae2286613c) `60ae2286613c`，未声明许可证）。
  - 烽燧登录前免登录读一次这个文件，每台路由器每个固件只读一次。读不到或认不出时照旧：带 `LD` 的登录之后用 SHA-256，其余用 MD5。登录的密码写法没有动。没查到 MC801A 和 MU5001 的 `service.js` 原文，它们的网页要是换了写法，就仍按 SHA-256 签。
- **F50、F50 Pro、V50、U30 系列单独一组**：`LTE_BAND_LOCK`（`lte_band_lock=1,3,41`，十进制列表）、`NR_BAND_LOCK`（`nr_band_lock=41,78`）、`CELL_LOCK`（`pci`、`earfcn`、`rat`，12 是 LTE，16 是 NR）、`UNLOCK_ALL_CELL`（不带字段）。
  - 出处：[kanoqwq/UFI-TOOLS](https://github.com/kanoqwq/UFI-TOOLS/tree/7a80497c34dd) `7a80497c34dd`（MIT）、[Asunano/UFI-AXIS](https://github.com/Asunano/UFI-AXIS/tree/95cd4caa4be1) `95cd4caa4be1`（MIT）、[SaikoC9/MatchiTOOL](https://github.com/SaikoC9/MatchiTOOL/tree/388c452d8ad4) `388c452d8ad4`（MIT），都是代码。锁小区和解锁小区由 f50-cell 在真机 F50 上试过。
  - 空值表示解除频段锁，出自 UFI-TOOLS（4G）和 UFI-AXIS（两者）。MatchiTOOL 的做法是写全部频段，烽燧用空值。
  - 识别：F50 报 `MU300HW1.0`（f50-cell），F50 Pro 是 `MU3356`（[huyin324/F50_Pro_Monitor](https://github.com/huyin324/F50_Pro_Monitor/tree/0bb46a1ff1a8) `0bb46a1ff1a8`，未声明许可证），U30 Pro 是 `MU5358`（u30pro-panel），V50 的设备名是 `MU3351`（[r3zound/ZTE-V50-MU3351-Linux](https://github.com/r3zound/ZTE-V50-MU3351-Linux/tree/1c7d26a0a2fb) `1c7d26a0a2fb`，附有许可证文件但认不出是哪种）。V50 在 goform 里报的硬件版本原文没有找到。
- **`network_information`**：U30 Pro 真机（u30pro-panel）的应答是平铺的十进制文字。和别的字段一起要时，`Nr_*` 会变空，F50 Pro 真机（F50_Pro_Monitor）也这样，所以单独请求。平铺、嵌套对象、JSON 文本三种形状都认。
- **`locked_cell_info`**：一个列表，每项有 `rat`、`pci`、`earfcn`（[nieaowei/F50App](https://github.com/nieaowei/F50App/tree/52ce84f77e03) `52ce84f77e03`，未声明许可证；MatchiTOOL；f50-cell）。没有锁时是空列表，这一点只来自代码。读到空文字时当作「读不到」，不当作「没锁」。
- **MC8020**：它自己的网页脚本用 `BAND_SELECT`、`WAN_PERFORM_NR5G_BAND_LOCK`（`nr5g_band_mask`）和 `LTE_LOCK_CELL_SET`，没有 `SET_NETWORK_BAND_LOCK`、`CELL_LOCK` 和 `UNLOCK_ALL_CELL`（Zte-Mc8020-js）。网页里没有任何 5G 小区锁定指令，这一项保持原样。
- **MC888 Pro 的读数名**：通常的名字在，但是空的，数值在 `network_lte_rsrp`、`network_cell_id`、`network_Z_PCI`、`network_Z5g_PCI` 等名字里（ha-zte-router-5g-monitor，真机）。`network_rssi` 不带负号，`network_sinr` 不说是哪种网络，两个都没有读。
- **`ngbr_cell_info`**：每行是频点、PCI（十进制）、RSRQ、RSRP、RSSI，包含当前小区。只有一份公开来源（[Damecek/zte-mce888-ultra-daemon](https://github.com/Damecek/zte-mce888-ultra-daemon/tree/3905793b4642) `3905793b4642`，MC888 Ultra 真机，未声明许可证），所以只对这个键用这个顺序，数值对不上时仍按原来的顺序读。
- **4G 辅载波**：`wan_lte_ca` 是 `ca_deactivated` 时辅载波照样列着，MC889 还带信号（[ossianericson/netsentinel](https://github.com/ossianericson/netsentinel/tree/8d694e8de8c6) `8d694e8de8c6`，MIT；ha-zte-router-5g-monitor）。`lte_multi_ca_scell_sig_info` 每行是 RSRP、RSRQ、SINR、RSSI 和两个含义不明的值，RSRP 为 `-44.0` 表示没有测到。行里的状态值含义不明，没有拿它筛选。
- **NSA 的 5G 频段锁**：加读 `nr5g_nsa_band_lock` 和 `Z5g_lockband_nsa_mask`（MC801A：ZTE-MC801-change-DNS；MC888 Ultra：zte-mce888-ultra-daemon；MC888 Pro：ha-zte-router-5g-monitor）。MC801A 的 `nr5g_band_mask` 读回总是空。没有锁时这两个键里也是一串频段，所以解除之后不拿它判断「没解开」。
- **F50 锁小区何时生效**：可能马上生效，有时要切换网络制式或重启（f50-cell，真机 F50，只有这一份）。

没有做的：

- 登录开关为 `1` 的老固件：网页脚本里是「密码的 Base64 文本的 SHA-256」，和烽燧现在发的不同。要改登录，另行决定。
- MC888、MC889 的 5G 锁定，MF79U 一类的 4G 频段锁，MC7010 与 MC888 Pro 的接入点、漫游和流量上限字段：各有不止一种写法，以后一起做。
- MC8020 的 5G 小区锁定和进制、走 goform 的 MC8512 / U60 Pro 的 4G 频段格式、MF289F 和 MF286 的锁定：公开资料不够，等真机。

## 40. OpenWrt 模组：广和通与移远的 AT 指令（2026-12-24）

本节都依据公开资料，未在真机上验证。

只取事实（指令、字段顺序、编号、取值），没有复制代码或测试数据。出处编号见后面的表。

**写入**

| 项目 | 指令与字段 | 公开资料怎么说，烽燧怎么做 | 出处 |
| :--- | :--- | :--- | :--- |
| 广和通 5G 频段编号 | `AT+GTACT` | 4G 是 `100 + 频段`；5G 是 `50` 后面接频段号：`501`、`5041`、`5078`、`50258`。读写都按这个；没改的那一组照模组报的原样写回。旧的 `500 + 频段` 仍然读得懂，不再写 | F1、F2、F3；FM350 应答见 F6、F11、F12 |
| 空的优先项 | `AT+GTACT?` | 仅 SA、仅 4G 时第二、三项可能是空的（如 `14,6,,…`）。照样接受，写回时照样留空 | F12、C2 |
| 广和通解除锁定 | `AT+GTACT=?` | 应答按制式列出模组有的频段，写回这份名单就是「全部频段」。`17,6,2` 在不含 3G 的制式里写了 3G 优先，手册说这是错的。读不到名单、或排法认不出时，仍发 `17,6,2` | F3；C4 的更新记录说在 FM350 上写回名单成功 |
| RM500U、RG500U、RG200U | `AT+QNWPREFCFG` 的 `lte_band`、`nr5g_band`、`mode_pref`；`AT+QNWLOCK="common/lte"` / `"common/5g",<个数>,<频点>,<PCI>` | 没有 `nsa_nr5g_band` 和 `nr5g_disable_mode`；`0` 是全部频段；制式用一个词（`NR5G-SA`、`NR5G-NSA`）；锁小区先写个数，再写频点、PCI | Q7（只有手册） |
| EC20 / 21 / 25、EG21 / 25、EG91 / 95、EM05 | `AT+QCFG="band"`；`AT+QNWLOCK="common/lte",<动作>,<频点>,<PCI>` | 频段是十六进制掩码，2G / 3G 那一项写 0（不改）；动作 `2` 是频点加 PCI，`0` 是解锁；应答末尾的状态 `1` 表示还没完成，这时不算成功 | Q9（只有手册） |

RM500U 和 EC2x 的 `common/lte` 第二项含义不同（个数、动作），所以只按 `ATI` 报的型号选一种，不换着试。认不出的型号照旧。

**读取**

| 项目 | 指令与字段（从 0 数） | 公开资料怎么说，烽燧怎么做 | 出处 |
| :--- | :--- | :--- | :--- |
| 广和通小区 | `AT+GTCCINFO?` | 当前小区：8 频段、9 带宽、10 信噪比、11 接收电平、12 RSRP、13 RSRQ。4G 邻区：8 带宽、9 电平、10 RSRP、11 RSRQ；5G 邻区第 8 列是信噪比，后三列相同。RSRP：4G 编号减 140，5G 减 156；RSRQ：4G 编号 / 2 − 20，5G 编号 / 2 − 43.5；`255` 是没有。5G 信噪比编号 / 2 − 23，4G 每格 0.5 dB。FM350 的信噪比单位资料不一致，留空 | F1、F2、F3、F6、F8、F9 |
| 5G 带宽 | 同上，第 9 列 | FM350 是 MHz 的 5 倍，其他型号直接是 MHz | F1、F2、F3、C9 |
| 频点和 PCI 的进制 | 同上，第 6、7 列 | 高通平台是十六进制，FM350 是十进制；TAC 和小区 ID 都是十六进制。用同一行的频段核对频点，落在频段里的那种读法算数；分不出时按型号 | F6、F7、F8、F9、C2 |
| 广和通载波聚合 | `AT+GTCAINFO?` | 行首有 `SCC 1:`、`SCC1:`、`LTE SCC1:` 几种。末列 RSRP 在 FM350 上是 dBm，在 FM150、FM190W 上是编号：负数当 dBm，正数按编号换算 | F6、F7、F9 |
| 广和通温度 | `AT+MTSM=1`；FM350 用 `AT+GTSENRDTEMP=1` | 只认 `+MTSM:` 应答行。FM350 应答是传感器编号和千分之一度；没有应答时再问 `AT+MTSM=1` | F1、F2、F3（只有手册） |
| 移远 4G 邻区 | `AT+QENG="neighbourcell"` | 连着 4G 时是 RSRQ、RSRP、RSSI、SINR；连着 3G / 2G 时 RSRP 在前。RM500U 一直是 RSRP 在前 | Q3、Q5、Q6、Q7、Q9 |
| 移远辅载波 | `AT+QCAINFO` | 5G 短行：频点、带宽、频段、PCI；长行多一个状态和三个上行字段；后面可能有 RSRP、RSRQ、信噪比（百分之一 dB）。状态 `2` 才是激活，只列这些。4G 信噪比：新固件直接是 dB（−10 到 30），旧固件和 RM500U 是五分之一 dB（0 到 250，从 −20 dB 起）；RM5xxQ 上 0 到 30 分不清，留空 | Q1、Q3、Q5、Q6、Q7；切换固件见 Q8、Q10、Q13 |
| 移远 5G 带宽 | `+QENG`、`+QCAINFO` 的带宽编号 | 9–14 是 70、80、90、100、200、400，15 是 35，16 是 45；RM500U 直接是 MHz。n257 以下超过 100 MHz 的不显示 | Q3、Q5、Q6、Q7、Q15 |
| 移远温度 | `AT+QTEMP` | 数值可能也带引号 | Q3 |
| 移远 4G 发射功率 | `+QENG` 的 `tx_power` | 高通平台是十分之一 dBm，RM500U 是 dBm | Q3、Q5、Q7 |
| 移远各天线 RSRP | `AT+QRSRP` | 4G、5G 同时在线时可能各有一行，行尾写制式，分给对应的小区。没写制式的一行照旧给两边 | Q3 |

| 编号 | 资料 |
| :--- | :--- |
| Q1 | [RG50xQ / RM5xxQ AT 手册 V1.1](https://forums.quectel.com/uploads/short-url/yjZinbt9Ee3Dib8TSOSuShVsBjk.pdf)，2020-11-06 |
| Q3 | [同上，V1.2](https://quectel.com/content/uploads/2024/05/Quectel_RG50xQRM5xxQ_Series_AT_Commands_Manual_V1.2.pdf)，2021-08-09 |
| Q5 | [RG520N / RG525F / RG5x0F / RM5x0N AT 手册 V1.1](https://dl.photonicat.com/pdfs/5G-RM520N/)，2025-02-20 |
| Q6 | [RG65xE / RG650V / RM550V / RM551E AT 手册 V1.0](https://dl.photonicat.com/pdfs/5G-RM551E/) |
| Q7 | [RGx00U / RM500U AT 手册 V1.1](https://dl.photonicat.com/pdfs/5G-RM500U/) |
| Q8 | RM502Q-AE 固件说明 [V1304](https://forums.quectel.com/uploads/short-url/xGd27fyUblQkeBU6Zz1lNDWj6CQ.pdf)、[V1104](https://forums.quectel.com/uploads/short-url/qrrWMuY73uNwSmQfjPjJ93r5vSz.pdf) |
| Q9 | [EC2x / EG2x / EG9x / EM05 AT 手册 V2.2](https://dl.photonicat.com/pdfs/4G-EM05/) |
| Q10 | [RM500Q-GL 固件说明 V1105](https://forums.quectel.com/uploads/short-url/upApHXTmhXkHz9o3rbV547cQd9z.pdf)，2021-08-17 |
| Q13 | [RM500Q-AE 固件说明 V1102_01.200](https://device.report/m/65cdd7d2225b1898ac4514acbaf3116c0d06f2a5f6b093a7e3ae9ec0bd326834)，2024-03-11 |
| Q15 | 移远论坛主题 60823（RM520N 应答） |
| F1 | [FM350 AT 手册 V2.10](https://dl.photonicat.com/pdfs/5G-FM350/Fibocom_FM350_AT%20Commands%20User%20Manual_V2.10.pdf) |
| F2 | [FG650 / FM650 AT 手册 V3.8.5](https://www.waveshare.net/w/upload/4/44/FIBOCOM_FM650_Series_AT_Commands_V3.8.5.pdf)，2021-04-07 |
| F3 | [MBB AT 手册 V2.4](https://raw.githubusercontent.com/KFOq/Doc/main/Fibocom_AT%20Commands%20User%20Manual_MBB_V2.4.pdf)（FM190、FG190、FG131、FG370） |
| F6 | [OpenWrt 论坛 142682](https://forum.openwrt.org/t/142682)（FM350） |
| F7 | [eko.one.pl 主题 11328](https://eko.one.pl/forum/viewtopic.php?id=11328)（FM150） |
| F8 | 4PDA 主题 1057776（FM350） |
| F9 | [OpenWrt 论坛 204468](https://forum.openwrt.org/t/204468)（FM190W） |
| F11、F12 | ddimension/wwand 的 issue [43](https://github.com/ddimension/wwand/issues/43)、[45](https://github.com/ddimension/wwand/issues/45)（FM350-GL） |

| 项目 | 提交 | 许可证 |
| :--- | :--- | :--- |
| C2 [fildunsky/luci-app-5gmodem](https://github.com/fildunsky/luci-app-5gmodem) | `1acf49604f` | 没有写明 |
| C4 [LianXia233/modem-pro-unified](https://github.com/LianXia233/modem-pro-unified) | `ef3daaaef6` | MIT |
| C9 [LianXia233/luci-app-fm350](https://github.com/LianXia233/luci-app-fm350) | `5ce79b7e5a` | GPL-3.0 |
| [ddimension/wwand](https://github.com/ddimension/wwand)（F11、F12） | `8aa449b490` | GPL-2.0 |

**没做的**

- 广和通 `AT+GTACT` 各平台的制式和频段组写法、FG650 / FG370 锁 5G 小区的五项写法：需要换着写法试：已做，见第 48 节（3G 频段也跟着写回了）。
- FM350 锁小区要不要继续开放、移远锁小区要不要再核对当前小区：等主人决定，现在的做法没变。
- 广和通锁小区何时生效、FM350 信噪比的单位、移远当前 4G 小区的 SINR 换算：资料互相矛盾，等真机。FM350 的信噪比现在只在两种单位里只有一种说得通时才显示（第 48 节）。

**还不清楚的**

- RM5xxQ 从哪个固件起换成新的带宽表。旧固件上 80、90、100 MHz 会显示低一档。
- RM500U 没有锁小区时怎么答，手册没给例子。应答只有 `OK` 时按没锁算。
- EC2x 不报告自己支持哪些频段，所以解锁后的「全部频段」核对不了，显示未知。手册还说锁小区前要先设成仅 4G、解锁要重启模组才彻底，烽燧没有替用户做这两步。
- EC200U、EG915U、EM12、EM160R 没有找到自己的写法，照旧。

## 41. 品速：读数、联网状态、5G 模式、移动数据等设置与网络制式的两种写法（2026-12-24）

本节都依据公开资料，未在真机上验证。

只取事实（接口路径、键名、取值、应答格式），没有复制代码或测试数据。公开项目多数是同一套接口的兄弟机型（NC03、R106、SRT858M、DITO），没有一份是 R200、R200C、R100 的原始应答。

| 项目 | 接口与字段 | 公开资料怎么说 | 出处 |
| :--- | :--- | :--- | :--- |
| 读数的位置 | `/action/get_mgdb_params` 的应答 `{retcode, data: {键: 值}}` | 四个项目都从 `data` 里取值。`data` 是对象就从里面取，否则照旧读最外层 | PocketPulse-NC03、hass-flybox-component、router_r106、maru-desktop-projects |
| 服务状态 | `mnet_sysmode` 的 `nsa` | 页面脚本把它单列，按 5G 显示 | github-pic 里的页面脚本；hass-flybox-component |
| 联网状态 | `dialup_dial_status`；`rt_wwan_conn_info` 用逗号分隔，第一项是状态；`rt_internet_mode` 是 `ethernet` 或 `mobile_data` | 只认 `connected` 和 `disconnected`。两处矛盾、别的词、或路由器设成用网线上网时，算未知 | PocketPulse-NC03；hass-flybox-component（第一项）；页面脚本（`dialup_dial_status` 的词） |
| 5G 模式 | 写 `/action/mnet_set_nr5g_config_mode`，读写都是 `mnet_nr5g_config_mode`：`auto`、`nsa`、`sa` | 是单独的一项设置，不是网络制式的另一种写法。键为空时页面不显示这一项，烽燧也不提供 | PocketPulse-NC03（写法和取值）；页面脚本（键为空时） |
| 移动数据 | 写 `/action/dialup_set_dataswitch`，读写都是 `dialup_dataswitch`：`on` / `off` | 先读，读不到就不发 | PocketPulse-NC03 |
| 数据漫游 | 写 `/action/dialup_set_roamswitch`，读写都是 `dialup_roamswitch`：`on` / `off` | 同上 | PocketPulse-NC03 |
| SIM 卡槽 | 写 `/action/mnet_set_sim_slot`，读写都是 `mnet_sim_slot`：`1` / `2` | 写法来自 R106。1 是实体卡、2 是 eSIM 的叫法只见于 NC03；其他值不提供切换 | router_r106（写法）；PocketPulse-NC03（叫法） |
| 已连接设备 | `/action/router_get_hosts_info`，`rt_hosts_list` 里的 `rt_hosts_mac`、`rt_hosts_hostname`、`rt_hosts_ip`、`rt_hosts_type`（`eth` / `wifi` / `usb`）、`rt_hosts_uptime`（秒） | 不认得的连接方式留空 | PocketPulse-NC03、maru-desktop-projects |
| 电池 | `device_battery_level_percent`、`device_battery_percent`、`device_battery_charge_status` | 前两个是电量，不同机型用不同的键。充电状态只认 `charging`，其他词算未知 | router_r106、saru9000（前一个键）；PocketPulse-NC03（后一个键） |
| 锁小区的回读 | `mnet_cell_lock_info` | 没有公开应答。模组自己的锁小区指令按「开关、类型、频点、PCI、SCS、频段」排列，烽燧据此推断可能有第二种排法，只在现有读法不可能成立时才这样读；两种都对不上时算未知 | MeiG AT 手册 8.4、8.13；ssh-nradio-plugin-installer 里的固件脚本 |
| 平台 | 只改代码注释 | R200 拆机是高通 SDX55；R200C 有人说是 QCX315；R106 有人说是 UNISOC V510 | [R200 拆机](https://www.acwifi.net/18544.html)；[R200C](https://low.bi/2024/11/r200c-5g-cpe)；[R106](https://flighhai.cn) |

**网络制式的两种写法**（`/action/mnet_set_prefer_net_mode`，依次试，读回 `mnet_acqorder` 判断）：

| 写法 | 发什么 | 出处 |
| :--- | :--- | :--- |
| `with-band` | `mnet_acqorder`、`mnet_band: "auto"`、`mnet_scan_mode: "auto"` | 烽燧原来的写法，没有可引用的公开来源 |
| `no-band` | `mnet_acqorder`、`mnet_scan_mode: "auto"` | PocketPulse-NC03 |

结果的意思：`applied` 是读回来就是要的制式；`refused` 是路由器回了错误码，制式没变；`no_effect` 是路由器接受了，制式没变。写之前读不到制式的，只发 `with-band`。

| 项目 | 提交 | 许可证 |
| :--- | :--- | :--- |
| [appmocca/PocketPulse-NC03](https://github.com/appmocca/PocketPulse-NC03) | `1124ecbddf` | MIT |
| [shitalo/github-pic](https://github.com/shitalo/github-pic)（路由器的公共页面脚本，上传者改过登录） | `3948079a5e` | 没有写明 |
| [mejmo/hass-flybox-component](https://github.com/mejmo/hass-flybox-component) | `e9e38c86d2` | MIT |
| [AnLingzhi/router_r106](https://github.com/AnLingzhi/router_r106) | `6113e3fcd5` | 没有写明 |
| [tsu-nera/saru9000](https://github.com/tsu-nera/saru9000) | `e7b574cb2e` | 没有写明 |
| [JmDemisana/maru-desktop-projects](https://github.com/JmDemisana/maru-desktop-projects)（`apps/dito-wireless`） | `83082fa6e7` | 没有写明 |
| [561410590/ssh-nradio-plugin-installer](https://github.com/561410590/ssh-nradio-plugin-installer) | `a2baa6f78c` | 仓库 MIT；引用的是其中的厂商固件脚本 |

**没做的**：

- SINR 的换算（`mnet_snr`）：没有公开资料写明这个键的刻度，从数值也分不出来，照旧，等真机。
- 载波聚合开没开（`mnet_ca_status`）：只有开关，没有载波数。现在的读数由载波数得出，不编一个数。
- 重拨、路由器报告的产品名和固件版本：这一节没有做，后来补上了，见第 50 节。烽燧里的型号仍叫「Pinsu」。

**还不清楚的**：R200、R200C、R100 的读数是不是在 `data` 里；它们有没有上面这些键；锁小区之后 `mnet_cell_lock_info` 的原始应答。

## 42. 烽火：登录应答、5G 读数、锁小区的三种写法、短信编码与辅载波（2026-12-24）

本节都依据公开资料，未在真机上验证。

只取事实（接口名、节点名、取值、应答格式），没有复制代码或测试数据。

| 项目 | 接口与字段 | 公开资料怎么说 | 出处 |
| :--- | :--- | :--- | :--- |
| 登录应答 | `app_do_login` 的 `login_result` | `0` 成功，`1` 别处有人登录，`2` 已锁，`3` 这个管理员被停用，`4` 用户名或密码不对。`1` 之后烽燧再问一次 `app_get_login_status`（不带密码），`login_status` 是 `1` 才让位，否则停下 | ERDF59；同样的含义在网页登录上另见 viacairn |
| Pro 系列的 5G 小区 | `RadioSignalParameter` 下的 `NR_Band`、`NR_PCI`、`SSB_RSRP`、`SSB_RSRQ`、`SSB_SINR` | 5G 小区有自己的节点；`BAND`、`PCI`、`RSRP` 这些是 4G 的，只连 5G 时 `BAND` 是空的，`PCI` 可能是旧值 | viacairn（LG6851F `RP0112`）；节点名另见 ronglongliu、0dayfa、msojocs |
| 温度 | `Temperature` | 有的固件给千分之一度。绝对值到 1000 就除以 1000 | LG6121F 网页对 `Modem5GTemperature` 就是除以 1000（msojocs）；`Temperature` 自己没有可引用的公开出处，按数值判断 |
| 锁小区的行 | `act`、`arfcn`、`pci`，都是文字 | `act`：`1` 是 4G，`2` 是 5G | ERDF59（`app_get_cell_list`）、0dayfa（网页节点） |
| 短信编码 | `send_msg` 的 `encode_schema` | 不是纯 ASCII 的正文写 `GSM_UCS2`，正文原样放在 `content` 里，不转十六进制 | viacairn；Hdyos123；ERDF59。后两个从码位 1000 起才换，烽燧照 viacairn，非 ASCII 就换 |
| 会话结束 | GET 的应答 `{"timeout": true}` | 值可能是 `true` 或 `"true"` | ERDF59 |
| 仅 3G | `networkMode` 为 `4` | 只读出来显示，烽燧不写它 | ronglongliu、ERDF59 |
| 辅载波 | `get_xml_childnode_value` 读 `X_FH_MobileNetwork.NetworkInfo.SCCInfos.`：`sccType`、`sccState`、`sccBand`、`sccPci`、`sccArfcn`、`sccDlBandWidth` | 状态是 `activated`（有的固件拼成 `actived`）才算在用；停用的行还留着旧的频段；空位是 `-` | 0dayfa、ronglongliu、viacairn；节点名见 msojocs |
| 5G 的 RSRQ | `SSB_RSRQ` | 列表里没有时才用它。不用 `RSRQ`：只连 5G 时那可能是旧的 4G 读数 | viacairn |
| 双连接时哪一行是服务小区 | `PCI`、`NR_PCI` 对 `PCI_NBR` | 能对上唯一一行就用那一行，对不上照旧按位置 | viacairn |

**锁小区的三种写法**。先读路由器有哪几处，读不到的那处不写。已经有锁的那处只写那一处；LG6151M 只写列表。其余按下表的顺序，一次一种，每种回读自己那一处；800 毫秒后没看到再读一次。

| 写法 | 发什么 | 出处 |
| :--- | :--- | :--- |
| `nodes` | 网页节点 `X_FH_MobileNetwork.LockCellList.`：原来开着就先关 `LockEnable`，用 `del_xmlnode` 从后往前删旧行，`add_set_xmlnode` 加一行，读到这一行后再把 `LockEnable` 写成 `1` | 0dayfa、viacairn、ERDF59（先关、删、加、再开的顺序和 800 毫秒）；节点名在 msojocs 收的 LG6121F 网页文件里 |
| `list` | `app_set_cell_list`：`enable` 和 `lock_cell` 的行 | 读法 `app_get_cell_list` 见 ERDF59；写法没有可引用的公开出处，沿用烽燧原来给 LG6151M 的写法 |
| `single` | `app_set_lockcell`：`LockCellEnable`、`LockAct`、`LockArfcn`、`LockPci` | 没有找到公开出处，是烽燧原来的写法，排最后 |

写入记录里：`applied` 是回读看到只锁着这一个小区；`refused` 是路由器回了错误；`no_effect` 是路由器应了，设置没变；`differs` 是设置变成了别的；`restore` 是把写之前的设置写回去。

| 项目 | 提交 | 许可证 |
| :--- | :--- | :--- |
| [ERDF59/Cmodem-APP](https://github.com/ERDF59/Cmodem-APP) | `e1089a69ec` | 没有写明 |
| viacairn 的 LG6851F 客户端 | `df2fb091b4` | Apache-2.0 |
| [0dayfa/FiberHome-Manager](https://github.com/0dayfa/FiberHome-Manager) | `a6d805c04b` | 自拟条款，限个人和学习使用 |
| [ronglongliu/cpe-control-lan](https://github.com/ronglongliu/cpe-control-lan) | `7ca2ef757f` | MIT |
| [msojocs/fiberhome-LG6121F-inspection](https://github.com/msojocs/fiberhome-LG6121F-inspection) | `755c730d64` | 没有写明 |
| Hdyos123 的 LG6121F 客户端 | `cca1e8a61d` | 没有写明 |

这几个项目可能互相参考过，说法一致不等于各自独立验证过。

**没做的**：Pro 系列的发短信；签约速率（AMBR，单位 kbit/s），烽燧还没有放它的地方。Pro 系列的锁频、锁小区、网络制式和飞行模式后来做了，见第 51 节。

**还不清楚的**：三处锁小区在同一台路由器上是不是同一份设置；LG6151M 的 `/fh_api/` 固件该走哪种登录。

## 43. 鲲鹏无限（NRadio）：运行状态、NSA、锁定与网络制式的几种写法（2026-12-24）

本节都依据公开资料，未在真机上验证。只取接口名、字段名、取值和应答格式，没有复制代码、测试数据或标识符。

出处：

- **甲**：[561410590/ssh-nradio-plugin-installer](https://github.com/561410590/ssh-nradio-plugin-installer/tree/a2baa6f78cdf614a1b8b03ab0ede6a397263e1b6) `a2baa6f78cdf`（仓库是 MIT，里面的厂商页面文件版权归鲲鹏无限）。用的是其中收的 C2000 MAX 2.1.7 管理页的脚本和模板。
- **乙**：[afiradavizaa-hub/nradio-c2000-pro-manager](https://github.com/afiradavizaa-hub/nradio-c2000-pro-manager/tree/5d4e1ef5bb) `5d4e1ef5bb`（未声明许可证）。C2000 Pro 的客户端，读取在真机上用过，写入没有在真机上执行过。
- **丙**：[lichuanqi/ha-kunpeng-cpe](https://github.com/lichuanqi/ha-kunpeng-cpe/tree/97a6a1d4160bf3598668168070f354cd6f9a10ba) `97a6a1d4160b`（未声明许可证）。C2000 Pro 真机的运行状态应答。

读取：

- **运行状态**：`result.cpe[]` 每个蜂窝模组一项，联网状态在 `result.wans[]` 里同名的那一项，`status` 为 `0` 是已连接（甲、丙）。原来找的 `cpe_4` 保留作后备。两种都没有就报「读不懂」，不当作没有信号。
- **NSA**：`band` 是 5G 频段，`band1` 是 4G 频段。`mode` 写成 `NR NSA(LTE)` 时反过来（甲）。频点和 PCI 可能属于任意一路，所以放到频段装得下这个频点的那一路，两路都装不下就都不放。没有 NSA 的真机应答可以对照。
- **附近的基站**：原来的 `cpestatus/scaninfo` 在甲收的那一版管理页里没有。读不到时改读 `POST nradio/cellular/cpestatus/info`（字段 `model`、`sim_id`、`earfcn`、`sim`）里的 `result.neighbour`，这是模组当时量到的列表。路由器自己的完整扫描是 `cpescan/scaninfo`，一次可能要一分钟，没有接。
- **锁小区读回**：同一个应答的 `result.cfg.nr` 和 `result.cfg.lte`（甲、乙）。
- **令牌**：概览页没有时，从设置页的隐藏字段 `token` 或 SIM 卡页的脚本里取（甲）。一次登录里各页的令牌相同。

写入。每种写法发完都读回，没变或被拒才换下一种；变成了别的值就写回原值一次：

| 写入 | 写法名 | 发什么 | 出处 | 结果是「生效」「被拒」「没变化」分别说明什么 |
| --- | --- | --- | --- | --- |
| 锁频段 | `page` | 提交 `nradio/cellular/cpelock` 页：`earfreq_mode=band`、`custom_freq=1`、`freq=sa-78,nsa-78,lte-1:3`（十进制，每个标签都写上，空的表示自动） | 甲；乙的代码 | 生效：`freq` 读回一致。被拒：没有这个页面，或令牌不对。没变化：页面收了表单但没存 |
| 锁频段 | `api` | `/api/net/net-mode` 掩码 | 没有公开出处，原来就这么发，按主人的决定留在最后 | 生效：这台路由器真有这套接口 |
| 锁小区 | `route` | `POST nradio/cellular/cpestatus/earfcn_lock`：`model`、`sim_id`、`action`、`model_type`（4 / 5）、`earfcn`、`pci`、`band` | 甲；乙的代码 | 不管成不成都回 `code: 0`，所以只看 `cpestatus/info` 读回 |
| 锁小区 | `page` | 提交 `cpelock` 页的 `custom_earfcn4/5`、`earfcn4/5`、`pci4/5`、`band4/5` | 甲；乙的代码 | 同上 |
| 锁小区 | `api` | `/api/net/lock-freq` | 没有公开出处，留在最后 | 没有读回，记为「不确定」 |
| 解除锁定 | `page` | 提交 `cpelock` 页，`custom_freq=0`，小区字段不带 | 甲 | 生效：频段和小区都读回为空 |
| 解除锁定 | `route` | `earfcn_lock`，`action=0` | 甲 | 同上 |
| 网络制式 | `page` | 提交 `nradio/cellular/cpecfg` 页，`mode` 是 `auto`、`nsa`、`sa_only`、`lte`，其余字段原样带回（页面会清掉没带的开关） | 甲；乙的代码（没有 `nsa`） | 生效：`mode` 读回一致 |
| 网络制式 | `api` | `/api/net/net-mode` 代码 | 没有公开出处，留在最后 | 生效：这台路由器真有这套接口 |

- 路由器自己的锁小区写法会清掉锁频段。
- 等多久：每种写法最多读回 3 次，每次隔 2 秒。乙的客户端隔 1.5 秒或 2 秒查一次。

没有做的：

- 短信、接入点、切 SIM 卡：甲里有接口（`nradio/cellular/sms/*`、`nradio/cellular/apn/*`、`nradio/system/sim/mode`），属于新功能，另做。
- 型号和版本在概览页上的中文字样、重启请求的写法、流量计数什么时候清零：公开资料不够，等真机，保持原样。
- `/api/` 下 5G 单频段锁和解锁带 `scstype` 的写法：没有公开出处，没有加。

## 44. 中兴 zWRT：锁定之后的等待、读数、几种写法的写入（2026-12-24）

本节都依据公开资料，未在真机上验证。只取接口名、参数名、取值和应答格式，没有复制代码或测试数据。各仓库读于 2026-12-24。

**出处**

| 简称 | 链接与提交 | 许可证 |
|---|---|---|
| 面板 | [papatsonis/zte-advanced-router-panel-ng](https://github.com/papatsonis/zte-advanced-router-panel-ng/tree/a4b80258cb13) `a4b80258cb13` | AGPL-3.0 |
| MC7500 文档 | [OurKode/ZTE-MC7500](https://github.com/OurKode/ZTE-MC7500/tree/bd7495e69048) `bd7495e69048` | MIT |
| G5TS 记录 | [KevinTan2025/ZTE-G5TS](https://github.com/KevinTan2025/ZTE-G5TS/tree/126a87bf2477) `126a87bf2477` | MIT |
| MC7530CA 记录 | [maigougou/cellular-modem-monitor](https://github.com/maigougou/cellular-modem-monitor/tree/3af29c3db656) `3af29c3db656` | MIT |
| zte-cpe-rs（附 G5TS 网页脚本） | [1zun4/zte-cpe-rs](https://github.com/1zun4/zte-cpe-rs/tree/120336c80efb) `120336c80efb` | GPL-3.0 |
| G5TC 脚本 | [tpoechtrager/ZTE-Web-Script](https://github.com/tpoechtrager/ZTE-Web-Script/tree/3206010bb289) `3206010bb289` | 未声明 |
| G5 Max Pro 代码 | [Patryk-S-W/zte-g5-max-pro-snippet](https://github.com/Patryk-S-W/zte-g5-max-pro-snippet/tree/869bb0352500) `869bb0352500` | MIT |
| U60 Pro 方法清单 | [scoltzero/u60pro-devui-remix](https://github.com/scoltzero/u60pro-devui-remix/tree/c6ec497f1ff5) `c6ec497f1ff5` | MIT |
| zwrt-datad | [33333s/zwrt-datad](https://github.com/33333s/zwrt-datad/tree/059ebbbed701) `059ebbbed701` | MIT |
| open-u60-pro | [jesther-ai/open-u60-pro](https://github.com/jesther-ai/open-u60-pro/tree/5596b8dfe6dd) `5596b8dfe6dd` | MIT |

**读数和单一写法**

- **锁定之后什么时候核对**：面板的代码最多等 7 秒，MC7510 等 30 秒，锁完断一下连接是正常的。烽燧每秒读一次、共 8 次（MC7510 每 2 秒一次、共 16 次），读到新值就停。一次写入总共最多等 60 秒，留在 90 秒的会话里。
- **`get_device_info` 的 `deviceInfoList` 是字符串数组**：U60 Pro 的方法清单写明了类型，G5TS 的网页也用数组。MC8512 照旧发逗号串，因为它的遥测已在真机上验证，请求不改。
- **关移动数据**：`connect_mode` 为 0 时，带着它发 `enable: 0` 会被拒（状态 2，G5TS 记录，真机）。这时只发 `source_module`、`cid`、`enable`，和 G5TS 网页一样。
- **4G 辅载波的信号**：`ltecasig` 每行依次是 RSRP、RSRQ、SINR、RSSI，另有后面几列；第 1 行对应 `lteca` 的第 2 行，因为 `lteca` 第 1 行是主载波（面板，代码）。行数对不上，或 RSRP 不高于 -140 时，不给信号。
- **`lteca` 的 11 列写法**：只有 zwrt-datad 的说明提到，没有样本。列数本身能分清，所以每行都至少 11 列时按 `nrca` 的长格式读，其余照旧。MC8512 不用这两条，显示和以前一样。
- **制式的名字**：自动有 `WL_AND_5G`、`NETWORK_auto`（G5TS 记录）、`WL_AND_NSA`（MC7530CA 记录）、`AUTO_AND_5G`（MC7500 文档）；MC7500 另写 `ONLY_5G`、`ONLY_LTE`。`4G_AND_5G` 在 G5TS 记录里是「4G + 5G」，和 NSA（`LTE_AND_5G`）是两项，所以读成「5G + 4G」，不读成 NSA。
- **G5TS 锁 4G 小区**：zte-cpe-rs 说不能锁，G5TS 记录在 B05 真机上锁成过。只改了「支持的设备」里的说明，写入照旧。

**有几种写法的写入**

按顺序各发一次，读回来决定；都没成又变了样，就把原来的频段或制式写回一次。设备报告里，`applied` 是读回和要求一致，`refused` 是路由器拒绝且设置没变，`no_effect` 是路由器说收下了、等够时间后仍没变。报告里的错误码只收纯数字，所以 `ubus-2`、`rpc-32002` 这类不会出现，只看得到 `refused`。

| 写入 | 写法 | 发什么 | 出处 | 报告里出现时说明什么 |
|---|---|---|---|---|
| 5G 频段（SA） | `sa-list` | `nwinfo_set_sa_bandlock {nr5g_sa_band_lock:"78"}` | G5TS 网页；MC7500 文档（真机）；G5 Max Pro 代码 | `applied`：和 G5TS、MC7500 一类；`refused` / `no_effect`：没有这条，或这条不管用 |
| | `type-0` | `nwinfo_set_nrbandlock {nr5g_band:"78", nr5g_type:"0"}` | MC7530CA 记录（真机）；U60 Pro 的几个项目 | `applied`：和 U60 Pro、MC7530CA 一类；MC7500 的 `MC8830` 固件应是 `refused` |
| | `type-sa` | 同上，`nr5g_type:"SA"` | 面板（自称在 MC8512 等型号试过）；G5TC 脚本 | MC8512 先发这条。`applied`：证实面板的说法；`unknown`：读不清，或动到了单独的 NSA 频段，不再试别的 |
| 4G 频段 | `list` | `nwinfo_set_lte_ext_band {lte_band:"1,3"}` | 多数型号 | `applied`：`lte_band` 变成所选频段 |
| | `mask` | `nwinfo_set_gwl_bandlock {is_lte_band:"1", lte_band_mask:"5", is_gw_band:"0", gw_band_mask:"0"}`，十进制掩码，B64 以上不发 | G5TC 脚本；面板（MC8512 先试它） | `applied`：`lte_band_lock` 变成所选频段；MC7500 会拒绝 |
| 自动选网 | `resend-mode` | `nwinfo_set_netselect {net_select:当前制式原文}` | MC7530CA 记录、G5TS 记录（都是真机） | `applied`：`net_select_mode` 回到 `auto_select` |
| | `auto-select` | `nwinfo_set_netselect {net_select_mode:"auto_select"}` | open-u60-pro（自己注明没验证） | `applied`：重发制式不够，要这一条 |
| 制式：自动 | `wl-5g` / `network-auto` / `wl-nsa` / `auto-5g` | `net_select` 为 `WL_AND_5G` / `NETWORK_auto` / `WL_AND_NSA` / `AUTO_AND_5G` | 见上 | 路由器会原样存下发去的字，`applied` 只说明它收下了，不证明制式真的变了 |
| 制式：仅 5G、仅 4G | `mixed` / `upper` | `Only_5G`、`Only_LTE` / `ONLY_5G`、`ONLY_LTE` | MC7500 文档（大写） | 同上 |
| 锁小区，和只有一种名字的制式 | `plain` | 平常的写法 | - | 只在它被 `-32002` 拒绝后才出现在记录里 |
| 以上各项 | 名字加 `-zmode0` | 同一请求，加 `Z-Mode: 0` 和空的 `Z-Tag` | MC7530CA 记录（真机） | 只在不带头的写法被 `-32002` 拒绝、而设置还读得到时才发。`applied`：这台要带头 |

先发哪一种：5G 频段在 MC8512 上是 `type-sa`、`type-0`、`sa-list`；在 MC8520 / G5TS / MC7500 上先 `sa-list`；其余先 `type-0`。制式先发这个型号有记录的名字。上次成功的写法下次先发。MC8512 的制式和流量上限已在真机上验证，只发原来那一种。

**旧版与新版**：第 26 节引用的 MC7500 文档（提交 `5f71ad347051…`）有新版 [`bd7495e69048`](https://github.com/OurKode/ZTE-MC7500/tree/bd7495e69048)。新版针对 `MC8830` 固件撤回了掩码写法和 `nwinfo_set_nrbandlock`，网页用的是 `nwinfo_set_lte_ext_band` 和 `nwinfo_set_sa_bandlock`；字段含义（列表与掩码）不受影响，第 26 节的读法不用改。

**没有做的**

- NSA 频段锁（`nr5g_type:"1"`，读 `nr5g_nsa_band_lock`）和把 MC7500、MC7510、MC7520、MC7530CA、MC8532B、G5TC、G5 Max 加进型号表：留到后面。
- MC7500 改射频前的开发者登录：要再交一次密码，没有加。那台上带方法名的 `Z-Tag` 离开这次登录没有用，也没有加。
- [Kajkac/ZTE-MC-Home-assistant-repo](https://github.com/Kajkac/ZTE-MC-Home-assistant-repo/tree/d9a8a8a00b57) `d9a8a8a00b57`（GPL-3.0）用小写 `"sa"`，只有代码，型号是 G5 Ultra，没有给应答，没有加。
- MC8512 搜网为空、解锁后报不符：没有原始应答，等真机。

## 45. 华为其他型号：读数、`net-mode` 的回读、网络制式与锁小区的几种写法（2026-12-24）

以下全部依据公开资料，未在真机上验证。只取事实（接口、字段、取值），没有复制代码或测试数据。H168-383 发出的请求没有变。

| 改了什么 | 接口与字段 | 出处 | 还没确认的 |
| :--- | :--- | :--- | :--- |
| 纯数字的服务频段 | `device/signal` 的 `<band>3</band>`，没有 `bandInfo` | [d-donne/mifi-control](https://github.com/d-donne/mifi-control) `25a262856589`（MIT）；lteforum.at 帖子 huawei-band-tool.7970 第 20–22 页（2020-07-01，未注明许可证）；ispreview.co.uk 帖子 38203（2022-04-30，未注明）；[huawei-lte-api #105](https://github.com/Salamek/huawei-lte-api/issues/105)（LGPL-3.0）；[root-secyrity/routwatch](https://github.com/root-secyrity/routwatch) `781a2e9cbd22`（MIT） | 5G SA 下写什么没有公开抓包：不是 4G、频点也对不上时留空 |
| `net-mode` 答错误码、过一会儿才生效 | `POST net/net-mode` 答 `-1` / `100006`，再读 `net/net-mode` | routwatch（H122-373，`100006`，最多约 20 秒）；[Esi-Abolfazl/cpe-band-scan](https://github.com/Esi-Abolfazl/cpe-band-scan) `def669c23870`（未注明许可证，H155-381，`-1`）；[PlayFaster/ha-huawei-router-5g-monitor](https://github.com/PlayFaster/ha-huawei-router-5g-monitor) `797e6946b8ac`（Apache-2.0，H165-383，`-1`） | 其他型号要等多久 |
| 4G + 5G 同时在线时的 5G PCI | `device/signal` 的 `scc_pci`：`0x..` 或十进制，可为空 | huawei-lte-api #105；confusedbird.com 帖子 214（2022-12，未注明）；[ds1s1s1/Mawja](https://github.com/ds1s1s1/Mawja) `84c9cea41dec`（MIT，H155-383 的测试数据） | 有 4G 辅载波时它是不是 5G 的：与列出的 4G 辅载波相同就留空。H165-383 上它可能是 4G 辅载波的，不用 |
| 5G 频段由频点推出 | `nrearfcn`，按 3GPP TS 38.104 的频段表 | routwatch；[fanoso/Huawei-router-Hack](https://github.com/fanoso/Huawei-router-Hack) `1c60253c38ee`（未注明） | n77 与 n78 重叠，两个都写出来 |
| CQI 只收 0–15 | `cqi0`、`cqi1`、`nrcqi0`、`nrcqi1`；127、32639 表示没有 | lteforum.at；ispreview.co.uk 帖子 38203；huawei-lte-api #105；[EdouardVanbelle/huawei-e3372](https://github.com/EdouardVanbelle/huawei-e3372) `4061a4964a3c`（BSD-3-Clause） | — |
| 带 `>=`、`<=` 的信号值 | `rssi` 等 | [zinen/node-red-contrib-huawei-router #1](https://github.com/zinen/node-red-contrib-huawei-router/issues/1) `028f2406cb48`（MIT）；ispreview.co.uk 帖子 38203；Huawei-router-Hack | SINR、RSRQ 只在代码里见过 |
| 带宽 `1400KHz` | `dlbandwidth` 等 | [boychongzen18/Modem_Webui_Ori-End-Mod](https://github.com/boychongzen18/Modem_Webui_Ori-End-Mod) `57d852723e1e`（未注明） | 只有代码，没有抓包 |
| 电量百分比 | `monitoring/status` 的 `BatteryPercent` | mifi-control（真机应答）；[tombuildsstuff/huawei-e5573-mifi-sdk-go](https://github.com/tombuildsstuff/huawei-e5573-mifi-sdk-go) `ff5f992d560c`（没有许可证文件） | 有的型号只是格数乘 25 |
| `108005` 的意思 | 登录的会话过多 | [chanakalin/hilinkapi](https://github.com/chanakalin/hilinkapi) `a83632c1c6aa`（MIT）；[jinxo13/HuaweiB525Router](https://github.com/jinxo13/HuaweiB525Router) `579469969a2b`（MIT） | 只改文字，让位的做法不变 |
| 天线编号 3 是混合 | `device/antenna_set_type` | Modem_Webui_Ori-End-Mod；[icjvc/Router-Setup](https://github.com/icjvc/Router-Setup) `60df2a47890f`（未注明）；[routery.pl](https://routery.pl/?p=3673)（B535 菜单） | 只显示，不发 |
| B311-221、B312、B525s-65a、B618s-22d 的编号是 1 外置、2 内置 | 同上 | [alrescha79-cmd/huawei-manager-mobile](https://github.com/alrescha79-cmd/huawei-manager-mobile) `b532b2097e95`（MIT）；Router-Setup；[Renset/b311-221-chrome-extension](https://github.com/Renset/b311-221-chrome-extension) `08dd525531a2`（MIT）；[tpoechtrager/Huawei_Tool](https://github.com/tpoechtrager/Huawei_Tool) `d0b43af00aca`（GPL-3.0） | 其他型号照旧，靠 `antenna_type` 回读 |

### 网络制式的几种写法（报告 `networkOption` 的未验证型号）

默认按表中顺序；H122 开头的先发 `bands`。上次在这个型号上生效的排最前。

| 名字 | 发什么 | 出处 |
| :--- | :--- | :--- |
| `option` | `NetworkMode` 加 `networkOption`（`00`、`08`）或 `LTEBandOption`（`03`） | cpe-band-scan（H155-381，真机） |
| `bands` | `NetworkMode`、`NetworkBand`、`LTEBand`，频段照刚读到的发回 | routwatch（H122-373，真机） |
| `bands-option` | 上一种再加 `networkOption` | ha-huawei-router-5g-monitor（H165-383 的搜网页面） |

- `applied`：回读到的制式就是要的（`00` 看 `networkOption`，`03` 看 `LTEBandOption`，`08` 就是仅 5G）。
- `refused`：路由器答了错误码，15 秒内四次回读都和原来一样。
- `no_effect`：答了 OK 或没有应答，四次回读都和原来一样。
- 三种都没生效、制式却变了的，把原来的制式写回一次（`restore`）。频段读不到，或靠当前选项表达不了要的制式时，不发带频段的写法。
- 没有 `net_mode_list` 时，可选项取自 `net-mode-list` 的 `AccessList`：`00` 自动、`08` 仅 5G、`03` 仅 4G（出处：ha-huawei-router-5g-monitor）。

### 锁 4G 小区的第三种写法

| 名字 | 发什么 | 出处 |
| :--- | :--- | :--- |
| `decimal-both` | `lte_info` 同 `decimal`，后面加 `lock_mode` 0、内容为空的 `nr_info` | cpe-band-scan（H155-381 的管理页） |

排在 `mask`、`decimal` 之后，只在锁前读到 5G 一侧 `lock_mode` 为 0 时发：否则它会解掉 5G 的锁。结果的意思和另两种相同。单独记住（`lte-cell-lock`）。

### N5368X 的 `net/lock-freq`

按读到的应答选，不轮流试。出处：[saadsalam85/huawei-n5368x-tool](https://github.com/saadsalam85/huawei-n5368x-tool) `a982966de5aab085efa65a04fe88b432dbd5d97e`（MIT，固件 10.0.5.2(H1SP8C1228)）。字段 `Mode`、`Enable`（0 无、1 频点、2 小区）、`Freq`、`Band`、`CellId`（写 PCI），全 0 解除。它只用 `Mode` 0 锁 4G；`Mode` 其他取值的意思没有记录，所以不提供 5G，读到别的 `Mode` 锁着时也不覆盖。有锁时再锁会答 `100003`，所以先解除。这个项目在锁定后还会写 `net/lte-band-info` 重置频段，烽燧不做：那会改动用户自己的频段设置。

### 没有做的

- 不带 `all_bands` 的锁、7 列辅载波、8 列邻区、`N77/` 频段、5G SA 下的 `N` 加数字和 `0x` 的 `<pci>`：没有公开记录。
- 附近基站和辅载波的其他接口（`get_nbr_cell_info` 等）：没有公开记录。
- 用 `net/cell-info` 补小区 ID 和 TAC：没有找到 `device/signal` 缺这两项的型号，#71 上两个接口的区域码还对不上。

## 47. 中兴 goform：一项写入有几种写法时依次试（2026-12-24）

本节都依据公开资料，未在真机上验证。只取接口名、字段名、取值和应答格式，没有复制代码或测试数据。

**怎么试**：先读一次当前设置，再按顺序发。每种写法只发一次，发完读回，读到要的值就停，这种写法按型号记住，下次先发它。路由器拒绝、或接受了却没变化，才发下一种。改成了别的值，最后把原来的设置写回一次。发之前读不到设置的，只发原来那一种。

设备报告里每次尝试的含义：

- `applied`：读回来就是要的值，这台路由器认这种写法。
- `refused`：路由器回了 `failure`。签名错、写法不认识、值不对，回的都是它，单看这一条分不出是哪种。
- `no_effect`：路由器回了成功，设置没动。锁定类和接入点会多读两次，每次隔 1 秒。
- `differs`：设置变了，但不是要的值。`restore` 是把原来的设置写回去的那一次。

### 写入签名（第 1 行）

只在网页脚本没说明用哪种哈希时才有第二次。每次都重新取 `RD`。只有回 `failure`、而且读回没变，才换另一种。第一种就成功时不记写法。

| 写法 | 发什么 | 出处 | 报告里看到时 |
| --- | --- | --- | --- |
| `sha256` | `AD` 用 SHA-256（大写） | 上一节「写入签名用哪种哈希」列的 MC888 Pro、MC8020、F50、U30 Pro | `applied`：这台要 SHA-256。`refused` 之后 `md5` 是 `applied`：这台要 MD5 |
| `md5` | `AD` 用 MD5（小写） | 同一条列的 MC801A、MC7010、MU5001 | `applied`：这台要 MD5。两种都 `refused`：问题多半在写法或值，不在签名 |

登录、开发者选项登录、PIN、短信（发送、标为已读、删除）、USSD、搜网、重启、注销都只发一次。注销用已经确认的那种签名。

### MC888、MC889 锁 5G 频段（第 11 行）

读回 `nr5g_sa_band_lock`、`nr5g_nsa_band_lock` 等键。

| 写法 | 发什么 | 出处 | 报告里看到时 |
| --- | --- | --- | --- |
| `split` | `WAN_PERFORM_NR5G_SANSA_BAND_LOCK`，`nr5g_band_mask` 是十进制列表，`type=0`（SA）、`type=1`（NSA）各发一次，只写路由器自己列出的频段 | [Cerix/zte-advanced-router-panel](https://github.com/Cerix/zte-advanced-router-panel/tree/c7358aabf628) `c7358aabf628`（MIT）、[nazriel/zetapp](https://github.com/nazriel/zetapp/tree/de32d61d208f) `de32d61d208f`（MIT，MC889，只见 `type=1`）、[papatsonis/zte-advanced-router-panel-ng](https://github.com/papatsonis/zte-advanced-router-panel-ng/tree/a4b80258cb13) `a4b80258cb13`（AGPL-3.0），都是代码 | `applied`：SA、NSA 分开锁。`refused`：两次里至少一次被拒。`no_effect`：接受了没生效 |
| `list` | `WAN_PERFORM_NR5G_BAND_LOCK`，`nr5g_band_mask` 一个列表 | [tpoechtrager/ZTE-Web-Script](https://github.com/tpoechtrager/ZTE-Web-Script/tree/3206010bb289) `3206010bb289`（未声明许可证）；zte-advanced-router-panel-ng 也退到这一种 | `applied`：一个列表管两种 |
| `merge`（只有 MC888、MC8830） | `WAN_PERFORM_NR5G_BAND_LOCK_MERGE`，烽燧原来的写法 | 没有可引用的公开出处，所以排最后 | `applied`：原来的写法是对的 |

### MC888 锁 5G 小区（第 12 行）

读回 `nr5g_cell_lock` 和 `Z5g_lockcell_*`。存进去了就算，路由器可能要重启才换过去。

| 写法 | 发什么 | 出处 | 报告里看到时 |
| --- | --- | --- | --- |
| `packed` | `NR5G_LOCK_CELL_SET`，`nr5g_cell_lock=PCI,频点,频段,间隔`；解除是 `0,0,0,0` | ZTE-Web-Script（同上）、Cerix/zte-advanced-router-panel（同上）、[Paflis/zte-5g-ultimate-dashboard](https://github.com/Paflis/zte-5g-ultimate-dashboard/tree/b25e08101837) `b25e08101837`（MIT），都是代码 | `applied`：公开工具的写法对 |
| `fields` | 同一条指令，`Z5g_lockcell_pci`、`_arfcn`、`_band`、`_scs`，烽燧原来的写法 | 没有可引用的公开出处 | `applied`：原来的写法是对的 |

### 锁 4G 频段（第 14、15、17 行）

读回 `lte_band_lock`。

| 写法 | 发什么 | 出处 | 报告里看到时 |
| --- | --- | --- | --- |
| `network` | `SET_NETWORK_BAND_LOCK`，`lte_band_lock=0x…`；3G 字段只在读到 `0x…` 时原样带回。MF79U 一类和 F30A 先发，MC8020 后发 | [fildunsky/luci-app-5gmodem](https://github.com/fildunsky/luci-app-5gmodem/tree/1acf49604f3d) `1acf49604f3d`（仓库内有 GPL-3.0 许可证文件）、[riuzenn/zte-4g-portable-wifi-advanced-webui](https://github.com/riuzenn/zte-4g-portable-wifi-advanced-webui/tree/2d4003d8eef9) `2d4003d8eef9`（MIT，F30A Pro）、[ghani-cloud/WingleManager](https://github.com/ghani-cloud/WingleManager/tree/11cd1b6f7cf7) `11cd1b6f7cf7`（未声明许可证），都是代码 | `applied`：棒子的写法对 |
| `select` | `BAND_SELECT`。MC8020 先发，棒子和 MF289F 后发 | [altmeme/Zte-Mc8020-js](https://github.com/altmeme/Zte-Mc8020-js/tree/3a3897fa0636) `3a3897fa0636`（MC8020 网页脚本，未声明许可证）；用在棒子和 MF289F 上没有公开出处，是烽燧原来的写法 | 在棒子上 `applied`：原来的写法也行 |
| `lte`（MF289F） | `SET_LTE_BAND_LOCK`，`lte_band_lock=0x…`；解除写 `0x20880800C5` | [1zun4/zte-cpe-rs](https://github.com/1zun4/zte-cpe-rs/tree/120336c80efb) `120336c80efb`（GPL-3.0），指令和值的格式都只来自代码 | `applied`：指令和格式都对 |
| `list`（走 goform 的 MC8512、U60 Pro 一组） | `LTE_BAND_LOCK`，十进制列表 | 上一节 F50 一组的出处；用在这一组上是类推 | `applied`：这组也用列表 |
| `mask`（同一组） | `LTE_BAND_LOCK`，不带 `0x` 的十六进制，烽燧原来的写法 | 没有可引用的公开出处 | `applied`：原来的写法是对的 |

最后这一组先看读到的值：有逗号是列表，带字母或 `0x`、或者长得不像频段号的是掩码，这时只发对应的一种。只有几位数字、分不清时，锁几个频段先发列表再发掩码；只锁一个频段时两种读回来一样，照旧只发掩码。

### 数据漫游、接入点、流量上限（第 16 行）

出处都是 [PlayFaster/ha-zte-router-5g-monitor](https://github.com/PlayFaster/ha-zte-router-5g-monitor/tree/35535d06c1ea) `35535d06c1ea`（Apache-2.0）的 `docs/zte_how_to_access.md` 和 `docs/changelog_local.md`，来自 MC7010 和 MC888 Pro 两台的网页，以及在真机上的部分尝试。它的结论是：两台的差别只在名字前面多一段 `flux_`、`apn_` 或 `dial_`。

| 写入 | 写法 | 发什么 | 报告里看到时 |
| --- | --- | --- | --- |
| 漫游 `SET_CONNECTION_MODE` | `plain` | `roam_setting_option`，连同读到的拨号方式 | `applied`：用通常的名字 |
| | `dial` | `dial_roam_setting_option`；路由器只在这个名字下有值时先发 | `applied`：用 MC888 Pro 的名字 |
| 接入点 `APN_PROC_EX` | `bare`（只用于自动） | 只有 `apn_mode=auto` | `no_effect` 之后 `plain` 是 `applied`：自动也要带全字段 |
| | `plain` | `pdp_type`、`pdp_select`、`wan_dial`、`wan_apn` 等；手动是先 `save` 再 `set_default` | `applied`：用通常的名字 |
| | `prefixed` | 同样的字段加 `apn_` | `applied`：用 MC888 Pro 的名字 |
| 流量上限 `DATA_LIMIT_SETTING` | `whole` | 开关、单位、大小、提醒比例、自动清零、清零日六个一起，清零的两个原样写回；路由器有 `flux_limited_disconnect` 时也带上 | `applied`：要六个一起 |
| | `short` | 只带要改的字段，烽燧原来的写法 | `applied`：不用带全 |

流量上限的字段名跟着路由器读回的名字走。接入点改动期间连接是断开的，不管结果如何，最后都会再连上一次。`apn_` 开头的鉴权和 IPv6 字段只见过读取；用户名和密码没有见过别的名字，照原名发。

### 登录开关为 `1`（第 10 行，只有一种写法）

密码改为 SHA-256（密码的 Base64 文本），大写。出处是两份网页脚本：Zte-Mc8020-js（同上），以及 [nowhere1975/f50-dashboard](https://github.com/nowhere1975/f50-dashboard/tree/7dfb96560094) `7dfb96560094`（MIT，`docs/PROTOCOL.md` 第 4 节）。没有见过开关真是 `1` 的路由器。它代替原来的写法，发密码前就定好，只发一次，被拒就按原来的办法停下。

### 读取

MC8020 的 PCI 和小区号仍按十六进制读。按十六进制超出范围、按十进制在范围内时，才按十进制读。这只是从数值范围判断的，没有公开出处。两种都在范围内的分不清，照旧。

### 没有做的

- MC8020 的 5G 小区锁定：公开资料里没有别的写法，仍发 `CELL_LOCK`。
- MF289F 的锁小区、MF286 系列：没有可引用的记录，照旧。
- ZXIC 固件（`/reqproc/`，第 22 行）：没有任何记录，没有加写法。
- 开发者选项登录用到更多型号：MC889 系列后来做了，见第 53 节。

## 48. OpenWrt 模组：几种写法的写入与 EC2x 的网络制式（2026-12-24）

本节都依据公开资料，未在真机上验证。只取事实（指令、字段顺序、编号、取值），没有复制代码或测试数据。接着第 40 节，出处编号相同，新增的写在最后。

一次写入先读原值，再按下面的顺序发。模组答 `ERROR` 算被拒。回读没变才换下一种。变成了别的值，就停下来把原值写回一次（报告里叫 `restore`）。生效的那一种下次先发。一种写法只发给记录里有它的型号。

### `AT+GTACT`（锁频段、网络制式）

指令是 `AT+GTACT=<制式>,<优先一>,<优先二>,<频段…>`。下表的 3G、4G、5G 指各自的频段编号。

| 写法 | 发什么 | 给哪些型号 | 出处 |
| :--- | :--- | :--- | :--- |
| `with-3g` | `20,6,3,<3G>,<4G>,<5G>`；4G + 3G 时是 `4,3,3,<3G>,<4G>` | FM350，先发 | F11、F12（真机记录） |
| `prefer-4g` | `2,3,3,<4G>` | FM350 只用 4G 时，先发 | F11、F12 |
| `no-preference` | `<制式>,,,<频段>` | FM160、FM190、FG190、FG131、FG370 先发；FM150、FM650 只有一种制式（`2`、`14`）时后发 | F3（FM190、FG190、FG131、FG370）；C5（FM160，只有代码里的说明）；C1（FM150、FM650，只有代码） |
| `prefer-5g` | `<制式>,6,3,<3G>,<4G>,<5G>` | FM150、FM650 在制式 `17`、`20` 下，后发 | C1、C5（只有代码） |
| `as-read` | 优先项照模组报的原样写回 | 所有型号。没列在上面的型号只有这一种，只发一次，报告里不列写法 | F1、F2、F3 |

- `applied`：回读到的制式和频段就是要的。
- `refused`：模组答了错误，回读和原来一样。FM350 上 `as-read` 在制式 `17` 下被拒，和 F11、F12 的记录一致。
- `no_effect`：模组答了 OK，回读和原来一样。
- `differs`：变成了别的值，烽燧接着写回原值。
- `unknown`：读不回来，或锁「全部频段」时模组没报自己有哪些频段，核对不了。不再换写法，也不写回。

读取和等待：

- FM350 改完要 20 到 30 秒重新注册（F12）：模组答了 OK 的写法最多等 30 秒（每 5 秒读一次，读 7 次），答 `ERROR` 的等 15 秒（读 4 次），以防它照样执行。每次回读最多等 5 秒，模组重新注册时 AT 口不答也不会把会话耗光。答了 OK 却 30 秒都没生效的，剩下的时间只够写回，不再发第二种写法；被拒的那种之后第二种照发。只有一种写法的写入和「全部频段」的解锁同样等 30 秒。其他型号的手册说立刻生效，只读一次。
- FM350 报的 3G 频段是空的，就用 `AT+GTACT=?` 列出的。那里也没有，就不发 `with-3g`。
- 制式 `17` 和 `20` 在 FM350 上都算自动：能发成功的写法用的是 `20`。其他型号的 `20` 照旧显示未知。
- 3G 频段只在含 3G 的制式里写回，`with-3g` 和 `prefer-5g` 照出处写。

### `AT+GTCELLLOCK`（锁 5G 小区）

指令是 `AT+GTCELLLOCK=1,1,0,<频点>,<PCI>`，后面可以再有 `<子载波间隔>,<频段>`。

| 写法 | 发什么 | 给哪些型号 | 出处 |
| :--- | :--- | :--- | :--- |
| `pair` | 只有频点和 PCI | FM6xx 只有这一种；FG650、FG360、FG370 先发 | F2；F3（联发科平台不支持后两项） |
| `plain-band` | 后面加间隔编号、频段号（`78`） | FG360、FG370，第二 | C4、C5（只有代码） |
| `coded-band` | 后面加间隔编号、模组的频段编号（`5078`） | 其他型号只有这一种；FG650、FG360、FG370 最后 | F3、C8 |

- `applied`：回读到的频点和 PCI 就是要的；应答里有频段和间隔时，也要一致。
- `refused`：模组答了错误，锁定没变。
- `no_effect`：模组答了 OK，锁定没变。F3 说这条设置要重启模组才生效，所以也可能是还没生效。烽燧不替用户重启。
- 锁前读不出原来的锁定时，只发 `coded-band` 一次，和以前一样。
- 原来锁着几个小区时，不写回：一条指令写不回几个。
- FG360 归在 FG370 一起（都是联发科平台），这一点是推断。

### EC2x、EG2x、EG9x、EM05 的网络制式

`AT+QCFG="nwscanmode",<值>,1`，末项 `1` 是立刻生效。查询答 `+QCFG: "nwscanmode",<值>`。出处：Q16 第 5.2 节，Q9 第 6.13 节的例子也用它。只有一种写法，发一次，再回读。

- `0` 自动，`3` 仅 4G，`2` 仅 3G。其他值（仅 2G、TD-SCDMA、CDMA 等）不提供，读到时制式留空。
- 解除全部锁定时，只有读到仅 4G 才改回自动。仅 3G、仅 2G 不动。
- 这些模组没有 5G，要 5G 制式的，不发任何东西就拒绝。

### FM350 的信噪比

同一个字段，F1 说是编号，C2、C9 的应答是 dB。应答的列数和格式一样，只能看数值：只有一种读法落在合理范围里才显示，两种都说得通就留空。

- 5G：按编号是 / 2 − 23，按 dB 是原值。
- 4G：编号每格 0.5 dB，按 dB 是原值。C2 说有的固件在 4G 上报的值本来就不对，这种值也可能碰巧落进范围。

### 没有做的

- 锁小区何时生效：各手册不一致。加重启的写法不在考虑之内，没有别的写法。
- 移远当前 4G 小区的 SINR（0 到 30）：应答分不出是哪种单位，照旧。
- 解锁时的 `AT+GTACT`：照旧只发一次。
- FM350 仅 5G 独立组网：只有 `as-read` 有记录。

### 出处

| 编号 | 资料 | 提交与许可证 |
| :--- | :--- | :--- |
| Q16 | [EC2x / EG2x / EG9x / EM05 QCFG 手册 V1.6](https://dl.photonicat.com/pdfs/4G-EM05/)，2026-04-27 | |
| C1 | [FUjr/QModem](https://github.com/FUjr/QModem) | `cf4185da37`，MPL-2.0（GitHub 没有识别出来） |
| C5 | [tcpqueue/immortalwrt-openfi6c-25.12](https://github.com/tcpqueue/immortalwrt-openfi6c-25.12) | `6c579e09ef`，GitHub 没有识别出许可证 |
| C8 | [nokia-steward/moler](https://github.com/nokia-steward/moler) | `a2127ba9ef`，BSD-3-Clause |

## 49. 通则康威：锁 5G 小区、写入令牌与网络制式的几种写法（2026-12-24）

接着第 38 节。**都没有在真机上验证。** 只取事实（命令号、字段名、取值），没有复制代码或测试数据。除了写明「没有公开出处」的，依据都是公开资料。

写入记录里各个结果的通用意思：`applied` 是回读看到生效了；`refused` 是路由器答了拒绝；`no_effect` 是没有拒绝，但设置没变；`differs` 是设置变成了别的；`restore` 是把写入前的设置写回去。

**锁 5G 小区**（`160`，`subcmd` 1，回读 `160`）

| 写法 | 发什么 | 出处 | 报告里看到它时 |
| :--- | :--- | :--- | :--- |
| `plain` | `nr_lock_sw`、`nr_lock_freq`、`nr_lock_pci` | 没有可引用的公开出处，是烽燧原来的写法 | `applied`：这个型号不用带频段。`refused` / `no_effect`：看后面两种 |
| `band` | 再加 `nr_lock_cell_band`，纯数字，不带 `n` | zlt-x28 `lib/models/cell_lock_5g.dart`、`docs/API.md`；celldeck `domain/BandLockCodec.kt`（S200） | `applied`：要带频段，以后可以按型号先发它。`refused` / `no_effect`：还缺别的字段，或者不是写法的问题 |
| `band-scs` | 再加 `nr_lock_scs`：目标就是路由器当前的小区时，填 `160` 里 `current_scs_5g` 报的编号，否则留空 | celldeck `domain/BandLockCodec.kt`（S200 固件 8.1，只有这一处） | `applied`：要带子载波间隔。`refused` / `no_effect`：三种都不对，要看路由器管理页自己发什么 |

- 先后：`160` 里有 `nr_lock_scs` 就先发 `band-scs`；有 `nr_lock_cell_band`，或者型号是 X28 PRO、S200，就先发 `band`；其余先发 `plain`。型号名怎么写没有 X28 PRO 的原始应答可以对，按常见写法认，认不出就看字段。
- 回读：开关、频点、PCI 都对，`lock_5g_flag` 不是 `-1`；路由器报了频段的，频段也要对。
- 解锁：同一种写法，字段全部留空。`160` 里有频段字段，或者记得上次是带频段的写法锁上的，才会有第二种。解锁不会把锁写回去。
- 锁之前读不到 `160` 的，只发 `plain`。
- 三种都没锁上、路由器却存下了一个失败的锁（`-1`）时，会写回锁之前的样子。

**写入令牌**（`233` 给了令牌的路由器不走这里，和以前一样只发一次）

| 写法 | 发什么 | 出处 | 报告里看到它时 |
| :--- | :--- | :--- | :--- |
| `no-token` | `token` 为空 | 烽燧原来的写法 | `applied`：这个固件不查令牌。`refused`：很可能要令牌 |
| `token-232` | `token` 为 `232` 新给的，每次写入前现要一个 | 未经真机验证，没有公开出处。相近的公开记录只有 rezo（X31C）：写入带的是登录时 `232` 给的那一个，不是新要的 | `applied`：令牌要从 `232` 拿。`refused` / `no_effect`：令牌另有来源，或者不是令牌的问题 |

- 用在锁频段、锁小区、解锁、网络制式、移动数据。重启、发短信、USSD 不换，仍然只发一次、令牌为空。
- 和锁 5G 小区、网络制式的几种写法同时出现时，名字连在一起，比如 `band-token-232`。
- 「令牌只能用一次」见 X28Pro-Panel `ModemClient.kt`，所以每次都重新要。

**网络制式**（只在 `218` 和 `256` 都显示制式时才有两种）

| 写法 | 发什么 | 出处 | 报告里看到它时 |
| :--- | :--- | :--- | :--- |
| `code-256` | `256`，`networkMode` 十六进制 | 第 38 节；X31C 另见 rezo `box_client.py` | `applied`：制式在 `256` |
| `pair-218` | `218`，`networkMode` 和 `mode5g`，十进制 | 烽燧原来的写法 | `applied`：`218` 改了，`256` 也跟着显示要的制式。只有 `218` 变、`256` 没跟上的记「未知」，不记住写法 |

- 怎样判断：`218` 里是认得的一对值，又没有载波聚合、飞行模式这些开关，就是 `218`，不再问 `256`，也只有一种写法。否则去读 `256`：读到制式就以它为准；`218` 也有 `mode5g` 的，才把 `218` 当第二种。
- 依据：X28 PRO 和 X31C 的 `218` 是拨号、飞行模式、载波聚合那一页，X31C 的这一页还带制式，而两台的客户端都写 `256`（ModemBar、ZLT-X28-Pro、zlt-x28 `lib/models/network_set_mode.dart`、rezo `docs/api-reference.html`）。
- 同一个命令上从不换记法。每一处各自回读、各自写回。
- 判定：两处都显示制式时，两处都读成要的制式才算一致，两处都不是才算不一致，一处是一处不是记「未知」，也不记住写法。没有记录说明这类路由器两处怎么联动，分不清它按哪一处走。`218` 本来就读着是要的制式时，不算 `pair-218` 生效的证据。`256` 被改成第三个值、`218` 又生效时不把 `256` 写回去：两处可能是联动的，写回可能把刚生效的改掉。

**权限不够**：应答是 `LIMITED_ACCESS` 或 `NO_PERMISSION` 时不试别的写法；前面的写法改动过的设置先写回一次，再报错。后一个词见 celldeck `net/ZltProtocol.kt`。

**读数**：`205`、`207` 答 `Parameters of the CMD can't identify` 时，改读 `1002`、`1001`，字段名相同。S200 见 celldeck `model/RouterCommands.kt`、`model/RouterModel.kt`；X31C 见 rezo `box_client.py`。其他原因的失败不改读。

**重启**：发出 `6` 之后连接断了（`ECONNRESET`、`UND_ERR_SOCKET`）或一直没有应答，算已发出，由之后的轮询看有没有真的重启，绝不再发。连不上（比如 `ECONNREFUSED`）仍然报错。这一条是对第 38 节「重启成功时什么都不回」的补充，断开连接本身没有公开记录。

**等待**：这几项设置没有公开记录说要等几秒才读得到，所以不等。一次写入最多三种写法乘两种令牌，加一次写回；连同写回，从会话开始算最多 70 秒（一次会话里先锁频段再设制式时共用这 70 秒），时间不够就不再发下一种，留给写回。拿不到 `232` 令牌的那一轮什么都没发，不进记录。

| 项目 | 提交 | 许可证 |
| :--- | :--- | :--- |
| [mattDev0/celldeck](https://github.com/mattDev0/celldeck) | `10727e4a90` | MIT |
| [ARASHz4/zlt-x28](https://github.com/ARASHz4/zlt-x28) | `69ee87330a` | 没有写明 |
| [aabichou/rezo](https://github.com/aabichou/rezo) | `b2e6c2264e` | MIT |
| [AbadanVpn/X28Pro-Panel](https://github.com/AbadanVpn/X28Pro-Panel) | `f30e108156` | 没有写明 |
| [Ariiima/ZLT-X28-Pro](https://github.com/Ariiima/ZLT-X28-Pro) | `42f9fdcf31` | MIT |
| [SajjadSamaei/ModemBar](https://github.com/SajjadSamaei/ModemBar) | `a38f0ca138` | MIT |

**没做的**：

- 登录时 `232` 给的那个令牌接着用于写入（rezo 的写法）：烽燧用的是新要的，没有把登录的那个留下来。
- 锁 4G 小区带 `bandValue`、网络制式带 `redCap`（S200 固件 8.1）；用 UUID 当命令号的固件；S200 的附近基站（`1004`）和移动数据读取（`1021`）。
- 锁频段以后要不要重启才生效：没有第二种写法，等真机。

## 50. 品速：产品名、固件版本与重拨（2026-12-24）

依据公开资料，未在真机上验证。只取事实，没有复制代码或测试数据。

| 项目 | 接口与字段 | 公开资料怎么说 | 出处 |
| :--- | :--- | :--- | :--- |
| 产品名、固件版本 | 登录后的 `/action/get_mgdb_params`，键 `device_product_name`、`device_software_version` | NC03 的客户端把这两个键和信号、联网状态放在同一次请求里读，值是文字，在 `data` 里 | [appmocca/PocketPulse-NC03](https://github.com/appmocca/PocketPulse-NC03)（`Sources/PocketPulse/Core/NC03Client.swift`），提交 `1124ecbddf`，MIT |
| 重拨 | `/action/dialup_set_dataswitch`，`dialup_dataswitch` 先 `off` 再 `on` | 同一个客户端的「重拨」就是这两次写入，中间等 2.5 秒。没有查到专门的重拨指令 | 同上（`Sources/PocketPulse/PocketPulseApp.swift`），同一提交，MIT |

- 产品名免登录也能读（`/goform/get_mgdb_params`，另见 [mejmo/hass-flybox-component](https://github.com/mejmo/hass-flybox-component)，提交 `e9e38c86d2`，MIT）。烽燧不用这条，登录后的轮询里已经有了。
- 这两个键排在轮询那一次请求的最后一组。路由器拒绝整张清单时，先去掉这一组再问，再不行才去掉状态那一组：读不到名字不会丢掉联网状态和电量。
- 烽燧仍按「Pinsu」记写入开关和实测登记，不改用产品名：已经关掉的写入不会因为名字变了又打开。产品名和固件版本只用于显示（首页、「烽燧设置 → 设备」、设备报告），不参与「是不是已验证的固件」的判断。
- 重拨走各品牌共用的「先断开再连上」。烽燧不固定等 2.5 秒：路由器报告联网状态时等它变成断开（有上限），不报告时读完开关就发「打开」。这次会话发过「关」之后，发「开」之前不再读开关：中间读不到时也不能让路由器停在断网状态。

**没做的**：`device_hardware_version` 也有记录，这次没有读。

**还不清楚的**：R200、R200C、R100 报不报告这两个键，有没有移动数据开关；关和开之间不等 2.5 秒在真机上够不够。

## 51. 烽火 Pro 系列：锁频段、锁小区、网络制式、飞行模式与联网状态（2026-12-24）

依据公开资料，未在真机上验证。只取节点名、字段名、取值和应答格式，没有复制代码或测试数据。**没有一份公开资料给出这些写入在某台路由器上写前写后的对比。**

节点都在 `/fh_api/tmp/FHAPIS` 上读写。下面 `NS` 是 `X_FH_MobileNetwork.NetworkSettings`，`LC` 是 `X_FH_MobileNetwork.LockCellList`。

| 项目 | 接口与写法 | 回读 | 出处 |
| :--- | :--- | :--- | :--- |
| 锁频段 | `set_value_by_xmlnode` 一次写三个节点：`NS.LockBandEnable`、`NS.LTELockBAND`、`NS.NRLockBAND`；频段是逗号分隔的十进制数字，不带字母。解锁只把开关写成 `0`，列表留着 | `get_value_by_xmlnode` 读这三个节点 | viacairn 的 LG6851F 客户端（固件 `RP0112`）、0dayfa/FiberHome-Manager、ronglongliu/cpe-control-lan（LG6121F `RP0108`，写入它自己没测） |
| 锁小区 | `LC.LockEnable` 写 `0`，`del_xmlnode` 从后往前删旧行，`add_set_xmlnode` 往 `LC.LockCell.` 加一行（`act`、`arfcn`、`pci`），再把 `LC.LockEnable` 写 `1`。行里的数字有两种写法：都写成文字，或者频点和 PCI 写成数字 | `get_value_by_xmlnode` 读开关，`get_xml_childnode_value` 读行 | 文字：viacairn。数字：0dayfa（它说是照路由器页面自己的调用写的） |
| 网络制式 | `set_value_by_xmlnode` 一次写 `NS.NetworkMode` 和 `NS.ENDC` 两个节点，取值和第一代一样（自动 3/3、仅 SA 2/1、NSA 3/2、仅 4G 0/1） | `get_value_by_xmlnode` 读这两个节点 | 0dayfa；ronglongliu 在 LG6121F 上列的取值相同 |
| 飞行模式 | `set_single_by_xmlnode` 写 `NS.airplan_on`（路由器原本的拼法），`1` 开、`0` 关 | `get_value_by_xmlnode` 读这个节点；每次轮询也读它 | viacairn、0dayfa；ronglongliu（LG6121F，写入它自己没测） |
| 联网状态 | `WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.ConnectionStatus`（蜂窝那一路）和 `DeviceInfo.X_FH_CurrentWANDevice`（现在走哪一路） | 跟着轮询读 | `ConnectionStatus`：viacairn（节点名前面带 `InternetGatewayDevice.`）、0dayfa（不带，烽燧用这一种）。`X_FH_CurrentWANDevice`：viacairn。这台路由器上公开记录里只见过 `Connected` 和 `Unconfigured` 两个词，其余的词取自 [Broadband Forum TR-098](https://www.broadband-forum.org/pdfs/tr-098-1-2-0.pdf) 对 `ConnectionStatus` 的定义 |

项目的地址、提交号和许可证见第 42 节的表（同一批项目，同一批提交）。

烽燧的做法：

- **锁小区两种写法依次发，回读为准。** 公开记录在「文字还是数字」上各执一词，也没有哪一份写明路由器对它不认的写法会怎样应答，所以应答不当依据：先发文字的，读回表里没有这个小区再发数字的；两种都没生效，把原来的表写回去一次，照实报不一致。哪种生效了会记住，下次先发。加完行、开开关之前先读一次表：表里没有这一行就不开开关，免得锁在一张空表上。锁一个小区会换掉路由器表里原有的全部小区。
- **频段和小区不能同时锁。** 页面自己是这样的，烽燧在发出之前就拒绝，和第一代一样。
- **锁频段一次请求写完两种网络的列表。** 没选的那一种，按锁之前读到的原样发回去。
- **网络制式两个节点一起写。** 只写一个，另一个会停在原来的值上。写之前在同一会话里读到的制式交给断网回退用。
- **飞行模式不自动改回。** 打开飞行模式是主人有意断网。
- **联网状态只认 TR-098 的那几个词。** `Connected` 是已联网；`Unconfigured`、`Connecting`、`Authenticating`、`PendingDisconnect`、`Disconnecting`（连同标准里拼错的 `Disconneting`）、`Disconnected` 是没联网；别的词、读不到、或者现在走网线那一路时算未知。

**没做的**：发短信和删除短信；重启（公开记录里的 `do_cmd_web` 写法针对的是 LG6121F）；附近的基站；仅 3G 的制式；往表里加第二个候选小区（表本身放得下多行）；签约速率（AMBR）：烽燧的快照里还没有放它的地方。只用 `set_single_by_xmlnode` 逐个节点写频段的那种写法（Hdyos123 的 LG6121F 客户端）没有排进来：它针对的是另一个型号。

**已知的限制**：改制式之前路由器停在「仅 3G」或「5G 优先加 SA」上时，烽燧写不回这两种，所以断网后不会自动改回。

**还不清楚的**：LG6851F 以外的 Pro 机型节点名是否相同；联网状态的节点要不要带 `InternetGatewayDevice.` 前缀（要的话读数是空的，断网回退不会动手）；锁之后要不要等更久才显示（现在是 800 毫秒后再读一次）；`ENDC` 在各固件上的取值是否一致。

## 52. 设备报告里的应答结构（`answers`）（2026-12-24）

这一项没有用到任何新的接口资料：记的是各驱动本来就发的读取，接口出处见各品牌自己的小节。

- 为什么做：同一个读数在不同固件上写法不同（带不带负号、有没有单位、列表有几列、频段锁是掩码还是列表、内层是对象还是一段 JSON 文字），公开资料互相对不上，只能看真机的应答。`answers` 只写结构，报告人贴一份报告就够了，不用自己抓包和脱敏。
- 每个品牌记哪些读取，由驱动里的名单决定（各驱动的 `SHOWN…`、`reading()` 或读取时给的名字）。名单以外的一律不记。
- 能说明的：字段有没有、几列、几位数、正负号、小数位、单位、十六进制还是列表。说明不了的：换算刻度（要同一时刻的数值）、文字是哪个词、写入是否真的生效。
- 状态：按公开资料实现，还没有在真机上验证过。

## 53. 中兴 goform：MC889 锁定前也打开开发者选项（2026-12-24）

依据公开资料，未在真机上验证。只取事实，没有复制代码。

**发什么**：`DEVELOPER_OPTION_LOGIN`，带 `password`（重新取一次 `LD`，算法和这次登录一样）和 `AD`。路由器回 `0` 是接受，`3` 是拒绝。

**出处**：

- [tpoechtrager/ZTE-CLI-Tool](https://github.com/tpoechtrager/ZTE-CLI-Tool/tree/87d2e4694f4a) `87d2e4694f4a`（GPL-2.0），`ZTE-CLI-Tool/Service/ZteClient.cs`：`wa_inner_version` 里有 `MC888` 或 `MC889` 时，普通登录成功后再发一次开发者选项登录，密码相同，带 `AD`。这是代码，没有附真机应答。
- [papatsonis/zte-advanced-router-panel-ng](https://github.com/papatsonis/zte-advanced-router-panel-ng/tree/a4b80258cb13) `a4b80258cb13`（AGPL-3.0），`zte-advanced-panel-ng-lite.user.js`：同一条指令，`0` 是接受，`3` 是拒绝。它说有些固件锁频段、锁小区要先做这一步，没有点名 MC889。

点名 MC889 的公开来源只有第一份。

**范围**：MC889、MC889 Pro、MC889A Pro 加上；MC801A、MC7010 等标准组不加。两份来源都没有单独写 MC889 Pro 和 MC889A Pro，是按型号名里有 `MC889` 归进来的。

**没有改的**：MC8020 照旧发，虽然它自己的网页脚本里没有这一项（[altmeme/Zte-Mc8020-js](https://github.com/altmeme/Zte-Mc8020-js/tree/3a3897fa0636) `3a3897fa0636`，未声明许可证）。硬件版本里有 `3351` 的（V50）也照旧发。

**被拒之后**：开发者选项登录这次会话不再发，也不算一次密码错误；锁定照常发一次，结果以路由器对锁定的应答和回读为准。路由器会不会把一次被拒的开发者选项登录算进它自己的登录锁定次数，公开资料里没有写。

**还不清楚的**：型号只写在固件版本号里的 MC889 认不认得出（烽燧按硬件版本和型号名认）；MC889 Pro、MC889A Pro 是不是同样需要这一步。

## 54. 鲲鹏无限 NROS 2：短信、SIM 卡切换、接入点（2026-12-24）

依据公开资料，未在真机上验证。

只取事实（路径、字段、取值），没有复制代码、测试或样本。路径都在 `/cgi-bin/luci/` 下。`<接口>` 是运行状态里 `cpe[].name` 报的模组名（C2000 Max 是 `cpe`，C2000 Pro 是 `wan0`）。

| 编号 | 来源 | 机型与固件 | 许可证 |
| :--- | :--- | :--- | :--- |
| A | [561410590/ssh-nradio-plugin-installer](https://github.com/561410590/ssh-nradio-plugin-installer/tree/a2baa6f78cdf614a1b8b03ab0ede6a397263e1b6)，提交 `a2baa6f78cdf614a1b8b03ab0ede6a397263e1b6`，里面收有路由器自己的页面和处理程序 | C2000 MAX，NROS 2.1.7.n0.c1 | 仓库 MIT；路由器文件的版权属于 NRadio |
| B | [afiradavizaa-hub/nradio-c2000-pro-manager](https://github.com/afiradavizaa-hub/nradio-c2000-pro-manager/tree/5d4e1ef5bb)，提交 `5d4e1ef5bb` | C2000 Pro，NROS 2.2.5.0.1 | 没有写明 |

| 项目 | 接口与字段 | 资料怎么说，烽燧怎么做 | 出处 |
| :--- | :--- | :--- | :--- |
| 型号与版本 | `nradio/system/overview` | 标签和值在两个格子里。取设备面板的前两个值，不看标签的语言 | A、B |
| 短信列表 | POST `nradio/cellular/sms/list`，`channel=<接口>`；`type=new` 只列新短信 | 只看 `ready`：为 `0` 按读取失败，不当成空的收件箱。`on` 是这张卡的 `force_ims` 设置，没设过就是 `0`，路由器的页面不拿它判断有没有短信，烽燧也不拿（B 的程序把 `on` 为 `0` 当成短信关着）。长短信按 `multi_sms_id`、`multi_sms_index` 拼。烽燧第一次看到一条短信时，按新短信列表决定它算不算未读，之后以烽燧记的为准 | A、B；`type=new` 只有 A |
| 未读数 | GET `nradio/cellular/sms/unread` | 取 `iface` 与当前模组相同的一条。这个数不当未读数用（烽燧标为已读后它不会变小），只用来发现新短信：放在计数的 `newest` 里，变了就同步。资料里那份固件的 `used` 一直是 0，没有别的数会随新短信变化 | A、B |
| 发短信 | POST `nradio/cellular/sms/send`，`msg`、`phone_num`、`channel` | 正文原样按 UTF-8 发，路由器自己选 7-bit 或 UCS-2 并分段。应答的总 `code` 只是最后一段的，所以逐段看 `item[].code`；再按编号在列表里看是否已发出 | A、B |
| 删短信 | POST `nradio/cellular/sms/del`，`channel`、`ids` | 逐条写明编号，从不发空的 `ids`，也不用「全部删除」 | 只有 A |
| 标为已读 | 同上，加 `type=new` | 页面打开会话时就这样发：短信离开新短信列表，仍留在路由器上。**烽燧不发这个请求**，已读状态自己记（第 59 节） | 只有 A |
| 切 SIM 卡（SIM 页） | POST `nradio/system/sim/mode`，`token`、`mode=1`、`cpe_section`、`sim_section`、`sim` | 后两个名字和口令取自页面脚本。`stype` 里 `0` 是卡槽，其他是内置卡 | 只有 A |
| 切 SIM 卡（设置表单） | POST `nradio/cellular/switch/model/<接口>`，`cbid.cpecfg.config.dail_mode=1`、`cur` | 没有 SIM 页时用。只带浏览器会为这张卡送出的字段；这张卡的流量监控开着时一起送回，漏掉会被关掉 | A、B |
| 切卡回读 | 运行状态的 `cpe[].simno` | 每 3 秒看一次，最多 45 秒 | A、B |
| 接入点 | GET `nradio/cellular/apn/model/<接口>`；POST `apn/list`（`model`）、`apn/save`、`apn/save_sim` | 只写名为 `FengSui` 的一份，再让当前这张卡用它；自动是这张卡不用任何一份。列表里的密码读到就丢 | 只有 A |

**标为已读不写路由器**：它和删除是同一个接口，只多一个 `type=new`。依据是 C2000 MAX 2.1.7 自己的页面和处理程序。要是别的固件不认 `type`，短信会被删掉。所以烽燧不发这个请求，已读状态自己记，经过和代价见第 59 节。

**没有验证的**：以上全部没有在真机上试过。接入点、删除短信只有 C2000 Max 一份固件作依据，C2000 Pro 上是推断。

**与资料不同的地方**：B 切卡时还写 `default`（首选卡），那是自动模式的设置，烽燧不改；B 等 90 秒，烽燧等 45 秒，因为一次会话最长 90 秒。

**没有做的**：重发短信（`sms/resend`）；删除接入点配置（`apn/del`，用不到）；第二个数据网络（`apn_cfg2`）；虚拟 SIM；改回「自动选卡」；全网扫描（`cpescan/scaninfo`）。

## 55. 中兴 zWRT：新型号、NSA 锁频、MC7530CA 的请求头与 MC7500 的开发者选项登录（2026-12-24）

依据公开资料，未在真机上验证。

只取事实（接口名、参数、取值、应答格式），没有复制代码或测试数据。

| 项目 | 接口与字段 | 公开资料怎么说 | 出处 |
| :--- | :--- | :--- | :--- |
| 型号与外形 | 型号清单 | MC7500 是 G5 Plus，室外；MC7510 是 G5F，室外（有店家也叫它 G51F 或 G5 Max）；MC7520 是 G5 Max，室外；MC7530CA 是 G5 Max，室外；MC8532B 是 G5 Pro，室内；G5TC 的型号是 MC7523，室内 | ZTE-MC7500 README；[沃达丰意大利的 MC7520 说明](https://www.vodafone.it/nw/content/dam/webaem/privati-supporto/supporto-consumer/assistenza-dispositivi/fwa/istruzioni_ZTE_G5_Max_MC7520.pdf)；中兴的 G5F(MC7510) 快速指南；MC8532B「5G Indoor CPE」资料；G5TC 的欧盟符合性声明；cellular-modem-monitor README |
| MC7520 的邻区 | `nwinfo_get_lte_nbr_contents` 等 | 固件 `BD_VDFITMC7520V1.0.0B11` 登录后仍以 `-32002` 拒绝全部邻区接口（报告人的固件改动过） | 面板 issue 5 |
| G5TC | 搜网、锁频 | 5G 制式下搜不了运营商；B07 锁不了 NSA；B12、B17 上锁频失败。都是作者和论坛用户的说法，没有真机记录可查 | ZTE-Web-Script；面板；论坛帖子的摘要 |
| MC7510 的间隔 | — | 每次射频改动后约 20 秒重新连网，面板两次改动之间留 25 秒，太密会一直没信号到断电为止 | 面板 |
| NSA 锁频 | 写 `nwinfo_set_nrbandlock {"nr5g_band":"…","nr5g_type":"1"}`；读 `nwinfo_get_netinfo` 的 `nr5g_nsa_band_lock`；全部频段取 `uci` `zwrt_zte_nwinfo.default_band_lock` 的 `default_nr5g_nsa_band_lock` | `1` 是 NSA：MC7530CA 有真机记录，MC7510、MC8512 是面板作者的说法，U60 Pro 等见代码。类型认反时，SA 那份会变 | cellular-modem-monitor；面板；zwrt-datad；u60pro-devui-remix |
| MC7530CA 的请求头 | `Z-Mode: 0`、空的 `Z-Tag` | 登录后的读和写都用这一组；`Z-Mode: 1` 加方法名得到 `-32002`。型号也写在 `wa_inner_version` 开头 | cellular-modem-monitor（真机） |
| MC7500 的开发者登录 | 已登录的会话里先 `zwrt_web.web_login_info` 取新的 `zte_web_sault`，再 `zwrt_web.web_developer_option_login {"password":"…"}`，密码的算法与普通登录相同；`result` 为 `0` 是接受；之后保留路由器给的 `webtoken` Cookie | 不做这一步，射频写入得到 `-32002`。用的是同一个管理密码。它的网页把自己叫作 `MC8830` | ZTE-MC7500 `OduApiService.kt`、`docs/API.md`、`docs/REFERENCE-SCRIPT.md`、`CHANGELOG.md` |

| 项目 | 提交 | 许可证 |
| :--- | :--- | :--- |
| [papatsonis/zte-advanced-router-panel-ng](https://github.com/papatsonis/zte-advanced-router-panel-ng/tree/a4b80258cb13)（面板）与 [issue 5](https://github.com/papatsonis/zte-advanced-router-panel-ng/issues/5) | `a4b80258cb13` | AGPL-3.0 |
| [maigougou/cellular-modem-monitor](https://github.com/maigougou/cellular-modem-monitor/tree/3af29c3db656) | `3af29c3db656` | MIT |
| [OurKode/ZTE-MC7500](https://github.com/OurKode/ZTE-MC7500/tree/bd7495e69048) | `bd7495e69048` | MIT |
| [33333s/zwrt-datad](https://github.com/33333s/zwrt-datad/tree/059ebbbed701) | `059ebbbed701` | MIT |
| [scoltzero/u60pro-devui-remix](https://github.com/scoltzero/u60pro-devui-remix/tree/c6ec497f1ff5) | `c6ec497f1ff5` | MIT |
| [tpoechtrager/ZTE-Web-Script](https://github.com/tpoechtrager/ZTE-Web-Script/tree/3206010bb289) | `3206010bb289` | 没有写明 |
| [1zun4/zte-cpe-rs](https://github.com/1zun4/zte-cpe-rs/tree/120336c80efb) | `120336c80efb` | GPL-3.0 |

**没有把握的地方**：

- `nwinfo_reset_band_cell_setting` 会不会同时放开 NSA，没有资料写明。烽燧重置后回读，NSA 没放开而那份是烽燧锁的，就按路由器列出的全部 NSA 频段再写一次。
- 开发者登录这个调用和它的密码算法有四个项目写到（ZTE-MC7500、zte-cpe-rs、面板、ZTE-Web-Script），但只有 ZTE-MC7500 说 MC7500 要先做它才能改射频设置。它的说明称开发时没有在真机上执行过写入，更新记录又写着修好了真机上的 `-32002`；它的接口文档写 `Z-Mode: 0`，代码发 `Z-Mode: 1`。烽燧和其他请求一样不带这两个头。
- MC7500 在 `model_name` 里报什么没有记录；`MC8830` 来自它网页里的设备型号。
- MC7530CA 收到不带头的读取会怎样，没有记录。

**没做的**：

- G5 TS 用 `nwinfo_set_sa_bandlock` 带 `nr5g_band` 和 `nr5g_type` 写 NSA：只见于一个项目的代码，没有人试过，NSA 这一步规定只发一种写法。
- 主动扫描邻区（`nwinfo_scan_nbr`）：要在驱动之上加新的动词，另做。

**已知的限制**：NSA 那份列表是不是烽燧写的，记在内存里。烽燧重启之后只能凭两份列表是否相同判断：主人原来就把 NSA 单独设成和这次锁定一样的频段时，回退可能把它一起放开；一次锁定或回退在两份列表之间被打断时，NSA 可能留在锁定的样子，要主人自己解锁。

**开发者选项登录被拒之后**（只在 MC7500 上发；被拒就记住，不再发）：

| 事实 | 公开资料怎么说 | 出处 |
| :--- | :--- | :--- |
| 剩余次数 | `zwrt_web.web_login_info` 的 `login_fail_num` 是锁定前还能错几次（样例 `5`） | zte-cpe-rs `src/g5ts/api/web.rs` |
| MC7500 上的读数 | 接口文档的样例是 `login_fail_num` 为 `0`、`login_fail_lock_lefttime` 也为 `0`，随后登录成功。和「剩余次数」对不上，所以两者都是 `0` 时烽燧当作路由器没有说 | ZTE-MC7500 `docs/API.md` |
| 锁定倒计时 | `login_fail_lock_lefttime`，单位秒，大于 0 是锁着 | 同上两个项目 |
| 开发者登录的应答 | `web_developer_option_login` 的 `result` 为 `0` 是接受。没有资料列出其他数字的意思，也没有被拒时的完整应答 | zte-cpe-rs；ZTE-MC7500 `OduApiService.kt`；面板；ZTE-Web-Script |
| 偶发的 `-32002` | 有项目写到路由器有时会无故拒绝一次调用，重发就好；也有项目会重试开发者登录。烽燧不重发 | ZTE-Web-Script；ZTE-MC7500 `OduApiService.kt` |

烽燧的做法：发之前看剩余次数，剩 2 次或更少不发，正在倒计时不发；`result` 不是 `0`、应答读不懂、或调用被拒，都记为被拒，之后不再向这台路由器发这次登录，直到换了密码、重新保存连接、型号或固件名变了、或烽燧重启。被拒之后再读一次剩余次数，少了就在写入记录里记成密码不对（`dev-login-password-…`），没少或读不到记成 `dev-login-refused-…`。没有应答的不记，这次会话里也不再发。射频写入在每种情况下都照常发出。

没有把握的：开发者登录和普通登录是不是共用一个次数，没有资料写明；偶发的拒绝也会被记住，要再试一次得重新保存连接或重启烽燧。

## 56. 烽火 Pro 系列：发短信、重启、只用 3G、移动数据、数据漫游和多个候选小区（2026-12-24）

依据公开资料，未在真机上验证。除重启外都只用 `POST /fh_api/tmp/FHAPIS`，重启也在这个地址。来源：

- viacairn 的 LG6851F 客户端（固件 RP0112），提交 `df2fb091b4`，Apache-2.0。
- [libo0118/fiberhome-cpe-monitor](https://github.com/libo0118/fiberhome-cpe-monitor)，提交 `3604cdca5d`，MIT；自述在 LG6851F / RP0112 的 `/fh_api/` 上实测。
- [0dayfa/FiberHome-Manager](https://github.com/0dayfa/FiberHome-Manager)，提交 `a6d805c04b`，自有许可条款；通过路由器自己的网页调用（LG6851F）。
- [ronglongliu/cpe-control-lan](https://github.com/ronglongliu/cpe-control-lan)，提交 `7ca2ef757f`，MIT；LG6121F，不是 Pro。
- [msojocs/fiberhome-LG6121F-inspection](https://github.com/msojocs/fiberhome-LG6121F-inspection)，提交 `755c730d64`；LG6121F 自己的网页脚本，不是 Pro。

| 能力 | 请求 | 回读 | 来源 |
| :--- | :--- | :--- | :--- |
| 发短信 | `send_msg` `{recv_number, encode_schema, content}`，`encode_schema` 是 `GSM_8BIT` 或 `GSM_UCS2` | `get_sms_data` 里多出一条同号码同正文的已发短信，最多看两次（隔 800 ms） | Pro 两处独立：viacairn、libo0118 |
| 重启 | `do_cmd_web` `{key: "RECORD_MESSAGE_WEB"}`（让路由器先存流量计数），再 `do_cmd_web` `{key: "REBOOT_WEB"}` | 无；由轮询判断 | Pro 一处：libo0118；LG6121F 自己的网页脚本（msojocs）在升级之后发同样两条，顺序相同 |
| 只用 3G | `set_single_by_xmlnode` `X_FH_MobileNetwork.NetworkSettings.NetworkMode` = `4` | 同一节点，最多两次 | Pro 一处：0dayfa；LG6121F 一处：ronglongliu |
| 数据漫游 | `set_single_by_xmlnode` `X_FH_MobileNetwork.NetworkSettings.RoamingEnable` = `1` / `0` | 同一节点，最多两次 | Pro 一处：0dayfa；LG6121F 的节点表（ronglongliu、msojocs）有同名节点 |
| 移动数据 | `set_single_by_xmlnode` `InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.Enable` = `1` / `0` | 同一节点，最多两次；关闭时先等 `ConnectionStatus` 变成断开（最多问 8 次，间隔 1 秒） | Pro 一处：viacairn；LG6121F 一处：ronglongliu（路径不带 `InternetGatewayDevice.`） |
| 多个候选小区 | `add_set_xmlnode` 每个小区一行，写进 `X_FH_MobileNetwork.LockCellList.LockCell.`，最后开 `LockEnable` | 整张表和开关，不看行的先后 | Pro 两处：viacairn（最多 20 行）、0dayfa（同一张表） |

说明：

- `encode_schema` 的界线两处不同：viacairn 是非 ASCII 就用 `GSM_UCS2`，libo0118 是码位到 1000 才用。烽燧和烽火其他型号一样，非 ASCII 就用 `GSM_UCS2`；`À` 这类字母两处写法不同。
- 重启另有一种写法：0dayfa 的 `device_reboot`（不带数据）；viacairn 用的也是它，并写明出自 0dayfa，不算独立。重启不能换着写法试，只选了 libo0118 那一种。
- `NetworkMode` = `4` 时没有记录说 `ENDC` 该写什么，所以不动它。
- viacairn 在飞行模式开着时不改移动数据，烽燧照做；它先找出蜂窝连接在哪个 WAN 服务下，烽燧固定用第一个，读不到 `0` / `1` 就不写。
- **没有实现：删除短信**（以上来源里没有 Pro 的写法）。**没有实现：外置天线**（`AntennaOutterSwitch_Type` 的取值两处对不上：0dayfa 是 `1` = N77、`2` = N78；viacairn 是 `0` = 自动、`1` = N41、`2` = N78 / N77）。
- 移动数据固定写蜂窝那个 WAN 设备下的第一个连接。要是某台路由器的上网连接不在第一个，而这个节点又答 `0` / `1`，开关会落在别的连接上：请测试的人留意。
- 没有把握的：`REBOOT_WEB` 在别的固件上不起作用时，烽燧不会换另一种写法；路由器的短信列表里号码不带国家代码时，每次发送都会显示「未确认」，其实发出去了；没有资料显示「只用 3G」在 LG6851F 上真的能用，只在它的取值表里有这个编号。

## 57. 中兴 goform：开发者选项登录被拒后记住，不再反复发密码（2026-12-24）

依据公开资料，未在真机上验证。只取事实，没有复制代码。

| 事实 | 出处 | 独立来源 |
| --- | --- | --- |
| 应答 `3` 是密码错误；被拒后不再用存下的密码 | [tpoechtrager/ZTE-Web-Script](https://github.com/tpoechtrager/ZTE-Web-Script/tree/3206010bb289) `3206010bb289`（未声明许可证），旧版脚本：普通登录和开发者选项登录都把 `3` 当密码错误，并删掉存下的密码哈希。[papatsonis/zte-advanced-router-panel-ng](https://github.com/papatsonis/zte-advanced-router-panel-ng/tree/a4b80258cb13) `a4b80258cb13`（AGPL-3.0）：`3` 记为被拒；开发者选项登录只要没成功（出错也算），这个页面里就不再用存下的密码 | 2 份，都是代码。后一个项目沿用了前一位作者的部分成果，不算完全独立 |
| 连续输错 5 次会锁登录 | [ossianericson/netsentinel](https://github.com/ossianericson/netsentinel/tree/8d694e8de8c6) `8d694e8de8c6`（MIT，MC889）：说只能断电重启恢复。[PlayFaster/ha-zte-router-5g-monitor](https://github.com/PlayFaster/ha-zte-router-5g-monitor/tree/35535d06c1ea) `35535d06c1ea`（Apache-2.0，MC7010 实测）：锁 300 秒 | 次数有 2 份；怎样恢复，两份说法不同，型号也不同 |
| `psw_fail_num_str` 是剩余次数，输错一次减 1，登录成功后回到 5，不用登录就能读 | 同上，MC7010 实测 | 1 份 |
| 开发者选项登录要厂商密码 | 同上 netsentinel，说明文档里的一行 | 1 份，没有应答可对照。[tpoechtrager/ZTE-CLI-Tool](https://github.com/tpoechtrager/ZTE-CLI-Tool/tree/87d2e4694f4a) `87d2e4694f4a`（GPL-2.0）在 MC889 上发的是管理密码 |

**没有查到的**：开发者选项登录被拒算不算进 `psw_fail_num_str`；签名错时这个登录回什么。所以除了 `3`，其他拒绝要再看一次剩余次数。「剩两次就不发」「签名换一种再试一次」是烽燧自己的规则，不是资料里的。

另外查到的一点：MC7010 的实测记录里，登录成功后剩余次数回到 5。烽燧每次会话都先正常登录一次，所以在这样的路由器上，开发者选项登录被拒不会累加到锁定，「剩两次就不发」也很少用得上；记住被拒仍然省下每次会话白发的一次密码。同一份记录还提到两个登录同时进行时也会得到 `3`，烽燧会把它当成被拒记住。

## 58. 让路由器自己扫描附近的基站：中兴 zWRT 与鲲鹏无限 NROS 2（2026-12-24）

依据公开资料，未在真机上验证。只取事实（接口、字段、时间），没有复制代码。

| 编号 | 来源 | 机型与固件 | 许可证 |
| :--- | :--- | :--- | :--- |
| A | [papatsonis/zte-advanced-router-panel-ng](https://github.com/papatsonis/zte-advanced-router-panel-ng/tree/a4b80258cb13)，提交 `a4b80258cb13`，以及它的[第 5 号 issue](https://github.com/papatsonis/zte-advanced-router-panel-ng/issues/5)（评论看到 2026-11-19） | 作者说 MC7530、G5TC、MC8512、MC8532B 能用；MC7510 不让网页登录的会话扫，MC7520 的 B11 固件回 `-32002` | AGPL-3.0 |
| B | [KevinTan2025/ZTE-G5TS](https://github.com/KevinTan2025/ZTE-G5TS/tree/126a87bf2477)，提交 `126a87bf2477` | G5 TS（MC8520）真机，B05 | MIT |
| C | [561410590/ssh-nradio-plugin-installer](https://github.com/561410590/ssh-nradio-plugin-installer/tree/a2baa6f78cdf614a1b8b03ab0ede6a397263e1b6)，提交 `a2baa6f78cdf614a1b8b03ab0ede6a397263e1b6`，里面收有路由器自己的页面和处理程序 | C2000 MAX，NROS 2.1.7.n0.c1 | 仓库 MIT；路由器文件的版权属于 NRadio |

| 项目 | 接口与字段 | 资料怎么说，烽燧怎么做 | 出处 |
| :--- | :--- | :--- | :--- |
| 中兴：开始扫描 | `zte_nwinfo_api.nwinfo_scan_nbr`，不带参数 | 扫描会关掉移动数据约 30 秒。面板等 30 到 60 秒再读结果。烽燧只发一次，先等 30 秒，再每 3 秒读一次，最多再读 5 次，读到基站就停 | A |
| 中兴：读结果 | `nwinfo_get_lte_nbr_contents`、`nwinfo_get_nr5g_nbr_contents` | 和平时读附近的基站是同样两个请求 | A |
| 中兴：恢复移动数据 | `zwrt_data.set_wwaniface`，`cid` 为 `1`、`enable` 为 `1`，`connect_mode` 和 `roam_enable` 用扫描前读到的值 | 面板扫完会把数据打开，读不到开关时不扫，烽燧也这样。原来关着的保持关着，路由器自己恢复了就不发 | A |
| 中兴：G5 TS 不能发 | 同上 | 真机上扫不到东西，之后 `nwinfo_manual_scan` 一直回 `manual_selecting`，重启才恢复。烽燧先读型号，是 G5 TS 或 MC8520 就不发，读不到型号也不发 | B |
| 鲲鹏无限：开始扫描 | POST `nradio/cellular/cpescan/scaninfo`，`model=<接口>`；可选 `model_type`（`5` 是 5G，`4` 是 4G）、`force` | 应答最多 60 秒后才来，形状是 `result.code` 和 `result.neighbour`。不带 `force` 时，60 秒内会给旧结果。烽燧带 `force=1`，不带 `model_type`（4G、5G 都扫），只发一次，等 65 秒 | C |
| 鲲鹏无限：问扫完没有 | POST `nradio/cellular/cpescan/scan_check`，`model=<接口>` | `code` 为 `0` 是扫完了，带着列表；`-1` 是还没有。页面每 2 秒问一次，最多 80 次。烽燧也是每 2 秒，从发出扫描算起最多到 120 秒 | C |

**独立来源的数目**：中兴的扫描做法只有 A 一份；「G5 TS 上不能发」有 B 的真机记录；鲲鹏无限只有 C 一份，是固件里的程序，不是抓包。

**资料里没有的**：C 没有写扫描时会不会断网，烽燧按可能会断来提示。NROS 1 没有扫描的公开记录，不提供。`nradio` 的扫描在 C2000 Pro 上有没有，也没有记录。

**已知的局限**：

- 中兴：30 秒之后读到的列表如果和扫描前一样，分不出它是不是新扫的。
- 中兴 MC7500 在扫描前可能先做一次开发者选项登录，和它的其他无线写入一样（第 55 节）。没有资料说扫描需要它。
- 鲲鹏无限：扫描请求回 5xx 或没有应答时，烽燧当作「还在扫」，接着只问扫完没有。这是照厂商页面的做法推断的。
- 一次扫描最长约两分钟。客户端或反向代理的超时比这短时会先断开，扫到的结果仍然会存下，再读一次附近的基站就能看到。
- 「支持的设备」表里，这一项只在有它的品牌上和读取并排标出；没有这种扫描的接口，那一列照旧只看读取（`src/features.ts` 的 `rare`）。

## 59. 鲲鹏无限 NROS 2：已读状态由烽燧自己记

依据公开资料，未在真机上验证。没有新的出处：接口的事实都在第 54 节，这一节只记一个决定和它带来的改动。

**决定**：路由器页面把短信标为已读的做法是向删除短信的接口（`nradio/cellular/sms/del`）多发一个 `type=new`。依据只有 C2000 MAX 2.1.7 这一份固件；别的固件要是不认 `type`，打开会话就会把短信从路由器上删掉。主人决定不冒这个险（2026-12-24）：鲲鹏无限的已读状态改由烽燧自己记，和通则康威、OpenWrt 一样（品牌事实 `smsReadState: "fengsui"`）。

**现在发什么**

| 做什么 | 发给路由器的请求 |
| :--- | :--- |
| 标为已读（控制台、REST、智能体的 `mark_sms_read`、「同步后将新短信标为已读」） | 什么都不发，也不开会话 |
| 5 秒轮询 | 不变：`sms/unread`。应答里没有当前模组时改为列一次短信，不再另列一次新短信 |
| 同步 | 不变：`sms/list`、带 `type=new` 的 `sms/list`、`sms/unread` |
| 发送 | 不变 |
| 删除 | 不变：`sms/del` 一次，带 `channel` 和 `ids`，不带 `type`，然后回读 |

**计数**：路由器自己数的新短信条数不再当未读数（烽燧标为已读后它不会变小，角标会一直停在那个数上），计数里的未读数恒为 0。它改放进 `newest`：这个数变了就同步。资料里那份固件的 `used` 一直是 0，没有别的数会随新短信变化。读不到这个数、改为数列表时，`newest` 是最大的存储句柄。

**代价**（主人知道）：在烽燧里标为已读后，路由器自己的页面上仍然显示为新短信；在路由器页面上读过，烽燧里也不会跟着变。烽燧第一次看到一条短信时，按路由器的新短信列表决定它算不算未读，之后以烽燧记的为准。

**一起改的**：Telegram 的 `/status` 原来在路由器报了未读数时只显示路由器的数，这类路由器报 0，所以一直显示 0；现在和控制台的角标一样，取烽燧的数和路由器的数里较大的一个（通则康威、OpenWrt 也跟着对了）。控制台「同步后将新短信标为已读」的说明和「配置参考」里的 `SMS_AUTO_MARK_READ` 原来都说「在路由器上」，改成了对这类路由器也成立的说法。

**没有把握的**

- 路由器的新短信列表现在只会因为它自己的页面或删除而变短。固件会不会给这个列表或它的条数设上限，资料里没有；要是有上限并且到了上限，新短信要等到定时的完整同步才出现。
- 同一个 5 秒里删掉一条新短信、又来一条新短信，条数不变，新来的那条等到完整同步才出现。改之前也是这样。
- 条数变了触发的是低优先级的完整同步（和通则康威一样），不是普通优先级的增量同步。驱动一次列出全部短信，请求没有差别，只是排队靠后。

**测试**：模拟路由器收到带 `type` 的 `sms/del` 就让测试失败（请求里抛一次，请求外再抛一次，代码里的 `catch` 藏不住）。逐项改回去看红：去掉品牌事实 5 条红；轮询里不带 `newest` 3 条；把路由器的数当未读数 3 条；删除带上 `type=new` 2 条；第一次看到时只凭 `stat` 2 条；`/status` 改回只用路由器的数 1 条。
