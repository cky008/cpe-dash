# H165-383 retest for issue #71

[English walkthrough](prompt.en.md) · [中文逐项提示词](prompt.zh.md) · [Python 3.8+](retest-h165.py) · [Node.js 22.12+](retest-h165.ts) · [Issue #71](https://github.com/cky008/cpe-dash/issues/71)

Use the FengSui release named in the current request on #71. Download one script with **Download raw file** from the same tag. Both run without extra packages. One read-only result helps. The scripts never write to the router.

请选择 #71 本轮邀请指定的正式版，从同一标签下载任一脚本的原始文件。无需安装额外依赖，脚本只做本地分析或读取烽燧。只反馈一项只读结果也有帮助。

## Previous results · 已有结果

On 4.4.0.1(H1600SP1C983), FengSui 1.11.5 had 14 features confirmed by the tester, a retest on 1.12.0 brought that to 22, and one on 1.13.0 to 26. That last one confirmed the 5G band lock, the 4G and 5G cell locks, both Wi-Fi 7 switches, IP reservations, a disabled domain rule and the DMZ. For 5G band locks and cell locks the router takes the bands as a decimal list and refuses the hexadecimal form with `-1`, so FengSui sends it the decimal form only. SMS worked only with 5G mode set to SA on that network.

Nothing has to be tested now. Still open, and optional: SIP ALG (needs IPv4 on the uplink), an external antenna (if one is connected), and the UPnP port list while a device has a port open. The router refuses to turn the firewall itself off (`100002`), so do not try that again. The available options depend on the firmware and what FengSui observed. Check the report before testing. No new SMS round trip is needed.

烽燧 1.11.5 在 4.4.0.1(H1600SP1C983) 上已确认 14 项，1.12.0 的复测之后是 22 项，1.13.0 的复测之后是 26 项。最后这次确认了 5G 锁频、4G 和 5G 锁小区、Wi-Fi 7 的两个开关、固定 IP、一条停用的域名规则和 DMZ。锁 5G 频段和锁小区时，这台路由器收十进制的频段列表，以 `-1` 拒绝十六进制写法，所以烽燧对它只发十进制写法。报告人的网络上仅在 5G 模式为 SA 时能收发短信。

现在没有必须测的。还没测、可选的有：SIP ALG（上行要有 IPv4）、外置天线（接了才测）、有设备开着端口时的 UPnP 端口列表。路由器拒绝关闭防火墙总开关（`100002`），不要再试。无需收发短信。哪些项目可用，请以本机报告为准。

## Start offline · 先离线比较

After an upgrade, reload any open console page, sign in again and reconnect your AI assistant, or it will not see the new tools. Coming from 1.12.0 the page needs this one reload by hand. Under **FengSui settings → Tokens & AI**, check that its token may change the router. Without that permission the lock and Wi-Fi 7 tools are not listed. After an upgrade or restart, wait a minute or two until no write under **FengSui settings → Device** says "not identified yet". Create a device report there immediately before each item. Keep the original settings locally. Ask separately for permission to change and restore. Verify the effect on the test device. After checking restoration, export another report from the same router and firmware. Keep dates and time zones intact. Newest file goes first. Stop on an unclear result. Never repeat a write automatically.

升级后先刷新开着的控制台页面并重新登录，再让 AI 助手重新连接烽燧，否则看不到新工具。从 1.12.0 升上来要手动刷新这一次。到「烽燧设置 → 令牌与 AI」看看它的令牌能不能「改动路由器」，没有这项权限就看不到锁定和 Wi-Fi 7 的工具。升级或重启后先等一两分钟，等「烽燧设置 → 设备」里没有「还没识别到」的写入。每项开始前从那里导出 before.json。在本地保留原设置，变更和恢复分别确认，在测试设备上核实效果。恢复核对后立即从同一台路由器、同一固件导出 after.json。保留日期和时区，新的放前面。结果不明时停下核实，不自动重试。

| Task / 操作 | Python | Node |
| --- | --- | --- |
| Baseline / 基线 | `python3 retest-h165.py --lang en before.json` | `node --experimental-strip-types retest-h165.ts --lang en before.json` |
| Compare / 对比 | `python3 retest-h165.py --lang zh after.json before.json` | `node --experimental-strip-types retest-h165.ts --lang zh after.json before.json` |
| Local HAR / 本地抓包 | `python3 retest-h165.py --lang en --har capture.har` | `node --experimental-strip-types retest-h165.ts --lang en --har capture.har` |

Use `--lang en` for English or `--lang zh` for Chinese. On Windows, `py -3` can replace `python3`. The reports and optional sanitized HAR stay private. Neither offline mode uses a token.

英文输出用 `--lang en`，中文用 `--lang zh`。Windows 可用 `py -3` 替代 `python3`。离线运行无需令牌。设备报告和脱敏 HAR 均只留在本地。

## Reading the output · 怎样读结果

| Field / 字段 | What to check | 核对方法 |
| --- | --- | --- |
| `writeAccess` | Only consider enabled or verified operations. Leave disabled items alone. | 只考虑已启用或已验证的项目，不更改用户已关闭的功能。 |
| `whyUnavailable` | Why a write is closed. The router lacks it, FengSui has not built it, you turned it off or too little was read. "Not identified yet" means wait and export again. It does not mean unsupported. | 不能写的原因。路由器不支持、烽燧还没做、自己关掉、读到的不够，是四回事。「还没识别到」要等一会儿重新导出，不等于不支持。 |
| `reads` / `readTimes` | Latest report only. Check UPnP mappings and router log availability without sharing details. `works` can be left over from before a restart or upgrade. `readTimes` says whether it was read this time. | 只看最新报告。核对是否能读取 UPnP 映射和日志，不公开明细。「正常」可能是重启或升级前留下的，是不是这次读的看 `readTimes`。 |
| `actions` / `writeSequence` | Last action result and each feature's readbacks in time order. Unknown or invalid timestamps are excluded. | 查看各动作最后结果和每项功能按时间排列的回读。缺时区或时间无效的记录会被跳过。 |
| `writeDetails` | Writes that did not read back as written, with the reason and the router's error code. | 没有回读一致的写入，附原因和路由器的错误码。 |
| `exportedBy` | Whether the version that made the report records written forms and the answer structure. A report from an older version has neither, and the output says so. | 导出报告的版本有没有写法记录和应答结构。旧版本导出的两样都没有，输出里会写明。 |
| `lockAndModeWrites` | Each band lock, cell lock, unlock and network mode write in time order, with the written forms tried, each result and `formThatTook`. The H165-383 has one form for the network mode and for unlocking, so no list there is normal. Its 5G band locks and cell locks go out in `decimal` alone; reports from 1.13.0 and earlier may also show `mask`. Bands, channels and cells are never shown. | 按时间列出每次锁频、锁小区、解除锁定和改制式：试了哪几种写法、各自的结果、哪种生效。H165-383 的改制式和解除锁定只有一种写法，没有列表是正常的。它的 5G 锁频和锁小区只发 `decimal`，1.13.0 及更早的报告里可能还有 `mask`。不显示频段、频点和小区。 |
| `wifi7Writes` | The Wi-Fi 7 writes in time order. The report does not say which of the two switches each was, so match them with your notes. | 按时间列出 Wi-Fi 7 的写入。报告不写是两个开关里的哪一个，请对照自己的记录。 |
| `rollbacks` | What FengSui changed back by itself after an outage, and the result. None recorded is normal when nothing went offline. | 断网后烽燧自动改回了什么、结果如何。没断过网，这里就没有记录。 |
| `answerStructure` | Which reads the report describes and how many fields each has. `content` says whether the section holds names and shapes only. Read the section yourself before sharing it. | 报告描述了哪些读取、各有几个字段。`content` 说明这一段是不是只有字段名和形状。分享前请自己再看一遍。 |
| `routerReview` | Review firewall MAC filtering, nicknames, DHCP, IP and domain filters, port forwarding and SIP ALG. Check both effect and restoration yourself, even after several matches. | 复核外网 MAC 名单、昵称、固定 IP、IP 过滤、域名过滤、端口转发和 SIP ALG。多次回读一致仍需核对实际效果与恢复。 |
| `lockFreqAllBands` | A text field alone cannot distinguish a list from a mask with a prefix. A hex shape means a mask. Two known locked bands can disambiguate digits. On the H165-383 this is settled: it is a decimal list. | 仅凭文本长度无法区分列表和带前缀的掩码。十六进制形状表示掩码。只有数字时，可用已有双频段锁定记录帮助识别。H165-383 已经确认是十进制列表。 |

A local nickname can work without a router write. Record the storage location. An absent entry leaves the router result unknown. FengSui keeps the latest 20 writes, plus the latest one of each feature on the router written last, so an earlier write of the same feature may be gone. A report can exclude other models. Save a fresh pair for each test. A full history can hide earlier events. Without a baseline, old results may predate the release.

本地昵称可能没有路由器写入记录，请单列保存位置。不能单凭缺记录判断成败。烽燧保留最近 20 条写入，加上最后写过的这台路由器上每项功能最新的一条，同一功能更早的写入可能已经不在。报告还会过滤其他型号。每项分别保存前后报告，记录满了可能缺失早期结果。缺基线时，旧记录可能来自早期版本。

## Optional live summary · 可选的在线摘要

With permission, first refresh cellular settings once in FengSui or call `get_cellular_settings` with `refresh: true`. The live summary flags empty or stale cellular readings over five minutes old. It includes preferredMode, fiveGMode and fiveGModeKept. Monthly allowance and roaming values stay private. Battery readings respect an explicit no-battery state. SMS read permission is optional. Historical send status and actual delivery are separate observations.

取得同意后，先在烽燧刷新一次蜂窝设置或用 `get_cellular_settings` 传 `refresh: true`。缓存为空或已超过五分钟时会提示。摘要显示首选制式、当前及保留的 5G 模式。月流量上限和漫游开关只报告能否读到。路由器明确无电池时忽略旧电量。短信读取权限可选，历史发送状态和手机实际收到要分开记录。

```sh
python3 retest-h165.py --lang zh --live http://localhost:18384
node --experimental-strip-types retest-h165.ts --lang en --live http://localhost:18384
```

Choose one command and substitute your own FengSui address. Enter a read token at the Python hidden prompt or set `FENGSUI_TEST_TOKEN` privately. Keep tokens out of commands, chat and files shared with others. Post only a reviewed summary with firmware, FengSui version, the chosen item, the written forms tried, readback, observed effect, restoration and error code. Omit all identifiers, names, message content, locations, logs and network addresses.

任选一条命令，换成自己的烽燧地址。在 Python 隐藏提示输入只读令牌，或私下设置 `FENGSUI_TEST_TOKEN`。不要在命令、聊天或共享文件里附令牌。只发布自己审核过的摘要，包含固件、烽燧版本、测试项、试过的写法、回读、实际效果、恢复情况和错误码。省略一切标识符、名称、短信、位置、日志和网络地址。
