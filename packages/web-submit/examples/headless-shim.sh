#!/usr/bin/env bash
# dsh-headless-shim.sh — 让 `dsh headless "任务"` 走 dsh-web-submit(POST /x/headless)
#
# 版本:见下方 SHIM_VERSION 常量（`dsh --shim-version` 可查）。
#      `--version` 仍透传给真实 dsh，保持「dsh 的版本」这一语义不被篡改。
#
# 为什么需要它
#   插件只提供 HTTP 端点;`dsh headless` 这个命令本身由 dsh 的 CLI 层解析,
#   在插件加载之前就决定了要起一个独立进程 —— 插件无权改变这一点。
#   把本脚本装成 PATH 里靠前的 `dsh`,即可保持命令行形式不变,而任务改在
#   正在运行的 dsh web 进程内执行:Web UI 侧栏可见、实时流、自动归组、
#   并等到 turn/end 才退出(可当同步调用)。
#
# 安装(用户自己决定,不是 dsh plugin 能自动完成的):
#   install -m 0755 headless-shim.sh ~/.local/bin/dsh
#   # 确保 ~/.local/bin 在 PATH 中先于真正的 dsh(~/.npm-global/bin 等)
#   # 验证:type -a dsh   → 第一个应是 ~/.local/bin/dsh
#
# 不要覆盖系统级 dsh:systemd/服务单元通常用绝对路径启动,本来就不经过本脚本。
# 卸载:rm ~/.local/bin/dsh
#
# 本脚本自身的版本:`dsh --shim-version`(`--version` 仍透传给真实 dsh,
# 因为那是问 dsh 本体,不是问本脚本)。
#
# 透传规则
#   - 非 headless 子命令(`dsh web`、`dsh plugin ...` 等)一律原样交给真实 dsh
#   - `--json` / `--session-id` / `-h` / `--help`:插件无法等价支持,原样回退 CLI
#   - 未知选项:原样回退 CLI(保守,绝不猜你的意图)
#   - `dsh headless "任务"` / `dsh --profile headless "任务"` / stdin(`-` 或管道)→ 插件
#
# 支持的任务级选项(仅本脚本识别,不会传给真实 CLI):
#   -C, --cwd <dir>            任务工作目录(也是沙箱写边界),默认 $PWD
#       --preset <name>        agent 预设名,默认用 profile 默认预设
#       --permission <name>    权限预设,无人值守必给(或插件配 defaultPermission)
#       --provider <id>        供应商 id(需与 --model 同时给)
#       --model <id>           模型 id
#       --effort <level>       reasoningEffort: off|low|medium|high|max
#       --timeout <seconds>    等待 turn/end 的上限,默认 3600
#       --wait-done [seconds]  完工信封协议(见下「完工协议」),默认等 120 秒
#
# 环境变量
#   DSH_WEB_SUBMIT_URL   插件基地址,默认 http://127.0.0.1:3080
#   DSH_HEADLESS_CWD     提交用的 cwd,默认当前目录(选项 -C 优先)
#   DSH_HEADLESS_TIMEOUT 等待上限秒数,默认 3600(--timeout 优先)
#   DSH_HEADLESS_CLI     真实 dsh 可执行路径,默认自动探测
#   DONE_DIR             完工信封目录,默认 ~/.dsh/completions
#
# 完工协议(--wait-done)
#   turn/end 只代表这一轮结束;要求「交付物 + 完工信封」的任务,真正的完工事实是
#   done.json 落盘。带 --wait-done 时不靠 status 事件判完工(status 在长会话上会整段
#   拒绝,拿不到 turn/end),而是**每轮轮询先扫 DONE_DIR 下的 *-done.json**,
#   按 sessionId 认领本会话的信封:
#     1. 信封命中                        → 立即退出 0(不等 turn/end)
#     2. turn/end 且 reason=completed    → 继续等信封,直到命中或超过 seconds
#     3. 超过 seconds 仍无信封           → 退出 2 + stderr 报 DONE-ENVELOPE-MISSING
#   信封字段 `sessionId` 必须与提交返回的 sid 一致;不一致的信封视为别人的,跳过。
#   不带 --wait-done 时行为与旧版一致:turn/end 且 completed 即退出 0。
#
# 退出码
#   0 = turn/end 且 reason.kind=completed(带 --wait-done 时 = 见到本会话 done.json)
#   1 = 失败 / 被中止 / 超时未等到 turn/end / 提交被拒
#   2 = 带 --wait-done 时超时未见本会话 done.json(信封协议违规信号)
# stdout 只放最终答案,便于 `out=$(dsh headless ...)` 直接当 CLI 用。

set -uo pipefail

# SHIM_VERSION 是本脚本自身的版本，与 dsh 本体版本无关。
# 升到 1.0.0 是为了可追溯：此前无版本号，无法判断装的是哪一版。
# 1.0.1：修回退丢 stdin —— `-`/管道形态下任务已被本脚本 cat 走，回退时
#        必须把它作为位置参数补回，否则真 CLI 收到空 stdin 只报
#        "a task is required"（2026-12-02 实测，Go 桥 headless 回落全程踩到）。
# 1.2.0：--wait-done 两处（契约 C1 / C6）——
#        a) 不再贪婪取值：下一 token 是纯数字才当秒数，否则原样留给任务；
#        b) 信封窗口独立于 --timeout：超时即退 2 并报 DONE-ENVELOPE-MISSING，
#           此前 --wait-done 1 会一直挂到 --timeout 默认 3600 秒。
#        另修 status 每轮重放 turn/end 导致最终答案被重复打印（C7）。
SHIM_VERSION="1.2.0"

BASE="${DSH_WEB_SUBMIT_URL:-http://127.0.0.1:3080}"

fail() { echo "dsh: headless shim: $*" >&2; exit 1; }

# 诊断信息只留一行一小段:后端可能回整页 HTML
brief() { printf '%s' "$1" | tr '\n\r' '  ' | cut -c1-300; }

# ---- 找到真实 dsh(必须排除自己,否则 exec 自身会无限递归)----
self_path="$(cd "$(dirname "$0")" 2>/dev/null && pwd -P)/$(basename "$0")"
same_as_self() {
  local cand_abs
  cand_abs="$(cd "$(dirname "$1")" 2>/dev/null && pwd -P)/$(basename "$1")" || return 1
  [ "$cand_abs" = "$self_path" ]
}

REAL_DSH=""
if [ -n "${DSH_HEADLESS_CLI:-}" ]; then
  [ -x "$DSH_HEADLESS_CLI" ] || fail "DSH_HEADLESS_CLI is not executable: $DSH_HEADLESS_CLI"
  same_as_self "$DSH_HEADLESS_CLI" && fail "DSH_HEADLESS_CLI points at this shim itself: $DSH_HEADLESS_CLI"
  REAL_DSH="$DSH_HEADLESS_CLI"
else
  for cand in "$HOME/.npm-global/bin/dsh" "/usr/local/bin/dsh" "/opt/homebrew/bin/dsh" "/usr/bin/dsh"; do
    [ -x "$cand" ] || continue
    same_as_self "$cand" && continue
    REAL_DSH="$cand"; break
  done
  if [ -z "$REAL_DSH" ]; then
    cand="$(command -v dsh 2>/dev/null || true)"
    if [ -n "$cand" ] && ! same_as_self "$cand"; then REAL_DSH="$cand"; fi
  fi
fi

orig=("$@")

# ---- 自身版本查询（不透传：`dsh --version` 问的是 dsh 本体，语义不同）----
for a in "$@"; do
  case "$a" in
    --shim-version) echo "dsh-headless-shim $SHIM_VERSION"; exit 0 ;;
  esac
done

# ---- 判断是否 headless 调用 ----
headless=0
args=()
if [ "${1:-}" = "headless" ]; then
  headless=1; shift; args=("$@")
elif [ "${1:-}" = "--profile" ] && [ "${2:-}" = "headless" ]; then
  headless=1; shift 2; args=("$@")
fi

pass_through() {
  [ -n "$REAL_DSH" ] || fail "real dsh not found; set DSH_HEADLESS_CLI=/path/to/dsh"
  exec "$REAL_DSH" "${orig[@]}"
}

[ "$headless" -eq 1 ] || pass_through

# ---- 插件无法等价支持的形态:回退真实 CLI ----
for a in "${args[@]:-}"; do
  case "$a" in
    --json|--json=*|--session-id|--session-id=*|-h|--help) pass_through ;;
  esac
done

# ---- 解析任务级选项 ----
cwd="${DSH_HEADLESS_CWD:-$PWD}"
preset=""; permission=""; provider=""; model=""; effort=""
timeout="${DSH_HEADLESS_TIMEOUT:-3600}"
wait_done=0  # V1 完工协议: turn/end 后再校验 evidence/*-done.json; 0=关闭(旧行为)
words=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --) shift; words+=("$@"); break ;;
    -C|--cwd)         [ "$#" -ge 2 ] || fail "$1 needs a value"; cwd="$2"; shift 2 ;;
    --preset)         [ "$#" -ge 2 ] || fail "$1 needs a value"; preset="$2"; shift 2 ;;
    --permission)     [ "$#" -ge 2 ] || fail "$1 needs a value"; permission="$2"; shift 2 ;;
    --provider)       [ "$#" -ge 2 ] || fail "$1 needs a value"; provider="$2"; shift 2 ;;
    --model)          [ "$#" -ge 2 ] || fail "$1 needs a value"; model="$2"; shift 2 ;;
    --effort|--reasoning-effort) [ "$#" -ge 2 ] || fail "$1 needs a value"; effort="$2"; shift 2 ;;
    --timeout)        [ "$#" -ge 2 ] || fail "$1 needs a value"; timeout="$2"; shift 2 ;;
    --wait-done)      wait_done=1
                      # 可选值，但不贪婪：下一 token 是纯十进制整数才当秒数消费。
                      # `--wait-done "帮我改代码"` 里的下一 token 是任务，吞掉它就
                      # 变成 empty task（契约 C1，2026-12-02 实测踩到）。
                      if [ "$#" -ge 2 ] && printf '%s' "$2" | grep -qE '^[0-9]+$'; then
                        wd_sec="$2"; shift 2
                      else
                        shift
                      fi ;;
    -)                words+=("$(cat)"); shift ;;
    -*)               pass_through ;;
    *)                words+=("$1"); shift ;;
  esac
done

task=""
for w in "${words[@]:-}"; do
  task="${task:+$task }$w"
done
if [ -z "${task//[[:space:]]/}" ] && [ ! -t 0 ]; then
  task="$(cat)"
fi
[ -n "${task//[[:space:]]/}" ] || fail "empty task"

# ---- 模型字段:插件要求 provider 与 model 同时给 ----
if [ -n "$effort" ] && { [ -z "$provider" ] || [ -z "$model" ]; }; then
  fail "--effort requires --provider and --model"
fi
if [ -n "$provider" ] && [ -z "$model" ]; then fail "--provider requires --model"; fi
if [ -n "$model" ] && [ -z "$provider" ]; then fail "--model requires --provider"; fi

# 插件可用性:200 = 可用;404 = 老版本插件(没有 /health)仍然可能可用,
# 交给提交结果判定;其它(含连接失败)= 不可用,直接回退。
plugin_state() {
  local code
  code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/x/headless/health" 2>/dev/null || echo 000)"
  case "$code" in
    200) echo ok ;;
    404) echo unknown ;;
    *) echo down ;;
  esac
}

# 回退真实 CLI。
#
# `-`（管道/stdin）形态下任务已经被本脚本 `cat` 走了 —— 原样 `exec "$REAL_DSH"
# "${orig[@]}"` 会让真 CLI 收到一个**已读空**的 stdin，它于是只报
# `dsh: a task is required`（2026-12-02 实测；Go 桥 headless 回落全程踩到，
# 表现为「宿主停了以后桥也派不出活」）。所以把已读到的 task 作为**位置参数**
# 补回去。真 CLI 支持多行位置参数（实测通过）。
#
# 只补 task，不转发本脚本的任务级选项（-C/--preset/--permission/--provider/
# --model/--effort/--timeout/--wait-done）：那些是插件契约，真 CLI 不认，
# 转过去只会换一个「未知参数」的错。工作目录用 cd 表达。
fallback() {
  [ -n "$REAL_DSH" ] || fail "plugin unavailable ($1) and real dsh not found"
  echo "dsh: headless shim: plugin unavailable ($1); falling back to dsh headless CLI" >&2
  if [ -n "${task//[[:space:]]/}" ]; then
    [ -d "$cwd" ] && cd "$cwd" 2>/dev/null
    exec "$REAL_DSH" --profile headless "$task"
  fi
  # 读不到任务（提交前就失败、stdin 仍可读的极少数情形）→ 原样透传
  exec "$REAL_DSH" "${orig[@]}"
}

state="$(plugin_state)"
[ "$state" = "down" ] && fallback "health check failed"

# ---- 提交 ----
payload="$(TASK="$task" CWD="$cwd" PRESET="$preset" PERMISSION="$permission" \
  PROVIDER="$provider" MODEL="$model" EFFORT="$effort" python3 - <<'PY'
import json, os
body = {"task": os.environ["TASK"], "cwd": os.environ["CWD"]}
for key, env in (("preset", "PRESET"), ("permission", "PERMISSION"),
                 ("provider", "PROVIDER"), ("model", "MODEL"),
                 ("reasoningEffort", "EFFORT")):
    value = os.environ.get(env, "")
    if value:
        body[key] = value
print(json.dumps(body))
PY
)" || fail "cannot build payload"

resp="$(curl -sS --max-time 60 -X POST "$BASE/x/headless" \
  -H 'content-type: application/json' --data-binary "$payload" 2>/dev/null)" || fallback "submit transport error"
[ -n "$resp" ] || fallback "empty submit response"

sid="$(printf '%s' "$resp" | python3 -c '
import json,sys
try: d=json.load(sys.stdin)
except Exception: print(""); raise SystemExit
print(d.get("sessionId","") if d.get("ok") else "")
' 2>/dev/null)"
[ -n "$sid" ] || {
  # 旧版插件(无 health)无法预先判断,提交被拒就说明它不可用 → 回退 CLI
  [ "$state" = "unknown" ] && fallback "submit rejected: $(brief "$resp")"
  fail "submit rejected: $(brief "$resp")"
}
echo "dsh: headless shim: sessionId=$sid (visible in the dsh Web UI)" >&2

# ---- 等待 turn/end,把最终 assistant 文本打到 stdout(保持 CLI 的输出契约)----
BASE="$BASE" SID="$sid" TIMEOUT="$timeout" WAIT_DONE="$wait_done" WD_SEC="${wd_sec:-120}" exec python3 - <<'PY'
import json, os, sys, time, urllib.request

def _is_json(p):
    try:
        json.load(open(p)); return True
    except Exception:
        return False

base = os.environ["BASE"].rstrip("/")
sid = os.environ["SID"]
_started = time.time()
deadline = _started + float(os.environ.get("TIMEOUT") or 3600)
# 信封窗口独立于 TIMEOUT（契约 C6）：--wait-done 1 的意思就是等 1 秒信封，
# 不是「先跑满 3600 秒再放弃」。此前只在 `time.time() > deadline` 时才退 2，
# 于是 --wait-done 实际退化成了 --timeout。
_waiting_envelope = os.environ.get("WAIT_DONE") == "1"
envelope_deadline = _started + float(os.environ.get("WD_SEC") or 120) if _waiting_envelope else None
_turn_done = False
last_text = ""
import glob as _glob, json as _json
_done_dir = os.environ.get("DONE_DIR") or os.path.expanduser("~/.dsh/completions")
def _check_done():
    # V1 完工协议: done.json 是唯一完工事实 (status events 不可依赖: 长会话整段拒绝)。
    for h in sorted(_glob.glob(os.path.join(_done_dir, "*-done.json"))):
        try:
            env = _json.load(open(h))
        except Exception:
            continue
        if env.get("sessionId") == sid:
            print("dsh: headless shim: done.json: " + h, file=sys.stderr)
            return h
    return None
if os.environ.get("WAIT_DONE") == "1":
    pass  # 主循环每轮先查信封 (下方 _check_done), status 仅用于取 last_text
while time.time() < deadline:
    if _waiting_envelope:
        _h = _check_done()
        if _h:
            sys.exit(0)
        # 信封窗口到点即退 2，不再拿 TIMEOUT 的 3600 秒继续耗（契约 C6）
        if envelope_deadline is not None and time.time() > envelope_deadline:
            print("dsh: headless shim: DONE-ENVELOPE-MISSING (超时未见本会话 done.json)", file=sys.stderr)
            sys.exit(2)
    try:
        with urllib.request.urlopen(
            base + "/x/headless/status?sessionId=" + sid, timeout=15
        ) as r:
            data = json.load(r)
    except Exception:
        time.sleep(2)
        continue
    events = data.get("events") or []
    reason = None
    for e in events:
        kind = e.get("type")
        if kind == "assistant/message":
            msg = (e.get("data") or {}).get("message") or {}
            text = "".join(
                p.get("text", "") for p in (msg.get("content") or [])
                if p.get("type") == "text"
            )
            if text.strip():
                last_text = text
        elif kind == "turn/end":
            reason = ((e.get("data") or {}).get("reason") or {}).get("kind")
    if reason is not None and not _turn_done:
        # 只认第一次见到的 turn/end：status 每轮都重放同一批事件，
        # 每轮都 print 会把最终答案重复很多遍，破坏 C7「stdout 只有最终文本」。
        _turn_done = True
        if last_text:
            print(last_text)
        if reason != "completed":
            sys.exit(1)
        if not _waiting_envelope:
            sys.exit(0)
        # 带 --wait-done：turn/end 只是这一轮结束，继续等信封。
        # 信封窗口由主循环顶部的 envelope_deadline 统一判定（契约 C6）。
    time.sleep(2)
print("dsh: headless shim: timeout waiting for turn/end", file=sys.stderr)
sys.exit(1)
PY
