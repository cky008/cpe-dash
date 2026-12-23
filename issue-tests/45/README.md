# ZTE G5 Pro MC8512 · issue #45

Use the latest FengSui release (v1.11.2 or later). The [original report](https://github.com/cky008/cpe-dash/issues/45) used v1.9.6. Its title and export say B04, while the form says B07. Start with the version shown on the router today.

## A short read-only check

Refresh nearby cells or connected devices once. Share the firmware, FengSui version, LTE/SA/NSA mode, and whether the list was populated, empty or unavailable. A reviewed device report from **FengSui settings → Device** helps. No lock change, SMS or capture is needed. The optional `--live` summary includes the presence of an operator code and the number of NR carriers shown, without their values.

只读复测任选一项即可。刷新一次「附近的基站」或「已连接设备」，说明当前固件、烽燧版本、LTE/SA/NSA 模式，以及列表有数据、为空还是不可用。可附上自己检查过的设备报告。无需改锁频、发短信或抓包。

## Optional full test

Before `--live`, refresh cellular settings in FengSui or use `get_cellular_settings` with `refresh: true`. The script only reads the cache. An empty or stale cache says nothing about whether the router supports a setting.

运行 `--live` 前，先在烽燧刷新蜂窝设置，或调用 `get_cellular_settings` 并传入 `refresh: true`。脚本只读缓存。缓存为空或已过期时，无法判断路由器是否支持某项设置。

1. Open **FengSui settings → Device → Start agent test**, then give the agent the [English prompt](prompt.en.md) or [中文提示词](prompt.zh.md). It covers all 27 features, including SMS. Have it export the device report before and after the test. On a busy device, also export after each group of writes so the rolling history retains both the change and its restoration.
2. Download [retest-mc8512.py](retest-mc8512.py) with **Download raw file**. It needs Python 3.8+ and the standard library. Run the first command on the FengSui host, or replace localhost with its LAN IP address. Enter a FengSui read token at the hidden prompt. The offline commands use local files and need no credentials.

```sh
python3 retest-mc8512.py --lang en --live http://localhost:18384
python3 retest-mc8512.py --lang en --report after.json --before before.json
python3 retest-mc8512.py --lang en --har native.har
```

3. To compare the router directly, pause FengSui, sign in to the router's own page and use the normal controls. For an optional capture, start recording **after** signing in. Test LTE, SA and NSA separately. Save a sanitized HAR, sign out, resume FengSui and confirm the WAN has returned. Run the third command locally. It shows known method names, which fields were present, band counts and whether the LTE list contained B71. It never outputs session IDs, addresses, cell identifiers, phone numbers, APN credentials or SMS content. A capture without request or response bodies may produce an empty or partial summary.
4. Share the two device reports and the reviewed summaries. With `--before`, the summary takes reads from the latest report. For writes, `checks` uses each feature’s last result between the two exports and `writes` lists all actions in that interval in time order. Export both reports after upgrading. The script skips writes with invalid or missing timestamps. Before v1.10.0, an accepted scan could return no operators, so that entry alone cannot confirm operator selection. Without a baseline, `checks` can include older results. For an NR-only lock, note whether the LTE list including B71 stayed unchanged, and whether unlocking restored the original settings. Send a HAR privately only if more evidence is needed. [HAR instructions](https://fengsui.iocky.com/en/docs/other-routers/#har)

如需完整复测，升级后先导出基线，按[中文提示词](prompt.zh.md)逐项实测并恢复，再导出报告。加上 `--before` 后，读取结果来自最新报告，`checks` 中各项写入只看两次导出之间的最后一次结果，`writes` 按时间列出这段时间的操作。工具会跳过时间无效或缺少时间的写入。两份报告都应在升级之后导出。v1.10.0 之前，搜网被接受也可能没有返回任何运营商，不能仅凭这条记录确认选网可用。不加基线时，`checks` 可能包含旧结果。只锁 5G 时，记录 LTE 列表（包括 B71）是否保持原样、解锁后原设置是否恢复。上面三个命令把 `--lang en` 改为 `--lang zh` 即可。Windows 可把 `python3` 换为 `py -3`。登录原厂管理页前先暂停烽燧，结束时退出网页、恢复连接。对外分享前请自己核对输出。[抓包与发送步骤](https://fengsui.iocky.com/docs/other-routers/#har)

The HAR summary distinguishes a decimal or hexadecimal LTE mask from the full explicit list. It reports a band count and B71 presence for each.

The summary also keeps the LTE cell lock request and the network mode change during a reset. `clearsLteCell: true` means the request asked to clear the lock. Check the router’s subsequent readings to confirm the result. The summary leaves out the PCI and channel values.

摘要也保留解锁时的 LTE 小区请求和网络制式变更。`clearsLteCell: true` 表示请求解除锁定，是否生效还要看路由器随后的读数。摘要不显示 PCI 和频点的具体值。
