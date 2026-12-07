# ZTE G5 Pro MC8512 · issue #45

Retest the router with FengSui v1.11.2. The original report used v1.9.6. Its title and exported report say B04, while the firmware form says B07. Start with the version shown on your router today. [Original report](https://github.com/cky008/cpe-dash/issues/45)

1. Open **Settings → Device → Start agent test**, then give the agent the [English prompt](prompt.en.md) or [中文提示词](prompt.zh.md). It covers all 27 features, including SMS. Have it export the device report before and after the test. On a busy device, also export after each group of writes so the rolling history retains both the change and its restoration.
2. Download [retest-mc8512.py](retest-mc8512.py) with **Download raw file**. It needs Python 3.8+ and the standard library. Run the first command on the FengSui host, or replace localhost with its LAN IP address. Enter a FengSui read token at the hidden prompt. The offline commands use local files and need no credentials.

```sh
python3 retest-mc8512.py --lang en --live http://localhost:18384
python3 retest-mc8512.py --lang en --report after.json --before before.json
python3 retest-mc8512.py --lang en --har native.har
```

3. To compare the router directly, pause FengSui, sign in to the router's own page and use the normal controls. For an optional capture, start recording **after** signing in. Test LTE, SA and NSA separately. Save a sanitized HAR, sign out, resume FengSui and confirm the WAN has returned. Run the third command locally. It shows known method names, which fields were present, band counts and whether the LTE list contained B71. It never outputs session IDs, addresses, cell identifiers, phone numbers, APN credentials or SMS content. A capture without request or response bodies may produce an empty or partial summary.
4. Share the two device reports and the reviewed summaries. The report's `checks` can include older results. The script's `writes` lists only actions between the two export times on the same firmware, in time order. Tell us which action changed the setting and which restored it. Send a HAR privately only if more evidence is needed. [HAR instructions](https://fengsui.iocky.com/en/docs/other-routers/#har)

中文：升级后先导出基线，按[中文提示词](prompt.zh.md)逐项实测并恢复，再导出报告。上面三个命令把 `--lang en` 改为 `--lang zh` 即可。Windows 可把 `python3` 换为 `py -3`。登录原厂管理页前先暂停烽燧，结束时退出网页、恢复连接。对外分享前请自己核对输出。原始 HAR 仅通过维护者邮箱私下发送。[抓包与发送步骤](https://fengsui.iocky.com/docs/other-routers/#har)

The HAR summary distinguishes a decimal or hexadecimal LTE mask from the full explicit list. It reports a band count and B71 presence for each.
