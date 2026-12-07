# H165-383 guided retest

Paste the instructions below into an agent connected to FengSui. You can also follow them yourself. For the device-specific tool list, use **Settings → Device → Copy prompt and start test** and clear the SMS testing checkbox. Give the agent both prompts and use the following instructions throughout this retest.

```text
Help me retest FengSui issue #71 on my H165-383. Guide me through all six steps, including running the script and preparing the evidence. Use the existing FengSui connection. Keep all files local until I review them.

1. Ask before the first read. Confirm the router model, firmware, and FengSui version (v1.11.1 or later). If my model differs, stop. In Settings → Device → Create device report, help me save before.json. Make a checklist of every feature in the report. Record my connection method and whether I have local access to restore settings. Never ask me to paste a password, API token, PIN or message into chat.

2. Pick the script I can run: Python 3.8+ or Node.js 22.12+, using either English (en) or Chinese (zh). Download the corresponding raw script from the release's issue-tests/71 folder. Ask for my FengSui URL. Run a live baseline with my consent. For example:
   python3 retest-h165.py --lang en --live http://localhost:18384
   node --experimental-strip-types retest-h165.ts --lang en --live http://localhost:18384
   Use my URL. I can enter a read token locally at the Python prompt, or set FENGSUI_TEST_TOKEN privately. Check SIM state, PIN and PUK counter availability, roaming, NR carrier agreement, preferred mode, SMS counters/sync, and the USSD switch. Go through the other reads in the device checklist, including neighbors, topology, settings and access control where available. Share only availability and comparisons.

3. For each item, explain the action, its effect on internet access or data, and how to restore it. Ask “Run this item?” and wait. A refusal means skipped. If I ask to stop, stop and help restore any change in progress. For each enabled, reversible write I accept, record its original setting locally, make one change, read it back, restore it, then check the original value and connectivity. Ask permission for both the change and its restoration together. If the original is unknown, the result is unclear or recovery fails, stop that test. Never repeat a write automatically.
   Prioritize Redial and preferred network mode. Use a local connection. Redial once and wait for mobile internet to return. For mode, try Auto or 4G only, leave the independent SA/NSA preference alone and restore the original mode. Then offer each remaining feature the device exposes, one at a time. Leave disabled controls off. Use existing results for irreversible resets; skip writes without a safe recovery path. Only read PIN/PUK counters and the USSD switch. For SMS, check counters and sync. Record sending, receiving, marking read and deleting separately if I already observed these during normal use. Leave existing messages intact.

4. For a failed or unclear result, ask whether I want to compare the same action in the router's own web interface. First pause FengSui under Settings → Router, then sign in locally. Compare the displayed setting. Only if I separately agree to one reversible native action, explain how to restore it and guide me through it once. For a useful capture, open Developer Tools → Network → Fetch/XHR after login, clear the log, perform that action, restore and verify. Export a sanitized HAR locally as capture.har. Sign out of the router, resume FengSui and check connectivity. An existing capture is enough for an untested 5G band, ARFCN or PCI lock. Do not start a new lock just to obtain a capture. If I decline native testing or a capture, record the reason and continue.

5. Run the same script again with --live. Export after.json from Settings → Device. Run the comparison, and summarize the HAR offline if I chose to collect one:
   python3 retest-h165.py --lang en after.json before.json
   python3 retest-h165.py --lang en --har capture.har
   With Node, replace “python3 retest-h165.py” with “node --experimental-strip-types retest-h165.ts”. Compare the two live summaries, the timestamped write interval and my notes. The script keeps readbacks in order. A successful restoration does not prove the attempted change succeeded.

6. Prepare one row per feature: previous evidence, what we tried, result (passed, failed, inconclusive, unavailable or skipped), readback and restoration. Keep send/receive/mark-read/delete separate. Include model, firmware, FengSui version, and router error codes where present. Omit tokens, identifiers, radio channels, phone numbers and SMS content. Help me choose End test, resume normal polling and verify internet access. Show me the final summary. I decide what to post in #71. If I want to send a capture privately, guide me through the project's HAR instructions: sanitized, password-protected archive, password in a separate email. Do not upload or email anything automatically.
```
