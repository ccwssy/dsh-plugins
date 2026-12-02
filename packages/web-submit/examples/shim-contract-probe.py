#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""shim-contract-probe.py — 按 examples/SHIM-CONTRACT.md 验证三个 shim 实现。

不连真 dsh，也不连真插件：起两个本地假服务模拟「插件可用」与「插件不可用」，
再用一个假 dsh 记录回退时收到的参数。逐条验契约条款，输出 PASS/FAIL 表。

    python3 shim-contract-probe.py                  # 验全部三个实现
    python3 shim-contract-probe.py --only sh        # 只验某一个

覆盖 C1（参数集）、C2（任务来源）、C3（可用性判定）、C4（回退参数）、C5（透传，
仅形态 A）、C6（退出码）、C7（输出流）、C8（版本）。

@author 小鱼
"""
from __future__ import annotations

import argparse
import http.server
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import typing
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
SH = os.path.join(HERE, "headless-shim.sh")
PY = os.path.join(HERE, "headless-shim.py")
GO = os.path.join(HERE, "headless-shim.go")

# 探针自己的判定结果
results: list[tuple[str, str, bool, str]] = []


def check(clause: str, impl: str, label: str, ok: bool, detail: str = "") -> None:
    results.append((clause, impl, ok, f"{label}" + (f"  →  {detail}" if detail and not ok else "")))


# ---------------------------------------------------------------- 假插件


class FakePlugin(threading.Thread):
    """一个最小的 /x/headless 服务。

    mode:
      ok    —— health 200 + 提交接受、立刻 turn/end
      down  —— 端口不通（本类不启动）
      old   —— health 404（旧版插件），提交仍接受
      reject—— health 200 但提交被拒（ok:false）
    """

    def __init__(self, mode: str) -> None:
        super().__init__(daemon=True)
        self.mode = mode
        self.submitted: list[dict[str, typing.Any]] = []
        self.port = 0
        self._srv: http.server.HTTPServer | None = None

    def run(self) -> None:
        probe = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a: object) -> None:  # 静音
                pass

            def _json(self, status: int, body: dict[str, typing.Any]) -> None:
                raw = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self) -> None:
                if self.path.startswith("/x/headless/health"):
                    if probe.mode == "old":
                        self._json(404, {"ok": False})
                    else:
                        self._json(200, {"ok": True})
                    return
                if self.path.startswith("/x/headless/status"):
                    # 事件形状必须和真实 /x/headless/status 一致，否则实现会一直
                    # 等不到 turn/end：assistant 文本在 `assistant/message` 的
                    # data.message.content 里，结束原因在 turn/end 的
                    # data.reason.kind 里（两个 shim 都是这么解析的）。
                    self._json(
                        200,
                        {
                            "ok": True,
                            "events": [
                                {
                                    "type": "assistant/message",
                                    "turn": 1,
                                    "seq": 8,
                                    "data": {
                                        "message": {
                                            "role": "assistant",
                                            "content": [{"type": "text", "text": "pong"}],
                                        }
                                    },
                                },
                                {
                                    "type": "turn/end",
                                    "turn": 1,
                                    "seq": 9,
                                    "data": {"reason": {"kind": "completed"}},
                                },
                            ],
                        },
                    )
                    return
                self._json(404, {"ok": False})

            def do_POST(self) -> None:
                length = int(self.headers.get("content-length") or 0)
                body = json.loads(self.rfile.read(length) or b"{}")
                probe.submitted.append(body)
                if probe.mode == "reject":
                    self._json(200, {"ok": False, "error": "rejected by probe"})
                    return
                self._json(200, {"ok": True, "sessionId": "session-probe-1"})

        self._srv = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        self.port = self._srv.server_address[1]
        self._srv.serve_forever()

    def start(self) -> "FakePlugin":
        super().start()
        for _ in range(100):
            if self.port:
                return self
            threading.Event().wait(0.02)
        raise RuntimeError("fake plugin did not start")

    def stop(self) -> None:
        if self._srv is not None:
            self._srv.shutdown()


def dead_port() -> int:
    """拿一个刚刚关掉的端口，用来模拟「插件不可用」。"""
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


# ---------------------------------------------------------------- 假 dsh


def make_fake_dsh(tmp: str) -> tuple[str, str]:
    """写一个假 dsh，记录收到的 argv 与 stdin，然后退出 0。

    回退路径的判定完全靠它：收到的是位置参数还是空 stdin，一看就知道。
    """
    record = os.path.join(tmp, "fallback-record.json")
    script = os.path.join(tmp, "fake-dsh")
    with open(script, "w", encoding="utf-8") as fh:
        fh.write(
            "#!/usr/bin/env python3\n"
            "import json, os, sys\n"
            "stdin = ''\n"
            "if not sys.stdin.isatty():\n"
            "    stdin = sys.stdin.read()\n"
            f"open({record!r}, 'w').write(json.dumps({{'argv': sys.argv[1:], 'stdin': stdin, 'cwd': os.getcwd()}}))\n"
            "print('FAKE-DSH-RAN')\n"
            "sys.exit(0)\n"
        )
    os.chmod(script, 0o755)
    return script, record


def read_record(path: str) -> dict[str, typing.Any] | None:
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return None


# ---------------------------------------------------------------- 跑一个实现


class Impl:
    """一个 shim 实现的调用封装：把契约里的统一选项翻译成该实现的写法。"""

    def __init__(self, name: str, argv0: list[str], style: str) -> None:
        self.name = name
        self.argv0 = argv0
        self.style = style  # "dsh" 或 "tool"

    def run(
        self,
        task: str | None = None,
        *,
        preset: str | None = None,
        base: str | None = None,
        stdin: str | None = None,
        wait_done: int | None = None,
        extra: list[str] | None = None,
        env: dict[str, str] | None = None,
        timeout: int = 60,
        raw_argv: list[str] | None = None,
    ) -> tuple[int, str, str]:
        argv = list(self.argv0)
        if raw_argv is not None:
            # 完全自己给参数：形态 A 要能构造「不是 headless 调用」这种
            # 情况，而默认路径总会补 --profile headless。
            argv += raw_argv
        elif self.style == "dsh":
            # 形态 A 冒充 dsh：要带 --profile headless
            argv += ["--profile", "headless"]
            if base:
                env = {**(env or {}), "DSH_WEB_SUBMIT_URL": base}
            if preset:
                argv += ["--preset", preset]
            if wait_done is not None:
                argv += ["--wait-done", str(wait_done)]
            if task is not None:
                argv += [task]
        else:
            if base:
                argv += ["-base-url", base]
            if preset:
                argv += ["-preset", preset]
            if wait_done is not None:
                argv += ["-wait-done", str(wait_done)]
            if task is not None:
                argv += ["-task", task]
        if extra:
            argv += extra

        full_env = dict(os.environ)
        full_env.update(env or {})
        # 自动探测扫不到假服务，必须让实现只能用我们给的地址。
        full_env.setdefault("DSH_WEB_SUBMIT_URL", base or "")
        # 形态 B 会主动扫本机端口，扫到真实的 3080 就把「插件不可用」测成了
        # 「插件可用」。契约 C3 给了这个开关正是为了这种确定性场景。
        full_env["DSH_HEADLESS_NO_DISCOVER"] = "1"

        try:
            proc = subprocess.run(
                argv,
                input=stdin if stdin is not None else "",
                capture_output=True,
                text=True,
                timeout=timeout,
                env=full_env,
                cwd=HERE,
            )
        except subprocess.TimeoutExpired as exc:
            # An implementation that hangs must be reported, not allowed to
            # wedge the whole probe run.
            out = (exc.stdout or b"").decode("utf-8", "replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
            err = (exc.stderr or b"").decode("utf-8", "replace") if isinstance(exc.stderr, bytes) else (exc.stderr or "")
            return 124, out, err + f"\n[probe] timed out after {timeout}s"
        return proc.returncode, proc.stdout, proc.stderr


# ---------------------------------------------------------------- 条款验证


def verify(impl: Impl, fake_dsh: str, record: str) -> None:
    n = impl.name
    env_common = {"DSH_HEADLESS_CLI": fake_dsh}

    # ---- C3 + C7：插件可用时提交，stdout 只有最终文本
    plugin = FakePlugin("ok").start()
    base = f"http://127.0.0.1:{plugin.port}"
    try:
        rc, out, err = impl.run("hello", base=base)
        check("C7", n, "stdout 只有最终 assistant 文本", out.strip() == "pong", repr(out))
        check("C6", n, "插件可用时退出码 0", rc == 0, str(rc))
        check(
            "C3",
            n,
            "提交体带 task 与 cwd",
            len(plugin.submitted) == 1
            and plugin.submitted[0].get("task") == "hello"
            and "cwd" in plugin.submitted[0],
            json.dumps(plugin.submitted[:1], ensure_ascii=False),
        )

        # ---- C1：-preset 进提交体
        plugin.submitted.clear()
        impl.run("hello", preset="qingyu", base=base)
        check(
            "C1",
            n,
            "-preset 进提交体",
            len(plugin.submitted) == 1 and plugin.submitted[0].get("preset") == "qingyu",
            json.dumps(plugin.submitted[:1], ensure_ascii=False),
        )

        # ---- C1：模型三元组与权限预设全进提交体（形态 B）
        if impl.style == "tool":
            plugin.submitted.clear()
            impl.run("hello", base=base, extra=[
                "-provider", "p1", "-model", "m1",
                "-effort", "high", "-permission", "read-only",
            ])
            body = plugin.submitted[0] if plugin.submitted else {}
            want = {
                "provider": "p1", "model": "m1",
                "reasoningEffort": "high", "permission": "read-only",
            }
            check(
                "C1",
                n,
                "provider/model/reasoningEffort/permission 全进提交体",
                all(body.get(k) == v for k, v in want.items()),
                json.dumps(body, ensure_ascii=False),
            )

            # ---- C1：-effort 缺 provider/model 必须拒绝，且不提交
            plugin.submitted.clear()
            rc, _o, err = impl.run("hello", base=base, extra=["-effort", "high"])
            check(
                "C1",
                n,
                "-effort 缺 provider/model → 退出 1 且不提交",
                rc == 1 and not plugin.submitted,
                f"rc={rc} submitted={len(plugin.submitted)} err={err[-120:]!r}",
            )

            # ---- C1：-cwd 不存在必须拒绝
            rc, _o, err = impl.run("hello", base=base, extra=["-cwd", "/nonexistent/shim-probe"])
            check(
                "C1",
                n,
                "-cwd 不存在 → 退出 1",
                rc == 1,
                f"rc={rc} err={err[-120:]!r}",
            )

            # ---- C2：-prompt-file 读文件，且优先于 -task
            prompt_path = os.path.join(os.path.dirname(record), "prompt.txt")
            with open(prompt_path, "w", encoding="utf-8") as fh:
                fh.write("from-prompt-file")
            plugin.submitted.clear()
            impl.run(None, base=base, extra=["-prompt-file", prompt_path, "-task", "from-flag"])
            body = plugin.submitted[0] if plugin.submitted else {}
            check(
                "C2",
                n,
                "-prompt-file 优先于 -task",
                body.get("task") == "from-prompt-file",
                json.dumps(body, ensure_ascii=False),
            )

        # ---- C1：-quiet 抑制 sessionId 提示
        plugin.submitted.clear()
        rc, out, err = impl.run("hello", base=base, extra=["-quiet"] if impl.style == "tool" else [])
        if impl.style == "tool":
            check("C7", n, "-quiet 时 stderr 不含 sessionId", "sessionId=" not in err, repr(err[-120:]))
    finally:
        plugin.stop()

    # ---- C3：旧版插件（health 404）仍要提交
    old = FakePlugin("old").start()
    try:
        rc, out, err = impl.run("hello", base=f"http://127.0.0.1:{old.port}")
        check(
            "C3",
            n,
            "health 404（旧版插件）仍然提交",
            len(old.submitted) == 1,
            f"submitted={len(old.submitted)} err={err[-160:]!r}",
        )
    finally:
        old.stop()

    # ---- C3：插件在但拒收这次提交 → 不回退，直接失败
    # 「不可用」和「不接受这次提交」必须分开：回退会把参数错误掩盖成
    # 真 CLI 的「未知参数」，把一个可诊断的问题变成不可诊断的。
    reject = FakePlugin("reject").start()
    try:
        if os.path.exists(record):
            os.unlink(record)
        rc, _out, err = impl.run(
            "hello",
            base=f"http://127.0.0.1:{reject.port}",
            env=env_common,
        )
        rec = read_record(record)
        check(
            "C3",
            n,
            "插件在但拒收 → 退出 1 且不回退真实 CLI",
            rc == 1 and rec is None,
            f"rc={rc} rec={rec!r} err={err[-200:]!r}",
        )
    finally:
        reject.stop()

    # ---- C5：形态 A 必须把这些形态原样交给真实 CLI（不是插件）
    if impl.style == "dsh":
        for flag in ("--json", "--session-id=abc", "-h", "--version", "--unknown-opt"):
            if os.path.exists(record):
                os.unlink(record)
            impl.run(None, base=base, extra=[flag], env=env_common)
            rec = read_record(record)
            check(
                "C5",
                n,
                f"{flag} 透传真实 CLI",
                rec is not None and any(flag.split("=")[0] in a for a in rec.get("argv") or []),
                f"rec={rec!r}",
            )

        # 非 headless 子命令：整条命令原样透传
        if os.path.exists(record):
            os.unlink(record)
        impl.run(raw_argv=["web", "--port", "1"], env=env_common)
        rec = read_record(record)
        check(
            "C5",
            n,
            "非 headless 子命令原样透传",
            rec is not None and (rec.get("argv") or [])[:1] == ["web"],
            f"rec={rec!r}",
        )

    # ---- C2 + C4：stdin 形态下插件不可用 → 回退并把任务作为位置参数补回
    if os.path.exists(record):
        os.unlink(record)
    rc, out, err = impl.run(
        None,
        base=f"http://127.0.0.1:{dead_port()}",
        stdin="from-stdin",
        env=env_common,
    )
    rec = read_record(record)
    check(
        "C4",
        n,
        "插件不可用 → 回退真实 CLI",
        rec is not None,
        f"rc={rc} err={err[-200:]!r}",
    )
    if rec is not None:
        joined = " ".join(rec.get("argv") or [])
        check(
            "C2",
            n,
            "stdin 读走的任务作为位置参数补回（不是空 stdin）",
            "from-stdin" in joined,
            f"argv={rec.get('argv')!r} stdin={rec.get('stdin')!r}",
        )
        check(
            "C4",
            n,
            "回退时带上 --profile headless",
            "--profile" in joined and "headless" in joined,
            f"argv={rec.get('argv')!r}",
        )
        check(
            "C4",
            n,
            "回退时不转发插件专属选项",
            not any(x in joined for x in ("-preset", "--preset", "-permission", "-timeout", "-base-url")),
            f"argv={rec.get('argv')!r}",
        )

    # ---- C4：-task 形态下插件不可用同样回退
    if os.path.exists(record):
        os.unlink(record)
    rc, out, err = impl.run("from-flag", base=f"http://127.0.0.1:{dead_port()}", env=env_common)
    rec = read_record(record)
    check(
        "C4",
        n,
        "-task 形态插件不可用也回退，任务不丢",
        rec is not None and "from-flag" in " ".join(rec.get("argv") or []),
        f"rec={rec!r} err={err[-160:]!r}",
    )

    # ---- C4：回退时 stderr 要有告警
    check(
        "C4",
        n,
        "回退时 stderr 告警",
        "falling back" in err,
        repr(err[-200:]),
    )

    # ---- C6：找不到真实 dsh → 退出码 1
    if os.path.exists(record):
        os.unlink(record)
    rc, out, err = impl.run(
        "hello",
        base=f"http://127.0.0.1:{dead_port()}",
        env={"DSH_HEADLESS_CLI": "/nonexistent/dsh"},
    )
    check(
        "C6",
        n,
        "插件不可用且无真实 dsh → 退出码 1",
        rc == 1,
        f"rc={rc} err={err[-160:]!r}",
    )

    # ---- C6：空任务 → 退出码 1
    rc, out, err = impl.run(None, base="http://127.0.0.1:1", stdin="")
    check("C6", n, "空任务 → 退出码 1", rc == 1, f"rc={rc} err={err[-120:]!r}")

    # ---- C6：信封超时必须退 2，且上限是 -wait-done 的值，不是 -timeout
    # 这里的关键是「不许挂」：一个把 -wait-done 1 当成等 3600 秒的实现会
    # 被 run() 的 timeout 打断成 124，从而暴露出来。
    #
    # 必须另起一个插件：上面那个已经在 finally 里 stop 了，用它的地址会走成
    # 「插件不可用 → 回退」，验的是 C4 而不是 C6。
    envelope_plugin = FakePlugin("ok").start()
    try:
        timeout_probe = tempfile.mkdtemp(prefix="shim-envelope-")
        rc, _out, err = impl.run(
            "hello",
            base=f"http://127.0.0.1:{envelope_plugin.port}",
            wait_done=1,
            env={**env_common, "DONE_DIR": timeout_probe},
            timeout=30,
        )
        check(
            "C6",
            n,
            "信封超时 → 退出 2（不挂到 -timeout）",
            rc == 2,
            f"rc={rc} err={err[-200:]!r}",
        )
    finally:
        envelope_plugin.stop()

    # ---- C7：带 -wait-done 时 stdout 也只能有一份最终文本
    # status 每轮都重放同一批事件；一个每轮都打印的实现会把答案重复 N 遍。
    c7_plugin = FakePlugin("ok").start()
    try:
        c7_dir = tempfile.mkdtemp(prefix="shim-c7-")
        _rc, out, _err = impl.run(
            "hello",
            base=f"http://127.0.0.1:{c7_plugin.port}",
            wait_done=2,
            env={**env_common, "DONE_DIR": c7_dir},
            timeout=40,
        )
        lines = [x for x in out.splitlines() if x.strip()]
        check(
            "C7",
            n,
            "带 -wait-done 时最终文本只输出一份",
            lines == ["pong"],
            repr(out),
        )
    finally:
        c7_plugin.stop()

    # ---- C8：版本可查
    if impl.style == "tool":
        rc, out, err = impl.run(None, extra=["-version"])
        check("C8", n, "-version 打印版本", rc == 0 and out.strip() != "", f"rc={rc} out={out!r}")
    else:
        rc, out, err = impl.run(None, extra=["--shim-version"])
        check("C8", n, "--shim-version 打印版本", rc == 0 and out.strip() != "", f"rc={rc} out={out!r}")


# ---------------------------------------------------------------- 主流程


def go_binary(tmp: str) -> list[str] | None:
    """编译 headless-shim.go；没有 go 工具链就跳过。

    必须把同目录的 .go 全部交给 go build：程序分成主文件加 `_unix.go` /
    `_windows.go` 两份平台实现（build tag 分离），只编译主文件会报
    `undefined: harnessPIDs`。
    """
    if shutil.which("go") is None:
        return None
    out = os.path.join(tmp, "headless-shim-probe-go")
    # 显式列文件时 build tag 不生效（`go build a.go b.go` 是把命令行当一组），
    # 两个平台文件会互相 redeclare。所以只把主文件 + 当前平台那份交给编译器。
    suffix = "_windows.go" if sys.platform == "win32" else "_unix.go"
    sources = [GO] + [
        os.path.join(HERE, name)
        for name in os.listdir(HERE)
        if name.endswith(suffix)
    ]
    proc = subprocess.run(
        ["go", "build", "-o", out, *sources],
        cwd=HERE,
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        print("go build failed:\n" + proc.stderr[-2000:])
        return None
    return [out]


def live_mode(impls: list["Impl"], base: str, prompt: str, envelope: int) -> int:
    """打真实插件（不套 mock），验 mock 探针永远验不到的那一层。

    为什么必须有这个模式：mock 探针的事件形状是**手写推测**的。形状一旦与真实
    `/x/headless/status` 有偏差，三个实现全按同一个错误假设解析，探针照样全绿。
    2026-12-02 的 platform 拆分事故就是同类盲区：单测/矩阵全绿，真进程一跑就
    ReferenceError。所以这一层必须打真端点。

    验的是三件事：
      L1 真实端点的 health 真能 200（不是「TCP 通了」）
      L2 真实 status 的事件形状与 mock 假设一致（抓 mock 失真）
      L3 三个实现在真实链路下的 (退出码, stdout) 完全一致
    """
    import urllib.error
    import urllib.request

    print(f"[live] 真实插件 {base}，信封窗口 {envelope}s\n")

    def http_json(path: str, timeout: float = 10.0):
        with urllib.request.urlopen(base + path, timeout=timeout) as r:
            return r.status, json.loads(r.read().decode("utf-8") or "{}")

    # ---- L1 health
    try:
        code, body = http_json("/x/headless/health")
        ok = code == 200 and body.get("ok") is True
        check("L1", "live", f"health HTTP 200 且 ok=true（实测 {code}）", ok, json.dumps(body, ensure_ascii=False)[:200])
        plugin_port = body.get("port")
    except Exception as exc:  # noqa: BLE001 - 任何异常都要变成一条 FAIL 而不是崩掉
        check("L1", "live", "health 可访问", False, f"{type(exc).__name__}: {exc}")
        plugin_port = None

    # ---- L2 真实事件形状 vs mock 假设
    # 先让一个实现跑出真实会话，再抽 status 的事件形状。
    # status 必须带 sessionId（不带就是 400 missing sessionId），而 sessionId 只能
    # 从 submit 的响应里拿，所以这里要自己 POST 一次拿 id，不能指望 active 列表。
    shapes: dict[str, typing.Any] = {}
    if impls:
        first = impls[0]
        first.run(prompt, base=base, wait_done=None, timeout=180)
        try:
            # 提交一次拿 sessionId
            req = urllib.request.Request(
                base + "/x/headless",
                data=json.dumps({"task": prompt, "cwd": os.getcwd()}).encode("utf-8"),
                headers={"content-type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=30) as r:
                sub = json.loads(r.read().decode("utf-8") or "{}")
            sid = sub.get("sessionId") or ""
            shapes["sessionId"] = sid[:24]

            # 给它一点时间产生事件
            import time as _t

            _t.sleep(3)
            code, st = http_json("/x/headless/status?sessionId=" + urllib.parse.quote(sid, safe=""))
            events = st.get("events") or []
            shapes["http"] = code
            shapes["count"] = len(events)
            shapes["types"] = [e.get("type") for e in events][:12]
            # mock 假设：assistant 文本在 data.message.content[].text
            am = next((e for e in events if e.get("type") == "assistant/message"), None)
            shapes["assistant_path_ok"] = bool(
                am
                and isinstance(am.get("data", {}).get("message", {}).get("content"), list)
                and any(c.get("type") == "text" and c.get("text") for c in am["data"]["message"]["content"])
            )
            # mock 假设：结束原因在 turn/end 的 data.reason.kind
            te = next((e for e in events if e.get("type") == "turn/end"), None)
            shapes["turn_end_path_ok"] = bool(te and "kind" in (te.get("data", {}).get("reason") or {}))
        except Exception as exc:  # noqa: BLE001
            shapes["error"] = f"{type(exc).__name__}: {exc}"

        check(
            "L2",
            "live",
            "真实 status 的 assistant 文本路径 = mock 假设（data.message.content[].text）",
            shapes.get("assistant_path_ok") is True,
            json.dumps(shapes, ensure_ascii=False)[:300],
        )
        check(
            "L2",
            "live",
            "真实 status 的结束原因路径 = mock 假设（turn/end.data.reason.kind）",
            shapes.get("turn_end_path_ok") is True,
            json.dumps(shapes, ensure_ascii=False)[:300],
        )

    # ---- L3 三实现在真实链路下 (rc, stdout) 一致
    outcomes: dict[str, tuple[int, str]] = {}
    for impl in impls:
        rc, out, err = impl.run(prompt, base=base, wait_done=envelope, timeout=envelope + 180)
        outcomes[impl.name] = (rc, out.strip())
        print(f"  [{impl.name}] rc={rc} stdout={out.strip()!r}")
    if len(outcomes) > 1:
        vals = set(outcomes.values())
        check(
            "L3",
            "live",
            "三个实现真实链路 (退出码, stdout) 完全一致",
            len(vals) == 1,
            json.dumps({k: list(v) for k, v in outcomes.items()}, ensure_ascii=False),
        )

    # 汇总
    print()
    failed = sum(1 for *_x, ok, _d in results if not ok)
    total = len(results)
    for clause, impl_name, ok, label in results:
        if not ok:
            print(f"FAIL {clause} [{impl_name}] {label}")
    print(f"{total - failed}/{total} PASS" + ("" if failed == 0 else f", {failed} FAILED"))
    return 0 if failed == 0 else 1


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", choices=["sh", "py", "go"], default=None)
    ap.add_argument(
        "--live",
        nargs="?",
        const="http://127.0.0.1:3080",
        default=None,
        metavar="BASE_URL",
        help="打真实插件而不是 mock（默认 http://127.0.0.1:3080）；需要 dsh-web 在跑、模型可用",
    )
    ap.add_argument("--live-prompt", default="只回两个字：pong", help="--live 用的任务文本")
    ap.add_argument("--envelope", type=int, default=25, help="--live 的信封等待秒数")
    args = ap.parse_args()

    tmp = tempfile.mkdtemp(prefix="shim-contract-probe-")
    fake_dsh, record = make_fake_dsh(tmp)
    impls: list[Impl] = []

    if args.only in (None, "sh"):
        if shutil.which("bash") is None:
            print("skip: no bash")
        elif shutil.which("python3") is None:
            print("skip sh: .sh needs python3 for its payload")
        else:
            impls.append(Impl("sh", ["bash", SH], "dsh"))

    if args.only in (None, "py"):
        if shutil.which("python3") is None:
            print("skip: no python3")
        else:
            impls.append(Impl("py", [sys.executable, PY], "tool"))

    if args.only in (None, "go"):
        bin_ = go_binary(tmp)
        if bin_ is None:
            print("skip go: no usable go toolchain")
        else:
            impls.append(Impl("go", bin_, "tool"))

    if not impls:
        print("no implementation could be exercised")
        return 2

    # --live：跳过 mock，直接打真实插件
    if args.live:
        return live_mode(impls, args.live.rstrip("/"), args.live_prompt, args.envelope)

    for impl in impls:
        verify(impl, fake_dsh, record)

    # 汇总
    print()
    by_clause: dict[str, list[tuple[str, str, bool, str]]] = {}
    for clause, impl_name, ok, label in results:
        by_clause.setdefault(clause, []).append((clause, impl_name, ok, label))

    failed = 0
    for clause in sorted(by_clause):
        for c, impl_name, ok, label in by_clause[clause]:
            if not ok:
                failed += 1
                print(f"FAIL {c} [{impl_name}] {label}")
    total = len(results)
    print()
    print(f"{total - failed}/{total} PASS" + ("" if failed == 0 else f", {failed} FAILED"))

    # 每实现一行的汇总
    print()
    impl_names = sorted({name for _, name, _, _ in results})
    print("按实现：" + "  ".join(
        f"{name}={sum(1 for _, n2, ok, _ in results if n2 == name and ok)}/"
        f"{sum(1 for _, n2, _, _ in results if n2 == name)}"
        for name in impl_names
    ))
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
