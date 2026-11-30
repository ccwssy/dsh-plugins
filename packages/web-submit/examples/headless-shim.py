#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""headless-shim.py — 纯 Python 3 版 shim：把任务提交给正在运行的 dsh web 进程
(POST /x/headless)，等 turn/end(或完工信封)后退出。

用途
    把一段任务文本提交给本机正在运行的 dsh web 进程(插件 dsh-web-submit 的
    POST /x/headless)，轮询 /x/headless/status 等 turn/end，把最终 assistant
    文本打到 stdout。任务在 dsh web 进程内执行，Web UI 侧栏实时可见。
    本文件是 examples/headless-shim.go 的等价实现，行为逐条对齐。

为什么不用 Go 版
    Go 版编译出的无签名 exe 在 Windows 上常被 Windows Defender / 火绒 / 360
    判为可疑并直接删除(表现：拷过去能跑，过一会儿文件不见了)。Python 脚本是
    纯文本，不触发可执行文件的启发式查杀；目标机只要有 Python 3 就能跑。
    因此第一原则是零第三方依赖：只用 Python 3 标准库，不 pip install 任何东西。

零第三方依赖
    仅用 argparse 无关的手写参数解析 + json / urllib.request / subprocess /
    os / sys / time。不引任何第三方包，也不借助 shell。

定位
    与 Go 版一致：是一个派工客户端，不冒充 PATH 上的 dsh(那是 .sh 版的事)。

协议(与 .sh / .go 版对齐)
    提交 POST /x/headless → 任务在 dsh web 进程内执行
    → 轮询 GET /x/headless/status 等 turn/end → 最终 assistant 文本打到 stdout
    → sessionId 与诊断信息只走 stderr。
    主循环每轮先查完工信封、再请求 status(长会话上 status 可能整段拒绝，
    事件流里根本没有 turn/end)。

退出码
    0  turn/end completed，或(带 -wait-done 时)见到本会话的 done.json
    1  失败 / 被中止 / 超时未等到 turn/end / 提交被拒 / 参数错误
    2  带 -wait-done 时超时未见本会话的 done.json (DONE-ENVELOPE-MISSING)

参数
    -task <文本>          任务文本
    -prompt-file <路径>   从文件读任务文本(UTF-8)；给了这个就不用 -task
    -cwd <目录>           任务工作目录(也是沙箱写边界)，默认当前目录；不存在退 1
    -preset <名>          agent 预设名，默认用 profile 默认预设
    -permission <预设>    read-only | workspace-write | danger-full-access
    -provider <id>        供应商 id(需与 -model 同时给)
    -model <id>           模型 id
    -effort <档>          reasoningEffort: off|low|medium|high|max(需 -provider 与 -model)
    -timeout <秒>         等 turn/end 的上限，默认 3600
    -wait-done <秒>       完工信封协议：>0 开启，并把该值当作等信封的上限秒数
    -done-dir <目录>      完工信封目录，默认 $DONE_DIR 或 ~/.dsh/completions
    -base-url <URL>       插件基地址，如 http://127.0.0.1:3080；
                          不传则取 $DSH_WEB_SUBMIT_URL，再不行自动探测
    -quiet                不把 sessionId 打到 stderr
    -version              打印版本后退出

环境变量
    DSH_WEB_SUBMIT_URL    插件基地址(等价 -base-url)
    DONE_DIR              完工信封目录(等价 -done-dir)，默认 ~/.dsh/completions

用法
    python3 headless-shim.py -task "只回复两个字：收到" -permission danger-full-access
    python3 headless-shim.py -prompt-file /work/proj/docs/proj-dsh-t1-prompt.md \
        -cwd /work/proj -permission danger-full-access \
        -provider <供应商 id> -model <模型 id> -effort max \
        -wait-done 600 -done-dir /work/proj/evidence
"""

import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

# 版本号单一定义点(与 Go 版同号)
VERSION = "0.1.0"

# 退出码，与 .sh / .go 版对齐
EXIT_OK = 0  # turn/end completed，或(带 -wait-done 时)见到本会话信封
EXIT_FAIL = 1  # 失败 / 被中止 / 超时未等到 turn/end / 提交被拒
EXIT_ENVELOPE_MISSED = 2  # 带 -wait-done 时超时未见本会话 done.json

# 轮询间隔。实测 dsh 一轮任务 10~20s，2s 粒度足够且不给宿主压力(与 Go 版一致)
POLL_INTERVAL_SECONDS = 2.0

# 网络超时(秒)：探活/提交/轮询各一档，任何请求都不许无限等
HTTP_TIMEOUT_HEALTH = 5.0
HTTP_TIMEOUT_SUBMIT = 60.0
HTTP_TIMEOUT_STATUS = 15.0

# 自动探测时额外尝试的端口
FALLBACK_PORTS = (3080, 3000, 5000, 5173)

# Windows 桌面版的可执行文件名(tasklist 过滤器用)
HARNESS_IMAGE_NAME = "DeepSeek Harness.exe"

# 响应体读取上限，防止异常响应吃光内存
SUBMIT_MAX_BYTES = 64 << 10
STATUS_MAX_BYTES = 16 << 20
ENVELOPE_MAX_BYTES = 1 << 20

USAGE = """用法(参数名与 Go 版完全一致，单横线风格)：
  headless-shim.py -task "只回复两个字：收到" -permission danger-full-access
  headless-shim.py -prompt-file <任务书路径> -cwd <工作目录> -permission danger-full-access \\
                   -provider <供应商 id> -model <模型 id> -effort max \\
                   -wait-done 600 -done-dir <信封目录>

  -task <文本>          -prompt-file <路径>   -cwd <目录>      -preset <名>
  -permission <预设>    -provider <id>        -model <id>      -effort <档>
  -timeout <秒=3600>    -wait-done <秒=0>     -done-dir <目录> -base-url <URL>
  -quiet                -version
"""


class Options:
    """命令行选项容器，字段与 Go 版 options 结构逐一对应。"""

    __slots__ = (
        "task",
        "prompt_file",
        "work_dir",
        "preset",
        "permission",
        "provider",
        "model",
        "effort",
        "timeout",
        "wait_done",
        "done_dir",
        "base_url",
        "quiet",
        "show_version",
    )

    def __init__(self):
        self.task = ""
        self.prompt_file = ""
        self.work_dir = ""
        self.preset = ""
        self.permission = ""
        self.provider = ""
        self.model = ""
        self.effort = ""
        self.timeout = 3600
        self.wait_done = 0
        self.done_dir = ""
        self.base_url = ""
        self.quiet = False
        self.show_version = False


class ShimError(Exception):
    """参数/环境错误：打印到 stderr 后按 exitFail 退出。"""


class HelpRequested(Exception):
    """-h / -help：打印用法后按 exitOK 退出。"""


# ---------------------------------------------------------------- 基础设施


def harden_streams():
    """Windows 上 stdout/stderr 可能是 GBK(cp936)，写中文或路径会抛 UnicodeEncodeError。

    这里把两个流重配成 UTF-8 + backslashreplace：编不出来的字符降级成转义文本，
    绝不允许因为编码把 shim 炸掉。
    """
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is None:
            continue
        try:
            reconfigure(encoding="utf-8", errors="backslashreplace")
        except (ValueError, OSError):
            pass


def errf(message):
    """诊断信息统一走 stderr，stdout 只留给最终 assistant 文本。"""
    sys.stderr.write("dsh: headless shim(py): %s\n" % message)
    sys.stderr.flush()


def brief(text):
    """把响应体压成一行、截到 300 字符，便于塞进错误消息(对齐 Go 的 brief())。"""
    flat = " ".join(text.split())
    return flat[:300]


# ---------------------------------------------------------------- 参数解析


STR_FLAGS = {
    "task": "task",
    "prompt-file": "prompt_file",
    "cwd": "work_dir",
    "preset": "preset",
    "permission": "permission",
    "provider": "provider",
    "model": "model",
    "effort": "effort",
    "done-dir": "done_dir",
    "base-url": "base_url",
}
INT_FLAGS = {"timeout": "timeout", "wait-done": "wait_done"}
BOOL_FLAGS = {"quiet": "quiet", "version": "show_version"}


def _parse_bool(text, name):
    low = text.strip().lower()
    if low in ("1", "t", "true", "y", "yes"):
        return True
    if low in ("0", "f", "false", "n", "no"):
        return False
    raise ShimError("invalid boolean value %r for -%s" % (text, name))


def parse_args(argv):
    """手写解析，语义与 Go 的 flag 包逐条对齐。

    不用 argparse：argparse 对单横线长选项有前缀歧义(且默认允许缩写)，会对
    -task / -timeout 这类名字做二义性猜测；手写才能保证参数名精确匹配。
    支持 -name value 与 -name=value 两种写法，-- 之后全部当作位置参数。
    """
    o = Options()
    positional = []
    index = 0
    total = len(argv)
    while index < total:
        arg = argv[index]
        if arg == "--":
            positional.extend(argv[index + 1 :])
            break
        if not arg.startswith("-") or arg == "-":
            positional.append(arg)
            index += 1
            continue

        name, sep, inline = arg.partition("=")
        key = name.lstrip("-")[0:] if name.startswith("--") else name[1:]
        if key in ("h", "help"):
            raise HelpRequested()
        if key in BOOL_FLAGS:
            setattr(o, BOOL_FLAGS[key], _parse_bool(inline, key) if sep else True)
            index += 1
            continue
        if key in STR_FLAGS or key in INT_FLAGS:
            if sep:
                value = inline
                index += 1
            else:
                if index + 1 >= total:
                    raise ShimError("flag needs an argument: -%s" % key)
                value = argv[index + 1]
                index += 2
            if key in STR_FLAGS:
                setattr(o, STR_FLAGS[key], value)
            else:
                try:
                    setattr(o, INT_FLAGS[key], int(value, 10))
                except ValueError:
                    raise ShimError("invalid value %r for -%s: parse error" % (value, key))
            continue
        raise ShimError("flag provided but not defined: -%s" % key)

    if o.show_version:
        return o

    # 位置参数 = 任务文本(多个词用空格连接，对齐 dsh headless "a b c" 的写法)
    if o.task == "" and o.prompt_file == "":
        if positional:
            o.task = " ".join(positional)
        elif not stdin_is_terminal():
            try:
                o.task = sys.stdin.buffer.read().decode("utf-8", "replace")
            except OSError as exc:
                raise ShimError("read stdin: %s" % exc)

    if o.prompt_file:
        try:
            with open(o.prompt_file, "rb") as handle:
                o.task = handle.read().decode("utf-8", "replace")
        except OSError as exc:
            raise ShimError("read prompt file: %s" % exc)

    if not o.task.strip():
        raise ShimError(
            "empty task (give -task, -prompt-file, positional words, or pipe text in)"
        )

    # 模型三元组校验，与 .sh / .go 版一致
    if o.effort != "" and (o.provider == "" or o.model == ""):
        raise ShimError("-effort requires -provider and -model")
    if o.provider != "" and o.model == "":
        raise ShimError("-provider requires -model")
    if o.model != "" and o.provider == "":
        raise ShimError("-model requires -provider")

    if o.work_dir == "":
        o.work_dir = os.getcwd()
    else:
        absolute = os.path.abspath(o.work_dir)
        if not os.path.isdir(absolute):
            raise ShimError("working directory not found: %s" % o.work_dir)
        o.work_dir = absolute

    if o.done_dir == "":
        from_env = os.environ.get("DONE_DIR", "")
        if from_env:
            o.done_dir = from_env
        else:
            home = os.path.expanduser("~")
            if not home or home == "~":
                raise ShimError("resolve home dir: HOME/USERPROFILE is not set")
            o.done_dir = os.path.join(home, ".dsh", "completions")

    if o.base_url == "":
        o.base_url = os.environ.get("DSH_WEB_SUBMIT_URL", "")

    return o


def stdin_is_terminal():
    """stdin 是不是终端。判定失败时按「是终端」处理(不读 stdin)，与 Go 版一致。"""
    try:
        return sys.stdin.isatty()
    except (ValueError, OSError):
        return True


# ---------------------------------------------------------------- 基地址


def plugin_healthy(base):
    """探活：GET {base}/x/headless/health，200 且 ok=true 才算命中。"""
    url = base.rstrip("/") + "/x/headless/health"
    try:
        with urllib.request.urlopen(url, timeout=HTTP_TIMEOUT_HEALTH) as resp:
            if resp.status != 200:
                return False
            raw = resp.read(SUBMIT_MAX_BYTES)
    except Exception:  # 连接失败 / 超时 / HTTP 错误一律视为不健康
        return False
    try:
        payload = json.loads(raw.decode("utf-8", "replace"))
    except ValueError:
        return False
    return isinstance(payload, dict) and payload.get("ok") is True


def resolve_base_url(explicit):
    """解析插件基地址。显式值(参数/环境变量)探活失败时回落自动探测。

    Windows 桌面版的 web 端口每次启动都变，硬编码必然过期，所以这条回落不能省。
    """
    if explicit:
        candidate = explicit.rstrip("/")
        if plugin_healthy(candidate):
            return candidate
        errf("%s has no healthy /x/headless/health; falling back to auto-detection" % candidate)

    seen = set()
    for port in discover_harness_ports():
        if port in seen:
            continue
        seen.add(port)
        candidate = "http://127.0.0.1:%d" % port
        if plugin_healthy(candidate):
            return candidate

    raise ShimError(
        "dsh-web-submit plugin not reachable (auto-detection scanned the Harness process "
        "listening ports plus 3080/3000/5000/5173); is dsh web running with the plugin loaded?"
    )


def discover_harness_ports():
    """找 Harness 进程正在监听的 TCP 端口，再补几个常见端口。

    两步走：先拿进程 pid(harness_pids)，再按平台列监听端口(listen_ports_for_pids)，
    平台差异收在后者里；拿不到 pid(macOS / 受限环境)就只用兜底端口。
    """
    ports = []
    pids = harness_pids()
    if pids:
        ports.extend(listen_ports_for_pids(pids))
    ports.extend(FALLBACK_PORTS)
    return ports


def harness_pids():
    """候选 Harness / dsh web 进程的 pid 列表；拿不到返回空列表(不抛异常)。"""
    if os.name == "nt":
        return _windows_harness_pids()
    return _unix_harness_pids()


def _windows_harness_pids():
    """tasklist 的 CSV 输出： "DeepSeek Harness.exe","12345","Console","1","1,234 K"。"""
    try:
        proc = subprocess.run(
            [
                "tasklist",
                "/FI",
                "IMAGENAME eq " + HARNESS_IMAGE_NAME,
                "/FO",
                "CSV",
                "/NH",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=10,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    text = proc.stdout.decode("utf-8", "replace")
    pids = []
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("INFO:") or "," not in line:
            continue
        fields = line.split(",")
        if len(fields) < 2:
            continue
        try:
            pid = int(fields[1].strip('" '), 10)
        except ValueError:
            continue
        if pid > 0:
            pids.append(pid)
    return pids


def _unix_harness_pids():
    """扫 /proc/*/cmdline，命令行含 @deepseek-ai/dsh / dsh-web / dsh web 的进程。

    macOS 没有 /proc，os.listdir 直接失败 → 返回空列表，退化为只用兜底端口。
    """
    try:
        entries = os.listdir("/proc")
    except OSError:
        return []
    pids = []
    for entry in entries:
        try:
            pid = int(entry, 10)
        except ValueError:
            continue
        if pid <= 0:
            continue
        try:
            with open(os.path.join("/proc", entry, "cmdline"), "rb") as handle:
                cmdline = handle.read().decode("utf-8", "replace")
        except OSError:
            continue
        # cmdline 是 NUL 分隔的 argv
        joined = cmdline.replace("\x00", " ")
        if "@deepseek-ai/dsh" in joined or "dsh-web" in joined or "dsh web" in joined:
            pids.append(pid)
    return pids


def listen_ports_for_pids(pids):
    """这些 pid 正在 LISTENING 的本地端口列表。"""
    if not pids:
        return []
    if os.name == "nt":
        return _windows_listen_ports(pids)
    return _unix_listen_ports(pids)


def _windows_listen_ports(pids):
    """netstat -ano 行格式： TCP  127.0.0.1:49781  0.0.0.0:0  LISTENING  21108。"""
    want = set(pids)
    try:
        proc = subprocess.run(
            ["netstat", "-ano", "-p", "TCP"],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=15,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    text = proc.stdout.decode("utf-8", "replace")
    seen = set()
    ports = []
    for line in text.splitlines():
        fields = line.split()
        if len(fields) < 5 or fields[-2].upper() != "LISTENING":
            continue
        try:
            pid = int(fields[-1], 10)
        except ValueError:
            continue
        if pid not in want:
            continue
        local = fields[1]
        if ":" not in local:
            continue
        try:
            port = int(local.rsplit(":", 1)[1], 10)
        except ValueError:
            continue
        if port in seen:
            continue
        seen.add(port)
        ports.append(port)
    return ports


def _unix_listen_ports(pids):
    """读 /proc/<pid>/fd/* 反查 socket inode，再与 /proc/net/tcp{,6} 的 0A(LISTEN) 行对上。"""
    want_inodes = set()
    for pid in pids:
        fd_dir = os.path.join("/proc", str(pid), "fd")
        try:
            fds = os.listdir(fd_dir)
        except OSError:
            continue
        for fd in fds:
            try:
                link = os.readlink(os.path.join(fd_dir, fd))
            except OSError:
                continue
            if not link.startswith("socket:["):
                continue
            want_inodes.add(link[len("socket:[") :].rstrip("]"))
    if not want_inodes:
        return []

    seen = set()
    ports = []
    for table in ("/proc/net/tcp", "/proc/net/tcp6"):
        try:
            with open(table, "r", encoding="utf-8", errors="replace") as handle:
                lines = handle.read().splitlines()
        except OSError:
            continue
        for line in lines[1:]:  # 首行是表头
            fields = line.split()
            if len(fields) < 10:
                continue
            if fields[3] != "0A":  # TCP_LISTEN
                continue
            if fields[9] not in want_inodes:
                continue
            local = fields[1]  # HEXIP:HEXPORT
            if ":" not in local:
                continue
            try:
                port = int(local.rsplit(":", 1)[1], 16)
            except ValueError:
                continue
            if port in seen:
                continue
            seen.add(port)
            ports.append(port)
    return ports


# ---------------------------------------------------------------- 提交


def submit(base, options):
    """POST {base}/x/headless，返回本会话的 sessionId。

    空字段不写进 body —— 对应 Go 的 omitempty：插件那边据此走默认值。
    """
    body = {"task": options.task, "cwd": options.work_dir}
    for field, value in (
        ("preset", options.preset),
        ("permission", options.permission),
        ("provider", options.provider),
        ("model", options.model),
        ("reasoningEffort", options.effort),
    ):
        if value:
            body[field] = value

    payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
    request = urllib.request.Request(
        base + "/x/headless",
        data=payload,
        headers={"Content-Type": "application/json; charset=utf-8"},
        method="POST",
    )

    try:
        with urllib.request.urlopen(request, timeout=HTTP_TIMEOUT_SUBMIT) as resp:
            status = resp.status
            raw = resp.read(SUBMIT_MAX_BYTES)
    except urllib.error.HTTPError as exc:
        try:
            raw = exc.read(SUBMIT_MAX_BYTES)
        except Exception:
            raw = b""
        raise ShimError(
            "submit rejected (HTTP %d): %s"
            % (exc.code, brief(raw.decode("utf-8", "replace")))
        )
    except Exception as exc:  # URLError / 超时 / 连接被拒
        raise ShimError("submit failed: %s" % exc)

    text = raw.decode("utf-8", "replace")
    if status != 200:
        raise ShimError("submit rejected (HTTP %d): %s" % (status, brief(text)))

    try:
        parsed = json.loads(text)
    except ValueError as exc:
        raise ShimError("parse submit response: %s (body: %s)" % (exc, brief(text)))

    if not isinstance(parsed, dict) or not parsed.get("ok") or not parsed.get("sessionId"):
        raise ShimError("submit rejected: %s" % brief(text))
    return str(parsed["sessionId"])


# ---------------------------------------------------------------- 等完工


def fetch_status(base, session_id):
    """GET {base}/x/headless/status?sessionId=...；任何失败都返回 None(下一轮再试)。"""
    url = base + "/x/headless/status?sessionId=" + urllib.parse.quote(session_id, safe="")
    try:
        with urllib.request.urlopen(url, timeout=HTTP_TIMEOUT_STATUS) as resp:
            if resp.status != 200:
                return None
            raw = resp.read(STATUS_MAX_BYTES)
    except Exception:  # HTTP 错误 / 连接失败 / 超时 —— 一律稍后重试
        return None
    try:
        parsed = json.loads(raw.decode("utf-8", "replace"))
    except ValueError:
        return None
    return parsed if isinstance(parsed, dict) else None


def assistant_text(data):
    """从 assistant/message 的 data 里取 text 片段拼接。

    形状不符时返回 None(对应 Go 版 unmarshal 失败后 continue，不覆盖 lastText)。
    """
    if not isinstance(data, dict):
        return None
    message = data.get("message")
    if not isinstance(message, dict):
        return None
    content = message.get("content")
    if not isinstance(content, list):
        return None
    parts = []
    for part in content:
        if isinstance(part, dict) and part.get("type") == "text":
            text = part.get("text")
            if isinstance(text, str):
                parts.append(text)
    return "".join(parts)


def turn_end_reason(data):
    """turn/end 的 data.reason 是对象 {"kind":"completed"}。

    其余事件的 reason 是纯字符串 —— 所以按事件类型分别解析，不套同一套结构。
    返回 None 表示 data 形状不符(对应 Go 版 unmarshal 失败后 continue)。
    字符串 reason 也接受(比 Go 版宽容：Go 那边会 unmarshal 失败、永远等不到结束)。
    """
    if not isinstance(data, dict):
        return None
    reason = data.get("reason")
    if isinstance(reason, dict):
        kind = reason.get("kind")
        return kind if isinstance(kind, str) else ""
    if isinstance(reason, str):
        return reason
    return ""


def find_done_envelope(done_dir, session_id):
    """在 done_dir 下找 *-done.json，返回 sessionId 严格等于 session_id 的那个文件路径。

    别人的信封(同一个目录里常有)必须跳过：只认严格相等的 sessionId。
    新信封优先(按 mtime 降序)，与 .sh 版的 LastWriteTime 降序一致。
    """
    try:
        names = os.listdir(done_dir)
    except OSError:
        return ""

    hits = []
    for name in names:
        if not name.endswith("-done.json"):
            continue
        full = os.path.join(done_dir, name)
        try:
            info = os.stat(full)
        except OSError:
            continue
        if not os.path.isfile(full):
            continue
        hits.append((info.st_mtime, full))
    hits.sort(key=lambda item: item[0], reverse=True)

    for _, path in hits:
        try:
            if os.path.getsize(path) > ENVELOPE_MAX_BYTES:
                continue
            with open(path, "rb") as handle:
                raw = handle.read()
        except OSError:
            continue
        try:
            envelope = json.loads(raw.decode("utf-8", "replace"))
        except ValueError:
            continue
        if isinstance(envelope, dict) and envelope.get("sessionId") == session_id:
            return path
    return ""


def wait_for_completion(base, session_id, options):
    """主循环：每轮先查信封、再请求 status；返回退出码。"""
    started = time.monotonic()
    deadline = started + options.timeout
    envelope_deadline = started + options.wait_done if options.wait_done > 0 else None

    last_text = ""
    turn_ended = False
    turn_reason = ""

    while time.monotonic() < deadline:
        # 信封优先：完工事实是 done.json 落盘，不是 turn/end
        # (长会话上 status 会整段拒绝，事件流里根本没有 turn/end)
        if options.wait_done > 0:
            hit = find_done_envelope(options.done_dir, session_id)
            if hit:
                # 信封命中 = 交付完成，stdout 保持干净(与 .sh / .go 版一致)
                errf("done.json: %s" % hit)
                return EXIT_OK
            if envelope_deadline is not None and time.monotonic() > envelope_deadline:
                errf(
                    "DONE-ENVELOPE-MISSING (no done.json for this session within %ds, looked in %s)"
                    % (options.wait_done, options.done_dir)
                )
                return EXIT_ENVELOPE_MISSED

        status = fetch_status(base, session_id)
        if status is None:
            time.sleep(POLL_INTERVAL_SECONDS)
            continue

        events = status.get("events")
        if isinstance(events, list):
            for event in events:
                if not isinstance(event, dict):
                    continue
                event_type = event.get("type")
                data = event.get("data")
                if event_type == "assistant/message":
                    text = assistant_text(data)
                    if text is not None and text.strip():
                        last_text = text
                elif event_type == "turn/end":
                    reason = turn_end_reason(data)
                    if reason is None:
                        continue
                    turn_ended = True
                    turn_reason = reason

        if turn_ended:
            if turn_reason != "completed":
                if last_text:
                    sys.stdout.write(last_text + "\n")
                    sys.stdout.flush()
                errf("turn ended with reason=%s" % turn_reason)
                return EXIT_FAIL
            if options.wait_done <= 0:
                if last_text:
                    sys.stdout.write(last_text + "\n")
                    sys.stdout.flush()
                return EXIT_OK
            # 带 -wait-done：turn/end 只是这一轮结束，继续等信封

        time.sleep(POLL_INTERVAL_SECONDS)

    if last_text:
        sys.stdout.write(last_text + "\n")
        sys.stdout.flush()
    if options.wait_done > 0 and turn_ended:
        errf(
            "DONE-ENVELOPE-MISSING (no done.json for this session; looked in %s)"
            % options.done_dir
        )
        return EXIT_ENVELOPE_MISSED
    errf("timeout waiting for turn/end (%ds)" % options.timeout)
    return EXIT_FAIL


# ---------------------------------------------------------------- 主流程


def run(argv):
    harden_streams()
    try:
        options = parse_args(argv)
    except HelpRequested:
        sys.stdout.write(USAGE)
        sys.stdout.flush()
        return EXIT_OK
    except ShimError as exc:
        errf("%s" % exc)
        return EXIT_FAIL

    if options.show_version:
        sys.stdout.write(VERSION + "\n")
        sys.stdout.flush()
        return EXIT_OK

    try:
        base = resolve_base_url(options.base_url)
        session_id = submit(base, options)
    except ShimError as exc:
        errf("%s" % exc)
        return EXIT_FAIL

    if not options.quiet:
        errf("sessionId=%s (visible in the dsh Web UI)" % session_id)

    try:
        return wait_for_completion(base, session_id, options)
    except ShimError as exc:
        errf("%s" % exc)
        return EXIT_FAIL


def main():
    sys.exit(run(sys.argv[1:]))


if __name__ == "__main__":
    main()
