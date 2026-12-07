# H165-383 retest for issue #71

Use this kit with FengSui v1.11.1 on the H165-383. The scripts need either Python 3.8+ or Node.js 22.12+. Download one script using **Download raw file**. Neither requires additional packages.

- [English agent prompt](prompt.en.md) · [中文智能体提示词](prompt.zh.md)
- [Python script](retest-h165.py) · [Node script](retest-h165.ts)
- [Original device report](https://github.com/cky008/cpe-dash/issues/71)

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
