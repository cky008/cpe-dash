# H165-383 retest for issue #71

Use the latest FengSui release on the H165-383 (the one named in #71 for this round). The scripts need either Python 3.8+ or Node.js 22.12+. Download one script using **Download raw file**. Neither requires additional packages.

- [English agent prompt](prompt.en.md) · [中文智能体提示词](prompt.zh.md)
- [Python script](retest-h165.py) · [Node script](retest-h165.ts)
- [Original device report](https://github.com/cky008/cpe-dash/issues/71)

## Status

The retest on 4.4.0.1(H1600SP1C983) with FengSui 1.11.5 confirmed every feature FengSui did on this model at the time: 14 in all. On the tester’s network, SMS went out and came in only with the router’s 5G mode set to SA.

The next release offers the H168-383's other writes on this model: 5G band lock, 4G and 5G cell lock, UPnP, DMZ and the firewall, Wi-Fi 7, the antenna and access control, plus the 5G mode (SA / NSA / SA + NSA) next to the network mode. None was tried on a real H165-383 yet. The prompts in this folder walk through them, and the scripts show what each one did.

烽燧 1.11.5 在 4.4.0.1(H1600SP1C983) 上的复测确认了烽燧当时在这个型号上做的每项功能，一共 14 项。报告人的网络上，路由器的「5G 模式」设为 SA 时短信才能收发。

下一个版本在这个型号上加了 H168-383 的其他写入：5G 锁频、4G 和 5G 锁小区、UPnP、DMZ 和防火墙、Wi-Fi 7、天线和访问控制，以及网络制式旁边的 5G 模式（SA / NSA / SA + NSA）。这些都还没在真机 H165-383 上试过。这个目录里的提示词带你逐项测，脚本会列出每项的结果。

## What the scripts show for this round

- `writeAccess`: which of this round's writes are open on the router (`enabled`, `verified`) or not (`disabled`, `unsupported`).
- `actions` and `writeSequence`: the last result and every read-back of each write since the baseline, including the locks, the switches, Wi-Fi 7, the antenna and access control.
- `lockFreqAllBands`: how the router named the bands of a lock when FengSui last identified it: `band list` (like `41,78`) or `hex mask`. With one band locked both can be plain digits, so lock two: `digits only` then means a mask. Only the shape, never the bands.
- With `--live`: `fiveGMode` (the 5G mode in use) and `fiveGModeKept` (the one kept for Automatic outside it).
- With `--har`: `all_bands=list`, `=mask` or `=digits` for a lock made on the router's own page.

脚本这一轮多了：`writeAccess`（这一轮的写入在本机开着没有）、新写入各自的回读结果、`lockFreqAllBands`（路由器锁频时频段的写法：频段号列表或十六进制掩码。只锁一个频段时两种都可能只有数字，所以要锁两个，这时「只有数字」就是掩码；只看形状，不显示频段）、`--live` 下的 5G 模式，以及 `--har` 里路由器自己管理页那次锁定的 `all_bands` 写法。

## One result is enough

Include the firmware and FengSui version. A read-only update can just say which preferred network modes the router offers. If you already tested a reconnect or a mode change, compare reports saved before and after that one action on the same firmware. Say whether the connection returned and the original settings were restored. If the router’s own SMS page fails, skip further sends. Keep numbers, messages and raw captures private.

只反馈一项就有帮助。请附固件和烽燧版本。只读检查可以只说首选网络制式有哪些选项。如果已测过重拨或切换制式，比较同一固件下操作前后的报告，说明网络是否恢复、原设置是否还原。原厂页面也发不出短信时，跳过发送。请勿公开号码、短信或原始抓包。

Keep the exported dates and time zones intact. Both tools skip writes with missing time zones or invalid dates. They need a valid timestamp on each report to compare the two.

请保留导出文件中的日期和时区。两个脚本都会跳过缺少时区或日期无效的写入记录。比较两份报告时，两份报告本身的导出时间都必须有效。

## Optional full test

Before `--live`, refresh cellular settings in FengSui or use `get_cellular_settings` with `refresh: true`. The summary flags an empty cache or one older than five minutes. It reports whether the monthly allowance and the data roaming switch were read, keeping the values private.

运行 `--live` 前，先在烽燧刷新蜂窝设置，或调用 `get_cellular_settings` 并传入 `refresh: true`。摘要会提示缓存为空或超过五分钟，只说明能否读到月流量上限和数据漫游开关，不显示具体值。

The prompt guides a person and their agent through a baseline, tests they choose, restoration, an optional native router capture, and a final report. Owners can include a real SMS round trip, sync, mark as read and delete. The agent asks before taking each action. The scripts work in either language. They read FengSui or local files and print a summary.

| Step | Python | Node |
| --- | --- | --- |
| Read live status | `python3 retest-h165.py --lang en --live http://localhost:18384` | `node --experimental-strip-types retest-h165.ts --lang en --live http://localhost:18384` |
| Compare device reports | `python3 retest-h165.py --lang en after.json before.json` | `node --experimental-strip-types retest-h165.ts --lang en after.json before.json` |
| Summarize a sanitized HAR offline | `python3 retest-h165.py --lang en --har capture.har` | `node --experimental-strip-types retest-h165.ts --lang en --har capture.har` |

For Chinese output use `--lang zh`. On Windows use `py -3` in place of `python3`. Replace the live URL with your FengSui address. The live option needs a FengSui read token. Set `FENGSUI_TEST_TOKEN` locally or enter it at the Python tool's hidden prompt. SMS read permission is optional. Offline comparisons and HAR summaries do not need a token.

The device report lists all 27 features. Read results describe the latest report. The comparison lists writes recorded after the baseline and keeps their readbacks in time order. Record the change and its restoration in your notes while testing, especially if a feature has several controls. If the history fills up, export an intermediate report. A refused test, a missing reading and a failed write each tell us something different.

The SMS send status distinguishes an accepted request with an unconfirmed recipient from an explicit router-reported send failure. Record handset delivery separately if the owner observed it.

On FengSui v1.11.2 or later, the live summary also shows whether the router reported a battery reading; an explicit no-battery status takes precedence over a stale level.
