"""Owner's H165-383 retest for issue #71. Python 3.8+, standard library only."""
import argparse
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

READS = "telemetry neighbors topology smsRead battery simCard airplaneMode".split()
WRITES = ("smsWrite bandLock cellLock reboot reconnect mobileData securitySwitches wifi antenna accessControl "
          "simSlot simPin airplaneSwitch networkMode operatorSelect roaming apn dataLimit trafficReset ussd").split()
ACTIONS = "reconnect_cellular set_network_mode sms_send sms_mark_read sms_delete".split()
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
    if identity.get("model") != "H165-383":
        fail("Expected an H165-383 device report.", "需要 H165-383 的设备报告。")
    at = timestamp(data.get("generatedAtIso"))
    if at is None or not isinstance(data.get("checks"), list) or not isinstance(data.get("writes"), list):
        fail("Incomplete device report.", "设备报告不完整。")
    return data, at, identity.get("softwareVersion")


def capability(profile):
    caps = obj(obj(profile).get("capabilities"))
    return choice(obj(obj(caps.get("features")).get("ussd")).get("state"), CAPABILITY)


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
    sms_send_status = missing
    for _, row in sorted(events, key=lambda event: event[0]):
        action, feature = row.get("action"), row.get("feature")
        outcome = row.get("outcome")
        result = choice(row.get("readback"), ["match", "mismatch", "pending", "accepted", "none"], "unknown") if outcome == "applied" else choice(outcome, ["failed"], "unknown")
        if action in ACTIONS:
            actions[action] = result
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
    return {"version": version if isinstance(version, str) and re.fullmatch(r"[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}", version) else "unknown",
            "evidence": "writes since baseline" if before_path else "latest recorded writes; these may predate this version",
            "reads": reads, "actions": actions, "features": features, "writeSequence": sequence, "smsSendStatus": sms_send_status, "ussd": capability(data)}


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
FIELD_NAMES = set(SAFE_VALUES) | set("NetworkBand LTEBand NRBand band_list freq_list freq band bandwidth arfcn pci lock_freq_info lte_info nr_info Rat Mode Plmn Control".split())


def har_fields(path):
    data = obj(json.loads(read_text(path, MAX_HAR)))
    entries = obj(data.get("log")).get("entries")
    if not isinstance(entries, list):
        fail("Expected a HAR file.", "需要 HAR 格式的文件。")
    result = []
    for entry in rows(entries):
        req = obj(entry.get("request"))
        url = req.get("url")
        if req.get("method") != "POST" or not isinstance(url, str):
            continue
        endpoint = urlsplit(url).path
        if endpoint not in PATHS:
            continue
        post = obj(req.get("postData"))
        body = post.get("text", "")
        pairs = []
        if isinstance(body, str) and len(body) <= 65536 and "<!" not in body:
            body = body.strip()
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
                value = str(value) if type(value) in (str, int) else ""
                fields.add(key + "=" + value if value in SAFE_VALUES.get(key, ()) else key)
        result.append({"path": endpoint, "fields": sorted(fields)})
    return {"har": result}


ZH = {
  "smsSendStatus": "短信发送结果",
  "submitted, recipient unconfirmed": "已提交，收件人状态未确认",
  "router reported send failure": "路由器报告发送失败",
  "router confirmed the send": "路由器确认发送",
  "send operation failed": "发送操作失败",
  "no confirmed result": "无确定结果",
    "version": "烽燧版本",
    "evidence": "证据范围",
    "reads": "最新报告中的读取",
    "actions": "重点操作",
    "features": "全部功能",
    "writeSequence": "写入回读（按时间排序）",
    "telemetry": "信号与流量",
    "neighbors": "邻区",
    "topology": "已连接设备",
    "smsRead": "短信读取",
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
    "simSlot": "切换 SIM 卡槽",
    "simPin": "SIM PIN",
    "airplaneSwitch": "飞行模式开关",
    "networkMode": "首选网络制式",
    "operatorSelect": "选择运营商",
    "roaming": "漫游",
    "apn": "接入点",
    "dataLimit": "流量上限",
    "trafficReset": "清零流量统计",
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
    "path": "路径",
    "fields": "字段"
}


def translated(value):
    if isinstance(value, dict):
        return {ZH.get(k, k): translated(v) for k, v in value.items()}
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
