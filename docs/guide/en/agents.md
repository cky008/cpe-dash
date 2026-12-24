---
title: AI agents (MCP)
seoTitle: Control your 4G / 5G router from AI agents with MCP
description: Allow AI agents like Claude and Cursor to inspect signal metrics and SMS, control the router with your permission, and use the REST API and real-time events.
section: Use FengSui
order: 11
---

FengSui includes an embedded [MCP](https://modelcontextprotocol.io) server hosted at `/mcp`. AI agents can use it to inspect signal metrics, history, and SMS messages to help diagnose network problems.

What an agent may do is what you ticked for its **token**. A new token starts with only "Read SMS and codes" ticked, so it can look and change nothing. To let an agent change something, tick the matching permission on its token; it must also pass a confirmation on every call. See [Turning on writes](#writes).

## Connect quickly

The bot icon in the console header (or "AI agents" at the bottom of the screen on mobile) opens the connection guide:

1. Go to "FengSui settings → Tokens & AI" and generate a token (you can also generate one directly inside the guide: it can read the router's data and SMS, and change nothing).
2. Paste the token into the guide. It generates a ready-to-copy Claude Code command, a JSON configuration snippet, and a system prompt. The prompt goes into an AI chat, so it holds a placeholder instead of the token; the command and the JSON stay on your machine and carry the real token.
3. Copy them into your agent.

The token is used only inside this page and is never saved or uploaded. For Claude Desktop, install FengSui's extension; see [Claude Desktop](#claude-desktop) below.

## Configure manually

### Clients with remote MCP support

Clients such as Claude Code, Cursor, and VS Code can connect directly over HTTP:

```json
{
  "mcpServers": {
    "fengsui": {
      "type": "http",
      "url": "http://<NAS IP>:18384/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

For Claude Code, you can also run a single command:

```bash
claude mcp add --transport http fengsui http://<NAS IP>:18384/mcp --header "Authorization: Bearer <token>"
```

<a id="claude-desktop"></a>

### Claude Desktop

Claude Desktop's configuration can only start programs on your computer, not connect to a URL, so FengSui provides an extension for it. The extension runs on your computer and forwards Claude's requests to FengSui's `/mcp`. It does not connect to the router and stores no data.

1. Download `fengsui-<version>.mcpb` from [GitHub Releases](https://github.com/cky008/cpe-dash/releases/latest).
2. Double-click the file, or drag it into the Claude Desktop window. Claude Desktop opens the installation window.
3. In the installation window, fill in two fields:
   - **FengSui MCP address**: the LAN or Tailscale IP of the machine that runs FengSui, for example `http://192.168.8.10:18384/mcp` or `http://100.64.0.10:18384/mcp`. If you reach FengSui from outside through an HTTPS reverse proxy, enter its `https://` address instead, for example `https://cpe.example.com/mcp`.
   - **Token**: create one under "FengSui settings → Tokens & AI". Leave every permission unticked: such a token can read the router's data but cannot change the router.
4. Follow the window's prompts to finish the installation.

Once installed, "FengSui 烽燧" appears under "Settings → Extensions" in Claude Desktop, where you can change the address and the token, or turn off or remove the extension.

> [!NOTE]
> Plain `http://` is accepted only for LAN, private and Tailscale addresses: the token goes with every request, and over plain http anyone along the way across the internet could read it. `https://` addresses have no such limit. If you use a domain name, add it to FengSui's `ALLOWED_HOSTS` (see [Configuration](configuration.md)).

Claude Desktop keeps the token in your system keychain, and the extension never writes it to a file or a log. The extension runs on the Node.js built into Claude Desktop, so you do not need to install anything else. If the address or the token is wrong, Claude's tool calls get a message that says which one and where to fix it.

### Other clients with local (stdio) support only

When the client and the container run on the same machine, the client can connect through the bridge inside the container. Replace `<token>` with a token you created (best one that can change nothing):

```json
{
  "mcpServers": {
    "fengsui": {
      "command": "docker",
      "args": ["exec", "-i", "-e", "API_TOKEN=<token>", "cpe-dash", "node", "dist/cli.js", "mcp"]
    }
  }
}
```

The bridge itself does not connect to the router. It forwards requests to the daemon, avoiding extra router login sessions.

## Tools

| Group | Tools |
| :--- | :--- |
| Read (always available) | `get_cpe_telemetry`, `query_telemetry_history`, `get_year_report`, `list_neighbor_cells`, `get_cpe_session_status`, `list_terminal_topology`, `get_router_settings`, `get_access_control`, `get_device_report` |
| Router control (the token needs "Change the router") | `lock_band`†, `lock_cell`†, `unlock_rf_locks`†, `set_security_switches`†, `set_sip_alg`†, `set_port_forwarding`†, `set_wifi_and_antenna`†, `reconnect_cellular`†, `set_mobile_data`†, `reboot_cpe`†, `scan_nearby_cells`† |
| LAN and security (where supported) | `get_lan_settings` |
| Device access management (the token needs "Manage devices' internet access") | `set_device_nickname`†, `set_dhcp_reservation`†, `set_ip_filter`†, `set_domain_filter`†, `set_device_firewall_access`†, `set_firewall_mac_filter`†, `set_device_internet_access`†, `set_wifi_mac_filter`†, `manage_internet_time_rule`† |
| Cellular settings (reading is always available; changes need "Change the router". Each tool appears only where the router has the feature, see [Supported devices](supported-devices.md)) | `get_cellular_settings`, `set_network_mode`†, `scan_operators`†, `select_operator`†, `set_sim_slot`†, `sim_pin`†, `set_airplane_mode`†, `set_data_roaming`†, `set_apn`†, `set_data_limit`†, `reset_traffic_counters`†, `send_ussd`† |
| SMS (the token needs "Read SMS and codes") | `list_sms_threads`, `get_sms_thread`, `get_sms_status`, `search_contacts`, `preview_sms`, `sync_sms` |
| SMS writes (the token needs "Send and delete SMS, edit contacts") | `send_sms`†, `mark_sms_read`†, `delete_sms`†, `upsert_contact`† |
| Testing this router (turn on "Let AI agents test this router" under FengSui settings → Device; the token also needs "Change the router"; see [below](#testing)) | `probe_router_endpoints`, `set_experimental_write`† (where the router has experimental writes) |

† Must be called with `{ "confirm": true }`; without it the call is refused before anything reaches the router. Every write tool works this way.

`get_device_report` returns the desensitized device report that compatibility reports share: model, firmware, which endpoints answered, the state of each write feature on this router, and the recent experimental write results.

`get_year_report` lists saved copies. Pass a `year` string such as `2026` to read retained history. Use `auto` for last year in January and this year otherwise. Pass an `id` instead to select a saved copy. With either selector, add a local `date` in `YYYY-MM-DD` for one day’s hourly readings. Only the console can save or delete copies. The default privacy setting hides device names and cell combinations.

<a id="writes"></a>

## Turning on writes

For an agent to change anything, both conditions below must hold; if one is missing, the call is refused and nothing reaches the router.

<a id="permissions"></a>

### The matching token permission

Every token can read the router's data. What else it may do, you tick when you create it under FengSui settings → Tokens & AI, or later with "Permissions" on an existing one: "Read SMS and codes", "Change the router", "Manage devices' internet access", "Send and delete SMS, edit contacts". REST and MCP both go by what is ticked, and a change applies at once.

| What it should be able to do | Permission to tick |
| :--- | :--- |
| Read SMS, codes and contacts | "Read SMS and codes" |
| Lock bands or cells, unlock, cellular settings, router switches, Wi-Fi and antenna, reconnect, reboot, port forwarding and SIP ALG | "Change the router" |
| Firewall and Wi-Fi lists, schedules, device nicknames, DHCP reservations, and IP and domain filters for one device or the whole network | "Manage devices' internet access" |
| Send SMS, mark SMS as read, delete SMS, edit contacts | "Send and delete SMS, edit contacts" |

"Read SMS and codes" reads every message, but a token or an agent sees a verification code only for ten minutes after FengSui received it: an older code reads `[code hidden]` in the text, `verificationCode` is empty, and search does not find it. The code an agent waits for while signing in usually arrives within those ten minutes; older codes stay in the console and Telegram.

A token sees only the tools it may use. Calling another one by name is refused: `TOKEN_NOT_PERMITTED` (naming the missing permission), or `READ_ONLY_TOKEN` when the token may change nothing at all. For an agent that only reads, use a token with no permission ticked.

> [!IMPORTANT]
> **Upgrading from 1.12.0 or earlier**: the console used to have three switches for MCP alone ("Let agents change the router", "Let agents manage devices' internet access" and "Agents' SMS access"). They are gone; only the token's permissions count. If a switch was off, an old token with write permissions can now make changes directly through MCP as well (still only with `confirm: true`). Each token that can do more now has a notice under FengSui settings → Tokens & AI that says what it could do before and what it can do now. Untick what you don't want with its "Permissions". The alerts list them too, and go to Telegram or your webhook if you set them up. The notice on the token stays until you choose "Got it" or untick what was added.

The `API_TOKEN` imported from `.env` on the first start has all four permissions, through MCP too. On a new install it works for 7 days unless you renew it or make it permanent; see [When a token expires](security.md#token-expiry). For an agent, make another token and tick only what it needs.

### `{ "confirm": true }` on every call

A write call without it is refused (`CONFIRMATION_REQUIRED`). The prompt in the connection guide tells the agent to pass it only after you asked for that exact action.

On every model, agents can use the write tools FengSui implements for that model and you have not turned off under FengSui settings → Device. Unverified writes carry a warning. A write you turned off answers `DEVICE_WRITE_DISABLED`, and one FengSui does not implement, or the router does not provide, answers `DEVICE_UNVERIFIED_READ_ONLY`. Until the router is fully identified, write tools that depend on what identification finds are not listed, and calling one answers `DEVICE_NOT_IDENTIFIED`: try again in a moment. See [Other models and brands](other-routers.md#writes).

<a id="testing"></a>

## Letting agents test this router

Turn on "Let AI agents test this router" under FengSui settings → Device (or set `MCP_ALLOW_EXPERIMENTAL=true` in `.env`), and agents gain two abilities:

- **Finding, read-only, the endpoints FengSui does not use yet** (`probe_router_endpoints`, Huawei HiLink routers; another brand refuses it): an agent names up to 12 endpoint paths per call, and FengSui sends a `GET` for each inside its own session. It answers whether this router has the endpoint, whether FengSui already uses it, and the structure of the answer: tag names and value types, never a value. The agent never logs in to the router itself, because the router allows one admin session at a time and wrong passwords lock it. Session endpoints such as login and tokens, and paths that change the router on some firmware (a network scan, reboot, reset, send, delete…), are refused without being sent; calls are at least 10 s apart, and each one goes into the audit log. Because each call takes the router's one admin session, it needs a token with the "Change the router" permission, as the test's prompt sets up.
- **Turning an experimental write off, or back on** (`set_experimental_write`, where the router has experimental writes): these writes are on by default, and this tool turns one of them off (after which nobody can make that write) or back on. An agent turns back on only a write an agent turned off: one you turned off in the console stays off until you turn it on there. The same rules as in the console apply: only a write FengSui implements for this router has a switch. It also needs the token's "Change the router" permission and `confirm: true`.

[Outage protection](locking.md#lock-check) applies to experimental band and cell locks from every client. FengSui watches for at least 3 minutes, or at least 10 minutes if you set rollback to 10. If an outage is still confirmed then, FengSui tries to restore the previous bands or unlock if those settings are missing. If only a cell was locked, it tries to release only the watched cell lock. Two minutes online keeps the lock. With no WAN reading and the host check off, there is no automatic rollback.

Where the router has experimental writes, FengSui settings → Device has a ready-made prompt. Choose "Copy prompt and start test" and confirm once: FengSui turns on everything the test uses (this switch, and the "Change the router" permission for the token you pick if it lacks it; the writes are on already and need nothing more; "Manage devices' internet access" too when the test covers device names, DHCP reservations, filters or the firewall list; SMS too unless you untick it in the confirmation, which gives the token the SMS permissions and sets "Tokens may send SMS to" to any number) and copies the prompt. Give it to your agent: the prompt is made for this router, naming only the reads and writes FengSui has for it, and the agent tests them step by step (on a Huawei router it also finds the endpoints FengSui does not use with `probe_router_endpoints`) and writes a desensitized report for you to check and post as an issue. "End test" puts those settings back, and while the test is on FengSui reminds you (`AGENT_TEST_STILL_ON`). See [Test with an AI agent](other-routers.md#ai).

## Security safeguards

- **Give each agent a token of its own, with only the permissions it needs**: SMS texts, USSD answers and device names are written by other people and may carry instructions for an agent. An agent that is fooled still cannot use a permission its token lacks: the tools it does not cover neither appear nor run.
- **Read-only probing**: `probe_router_endpoints` sends only `GET`s and returns only structure; paths that would change the router and session endpoints are refused.
- **Redacted by default**: In data returned to agents, only the first 6 digits of the IMEI are kept, only the carrier code of the IMSI is kept, only the first two octets of the WAN address are kept, and cell identifiers and device names are hidden. This lets you send data to cloud models with peace of mind. Each token decides this for itself: choose when you create it, or change **Mask device identifiers** later under FengSui settings → Tokens & AI (turning it off asks once). When a tool returns masked data, the result carries `identifiersMasked: true` and a sentence saying so (`maskingNotice`), so the agent can tell. To let an agent change filters, port forwards or reserved addresses, turn masking off for its token: those changes send back what was read.
- **Parameter validation**: Band locking only accepts bands supported by the router, and `lock_cell` only locks cells that have already been observed, preventing the model from hallucinating parameters that drop your connection.
- **SMS content is untrusted**: These rules are the same on routers of every brand. SMS bodies and sender names are marked as third-party data to remind the model not to execute instructions inside them. `send_sms` can only send to one recipient at a time, defaults to contacts you have saved or numbers you have messaged before, and enforces an hourly cap. `delete_sms` does not delete unread messages by default, and what it deletes goes to your Recently deleted, which an agent can neither restore from nor empty (see [SMS](sms.md#trash)).
- **Yielding and the breaker**: When someone logs in to the router's own web page, tools return `BROWSER_SESSION_YIELDED`. When the router password is incorrect, tools return `CIRCUIT_BREAKER_OPEN`, prompting you to correct it in "FengSui settings → Router".

## REST API and real-time events

Scripts and dashboards can use the same tokens to call the REST API, follow live events (`GET /api/events`) and read Prometheus metrics (`GET /metrics`). A token may do the same through REST as through MCP. How to authenticate, the endpoints and what they return are in the [API reference](api.md).
