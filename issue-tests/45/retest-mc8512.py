"""FengSui MC8512 compatibility retest. Python 3.8+ with no additional packages."""
import argparse
import base64
import datetime
import getpass
import ipaddress
import json
import os
import re
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import build_opener, HTTPRedirectHandler, ProxyHandler, Request

FEATURES = ("telemetry neighbors neighborScan topology smsRead smsWrite bandLock cellLock reboot reconnect mobileData "
            "securitySwitches wifi antenna accessControl firewallMacFilter deviceNickname dhcpReservation routerLog sipAlg upnpMappings portForward domainFilter ipFilter battery simCard simSlot simPin airplaneMode airplaneSwitch "
            "networkMode operatorSelect roaming apn dataLimit trafficReset ussd").split()
READS = {"telemetry", "neighbors", "topology", "smsRead", "routerLog", "upnpMappings", "battery", "simCard", "airplaneMode"}
ACTIONS = set(("lock_band lock_cell unlock_rf_locks reconnect_cellular reboot_cpe set_mobile_data set_network_mode "
               "scan_neighbors scan_operators select_operator set_sim_slot enter_sim_pin set_sim_pin_lock set_airplane_mode "
               "set_roaming set_apn set_data_limit reset_traffic send_ussd sms_send sms_mark_read "
               "sms_delete set_security_switches set_wifi7_mlo set_antenna_mode set_wifi_access manage_time_rule set_firewall_mac_filter set_device_nickname set_dhcp_reservation set_sip_alg set_port_forwarding set_domain_filter set_ip_filter auto_unlock_rf_locks auto_reconnect_cellular auto_restore_apn auto_restore_operator auto_restore_sim_slot auto_restore_network_mode").split())
READBACKS = {"match", "mismatch", "accepted", "pending", "none", "unknown"}
RPC = {
    "zte_nwinfo_api": ("nwinfo_get_netinfo nwinfo_get_lte_nbr_contents nwinfo_get_nr5g_nbr_contents "
                       "nwinfo_set_lte_ext_band nwinfo_set_sa_bandlock nwinfo_set_nrbandlock nwinfo_lock_nr_cell "
                       "nwinfo_lock_lte_cell nwinfo_set_netselect "
                       "nwinfo_reset_band_cell_setting nwinfo_manual_scan nwinfo_m_netselect_status nwinfo_m_netselect_contents nwinfo_manual_register nwinfo_scan_nbr").split(),
    "zwrt_data": ["get_wwaniface", "get_wwandst"],
    "zwrt_bsp.thermal": ["get_cpu_temp"], "system": ["info"], "uci": ["get"],
    "zwrt_router.api": ["router_lan_access_list", "router_wireless_access_list", "router_get_user_list_num"],
    "zwrt_apn_object": ["getAutoApnList", "getManuApnList", "get_manu_apn_list", "addManuApn", "modifyManuApn"],
}
FIELDS = set(("lte_band lte_band_lock nr5g_sa_band_lock nr5g_nsa_band_lock nr5g_band nr5g_type default_lte_ext_band_lock "
              "default_nr5g_sa_band_lock default_nr5g_nsa_band_lock lte_neighbor_cell nr_neighbor_cell rmcc rmnc mcc mnc nr5g_bandwidth simcard_roam "
              "day_rx_bytes day_tx_bytes total_rx_bytes total_tx_bytes cpuss_temp roam_enable ipv4_address ipv6_address connect_status uptime cells list lte_nbr_contents nr5g_nbr_contents "
              "m_netselect_contents lock_nr_cell lock_lte_cell apnListArray lan_access_list_info wireless_access_list_info "
              "access_total_num wireless_num lteca nrca lock_nr_pci lock_nr_earfcn lock_nr_cell_band "
              "lock_lte_pci lock_lte_earfcn net_select net_select_mode").split())
BANDS = {"lte_band", "default_lte_ext_band_lock", "nr5g_sa_band_lock", "nr5g_nsa_band_lock",
         "default_nr5g_sa_band_lock", "default_nr5g_nsa_band_lock", "nr5g_band"}


def obj(value):
    return value if isinstance(value, dict) else {}


def rows(value):
    return [v for v in value if isinstance(v, dict)] if isinstance(value, list) else []


def read_file(path, limit):
    with Path(path).open("rb") as stream:
        raw = stream.read(limit + 1)
    if len(raw) > limit:
        raise ValueError()
    return raw.decode("utf-8-sig")


def at(text):
    # Reject ambiguous timestamps before fromisoformat can normalize an invalid offset.
    if not isinstance(text, str) or not re.fullmatch(
            r"\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)", text, re.ASCII):
        raise ValueError()
    # Use the same millisecond precision as FengSui exports and the standalone Node tool.
    text = re.sub(r"\.(\d+)", lambda m: "." + (m[1] + "000")[:3], text, count=1)
    date = datetime.datetime.fromisoformat(text.replace("Z", "+00:00"))
    if date.tzinfo is None:
        raise ValueError()
    return date.timestamp()


def device_report(path):
    raw = read_file(path, 8 << 20)
    block = re.search(r"^" + chr(96)*3 + r"json\s*\n(.*?)^" + chr(96)*3, raw, re.M | re.S | re.I)
    data = obj(json.loads(block.group(1) if block else raw))
    data = obj(data.get("report", data))
    if (obj(data.get("identity")).get("model") != "MC8512" or not data["identity"].get("softwareVersion")
            or not isinstance(data.get("checks"), list) or not isinstance(data.get("writes"), list)):
        raise ValueError()
    return data, at(data["generatedAtIso"])


def compare(after_path, before_path):
    after, end = device_report(after_path)
    start = float("-inf")
    if before_path:
        before, start = device_report(before_path)
        if before["identity"]["softwareVersion"] != after["identity"]["softwareVersion"] or start >= end:
            raise ValueError()
    checks = dict.fromkeys(FEATURES, "untested")
    for row in rows(after["checks"]):
        feature, result = row.get("feature"), row.get("result")
        if feature in checks and (not before_path or feature in READS) and result in ("works", "failed", "untested"):
            checks[feature] = result
    events = []
    for row in rows(after["writes"]):
        feature = row.get("feature")
        if feature not in checks or feature in READS or row.get("model") != "MC8512":
            continue
        try:
            stamp = at(row.get("atIso"))
        except (ValueError, OverflowError):
            continue
        if start < stamp <= end:
            action = row.get("action")
            result = "failed" if row.get("outcome") == "failed" else "unknown"
            if row.get("outcome") == "applied" and row.get("readback") in READBACKS:
                result = row["readback"]
            events.append((stamp, [feature, action if action in ACTIONS else "other", result]))
    version = after.get("fengsuiVersion")
    if not isinstance(version, str) or not re.fullmatch(r"[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}", version):
        version = None
    writes = [row for _, row in sorted(events, key=lambda e: e[0])]
    if before_path:
        # Older versions accepted a search even if the operator list was empty (#45).
        # A write has no version of its own. Both exports must be from versions with the fix.
        baseline = before.get("fengsuiVersion")
        reliable_scan = all(isinstance(v, str) and re.fullmatch(r"[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}", v)
                            and tuple(map(int, v.split("."))) >= (1, 10, 0) for v in (baseline, version))
        for feature, action, result in writes:
            if result == "accepted" and action == "scan_operators" and not reliable_scan:
                checks[feature] = "untested"
            elif result in ("match", "accepted"):
                checks[feature] = "works"
            else:
                checks[feature] = "failed" if result in ("failed", "mismatch") else "untested"
    return {"version": version, "sinceBaseline": bool(before_path), "checks": checks, "writes": writes}


def describe_fields(payload):
    result = {}
    for key in FIELDS.intersection(obj(payload)):
        value = payload[key]
        item = {"present": value is not None and value != ""}
        if key in BANDS and isinstance(value, str) and re.fullmatch(r"\d{1,3}(?:\s*,\s*\d{1,3}){0,255}", value):
            bands = {int(n) for n in value.split(",")}
            item["count"] = len(bands)
            if key in {"lte_band", "default_lte_ext_band_lock"}:
                item["B71"] = 71 in bands
        if key == "lte_band_lock" and type(value) in (str, int):
            text = str(value).strip()
            if re.fullmatch(r"[0-9]{1,79}|0[xX][0-9a-fA-F]{1,66}", text):
                mask = int(text, 16 if text.lower().startswith("0x") else 10)
                if mask.bit_length() <= 262:
                    item["maskBandCount"] = bin(mask).count("1")
                    item["B71"] = bool(mask & (1 << 70))
        if key == "nr5g_type" and str(value) in ("0", "1"):
            item["type"] = str(value)
        if isinstance(value, list):
            item["count"] = len(value)
        result[key] = item
    return result


def decode_part(part, encoded=False):
    if not isinstance(part, str) or len(part) > 4 << 20:
        return None
    try:
        return json.loads(base64.b64decode(part, validate=True) if encoded else part)
    except (ValueError, UnicodeError):
        return None


def har(path):
    entries = obj(obj(json.loads(read_file(path, 64 << 20))).get("log")).get("entries")
    if not isinstance(entries, list):
        raise ValueError()
    calls = []
    for entry in rows(entries):
        req = obj(entry.get("request"))
        if urlsplit(req.get("url", "")).path.rstrip("/") != "/ubus":
            continue
        commands = decode_part(obj(req.get("postData")).get("text"))
        content = obj(obj(entry.get("response")).get("content"))
        answers = decode_part(content.get("text"), content.get("encoding") == "base64")
        replies = {r["id"]: r for r in rows(answers if isinstance(answers, list) else [answers]) if type(r.get("id")) is int}
        for call in rows(commands if isinstance(commands, list) else [commands]):
            params = call.get("params")
            if call.get("method") != "call" or not isinstance(params, list) or len(params) != 4:
                continue
            _, service, method, args = params
            if not isinstance(service, str) or method not in RPC.get(service, ()):
                continue
            if service == "uci" and (obj(args).get("config"), obj(args).get("section")) != ("zwrt_zte_nwinfo", "default_band_lock"):
                continue
            pair = replies.get(call["id"], {}) if type(call.get("id")) is int else {}
            response = pair.get("result")
            ok = isinstance(response, list) and bool(response) and response[0] == 0
            data = obj(response[1]) if ok and len(response) > 1 else {}
            summary = {"method": method, "reply": ("ok" if ok else "error") if pair else "missing",
                       "requestFields": describe_fields(args), "responseFields": describe_fields(data.get("values", data))}
            if method == "nwinfo_lock_lte_cell":
                pair_values = [obj(args).get(key) for key in ("lock_lte_pci", "lock_lte_earfcn")]
                if all(type(v) in (str, int) and re.fullmatch(r"[0-9]{1,6}", str(v)) for v in pair_values):
                    summary["clearsLteCell"] = all(int(v) == 0 for v in pair_values)
            calls.append(summary)
    return {"calls": calls}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def live(url, lang):
    parsed = urlsplit(url)
    if parsed.scheme not in ("http", "https") or parsed.username is not None or parsed.password is not None or parsed.path not in ("", "/") or parsed.query or parsed.fragment:
        raise ValueError()
    if parsed.hostname != "localhost":
        ip = ipaddress.ip_address(parsed.hostname)
        networks = ["127.0.0.0/8", "192.168.0.0/16", "10.0.0.0/8", "172.16.0.0/12", "100.64.0.0/10", "::1/128", "fc00::/7"]
        if not any(ip in ipaddress.ip_network(n) for n in networks):
            raise ValueError()
    token = os.environ.get("FENGSUI_TEST_TOKEN")
    if not token and sys.stdin.isatty():
        token = getpass.getpass("FengSui token: " if lang == "en" else "烽燧只读令牌（输入隐藏）：")
    if not token:
        raise ValueError()
    opener = build_opener(ProxyHandler({}), NoRedirect())
    def read(path):
        req = Request(url.rstrip("/") + path, headers={"Authorization": "Bearer " + token})
        with opener.open(req, timeout=8) as response:
            raw = response.read((1 << 20) + 1)
        if len(raw) > 1 << 20:
            raise ValueError()
        return obj(json.loads(raw))
    t = obj(read("/api/telemetry").get("telemetry"))
    stamp = t.get("capturedAtMs")
    if obj(t.get("device")).get("deviceName") != "MC8512" or type(stamp) not in (int, float) or not -60000 <= time.time()*1000-stamp <= 300000:
        raise ValueError()
    settings = obj(read("/api/cellular").get("cellular"))
    stamp = settings.get("capturedAtMs")
    cache = "empty" if not settings else "stale"
    if type(stamp) in (int, float) and -60000 <= time.time()*1000-stamp <= 300000:
        cache = "fresh"
    else:
        settings = {}
    device = obj(t.get("device"))
    rf = obj(t.get("rf"))
    sim = obj(obj(t.get("status")).get("sim"))
    return {"model":"MC8512", "pinCounterPresent": type(sim.get("pinAttemptsLeft")) is int,
            "cellularCache": cache,
            "operatorCodePresent": bool(re.fullmatch(r"[0-9]{5,6}", str(rf.get("plmnNumeric")))),
            "nrCarrierCount": sum(row.get("rat") == "NR" for row in rows(rf.get("caCarriers"))),
            "pukCounterPresent": type(sim.get("pukAttemptsLeft")) is int,
            "roamingActiveKnown": type(obj(obj(t.get("status")).get("roaming")).get("active")) is bool,
            "roamingAllowedKnown": type(settings.get("dataRoaming")) is bool,
            "apnPresent": bool(obj(settings.get("apn")).get("apn")), "uptimeAvailable": "uptime" not in t.get("unavailable", []) and type(device.get("uptimeSec")) is int,
            "connectionStatusPresent": bool(device.get("connectionStatus"))}


def main():
    parser = argparse.ArgumentParser(description="MC8512 owner retest / MC8512 机主复测（标准库）")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--live", metavar="FENGSUI_URL", help="read live FengSui status / 通过烽燧读取状态")
    mode.add_argument("--report", metavar="AFTER", help="exported report, JSON or Markdown / 导出的设备报告")
    mode.add_argument("--har", metavar="FILE", help="summarize the native router HAR locally / 在本机汇总原厂网页 HAR")
    parser.add_argument("--before", metavar="BASELINE", help="earlier report on the same firmware / 同固件基线")
    parser.add_argument("--lang", choices=["en", "zh"], default="en")
    args = parser.parse_args()
    if args.before and not args.report:
        parser.error("--before requires --report / --before 需配合 --report")
    try:
        if args.report:
            out = compare(args.report, args.before)
        elif args.har:
            out = har(args.har)
        else:
            out = live(args.live, args.lang)
    except (ValueError, TypeError, KeyError, OSError, RecursionError):
        sys.exit("请检查地址、登录权限、遥测新鲜度、MC8512 报告或 HAR 格式。" if args.lang == "zh" else
                 "Check the address, read permission, fresh MC8512 telemetry, report or HAR format.")
    if args.lang == "zh":
        out["说明"] = ("checks 里的读取来自最新报告，写入只看基线之后的记录。writes 按时间排列。" if args.before else
                     "checks 是设备报告的历史结果，writes 按时间排列。HAR 只保留已知操作及所需字段的结构。")
    print(json.dumps(out, ensure_ascii=False, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
