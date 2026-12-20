# H165-383 guided retest: the writes added after v1.11.5

Your earlier retests confirmed 14 features on 4.4.0.1(H1600SP1C983). This round covers what came after: 5G band lock, 4G and 5G cell lock, the 5G mode (SA / NSA / SA + NSA), UPnP, DMZ and the firewall, Wi-Fi 7, the antenna, and access control. It also checks how the router writes the bands of a lock.

Paste the instructions below into an agent connected to FengSui, or follow them yourself. For the device-specific tool list, also use **Settings → Device → Copy prompt and start test** and give the agent both prompts. Every item is optional.

```text
Help me retest FengSui issue #71 on my H165-383: the writes added after v1.11.5. Use the existing FengSui connection. Keep all files local until I review them. Never ask me to paste a password, API token, phone number or message into chat.

1. Ask before the first read. Confirm the router model, firmware and FengSui version (the release named in #71, or later). If the model differs, stop. Help me save before.json from Settings → Device → Create device report. Record how I am connected (cable or Wi-Fi) and whether I can reach the router's own page to restore settings.

2. Pick the script I can run: Python 3.8+ or Node.js 22.12+, English (en) or Chinese (zh). Download the raw script from issue-tests/71 on the main branch. Run it on the baseline:
   python3 retest-h165.py --lang en before.json
   node --experimental-strip-types retest-h165.ts --lang en before.json
   "writeAccess" says which of this round's writes are open on my router: skip any that is not "enabled" or "verified". "lockFreqAllBands" says how the router named locked bands when FengSui last identified it. With my consent, refresh cellular settings once with get_cellular_settings({refresh: true}), then run the script with --live and my FengSui URL. I can enter a read token at the Python prompt or set FENGSUI_TEST_TOKEN privately. Note "preferredMode" and "fiveGMode".

3. Offer the items below one at a time. For each, explain what it changes, how it can affect my internet or Wi-Fi, and how to put it back. Ask "Run this item?" and wait; a refusal means skipped. Read the current value first, make one change, read it back, put the original back, and check the internet. Ask once for the change and its restoration together. Never repeat a write automatically. If the original is unknown or the result is unclear, stop that item. If I ask to stop, help me restore whatever is in progress.
   a. 5G band lock. Read the 5G band I am on now from get_cpe_telemetry. Lock to that band only with lock_band (5G bands only, leave the 4G bands out), check the internet, then unlock_rf_locks. If the internet stays down for 3 minutes, FengSui writes the earlier setting back by itself; tell me that before we start.
   b. Cell lock. From list_neighbor_cells, lock the cell I am connected to now with lock_cell, check the internet, then unlock_rf_locks. Do 4G first, then 5G if I agree. Keep channel numbers and PCIs out of chat and notes.
   c. 5G mode. Only with the network mode on Automatic. Use set_network_mode with mode "auto" and a different fiveGMode, check the internet, then set it back. On my network SMS worked only with SA, so end on SA unless I say otherwise. This part was never checked on a real router; say so before asking.
   d. Router switches. Read get_router_settings. Offer UPnP first (harmless to toggle). Offer DMZ and the firewall switches only if I want to; explain that DMZ on exposes one device and firewall off lowers protection. Change one with set_security_switches and change it back.
   e. Wi-Fi 7 multi-link (MLO) and dual-band steering. Warn that Wi-Fi may drop for a moment; I should be on a cable or able to reconnect. Change one with set_wifi_and_antenna and change it back.
   f. Antenna. Only if I know which antennas are connected. Note the antenna in use, switch with set_wifi_and_antenna, read back, then return to the original (usually auto). Other projects number internal and external the other way round, so a mismatch here is a useful result, not a failure on my side.
   g. Access control. Only with a test device I name, never the device running FengSui or this agent. Read get_access_control. Block the test device with set_wifi_mac_filter or set_device_internet_access, check it is blocked, then unblock it. If I agree, add a short internet time rule for it with manage_internet_time_rule and remove it again.

4. Optional: how the router writes the bands of a lock. FengSui writes them as a hex mask, the H168-383's way; some other Huawei models write "41,78". Ask whether I want to check. If yes: pause FengSui under Settings → Router, sign in to the router's own page, lock TWO 5G bands there, and sign out. Resume FengSui, press Test connection in Settings → Router, then create a device report and run the script on it. "lockFreqAllBands" now says "band list" or "hex mask"; with two bands locked, "digits only" also means a mask. Then remove the lock on the router's page or with unlock_rf_locks, and check the internet. If I also want a capture: after signing in to the router's page, open Developer Tools → Network → Fetch/XHR, clear the log, make that one lock, export a sanitized HAR locally as capture.har, and summarize it with --har capture.har (it shows only "all_bands=list", "=mask" or "=digits", never the bands).

5. Create after.json from Settings → Device and compare:
   python3 retest-h165.py --lang en after.json before.json
   With Node, replace "python3 retest-h165.py" with "node --experimental-strip-types retest-h165.ts". "actions" shows the last result of each write since the baseline, "writeSequence" every read-back in order. A successful restoration does not prove the change itself worked; my notes on what I saw count too.

6. Prepare one row per item: what we tried, the result (passed, failed, inconclusive, unavailable or skipped), the read-back, and whether the original came back. Add model, firmware, FengSui version, router error codes where present, and the "lockFreqAllBands" result. Leave out tokens, identifiers, channels, PCIs, phone numbers and SMS content. Help me end the test, resume normal polling and check the internet. Show me the summary; I decide what to post in #71. Do not upload or email anything.
```

If a lock leaves you offline, wait 3 minutes: FengSui puts the earlier setting back by itself. If it does not, press *Remove all locks* in *Network & security controls*, or remove the lock on the router's own page.
