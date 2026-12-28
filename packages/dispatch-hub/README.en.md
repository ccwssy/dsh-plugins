# dsh-dispatch-hub

> **1.0.0 (breaking)**: the former `dsh-web-submit` 0.9.7 and `dsh-approval-rt` 0.3.4 are merged and
> renamed to `dsh-dispatch-hub` — the single dispatch-chain hub inside the live dsh web process:
> inbound `/x/headless`, instance registry, A2A + approvals surface, outbound `a2a_call`, session
> event push, cancel + credentials.
>
> **Migration**: change the profile dependency from `path:/packages/web-submit` to
> `path:/packages/dispatch-hub` and drop the `dsh-approval-rt` dependency (approvals are built in
> now). The old package name `dsh-web-submit` is no longer published.

DeepSeek Harness plugin that lets you drive the **running** `dsh web` instance
from the command line — the task executes inside the web process, so the Web
UI shows it live (same session store, same event stream), and permission /
approval questions appear in the Web UI.

No separate headless process, no webhook glue: one plugin, one set of HTTP endpoints (table below).

It also ships a client half: the sidebar footer carries a “重启 DSH” restart button that asks for a
second click — right inside the Web UI.
(The **Settings → General → “Headless transport”** row was removed in 0.7.0: with only the api
channel left, a one-option picker changes nothing.)

> 中文文档:[README.md](README.md)

## Quick orientation (callers, AI agents, scripts)

1. **A task is only visible in the Web UI if it runs inside the web process** — the only way in is
   to call this plugin's HTTP endpoints.
2. **A bare `dsh headless` is always a separate process**: invisible in the UI, no sidebar entry,
   no completion signal. **Installing the plugin does not change that** — the CLI resolves that
   subcommand before any plugin is loaded, so a plugin cannot intercept it.
3. **Unattended runs must pass `permission`** (or set `defaultPermission` in the plugin config);
   otherwise an approval step stalls waiting for a human. Decide success from `turn/end` →
   `reason.kind`, not from the HTTP 200 at submit time.
4. **Only dsh `>=0.4.0-rc.1 <0.5.0` is supported**: dsh refuses to install the plugin outside
   that range, and submissions answer `409` at runtime (`health.compatible` tells you directly).

The sections below cover endpoints → install → usage in that order.

## Endpoints

| Method | Path | Description |
|---|---|---|
| `POST` | `/x/headless` | `{"task": "...", "cwd": "...", "preset": "coding", "mode": "queue", "permission": "danger-full-access", "provider": "...", "model": "...", "reasoningEffort": "high"}` → `{"ok": true, "sessionId": "session-...", "model": {"provider": "...", "model": "...", "reasoningEffort": "high"}}`; the three model fields are optional — omit them to leave the model unspecified |
| `GET` | `/x/headless/status?sessionId=...` | Latest session events (non-streaming poll) |
| `GET` | `/x/headless/events?sessionId=...` | SSE live event stream; ends after `turn/end` |
| `GET` | `/x/headless/health` | Plugin state, credential mode, host version (`dshVersion` / `supportedDsh` / `compatible`), and the restart supervisor (`platform` / `restartMode` / `restartManaged`) |
| `GET` | `/x/headless/instances` | Registry of every dispatch-hub instance on this machine (`{ok,registry,heartbeatMs,count,live,instances[]}`). Ports may be OS-assigned and change on restart, so callers cannot know them in advance — the plugin publishes them itself. The entry answering the request carries `this:true`; dead entries stay in the list as `live:false` instead of being filtered out |
| `GET` | `/x/headless/active` | Sessions whose turn is still running (`{ok,count,active[]}`); check it before a restart |
| `POST` | `/x/headless/adopt` | `{"sessionId":"session-..."}`: re-register an existing session in the workspace matching its `cwd` |
| `POST` | `/x/headless/cancel` | `{"sessionId":"session-..."}`: stop that session's active turn. Success is `200 {ok:true,sessionId}`; a missing `sessionId` is `400 code=bad-request`; **channel-layer** failures are `503` (`code=credential-unavailable` when this process cannot mint its `/api` credential, `code=endpoint-unavailable` when the harness has no such RPC); a harness refusal such as `session/not-found` is `200 {ok:false,code,message}`. External callers (the bridge's interrupt) therefore never hold a web credential themselves |
| `POST` | `/x/headless/restart` | Hand the process back to its supervisor (new transport, new plugin version). **Refused with `409` while a task is running, and when nothing supervises the process**; on success it answers `202` with `mode` (`systemd` / `desktop`) and `portMayChange`. Linux exits `75` to trip `Restart=on-failure`; the Windows Desktop is relaunched whole by a detached PowerShell helper, so its port changes |
| `GET` | `/x/headless/history?sessionId=...&max=...` | The **raw** records the turn poller sees (`{ok,sessionId,count,hasMore,maxTurn,turns[],records[]}`), each reduced to `type` / `seq` / `turn` / `step` / `reason`. `/status` is a mapped projection that drops fields; use this when "the turn ended but we cannot parse it". `max` defaults to 400, cap 2000 |

Trusted hosts only: every endpoint is refused (403) unless the `Host` header names an
authority the dsh deployment accepts — loopback (`127.0.0.1` / `localhost` / `[::1]`),
the listener's bind address (`--host`), or an authority configured with `--trusted-host`
(`trustedHosts`, read at runtime from dsh's `connection` service; no hostname is hard-coded).
A reverse proxy that preserves the browser's `Host` (nginx `proxy_set_header Host
$http_host`) therefore reaches `/x` from a remote session; without that, the Web UI's
5-second `/x/headless/health` probe reports "dsh offline".
That is a Host check, not an additional credential — the signed cookie the plugin needs for
`/api` is minted by the plugin itself (next section).

## How it talks to the harness

**This plugin only speaks the api channel** — the process's own `/api` surface plus the signed
cookie minted from its launch token. 0.7.0 removed the gateway channel; the `transport` config key
is kept but ignored.

| Channel | Mechanism |
|---|---|
| `api` (only) | `/api` on this process with a signed cookie; a 401 drops and re-mints it once |

`GET /x/headless/health` reports `transport` as a constant `"api"`, and `credential` as the true
current state (`pending` = no cookie was ever obtained in this process, `session-cookie` = one was,
including after a successful 401 re-mint).

**Why the gateway is gone**: that path depended on the in-process `typertGateway` plus
`connection.browserPeer`, never switched on failure, and could not be reproduced or self-tested
from outside the process; the api path self-heals on 401 and is fully reproducible from outside.
This is an unattended dispatch path, where **determinism and observability beat one loopback hop**.

**Why the `transport` key is kept rather than deleted**: an existing profile may carry
`transport: gateway` / `auto`, and removing the field risks failing that profile's schemastery
check on the next mount. So the key stays, accepts any string, and its value is **ignored
outright**; a non-`api` value emits one warning (`transport "<value>" is ignored — this plugin only
speaks api since 0.7.0`) once per process. `DSH_WEB_SUBMIT_TRANSPORT` is likewise accepted,
ignored, and triggers the same warning.

### One-click restart (sidebar button)

The sidebar footer carries a **“重启 DSH”** button (a labelled row with a status line when the rail is
expanded, a round icon with a corner dot when it is collapsed). It takes **two clicks within 4 s**: the
footer corner is easy to hit by accident, so the first click only arms the button (red “确认重启?” plus a
pulsing icon) and it falls back after 4 s on its own. The confirmed click calls
`POST /x/headless/restart`; whatever **supervises** the process brings it back, and the page reloads
itself once `health` answers again.

**The supervisor is detected per platform** (`health.restartMode`):

| Platform / setup | `restartMode` | How the restart happens | `portMayChange` |
|---|---|---|---|
| Linux + systemd unit whose name contains `dsh` (`dsh-web.service`) | `systemd` | Process `exit 75`, `Restart=on-failure` brings it back | `false` — the page reloads itself |
| Windows Desktop (host child, `ELECTRON_RUN_AS_NODE=1` + IPC) | `desktop` | A detached PowerShell helper **kills the whole Desktop shell and relaunches it** | `true` — the port changes and the page cannot come back on its own |
| Hand-started `dsh web`, or merely *started by* an unrelated unit (`hermes-gateway.service`) | `none` | Endpoint answers `409`; restart it by hand | — |

- **Why the Desktop needs a whole-shell restart**: the Desktop runs the web app in a host child process
  and treats it as a crash-monitored backend — a non-zero host exit raises the shell's “startup failed”
  dialog (exit / restart / disable third-party plugins) and **never relaunches**. So the endpoint registers
  a **one-shot scheduled task for this process's own interactive account** running a helper which kills
  every process whose `ExecutablePath` equals this process's own exec path, waits until none remain, then
  relaunches the shell; the helper deletes its own task afterwards.
- **A plain `spawn` cannot work here, in either direction**: with `detached + stdio:"ignore"` Windows
  PowerShell 5.1 gets invalid stdio handles and exits without running the script; with real file handles or
  `cmd /c start` the helper does run but dies with the shell, because the shell puts every descendant in one
  Job Object. Task Scheduler processes live outside that Job — that is the only surviving path.
- **The task must be registered for the interactive desktop account**, taken from this process's own
  `WindowsIdentity` rather than a configured name. A task bound to a non-interactive account (an SSH
  session, for example) registers fine and then never starts.
- **The `systemd` detection is whitelisted**: the innermost cgroup unit must contain `dsh`. Merely being
  *started by* another service does not count — that unit will never restart it, so a false `systemd`
  verdict would kill the process and never bring it back.
- The dot probes `GET /x/headless/health` every 5 s: green = online, red = offline (it goes red for a
  moment during the restart).
- **Refused while a task is running**: the host checks the running sessions from `session.list` and
  answers `409` when `count > 0`, so picking up a new plugin version never kills a live turn.
- **No transport row in Settings any more**: 0.7.0 removed the “Headless transport” row (only the api
  channel is left), so the sidebar footer is the single restart entry point.
- **First try on the Desktop**: launch dsh with `DSH_WEB_SUBMIT_RESTART_DRYRUN=1`; the endpoint then only
  writes the helper script and answers `202 {dryRun:true}` (nothing is killed or relaunched). Check
  `restartMode=desktop` and the script contents, then drop the variable.

### Credential details of the `api` channel

It can do what an external CLI cannot: mint the `/api` credential from the process launch token.

- **dsh >= 0.3.0** — `/api` only accepts a version-2 cookie
  (`GET /connect?interactions=answer&token=<launch-token>`), and the launch token
  stays inside the process. The plugin reads it from the `webserver/entry-url`
  event (the same hook the harness uses to print its login URL), exchanges it
  once, and replays the cookie on every `/api` request. A 401 drops it and
  re-exchanges once.
- **dsh 0.2.x** — the plugin asks the `connection` service for
  `authenticatedUrl`; the oldest loopback-open builds skip the exchange entirely.

**The minted cookie is also written to disk for the co-located bridge**:
`$DSH_HOME/storages/dsh-dispatch-hub/cookie` (file 0600, directory 0700).
`a2a-bridge` is a separate process and cannot reach the in-process token (a
Windows desktop build has no journalctl either), so it reads that file under the
same `DSH_HOME`. A failed write never breaks this process's own delivery. On
startup the stale file is removed (a previous process's cookie is useless to the
new one) and the credential is warmed 1.5 s later — so a desktop build no longer
needs an incoming dispatch before the bridge can see it.

`health.credential` reports the **true current state**: `pending` only when this
process never obtained a cookie; once one is minted (including a successful 401
re-exchange) it becomes `session-cookie` and stays that way until the process
ends. Discarding a rejected cookie does not flip it back to `pending`.

**RPC contract.** Old builds register dotted endpoints (`session.create`) with
arguments at the top level of the payload; current builds register the typert
spelling (`session/create`) with arguments wrapped as `args.request`, and read
history through `session.page` (which needs an `address` and an inclusive log
cut `throughSeq`). The plugin probes and remembers both the spelling and the
envelope this harness uses, so either generation works.

## Supported dsh versions

**Supported range: `>=0.4.0-rc.1 <0.5.0`** (since 1.1.1; tested on `0.4.0-rc.1`).
Outside it, two gates refuse the work:

1. **Install/startup, enforced by dsh itself**: `package.json`'s top-level `engines.dsh` is evaluated by
   the dsh plugin loader, which refuses an incompatible install/startup and points at
   `dsh plugin allow-version` for an exact-version exemption. `peerDependencies` declares the
   same range.
2. **Runtime, enforced by the plugin**: `apply()` derives the host version (`DSH_VERSION` first,
   then the real path of `process.argv[1]` walked up to `@deepseek-ai/dsh/package.json`, then one
   import-resolution attempt). Outside the range, `POST /x/headless` answers `409` with
   `dshVersion` and `supportedDsh`, unless the plugin config sets `allowUnsupportedDsh: true`.
   **An undetectable version counts as unknown: reported, never blocked.**

| dsh version | `/api` authentication | Endpoints and arguments | Status |
|---|---|---|---|
| `0.2.1-alpha.4` / `0.2.1-rc.2` | Signed cookie required; the plugin mints it in-process from the launch token | typert endpoints `session/create`, `session/prompt`; arguments wrapped as `args.request`; history via `session.page` (`address` + `throughSeq`) | Verified end to end |
| `< 0.2.1-alpha.4` | `/api` is open on loopback; the exchange is skipped | dotted endpoints `session.create`, `session.prompt`; arguments at the payload top level; history via `session.history` | **Not supported**: the probe branch remains in code, but the manifest makes dsh refuse the install |
| `0.3.0-rc.1` | `/api` only accepts a version-2 cookie; the plugin mints it from the launch token in the `webserver/entry-url` event and writes it to disk for the co-located bridge | same endpoints/params as 0.2.x (`session/create` + `args.request`); every `/x/headless` endpoint (health, submit, status) now needs the cookie | end-to-end verified (2026-12-13) |
| `0.4.0-rc.1` | same (version-2 cookie) | history now reads via `session/events` (`address` + `throughSeq` + `maxMessages`), `session.page` removed; other endpoints/params as 0.3.x | end-to-end verified (2026-12-27); upper bound widened to `<0.5.0` |

`GET /x/headless/health` reports `transport` (a constant `"api"` since 0.7.0), `dshVersion`,
`supportedDsh` and `compatible` (`compatible: null` means the version is unknown).

Node `>=22.19`. The only npm dependency the plugin itself needs is `@deepseek-ai/schemastery`;
`@deepseek-ai/dsh` is a host-provided peer marked `optional`, so pnpm does not drag the whole dsh
dependency tree in during install.
The plugin hard-codes neither generation: on the first call it probes outward
(endpoint spelling, `args` envelope, `request` envelope) and caches whatever
worked, so both harness generations keep working.

## Install

The plugin is all you need: it provides every HTTP endpoint. `dsh plugin` installs the
plugin only: it does not — and cannot — register anything as a `dsh` command. (`dsh plugin` just
forwards its arguments to pnpm inside the profile directory; there is no postinstall hook to hang
that on, and it should not rewrite your PATH.)

> **v0.6.11 drops the command-line shim.** The `examples/` wrappers that turned
> `dsh headless "task"` into `POST /x/headless` (`.sh` / `.py` / `.go` plus a contract probe)
> are retired along with the in-house shim — the official `dsh --profile headless --json`
> covers the same ground and supports cancellation. For a one-line CLI form, use the official
> CLI, or wrap the HTTP shapes in sections A/B below.

### 1. Install the plugin (required)

This repository is a multi-package monorepo; pnpm's `#path:` subdirectory syntax
picks just this package (old profiles used `path:/packages/web-submit` plus a separate
`approval-rt`; since 1.0.0 they are one package):

```bash
dsh plugin --profile web add 'github:ccwssy/dsh-plugins#path:/packages/dispatch-hub'
```

Or clone this repository first and install with an **absolute path** — `dsh plugin` runs pnpm
inside the profile directory (`$DSH_HOME/profiles/web`), so a relative `file:` argument
resolves there, not in the shell directory you are standing in:

```bash
git clone https://github.com/ccwssy/dsh-plugins.git
dsh plugin --profile web add "file:$PWD/dsh-plugins/packages/dispatch-hub"
```

Windows: `dsh plugin --profile web add file:C:/path/to/dsh-plugins/packages/dispatch-hub` (use the absolute path you cloned to).

The bundle patch rule (`cordis.patch.yml`) is applied automatically by
`dsh plugin add`, so no manual edit to the host profile is needed.
Restart `dsh web` to load the plugin.

Verify:

```bash
curl -s http://127.0.0.1:3080/x/headless/health
# {"ok":true,"plugin":"dsh-dispatch-hub","routePrefix":"/x","port":3080,"credential":"session-cookie"}
```

## Real usage (end to end)

Pick the shape that matches whether you need to watch progress. Examples use `BASE=http://127.0.0.1:3080`.

### A. Interactive: watch it run

```bash
BASE=http://127.0.0.1:3080

# 1) submit, capture the session id
SID=$(curl -s -X POST $BASE/x/headless \
  -H 'content-type: application/json' \
  -d '{"task":"summarize the README and suggest improvements","cwd":"/path/to/repo","preset":"coding"}' \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["sessionId"])')

# 2) follow it live (SSE; ends after turn/end)
curl -sN "$BASE/x/headless/events?sessionId=$SID"

# 3) or poll the latest events
curl -s "$BASE/x/headless/status?sessionId=$SID"
```

You can also follow nothing at all: once the task is submitted, **open the Web UI** —
the session shows up in the sidebar under its workspace, with the same live stream and
thinking timer as a task you typed by hand.
`preset` is a preset name configured in *your* profile (omit to use the profile default);
`cwd` is the task's working directory (and its sandbox write boundary).

### Choosing the model (optional)

A submission may carry `provider` / `model` / `reasoningEffort`, and the task then runs on that model:

| Field | Type | Meaning |
|---|---|---|
| `provider` | string | provider id |
| `model` | string | model id |
| `reasoningEffort` | string | optional, e.g. `off` / `low` / `medium` / `high` / `max`; when omitted the harness resolves the model's own default effort |

Validation is type-only (non-empty strings) and no model allow-list is kept: an unknown name is
rejected by the harness and its message is handed back unchanged. When **any** of the three fields is
present, `provider` and `model` must both be given (a lone `reasoningEffort` answers `400`).

```bash
# run this task on a specific model
curl -s -X POST http://127.0.0.1:3080/x/headless \
  -H 'content-type: application/json' \
  -d '{"task":"summarize the README and suggest improvements","cwd":"/path/to/repo","permission":"danger-full-access",
       "provider":"your-provider","model":"your/model-id","reasoningEffort":"high"}'
# -> {"ok":true,"sessionId":"session-...","agentPreset":null,"permission":"danger-full-access",
#     "model":{"provider":"your-provider","model":"your/model-id","reasoningEffort":"high"}}
```

The response's `model` is the selection that actually took effect (taken from the harness return
value, falling back to the requested values when that value is not shaped as expected); it is
**`null` when nothing was specified**. A failed model selection answers `500` with an `error`
body carrying the harness message, plus `sessionId` and `cleanup`; the session exists but **no task
was sent**, and this harness exposes no session delete/remove RPC, so the session stays in the Web UI
until it is removed by hand.

> **Side effect (pre-existing harness behaviour)**: specifying a model also **updates the default
> model selection** — the harness's `session.selectModel` persists the choice as the global default,
> so later submissions that carry no model fields will use the model you picked here.
> **Sending none of the three fields calls nothing and has no side effect**: existing callers behave
> exactly as before, apart from the new `model: null` in the response.

### B. Unattended: scripts / CI

**The key point**: pass `permission` at submit time (or set `defaultPermission` in the
plugin config — see below). Otherwise any step that needs approval will stall waiting for
a human, instead of being allowed.

```bash
#!/usr/bin/env bash
# Unattended submit -> wait -> exit status. 0 = completed, 1 = failed/aborted.
set -euo pipefail
BASE=${DSH_WEB_SUBMIT_URL:-http://127.0.0.1:3080}
TASK=${1:?usage: run-task.sh "task text" [cwd]}
CWD=${2:-$PWD}

BODY=$(python3 -c 'import json,sys; print(json.dumps({"task":sys.argv[1],"cwd":sys.argv[2],"permission":"danger-full-access"}))' "$TASK" "$CWD")
SID=$(curl -s -X POST "$BASE/x/headless" -H 'content-type: application/json' -d "$BODY" \
  | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("sessionId","") if d.get("ok") else "")')
[ -n "$SID" ] || { echo "submit rejected" >&2; exit 1; }
echo "sessionId=$SID" >&2

while :; do
  REASON=$(curl -s "$BASE/x/headless/status?sessionId=$SID" | python3 -c '
import json,sys
ev=(json.load(sys.stdin).get("events") or [])
for e in reversed(ev):
    if e.get("type")=="turn/end":
        print(((e.get("data") or {}).get("reason") or {}).get("kind","")); break
')
  case "$REASON" in
    "") sleep 2 ;;
    completed) echo "completed"; break ;;
    *) echo "ended: $REASON" >&2; exit 1 ;;
  esac
done
```

### Reading the result

The task's **final text** lives in the `assistant/message` events (take the last one):

```bash
curl -s "$BASE/x/headless/status?sessionId=$SID" | python3 -c '
import json,sys
ev=(json.load(sys.stdin).get("events") or [])
texts=[]
for e in ev:
    if e.get("type")!="assistant/message": continue
    m=(e.get("data") or {}).get("message") or {}
    t="".join(p.get("text","") for p in (m.get("content") or []) if p.get("type")=="text")
    if t.strip(): texts.append(t.strip())
print(texts[-1] if texts else "")'
```

Decide success from the `turn/end` event's `reason.kind` (`completed` is normal;
`aborted` / `failed` are not) — not from the HTTP 200 you got at submit time,
which only means the task was accepted.

### Troubleshooting checklist

| Want to confirm | How |
|---|---|
| The task really went through the plugin? | The session should appear in the Web UI sidebar under its workspace; landing in "ungrouped" means it ran via the bare `dsh headless` CLI (separate process) |
| Plugin loaded, credential mode | `GET /x/headless/health` -> `credential: session-cookie` (after the first successful call) |
| Any approval prompt / stall | `approval` occurrences in the session event stream should be 0 (when `permission` is set) |
| Anything running right now | `GET /x/headless/active` -> `{ok,count,active[]}` (check count=0 before restarting `dsh web`) |
| Restart button does nothing / "not supervised" | `GET /x/headless/health` and read **`restartMode`** first: `systemd` = unit restart, `desktop` = Windows Desktop whole-shell restart (the port changes), `none` = no supervisor, the endpoint answers `409` and only a manual restart works; `409` also means a task is still running — check `/active` `count` |

## Permissions and unattended runs (`permission`)

`permission` names the permission preset a new session receives before `session/prompt`,
so the task runs under it from its first step:

| `permission` | Sandbox | Approval | Effect |
|---|---|---|---|
| omitted | profile default (`workspace-write` + `ask`) | prompts the Web UI | unattended runs stall; with no browser connected they fail closed as `unavailable` |
| `workspace-write` | `workspace-write` | `ask` | same as omitted, explicit |
| `danger-full-access` | `danger-full-access` | `never` | no approval request is ever sent: writes outside the workspace just succeed instead of asking for escalation |

```bash
# unattended: no approval request ever reaches the Web UI
curl -s -X POST http://127.0.0.1:3080/x/headless \
  -H 'content-type: application/json' \
  -d '{"task":"run the test suite and report the result","cwd":"/path/to/repo","permission":"danger-full-access"}'
```

Verify (the first events of the new session):

```bash
zstdcat ~/.dsh/sessions/<workspace>/<sessionId>/session.v4.jsonl*.zstd |
  grep -E '"type":"(permission/preset|sandbox/mode|approval/policy)"' | head -6
# permission/preset {"preset":"danger-full-access"}
# sandbox/mode      {"mode":"danger-full-access"}
# approval/policy   {"policy":"never"}
```

The name must be a preset key from the profile's `@deepseek-ai/dsh-permission-presets` config.
An unknown name makes the endpoint answer `500 cannot apply permission preset '<name>'`,
and the task is never submitted.

**Note**: `danger-full-access` also drops the file-sandbox boundary for that session and the
subagents it delegates to. When you only need "no approval card" and want to keep the sandbox,
move the task's output inside the session workspace instead of using this preset.

## Config

| Key | Default | Meaning |
|---|---|---|
| `routePrefix` | `/x` | Route prefix for all endpoints |
| `maxBodyBytes` | `1048576` | Max request body size |
| `pollIntervalMs` | `1500` | Poll interval behind the SSE stream |
| `defaultPermission` | `""` (off) | Permission preset applied to submitted sessions that carry no body override; the body's `permission` wins |
| `allowUnsupportedDsh` | `false` | Submit anyway when the host dsh is outside the supported range (default: refuse with `409`); `DSH_WEB_SUBMIT_ALLOW_UNSUPPORTED=1` is equivalent |
| `transport` | `"auto"` | **Deprecated, ignored since 0.7.0.** The key is kept only so an old profile (`transport: gateway` / `auto`) still passes its schemastery check: any string is accepted and changes nothing, and a non-`api` value emits one warning per process. `DSH_WEB_SUBMIT_TRANSPORT` is accepted and ignored the same way |
| `approval.enabled` | `true` | Approval round-trip switch; `false` = do not take over `approval/request` (host behaviour unchanged) |
| `approval.serviceName` | `"webSubmitApprovals"` | Cordis service name exposed to other plugins (kept for compatibility) |
| `approval.timeoutMs` | `120000` | Pending approval timeout: settles as `rejected` (`decidedBy=timeout`) |
| `approval.retentionMs` | `600000` | Retention of settled records (distinguishes stale decide from unknown id) |
| `approval.notifyUrl` | `""` | Optional notify endpoint on new pending (notify only — never auto-approve; failures never block) |
| `approval.notifyToken` | `""` | Bearer token for `notifyUrl` (header only, never logged) |
| `approval.notifyTimeoutMs` | `5000` | Per-notify timeout (ms) |
| `eventPush.enabled` | `true` | Session event push switch; silently off with one warning when url/token is missing |
| `eventPush.url` | `"http://127.0.0.1:9902/internal/event"` | Bridge event receiver endpoint |
| `eventPush.token` | `""` | Push Bearer token; falls back to `DSH_EVENT_PUSH_TOKEN` (never hard-coded) |
| `eventPush.maxResultChars` | `32768` | Max characters for the `turn/end` result text; longer text is truncated and suffixed `（已截断，原 N 字符）` |
| `eventPush.maxResultSessions` | `256` | Cap on the per-session result-text buffer (bounded, evicts oldest; released on `turn/end`) |

## Approvals (`/approvals`) and session event push (`eventPush`)

Approvals ride the standalone listener's `/approvals` prefix (default port 19912), reusing the very
same Bearer check and forgery gate as `/a2a`:

| Method | Path | Meaning |
|---|---|---|
| `GET` | `/approvals` | `{ok, pending[], pendingCount, retained[], retainedCount, stats}`; `retained` carries `sessionId/callId/decidedBy/settledAt/outcome/toolName` |
| `POST` | `/approvals/decide` | `{id, outcome, decidedBy?}`; `outcome` is only `allowed-once` / `rejected`; re-deciding a settled id returns `409` |

Timeout settles as `rejected` (`decidedBy=timeout`); `retentionMs` prunes retained records.
`notifyUrl` only notifies (Bearer from `notifyToken`), never auto-approves, and never logs tokens.

Event push subscribes to the host `session/event` bus and covers `turn/end` (including
`data.reason.kind`), `session/end-seed`, `approval/asked`, `approval/decided` and `step/end`,
POSTing each to `eventPush.url`:

```json
{ "event": "<name>", "sessionId": "<sid>", "contextId": "<ctx or null>", "seq": 7,
  "at": "<ISO or null>", "data": { "...": "..." } }
```

- `turn/end` keeps its original `data` fields (`turn`/`reason`) and adds `resultText` (string, the
  turn's concatenated plain-text blocks) and `resultTurn` (integer, the buffered turn). Both keys
  are omitted when no usable text exists (old bridges ignore the new fields).
- Text source: the hub records each session's latest `assistant/message` `content[].type=="text"`
  blocks (**reasoning blocks excluded**) and takes the max by `(turn, step)` (highest step within a
  turn, highest turn across turns). `assistant/message` itself is **not pushed**; it only feeds the
  bounded local buffer (`eventPush.maxResultSessions`, evicts oldest, released on `turn/end` / eviction /
  `close()`).
- Truncation: text over `eventPush.maxResultChars` is cut on a character boundary (no split UTF-16
  surrogate pair) and suffixed `（已截断，原 N 字符）`.
- `Authorization: Bearer <token>` from `eventPush.token` or `DSH_EVENT_PUSH_TOKEN` (not hard-coded).
- Idempotent locally by `sessionId:seq:event` (bounded table); the bridge dedupes the same key too.
- Async non-blocking; failures go to a bounded queue (`MAX_EVENT_QUEUE=128`) with exponential
  backoff, overflow drops the oldest with a summary log, and delivery resumes after the network
  returns. The queue is **not persisted**: pending events may be lost across a restart, never crash.
- Off switch (or missing url/token) silently disables the feature with one warning; behaviour stays
  identical to before the feature existed. No business decisions / bridge ledger writes; push data
  parsing is limited to the `turn/end` result text and is never logged.

## Changelog

See **[CHANGELOG.en.md](CHANGELOG.en.md)** for per-version changes.

## License

MIT