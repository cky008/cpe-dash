---
title: API reference
description: Call FengSui from scripts, dashboards and home automation with a token: how to authenticate, the endpoints and what they return, live events and Prometheus metrics.
section: Manage
order: 16
---

FengSui's web console runs on this REST API. Scripts, dashboards and home automation can call the same endpoints with a token: read the signal and its history, refresh now, lock bands, send and read SMS, or follow live events.

For AI agents, use [MCP](agents.md) instead: it adds tool descriptions and tighter limits on top of this API.

## Get a token

Create a token in the console under FengSui settings → Tokens & AI. It is shown once, so copy it right away and choose "I have copied it" (closing the settings before that asks first). You can give it a lifetime (1 to 365 days, or none) and revoke it at any time (see [Security and privacy](security.md)).

Every token can read the router's data and have FengSui refresh it now. Anything else needs a permission, ticked when you create the token or later with "Permissions" on an existing one under FengSui settings → Tokens & AI:

| Permission | Allows |
| :--- | :--- |
| None ticked | Read the signal, history, nearby cells, connected devices, router settings, alerts and the audit log; refresh them now |
| Read SMS and codes | Read threads, contacts and Recently deleted, sync and preview messages; SMS events in the live stream |
| Change the router | Band and cell locks, unlocking, UPnP / DMZ / firewall, Wi-Fi 7, the antenna, mobile data, redial, restart, resetting the breaker |
| Manage devices' internet access | Block or unblock a device's Wi-Fi, the Wi-Fi MAC filter, internet schedules |
| Send and delete SMS, edit contacts | Send, mark read, delete and restore messages; edit and import contacts |

> [!NOTE]
> A token's permissions are the same through REST and through [MCP](agents.md).

Only a signed-in console can read or change SMS forwarding settings, change console settings or permanently delete messages from Recently deleted. Any token gets `403 CONSOLE_ONLY`. Forwarding does not give agents permission to message a recipient. Tokens see forwarded copies with the text hidden and receive no sent events for those copies. The console's own endpoints (`/api/auth/*`, `/api/setup/*`, `/api/console/*`) are closed to tokens and omitted below.

## Make a request

Put the token in the `Authorization` header:

```bash
# Read
curl -H "Authorization: Bearer <token>" http://<NAS IP>:18384/api/telemetry

# Change something: POST with a JSON body
curl -X POST \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"mode":"auto"}' \
  http://<NAS IP>:18384/api/control/antenna
```

- **Every `POST` needs `Content-Type: application/json`**; send `{}` when there are no parameters. A body may be up to 64 KiB (4 MiB for a contacts import).
- **Reading never signs in to the router.** A `GET` answers from FengSui's latest data in memory, so you can call it often. By default FengSui reads the signal every 5 seconds (`POLL_INTERVAL_MS`) and scans nearby cells and connected devices every 60 seconds (`NEIGHBOR_SCAN_INTERVAL_MS`); see [Configuration](configuration.md).
- **Refreshing and changing sign in to the router.** The router allows one admin session at a time, so FengSui queues every request and runs them one by one. Do not call the refresh endpoints in a tight loop.
- **FengSui steps aside while someone is signed in to the router's own page**: a refresh or change then answers `409 BROWSER_SESSION_YIELDED` and does nothing.
- **When you use a host name** (behind a reverse proxy, say), add it to `ALLOWED_HOSTS`, or requests answer `421 MISDIRECTED_HOST` (see [Security and privacy](security.md#reverse-proxy)).
- **Token requests need no `X-Requested-With`.** Only a browser calling with the console's sign-in cookie needs it, as the cross-site request forgery (CSRF) check.
- **Identifiers are masked by default.** With a token, the IMEI keeps its first 6 digits, the IMSI its operator code, numbers, MACs and WAN addresses only a part, and cell identities and device names are hidden. Each token decides this for itself: its row under FengSui settings → Tokens & AI shows whether **Mask device identifiers** is on, and you can change it at any time. The signed-in console sees the real values.

<a id="errors"></a>

## Answers and errors

A success answers `200` with `ok: true` and the data in fields next to it. A band lock, for example, answers (shortened):

```json
{ "ok": true, "lockState": { "mode": "band_lock", "lteBands": [1, 3], "nrBands": [] } }
```

A failure answers with its HTTP status and `ok: false`:

```json
{ "ok": false, "errorCode": "VALIDATION_ERROR", "message": "…" }
```

Have scripts go by `errorCode`, never by `message`: the message may be in Chinese or English, and its wording changes. The error codes a script can meet:

<!-- api-errors:begin -->
| Status | `errorCode` | Meaning |
| :--- | :--- | :--- |
| 400 / 413 / 415 | `BAD_PAYLOAD` | The body is not a JSON object, is too large, or lacks `Content-Type: application/json` |
| 400 | `VALIDATION_ERROR` | A parameter is wrong: a band the router does not support, a missing `confirm: true` |
| 401 | `UNAUTHORIZED` | No token, or a wrong or revoked one |
| 401 | `TOKEN_EXPIRED` | The token has expired. Renew it in the console under FengSui settings → Tokens & AI and it works again, with the same value |
| 403 | `READ_ONLY_TOKEN` | This token may change nothing |
| 403 | `TOKEN_NOT_PERMITTED` | The token lacks the permission; `permission` names it |
| 403 | `CONSOLE_ONLY` | Only a signed-in console may do this |
| 403 | `RECIPIENT_NOT_ALLOWED` | A token's SMS to a number the owner never saved or messaged (the agent send policy is `known`); nothing was sent |
| 404 | `NOT_FOUND` | No such endpoint (also `/metrics` while it is off) |
| 404 | `SMS_DISABLED` | SMS is turned off (`SMS_ENABLED=false`) |
| 405 | `METHOD_NOT_ALLOWED` | Wrong method, such as `GET` where `POST` is needed |
| 409 | `BROWSER_SESSION_YIELDED` | Someone is signed in to the router's own page; FengSui stepped aside and did nothing |
| 409 | `PEER_DAEMON_ACTIVE` | FengSui on another machine manages this router; this one stands by |
| 409 | `CPE_NOT_CONFIGURED` | No router connection yet: finish the setup in the console |
| 409 | `DEVICE_UNVERIFIED_READ_ONLY` | FengSui does not implement this write on this router; nothing was sent |
| 409 | `DEVICE_WRITE_DISABLED` | This write is turned off under FengSui settings → Device; nothing was sent |
| 409 | `DEVICE_NOT_IDENTIFIED` | The router is not identified yet (its model, or what this write depends on); nothing was written |
| 409 | `ROUTER_PAUSED` | The connection to the router is paused (FengSui settings → Router); nothing was sent. `pause.untilIso` is when it resumes by itself |
| 409 | `CONNECTION_CHANGED` | The router connection was pointed at another router (another address or another brand) while this write was waiting; nothing was sent |
| 421 | `MISDIRECTED_HOST` | The host name you used is not allowed; add it to `ALLOWED_HOSTS` |
| 423 | `CIRCUIT_BREAKER_OPEN` | The router password is wrong or its account is locked, so FengSui stopped signing in; fix it under FengSui settings → Router |
| 429 | `RATE_LIMITED` | Too many failed sign-ins; try again after `retryAfterSec` seconds |
| 429 | `SMS_RATE_LIMITED` | A token's SMS beyond the agents' hourly budget (shared with MCP `send_sms`); nothing was sent |
| 429 | `SSE_LIMIT_REACHED` | Too many live event connections |
| 500 | `INTERNAL_ERROR` | Something went wrong inside FengSui |
| 502 | `CPE_UPSTREAM_ERROR` | The router did not answer, or answered with an error |
| 502 | `SMS_SEND_FAILED` | The router took the message but reports that sending failed |
| 503 | `QUEUE_FULL` | Too many requests queued, or FengSui is stopping |
| 503 | `WRITE_OUTCOME_UNKNOWN` | FengSui stopped while this write was in its session: it may or may not have taken effect. Read the current state before sending it again |
<!-- api-errors:end -->

<a id="endpoints"></a>

## Endpoints

The Permission column names what a token needs beyond reading. A request that changes something (a router setting, a message, a contact) needs `"confirm": true` in its body; without it the answer is `400 VALIDATION_ERROR` and nothing is done. The examples carry it. The request and answer fields of each endpoint are in the developer notes' [API contract](../../dev/api.md) (in Chinese).

Before editing either MAC list or an internet time rule, call `POST /api/access-control/refresh`. You can pass `accessControl.routerRevision` from the response as `expectedRouter` on each write. Use the same value for both steps of a combined block. To protect edits made in another window, pass the `revision` from the corresponding `firewallMacFilter`, `wifiMacFilter` or `timeRules` object under `accessControl` as `expectedRevision`. Each table has its own version. Switching routers invalidates the confirmation. A failed second step leaves the first change in place. Identify a time rule for deletion by its `id` alone. To change UPnP, DMZ or the firewall switches, you can pass `settings.routerRevision` from `POST /api/settings/refresh` as `expectedRouter` on `POST /api/control/security`. When you turn on the firewall or its MAC filter, you can also pass `accessControl.firewallMacFilter.revision` as `expectedRevision`: FengSui then checks the list first, reading only, and answers `400 VALIDATION_ERROR` without writing if the list changed or would cut off a protected device.

<!-- api-routes:begin -->
### Reading

| Method | Path | Permission | What it does |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/telemetry` | Any token | The latest signal, carriers, rates, traffic and WAN state, with the lock state and recent alerts |
| `GET` | `/api/timeseries` | Any token | Read historical rates, RSRP and SINR. `?preset=1h` (or `6h`, `12h`, `24h`, `7d`, `30d`, `1y`), or `?preset=custom&fromMs=…&toMs=…` |
| `GET` | `/api/year-reports` | Any token | List saved copies. Read retained history with `?year=2026` or `?year=auto` (last year in January, this year otherwise). Use `?id=…` for a saved copy. Add `&date=YYYY-MM-DD` to include hourly data for one day. `trend` is the part with only a history curve: speed, signal and temperature, never usage or time online, and a peak may be known only as a time span. `dates` lists the dates with statistics; `usage` says that bytes were measured. Older copies have neither field. `traffic.total` and `traffic.months[].bytes` are what FengSui measured itself. A month whose record has gaps, and for which the router's counter can be taken for that month's, also carries `router`, the router's own count of it (it can be too low, and in a few cases too high), and `traffic.shown` is then the year's usage as the console shows it |
| `GET` | `/api/neighbors` | Any token | Nearby cells, from the last scan |
| `GET` | `/api/topology` | Any token | Connected devices |
| `GET` | `/api/settings` | Any token | Router settings: UPnP, DMZ, firewall, Wi-Fi 7, antenna, mobile data |
| `GET` | `/api/access-control` | Any token | Wi-Fi and firewall MAC lists and internet schedules |
| `GET` | `/api/cellular` | Any token | The cellular settings as last read: the network mode and the ones the router offers, the SIM slots it can switch between, how the operator is chosen, the access point (APN), the router's own data limit |
| `GET` | `/api/session/status` | Any token | How FengSui stands with the router: yielding, breaker, what self-healing is doing |
| `GET` | `/api/device/profile` | Any token | The identified model, firmware and capabilities, and its row of Supported devices (no identifiers) |
| `GET` | `/api/alerts` | Any token | The last 100 alerts, and delivery counts per notification channel |
| `GET` | `/api/audit` | Any token | The audit log: who changed what, and when (`?limit=`, up to 500) |

### Refreshing

| Method | Path | Permission | What it does |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/telemetry/refresh` | Any token | Read the signal now |
| `POST` | `/api/neighbors/scan` | Any token | Scan for nearby cells now |
| `POST` | `/api/topology/refresh` | Any token | Read the connected devices now |
| `POST` | `/api/settings/refresh` | Any token | Read the router settings now |
| `POST` | `/api/access-control/refresh` | Any token | Read the Wi-Fi and firewall MAC lists and schedules now |
| `POST` | `/api/cellular/refresh` | Any token | Read the cellular settings now |

### Router controls

| Method | Path | Permission | What it does | Example body |
| :--- | :--- | :--- | :--- | :--- |
| `POST` | `/api/control/band-lock` | Change the router | Lock bands (`lteBands`, `nrBands`, `"all"` for every band; the type you leave out stays as it is) | `{"lteBands":["B1","B3"],"confirm":true}` |
| `POST` | `/api/control/cell-lock` | Change the router | Lock a cell; without `pci`, lock the channel only | `{"rat":"NR","band":"N78","arfcn":650000,"pci":211,"confirm":true}` |
| `POST` | `/api/control/unlock` | Change the router | Clear the locks FengSui supports on this router | `{"confirm":true}` |
| `POST` | `/api/control/reboot` | Change the router | Restart the router | `{"confirm":true}` |
| `POST` | `/api/control/reconnect` | Change the router | Redial the mobile connection (no restart) | `{"confirm":true}` |
| `POST` | `/api/control/security` | Change the router | UPnP, DMZ and firewall (`upnpEnabled`, `dmz`, `firewall`; send only what changes) | `{"upnpEnabled":false,"confirm":true}` |
| `POST` | `/api/control/wifi7` | Change the router | Wi-Fi 7 multi-link (`mloEnable`) and dual-band steering (`dbhoEnable`) | `{"mloEnable":true,"confirm":true}` |
| `POST` | `/api/control/antenna` | Change the router | Antenna: `auto`, `internal`, `external` | `{"mode":"auto","confirm":true}` |
| `POST` | `/api/control/mobile-data` | Change the router | Turn mobile data on or off | `{"enabled":true,"confirm":true}` |
| `POST` | `/api/neighbors/router-scan` | Change the router | Have the router itself scan for nearby cells: it goes offline for up to a minute while it scans, and the answer may take two | `{"confirm":true}` |
| `POST` | `/api/control/network-mode` | Change the router | Network mode: one of `auto`, `nr_sa`, `nr_nsa`, `nr_lte`, `lte`, `lte_tdd`, `lte_fdd`, `lte_wcdma`, `wcdma`, `gsm` that the router offers (see `GET /api/cellular`); on a router that keeps the 5G mode apart (H165-383, some Pinsu firmware), `fiveGMode` too: `sa`, `nsa` or `sa_nsa`, with `auto` only (`nr_sa` takes `sa` only). If the WAN stays down 3 minutes, FengSui puts the earlier mode back | `{"mode":"auto","confirm":true}` |
| `POST` | `/api/control/operator-scan` | Change the router | Search for the networks in range: up to a minute, and the connection may drop meanwhile | `{"confirm":true}` |
| `POST` | `/api/control/operator` | Change the router | Choose the operator: `auto` hands the choice back to the router, `manual` with `plmn` (and an optional `rat`) keeps it on one network. If the WAN stays down 3 minutes, FengSui puts the earlier choice back | `{"mode":"auto","confirm":true}` |
| `POST` | `/api/control/sim-slot` | Change the router | Switch the SIM slot: `physical` (the card in the tray) or `embedded` (a built-in card, `index` says which). If the WAN stays down 3 minutes, FengSui switches back | `{"kind":"physical","confirm":true}` |
| `POST` | `/api/control/sim-pin` | Change the router | The SIM PIN: `enter` it, or `lock` / `unlock` to turn "ask for the PIN at every start" on or off. Sent once, and not at all when the router reports no attempts count or one attempt left. `accepted: false` means the card refused it | `{"action":"enter","pin":"1234","confirm":true}` |
| `POST` | `/api/control/airplane-mode` | Change the router | Airplane mode: turning it on takes the router off the mobile network, and FengSui never turns it off on its own | `{"enabled":false,"confirm":true}` |
| `POST` | `/api/control/roaming` | Change the router | Data roaming: whether data is used while roaming | `{"enabled":false,"confirm":true}` |
| `POST` | `/api/control/apn` | Change the router | The access point (APN): `auto` lets the router pick for the SIM card, `manual` takes `apn` (and optional `ipType`, `auth`, `username`, `password`). If the WAN stays down 3 minutes, FengSui switches back | `{"mode":"auto","confirm":true}` |
| `POST` | `/api/control/data-limit` | Change the router | The router's own data limit: `enabled`, `bytes`, `alertPercent` (the share at which it warns) | `{"enabled":false,"confirm":true}` |
| `POST` | `/api/control/traffic-reset` | Change the router | Clear the traffic counters the router itself keeps | `{"confirm":true}` |
| `POST` | `/api/control/ussd` | Change the router | USSD: send a code (`code`); `action` `reply` answers the operator's question, `cancel` ends the session. The answer is text the operator wrote | `{"code":"*100#","confirm":true}` |
| `POST` | `/api/session/reset-breaker` | Change the router | Reset a breaker the router's account lock (108007) tripped, and reload `.env`; for a wrong password, correct it under FengSui settings → Router | `{"confirm":true}` |
| `POST` | `/api/session/pause` | Change the router | Pause the connection to the router for `minutes` (1–120): FengSui does not sign in or send it anything until then, and resumes by itself; refused while a change is being made or is still watched | `{"minutes":30,"confirm":true}` |
| `POST` | `/api/session/resume` | Change the router | End the pause and take the router up again | `{"confirm":true}` |
| `POST` | `/api/control/port-forwarding` | Change the router | Replace all port forwards. Check reserved ports in portForward and confirm which LAN services to expose. Enabled rows take effect once saved. Limiting the source does not disable a rule. | `{"revision":"<portForward.revision>","rules":[{"name":"Lab","enabled":false,"protocol":"tcp","wanPorts":"9443","lan":"192.0.2.21","lanPorts":"443","remote":"198.51.100.10"}],"confirm":true}` |
| `POST` | `/api/control/sip-alg` | Change the router | Change SIP ALG. Read sipAlg first and keep the port unchanged when disabling. | `{"revision":"<sipAlg.revision>","enabled":true,"port":5060,"confirm":true}` |

### Devices' internet access

| Method | Path | Permission | What it does | Example body |
| :--- | :--- | :--- | :--- | :--- |
| `POST` | `/api/control/wifi-access` | Manage devices' internet access | Block or unblock one device's Wi-Fi (`block`, `unblock`) | `{"action":"unblock","macAddress":"02:00:5E:10:00:01","confirm":true}` |
| `POST` | `/api/control/wifi-mac-filter` | Manage devices' internet access | The Wi-Fi MAC filter: `off`, `deny`, `allow`, or add and remove entries | `{"mode":"off","confirm":true}` |
| `POST` | `/api/control/firewall-device-access` | Manage devices' internet access | Block one device by adding it to the deny list or removing it from the allow list. Restore reverses this. | `{"action":"unblock","macAddress":"02:00:5E:10:00:01","confirm":true}` |
| `POST` | `/api/control/firewall-mac-filter` | Manage devices' internet access | Edit the firewall MAC list, or change policy with a complete replacement list | `{"remove":["02:00:5E:10:00:01"],"confirm":true}` |
| `POST` | `/api/control/time-rule` | Manage devices' internet access | Create or update a single-device schedule. Deleting by ID removes the whole window for all members. | `{"action":"delete","id":"1","confirm":true}` |
| `POST` | `/api/lan-settings/refresh` | Any token | Read one LAN or security panel. upnpMappings lists ports opened by devices. sipAlg shows its switch, port and conflicts. routerLog reads recent log lines on demand. Editable sections return their revision. A null settings means the read failed, not an empty list. hidden: true means the router does not show the list while its filter is off, not that the list is empty. | `{"section":"dhcp"}` |
| `POST` | `/api/control/ip-filter` | Manage devices' internet access | Replace and select one IP list. Read ipFilter, preserve existing rules and reserve device addresses first. Enabled rows take effect once saved if the firewall and this filter are on. | `{"revision":"<ipFilter.revision>","mode":"deny","rules":[{"enabled":true,"protocol":"tcp","lan":"192.0.2.21","wanPorts":"443"}],"confirm":true}` |
| `POST` | `/api/control/domain-filter` | Manage devices' internet access | Replace and select one domain list. Read domainFilter first and preserve other entries and their devices. Enabled rows take effect once saved if the firewall and this filter are on. | `{"revision":"<domainFilter.revision>","mode":"deny","rules":[{"enabled":true,"domain":"media.example.org","macAddresses":["02:00:5E:10:00:03"]}],"confirm":true}` |
| `POST` | `/api/control/device-nickname` | Manage devices' internet access | Use nickname.revision from the device list to set or restore a name, remove a FengSui nickname or resolve a conflict. nickname.reason tells why a name can only be saved in FengSui | `{"revision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","nickname":"Desk","confirm":true}` |
| `POST` | `/api/control/dhcp-reservation` | Manage devices' internet access | Reserve an IPv4 address for a device or remove its DHCP reservation. verified covers the reservation table only. The device may change address after it renews or reconnects. nameReplaced means the address is reserved but the router did not keep the name it was given | `{"action":"reserve","macAddress":"02:00:5E:10:00:02","ipAddress":"192.0.2.21","confirm":true}` |

### SMS

| Method | Path | Permission | What it does | Example body |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/sms/status` | Read SMS and codes | Message counts and sync state |  |
| `GET` | `/api/sms/forwarding` | Console only | SMS forwarding recipients, pauses and last result |  |
| `POST` | `/api/sms/forwarding` | Console only | Change SMS forwarding for new messages using the current revision | `{"action":"add","phone":"+353830000001","revision":0,"confirm":true}` |
| `GET` | `/api/sms/countries` | Read SMS and codes | Country and region calling codes |  |
| `GET` | `/api/sms/threads` | Read SMS and codes | Threads (`?filter=all`, `unread`, `otp`, and `&search=`) |  |
| `GET` | `/api/sms/thread` | Read SMS and codes | Every message of a thread (`?key=` a number or thread key) |  |
| `GET` | `/api/sms/contacts` | Read SMS and codes | Contacts (`?search=`) |  |
| `GET` | `/api/sms/trash` | Read SMS and codes | Messages in Recently deleted |  |
| `POST` | `/api/sms/preview` | Read SMS and codes | Preview a message: segments and encoding; nothing is sent | `{"phone":"+353830000001","content":"Hello"}` |
| `POST` | `/api/sms/sync` | Read SMS and codes | Sync messages now (`full` or `incremental`) | `{"mode":"incremental"}` |
| `POST` | `/api/sms/send` | Send and delete SMS, edit contacts | Send a message (`phone`, or up to 5 `phones`); sent once, never retried | `{"phone":"+353830000001","content":"Hello","confirm":true}` |
| `POST` | `/api/sms/read` | Send and delete SMS, edit contacts | Mark read (`uids` or `threadKey`) | `{"threadKey":"+353830000001","confirm":true}` |
| `POST` | `/api/sms/delete` | Send and delete SMS, edit contacts | Delete messages into Recently deleted | `{"uids":["<uid>"],"confirm":true}` |
| `POST` | `/api/sms/trash/restore` | Send and delete SMS, edit contacts | Put messages back from Recently deleted | `{"uids":["<uid>"],"confirm":true}` |
| `POST` | `/api/sms/trash/purge` | Console only | Delete messages in Recently deleted for good | `{"all":true,"confirm":true}` |
| `POST` | `/api/sms/contacts/upsert` | Send and delete SMS, edit contacts | Add or edit a contact | `{"phone":"+353830000001","name":"Example","confirm":true}` |
| `POST` | `/api/sms/contacts/delete` | Send and delete SMS, edit contacts | Delete a contact | `{"id":"<id>","confirm":true}` |
| `POST` | `/api/sms/contacts/import-vcf` | Send and delete SMS, edit contacts | Import vCards (the text of a `.vcf` file) | `{"vcf":"BEGIN:VCARD…","confirm":true}` |

### Other

| Method | Path | Permission | What it does |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/health` | No token | Liveness check: version, uptime, and 503 when the router queue is stuck |
| `GET` | `/api/events` | Any token | The live event stream (see [Live events](#events)) |
| `GET` | `/metrics` | Any token | Prometheus metrics (when turned on, see [Prometheus metrics](#metrics)) |
<!-- api-routes:end -->

The endpoints that change the router follow the console's rules: on every model, a write that FengSui does not implement, or that the router lacks the interface for, answers `409 DEVICE_UNVERIFIED_READ_ONLY`, and one you turned off under FengSui settings → Device answers `409 DEVICE_WRITE_DISABLED`; neither sends the router anything. While the model is unread, or FengSui has not yet seen what the write needs, it answers `409 DEVICE_NOT_IDENTIFIED` and writes nothing: try again in a moment (see [Other models and brands](other-routers.md#writes)).

<a id="events"></a>

## Live events

`GET /api/events` is a [Server-Sent Events](https://html.spec.whatwg.org/multipage/server-sent-events.html) stream. It opens with a `hello` (the current state) and then sends whatever changes:

```bash
curl -N -H "Authorization: Bearer <token>" http://<NAS IP>:18384/api/events
```

Each message has an `event:` (the name) and a `data:` line of JSON. Every 15 seconds a heartbeat line starting with `:` keeps the connection open (`SSE_HEARTBEAT_MS`); clients ignore it. The stream opens with a `retry:` line asking a client that reconnects by itself (an `EventSource`) to wait 5 to 10 seconds after a drop, so the clients of a restarting FengSui do not all come back at once. After a reconnect you get a new `hello`; FengSui does not replay what was sent while you were away.

<!-- api-events:begin -->
| Event | When it is sent |
| :--- | :--- |
| `hello` | Sent on connection with the current state, signal, locks and SMS counts. If `historyRevision` changed on reconnect, discard and reload the cached charts |
| `speed` | Rates when available (every 5 seconds by default). For a direction listed in `unreportedRates` (`download` or `upload`), zero is a placeholder for older clients |
| `telemetry` | Same as `telemetry` in `GET /api/telemetry`. Sent even when both rates are missing. When `device.connectionInferred` is true, the serving cell alone does not confirm internet access. For fields listed in `traffic.unreportedUsage` (`today`, `month`, `monthDownload` or `monthUpload`), zero is a placeholder for older clients |
| `neighbors` | A scan for nearby cells finished (every 60 seconds by default) |
| `topology` | The connected devices were read (every 60 seconds by default) |
| `settings` | The router settings were read or changed (never on a timer) |
| `access-control` | MAC lists or schedules were read or changed |
| `history:changed` | History settings were saved. Save `historyRevision` and refresh the charts. When clearLive is true, discard cached live speeds too |
| `settings:invalidated` | The current settings could not be confirmed. Discard cached settings until the next successful read. The payload is an empty object |
| `router:changed` | The connection or router changed. Discard the previous devices, access lists and settings. The payload is an empty object |
| `session:pause` | The connection to the router was paused, or the pause ended (resumed, or its time was up) |
| `session:avoidance` | Someone signed in to or out of the router's own page, so FengSui starts or stops stepping aside |
| `control:applied` | A write finished (from anywhere: the console, a token, an agent, self-healing) |
| `alert` | A new alert |
| `sms:new` | A new message arrived (one event each) (needs "Read SMS and codes") |
| `sms:sent` | A message was sent (from anywhere) (needs "Read SMS and codes") |
| `sms:updated` | Messages were marked read, deleted, restored or deleted for good (needs "Read SMS and codes") |
| `sms:sync` | An SMS sync finished (needs "Read SMS and codes") |
| `sms:status` | The SMS counts or sync state changed (needs "Read SMS and codes") |
| `contacts:updated` | The contacts changed (needs "Read SMS and codes") |
<!-- api-events:end -->

- Connections are limited: `SSE_MAX_CLIENTS` in all (32 by default) and 6 per address; past that, `429 SSE_LIMIT_REACHED`.
- When a token is revoked or expires, the streams it opened close at once.

<a id="metrics"></a>

## Prometheus metrics

Turn them on in the console under FengSui settings → Security (or set `METRICS_ENABLED=true` in `.env`), and `GET /metrics` answers in the [Prometheus](https://prometheus.io/docs/instrumenting/exposition_formats/) text format: the signal (RSRP, RSRQ, SINR), carriers and bandwidth, rates, traffic, the WAN state, SMS counts, what the router reports of itself (battery charge and charging, whether the SIM card waits for its PIN, airplane mode, roaming, its CPU and memory, each kind of temperature sensor), sessions and the queue, and FengSui's own memory, CPU and event-loop delay. The metrics carry no device identifiers. While they are off, `/metrics` answers `404`.

Any token can read the metrics; no permission is needed. A Prometheus scrape configuration:

```yaml
scrape_configs:
  - job_name: fengsui
    metrics_path: /metrics
    authorization:
      credentials: <token>
    static_configs:
      - targets: ["<NAS IP>:18384"]
```

## Liveness check

`GET /api/health` needs no token and answers with the version and uptime, for uptime monitors. The Docker image's own health check uses it too.

It answers `503` with `"ok": false` when one task has held the queue of router sessions for more than 10 minutes, which no session may: the daemon is stuck, and a restart frees it. `busySec` says how long the task now in the queue has run (`null` when none is). A router that is offline, paused or not set up yet does not make the check fail, so a restart never comes from an outage. Docker marks a container whose check fails as unhealthy but does not restart it by itself; to have it restarted, run a companion such as autoheal next to it.
