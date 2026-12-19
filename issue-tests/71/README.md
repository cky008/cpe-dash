# H165-383 retest for issue #71

Use the latest FengSui release (v1.11.1 or later) on the H165-383. The scripts need either Python 3.8+ or Node.js 22.12+. Download one script using **Download raw file**. Neither requires additional packages.

- [English agent prompt](prompt.en.md) · [中文智能体提示词](prompt.zh.md)
- [Python script](retest-h165.py) · [Node script](retest-h165.ts)
- [Original device report](https://github.com/cky008/cpe-dash/issues/71)

## Status

The retest on 4.4.0.1(H1600SP1C983) with FengSui 1.11.5 confirmed every feature FengSui did on this model at the time. 5G band locking, cell locking, the router switches, Wi-Fi 7, antennas and access control came later and still need a report. On the tester’s network, SMS went out and came in only with the router’s 5G mode set to SA.

烽燧 1.11.5 在 4.4.0.1(H1600SP1C983) 上的复测确认了烽燧当时在这个型号上做的每项功能。5G 锁频、锁小区、路由器开关、Wi-Fi 7、天线和访问控制是之后才加的，还等真机报告。报告人的网络上，路由器的「5G 模式」设为 SA 时短信才能收发。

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
