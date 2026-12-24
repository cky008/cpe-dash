"""Owner's H165-383 retest for issue #71. Python 3.8+, standard library only."""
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
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qsl, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

READS = "telemetry neighbors topology smsRead routerLog upnpMappings battery simCard airplaneMode".split()
WRITES = ("neighborScan smsWrite bandLock cellLock reboot reconnect mobileData securitySwitches wifi antenna accessControl firewallMacFilter deviceNickname dhcpReservation sipAlg portForward domainFilter ipFilter "
          "simSlot simPin airplaneSwitch networkMode operatorSelect roaming apn dataLimit trafficReset ussd").split()
# The section each read is timed under in access.readAtIso
READ_SECTIONS = {"telemetry": "telemetry", "neighbors": "neighbors", "topology": "topology", "smsRead": "sms", "routerLog": "routerLog", "upnpMappings": "upnpMappings"}
# A nickname saved in FengSui has no router readback.
LAN = {
    "firewallMacFilter": "set_firewall_mac_filter",
    "deviceNickname": "set_device_nickname",
    "dhcpReservation": "set_dhcp_reservation",
    "ipFilter": "set_ip_filter",
    "domainFilter": "set_domain_filter",
    "portForward": "set_port_forwarding",
    "sipAlg": "set_sip_alg",
}
ACTIONS = ("reconnect_cellular set_network_mode sms_send sms_mark_read sms_delete lock_band lock_cell unlock_rf_locks "
           "auto_unlock_rf_locks set_security_switches set_wifi7_mlo set_antenna_mode set_wifi_access manage_time_rule").split() + list(LAN.values())
# The writes this round tries: what the report says each is on this router
ROUND = "bandLock cellLock securitySwitches wifi antenna accessControl networkMode".split() + list(LAN)
WRITE_STATES = "verified enabled disabled unsupported not_implemented unknown".split()
# Why a write is closed: what the report's access.writeReasons says, in words
WHY = {"unsupported": "the router does not support it", "not_implemented": "FengSui has not built it for this router", "disabled": "turned off in FengSui",
       "insufficient": "too little was read to tell", "unknown": "not identified yet, export again later"}
REASONS = "differs unreadable send_failed send_unconfirmed no_change unclear_change no_restart no_evidence".split()
# The writes that may try several written forms in turn, and what FengSui does on its own after an outage
FORM_ACTIONS = "lock_band lock_cell unlock_rf_locks set_network_mode".split()
ROLLBACKS = "auto_unlock_rf_locks auto_restore_network_mode auto_restore_operator auto_restore_apn auto_restore_sim_slot".split()
FORMS = "mask decimal decimal-both option bands bands-option restore".split()
FORM_RESULTS = "applied refused no_effect differs unknown".split()
OLD_REPORT = "not in a report from an older version"
NONE_RECORDED = "none recorded in this interval"
# The reads whose answer structure a report shows. A test compares this list with FengSui's own.
ANSWERS = ["/config/network/net-mode.xml"] + ["/api/" + name for name in (
    "device/signal device/seccellinfo device/ri device/nbrcellinfo device/information device/basic_information device/antenna_set_type device/antenna_type "
    "net/cell-info net/ca-scell-info net/current-plmn net/register net/net-mode net/net-mode-list net/lock-freq "
    "monitoring/status monitoring/traffic-statistics monitoring/month_statistics monitoring/start_date dialup/mobile-dataswitch").split()]
FIVE_G = "sa nsa sa_nsa".split()
MODES = "auto lte nr_sa nr_nsa nr_lte lte_tdd lte_fdd lte_wcdma wcdma gsm".split()
CAPABILITY = "supported unsupported restricted unknown".split()
MAX_REPORT = 8 * 1024 * 1024
MAX_HAR = 64 * 1024 * 1024


class RetestError(Exception):
    """Fixed English and Chinese messages safe to display."""


def fail(en, zh):
    raise RetestError(en, zh)


def obj(value):
    return value if isinstance(value, dict) else {}


def rows(value):
    return [v for v in value if isinstance(v, dict)] if isinstance(value, list) else []


def choice(value, options, missing="not reported"):
    return value if isinstance(value, str) and value in options else missing


def timestamp(value):
    # fromisoformat normalizes invalid offsets such as +00:60 on some Python versions.
    if not isinstance(value, str) or not re.fullmatch(
            r"\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)", value, re.ASCII):
        return None
    try:
        # Use the same millisecond precision as FengSui exports and the standalone Node tool.
        value = re.sub(r"\.(\d+)", lambda m: "." + (m[1] + "000")[:3], value, count=1)
        dt = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
        return dt.timestamp() if dt.tzinfo else None
    except (ValueError, OverflowError):
        return None


def read_text(path, limit):
    with Path(path).open("rb") as stream:
        raw = stream.read(limit + 1)
    if len(raw) > limit:
        fail("The file is too large.", "文件超过大小上限。")
    return raw.decode("utf-8-sig")


def report(path):
    text = read_text(path, MAX_REPORT)
    match = re.search(r"^```json[ \t]*\r?\n(.*?)^```[ \t]*\r?$", text, re.M | re.S | re.I)
    data = obj(json.loads(match.group(1) if match else text))
    data = obj(data.get("report", data))
    identity = obj(data.get("identity"))
    if "identity" in data and data["identity"] is None:
        fail("FengSui has not identified the router yet. Wait a minute or two and export the report again.", "烽燧还没识别出路由器，等一两分钟再重新导出报告。")
    if identity.get("model") != "H165-383":
        fail("Expected an H165-383 device report.", "需要 H165-383 的设备报告。")
    at = timestamp(data.get("generatedAtIso"))
    if at is None or not isinstance(data.get("checks"), list) or not isinstance(data.get("writes"), list):
        fail("Incomplete device report.", "设备报告不完整。")
    return data, at, identity.get("softwareVersion")


def capability(profile):
    caps = obj(obj(profile).get("capabilities"))
    return choice(obj(obj(caps.get("features")).get("ussd")).get("state"), CAPABILITY)


def all_bands_form(data):
    """How lock-freq names the bands of a lock, from the report's field shapes: a comma list, a hex mask, never the bands."""
    endpoint = next((r for r in rows(data.get("endpoints")) if r.get("path") == "/api/net/lock-freq"), {})
    fields = rows(endpoint.get("fields"))

    def form(tag):
        shape = next((f.get("shape") for f in fields if f.get("tag") == tag), None)
        shapes = shape.split("|") if isinstance(shape, str) else []
        if any(item.startswith("text(") for item in shapes):
            return "list or prefixed mask"
        if any(item.startswith("hex(") for item in shapes):
            return "hex mask"
        if "int" in shapes:
            return "digits only: a mask if two bands were locked"
        return "no lock to read" if "empty" in shapes else "not reported"
    return {"4G": form("lte_info.all_bands"), "5G": form("nr_info.all_bands")}


def error_code(value):
    return {"code": value} if isinstance(value, str) and re.fullmatch(r"-1|[0-9]{4,8}", value) else {}


def forms_tried(row, old):
    """Which written forms a write tried, in order, and which took. Names and results only, never the endpoint or a value."""
    listed = row.get("forms")
    forms = []
    for item in map(obj, listed if isinstance(listed, list) else []):
        forms.append({"form": choice(item.get("form"), FORMS, "other"), "result": choice(item.get("result"), FORM_RESULTS, "unknown"), **error_code(item.get("code"))})
    if not forms:
        return {"forms": OLD_REPORT if old else "one form sent, or recorded before the upgrade"}
    sent = [item for item in forms if item["form"] != "restore"]
    took = [item["form"] for item in sent if item["result"] == "applied"]
    unclear = any(item["result"] == "unknown" for item in sent)
    return {"formThatTook": took[-1] if took else "cannot tell which form took" if unclear else "no form took", "forms": forms}


SHAPE = re.compile(r"empty|null|bool|private|mac|ipv4|ipv6|(?:int\(-?[0-9]{1,2}\)|decimal\(-?[0-9]{1,2}\.[0-9]{1,2}\))(?:\+unit)?|(?:text|hex|list|0x)\([0-9]{1,6}\)")
IDENTIFIER = re.compile(r"[0-9A-Fa-f]{12}|[0-9]{8}")


def shape_only(value):
    """One field of an answer: a name that is no address or identifier, a shape, how often it came, and nothing else."""
    field = obj(value)
    tag, shape = field.get("tag"), field.get("shape")
    if set(field) - {"tag", "shape", "count"} or type(field.get("count")) is not int:
        return False
    if (not isinstance(tag, str) or not re.fullmatch(r"[A-Za-z0-9_.*\[\]{}-]{1,120}", tag)
            or re.search(r"(?:^|\.)[0-9](?![Gg]_)", tag) or IDENTIFIER.search(tag)):
        return False
    if not isinstance(shape, str):
        return False
    for one in shape.split("|"):
        items = re.split(r"[,;]", one)
        if len(items) > 1 and items[-1] == "…":
            items.pop()
        if not all(SHAPE.fullmatch(item) for item in items):
            return False
    return True


def answer_structure(answers):
    """Which reads the answer structure covers and how many fields each has. Whatever is no name or shape is reported, never shown."""
    if not isinstance(answers, list):
        return OLD_REPORT
    if not answers:
        return "the section is there, nothing read yet"
    per_read, other, clean = {}, 0, True
    for answer in map(obj, answers):
        request = answer.get("request") if isinstance(answer.get("request"), str) else ""
        fields = answer.get("fields")
        if request in ANSWERS:
            per_read[request] = len(fields) if isinstance(fields, list) else 0
        else:
            other += 1
        clean = (clean and bool(re.fullmatch(r"/[A-Za-z0-9_./-]{1,80}", request)) and not IDENTIFIER.search(request)
                 and isinstance(fields, list) and all(map(shape_only, fields))
                 and answer.get("format") in ("xml", "json", "text") and isinstance(answer.get("truncated"), bool)
                 and not set(answer) - {"request", "format", "fields", "truncated"})
    return {"fieldsPerRead": per_read, "otherReads": other,
            "content": "names and shapes only" if clean else "something else is in it, read it before sharing"}


def compare(after_path, before_path):
    data, end, firmware = report(after_path)
    start = float("-inf")
    if before_path:
        _, start, before_fw = report(before_path)
        if not firmware or firmware != before_fw or start >= end:
            fail("Use an earlier report from the same router and firmware.", "请使用同一路由器和固件、时间更早的基线报告。")
    reads = {}
    for key in READS:
        item = next((r for r in rows(data["checks"]) if r.get("feature") == key), {})
        reads[key] = choice(item.get("result"), ["works", "failed", "untested"])
    events = []
    for row in rows(data["writes"]):
        at = timestamp(row.get("atIso"))
        if row.get("model") == "H165-383" and at is not None and start < at <= end:
            events.append((at, row))
    missing = "not tested in this interval"
    actions = dict.fromkeys(ACTIONS, missing)
    features = {**reads, **dict.fromkeys(WRITES, missing)}
    sequence = {}
    details = []
    lan_results = {key: [] for key in LAN}
    sms_send_status = missing
    # Reports have carried the answer structure since the version that records the written forms
    old = not isinstance(data.get("answers"), list)
    lock_writes, rollbacks, wifi7 = [], [], []
    for _, row in sorted(events, key=lambda event: event[0]):
        action, feature = row.get("action"), row.get("feature")
        outcome = row.get("outcome")
        result = choice(row.get("readback"), ["match", "mismatch", "pending", "accepted", "none"], "unknown") if outcome == "applied" else choice(outcome, ["failed"], "unknown")
        if result != "match":
            # Every write that did not read back as written, with the router's error code
            detail = {"action": choice(action, ACTIONS, choice(feature, WRITES, "unknown")), "result": result}
            if choice(row.get("reason"), REASONS, None):
                detail["reason"] = row["reason"]
            if isinstance(row.get("code"), str) and re.fullmatch(r"-1|[0-9]{4,8}", row["code"]):
                detail["code"] = row["code"]
            details.append(detail)
        told = {"result": result}
        if choice(row.get("reason"), REASONS, None):
            told["reason"] = row["reason"]
        told.update(error_code(row.get("code")))
        if action == "set_wifi7_mlo":
            wifi7.append(told)
        for names, written in ((FORM_ACTIONS, lock_writes), (ROLLBACKS, rollbacks)):
            if action in names:
                written.append({"action": action, **told, **forms_tried(row, old)})
        if action in ACTIONS:
            actions[action] = result
            if isinstance(feature, str) and LAN.get(feature) == action:
                lan_results[feature].append(result)
        if action == "sms_send":
            if outcome == "failed":
                sms_send_status = "send operation failed"
            elif outcome != "applied":
                sms_send_status = "no confirmed result"
            elif result == "match":
                sms_send_status = "router confirmed the send"
            elif result == "mismatch" and row.get("reason") == "send_failed":
                sms_send_status = "router reported send failure"
            elif row.get("reason") == "send_unconfirmed" or result == "accepted":
                sms_send_status = "submitted, recipient unconfirmed"
            else:
                sms_send_status = "no confirmed result"
        if feature in WRITES:
            features[feature] = result
            sequence.setdefault(feature, []).append(result)
    version = data.get("fengsuiVersion")
    access = obj(obj(data.get("access")).get("features"))
    reasons = obj(obj(data.get("access")).get("writeReasons"))
    why = {feature: WHY.get(choice(reasons.get(feature), WHY), "not reported") for feature in WRITES
           if choice(access.get(feature), WRITE_STATES) in ("disabled", "unsupported", "not_implemented", "unknown")}
    # "works" can come from before FengSui restarted, or from an earlier version
    read_at = obj(data.get("access")).get("readAtIso")
    read_times = {}
    for feature, section in READ_SECTIONS.items():
        at = timestamp(obj(read_at).get(section))
        if read_at is None:
            read_times[feature] = "not reported"
        elif at is None:
            read_times[feature] = "not since FengSui started"
        elif not before_path:
            read_times[feature] = "since FengSui started"
        else:
            read_times[feature] = "after the baseline" if at > start else "before the baseline"
    router_review = {}
    for key, results in lan_results.items():
        if not before_path:
            router_review[key] = "baseline needed"
        elif any(value != "match" for value in results):
            router_review[key] = "inspect all results"
        elif len(data["writes"]) >= 20:
            router_review[key] = "history may be incomplete"
        elif not results:
            router_review[key] = "no router write in report"
        elif len(results) == 1:
            router_review[key] = "one matching readback"
        else:
            router_review[key] = "multiple matches, check restoration manually"
    write_access = {feature: choice(access.get(feature), WRITE_STATES) for feature in ROUND}
    result = {"version": version if isinstance(version, str) and re.fullmatch(r"[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}", version) else "unknown",
            "evidence": "writes since baseline" if before_path else "latest recorded writes; these may predate this version",
            "reads": reads, "readTimes": read_times, "actions": actions, "features": features, "writeSequence": sequence, "writeDetails": details, "routerReview": router_review, "smsSendStatus": sms_send_status, "ussd": capability(data),
            "writeAccess": write_access, "whyUnavailable": why, "lockFreqAllBands": all_bands_form(data),
            "exportedBy": "an older version, this report has no written forms and no answer structure" if old else "a version with written forms and answer structure",
            "lockAndModeWrites": lock_writes or NONE_RECORDED, "wifi7Writes": wifi7 or NONE_RECORDED}
    if wifi7:
        result["wifi7Note"] = "the report does not say which switch, go by your notes"
    result.update({"rollbacks": rollbacks or NONE_RECORDED, "answerStructure": answer_structure(data.get("answers"))})
    return result


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def safe_origin(url):
    parsed = urlsplit(url)
    host = parsed.hostname or ""
    if (not host or parsed.scheme not in ("https", "http") or parsed.username is not None or parsed.password is not None
            or parsed.query or parsed.fragment or parsed.path not in ("", "/") or any(c.isspace() or c == "\\" for c in url)):
        fail("Use only your FengSui base URL.", "请输入烽燧服务的根地址。")
    if parsed.scheme == "http":
        try:
            ip = ipaddress.ip_address(host)
            networks = ["127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "::1/128", "fc00::/7"]
            local = any(ip in ipaddress.ip_network(n) for n in networks)
        except ValueError:
            local = host == "localhost" or host.endswith((".local", ".lan", ".internal"))
        if not local:
            fail("Use HTTPS or a private LAN address over HTTP.", "请使用 HTTPS 或局域网 HTTP 地址。")
    return parsed.scheme + "://" + parsed.netloc


def live(url, lang):
    origin = safe_origin(url)
    token = os.environ.get("FENGSUI_TEST_TOKEN")
    if not token and sys.stdin.isatty():
        token = getpass.getpass("FengSui read token (hidden): " if lang == "en" else "烽燧只读令牌（输入不回显）：")
    if not token:
        fail("Set FENGSUI_TEST_TOKEN privately for live reads.", "请在本机设置 FENGSUI_TEST_TOKEN 以读取实时数据。")
    opener = build_opener(ProxyHandler({}), NoRedirect())

    def read(path):
        req = Request(origin + path, headers={"Authorization": "Bearer " + token}, method="GET")
        try:
            with opener.open(req, timeout=6) as response:
                raw = response.read(1024 * 1024 + 1)
                if len(raw) > 1024 * 1024:
                    fail("The reply was too large.", "应答过大。")
                return obj(json.loads(raw))
        except HTTPError as error:
            if path == "/api/sms/status" and error.code == 403:
                return None
            fail("FengSui returned HTTP %d for %s." % (error.code, path), "烽燧接口 %s 返回 HTTP %d。" % (path, error.code))

    t = obj(read("/api/telemetry").get("telemetry"))
    captured = t.get("capturedAtMs")
    if obj(t.get("device")).get("deviceName") != "H165-383" or type(captured) not in (int, float) or not -60000 <= time.time()*1000-captured <= 300000:
        fail("Check for a recent H165-383 reading in FengSui.", "请先确认烽燧中有最近的 H165-383 遥测。")
    status = obj(t.get("status"))
    sim, active = obj(status.get("sim")), obj(status.get("roaming")).get("active")
    rf = obj(t.get("rf"))
    nr = re.fullmatch(r"(?:DL:\s*)?([0-9]{1,7})(?:\s+UL:\s*[0-9]{1,7})?", str(rf.get("nrArfcnRaw", "")).strip(), re.I)
    channels = [v["arfcn"] for v in rows(rf.get("caCarriers")) + rows(rf.get("nrScc"))
                if v.get("rat") == "NR" and type(v.get("arfcn")) is int and v["arfcn"] > 0]
    cellular = obj(read("/api/cellular").get("cellular"))
    stamp = cellular.get("capturedAtMs")
    cache = "empty" if not cellular else "stale"
    if type(stamp) in (int, float) and -60000 <= time.time()*1000-stamp <= 300000:
        cache = "fresh"
    else:
        cellular = {}
    mode = obj(cellular.get("networkMode"))
    five_g = obj(mode.get("fiveGMode"))
    limit = obj(cellular.get("dataLimit")).get("bytes")
    sms = read("/api/sms/status")
    sms_status = obj(obj(sms).get("status"))
    profile = obj(read("/api/device/profile").get("profile"))
    if obj(profile.get("identity")).get("model") != "H165-383":
        fail("The current profile is not H165-383.", "当前设备档案未识别为 H165-383。")

    def counter(key, maximum):
        n = sim.get(key)
        return "reported" if type(n) is int and 0 <= n <= maximum else "not reported"

    return {"batteryReading": "reported" if type(obj(status.get("battery")).get("percent")) in (int, float) else "not reported",
            "sim": choice(sim.get("state"), ["ready", "absent", "pin_required", "puk_required", "error"]),
            "pinCounter": counter("pinAttemptsLeft", 3), "pukCounter": counter("pukAttemptsLeft", 10),
            "roaming": "roaming" if active is True else "home" if active is False else "not reported",
            "nrChannel": ("matches NR carrier" if int(nr.group(1)) in channels else "different") if nr and channels else "not comparable",
            "preferredMode": choice(mode.get("current"), MODES),
            "cellularCache": cache,
            "monthlyLimitReading": "reported" if type(limit) is int and 0 < limit < 2**53 else "not reported",
            "roamingSwitch": "reported" if type(cellular.get("dataRoaming")) is bool else "not reported",
            "preferredModeOptions": [m for m in MODES if isinstance(mode.get("options"), list) and m in mode["options"]],
            "fiveGMode": choice(five_g.get("current"), FIVE_G), "fiveGModeKept": choice(five_g.get("kept"), FIVE_G),
            "smsCounters": "needs sms-read permission" if sms is None else "reported" if type(obj(sms_status.get("counters")).get("localInbox")) is int else "not reported",
            "smsSync": "not checked" if sms is None else "previous sync recorded" if isinstance(sms_status.get("lastSyncAt"), str) else "no sync recorded",
            "ussd": capability(profile)}


# Limit exported HAR data to these setting paths and documented field names.
PATHS = {"/api/" + p for p in ("net/net-mode", "net/net-mode-custom", "net/reconnect", "net/lock-freq",
                                 "net/register", "dialup/dial", "dialup/mobile-dataswitch", "device/control")}
SAFE_VALUES = {"NetworkMode": {"00", "01", "02", "03", "08", "0302", "0803"},
               "networkOption": {"0", "1", "2"}, "LTEBandOption": {"0", "1", "2"},
               "Action": {"0", "1"}, "ReconnectAction": {"0", "1"}, "reconnect_action": {"0", "1"},
               "dataswitch": {"0", "1"}, "lock_mode": {"0", "1", "2", "3"}}
FIELD_NAMES = set(SAFE_VALUES) | {"all_bands"} | set("NetworkBand LTEBand NRBand band_list freq_list freq band bandwidth arfcn pci lock_freq_info lte_info nr_info Rat Mode Plmn Control".split())


# JavaScript trims it as a space, Python does not
BOM = "\ufeff"


def post_fields(post):
    body = post.get("text", "")
    pairs = []
    if isinstance(body, str) and len(body) <= 65536 and "<!" not in body:
        body = body.lstrip(BOM).strip()
        try:
            if post.get("params"):
                pairs = [(p.get("name"), p.get("value")) for p in rows(post["params"])]
            elif body.startswith("<"):
                pairs = [(name, text.strip()) for name, text in re.findall(r"<([A-Za-z][A-Za-z0-9_-]{0,47})>([^<>]*)", body)]
            elif body.startswith("{"):
                pairs = list(obj(json.loads(body)).items())
            elif "application/x-www-form-urlencoded" in str(post.get("mimeType", "")):
                pairs = parse_qsl(body, keep_blank_values=True, max_num_fields=100)
        except ValueError:
            pairs = []
    fields = set()
    for key, value in pairs:
        if isinstance(key, str) and key in FIELD_NAMES:
            value = str(value).strip() if type(value) in (str, int) else ""
            if key == "all_bands":
                # How the bands are named (a comma list or a mask), never the bands
                form = ("empty" if value == "" else "list" if "," in value else "digits" if re.fullmatch(r"[0-9]+", value)
                        else "mask" if re.fullmatch(r"(?:0[xX])?[0-9A-Fa-f]+", value) else "")
                fields.add(key + "=" + form if form else key)
                continue
            fields.add(key + "=" + value if value in SAFE_VALUES.get(key, ()) else key)
    return sorted(fields)


LOCK_PATH = "/api/net/lock-freq"
LOCK_SIDES = ("lte_info", "nr_info")
LOCK_ELEMENTS = {"request", "response", "lock_mode", "freq_infos", "freq_info", "all_bands", "band", "freq", "pci"} | set(LOCK_SIDES)


def bands_form(value):
    """How a lock names its bands. Digits alone can be a band or a mask while there are three or fewer. Never the bands."""
    if value == "":
        return "blank"
    if "," in value:
        return "list"
    if re.fullmatch(r"[0-9]+", value):
        return "long digits" if len(value) > 3 else "short digits"
    return "hex mask" if re.fullmatch(r"(?:0[xX])?[0-9A-Fa-f]+", value) else "other"


def element_name(name):
    """An element's name as the output may show it: plain names only, with every run of digits (a band, a channel, a
    cell, an identifier) as "#". A name of another form shows as "?", so the order still tells where it stood."""
    return re.sub(r"[0-9]+", "#", name) if re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,31}", name) else "?"


def lock_freq_shape(text):
    """The structure of a lock-freq body, a request's or an answer's: which sides it has and in which order, each
    side's elements in order, its lock mode, how all_bands is written, how many entries and which elements an entry
    has. Element names and shapes only, never a band, a channel or a cell. An element FengSui does not know is named,
    its value is not."""
    if not isinstance(text, str) or len(text) > 65536 or "<!" in text or not text.lstrip(BOM).lstrip().startswith("<"):
        return None
    sides, other, stack, shape = [], [], [], {}

    def side_of():
        return next((item for item in stack if item in LOCK_SIDES), "")

    def leaf(name, value):
        side = shape.get(side_of())
        if side is None or not stack or stack[-1] != side_of():
            return
        if name == "lock_mode":
            side["lock_mode"] = value if value in ("0", "1", "2", "3") else "other"
        if name == "all_bands":
            side["all_bands"] = bands_form(value)

    def add(names, name, limit, once=True):
        shown = element_name(name)
        if len(names) < limit and not (once and shown in names):
            names.append(shown)

    def opened(name):
        side = shape.get(side_of())
        if side is None and name in LOCK_SIDES:
            if name not in sides:
                sides.append(name)
            shape.setdefault(name, {"elements": [], "lock_mode": "missing", "all_bands": "missing", "entries": 0, "entryElements": []})
        elif side is not None:
            if stack[-1] == side_of():
                add(side["elements"], name, 16, once=False)
            if name == "freq_info":
                side["entries"] += 1
            if stack[-1] == "freq_info":
                add(side["entryElements"], name, 16)
        if name not in LOCK_ELEMENTS:
            add(other, name, 8)

    start = -1
    for tag in re.finditer(r"<(/?)([A-Za-z][A-Za-z0-9_-]{0,47})(/?)>", text):
        name = tag.group(2)
        if tag.group(1):
            if not stack or stack.pop() != name:
                return None
            if start >= 0:
                leaf(name, text[start:tag.start()].strip())
            start = -1
        elif tag.group(3):
            opened(name)
            leaf(name, "")
            start = -1
        else:
            opened(name)
            stack.append(name)
            start = tag.end()
    if stack:
        return None
    result = {"sides": sides}
    result.update(shape)
    result["otherElements"] = other
    return result


def har_answer(entry):
    """What the router answered: done, an error with its code, or some data. The text is kept for the lock's shape only."""
    content = obj(obj(entry.get("response")).get("content"))
    text = content.get("text")
    text = text if isinstance(text, str) and len(text) <= 131072 else ""
    if content.get("encoding") == "base64":
        ok = len(text) % 4 == 0 and re.fullmatch(r"[A-Za-z0-9+/]*={0,2}", text)
        text = base64.b64decode(text).decode("utf-8", "replace") if ok else ""
    code = re.search(r"<error>\s*<code>\s*(-1|[0-9]{1,8})\s*</code>", text)
    if code:
        return "", {"answer": "error", "code": code.group(1)}
    if re.search(r"<response>\s*OK\s*</response>", text, re.I):
        return "", {"answer": "ok"}
    if text.lstrip(BOM).lstrip().startswith("<") and "<response>" in text:
        return text, {"answer": "answered"}
    return "", {"answer": "not recorded"}


def har_fields(path):
    data = obj(json.loads(read_text(path, MAX_HAR)))
    entries = obj(data.get("log")).get("entries")
    if not isinstance(entries, list):
        fail("Expected a HAR file.", "需要 HAR 格式的文件。")
    result = []
    last_read = None
    for entry in rows(entries):
        req = obj(entry.get("request"))
        url = req.get("url")
        if not isinstance(url, str):
            continue
        try:
            endpoint = urlsplit(url).path
        except ValueError:
            continue
        if endpoint not in PATHS:
            continue
        text, summary = har_answer(entry)
        if req.get("method") == "POST":
            post = obj(req.get("postData"))
            item = {"path": endpoint, "fields": post_fields(post)}
            item.update(summary)
            lock = lock_freq_shape(post.get("text")) if endpoint == LOCK_PATH else None
            if lock is not None:
                item["lockFreq"] = lock
            result.append(item)
            # A read after a write is shown even when nothing changed
            last_read = None
        elif req.get("method") == "GET" and endpoint == LOCK_PATH:
            item = {"path": endpoint, "read": True}
            item.update(summary)
            lock = lock_freq_shape(text)
            if lock is not None:
                item["lockFreq"] = lock
            if item != last_read:
                result.append(item)
            last_read = item
    return {"har": result}


ZH = {
  "smsSendStatus": "短信发送结果",
  "submitted, recipient unconfirmed": "已提交，收件人状态未确认",
  "router reported send failure": "路由器报告发送失败",
  "router confirmed the send": "路由器确认发送",
  "send operation failed": "发送操作失败",
  "no confirmed result": "无确定结果",
    "version": "烽燧版本",
    "exportedBy": "这份报告由哪种版本导出",
    "an older version, this report has no written forms and no answer structure": "这份报告是旧版本导出的，没有试过的写法，也没有应答结构",
    "a version with written forms and answer structure": "带写法记录和应答结构的版本",
    "not in a report from an older version": "这份报告是旧版本导出的，没有这一项",
    "none recorded in this interval": "这段时间没有记录",
    "lockAndModeWrites": "锁定和制式的写入（按时间排序）",
    "forms": "依次试过的写法",
    "form": "写法",
    "formThatTook": "生效的写法",
    "one form sent, or recorded before the upgrade": "只发了一种写法，或者是升级前的记录",
    "no form took": "哪种写法都没生效",
    "cannot tell which form took": "看不出哪种写法生效",
    "mask": "mask（十六进制掩码）",
    "decimal": "decimal（十进制频段列表）",
    "decimal-both": "decimal-both（十进制频段列表，4G 和 5G 两边都写）",
    "restore": "写回原设置",
    "applied": "生效",
    "refused": "被拒",
    "no_effect": "没生效",
    "wifi7Writes": "Wi-Fi 7 的写入（按时间排序）",
    "wifi7Note": "Wi-Fi 7 说明",
    "the report does not say which switch, go by your notes": "报告不写是哪个开关，请对照你自己的记录",
    "rollbacks": "自动回退",
    "auto_restore_network_mode": "自动改回网络制式",
    "auto_restore_operator": "自动改回运营商选择",
    "auto_restore_apn": "自动改回接入点",
    "auto_restore_sim_slot": "自动切回 SIM 卡槽",
    "answerStructure": "应答结构",
    "the section is there, nothing read yet": "这一段在，但还没读到内容",
    "fieldsPerRead": "每个读取的应答有几个字段",
    "otherReads": "其他读取的个数",
    "content": "里面有什么",
    "names and shapes only": "只有字段名和形状",
    "something else is in it, read it before sharing": "还有别的东西，分享前请先看一遍",
    "writeAccess": "这一轮的写入在本机的状态",
    "verified": "已验证",
    "enabled": "已开启",
    "disabled": "已关闭",
    "not_implemented": "未实现",
    "readTimes": "这些读数是什么时候读的",
    "since FengSui started": "烽燧这次启动后",
    "not since FengSui started": "烽燧这次启动后没读过",
    "after the baseline": "基线报告之后",
    "before the baseline": "基线报告之前",
    "whyUnavailable": "不能写的原因",
    "the router does not support it": "路由器不支持",
    "FengSui has not built it for this router": "烽燧还没做",
    "turned off in FengSui": "在烽燧里关掉了",
    "too little was read to tell": "读到的不够，还不能判断",
    "not identified yet, export again later": "还没识别到，稍后重新导出",
    "writeDetails": "没有回读一致的写入",
    "action": "操作",
    "result": "结果",
    "reason": "原因",
    "code": "错误码",
    "differs": "读回来的不一样",
    "unreadable": "没能读回来",
    "send_failed": "路由器报告发送失败",
    "send_unconfirmed": "没等到发送结果",
    "no_change": "短信条数没变",
    "unclear_change": "短信条数变化对不上",
    "no_restart": "没看到断线重连或重启",
    "no_evidence": "没有读数能判断",
    "lockFreqAllBands": "锁频的频段写法",
    "list or prefixed mask": "可能是频段列表或带前缀的掩码",
    "hex mask": "十六进制掩码",
    "digits only: a mask if two bands were locked": "只有数字：锁了两个频段就是掩码",
    "no lock to read": "当时没有锁定，看不出",
    "lock_band": "锁频段",
    "lock_cell": "锁小区",
    "unlock_rf_locks": "解除锁定",
    "auto_unlock_rf_locks": "自动撤销锁定",
    "set_security_switches": "设置安全开关",
    "set_wifi7_mlo": "设置 Wi-Fi 7",
    "set_antenna_mode": "切换天线",
    "set_wifi_access": "Wi-Fi MAC 过滤",
    "set_firewall_mac_filter": "设置外网名单",
    "set_device_nickname": "写入路由器昵称",
    "set_dhcp_reservation": "设置固定 IP",
    "set_ip_filter": "设置 IP 过滤",
    "set_domain_filter": "设置域名过滤",
    "set_port_forwarding": "设置端口转发",
    "set_sip_alg": "设置 SIP ALG",
    "routerReview": "路由器写入复核",
    "inspect all results": "请逐条核对",
    "multiple matches, check restoration manually": "多次回读一致，请手动核对是否已恢复",
    "baseline needed": "需要基线报告",
    "one matching readback": "仅一次回读一致",
    "no router write in report": "未记录路由器写入",
    "history may be incomplete": "写入记录可能不完整",
    "manage_time_rule": "上网时段",
    "fiveGMode": "5G 模式",
    "fiveGModeKept": "切回自动时的 5G 模式",
    "sa": "仅 SA（独立组网）",
    "nsa": "仅 NSA（4G 锚点）",
    "sa_nsa": "SA + NSA",
    "evidence": "证据范围",
    "reads": "最新报告中的读取",
    "actions": "重点操作",
    "features": "全部功能",
    "writeSequence": "写入回读（按时间排序）",
    "telemetry": "信号与流量",
    "neighbors": "邻区",
    "topology": "已连接设备",
    "smsRead": "短信读取",
    "routerLog": "路由器日志",
    "upnpMappings": "UPnP 端口映射",
    "battery": "电池",
    "simCard": "SIM 状态",
    "airplaneMode": "飞行模式状态",
    "smsWrite": "短信发送与管理",
    "bandLock": "锁频段",
    "cellLock": "锁小区",
    "reboot": "重启",
    "reconnect": "重拨",
    "mobileData": "移动数据",
    "securitySwitches": "安全开关",
    "wifi": "Wi-Fi",
    "antenna": "天线",
    "accessControl": "访问控制",
    "firewallMacFilter": "防火墙 MAC 过滤",
    "ipFilter": "IP 过滤",
    "domainFilter": "域名过滤",
    "portForward": "端口转发",
    "sipAlg": "SIP ALG",
    "deviceNickname": "设备昵称",
    "dhcpReservation": "固定 IP",
    "simSlot": "切换 SIM 卡槽",
    "simPin": "SIM PIN",
    "airplaneSwitch": "飞行模式开关",
    "networkMode": "首选网络制式",
    "operatorSelect": "选择运营商",
    "roaming": "漫游",
    "apn": "接入点",
    "dataLimit": "流量上限",
    "trafficReset": "清零流量统计",
    "neighborScan": "让路由器扫描邻区",
    "ussd": "USSD",
    "reconnect_cellular": "蜂窝重拨",
    "set_network_mode": "设置网络制式",
    "sms_send": "发送短信",
    "sms_mark_read": "标为已读",
    "sms_delete": "删除短信",
    "sim": "SIM 卡",
    "batteryReading": "电池读数",
    "pinCounter": "PIN 剩余次数",
    "pukCounter": "PUK 剩余次数",
    "nrChannel": "NR 信道",
    "preferredMode": "当前首选制式",
    "preferredModeOptions": "可选制式",
    "monthlyLimitReading": "月流量上限读数",
    "cellularCache": "蜂窝设置缓存",
    "fresh": "最近五分钟内",
    "empty": "暂无缓存",
    "stale": "过期或时间无效",
    "roamingSwitch": "数据漫游开关",
    "smsCounters": "短信计数",
    "smsSync": "短信同步",
    "writes since baseline": "基线报告之后的写入",
    "latest recorded writes; these may predate this version": "最近一次写入记录，可能早于此版本",
    "works": "正常",
    "failed": "失败",
    "untested": "未测试",
    "not reported": "未报告",
    "not tested in this interval": "本轮未测试",
    "match": "回读一致",
    "mismatch": "回读不一致",
    "pending": "等待回读",
    "accepted": "请求已接受",
    "unknown": "未知",
    "none": "无回读",
    "supported": "支持",
    "unsupported": "不支持",
    "restricted": "受限",
    "ready": "就绪",
    "absent": "无卡",
    "pin_required": "需要 PIN",
    "puk_required": "需要 PUK",
    "error": "错误",
    "reported": "已报告",
    "home": "本地网络",
    "matches NR carrier": "与 NR 载波一致",
    "different": "不一致",
    "not comparable": "无法比较",
    "auto": "自动",
    "lte": "仅 4G",
    "nr_sa": "5G SA",
    "nr_nsa": "5G NSA",
    "nr_lte": "5G 与 LTE",
    "lte_tdd": "LTE TDD",
    "lte_fdd": "LTE FDD",
    "lte_wcdma": "LTE 和 WCDMA",
    "wcdma": "WCDMA",
    "gsm": "GSM",
    "needs sms-read permission": "需要短信读取权限",
    "not checked": "未检查",
    "previous sync recorded": "有历史同步记录",
    "no sync recorded": "未发现同步记录",
    "har": "HAR 摘要",
    "answer": "路由器的答复",
    "ok": "成功",
    "answered": "有答复",
    "not recorded": "抓包里没有答复",
    "read": "这是一次读取",
    "lockFreq": "锁定请求的结构",
    "sides": "带了哪几边（按顺序）",
    "elements": "这一边的字段（按顺序）",
    "entries": "锁了几项",
    "entryElements": "每一项里的字段",
    "otherElements": "烽燧不认识的字段名",
    "blank": "空的",
    "list": "逗号分隔的列表",
    "short digits": "只有数字，不超过三位：只锁一个频段时分不清是频段号还是掩码",
    "long digits": "只有数字，超过三位：是掩码",
    "other": "别的写法",
    "missing": "没有这个字段",
    "path": "路径",
    "fields": "字段"
}


# Lists of element names as the router wrote them: "list" or "enabled" there is a name, not one of the labels
NAME_LISTS = {"elements", "entryElements", "otherElements"}


def translated(value):
    if isinstance(value, dict):
        return {ZH.get(k, k): v if k in NAME_LISTS else translated(v) for k, v in value.items()}
    if isinstance(value, list):
        return [translated(v) for v in value]
    return ZH.get(value, value) if isinstance(value, str) else value


class CommandLine(argparse.ArgumentParser):
    def error(self, message):
        raise ValueError("Invalid arguments")


def main(argv):
    language = "zh" if any(argv[i:i+2] == ["--lang", "zh"] for i in range(len(argv))) else "en"
    usage = ("用法" if language == "zh" else "Usage") + ": python3 retest-h165.py [--lang en|zh] [after.json [before.json]] [--live URL] [--har capture.har]"
    parser = CommandLine(add_help=False)
    parser.add_argument("--lang", choices=["en", "zh"], default="en")
    parser.add_argument("--help", "-h", action="store_true")
    parser.add_argument("--live")
    parser.add_argument("--har")
    parser.add_argument("files", nargs="*")
    try:
        try:
            args = parser.parse_args(argv)
        except ValueError:
            print(usage, file=sys.stderr)
            return 2
        if args.help:
            print(usage)
            return 0
        if len(args.files) > 2 or not (args.files or args.live or args.har):
            print(usage, file=sys.stderr)
            return 2
        def emit(out):
            print(json.dumps(translated(out) if language == "zh" else out, ensure_ascii=False, indent=2))
        if args.files:
            emit(compare(args.files[0], args.files[1] if len(args.files) == 2 else None))
        if args.live:
            emit(live(args.live, language))
        if args.har:
            emit(har_fields(args.har))
        return 0
    except RetestError as error:
        print(error.args[language == "zh"], file=sys.stderr)
    except (OSError, ValueError, UnicodeError, URLError, RecursionError, EOFError):
        print("无法读取文件或连接烽燧。" if language == "zh" else "Could not read the file or reach FengSui.", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
