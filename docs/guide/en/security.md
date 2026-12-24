---
title: Security and privacy
description: How to safely access the console remotely, how to use tokens, and what data FengSui stores.
section: Manage
order: 17
---

FengSui can modify your router and read your SMS messages, so treat it with the same care as your router's administration interface.

## Do not expose directly to the public internet

> [!CAUTION]
> Do not forward port `18384` to the public internet on your router, and do not place this machine in a DMZ. Unless you [turn on HTTPS](#https), the console uses plain HTTP, so login passwords, sessions, tokens and SMS codes travel over the network unencrypted.

To access the console remotely, use either of the following approaches:

- **Tailscale or another VPN** (simplest): Connect your phone or laptop to the VPN, then access the local NAS IP address. Hostnames matching `*.ts.net` are allowed by default.
- **HTTPS reverse proxy**: Use tools such as Synology's built-in reverse proxy, Caddy, or Nginx, and configure a strong console password.

<a id="https"></a>

## Serve the console over HTTPS

Plain HTTP can be read by any device on the same network, including a compromised camera or TV on the same Wi-Fi. To encrypt the console on your LAN, give FengSui a certificate and its key (PEM files):

1. Make them, for example with `mkcert`, `tailscale cert`, your own CA, or a self-signed pair:
   ```bash
   mkdir -p data/tls
   openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 825 \
     -keyout data/tls/key.pem -out data/tls/cert.pem -subj "/CN=fengsui" \
     -addext "subjectAltName=IP:192.168.1.10"
   ```
   Replace `192.168.1.10` with the address you open the console at. Make the files readable by the container user (`PUID`).
2. In `.env`, set `TLS_CERT_FILE=/app/data/tls/cert.pem` and `TLS_KEY_FILE=/app/data/tls/key.pem` (paths inside the container), then recreate the container.
3. Open `https://<nas-ip>:18384`. The daemon's log shows the certificate's SHA-256 fingerprint at start-up: with a self-signed certificate, compare it with the one your browser shows before you trust it.

HTTPS and plain HTTP share the port. Plain HTTP is answered only on the machine itself (the container's health check and the `cpe-dash` commands use it); any other device is sent to the HTTPS address. Over HTTPS the login cookie is `__Host-fengsui_sid` with `Secure`, so other services on the same host cannot read or set it; you sign in again once after turning HTTPS on.

<a id="reverse-proxy"></a>

## Access behind a reverse proxy

1. Add your domain name to `ALLOWED_HOSTS`, such as `cpe.example.com`. Otherwise, FengSui rejects requests for unfamiliar hostnames with `421` to defend against DNS rebinding attacks.
2. Set `TRUSTED_PROXIES` to the **exact IP address** of your reverse proxy. FengSui trusts the real client IP address and HTTPS indicators only for requests originating from this address.
   - If the proxy and FengSui run on the same machine and FengSui uses host networking: keep the default `127.0.0.1,::1`.
   - If the proxy runs in a separate Docker container: specify the proxy container's address inside the Docker network, such as `172.18.0.2`.
3. Once configured correctly, the login cookie becomes `__Host-fengsui_sid` with the `Secure` flag, and login rate limiting applies to the actual client IP address.

> [!WARNING]
> If `TRUSTED_PROXIES` is configured incorrectly, all visitors appear to arrive from the proxy IP address: failed login rate limits affect all users, and cookies will lack the `Secure` flag.

## Console password and tokens

- **Console password**: Created during initial setup and updated under "FengSui settings → Sign-in". Only its scrypt hash is stored.
- **Tokens**: Generated under "FengSui settings → Tokens & AI". Every token can read the router's data; what else it may do is up to you: read SMS and codes, change the router, manage devices' internet access, send SMS and edit contacts, changeable at any time. You can set an expiration (1 to 365 days or never expire). Tokens are displayed only once and can be revoked at any time. No token can modify console settings.
- **Agents, dashboards, or scripts**: Make a separate token for each and tick only the permissions it really needs; for one that only reads data, tick none. REST and MCP both go by what is ticked. Be sparing with agents above all: SMS texts, USSD answers and device names may carry instructions for them.
- **Forgot password?**: Run `docker exec cpe-dash node dist/cli.js reset-login` on your NAS to obtain a reset code valid for 15 minutes, or, if you turned it on under "FengSui settings → Security" (it is off by default), send `/reset` in a direct message with your paired Telegram bot. Then click "Forgot password?" on the login page.

<a id="token-expiry"></a>

### When a token expires

Clients of an expired token get `401 TOKEN_EXPIRED`, which says to renew it in the console. Choose **Expiry** on the token's row: the new lifetime counts from now, and "Never expires" is one of the choices. The token keeps its value, so its clients stay as they are. An expired token can be renewed too; a revoked one cannot.

**The `API_TOKEN` imported from `.env`**: On a new install it has all four permissions and expires after 7 days. FengSui tells you on the first start, a day before it expires and once it has: on the token's row, in the alerts, and on Telegram or your webhook if you set them up. If you had FengSui before, this token stays permanent.

**A Telegram chat linked with a token does not expire with it**: a private chat you linked with `/auth TOKEN` is a permission of its own. After the token expires, that chat still receives SMS and alerts and can still use the bot's commands. If you no longer want that, choose **Unlink** next to it under FengSui settings → Telegram → Linked chats, or **Unlink all chats**. Revoking a token also unlinks the chats it linked.

A token that was sent to a Telegram group, even one that had already expired, cannot link a chat any more, and renewing it does not change that. It still works as a token and everyone in the group has seen it, so revoke it and make another.

## Signing in without the password

The console has one owner, you, and no user accounts. Besides the password you can link outside accounts to the console under "FengSui settings → Sign-in": as many as you like, from either source, each signing in as you. Remove any you don't recognize or no longer need in the same place; whoever is signed in with it is signed out at once.

- **GitHub account**: Press "Create and link at one click". FengSui creates a sign-in app for you at GitHub: press Create GitHub App there, then authorize, and your account is linked, with no Client ID or secret to copy. To use an OAuth app of your own, open "Set up by hand" below it: the page gives the callback URL and a registration link with everything filled in; enter the app's Client ID and client secret, then press "Link a GitHub account". FengSui asks GitHub for no permissions: it reads the account's ID and username and drops the access token. The callback URL follows the address you open the console at; change it at GitHub if that address changes.
- **Cloudflare Access**: Only for a hostname whose traffic passes through Cloudflare (proxied, or a Tunnel; a Self-hosted application in Access). Create that application for the console's hostname in Cloudflare Zero Trust, then open the console through that hostname. "FengSui settings → Sign-in" recognizes the team domain and AUD tag by itself: one click turns it on and links the identity you are signed in with, nothing to type. From then on, opening the console through Access signs you in. FengSui verifies Cloudflare's signature every time and never reads unsigned request headers. A hostname that is DNS only, or points to a private network or Tailscale, does not pass through Cloudflare, so this does not apply: create a SaaS application in Access, choose OIDC, and follow the next item.
- **Another sign-in service (OpenID Connect)**: Any service that speaks OpenID Connect works, such as Google, Microsoft, Authentik, Keycloak, GitLab or Cloudflare Access (a SaaS application), in three steps:
  1. Register an application at the service, paste the callback URL the page gives into its Redirect URL (also called Callback URL), and save.
  2. Enter the Issuer, Client ID and Client secret the service gives you, and a name (shown on the sign-in button).
  3. Press "Save and link": you are taken to the service to sign in, and come back linked.

  The Issuer must be an HTTPS address. A trailing slash more or less, a missing `https://`, or the address of `/.well-known/openid-configuration` pasted instead all work: FengSui saves the Issuer the way the service writes it. If you paste an endpoint address such as authorization or token, FengSui says which address it is and what the Issuer should be. If the service reports a redirect_uri mismatch, the callback URL was not saved there.
- **Linked accounts only, no password**: Sign out, sign in with a linked account, then turn "Allow signing in with the password" off. It has to be done this way round, which shows the account really gets you in.
- **Open access (no sign-in)**: Off by default. When on, devices in the chosen networks open the console without signing in: Tailscale's ranges by default, and private LAN ranges or your own networks if you add them. For private networks only. A session that came in this way still needs the console password to change how the console is signed in to.

> [!WARNING]
> Open access goes by the client address FengSui sees. Behind a reverse proxy or a Docker bridge network, that is the proxy's address: the page shows the address FengSui sees, so check it before turning this on, and list the proxy in `TRUSTED_PROXIES`. From a proxy that is not listed there, a request carrying a forwarding header (such as `X-Forwarded-For`) is not let in; a proxy that adds no such header cannot be told apart.

Whatever you set, FengSui does not let you lock yourself out: a change that would leave you no sign-in is refused, and when nothing gets you in, a reset code from `reset-login` or Telegram `/reset` still does. Tokens and MCP are not affected by these settings: they need their token as before.

## What FengSui stores

All files reside in `data/`, encrypted with `DATA_ENCRYPTION_KEY` (AES-256-GCM) with file permissions set to `0600`:

| File | Contents |
| :--- | :--- |
| `settings.json` | Router connection (including the router password, and the fingerprint of a router certificate you trusted), console password hash, token hashes, and the experimental writes you turned off |
| `state.json` | Latest metrics cache, alerts, lock state, self-healing records and access schedules |
| `timeseries.json` and `timeseries.json.part-*` | Index and parts for curves and statistics, retained according to the history settings |
| `year-reports.json` | Saved annual reports until you delete them |
| `sms.json` / `contacts.json` | SMS messages and contacts |
| `telegram.json` | Paired Telegram chats |
| `audit.json` | Recent 500 audit records |

The **audit log** ("FengSui settings → Audit") records every router change, console login, and setting modification: who (web, which token, MCP, Telegram, self-healing), when, what was done, and the outcome.

FengSui sends no usage data to the developers. Notifications go only to the Telegram bot or webhooks you configure.

The [lock check](locking.md#lock-check) is on by default. During a rollback watch, if a fresh router reading lacks WAN status or indicates an outage, the host sends HTTPS `HEAD` requests to Cloudflare, Apple and Google. These services can see the public source IP. Requests have no body, device identifiers, names or router credentials. FengSui does not follow redirects. To opt out, turn the check off in **FengSui settings → General → Self-healing** or set `LOCK_WAN_CHECK=false`. The console setting takes precedence. A separately configured `WAN_PROBE_URL` operates independently.

## Privacy mode

- In **Appearance → When opening the console**, choose **Mask details** or **Show all**. Details start masked. Your choice takes effect immediately and is saved in this browser. The header eye button temporarily changes visibility, including in data analysis. The eye in the analysis view affects only that visit.
- The header eye button hides IMEI, IMSI, phone numbers, MAC addresses, WAN addresses and SMS contents. Names in Connected devices stay visible. Data analysis shows numbers instead of names while masked. Check the screen, device names included, before sharing it.
- Token-authenticated API requests, real-time events, and MCP receive masked data by default. The switch belongs to the token: under FengSui settings → Tokens & AI, every token shows whether **Mask device identifiers** is on. Turn it off only for a token that needs the real values.

## Report security issues

Report privately by following [SECURITY.md](../../../SECURITY.md) instead of opening a public issue.
